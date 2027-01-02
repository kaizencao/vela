// r43 C 包 ref 交付契约 QA（验收 3+4，离线 node:test：不开浏览器、零依赖）。
// TRD §六冻结规格逐项：真实 runToolLoop 截断边界 / 截断劈切不授权 / 正文整数负例 /
// 桥交付失败丢弃 / SDK 关联验证结论 / 同批猜号负例 / token 对象身份正例+复制属性负例 /
// resolveDeliveredRef 多入口一致性（facts 与执行解析同一元素）/ 新快照旧编号拒绝。
// 手法：guard 侧 nav.delivery（createNavGuard 出厂自带）与 SW 权威侧 hub（createNaDeliveryHub
// + 独立 createDeliveryLedger）是两个真实实例，fake chrome.runtime.sendMessage 把 browser-tools
// 的 naStageMirror / naVerifyDelivered / tool-loop 的 naCommitMirror 全部接到真 hub.handle——
// 两实例共享编号域的端到端语义离线可测。scoping（如实）：本文件盖 ledger 级 + 扩展页 run 级；
// 页内核 identity 机械（WeakMap/token 成对、复制属性替换节点在注入层的拒绝）由
// test-type-text-unit 结构钉 + verify-page-act / verify-page-type 浏览器 e2e 盖。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BROWSER_TOOLS } from '../src/llm/browser-tools.js';
import { createNavGuard, createDeliveryLedger } from '../src/llm/nav-guard.js';
import { createNaDeliveryHub } from '../src/llm/na-delivery.js';
import { runToolLoop } from '../src/llm/tool-loop.js';
import { NA_DELIVERY_MESSAGES } from '../src/llm/nav-contracts.js';
import { RESULT_LIMIT } from '../src/llm/tool-loop.js';
import * as injected from '../src/content/injected.js';

const SNAP_TOOL = BROWSER_TOOLS.find((t) => t.name === 'snapshot_interactive');
const CLICK_TOOL = BROWSER_TOOLS.find((t) => t.name === 'click_element');
assert.ok(SNAP_TOOL && CLICK_TOOL, '工具表里有 snapshot_interactive / click_element');

const TAB = { id: 7, url: 'https://vela.test/list' };
const SW_GEN = 'sw-qa-1';
let tick = 0;
const mkNav = () => createNavGuard({ now: () => 1000 + tick++ });

// ---------- 基建：双实例 hub + fake chrome（runtime.sendMessage → 真 hub.handle） ----------

// SW 权威侧：独立账本 + 独立 hub（与 guard 侧 nav.delivery 平行的另一实例——生产里分属
// service worker 与扩展页两个世界，这里同样不共享对象，只靠 stage/commit 镜像共享编号域）
const mkHub = () => {
  const ledger = createDeliveryLedger();
  const stageByToolUse = new Map();
  const hub = createNaDeliveryHub({ ledger, gen: SW_GEN, stageByToolUse });
  return { ledger, stageByToolUse, hub };
};

// fake chrome：scripting.executeScript 按 injected 函数分发（各自结果队列，超出复用最后一个；
// 队列空了还注入 = 意外注入，直接抛错让测试红）；runtime.sendMessage 原样转发给 hub.handle
// （K4 信封 {type, params} 由发送侧保证）并记录 verify 请求（K4 执行前权威复核的可观测面）
function fakeChrome(sw, { snapResults = [], clickResults = [], facts = null } = {}) {
  const calls = { snap: [], click: [], probe: [], facts: [], verifyMsgs: [], mirror: [] };
  const pop = (arr) => (arr.length > 1 ? arr.shift() : arr[0]);
  const chrome = {
    runtime: {
      sendMessage: async (msg) => {
        if (msg?.type === NA_DELIVERY_MESSAGES.verify) calls.verifyMsgs.push(msg);
        if (msg?.type === NA_DELIVERY_MESSAGES.stage) calls.mirror.push(msg);
        // 发送侧（browser-tools naMessage / tool-loop naCommitMirror）已按 K4 信封发 { type, params }，
        // 这里原样转发给 hub.handle——不再在假边界包装（包装会盖住信封形状的接线 bug）
        return sw.hub.handle(msg);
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
          calls.snap.push(o);
          return [{ result: pop(snapResults), documentId: pop(snapResults)?.__docId ?? 'doc-A' }];
        }
        if (o.func === injected.clickByRef) { calls.click.push(o); return [{ result: pop(clickResults) }]; }
        if (o.func === injected.overlayProbe) { calls.probe.push(o); return [{ result: { maskCount: 0 } }]; }
        if (o.func === injected.pageFacts) { calls.facts.push(o); return [{ result: facts }]; }
        throw new Error(`unexpected inject fn: ${o.func && o.func.name}`);
      },
    },
  };
  return { chrome, calls };
}

async function withChrome(env, fn) {
  const saved = globalThis.chrome;
  globalThis.chrome = env.chrome;
  try { return await fn(env); } finally {
    if (saved === undefined) delete globalThis.chrome; else globalThis.chrome = saved;
  }
}

const mkCtx = (nav) => ({ state: { navGuard: nav }, target: { tabId: TAB.id }, decision: { action: 'run' } });

// 真实工具循环脚本驱动：steps 逐轮发工具调用，走完 → callModel 返回空（end 收尾）
const drive = async (nav, steps) => {
  let i = 0;
  return runToolLoop({
    messages: [{ role: 'user', content: 'r43 ref-contract qa' }],
    tools: [SNAP_TOOL, CLICK_TOOL],
    gate: async () => ({ action: 'run' }),
    approve: async () => true,
    callModel: async () => {
      if (i >= steps.length) return {};
      const s = steps[i++];
      return { toolCalls: [{ id: `c${i - 1}`, name: s.name, arguments: s.args ?? {} }] };
    },
    state: { navGuard: nav },
    maxSteps: 10,
  });
};

