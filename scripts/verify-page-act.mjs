// e2e：agent 页面操作原语（r40）——page_snapshot_interactive / page_click 真实链路。
// mock bridge 走「与真桥同一套帧」，且桥侧直接调用真实的 page-act.js handler（DI 依赖：
// requestExt = 经 WS 发反向请求给真扩展，onPermission = 发 permission_request 帧等真审批卡）——
// 桥侧 handler / 格式化 / 恰一次确认全是真代码，扩展侧 client.js → SW executeScript →
// injected.js 页内核也全真。规格七场景：
//   ① 快照编号 + 敏感掩码（真实密码值全 DOM 零出现）
//   ② 点击 + 等待信号满足   ③ 同页链接拦截注明（页面不动）
//   ④ navigate 真跳 + 旧序号失效注明   ⑤ 新标签页拦截关闭注明
//   ⑥ 拒绝路径 + 会话可继续   ⑦ 旧扩展路径（真 handler 带 caps 缺 act → 升级提示上屏；
//      配合真实扩展 hello caps.pageActV1=true，两侧协商逻辑都被真代码覆盖）
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { findChrome, killTree } from './lib/chrome.mjs';
import {
  pageSnapshotHandler, pageClickHandler,
  PAGE_SNAPSHOT_DENIED_TEXT, PAGE_CLICK_DENIED_TEXT, PAGE_ACT_UNSUPPORTED_TEXT,
} from '../bridge/agents/page-act.js';

const EXT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CHROME = findChrome();
const DEBUG_PORT = 9354;
const BRIDGE_PORT = 39424;
const SHOTS = join(tmpdir(), 'vela-r40-shots');
mkdirSync(SHOTS, { recursive: true });
const SECRET = 'VelaR40Secret99';

const require = createRequire(import.meta.url);
const { WebSocketServer } = require(join(EXT_ROOT, 'bridge', 'node_modules', 'ws'));

const resultText = (r) => (r?.content?.[0]?.text ?? '');

// ---- 测试页：交互元素一应俱全（密码框 / 等待按钮 / 同页链接 / 锚点 / 开新窗按钮）----
const PAGE_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>r40 操作验收页</title></head>
<body><h1>Vela r40 页面操作 e2e</h1>
<p id="anchor">R40_PAGE_ANCHOR_5b1 页面静态正文段。</p>
<p><input type="password" id="pw" value="${SECRET}" style="width:180px;height:26px;"></p>
<p><button id="load" type="button">加载内容</button> <span id="loadout"></span></p>
<p><a id="detail" href="/act2.html">查看详情</a> <a id="foot" href="#foot-sec">页内锚点</a></p>
<p><button id="pop" type="button">开新窗口</button></p>
<div id="foot-sec">R40_FOOT_SECTION</div>
<script>
document.getElementById('load').addEventListener('click', function () {
  setTimeout(function () { document.getElementById('loadout').textContent = 'R40_WAIT_OK_9c2 内容已加载'; }, 300);
});
document.getElementById('pop').addEventListener('click', function () {
  window.open('/r40new.html', '_blank');
});
</script>
</body></html>`;
const ACT2_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>r40 第二页</title></head>
<body><h1>第二页</h1><p id="a2">R40_ACT2_ANCHOR_8d4 导航落点页正文。</p>
<p><button id="load2" type="button">加载内容</button> <span id="loadout2"></span></p>
<script>document.getElementById('load2').addEventListener('click', function () {
  setTimeout(function () { document.getElementById('loadout2').textContent = 'R40_WAIT_OK_9c2 内容已加载'; }, 300);
});</script>
</body></html>`;
const NEW_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>r40 新标签页</title></head>
<body><p>R40_NEW_TAB_ANCHOR_1f8 这个新标签页应当被点击护栏关掉。</p></body></html>`;

const httpd = createServer((req, res) => {
  const body = req.url === '/act2.html' ? ACT2_HTML : req.url === '/r40new.html' ? NEW_HTML : PAGE_HTML;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
});
const pagePort = await new Promise((r) => httpd.listen(0, '127.0.0.1', () => r(httpd.address().port)));
const PAGE_URL = `http://vela.test:${pagePort}/r40.html`;
const ACT2_URL = `http://vela.test:${pagePort}/act2.html`;
const NEW_URL = `http://vela.test:${pagePort}/r40new.html`;
const WAIT_TEXT = 'R40_WAIT_OK_9c2';

