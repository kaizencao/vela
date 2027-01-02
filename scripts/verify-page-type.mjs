// e2e：agent 页面输入原语（r41）——page_type 真实链路。mock bridge 走「与真桥同一套帧」，
// 桥侧直接调用真实的 page-type.js handler（DI 依赖：requestExt = 经 WS 发反向请求给真扩展，
// onPermission = 发 permission_request 帧等真审批卡）——桥侧 handler / typeDetail / 恰一次确认
// 全是真代码，扩展侧 client.js → SW executeScript → injected.js typeByRef 也全真。场景：
//   ① 快照先种 ref（顺带验证快照链路不受影响）
//   ② 覆盖写入（审批卡显示明文，页上真写进去）   ③ 追加写入（clear_first=false）
//   ④ 敏感输入框：审批卡只给字符数、SECRET 全 DOM / 结果文本零出现
//   ⑤ 非 input 元素明确报 not-editable（页上不被误写）
//   ⑥ 等待信号满足   ⑦ 等待信号超时注明   ⑧ 拒绝路径 + 会话可继续（页上未被写入）
//   ⑨ Enter 提交导航：navChanged + navTo 注明旧序号失效
//   ⑩ 旧 ref 在导航后的页上明确失败（不误写别的元素）
//   ⑪ 旧扩展路径（真 handler 缺 type 位 → 升级提示上屏；配合真实扩展 hello
//      caps.pageTypeV1=true，两侧协商逻辑都被真代码覆盖）
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { findChrome, killTree } from './lib/chrome.mjs';
import {
  pageTypeHandler,
  PAGE_TYPE_DENIED_TEXT, PAGE_TYPE_UNSUPPORTED_TEXT,
} from '../bridge/agents/page-type.js';
import { pageSnapshotHandler } from '../bridge/agents/page-act.js';

const EXT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CHROME = findChrome();
const DEBUG_PORT = 9355;
const BRIDGE_PORT = 39425;
const SHOTS = join(tmpdir(), 'vela-r41-shots');
mkdirSync(SHOTS, { recursive: true });
const SECRET = 'VelaR41Secret88';
const TYPE_PLAIN = 'Vela 搜索词';
const TYPE_APPEND = 'APPEND47';
const WAIT_OK = 'R41_WAIT_OK_7d3';
const WAIT_NEVER = 'R41_NEVER_9z9';

const require = createRequire(import.meta.url);
const { WebSocketServer } = require(join(EXT_ROOT, 'bridge', 'node_modules', 'ws'));

const resultText = (r) => (r?.content?.[0]?.text ?? '');

// ---- 测试页：文本输入一应俱全（带 label 的搜索框 / 敏感验证码 textarea / 普通按钮）----
const PAGE_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>r41 输入验收页</title></head>
<body><h1>Vela r41 页面输入 e2e</h1>
<p id="anchor">R41_PAGE_ANCHOR_3f7 页面静态正文段。</p>
<p><label>站内搜索 <input id="q" type="text" aria-label="站内搜索" style="width:220px;height:26px;"></label> <span id="qout"></span></p>
<p><label>验证码 <textarea id="code" placeholder="请输入短信验证码" style="width:220px;height:60px;"></textarea></label></p>
<p><button id="go" type="button">普通按钮</button></p>
<p><label>勾选框 <input id="cb" type="checkbox"></label></p>
<script>
var q = document.getElementById('q');
q.addEventListener('input', function () {
  setTimeout(function () { document.getElementById('qout').textContent = '${WAIT_OK} 已回显'; }, 300);
});
q.addEventListener('keydown', function (e) {
  if (e.key === 'Enter') setTimeout(function () { location.href = '/typed.html?q=' + encodeURIComponent(q.value); }, 60);
});
</script>
</body></html>`;
const TYPED_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>r41 提交落点页</title></head>
<body><h1>提交落点</h1><p id="tp">R41_TYPED_ANCHOR_9a1 这是提交后的落点页正文。</p>
<p><label>落点验证码 <textarea id="code2" placeholder="请输入短信验证码" style="width:220px;height:60px;"></textarea></label></p>
<script>
var code2 = document.getElementById('code2');
code2.addEventListener('keydown', function (e) {
  if (e.key === 'Enter') setTimeout(function () { location.href = '/typed.html?code=' + encodeURIComponent(code2.value); }, 60);
});
</script>
</body></html>`;