// 快照注水页（n 从 1 起）：textLen 控制单行长度（截断边界用；偶行 text、奇行 aria 都拉长）
const mkItems = (count, textLen = 0) => Array.from({ length: count }, (_, i) => ({
  n: i + 1,
  tag: i % 2 ? 'input' : 'button',
  ...(i % 2 ? { aria: textLen ? '输'.repeat(textLen) : `输入${i + 1}` } : { text: textLen ? '提'.repeat(textLen) : `按钮${i + 1}` }),
  path: `//${i % 2 ? 'input' : 'button'}[${i + 1}]`,
}));
const snapResult = (items, docId = 'doc-A') => ({
  url: TAB.url, title: '列表页', total: items.length, truncated: false,
  items, tokens: Object.fromEntries(items.map((it) => [`omx-${it.n}`, `t-${it.n}`])), __docId: docId,
});

// 直种一份已交付账（跳过快照 run；条目按给定形状，markBatchSent + commitPending 全提交）。
// 带 sw 时把同一批镜像进 SW 权威侧（生产提交镜像同款：预分配 entryId/externalRef 沿用）——
// 执行前 verify 以 SW 为权威，只种 guard 侧的话 verify 会如实拒绝
const seedDelivered = (nav, sw, entries, identityTabId = TAB.id) => {
  const b = nav.delivery.assignBatch(nav.taskId);
  const s = nav.delivery.assignSnapshotId(nav.taskId);
  const staged = nav.delivery.stageSnapshot(nav.taskId, b, s, { tabId: identityTabId, url: TAB.url }, entries);
  nav.delivery.markBatchSent(nav.taskId, b, [...staged.entries.keys()]);
  nav.delivery.commitPending(nav.taskId);
  if (sw) {
    const mirror = [...staged.entries.values()].map((e) => ({
      entryId: e.entryId, externalRef: e.externalRef, tabId: e.tabId, docGen: e.docGen,
      documentId: e.documentId, snapGen: e.snapGen, innerN: e.innerN, token: e.token,
    }));
    const st = sw.hub.handle({ type: NA_DELIVERY_MESSAGES.stage, params: { taskId: nav.taskId, batchId: b, snapshotId: s, identity: { tabId: identityTabId }, entries: mirror } });
    assert.ok(st.ok !== false, 'SW 侧镜像 stage 成功');
    const cm = sw.hub.handle({ type: NA_DELIVERY_MESSAGES.commit, params: { taskId: nav.taskId, batchId: b, deliveredEntryIds: mirror.map((e) => e.entryId) } });
    assert.ok(cm.ok !== false && cm.committed === mirror.length, 'SW 侧镜像提交全条目');
  }
};

// ---------- 验收 3+4：主链正例（编号域贯通三实例一致） ----------

test('主链正例（真实 runToolLoop）：快照文本 #外部号、SW 权威镜像落真 hub、提交镜像进交付集、点击换 token 注入、执行前 verify 到权威侧', async () => {
  const sw = mkHub();
  const nav = mkNav();
  const env = fakeChrome(sw, { snapResults: [snapResult(mkItems(2))], clickResults: [{ ok: true, clicked: 'omx-1', url: TAB.url }] });
  const r = await withChrome(env, () => drive(nav, [
    { name: 'snapshot_interactive' },
    { name: 'click_element', args: { ref: '#1' } },
  ]));
  assert.equal(r.stopReason, 'end');
  const snapText = r.messages.find((m) => m.role === 'tool' && m.name === 'snapshot_interactive')?.content ?? '';
  assert.ok(snapText.includes('#1 <button> 按钮1 | //button[1]'), '快照文本行用任务内外部整数编号');
  assert.ok(snapText.includes('#2 <input> 输入2 | //input[2]'), '第二条同域连续（#2）');
  assert.ok(snapText.includes('（编号在本任务内有效且永不复用'), 'na 提示行在场');
  assert.ok(!snapText.includes('编号登记服务暂不可用'), '镜像确认成功不出现降级警告');

  // 双实例同一编号域：guard 侧 staged + SW 权威侧镜像（stage 消息经真 hub.handle）
  assert.equal(nav.delivery.taskEntryCount(nav.taskId), 2, 'guard 侧候选集 2 条');
  assert.equal(sw.ledger.taskEntryCount(nav.taskId), 2, 'SW 权威侧镜像同 2 条（stage 镜像贯通）');
  assert.equal(nav.swGen, SW_GEN, 'hello 就绪握手捕获 SW 代次');
  assert.ok(env.calls.mirror.length >= 1, 'stage 镜像消息真实发出');

  // 提交时点镜像：click 轮 callModel 返回后 commitPending + naCommitMirror → SW 交付集落定
  assert.equal(sw.ledger.deliveredCount(nav.taskId), 2, '提交镜像：SW 侧 2 条进交付集');
  assert.equal(sw.ledger.stagingCount(nav.taskId), 0, 'SW 侧 staging 消费完毕');
  assert.equal(nav.delivery.deliveredCount(nav.taskId), 2, 'guard 侧同批提交');

  // 执行前权威复核：verify 消息（K4 信封 {type, params}）带任务 id / 外部整数 / tabId 身份 / swGen
  assert.ok(env.calls.verifyMsgs.length >= 1, '点击执行前发了 na.delivery.verify');
  const v = env.calls.verifyMsgs.at(-1).params;
  assert.equal(v.taskId, nav.taskId);
  assert.equal(v.externalRef, 1);
  assert.deepEqual(v.expectedIdentity, { tabId: TAB.id });
  assert.equal(v.swGen, SW_GEN);

  // 页面只见过页内 token（omx-<innerN>），模型只见外部整数（#1）——回显用引用编号
  assert.equal(env.calls.click.length, 1, '点击注入恰一次');
  assert.equal(env.calls.click[0].args[0], 'omx-1', '注入 ref 是真实页内 token（外部整数不出现在页面）');
  const clickText = r.messages.find((m) => m.role === 'tool' && m.name === 'click_element')?.content ?? '';
  assert.ok(clickText.startsWith('已点击 #1'), '成功备注回显模型引用的外部编号，不回显页内 token');
});

