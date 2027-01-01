// r43 A 包导航账本 QA（离线：真实 nav-guard + 受控时钟 + 假 tabs，不开浏览器、不装 chrome）。
// TRD §六冻结规格：验收 1a-m + 2 的可重放事件序列（含候选迟到归属场景）；真实工具循环 +
// 生产收尾组合函数 finishNavTurn（chat-ui 与本脚本共用，可注入）；pause/resume/dispose 三操作
// 矩阵 + max_steps 时序；A1/A2/A3 反例（D1③ 闭环）。
// 每个场景按验收编号标注，断言钉在账本实例状态、键级派生视图与收尾结论三个层面。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createNavGuard, finishNavTurn } from '../src/llm/nav-guard.js';
import { runToolLoop } from '../src/llm/tool-loop.js';
import {
  RETURN_SCHEMA_KEYS, ASSOCIATE_WINDOW_MS, MAX_UNSETTLED_ACTIONS, deriveAttempts,
  formatNavErrorText, TARGET_INVALID,
} from '../src/llm/nav-contracts.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// ---------- 基建：受控时钟 / 假 tabs / 事件序列脚手架 ----------

// 纯读注入时钟：now() 只读，advance(ms) 推进——同 tick 内断言 D1① 自动推进等即时语义
const mkClock = (start = 10_000) => {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; }, value: () => t };
};
const mkGuard = (clk, getTab = null) => createNavGuard({ now: clk.now, getTab });
const inst = (g, id) => g.actions.get(id);

// 点击实例标准事件序列：arm → dispatch（已发扩展）→（调用方决定成败回写）
const clickInst = (g, { key, tabId = 1, gen = 0 }) => {
  const a = g.armAction({ retryKey: key, kind: 'click', tabId, gen });
  if (!a.actionId) throw new Error(`armAction 失败：${JSON.stringify(a)}`);
  g.settleAction(a.actionId, 'dispatched');
  return a;
};
// 关联候选标准事件序列：结果页（tabId）由源页（opener）开出，带提交词基线
const candidate = (g, { tabId, openerTabId = 1, submitWord = '提交订单', documentId = 42, source = 'tabs-event' }) =>
  g.noteCandidate({ tabId, openerTabId, source, baseline: { submitWord, documentId } });
// 候选探针成功回写：结果页含提交词、无登录/验证码特征、非广告域名
const probeOk = (g, c, over = {}) => g.noteProbe({
  candidateId: c.candidateId, documentId: 42,
  probe: { url: 'https://vela.test/order?no=9', title: '订单详情', text: '您的提交订单请求已成功处理，预计 3 天送达。', ...over },
});

test('验收 1a：原页先验证失败，关联结果页（迟到归属）后成功 → 仅对应失败解除，正常收尾', async () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const a1 = clickInst(g, { key: 'click_element #3', tabId: 1 });
  g.recordAttempt('click_element #3', true, 1, a1.actionId); // 原页验证失败（后置条件不符）
  assert.equal(inst(g, a1.actionId).status, 'pending_settle', 'D1①：窗口内失败即进可恢复态');
  assert.ok(g.windowDeadlineTs != null, '首个失败开窗');
  assert.ok(g.openFailures.has('click_element #3'), '键级未闭环失败在账');

  clk.advance(600); // 迟到：结果页此刻才被 tabs 事件发现
  const c = candidate(g, { tabId: 2 });
  assert.deepEqual(c.actionIds, [a1.actionId], '迟到候选仍按 opener+窗口归属到已失败实例');
  const v = probeOk(g, c);
  assert.equal(v.verdict, 'verified-success');
  assert.equal(inst(g, a1.actionId).status, 'cleared', 'pending_settle → cleared（验证成功冲销）');
  assert.equal(g.openFailures.has('click_element #3'), false, '键级失败同步解除（开放性由实例证据治理）');
  assert.deepEqual(g.deriveLedger().openFailures, new Set(), 'D1③ 派生视图：未解除失败实例集合为空');

  const res = await g.settleAsync('end');
  assert.deepEqual(res, { terminal: 'completed' }, '窗口内提前收尾：正常完成，不交还');
});

