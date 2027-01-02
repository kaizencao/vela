// r43 D 包错误契约 QA（验收 6+8+10+11 部分，离线 node:test：不开浏览器、零依赖）。
// TRD §六冻结规格（:364）：
//   验收 6  四码逐行锚点（含 site-blocked 命名避让、敏感两引擎差异方案 A）+ code/reason/message
//           端到端——从 SW 原始错误出口起步（真 service-worker.js 三处 D catch），经扩展内
//           client.js 转发，至 tool-loop / 桥侧两条文本化路径（禁止只在桥侧构造替身错误）
//           + 五字段无第六字段 + 终态路径与工具层错误渠道分离 + 未知执行结果不自动重发
//           （注入超时不得降格 stale_ref）+ 确定性判定不依赖错误码存在
//   验收 8  降级线：失败路径两阶段区分（not-dispatched vs dispatch-unknown）
//   验收 10 四态交叉表④行（cap-missing 结构化拒绝）+ S13 四类输入分别断言是否真实注入
//   验收 11 敏感哨兵不进 K6 错误面（完整哨兵矩阵 6 场景×9 输出面与 executionHold 六负例
//           归 E 包扩展本文件；跨连接回执丢弃=本文件连接绑定行）
// 手法：
//   - 真 service-worker.js 离线加载（chrome 打桩，先例 test-chat-tab-unit）：onMessage 监听器
//     捕获后直驱 om:page-snapshot / om:page-click / om:page-type 与 na.delivery.*——
//     sendResponse 的 error 就是 SW 原始出口。定时器走全局轮（8s 注入预算 / 600ms 导航宽限
//     可控推进；SW do 成功路径的回执在宽限计时之后，必须与 flushTimers 并发驱动）。
//   - 真 getAgentClient()._handleRequest：chrome.runtime.sendMessage 路由到同一份真 SW——
//     SW 回执经扩展内入口转发（含连接绑定行）。
//   - 真 pageClickHandler / pageTypeHandler（桥侧假 deps）：吃 SW 同款回执重建的 Error——
//     桥侧文本化消费的就是扩展原始出口的形状，不是替身。
//   - 真 runToolLoop + 真 judge：LLM 链文本化（gate verdict / 工具 throw 两路）。
// 镜像一致性（行为面）钉在 scripts/test-nav-contracts-unit.mjs 的 D6 组（契约断言并入既有
// 文件是红线 7 的口径），本文件不重复。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as injected from '../src/content/injected.js';
import { BROWSER_TOOLS } from '../src/llm/browser-tools.js';
import { runToolLoop } from '../src/llm/tool-loop.js';
import { judge } from '../src/perm/runtime.js';
import { getAgentClient } from '../src/agent/client.js';
import {
  NAV_ERROR_CODES, NAV_ERROR_REASONS, DISPATCH_STATES, NAV_ERROR_EXIT_MAP,
  NAV_ERROR_FIELDS, NAV_ERROR_CODE_VALUES, NAV_ERROR_TEXT_PREFIX,
  formatNavErrorText, navError, navErrorBlock, navErrorPayload,
  NA_DELIVERY_MESSAGES, TYPE_TEXT_MESSAGES,
  HOLD_RECORD_FIELDS, HOLD_REFUSE_TEXT, HOLD_CARD_LINE, createHoldStore, semanticKeyOf,
} from '../src/llm/nav-contracts.js';
import { createNavGuard } from '../src/llm/nav-guard.js';
import {
  PAGE_CLICK_OP, PAGE_CLICK_UNCERTAIN_TEXT, pageClickHandler, pageSnapshotHandler,
} from '../bridge/agents/page-act.js';
import {
  PAGE_TYPE_OP, PAGE_TYPE_UNCERTAIN_TEXT, PAGE_TYPE_UNSUPPORTED_TEXT,
  PAGE_TYPE_CAP_MISSING_TEXT, pageTypeHandler,
} from '../bridge/agents/page-type.js';
import { parseCaps } from '../bridge/agents/page-tool.js';

const read = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');
const resultText = (r) => (r?.content?.[0]?.text ?? '');
const CLICK_TOOL = BROWSER_TOOLS.find((t) => t.name === 'click_element');
const TYPE_TOOL = BROWSER_TOOLS.find((t) => t.name === 'type_text');
const SNAP_TOOL = BROWSER_TOOLS.find((t) => t.name === 'snapshot_interactive');
assert.ok(CLICK_TOOL && TYPE_TOOL, '工具表里有 click_element / type_text');

// ---------- 基建：定时器轮（SW 预算 / 600ms 宽限可控推进；无真句柄，进程自然退出） ----------

const realSetImmediate = setImmediate;
const Wheel = { pending: [], seq: 0 };
globalThis.setTimeout = (fn, ms) => {
  const t = { fn, ms: Number(ms) || 0, done: false, id: ++Wheel.seq };
  Wheel.pending.push(t);
  return t;
};
globalThis.clearTimeout = (t) => { if (t && typeof t === 'object') t.done = true; };
async function flushTimers(uptoMs = Infinity) {
  for (;;) {
    const due = Wheel.pending.filter((t) => !t.done && t.ms <= uptoMs).sort((a, b) => a.ms - b.ms || a.id - b.id);
    if (!due.length) return;
    const t = due[0];
    t.done = true;
    t.fn();
    await new Promise((r) => realSetImmediate(r)); // 让微任务（注入回执 / race 落定）消化
  }
}
const drainTimers = async () => {
  while (Wheel.pending.some((t) => !t.done)) await flushTimers(Infinity);
};
// 微任务沉降：SW 监听器同步返回 true 后，handler 链（tabs.query → executeScript → 预算
// 计时器注册）还要走几拍微任务才把定时器挂上——并发驱动模式必须先 tick 再 flush，
// 否则 flush 看不到计时器直接空转返回，回执永不落定
const tick = async () => {
  await new Promise((r) => realSetImmediate(r));
  await new Promise((r) => realSetImmediate(r));
};

// ---------- 基建：chrome 打桩 + 真 SW 离线加载 ----------

// 可变环境：测试逐条改 SWENV 再驱动 SW 监听器
const SWENV = {
  tabs: new Map(),   // id → {id, url, active, windowId, title}
  hang: null,        // 函数名 → 注入永不落定（预算兜底路径）
  execLog: [],       // 每次 executeScript 记 {fn, args, target}——「是否真实注入」据此断言
  clickResult: { ok: true, clicked: '', note: '', url: '' },
  typeResult: { ok: true, url: '' },
  snapItems: [
    { n: 1, tag: 'button', text: '保存', aria: '', path: 'body > button' },
    { n: 2, tag: 'input', aria: '邮箱', path: 'body > input' },
  ],
  snapTokens: null,  // r43 B04：置位时快照回执带页内真 token（模拟真实 snapInteractive 的 tokens）
  snapDocId: null,   // r43 B04：置位时快照注入行带 documentId（主帧文档身份）
  factsDocId: null,  // r43 B04：置位时 pageFacts 探针行带当前主帧 documentId（主帧换代拒绝用）
  sendMessage: null, // chrome.runtime.sendMessage 桩（client.js 测试换）
};
const swTab = (o = {}) => {
  const t = { id: 7, url: 'https://vela.test/list', title: '列表页', active: true, windowId: 1, ...o };
  SWENV.tabs.set(t.id, t);
  return t;
};
const TAB_ID = 7;
const evStub = () => ({ addListener() {}, removeListener() {} });

globalThis.chrome = {
  runtime: {
    getURL: (p) => `chrome-extension://qa/${p}`,
    onInstalled: evStub(),
    onMessage: { addListener: (fn) => { swListeners.push(fn); } },
    sendMessage: async (msg) => (SWENV.sendMessage ? SWENV.sendMessage(msg) : undefined),
    lastError: null,
  },
  action: { onClicked: evStub() },
  commands: { onCommand: evStub() },
  contextMenus: { onClicked: evStub(), removeAll: async () => {}, create: () => {} },
  sidePanel: { setPanelBehavior: async () => {} },
  storage: {
    session: { get: async () => ({}), set: async () => {} },
    local: { get: async () => ({}), set: async () => {} },
  },
  windows: { getCurrent: async () => ({ id: 1 }), onCreated: evStub(), onFocusChanged: evStub() },
  tabs: {
    onCreated: evStub(), onUpdated: evStub(), onRemoved: evStub(), onReplaced: evStub(),
    query: async () => [...SWENV.tabs.values()].filter((t) => t.active),
    get: async (id) => {
      const t = SWENV.tabs.get(Number(id));
      if (!t) throw new Error(`No tab with id: ${id}.`);
      return { ...t };
    },
    remove: async () => {},
    create: async () => ({ id: 999, windowId: 1 }),
    update: async (id, props) => ({ ...SWENV.tabs.get(id), ...props }),
    sendMessage: async () => undefined,
    captureVisibleTab: async () => 'data:image/png;base64,',
    group: async () => {},
  },
  scripting: {
    executeScript: async ({ args, func, target }) => {
      SWENV.execLog.push({ fn: func?.name, args, target });
      if (SWENV.hang === func?.name) return new Promise(() => {}); // 永不落定（预算兜底）
      if (func === injected.snapInteractive) {
        return [{ result: {
          url: 'https://vela.test/list', title: '列表页', total: SWENV.snapItems.length, truncated: false,
          items: SWENV.snapItems.map((it, i) => ({ ...it, path: it.path || `body > *[${i + 1}]` })),
          ...(SWENV.snapTokens ? { tokens: SWENV.snapTokens } : {}),
        }, documentId: SWENV.snapDocId ?? null }];
      }
      if (func === injected.clickByRef) return [{ result: { ...SWENV.clickResult, url: SWENV.clickResult.url || 'https://vela.test/list' } }];
      if (func === injected.typeByRef) return [{ result: { ...SWENV.typeResult, url: 'https://vela.test/list' } }];
      if (func === injected.overlayProbe) return [{ result: { maskCount: 0 } }];
      if (func === injected.pageFacts) return [{ result: { top: true, url: 'https://vela.test/list', signals: { password: false, otpInputs: 0, oneCharInputs: 0, cardNumber: false }, target: { kind: 'element', ok: true, tag: 'button', text: '保存' } }, documentId: SWENV.factsDocId ?? null }];
      if (func === injected.waitSignal) return [{ result: { ok: true, ms: 5 } }];
      throw new Error(`unexpected inject fn: ${func?.name}`);
    },
  },
};
const swListeners = [];

await import('../src/background/service-worker.js');
assert.ok(swListeners.length >= 1, '真 SW 的 onMessage 监听器已捕获');

// 驱动 SW 监听器：返回 sendResponse 的回执（om:page-* 恒 return true 异步应答）。
// 走注入计时器（8s 预算 / 600ms 导航宽限）的用例要与 flushTimers 并发驱动，不能裸 await
const swMsg = (type, params = {}) => new Promise((resolve) => {
  let settled = false;
  const sendResponse = (resp) => { settled = true; resolve(resp); };
  const keepOpen = swListeners[0]({ type, params }, {}, sendResponse);
  if (keepOpen !== true && !settled) resolve(undefined);
});
const drain = drainTimers;
// 并发泵：与被驱动的 promise 同时跑——每拍先让链路走一拍真实事件轮（有些 await 的落定
// 分散在多个真实宏任务里），再把当前 Wheel 到期计时器全点火。固定 tick+flush 模式在链路
// 需要多拍才挂上计时器时会空转返回（flush 一拍看空即返回），被驱动方就永远等不到预算点火。
const pumpUntil = async (prom, maxTurns = 300) => {
  let done = false;
  prom.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < maxTurns && !done; i++) {
    await tick();
    await flushTimers(Infinity);
  }
  return prom;
};
// na.delivery.* 是平铺消息（payload 在顶层，不经 params 包装）——原样进 SW 监听器
const swMsgRaw = (msg) => new Promise((resolve) => {
  let settled = false;
  const sendResponse = (resp) => { settled = true; resolve(resp); };
  const keepOpen = swListeners[0](msg, {}, sendResponse);
  if (keepOpen !== true && !settled) resolve(undefined);
});
// na 镜像通道（生产链路：browser-tools naStageMirror / naVerifyDelivered / tool-loop
// naCommitMirror → chrome.runtime.sendMessage → SW naHub 权威登记）。LLM 链行为面测试
// （六负例②③ / ⑥、哨兵矩阵⑤）开灯：快照编号走任务内外部整数域（永不复用），引用解析 /
// 执行前复核全走真 SW。用完关灯，不串扰其余只认 om:* 的测试段
const naMirrorOn = () => {
  SWENV.sendMessage = (msg) => (String(msg?.type || '').startsWith('na.delivery.')
    ? swMsgRaw(msg)
    : undefined);
};
const naMirrorOff = () => { SWENV.sendMessage = null; };

// ---------- 基建：SW 回执 → Error 重建（server.js / client.js 同款映射，非替身构造） ----------

const errFromPayload = (payload) => {
  const e = new Error(payload?.message || '扩展错误');
  e.code = payload?.code;
  if (payload?.deterministic === true) {
    e.reason = payload.reason;
    e.deterministic = true;
    e.dispatchState = payload.dispatchState;
    if (payload.navCode) e.navCode = payload.navCode;
  }
  return e;
};

// ---------- 基建：桥侧 handler 假 deps（同 test-page-act makeDeps 形状） ----------

const mkClickDeps = ({ meta = { url: 'https://vela.test/list', title: '列表页', tabId: 5, element: { ok: true, tag: 'button', text: '保存' } }, doErr = null, click = { ok: true, clicked: 'omx-1', url: 'https://vela.test/list', before: 'https://vela.test/list', clicked_omx: '' }, refContract = true, naTaskId = 't-qa', outcome = 'allow', holds = null } = {}) => {
  const calls = { [PAGE_CLICK_OP]: [], asked: 0, consumed: 0, grantReq: null };
  const deps = {
    caps: { act: true, refContract },
    // B07③：桥链 na 携带桥侧当前代次（快照回执绑定），SW do 前权威判定核换代。
    // B06：默认身份全要素在场（新桥+新扩展是测试世界的默认态）；缺位场景各测试显式传
    ...(naTaskId != null ? { naTaskId, deliveryCtx: () => 'tu-qa-1', deliverySwGen: () => 'sw-qa-1' } : {}),
    ...(holds ? { holds } : {}),
    deliveryRecord: { record: () => {}, take: () => null },
    requestExt: async (op, params) => {
      calls[op]?.push({ params });
      if (params?.mode === 'meta') return meta;
      if (doErr) throw doErr;
      return { ...click, ...(refContract ? { naExternal: 5 } : {}) };
    },
    onPermissionWithGrant: async (req) => { calls.asked += 1; calls.grantReq = req; return outcome === 'allow' ? { ok: true, grantTicket: 'g-qa' } : { ok: false, outcome: 'denied' }; },
    consumeGrant: () => { calls.consumed += 1; return true; },
  };
  return { deps, calls };
};
const mkTypeDeps = ({ meta = { url: 'https://vela.test/list', title: '列表页', tabId: 5, element: { ok: true, tag: 'input', note: '' } }, doErr = null, refContract = true, naTaskId = 't-qa', outcome = 'allow', holds = null, typed = { ok: true, url: 'https://vela.test/list', typedLen: 2 }, kernelDo = null } = {}) => {
  const calls = { [PAGE_TYPE_OP]: [], asked: 0, grantReq: null };
  const deps = {
    caps: { type: true, refContract },
    // B07③：同 mkClickDeps——na 携带桥侧当前代次；B06：默认身份全要素在场
    ...(naTaskId != null ? { naTaskId, deliveryCtx: () => 'tu-qa-1', deliverySwGen: () => 'sw-qa-1' } : {}),
    ...(holds ? { holds } : {}),
    deliveryRecord: { record: () => {}, take: () => null },
    requestExt: async (op, params) => {
      calls[op]?.push({ params });
      if (params?.mode === 'meta') return meta;
      if (doErr) throw doErr;
      if (kernelDo) return { ...kernelDo(params), ...(refContract ? { naExternal: 5 } : {}) };
      return { ...typed, ...(refContract ? { naExternal: 5 } : {}) };
    },
    onPermissionWithGrant: async (req) => { calls.asked += 1; calls.grantReq = req; return outcome === 'allow' ? { ok: true, grantTicket: 'g-qa' } : { ok: false, outcome: 'denied' }; },
    consumeGrant: () => true,
  };
  return { deps, calls };
};

// ---- R2-05（方案 A）：真实输入内核——「审批后可写」进真内核，不再只验模拟 do 请求 ----
// 假 DOM 跑真 injected.typeByRef，注入形状镜像 SW type do（外部整数换 omx-N + expect 载荷 +
// identityStrict=true / sensitiveHardReject=false——方案 A：审批后可写，敏感信号转脱敏注记）。
// 回执包一层 SW do 信封（url / navTo 模拟提交 GET 跳转带查询串），验桥侧 formatPageTypeResult
// 据内核 note 全地址脱敏。返回值带 runs 供测试断言内核行为（写入 / 事件派发）
function kernelTypeDoSw(params) {
  const saved = {
    document: globalThis.document,
    location: globalThis.location,
    HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    KeyboardEvent: globalThis.KeyboardEvent,
    __omState: globalThis.__omState,
  };
  const events = [];
  class FakeArea {
    constructor() {
      this.tagName = 'TEXTAREA';
      this.isConnected = true;
      this.labels = [];
      this.aria = '验证码';
      this._value = '';
    }
    get type() { return 'textarea'; }
    getAttribute(n) { return n === 'aria-label' ? this.aria : null; }
    focus() {}
    dispatchEvent(e) { events.push(String(e?.type)); return true; }
  }
  Object.defineProperty(FakeArea.prototype, 'value', {
    get() { return this._value; },
    set(v) { this._value = String(v ?? ''); },
    configurable: true,
  });
  const el = new FakeArea();
  globalThis.HTMLTextAreaElement = FakeArea;
  globalThis.HTMLInputElement = class FakeInput {};
  globalThis.KeyboardEvent = saved.KeyboardEvent || class { constructor(t, o) { this.type = t; Object.assign(this, o || {}); } };
  globalThis.document = {
    title: 'qa kernel',
    body: { innerText: 'qa kernel body', children: [] },
    querySelectorAll: (sel) => (sel.startsWith('[data-om-ref') ? [el] : []),
    querySelector: (sel) => (sel.startsWith('[data-om-ref') ? el : null),
    getElementById: () => null,
  };
  globalThis.location = { href: 'https://pay.test/form' };
  globalThis.__omState = { elems: new WeakMap() };
  globalThis.__omState.elems.set(el, { token: 'tok-kq', ref: 'omx-1' });
  let out = null;
  try {
    // SW do 注入形状镜像（service-worker.js typeArgs：七参，桥路径双开关 true,false）
    out = injected.typeByRef('omx-1', String(params.text ?? ''), params.clearFirst !== false, params.submit === true, { token: 'tok-kq', ref: 'omx-1' }, true, false);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
    }
  }
  // SW do 信封镜像：写入后无导航时 url=当前页；这里模拟 submit GET 跳转带查询串（敏感回显
  // 链的形状），验内核 note 驱动的 addr 脱敏
  return {
    ...out,
    runs: { value: el.value, events },
    url: 'https://pay.test/typed?code=' + encodeURIComponent(String(params.text ?? '')),
    ...(params.submit === true ? { navChanged: true, navTo: 'https://pay.test/typed?code=' + encodeURIComponent(String(params.text ?? '')) } : {}),
  };
}

// ---------- 基建：LLM 链夹具（两次模型调用：①发工具调用 ②收尾） ----------

