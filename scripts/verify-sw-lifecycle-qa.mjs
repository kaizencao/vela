// r43 C 包 SW 生命周期 QA（验收 5，离线 node:test：不开浏览器、零依赖）。
// TRD §六冻结规格：SW 换代六类状态表 + 四态交叉表逐行断言 + 就绪握手 + na.delivery 四消息
// 幂等与失败码 + 两注入入口。
// 手法与 verify-ref-contract-qa 同款：SW 权威侧用真 createNaDeliveryHub + 真
// createDeliveryLedger 驱动（与 service-worker 同一份处理核语义，na-delivery.js 纯模块），
// fake chrome.runtime.sendMessage 把 browser-tools 的镜像通道接到真 hub。桥链四象限用
// bridge/agents/page-act.js 真 handler + 假 deps（requestExt 捕获反向请求逐字断言）。
//
// 六类状态表逐行落点（如实）：
//   1 SW 正常运行（同代次）   → T1 基线路径
//   2 SW 事件重启             → T2：新 gen 新账本；旧代次消息 stale-generation；旧 ref 权威集空拒；
//                               guard 侧账不随 SW 重启重置（裁决③）；镜像通道代次自愈重发
//   3 SW 亡+页面活跃          → T3：verify 无应答 → transport:true → 拒绝零注入
//                               （dispatchState=unknown 的回执上报归 E 包，本文件只钉拒绝面）
//   4 主帧文档换代            → T4：invalidate scope:tab 双侧 → 旧 ref 双侧拒
//                               （docGen 递增与 genOf 记账由 verify-nav-ledger / A 包盖）
//   5 连接断开重连            → TRD 表指明测试入口=verify-error-contract（D 包），本文件不盖
//   6 扩展重载（全部重建）    → T5：新 guard/新账本/新 hub/新代次；编号域新起；旧编号拒绝
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BROWSER_TOOLS } from '../src/llm/browser-tools.js';
import { createNavGuard, createDeliveryLedger } from '../src/llm/nav-guard.js';
import { createNaDeliveryHub } from '../src/llm/na-delivery.js';
import { runToolLoop } from '../src/llm/tool-loop.js';
import {
  NA_DELIVERY_MESSAGES, NA_FAILURE_CODES, DELIVERY_FAILURE_CODES,
  DELIVERED_REF_FIELDS, DELIVERY_SCOPES, REF_CONTRACT_CAP,
} from '../src/llm/nav-contracts.js';
import { helloCaps, PAGE_ACT_CAP } from '../src/agent/protocol.js';
import * as injected from '../src/content/injected.js';
// 桥侧镜像与真 handler（独立 npm 项目，但纯模块离线可 import；SDK 依赖经 bridge/node_modules 解析）
import {
  NA_DELIVERY_MESSAGES as NA_MSG_BRIDGE, NA_FAILURE_CODES as NA_CODES_BRIDGE,
  DELIVERY_FAILURE_CODES as DFC_BRIDGE, REF_CONTRACT_CAP as CAP_BRIDGE,
} from '../bridge/agents/contracts.js';
import {
  pageSnapshotHandler, pageClickHandler, PAGE_SNAPSHOT_OP, PAGE_CLICK_OP,
} from '../bridge/agents/page-act.js';

const SNAP_TOOL = BROWSER_TOOLS.find((t) => t.name === 'snapshot_interactive');
const CLICK_TOOL = BROWSER_TOOLS.find((t) => t.name === 'click_element');
assert.ok(SNAP_TOOL && CLICK_TOOL, '工具表里有 snapshot_interactive / click_element');

const TAB = { id: 7, url: 'https://vela.test/list' };
const GEN_A = 'sw-lc-old';
const GEN_B = 'sw-lc-new';
let tick = 0;
const mkNav = () => createNavGuard({ now: () => 1000 + tick++ });
const mkHub = (gen) => {
  const ledger = createDeliveryLedger();
  const stageByToolUse = new Map();
  const hub = createNaDeliveryHub({ ledger, gen, stageByToolUse });
  return { ledger, stageByToolUse, hub };
};

// guard 侧直种一批已提交账（快照 run 的记账同款：markBatchSent 全标记 → commitPending）
const seedGuard = (nav, entries) => {
  const b = nav.delivery.assignBatch(nav.taskId);
  const s = nav.delivery.assignSnapshotId(nav.taskId);
  const staged = nav.delivery.stageSnapshot(nav.taskId, b, s, { tabId: TAB.id }, entries);
  nav.delivery.markBatchSent(nav.taskId, b, [...staged.entries.keys()]);
  nav.delivery.commitPending(nav.taskId);
  return staged;
};

// hub 直驱 stage+commit（普通分支）。输入条目不带 entryId 时按 qa-<i> 预分配
//（stageSnapshot 沿用调用方 entryId，commit 按 id 提交——hub 的 stage 响应不带 entries，
// id 必须由调用方持有一份）
const deliverViaHub = (hub, taskId, entries) => {
  const withIds = entries.map((e, idx) => ({ ...e, entryId: e.entryId ?? `${taskId}:qa-${idx}` }));
  const st = hub.handle({ type: NA_DELIVERY_MESSAGES.stage, params: { taskId, batchId: 1, snapshotId: `${taskId}:1`, identity: { tabId: TAB.id }, entries: withIds } });
  assert.ok(st.ok !== false, 'stage 成功');
  const cm = hub.handle({ type: NA_DELIVERY_MESSAGES.commit, params: { taskId, batchId: 1, deliveredEntryIds: withIds.map((e) => e.entryId) } });
  assert.ok(cm.ok !== false && cm.committed === withIds.length, 'commit 全条目');
  return withIds;
};