const httpd = createServer((req, res) => {
  const body = req.url.startsWith('/typed.html') ? TYPED_HTML : PAGE_HTML;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(body);
});
const pagePort = await new Promise((r) => httpd.listen(0, '127.0.0.1', () => r(httpd.address().port)));
const PAGE_URL = `http://vela.test:${pagePort}/r41.html`;
const TYPED_URL = `http://vela.test:${pagePort}/typed.html?q=${encodeURIComponent('导航词')}`;

// ---- mock bridge：与真桥同一套帧；桥侧 handler 用真 page-type.js 代码 ----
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
    caps: { pageRead: true, shot: true, act: true, type: true, refContract: true, ...over.caps },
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
        // ref 从页面上的 data-om-ref 现读（快照先种过 ref），不猜序号
        const refFor = async (id) => {
          const r = await evalIn(pageSess, `document.getElementById('${id}')?.getAttribute('data-om-ref')`);
          return r ? `#${String(r).replace(/^omx-/, '')}` : '';
        };
        // r43 B04：模型面引用的是任务级 external 整数（快照回执 na.entries 换算行），不是页内
        // data-om-ref（omx-<innerN>）——首个快照两者巧合相等，同任务第二个快照起分叉（external
        // 任务内永不复用，innerN 每批从 1 重编）。按真桥同源规则换算：读元素 data-om-ref 拿
        // innerN，再从最近一次快照 do 回执的 na.entries 取该 innerN 的 external。引用旧 external
        // 会解析到旧批条目、被主帧文档复核确定性拒绝（场景⑩钉的就是这个）
        const refForExt = async (id) => {
          const r = await evalIn(pageSess, `document.getElementById('${id}')?.getAttribute('data-om-ref')`);
          const innerN = Number(String(r || '').replace(/^omx-/, '')) || 0;
          const snaps = rec.extReplies.filter((x) => x.ok && x.result?.na?.entries);
          const last = snaps[snaps.length - 1];
          const ext = last?.result?.na?.entries?.find((e) => Number(e?.n) === innerN)?.external;
          return Number.isInteger(ext) && ext > 0 ? `#${ext}` : '';
        };
        if (text.includes('旧扩展也输入')) {
          // 旧扩展路径：真 handler + 缺 type 位 → 升级提示（UNSUPPORTED 先例），零反向请求零确认
          await runToolTurn('tu-old', 'page_type', () => pageTypeHandler(depsFor({ caps: { type: false } }), { ref: '#1', text: 'x' }));
        } else if (text.includes('快照一下这页')) {
          await runToolTurn('tu-snap', 'page_snapshot_interactive', () => pageSnapshotHandler(depsFor({ caps: { type: false } }), {}));
        } else if (text.includes('输入覆盖')) {
          await runToolTurn('tu-over', 'page_type', async () => pageTypeHandler(depsFor(), { ref: await refFor('q'), text: TYPE_PLAIN }));
        } else if (text.includes('输入追加')) {
          await runToolTurn('tu-app', 'page_type', async () => pageTypeHandler(depsFor(), { ref: await refFor('q'), text: TYPE_APPEND, clear_first: false }));
        } else if (text.includes('敏感提交')) {
          // R2-05 方案 A 实链：敏感写入审批后照执行、Enter → GET /typed.html?code=<值>，地址
          // 出口只留 origin（回显链由内核 note 驱动的 formatter 截断）。本 turn 同时钉「落点页
          // 第二次快照后引用 external 编号」的证据链：refForExt 按模型面换算行取号（refFor 会
          // 错引旧批 #1、落 doc-changed 拒绝——mock 一度踩过这个坑）
          await runToolTurn('tu-sens-submit', 'page_type', async () => pageTypeHandler(depsFor(), { ref: await refForExt('code2'), text: SECRET, submit: true }));
        } else if (text.includes('敏感')) {
          await runToolTurn('tu-sens', 'page_type', async () => pageTypeHandler(depsFor(), { ref: await refFor('code'), text: SECRET }));
        } else if (text.includes('输入到按钮')) {
          await runToolTurn('tu-btn', 'page_type', async () => pageTypeHandler(depsFor(), { ref: await refFor('go'), text: 'abc' }));
        } else if (text.includes('输入到勾选框')) {
          await runToolTurn('tu-cb', 'page_type', async () => pageTypeHandler(depsFor(), { ref: await refFor('cb'), text: 'x' }));
        } else if (text.includes('输入并等待')) {
          await runToolTurn('tu-wait', 'page_type', async () => pageTypeHandler(depsFor(), { ref: await refFor('q'), text: '等待', wait_text: WAIT_OK }));
        } else if (text.includes('不会出现')) {
          await runToolTurn('tu-tmo', 'page_type', async () => pageTypeHandler(depsFor(), { ref: await refFor('q'), text: '超时', wait_text: WAIT_NEVER, wait_ms: 200 }));
        } else if (text.includes('输入拒绝轮')) {
          await runToolTurn('tu-deny', 'page_type', async () => pageTypeHandler(depsFor(), { ref: await refFor('q'), text: '拒绝词' }));
        } else if (text.includes('回车提交')) {
          await runToolTurn('tu-sub', 'page_type', async () => pageTypeHandler(depsFor(), { ref: await refFor('q'), text: '导航词', submit: true }));
        } else if (text.includes('旧序号输入')) {
          await runToolTurn('tu-stale', 'page_type', () => pageTypeHandler(depsFor(), { ref: '#3', text: '迟到' }));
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

const profile = mkdtempSync(join(tmpdir(), 'vela-r41-'));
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
    if (process.env.VELA_R41_DEBUG && m.method === 'Runtime.exceptionThrown') {
      console.log('[debug-exception]', (m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || '').slice(0, 400));
    }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result ?? m.error); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((res) => { const id = ++msgId; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  return { send, close: () => ws.close() };
}
let pageSess = null; // 测试页会话（refFor 用；导航换页后不再用）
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

  // 开聊天页（后台）→ 再开测试页（成为活动标签）：被写入的「活动标签」= 测试页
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

  // 测试页会话（断言写入真的发生在页面上 / 现读 data-om-ref）
  pageSess = await connect((await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json`)).json())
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
    if (process.env.VELA_R41_DEBUG) {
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
  const lastCard = async () => (await permCards()).slice(-1)[0] || {};
  const qValue = () => evalIn(pageSess, `document.getElementById('q').value`);

  // ---- 场景 ①：快照先种 ref ----
  await sendMsg('快照一下这页');
  const cards1 = await waitFor(permCards, '快照审批卡出现');
  check('快照审批卡出现', cards1.length === 1 && cards1[0].title === '请求执行：page_snapshot_interactive', JSON.stringify(cards1));
  await clickCard('.om-perm-allow');
  await waitFor(async () => {
    const t = await domText();
    return t.includes('（可交互元素共') ? t : '';
  }, '快照结果上屏');
  const refQ = await evalIn(pageSess, `document.getElementById('q')?.getAttribute('data-om-ref')`);
  const refCode = await evalIn(pageSess, `document.getElementById('code')?.getAttribute('data-om-ref')`);
  const refGo = await evalIn(pageSess, `document.getElementById('go')?.getAttribute('data-om-ref')`);
  check('快照给三个目标都种了 ref', !!refQ && !!refCode && !!refGo, JSON.stringify({ refQ, refCode, refGo }));
  // r43 C 包 + B06：快照轮 tool_result 落定后有交付提交（na.delivery.commit，成功回执）——
  // 后续写入轮的身份核对全靠这份权威交付集
  check('快照轮 tool_result 后交付提交（tu-snap，成功回执）',
    rec.extRequests.some((r) => r.op === 'na.delivery.commit' && r.params?.toolUseId === 'tu-snap' && r.params?.ok === true),
    JSON.stringify(rec.extRequests.filter((r) => r.op === 'na.delivery.commit').map((r) => r.params)));

  // ---- 场景 ②：覆盖写入（审批卡只给字符数，B14 写入预览全量掩码）----
  const mark2 = rec.responds.length;
  const reqMark2 = rec.extRequests.length;
  await sendMsg('输入覆盖搜索框');
  const cards2 = await waitFor(permCards, '覆盖写入审批卡出现');
  const c2 = cards2[cards2.length - 1];
  check('写入审批卡 title=请求执行：page_type', c2.title === '请求执行：page_type', JSON.stringify(cards2));
  check('审批卡带反查到的目标元素与字符数，不回显写入原文（B14）',
    c2.detail.includes(`向页面输入框写入 ${refQ}`)
    && c2.detail.includes('目标元素：<input>「站内搜索」')
    && c2.detail.includes(`将写入 ${TYPE_PLAIN.length} 个字符（内容不展示）`)
    && !c2.detail.includes(TYPE_PLAIN), c2.detail);
  await shot(chat, 'r41-type-card.png');
  await clickCard('.om-perm-allow');
  const reply2 = await waitFor(async () => {
    const t = await domText();
    return t.includes(`已写入 ${TYPE_PLAIN.length} 个字符到 <input>「站内搜索」`) ? t : '';
  }, '覆盖写入结果上屏');
  check('页上真的写进去了（覆盖式）', (await qValue()) === TYPE_PLAIN, await qValue());
  check('结果注明当前页地址', reply2.includes(`（页面：${PAGE_URL}）`), reply2.slice(-200));
  const reqs2 = rec.extRequests.slice(reqMark2);
  // 写入轮不 stage 快照（真桥 claude.js 只对带 staging 关联的快照轮提交）——meta → do 两步，
  // 没有交付提交
  check('meta→do 两步反向请求，do 钉 meta 的 tabId 且 ref 归一（写入轮无交付提交）',
    reqs2.length === 2 && reqs2[0].op === 'page.type' && reqs2[0].params.mode === 'meta'
    && reqs2[1].params.mode === 'do' && reqs2[1].params.ref === String(refQ).replace('#', 'omx-')
    && reqs2[1].params.tabId != null
    && reqs2[1].params.clearFirst === true && reqs2[1].params.submit === false,
    JSON.stringify(reqs2.map((r) => ({ op: r.op, mode: r.params?.mode, ref: r.params?.ref, tabId: r.params?.tabId }))));
  check('覆盖轮恰好一次 permission.respond（allow）', roundResponds(mark2).length === 1 && roundResponds(mark2)[0].outcome === 'allow', JSON.stringify(roundResponds(mark2)));

  // ---- 场景 ③：追加写入（clear_first=false）----
  await sendMsg('输入追加不覆盖');
  await waitFor(permCards, '追加写入审批卡出现');
  check('追加卡注明保留已有内容', (await lastCard()).detail.includes('保留输入框已有内容，追加写入'), (await lastCard()).detail);
  await clickCard('.om-perm-allow');
  await waitFor(async () => {
    const t = await domText();
    return t.includes(`已写入 ${TYPE_APPEND.length} 个字符到 <input>「站内搜索」`) ? t : '';
  }, '追加写入结果上屏');
  check('页上值=原值+追加', (await qValue()) === TYPE_PLAIN + TYPE_APPEND, await qValue());

  // ---- 场景 ④：敏感输入框——审批卡只给字符数，SECRET 零出现 ----
  const mark4 = rec.responds.length;
  await sendMsg('输入敏感验证码框');
  const c4 = await waitFor(async () => {
    const c = await lastCard();
    return c.title === '请求执行：page_type' ? c : '';
  }, '敏感框审批卡出现');
  check('敏感框审批卡只给字符数不显示内容（红线）',
    c4.detail.includes(`将写入 ${SECRET.length} 个字符（内容不展示）`) && !c4.detail.includes(SECRET), c4.detail);
  check('敏感框审批卡带行内标注、目标不带引号文本（textarea 的 text=已有内容，r41 复审第 2 条）',
    c4.detail.includes('目标元素：<textarea>（这是敏感输入框）') && !c4.detail.includes('「'), c4.detail);
  await shot(chat, 'r41-sensitive-card.png');
  await clickCard('.om-perm-allow');
  // r43 R2-05（方案 A 拆分）：敏感框审批后照写入（掩码 + 审批 + 零回显）——桥路径
  // sensitiveHardReject=false，内核不再注入层硬拒；敏感信号转脱敏注记随回执带回，结果文本
  // 只给字符数与敏感标注（修复前 B04 曾把敏感硬拒带给桥路径：写入在注入层被拒、
  // blocked_by_policy 上屏——违反方案 A，本轮恢复写入链）
  const WROTE_LINE = `已写入 ${SECRET.length} 个字符到 <textarea>（这是敏感输入框）`;
  const reply4 = await waitFor(async () => {
    const t = await domText();
    return t.includes(WROTE_LINE) ? t.slice(t.lastIndexOf(WROTE_LINE)) : '';
  }, '敏感框写入结果上屏');
  check('敏感写入照执行（方案 A：审批后可写），结果只给字符数与敏感标注',
    reply4.includes(WROTE_LINE), reply4.slice(-300));
  check('结果文本零原文（展示面掩码不变）', !reply4.includes(SECRET), reply4.slice(-200));
  check('页上敏感框真的写进去了', (await evalIn(pageSess, `document.getElementById('code').value`)) === SECRET, await evalIn(pageSess, `document.getElementById('code').value`));
  check('SECRET 全 DOM 零出现（写入值在 textarea value，不进文本节点；展示面零回显）', !(await allDom()).includes(SECRET));
  check('敏感框轮恰好一次 permission.respond', roundResponds(mark4).length === 1 && roundResponds(mark4)[0].outcome === 'allow', JSON.stringify(roundResponds(mark4)));

  // ---- 场景 ⑤：非 input 元素明确报 not-editable（页上不被误写）----
  await sendMsg('输入到按钮上');
  await waitFor(permCards, '按钮写入审批卡出现');
  check('按钮卡显示目标元素与字符数（审批照常，执行才拦；B14 写入行只给字符数）', (await lastCard()).detail.includes('目标元素：<button>「普通按钮」') && (await lastCard()).detail.includes(`将写入 ${'abc'.length} 个字符（内容不展示）`) && !(await lastCard()).detail.includes('将写入：「abc」'), (await lastCard()).detail);
  await clickCard('.om-perm-allow');
  const reply5 = await waitFor(async () => {
    const t = await domText();
    return t.includes('输入执行失败') && t.includes('page_type 只支持 input 与 textarea') ? t : '';
  }, 'not-editable 报错上屏');
  check('页上按钮未被误写', (await evalIn(pageSess, `document.getElementById('go').textContent`)) === '普通按钮');

  // ---- 场景 ⑤b：checkbox 拒写（input 子类型白名单，r41 复审第 3 条）----
  // S2（复审第 2 轮）：先布防再拒写——原生 checkbox 的 value setter 可改提交值而 checked 仍
  // false，单看 checked 不够；input/change 事件计数钉「拒写发生在任何 setter / 事件之前」
  await evalIn(pageSess, `(() => {
    const cb = document.getElementById('cb');
    cb.value = 'cb-original-4711';
    window.__cbEvents = 0;
    cb.addEventListener('input', () => { window.__cbEvents += 1; });
    cb.addEventListener('change', () => { window.__cbEvents += 1; });
    return 'armed';
  })()`);
  await sendMsg('输入到勾选框上');
  await waitFor(permCards, '勾选框审批卡出现');
  await clickCard('.om-perm-allow');
  const reply5b = await waitFor(async () => {
    const t = await domText();
    // 场景 ⑤ 的按钮拒写已在屏上：等拒写文案出现第 2 次（勾选框这次的）再断言
    return t.split('该元素不是文本输入框').length - 1 >= 2 ? t : '';
  }, '勾选框拒写上屏');
  check('checkbox 走 not-editable 中文报错', reply5b.includes('该元素不是文本输入框（page_type 只支持 input 与 textarea）'));
  check('页上勾选框未被误写', (await evalIn(pageSess, `document.getElementById('cb').checked`)) === false);
  check('checkbox value 未被改（S2：value setter 可改提交值而 checked 仍 false）',
    (await evalIn(pageSess, `document.getElementById('cb').value`)) === 'cb-original-4711');
  check('input/change 事件零派发（S2：拒写发生在任何 setter 之前）', (await evalIn(pageSess, `window.__cbEvents`)) === 0);

  // ---- 场景 ⑥：等待信号满足（审批卡不画等待参数，沿 click 卡先例）----
  await sendMsg('输入并等待回显');
  await waitFor(permCards, '等待审批卡出现');
  await clickCard('.om-perm-allow');
  const reply6 = await waitFor(async () => {
    const t = await domText();
    return t.includes('已写入') && t.includes('；等待信号已满足') ? t : '';
  }, '等待满足结果上屏');
  check('页上回显真的出现（等待的是页内真信号）', (await evalIn(pageSess, `document.getElementById('qout').textContent`)).includes(WAIT_OK));

  // ---- 场景 ⑦：等待信号超时注明 ----
  await sendMsg('输入等一个不会出现的文本');
  await waitFor(permCards, '超时轮审批卡出现');
  await clickCard('.om-perm-allow');
  const reply7 = await waitFor(async () => {
    const t = await domText();
    return t.includes('；等待信号超时（目标内容可能没加载出来）') ? t : '';
  }, '等待超时结果上屏');
  check('超时注明不报错（写入本身成功）', reply7.includes(`已写入 2 个字符到 <input>「站内搜索」`), reply7.slice(-200));
  check('页上值=覆盖写入的「超时」', (await qValue()) === '超时', await qValue());

  // ---- 场景 ⑧：拒绝路径 + 会话可继续（页上未被写入）----
  const mark8 = rec.responds.length;
  await sendMsg('输入拒绝轮');
  await waitFor(permCards, '拒绝轮审批卡出现');
  await clickCard('.om-perm-deny');
  const reply8 = await waitFor(async () => {
    const t = await domText();
    return t.includes('用户在 Vela 中拒绝了这次页面输入') ? t : '';
  }, '拒绝文案上屏');
  check('拒绝返回明确中文错误并上屏', reply8.includes('用户在 Vela 中拒绝了这次页面输入'));
  check('页上未被写入（还是「超时」）', (await qValue()) === '超时', await qValue());
  check('拒绝轮恰好一次 permission.respond（deny）', roundResponds(mark8).length === 1 && roundResponds(mark8)[0].outcome === 'deny', JSON.stringify(roundResponds(mark8)));

  // ---- 场景 ⑨：Enter 提交导航（navChanged + navTo 注明旧序号失效）----
  const mark9 = rec.responds.length;
  await sendMsg('回车提交搜索');
  const c9 = await waitFor(async () => {
    const c = await lastCard();
    return c.title === '请求执行：page_type' ? c : '';
  }, '提交轮审批卡出现');
  check('提交卡注明 Enter 语义与跳转后果', c9.detail.includes('写入后将按 Enter 提交') && c9.detail.includes('旧快照序号失效'), c9.detail);
  await clickCard('.om-perm-allow');
  const reply9 = await waitFor(async () => {
    const t = await domText();
    return t.includes(`本次输入把当前页导航到了 ${TYPED_URL}`) ? t : '';
  }, '导航注明上屏');
  check('提交结果带已写入 + Enter + 导航 + 旧序号失效',
    reply9.includes(`已写入 3 个字符到 <input>「站内搜索」`)
    && reply9.includes('；已派发 Enter 提交')
    && reply9.includes('旧快照序号已失效') && reply9.includes('重新 page_snapshot_interactive'), reply9.slice(-400));
  check('活动标签真的跳到了落点页', (await activeUrl()) === TYPED_URL, await activeUrl());
  const doReply9 = rec.extReplies.filter((r) => r.ok && r.result?.typedLen !== undefined).pop();
  check('do 回执带 navChanged/navTo 与 typedLen',
    doReply9?.result?.navChanged === true && doReply9?.result?.navTo === TYPED_URL && doReply9?.result?.typedLen === 3,
    JSON.stringify(doReply9?.result));
  check('提交轮恰好一次 permission.respond', roundResponds(mark9).length === 1 && roundResponds(mark9)[0].outcome === 'allow', JSON.stringify(roundResponds(mark9)));
  await shot(chat, 'r41-submit-nav.png');

  // ---- 场景 ⑩：旧 ref 在导航后的页上明确失败（不误写别的元素）----
  await sendMsg('用旧序号输入一下');
  const c10 = await waitFor(async () => {
    const c = await lastCard();
    return c.title === '请求执行：page_type' ? c : '';
  }, '旧序号审批卡出现');
  check('旧序号卡注明找不到对应元素（反查失败不拦审批）', c10.detail.includes('快照序号已找不到对应元素'), c10.detail);
  await clickCard('.om-perm-allow');
  // r43 B04：do 在真输入前做主帧换代复核——换文档后的旧序号走确定性 stale-generation
  //（doc-changed），不再落旧路径注入后的「ref 已过期」（与 verify-page-act 场景④续同口径）
  const reply10 = await waitFor(async () => {
    const t = await domText();
    return t.includes('输入执行失败') && t.includes('页面已跳转或已更换文档') ? t : '';
  }, '旧序号失败上屏');
  check('旧序号明确报错（会话未挂）', reply10.includes('输入执行失败'), reply10.slice(-200));

  // ---- 场景 ⑪：旧扩展路径（真 handler 缺 type 位 → 升级提示上屏）----
  const mark11 = rec.responds.length;
  const reqMark11 = rec.extRequests.length;
  await sendMsg('旧扩展也输入一下');
  const reply11 = await waitFor(async () => {
    const t = await domText();
    return t.includes('不支持页面快照、点击与输入') ? t : '';
  }, '旧扩展升级提示上屏');
  check('升级提示上屏（UNSUPPORTED 文案）', reply11.includes(PAGE_TYPE_UNSUPPORTED_TEXT.slice(0, 30)), reply11.slice(-200));
  check('旧扩展路径零反向请求零确认', rec.extRequests.length === reqMark11 && rec.responds.length === mark11);

  // ---- 场景 ⑨b：敏感框 submit 实链（R2-05 方案 A 恢复：写入 + Enter → 真实 GET 导航）----
  // 桥路径敏感写入审批后照执行；查询串回显链由「内核 note → 全地址只留 origin」截断：落点
  // 地址带 ?code=<SECRET>，结果文本只给 origin。先重新快照种 ref（落点页自己的敏感验证码框）。
  await sendMsg('快照一下这页');
  await waitFor(async () => {
    const c = await lastCard();
    return c.title === '请求执行：page_snapshot_interactive' ? c : '';
  }, '落点页快照审批卡出现');
  await clickCard('.om-perm-allow');
  await waitFor(async () => {
    const t = await domText();
    return t.split('（可交互元素共').length - 1 >= 2 ? t : '';
  }, '落点页快照结果上屏');
  const urlBefore9b = await activeUrl();
  await sendMsg('敏感提交落点验证码');
  const c9b = await waitFor(async () => {
    const c = await lastCard();
    return c.title === '请求执行：page_type'
      && c.detail.includes(`将写入 ${SECRET.length} 个字符（内容不展示）`)
      && c.detail.includes('写入后将按 Enter 提交') ? c : '';
  }, '敏感提交审批卡出现');
  check('敏感提交卡只给字符数零原文（红线，审批面不变）',
    c9b.detail.includes(`将写入 ${SECRET.length} 个字符（内容不展示）`) && !c9b.detail.includes(SECRET), c9b.detail);
  await clickCard('.om-perm-allow');
  const WROTE_LINE9B = `已写入 ${SECRET.length} 个字符到 <textarea>（这是敏感输入框）`;
  const reply9b = await waitFor(async () => {
    const t = await domText();
    // 锚定到本轮消息之后取尾段——④ 的写入行在 DOM 里渲染两份（步骤行 + 结果块），按全局
    // 次数等会在本轮还没回执时就误匹配
    const tail = t.slice(t.lastIndexOf('敏感提交落点验证码'));
    return tail.includes(WROTE_LINE9B) ? tail.slice(tail.lastIndexOf(WROTE_LINE9B)) : '';
  }, '敏感提交写入结果上屏');
  check('敏感提交照执行（方案 A）：已写入 + Enter + 导航注明',
    reply9b.includes(WROTE_LINE9B)
    && reply9b.includes('已派发 Enter 提交')
    && reply9b.includes(`导航到了 http://vela.test:${pagePort}。若是整页跳转`), reply9b.slice(-400));
  check('查询串零回显：结果文本只有 origin、零 SECRET 零查询参数',
    !reply9b.includes(SECRET) && !reply9b.includes('?code='), reply9b.slice(-300));
  const after9b = await activeUrl();
  check('Enter 真的派发：落点页整页跳转到带查询串的地址（页面自己的 GET 链）',
    after9b === `http://vela.test:${pagePort}/typed.html?code=${encodeURIComponent(SECRET)}`, `${urlBefore9b} -> ${after9b}`);
  const doReply9b = rec.extReplies.filter((x) => x.ok && x.result?.navChanged !== undefined).pop();
  check('do 回执带 navChanged=true 与 typedLen', doReply9b?.result?.navChanged === true && doReply9b?.result?.typedLen === SECRET.length, JSON.stringify(doReply9b?.result));

  // ---- 协商对账：真实扩展端 hello 上报 type 位 ----
  check('真实扩展端 hello 上报 caps.pageTypeV1=true', rec.hellos.some((h) => h?.caps?.pageTypeV1 === true), JSON.stringify(rec.hellos[0]));
  check('拒绝文案常量与 e2e 断言一致（防措辞漂移）', PAGE_TYPE_DENIED_TEXT.includes('拒绝了这次页面输入'));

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