// ---- mock bridge：与真桥同一套帧；桥侧 handler 用真 page-act.js 代码 ----
const rec = { hellos: [], responds: [], extRequests: [], extReplies: [], turns: 0 };
let extWs = null; // 当前扩展连接（单连接假设与真桥一致）
let onRespond = null; // permission.respond 等待点
let permSeq = 0;
let extSeq = 0;
const extPending = new Map(); // q<n> -> {resolve, reject, timer}

const emit = (event) => extWs?.send(JSON.stringify({ type: 'event', sessionId: 'ms1', seq: ++extSeq, event }));

// 反向请求（server.js requestExt 同形：超时 reject，failText 定制桥侧超时文案）
function askExt(op, params, timeoutMs = 12000, failText = null) {
  return new Promise((resolve, reject) => {
    const id = `q${++extSeq}`;
    const timer = setTimeout(() => {
      if (extPending.has(id)) { extPending.delete(id); reject(new Error(failText || `扩展没有在 ${Math.round(timeoutMs / 1000)} 秒内回应 ${op}`)); }
    }, timeoutMs);
    extPending.set(id, { resolve, reject, timer });
    rec.extRequests.push({ id, op, params });
    extWs.send(JSON.stringify({ type: 'request', id, op, params }));
  });
}

// 真桥的 DI 装配（caps / requestExt / 执行授权通道 / 身份关联——连接级闭包，与 bridge/server.js
// + claude.js 同构）。r43 修复 B06 身份严格：mock 桥同真桥一样带全身份链（refContract 能力位 +
// taskId + toolUseId + swGen 代次），快照 staging 经 deliveryRecord 落账、tool_result 落定后
// 提交进 SW 权威交付集（na.delivery.commit，失败轮 ok:false 丢弃）
const stagingByToolUse = new Map(); // toolUseId → 快照 staging 关联（deliveryRecord.record 落）
let swGenCur = ''; // 桥侧当前代次（快照回执带回）
let curToolUseId = ''; // 当前 turn 的 tool_use_id（deliveryCtx 读）
function depsFor(over = {}) {
  return {
    caps: { pageRead: true, shot: true, act: true, refContract: true, ...over.caps },
    requestExt: (op, params, timeoutMs, failText) => askExt(op, params, timeoutMs, failText),
    naTaskId: 'e2t',
    deliveryCtx: () => curToolUseId,
    deliverySwGen: () => swGenCur,
    deliveryRecord: { record: (id, rec) => { stagingByToolUse.set(id, rec); if (rec?.swGen) swGenCur = String(rec.swGen); } },
    onPermissionWithGrant: ({ title, detail }) => new Promise((resolve) => {
      emit({ kind: 'permission_request', requestId: `p${++permSeq}`, title, detail });
      onRespond = resolve;
      setTimeout(() => resolve({ ok: false, outcome: 'timeout' }), 30000);
    }),
    consumeGrant: () => true,
  };
}

// 一轮工具 turn：真 handler → tool_call_update 上屏 → turn_end
async function runToolTurn(toolId, title, run) {
  rec.turns += 1;
  curToolUseId = toolId;
  try {
    emit({ kind: 'session_info', agentSessionId: 'mock-as-1' });
    emit({ kind: 'tool_call', id: toolId, title, ts: Date.now(), parentId: '' });
    const r = await run();
    // 与真桥 claude.js 同款：tool_result 落定后把本轮快照 staging 提交（或失败丢弃）
    const st = stagingByToolUse.get(toolId);
    if (st) {
      try { await askExt('na.delivery.commit', { taskId: st.taskId, toolUseId: toolId, ok: !!(r && !r.isError), swGen: st.swGen }); } catch {}
    }
    emit({ kind: 'tool_call_update', id: toolId, status: r.isError ? 'failed' : 'completed', result: resultText(r) });
    emit({ kind: 'message_chunk', text: r.isError ? '这一步没做成，就按上面的说明来。' : '已按你的要求操作页面，详情看上面的步骤结果。' });
    emit({ kind: 'turn_end', stopReason: r.isError ? 'error' : 'end' });
  } catch (e) {
    emit({ kind: 'message_chunk', text: `操作失败：${e.message}` });
    emit({ kind: 'turn_end', stopReason: 'error', error: e.message });
  }
}

