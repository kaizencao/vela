// e2e：r39 agent 读页质量判断。扩展全真（SW page.read 执行端带 stats 探针 / page.shot 执行端），
// 桥用 mock（与真桥同一套帧，触发判定与 bridge/agents/page-tool.js pageNeedsShot 同款）。
// page.shot 链路本身由 verify-pageshot.mjs 盖（JPEG 形状 / tab-inactive / tab-gone），本脚本钉
// r39 的判断面——stats 在场时桥按质量规则判（不再只看 <200）：
//   目录页（chars∈[1200,3000) 且 linkRatio>0.65，不碰 <1200 弱正文线）→ 恰一帧 page.shot
//   iframe 页（死端口子帧，正文 ≥1200，iframes=1）→ 恰一帧 page.shot
//   canvas 页（正文 ≥1200，canvases=1）→ 恰一帧 page.shot（规格验收硬线 3）
//   普通文章页（正文 ≥1200、无链接堆积 / iframe / canvas）→ 零 page.shot；stats.chars 与
//     text 逐字节等长（codepoint 语义）；linkRatio 接近 0
//   取到正文的 iframe 页（富子帧已合并，iframes 换算 raw−captured=0）→ 零 page.shot
//   旧扩展模拟 A（极短 <200）：mock 桥剥掉 stats 走旧 <200 规则 → 恰一帧（兜底照常）
//   旧扩展模拟 B（中短 600）：旧规则不触发（600 ≥200）、新规则会触发（<1200）→ 零帧，
//     证明旧桥兼容路径与改动前逐字节一致；线上 stats 照常在场（新扩展总是带）
// 每个场景同时断言线上观察到的 stats 形状与取值（chars / iframes / canvases / linkRatio）。
// 网页用测试域名 vela.test / frame.test（--host-resolver-rules 指到本机）：本机地址是权限
// 闸门第 3 类红线，测试页必须落在测试域名上。
// 用法：node scripts/verify-page-quality.mjs
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, sleep, waitFor, createChecker, seedStorage } from './lib/cdp.mjs';
import { convSeedObj } from './lib/conv-store.mjs';

const { check, summary } = createChecker();
const EXT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DEBUG_PORT = 9353;
const BRIDGE_PORT = 39423;
const require = createRequire(import.meta.url);
const { WebSocketServer } = require(join(EXT_ROOT, 'bridge', 'node_modules', 'ws'));

// ---- 测试页 ----
const BODY21 = '普通页面正文段落，页面里没有任何内嵌框架。'; // 21 字/段
const FRAME_TEXT = 'FRAME-DOC-R39 这是内嵌框架里的文档正文，用来验证取到子帧后 iframes 归零。'
  + '内嵌文档正文合并进主文本，桥侧质量判断不再把它当没读到的线索。'.repeat(3); // ~300 字 ≥60（合并层过滤线）