// ---------- TRD：RESULT_LIMIT 截断边界 / 截断劈切不授权 / 隐藏编号与同批猜号负例 ----------

test('截断边界：劈切行不进 markBatchSent → 不进交付集；隐藏编号与批外猜号引用零注入、结构化拒绝', async () => {
  const sw = mkHub();
  const nav = mkNav();
  // 40 行 × 900 字符正文 ≈ 3.7 万字符 > RESULT_LIMIT：预截到整行边界
  const items = mkItems(40, 900);
  assert.ok(40 * 920 > RESULT_LIMIT, '注水页确实超限');
  const env = fakeChrome(sw, { snapResults: [snapResult(items)] });
  const body = await withChrome(env, () => SNAP_TOOL.run({}, mkCtx(nav)));
  const m = body.match(/只完整列出上方 (\d+) 行；其余元素没有编号也不可引用/);
  assert.ok(m, '整行预截说明在场（不是裸 slice 劈半行）');
  const keep = Number(m[1]);
  assert.ok(keep > 0 && keep < 40, `截在行边界（保留 ${keep}/40）`);
  assert.ok(!body.includes(`#${keep + 1} <`), '边界外第一条的编号不在正文（隐藏编号不授权）');

  // 劈切不授权：只提交模型见过的行。markBatchSent 截断分支只记 shown 行 → commitPending 只提交这些
  const cp = nav.delivery.commitPending(nav.taskId);
  assert.equal(cp.committed, keep, `交付集只收显示行（${cp.committed} = ${keep}）`);
  assert.equal(nav.delivery.deliveredCount(nav.taskId), keep);

  // 隐藏编号引用（#26：staged 过但从未发给模型）→ 结构化拒绝、零注入
  const env2 = fakeChrome(sw, {});
  const refuse = await withChrome(env2, () => CLICK_TOOL.run({ ref: `#${keep + 1}` }, mkCtx(nav)));
  assert.equal(refuse.isError, true);
  assert.ok(refuse.text.includes('编号无效'), '结构化拒绝文案');
  assert.ok(refuse.text.includes('请先对目标标签页 snapshot_interactive，再引用其返回的最新编号'), '指路重快照（NA_RE_SNAP）');
  assert.equal(env2.calls.click.length, 0, '隐藏编号引用零注入');

  // 同批猜号负例：从未 stage 过的号，同路拒绝（猜号无路可走）
  const env3 = fakeChrome(sw, {});
  const guess = await withChrome(env3, () => CLICK_TOOL.run({ ref: '#999999' }, mkCtx(nav)));
  assert.equal(guess.isError, true);
  assert.ok(guess.text.includes('编号无效') && guess.text.includes('编号不在当前页面或未交付'));
  assert.equal(env3.calls.click.length, 0, '猜号零注入');
});

// ---------- TRD：正文整数负例 + 旧世界回落 ----------

test('正文整数负例：na 激活时非正整数 / 未交付整数引用全部结构化拒绝零注入；账本在场零条目也是契约任务（B05 收严）；旧世界（没接守卫）格式错误照旧 throw', async () => {
  const sw = mkHub();
  const nav = mkNav();
  seedDelivered(nav, sw, [{ tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 3, token: 'omx-3' }]);

  for (const bad of ['#abc', 'abc', '0', '-3', '']) {
    const env = fakeChrome(sw, {});
    const r = await withChrome(env, () => CLICK_TOOL.run({ ref: bad }, mkCtx(nav)));
    assert.equal(r.isError, true, `正文整数负例 ${JSON.stringify(bad)} 被拒`);
    assert.ok(r.text.includes('编号要用 snapshot_interactive 返回的序号数字'), `${JSON.stringify(bad)}：文案钉「要用快照返回的序号数字」`);
    assert.equal(env.calls.click.length, 0, `${JSON.stringify(bad)}：零注入`);
  }
  const envX = fakeChrome(sw, {});
  const rX = await withChrome(envX, () => CLICK_TOOL.run({ ref: '#999999' }, mkCtx(nav)));
  assert.ok(rX.text.includes('编号无效') && rX.text.includes('请先对目标标签页 snapshot_interactive'), '已交付域外的正整数按 NA_RE_SNAP 拒');
  assert.equal(envX.calls.click.length, 0);

  // r43 修复 B05：na 激活只看「守卫带交付账本」——账本在场但零条目（任务从未 na 快照过 /
  // 收尾清空）也是契约任务，格式错误按 na 结构化拒绝，不再回落 legacy DOM 查找（那条路就是
  // B05 复现的绕过路径）。真·旧世界 = 没接守卫（navGuard 缺位），格式错误仍按旧文案 throw
  //（r42 旧世界权威口径不被 na 抢）
  const navEmpty = mkNav(); // 账本在场、零条目
  const envE = fakeChrome(sw, {});
  const rE = await withChrome(envE, () => CLICK_TOOL.run({ ref: '#abc' }, mkCtx(navEmpty)));
  assert.equal(rE.isError, true, '契约任务（账本在场零条目）格式错误结构化拒绝');
  assert.ok(rE.text.includes('编号要用 snapshot_interactive 返回的序号数字'), 'na 文案接管（不回落旧 throw）');
  assert.equal(envE.calls.click.length, 0, '零注入');
  const envOld = fakeChrome(sw, {});
  await assert.rejects(
    () => withChrome(envOld, () => CLICK_TOOL.run({ ref: '#abc' }, mkCtx(null))),
    /ref 要用 snapshot_interactive 返回的序号/,
    '旧世界（没接守卫）格式错误照旧 throw',
  );
  assert.equal(envOld.calls.click.length, 0);
});