// fake chrome：sendMessage 路由到给定 hub（router 可换——SW 重启 / SW 亡场景用）；记录全部消息
function fakeChrome({ router, dead = false } = {}) {
  const msgs = [];
  const chrome = {
    runtime: {
      sendMessage: async (msg) => {
        msgs.push(msg);
        if (dead) return null; // SW 亡：后台不应答
        // 发送侧（browser-tools naMessage / tool-loop naCommitMirror）已按 K4 信封发 {type, params}，
        // 原样转发——在假边界再包装会盖住信封形状的接线 bug（E 包 QA 教训）
        return router(msg);
      },
    },
    tabs: {
      get: async (id) => ({ id, url: TAB.url }),
      query: async () => [TAB],
      remove: async () => {},
      onCreated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
      onRemoved: { addListener() {}, removeListener() {} },
    },
    scripting: {
      executeScript: async (o) => {
        if (o.func === injected.snapInteractive) {
          return [{ result: { url: TAB.url, title: '列表页', total: 2, truncated: false, items: [
            { n: 1, tag: 'button', text: '按钮1', path: '//button[1]' },
            { n: 2, tag: 'input', aria: '输入2', path: '//input[2]' },
          ], tokens: { 'omx-1': 't-1', 'omx-2': 't-2' } }, documentId: 'doc-A' }];
        }
        if (o.func === injected.clickByRef) return [{ result: { ok: true, clicked: 'omx-1', url: TAB.url } }];
        if (o.func === injected.overlayProbe) return [{ result: { maskCount: 0 } }];
        if (o.func === injected.pageFacts) return [{ result: { top: true, url: TAB.url, signals: { password: false, otpInputs: 0, oneCharInputs: 0, cardNumber: false }, target: { kind: 'element', ok: true, text: '按钮1' } } }];
        throw new Error(`unexpected inject fn: ${o.func && o.func.name}`);
      },
    },
  };
  return { chrome, msgs };
}
async function withChrome(env, fn) {
  const saved = globalThis.chrome;
  globalThis.chrome = env.chrome;
  try { return await fn(env); } finally {
    if (saved === undefined) delete globalThis.chrome; else globalThis.chrome = saved;
  }
}
const mkCtx = (nav) => ({ state: { navGuard: nav }, target: { tabId: TAB.id }, decision: { action: 'run' } });

// 桥链 handler 的假 deps：requestExt 捕获逐条反向请求；快照 / 点击各按 mode 出 canned 响应
const mkBridge = ({ refContract = true } = {}) => {
  const ops = [];
  const recorded = [];
  let permCalls = 0;
  // external 故意不同于 innerN：文本行必须用外部整数换算，证明映射真实生效（页内序号不出文本）
  const SNAP_NA = {
    taskId: 'b-lc-test', batchId: 1, snapshotId: 'b-lc-test:1', stagingId: 'b-lc-test:1#1', swGen: GEN_B,
    entries: [{ n: 1, external: 5 }, { n: 2, external: 6 }],
  };
  const deps = {
    // caps 形状 = 桥链 parseCaps 的派生产物（page-tool.js：act + refContract 布尔位）
    caps: { act: true, refContract: refContract === true },
    naTaskId: 'b-lc-test',
    deliveryCtx: () => 'tu-lc-1',
    deliveryRecord: { record: (id, rec) => recorded.push({ id, rec }), take: () => null },
    deliverySwGen: () => GEN_B,
    requestExt: async (op, params) => {
      ops.push({ op, params });
      if (op === PAGE_SNAPSHOT_OP) {
        if (params.mode === 'meta') return { tabId: 5, url: TAB.url };
        return {
          url: TAB.url, title: '列表页', total: 2, truncated: false,
          items: [
            { n: 1, tag: 'button', text: '按钮1', path: '//button[1]' },
            { n: 2, tag: 'input', aria: '输入2', path: '//input[2]' },
          ],
          ...(refContract ? { na: SNAP_NA } : {}),
        };
      }
      if (op === PAGE_CLICK_OP) {
        if (params.mode === 'meta') return { tabId: 5, element: { ok: true, text: '按钮1' } };
        return { ok: true, clicked: 'omx-1', url: TAB.url, before: TAB.url, ...(refContract ? { naExternal: 5 } : {}) };
      }
      throw new Error(`unexpected op ${op}`);
    },
    onPermissionWithGrant: async () => { permCalls += 1; return { ok: true, grantTicket: 'g-lc' }; },
    consumeGrant: () => true,
  };
  return { deps, ops, recorded, permCount: () => permCalls };
};

// ---------- 就绪握手（hello）+ 六类状态表第 1 行：SW 正常运行（同代次）基线 ----------

test('就绪握手：hello 请求-响应对拿 {swGen, ready:true}；LLM 链真实消费路径首 run 握手、次 run 命中缓存不重复握手；同代次基线 verify 放行且 entry 字段按 K3', async () => {
  const world = mkHub(GEN_A);
  // hello 响应形状（K4 冻结面）：请求-响应对确认当前代次，禁止凭 storage 旧戳判断就绪
  const h = world.hub.handle({ type: NA_DELIVERY_MESSAGES.hello });
  assert.deepEqual(h, { ok: true, swGen: GEN_A, ready: true });

  // LLM 链消费路径：fresh nav（无 swGen 缓存）→ click run 执行前 verify 必先 hello 握手
  const nav = mkNav();
  const staged = seedGuard(nav, [{ tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 1, token: 'omx-1' }]);
  deliverViaHub(world.hub, nav.taskId, [{
    entryId: [...staged.entries.values()][0].entryId, externalRef: 1, tabId: TAB.id,
    docGen: null, documentId: 'doc-A', snapGen: null, innerN: 1, token: 'omx-1',
  }]);
  const env = fakeChrome({ router: (m) => world.hub.handle(m) });
  await withChrome(env, async () => {
    await CLICK_TOOL.run({ ref: '#1' }, mkCtx(nav));
    await CLICK_TOOL.run({ ref: '#1' }, mkCtx(nav));
  });
  assert.equal(env.msgs.filter((m) => m.type === NA_DELIVERY_MESSAGES.hello).length, 1, '首 run 握手恰一次；次 run 命中 nav.swGen 缓存不再握手');
  assert.equal(env.msgs.filter((m) => m.type === NA_DELIVERY_MESSAGES.verify).length, 2, '每次执行前都权威复核（握手缓存不免除 verify）');
  assert.equal(nav.swGen, GEN_A, '握手捕获的代次缓存在守卫上');

  // 基线：同代次 verify 放行，entry 形状 = entryId + externalRef + 六身份字段（K3 冻结面）
  const v = world.hub.handle({ type: NA_DELIVERY_MESSAGES.verify, params: { taskId: nav.taskId, externalRef: 1, expectedIdentity: { tabId: TAB.id }, swGen: GEN_A } });
  assert.ok(v.ok === true, '同代次基线 verify 放行');
  assert.deepEqual([...Object.keys(v.entry)].sort(), [...['entryId', 'externalRef'], ...DELIVERED_REF_FIELDS].sort(), 'entry 字段形状按 K3 冻结面');
});

