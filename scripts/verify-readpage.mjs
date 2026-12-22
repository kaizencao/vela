// e2e：agent 读页工具 read_current_page 真实链路（r33）。
// mock bridge 走「与真桥同一套帧」：hello/agents.list/session.new/session.prompt/
// permission.respond + 桥→扩展反向请求 page.read（meta→确认→full，id 配对）。
// 扩展侧全真：client.js（hello caps / 反向请求分支）→ SW executeScript 读真实活动标签。
// 断言：
//   hello caps.pageReadV1 === true（真实扩展端上报）
//   每轮恰好一次 permission.respond；meta→full 两步反向请求；full 带 meta 的 tabId
//   SW 读到的正文含锚点与 JS 渲染行（innerText 覆盖动态内容）；标题/地址真实
//   审批卡 title=请求执行：read_current_page、detail=目标页地址；允许后结果带地址标题正文
//   拒绝轮：只有 meta 无 full、恰一次 respond、明确拒绝文案上屏、会话可继续
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { findChrome, killTree } from './lib/chrome.mjs';

const EXT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CHROME = findChrome();
const DEBUG_PORT = 9351;
const BRIDGE_PORT = 39421;
const SHOTS = join(tmpdir(), 'vela-r33-shots');
mkdirSync(SHOTS, { recursive: true });

const require = createRequire(import.meta.url);
const { WebSocketServer } = require(join(EXT_ROOT, 'bridge', 'node_modules', 'ws'));

// ---- 测试页：静态锚点 + JS 渲染行（innerText 覆盖动态内容）----
const PAGE_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>读页验收页</title></head>
<body><h1>Vela 读页 e2e</h1>
<p id="anchor">R33_PAGE_BODY_ANCHOR_7f3a 这是页面静态正文段。</p>
<script>setTimeout(function(){var d=document.createElement('p');d.id='jsline';d.textContent='R33_JS_RENDERED_LINE_k2x 这行是 JS 渲染出来的。';document.body.appendChild(d);},150);</script>
</body></html>`;
const httpd = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(PAGE_HTML);
});
const pagePort = await new Promise((r) => httpd.listen(0, '127.0.0.1', () => r(httpd.address().port)));
const PAGE_URL = `http://vela.test:${pagePort}/readpage.html`;

// ---- mock bridge：与真桥同一套帧；记录一切收到的东西供断言 ----
const rec = { hellos: [], responds: [], extRequests: [], extReplies: [], prompts: 0 };
let onRespond = null; // permission.respond 等待点
let extSeq = 0;
const extPending = new Map(); // q<n> -> resolve
const wss = new WebSocketServer({ port: BRIDGE_PORT });
wss.on('connection', (ws) => {
  const emit = (event) => ws.send(JSON.stringify({ type: 'event', sessionId: 'ms1', seq: ++extSeq, event }));
  const askExt = (op, params) => new Promise((resolve, reject) => {
    const id = `q${++extSeq}`;
    extPending.set(id, { resolve, reject });
    rec.extRequests.push({ id, op, params });
    ws.send(JSON.stringify({ type: 'request', id, op, params }));
    setTimeout(() => { if (extPending.has(id)) { extPending.delete(id); reject(new Error(`扩展没有回应 ${op}`)); } }, 15000);
  });
  ws.on('message', async (raw) => {
    const m = JSON.parse(raw.toString());
    const reply = (result) => ws.send(JSON.stringify({ id: m.id, ok: true, result }));
    // 桥→扩展反向请求的应答帧（无 op）
    if (!m.op && m.id && extPending.has(m.id)) {
      const p = extPending.get(m.id);
      extPending.delete(m.id);
      rec.extReplies.push({ id: m.id, ok: m.ok, result: m.result, error: m.error });
      if (m.ok) p.resolve(m.result ?? {});
      else p.reject(new Error(m.error?.message || '扩展错误'));
      return;
    }
    switch (m.op) {
      case 'hello':
        rec.hellos.push(m.params ?? {});
        reply({ v: 2, token: 'mock-token' }); // 旧桥行为：忽略 caps，不回显
        break;
      case 'agents.list':
        reply({ agents: [{ id: 'claude-code', name: 'Claude Code', authed: true, version: 'mock', defaultModel: 'claude-def' }, { id: 'codex', name: 'Codex CLI', authed: true, version: 'mock', defaultModel: '' }] });
        break;
      case 'session.new':
        reply({ sessionId: 'ms1' });
        break;
      case 'session.resume':
        // 第二轮起 chat-ui 走 resume：必须接住并回新 bridge 会话 id（与真桥同形）
        reply({ sessionId: 'ms1', cwd: '', workspacePath: '' });
        break;
      case 'session.prompt': {
        rec.prompts += 1;
        reply({ accepted: true });
        runReadpageTurn(emit, askExt);
        break;
      }
      case 'permission.respond':
        rec.responds.push(m.params ?? {});
        reply({ ok: true });
        if (onRespond) { const f = onRespond; onRespond = null; f(m.params?.outcome); }
        break;
      case 'session.cancel':
        reply({ ok: true });
        break;
      default:
        reply({});
    }
  });
});