test('验收 1b + 1k：关联结果页先成功、原页验证迟到失败 → 结果一致，不重新记账', async () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const a1 = clickInst(g, { key: 'click_element #5', tabId: 1 });
  clk.advance(100);
  // 候选先于失败出现：归属索引在登记时计算，dispatched 实例同样可归属
  const c = candidate(g, { tabId: 2 });
  assert.deepEqual(c.actionIds, [a1.actionId]);
  const v = probeOk(g, c);
  assert.equal(v.verdict, 'verified-success');
  assert.equal(inst(g, a1.actionId).status, 'settled-success', 'dispatched → settled-success（唯一可冲销态）');

  clk.advance(100);
  g.recordAttempt('click_element #5', true, 1, a1.actionId); // 原页迟到失败回写
  assert.equal(g.attempts.get('click_element #5'), undefined, '终态实例的迟到回写整体跳过（不重复记账）');
  assert.equal(inst(g, a1.actionId).status, 'settled-success', '成功终局不被迟到失败翻转');
  assert.equal(g.openFailures.size, 0, '键级账本不被陈旧证据改写');

  const res = await g.settleAsync('end');
  assert.deepEqual(res, { terminal: 'completed' }, '与 1a 一致：正常收尾');
});

test('验收 1c + 2：新页出现登录墙（内容同时增长）→ 保留阻断，五字段交还，登录墙证据不冲销失败', async () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const a1 = clickInst(g, { key: 'click_element #7', tabId: 1 });
  g.recordAttempt('click_element #7', true, 1, a1.actionId);
  clk.advance(300);
  const c = candidate(g, { tabId: 2 }); // 结果页含提交词，但同时是登录墙
  const v = g.noteProbe({
    candidateId: c.candidateId, documentId: 42,
    probe: {
      url: 'https://pay.test/login?token=abc',
      title: '登录 - 统一认证平台',
      text: '您的提交订单请求需要验证身份，请先登录后继续。提交订单相关信息已保留。',
    },
  });
  assert.equal(v.verdict, 'login-wall', '登录墙优先于普通成功（结构/内容增长不覆盖）');
  assert.equal(inst(g, a1.actionId).status, 'pending_settle', '登录墙证据不冲销失败实例');
  assert.equal(g.state, 'blocked', '立即进阻断态');
  const ev = g.blockedEvents.at(-1);
  assert.equal(ev.origin, 'probe', '有范围阻断事件（origin=probe）');
  assert.deepEqual([...ev.tabIds], [2], '按候选 tabId 记账');

  await g.noteObservation({ tabId: 2, url: 'https://pay.test/login?token=abc' }); // 观察回写（current_url 来源）
  const res = await g.settleAsync('end');
  assert.equal(res.terminal, 'returned');
  const obj = JSON.parse(res.message);
  assert.deepEqual(Object.keys(obj), [...RETURN_SCHEMA_KEYS], '五字段键序齐全且不多不少');
  assert.equal(obj.step, '任务在阻断状态下收尾', '真拦截召回专属文案（普通验证失败交还不得混入）');
  assert.equal(obj.suggested_action, '请检查地址或手动操作', '冻结 suggested_action 文案');
  assert.equal(obj.current_url, 'https://pay.test/login', 'current_url 归属阻断 tab 且去查询串（token 脱敏）');
  assert.equal(inst(g, a1.actionId).status, 'returned', '窗口内终判：失败实例 returned（登录墙不解除）');
});

test('验收 1d + 2：登录墙已触发，另一 tab 操作成功 → 原阻断保留；范围分表拦截；后续成功不覆盖阻断证据', async () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  g.noteObservation({ tabId: 2, url: 'https://pay.test/login?next=/pay' });
  g.noteLoginWall({ tabId: 2, url: 'https://pay.test/login?next=/pay' });
  assert.equal(g.state, 'blocked');
  const evBefore = g.blockedEvents.at(-1);

  // 另一 tab（3）上的动作独立成功
  const a2 = clickInst(g, { key: 'click_element #9', tabId: 3 });
  g.recordAttempt('click_element #9', false, 3, a2.actionId);
  assert.equal(inst(g, a2.actionId).status, 'settled-success');

  assert.equal(evBefore.closed, false, '原阻断事件不被别的 tab 的成功覆盖');
  assert.equal(g.state, 'blocked', '阻断态保留');
  const v2 = await g.gateTool({ tool: 'read_tab', target: { tabId: 2 } });
  assert.equal(v2.reason, 'nav-blocked-scope', '阻断范围内工具不能继续执行');
  const v3 = await g.gateTool({ tool: 'open_tab', args: { url: 'https://pay.test/login?next=/pay' }, target: { tabId: 3 } });
  assert.equal(v3.reason, 'nav-blocked-scope', 'URL 工具按事件 urls 范围拦（登记时的完整 URL）');
  assert.equal(await g.gateTool({ tool: 'read_tab', target: { tabId: 4 } }), null, '范围外 tab 不拦');
});

