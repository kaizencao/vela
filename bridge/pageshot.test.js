// r35 读页自动降级链测试：node pageshot.test.js
// 单元（纯函数 + handler 假依赖）：
//   parseCaps 的 shot 三态（true / 缺失 / 类型不对）与 PAGE_SHOT_CAP 拼写
//   阈值边界：199 触发 / 200 不触发 / 已截断（truncated=true）永不触发（正文长短都不触发）
//   结果拼装：≥200 与 r33 逐字节一致（零 page.shot）；过少 + 图 → [text, image] 两块、
//            base64 无 data: 前缀、说明带转述锚点；过少 + 旧扩展 → 纯文本注明；截图失败 → 纯文本注明原因
// 集成（真 server + 假 query，readpage-turn.test.js 同款装配）：
//   新桥+新扩展：过少正文恰发一次 page.shot 反向帧（q 前缀 id、tabId 钉住），工具结果带图
//   新桥+旧扩展：零 page.shot 帧，工具结果纯文本注明
//   hello 容忍未知 caps 字段（旧桥+新扩展加法协商不崩）
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createHub } from './turn.js';
import { startServer } from './server.js';
import { VELA_EXTENSION_ID } from './known-extensions.js';
import { setQueryForTests } from './agents/claude.js';
import {
  PAGE_SERVER_NAME, PAGE_TOOL_NAME, PAGE_TOOL_FULL_NAME,
  PAGE_SHOT_OP, PAGE_SHOT_CAP, PAGE_SHOT_TRIGGER_MIN, PAGE_SHOT_LEGACY_TEXT, PAGE_SHOT_NOTE_TEXT,
  parseCaps, formatPageReadResult, readCurrentPageHandler,
} from './agents/page-tool.js';

const assert = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) process.exitCode = 1;
};

// ==================== 单元 ====================

// ---- caps：shot 三态 ----
{
  assert('PAGE_SHOT_CAP 拼写', PAGE_SHOT_CAP === 'pageShotV1');
  assert('shot caps true 判支持', parseCaps({ pageShotV1: true }).shot === true);
  assert('shot caps 缺失判不支持', parseCaps({ pageReadV1: true }).shot === false
    && parseCaps(undefined).shot === false && parseCaps(null).shot === false);
  assert('shot caps 类型不对判不支持', parseCaps({ pageShotV1: 'yes' }).shot === false
    && parseCaps({ pageShotV1: 1 }).shot === false);
  assert('双 caps 都认', parseCaps({ pageReadV1: true, pageShotV1: true }).pageRead === true
    && parseCaps({ pageReadV1: true, pageShotV1: true }).shot === true);
  assert('阈值常量 200', PAGE_SHOT_TRIGGER_MIN === 200);
}

// ---- handler 阈值边界与结果拼装（假依赖）----
const SHOT_B64 = 'iVBORw0KGgoFAKE';
function makeDeps({
  caps = { pageRead: true, shot: true },
  full = { url: 'https://example.test/p', title: '例页', tabId: 7, text: '短正文', truncated: false },
  fullErr = null, shotData = SHOT_B64, shotErr = null,
} = {}) {
  const calls = { meta: 0, full: 0, shot: 0, shotParams: [], asked: 0 };
  const deps = {
    caps,
    requestExt: async (op, params) => {
      if (op === 'page.read') {
        if (params?.mode === 'meta') { calls.meta += 1; return { url: full.url, title: full.title, tabId: full.tabId }; }
        if (params?.mode === 'full') {
          calls.full += 1;
          if (fullErr) throw fullErr;
          return { url: full.url, title: full.title, tabId: full.tabId, text: full.text, truncated: full.truncated };
        }
      }
      if (op === PAGE_SHOT_OP) {
        calls.shot += 1;
        calls.shotParams.push(params);
        if (shotErr) throw shotErr;
        return shotData == null ? {} : { data: shotData, bytes: 123 };
      }
      throw new Error(`unexpected op ${op}`);
    },
    onPermission: async () => { calls.asked += 1; return 'allow'; },
  };
  return { deps, calls };
}
const blocks = (r) => r?.content ?? [];
const blockText = (r) => blocks(r).filter((b) => b.type === 'text').map((b) => b.text).join('\n');