// ---------- TRD：新快照旧编号拒绝 + 审批等待期间导航 ----------

test('新快照旧编号拒绝：同 tab 重新快照先失效旧交付（双侧）→ 外部号续排不复用；审批等待期间导航同路拒绝', async () => {
  const sw = mkHub();
  const nav = mkNav();
  // r43 E：首轮点击给结构化明确回执（executionHold 按回执解除）——本 QA 测 ref 契约，
  // 不给回执会留 unknown hold 记录，第三轮同目标（同指纹按钮）点击会被 hold 拒绝
  const env1 = fakeChrome(sw, { snapResults: [snapResult(mkItems(2), 'doc-A')], clickResults: [{ ok: true, clicked: 'omx-1', url: TAB.url }] });
  await withChrome(env1, () => drive(nav, [
    { name: 'snapshot_interactive' },
    { name: 'click_element', args: { ref: '#1' } },
  ]));
  assert.equal(sw.ledger.deliveredCount(nav.taskId), 2, '前置：第一轮已交付 2 条');

  // 页面重渲染（同 tab 跨文档，documentId 漂移）：重新快照 → 先失效本 tab 旧交付（本地 + SW 镜像）
  const env2 = fakeChrome(sw, { snapResults: [snapResult(mkItems(2), 'doc-B')] });
  const body = await withChrome(env2, () => SNAP_TOOL.run({}, mkCtx(nav)));
  assert.ok(body.includes('#3 <button> 按钮1'), '外部编号续排：新快照从 #3 起（1/2 作废永不复用）');
  assert.ok(!body.includes('#1 <button>'), '旧编号不再出现在正文');
  assert.equal(sw.ledger.resolveDeliveredRef(nav.taskId, 1, null).ok, false, 'SW 权威侧旧 #1 已失效（invalidate 镜像贯通）');
  // 新批尚未提交（commitPending 在下一轮提交时点）：#3 在两侧都还在 staging，引用会拒——
  // 先按提交时点驱动一轮循环把新批提交，再引用
  const env3 = fakeChrome(sw, { clickResults: [{ ok: true, clicked: 'omx-1', url: TAB.url }] });
  const r3 = await withChrome(env3, () => drive(nav, [{ name: 'click_element', args: { ref: '#3' } }]));
  assert.equal(r3.stopReason, 'end');
  const click3 = r3.messages.find((m) => m.role === 'tool' && m.name === 'click_element')?.content ?? '';
  assert.ok(click3.startsWith('已点击 #3'), `新编号引用成功（旧号已死，新号可用）；实际：${click3.slice(0, 140)}`);
  assert.equal(env3.calls.click[0].args[0], 'omx-1', '同页位置 innerN=1 → 页内 token 同形，注入照常换出');
  assert.equal(sw.ledger.deliveredCount(nav.taskId), 2, 'SW 侧新批 2 条（3/4）提交进交付集');

  // 旧编号 #1 在新批提交后仍然拒绝（作废不复用不复活）
  const env4 = fakeChrome(sw, {});
  const stale = await withChrome(env4, () => CLICK_TOOL.run({ ref: '#1' }, mkCtx(nav)));
  assert.equal(stale.isError, true);
  assert.ok(stale.text.includes('编号无效'));
  assert.equal(env4.calls.click.length, 0, '旧编号零注入');

  // 审批等待期间导航（生产里由重快照/换代触发失效；这里在 gate 内直接失效两侧后放行）：
  // 执行时 na 解析失败 → 结构化拒绝、零注入——审批卡上看到的授权不跨页面状态生效
  const sw2 = mkHub();
  const nav2 = mkNav();
  seedDelivered(nav2, sw2, [{ tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 1, token: 'omx-1' }]);
  // 另一标签页的存活条目：tab-scope 失效只清本 tab，任务账本仍有条目 → na 保持激活，
  // 失效编号按 na 结构化拒绝收口（而不是回落旧世界文案）——生产里任务常跨多页有账
  seedDelivered(nav2, sw2, [{ tabId: 9, docGen: null, documentId: 'doc-X', snapGen: null, innerN: 1, token: 'omx-9' }], 9);
  const envA = fakeChrome(sw2, {});
  let i = 0;
  const rA = await withChrome(envA, () => runToolLoop({
    messages: [{ role: 'user', content: 'qa' }],
    tools: [CLICK_TOOL],
    gate: async () => {
      // 审批等待期间页面导航 → 重快照失效本 tab 交付（本地 + SW 权威镜像）
      nav2.delivery.invalidateDelivery(nav2.taskId, 'tab', { tabId: TAB.id });
      await sw2.hub.handle({ type: NA_DELIVERY_MESSAGES.invalidate, params: { taskId: nav2.taskId, scope: 'tab', generation: { tabId: TAB.id } } });
      return { action: 'run' };
    },
    approve: async () => true,
    callModel: async () => (i++ === 0 ? { toolCalls: [{ id: 'c0', name: 'click_element', arguments: { ref: '#1' } }] } : {}),
    state: { navGuard: nav2 },
    maxSteps: 6,
  }));
  const clickA = rA.messages.find((m) => m.role === 'tool' && m.name === 'click_element')?.content ?? '';
  assert.ok(clickA.includes('编号无效'), `审批放行后编号已失效 → 结构化拒绝；实际：${clickA.slice(0, 140)}`);
  assert.equal(envA.calls.click.length, 0, '失效后零注入（授权不跨页面状态）');
});