// ---------- 六类状态表第 2 行：SW 事件重启（新 gen 新账本；guard 侧不重置） ----------

test('SW 事件重启：旧代次消息全 op stale-generation；新权威集空 → 旧 ref not-delivered；guard 侧账不重置；镜像通道 stale-generation 自愈重发', async () => {
  // 重启前：旧 hub 交付了 2 条
  const old = mkHub(GEN_A);
  deliverViaHub(old.hub, 'task-rs', [
    { tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 1, token: 'omx-1' },
    { tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 2, token: 'omx-2' },
  ]);
  assert.equal(old.ledger.deliveredCount('task-rs'), 2);

  // 重启：SW 新实例 = 新 gen + 全新空账本（内存态清零重建）
  const neo = mkHub(GEN_B);

  // 旧代次消息（带重启前 swGen）四个 op 全部 stale-generation，不执行不回显内容
  const stageOld = neo.hub.handle({ type: NA_DELIVERY_MESSAGES.stage, params: { taskId: 'task-rs', batchId: 9, snapshotId: 'x:9', identity: { tabId: TAB.id }, entries: [], swGen: GEN_A } });
  assert.deepEqual({ ok: stageOld.ok, code: stageOld.code }, { ok: false, code: 'stale-generation' });
  const commitOld = neo.hub.handle({ type: NA_DELIVERY_MESSAGES.commit, params: { taskId: 'task-rs', batchId: 1, deliveredEntryIds: [], swGen: GEN_A } });
  assert.equal(commitOld.code, 'stale-generation');
  const invalOld = neo.hub.handle({ type: NA_DELIVERY_MESSAGES.invalidate, params: { taskId: 'task-rs', scope: 'tab', generation: { tabId: TAB.id }, swGen: GEN_A } });
  assert.equal(invalOld.code, 'stale-generation');
  const verifyOld = neo.hub.handle({ type: NA_DELIVERY_MESSAGES.verify, params: { taskId: 'task-rs', externalRef: 1, expectedIdentity: { tabId: TAB.id }, swGen: GEN_A } });
  assert.deepEqual({ ok: verifyOld.ok, code: verifyOld.code, reason: verifyOld.reason }, { ok: false, code: 'stale-generation', reason: 'sw-generation' }, '旧代次 verify 拒绝且不带 entry');
  assert.equal(verifyOld.entry, undefined, '拒绝响应不回显条目内容');

  // 新代次 + 旧编号：权威集已清空重建 → not-delivered/ref-unknown（旧 ref 全拒的兜底一路）
  const verifyNew = neo.hub.handle({ type: NA_DELIVERY_MESSAGES.verify, params: { taskId: 'task-rs', externalRef: 1, expectedIdentity: { tabId: TAB.id }, swGen: GEN_B } });
  assert.deepEqual({ ok: verifyNew.ok, code: verifyNew.code, reason: verifyNew.reason }, { ok: false, code: 'not-delivered', reason: 'ref-unknown' });

  // 裁决③：guard 侧（扩展页持有）的账与 SW 重启无关——重试上限 / 任务额度 / 禁试集同理；
  // 这里以交付账为例证明「SW 换代不清扩展页状态」
  const nav = mkNav();
  const staged = seedGuard(nav, [{ tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 1, token: 'omx-1' }]);
  assert.equal(nav.delivery.taskEntryCount(nav.taskId), 1, 'guard 侧账不受 SW 重启影响');
  assert.equal(nav.delivery.resolveDeliveredRef(nav.taskId, 1, { tabId: TAB.id }).token, 'omx-1', 'guard 侧解析照常');

  // 镜像通道自愈：nav 缓存着重启前的 swGen → snapshot run 的 stage 镜像吃 stale-generation →
  // naStageMirror 清缓存重 hello 换新代次重发，快照照常出外部整数编号（不降级）
  nav.swGen = GEN_A; // 重启前缓存的旧代次
  const env = fakeChrome({ router: (m) => neo.hub.handle(m) });
  const body = await withChrome(env, () => SNAP_TOOL.run({}, mkCtx(nav)));
  assert.ok(!body.includes('编号登记服务暂不可用'), '镜像自愈成功不降级');
  // seedGuard 已在 guard 侧编号域占用 #1 → 新批续排 #2/#3（两实例共享同一编号域的预期行为）
  assert.ok(body.includes('#2 <button> 按钮1'), `新批续排 guard 已用的编号域；实际：${body.split('\n')[1]}`);
  assert.equal(neo.ledger.taskEntryCount(nav.taskId), 2, '重发后新权威集 2 条');
  assert.equal(nav.swGen, GEN_B, '缓存刷新为新代次');
  // 自愈过程真的经历过一次 stale-generation（stage 消息至少 2 发：旧代次拒 + 新代次成）
  const stageMsgs = env.msgs.filter((m) => m.type === NA_DELIVERY_MESSAGES.stage);
  assert.ok(stageMsgs.length >= 2, 'stale-generation 重试真实发生');
  assert.ok(stageMsgs[0].params.swGen === GEN_A && stageMsgs[stageMsgs.length - 1].params.swGen === GEN_B, '重试换用了新代次');
});