test('验收 1e + 1h：用户另开无 opener 的 tab / 广告域名候选探针成功 → 不误冲销', () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const a1 = clickInst(g, { key: 'click_element #2', tabId: 1 });
  g.recordAttempt('click_element #2', true, 1, a1.actionId); // pending_settle

  // 用户手开（无可靠 opener）：严格归属不认领任何实例
  const c1 = g.noteCandidate({ tabId: 5, openerTabId: null, source: 'tabs-event', baseline: { submitWord: '提交订单', documentId: 42 } });
  assert.deepEqual(c1.actionIds, [], '无可靠 opener 不认领（1h）');
  assert.equal(probeOk(g, c1).verdict, 'verified-success');
  assert.equal(inst(g, a1.actionId).status, 'pending_settle', '无关成功不冲销');

  // 广告域名形状：证据分类排除，候选留账但不冲销
  const c2 = candidate(g, { tabId: 6 });
  const v2 = g.noteProbe({
    candidateId: c2.candidateId, documentId: 42,
    probe: { url: 'https://adserver.test/banner?kw=提交订单', title: '提交订单 广告', text: '提交订单 立即抢购' },
  });
  assert.equal(v2.verdict, 'insufficient', '广告域名特征不入候选证据');
  assert.equal(v2.evidence.adHost, true);
  assert.equal(inst(g, a1.actionId).status, 'pending_settle', '广告探针成功不冲销');
  assert.ok(g.openFailures.has('click_element #2'), '失败保持未解除');
});

test('验收 1f：原页遮罩未消失（失败），新页无遮罩 → 不冲销原遮罩失败（kind 过滤）', () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const aOv = g.armAction({ retryKey: 'overlay #3', kind: 'overlay', tabId: 1 });
  g.settleAction(aOv.actionId, 'dispatched');
  g.recordAttempt('overlay #3', true, 1, aOv.actionId); // 快照验证：遮罩未消失
  assert.equal(inst(g, aOv.actionId).status, 'pending_settle');

  clk.advance(400);
  const c = candidate(g, { tabId: 2 }); // 新页开出（无遮罩）
  assert.deepEqual(c.actionIds, [], '候选归属只认 click/nav——overlay 实例不入归属索引');
  assert.equal(probeOk(g, c).verdict, 'verified-success');
  assert.equal(inst(g, aOv.actionId).status, 'pending_settle', '新页候选成功不冲销原遮罩失败');
});

test('验收 1g：两条独立失败并存 → 仅解除有对应证据的一条（候选不归属晚发实例）', () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const a1 = clickInst(g, { key: 'click_element 提交A', tabId: 1 });
  g.recordAttempt('click_element 提交A', true, 1, a1.actionId);
  clk.advance(200);
  const c = candidate(g, { tabId: 2, submitWord: '提交订单' });
  assert.deepEqual(c.actionIds, [a1.actionId], '候选此刻只可能归属 A1');
  assert.equal(probeOk(g, c).verdict, 'verified-success');
  assert.equal(inst(g, a1.actionId).status, 'cleared');

  // 另一条独立失败在候选之后才发生：不被先前候选的成功牵连
  const a3 = clickInst(g, { key: 'click_element 提交B', tabId: 1 });
  g.recordAttempt('click_element 提交B', true, 1, a3.actionId);
  assert.equal(inst(g, a3.actionId).status, 'pending_settle', '独立失败保留');
  assert.equal(g.openFailures.has('click_element 提交A'), false, '有证据的一条已解除');
  assert.ok(g.openFailures.has('click_element 提交B'), '无证据的一条保持未解除');
});