const NONE_SIGNALS = { password: false, otpInputs: 0, oneCharInputs: 0, cardNumber: false };
const mkRun = ({ gate, tool = CLICK_TOOL, args = { ref: '#1' }, state = {} } = {}) => {
  let modelCalls = 0;
  const events = [];
  const run = () => runToolLoop({
    messages: [], tools: [tool],
    callModel: async (req) => {
      modelCalls += 1;
      if (modelCalls === 1) return { text: '', toolCalls: [{ id: 'c1', name: tool.name, arguments: args }] };
      req.onText('换一种方式');
      return { toolCalls: [] };
    },
    gate: gate ?? (async () => ({ action: 'run' })),
    approve: async () => 'allow',
    onEvent: (e) => events.push(e),
    maxSteps: 4,
    state,
  });
  return { run, count: () => modelCalls, events };
};

// ==========================================================================
// §0 验收 6：四码逐行锚点（出口映射 ↔ 生产出口与词表互证）+ 五字段无第六字段
// ==========================================================================

test('验收 6·四码逐行锚点：EXIT_MAP 每行 reason（含数组展开）都在 NAV_ERROR_REASONS 词表；SW/runtime 生产出口的 k6Reason 逐字在场；site-blocked 命名避让', () => {
  // 逐行互证：映射行的 reason 可归到词表（数组行逐项）；code / dispatchState 值域合法
  for (const row of NAV_ERROR_EXIT_MAP) {
    const reasons = Array.isArray(row.reason) ? row.reason : (row.reason != null ? [row.reason] : []);
    for (const r of reasons) {
      assert.ok(r in NAV_ERROR_REASONS, `出口「${row.exit}」的 reason ${r} 不在词表`);
    }
    if (row.code != null) assert.ok(Object.values(NAV_ERROR_CODES).includes(row.code), `出口「${row.exit}」的 code 不在四码`);
    assert.ok(DISPATCH_STATES.includes(row.dispatchState), `出口「${row.exit}」dispatchState 非法`);
    if (row.messageKey != null) assert.ok(row.messageKey.startsWith('err-'), `出口「${row.exit}」messageKey 形状`);
  }
  // 命名避让：K6 reason 词表没有 'site-blocked'（旧 verdict 原因名）——网站禁止出口的 K6
  // reason 是 'site-rule'，与既有结论字段 reason:'site-blocked' 两套名字并存不串
  assert.ok(!('site-blocked' in NAV_ERROR_REASONS), '词表不得收录 site-blocked（与既有 verdict reason 命名避让）');
  assert.ok('site-rule' in NAV_ERROR_REASONS, '网站禁止出口的 K6 reason 是 site-rule');
  const siteRow = NAV_ERROR_EXIT_MAP.find((r) => r.exit === 'runtime 用户网站禁止');
  assert.equal(siteRow.reason, 'site-rule');

  // 生产出口锚点：SW 逐字在场（k6Reason 清单与冻结行对应；桥链 do 权威复核拒绝是动态
  // reason 包装——k6Reason: rsn 一处锚点，身份理由词表在 na-delivery.js）
  const sw = read('../src/background/service-worker.js');
  for (const [reason, atLeast] of [['tab-gone', 2], ['tab-inactive', 2], ['no-tab', 2]]) {
    const hits = sw.split(`k6Reason: '${reason}'`).length - 1;
    assert.ok(hits >= atLeast, `SW 里 k6Reason '${reason}' 出口锚点（期望≥${atLeast} 处，实际 ${hits}）`);
  }
  assert.ok(sw.includes('k6Reason: rsn'), 'SW do 权威复核拒绝的动态 reason 包装在场（ref-unknown / not-delivered）');
  assert.ok(sw.includes("k6Code: 'stale_ref'"), 'SW 结构化出口装 K6 四码');
  // runtime 四出口锚点：四行出口各自的 navError 字面量在场
  const rt = read('../src/perm/runtime.js');
  for (const r of ['site-rule', 'sensitive-input', 'nav-redline', 'no-target']) {
    assert.ok(rt.includes(`reason: '${r}'`), `runtime 四出口之一缺锚点：${r}`);
  }
  // 方案 A 两引擎差异锚点：LLM 硬拒绝文案单源冻结在 nav-contracts（TYPE_TEXT_MESSAGES），
  // runtime 引用常量不出私拷贝（改文案只动一处）；桥侧 cap-missing 拒绝文本在场
  const nc = read('../src/llm/nav-contracts.js');
  assert.ok(nc.includes(TYPE_TEXT_MESSAGES.sensitive), 'LLM 敏感硬拒绝文案在 nav-contracts 单源冻结');
  assert.ok(rt.includes('TYPE_TEXT_MESSAGES.sensitive'), 'runtime 引用冻结常量（无私拷贝）');
  const pt = read('../bridge/agents/page-type.js');
  assert.ok(pt.includes('cap-missing') && pt.includes('refContractV1'), '桥侧身份严格拒绝文本在场（cap-missing 升级路径）');
});

test('验收 6·五字段无第六字段：navErrorBlock 键集恰等 NAV_ERROR_FIELDS；payload 加法面键数钉死；TEXT/JSON 派生一致', () => {
  const structured = navError('click-failed', 'm', { k6Code: 'stale_ref', k6Reason: 'ref-unknown', messageKey: 'err-identity' });
  // 结构化与保守块都恰五键（键序 = NAV_ERROR_FIELDS，无第六字段）
  assert.deepEqual(Object.keys(navErrorBlock(structured)), [...NAV_ERROR_FIELDS]);
  assert.deepEqual(Object.keys(navErrorBlock(new Error('未知'))), [...NAV_ERROR_FIELDS]);
  // payload 加法面：结构化恰 6 键（旧 code/message + reason/deterministic/dispatchState/navCode），
  // 保留原码恰 5 键（无 navCode），非结构化恰 2 键（旧形状）
  assert.equal(Object.keys(navErrorPayload(structured)).length, 6);
  assert.equal(Object.keys(navErrorPayload(navError('restricted-page', 'm'))).length, 5);
  assert.equal(Object.keys(navErrorPayload(new Error('超时'))).length, 2, '非结构化不外泄 K6 字段');
  // TEXT 派生与 JSON 派生同源：五字段值一一对应
  const b = navErrorBlock(structured);
  const text = formatNavErrorText(b);
  for (const k of NAV_ERROR_FIELDS) {
    assert.ok(text.includes(`${k}=${b[k] != null ? b[k] : ''}`), `文本派生含 ${k}`);
  }
});

// ==========================================================================
// §1 真 SW 原始出口（三处 D catch 逐一驱动；验收 6 端到端的起点）
// ==========================================================================

test('验收 6·SW 原始出口①：om:page-click do tab-gone——sendResponse error 六键齐（旧 code/message + K6 加法），键值逐字', async () => {
  swTab({ id: TAB_ID });
  const resp = await swMsg('om:page-click', { mode: 'do', ref: 'omx-1', tabId: 404 });
  assert.equal(resp.ok, false);
  assert.deepEqual(resp.error, {
    code: 'tab-gone',
    message: '目标标签页已关闭或不存在',
    reason: 'tab-gone',
    deterministic: true,
    dispatchState: 'not-dispatched',
    navCode: 'stale_ref',
  });
  assert.equal(SWENV.execLog.length, 0, 'tab-gone 在真输入前拒绝：零注入');
});

test('验收 6·SW 原始出口②：om:page-type do tab-inactive——stale_ref/tab-inactive；对照①四码归一但 reason 各归各', async () => {
  swTab({ id: TAB_ID, active: false }); // 用户切走
  const resp = await swMsg('om:page-type', { mode: 'do', ref: 'omx-1', tabId: TAB_ID, text: 'x' });
  assert.equal(resp.ok, false);
  assert.equal(resp.error.code, 'tab-inactive');
  assert.equal(resp.error.navCode, 'stale_ref');
  assert.equal(resp.error.reason, 'tab-inactive');
  assert.equal(resp.error.deterministic, true);
  assert.equal(resp.error.dispatchState, 'not-dispatched');
  assert.ok(SWENV.execLog.every((e) => e.fn !== 'typeByRef'), '切走宁可不写：零注入');
});

test('验收 6·SW 原始出口③：om:page-click do restricted-page——保留原码出口（deterministic 在场，navCode 缺席、reason 空缺）', async () => {
  swTab({ id: TAB_ID, url: 'chrome://settings/' });
  const resp = await swMsg('om:page-click', { mode: 'do', ref: 'omx-1', tabId: TAB_ID });
  assert.equal(resp.ok, false);
  assert.deepEqual(resp.error, {
    code: 'restricted-page',
    reason: '',
    message: resp.error.message,
    deterministic: true,
    dispatchState: 'not-dispatched',
  });
  assert.ok(resp.error.message.length > 0, 'message 原样保留（含地址说明）');
  assert.ok(!('navCode' in resp.error), '保留原码出口不进四码体系：无 navCode');
  assert.equal(SWENV.execLog.length, 0, '受限页零注入');
});

test('验收 6·SW 原始出口④（注入超时不降格 stale_ref）：om:page-snapshot full 注入 8s 预算——error 无 deterministic/reason/navCode，不装 stale_ref；保守重建得 dispatch-unknown', async () => {
  swTab({ id: TAB_ID });
  SWENV.hang = 'snapInteractive';
  try {
    const pending = swMsg('om:page-snapshot', { mode: 'full' });
    await tick();
    await flushTimers(9000); // 推进 8s 注入预算
    const resp = await pending;
    assert.equal(resp.ok, false);
    assert.deepEqual(resp.error, { code: 'exec-timeout', message: '页面快照超时（页面可能没有响应）' });
    assert.ok(resp.error.deterministic !== true, '已发未观察：不给 deterministic');
    assert.ok(!('navCode' in resp.error) && resp.error.code !== 'stale_ref', '注入超时不降格 stale_ref（真输入未知）');
    assert.ok(!('reason' in resp.error) && !('dispatchState' in resp.error), '非结构化出口不外泄 K6 字段');
    // 下游（server / client 同款重建）保守收口：两阶段降级线的「未知」一档
    assert.deepEqual(navErrorBlock(errFromPayload(resp.error)), {
      code: '', reason: '', message: '页面快照超时（页面可能没有响应）', deterministic: false, dispatchState: 'dispatch-unknown',
    });
  } finally {
    SWENV.hang = null;
    await drain();
  }
});

test('验收 6·SW 原始出口⑤（桥链成功链路端到端）：snapshot full 带 na → 外部整数映射；commit 关联提交；click do 带外部编号 → 解析换页内 token 真实注入，回执带 naExternal', async () => {
  swTab({ id: TAB_ID });
  const snap = await swMsg('om:page-snapshot', { mode: 'full', na: { taskId: 'e2t', toolUseId: 'tu-s1' } });
  assert.equal(snap.ok, true);
  assert.equal(snap.result.na.taskId, 'e2t');
  const entries = snap.result.na.entries;
  assert.equal(entries.length, 2);
  const ext1 = entries.find((e) => e.n === 1).external;
  assert.ok(Number.isInteger(ext1) && ext1 >= 1, '外部整数是任务内编号');
  // 关联提交（桥链反向 op 同名消息，请求形状与生产发送方一致——taskId + ok + swGen，B07②）：
  // staging 全条目进权威交付集（toolUseId 路径响应无 ok 字段）
  const cm = await swMsg(NA_DELIVERY_MESSAGES.commit, { toolUseId: 'tu-s1', taskId: 'e2t', ok: true, swGen: snap.result.na.swGen });
  assert.equal(cm.ok === false, false, '提交不按失败收口');
  assert.equal(cm.committed, 2);

  // click do：模型引用外部编号 → SW 权威解析换真实页内 token 注入（真实注入且 token 不出页）
  const before = SWENV.execLog.length;
  SWENV.clickResult = { ok: true, clicked: 'omx-1', note: '', url: '' };
  const pending = swMsg('om:page-click', { mode: 'do', ref: `omx-${ext1}`, tabId: TAB_ID, na: { taskId: 'e2t', toolUseId: 'tu-c1', swGen: snap.result.na.swGen } });
  await tick();
  await flushTimers(15000); // 推进注入预算与 600ms 导航宽限（回执在宽限之后）
  const click = await pending;
  assert.equal(click.ok, true);
  const clickExec = SWENV.execLog.slice(before).find((e) => e.fn === 'clickByRef');
  assert.ok(clickExec, 'click do 真实注入 clickByRef');
  assert.equal(clickExec.args[0], 'omx-1', '注入用的是页内 token（外部编号在 SW 侧解析换算）');
  assert.equal(click.result.naExternal, ext1, '回执带回外部编号（桥侧换算文本行）');
  assert.equal(click.result.clicked, 'omx-1');
  await drain();
});

// r43 B04：契约 do 注入硬化形状——快照登记页内真 token（交付项 token ≠ 可复用 omx-<n>），
// click/type do 注入带 expect 身份载荷 + identityStrict/sensitiveHardReject 独立布尔 + documentId
// 定点（页内核据载荷做对象身份复核，复制属性替换节点在派发 / 写入前被拒——行为面在
// verify-ref-contract-qa（假 DOM）与 verify-humanize-qa §8（真浏览器）盖）
test('B04·SW 契约注入硬化形状：快照带页内真 token 登记；click/type do 注入带 expect 载荷 + 双布尔 + documentId 定点', async () => {
  swTab({ id: TAB_ID });
  SWENV.snapTokens = { 'omx-1': 'tok-real-1', 'omx-2': 'tok-real-2' };
  SWENV.snapDocId = 'doc-sw-9';
  try {
    const snap = await swMsg('om:page-snapshot', { mode: 'full', na: { taskId: 'e2t-b04', toolUseId: 'tu-b04-s' } });
    assert.equal(snap.ok, true);
    const cm = await swMsg(NA_DELIVERY_MESSAGES.commit, { toolUseId: 'tu-b04-s', taskId: 'e2t-b04', ok: true, swGen: snap.result.na.swGen });
    assert.equal(cm.ok === false, false, '提交不按失败收口');
    const ext1 = snap.result.na.entries.find((e) => e.n === 1).external;
    const vRes = await swMsgRaw({ type: NA_DELIVERY_MESSAGES.verify, params: { taskId: 'e2t-b04', externalRef: ext1, expectedIdentity: { tabId: TAB_ID }, swGen: snap.result.na.swGen } });
    assert.equal(vRes.entry.token, 'tok-real-1', '交付项 token 是快照页内真随机 token（修复前是可复用 omx-1）');
    assert.notEqual(vRes.entry.token, `omx-${vRes.entry.innerN}`, 'token 与页内定位编号分离');
    assert.equal(vRes.entry.docGen, 'doc-sw-9', 'docGen 钉主帧文档身份（修复前 null）');
    assert.equal(vRes.entry.snapGen, snap.result.na.snapshotId, 'snapGen 钉本批快照序次（修复前 null）');

    // click do：五参硬化 + documentId 定点
    const before = SWENV.execLog.length;
    SWENV.clickResult = { ok: true, clicked: '保存', note: '', url: '' };
    const pending = swMsg('om:page-click', { mode: 'do', ref: `omx-${ext1}`, tabId: TAB_ID, na: { taskId: 'e2t-b04', toolUseId: 'tu-b04-c', swGen: snap.result.na.swGen } });
    await tick();
    await flushTimers(15000); // 注入预算 + 600ms 导航宽限
    const click = await pending;
    assert.equal(click.ok, true);
    const clickExec = SWENV.execLog.slice(before).find((e) => e.fn === 'clickByRef');
    assert.ok(clickExec, 'click do 真实注入');
    assert.equal(clickExec.args[0], 'omx-1', '注入 ref = 页内定位编号');
    assert.deepEqual(clickExec.args[2], { token: 'tok-real-1', ref: 'omx-1' }, 'expect 身份载荷带快照真 token（修复前第三参缺位）');
    assert.equal(clickExec.args[3], true, 'identityStrict=true');
    assert.equal(clickExec.args[4], false, 'sensitiveHardReject=false（点击保留遮罩回执语义）');
    assert.deepEqual(clickExec.target, { tabId: TAB_ID, documentIds: ['doc-sw-9'] }, 'documentId 定点注入（修复前 target 只带 tabId）');

    // type do：五参硬化 + documentId 定点（修复前四参旧路径）。引用第 2 条目（omx-2 / tok-real-2）
    const ext2 = snap.result.na.entries.find((e) => e.n === 2).external;
    const beforeT = SWENV.execLog.length;
    SWENV.typeResult = { ok: true, url: '' };
    const pendingT = swMsg('om:page-type', { mode: 'do', ref: `omx-${ext2}`, tabId: TAB_ID, text: '你好', na: { taskId: 'e2t-b04', toolUseId: 'tu-b04-t', swGen: snap.result.na.swGen } });
    await tick();
    await flushTimers(15000);
    const ty = await pendingT;
    assert.equal(ty.ok, true);
    const typeExec = SWENV.execLog.slice(beforeT).find((e) => e.fn === 'typeByRef');
    assert.ok(typeExec, 'type do 真实注入');
    assert.equal(typeExec.args[0], 'omx-2', '注入 ref = 页内定位编号');
    assert.deepEqual(typeExec.args[4], { token: 'tok-real-2', ref: 'omx-2' }, 'expect 身份载荷（修复前第五参缺位）');
    assert.deepEqual(typeExec.target, { tabId: TAB_ID, documentIds: ['doc-sw-9'] }, 'type do documentId 定点');
    await drain();
  } finally {
    SWENV.snapTokens = null;
    SWENV.snapDocId = null;
    await drain();
  }
});

// r43 B04：桥 page_type 敏感写入拒绝走冻结出口行——注入层硬化回执 {ok:false,error:'sensitive'}
// → do 映射 blocked_by_policy / sensitive-input / err-sensitive（与 LLM type_text 同一句文案，
// TYPE_TEXT_MESSAGES.sensitive），真输入前、未分发。修复前（SW 还原 HEAD）同场景走旧 4 参路径
// 照写入、按普通身份失败映射 stale_ref/ref-unknown——本测试红即证明行为翻转
test('B04·SW 敏感写入拒绝：注入层 sensitive 回执 → blocked_by_policy/sensitive-input 冻结出口，真输入前未分发', async () => {
  swTab({ id: TAB_ID });
  SWENV.snapTokens = { 'omx-1': 'tok-real-1', 'omx-2': 'tok-real-2' };
  SWENV.snapDocId = 'doc-sw-9';
  SWENV.factsDocId = 'doc-sw-9'; // 主帧未换代：拒绝只来自敏感回执本身
  try {
    const snap = await swMsg('om:page-snapshot', { mode: 'full', na: { taskId: 'e2t-b04s', toolUseId: 'tu-b04s-s' } });
    assert.equal(snap.ok, true);
    const cm = await swMsg(NA_DELIVERY_MESSAGES.commit, { toolUseId: 'tu-b04s-s', taskId: 'e2t-b04s', ok: true, swGen: snap.result.na.swGen });
    assert.equal(cm.ok === false, false);
    const ext2 = snap.result.na.entries.find((e) => e.n === 2).external;
    const before = SWENV.execLog.length;
    SWENV.typeResult = { ok: false, error: 'sensitive' }; // 注入层硬化回执（敏感硬拒）
    const pendingT = swMsg('om:page-type', { mode: 'do', ref: `omx-${ext2}`, tabId: TAB_ID, text: '你好', na: { taskId: 'e2t-b04s', toolUseId: 'tu-b04s-t', swGen: snap.result.na.swGen } });
    await tick();
    await flushTimers(15000);
    const ty = await pendingT;
    assert.equal(ty.ok, false, '敏感写入按拒绝收口（修复前照写入 ok:true）');
    const payload = ty.error || {};
    assert.equal(payload.code, 'type-failed');
    assert.equal(payload.navCode, 'blocked_by_policy', 'K6 四码走冻结出口（修复前同场景是 stale_ref 或无）');
    assert.equal(payload.reason, 'sensitive-input', 'reason=sensitive-input（修复前 ref-unknown 兜底或无）');
    assert.equal(payload.message, '这是敏感输入框，不能代填', '文案与 TYPE_TEXT_MESSAGES.sensitive 同源');
    assert.equal(payload.deterministic, true, '出口证明：结构化明确回执');
    assert.equal(payload.dispatchState, 'not-dispatched', '真输入前拒绝：未分发');
    const injected = SWENV.execLog.slice(before).find((e) => e.fn === 'typeByRef');
    assert.ok(injected, '注入确实发生了（拒绝在注入层回执之后、由 do 收口）');
    assert.equal(injected.args[4] && injected.args[4].token, 'tok-real-2', '身份载荷在场（拒绝不是缺载荷的旧路径）');
    await drain();
  } finally {
    SWENV.snapTokens = null;
    SWENV.snapDocId = null;
    SWENV.factsDocId = null;
    await drain();
  }
});