// 从最近一次快照 full 回执里按文本找序号（场景不硬编码 #n）
function refOf(text, tag) {
  const full = [...rec.extReplies].reverse().find((r) => r.ok && Array.isArray(r.result?.items));
  const it = full?.result.items.find((i) => (!tag || i.tag === tag) && String(i.text || '').includes(text));
  return it ? `#${it.n}` : '';
}

const wss = new WebSocketServer({ port: BRIDGE_PORT });
wss.on('connection', (ws) => {
  extWs = ws;
  ws.on('message', async (raw) => {
    const m = JSON.parse(raw.toString());
    const reply = (result) => ws.send(JSON.stringify({ id: m.id, ok: true, result }));
    // 桥→扩展反向请求的应答帧（无 op）
    if (!m.op && m.id && extPending.has(m.id)) {
      const p = extPending.get(m.id);
      extPending.delete(m.id);
      clearTimeout(p.timer);
      rec.extReplies.push({ id: m.id, ok: m.ok, result: m.result, error: m.error });
      if (m.ok) p.resolve(m.result ?? {});
      else {
        const e = new Error(m.error?.message || '扩展错误');
        e.code = m.error?.code;
        // 与真桥 server.js 同形：D6 错误协议字段挂上 Error（handler 据 e.deterministic === true
        // 判「扩展结构化明确回执」；缺这些字段会误走桥侧超时分支）
        if (m.error?.deterministic === true) {
          e.reason = m.error.reason;
          e.deterministic = true;
          e.dispatchState = m.error.dispatchState;
          if (m.error.navCode) e.navCode = m.error.navCode;
        }
        p.reject(e);
      }
      return;
    }
    switch (m.op) {
      case 'hello':
        rec.hellos.push(m.params ?? {});
        // 与真桥 server.js 同形：hello 应答带 refContractV1 能力位（扩展侧 _bridgeCaps 四象限判定）
        reply({ v: 2, token: 'mock-token', caps: { refContractV1: true } });
        break;
      case 'agents.list':
        reply({ agents: [{ id: 'claude-code', name: 'Claude Code', authed: true, version: 'mock', defaultModel: 'claude-def' }] });
        break;
      case 'session.new':
        reply({ sessionId: 'ms1' });
        break;
      case 'session.resume':
        reply({ sessionId: 'ms1', cwd: '', workspacePath: '' });
        break;
      case 'session.prompt': {
        rec.turns += 1;
        reply({ accepted: true });
        const text = String(m.params?.text || '');
        if (text.includes('旧扩展')) {
          // 旧扩展路径：真 handler + 缺 act 位 → 升级提示（UNSUPPORTED 先例），零反向请求零确认
          await runToolTurn('tu-old', 'page_snapshot_interactive', () => pageSnapshotHandler({ ...depsFor(), caps: { pageRead: true, shot: true } }, {}));
        } else if (text.includes('快照')) {
          await runToolTurn('tu-snap', 'page_snapshot_interactive', () => pageSnapshotHandler(depsFor(), {}));
        } else if (text.includes('点一下加载')) {
          await runToolTurn('tu-wait', 'page_click', () => pageClickHandler(depsFor(), { ref: refOf('加载内容', 'button'), wait_text: WAIT_TEXT }));
        } else if (text.includes('拦一下详情')) {
          await runToolTurn('tu-held', 'page_click', () => pageClickHandler(depsFor(), { ref: refOf('查看详情', 'a') }));
        } else if (text.includes('开新窗口钮')) {
          await runToolTurn('tu-pop', 'page_click', () => pageClickHandler(depsFor(), { ref: refOf('开新窗口', 'button') }));
        } else if (text.includes('再点一次加载')) {
          await runToolTurn('tu-deny', 'page_click', () => pageClickHandler(depsFor(), { ref: refOf('加载内容', 'button') }));
        } else if (text.includes('导航模式点详情')) {
          await runToolTurn('tu-nav', 'page_click', () => pageClickHandler(depsFor(), { ref: refOf('查看详情', 'a'), on_same_tab: 'navigate' }));
        } else if (text.includes('旧序号')) {
          await runToolTurn('tu-stale', 'page_click', () => pageClickHandler(depsFor(), { ref: '#3' }));
        } else {
          await runToolTurn('tu-unknown', 'noop', async () => ({ content: [{ type: 'text', text: '（mock bridge 不认识这句）' }] }));
        }
        break;
      }
      case 'permission.respond':
        rec.responds.push(m.params ?? {});
        reply({ ok: true });
        // r43 B 包 grant 分路：allow 回执行授权形状（{ok, grantTicket}），其余按拒绝收口
        if (onRespond) { const f = onRespond; onRespond = null; f(String(m.params?.outcome || '') === 'allow' ? { ok: true, grantTicket: `g-${++permSeq}` } : { ok: false, outcome: m.params?.outcome }); }
        break;
      case 'session.cancel':
        reply({ ok: true });
        break;
      default:
        reply({});
    }
  });
});