test('验收 1j：同键已有一次失败，第二次原页先失败、关联页后成功 → 不提前进入重试超限终态', async () => {
  // (i) 错峰完整恢复：候选检测落在首败实例的归属窗口之外、任务窗口之内 → 归属唯一，
  // 关联页成功冲销 A2 并经 retryOf 链解除 A1（冻结索引语义：已冲销实例在窗口内仍留在索引，
  // 故同窗双失败的候选必然 ambiguous——完整恢复只能错峰，见 (ii)）
  {
    const clk = mkClock();
    const g = mkGuard(clk);
    const a1 = clickInst(g, { key: 'click_element #4', tabId: 1 }); // dispatchedTs=10000
    clk.advance(2000);
    g.recordAttempt('click_element #4', true, 1, a1.actionId); // 首败（count=1，窗口到 32000）
    const W = g.windowDeadlineTs;
    assert.equal(W, 12000 + ASSOCIATE_WINDOW_MS, '窗口冻结在首个失败时刻');
    const a2 = g.armAction({ retryKey: 'click_element #4', kind: 'click', tabId: 1 });
    assert.equal(a2.retryOfActionId, a1.actionId, 'retryOf 确定性生成：同键最早未解除失败实例');
    // armed 未分发实例不入归属索引（无 dispatchedTs）
    const cThrow = candidate(g, { tabId: 9 });
    assert.deepEqual(cThrow.actionIds, [a1.actionId], 'armed 不入归属索引');
    clk.advance(18000); // t=30000：A2 分发
    g.settleAction(a2.actionId, 'dispatched');
    clk.advance(500); // t=30500：第二次失败（count=2，窗口 30500<32000 内）
    g.recordAttempt('click_element #4', true, 1, a2.actionId);
    assert.equal(g.state, 'normal', '不提前进入重试超限终态（窗口内实例背书失败不 markReturned）');
    assert.equal(inst(g, a2.actionId).status, 'pending_settle');
    clk.advance(300); // t=30800：A2 的结果页被发现——A1：20800>20000 出窗；A2：800≤20000 在窗
    const c2 = candidate(g, { tabId: 2 });
    assert.deepEqual(c2.actionIds, [a2.actionId], '归属唯一（首败实例已出归属窗口）');
    assert.equal(probeOk(g, c2).verdict, 'verified-success');
    assert.equal(inst(g, a2.actionId).status, 'cleared', '关联页成功冲销 A2');
    assert.equal(inst(g, a1.actionId).status, 'cleared', 'retryOf 链解除 A1（D1②）');
    assert.equal(g.windowDeadlineTs, W, '窗口不推迟不重开');
    const res = await g.settleAsync('end');
    assert.deepEqual(res, { terminal: 'completed' }, '关联页后成功 → 完整恢复、正常收尾');
  }
  // (ii) 同窗双失败 ambiguous：保守 returned ≠ 重试超限
  {
    const clk = mkClock();
    const g = mkGuard(clk);
    const a1 = clickInst(g, { key: 'click_element #4', tabId: 1 });
    g.recordAttempt('click_element #4', true, 1, a1.actionId);
    const a2 = g.armAction({ retryKey: 'click_element #4', kind: 'click', tabId: 1 });
    g.settleAction(a2.actionId, 'dispatched');
    g.recordAttempt('click_element #4', true, 1, a2.actionId); // 第二次失败（count=2，窗口内不终局）
    assert.equal(g.state, 'normal', '不提前 markReturned');
    clk.advance(300);
    const c = candidate(g, { tabId: 2 });
    assert.equal(g.candidates.at(-1).ambiguous, true, '归属索引 ≥2 → ambiguous');
    const v = probeOk(g, c);
    assert.equal(v.verdict, 'verified-success');
    assert.equal(v.ambiguous, true, '回执标注 ambiguous');
    assert.equal(inst(g, a1.actionId).status, 'pending_settle', 'ambiguous 不冲销任何一方');
    assert.equal(inst(g, a2.actionId).status, 'pending_settle');
    clk.advance(ASSOCIATE_WINDOW_MS + 50); // 窗口到期，无可靠证据
    const res = await g.settleAsync('end');
    assert.equal(res.terminal, 'returned', '窗口到期保守交还');
    const obj = JSON.parse(res.message);
    assert.notEqual(obj.step, '同一操作已重试超限', '保守交还 ≠ 重试超限终态');
    assert.equal(obj.step, '存在未完成的导航或未确认的操作结果');
    assert.equal(inst(g, a1.actionId).status, 'returned', '实例终判 returned');
  }
  // (iii) 窗口到期后的新失败才按超限终局
  {
    const clk = mkClock();
    const g = mkGuard(clk);
    const a1 = clickInst(g, { key: 'click_element #4', tabId: 1 });
    g.recordAttempt('click_element #4', true, 1, a1.actionId);
    const W = g.windowDeadlineTs;
    clk.advance(ASSOCIATE_WINDOW_MS + 1); // 窗口已过
    const a2 = g.armAction({ retryKey: 'click_element #4', kind: 'click', tabId: 1 });
    g.settleAction(a2.actionId, 'dispatched');
    g.recordAttempt('click_element #4', true, 1, a2.actionId); // 到期后的新失败，count=2
    assert.equal(g.state, 'returned', '窗口到期后的失败触发重试超限终局');
    assert.equal(inst(g, a2.actionId).status, 'settled-failed', '到期才失败的实例停在 settled-failed（无自动推进）');
    assert.equal(g.windowDeadlineTs, W, '窗口不重开');
  }
});