// r43 B04：主帧换代拒绝——当前主帧 documentId ≠ 快照登记文档（页面跳转 / 换文档）→ do 在
// 副作用之前确定性拒绝（stale-generation / doc-changed），零点击注入。浏览器 e2e 对应
// verify-page-act 场景④续（navigate 后用旧序号点击）
test('B04·SW 主帧换代拒绝：当前主帧 ≠ 快照登记文档 → 确定性 stale-generation/doc-changed，零点击注入', async () => {
  swTab({ id: TAB_ID });
  SWENV.snapTokens = { 'omx-1': 'tok-real-1', 'omx-2': 'tok-real-2' };
  SWENV.snapDocId = 'doc-sw-9';
  SWENV.factsDocId = 'doc-now-2'; // 主帧已换代
  try {
    const snap = await swMsg('om:page-snapshot', { mode: 'full', na: { taskId: 'e2t-b04d', toolUseId: 'tu-b04d-s' } });
    assert.equal(snap.ok, true);
    const cm = await swMsg(NA_DELIVERY_MESSAGES.commit, { toolUseId: 'tu-b04d-s', taskId: 'e2t-b04d', ok: true, swGen: snap.result.na.swGen });
    assert.equal(cm.ok === false, false);
    const ext1 = snap.result.na.entries.find((e) => e.n === 1).external;
    const before = SWENV.execLog.length;
    SWENV.clickResult = { ok: true, clicked: '保存', note: '', url: '' };
    const pending = swMsg('om:page-click', { mode: 'do', ref: `omx-${ext1}`, tabId: TAB_ID, na: { taskId: 'e2t-b04d', toolUseId: 'tu-b04d-c', swGen: snap.result.na.swGen } });
    await tick();
    await flushTimers(15000);
    const click = await pending;
    assert.equal(click.ok, false, '主帧换代 → do 确定性拒绝（修复前：硬化注入打不进旧文档按不确定收口，更早版本两参直点新文档）');
    assert.equal(click.error.code, 'stale-generation');
    assert.equal(click.error.reason, 'doc-changed');
    assert.equal(click.error.navCode, 'stale_ref');
    assert.equal(click.error.deterministic, true, '拒绝发生在真输入前 = 结构化明确回执');
    assert.equal(click.error.dispatchState, 'not-dispatched');
    assert.equal(SWENV.execLog.slice(before).some((e) => e.fn === 'clickByRef'), false, '零点击注入（拒绝在副作用之前）');
    // type do 同款
    const beforeT = SWENV.execLog.length;
    SWENV.typeResult = { ok: true, url: '' };
    const pendingT = swMsg('om:page-type', { mode: 'do', ref: `omx-${ext1}`, tabId: TAB_ID, text: 'x', na: { taskId: 'e2t-b04d', toolUseId: 'tu-b04d-t', swGen: snap.result.na.swGen } });
    await tick();
    await flushTimers(15000);
    const ty = await pendingT;
    assert.equal(ty.ok, false);
    assert.equal(ty.error.code, 'stale-generation');
    assert.equal(ty.error.reason, 'doc-changed');
    assert.equal(SWENV.execLog.slice(beforeT).some((e) => e.fn === 'typeByRef'), false, '零写入注入');
    await drain();
  } finally {
    SWENV.snapTokens = null;
    SWENV.snapDocId = null;
    SWENV.factsDocId = null;
    await drain();
  }
});

test('验收 6·SW 原始出口⑥（桥链拒绝）：click do na 引用未交付编号——结构化 not-delivered/ref-unknown→stale_ref 不注入；条目内容零回显', async () => {
  swTab({ id: TAB_ID });
  // 先走一遍真实快照拿到本代 swGen（B07③：桥链 na 必带代次，缺了连交付判定都到不了）
  const snap = await swMsg('om:page-snapshot', { mode: 'full', na: { taskId: 'e2t', toolUseId: 'tu-x' } });
  assert.equal(snap.ok, true);
  const before = SWENV.execLog.length;
  const click = await swMsg('om:page-click', { mode: 'do', ref: 'omx-999', tabId: TAB_ID, na: { taskId: 'e2t', toolUseId: 'tu-x', swGen: snap.result.na.swGen } });
  assert.equal(click.ok, false);
  assert.equal(click.error.code, 'not-delivered');
  assert.equal(click.error.reason, 'ref-unknown');
  assert.equal(click.error.navCode, 'stale_ref');
  assert.equal(click.error.deterministic, true);
  assert.equal(click.error.dispatchState, 'not-dispatched');
  assert.equal(SWENV.execLog.length, before, '解析不到不注入');
  assert.ok(click.error.message.length > 0 && !click.error.message.includes('保存'), '拒绝信息不回显页面条目内容');
});

test('B06·SW 裸编号拒绝：旧桥不带 na 的 click/type do 一律 cap-missing 结构化拒绝——不注入（PRD 双向拒绝：旧桥+新扩展同口径）', async () => {
  swTab({ id: TAB_ID });
  const before = SWENV.execLog.length;
  const click = await swMsg('om:page-click', { mode: 'do', ref: 'omx-1', tabId: TAB_ID });
  assert.equal(click.ok, false, '裸编号点击拒绝');
  assert.equal(click.error.code, 'cap-missing');
  assert.equal(click.error.deterministic, true, '拒绝发生在真输入前 = 结构化明确回执');
  assert.equal(click.error.dispatchState, 'not-dispatched');
  const ty = await swMsg('om:page-type', { mode: 'do', ref: 'omx-1', tabId: TAB_ID, text: 'x' });
  assert.equal(ty.ok, false, '裸编号写入拒绝');
  assert.equal(ty.error.code, 'cap-missing');
  assert.equal(SWENV.execLog.length, before, '裸编号不注入（页面零接触）');
});

// ==========================================================================
// §2 扩展内入口（client.js）转发 + 连接绑定行（六类状态表第 5 行的回执侧）
// ==========================================================================

test('验收 6·扩展内入口：SW 结构化回执经 client._handleRequest 转发——出帧 error 六键不丢（真 SW 出口 → 真 client）', async () => {
  swTab({ id: TAB_ID });
  const client = getAgentClient({ onEvent: () => {} });
  const sent = [];
  SWENV.sendMessage = (msg) => swMsg(msg.type, msg.params); // 路由进同一份真 SW
  const oldWs = client._ws;
  client._ws = { readyState: 1, send: (s) => sent.push(JSON.parse(s)) };
  SWENV.tabs.delete(404); // tab-gone
  try {
    await client._handleRequest({ op: 'page.click', params: { mode: 'do', ref: 'omx-1', tabId: 404 }, id: 'q1' });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].id, 'q1');
    assert.equal(sent[0].ok, false);
    assert.deepEqual(sent[0].error, {
      code: 'tab-gone',
      message: '目标标签页已关闭或不存在',
      reason: 'tab-gone',
      deterministic: true,
      dispatchState: 'not-dispatched',
      navCode: 'stale_ref',
    });
  } finally {
    client._ws = oldWs;
    SWENV.sendMessage = null;
  }
});

test('验收 6·连接绑定行：请求期间断开重连（_ws 换新）——旧回执丢弃，不写上新连接（两个连接零写入）', async () => {
  swTab({ id: TAB_ID });
  const client = getAgentClient({ onEvent: () => {} });
  const sent = [];
  SWENV.sendMessage = (msg) => swMsg(msg.type, msg.params);
  const slow = { readyState: 1, send: (s) => sent.push(['old', JSON.parse(s)]) };
  const fresh = { readyState: 1, send: (s) => sent.push(['new', JSON.parse(s)]) };
  const oldWs = client._ws;
  client._ws = slow;
  const p = client._handleRequest({ op: 'page.click', params: { mode: 'do', ref: 'omx-1', tabId: TAB_ID }, id: 'q2' });
  client._ws = fresh; // 请求在途时连接换新（断开重连）
  try {
    await tick();
    await flushTimers(15000); // do 全程（注入 + 600ms 宽限）走完、回执就绪
    await p;
    assert.deepEqual(sent, [], '旧连接的回执不得写上新连接：两端零写入');
  } finally {
    client._ws = oldWs;
    SWENV.sendMessage = null;
    await drain();
  }
});

test('验收 6·扩展内入口（SW 亡）：sendMessage 无应答 → 本地错误保守收口（旧形状两键，无 K6 字段）', async () => {
  const client = getAgentClient({ onEvent: () => {} });
  const sent = [];
  const oldWs = client._ws;
  const oldSend = SWENV.sendMessage;
  SWENV.sendMessage = async () => null; // SW 刚被回收：sendMessage resolve null
  client._ws = { readyState: 1, send: (s) => sent.push(JSON.parse(s)) };
  try {
    await client._handleRequest({ op: 'page.type', params: { mode: 'do', ref: 'omx-1', text: 'x' }, id: 'q3' });
    assert.equal(sent[0].ok, false);
    assert.deepEqual(sent[0].error, { code: 'ext-error', message: '后台没有回应页面操作（service worker 可能刚被回收）' });
    assert.ok(!('deterministic' in sent[0].error), '本地错误（无 deterministic 证明）不带 K6 字段');
  } finally {
    SWENV.sendMessage = oldSend;
    client._ws = oldWs;
  }
});

// ==========================================================================
// §3 桥侧文本化两条路径（真 handler 吃 SW 同款回执重建的 Error）
// ==========================================================================

test('验收 6·桥侧文本化①（page_click do）：结构化 SW 回执 → 「点击执行失败：」前缀 + K6 块行（键序模板逐字）', async () => {
  const err = errFromPayload({ code: 'tab-gone', message: '目标标签页已关闭或不存在', reason: 'tab-gone', deterministic: true, dispatchState: 'not-dispatched', navCode: 'stale_ref' });
  const { deps } = mkClickDeps({ doErr: err });
  const r = await pageClickHandler(deps, { ref: '#1' });
  assert.equal(r.isError, true, '明确失败走 isError 错误渠道标记（工具行仍回灌模型，循环照常继续）');
  assert.equal(resultText(r), '点击执行失败：目标标签页已关闭或不存在\n'
    + 'VELA_NAV_ERROR code=stale_ref reason=tab-gone message=目标标签页已关闭或不存在 deterministic=true dispatchState=not-dispatched');
});

test('验收 6·桥侧文本化②（page_click do）：注入超时（无 deterministic）→ 不确定措辞 + K6 未知块——不降格 stale_ref、无前缀改写、不自动重发（r43 R2-12 反转：此前裸文本无块）', async () => {
  const err = errFromPayload({ code: 'exec-timeout', message: PAGE_CLICK_UNCERTAIN_TEXT });
  const { deps, calls } = mkClickDeps({ doErr: err });
  const r = await pageClickHandler(deps, { ref: '#1' });
  assert.ok(resultText(r).startsWith(PAGE_CLICK_UNCERTAIN_TEXT), '桥侧超时 / 已发未观察按不确定措辞转述（本体保留）');
  const f6b = parseNavErrorLine(resultText(r));
  assert.ok(f6b, 'R2-12：带 K6 未知块行（修复前无块行）');
  assert.equal(f6b.deterministic, 'false', '未知结果不判确定性');
  assert.equal(f6b.dispatchState, 'dispatch-unknown');
  assert.ok(!resultText(r).includes('stale_ref'), '不降格 stale_ref');
  assert.ok(!resultText(r).includes('点击执行失败'), '不走明确失败前缀');
  assert.equal(calls[PAGE_CLICK_OP].filter((c) => c.params.mode === 'do').length, 1, '未知执行结果不自动重发：恰好一次 do');
});

test('验收 6·桥侧文本化③（page_type do）：结构化 → 「输入执行失败：」前缀 + 块行；注入超时 → PAGE_TYPE_UNCERTAIN_TEXT 原样', async () => {
  const err = errFromPayload({ code: 'tab-inactive', message: '目标标签页已不在前台（用户切走了），为免写错页放弃本次输入', reason: 'tab-inactive', deterministic: true, dispatchState: 'not-dispatched', navCode: 'stale_ref' });
  const { deps } = mkTypeDeps({ doErr: err });
  const r = await pageTypeHandler(deps, { ref: '#1', text: '内容' });
  assert.equal(resultText(r), '输入执行失败：目标标签页已不在前台（用户切走了），为免写错页放弃本次输入\n'
    + 'VELA_NAV_ERROR code=stale_ref reason=tab-inactive message=目标标签页已不在前台（用户切走了），为免写错页放弃本次输入 deterministic=true dispatchState=not-dispatched');

  const err2 = errFromPayload({ code: 'exec-timeout', message: PAGE_TYPE_UNCERTAIN_TEXT });
  const { deps: deps2 } = mkTypeDeps({ doErr: err2 });
  const r2 = await pageTypeHandler(deps2, { ref: '#1', text: '内容' });
  // r43 R2-12 反转：注入超时不再只回裸文本——本体 + K6 未知块
  assert.ok(resultText(r2).startsWith(PAGE_TYPE_UNCERTAIN_TEXT), '不确定措辞本体保留');
  const f6t = parseNavErrorLine(resultText(r2));
  assert.ok(f6t, 'R2-12：带 K6 未知块行');
  assert.equal(f6t.deterministic, 'false');
  assert.equal(f6t.dispatchState, 'dispatch-unknown');
  assert.ok(!resultText(r2).includes('stale_ref'), '输入链同样不降格 stale_ref');
});

// ==========================================================================
// §4 LLM 链文本化（真 judge + 真 tool-loop：gate verdict / 工具 throw 两路）
// ==========================================================================

test('验收 6·LLM 文本化①：runtime site-blocked verdict 进真循环——拒绝文案本体在前 + K6 块行；工具不执行、循环继续', async () => {
  const verdict = judge({ tool: CLICK_TOOL, args: { ref: '#1' }, siteState: 'block', page: { ok: true, url: 'https://vela.test/x', signals: { ...NONE_SIGNALS }, target: { kind: 'element', ok: true, tag: 'button', cues: ['下一页'] } } });
  assert.equal(verdict.action, 'block');
  assert.equal(verdict.reason, 'site-blocked');
  const run = mkRun({ gate: async () => verdict });
  const r = await run.run();
  const toolRow = r.messages.find((m) => m.role === 'tool');
  assert.equal(toolRow.content,
    `用户禁止在这个网站使用 Vela，请换用其他方式或直接告诉用户。\n${formatNavErrorText(verdict.navError)}`);
  assert.ok(toolRow.content.includes('VELA_NAV_ERROR code=blocked_by_policy reason=site-rule '), 'K6 四码 + reason 逐字');
  assert.ok(toolRow.content.includes('deterministic=true dispatchState=not-dispatched'), '五字段在场');
  assert.equal(run.count(), 2, '循环继续（模型收到工具行后再次被请求）');
  await drain();
});

test('验收 6·LLM 文本化②（确定性判定不依赖错误码存在）：同一「click-failed / stale_ref / ref-unknown」——带 deterministic 得块行，不带则原样转述（raw 前缀），分流器只有 flag', async () => {
  // 工具 throw 结构化（真输入前明确回执）→ 块行（无 raw 前缀）
  const good = navError('click-failed', '点击目标已不在页面上', { k6Code: 'stale_ref', k6Reason: 'ref-unknown', messageKey: 'err-identity' });
  const run1 = mkRun({ tool: { name: 'probe', description: '', parameters: { type: 'object', properties: {} }, run: async () => { throw good; } }, args: {} });
  const r1 = await run1.run();
  const row1 = r1.messages.find((m) => m.role === 'tool');
  assert.equal(row1.content, 'VELA_NAV_ERROR code=stale_ref reason=ref-unknown message=点击目标已不在页面上 deterministic=true dispatchState=not-dispatched');
  assert.ok(!row1.content.includes('执行失败'), '结构化出口不走 raw 前缀');
  // 同码同 reason 但无 deterministic（已发未观察 / 旧形状）→ raw 转述：旧码不外泄为块、不判确定
  const coded = Object.assign(new Error('页面注入没有在预算内回话'), { code: 'click-failed', navCode: 'stale_ref', reason: 'ref-unknown' });
  const run2 = mkRun({ tool: { name: 'probe', description: '', parameters: { type: 'object', properties: {} }, run: async () => { throw coded; } }, args: {} });
  const r2 = await run2.run();
  const row2 = r2.messages.find((m) => m.role === 'tool');
  assert.equal(row2.content, '执行失败：页面注入没有在预算内回话');
  assert.ok(!row2.content.includes(NAV_ERROR_TEXT_PREFIX), '无 deterministic 不文本化成块（废除 e?.code 存在性 fallback）');
  await drain();
});

test('验收 6·终态路径与工具层错误渠道分离：gate block = 工具行（模型可读、循环继续）；nav-guard terminal = 终态落库即停（stopReason=returned）', async () => {
  // 工具层渠道：block verdict → isError 工具行，模型下一拍还能响应（stopReason end）
  const verdict = judge({ tool: CLICK_TOOL, args: { ref: '#1' }, siteState: 'block', page: { ok: true, url: 'https://vela.test/x', signals: { ...NONE_SIGNALS }, target: { kind: 'element', ok: true, tag: 'button', cues: ['下一页'] } } });
  const a = mkRun({ gate: async () => verdict });
  const ra = await a.run();
  const rowA = ra.messages.find((m) => m.role === 'tool');
  assert.equal(rowA.isError, true, '工具层渠道：isError 工具行');
  assert.equal(ra.stopReason, 'end', '循环继续（模型收到拒绝还能收尾）');
  assert.equal(a.count(), 2, '模型被再次请求（工具行回灌）');
  // 终态渠道：nav-guard terminal block（终局语义）→ 落库即停，不再请求模型
  const b = mkRun({
    gate: async () => ({ action: 'block', terminal: true, message: '本轮导航结果已记录，停止执行' }),
  });
  const rb = await b.run();
  assert.equal(rb.stopReason, 'returned', '终局语义：停止模型循环（end() 补齐未执行调用）');
  assert.equal(b.count(), 1, 'terminal 后不再请求模型');
  const rowB = rb.messages.find((m) => m.role === 'tool');
  assert.equal(rowB.isError, true);
  const upd = b.events.find((e) => e.kind === 'tool_call_update');
  assert.ok(upd, 'returned 终态走步骤行收口');
  await drain();
});

// ==========================================================================
// §5 验收 8 降级线：失败路径两阶段区分（未分发 vs 已发未观察）
// ==========================================================================