{
  // 正文 ≥200：与 r33 逐字节一致，零 page.shot
  const long = '字'.repeat(200);
  const { deps, calls } = makeDeps({ full: { url: 'u2', title: 't2', tabId: 7, text: long, truncated: false } });
  const r = await readCurrentPageHandler(deps, {});
  assert('恰好 200 不触发兜底（零 page.shot）', calls.shot === 0, JSON.stringify(calls));
  assert('≥200 与 r33 逐字节一致', blocks(r).length === 1 && blockText(r) === formatPageReadResult({ url: 'u2', title: 't2', text: long, truncated: false }));
  const longer = '词'.repeat(201);
  const r2 = await readCurrentPageHandler(makeDeps({ full: { url: 'u2', title: 't2', tabId: 7, text: longer, truncated: false } }).deps, {});
  assert('201 不触发兜底', blocks(r2).length === 1 && !blockText(r2).includes('截屏'));
}
{
  // 199（trim 后 <200）：恰发一次 page.shot，tabId 钉住，结果 [text, image]
  const short = '字'.repeat(199) + ' '; // trim 后 199
  const { deps, calls } = makeDeps({ full: { url: 'u3', title: 't3', tabId: 9, text: short, truncated: false } });
  const r = await readCurrentPageHandler(deps, {});
  assert('trim 后 199 触发恰一次 page.shot', calls.shot === 1, JSON.stringify(calls));
  assert('page.shot 钉 meta 的 tabId', calls.shotParams[0]?.tabId === 9, JSON.stringify(calls.shotParams));
  assert('结果两块：text + image', blocks(r).length === 2 && blocks(r)[0].type === 'text' && blocks(r)[1].type === 'image');
  assert('说明带转述锚点', blockText(r).includes('正文过少，已自动截屏辅助识别') && blockText(r).includes(PAGE_SHOT_NOTE_TEXT));
  assert('正文与地址标题都在', blockText(r).includes('页面地址：u3') && blockText(r).includes('字'));
  const img = blocks(r)[1];
  assert('image block 形状（data/mimeType，无 data: 前缀）', img.mimeType === 'image/jpeg' && img.data === SHOT_B64, JSON.stringify({ data: img.data?.slice(0, 30), mime: img.mimeType }));
  assert('成功路径非错误', !r.isError);
}
{
  // dataUrl 形态防御：扩展万一回 data: 前缀也剥掉
  const { deps } = makeDeps({ shotData: `data:image/jpeg;base64,${SHOT_B64}` });
  const r = await readCurrentPageHandler(deps, {});
  assert('data: 前缀剥掉进 image block', blocks(r)[1]?.data === SHOT_B64);
}
{
  // 已截断：永不触发（truncated=true 的短正文、50k 复核截断的长正文都试）
  const c1 = makeDeps({ full: { url: 'u', title: 't', tabId: 1, text: '短', truncated: true } });
  const rr = await readCurrentPageHandler(c1.deps, {});
  assert('截断短正文零 page.shot', c1.calls.shot === 0, JSON.stringify(c1.calls));
  assert('截断短正文无截图说明', !blockText(rr).includes('截屏'));
  const c2 = makeDeps({ full: { url: 'u', title: 't', tabId: 1, text: 'z'.repeat(60000), truncated: false } });
  const rl = await readCurrentPageHandler(c2.deps, {});
  assert('50k 复核截断零 page.shot', c2.calls.shot === 0 && blocks(rl).length === 1);
}
{
  // 新桥 + 旧扩展：纯文本注明，零 page.shot
  const { deps, calls } = makeDeps({ caps: { pageRead: true, shot: false } });
  const r = await readCurrentPageHandler(deps, {});
  assert('旧扩展零 page.shot', calls.shot === 0, JSON.stringify(calls));
  assert('旧扩展纯文本注明', blocks(r).length === 1 && blockText(r).includes(PAGE_SHOT_LEGACY_TEXT) && blockText(r).includes('正文过少'));
  assert('旧扩展工具照常可用（正文原样、非错误）', !r.isError && blockText(r).includes('短正文'));
}
{
  // 截图失败：文本照常返回注明原因，绝不 error 整个工具
  const { deps, calls } = makeDeps({ shotErr: Object.assign(new Error('目标标签页已不在前台（用户切走了），为免截错页放弃自动截图'), { code: 'tab-inactive' }) });
  const r = await readCurrentPageHandler(deps, {});
  assert('截图失败零 image block', blocks(r).every((b) => b.type === 'text'));
  assert('失败注明原因（tab-inactive 文案）', blockText(r).includes('没能截到') && blockText(r).includes('切走'));
  assert('失败不 error 工具', !r.isError && blockText(r).includes('短正文') && calls.shot === 1);
  const { deps: d3 } = makeDeps({ shotErr: new Error('扩展没有在 12 秒内回应页面读取（页面可能关闭或无响应），请向用户说明后改用会话里已有的信息回答') });
  const r3 = await readCurrentPageHandler(d3, {});
  assert('超时同样文本注明', !r3.isError && blockText(r3).includes('没能截到'));
}
{
  // 扩展回空 data：按失败收口
  const { deps } = makeDeps({ shotData: null });
  const r = await readCurrentPageHandler(deps, {});
  assert('空截图按失败收口', blocks(r).every((b) => b.type === 'text') && blockText(r).includes('截图为空'));
}