test('验收 1l：两个独立动作具有相同重试键 → 关联成功仅结算对应实例', async () => {
  // (i) 候选归属唯一时只结算被归属的实例；后来同键独立实例不被牵连
  const clk = mkClock();
  const g = mkGuard(clk);
  const a1 = clickInst(g, { key: 'click_element 加购', tabId: 1 });
  g.recordAttempt('click_element 加购', true, 1, a1.actionId);
  clk.advance(150);
  const c = candidate(g, { tabId: 2, submitWord: '加入购物车' });
  assert.deepEqual(c.actionIds, [a1.actionId]);
  const v = probeOk(g, c, { text: '您的加入购物车操作已成功完成，商品已加入购物车。' });
  assert.equal(v.verdict, 'verified-success');
  assert.equal(inst(g, a1.actionId).status, 'cleared', '仅结算对应实例 A1');
  // 同键独立动作晚于候选：候选账本不追溯归属
  const a3 = clickInst(g, { key: 'click_element 加购', tabId: 1 });
  g.recordAttempt('click_element 加购', true, 1, a3.actionId);
  assert.equal(inst(g, a3.actionId).status, 'pending_settle', '同键独立实例保留（1g/1l 交叉）');
  assert.equal(g.openFailures.has('click_element 加购'), true, '键仍开放（A3 未解除）');
});

test('A1/A2/A3 反例（D1③）：同键独立失败互不洗，重试成功只解除被重试者', async () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const A1 = clickInst(g, { key: 'click_element #6', tabId: 1 });
  g.recordAttempt('click_element #6', true, 1, A1.actionId); // A1 失败
  const A3 = clickInst(g, { key: 'click_element #6', tabId: 1 }); // A3 同键独立动作
  g.recordAttempt('click_element #6', true, 1, A3.actionId); // A3 独立失败
  assert.equal(inst(g, A1.actionId).status, 'pending_settle');
  assert.equal(inst(g, A3.actionId).status, 'pending_settle');

  const A2 = g.armAction({ retryKey: 'click_element #6', kind: 'click', tabId: 1 }); // A2 重试 A1
  assert.equal(A2.retryOfActionId, A1.actionId, 'A2 指向登记序最早的未解除失败实例');
  g.settleAction(A2.actionId, 'dispatched');
  g.recordAttempt('click_element #6', false, 1, A2.actionId); // A2 成功
  assert.equal(inst(g, A2.actionId).status, 'settled-success');
  assert.equal(inst(g, A1.actionId).status, 'cleared', 'A1 被重试链解除（D1②）');
  assert.equal(inst(g, A3.actionId).status, 'pending_settle', 'A3 保留——独立失败不洗');

  const led = g.deriveLedger();
  const agg = led.attempts.get('click_element #6');
  assert.equal(agg.count, 1, '派生计数只数仍处计数控的实例（A3）');
  assert.equal(agg.lastFailed, A3.actionId, 'lastFailed = 登记序最后的失败实例');
  assert.deepEqual(led.openFailures, new Set([A3.actionId]), '派生未解除集合只剩 A3');
  assert.ok(g.openFailures.has('click_element #6'), '键级开放性跟随实例（A3 未解除则键保持）');

  const res = await g.settleAsync('end'); // 窗口到期终判 A3
  assert.equal(res.terminal, 'returned', '存在未解除失败 → 保守交还');
  assert.equal(inst(g, A3.actionId).status, 'returned');
  const obj = JSON.parse(res.message);
  assert.notEqual(obj.step, '同一操作已重试超限', '独立失败的交还不是重试超限文案');
});

