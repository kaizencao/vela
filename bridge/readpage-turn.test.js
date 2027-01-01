// 读页全链路集成测试（r33）：node readpage-turn.test.js
// 进程内真 server + 真 hub + 真 claude 适配器（setQueryForTests 换假 query 模拟 CLI），
// ws 客户端扮演扩展（hello 带 caps），逐项钉死：
//   default 档恰一次确认（canUseTool 对本工具名放行、handler 内置确认出唯一的 permission_request）
//   桥→扩展反向请求 page.read：meta→确认→full，id 配对、tabId 钉住
//   拒绝返回明确中文错误、会话可继续
//   旧扩展（hello 无 caps）：工具自报不可用，零反向请求、零确认
//   bypass 档恰一次确认（假 CLI 不调 canUseTool、钩子对本工具空入参直通）
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createHub } from './turn.js';
import { startServer } from './server.js';
import { VELA_EXTENSION_ID } from './known-extensions.js';
import { setQueryForTests } from './agents/claude.js';
import { PAGE_SERVER_NAME, PAGE_TOOL_NAME, PAGE_TOOL_FULL_NAME } from './agents/page-tool.js';

const assert = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) process.exitCode = 1;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TOKEN = 't-' + 'y'.repeat(40);
const KNOWN_ORIGIN = `chrome-extension://${VELA_EXTENSION_ID}`;
const PAGE_URL = 'https://vela.test/readpage';
const PAGE_TITLE = '读页测试页';
const PAGE_TEXT = '这是页面正文第一段。'.repeat(20);

const hub = createHub();
const { httpServer } = await startServer({ port: 0, token: TOKEN, hub, bridgeVersion: 'test' });
const PORT = httpServer.address().port;
const URL = `ws://127.0.0.1:${PORT}`;

// ---- 假 query：模拟 CLI 调用挂载的读页工具 ----
const script = { mode: 'default', calls: [] };
setQueryForTests(async function* ({ options }) {
  const call = { canUseTool: 0, hookRan: false, outText: '', isError: false };
  script.calls.push(call);
  // mcpServers 是记录（key=server 名）——与生产装配同形（探针实证：数组下标会当 key，工具名变 mcp__0__…）
  const entry = options.mcpServers?.[PAGE_SERVER_NAME]?.instance?._registeredTools?.[PAGE_TOOL_NAME];
  if (!entry) {
    call.outText = '（读页工具未挂载）';
    yield { type: 'result', subtype: 'success', result: call.outText };
    return;
  }
  const runHooks = async () => {
    for (const g of options.hooks?.PreToolUse ?? []) {
      for (const fn of g.hooks ?? []) {
        call.hookRan = true;
        const r = await fn({ tool_name: PAGE_TOOL_FULL_NAME, tool_input: {} }, 'tu1', {});
        if (r?.hookSpecificOutput?.permissionDecision === 'deny') return false;
      }
    }
    return true;
  };
  if (script.mode === 'bypass') {
    // bypass 档 CLI 跳过 canUseTool，只跑 PreToolUse 钩子
    if (!(await runHooks())) {
      call.outText = '（钩子拒绝）';
      yield { type: 'result', subtype: 'success', result: call.outText };
      return;
    }
  } else if (typeof options.canUseTool === 'function') {
    call.canUseTool += 1;
    const perm = await options.canUseTool(PAGE_TOOL_FULL_NAME, {});
    if (perm?.behavior !== 'allow') {
      call.outText = '（canUseTool 拒绝）';
      yield { type: 'result', subtype: 'success', result: call.outText };
      return;
    }
  }
  const out = await entry.handler({}, { sessionId: 'fake' });
  call.outText = out?.content?.[0]?.text ?? '';
  call.isError = !!out.isError;
  yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: PAGE_TOOL_FULL_NAME, input: {} }] } };
  yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: call.isError, content: call.outText }] } };
  yield { type: 'result', subtype: 'success', result: 'done' };
});

// ---- 扮演扩展的 ws 客户端 ----
const rawSend = (ws, obj) => ws.send(JSON.stringify(obj));
function rawReq(ws, op, params, id = 'r' + Math.random().toString(36).slice(2)) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`响应超时：${op}`)), 8000);
    const onMsg = (raw) => {
      let m;
      try { m = JSON.parse(String(raw)); } catch { return; }
      if (m.id !== id) return;
      ws.off('message', onMsg);
      clearTimeout(timer);
      resolve(m);
    };
    ws.on('message', onMsg);
    rawSend(ws, { id, op, params });
  });
}
const req = async (ws, op, params) => {
  const m = await rawReq(ws, op, params);
  if (!m.ok) throw new Error(m.error?.message || 'bridge 错误');
  return m.result;
};