const profile = mkdtempSync(join(tmpdir(), 'vela-r40-'));
const chrome = spawn(CHROME, [
  `--user-data-dir=${profile}`, `--load-extension=${EXT_ROOT}`, `--disable-extensions-except=${EXT_ROOT}`,
  `--remote-debugging-port=${DEBUG_PORT}`, '--no-first-run', '--no-default-browser-check', '--disable-sync',
  '--host-resolver-rules=MAP vela.test 127.0.0.1', '--no-proxy-server', '--disable-popup-blocking',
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
    if (process.env.VELA_R40_DEBUG && m.method === 'Runtime.exceptionThrown') {
      console.log('[debug-exception]', (m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || '').slice(0, 400));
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

  // 开聊天页（后台）→ 再开测试页（成为活动标签）：被点击的「活动标签」= 测试页
  const chatTarget = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?chrome-extension://${extId}/src/chatpage/chat.html`, { method: 'PUT' })).json();
  await sleep(700);
  const chat = await connect(chatTarget.webSocketDebuggerUrl);
  await chat.send('Runtime.enable');
  await chat.send('Page.enable');
  // 聊天页在后台标签页里：隐藏标签 rAF 暂停（渲染 flush 全走 rAF），垫成 setTimeout 驱动
  await evalIn(chat, `window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16); 'ok'`);
  await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/new?${PAGE_URL}`, { method: 'PUT' })).json();
  await sleep(1200);

  // 活动标签与 SW 会话（断言活动页地址用）
  const swSess = await connect((await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json())
    .find((t) => t.type === 'service_worker' && t.url.endsWith('/service-worker.js')).webSocketDebuggerUrl);
  await swSess.send('Runtime.enable');
  const activeUrl = () => evalIn(swSess, `(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.url || '')()`);
  check('活动标签是测试页', (await activeUrl()) === PAGE_URL, await activeUrl());

  // 测试页会话（断言点击真的发生在页面上）
  const pageSess = await connect((await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json())
    .find((t) => t.type === 'page' && t.url === PAGE_URL).webSocketDebuggerUrl);
  await pageSess.send('Runtime.enable');

  let ready = '';
  for (let i = 0; i < 30 && !ready; i++) {
    await sleep(300);
    ready = await evalIn(chat, `(() => { const sel = document.getElementById('om-agent'); return sel && sel.options.length >= 1 ? 'ok' : ''; })()`);
  }
  if (!ready) throw new Error('agent 下拉未就绪');

  const domText = () => evalIn(chat, `document.getElementById('om-messages').textContent`);
  const allDom = () => evalIn(chat, `document.documentElement.textContent`);
  const permCards = () => evalIn(chat, `[...document.querySelectorAll('.om-perm')].map((c) => ({ title: c.querySelector('.om-perm-title')?.textContent || '', detail: c.querySelector('.om-perm-detail')?.textContent || '', hasAllow: !!c.querySelector('.om-perm-allow'), hasDeny: !!c.querySelector('.om-perm-deny') }))`);
  async function waitFor(pred, label, tries = 50) {
    for (let i = 0; i < tries; i++) {
      await sleep(300);
      const v = await pred();
      if (v && (!Array.isArray(v) || v.length)) return v;
    }
    if (process.env.VELA_R40_DEBUG) {
      console.log('[debug]', label, JSON.stringify({ turns: rec.turns, hellos: rec.hellos.length, reqs: rec.extRequests.length, replies: rec.extReplies.length, responds: rec.responds.length }));
      console.log('[debug] dom:', String(await domText()).slice(0, 400));
      console.log('[debug] reqs:', JSON.stringify(rec.extRequests.slice(-4)));
      console.log('[debug] replies:', JSON.stringify(rec.extReplies.slice(-3)));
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
  const clickCard = (pick) => evalIn(chat, `(() => { const c = [...document.querySelectorAll('.om-perm')].pop(); (c.querySelector('${pick}')).click(); return 'ok'; })()`);
  const roundResponds = (mark) => rec.responds.slice(mark);

  // ---- 场景 ①：快照编号 + 敏感掩码 ----
  const mark1 = rec.responds.length;
  const reqMark1 = rec.extRequests.length;
  await sendMsg('快照一下这页');
  const cards1 = await waitFor(permCards, '快照审批卡出现');
  check('审批卡出现（title=请求执行：page_snapshot_interactive）', cards1.length === 1 && cards1[0].title === '请求执行：page_snapshot_interactive', JSON.stringify(cards1));
  check('审批卡 detail=目标页地址（meta 取的活动标签）', cards1[0].detail === PAGE_URL, cards1[0].detail);
  await shot(chat, 'r40-snapshot-card.png');
  await clickCard('.om-perm-allow');
  // r43 C 包 na 世界：模型面文本用外部整数编号，用法提示是「编号在本任务内有效」
  //（旧协议提示「用 page_click…引用序号」只在无 na 快照出现——本场景带全身份链）
  const reply1 = await waitFor(async () => {
    const t = await domText();
    return t.includes('（可交互元素共') && t.includes('编号在本任务内有效') ? t : '';
  }, '快照结果上屏');
  check('快照结果带编号行 / 总数尾注 / na 用法提示', /#\d+ </.test(reply1) && reply1.includes(`（可交互元素共`) && reply1.includes('编号在本任务内有效'), reply1.slice(0, 200));
  check('敏感输入框值隐藏 + 行内标注（PS-3）', reply1.includes('（已隐藏）') && reply1.includes('这是敏感输入框'), reply1.slice(0, 300));
  check('真实密码值全 DOM 零出现', !(await allDom()).includes(SECRET));
  check('整轮恰好一次 permission.respond（allow）', roundResponds(mark1).length === 1 && roundResponds(mark1)[0].outcome === 'allow', JSON.stringify(roundResponds(mark1)));
  const reqs1 = rec.extRequests.slice(reqMark1);
  // r43 C 包 + B06：na 世界里 tool_result 落定后 runToolTurn 追加一次交付提交（na.delivery.commit，
  // 与真桥 claude.js 同形）——反向请求序列是 meta → full → commit 三步
  check('meta→full→commit 三步反向请求，full 钉 meta 的 tabId，commit 带成功回执',
    reqs1.length === 3 && reqs1[0].op === 'page.snapshot' && reqs1[0].params.mode === 'meta'
    && reqs1[1].params.mode === 'full' && reqs1[1].params.tabId != null
    && reqs1[1].params.tabId === rec.extReplies.find((r) => r.id === reqs1[1].id)?.result?.tabId
    && reqs1[2].op === 'na.delivery.commit' && reqs1[2].params.ok === true
    && reqs1[2].params.toolUseId === 'tu-snap',
    JSON.stringify(reqs1.map((r) => ({ op: r.op, mode: r.params?.mode, tabId: r.params?.tabId }))));

  // ---- 场景 ②：点击 + 等待信号满足 ----
  const mark2 = rec.responds.length;
  const reqMark2 = rec.extRequests.length;
  await sendMsg('点一下加载按钮');
  const cards2 = await waitFor(() => permCards(), '点击审批卡出现');
  check('点击审批卡带反查到的元素与等待说明', cards2.length === 1
    && cards2[0].title === '请求执行：page_click'
    && cards2[0].detail.includes('目标元素：<button>「加载内容」')
    && cards2[0].detail.includes(`点击后等待文本出现：${WAIT_TEXT}`), cards2[0].detail);
  await clickCard('.om-perm-allow');
  // r43 B06 链上屏：na 回执带外部整数 → 结果行展示模型引用的编号（#外部号）——
  // 首次 na 快照内外编号同域，用 refOf 拿到的序号断言「引用编号 ↔ 回执编号」同一条链
  const btnRef = refOf('加载内容', 'button');
  const reply2 = await waitFor(async () => {
    const t = await domText();
    return t.includes(`已点击 ${btnRef}`) && t.includes('；等待信号已满足') ? t : '';
  }, '点击结果上屏');
  const doReply2 = rec.extReplies.filter((r) => r.ok && r.result?.clicked !== undefined).pop();
  check('do 回执带 clicked 与 wait.ok（扩展真点了真等到）', doReply2?.result?.clicked?.includes('加载内容') && doReply2?.result?.wait?.ok === true, JSON.stringify(doReply2?.result));
  const pageWait = await evalIn(pageSess, `document.getElementById('loadout').textContent`);
  check('等待文本真的出现在测试页上', pageWait.includes(WAIT_TEXT), pageWait);
  check('点击轮恰好一次 permission.respond（allow）', roundResponds(mark2).length === 1 && roundResponds(mark2)[0].outcome === 'allow', JSON.stringify(roundResponds(mark2)));

  // ---- 场景 ③：同页链接拦截注明（原页面不动）----
  const mark3 = rec.responds.length;
  await sendMsg('拦一下详情链接');
  await waitFor(() => permCards(), '拦截审批卡出现');
  check('拦截卡注明链接去向与默认拦截语义', (await permCards()).slice(-1)[0]?.detail.includes('链接指向') && (await permCards()).slice(-1)[0]?.detail.includes('同页链接默认拦截跳转'), (await permCards()).slice(-1)[0]?.detail);
  await clickCard('.om-perm-allow');
  const reply3 = await waitFor(async () => {
    const t = await domText();
    return t.includes('（已拦截同页跳转，当前页保持不动）') ? t : '';
  }, '拦截结果上屏');
  check('结果注明链接地址且不代读内容', reply3.includes(`链接地址：${ACT2_URL}`) && reply3.includes('本轮不代读链接内容'), reply3.slice(-300));
  check('do 回执带 heldNav', rec.extReplies.filter((r) => r.ok && r.result?.heldNav !== undefined).pop()?.result?.heldNav === ACT2_URL);
  check('当前页没有动（仍是测试页）', (await activeUrl()) === PAGE_URL, await activeUrl());
  check('拦截轮恰好一次 permission.respond', roundResponds(mark3).length === 1 && roundResponds(mark3)[0].outcome === 'allow', JSON.stringify(roundResponds(mark3)));

  // ---- 场景 ⑤：新标签页拦截关闭注明（规格顺序：在 navigate 真跳之前）----
  const mark5 = rec.responds.length;
  await sendMsg('开新窗口钮点一下');
  await waitFor(() => permCards(), '新窗审批卡出现');
  await clickCard('.om-perm-allow');
  const reply5 = await waitFor(async () => {
    const t = await domText();
    return t.includes(`已拦截并关闭新标签页：${NEW_URL}`) ? t : '';
  }, '新标签拦截结果上屏');
  const doReply5 = rec.extReplies.filter((r) => r.ok && r.result?.newTabs !== undefined).pop();
  check('do 回执 newTabs.closed 含新标签地址', Array.isArray(doReply5?.result?.newTabs?.closed) && doReply5.result.newTabs.closed.includes(NEW_URL), JSON.stringify(doReply5?.result?.newTabs));
  check('点击后当前页仍是测试页', (await activeUrl()) === PAGE_URL, await activeUrl());
  check('新窗轮恰好一次 permission.respond', roundResponds(mark5).length === 1, JSON.stringify(roundResponds(mark5)));
  await shot(chat, 'r40-newtab-result.png');

  // ---- 场景 ⑥：拒绝路径 + 会话可继续 ----
  const mark6 = rec.responds.length;
  await sendMsg('再点一次加载按钮');
  await waitFor(() => permCards(), '拒绝轮审批卡出现');
  await clickCard('.om-perm-deny');
  const reply6 = await waitFor(async () => {
    const t = await domText();
    return t.includes('用户在 Vela 中拒绝了这次页面点击') ? t : '';
  }, '拒绝文案上屏');
  check('拒绝返回明确中文错误并上屏', reply6.includes('用户在 Vela 中拒绝了这次页面点击'));
  check('拒绝轮恰好一次 permission.respond（deny）', roundResponds(mark6).length === 1 && roundResponds(mark6)[0].outcome === 'deny', JSON.stringify(roundResponds(mark6)));

  // ---- 场景 ④：navigate 真跳 + 旧快照序号失效注明（拒绝后的下一轮，会话已证明可继续）----
  const mark4 = rec.responds.length;
  await sendMsg('导航模式点详情链接');
  const cards4 = await waitFor(() => permCards(), '导航审批卡出现');
  check('navigate 卡注明真跳与序号失效', cards4.slice(-1)[0]?.detail.includes('本次点击将导航当前页到该链接'), cards4.slice(-1)[0]?.detail);
  await clickCard('.om-perm-allow');
  const reply4 = await waitFor(async () => {
    const t = await domText();
    return t.includes(`本次点击把当前页导航到了 ${ACT2_URL}`) ? t : '';
  }, '导航结果上屏');
  check('真跳后注明旧快照序号失效', reply4.includes('旧快照序号已失效') && reply4.includes('重新 page_snapshot_interactive'), reply4.slice(-300));
  check('活动标签真的跳到了第二页', (await activeUrl()) === ACT2_URL, await activeUrl());
  check('navigate 轮恰好一次 permission.respond', roundResponds(mark4).length === 1 && roundResponds(mark4)[0].outcome === 'allow', JSON.stringify(roundResponds(mark4)));

  // ---- 场景 ④ 续：旧序号在跳转后的页上明确失败（不误点别的元素）----
  // r43 B04：失败模式升级——do 在副作用之前核主帧文档身份（探当前 documentId ≠ 快照登记
  // 文档 → 确定性 stale-generation/doc-changed），不再依赖页内裸 DOM 查找的「ref 已过期」文案
  const mark7 = rec.responds.length;
  await sendMsg('用旧序号 #3 点一下');
  const cards7 = await waitFor(() => permCards(), '旧序号审批卡出现');
  check('旧序号卡注明找不到对应元素（反查失败不拦审批）', cards7.slice(-1)[0]?.detail.includes('快照序号已找不到对应元素'), cards7.slice(-1)[0]?.detail);
  await clickCard('.om-perm-allow');
  const reply7 = await waitFor(async () => {
    const t = await domText();
    return t.includes('点击执行失败') && t.includes('页面已跳转') ? t : '';
  }, '旧序号失败上屏');
  check('旧序号在换文档后按主帧换代确定性拒绝（零点击接触）', reply7.includes('点击执行失败') && reply7.includes('页面已跳转或已更换文档'), reply7.slice(-300));
  check('旧序号轮恰一次 respond', roundResponds(mark7).length === 1 && roundResponds(mark7)[0].outcome === 'allow', JSON.stringify(roundResponds(mark7)));

  // ---- 场景 ⑦：旧扩展路径（真 handler + 缺 act 位 → 升级提示上屏）----
  const mark8 = rec.responds.length;
  const reqMark8 = rec.extRequests.length;
  await sendMsg('旧扩展也快照一下');
  const reply8 = await waitFor(async () => {
    const t = await domText();
    return t.includes('不支持页面快照与点击') ? t : '';
  }, '旧扩展升级提示上屏');
  check('升级提示上屏（UNSUPPORTED 文案）', reply8.includes(PAGE_ACT_UNSUPPORTED_TEXT.slice(0, 30)), reply8.slice(-200));
  check('旧扩展路径零反向请求零确认', rec.extRequests.length === reqMark8 && rec.responds.length === mark8);

  // ---- 协商对账：真实扩展端 hello 上报 act 位（与场景⑦共同盖住两侧兼容矩阵）----
  check('真实扩展端 hello 上报 caps.pageActV1=true', rec.hellos.some((h) => h?.caps?.pageActV1 === true), JSON.stringify(rec.hellos[0]));
  check('拒绝文案常量与 e2e 断言一致（防措辞漂移）', PAGE_CLICK_DENIED_TEXT.includes('拒绝了这次页面点击') && PAGE_SNAPSHOT_DENIED_TEXT.includes('拒绝了'));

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