test('验收 8·降级线两阶段：真 SW 出口的失败路径 not-dispatched 与保守重建的 dispatch-unknown 两档并存且可区分；dispatchState 值域收在三态', async () => {
  swTab({ id: TAB_ID });
  // 阶段一（未分发）：真输入前拒绝 → not-dispatched
  const pre = await swMsg('om:page-click', { mode: 'do', ref: 'omx-1', tabId: 404 });
  assert.equal(pre.error.dispatchState, 'not-dispatched');
  assert.equal(pre.error.deterministic, true);
  // 阶段二（已发未观察）：注入超时 → 无 K6 证明 → 保守重建 dispatch-unknown
  SWENV.hang = 'snapInteractive';
  try {
    const pending = swMsg('om:page-snapshot', { mode: 'full' });
    await tick();
    await flushTimers(9000);
    const post = await pending;
    const b = navErrorBlock(errFromPayload(post.error));
    assert.equal(b.dispatchState, 'dispatch-unknown');
    assert.equal(b.deterministic, false);
  } finally {
    SWENV.hang = null;
  }
  // 冻结映射：失败路径（非成功回执）只落 not-dispatched / dispatch-unknown 两档；三态值域整体收口
  const states = new Set(NAV_ERROR_EXIT_MAP.map((r) => r.dispatchState));
  for (const s of states) assert.ok(DISPATCH_STATES.includes(s), `映射行 dispatchState ${s} 不在冻结三态`);
  assert.ok(states.has('not-dispatched') && states.has('dispatch-unknown'), '失败路径两阶段在冻结映射中并存');
  const unknownRows = NAV_ERROR_EXIT_MAP.filter((r) => r.dispatchState === 'dispatch-unknown');
  assert.equal(unknownRows.length, 2, 'dispatch-unknown 两行：桥断连/注入超时/结果未知 + 已发事件未观察效果（executionHold / 禁自动重发）');
  for (const row of unknownRows) assert.equal(row.deterministic, false, '未知档一律不给 deterministic');
  await drain();
});

// ==========================================================================
// §6 验收 10：四态交叉表④行（cap-missing）+ S13 四类输入分别断言是否真实注入
// ==========================================================================

test('验收 10·交叉表④（身份严格场景，B06 收严）：新桥+旧扩展（caps 无 refContractV1）→ cap-missing 结构化拒绝——不弹卡、零反向请求（敏感与否同口径，页面零接触）', async () => {
  const { deps, calls } = mkTypeDeps({
    refContract: false,
    meta: { url: 'https://pay.test/form', title: '付款页', tabId: 5, element: { ok: true, tag: 'input', note: '这是敏感输入框' } },
  });
  const r = await pageTypeHandler(deps, { ref: '#1', text: '机密内容' });
  assert.ok(resultText(r).includes('cap-missing'), '拒绝码写进文案');
  assert.ok(resultText(r).includes('更新 Vela 扩展'), '升级路径中文提示');
  assert.ok(!resultText(r).includes('机密内容'), '拒绝文本零回显写入内容');
  assert.equal(calls[PAGE_TYPE_OP].length, 0, 'B06：零反向请求（拒绝发生在 meta 之前，页面零接触）');
  assert.equal(calls.asked, 0, '身份严格场景不弹审批卡');
});

test('验收 10·方案 A 对照（桥接写入审批后可写，R2-05 进真实内核）：审批恰一次、do 恰一次、真 typeByRef 照写入敏感框——回执 note 驱动全地址脱敏（meta 反查没认出也能兜住）', async () => {
  // meta 元素 note 留空（反查面没认出敏感）——脱敏必须由真实内核回执的 note 驱动
  //（formatPageTypeResult 的 r.note 判敏），验「内核敏感判定 → 回执 → 展示面全地址脱敏」整链
  const { deps, calls } = mkTypeDeps({
    refContract: true, naTaskId: 't-qa',
    meta: { url: 'https://pay.test/form', title: '付款页', tabId: 5, element: { ok: true, tag: 'textarea', note: '', aria: '备注' } },
    kernelDo: kernelTypeDoSw,
  });
  const r = await pageTypeHandler(deps, { ref: '#1', text: '机密内容', submit: true });
  assert.ok(!r.isError, 'refContractV1 生效：审批后照常写入（桥接引擎不硬拒绝——修复前真实内核回 {ok:false,error:sensitive}）');
  assert.equal(calls.asked, 1, '恰好一次审批');
  assert.equal(calls[PAGE_TYPE_OP].length, 2, 'meta + do 两跳');
  const doCall = calls[PAGE_TYPE_OP][1];
  assert.equal(doCall.params.mode, 'do');
  assert.deepEqual(doCall.params.na, { taskId: 't-qa', toolUseId: 'tu-qa-1', swGen: 'sw-qa-1' }, 'do 带 na（执行前 SW 权威复核；swGen = 桥侧当前代次）');
  assert.equal(doCall.params.text, '机密内容', 'do 参数本就是要写入的内容（红线在展示面掩码，不在协议面）');
  // 真实内核证据：敏感框（aria-label 验证码）真写入、input/change 真派发、回执 typedLen 是
  // 真字符数、敏感注记随回执带回（kernelTypeDoSw.runs 带回内核侧行为）
  const outText = resultText(r);
  assert.ok(outText.includes('已写入 4 个字符'), `真实内核回执字符数在文案里：${outText.slice(0, 120)}`);
  assert.ok(outText.includes('到 <textarea>（这是敏感输入框）'), '内核敏感判定转脱敏注记：目标行敏感标注（meta 没认出，note 驱动）');
  assert.ok(outText.includes('已派发 Enter 提交'), 'submit 场景 Enter 注记保留');
  assert.ok(outText.includes('导航到了 https://pay.test'), '导航事实保留（地址只留 origin）');
  assert.ok(!outText.includes('机密内容'), '结果文本零写入原文');
  assert.ok(!outText.includes('?code='), '内核 note 驱动：查询串地址出口只留 origin（r.url / navTo 全遮）');
  assert.ok(!outText.includes('「'), '敏感目标行不引任何文本（含 meta 的 aria）');
});

test('验收 10·S13 四类输入：缺 caps / 畸形 caps → 工具自报不可用零请求；缺身份字段 → 结构化拒绝（B06 收严，不降 legacy 注入）；正常新协议 → na 在场真实注入', async () => {
  // 类 1 缺 caps：工具不在能力集 → 自报不可用，requestExt 零调用（不注入）
  const c1 = mkTypeDeps({});
  c1.deps.caps = undefined;
  const r1 = await pageTypeHandler(c1.deps, { ref: '#1', text: 'x' });
  assert.equal(resultText(r1), PAGE_TYPE_UNSUPPORTED_TEXT, '缺 caps：工具自报不可用');
  assert.equal(c1.calls[PAGE_TYPE_OP].length, 0, '缺 caps：零反向请求');
  // 类 2 畸形 caps：非 === true 一律按缺位算——parseCaps 归一层不认字符串 'yes'/'true'，
  // 归一产物喂 handler 与缺 caps 同一出口（自报不可用、零请求）
  const parsed = parseCaps({ pageTypeV1: 'yes', refContractV1: 'true' });
  assert.equal(parsed.type, false, '畸形 pageTypeV1 不算协商成功');
  assert.equal(parsed.refContract, false, '畸形 refContractV1 不算协商成功');
  const c2 = mkTypeDeps({});
  c2.deps.caps = parsed;
  const r2 = await pageTypeHandler(c2.deps, { ref: '#1', text: 'x' });
  assert.equal(resultText(r2), PAGE_TYPE_UNSUPPORTED_TEXT, '畸形 caps 与缺 caps 同一自报不可用文案');
  assert.equal(c2.calls[PAGE_TYPE_OP].length, 0, '畸形 caps：零反向请求');
  // 类 3 缺身份字段（naTaskId 缺 → 身份四要素不全）：B06 结构化拒绝——不降 legacy 真实注入
  //（PRD §四 P0-3 / 验收 10：缺任一必需身份能力即拒绝副作用执行，新旧组合同口径）。
  // mkClickDeps 默认已带 naTaskId（默认世界=新桥+新扩展），这里删字段构造缺位
  const c3 = mkClickDeps({});
  delete c3.deps.naTaskId;
  const r3 = await pageClickHandler(c3.deps, { ref: '#1' });
  assert.ok(r3.isError, '缺身份字段：结构化拒绝');
  assert.ok(resultText(r3).includes('cap-missing'), '拒绝码写进文案');
  assert.equal(c3.calls[PAGE_CLICK_OP].length, 0, '零反向请求（不注入）');
  assert.equal(c3.calls.asked, 0, '不弹审批卡');
  // 类 4 正常新协议：na 在场 → do 带 na + 外部编号换算（真实注入走 SW 权威复核）
  const c4 = mkClickDeps({ refContract: true, naTaskId: 't-qa' });
  const r4 = await pageClickHandler(c4.deps, { ref: '#1' });
  assert.ok(!r4.isError);
  const do4 = c4.calls[PAGE_CLICK_OP][1].params;
  assert.deepEqual(do4.na, { taskId: 't-qa', toolUseId: 'tu-qa-1', swGen: 'sw-qa-1' }, '正常新协议：do 带 na（含代次）');
  assert.ok(resultText(r4).startsWith('已点击 #5'), '回执用外部整数换算文本行（页内 token 不出页）');
});

// ==========================================================================
// §7 验收 11（部分）：敏感哨兵不进 K6 错误面（哨兵矩阵 6×9 归 E 包扩本文件）
// ==========================================================================

test('验收 11·哨兵不进 K6 错误面：type-sensitive verdict 的 K6 五字段与文本化输出只带固定文案，哨兵零出现', async () => {
  const sentinel = `VELA-SENTINEL-${Math.random().toString(36).slice(2, 10)}`;
  const verdict = judge({
    tool: TYPE_TOOL,
    args: { ref: 3, text: sentinel },
    page: { ok: true, url: 'https://pay.test/form', signals: { ...NONE_SIGNALS, password: true }, target: { kind: 'element', ok: false, cues: [sentinel] }, sensitiveHit: true },
  });
  assert.equal(verdict.action, 'block');
  assert.equal(verdict.reason, 'type-sensitive');
  // K6 五字段：message 是冻结固定文案，不含哨兵；整个结论对象零哨兵
  assert.deepEqual(verdict.navError, {
    code: 'blocked_by_policy', reason: 'sensitive-input', message: TYPE_TEXT_MESSAGES.sensitive, deterministic: true, dispatchState: 'not-dispatched',
  });
  assert.ok(!JSON.stringify(verdict).includes(sentinel), '结论对象零哨兵（要写的文本不进判定结论）');
  const text = formatNavErrorText(verdict.navError);
  assert.ok(text.includes('code=blocked_by_policy reason=sensitive-input'));
  assert.ok(!text.includes(sentinel), '文本化输出哨兵零出现');
  // LLM 引擎硬拒绝（方案 A）：真循环展示面 + 协议面都只带固定文案 + 块行
  const run = mkRun({ tool: TYPE_TOOL, args: { ref: 3, text: sentinel }, gate: async () => verdict });
  const r = await run.run();
  const toolRow = r.messages.find((m) => m.role === 'tool');
  assert.ok(toolRow.content.startsWith(TYPE_TEXT_MESSAGES.sensitive), 'LLM 硬拒绝文案本体不变');
  assert.ok(toolRow.content.includes('VELA_NAV_ERROR code=blocked_by_policy reason=sensitive-input'), '块行在场');
  assert.ok(!toolRow.content.includes(sentinel), '协议面零回显');
  assert.ok(!JSON.stringify(run.events).includes(sentinel), '展示事件流零回显（步骤行 detail 走字符数掩码）');
  await drain();
});

// ==========================================================================
// §8 executionHold 六负例（TRD §3.4 D7，E 包核验锚点「verify-error-contract 六负例」）：
//   ①多条 unknown 不互覆盖 ②换编号换 token 命中原限制 ③旧回执迟到不改限制
//   ④桥超时但 SW 未登记仍限制 ⑤用户只批准其中一条 ⑥LLM 与桥双链各自拦截
// 双链行为面各走真实代码：LLM 链 = 真工具循环 + 真守卫（holds 出厂自带）；桥链 = 真
// pageClickHandler / pageTypeHandler + deps.holds（生产由 server.js runTurn 注入）
// ==========================================================================

test('r43 E·六负例①⑤（桥链）：两条目标各自 unknown 记录互不覆盖；审批卡明示「结果未知」，允许后只解除批准的那一条', async () => {
  const store = createHoldStore();
  const holds = { store, taskId: 'sess-hold-15', source: 'bridge' };
  const elA = { ok: true, tag: 'button', text: '保存' };
  const elB = { ok: true, tag: 'button', text: '删除' };
  // 目标 A：桥超时（非 deterministic）→ unknown → 记录保持
  const tA = mkClickDeps({ holds, meta: { url: 'https://vela.test/list', title: '列表页', tabId: 5, element: elA }, doErr: new Error('等待扩展应答超时') });
  const rA = await pageClickHandler(tA.deps, { ref: '#1' });
  assert.ok(resultText(rA).includes('超时'), `桥超时按不确定措辞原样；实际：${resultText(rA).slice(0, 60)}`);
  assert.ok(!tA.calls.grantReq.detail.includes(HOLD_CARD_LINE), '首点无未知记录，卡面不带明示行');
  assert.equal(store.holdsForTask('sess-hold-15').length, 1, 'armed 即登记');
  // 目标 B：同样超时 → 第二条记录，与 A 并存
  const tB = mkClickDeps({ holds, meta: { url: 'https://vela.test/list', title: '列表页', tabId: 5, element: elB }, doErr: new Error('等待扩展应答超时') });
  await pageClickHandler(tB.deps, { ref: '#2' });
  const recs = store.holdsForTask('sess-hold-15');
  assert.equal(recs.length, 2, '①两条 unknown 记录并存，互不覆盖');
  assert.notEqual(recs[0].holdId, recs[1].holdId);
  assert.notEqual(recs[0].semanticKey, recs[1].semanticKey, '两个目标的稳定键各归各');
  assert.deepEqual(Object.keys(recs[0]), [...HOLD_RECORD_FIELDS], '记录恒五字段');
  // unknown 结算：只升级被结算那条的 source，另一条不动
  const recA = recs.find((r) => r.semanticKey === semanticKeyOf({ kind: 'page_click', tag: 'button', text: '保存' }));
  assert.ok(recA, 'A 记录按桥链键公式可寻址');
  const s1 = store.settle('sess-hold-15', recA.holdId, 'unknown', { source: 'llm' });
  assert.equal(s1.settled, true, 'unknown 结算 = 保持 + source 升级');
  const after1 = store.holdsForTask('sess-hold-15');
  assert.equal(after1.length, 2, 'unknown 结算不移除记录');
  assert.equal(after1.find((r) => r.holdId === recA.holdId).source, 'llm', '被结算那条 source 升级');
  assert.equal(after1.find((r) => r.holdId !== recA.holdId).source, 'bridge', '另一条 source 不被连带');
  // ⑤ 第三次点击目标 A：卡面带明示行（本链命中的记录在卡上），允许后只解除 A
  const tA2 = mkClickDeps({ holds, meta: { url: 'https://vela.test/list', title: '列表页', tabId: 5, element: elA } });
  const rA2 = await pageClickHandler(tA2.deps, { ref: '#1' });
  assert.ok(resultText(rA2).includes('已点击'), '用户明示允许后照常执行');
  assert.ok(tA2.calls.grantReq.detail.includes(HOLD_CARD_LINE), '卡面明示「上一次结果未知」——允许即明示重新执行');
  const after2 = store.holdsForTask('sess-hold-15');
  assert.equal(after2.length, 1, '只解除批准的那一条');
  assert.equal(after2[0].semanticKey, semanticKeyOf({ kind: 'page_click', tag: 'button', text: '删除' }), 'B 的记录原样保留');
  // B 仍限制：再来目标 B 点击，卡面照带明示行
  const tB2 = mkClickDeps({ holds, meta: { url: 'https://vela.test/list', title: '列表页', tabId: 5, element: elB } });
  await pageClickHandler(tB2.deps, { ref: '#2' });
  assert.ok(tB2.calls.grantReq.detail.includes(HOLD_CARD_LINE), '未被解除的记录继续限制');
});

test('r43 E·六负例②③（LLM 链）：换编号换 token 命中原限制（分发前拒绝零注入）；旧回执迟到一次性；明确回执解除后照常执行', async () => {
  const nav = createNavGuard();
  swTab({ id: TAB_ID });
  // gate verdict 带点击目标（生产由 judge 从 pageFacts target 透传；这里按同形状直给）
  const gate = async () => ({ action: 'run', target: { kind: 'element', ok: true, tag: 'button', role: '', cues: ['保存'] } });
  const wantKey = semanticKeyOf({ kind: 'click_element', tag: 'button', role: '', text: '保存' });
  naMirrorOn(); // na 镜像进真 SW：快照编号 = 任务内外部整数（永不复用），引用解析 / 执行前复核全走真链路
  // 多步驱动器（快照必须先于点击：守卫的前置检查没有编号账直接拒绝，hold 检查在它后面）
  const loopOf = (stepList) => {
    let i = 0;
    return runToolLoop({
      messages: [], tools: [SNAP_TOOL, CLICK_TOOL],
      callModel: async () => {
        if (i >= stepList.length) return { toolCalls: [] };
        const s = stepList[i++];
        return { toolCalls: [{ id: `c${i}`, name: s.name, arguments: s.args }] };
      },
      gate,
      approve: async () => true,
      maxSteps: 8,
      state: { navGuard: nav },
    });
  };
  // 点击阶段真实页面注入计数（快照的 snapInteractive 注入不算——「零注入」指被拒的这次操作）
  const clickInjectionsSince = (from) => SWENV.execLog.slice(from)
    .filter((c) => c.fn === 'clickByRef' || c.fn === 'overlayProbe').length;
  try {
    // 第一次点击：先快照建立编号账，再点击——注入永不回话（runIn 8s 预算兜底）→ 非确定性错误 → hold 保持
    SWENV.snapItems = [{ n: 1, tag: 'button', text: '保存', aria: '', path: 'body > button' }];
    SWENV.hang = 'clickByRef';
    const p1 = loopOf([{ name: 'snapshot_interactive', args: {} }, { name: 'click_element', args: { ref: '#1' } }]);
    const r1 = await pumpUntil(p1); // 并发泵：链路挂上 8s 注入预算后泵点火 → 非确定性兜底收口
    const row1 = r1.messages.find((m) => m.role === 'tool' && m.name === 'click_element');
    assert.equal(row1.isError, true, '注入预算兜底：非确定性失败照常报错');
    const recs = nav.holds.holdsForTask(nav.taskId);
    assert.equal(recs.length, 1, '非确定性失败：hold 记录保持');
    assert.deepEqual(Object.keys(recs[0]), [...HOLD_RECORD_FIELDS], '记录恒五字段');
    assert.equal(recs[0].semanticKey, wantKey, `键 = kind|tag|role|文本哈希（不含 ref/token）：${recs[0].semanticKey}`);
    assert.ok(!recs[0].semanticKey.includes('保存'), '键面只有哈希，原文零回显');
    assert.equal(recs[0].source, 'llm');
    // ② 换编号换 token：页面重排后重新快照（同一目标拿到新外部编号，旧编号已随失效批次作废）
    // → 用新编号引用同一目标：解析 / 执行前复核都过，卡在 hold（键不含 ref / token / 快照身份），
    // 分发前拒绝、零注入
    SWENV.hang = null;
    SWENV.snapItems = [
      { n: 1, tag: 'button', text: '取消', aria: '', path: 'body > button[1]' },
      { n: 2, tag: 'button', text: '保存', aria: '', path: 'body > button[2]' },
    ];
    const beforeInj = SWENV.execLog.length;
    const p2 = loopOf([{ name: 'snapshot_interactive', args: {} }, { name: 'click_element', args: { ref: '#3' } }]);
    const r2 = await pumpUntil(p2);
    const row2 = r2.messages.find((m) => m.role === 'tool' && m.name === 'click_element');
    assert.equal(row2.isError, true);
    assert.equal(row2.content, HOLD_REFUSE_TEXT, '换编号同目标命中限制（键不含 ref / token / 快照身份）');
    assert.equal(clickInjectionsSince(beforeInj), 0, '分发前拒绝：零注入（页面零接触）');
    await drain();
    // ③ 旧回执迟到：结构化明确回执解除一次；同 holdId 迟到重复回执无效、不误删他记录
    const cleared = nav.holds.settle(nav.taskId, recs[0].holdId, 'cleared');
    assert.equal(cleared.settled, true, '未分发证明（结构化明确回执）解除路径①');
    const late = nav.holds.settle(nav.taskId, recs[0].holdId, 'cleared');
    assert.equal(late.settled, false, '一次性：移除后同 holdId 再结算无效（旧回执不复活）');
    // 解除后同目标（同一新编号）照常执行；成功回执不留残留
    const p3 = loopOf([{ name: 'click_element', args: { ref: '#3' } }]);
    const r3 = await pumpUntil(p3);
    const row3 = r3.messages.find((m) => m.role === 'tool');
    assert.ok(row3.content.startsWith('已点击 #3'), `解除后照常执行；实际：${row3.content.slice(0, 80)}`);
    assert.equal(nav.holds.holdsForTask(nav.taskId).length, 0, '明确成功回执解除本条，无残留');
  } finally {
    SWENV.hang = null;
    naMirrorOff();
    await drain();
  }
});