// ==================== 集成（真 server + 假 query）====================

const TOKEN = 't-' + 'x'.repeat(40);
const KNOWN_ORIGIN = `chrome-extension://${VELA_EXTENSION_ID}`;
const PAGE_URL = 'https://vela.test/shotpage';
const PAGE_TITLE = '截图兜底测试页';
const PAGE_TEXT_SHORT = '这是页面正文第一段。'.repeat(19); // 190 codepoint < 200
const SHOT_B64_INT = 'SGVsbG9JbWFnZUJsb2Nr';

const hub = createHub();
const { httpServer } = await startServer({ port: 0, token: TOKEN, hub, bridgeVersion: 'test' });
const PORT = httpServer.address().port;
const URL = `ws://127.0.0.1:${PORT}`;

const script = { calls: [] };
setQueryForTests(async function* ({ options }) {
  const call = { outBlocks: null, isError: false };
  script.calls.push(call);
  const entry = options.mcpServers?.[PAGE_SERVER_NAME]?.instance?._registeredTools?.[PAGE_TOOL_NAME];
  if (!entry) {
    call.outBlocks = [{ type: 'text', text: '（读页工具未挂载）' }];
    yield { type: 'result', subtype: 'success', result: 'no tool' };
    return;
  }
  const out = await entry.handler({}, { sessionId: 'fake' });
  call.outBlocks = out?.content ?? [];
  call.isError = !!out.isError;
  yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu1', name: PAGE_TOOL_FULL_NAME, input: {} }] } };
  yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: call.isError, content: call.outBlocks.map((b) => (b.type === 'text' ? { type: 'text', text: b.text } : { type: 'image' })) }] } };
  yield { type: 'result', subtype: 'success', result: 'done' };
});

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
// 反向请求自动应答器：meta/full/page.shot 按脚本回，记录收到的帧
function wireReverse(ws, answers, seen) {
  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(String(raw)); } catch { return; }
    if (m.type !== 'request') return;
    seen.push(m);
    if (m.op === PAGE_SHOT_OP) {
      if (answers.shotErr) rawSend(ws, { id: m.id, ok: false, error: { code: 'tab-inactive', message: '目标标签页已不在前台（用户切走了），为免截错页放弃自动截图' } });
      else rawSend(ws, { id: m.id, ok: true, result: { data: answers.shotData ?? SHOT_B64_INT, bytes: 456 } });
    } else if (m.params?.mode === 'meta') rawSend(ws, { id: m.id, ok: true, result: answers.meta });
    else if (m.params?.mode === 'full') rawSend(ws, { id: m.id, ok: true, result: answers.full });
    else rawSend(ws, { id: m.id, ok: false, error: { code: 'bad-mode', message: `未知 mode: ${m.params?.mode}` } });
  });
}
async function openExt({ caps = { pageReadV1: true, pageShotV1: true } } = {}) {
  const ws = new WebSocket(URL, { origin: KNOWN_ORIGIN });
  await once(ws, 'open');
  const params = { token: TOKEN, v: 2 };
  if (caps) params.caps = caps;
  const res = await rawReq(ws, 'hello', params);
  if (!res.ok) throw new Error('hello 失败');
  return ws;
}
async function turn(ws, events, sessionId, text) {
  const mark = events.length;
  const pr = req(ws, 'session.prompt', { sessionId, text });
  const ask = await waitFor(events, mark, 'permission_request');
  await req(ws, 'permission.respond', { sessionId, requestId: ask.event.requestId, outcome: 'allow' });
  await pr;
  await waitFor(events, mark, 'turn_end');
}

