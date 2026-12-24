// e2e：r38 跨帧正文抽取（iframe）。扩展全真（read_tab 工具循环 / SW page.read 执行端），
// LLM 用 mock（工具循环）、桥用 mock（与真桥同一套帧）。子帧合并本身在扩展侧：
//   read_tab（LLM 任务模式，Anthropic 协议 mock 走 list_tabs→read_tab→原样回显链）：
//     含跨域 iframe 页 → 结果含「—— 内嵌框架正文（origin）——」分节与子帧正文
//     双 iframe 只取到其一 → 没取到的仍计入 needsShotHint（提示在场）、极短帧被过滤
//     无 iframe 页 → 输出与改动前公式逐字节一致（零回归，无分节无提示）
//     子帧加载失败（死端口 iframe）→ 静默降级：输出与改动前公式逐字节一致（含提示）
//   page.read（桥 agent 路径）：
//     短主帧+富子帧 → 合并文本 ≥200，零 page.shot 帧（r35 兜底不再被子帧场景误触发）
//     无 iframe 页 → SW 返回 text 与 extractArticle 公式逐字节一致（主帧零回归）
//     超长合并文本 → 50k codepoint 截断生效、truncated=true、兜底仍不触发
// 网页用测试域名 vela.test / frame.test（--host-resolver-rules 指到本机）：同机双主机名 =
// 跨域 iframe；本机地址是权限闸门第 3 类红线，测试页必须落在测试域名上。
// 用法：node scripts/verify-frame-text.mjs
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, waitFor, createChecker, seedStorage, connect } from './lib/cdp.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';
import { readConvsExpr, convSeedObj } from './lib/conv-store.mjs';
import { SHOT_HINT_TEXT } from '../src/browser/viewport.js';

const { check, summary } = createChecker();
const EXT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEBUG_PORT = 9485;
const BRIDGE_PORT = 39430;
const require = createRequire(import.meta.url);
const { WebSocketServer } = require(join(EXT_ROOT, 'bridge', 'node_modules', 'ws'));

// ---- 测试页 ----
const FRAME_RICH_TEXT = 'FRAME-DOC-MARKER-R38 这是内嵌框架里的文档正文，用来验证跨帧抽取。'
  + '内嵌框架的正文段落逐字进入合并结果，评论区与嵌入文档从此可达。'.repeat(6); // ~220 字 ≥60 且 ≥200
const MAIN_LONG = '宿主页面主帧正文段落。'.repeat(200); // 2200 字，正文强（不触发弱正文提示）
const page = (body, title) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
const iframeTag = (path) => `<p><iframe src="http://frame.test:${PORT}${path}" width="600" height="200"></iframe></p>`;
let PORT = 0;
const httpd = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  const u = String(req.url || '');
  if (u === '/frame-rich') {
    res.end(page(`<p>${FRAME_RICH_TEXT}</p>`, '内嵌文档'));
  } else if (u === '/frame-tiny') {
    res.end(page('<p>TINY-FRAME</p>', '极短内嵌页')); // 10 字 <60：合并层过滤
  } else if (u === '/plain') {
    // 无 iframe / 无候选容器（article 等）/ 无链接 / 无脚本：extractArticle 落 body 容器，
    // 期望输出可在页内逐字节算出
    res.end(page(`<h1>无子帧页面</h1><p>${'普通页面正文段落，页面里没有任何内嵌框架。'.repeat(200)}</p>`, '无子帧页面'));
  } else if (u === '/host-rich') {
    res.end(page(`<h1>宿主一</h1><p>${MAIN_LONG}</p>${iframeTag('/frame-rich')}`, '宿主一'));
  } else if (u === '/host-mixed') {
    // 两个可见 iframe：富的取到（captured=1）、极短的被过滤——提示里只剩没取到的那一个
    res.end(page(`<h1>宿主二</h1><p>${MAIN_LONG}</p>${iframeTag('/frame-rich')}${iframeTag('/frame-tiny')}`, '宿主二'));
  } else if (u === '/host-dead') {
    // 指向没有服务的端口：子帧加载失败 → 采集拿不到正文 → 静默降级为主帧-only
    res.end(page(`<h1>宿主三</h1><p>${MAIN_LONG}</p><p><iframe src="http://frame.test:1/dead-frame" width="600" height="200"></iframe></p>`, '宿主三'));
  } else if (u === '/host-short-rich') {
    // 短主帧（<200）+ 富子帧：合并后 ≥200，桥侧截图兜底不触发
    res.end(page(`<h1>短主帧页</h1><p>短主帧。</p>${iframeTag('/frame-rich')}`, '短主帧页'));
  } else if (u === '/host-huge') {
    // 主帧 54000 字 + 富子帧：合并超 50k，page.read 截断生效
    res.end(page(`<h1>超长页</h1><p>${'长'.repeat(54000)}</p>${iframeTag('/frame-rich')}`, '超长页'));
  } else { res.end('<!doctype html><html><body>not found</body></html>'); }
});
await new Promise((r) => httpd.listen(0, '127.0.0.1', () => { PORT = httpd.address().port; r(); }));
const WEB = `http://vela.test:${PORT}`;