// ---------- 六类状态表第 3 行：SW 亡+页面活跃（verify 无应答 → 拒绝零注入） ----------

test('SW 亡+页面活跃：执行前 verify 无应答 → transport 拒绝文案，零注入（dispatchState=unknown 回执上报归 E 包）', async () => {
  const nav = mkNav();
  seedGuard(nav, [{ tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 1, token: 'omx-1' }]);

  // SW 亡：sendMessage 不应答（返回 null）→ naVerifyDelivered transport:true → 执行前拒绝。
  // executeScript 加 clickByRef 计数器：拒绝必须发生在任何注入之前（页面零接触）
  const env = fakeChrome({ dead: true });
  const clicks = [];
  const origExec = env.chrome.scripting.executeScript;
  env.chrome.scripting.executeScript = async (o) => {
    if (o.func === injected.clickByRef) clicks.push(o);
    return origExec(o);
  };
  const r = await withChrome(env, () => CLICK_TOOL.run({ ref: '#1' }, mkCtx(nav)));
  assert.equal(r.isError, true, 'SW 亡点击拒绝');
  assert.ok(r.text.includes('执行前身份复核没有完成'), `transport 拒绝文案；实际：${r.text.slice(0, 80)}`);
  assert.equal(clicks.length, 0, 'SW 亡零注入（页面零接触）');
});

// ---------- 六类状态表第 4 行：主帧文档换代（invalidate scope:tab 双侧） ----------

test('主帧文档换代：同 tab 重快照 → invalidate scope:tab 双侧镜像 → 旧 ref 两侧都拒；新快照编号续排不复用（提交时点在下一轮 callModel 返回后，链路 ref-contract 已盖）', async () => {
  const nav = mkNav();
  const world = mkHub(GEN_A);
  const env = fakeChrome({ router: (m) => world.hub.handle(m) });
  // 第一轮快照（loop 驱动走完 → 提交时点镜像落 SW 权威侧）
  let i = 0;
  const r1 = await withChrome(env, () => runToolLoop({
    messages: [{ role: 'user', content: 'qa' }],
    tools: [SNAP_TOOL, CLICK_TOOL],
    gate: async () => ({ action: 'run' }),
    approve: async () => true,
    callModel: async () => {
      if (i === 0) { i += 1; return { toolCalls: [{ id: 'c0', name: 'snapshot_interactive', arguments: {} }] }; }
      return {};
    },
    state: { navGuard: nav },
    maxSteps: 6,
  }));
  assert.equal(r1.stopReason, 'end');
  assert.equal(world.ledger.deliveredCount(nav.taskId), 2, '前置：第一轮已提交 2 条');

  // 主帧换代（同 tab 跨文档）：重新快照触发 invalidate scope:tab（guard 本地 + SW 权威镜像）
  const body2 = await withChrome(env, () => SNAP_TOOL.run({}, mkCtx(nav)));
  assert.equal(world.ledger.deliveredCount(nav.taskId), 0, '换代后该 tab 旧交付全失效（镜像贯通）');
  assert.ok(world.ledger.resolveDeliveredRef(nav.taskId, 1, null).ok === false, '旧 #1 SW 侧拒');
  assert.ok(nav.delivery.resolveDeliveredRef(nav.taskId, 1, null).ok === false, '旧 #1 guard 侧拒');
  // 新批续排：外部编号永不复用（#3、#4），旧编号不再出现在正文；新批在 staging
  //（提交时点 = 下一轮 callModel 返回后，提交链路由 verify-ref-contract-qa 盖）
  assert.ok(body2.includes('#3 <button> 按钮1'), '新快照编号续排 #3');
  assert.ok(!body2.includes('#1 <button>'), '旧编号不再出现在正文');
  assert.equal(world.ledger.stagingCount(nav.taskId), 1, '新批 1 个 staging 批次（提交时点未到；stagingCount 按批次计）');
});

// ---------- 六类状态表第 6 行：扩展重载（全部上下文重建、编号域新起） ----------

test('扩展重载：guard/账本/hub/代次全部重建，旧编号在新编号域拒绝；新任务编号域从 1 重新起排', async () => {
  // 重载前世界：任务 A 交付了 3 条（编号 1..3）
  const oldNav = mkNav();
  const oldWorld = mkHub(GEN_A);
  deliverViaHub(oldWorld.hub, oldNav.taskId, [
    { tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 1, token: 'omx-1' },
    { tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 2, token: 'omx-2' },
    { tabId: 9, docGen: null, documentId: 'doc-X', snapGen: null, innerN: 3, token: 'omx-3' },
  ]);
  const oldTaskId = oldNav.taskId;

  // 扩展重载 = 全部丢弃重建：新 guard（新 taskId）、新账本、新 hub、新代次
  const newNav = mkNav();
  const newWorld = mkHub(GEN_B);
  assert.notEqual(newNav.taskId, oldTaskId, '重载后任务 id 新起');
  // 旧任务旧编号在重建后的两侧全部拒绝（不认账）
  assert.ok(newWorld.ledger.resolveDeliveredRef(oldTaskId, 1, null).ok === false, '旧任务旧编号 SW 侧拒');
  assert.ok(newNav.delivery.resolveDeliveredRef(oldTaskId, 1, null).ok === false, '旧任务旧编号 guard 侧拒');
  assert.ok(newWorld.hub.handle({ type: NA_DELIVERY_MESSAGES.verify, params: { taskId: oldTaskId, externalRef: 1, expectedIdentity: null, swGen: GEN_B } }).ok === false, '旧编号 verify 拒绝');

  // 新任务编号域新起：首条目 externalRef 回到 1（「任务内永不复用」是任务内口径，重载=新任务）
  deliverViaHub(newWorld.hub, newNav.taskId, [
    { tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 1, token: 'omx-1' },
  ]);
  const hit = newWorld.ledger.resolveDeliveredRef(newNav.taskId, 1, null);
  assert.ok(hit.ok !== false && hit.token === 'omx-1', '新任务编号域从 1 重新起排');
});