// 事件收集 + 轮询等待（从 mark 起找，防拿到上一轮的）
function collector(ws) {
  const events = [];
  ws.on('message', (raw) => {
    try {
      const m = JSON.parse(String(raw));
      if (m.type === 'event') events.push(m);
    } catch { /* 非 JSON 帧 */ }
  });
  return events;
}
function waitFor(events, mark, kind, timeoutMs = 8000) {
  const hit = events.slice(mark).find((e) => e.event.kind === kind);
  if (hit) return Promise.resolve(hit);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { clearInterval(iv); reject(new Error('等事件超时：' + kind)); }, timeoutMs);
    const iv = setInterval(() => {
      const hit = events.slice(mark).find((e) => e.event.kind === kind);
      if (hit) { clearTimeout(timer); clearInterval(iv); resolve(hit); }
    }, 20);
  });
}

// 反向请求自动应答器：记录收到的帧，meta/full 按脚本回
function wireReverse(ws, answers, seen) {
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(String(raw)); } catch { return; }
    if (m.type !== 'request') return;
    seen.push(m);
    if (m.params?.mode === 'meta') rawSend(ws, { id: m.id, ok: true, result: answers.meta });
    else if (m.params?.mode === 'full') rawSend(ws, { id: m.id, ok: true, result: answers.full });
    else rawSend(ws, { id: m.id, ok: false, error: { code: 'bad-mode', message: `未知 mode: ${m.params?.mode}` } });
  });
}

// caps: falsy（null）= 不带 caps 模拟旧扩展；缺省/带对象 = 新扩展
async function openExt({ caps = { pageReadV1: true } } = {}) {
  const ws = new WebSocket(URL, { origin: KNOWN_ORIGIN });
  await once(ws, 'open');
  const params = { token: TOKEN, v: 2 };
  if (caps) params.caps = caps;
  const res = await rawReq(ws, 'hello', params);
  if (!res.ok) throw new Error('hello 失败');
  return ws;
}

// 发一轮并走完确认，返回这一轮的切片事件
async function turn(ws, events, sessionId, text, outcome) {
  const mark = events.length;
  const pr = req(ws, 'session.prompt', { sessionId, text });
  const ask = await waitFor(events, mark, 'permission_request');
  await req(ws, 'permission.respond', { sessionId, requestId: ask.event.requestId, outcome });
  const r = await pr;
  await waitFor(events, mark, 'turn_end');
  await sleep(30); // busy 复位落定
  return { r, ask, slice: events.slice(mark) };
}

// ---- 1. hello 加法协商：r43 C 包起响应带回 caps（双向协商，四态交叉表「旧桥+新扩展」
// 判定依据=桥 hello 响应缺 refContractV1）；token 照旧不回显 ----
{
  const ws = new WebSocket(URL, { origin: KNOWN_ORIGIN }); // 全新连接，只发一次 hello
  await once(ws, 'open');
  const res = await rawReq(ws, 'hello', { token: TOKEN, v: 2, caps: { pageReadV1: true } });
  assert('hello 带 caps 正常握手', res.ok === true && res.result?.v === 2 && typeof res.result?.bridgeVersion === 'string');
  assert('hello 响应带回 refContractV1 caps（双向协商），token 不回显', res.result?.caps?.refContractV1 === true && res.result?.token === undefined);
  ws.close();
}