test('r43 E·六负例④（桥链）：桥超时 / 扩展 uncertain 回执——SW 侧什么都没登记也照常限制', async () => {
  const store = createHoldStore();
  const holds = { store, taskId: 'sess-hold-4', source: 'bridge' };
  // refContract 不开（na 编号域全关，SW 未登记任何交付条目）：桥超时仍留限制
  const t1 = mkClickDeps({ holds, doErr: errFromPayload({ code: 'exec-timeout', message: PAGE_CLICK_UNCERTAIN_TEXT }) });
  const r1 = await pageClickHandler(t1.deps, { ref: '#1' });
  // r43 R2-12 反转：桥超时不再只回裸文本——不确定措辞 + K6 未知结果块（isError，此前裸文本无块）
  assert.ok(resultText(r1).startsWith(PAGE_CLICK_UNCERTAIN_TEXT), '桥超时不确定措辞仍在；实际：' + resultText(r1).slice(0, 120));
  const f1r12 = parseNavErrorLine(resultText(r1));
  assert.ok(f1r12, '桥超时带 K6 未知块');
  assert.equal(f1r12.deterministic, 'false');
  assert.equal(f1r12.dispatchState, 'dispatch-unknown');
  assert.equal(store.holdsForTask('sess-hold-4').length, 1, '桥超时（无 deterministic）记录保持——不依赖 SW 登记');
  // 扩展 uncertain 回执（显式 dispatchState，SW do 注入预算兜底加法）同样保持
  const t2 = mkClickDeps({ holds, click: { ok: true, clicked: 'omx-1', url: 'https://vela.test/list', uncertain: true, dispatchState: 'dispatch-unknown' } });
  const r2 = await pageClickHandler(t2.deps, { ref: '#1' });
  assert.ok(resultText(r2).includes('点击已发出'), 'uncertain 回执按不确定措辞转述（不误报失败、不假定成功）');
  assert.ok(t2.calls.grantReq.detail.includes(HOLD_CARD_LINE), '第二次同目标：卡面明示仍限制');
  assert.equal(store.holdsForTask('sess-hold-4').length, 1, 'dispatch-unknown 回执不解除记录');
  // 对照：正常回执（无 uncertain / 无 dispatch-unknown）→ 解除
  const t3 = mkClickDeps({ holds, click: { ok: true, clicked: 'omx-1', url: 'https://vela.test/list' } });
  await pageClickHandler(t3.deps, { ref: '#1' });
  assert.equal(store.holdsForTask('sess-hold-4').length, 0, '正常回执（结果已确定）解除');
});

test('r43 E·六负例⑥：LLM 链与桥链各自持有 store——各自拦截，互不串扰（文案面各归各：拒绝文本 ∨ 卡面行）', async () => {
  const llmKey = semanticKeyOf({ kind: 'click_element', tag: 'a', role: '', text: 'LLM链目标' });
  const bridgeKey = semanticKeyOf({ kind: 'page_click', tag: 'button', text: '桥链目标' });
  const nav = createNavGuard();
  nav.holds.arm({ taskId: nav.taskId, semanticKey: llmKey, expectedTarget: 'ref:1', source: 'llm' });
  const store = createHoldStore();
  const holds = { store, taskId: 'sess-hold-6', source: 'bridge' };
  store.arm({ taskId: 'sess-hold-6', semanticKey: bridgeKey, expectedTarget: 'ref:2', source: 'bridge' });
  // 互不串扰（store 面）
  assert.deepEqual(nav.holds.match(nav.taskId, bridgeKey), [], 'LLM 链看不见桥链的记录');
  assert.deepEqual(store.match('sess-hold-6', llmKey), [], '桥链看不见 LLM 链的记录');
  // 行为面：LLM 链同键目标 → 分发前 HOLD_REFUSE_TEXT（工具结果面）。点击前先快照建立编号账
  //（守卫前置检查次序：无账直拒，hold 检查在账检查后面——要打到 hold 就必须先有账）
  const gate = async () => ({ action: 'run', target: { kind: 'element', ok: true, tag: 'a', role: '', cues: ['LLM链目标'] } });
  swTab({ id: TAB_ID });
  naMirrorOn();
  SWENV.snapItems = [{ n: 1, tag: 'a', text: 'LLM链目标', aria: '', path: 'body > a' }];
  let stepI = 0;
  const steps6 = [{ name: 'snapshot_interactive', args: {} }, { name: 'click_element', args: { ref: '#1' } }];
  const p6 = runToolLoop({
    messages: [], tools: [SNAP_TOOL, CLICK_TOOL],
    callModel: async () => {
      if (stepI >= steps6.length) return { toolCalls: [] };
      const s = steps6[stepI++];
      return { toolCalls: [{ id: `c6-${stepI}`, name: s.name, arguments: s.args }] };
    },
    gate,
    approve: async () => true,
    maxSteps: 8,
    state: { navGuard: nav },
  });
  try {
    await drain();
    const r = await p6;
    const row = r.messages.find((m) => m.role === 'tool' && m.name === 'click_element');
    assert.equal(row.content, HOLD_REFUSE_TEXT, 'LLM 链拒绝走工具结果文案');
  } finally {
    naMirrorOff();
  }
  await drain();
  // 行为面：桥链同键目标 → 审批卡 HOLD_CARD_LINE（卡面），允许后解除的是桥链那条
  const t = mkClickDeps({ holds, meta: { url: 'https://vela.test/list', title: '列表页', tabId: 5, element: { ok: true, tag: 'button', text: '桥链目标' } } });
  await pageClickHandler(t.deps, { ref: '#3' });
  assert.ok(t.calls.grantReq.detail.includes(HOLD_CARD_LINE), '桥链拒绝走卡面明示行');
  assert.equal(store.holdsForTask('sess-hold-6').length, 0, '允许后解除桥链那条');
  assert.equal(nav.holds.holdsForTask(nav.taskId).length, 1, 'LLM 链的记录不受桥链执行影响');
});

// ==========================================================================
// §8.5 B13 修复反例（Codex R1）：自动放行绕过 hold + 一次允许解除多条
// ==========================================================================

test('r43 E·B13②（桥链反例）：同一目标两条 unknown 记录——审批绑定具体 holdId，一次允许只解除一条', async () => {
  const store = createHoldStore();
  const holds = { store, taskId: 'sess-hold-b13', source: 'bridge' };
  const el = { ok: true, tag: 'button', text: '删除' };
  // 预置：同一目标两条 unknown 记录（互不覆盖，直 arm 隔离被测行为）
  const sameKey = semanticKeyOf({ kind: 'page_click', tag: 'button', text: '删除' });
  store.arm({ taskId: 'sess-hold-b13', semanticKey: sameKey, expectedTarget: '#1', source: 'bridge' });
  store.arm({ taskId: 'sess-hold-b13', semanticKey: sameKey, expectedTarget: '#2', source: 'bridge' });
  assert.equal(store.holdsForTask('sess-hold-b13').length, 2, '同一目标两条 unknown 并存（互不覆盖）');
  // 用户只允许一次：只解除绑定到这次审批的那一条，另一条继续限制
  const t3 = mkClickDeps({ holds, meta: { url: 'https://vela.test/list', title: '列表页', tabId: 5, element: el } });
  const r3 = await pageClickHandler(t3.deps, { ref: '#1' });
  assert.ok(resultText(r3).includes('已点击'), '允许后照常执行');
  assert.equal(store.holdsForTask('sess-hold-b13').length, 1, '一次允许只解除一条（反例：修复前剩 0）');
  // 剩下的记录继续限制：同目标再点，卡面照带明示行
  const t4 = mkClickDeps({ holds, meta: { url: 'https://vela.test/list', title: '列表页', tabId: 5, element: el } });
  await pageClickHandler(t4.deps, { ref: '#1' });
  assert.ok(t4.calls.grantReq.detail.includes(HOLD_CARD_LINE), '未被解除的记录继续限制（卡面明示）');
});

test('r43 E·B13①（LLM 链真 judge 反例）：自动放行 run 结论带点击目标——同目标 unknown 记录在 bypass 下照样拦下（修复前 run 不带 target → 空键查询漏匹配 → 真执行）', async () => {
  const nav = createNavGuard();
  swTab({ id: TAB_ID });
  SWENV.snapItems = [{ n: 1, tag: 'button', text: '保存', aria: '', path: 'body > button' }];
  naMirrorOn();
  // 闸门 = 生产组合的 judge 一步：工具自己的 facts（真 pageFacts 反查点击目标）+ 真 judge
  const gateOf = (mode) => async ({ tool, args }) => judge({
    tool, args, ...(mode ? { mode } : {}),
    page: tool.facts ? await tool.facts(args, { nav, target: { tabId: TAB_ID } }) : { ok: true, url: 'https://vela.test/list', signals: { ...NONE_SIGNALS } },
  });
  const loopOf = (gate, steps) => {
    let i = 0;
    return runToolLoop({
      messages: [], tools: [SNAP_TOOL, CLICK_TOOL],
      callModel: async () => {
        if (i >= steps.length) return { toolCalls: [] };
        const s = steps[i];
        i += 1;
        return { toolCalls: [{ id: `c${i}`, name: s.name, arguments: s.args }] };
      },
      gate,
      approve: async () => true,
      maxSteps: 8,
      state: { navGuard: nav },
    });
  };
  const clickInjectionsSince = (from) => SWENV.execLog.slice(from)
    .filter((c) => c.fn === 'clickByRef' || c.fn === 'overlayProbe').length;
  try {
    // 阶段 A（普通档）：ask 结论带 target（既有契约）→ 允许 → 点击注入永不回话 → 未知记录
    // 以真目标稳定键登记
    SWENV.hang = 'clickByRef';
    const pA = loopOf(gateOf(null), [{ name: 'snapshot_interactive', args: {} }, { name: 'click_element', args: { ref: '#1' } }]);
    const rA = await pumpUntil(pA);
    const rowA = rA.messages.find((m) => m.role === 'tool' && m.name === 'click_element');
    assert.equal(rowA.isError, true, '阶段 A：注入预算兜底收口（非确定性）');
    const recs = nav.holds.holdsForTask(nav.taskId);
    assert.equal(recs.length, 1, '阶段 A：未知记录已登记');
    assert.notEqual(recs[0].semanticKey, '', `阶段 A：记录键来自 ask 结论的真目标（非空稳定键）：${recs[0].semanticKey}`);
    // 阶段 B（自动放行）：同目标重试——run 结论必须带同一稳定键才匹配得上；命中即分发前拒绝、零注入
    //（编号账没动，'#1' 仍是阶段 A 快照登记的那个外部整数）
    SWENV.hang = null;
    const beforeInj = SWENV.execLog.length;
    const pB = loopOf(gateOf('bypassPermissions'), [{ name: 'click_element', args: { ref: '#1' } }]);
    const rB = await pumpUntil(pB);
    const rowB = rB.messages.find((m) => m.role === 'tool' && m.name === 'click_element');
    assert.equal(rowB.isError, true, '阶段 B：自动放行被 hold 拦下');
    assert.equal(rowB.content, HOLD_REFUSE_TEXT, `拒绝文案固定；实际：${String(rowB.content).slice(0, 60)}`);
    assert.equal(clickInjectionsSince(beforeInj), 0, '分发前拒绝：零注入（修复前这里真执行）');
    assert.equal(nav.holds.holdsForTask(nav.taskId).length, 1, '拒绝不解除记录');
  } finally {
    SWENV.hang = null;
    naMirrorOff();
    await drain();
  }
});

// ==========================================================================
// §9 敏感哨兵矩阵（D8，核验锚点「verify-error-contract 哨兵」）：哨兵值真实在场
// （写入参数 / 探针 / 注入参数里带着它走完全链），六类输出面零回显——
// 错误码 / 错误原因 / 审批卡 / 工具结果 / 交还 JSON / 诊断记录
// ==========================================================================

const SENTINEL = 'Psw0rd!敏感哨兵值';

test('r43 E·哨兵矩阵①（桥链审批卡 + 工具结果）：敏感输入框写入——卡面只给字符数掩码，回执只给字符数，全文零回显', async () => {
  const store = createHoldStore();
  const holds = { store, taskId: 'sess-sentinel-1', source: 'bridge' };
  const t = mkTypeDeps({
    holds,
    refContract: true, // 身份严格场景的对照面：敏感框 + refContractV1 生效 → 照常审批（缺能力会在弹卡前被 cap-missing 拒绝）
    naTaskId: 'na-sentinel-1',
    meta: { url: 'https://vela.test/list', title: '列表页', tabId: 5, element: { ok: true, tag: 'input', sensitive: true, note: '' } },
    typed: { ok: true, url: 'https://vela.test/list', typedLen: SENTINEL.length },
  });
  const r = await pageTypeHandler(t.deps, { ref: '#2', text: SENTINEL });
  const detail = t.calls.grantReq.detail || '';
  assert.ok(detail.includes(`将写入 ${SENTINEL.length} 个字符（内容不展示）`), '审批卡只给字符数掩码');
  assert.ok(detail.includes('这是敏感输入框'), '目标行带行内标注');
  assert.ok(!detail.includes(SENTINEL), '审批卡零回显');
  const out = resultText(r);
  assert.ok(out.includes(`已写入 ${SENTINEL.length} 个字符`), `工具结果只给字符数；实际：${out.slice(0, 80)}`);
  assert.ok(!out.includes(SENTINEL), '工具结果零回显');
  assert.ok(JSON.stringify(t.calls).indexOf(SENTINEL) >= 0, '哨兵确实在链路里走过（do 参数）——不是空跑');
});

test('r43 E·哨兵矩阵②（错误码 / 错误原因 + LLM 工具结果）：sensitiveHit 前置硬拒绝——拒绝文案与 K6 块逐字固定，零回显', async () => {
  // 真 judge：facts 带 sensitiveHit（typeFacts 敏感并集或页内探针判敏都落到这一个布尔）
  const verdict = judge({
    tool: TYPE_TOOL, args: { ref: 2, text: SENTINEL },
    page: { ok: true, url: 'https://vela.test/list', signals: { ...NONE_SIGNALS }, target: { kind: 'element', ok: true, tag: 'input', cues: [SENTINEL] }, sensitiveHit: true },
  });
  assert.equal(verdict.action, 'block', '前置硬拒绝：审批卡都不出');
  assert.equal(verdict.message, TYPE_TEXT_MESSAGES.sensitive);
  assert.equal(verdict.navError.code, 'blocked_by_policy');
  assert.equal(verdict.navError.reason, 'sensitive-input');
  const blockText = formatNavErrorText(verdict.navError);
  assert.ok(blockText.includes('reason=sensitive-input'), '错误码 / 错误原因逐字固定');
  for (const face of [verdict.message, blockText, JSON.stringify(verdict)]) {
    assert.ok(!face.includes(SENTINEL), '错误码 / 错误原因 / 结论 JSON 零回显');
  }
  // 进真循环：拒绝文案本体 + K6 块行作为工具结果回灌模型
  const run = mkRun({ gate: async () => verdict, tool: TYPE_TOOL, args: { ref: 2, text: SENTINEL } });
  const r = await run.run();
  const row = r.messages.find((m) => m.role === 'tool');
  assert.equal(row.content, `${TYPE_TEXT_MESSAGES.sensitive}\n${blockText}`, 'LLM 链工具结果 = 固定拒绝文案 + K6 块');
  // 工具结果 / 展示事件面零回显（助手请求里的参数是模型自己发出的原文，不属六个输出面）
  assert.ok(!row.content.includes(SENTINEL), '工具结果零回显');
  assert.ok(!JSON.stringify(run.events).includes(SENTINEL), '展示事件流零回显');
  await drain();
});

test('r43 E·哨兵矩阵③（诊断记录）：type_text 步骤 / 审批展示统一走 buildDisplayArgs——只出字符数，畸形类型也安全', async () => {
  const { buildDisplayArgs } = await import('../src/llm/browser-tools.js');
  const display = buildDisplayArgs(TYPE_TOOL, { ref: 2, text: SENTINEL });
  assert.equal(display.textLen, SENTINEL.length, '诊断 / 步骤展示只出字符数');
  assert.ok(!JSON.stringify(display).includes(SENTINEL), '诊断记录零回显');
  // 畸形类型替换为安全占位，不拼原文
  const bad = buildDisplayArgs(TYPE_TOOL, { ref: 2, text: 42 });
  assert.ok(!JSON.stringify(bad).includes('42') || bad.textLen === 0, '畸形写入内容不出现在展示面');
});

test('r43 E·哨兵矩阵④（交还 JSON）：SW type do 收到哨兵写入参数——结构化身份拒绝的交还载荷零回显', async () => {
  swTab({ id: TAB_ID });
  // B06：do 必须走 na 链——先快照 staging + 关联提交拿交付证据，再带 na+swGen 写入
  const snap = await swMsg('om:page-snapshot', { mode: 'full', na: { taskId: 'e2t', toolUseId: 'tu-x' } });
  assert.equal(snap.ok, true);
  const cm = await swMsg(NA_DELIVERY_MESSAGES.commit, { toolUseId: 'tu-x', taskId: 'e2t', ok: true, swGen: snap.result.na.swGen });
  assert.notEqual(cm.ok, false, '交付证据提交成功');
  const oldType = SWENV.typeResult;
  SWENV.typeResult = { ok: false, error: 'identity-changed' }; // 页内身份复核拒绝（结构化明确回执）
  const before = SWENV.execLog.length;
  // SW do 路径挂注入预算 / 600ms 宽限定时器——必须并发驱动，裸 await 永不落定
  const pending = swMsg('om:page-type', { mode: 'do', ref: 'omx-2', tabId: TAB_ID, text: SENTINEL, clearFirst: true, submit: false, na: { taskId: 'e2t', toolUseId: 'tu-x', swGen: snap.result.na.swGen } });
  try {
    await tick();
    await flushTimers(20000);
    const resp = await pending;
    assert.ok(resp && resp.ok === false, '身份拒绝按结构化失败收口');
    assert.ok(!JSON.stringify(resp).includes(SENTINEL), '交还 JSON 零回显（SW 全错误出口）');
    const injectedArgs = SWENV.execLog.slice(before).map((c) => JSON.stringify(c.args || [])).join('\n');
    assert.ok(injectedArgs.includes(SENTINEL), `哨兵确实进了注入参数（写入真实在途）：${injectedArgs.slice(0, 60)}`);
  } finally {
    SWENV.typeResult = oldType;
    await drain();
  }
});

