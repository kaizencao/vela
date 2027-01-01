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
} from '../src/llm/nav-contracts.js';
import {
  PAGE_CLICK_OP, PAGE_CLICK_UNCERTAIN_TEXT, pageClickHandler,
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
  execLog: [],       // 每次 executeScript 记 {fn, args}——「是否真实注入」据此断言
  clickResult: { ok: true, clicked: '', note: '', url: '' },
  typeResult: { ok: true, url: '' },
  snapItems: [
    { n: 1, tag: 'button', text: '保存', aria: '', path: 'body > button' },
    { n: 2, tag: 'input', aria: '邮箱', path: 'body > input' },
  ],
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
    executeScript: async ({ args, func }) => {
      SWENV.execLog.push({ fn: func?.name, args });
      if (SWENV.hang === func?.name) return new Promise(() => {}); // 永不落定（预算兜底）
      if (func === injected.snapInteractive) {
        return [{ result: {
          url: 'https://vela.test/list', title: '列表页', total: SWENV.snapItems.length, truncated: false,
          items: SWENV.snapItems.map((it, i) => ({ ...it, path: it.path || `body > *[${i + 1}]` })),
        } }];
      }
      if (func === injected.clickByRef) return [{ result: { ...SWENV.clickResult, url: SWENV.clickResult.url || 'https://vela.test/list' } }];
      if (func === injected.typeByRef) return [{ result: { ...SWENV.typeResult, url: 'https://vela.test/list' } }];
      if (func === injected.pageFacts) return [{ result: { top: true, url: 'https://vela.test/list', signals: { password: false, otpInputs: 0, oneCharInputs: 0, cardNumber: false }, target: { kind: 'element', ok: true, tag: 'button', text: '保存' } } }];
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

const mkClickDeps = ({ meta = { url: 'https://vela.test/list', title: '列表页', tabId: 5, element: { ok: true, tag: 'button', text: '保存' } }, doErr = null, click = { ok: true, clicked: 'omx-1', url: 'https://vela.test/list', before: 'https://vela.test/list', clicked_omx: '' }, refContract = false, naTaskId = undefined, outcome = 'allow' } = {}) => {
  const calls = { [PAGE_CLICK_OP]: [], asked: 0, consumed: 0 };
  const deps = {
    caps: { act: true, refContract },
    ...(naTaskId != null ? { naTaskId, deliveryCtx: () => 'tu-qa-1' } : {}),
    deliveryRecord: { record: () => {}, take: () => null },
    requestExt: async (op, params) => {
      calls[op]?.push({ params });
      if (params?.mode === 'meta') return meta;
      if (doErr) throw doErr;
      return { ...click, ...(refContract ? { naExternal: 5 } : {}) };
    },
    onPermissionWithGrant: async () => { calls.asked += 1; return outcome === 'allow' ? { ok: true, grantTicket: 'g-qa' } : { ok: false, outcome: 'denied' }; },
    consumeGrant: () => { calls.consumed += 1; return true; },
  };
  return { deps, calls };
};
const mkTypeDeps = ({ meta = { url: 'https://vela.test/list', title: '列表页', tabId: 5, element: { ok: true, tag: 'input', note: '' } }, doErr = null, refContract = false, naTaskId = undefined, outcome = 'allow' } = {}) => {
  const calls = { [PAGE_TYPE_OP]: [], asked: 0 };
  const deps = {
    caps: { type: true, refContract },
    ...(naTaskId != null ? { naTaskId, deliveryCtx: () => 'tu-qa-1' } : {}),
    deliveryRecord: { record: () => {}, take: () => null },
    requestExt: async (op, params) => {
      calls[op]?.push({ params });
      if (params?.mode === 'meta') return meta;
      if (doErr) throw doErr;
      return { ok: true, url: 'https://vela.test/list', typedLen: 2 };
    },
    onPermissionWithGrant: async () => { calls.asked += 1; return outcome === 'allow' ? { ok: true, grantTicket: 'g-qa' } : { ok: false, outcome: 'denied' }; },
    consumeGrant: () => true,
  };
  return { deps, calls };
};

// ---------- 基建：LLM 链夹具（两次模型调用：①发工具调用 ②收尾） ----------

const NONE_SIGNALS = { password: false, otpInputs: 0, oneCharInputs: 0, cardNumber: false };
const mkRun = ({ gate, tool = CLICK_TOOL, args = { ref: '#1' } } = {}) => {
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
    state: {},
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
  // 关联提交（桥链反向 op 同名消息）：staging 全条目进权威交付集（toolUseId 路径响应无 ok 字段）
  const cm = await swMsg(NA_DELIVERY_MESSAGES.commit, { toolUseId: 'tu-s1', ok: true });
  assert.equal(cm.ok === false, false, '提交不按失败收口');
  assert.equal(cm.committed, 2);

  // click do：模型引用外部编号 → SW 权威解析换真实页内 token 注入（真实注入且 token 不出页）
  const before = SWENV.execLog.length;
  SWENV.clickResult = { ok: true, clicked: 'omx-1', note: '', url: '' };
  const pending = swMsg('om:page-click', { mode: 'do', ref: `omx-${ext1}`, tabId: TAB_ID, na: { taskId: 'e2t', toolUseId: 'tu-c1' } });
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

test('验收 6·SW 原始出口⑥（桥链拒绝）：click do na 引用未交付编号——结构化 not-delivered/ref-unknown→stale_ref 不注入；条目内容零回显', async () => {
  swTab({ id: TAB_ID });
  const before = SWENV.execLog.length;
  const click = await swMsg('om:page-click', { mode: 'do', ref: 'omx-999', tabId: TAB_ID, na: { taskId: 'e2t', toolUseId: 'tu-x' } });
  assert.equal(click.ok, false);
  assert.equal(click.error.code, 'not-delivered');
  assert.equal(click.error.reason, 'ref-unknown');
  assert.equal(click.error.navCode, 'stale_ref');
  assert.equal(click.error.deterministic, true);
  assert.equal(click.error.dispatchState, 'not-dispatched');
  assert.equal(SWENV.execLog.length, before, '解析不到不注入');
  assert.ok(click.error.message.length > 0 && !click.error.message.includes('保存'), '拒绝信息不回显页面条目内容');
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

test('验收 6·桥侧文本化②（page_click do）：注入超时（无 deterministic）→ 不确定措辞原样——不降格 stale_ref、无块行、无前缀改写、不自动重发', async () => {
  const err = errFromPayload({ code: 'exec-timeout', message: PAGE_CLICK_UNCERTAIN_TEXT });
  const { deps, calls } = mkClickDeps({ doErr: err });
  const r = await pageClickHandler(deps, { ref: '#1' });
  assert.equal(resultText(r), PAGE_CLICK_UNCERTAIN_TEXT, '桥侧超时 / 已发未观察按不确定措辞原样转述');
  assert.ok(!resultText(r).includes(NAV_ERROR_TEXT_PREFIX), '无 K6 块行');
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
  assert.equal(resultText(r2), PAGE_TYPE_UNCERTAIN_TEXT);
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

test('验收 10·交叉表④（身份严格场景）：新桥+旧扩展（caps 无 refContractV1）+ 敏感输入框写入 → cap-missing 结构化拒绝——不弹卡、不注入', async () => {
  const { deps, calls } = mkTypeDeps({
    refContract: false,
    meta: { url: 'https://pay.test/form', title: '付款页', tabId: 5, element: { ok: true, tag: 'input', note: '这是敏感输入框' } },
  });
  const r = await pageTypeHandler(deps, { ref: '#1', text: '机密内容' });
  assert.ok(resultText(r).includes('cap-missing'), '拒绝码写进文案');
  assert.ok(resultText(r).includes('更新 Vela 扩展'), '升级路径中文提示');
  assert.ok(!resultText(r).includes('机密内容'), '拒绝文本零回显写入内容');
  assert.equal(calls[PAGE_TYPE_OP].length, 1, '只有 meta 反查（目标识别必需）；do 零调用');
  assert.equal(calls[PAGE_TYPE_OP][0].params.mode, 'meta');
  assert.equal(calls.asked, 0, '身份严格场景不弹审批卡');
});

test('验收 10·方案 A 对照（桥接写入审批后可写）：同目标 refContractV1 生效 → 审批恰一次、do 恰一次（真实注入发生）', async () => {
  const { deps, calls } = mkTypeDeps({
    refContract: true, naTaskId: 't-qa',
    meta: { url: 'https://pay.test/form', title: '付款页', tabId: 5, element: { ok: true, tag: 'input', note: '这是敏感输入框' } },
  });
  const r = await pageTypeHandler(deps, { ref: '#1', text: '机密内容' });
  assert.ok(!r.isError, 'refContractV1 生效：审批后照常写入（桥接引擎不硬拒绝）');
  assert.equal(calls.asked, 1, '恰好一次审批');
  assert.equal(calls[PAGE_TYPE_OP].length, 2, 'meta + do 两跳');
  const doCall = calls[PAGE_TYPE_OP][1];
  assert.equal(doCall.params.mode, 'do');
  assert.deepEqual(doCall.params.na, { taskId: 't-qa', toolUseId: 'tu-qa-1' }, 'do 带 na（执行前 SW 权威复核）');
  assert.equal(doCall.params.text, '机密内容', 'do 参数本就是要写入的内容（红线在展示面掩码，不在协议面）');
});

test('验收 10·S13 四类输入：缺 caps / 畸形 caps → 工具自报不可用零请求；缺身份字段 → legacy 真实注入（不加法强求）；正常新协议 → na 在场真实注入', async () => {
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
  // 类 3 缺身份字段（naTaskId 缺 → naOn=false）：降 legacy 真实注入——do 带 omx 页内序号、不带 na、不带 swGen
  const c3 = mkClickDeps({ refContract: true, naTaskId: undefined });
  const r3 = await pageClickHandler(c3.deps, { ref: '#1' });
  assert.ok(!r3.isError, 'legacy 路径照常执行（不加法字段强求）');
  assert.equal(c3.calls[PAGE_CLICK_OP].length, 2, 'meta + do 两跳（真实注入发生）');
  const do3 = c3.calls[PAGE_CLICK_OP][1].params;
  assert.equal(do3.mode, 'do');
  assert.equal(do3.na, undefined, '缺身份字段：不带 na');
  assert.equal(do3.ref, 'omx-1', 'legacy 用页内序号');
  assert.equal(do3.swGen, undefined, '不带代次字段');
  // 类 4 正常新协议：na 在场 → do 带 na + 外部编号换算（真实注入走 SW 权威复核）
  const c4 = mkClickDeps({ refContract: true, naTaskId: 't-qa' });
  const r4 = await pageClickHandler(c4.deps, { ref: '#1' });
  assert.ok(!r4.isError);
  const do4 = c4.calls[PAGE_CLICK_OP][1].params;
  assert.deepEqual(do4.na, { taskId: 't-qa', toolUseId: 'tu-qa-1' }, '正常新协议：do 带 na');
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

// 兜底：清干净未决定时器，不给同进程后续测试组留悬挂回调
await drain();