// ---- mock LLM：任务模式读页。list_tabs 拿 tab_id → read_tab → 原样回显工具结果（供逐字节比对）----
const lastResult = (req) => req.messages.at(-1)?.role === 'tool' ? req.messages.at(-1).toolResults : null;
const mock = await startMockLlm({
  respond: (req) => {
    const results = lastResult(req);
    const userText = [...req.messages].reverse().find((m) => m.role === 'user')?.text || '';
    const path = (/\/(host-rich|host-mixed|host-dead|plain)\b/.exec(userText) || [])[1];
    if (!path) return { text: 'mock 默认回答' };
    if (!results) return { toolCalls: [{ id: 'tu_lt', name: 'list_tabs', arguments: {} }] };
    if (results[0].content.includes('- tab_id=')) {
      const line = results[0].content.split('\n').find((l) => l.includes(`/${path}`));
      const tid = line?.match(/- tab_id=(\d+)/)?.[1];
      if (!tid) return { text: `没找到 ${path} 的标签页：${results[0].content.slice(0, 200)}` };
      return { toolCalls: [{ id: 'tu_rt', name: 'read_tab', arguments: { tab_id: Number(tid) } }] };
    }
    return { text: results[0].content }; // 原样回显 read_tab 全部输出
  },
});

// ---- mock 桥（与真桥同一套帧）：一轮读页 turn，阈值规则与 bridge/agents/page-tool.js 同款 ----
const rec = { hellos: [], extRequests: [], extReplies: [], shotFrames: [], prompts: 0 };
let extSeq = 0;
const extPending = new Map();
const wss = new WebSocketServer({ port: BRIDGE_PORT });
wss.on('connection', (ws) => {
  const emit = (event) => ws.send(JSON.stringify({ type: 'event', sessionId: 'ms1', seq: ++extSeq, event }));
  const askExt = (op, params) => new Promise((resolve, reject) => {
    const id = `q${++extSeq}`;
    extPending.set(id, { resolve, reject });
    rec.extRequests.push({ id, op, params });
    if (op === 'page.shot') rec.shotFrames.push({ id, params });
    ws.send(JSON.stringify({ type: 'request', id, op, params }));
    setTimeout(() => { if (extPending.has(id)) { extPending.delete(id); reject(new Error(`扩展没有回应 ${op}`)); } }, 20000);
  });
  ws.on('message', async (raw) => {
    const m = JSON.parse(raw.toString());
    const reply = (result) => ws.send(JSON.stringify({ id: m.id, ok: true, result }));
    if (!m.op && m.id && extPending.has(m.id)) {
      const p = extPending.get(m.id);
      extPending.delete(m.id);
      rec.extReplies.push({ id: m.id, ok: m.ok, result: m.result, error: m.error });
      if (m.ok) p.resolve(m.result ?? {});
      else p.reject(Object.assign(new Error(m.error?.message || '扩展错误'), { code: m.error?.code }));
      return;
    }
    switch (m.op) {
      case 'hello': rec.hellos.push(m.params ?? {}); reply({ v: 2, token: 'mock-token' }); break;
      case 'agents.list': reply({ agents: [{ id: 'claude-code', name: 'Claude Code', authed: true, version: 'mock', defaultModel: 'claude-def' }] }); break;
      case 'session.new': reply({ sessionId: 'ms1' }); break;
      case 'session.resume': reply({ sessionId: 'ms1', cwd: '', workspacePath: '' }); break;
      case 'session.prompt': rec.prompts += 1; reply({ accepted: true }); runTurn(emit, askExt); break;
      case 'permission.respond': reply({ ok: true }); if (onRespond) { const f = onRespond; onRespond = null; f(m.params?.outcome); } break;
      case 'session.cancel': reply({ ok: true }); break;
      default: reply({});
    }
  });
});
let onRespond = null;
async function runTurn(emit, askExt) {
  try {
    emit({ kind: 'session_info', agentSessionId: 'mock-as-1' });
    emit({ kind: 'tool_call', id: 'tu1', title: 'read_current_page', ts: Date.now(), parentId: '' });
    const meta = await askExt('page.read', { mode: 'meta' });
    const outcome = await new Promise((resolve) => {
      emit({ kind: 'permission_request', requestId: 'p1', title: 'read_current_page', detail: String(meta?.url || '') });
      onRespond = resolve;
      setTimeout(() => resolve('timeout'), 30000);
    });
    if (outcome !== 'allow') {
      emit({ kind: 'tool_call_update', id: 'tu1', status: 'failed', result: '用户在 Vela 中拒绝了读取当前页面。' });
      emit({ kind: 'turn_end', stopReason: 'end' });
      return;
    }
    const full = await askExt('page.read', { mode: 'full', tabId: meta?.tabId });
    const text = String(full?.text || '');
    // 阈值规则与桥同款：trim 后 <200 且未截断 → 兜底截图
    const short = !full?.truncated && text.trim().length < 200;
    if (short) {
      try {
        await askExt('page.shot', { tabId: meta?.tabId });
        emit({ kind: 'tool_call_update', id: 'tu1', status: 'completed', result: `页面地址：${full?.url}\n\n${text.slice(0, 120)}\n\n（正文过少，已自动截屏）` });
        emit({ kind: 'message_chunk', text: `已读取页面「${full?.title}」，正文过少已截屏。` });
        emit({ kind: 'turn_end', stopReason: 'end' });
        return;
      } catch { /* 截屏失败走下面普通收场 */ }
    }
    emit({ kind: 'tool_call_update', id: 'tu1', status: 'completed', result: `页面地址：${full?.url}\n\n${text.slice(0, 120)}` });
    emit({ kind: 'message_chunk', text: `已读取页面「${full?.title}」` });
    emit({ kind: 'turn_end', stopReason: 'end' });
  } catch (e) {
    emit({ kind: 'message_chunk', text: `读页失败：${e.message}` });
    emit({ kind: 'turn_end', stopReason: 'error', error: e.message });
  }
}