// ---------- na.delivery 四消息幂等与失败码（K4 冻结面逐项） ----------

test('四消息幂等与失败码：dup-stage / no-staging / stale-generation / 未知关联幂等 / invalidate 重复 0 / verify 拒绝不回显 / 未知类型不搭车', () => {
  const { stageByToolUse, hub } = mkHub(GEN_A);
  const T = 'task-codes';

  // stage：成功形状 {ok, swGen, stagingId}；同 snapshotId 重复 → dup-stage；旧代次 → stale-generation
  const entries = [
    { tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 1, token: 'omx-1' },
    { tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 2, token: 'omx-2' },
  ];
  const st1 = hub.handle({ type: NA_DELIVERY_MESSAGES.stage, params: { taskId: T, batchId: 1, snapshotId: `${T}:1`, identity: { tabId: TAB.id }, entries } });
  assert.deepEqual({ ok: st1.ok, swGen: st1.swGen }, { ok: true, swGen: GEN_A });
  assert.ok(typeof st1.stagingId === 'string' && st1.stagingId, 'stagingId 在场');
  const stDup = hub.handle({ type: NA_DELIVERY_MESSAGES.stage, params: { taskId: T, batchId: 1, snapshotId: `${T}:1`, identity: { tabId: TAB.id }, entries } });
  assert.deepEqual({ ok: stDup.ok, code: stDup.code }, { ok: false, code: 'dup-stage' });
  const stOld = hub.handle({ type: NA_DELIVERY_MESSAGES.stage, params: { taskId: T, batchId: 2, snapshotId: `${T}:2`, identity: { tabId: TAB.id }, entries: [], swGen: 'sw-other' } });
  assert.equal(stOld.code, 'stale-generation');

  // commit（普通分支）：批不存在 → no-staging；旧代次拒绝
  const cmNone = hub.handle({ type: NA_DELIVERY_MESSAGES.commit, params: { taskId: T, batchId: 99, deliveredEntryIds: [] } });
  assert.deepEqual({ ok: cmNone.ok, code: cmNone.code }, { ok: false, code: 'no-staging' });
  const cmOld = hub.handle({ type: NA_DELIVERY_MESSAGES.commit, params: { taskId: T, batchId: 1, deliveredEntryIds: [], swGen: 'sw-other' } });
  assert.equal(cmOld.code, 'stale-generation');

  // commit（桥链分支，请求形状与生产发送方一致——taskId + ok 都带，B07② 起显式核对）：
  // 未知关联幂等 committed:0；成功提交；重复关联幂等；ok:false 丢弃整批
  const unk = hub.handle({ type: NA_DELIVERY_MESSAGES.commit, params: { toolUseId: 'tu-none', taskId: T, ok: true } });
  assert.deepEqual({ ok: unk.ok, committed: unk.committed }, { ok: true, committed: 0 }, '未知关联幂等');
  // 本测 stage 的 entryId 是自动生成的 `${taskId}:${batch}:${snapSeq}:${innerN}`——关联记录按同形 id 提交
  stageByToolUse.set('tu-1', { taskId: T, batchId: 1, entryIds: entries.map((e) => `${T}:1:1:${e.innerN}`), stagedTs: 1 });
  const c1 = hub.handle({ type: NA_DELIVERY_MESSAGES.commit, params: { toolUseId: 'tu-1', taskId: T, ok: true } });
  assert.deepEqual({ committed: c1.committed, rejected: c1.rejected }, { committed: 2, rejected: [] }, '交付成功 → 全条目提交');
  assert.notEqual(c1.ok, false, '成功响应不带失败标记');
  const c2 = hub.handle({ type: NA_DELIVERY_MESSAGES.commit, params: { toolUseId: 'tu-1', taskId: T, ok: true } });
  assert.deepEqual({ ok: c2.ok, committed: c2.committed }, { ok: true, committed: 0 }, '重复关联按未知关联幂等');
  hub.handle({ type: NA_DELIVERY_MESSAGES.stage, params: { taskId: T, batchId: 2, snapshotId: `${T}:3`, identity: { tabId: TAB.id }, entries: [{ tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 9, token: 'omx-9' }] } });
  stageByToolUse.set('tu-2', { taskId: T, batchId: 2, entryIds: ['task-codes:2:3:9'], stagedTs: 1 }); // sid `${T}:3` → snapSeq 3
  const c3 = hub.handle({ type: NA_DELIVERY_MESSAGES.commit, params: { toolUseId: 'tu-2', taskId: T, ok: false } });
  assert.deepEqual({ ok: c3.ok, committed: c3.committed, discarded: c3.discarded }, { ok: true, committed: 0, discarded: 1 }, '交付失败 → staging 丢弃');

  // invalidate：幂等（重复同 scope → 0）；旧代次拒绝
  const i1 = hub.handle({ type: NA_DELIVERY_MESSAGES.invalidate, params: { taskId: T, scope: 'tab', generation: { tabId: TAB.id } } });
  assert.deepEqual({ ok: i1.ok, invalidated: i1.invalidated }, { ok: true, invalidated: 2 });
  const i2 = hub.handle({ type: NA_DELIVERY_MESSAGES.invalidate, params: { taskId: T, scope: 'tab', generation: { tabId: TAB.id } } });
  assert.deepEqual({ ok: i2.ok, invalidated: i2.invalidated }, { ok: true, invalidated: 0 }, '重复 invalidate 幂等 0');
  const iOld = hub.handle({ type: NA_DELIVERY_MESSAGES.invalidate, params: { taskId: T, scope: 'task', generation: null, swGen: 'sw-other' } });
  assert.equal(iOld.code, 'stale-generation');
  assert.deepEqual(DELIVERY_SCOPES, ['task', 'tab', 'batch'], 'scope 词汇按冻结面');

  // verify：未交付拒绝不回显（entry/token 字段缺席=敏感零回显防线的一部分）
  const vMiss = hub.handle({ type: NA_DELIVERY_MESSAGES.verify, params: { taskId: T, externalRef: 404, expectedIdentity: { tabId: TAB.id }, swGen: GEN_A } });
  assert.deepEqual({ ok: vMiss.ok, code: vMiss.code, reason: vMiss.reason }, { ok: false, code: 'not-delivered', reason: 'ref-unknown' });
  assert.equal(vMiss.entry, undefined, '拒绝响应零回显');
  assert.equal(vMiss.token, undefined);

  // 未知类型：不搭车（调用方继续走别的分支）
  assert.equal(hub.handle({ type: 'na.delivery.other' }), null);
  assert.equal(hub.handle({}), null);

  // 失败码词汇：出现过的全部失败码都在冻结清单里，且扩展权威源与桥侧镜像逐字一致
  assert.deepEqual([...NA_FAILURE_CODES], ['dup-stage', 'no-staging', 'stale-generation', 'ref-unknown', 'cap-missing']);
  assert.deepEqual(NA_FAILURE_CODES, NA_CODES_BRIDGE, 'NA_FAILURE_CODES 两端镜像一致');
  assert.deepEqual(DELIVERY_FAILURE_CODES, DFC_BRIDGE, 'DELIVERY_FAILURE_CODES 两端镜像一致');
});