const page = (body, title) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
let PORT = 0;
const dirLinks = Array.from({ length: 60 }, (_, i) => {
  const n = String(i + 1).padStart(2, '0');
  return `<li><a href="#ch${n}">第${n}章 ${'目录条目内容示例'.repeat(2) + '甲乙丙丁'}</a></li>`; // 锚文字 21 字
}).join('');
const httpd = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  const u = String(req.url || '');
  if (u === '/dir') {
    // 目录页：正文总量落在 [1200,3000)（只有 linkRatio>0.65 这一条能触发），链接文字占绝对大头
    res.end(page(`<h1>站点目录</h1><p>欢迎浏览本站目录，下面按章节列出全部页面链接。</p><ul>${dirLinks}</ul>`, '站点目录'));
  } else if (u === '/frame-dead') {
    // 死端口 iframe：子帧采集失败 → captured=0 → iframes=raw−captured=1 → 触发
    res.end(page(`<h1>死帧页</h1><p>${BODY21.repeat(62)}</p><p><iframe src="http://frame.test:1/dead-frame" width="600" height="200"></iframe></p>`, '死帧页'));
  } else if (u === '/frame-captured') {
    // 富子帧照常取到合并：iframes=raw−captured=0 → 不触发（正文也因合并变强）
    res.end(page(`<h1>取到帧页</h1><p>${BODY21.repeat(62)}</p><p><iframe src="http://frame.test:${PORT}/frame-rich" width="600" height="200"></iframe></p>`, '取到帧页'));
  } else if (u === '/canvas') {
    // 可见 canvas：正文 ≥1200，只靠 canvases 线索触发
    res.end(page(`<h1>画布页</h1><p>${BODY21.repeat(62)}</p><canvas id="c" width="200" height="80"></canvas>
<script>document.getElementById('c').getContext('2d').fillText('canvas-only', 10, 40);</script>`, '画布页'));
  } else if (u === '/frame-rich') {
    res.end(page(`<p>${FRAME_TEXT}</p>`, '内嵌文档'));
  } else if (u === '/normal') {
    // 普通文章页：2310+ 字、零链接零嵌入零画布 → 零触发
    res.end(page(`<h1>普通文章页</h1><p>${BODY21.repeat(110)}</p>`, '普通文章页'));
  } else if (u === '/short-legacy') {
    // 旧扩展模拟 A：极短正文（<200），旧规则就触发
    res.end(page('<h1>极短页</h1><p id="anchor">占位</p><p>占位正文。</p>', '极短页'));
  } else if (u === '/mid-legacy') {
    // 旧扩展模拟 B：中短正文（≥200 且 <1200），旧规则不触发、新规则会触发
    res.end(page(`<h1>中短页</h1><p>${BODY21.repeat(28)}</p>`, '中短页'));
  } else { res.end('<!doctype html><html><body>not found</body></html>'); }
});
await new Promise((r) => httpd.listen(0, '127.0.0.1', () => { PORT = httpd.address().port; r(); }));
const WEB = `http://vela.test:${PORT}`;

// ---- mock 桥（与真桥同一套帧）：一轮读页 turn ----
const rec = { hellos: [], extRequests: [], extReplies: [], shotFrames: [], fulls: [], prompts: 0 };
let persona = 'new'; // 'new' = 新扩展人格（stats 在场走质量判断）；'legacy-ext' = 旧扩展人格（剥掉 stats 走 <200）
let onRespond = null;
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
      if (m.ok) {
        p.resolve(m.result ?? {});
        if (m.result && typeof m.result.text === 'string') rec.fulls.push(m.result); // page.read full 回执
      } else {
        p.reject(Object.assign(new Error(m.error?.message || '扩展错误'), { code: m.error?.code }));
      }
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

// 触发判定与 bridge/agents/page-tool.js pageNeedsShot 同款（r39 质量判断）：
// 截断永不触发；stats 在场按质量算（<200 底线 / <1200 弱正文 / 目录式链接页
// linkRatio>0.65 且 <3000 / iframe·canvas 线索）；stats 缺失退回旧「trim 后 <200」
// legacy-ext 人格在进判定前剥掉 stats（模拟旧扩展：wire 上有、桥看不到）
function needsShotLikeBridge(full) {
  const stats = persona === 'legacy-ext' ? null : (full?.stats && typeof full.stats === 'object' ? full.stats : null);
  const text = String(full?.text || '');
  if (full?.truncated === true) return false;
  if (!stats) return text.trim().length < 200;
  const chars = Math.max(0, stats.chars | 0);
  if (chars < 200) return true;
  return chars < 1200
    || (stats.linkRatio > 0.65 && chars < 3000)
    || Math.max(0, stats.iframes | 0) > 0
    || Math.max(0, stats.canvases | 0) > 0;
}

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
    let note = '';
    let shotOk = false;
    if (needsShotLikeBridge(full)) {
      try {
        const shot = await askExt('page.shot', { tabId: meta?.tabId });
        shotOk = true;
        note = `\n\n（页面正文质量不足以直接回答，已自动截屏辅助识别：JPEG ${Number(shot?.bytes || 0)} 字节。）`;
      } catch (e) {
        note = `\n\n（页面正文质量不足，本想自动截屏辅助识别，但没能截到：${e?.message || e}。）`;
      }
    }
    const uiResult = `页面地址：${full?.url}\n页面标题：${full?.title}\n\n${String(full?.text || '').slice(0, 120)}${note}`;
    emit({ kind: 'tool_call_update', id: 'tu1', status: 'completed', result: uiResult });
    emit({ kind: 'message_chunk', text: shotOk
      ? `已读取页面「${full?.title}」，正文质量不足，已自动截屏辅助回答。`
      : `已读取页面「${full?.title}」：${String(full?.text || '').slice(0, 60)}` });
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