// ---- 浏览器 ----
const browser = await launch({
  port: DEBUG_PORT,
  url: 'about:blank',
  args: ['--no-proxy-server', '--host-resolver-rules=MAP vela.test 127.0.0.1,MAP frame.test 127.0.0.1'],
});

let failed = 0;
try {
  const sw = await browser.sw();
  await seedStorage(sw, {
    llmSettings: {
      providers: [
        { id: 'p-c', name: '供应商C', kind: 'anthropic', baseUrl: mock.url('c'), apiKey: 'kc', models: ['claude-mock'] },
      ],
      activeProviderId: 'p-c',
      agentBridge: { url: `ws://127.0.0.1:${BRIDGE_PORT}`, token: 'mock-token', defaultAgentId: 'claude-code', baseDir: '', permissionMode: 'default', model: '' },
    },
    ...convSeedObj([]), // r17 起会话分键存储：空表
  });
  sw.close();

  const chat = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 1800 });
  await chat.send('Log.enable');
  const exceptions = [];
  chat.on((m) => {
    if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
  });
  // 聊天页开完网页后一直在后台：rAF 节流会拖住流式渲染，替换成短定时器（verify-pageshot 同款）
  await chat.evaluate(`window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16); 'ok'`);
  await waitFor(() => chat.evaluate(`!!document.getElementById('om-engine')`));
  const E = (expr) => chat.evaluate(expr);
  const sendMsg = (text) => E(`(() => { const i = document.getElementById('om-input'); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('om-send').click(); return true; })()`);
  // 发送落地确认：点击后 3s 内用户气泡没涨就补发一次（收尾竞态吞发送的保险）
  const sendAndConfirm = async (text) => {
    const qCount = () => E(`document.querySelectorAll('.om-msg-question').length`);
    const before = await qCount();
    await sendMsg(text);
    let landed = await waitFor(async () => (await qCount()) > before, { timeout: 3000 });
    if (!landed) {
      console.log('[诊断] 发送未落地补发');
      await sendMsg(text);
      landed = await waitFor(async () => (await qCount()) > before, { timeout: 3000 });
    }
    return landed;
  };
  const idle = () => E(`!document.getElementById('om-send').classList.contains('om-streaming')`);
  // 等本轮收尾：答案条数上涨 + 不在流式；比对读存储（不经 DOM 渲染，逐字节更可靠）
  const waitTurn = async (n) => {
    const ok = await waitFor(async () => (await E(`document.querySelectorAll('.om-msg-answer').length`)) >= n && (await idle()), { timeout: 45000 });
    if (!ok) throw new Error(`第 ${n} 轮没有收尾`);
    await sleep(900); // 收尾持久化落盘（500ms 节流 + 余量）
    const convs = await E(readConvsExpr());
    return convs[0]?.items || [];
  };
  const lastContent = (items) => String(items.at(-1)?.content ?? '');
  const setSelect = async (id, value) => {
    await E(`(() => { const s = document.getElementById('${id}'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change')); return true; })()`);
  };
  // 页内逐字节算期望（extractArticle 同款公式：body 容器、\n{3,} 归一、trim）
  const EXPECT_EXPR = `JSON.stringify((() => { const t = document.body.innerText.replace(/\\n{3,}/g, '\\n\\n').trim(); return { title: document.title, href: location.href, text: t }; })())`;
  const openPage = async (path) => {
    const t = await (await fetch(`${browser.base}/json/new?${WEB}${path}`, { method: 'PUT' })).json();
    await sleep(1200); // 页面 + iframe 加载（死端口帧连接拒绝很快）
    return t;
  };
  const pageExpect = async (t) => {
    const s = await connect(t.webSocketDebuggerUrl);
    // 逐字节断言的期望值必须取自稳定的 DOM：连续两次读取一致才返回（扩展内容脚本
    // 落位期间 body.innerText 可能多出/少掉一个块边界字符，等它安定）
    let prev = JSON.parse(await s.evaluate(EXPECT_EXPR));
    for (let i = 0; i < 10; i++) {
      await sleep(400);
      const cur = JSON.parse(await s.evaluate(EXPECT_EXPR));
      if (cur.text === prev.text && cur.title === prev.title && cur.href === prev.href) break;
      prev = cur;
    }
    s.close();
    return prev;
  };
  const permCards = () => E(`JSON.stringify([...document.querySelectorAll('.om-perm')].map((c) => ({ title: c.querySelector('.om-perm-title')?.textContent || '', detail: c.querySelector('.om-perm-detail')?.textContent || '' })))`);
  const allowCard = async (label, url) => {
    const cards = await waitFor(async () => {
      const list = JSON.parse(await permCards());
      return list.length === 1 && list[0].title === '请求执行：read_current_page' ? list : null;
    }, { timeout: 20000 });
    if (!cards) throw new Error(`${label}：审批卡没有出现`);
    check(`${label}（detail=目标页地址）`, cards[0].detail === url, JSON.stringify(cards));
    await E(`document.querySelector('.om-perm-allow').click()`);
  };
  const readCount = () => E(`(document.getElementById('om-messages').textContent.match(/已读取页面/g) || []).length`);

  // agent 下拉就绪（WS 已连 mock 桥）
  await waitFor(() => E(`(() => { const s = document.getElementById('om-agent'); return s && s.options.length >= 1; })()`), { timeout: 15000 });

  // ---- 任务模式（Anthropic 协议）：read_tab ----
  await setSelect('om-engine', 'llm-tools');
  await setSelect('om-model', JSON.stringify(['p-c', 'claude-mock']));
  await sleep(400);

  // 场景 A1：跨域 iframe 页 → 合并分节在场、子帧正文正确、子帧已取到 → 无截图提示
  let t = await openPage('/host-rich');
  await sendAndConfirm('读取 /host-rich 页面全文');
  let items = await waitTurn(1);
  const rich = lastContent(items);
  const SECTION = `—— 内嵌框架正文（http://frame.test:${PORT}）——`;
  check('A1 read_tab：结果含「内嵌框架正文」分节（frame.test origin，含端口）', rich.includes(SECTION), rich.slice(-300));
  check('A1 read_tab：子帧正文逐字在场', rich.includes('FRAME-DOC-MARKER-R38') && rich.includes('评论区与嵌入文档从此可达'), '');
  check('A1 read_tab：主帧正文与标题在场', rich.startsWith('标题：宿主一\n网址：') && rich.includes('宿主页面主帧正文段落'), rich.slice(0, 120));
  check('A1 read_tab：子帧已取到 → 不追加截图提示', !rich.includes(SHOT_HINT_TEXT), rich.slice(-160));
  check('A1 无未捕获异常', exceptions.length === 0, exceptions[0] || '');

  // 场景 A2：双 iframe 只取到其一 → 分节在场 + 提示在场 + 极短帧被过滤
  await openPage('/host-mixed');
  await sendAndConfirm('读取 /host-mixed 页面全文');
  items = await waitTurn(2);
  const mixed = lastContent(items);
  check('A2 read_tab：富子帧合并进结果', mixed.includes(SECTION) && mixed.includes('FRAME-DOC-MARKER-R38'), mixed.slice(-200));
  check('A2 read_tab：极短子帧被过滤（<60 字）', !mixed.includes('TINY-FRAME'), '');
  check('A2 read_tab：没取到的 iframe 仍计入截图提示', mixed.includes(SHOT_HINT_TEXT), mixed.slice(-160));

  // 场景 A3：无 iframe 页 → 输出与改动前公式逐字节一致（零回归）
  t = await openPage('/plain');
  const expPlain = await pageExpect(t);
  await sendAndConfirm('读取 /plain 页面全文');
  items = await waitTurn(3);
  const plainGot = lastContent(items);
  const plainWant = `标题：${expPlain.title}\n网址：${expPlain.href}\n\n${expPlain.text}`;
  check('A3 read_tab：无 iframe 页输出与改动前公式逐字节一致',
    plainGot === plainWant,
    plainGot === plainWant ? '' : `长度 ${plainGot.length} vs ${plainWant.length}` + (() => {
      const i = plainGot.split('').findIndex((ch, k) => ch !== plainWant[k]);
      return i < 0 ? `（前缀相同，got 多出尾部 ${JSON.stringify(plainGot.slice(plainWant.length))}）`
        : `；首个差异 index=${i} got=${JSON.stringify(plainGot.slice(Math.max(0, i - 25), i + 25))} want=${JSON.stringify(plainWant.slice(Math.max(0, i - 25), i + 25))}`;
    })());
  check('A3 read_tab：无分节、无提示', !plainGot.includes('内嵌框架正文') && !plainGot.includes(SHOT_HINT_TEXT), '');

  // 场景 A4：子帧加载失败（死端口）→ 静默降级：主帧-only 逐字节一致 + 提示（没取到照旧计入）
  t = await openPage('/host-dead');
  const expDead = await pageExpect(t);
  await sendAndConfirm('读取 /host-dead 页面全文');
  items = await waitTurn(4);
  const deadGot = lastContent(items);
  const deadWant = `标题：${expDead.title}\n网址：${expDead.href}\n\n${expDead.text}\n\n${SHOT_HINT_TEXT}`;
  check('A4 read_tab：子帧失败静默降级，输出与改动前公式逐字节一致（含提示）',
    deadGot === deadWant,
    deadGot === deadWant ? '' : `长度 ${deadGot.length} vs ${deadWant.length}；尾 120=${JSON.stringify(deadGot.slice(-120))}`);
  check('A4 read_tab：无异常抛出', exceptions.length === 0, exceptions[0] || '');

  // ---- 桥 agent 路径：page.read ----
  await setSelect('om-engine', 'agent');
  await sleep(400);

  // 场景 B1：短主帧 + 富子帧 → 合并 ≥200，不触发截图兜底（r35 语义保持）
  const markShots1 = rec.shotFrames.length;
  const markReplies1 = rec.extReplies.length;
  await openPage('/host-short-rich');
  await sendAndConfirm('总结这个页面');
  await allowCard('B1 审批卡出现', `${WEB}/host-short-rich`);
  await waitFor(async () => (await readCount()) >= 1, { timeout: 30000 });
  const fullB1 = rec.extReplies.slice(markReplies1).find((r) => r.ok && r.result?.text != null)?.result;
  check('B1 page.read：合并文本含主帧与子帧分节',
    !!fullB1 && fullB1.text.includes('短主帧。') && fullB1.text.includes(SECTION) && fullB1.text.includes('FRAME-DOC-MARKER-R38'),
    String(fullB1?.text || '').slice(-200));
  check('B1 page.read：合并后 ≥200', String(fullB1?.text || '').trim().length >= 200, `len=${String(fullB1?.text || '').trim().length}`);
  check('B1 桥侧：零 page.shot 帧（合并让兜底不再误触发）', rec.shotFrames.length === markShots1, `shots=${rec.shotFrames.length - markShots1}`);

  // 场景 B2：无 iframe 页 → SW 返回 text 与 extractArticle 公式逐字节一致（主帧零回归、不归一化改动）
  const markReplies2 = rec.extReplies.length;
  await openPage('/plain');
  await sendAndConfirm('再总结一次这个页面');
  await allowCard('B2 审批卡出现', `${WEB}/plain`);
  await waitFor(async () => (await readCount()) >= 2, { timeout: 30000 });
  const fullB2 = rec.extReplies.slice(markReplies2).find((r) => r.ok && r.result?.text != null)?.result;
  check('B2 page.read：无 iframe 页主帧文本逐字节一致（extractArticle 同款公式）',
    fullB2?.text === expPlain.text,
    fullB2?.text === expPlain.text ? '' : `长度 ${String(fullB2?.text || '').length} vs ${expPlain.text.length}`);
  check('B2 page.read：无分节、truncated=false', !String(fullB2?.text || '').includes('内嵌框架正文') && fullB2?.truncated === false, `truncated=${fullB2?.truncated}`);

  // 场景 B3：超长合并文本 → 50k codepoint 截断生效、truncated=true、兜底仍不触发
  const markShots3 = rec.shotFrames.length;
  const markReplies3 = rec.extReplies.length;
  await openPage('/host-huge');
  await sendAndConfirm('读取这个超长页面');
  await allowCard('B3 审批卡出现', `${WEB}/host-huge`);
  await waitFor(async () => (await readCount()) >= 3, { timeout: 30000 });
  const fullB3 = rec.extReplies.slice(markReplies3).find((r) => r.ok && r.result?.text != null)?.result;
  check('B3 page.read：50k 截断生效（text=50000、truncated=true）',
    fullB3?.truncated === true && fullB3?.text.length === 50000,
    `len=${fullB3?.text?.length} truncated=${fullB3?.truncated}`);
  check('B3 桥侧：截断也零 page.shot 帧', rec.shotFrames.length === markShots3, `shots=${rec.shotFrames.length - markShots3}`);
  check('全程无未捕获异常', exceptions.length === 0, exceptions[0] || '');
} catch (e) {
  console.log('FAIL e2e 中途异常 — ' + (e.stack || e.message));
  failed = 1;
} finally {
  await browser.close();
  httpd.close();
  wss.close();
  process.exit(failed || summary());
}