test('验收 1i：生产链断言——真实工具循环中权限判定 / 审批展示 / 执行三者 tabId 一致，旧 tab 零动作，targetGen 失效拒绝', async () => {
  const clk = mkClock();
  const tabs = new Map([[2, { url: 'https://vela.test/order', status: 'complete' }]]);
  const g = mkGuard(clk, async (id) => tabs.get(id) || null);
  const a1 = clickInst(g, { key: 'click_element 去结算', tabId: 1 });
  g.recordAttempt('click_element 去结算', true, 1, a1.actionId);
  clk.advance(200);
  const c = candidate(g, { tabId: 2, submitWord: '提交订单' });
  g.candidates[0].permissionState = 'granted'; // 接线层探针前权限检查通过后置位
  assert.equal(probeOk(g, c).verdict, 'verified-success');
  const prop = await g.proposeCandidateTarget({ taskId: 'task-1', actionId: a1.actionId });
  assert.equal(prop.tabId, 2, '目标提案指向候选 tab');
  assert.equal(prop.taskId, 'task-1');
  assert.equal(prop.targetGen, 1);

  const seen = { tabs: [], gens: [] };
  const tools = [{
    name: 'act_on_target',
    description: '在当前任务目标页上执行动作（桩）',
    parameters: { type: 'object', properties: {} },
    needsApproval: false,
    run: async (_args, ctx) => {
      seen.tabs.push(ctx.target ? ctx.target.tabId : null);
      seen.gens.push(ctx.target ? ctx.target.targetGen : null);
      return { text: 'done' };
    },
  }];
  let modelTurn = 0;
  const callModel = async () => {
    modelTurn += 1;
    if (modelTurn === 1) return { toolCalls: [{ id: 'c1', name: 'act_on_target', arguments: {} }] };
    return {};
  };
  // 生产组合：gate 内 resolveTarget → 写状态袋 → run ctx 经同一袋取回（chat-ui 同款接线）
  const gate = async ({ bag }) => {
    const t = g.resolveTarget({ taskId: 'task-1', targetGen: prop.targetGen });
    if (t && t.error === 'target-invalid') return { action: 'block', message: '候选目标已失效，未切换' };
    bag.target = t;
    return { action: 'run' };
  };
  const r = await runToolLoop({
    messages: [{ role: 'user', content: '继续结算' }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 4,
  });
  assert.equal(r.stopReason, 'end');
  assert.deepEqual(seen.tabs, [2], '执行命中正确 tab；旧 tab（1）零动作');
  assert.deepEqual(seen.gens, [prop.targetGen], 'gate 解析 / 审批结论 / 执行 ctx 三者同一 target');

  // 目标失效：主帧换代后按旧 gen 解析拒绝，后续动作零执行
  g.bumpTargetGen('doc-changed');
  const bad = g.resolveTarget({ taskId: 'task-1', targetGen: prop.targetGen });
  assert.deepEqual(bad, { ...TARGET_INVALID }, 'targetGen 不符 → 统一失效结论');
  let executed = 0;
  const tools2 = [{
    name: 'act_on_target', description: 'x', parameters: { type: 'object', properties: {} },
    needsApproval: false,
    run: async () => { executed += 1; return { text: 'done' }; },
  }];
  let turn2 = 0;
  const callModel2 = async () => {
    turn2 += 1;
    if (turn2 === 1) return { toolCalls: [{ id: 'c2', name: 'act_on_target', arguments: {} }] };
    return {};
  };
  const r2 = await runToolLoop({
    messages: [{ role: 'user', content: '继续' }],
    tools: tools2, callModel: callModel2, gate, state: { navGuard: g }, maxSteps: 4,
  });
  assert.equal(r2.stopReason, 'end');
  assert.equal(executed, 0, '目标失效后按旧 gen 的调用全部拒绝，零页面动作');
});

test('max_steps 时序与生命周期矩阵：pause（先于收尾、账本保留、窗口不终判）→ resume（原窗口）→ settleAsync 幂等 → dispose 隔离', async () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const a1 = clickInst(g, { key: 'click_element #8', tabId: 1 });
  g.recordAttempt('click_element #8', true, 1, a1.actionId); // pending_settle
  const W = g.windowDeadlineTs;

  const paused = await finishNavTurn(g, 'max_steps'); // 生产收尾组合函数：max_steps → pause
  assert.equal(paused, null, 'max_steps 不产生交还文本（调用方在此之后才保存正文）');
  assert.equal(g.lifecycle.mode, 'paused');
  assert.equal(inst(g, a1.actionId).status, 'pending_settle', 'pause 不终判实例（窗口不收敛）');
  assert.equal(g.windowDeadlineTs, W, '窗口冻结保留');

  const r1 = g.resume();
  assert.deepEqual(r1, { mode: 'normal', windowDeadlineTs: W }, 'resume 按原窗口，不重开');
  assert.equal(inst(g, a1.actionId).status, 'pending_settle');

  clk.advance(ASSOCIATE_WINDOW_MS + 100); // 用户未继续，窗口到期
  const res1 = await finishNavTurn(g, 'end');
  assert.equal(res1.terminal, 'returned', '窗口到期无证据 → 保守交还');
  assert.equal(inst(g, a1.actionId).status, 'returned', '收尾终判');
  const res2 = await finishNavTurn(g, 'end');
  assert.equal(res2, res1, '收尾轮次内幂等（缓存同一结果）');

  // dispose：在途实例终判 + 旧回调隔离
  const clk2 = mkClock();
  const g2 = mkGuard(clk2);
  const b1 = g2.armAction({ retryKey: 'k-armed', kind: 'click', tabId: 1 }); // 未分发
  const b2 = clickInst(g2, { key: 'k-dispatched', tabId: 1 }); // 已分发未结算
  const cancelled = await finishNavTurn(g2, 'cancelled');
  assert.equal(cancelled, null, 'cancelled 收尾不产生交还文本');
  assert.equal(inst(g2, b1.actionId).status, 'cancelled', 'armed → cancelled（不计失败）');
  assert.equal(inst(g2, b2.actionId).status, 'cancelled', 'dispatched 无副作用证据 → 保守 cancelled');
  assert.equal(g2.attempts.get('k-armed'), undefined, 'cancelled 不进重试账本');
  g2.dispose();
  assert.deepEqual(g2.armAction({ retryKey: 'x', kind: 'click', tabId: 1 }), { error: 'disposed' }, '旧回调隔离：arm 拒绝');
  assert.deepEqual(g2.noteCandidate({ tabId: 2, openerTabId: 1 }), { error: 'disposed' }, '旧回调隔离：候选登记拒绝');
  assert.deepEqual(g2.noteProbe({ candidateId: 'cand-1' }), { ok: false, error: 'disposed' }, '旧回调隔离：探针回写拒绝');
});