// ---------- B07② 桥链 commit 收紧：显式核对任务与成功回执 ----------

test('B07 桥链 commit 收紧：ok 缺失 ≠ 成功（staging 丢弃）；taskId 与 staging 关联不符 → 丢弃不提交；显式 ok:true 才提交', () => {
  const { stageByToolUse, hub } = mkHub(GEN_A);
  const T = 'task-b07';
  const entries = [{ tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 1, token: 'omx-1' }];

  // (a) ok 字段缺失：现状按成功提交（bug）→ 收紧后「不是显式成功回执」一律丢弃
  hub.handle({ type: NA_DELIVERY_MESSAGES.stage, params: { taskId: T, batchId: 1, snapshotId: `${T}:1`, identity: { tabId: TAB.id }, entries } });
  stageByToolUse.set('tu-b1', { taskId: T, batchId: 1, entryIds: entries.map((e) => `${T}:1:1:${e.innerN}`), stagedTs: 1 });
  const cMiss = hub.handle({ type: NA_DELIVERY_MESSAGES.commit, params: { toolUseId: 'tu-b1', taskId: T } });
  assert.deepEqual({ ok: cMiss.ok, committed: cMiss.committed, discarded: cMiss.discarded }, { ok: true, committed: 0, discarded: 1 }, 'ok 缺失 ≠ 成功：staging 丢弃不提交（证据不足一律拒绝授权）');
  const cMiss2 = hub.handle({ type: NA_DELIVERY_MESSAGES.commit, params: { toolUseId: 'tu-b1', taskId: T, ok: true } });
  assert.deepEqual({ ok: cMiss2.ok, committed: cMiss2.committed }, { ok: true, committed: 0 }, '丢弃后重复关联按未知关联幂等');

  // (b) taskId 与 staging 关联不符：现按 rec.taskId 提交（bug）→ 收紧后核对请求 taskId，不符丢弃
  hub.handle({ type: NA_DELIVERY_MESSAGES.stage, params: { taskId: T, batchId: 2, snapshotId: `${T}:2`, identity: { tabId: TAB.id }, entries } });
  stageByToolUse.set('tu-b2', { taskId: T, batchId: 2, entryIds: entries.map((e) => `${T}:2:2:${e.innerN}`), stagedTs: 1 });
  const cMis = hub.handle({ type: NA_DELIVERY_MESSAGES.commit, params: { toolUseId: 'tu-b2', taskId: 'task-other', ok: true } });
  assert.deepEqual({ ok: cMis.ok, committed: cMis.committed, discarded: cMis.discarded }, { ok: true, committed: 0, discarded: 1 }, 'taskId 与 staging 关联不符 → 丢弃不提交');
  const cAfter = hub.handle({ type: NA_DELIVERY_MESSAGES.commit, params: { toolUseId: 'tu-b2', taskId: T, ok: true } });
  assert.deepEqual({ ok: cAfter.ok, committed: cAfter.committed }, { ok: true, committed: 0 }, '不符关联已消费：再提交按未知关联幂等');

  // (c) 两笔都未提交 → 编号不可解析（旧审批不得借道新关联）
  const v = hub.handle({ type: NA_DELIVERY_MESSAGES.verify, params: { taskId: T, externalRef: 1, expectedIdentity: { tabId: TAB.id }, swGen: GEN_A } });
  assert.deepEqual({ ok: v.ok, code: v.code }, { ok: false, code: 'not-delivered' }, '未提交的 staging 编号不可解析');
});

// ---------- 四态交叉表逐行（桥链 caps 协商；真 page-act handler + 假 deps） ----------