// ---- 集成 1：新桥 + 新扩展，过少正文恰发一次 page.shot，工具结果带图 ----
const seen = [];
const answers = {
  meta: { url: PAGE_URL, title: PAGE_TITLE, tabId: 42 },
  full: { url: PAGE_URL, title: PAGE_TITLE, tabId: 42, text: PAGE_TEXT_SHORT, truncated: false },
};
{
  const ws = await openExt();
  const events = collector(ws);
  wireReverse(ws, answers, seen);
  const { sessionId } = await req(ws, 'session.new', { agentId: 'claude-code' });
  await turn(ws, events, sessionId, '这页是什么');
  const shotFrames = seen.filter((f) => f.op === PAGE_SHOT_OP);
  assert('集成：过少正文恰发一次 page.shot 反向帧', shotFrames.length === 1, JSON.stringify(seen.map((s) => s.op)));
  assert('集成：page.shot 是 q 前缀 id 且 tabId 钉住', /^q\d+$/.test(shotFrames[0]?.id || '') && shotFrames[0]?.params?.tabId === 42);
  assert('集成：page.read 仍是 meta→full 两步', seen.filter((f) => f.op === 'page.read').length === 2);
  const call = script.calls[script.calls.length - 1];
  assert('集成：工具结果两块 text+image', call.outBlocks?.length === 2 && call.outBlocks[1]?.type === 'image', JSON.stringify(call.outBlocks?.map((b) => b.type)));
  assert('集成：image data 原样透传', call.outBlocks?.[1]?.data === SHOT_B64_INT && call.outBlocks?.[1]?.mimeType === 'image/jpeg');
  assert('集成：说明带锚点', call.outBlocks?.[0]?.text?.includes('已自动截屏辅助识别'));
  const upd = events.filter((e) => e.event.kind === 'tool_call_update' && e.event.status === 'completed').pop();
  assert('集成：步骤行 completed 且 base64 不进 UI（占位符）', !!upd && String(upd.event.result || '').includes('[图片]') && !String(upd.event.result || '').includes(SHOT_B64_INT), String(upd?.event?.result || '').slice(0, 80));
  ws.close();
}

// ---- 集成 2：新桥 + 旧扩展（caps 只有 pageReadV1），零 page.shot、纯文本注明 ----
{
  const ws = await openExt({ caps: { pageReadV1: true } });
  const events = collector(ws);
  const seenOld = [];
  wireReverse(ws, answers, seenOld);
  const { sessionId } = await req(ws, 'session.new', { agentId: 'claude-code' });
  await turn(ws, events, sessionId, '这页是什么');
  assert('集成：旧扩展零 page.shot 帧', seenOld.every((f) => f.op !== PAGE_SHOT_OP), JSON.stringify(seenOld.map((s) => s.op)));
  const call = script.calls[script.calls.length - 1];
  assert('集成：旧扩展纯文本注明', call.outBlocks?.length === 1 && call.outBlocks[0]?.text?.includes(PAGE_SHOT_LEGACY_TEXT), call.outBlocks?.[0]?.text?.slice(-80));
  assert('集成：旧扩展非错误', call.isError === false);
  ws.close();
}

// ---- 集成 3：hello 容忍未知 caps 字段（旧桥+新扩展加法协商不崩的结构性论证）----
{
  const ws = new WebSocket(URL, { origin: KNOWN_ORIGIN });
  await once(ws, 'open');
  const res = await rawReq(ws, 'hello', { token: TOKEN, v: 2, caps: { pageReadV1: true, pageShotV1: true, futureCapX: true } });
  assert('集成：hello 带未知 caps 字段照常握手', res.ok === true && res.result?.v === 2);
  ws.close();
}

console.log('pageshot.test.js 完成');
process.exit(process.exitCode || 0);