test('r43 E·哨兵矩阵⑤（uncertain → 统一保守脱敏，D8 端到端）：探针注入超时 → sensitiveHit → 前置硬拒绝——不降格不进卡', async () => {
  const nav = createNavGuard();
  swTab({ id: TAB_ID });
  SWENV.snapItems = [
    { n: 1, tag: 'button', text: '保存', aria: '', path: 'body > button' },
    { n: 2, tag: 'input', aria: '邮箱', path: 'body > input' },
  ];
  naMirrorOn(); // 快照编号走任务内外部整数域（fresh 守卫首个任务：innerN 1→ext1、innerN 2→ext2）
  SWENV.hang = 'pageFacts'; // 探针注入永不落定 → injectFacts 预算兜底（FACTS_BUDGET_MS）→ timedOut → sensitiveHit
  const execBefore = SWENV.execLog.length; // 注入计数基线：execLog 跨用例共享，只数本用例增量
  // 真链路两步：先快照建立 ref 身份账，再带哨兵写入——探针注入挂死走预算兜底
  let modelCalls = 0;
  const steps = [
    { name: 'snapshot_interactive', args: {} },
    { name: 'type_text', args: { ref: 2, text: SENTINEL } },
  ];
  const p = runToolLoop({
    messages: [{ role: 'user', content: 'r43 哨兵矩阵⑤' }],
    tools: [SNAP_TOOL, TYPE_TOOL],
    callModel: async () => {
      modelCalls += 1;
      if (modelCalls <= steps.length) { const s = steps[modelCalls - 1]; return { toolCalls: [{ id: `c${modelCalls}`, name: s.name, arguments: s.args }] }; }
      return { toolCalls: [] };
    },
    // 生产组合闸门的 judge 一步（createPermGate 内核）：facts 真组装 → judge 真判
    gate: async ({ tool, args }) => judge({
      tool, args,
      page: tool.facts ? await tool.facts(args, { nav, target: { tabId: TAB_ID } }) : { ok: true, url: 'https://vela.test/list', signals: { ...NONE_SIGNALS } },
    }),
    approve: async () => true,
    maxSteps: 6,
    state: { navGuard: nav },
  });
  try {
    const r = await pumpUntil(p); // 探针预算（5s）要在轮内推进，写入注入从未发生
    const rows = r.messages.filter((m) => m.role === 'tool');
    assert.equal(rows.length, 2, '两步都落了工具行');
    const typeRow = rows[1];
    assert.equal(typeRow.isError, true, 'uncertain 按敏感前置硬拒绝：不执行');
    assert.ok(typeRow.content.includes(TYPE_TEXT_MESSAGES.sensitive), `拒绝文案固定；实际：${typeRow.content.slice(0, 90)}`);
    assert.ok(typeRow.content.includes('reason=sensitive-input'), 'K6 块行带敏感 reason');
    assert.ok(!typeRow.content.includes(SENTINEL), '工具结果零回显');
    const typeInj = SWENV.execLog.slice(execBefore).filter((c) => c.fn === 'typeByRef');
    assert.equal(typeInj.length, 0, '写入注入从未发生（探针超时即拦，哨兵没有落页机会）');
    // 输出面 = 工具行内容 + 事件流（r.messages 里助手自己发出的 toolCalls arguments 是模型
    // 的出站原文——它带着哨兵是当然的，不属于六个输出面；§9② 同款口径）
    const outFaces = r.messages.filter((m) => m.role === 'tool').map((m) => String(m.content)).join('\n')
      + '\n' + JSON.stringify(r.events ?? []);
    assert.ok(!outFaces.includes(SENTINEL), '全输出面零回显（工具行 + 事件流）');
  } finally {
    SWENV.hang = null;
    naMirrorOff();
    await drain();
  }
});


// ==========================================================================
// §B11 D6 出口闭环（Codex R1 B11）：gateTool 三出口五字段真实行为断言——
// verdict 带五字段 navError（最终调用者=模型收到的工具结果文本带 VELA_NAV_ERROR 行，
// 逐字段钉 code / reason / message / deterministic / dispatchState）
// ==========================================================================

// VELA_NAV_ERROR 单行错误块 → 五字段对象（message 允许含空格，其余字段无空格）
const parseNavErrorLine = (text) => {
  const line = String(text).split('\n').find((l) => l.startsWith(NAV_ERROR_TEXT_PREFIX));
  if (!line) return null;
  const rest = line.slice(NAV_ERROR_TEXT_PREFIX.length).trim();
  const iMsg = rest.indexOf('message=');
  const head = rest.slice(0, iMsg).trim().split(' ');
  const tailParts = rest.slice(iMsg + 'message='.length).split(' ');
  const f = {};
  for (const part of head) {
    const i = part.indexOf('=');
    f[part.slice(0, i)] = part.slice(i + 1);
  }
  f.message = tailParts[0];
  for (const part of tailParts.slice(1)) {
    const i = part.indexOf('=');
    if (i > 0) f[part.slice(0, i)] = part.slice(i + 1);
    else f.message += ` ${part}`;
  }
  return f;
};

test('r43 B11① gateTool 永久禁试出口（blockedUrls）：verdict 五字段 + 模型工具结果 VELA_NAV_ERROR 行', async () => {
  const nav = createNavGuard();
  nav.blockedUrls.add('https://vela.test/forbidden');
  const v = await nav.gateTool({ tool: { name: 'open_tab' }, args: { url: 'https://vela.test/forbidden' } });
  assert.equal(v.action, 'block', '永久禁试拦截');
  assert.ok(v.navError, 'B11：verdict 带五字段 navError（修复前只有旧文案 note/message）');
  assert.equal(v.navError.code, 'blocked_by_policy');
  assert.equal(v.navError.reason, 'permanent-block');
  assert.ok(typeof v.navError.message === 'string' && v.navError.message.length > 0, 'message 是非空中文文案');
  assert.equal(v.navError.deterministic, true);
  assert.equal(v.navError.dispatchState, 'not-dispatched');
  // 模型面真实链：runToolLoop 对带 navError 的 block 结论追加单行错误块
  let calls = 0;
  const r = await runToolLoop({
    messages: [],
    tools: [{ name: 'open_tab', run: async () => 'should not run' }],
    callModel: async () => {
      calls += 1;
      return calls === 1
        ? { toolCalls: [{ id: 'b11-1', name: 'open_tab', arguments: { url: 'https://vela.test/forbidden' } }] }
        : { toolCalls: [] };
    },
    gate: async (ctx) => nav.gateTool({ tool: ctx.tool, args: ctx.args }),
    approve: async () => true,
    onEvent: () => {},
    maxSteps: 2,
  });
  const row = r.messages.find((m) => m.role === 'tool' && m.name === 'open_tab');
  assert.ok(row, '工具结果落库');
  const f = parseNavErrorLine(row.content);
  assert.ok(f, 'B11：模型工具结果带 VELA_NAV_ERROR 行（修复前只有中文旧文案，无五字段块）');
  assert.equal(f.code, 'blocked_by_policy');
  assert.equal(f.reason, 'permanent-block');
  assert.ok(f.message && f.message.length > 0);
  assert.equal(f.deterministic, 'true');
  assert.equal(f.dispatchState, 'not-dispatched');
});

test('r43 B11② gateTool navigating 出口：verdict 五字段 stale_ref / navigating', async () => {
  const nav = createNavGuard();
  nav.pendingNavConfirms.push({ requestedUrl: 'https://vela.test/x', preNavUrl: '', tabId: 7, gen: 1, ts: 0 });
  // 导航落地复核定案不在本测（nav ledger QA 已钉真实路径）：替身返回「页面正在跳转」的
  // 未落定结论——被测出口是 gateTool 对未落定结论的 K6 格式化
  nav.confirmPendingNav = async () => ({ ok: false, reason: '页面正在跳转，请稍后重试' });
  const v = await nav.gateTool({ tool: { name: 'click_element' }, args: { ref: '#1' }, target: { tabId: 7 } });
  assert.equal(v.action, 'block', '导航未落定拦截');
  assert.ok(v.navError, 'B11：verdict 带五字段 navError');
  assert.equal(v.navError.code, 'stale_ref');
  assert.equal(v.navError.reason, 'navigating');
  assert.ok(typeof v.navError.message === 'string' && v.navError.message.length > 0);
  assert.equal(v.navError.deterministic, true);
  assert.equal(v.navError.dispatchState, 'not-dispatched');
});

test('r43 B11③ gateTool resnapshot-first 出口：verdict 五字段 stale_ref / resnapshot-first', async () => {
  const nav = createNavGuard();
  nav.pendingActions.set('7:1:submit', { kind: 'submit', tabId: 7, verified: false, baseline: null, key: 'k' });
  const v = await nav.gateTool({ tool: { name: 'click_element' }, args: { ref: '#1' }, target: { tabId: 7 } });
  assert.equal(v.action, 'block', '提交未确认先拒重试');
  assert.ok(v.navError, 'B11：verdict 带五字段 navError');
  assert.equal(v.navError.code, 'stale_ref');
  assert.equal(v.navError.reason, 'resnapshot-first');
  assert.ok(typeof v.navError.message === 'string' && v.navError.message.length > 0);
  assert.equal(v.navError.deterministic, true);
  assert.equal(v.navError.dispatchState, 'not-dispatched');
});

// ==========================================================================
// §B11④-⑧ D6 真实出口补线（Codex R1 B11 剩余行）：未交付 ref / 执行前复核失败 /
// 探针登录墙·验证码 / 桥链审批拒绝·超时·中止 / 桥链 meta·full 错误 catch——
// 逐出口断言最终调用者收到的 code / reason / message / deterministic / dispatchState
// ==========================================================================

test('r43 B11④ 未交付 ref 出口（行 8）：模型工具结果带五字段块 stale_ref / ref-unknown（修复前只有中文旧文案）', async () => {
  const nav = createNavGuard();
  swTab({ id: TAB_ID });
  SWENV.snapItems = [{ n: 1, tag: 'a', text: '普通链接', aria: '', path: 'body > a' }];
  naMirrorOn();
  let stepI = 0;
  const steps = [{ name: 'snapshot_interactive', args: {} }, { name: 'click_element', args: { ref: '#99' } }];
  const p = runToolLoop({
    messages: [], tools: [SNAP_TOOL, CLICK_TOOL],
    callModel: async () => {
      if (stepI >= steps.length) return { toolCalls: [] };
      const s = steps[stepI++];
      return { toolCalls: [{ id: `b11-4-${stepI}`, name: s.name, arguments: s.args }] };
    },
    gate: async () => ({ action: 'run' }),
    approve: async () => true,
    maxSteps: 8,
    state: { navGuard: nav },
  });
  try {
    await drain();
    const r = await p;
    const row = r.messages.find((m) => m.role === 'tool' && m.name === 'click_element');
    assert.ok(row, '点击结果落库');
    assert.ok(row.content.includes('编号无效'), `结构化拒绝文案仍在；实际：${row.content.slice(0, 120)}`);
    const f = parseNavErrorLine(row.content);
    assert.ok(f, 'B11：模型工具结果带 VELA_NAV_ERROR 行（修复前只有中文旧文案，无五字段块）');
    assert.equal(f.code, 'stale_ref', 'code=stale_ref（行 8）');
    assert.equal(f.reason, 'ref-unknown', 'reason=ref-unknown');
    assert.ok(f.message && f.message.length > 0, 'message 非空');
    assert.equal(f.deterministic, 'true', '未交付发生在任何注入之前：deterministic=true');
    assert.equal(f.dispatchState, 'not-dispatched');
  } finally {
    naMirrorOff();
    await drain();
  }
});