// ---------- TRD：桥交付失败丢弃 + SDK 关联验证结论 + verifyForBridge ----------

test('桥链交付：SDK tool_result 失败 → staging 丢弃（证据不足拒绝授权）；成功 → 全条目提交；未知关联幂等 committed:0；verifyForBridge 多形状', () => {
  const { ledger, stageByToolUse, hub } = mkHub();
  const T = 'task-bridge';
  const stageViaHub = (batchId, snapshotId, toolUseId) => {
    const entries = [
      { entryId: `e-${batchId}-1`, tabId: 5, docGen: null, documentId: null, snapGen: null, innerN: 1, token: 'omx-1' },
      { entryId: `e-${batchId}-2`, tabId: 5, docGen: null, documentId: null, snapGen: null, innerN: 2, token: 'omx-2' },
    ];
    const st = hub.handle({ type: NA_DELIVERY_MESSAGES.stage, params: { taskId: T, batchId, snapshotId, identity: { tabId: 5 }, entries } });
    assert.equal(st.ok, true, `stage ${batchId} 成功`);
    stageByToolUse.set(String(toolUseId), { taskId: T, batchId, snapshotId, entryIds: entries.map((e) => e.entryId), stagedTs: 1 });
  };

  // (1) SDK tool_result 失败（is_error=true）→ 桥侧反向 op commit(ok:false) → staging 整批丢弃
  //（请求形状与生产发送方一致——taskId + ok 都带，B07② 起显式核对）
  stageViaHub(1, `${T}:0`, 'tu-1');
  const c1 = hub.handle({ type: NA_DELIVERY_MESSAGES.commit, params: { toolUseId: 'tu-1', taskId: T, ok: false } });
  assert.deepEqual({ ok: c1.ok, committed: c1.committed, discarded: c1.discarded }, { ok: true, committed: 0, discarded: 2 }, '交付失败 → 丢弃整批');
  assert.equal(ledger.resolveDeliveredRef(T, 1, null).ok, false, '丢弃后编号不可解析（证据不足一律拒绝授权）');
  assert.equal(ledger.stagingCount(T), 0, 'staging 消费完毕');

  // (2) SDK tool_result 成功 → 关联提交全条目；关联记录消费（重复提交 = 未知关联幂等 committed:0）
  stageViaHub(2, `${T}:1`, 'tu-2');
  const c2 = hub.handle({ type: NA_DELIVERY_MESSAGES.commit, params: { toolUseId: 'tu-2', taskId: T, ok: true } });
  assert.deepEqual({ committed: c2.committed, rejected: c2.rejected }, { committed: 2, rejected: [] }, '交付成功 → 全条目提交（ok 字段按成功约定不带，失败才带 ok:false）');
  assert.notEqual(c2.ok, false, '成功响应不带失败标记');
  const hit = ledger.resolveDeliveredRef(T, 3, null);
  assert.notEqual(hit.ok, false, '提交后新批首号（跨批连续：第二批自 3 起）可解析');
  assert.equal(hit.token, 'omx-1', '解析记录带回真实页内 token');
  assert.equal(hit.tabId, 5);
  const again = hub.handle({ type: NA_DELIVERY_MESSAGES.commit, params: { toolUseId: 'tu-2', taskId: T, ok: true } });
  assert.deepEqual({ ok: again.ok, committed: again.committed }, { ok: true, committed: 0 }, '重复关联按未知关联幂等收口');

  // (3) verifyForBridge（桥链 do 前权威判定）：前缀归一 / 代次不符 / 身份不符 / 未交付 /
  // toolUseId 缺失（R2-06③：na 必带全部身份字段——交付链关联证据缺失按 cap-missing 拒绝）
  const okV = hub.verifyForBridge({ na: { taskId: T, toolUseId: 'tu-2', swGen: c2.swGen }, ref: '#3', tabId: 5 });
  assert.equal(okV.token, 'omx-1', '外部整数解析出页内 token（桥链注入用它）');
  assert.equal(hub.verifyForBridge({ na: { taskId: T, toolUseId: 'tu-2', swGen: c2.swGen }, ref: 'omx-3', tabId: 5 }).externalRef, 3, 'omx- 前缀归一');
  assert.throws(() => hub.verifyForBridge({ na: { taskId: T, toolUseId: 'tu-2', swGen: c2.swGen }, ref: '#3', tabId: 9 }), (e) => e.code === 'stale-generation' && e.reason === 'tab-changed', 'tabId 不符 → 结构化拒绝');
  assert.throws(() => hub.verifyForBridge({ na: { taskId: T, toolUseId: 'tu-2', swGen: c2.swGen }, ref: '#404', tabId: 5 }), (e) => e.code === 'not-delivered' && e.reason === 'ref-unknown', '未交付编号 → 拒绝');
  assert.throws(() => hub.verifyForBridge({ na: { taskId: T, toolUseId: 'tu-2', swGen: 'sw-old' }, ref: '#1', tabId: 5 }), (e) => e.code === 'stale-generation' && e.reason === 'sw-generation', 'SW 换代 → 旧代次请求拒绝');
  // B07③：缺 swGen 的桥链请求一律拒绝（SW 重建后外部编号重新分配，旧请求不得解析到新代次编号）——
  // 不带 swGen 就无法证明请求出自本代快照链，宁可拒绝
  assert.throws(() => hub.verifyForBridge({ na: { taskId: T, toolUseId: 'tu-2' }, ref: '#3', tabId: 5 }), (e) => e.code === 'stale-generation' && e.reason === 'sw-generation', '缺 swGen → 拒绝（fail-closed）');
  assert.throws(() => hub.verifyForBridge({ na: { taskId: T, toolUseId: 'tu-2', swGen: '' }, ref: '#3', tabId: 5 }), (e) => e.code === 'stale-generation' && e.reason === 'sw-generation', 'swGen 空串 → 拒绝（fail-closed）');
  // R2-06③：缺 toolUseId 的桥链请求一律拒绝——SW 侧无法证明这次 do 出自哪个 tool_use 的
  // 交付链，缺失即证据不足（与 swGen 同一口径的 fail-closed，码走 cap-missing 身份行）
  assert.throws(() => hub.verifyForBridge({ na: { taskId: T, swGen: c2.swGen }, ref: '#3', tabId: 5 }), (e) => e.code === 'cap-missing', '缺 toolUseId → 拒绝（fail-closed）');
  assert.throws(() => hub.verifyForBridge({ na: { taskId: T, toolUseId: '', swGen: c2.swGen }, ref: '#3', tabId: 5 }), (e) => e.code === 'cap-missing', 'toolUseId 空串 → 拒绝（fail-closed）');
});