test('验收 1m：生产收尾入口——模型结束早于窗口收敛，窗口内迟到证据仍正常收尾；到期无证据保守交还；永不落定探针有界返回', async () => {
  // (A) 真实工具循环零工具调用直接收尾（tool-loop end 路径）+ 在途探针等待内迟到成功证据
  {
    const clk = mkClock();
    const g = mkGuard(clk);
    const a1 = clickInst(g, { key: 'click_element #1', tabId: 1 });
    g.recordAttempt('click_element #1', true, 1, a1.actionId); // pending_settle
    let resolveProbe;
    g.registerProbe({ promise: new Promise((res) => { resolveProbe = res; }) }); // 候选探针在途

    const loop = await runToolLoop({
      messages: [{ role: 'user', content: '总结当前状态' }],
      tools: [],
      callModel: async () => ({}), // 模型不再发起工具调用 → end（生产收尾入口）
      state: { navGuard: g },
      maxSteps: 3,
    });
    assert.equal(loop.stopReason, 'end');
    const settling = finishNavTurn(g, loop.stopReason); // chat-ui 同款收尾；不立即 await
    await new Promise((r) => setTimeout(r, 0)); // 收尾进入探针有界等待

    clk.advance(500); // 窗口内
    const c = candidate(g, { tabId: 2 });
    assert.equal(probeOk(g, c).verdict, 'verified-success', '可靠成功证据迟到到达');
    assert.equal(inst(g, a1.actionId).status, 'cleared');
    resolveProbe();

    const res = await settling;
    assert.deepEqual(res, { terminal: 'completed' }, '窗口内随后获得可靠成功证据 → 仍应正常收尾');
  }
  // (B) 窗口到期无证据 → 保守交还
  {
    const clk = mkClock();
    const g = mkGuard(clk);
    const a1 = clickInst(g, { key: 'click_element #1', tabId: 1 });
    g.recordAttempt('click_element #1', true, 1, a1.actionId);
    clk.advance(ASSOCIATE_WINDOW_MS + 50);
    const res = await finishNavTurn(g, 'end');
    assert.equal(res.terminal, 'returned', '窗口到期无证据 → 保守交还（第七不变量的生产入口）');
    const obj = JSON.parse(res.message);
    assert.equal(obj.step, '存在未完成的导航或未确认的操作结果');
    assert.deepEqual(Object.keys(obj), [...RETURN_SCHEMA_KEYS]);
  }
  // (C) 永不落定探针 + 已过期窗口 → 预算为 0，快速返回（关联窗口有界性）
  {
    const clk = mkClock();
    const g = mkGuard(clk);
    const a1 = clickInst(g, { key: 'click_element #1', tabId: 1 });
    g.recordAttempt('click_element #1', true, 1, a1.actionId);
    g.registerProbe({ promise: new Promise(() => { /* 永不落定 */ }) });
    clk.advance(ASSOCIATE_WINDOW_MS + 50); // 预算 = 剩余窗口 = 0
    const t0 = Date.now();
    const res = await finishNavTurn(g, 'end');
    assert.ok(Date.now() - t0 < 2000, `不无限等待探针（实际耗时 ${Date.now() - t0}ms）`);
    assert.equal(res.terminal, 'returned', '窗口结束仍无可靠证据 → 保守记账');
  }
});