// ---- 2. default 档：恰一次确认 + 反向请求 meta→full + tabId 钉住 ----
const seen = [];
const answers = { meta: { url: PAGE_URL, title: PAGE_TITLE, tabId: 42 }, full: { url: PAGE_URL, title: PAGE_TITLE, tabId: 42, text: PAGE_TEXT, truncated: false } };
{
  const ws = await openExt();
  const events = collector(ws);
  wireReverse(ws, answers, seen);
  const { sessionId } = await req(ws, 'session.new', { agentId: 'claude-code' });
  const { ask, slice } = await turn(ws, events, sessionId, '总结这一页', 'allow');
  const call = script.calls[script.calls.length - 1];
  const asks = slice.filter((e) => e.event.kind === 'permission_request');
  assert('default 档恰好一次确认', asks.length === 1);
  assert('确认卡 title=工具名 detail=目标页地址', ask.event.title === PAGE_TOOL_NAME && ask.event.detail === PAGE_URL, JSON.stringify(ask.event));
  assert('canUseTool 被调一次（对本工具名放行，不产生确认）', call.canUseTool === 1);
  assert('桥→扩展反向请求两步 meta→full', seen.length === 2
    && seen[0].op === 'page.read' && seen[0].params?.mode === 'meta'
    && seen[1].params?.mode === 'full', JSON.stringify(seen.map((s) => s.params)));
  assert('反向请求 id 是 q 前缀', /^q\d+$/.test(seen[0].id) && /^q\d+$/.test(seen[1].id));
  assert('full 读按 meta 回的 tabId 钉住', seen[1].params?.tabId === 42);
  assert('工具结果带地址标题正文', call.outText.includes(`页面地址：${PAGE_URL}`)
    && call.outText.includes(`页面标题：${PAGE_TITLE}`) && call.outText.includes('这是页面正文第一段'));
  assert('成功路径非错误', call.isError === false);
  const toolResult = slice.find((e) => e.event.kind === 'tool_call_update' && e.event.status === 'completed');
  assert('tool_result 正常回流（completed）', !!toolResult && String(toolResult.event.result || '').includes(PAGE_URL));
  ws.close();
}

// ---- 3. 拒绝：明确中文错误，会话继续 ----
{
  const ws = await openExt();
  const events = collector(ws);
  wireReverse(ws, answers, []);
  const { sessionId } = await req(ws, 'session.new', { agentId: 'claude-code' });
  const { slice } = await turn(ws, events, sessionId, '再读一次', 'deny');
  const call = script.calls[script.calls.length - 1];
  assert('拒绝返回明确中文错误（isError）', call.isError === true && call.outText.includes('用户在 Vela 中拒绝了读取当前页面'), call.outText.slice(0, 60));
  assert('拒绝轮也有且只有一次确认', slice.filter((e) => e.event.kind === 'permission_request').length === 1);
  const failed = slice.find((e) => e.event.kind === 'tool_call_update' && e.event.status === 'failed');
  assert('拒绝的工具结果按失败回流', !!failed);
  // 会话可继续：再跑一轮照常完成
  script.calls.length = 0;
  const { slice: slice2 } = await turn(ws, events, sessionId, '第三次', 'allow');
  assert('拒绝后同一会话可继续', slice2.some((e) => e.event.kind === 'turn_end' && e.event.stopReason === 'end')
    && script.calls[0]?.outText.includes(PAGE_URL));
  ws.close();
}

// ---- 4. 旧扩展（无 caps）：工具自报不可用，零反向请求零确认 ----
{
  const ws = await openExt({ caps: null }); // 不带 caps：模拟旧扩展
  const events = collector(ws);
  wireReverse(ws, answers, seen);
  const mark = seen.length;
  const { sessionId } = await req(ws, 'session.new', { agentId: 'claude-code' });
  const markEv = events.length;
  await req(ws, 'session.prompt', { sessionId, text: '读一下这页' });
  await waitFor(events, markEv, 'turn_end');
  const call = script.calls[script.calls.length - 1];
  assert('旧扩展：读页工具不挂载（CLI 侧根本看不到，模型不会调）', call.outText.includes('（读页工具未挂载）'), call.outText.slice(0, 30));
  assert('旧扩展：零反向请求', seen.length === mark);
  assert('旧扩展：零确认（不弹卡）', events.slice(markEv).filter((e) => e.event.kind === 'permission_request').length === 0);
  ws.close();
}

// ---- 5. bypass 档：CLI 跳过 canUseTool，确认仍恰一次 ----
{
  const ws = await openExt();
  const events = collector(ws);
  wireReverse(ws, answers, []);
  const { sessionId } = await req(ws, 'session.new', { agentId: 'claude-code', permissionMode: 'bypassPermissions' });
  script.mode = 'bypass';
  const { ask, slice } = await turn(ws, events, sessionId, '自动放行下读这页', 'allow');
  script.mode = 'default';
  const call = script.calls[script.calls.length - 1];
  assert('bypass 档钩子跑了且直通（空入参无本机地址）', call.hookRan === true);
  assert('bypass 档 CLI 不调 canUseTool', call.canUseTool === 0);
  assert('bypass 档恰好一次确认', slice.filter((e) => e.event.kind === 'permission_request').length === 1);
  assert('bypass 档确认同样展示目标页地址', ask.event.title === PAGE_TOOL_NAME && ask.event.detail === PAGE_URL);
  assert('bypass 档读到正文', call.outText.includes('这是页面正文第一段') && call.isError === false);
  ws.close();
}

console.log('readpage-turn.test.js 完成');
process.exit(process.exitCode || 0);