test('四态交叉表① 新桥+新扩展：refContractV1 生效——快照反向请求带 na、回执映射换算文本行、staging 关联落账；点击 do 带 na 且回执 #外部号', async () => {
  // 能力位两端同拼写（K4 冻结面）
  assert.equal(helloCaps()[REF_CONTRACT_CAP], true, '扩展 hello caps 带 refContractV1');
  assert.equal(REF_CONTRACT_CAP, CAP_BRIDGE, '桥侧镜像同拼写');
  assert.equal(NA_DELIVERY_MESSAGES.stage, NA_MSG_BRIDGE.stage, '消息名镜像一致');

  const { deps, ops, recorded, permCount } = mkBridge({ refContract: true });
  const snapRes = await pageSnapshotHandler(deps, {});
  assert.ok(!snapRes.isError, '快照成功');
  // 快照反向请求：meta 不带 na（只读元数据）；full 带 na {taskId, toolUseId}
  const metaOp = ops.find((o) => o.op === PAGE_SNAPSHOT_OP && o.params.mode === 'meta');
  const fullOp = ops.find((o) => o.op === PAGE_SNAPSHOT_OP && o.params.mode === 'full');
  assert.ok(metaOp && fullOp, '快照走了 meta→full 两跳');
  assert.equal(metaOp.params.na, undefined, 'meta 不带 na');
  assert.deepEqual(fullOp.params.na, { taskId: 'b-lc-test', toolUseId: 'tu-lc-1' }, 'full 带 na（refContractV1 生效）');
  // staging 关联落账（tool_use_id → staging，供 SDK tool_result 后反向 op 提交）
  assert.equal(recorded.length, 1, 'deliveryRecord 记 1 条');
  assert.deepEqual(
    { id: recorded[0].id, taskId: recorded[0].rec.taskId, batchId: recorded[0].rec.batchId, swGen: recorded[0].rec.swGen },
    { id: 'tu-lc-1', taskId: 'b-lc-test', batchId: 1, swGen: GEN_B },
    '关联记录字段按 K4',
  );
  // 文本行用外部整数换算（na.entries external 5/6 ≠ 页内 n 1/2），页内 omx 序号不出现
  assert.ok(snapRes.content[0].text.includes('#5 <button> 按钮1'), `文本行用外部整数 #5；实际：${snapRes.content[0].text.split('\n')[1]}`);
  assert.ok(snapRes.content[0].text.includes('#6 <input> 输入2'));
  assert.ok(!snapRes.content[0].text.includes('omx-'), '页内 token 不出文本');
  assert.ok(snapRes.content[0].text.includes('编号在本任务内有效且不复用'), 'na 生效提示行');
  assert.equal(permCount(), 1, '审批照常恰一次');

  // 点击 do：na 参数随行；回执文本展示 #naExternal（页内 clicked 的 omx 序号不出）
  const clickRes = await pageClickHandler(deps, { ref: '#5' });
  assert.ok(!clickRes.isError, '点击成功');
  const clickDo = ops.find((o) => o.op === PAGE_CLICK_OP && o.params.mode === 'do');
  assert.deepEqual(clickDo.params.na, { taskId: 'b-lc-test', toolUseId: 'tu-lc-1', swGen: GEN_B }, 'do 带 na（含桥侧当前代次——do 前权威判定用它核换代）');
  assert.equal(clickDo.params.ref, 'omx-5', '桥侧归一 omx 序号照旧');
  assert.ok(clickRes.content[0].text.startsWith('已点击 #5'), `回执 #外部号；实际：${clickRes.content[0].text.slice(0, 40)}`);
});

test('四态交叉表②③ 旧协议降级（只读快照不受限，B06 后副作用点击双向拒绝）：快照反向请求不带 na、文本行用页内序号、审批照旧；扩展侧 naMode 门按 params.na 收口', async () => {
  // 行② 新桥+旧扩展：扩展 hello 没带 refContractV1 → 桥 caps.refContract 不成立 → naOn=false
  const row2 = mkBridge({ refContract: false });
  const r2 = await pageSnapshotHandler(row2.deps, {});
  const fullOp2 = row2.ops.find((o) => o.op === PAGE_SNAPSHOT_OP && o.params.mode === 'full');
  assert.equal(fullOp2.params.na, undefined, '② full 不带 na（降级 legacy）');
  assert.equal(row2.recorded.length, 0, '② 无 staging 关联（旧协议不建授权链）');
  assert.ok(r2.content[0].text.includes('#1 <button> 按钮1'), '② 文本行用页内序号（旧编号口径）');
  assert.ok(!r2.content[0].text.includes('编号在本任务内有效'), '② 无 na 提示行');
  assert.ok(r2.content[0].text.includes('引用这里的序号'), '② 旧协议用法提示');
  assert.equal(row2.permCount(), 1, '② 审批照常（只有快照那次——点击拒绝不弹卡）');
  // B06：缺身份契约不降 legacy——page_click 结构化拒绝（PRD §四 P0-3：缺任一必需身份
  // 能力即拒绝副作用执行，新旧组合同口径；只读快照不受限）
  const click2 = await pageClickHandler(row2.deps, { ref: '#1' });
  assert.ok(click2.isError, '② B06：点击结构化拒绝');
  assert.ok(click2.content[0].text.includes('cap-missing'), '② 拒绝码写进文案');
  assert.ok(!row2.ops.some((o) => o.op === PAGE_CLICK_OP), '② 零点击反向请求（不注入）');

  // 行③ 旧桥+新扩展：扩展 hello 带了 refContractV1（helloCaps 在场），但旧桥 parseCaps
  // 丢弃不认识的能力位 → 桥侧行为收敛到同一条 naOn=false 路径（不加法字段强求，按旧协议响应）
  assert.equal(helloCaps()[REF_CONTRACT_CAP], true, '③ 新扩展确实在请求该能力');
  const row3 = mkBridge({ refContract: false });
  await pageSnapshotHandler(row3.deps, {});
  const fullOp3 = row3.ops.find((o) => o.op === PAGE_SNAPSHOT_OP && o.params.mode === 'full');
  assert.equal(fullOp3.params.na, undefined, '③ 同一降级路径（旧桥不回能力位）');

  // 扩展侧（SW）do 身份门：na 缺失或缺任一身份字段 → cap-missing 结构化拒绝（B06 身份严格；
  // R2-06③ 收严为 taskId+toolUseId+swGen 全字段）。
  // 结构钉 SW 源的 naMode 判定形状（四象限浏览器行为面由 verify-error-contract 盖）
  const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
  // R2-06③：do 侧身份门从只查 taskId 收严为 taskId+toolUseId+swGen 全字段——缺任一即
  // 证据不足（cap-missing 拒绝），不降级不注入；R3-05：taskId 空串同按缺失算（关联槽口径）
  assert.ok(sw.includes("const naMode = !!(na && na.taskId != null && String(na.taskId) !== '' && na.toolUseId != null && String(na.toolUseId) !== '' && na.swGen != null && String(na.swGen) !== '')") , '扩展 do 身份门收严为全字段（taskId+toolUseId+swGen，R2-06③；R3-05 taskId 空串同拒）');
  assert.ok(sw.split('const naMode = !!(na && na.taskId != null').length - 1 === 2, '点击与输入两处 do 身份门同款收严');
  assert.equal(fullOp3.params.swGen, undefined, '③ 旧协议请求不带代次字段（不加法强求）');
});