test('quota 上限与 K6 出口：MAX_UNSETTLED_ACTIONS 拒绝不淘汰旧实例；单行错误文本契约；接线结构钉', async () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const ids = [];
  for (let i = 0; i < MAX_UNSETTLED_ACTIONS; i++) {
    const a = g.armAction({ retryKey: `k${i}`, kind: 'click', tabId: 1 });
    assert.ok(a.actionId, `第 ${i + 1} 个未决实例应登记成功`);
    ids.push(a.actionId);
  }
  assert.deepEqual(g.armAction({ retryKey: 'k-over', kind: 'click', tabId: 1 }), { error: 'quota' }, '未决满 → 拒绝');
  g.settleAction(ids[0], 'dispatched'); // dispatched 仍非终态
  assert.deepEqual(g.armAction({ retryKey: 'k-over', kind: 'click', tabId: 1 }), { error: 'quota' }, 'dispatched 不释放额度');
  g.settleAction(ids[1], 'cancelled'); // armed → cancelled（终态，不计失败）
  const a = g.armAction({ retryKey: 'k-ok', kind: 'click', tabId: 1 });
  assert.ok(a.actionId, '终态释放额度后可再登记');
  assert.equal(inst(g, ids[0]).status, 'dispatched', 'quota 拒绝不淘汰旧实例');

  const txt = formatNavErrorText({
    code: 'needs_user', reason: 'quota',
    message: '任务内未结算动作已达上限，请等待已有操作收敛或结束本轮',
    deterministic: true, dispatchState: 'not-dispatched',
  });
  assert.ok(txt.startsWith('VELA_NAV_ERROR'), 'K6 前缀');
  assert.equal(txt.includes('\n'), false, '单行文本（非 JSON）');
  assert.ok(txt.includes('code=needs_user') && txt.includes('reason=quota'));
  assert.ok(txt.includes('deterministic=true') && txt.includes('dispatchState=not-dispatched'));

  const src = readFileSync(join(ROOT, 'src', 'llm', 'browser-tools.js'), 'utf8');
  assert.ok(src.includes("armed.error === 'quota'"), 'armLedger 把 quota 拒绝原样上交（调用方文本化）');
  assert.ok(src.includes("reason: 'quota'"), '主动作 quota 走 K6 错误协议');
  assert.ok(src.includes("dispatchState: 'not-dispatched'"), 'K6 dispatchState 冻结值');
  assert.ok(src.includes('任务内未结算动作已达上限'), 'quota 交还文案冻结');
});