// 一轮读页 turn（与真桥 handler 同形：meta → 确认 → full/deny 收场）
async function runReadpageTurn(emit, askExt) {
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
      emit({ kind: 'tool_call_update', id: 'tu1', status: 'failed', result: '用户在 Vela 中拒绝了读取当前页面。不要重复尝试读取，改用会话里已有的信息回答，或向用户说明。' });
      emit({ kind: 'message_chunk', text: '好的，本轮不读取页面，就按已有信息回答：页面这一轮没有读。' });
      emit({ kind: 'turn_end', stopReason: 'end' });
      return;
    }
    const full = await askExt('page.read', { mode: 'full', tabId: meta?.tabId });
    emit({ kind: 'tool_call_update', id: 'tu1', status: 'completed', result: `页面地址：${full?.url}\n页面标题：${full?.title}` });
    emit({ kind: 'message_chunk', text: `已读取页面「${full?.title}」（${full?.url}）。正文开头是：${String(full?.text || '').slice(0, 120)}` });
    emit({ kind: 'turn_end', stopReason: 'end' });
  } catch (e) {
    emit({ kind: 'message_chunk', text: `读页失败：${e.message}` });
    emit({ kind: 'turn_end', stopReason: 'error', error: e.message });
  }
}

const profile = mkdtempSync(join(tmpdir(), 'vela-rp-'));
const chrome = spawn(CHROME, [
  `--user-data-dir=${profile}`, `--load-extension=${EXT_ROOT}`, `--disable-extensions-except=${EXT_ROOT}`,
  `--remote-debugging-port=${DEBUG_PORT}`, '--no-first-run', '--no-default-browser-check', '--disable-sync',
  '--host-resolver-rules=MAP vela.test 127.0.0.1', '--no-proxy-server',
  '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
  'about:blank',
], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('WS 连接失败')); });
  let msgId = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (process.env.VELA_R33_DEBUG && m.method === 'Runtime.exceptionThrown') {
      console.log('[debug-exception]', (m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || '').slice(0, 400));
    }
    if (process.env.VELA_R33_DEBUG && m.method === 'Runtime.consoleAPICalled' && m.params?.type === 'error') {
      console.log('[debug-console]', m.params.args?.map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 400));
    }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result ?? m.error); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((res) => { const id = ++msgId; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  return { send, close: () => ws.close() };
}
const evalIn = async (sess, expr) => {
  const r = await sess.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r?.exceptionDetails) throw new Error('求值异常: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text).slice(0, 300));
  return r?.result?.value;
};
const shot = async (sess, file) => {
  const r = await sess.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(SHOTS, file), Buffer.from(r.data, 'base64'));
  return join(SHOTS, file);
};

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed = 1;
};