// ---------- TRD：resolveDeliveredRef 多入口一致性（facts 与执行解析同一元素） ----------

test('多入口一致性：clickFacts 与 click run 解析同一元素（注入同一 token）；probeError 早退零注入', async () => {
  const sw = mkHub();
  const nav = mkNav();
  seedDelivered(nav, sw, [
    { tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 1, token: 'omx-1' },
    { tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 4, token: 'omx-4' },
  ]);
  const pageFactsRow = { top: true, url: TAB.url, signals: { password: false, otpInputs: 0, oneCharInputs: 0, cardNumber: false }, target: { kind: 'element', ok: true, text: '按钮1' } };

  // facts 入口（审批卡反查）：na 模式下注入的是换算后的页内 token
  const envF = fakeChrome(sw, { facts: pageFactsRow });
  const f = await withChrome(envF, () => CLICK_TOOL.facts({ ref: '#1' }, { nav, target: { tabId: TAB.id } }));
  assert.equal(f.ok, true, 'facts 读到了页面');
  assert.equal(envF.calls.facts[0].args[0].ref, 'omx-1', 'facts 注入 ref = 页内 token（不是模型引用的 #1）');

  // run 入口（执行）：同一编号换出同一 token——两入口解析同一元素
  const envR = fakeChrome(sw, { clickResults: [{ ok: true, clicked: 'omx-1', url: TAB.url }] });
  await withChrome(envR, () => CLICK_TOOL.run({ ref: '#1' }, mkCtx(nav)));
  assert.equal(envR.calls.click[0].args[0], 'omx-1', 'run 注入 ref = 同一页内 token');
  assert.equal(envR.calls.click[0].args[0], envF.calls.facts[0].args[0].ref, 'facts 与执行解析同一元素（多入口一致性）');

  // 未交付编号：facts 早退 probeError=refStale，零注入（审批卡按「已过期」说明，不再反查）
  const envS = fakeChrome(sw, { facts: pageFactsRow });
  const fS = await withChrome(envS, () => CLICK_TOOL.facts({ ref: '#999999' }, { nav, target: { tabId: TAB.id } }));
  assert.equal(fS.probeError, 'refStale');
  assert.equal(envS.calls.facts.length, 0, 'probeError 早退零注入');

  // 跨页编号：条目在别的标签页 → refForeignTab，零注入
  const nav2 = mkNav();
  seedDelivered(nav2, null, [{ tabId: 9, docGen: null, documentId: 'doc-X', snapGen: null, innerN: 1, token: 'omx-1' }], 9);
  const envT = fakeChrome(sw, { facts: pageFactsRow });
  const fT = await withChrome(envT, () => CLICK_TOOL.facts({ ref: '#1' }, { nav: nav2, target: { tabId: TAB.id } }));
  assert.equal(fT.probeError, 'refForeignTab');
  assert.equal(envT.calls.facts.length, 0, '跨页编号零注入');
});

// ---------- TRD：token 对象身份正例 + 复制属性负例（ledger 级 expectedIdentity.token） ----------

test('token 身份：expectedIdentity.token 匹配放行；复制属性替换节点（DOM 属性全同、元素对象已换 → token 不等）拒绝', () => {
  const nav = mkNav();
  // 唯一条目 innerN=2 / token omx-2：任务内外部整数自分配为 1（external ≠ innerN 是常态）
  seedDelivered(nav, null, [{ tabId: TAB.id, docGen: null, documentId: 'doc-A', snapGen: null, innerN: 2, token: 'omx-2' }]);
  // 正例：token 成对（快照发的 token 与页内登记的同一对象在快照时核对过）→ 解析放行
  const hit = nav.delivery.resolveDeliveredRef(nav.taskId, 1, { tabId: TAB.id, token: 'omx-2' });
  assert.notEqual(hit.ok, false, 'token 匹配 → 解析放行（成功响应按约定不带 ok 字段）');
  assert.equal(hit.token, 'omx-2');
  // 复制属性负例：页面重渲染把节点整体替换、DOM 属性全同（新节点带着同样的 data-om-ref 文本）
  //——页内核 WeakMap 对象身份主判会在注入层拒绝（test-type-text-unit 结构钉）；账本层同型：
  // expectedIdentity.token 与登记 token 不等 → elem-replaced，不注入
  const rej = nav.delivery.resolveDeliveredRef(nav.taskId, 1, { tabId: TAB.id, token: 'omx-cloned' });
  assert.equal(rej.ok, false);
  assert.equal(rej.code, 'stale-generation');
  assert.equal(rej.reason, 'elem-replaced');
  assert.ok(rej.message.includes('目标元素已被页面替换'), '拒绝文案点名元素被替换');
});