try {
  const sw = await browser.sw();
  await seedStorage(sw, {
    llmSettings: {
      providers: [], // 无供应商 → 新会话落 agent 引擎（verify-pageshot 同款）
      activeProviderId: '',
      agentBridge: { url: `ws://127.0.0.1:${BRIDGE_PORT}`, token: 'mock-token', defaultAgentId: 'claude-code', baseDir: '', permissionMode: 'default', model: '' },
    },
    ...convSeedObj([]),
  });
  sw.close();

  const chat = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 1800 });
  // 聊天页开完网页后一直在后台：rAF 节流会拖住流式渲染，替换成短定时器（verify-pageshot 同款）
  await chat.evaluate(`window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16); 'ok'`);
  const E = (expr) => chat.evaluate(expr);
  const domText = () => E(`document.getElementById('om-messages').textContent`);
  let ready = '';
  for (let i = 0; i < 30 && !ready; i++) {
    await sleep(300);
    ready = await E(`(() => { const sel = document.getElementById('om-agent'); return sel && sel.options.length >= 1 ? 'ok' : ''; })()`);
  }
  if (!ready) throw new Error('agent 下拉未就绪（mock 桥没连上）');

  // hello caps 加法协商证据：真实扩展端报四个能力标记（r40 加 pageActV1、r41 加 pageTypeV1，既有的原样）
  check('真实扩展端 hello caps 仍是 pageReadV1 + pageShotV1 + pageActV1 + pageTypeV1（r41 只加不减）',
    rec.hellos.some((h) => h?.caps?.pageShotV1 === true && h?.caps?.pageReadV1 === true
      && h?.caps?.pageActV1 === true && h?.caps?.pageTypeV1 === true
      && Object.keys(h.caps ?? {}).length === 4), JSON.stringify(rec.hellos[0]));

  const sendMsg = async (text) => {
    const qBefore = await E(`document.querySelectorAll('.om-msg-question').length`);
    await E(`(() => { const i = document.getElementById('om-input'); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('om-send').click(); return true; })()`);
    const landed = await waitFor(async () => (await E(`document.querySelectorAll('.om-msg-question').length`)) > qBefore, { timeout: 8000 });
    if (!landed) throw new Error('发送没有落地');
  };
  const permCards = () => E(`JSON.stringify([...document.querySelectorAll('.om-perm')].map((c) => ({ title: c.querySelector('.om-perm-title')?.textContent || '', detail: c.querySelector('.om-perm-detail')?.textContent || '' })))`);
  const openPage = async (path) => {
    await (await fetch(`${browser.base}/json/new?${WEB}${path}`, { method: 'PUT' })).json();
    await sleep(1200); // 页面 + iframe 加载（死端口帧连接拒绝很快）
    return `${WEB}${path}`;
  };
  // 跑一个场景：开页 → 发送 → 批审批卡 → 等本轮上屏。返回本轮 full 回执与 shot 帧区间
  const runScenario = async ({ path, title, msg, persona: p = 'new', label }) => {
    persona = p;
    const beforeFulls = rec.fulls.length;
    const beforeShots = rec.shotFrames.length;
    const url = await openPage(path);
    await sendMsg(msg);
    const cards = await waitFor(async () => {
      const list = JSON.parse(await permCards());
      return list.length === 1 && list[0].title === '请求执行：read_current_page' ? list : null;
    }, { timeout: 20000 });
    if (!cards) throw new Error(`${label}：审批卡没有出现`);
    check(`${label}：审批卡 detail 是目标页地址`, cards[0].detail === url, `${cards[0].detail}`);
    await E(`document.querySelector('.om-perm-allow').click()`);
    const replyMark = `已读取页面「${title}」`;
    const done = await waitFor(async () => ((await domText()).split(replyMark).length - 1) >= 1, { timeout: 45000 });
    if (!done) throw new Error(`${label}：本轮没有上屏`);
    await sleep(600); // turn 收尾余量（shot 帧已全部发出）
    const full = rec.fulls[beforeFulls];
    if (!full) throw new Error(`${label}：没有收到 page.read full 回执`);
    return { full, shotSlice: rec.shotFrames.slice(beforeShots), url };
  };
  const statsShape = (label, stats) => {
    const ok = !!stats && typeof stats === 'object'
      && Number.isInteger(stats.chars) && stats.chars >= 0
      && Number.isInteger(stats.iframes) && stats.iframes >= 0
      && Number.isInteger(stats.canvases) && stats.canvases >= 0
      && typeof stats.linkRatio === 'number' && stats.linkRatio >= 0 && stats.linkRatio <= 1;
    check(`${label}：线上 stats 形状（chars/iframes/canvases 整数 ≥0，linkRatio∈[0,1]）`, ok, JSON.stringify(stats));
  };
  const expectShots = (label, slice, n, full) => check(`${label}：page.shot 帧数 = ${n}`,
    slice.length === n && (n === 0 || slice[0].params?.tabId === full?.tabId),
    JSON.stringify({ got: slice.length, tabIds: slice.map((s) => s.params?.tabId), fullTabId: full?.tabId }));

  // ---- 场景 A：目录页（只有 linkRatio 线触发）→ 恰一帧 ----
  {
    const { full, shotSlice } = await runScenario({ path: '/dir', title: '站点目录', msg: '这页有哪些章节', label: 'A 目录页' });
    statsShape('A 目录页', full.stats);
    check('A 目录页：chars 落在 [1200,3000)（只有 linkRatio 线能触发）',
      full.stats?.chars >= 1200 && full.stats?.chars < 3000, `chars=${full.stats?.chars}`);
    check('A 目录页：linkRatio > 0.65', full.stats?.linkRatio > 0.65, `ratio=${full.stats?.linkRatio}`);
    check('A 目录页：iframes/canvases 都是 0', full.stats?.iframes === 0 && full.stats?.canvases === 0, JSON.stringify(full.stats));
    expectShots('A 目录页', shotSlice, 1, full);
  }

  // ---- 场景 B：死端口 iframe 页（iframes=1 线索触发）→ 恰一帧 ----
  {
    const { full, shotSlice } = await runScenario({ path: '/frame-dead', title: '死帧页', msg: '读一下这页', label: 'B 死帧页' });
    statsShape('B 死帧页', full.stats);
    check('B 死帧页：chars ≥1200（弱正文线不参与）', full.stats?.chars >= 1200, `chars=${full.stats?.chars}`);
    check('B 死帧页：iframes = raw−captured = 1（子帧没取到）', full.stats?.iframes === 1, `iframes=${full.stats?.iframes}`);
    expectShots('B 死帧页', shotSlice, 1, full);
  }

  // ---- 场景 C：canvas 页（canvases 线索触发，规格验收硬线 3：恰好一次截图）→ 恰一帧 ----
  {
    const { full, shotSlice } = await runScenario({ path: '/canvas', title: '画布页', msg: '画布上是什么', label: 'C 画布页' });
    statsShape('C 画布页', full.stats);
    check('C 画布页：chars ≥1200（弱正文线不参与）', full.stats?.chars >= 1200, `chars=${full.stats?.chars}`);
    check('C 画布页：canvases = 1、iframes = 0', full.stats?.canvases === 1 && full.stats?.iframes === 0, JSON.stringify(full.stats));
    expectShots('C 画布页', shotSlice, 1, full);
  }

  // ---- 场景 D：普通文章页 → 零行为；stats.chars 与 text 等长（codepoint 语义）----
  {
    const { full, shotSlice } = await runScenario({ path: '/normal', title: '普通文章页', msg: '总结一下', label: 'D 普通页' });
    statsShape('D 普通页', full.stats);
    check('D 普通页：chars ≥1200 且等于 text 长度（全 BMP，截断前=截断后）',
      full.stats?.chars >= 1200 && full.stats?.chars === full.text.length,
      `chars=${full.stats?.chars} textLen=${full.text.length}`);
    check('D 普通页：linkRatio 接近 0', full.stats?.linkRatio < 0.05, `ratio=${full.stats?.linkRatio}`);
    expectShots('D 普通页', shotSlice, 0, full);
    const dom = await domText();
    check('D 普通页：回复不带截图说明', !(dom.split('已读取页面「普通文章页」')[1] || '').includes('已自动截屏'));
  }

  // ---- 场景 E：富子帧取到合并 → iframes 归零 → 零触发 ----
  {
    const { full, shotSlice } = await runScenario({ path: '/frame-captured', title: '取到帧页', msg: '读一下这页', label: 'E 取到帧页' });
    statsShape('E 取到帧页', full.stats);
    check('E 取到帧页：iframes = raw−captured = 0（子帧已合并）', full.stats?.iframes === 0, `iframes=${full.stats?.iframes}`);
    check('E 取到帧页：chars 比主帧正文长（子帧正文并入）',
      full.stats?.chars > BODY21.length * 62, `chars=${full.stats?.chars}`);
    expectShots('E 取到帧页', shotSlice, 0, full);
  }

  // ---- 场景 F：旧扩展模拟 A（极短 <200）——mock 剥 stats 走旧规则 → 恰一帧 ----
  {
    const { full, shotSlice } = await runScenario({ path: '/short-legacy', title: '极短页', msg: '这页是什么', persona: 'legacy-ext', label: 'F 旧扩展模拟A' });
    statsShape('F 旧扩展模拟A', full.stats); // wire 上 stats 照常在场（新扩展总是带）
    check('F 旧扩展模拟A：wire chars <200（旧规则也判触发）', full.stats?.chars < 200, `chars=${full.stats?.chars}`);
    expectShots('F 旧扩展模拟A', shotSlice, 1, full);
    const dom = await domText();
    check('F 旧扩展模拟A：回复带截图说明', (dom.split('已读取页面「极短页」')[1] || '').includes('已自动截屏'));
  }

  // ---- 场景 G：旧扩展模拟 B（中短 600）——旧规则不触发、新规则会触发 → 零帧（兼容判别）----
  {
    const { full, shotSlice } = await runScenario({ path: '/mid-legacy', title: '中短页', msg: '读一下', persona: 'legacy-ext', label: 'G 旧扩展模拟B' });
    statsShape('G 旧扩展模拟B', full.stats);
    check('G 旧扩展模拟B：wire chars 在 [200,1200)（新规则会触发、旧规则不会）',
      full.stats?.chars >= 200 && full.stats?.chars < 1200, `chars=${full.stats?.chars}`);
    expectShots('G 旧扩展模拟B', shotSlice, 0, full);
    const dom = await domText();
    check('G 旧扩展模拟B：回复不带截图说明（旧路径零行为）', !(dom.split('已读取页面「中短页」')[1] || '').includes('已自动截屏'));
  }

  // ---- 线上 stats 探针在全场景都成功（没有任何一次缺失——缺失即红线 4 的静默降级路径，不该在好页出现）----
  check('全部 full 回执都带 stats（探针零失败）', rec.fulls.length >= 7 && rec.fulls.every((f) => f.stats && typeof f.stats === 'object'),
    `fulls=${rec.fulls.length}`);
} catch (e) {
  check('e2e 中途异常', false, e?.stack || e?.message || String(e));
} finally {
  await browser.close();
  httpd.close();
  wss.close();
  await sleep(300);
  process.exit(summary());
}