try {
  let extId = '';
  for (let i = 0; i < 40 && !extId; i++) {
    await sleep(500);
    try {
      const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
      const sw = targets.find((t) => t.type === 'service_worker' && t.url.endsWith('/src/background/service-worker.js'));
      if (sw) extId = new URL(sw.url).host;
    } catch { /* retry */ }
  }
  if (!extId) throw new Error('SW 未注册');

  // 种子（先于聊天页）：无供应商 → 新会话落 agent 引擎；mock bridge 地址
  const optTarget = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?chrome-extension://${extId}/src/options/options.html`, { method: 'PUT' })).json();
  await sleep(800);
  const optSess = await connect(optTarget.webSocketDebuggerUrl);
  await optSess.send('Runtime.enable');
  const seed = await evalIn(optSess, `(async () => {
    await chrome.storage.local.set({
      llmSettings: {
        providers: [],
        activeProviderId: '',
        agentBridge: { url: 'ws://127.0.0.1:${BRIDGE_PORT}', token: 'mock-token', defaultAgentId: 'claude-code', baseDir: '', permissionMode: 'default', model: '' },
      },
      conversations: [],
    });
    return 'ok';
  })()`);
  if (seed !== 'ok') throw new Error('种子未落 storage: ' + seed);
  optSess.close();
  await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/close/${optTarget.id}`);
  await sleep(300);

  // 开聊天页（后台）→ 再开测试页（成为活动标签）：SW 读的「活动标签」= 测试页
  const chatTarget = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?chrome-extension://${extId}/src/chatpage/chat.html`, { method: 'PUT' })).json();
  await sleep(700);
  const chat = await connect(chatTarget.webSocketDebuggerUrl);
  await chat.send('Runtime.enable');
  await chat.send('Page.enable');
  // 聊天页在后台标签页里：隐藏标签 rAF 暂停（chat-ui 的 agent 渲染 flush 全走 rAF）。
  // 垫成 setTimeout 驱动——只换调度原语，flush 本身幂等、teardown 的 cancelAnimationFrame
  // 错配成 no-op 也无害；被测的真实链路（WS/SW/渲染逻辑）不受影响
  await evalIn(chat, `window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16); 'ok'`);
  await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?${PAGE_URL}`, { method: 'PUT' })).json();
  await sleep(1200); // 测试页加载 + JS 渲染行上屏

  // 真实活动标签 = 测试页（SW tabs.query 的取值口径先验一下）
  const swTargets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json();
  const swSess = await connect(swTargets.find((t) => t.type === 'service_worker' && t.url.endsWith('/service-worker.js')).webSocketDebuggerUrl);
  await swSess.send('Runtime.enable');
  const activeUrl = await evalIn(swSess, `(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.url || '')()`);
  check('活动标签是测试页', activeUrl === PAGE_URL, activeUrl);
  swSess.close();

  // agent 下拉就绪（WS 已连上 mock bridge）
  let ready = '';
  for (let i = 0; i < 30 && !ready; i++) {
    await sleep(300);
    ready = await evalIn(chat, `(() => { const sel = document.getElementById('om-agent'); return sel && sel.options.length >= 1 ? 'ok' : ''; })()`);
  }
  if (!ready) throw new Error('agent 下拉未就绪');

  const domText = () => evalIn(chat, `document.getElementById('om-messages').textContent`);
  const permCards = () => evalIn(chat, `[...document.querySelectorAll('.om-perm')].map((c) => ({ title: c.querySelector('.om-perm-title')?.textContent || '', detail: c.querySelector('.om-perm-detail')?.textContent || '', hasAllow: !!c.querySelector('.om-perm-allow'), hasDeny: !!c.querySelector('.om-perm-deny') }))`);
  async function waitFor(pred, label, tries = 50) {
    for (let i = 0; i < tries; i++) {
      await sleep(300);
      const v = await pred();
      if (v && (!Array.isArray(v) || v.length)) return v;
    }
    if (process.env.VELA_R33_DEBUG) {
      console.log('[debug]', label, JSON.stringify({ prompts: rec.prompts, hellos: rec.hellos.length, reqs: rec.extRequests.length, replies: rec.extReplies.length, responds: rec.responds.length }));
      console.log('[debug] dom:', String(await domText()).slice(0, 300));
      console.log('[debug] live-top:', await evalIn(chat, `[...document.querySelectorAll('.om-agent-live-top')].map((t) => t.textContent.slice(0, 120)).join(' || ')`));
      console.log('[debug] items:', await evalIn(chat, `[...document.querySelectorAll('[data-item-id]')].map((i) => i.getAttribute('data-item-id') + ':' + (i.className || '').slice(0, 40)).join(' | ')`));
      console.log('[debug] toast:', String(await evalIn(chat, `[...document.querySelectorAll('.om-toast,[class*=toast]')].map((t) => t.textContent).join(' | ')`)).slice(0, 300));
    }
    throw new Error('等待超时：' + label);
  }
  const sendMsg = (text) => evalIn(chat, `(() => {
    const input = document.getElementById('om-input');
    input.value = ${JSON.stringify(text)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('om-send').click();
    return 'sent';
  })()`);

  // ---- 第 1 轮：允许 ----
  const mark0 = { hello: rec.hellos.length, responds: rec.responds.length, reqs: rec.extRequests.length };
  await sendMsg('总结一下当前页');
  const cards1 = await waitFor(permCards, '审批卡出现');
  check('审批卡出现（title=请求执行：read_current_page）', cards1.length === 1 && cards1[0].title === '请求执行：read_current_page', JSON.stringify(cards1));
  check('审批卡 detail=目标页地址（meta 取的活动标签）', cards1[0].detail === PAGE_URL, cards1[0].detail);
  check('审批卡有允许与拒绝两个按钮', cards1[0].hasAllow && cards1[0].hasDeny);
  await shot(chat, 'r33-confirm-card.png');
  const metaReq = rec.extRequests[rec.extRequests.length - 1];
  check('反向请求 meta 到达扩展（op=page.read mode=meta）', metaReq?.op === 'page.read' && metaReq?.params?.mode === 'meta', JSON.stringify(metaReq));

  await evalIn(chat, `document.querySelector('.om-perm-allow').click()`);
  const reply1 = await waitFor(async () => {
    const t = await domText();
    return t.includes('已读取页面') && t.includes('R33_PAGE_BODY_ANCHOR') ? t : '';
  }, '允许后结果上屏');
  check('结果带页面地址与标题', reply1.includes(`页面地址：${PAGE_URL}`) && reply1.includes('读页验收页'), reply1.slice(0, 160));
  check('SW 读到真实渲染后 DOM（静态锚点 + JS 渲染行）', reply1.includes('R33_JS_RENDERED_LINE_k2x'));
  await shot(chat, 'r33-tool-result.png');

  const round1Responds = rec.responds.slice(mark0.responds);
  check('整轮恰好一次 permission.respond（allow）', round1Responds.length === 1 && round1Responds[0].outcome === 'allow', JSON.stringify(round1Responds));
  const fullReply = rec.extReplies.filter((r) => r.ok && r.result?.text).pop();
  check('扩展 full 回执带 url/title/text/tabId', fullReply?.result?.url === PAGE_URL && fullReply?.result?.title === '读页验收页'
    && String(fullReply?.result?.text || '').includes('R33_PAGE_BODY_ANCHOR_7f3a') && fullReply?.result?.tabId != null, JSON.stringify({ ...fullReply?.result, text: String(fullReply?.result?.text || '').slice(0, 60) }));

  // ---- 第 2 轮：拒绝（同一会话继续发）----
  const markResponds = rec.responds.length;
  await sendMsg('再读一次这页');
  const cards2 = await waitFor(permCards, '第二轮审批卡出现');
  check('第二轮审批卡再次弹出（每次调用都确认）', cards2.length === 1 && cards2[0].detail === PAGE_URL, JSON.stringify(cards2));
  await evalIn(chat, `document.querySelector('.om-perm-deny').click()`);
  const reply2 = await waitFor(async () => {
    const t = await domText();
    return t.includes('用户在 Vela 中拒绝了读取当前页面') ? t : '';
  }, '拒绝文案上屏');
  check('拒绝返回明确中文错误并上屏（失败步骤可见）', reply2.includes('用户在 Vela 中拒绝了读取当前页面'));
  check('拒绝后 agent 回复照常上屏（会话可继续）', reply2.includes('本轮不读取页面'));
  await shot(chat, 'r33-deny-reply.png');
  const round2Responds = rec.responds.slice(markResponds);
  check('拒绝轮恰好一次 permission.respond（deny）', round2Responds.length === 1 && round2Responds[0].outcome === 'deny', JSON.stringify(round2Responds));

  // ---- 第 3 轮：拒绝后再允许，会话仍可继续 ----
  await sendMsg('第三次，读吧');
  const cards3 = await waitFor(permCards, '第三轮审批卡出现');
  check('第三轮审批卡照常出现', cards3.length === 1);
  await evalIn(chat, `document.querySelector('.om-perm-allow').click()`);
  const reply3 = await waitFor(async () => {
    const t = await domText();
    const hits = (t.match(/已读取页面/g) || []).length;
    return hits >= 2 ? t : '';
  }, '第三轮结果上屏');
  check('拒绝后同会话再允许照常读到页面', reply3.includes(PAGE_URL));

  // ---- F4：真实扩展端 hello 上报 caps.pageReadV1 ----
  check('真实扩展端 hello 上报 caps.pageReadV1=true', rec.hellos.some((h) => h?.caps?.pageReadV1 === true), JSON.stringify(rec.hellos[0]));

  console.log('截图目录：' + SHOTS);
} catch (e) {
  console.log('FAIL e2e 中途异常 — ' + e.message);
  failed = 1;
} finally {
  killTree(chrome.pid);
  httpd.close();
  wss.close();
  setTimeout(() => { try { rmSync(profile, { recursive: true, force: true }); } catch { /* Windows 句柄延迟 */ } process.exit(failed); }, 500);
}