// ---------- r43 B04：clickByRef 五参硬化（真实元素身份复核在派发之前）+ 交付项真 token ----------

// 假 DOM 最小集：clickByRef 在隔离世界按裸标识符 document/window/location/MouseEvent 解析，
// Node 里全落到 globalThis。两个元素：ref=omx-1 的原始按钮（快照时见过、__omState.elems 已登记）
// 与它的 cloneNode 替身（DOM 属性逐字复制——复制属性攻击的真实形状，B04 审查点名此前测试
// 人为传 omx-cloned 不算数）。isConnected 按在册节点表算，改表即模拟 SPA 摘旧挂新
test('B04 clickByRef 五参硬化：复制属性克隆节点 hardened 注入按 identity-changed 拒绝且零事件派发；双胞胎并存 ref-stale；成对一致放行；sensitiveHardReject 独立布尔生效；legacy 两参行为不变', () => {
  const saved = {
    document: globalThis.document, window: globalThis.window, location: globalThis.location,
    MouseEvent: globalThis.MouseEvent, PointerEvent: globalThis.PointerEvent, __omState: globalThis.__omState,
  };
  const events = [];
  const nodes = [];
  const mkEl = (tagName, attrs, extra = {}) => {
    const el = {
      tagName,
      isConnected: false,
      getAttribute: (n) => (n in attrs ? attrs[n] : null),
      hasAttribute: (n) => n in attrs,
      contains: () => false,
      scrollIntoView() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
      focus() {},
      dispatchEvent(ev) { events.push(`${ev.type}@${attrs['data-om-ref']}`); },
      innerText: attrs['data-om-label'] || '',
      value: '',
      ...extra,
    };
    Object.defineProperty(el, 'isConnected', { get: () => nodes.includes(el) });
    return el;
  };
  const buttonAttrs = { 'data-om-ref': 'omx-1', 'data-om-label': '按钮1' };
  const orig = mkEl('BUTTON', buttonAttrs);
  const clone = mkEl('BUTTON', { ...buttonAttrs }); // cloneNode 复制属性：DOM 查询结果逐字全同
  const pwdAttrs = { 'data-om-ref': 'omx-2', type: 'password', name: 'pwd', value: 'secret123' };
  const pwd = mkEl('INPUT', pwdAttrs, { type: 'password' });
  const doc = {
    querySelector: (sel) => doc.querySelectorAll(sel)[0] ?? null,
    querySelectorAll: (sel) => {
      const m = sel.match(/^\[data-om-ref="(.*)"\]$/);
      return m ? nodes.filter((n) => n.getAttribute('data-om-ref') === m[1]) : [];
    },
    addEventListener() {}, removeEventListener() {}, getElementById: () => null,
  };
  try {
    globalThis.document = doc;
    globalThis.window = { PointerEvent: undefined };
    globalThis.location = { href: `${TAB.url}#x` };
    globalThis.MouseEvent = class MouseEvent { constructor(type, opts) { this.type = type; Object.assign(this, opts); } };
    globalThis.PointerEvent = undefined;
    globalThis.__omState = { elems: new WeakMap() };
    globalThis.__omState.elems.set(orig, { token: 'tok-snap-1', ref: 'omx-1' });
    globalThis.__omState.elems.set(pwd, { token: 'tok-snap-2', ref: 'omx-2' });

    // ① 正例：对象成对一致（快照发出去的 token 与页内登记同一对象）→ 放行，五个鼠标事件派到原对象
    nodes.length = 0; nodes.push(orig);
    const n0 = events.length;
    const okHit = injected.clickByRef('omx-1', false, { token: 'tok-snap-1', ref: 'omx-1' }, true, false);
    assert.equal(okHit.ok, true, '成对一致 → 放行');
    assert.equal(events.length - n0, 5, '五个鼠标事件（pointerdown/mousedown/pointerup/mouseup/click）');
    assert.ok(events.slice(n0).every((t) => t.endsWith('@omx-1')), '事件都派在目标上');
    assert.equal(okHit.clicked, '按钮1');

    // ② 错 token（对象在册但 token 不成对——另一快照的 token）→ identity-changed，零事件
    const n1 = events.length;
    const badTok = injected.clickByRef('omx-1', false, { token: 'tok-snap-9', ref: 'omx-1' }, true, false);
    assert.equal(badTok.ok, false, 'token 不成对 → 拒绝');
    assert.equal(badTok.error, 'identity-changed');
    assert.equal(events.length - n1, 0, '拒绝在任何鼠标事件派发之前');

    // ③ 双胞胎并存（重打编号撞车 / 克隆已挂未摘旧）→ ref-stale（唯一命中失败），零事件
    nodes.push(clone);
    const n2 = events.length;
    const twins = injected.clickByRef('omx-1', false, { token: 'tok-snap-1', ref: 'omx-1' }, true, false);
    assert.equal(twins.ok, false, '双命中 → 拒绝');
    assert.equal(twins.error, 'ref-stale');
    assert.equal(events.length - n2, 0, '双命中零派发');
    nodes.length = 0;

    // ④ B04 审查复现：SPA 摘旧挂新，克隆保留原 data-om-ref 且是唯一命中——真实旧版对它派发
    //   完整五事件；硬化版按对象身份（WeakMap 没有这个新对象）拒 identity-changed，零派发
    nodes.push(clone);
    const n3 = events.length;
    const swapped = injected.clickByRef('omx-1', false, { token: 'tok-snap-1', ref: 'omx-1' }, true, false);
    assert.equal(swapped.ok, false, '克隆唯一命中但对象身份不在册 → 拒绝（修复前这里 ok:true 且派发五事件）');
    assert.equal(swapped.error, 'identity-changed');
    assert.equal(events.length - n3, 0, '克隆零派发（修复前这里 5 个事件）');

    // ⑤ legacy 两参调用行为不变（历史调用方兼容）：对克隆照旧按 DOM 属性派发（修复前后都绿）
    const n4 = events.length;
    const legacy = injected.clickByRef('omx-1', false);
    assert.equal(legacy.ok, true, 'legacy 两参不改行为');
    assert.equal(events.length - n4, 5, 'legacy 照常派发五事件');

    // ⑥ sensitiveHardReject=true 独立布尔：密码框即便成对一致也硬拒（不派发不点击）；
    //    =false（LLM click 路径传的值）保留遮罩回执语义（点击照常、回执脱敏）
    nodes.length = 0; nodes.push(pwd);
    const n5 = events.length;
    const hardSensitive = injected.clickByRef('omx-2', false, { token: 'tok-snap-2', ref: 'omx-2' }, true, true);
    assert.equal(hardSensitive.ok, false, 'sensitiveHardReject=true → 密码框硬拒');
    assert.equal(hardSensitive.error, 'sensitive');
    assert.equal(events.length - n5, 0, '敏感硬拒零派发');
    const n6 = events.length;
    const softSensitive = injected.clickByRef('omx-2', false, { token: 'tok-snap-2', ref: 'omx-2' }, true, false);
    assert.equal(softSensitive.ok, true, 'sensitiveHardReject=false → 照常点击（回执遮罩在收尾处）');
    assert.equal(softSensitive.clicked, '（已隐藏）', '回执仍遮罩');
    assert.ok(softSensitive.note === '这是敏感输入框');
    assert.equal(events.length - n6, 5, '软路径照常派发');
  } finally {
    globalThis.document = saved.document; globalThis.window = saved.window; globalThis.location = saved.location;
    globalThis.MouseEvent = saved.MouseEvent; globalThis.PointerEvent = saved.PointerEvent; globalThis.__omState = saved.__omState;
  }
});