test('r43 B11⑤ 执行前权威复核失败（行 9）与复核 transport 失败（行 22）：身份拒绝带 stale_ref / doc-changed，复核未应答按不确定出口保守收口', async () => {
  const nav = createNavGuard();
  swTab({ id: TAB_ID });
  SWENV.snapItems = [{ n: 1, tag: 'button', text: '保存', aria: '', path: 'body > button' }];
  naMirrorOn();
  const realMirror = SWENV.sendMessage;
  // 点击编号按外参取：交付账本的外部整数任务内永不复用——第二趟快照会把第一趟的 #1 作废、
  // 顶到 #2（可引用编号只以最近一趟快照为准，r42 语义），两趟各引各的号
  const loopOnce = async (label, clickRef) => {
    let stepI = 0;
    const steps = [{ name: 'snapshot_interactive', args: {} }, { name: 'click_element', args: { ref: clickRef } }];
    const p = runToolLoop({
      messages: [], tools: [SNAP_TOOL, CLICK_TOOL],
      callModel: async () => {
        if (stepI >= steps.length) return { toolCalls: [] };
        const s = steps[stepI++];
        return { toolCalls: [{ id: `b11-5-${label}-${stepI}`, name: s.name, arguments: s.args }] };
      },
      gate: async () => ({ action: 'run' }),
      approve: async () => true,
      maxSteps: 8,
      state: { navGuard: nav },
    });
    await drain();
    return p;
  };
  try {
    // ① SW 权威复核明确回「文档已换代」：身份拒绝（deterministic，未分发）
    SWENV.sendMessage = (msg) => (String(msg?.type || '') === 'na.delivery.verify'
      ? Promise.resolve({ ok: false, code: 'stale-generation', reason: 'doc-changed', message: '页面已跳转，请重新读取' })
      : realMirror(msg));
    const r1 = await loopOnce('a', '#1');
    const row1 = r1.messages.find((m) => m.role === 'tool' && m.name === 'click_element');
    assert.ok(row1, '复核拒绝结果落库');
    const f1 = parseNavErrorLine(row1.content);
    assert.ok(f1, 'B11：执行前复核失败的模型结果带 VELA_NAV_ERROR 行（修复前只有中文旧文案）');
    assert.equal(f1.code, 'stale_ref', 'code=stale_ref（行 9）');
    assert.equal(f1.reason, 'doc-changed', 'reason=doc-changed（复核回执原样）');
    assert.ok(f1.message && f1.message.length > 0);
    assert.equal(f1.deterministic, 'true');
    assert.equal(f1.dispatchState, 'not-dispatched');
    // ② 复核通道无应答（登记服务未应答 = 结果未知面）：保守块 deterministic=false / dispatch-unknown
    SWENV.sendMessage = (msg) => (String(msg?.type || '') === 'na.delivery.verify'
      ? Promise.resolve(undefined)
      : realMirror(msg));
    const r2 = await loopOnce('b', '#2');
    const row2 = r2.messages.find((m) => m.role === 'tool' && m.name === 'click_element');
    assert.ok(row2, '复核未应答结果落库');
    // 编号推进自证：第二趟快照显示的外部号是 #2（第一趟的 #1 已被 invalidate 作废）——
    // 点击引的正是这一趟快照交付的新号，拒绝只能来自 verify 通道本身
    const snapRow2 = r2.messages.find((m) => m.role === 'tool' && m.name === 'snapshot_interactive');
    assert.ok(snapRow2 && /#2 </.test(String(snapRow2.content)), '第二趟快照显示 #2（外部号永不复用）');
    const f2 = parseNavErrorLine(row2.content);
    assert.ok(f2, 'B11：复核未应答也带五字段块（保守形状）');
    assert.equal(f2.code, '', '不确定出口 code 空缺');
    assert.equal(f2.reason, '', '不确定出口 reason 空缺');
    assert.equal(f2.deterministic, 'false');
    assert.equal(f2.dispatchState, 'dispatch-unknown');
  } finally {
    naMirrorOff();
    await drain();
  }
});

test('r43 B11⑥ 探针登录墙 / 验证码（行 13-14）：阻断范围命中 verdict 带 needs_user 五字段（wall 分类；signal-b 命中维持旧结论不带块）', async () => {
  // 探针验证码墙：noteLoginWall 带 wall 分类 → gateTool 命中该 tab
  const nav = createNavGuard();
  nav.noteLoginWall({ tabId: 9, url: 'https://vela.test/members', wall: 'captcha' });
  const v1 = await nav.gateTool({ tool: { name: 'click_element' }, args: { ref: '#1' }, target: { tabId: 9 } });
  assert.equal(v1.action, 'block', '探针阻断范围命中拦截');
  assert.ok(v1.navError, 'B11：verdict 带五字段 navError（修复前只有旧文案）');
  assert.equal(v1.navError.code, 'needs_user', 'code=needs_user（行 14）');
  assert.equal(v1.navError.reason, 'captcha', 'reason=captcha（探针分类）');
  assert.ok(typeof v1.navError.message === 'string' && v1.navError.message.length > 0, 'message 是非空中文文案');
  assert.equal(v1.navError.deterministic, true);
  assert.equal(v1.navError.dispatchState, 'not-dispatched');
  // 探针登录墙（旧调用方不传 wall）：login-wall 兜底
  const nav2 = createNavGuard();
  nav2.noteLoginWall({ tabId: 9, url: 'https://vela.test/members' });
  const v2 = await nav2.gateTool({ tool: { name: 'click_element' }, args: { ref: '#1' }, target: { tabId: 9 } });
  assert.equal(v2.action, 'block');
  assert.ok(v2.navError, 'B11：登录墙 verdict 同样带五字段 navError');
  assert.equal(v2.navError.code, 'needs_user', 'code=needs_user（行 13）');
  assert.equal(v2.navError.reason, 'login-wall', 'wall 缺省按 login-wall（登录墙是更宽的分类）');
  assert.equal(v2.navError.deterministic, true);
  assert.equal(v2.navError.dispatchState, 'not-dispatched');
  // 对照：signal-b 事件范围命中（到达界外登记）维持旧结论——不带 navError（不在本次出口清单）。
  // noteLoginWall 会置阻断态，手动登记的界外事件不置——测试按生产时序补（先 noteArrival 之类
  // 置态、事件后到），这里直接置阻断态让 gateTool 进阻断分支
  const nav3 = createNavGuard();
  nav3.state = 'blocked';
  nav3.blockedEvents.push({ tabIds: new Set([9]), urls: new Set(), keys: new Set(), origin: 'signal-b', ts: 0, closed: false });
  const v3 = await nav3.gateTool({ tool: { name: 'click_element' }, args: { ref: '#1' }, target: { tabId: 9 } });
  assert.equal(v3.action, 'block', 'signal-b 范围命中照旧拦截');
  assert.equal(v3.navError, undefined, 'signal-b 命中不带 K6 块（旧行为不变）');
});

// ==========================================================================
// §R2-10 执行前拒绝统一文本化（Codex R2 六缺口）：页内身份拒绝 / 输入敏感与身份拒绝 /
// 候选 gen 失效 / SW 跨 tab 身份复核 / 探针人工步骤·风控分类——逐出口断言最终工具结果
// 的 K6 五字段（评审建议修法：共用转换 + isError 文本交给工具循环前完成文本化 +
// 按最终工具结果逐行断言）
// ==========================================================================

test('r43 R2-10① LLM 点击页内身份拒绝（行 22）：clickByRef 回执 identity-changed → 最终工具结果带 stale_ref / elem-replaced 块（此前裸 Error 块里 code/reason 空缺）', async () => {
  const nav = createNavGuard();
  swTab({ id: TAB_ID });
  SWENV.snapItems = [{ n: 1, tag: 'button', text: '保存', aria: '', path: 'body > button' }];
  naMirrorOn();
  SWENV.clickResult = { ok: false, error: 'identity-changed', clicked: '', note: '', url: '' };
  let stepI = 0;
  const steps = [{ name: 'snapshot_interactive', args: {} }, { name: 'click_element', args: { ref: '#1' } }];
  const p = runToolLoop({
    messages: [], tools: [SNAP_TOOL, CLICK_TOOL],
    callModel: async () => {
      if (stepI >= steps.length) return { toolCalls: [] };
      const s = steps[stepI++];
      return { toolCalls: [{ id: `r10-1-${stepI}`, name: s.name, arguments: s.args }] };
    },
    gate: async () => ({ action: 'run' }),
    approve: async () => true,
    maxSteps: 8,
    state: { navGuard: nav },
  });
  try {
    await tick();
    const r = await pumpUntil(p);
    const row = r.messages.find((m) => m.role === 'tool' && m.name === 'click_element');
    assert.ok(row, '点击结果落库');
    const f = parseNavErrorLine(row.content);
    assert.ok(f, 'R2-10：页内身份拒绝的模型结果带 VELA_NAV_ERROR 行（修复前裸 Error 只有 message）');
    assert.equal(f.code, 'stale_ref', 'code=stale_ref（行 22）');
    assert.equal(f.reason, 'elem-replaced', 'reason=elem-replaced（目标元素已被页面替换）');
    assert.equal(f.message, 'identity-changed', 'message=页内固定分类原文（原样保留）');
    assert.equal(f.deterministic, 'true', '结构化明确回执');
    assert.equal(f.dispatchState, 'not-dispatched', '拒绝在派发前：未分发');
  } finally {
    SWENV.clickResult = { ok: true, clicked: '', note: '', url: '' };
    naMirrorOff();
    await drain();
  }
});

test('r43 R2-10②③④ 输入执行前拒绝统一文本化：复核 1/2/3、内核回执与候选 gen 失效的 isError 文本带「文案头 + K6 五字段块」（此前只有纯中文文案）', async () => {
  const snapOf = (gen, docId, tok) => ({ gen, docId, refIdentity: new Map([['omx-1', tok]]) });
  const typeCtx = (nav, target) => ({ state: { navGuard: nav }, decision: { action: 'run', target } });
  const bind31 = { tabId: 31, docId: 'doc-1', gen: 1, elemToken: 'tok-1', desc: '邮箱输入框' };
  // —— 复核 0：候选 targetGen 失效（genRej）——一切注入之前
  const rG = await TYPE_TOOL.run({ ref: 'omx-1', text: '张三' }, { state: { navGuard: { resolveTarget: () => ({ error: 'target-gen-stale' }) } }, target: { tabId: 31, targetGen: 5 }, decision: { action: 'run' } });
  assert.ok(rG.isError);
  const fG = parseNavErrorLine(rG.text);
  assert.ok(fG, '候选 gen 失效拒绝带块（修复前纯文案）');
  assert.equal(fG.code, 'stale_ref');
  assert.equal(fG.reason, 'tab-changed', 'targetGen 失效 → tab-changed（行 9）');
  assert.equal(fG.deterministic, 'true');
  assert.equal(fG.dispatchState, 'not-dispatched');
  // —— 复核 1：绑定缺失按 probeError 分类
  const r1a = await TYPE_TOOL.run({ ref: 'omx-1', text: '张三' }, { state: {}, decision: { action: 'ask', probeError: 'refForeignTab' } });
  const f1a = parseNavErrorLine(r1a.text);
  assert.ok(f1a, '复核 1 跨页拒绝带块');
  assert.equal(f1a.code, 'stale_ref');
  assert.equal(f1a.reason, 'tab-changed', 'ref 属另一标签页 → tab-changed');
  assert.equal(f1a.deterministic, 'true');
  assert.equal(f1a.dispatchState, 'not-dispatched');
  const f1b = parseNavErrorLine((await TYPE_TOOL.run({ ref: 'omx-1', text: '张三' }, { state: {}, decision: { action: 'ask', probeError: 'probeFailed' } })).text);
  assert.ok(f1b, '复核 1 探针失败带块');
  assert.equal(f1b.reason, 'probe-failed', '探针失败给 probe-failed（K6 词表内）');
  assert.equal(parseNavErrorLine((await TYPE_TOOL.run({ ref: 'omx-1', text: '张三' }, { state: {}, decision: {} })).text).reason, 'probe-failed', '没有探针载荷同按 probe-failed');
  // —— 复核 2：目标标签页没了
  swTab({ id: 31 });
  const f2 = parseNavErrorLine((await TYPE_TOOL.run({ ref: 'omx-1', text: '张三' }, typeCtx(null, { tabId: 404, docId: 'doc-1', gen: 1, elemToken: 'tok-1', desc: '邮箱输入框' }))).text);
  assert.ok(f2, '复核 2 标签页没了带块');
  assert.equal(f2.code, 'stale_ref');
  assert.equal(f2.reason, 'tab-gone', '标签页不存在 → tab-gone（修复前纯文案）');
  // —— 复核 3：代次 / 文档漂移 → doc-changed；元素标识漂移 → elem-replaced
  const f3 = parseNavErrorLine((await TYPE_TOOL.run({ ref: 'omx-1', text: '张三' }, typeCtx({ snapshotOf: () => snapOf(9, 'doc-1', 'tok-1') }, bind31))).text);
  assert.ok(f3, '复核 3 代次漂移带块');
  assert.equal(f3.reason, 'doc-changed', '代次漂移 → doc-changed');
  assert.equal(parseNavErrorLine((await TYPE_TOOL.run({ ref: 'omx-1', text: '张三' }, typeCtx({ snapshotOf: () => snapOf(1, 'doc-9', 'tok-1') }, bind31))).text).reason, 'doc-changed', '文档漂移 → doc-changed');
  const f3t = parseNavErrorLine((await TYPE_TOOL.run({ ref: 'omx-1', text: '张三' }, typeCtx({ snapshotOf: () => snapOf(1, 'doc-1', 'tok-1') }, { ...bind31, elemToken: 'tok-OTHER' }))).text);
  assert.equal(f3t.code, 'stale_ref');
  assert.equal(f3t.reason, 'elem-replaced', '元素标识漂移 → elem-replaced（修复前纯文案）');
  // —— 内核回执分类（r.ok false）：sensitive / identity-changed / ref-stale / write-failed
  const nav4 = { snapshotOf: () => snapOf(1, 'doc-1', 'tok-1') };
  SWENV.typeResult = { ok: false, error: 'sensitive' };
  const f4a = parseNavErrorLine((await TYPE_TOOL.run({ ref: 'omx-1', text: '张三' }, typeCtx(nav4, bind31))).text);
  assert.ok(f4a, '内核敏感拒绝带块');
  assert.equal(f4a.code, 'blocked_by_policy', 'code=blocked_by_policy（行 4，与 SW do / R2-05 同源）');
  assert.equal(f4a.reason, 'sensitive-input', 'reason=sensitive-input');
  assert.equal(f4a.deterministic, 'true');
  assert.equal(f4a.dispatchState, 'not-dispatched');
  SWENV.typeResult = { ok: false, error: 'identity-changed' };
  const f4b = parseNavErrorLine((await TYPE_TOOL.run({ ref: 'omx-1', text: '张三' }, typeCtx(nav4, bind31))).text);
  assert.equal(f4b.code, 'stale_ref');
  assert.equal(f4b.reason, 'elem-replaced', '内核 identity-changed → elem-replaced');
  SWENV.typeResult = { ok: false, error: 'ref-stale' };
  const f4c = parseNavErrorLine((await TYPE_TOOL.run({ ref: 'omx-1', text: '张三' }, typeCtx(nav4, bind31))).text);
  assert.equal(f4c.reason, 'ref-unknown', '内核 ref-stale → ref-unknown 兜底');
  SWENV.typeResult = { ok: false, error: 'write-failed' };
  const f4d = parseNavErrorLine((await TYPE_TOOL.run({ ref: 'omx-1', text: '张三' }, typeCtx(nav4, bind31))).text);
  assert.ok(f4d, 'write-failed 也文本化');
  assert.equal(f4d.code, '', 'write-failed 不是页内身份分类：保留原码出口（code 空缺）');
  assert.equal(f4d.reason, '', 'reason 空缺');
  assert.equal(f4d.deterministic, 'true');
  SWENV.typeResult = null;
  // r43 R2-11：无回执形状按未知结果收口（R2-10 时钉「不加块、归 R2-11」，本次落地反转）
  const r4e = await TYPE_TOOL.run({ ref: 'omx-1', text: '张三' }, typeCtx(nav4, bind31));
  const f4e = parseNavErrorLine(r4e.text);
  assert.ok(f4e, '空回执（result null）带 K6 五字段未知块');
  assert.equal(f4e.deterministic, 'false', '空回执不判确定性失败');
  assert.equal(f4e.dispatchState, 'dispatch-unknown', '空回执按未知结果收口');
  SWENV.typeResult = { ok: true, url: '' };
  await drain();
});

test('r43 R2-10⑤ SW 身份复核跨 tab 拒绝不再丢 K6：交付项在 tab 7、引用却指 tab 8 → stale_ref / tab-changed（此前 tab-changed 落 plain navError，K6 丢失）', async () => {
  swTab({ id: TAB_ID });
  swTab({ id: TAB_ID + 1, url: 'https://vela.test/other', title: '另一页' });
  SWENV.snapTokens = { 'omx-1': 'tok-r10', 'omx-2': 'tok-r10b' };
  SWENV.snapDocId = 'doc-r10';
  try {
    const snap = await swMsg('om:page-snapshot', { mode: 'full', na: { taskId: 'e2t-r10', toolUseId: 'tu-r10-s' } });
    assert.equal(snap.ok, true);
    const cm = await swMsg(NA_DELIVERY_MESSAGES.commit, { toolUseId: 'tu-r10-s', taskId: 'e2t-r10', ok: true, swGen: snap.result.na.swGen });
    assert.equal(cm.ok === false, false, '提交不按失败收口');
    const ext1 = snap.result.na.entries.find((e) => e.n === 1).external;
    // 注入计数按本测试内增量取（execLog 全程累计，前面用例的真实注入不能算到本拒绝头上）
    const clicksBefore = SWENV.execLog.filter((e) => e.fn === 'clickByRef').length;
    const resp = await swMsg('om:page-click', { mode: 'do', ref: `omx-${ext1}`, tabId: TAB_ID + 1, na: { taskId: 'e2t-r10', toolUseId: 'tu-r10-x', swGen: snap.result.na.swGen } });
    assert.equal(resp.ok, false, '跨 tab 引用按身份拒绝收口');
    const payload = resp.error || {};
    assert.equal(payload.code, 'stale-generation', '旧协议码保留（resolveDeliveredRef 的 code 原样）');
    assert.equal(payload.navCode, 'stale_ref', 'R2-10：K6 四码在场（修复前无 navCode 键）');
    assert.equal(payload.reason, 'tab-changed', 'reason=tab-changed（修复前空缺——非 ref-unknown/not-delivered 分支丢 K6）');
    assert.equal(payload.deterministic, true, '复核拒绝发生在注入之前：结构化明确回执');
    assert.equal(payload.dispatchState, 'not-dispatched', '未分发');
    assert.equal(SWENV.execLog.filter((e) => e.fn === 'clickByRef').length, clicksBefore, '拒绝零注入（本用例内无新 clickByRef）');
  } finally {
    SWENV.snapTokens = null;
    SWENV.snapDocId = null;
    await drain();
  }
});

test('r43 R2-10⑥ 探针人工步骤 / 风控分类接通（行 15/16）：noteProbe 判出 → 阻断登记 → gateTool 命中带 needs_user/manual-confirm 与 site_blocked/site-block', async () => {
  // 风控/反爬特征：候选结果页带频率限制文本
  const g1 = createNavGuard();
  const c1 = g1.noteCandidate({ tabId: 2, openerTabId: 1, source: 'tabs-event', baseline: { submitWord: '提交订单', documentId: 42 } });
  const v1 = g1.noteProbe({ candidateId: c1.candidateId, documentId: 42, probe: { url: 'https://vela.test/list', title: '访问过于频繁', text: '您的提交订单请求触发异常流量检测，请稍后再试。' } });
  assert.equal(v1.verdict, 'risk-control', '风控特征判出 risk-control（此前无此分类，落 insufficient）');
  assert.equal(g1.state, 'blocked', '风控墙立即登记阻断');
  const gate1 = await g1.gateTool({ tool: { name: 'click_element' }, args: { ref: '#1' }, target: { tabId: 2 } });
  assert.equal(gate1.action, 'block');
  assert.ok(gate1.navError, 'R2-10：风控命中带 K6 五字段（行 16，此前无生产出口）');
  assert.equal(gate1.navError.code, 'site_blocked', 'code=site_blocked');
  assert.equal(gate1.navError.reason, 'site-block', 'reason=site-block');
  assert.equal(gate1.navError.deterministic, true);
  assert.equal(gate1.navError.dispatchState, 'not-dispatched');
  // 人工确认：人机验证特征
  const g2 = createNavGuard();
  const c2 = g2.noteCandidate({ tabId: 2, openerTabId: 1, source: 'tabs-event', baseline: { submitWord: '提交订单', documentId: 42 } });
  const v2 = g2.noteProbe({ candidateId: c2.candidateId, documentId: 42, probe: { url: 'https://vela.test/check', title: '安全验证', text: '请完成人机验证以继续提交订单流程。not a robot' } });
  assert.equal(v2.verdict, 'manual-step', '人机验证特征判出 manual-step（此前无此分类）');
  const gate2 = await g2.gateTool({ tool: { name: 'click_element' }, args: { ref: '#1' }, target: { tabId: 2 } });
  assert.equal(gate2.navError.code, 'needs_user', 'code=needs_user（行 15）');
  assert.equal(gate2.navError.reason, 'manual-confirm', 'reason=manual-confirm');
  assert.equal(gate2.navError.deterministic, true);
  assert.equal(gate2.navError.dispatchState, 'not-dispatched');
  // 优先级：登录 / 验证码墙仍最优先——文本同时带登录与风控词时按 login-wall
  const g3 = createNavGuard();
  const c3 = g3.noteCandidate({ tabId: 2, openerTabId: 1, source: 'tabs-event', baseline: { submitWord: '提交订单', documentId: 42 } });
  const v3 = g3.noteProbe({ candidateId: c3.candidateId, documentId: 42, probe: { url: 'https://pay.test/login', title: '请先登录 访问受限', text: '您的提交订单请求需要登录，访问过于频繁的账号请先登录。' } });
  assert.equal(v3.verdict, 'login-wall', '登录墙优先于风控/人工步骤（更具体的墙先认）');
  // 分类纯函数钉：风控优先于人工步骤（同现时更严的站点侧阻断先认）
  const ev = g3.classifyContentEvidence({ candidate: { baseline: { submitWord: '提交订单' } }, probe: { url: 'https://vela.test/x', title: '', text: '操作过于频繁，请完成滑动验证' } });
  assert.equal(ev.riskControl, true, 'riskControl 与 manualStep 同现时风控优先');
  assert.equal(ev.manualStep, false, 'manualStep 被风控压制');
});

test('r43 B11⑦ 桥链审批拒绝 / 超时 / 中止（行 17-19）：outcome 差异化文案 + 五字段块（code 空缺不进四码体系）', async () => {
  const cases = [
    ['deny', 'manual-confirm'],
    ['timeout', 'approval-timeout'],
    ['aborted', 'aborted'],
  ];
  for (const [outcome, reason] of cases) {
    // page_click
    const tc = mkClickDeps({});
    tc.deps.onPermissionWithGrant = async () => ({ ok: false, outcome });
    const rc = await pageClickHandler(tc.deps, { ref: '#3' });
    assert.ok(resultText(rc).includes('用户在 Vela 中拒绝了这次页面点击'), `${outcome}：拒绝文案仍在；实际：${resultText(rc).slice(0, 120)}`);
    const fc = parseNavErrorLine(resultText(rc));
    assert.ok(fc, `page_click ${outcome}：带 VELA_NAV_ERROR 行（修复前只有统一拒绝文案）`);
    assert.equal(fc.code, '', '行 17-19 code=null：code 槽空缺');
    assert.equal(fc.reason, reason, `reason=${reason}`);
    assert.equal(fc.deterministic, 'true');
    assert.equal(fc.dispatchState, 'not-dispatched');
    if (outcome !== 'deny') {
      assert.ok(resultText(rc).includes('不是用户主动拒绝'), `${outcome}：带差异化澄清行（不再冒充「用户拒绝」）`);
    } else {
      assert.ok(!resultText(rc).includes('不是用户主动拒绝'), 'deny 无澄清行');
    }
    // page_type
    const tt = mkTypeDeps({});
    tt.deps.onPermissionWithGrant = async () => ({ ok: false, outcome });
    const rt = await pageTypeHandler(tt.deps, { ref: '#3', text: '内容' });
    assert.ok(resultText(rt).includes('用户在 Vela 中拒绝了这次页面输入'), `${outcome}：输入拒绝文案仍在`);
    const ft = parseNavErrorLine(resultText(rt));
    assert.ok(ft, `page_type ${outcome}：带 VELA_NAV_ERROR 行`);
    assert.equal(ft.code, '');
    assert.equal(ft.reason, reason);
    assert.equal(ft.deterministic, 'true');
    assert.equal(ft.dispatchState, 'not-dispatched');
  }
  // page_snapshot 同款（timeout 样例）
  const ts = mkClickDeps({});
  ts.deps.onPermissionWithGrant = async () => ({ ok: false, outcome: 'timeout' });
  const rs = await pageSnapshotHandler(ts.deps, {});
  assert.ok(resultText(rs).includes('用户在 Vela 中拒绝了读取当前页面的可交互元素'), 'snapshot 拒绝文案仍在');
  const fs = parseNavErrorLine(resultText(rs));
  assert.ok(fs, 'page_snapshot timeout：带 VELA_NAV_ERROR 行');
  assert.equal(fs.reason, 'approval-timeout');
  assert.equal(fs.code, '');
  // outcome 缺失按 deny（manual-confirm）保守收口
  const tn = mkClickDeps({});
  tn.deps.onPermissionWithGrant = async () => ({ ok: false });
  const rn = await pageClickHandler(tn.deps, { ref: '#3' });
  assert.equal(parseNavErrorLine(resultText(rn))?.reason, 'manual-confirm', 'outcome 缺失按 deny 收口');
});

test('r43 B11⑦-R2 真实链：真实 hub 计时器超时 → 真实 handler 最终 K6 块 approval-timeout（不再冒充用户拒绝）', async () => {
  // R2-09 评审：B11⑦ 直构三种 outcome 绕开了真实生产者——真实 hub 的计时器此前把普通
  // grant 审批超时折叠成 deny，approvalRefusalText 的 approval-timeout 出口永远走不到。
  // 本联测从真实生产者（createHub 计时器）打到真实 handler 最终错误块，替代直构的盲区。
  // 手法：本文件把 setTimeout 换成手动轮（Wheel），hub 的审批计时器也走轮——handler
  // 与 pumpUntil 并发驱动（与 SW do 回执同款）。
  const { createHub } = await import('../bridge/turn.js');
  const hub = createHub();
  const s = hub.create({ agentId: 'claude-code' });
  s.turnSeq += 1;
  const turnCtx = { sessionId: s.id, turnId: s.turnSeq, signal: new AbortController().signal };
  s.turnCtx = turnCtx;
  try {
    // page_click 真链
    const tc = mkClickDeps({});
    tc.deps.onPermissionWithGrant = (req, ids) => hub.requestPermissionWithGrant(turnCtx, req, { ...ids, timeoutMs: 40 });
    const rc = await pumpUntil(pageClickHandler(tc.deps, { ref: '#3' }));
    const fc = parseNavErrorLine(resultText(rc));
    assert.ok(fc, '真链 page_click：带 VELA_NAV_ERROR 行');
    assert.equal(fc.reason, 'approval-timeout', '真实 hub 计时器超时 → reason=approval-timeout（修复前真实生产者只出 deny→manual-confirm）');
    assert.equal(fc.code, '', '行 17 code 空缺');
    assert.equal(fc.deterministic, 'true', '审批发生在任何分发之前：deterministic=true');
    assert.equal(fc.dispatchState, 'not-dispatched');
    assert.ok(resultText(rc).includes('不是用户主动拒绝'), '真链 page_click：差异化澄清行');
    // page_type 真链（同 turn 新审批，计时器同样 40ms）
    const tt = mkTypeDeps({});
    tt.deps.onPermissionWithGrant = (req, ids) => hub.requestPermissionWithGrant(turnCtx, req, { ...ids, timeoutMs: 40 });
    const rt = await pumpUntil(pageTypeHandler(tt.deps, { ref: '#3', text: '内容' }));
    const ft = parseNavErrorLine(resultText(rt));
    assert.ok(ft, '真链 page_type：带 VELA_NAV_ERROR 行');
    assert.equal(ft.reason, 'approval-timeout', '真链 page_type：reason=approval-timeout');
    assert.equal(ft.deterministic, 'true');
    assert.equal(ft.dispatchState, 'not-dispatched');
    assert.ok(resultText(rt).includes('不是用户主动拒绝'), '真链 page_type：差异化澄清行');
  } finally {
    hub.abortAllPermissions(turnCtx); // 清场（幂等；计时器已自收场）
  }
});

test('r43 B11⑧ 桥链 meta / full 错误 catch：deterministic 错误保五字段块（不再只留 message）；非 deterministic 维持旧文案', async () => {
  const det = errFromPayload({ code: 'tab-gone', message: '标签页已关闭', deterministic: true, reason: 'tab-gone', dispatchState: 'not-dispatched', navCode: 'stale_ref' });
  const plain = new Error('扩展没有在 12 秒内回应页面读取');
  // page_click meta catch
  const t1 = mkClickDeps({});
  t1.deps.requestExt = async (op, params) => { if (params?.mode === 'meta') throw det; return { tabId: 5, url: 'https://vela.test/list', element: { ok: true, tag: 'button', text: '保存' } }; };
  const r1 = await pageClickHandler(t1.deps, { ref: '#3' });
  assert.ok(resultText(r1).includes('页面点击失败'), 'meta 失败旧文案头仍在');
  const f1 = parseNavErrorLine(resultText(r1));
  assert.ok(f1, 'B11：meta catch 的 deterministic 错误带 VELA_NAV_ERROR 行（修复前只留 message）');
  assert.equal(f1.code, 'stale_ref');
  assert.equal(f1.reason, 'tab-gone');
  assert.equal(f1.deterministic, 'true');
  assert.equal(f1.dispatchState, 'not-dispatched');
  // page_snapshot meta / full catch
  const t2 = mkClickDeps({});
  const r2a = await pageSnapshotHandler({ ...t2.deps, requestExt: async () => { throw det; } }, {});
  assert.ok(resultText(r2a).includes('读取当前页面失败'), 'snapshot meta 失败旧文案头仍在');
  const f2a = parseNavErrorLine(resultText(r2a));
  assert.ok(f2a, 'B11：snapshot meta catch 带 VELA_NAV_ERROR 行');
  assert.equal(f2a.reason, 'tab-gone');
  const r2b = await pageSnapshotHandler({
    ...t2.deps,
    onPermissionWithGrant: async () => ({ ok: true, grantTicket: 'g' }),
    requestExt: async (op, params) => (params?.mode === 'meta' ? { tabId: 5, url: 'https://vela.test/list' } : Promise.reject(det)),
  }, {});
  assert.ok(resultText(r2b).includes('读取当前页面失败'), 'snapshot full 失败旧文案头仍在');
  const f2b = parseNavErrorLine(resultText(r2b));
  assert.ok(f2b, 'B11：snapshot full catch 带 VELA_NAV_ERROR 行');
  assert.equal(f2b.reason, 'tab-gone');
  // page_type meta catch
  const t3 = mkTypeDeps({});
  t3.deps.requestExt = async () => { throw det; };
  const r3 = await pageTypeHandler(t3.deps, { ref: '#3', text: '内容' });
  assert.ok(resultText(r3).includes('页面输入失败'), 'type meta 失败旧文案头仍在');
  const f3 = parseNavErrorLine(resultText(r3));
  assert.ok(f3, 'B11：type meta catch 带 VELA_NAV_ERROR 行');
  assert.equal(f3.reason, 'tab-gone');
  // page_click do catch（既有接线回归：deterministic → 点击执行失败 + 块）
  const t4 = mkClickDeps({ doErr: det });
  const r4 = await pageClickHandler(t4.deps, { ref: '#3' });
  assert.ok(resultText(r4).includes('点击执行失败'), 'do catch deterministic 分支文案');
  const f4 = parseNavErrorLine(resultText(r4));
  assert.ok(f4, 'do catch 块仍在（既有接线不回退）');
  assert.equal(f4.reason, 'tab-gone');
  // 对照：非 deterministic（桥侧超时）维持旧文案、不带块
  const t5 = mkClickDeps({});
  t5.deps.requestExt = async () => { throw plain; };
  const r5 = await pageClickHandler(t5.deps, { ref: '#3' });
  assert.ok(resultText(r5).includes('页面点击失败'), '非 deterministic 旧文案头仍在');
  assert.equal(parseNavErrorLine(resultText(r5)), null, '非 deterministic 不带块（不确定措辞不加五字段）');
});

// ---------- r43 R2-11：回执统一分类——未知结果不计普通失败（B12 收口） ----------

test('r43 R2-11 回执统一分类：未知错误分类不判确定性失败（LLM 点击 → 未知块 + hold 保持）；SW click/type do 未知分类与未知标志并存都回 uncertain 回执', async () => {
  // A. LLM 链点击：内核回执 ok:false 但错误不在已知拒绝集合——点击可能已发生，按未知结果
  // 收口（修复前任何 !c.ok 都提升为确定性 click-failed，允许后续自动重发）
  const nav = createNavGuard();
  swTab({ id: TAB_ID });
  SWENV.snapItems = [{ n: 1, tag: 'button', text: '保存', aria: '', path: 'body > button' }];
  naMirrorOn();
  SWENV.clickResult = { ok: false, error: 'kernel-junk-unknown', clicked: '', note: '', url: '' };
  let stepI = 0;
  const steps = [{ name: 'snapshot_interactive', args: {} }, { name: 'click_element', args: { ref: '#1' } }];
  const p = runToolLoop({
    messages: [], tools: [SNAP_TOOL, CLICK_TOOL],
    callModel: async () => {
      if (stepI >= steps.length) return { toolCalls: [] };
      const s = steps[stepI++];
      return { toolCalls: [{ id: `r11-${stepI}`, name: s.name, arguments: s.args }] };
    },
    gate: async () => ({ action: 'run' }),
    approve: async () => true,
    maxSteps: 8,
    state: { navGuard: nav },
  });
  try {
    await tick();
    const r = await pumpUntil(p);
    const row = r.messages.find((m) => m.role === 'tool' && m.name === 'click_element');
    assert.ok(row, '点击结果落库');
    assert.equal(row.isError, true);
    const f = parseNavErrorLine(row.content);
    assert.ok(f, '未知分类带 K6 五字段块（修复前确定性 click-failed 块 / 计普通失败）');
    assert.equal(f.deterministic, 'false', '未知分类不判确定性失败（deterministic 可信边界）');
    assert.equal(f.dispatchState, 'dispatch-unknown', '按未知结果收口：已发未观察');
    assert.equal(nav.holds.holdsForTask(nav.taskId).length, 1, 'hold 记录保持——未知结果不解锁限制');
  } finally {
    SWENV.clickResult = { ok: true, clicked: '', note: '', url: '' };
    naMirrorOff();
    await drain();
  }

  // B. SW click do：回执 ok:false 未知分类 → uncertain 回执（不抛确定性 click-failed）
  swTab({ id: TAB_ID });
  SWENV.snapItems = [{ n: 1, tag: 'button', text: '保存', aria: '', path: 'body > button' }];
  SWENV.snapTokens = { 'omx-1': 'tok-r11' };
  SWENV.snapDocId = 'doc-r11';
  try {
    const snap = await swMsg('om:page-snapshot', { mode: 'full', na: { taskId: 'e2t-r11', toolUseId: 'tu-r11-s' } });
    assert.equal(snap.ok, true);
    const cm = await swMsg(NA_DELIVERY_MESSAGES.commit, { toolUseId: 'tu-r11-s', taskId: 'e2t-r11', ok: true, swGen: snap.result.na.swGen });
    assert.equal(cm.ok === false, false);
    const ext1 = snap.result.na.entries.find((e) => e.n === 1).external;
    SWENV.clickResult = { ok: false, error: 'kernel-junk-unknown', clicked: '', note: '', url: '' };
    const pendingC = swMsg('om:page-click', { mode: 'do', ref: `omx-${ext1}`, tabId: TAB_ID, na: { taskId: 'e2t-r11', toolUseId: 'tu-r11-c', swGen: snap.result.na.swGen } });
    await tick();
    await flushTimers(15000); // 注入预算 + 600ms 导航宽限
    const click = await pendingC;
    assert.equal(click.ok, true, '未知分类不按失败收口');
    assert.equal(click.result.uncertain, true, 'SW click do 未知分类 → uncertain 回执');
    assert.equal(click.result.dispatchState, 'dispatch-unknown', '显式未知标志（executionHold 保持、桥链不解除记录）');
    SWENV.clickResult = { ok: true, clicked: '', note: '', url: '' };

    // C. SW type do：未知错误分类 → uncertain 回执（修复前确定性 type-failed）。快照只登记
    // 一条交互元素，type do 复用同一条目引用（交付账按 toolUseId 一次性，各驱动各验各的）
    const ext2 = snap.result.na.entries.find((e) => e.n === 1).external;
    SWENV.typeResult = { ok: false, error: 'kernel-junk-unknown', note: '', url: '' };
    const pendingT = swMsg('om:page-type', { mode: 'do', ref: `omx-${ext2}`, tabId: TAB_ID, text: '你好', na: { taskId: 'e2t-r11', toolUseId: 'tu-r11-t', swGen: snap.result.na.swGen } });
    await tick();
    await flushTimers(15000);
    const ty = await pendingT;
    assert.equal(ty.ok, true);
    assert.equal(ty.result.uncertain, true, 'SW type do 未知分类 → uncertain 回执');
    assert.equal(ty.result.dispatchState, 'dispatch-unknown');

    // D. SW type do：ok:true 与 dispatch-unknown 并存 → 不给成功回执（成功要求明确成功回执且无未知标志）
    SWENV.typeResult = { ok: true, typedLen: 3, dispatchState: 'dispatch-unknown', note: '', url: '' };
    const pendingT2 = swMsg('om:page-type', { mode: 'do', ref: `omx-${ext2}`, tabId: TAB_ID, text: '再写', na: { taskId: 'e2t-r11', toolUseId: 'tu-r11-t2', swGen: snap.result.na.swGen } });
    await tick();
    await flushTimers(15000);
    const ty2 = await pendingT2;
    assert.equal(ty2.ok, true);
    assert.equal(ty2.result.uncertain, true, '成功字段与未知标志并存 → uncertain（不给成功回执）');
    assert.equal(ty2.result.dispatchState, 'dispatch-unknown');
    assert.equal(ty2.result.typedLen, 0, '未知并存不产出成功面字段（成功面字段保持初值 0）');
  } finally {
    SWENV.clickResult = { ok: true, clicked: '', note: '', url: '' };
    SWENV.typeResult = { ok: true, url: '' };
    SWENV.snapTokens = null;
    SWENV.snapDocId = null;
    await drain();
  }
});

// ---------- r43 R2-12：桥侧未知回执 isError + K6 未知块；动态地址脱敏两条动作链统一 ----------

test('r43 R2-12 桥侧未知回执统一收口：page_click / page_type 的 uncertain 回执与非确定性异常都带 isError + K6 未知块（此前成功形状 / 裸文本）；点击未知回执动态地址只留 origin', async () => {
  // A. page_click uncertain 回执：isError:true + K6 未知块（此前普通成功形状，isError 缺失）；
  // navTo / newTabs.closed 动态地址只留 origin（查询串不回显，page_type B14③ 同口径统一）
  const tA = mkClickDeps({
    click: {
      ok: true, clicked: 'omx-1', url: 'https://vela.test/list', before: 'https://vela.test/list',
      uncertain: true, dispatchState: 'dispatch-unknown',
      navChanged: true, navTo: 'https://pay.test/next?q=机密查询值',
      newTabs: { closed: ['https://pay.test/popup?token=机密弹窗值'], extra: 0 },
    },
  });
  const rA = await pageClickHandler(tA.deps, { ref: '#1' });
  assert.equal(rA.isError, true, 'uncertain 回执不再以成功形状返回（修复前 isError 缺失）');
  assert.ok(resultText(rA).includes('点击已发出'), '不确定措辞仍在');
  const fA = parseNavErrorLine(resultText(rA));
  assert.ok(fA, 'uncertain 回执带 K6 五字段块（修复前无块）');
  assert.equal(fA.deterministic, 'false', '未知结果不判确定性');
  assert.equal(fA.dispatchState, 'dispatch-unknown');
  assert.ok(!resultText(rA).includes('机密查询值') && !resultText(rA).includes('机密弹窗值'), '未知回执动态地址查询串零回显（修复前完整输出）');
  assert.ok(resultText(rA).includes('导航到了 https://pay.test'), '导航事实保留（地址只留 origin）');
  assert.ok(resultText(rA).includes('已拦截并关闭新标签页：https://pay.test'), '拦截事实保留（地址只留 origin）');

  // B. page_click 非确定性异常（桥超时 / 断连）：裸文本追加 K6 未知块（此前只有原始文本）
  const tB = mkClickDeps({ doErr: errFromPayload({ code: 'exec-timeout', message: PAGE_CLICK_UNCERTAIN_TEXT }) });
  const rB = await pageClickHandler(tB.deps, { ref: '#1' });
  assert.ok(resultText(rB).includes('不能确认点击是否已经发生'), '桥超时不确定措辞仍在');
  const fB = parseNavErrorLine(resultText(rB));
  assert.ok(fB, '非确定性异常带 K6 未知块');
  assert.equal(fB.deterministic, 'false');
  assert.equal(fB.dispatchState, 'dispatch-unknown');

  // C. page_type uncertain 回执：isError:true + K6 未知块（此前成功形状无块）
  const tC = mkTypeDeps({
    typed: {
      ok: true, url: 'https://vela.test/list', typedLen: 2,
      uncertain: true, dispatchState: 'dispatch-unknown',
      navChanged: true, navTo: 'https://pay.test/search?q=机密写入值',
      newTabs: { closed: [], extra: 0 },
    },
  });
  const rC = await pageTypeHandler(tC.deps, { ref: '#3', text: '内容' });
  assert.equal(rC.isError, true, 'page_type uncertain 回执 isError（此前缺失）');
  const fC = parseNavErrorLine(resultText(rC));
  assert.ok(fC, 'page_type uncertain 带 K6 未知块');
  assert.equal(fC.deterministic, 'false');
  assert.equal(fC.dispatchState, 'dispatch-unknown');
  assert.ok(!resultText(rC).includes('机密写入值'), '输入未知回执查询串零回显（B14③ 既有口径，一并钉住）');

  // D. page_type 非确定性异常：裸文本追加 K6 未知块
  const tD = mkTypeDeps({ doErr: errFromPayload({ code: 'exec-timeout', message: PAGE_TYPE_UNCERTAIN_TEXT }) });
  const rD = await pageTypeHandler(tD.deps, { ref: '#3', text: '内容' });
  assert.ok(resultText(rD).includes('不能确认输入是否已经发生'), '桥超时不确定措辞仍在');
  const fD = parseNavErrorLine(resultText(rD));
  assert.ok(fD, 'page_type 非确定性异常带 K6 未知块');
  assert.equal(fD.deterministic, 'false');
  assert.equal(fD.dispatchState, 'dispatch-unknown');
});

// ---------- r43 R3-08：桥侧回执可信性单一分类源——单标志未知 / 空回执按未知收口（评审复现表） ----------
// 修复前：展示层只认 r.uncertain——只传 dispatchState:'dispatch-unknown'（缺 uncertain）的回执
// 从展示层漏成成功文案 + 完整地址回显（复现表两行）；空回执 {}（server.js / client.js 的
// result ?? {} 兜底）以成功形状返回且正常回执分支解除 hold。R2-12 既有测试两标志齐传，发现
// 不了单标志差异——本组按评审原样单标志复现。

test('r43 R3-08 桥侧 wire 回执统一分类：单标志 dispatch-unknown 不漏成功文案、url / navTo / newTabs.closed 零回显（page_click / page_type 两行复现表）；空回执 {} 按未知收口、hold 不解除', async () => {
  // A. 复现表第一行：page_click 只传 dispatchState:'dispatch-unknown'，URL 放哨兵
  const tA = mkClickDeps({
    click: {
      ok: true, clicked: 'omx-1', url: 'https://a.test/page?q=SENTINEL', before: 'https://a.test/page',
      heldNav: null, wait: null,
      dispatchState: 'dispatch-unknown',
      navChanged: true, navTo: 'https://pay.test/next?q=NAV-SENTINEL',
      newTabs: { closed: ['https://pay.test/pop?q=TAB-SENTINEL'], extra: 0 },
    },
  });
  const rA = await pageClickHandler(tA.deps, { ref: '#1' });
  assert.equal(rA.isError, true, 'page_click 单标志未知回执 isError（修复前「已点击 omx-1（页面：…SENTINEL）」）');
  const txtA = resultText(rA);
  assert.ok(!txtA.includes('已点击'), '禁成功措辞');
  assert.ok(!txtA.includes('SENTINEL'), 'url / navTo / newTabs.closed 哨兵零回显');
  assert.ok(txtA.includes('点击已发出'), '不确定措辞');
  const fA = parseNavErrorLine(txtA);
  assert.ok(fA && fA.deterministic === 'false' && fA.dispatchState === 'dispatch-unknown', 'K6 未知块照旧');

  // B. 空回执 {}：证明不了成功 → 未知收口 + hold 保持（修复前「已点击」成功形状 + settle cleared）
  const store = createHoldStore();
  const tB = mkClickDeps({ click: {}, holds: { store, taskId: 'sess-r3-08', source: 'bridge' } });
  const rB = await pageClickHandler(tB.deps, { ref: '#1' });
  assert.equal(rB.isError, true, '空回执 isError');
  assert.ok(!resultText(rB).includes('已点击'), '空回执禁成功措辞');
  const fB = parseNavErrorLine(resultText(rB));
  assert.ok(fB && fB.deterministic === 'false' && fB.dispatchState === 'dispatch-unknown', '空回执带 K6 未知块');
  assert.equal(store.holdsForTask('sess-r3-08').length, 1, '空回执不解除 hold（修复前正常回执分支解除）');

  // C. 复现表第二行：page_type 单标志 dispatchState，URL 哨兵（敏感收口并入未知标志 → 地址脱敏）
  const tC = mkTypeDeps({
    typed: {
      ok: true, url: 'https://a.test/form?q=SENTINEL', typedLen: 0,
      dispatchState: 'dispatch-unknown',
      navChanged: true, navTo: 'https://pay.test/search?q=NAV-SENTINEL',
      newTabs: { closed: [], extra: 0 },
    },
  });
  const rC = await pageTypeHandler(tC.deps, { ref: '#3', text: '内容' });
  assert.equal(rC.isError, true, 'page_type 单标志未知回执 isError（修复前「已写入 0 个字符（页面：…SENTINEL）」）');
  const txtC = resultText(rC);
  assert.ok(!txtC.includes('已写入'), '禁成功措辞');
  assert.ok(!txtC.includes('SENTINEL'), '输入未知回执地址哨兵零回显');
  assert.ok(txtC.includes('deterministic=false'), 'K6 未知块照旧');
});

// 兜底：清干净未决定时器，不给同进程后续测试组留悬挂回调
await drain();