test('四态交叉表④ 强制新契约（身份严格场景）的 cap-missing 拒绝码在两端冻结清单保留；连接绑定行与 S13 四类输入的注入断言归 verify-error-contract（D 包）', () => {
  assert.ok(NA_FAILURE_CODES.includes('cap-missing'), '扩展侧 NA_FAILURE_CODES 保留 cap-missing');
  assert.ok(DELIVERY_FAILURE_CODES.includes('cap-missing'), '扩展侧 DELIVERY_FAILURE_CODES 保留 cap-missing');
  assert.deepEqual(NA_CODES_BRIDGE, NA_FAILURE_CODES, '桥侧镜像同清单');
});

// ---------- 两注入入口 + SW 接线结构钉 ----------

test('两注入入口：LLM 直注入口 verify 消息带 {taskId, externalRef, expectedIdentity, swGen}；桥接入口 verifyForBridge(params.na) 解析换 token；SW 接线结构钉', async () => {
  const world = mkHub(GEN_A);
  const nav = mkNav();
  const staged = seedGuard(nav, [{ tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 1, token: 'omx-1' }]);
  // SW 侧镜像同一批（生产提交镜像同款：entryId/externalRef 沿用），两实例共享编号域
  deliverViaHub(world.hub, nav.taskId, [{
    entryId: [...staged.entries.values()][0].entryId, externalRef: 1, tabId: TAB.id,
    docGen: null, documentId: 'doc-A', snapGen: null, innerN: 1, token: 'omx-1',
  }]);

  // 入口① LLM 直接注入链（browser-tools click run → na.delivery.verify 消息到 SW 权威侧）
  const env = fakeChrome({ router: (m) => world.hub.handle(m) });
  const r = await withChrome(env, () => CLICK_TOOL.run({ ref: '#1' }, mkCtx(nav)));
  assert.ok(!r.isError, '① 点击放行');
  const v = env.msgs.find((m) => m.type === NA_DELIVERY_MESSAGES.verify);
  assert.ok(v, '① 执行前发了 verify 消息');
  assert.deepEqual(
    { type: v.type, taskId: v.params.taskId, externalRef: v.params.externalRef, expectedIdentity: v.params.expectedIdentity, swGen: v.params.swGen },
    { type: 'na.delivery.verify', taskId: nav.taskId, externalRef: 1, expectedIdentity: { tabId: TAB.id }, swGen: GEN_A },
    '① verify 消息字段按 K4 冻结请求形状（信封 {type, params}）',
  );

  // 入口② 桥接链（SW do 前权威判定 hub.verifyForBridge(params.na)）：同一编号换出同一页内 token。
  // R2-06③：na 必带全部身份字段（taskId+toolUseId+swGen），缺 toolUseId 走 cap-missing 拒绝
  const nv = world.hub.verifyForBridge({ na: { taskId: nav.taskId, toolUseId: 'tu-lc-1', swGen: GEN_A }, ref: '#1', tabId: TAB.id });
  assert.equal(nv.token, 'omx-1', '② 桥接入口解析同一元素（与入口① 同账同号）');
  assert.equal(nv.externalRef, 1);
  assert.throws(() => world.hub.verifyForBridge({ na: { taskId: nav.taskId, swGen: GEN_A }, ref: '#1', tabId: TAB.id }), (e) => e.code === 'cap-missing', '② 缺 toolUseId → 拒绝（fail-closed，R2-06③）');
  assert.equal(nv.token, 'omx-1', '② 桥接入口解析同一元素（与入口① 同账同号）');
  assert.equal(nv.externalRef, 1);

  // SW 接线结构钉：处理核纯模块 import、onMessage naHub.handle 分发、代次生成写 storage.session、
  // 桥链 do 权威判定入口、快照回执 na 带代次
  const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
  assert.ok(sw.includes("from '../llm/na-delivery.js'"), 'SW import na 处理核（同一模块=同一语义）');
  assert.ok(sw.includes('naHub.handle(msg)'), 'SW onMessage 经 naHub.handle 分发');
  assert.ok(/NA_SW_GEN = `sw-\$\{Date\.now\(\)\.toString\(36\)\}/.test(sw), 'SW 顶层生成新代次（实例每次启动新值）');
  assert.ok(sw.includes('chrome.storage.session.set({ omSwGen: NA_SW_GEN })'), '代次写 storage.session omSwGen');
  assert.ok(sw.includes('const naVerifyForBridge = (params) => naHub.verifyForBridge(params)'), '桥链 do 前权威判定入口在场');
  const calls = sw.split('\n').filter((l) => l.includes('await naVerifyForBridge(')).length;
  assert.equal(calls, 4, 'do 链 verify 调用点恰 4 处（page_click/page_type 各 facts+run）');
  assert.ok(sw.includes('swGen: NA_SW_GEN'), '快照回执 na 带当前代次（桥侧关联记录据此防旧代次提交）');
});