// B04 交付项：快照 staging 登记真实元素 token（不再复用 omx-<n> 可复用字符串）+ 文档 / 快照
// 代次在场；契约点击注入带 expect 身份载荷 + identityStrict / sensitiveHardReject 独立布尔 +
// documentId 定点注入（与 type_text 同款）
test('B04 交付项真 token 与代次：快照 staging 落真实随机 token + docGen/snapGen 在场；契约点击注入带 expect 载荷 + 双布尔 + documentId 定点', async () => {
  const sw = mkHub();
  const nav = mkNav();
  // snapResult 自带 tokens {'omx-1':'t-1'}（快照页内登记的随机元素身份）+ __docId
  const env = fakeChrome(sw, { snapResults: [snapResult(mkItems(2))], clickResults: [{ ok: true, clicked: '按钮1', url: TAB.url }] });
  const r = await withChrome(env, () => drive(nav, [
    { name: 'snapshot_interactive' },
    { name: 'click_element', args: { ref: '#1' } },
  ]));
  assert.equal(r.stopReason, 'end');

  // 交付项：token = 快照页内真实 token（t-1），innerN 保留页内定位编号（omx-1）；docGen 钉主帧
  // 文档身份（documentId 同源）、snapGen 钉本批快照序次——修复前 token 是可复用字符串 omx-1、
  // docGen/snapGen 是 null
  const swv = sw.hub.handle({ type: NA_DELIVERY_MESSAGES.verify, params: { taskId: nav.taskId, externalRef: 1, expectedIdentity: { tabId: TAB.id }, swGen: SW_GEN } });
  assert.ok(swv.ok !== false, 'SW 权威侧解析放行');
  const ent = swv.entry ?? swv; // hub.verify 回 { ok, swGen, entry }；entry 才是交付项
  assert.equal(ent.token, 't-1', '交付项 token 是快照页内真实元素身份（修复前是可复用字符串 omx-1）');
  assert.notEqual(ent.token, `omx-${ent.innerN}`, 'token 与页内定位编号分离（身份 ≠ 可复用字符串）');
  assert.equal(ent.innerN, 1, 'innerN 保留页内定位编号');
  assert.equal(ent.documentId, 'doc-A', '主帧文档身份在场');
  assert.equal(ent.docGen, 'doc-A', 'docGen = 主帧文档身份（修复前 null）');
  assert.ok(ent.snapGen != null && typeof ent.snapGen === 'string' && ent.snapGen.length > 0, 'snapGen = 快照序次在场（修复前 null）');

  // guard 侧同账（facts 与执行同源）
  const gv = nav.delivery.resolveDeliveredRef(nav.taskId, 1, { tabId: TAB.id });
  assert.ok(gv.ok !== false);
  assert.equal(gv.token, 't-1');
  assert.equal(gv.docGen, 'doc-A');
  assert.ok(gv.snapGen != null);

  // 契约点击注入：expect 身份载荷（真实 token + 页内定位编号）、双布尔、documentId 定点
  assert.equal(env.calls.click.length, 1);
  assert.equal(env.calls.click[0].args[0], 'omx-1', '注入 ref = 页内定位编号');
  assert.deepEqual(env.calls.click[0].args[2], { token: 't-1', ref: 'omx-1' }, 'expect 载荷带真实元素 token（修复前第三参缺位）');
  assert.equal(env.calls.click[0].args[3], true, 'identityStrict=true');
  assert.equal(env.calls.click[0].args[4], false, 'sensitiveHardReject=false（点击保留遮罩回执语义）');
  assert.deepEqual(env.calls.click[0].target, { tabId: TAB.id, documentIds: ['doc-A'] }, 'documentId 定点注入（修复前只带 tabId）');
});
