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
import { BROWSER_TOOLS, guardNewTabs, resolveTarget } from '../src/llm/browser-tools.js';
import { createPermGate } from '../src/perm/runtime.js';
import * as injected from '../src/content/injected.js';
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
const mkGuard = (clk, getTab = null) => {
  const waits = []; // 收尾等待计时记录（ms 值）——钉「终判等待 = 剩余关联窗口」
  const g = createNavGuard({
    now: clk.now,
    getTab,
    // B02：settleAsync 终判等待经 deps.setTimer 注入（生产默认 setTimeout）。QA 虚拟时钟：
    // 到点即放行（等价时间瞬间推进到窗口收敛时刻，不真等）；__onWaitFire 模拟「窗口收敛
    // 时刻仍在窗口内」的迟到事件（探针早落定、证据后到达的时序钉）
    setTimer: (fn, ms) => {
      waits.push(ms);
      return setTimeout(() => {
        if (typeof g.__onWaitFire === 'function') g.__onWaitFire();
        fn();
      }, 0);
    },
  });
  g.__waits = waits;
  g.__onWaitFire = null;
  return g;
};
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
  // r43 R5-01 起生产不变量：候选成功证据只在点击回执明确成功（verify-allowed）后消费；
  // 手工布置同步补挂回执分类，代表「点击已确认分发、结果页随后报成功」的时序（断言不变）。
  g.markReceiptConclusion(a1.actionId, 'verify-allowed');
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

// ---------- 验收 1i（r43 B01 重写）：生产链全闭环 ----------
// 此前 1i 用手工布置候选 + 桩工具（评审 B01 否决：D2 候选机制零生产调用方，验收在测内部状态
// 拼装而不是生产行为）。现版驱动真实工具与生产 gate 组合：真实 snapshot_interactive /
// click_element / get_current_page 经真实 runToolLoop，gate 是 chat-ui 同款组合
// （browser-tools resolveTarget → 守卫 gateTool → perm 权限判定），候选由真实 tabs 事件
// （onCreated / onUpdated）经生产接线登记与探针，不经任何手工布置。
const byName = (n) => BROWSER_TOOLS.find((t) => t.name === n);
// 等候选登记管线与在途探针落定（探针自落定即从守卫摘除；轮间排空模拟真实时序里下一轮
// gate 前探针已回写）。登记是点击返回后的异步链（tabs 事件 → 权限检查 → 基线 docId →
// noteCandidate → 探针），真实浏览器里发生在点击工具的宽限等待（真 timer）期间；Node 假
// 浏览器全微任务、可能晚于工具返回排空——先泵宏任务补拍等价时序，再等探针清空
// 探针排空：等在途探针落定。R2-03 起 allow 候选观察生命周期（finishAwait，真实 700ms
// 宽限 timer）也挂为守卫探针，不再假定微任务排空即清空——宏任务竞速泵，有界（挂死探针
// 最多等 ~20s 泵窗），结束断言清空
const drainProbes = async (g) => {
  for (let n = 0; n < 50; n++) await new Promise((r) => setTimeout(r, 0));
  for (let n = 0; n < 4000 && g.probes.size > 0; n++) {
    const ps = [...g.probes.values()].map((p) => (p.promise || Promise.resolve()).catch(() => {}));
    await Promise.race([...ps, new Promise((r) => setTimeout(r, 5))]);
  }
  assert.equal(g.probes.size, 0, '探针（含观察护栏生命周期）在下一轮 gate 前排空');
};

// 假浏览器（无 chrome.runtime → na 镜像按 Node 本地收口，编号链端到端走 guard 侧账本）。
// 第一幕的 clickByRef 回执由 clickReply 控制；首次点击后经真实 tabs 事件开出新标签页。
// onNewTab 回调在 events 队列里把「审批期失效」等各幕钩子留给用例
const fakeBrowser = ({ orderUrl, orderTitle, orderText, orderSignalsLogin = false, deferNewTabComplete = false, navLinkOnly = false,
  // R2-02：omitDocId=读取回执带不出 documentId（身份无法证明）；siteRuleBlock=vela.test 被禁；
  // switchDocOnProbe=基线代次探到旧文档后 NEW 文档立即换代（检查后换文档）
  omitDocId = false, siteRuleBlock = false, switchDocOnProbe = false,
  // R3-02：switchSiteOnRuleRead=siteRules 读取瞬间 NEW 换站（blocked.test / blocked-doc，一次性）；
  // switchDocOnRuleRead=siteRules 读取瞬间同站换代（doc-2→doc-3）；credNoDocId=凭据探针回执
  // 带不出 documentId（身份无法证明）。翻转 arm 于点击注入（此后第一次 siteRules 读取 = 权限检查）
  switchSiteOnRuleRead = false, switchDocOnRuleRead = false, credNoDocId = false,
  // R4-02：switchSiteAfterMainRead=NEW 主帧（凭据文档 doc-2）读取成功后立即换站 blocked.test
  //（主帧回执带 stats.iframes=1 诱发子帧采集）——复现「主帧定点读取成立、后续无绑定子帧
  // 采集跨文档命中禁站」的读取链第二次注入
  switchSiteAfterMainRead = false }) => {
  const SRC = 1, NEW = 2;
  // fixture 口径：源页路径与点击目标文本都不能撞红线词表（'checkout' 是敏感页路径词、
  // '提交订单' 是第 2 类危险目标词——撞了任何一类，点击在生产 gate 上直接红线拒绝，链路走不到候选）
  const SHOP = 'https://vela.test/app/cart';
  const SUBMIT_WORD = '下一步';
  const SIGNALS = { password: false, otpInputs: 0, oneCharInputs: 0, cardNumber: false };
  const listeners = { created: [], updated: [] };
  const removed = [];
  const inj = []; // 执行面注入审计 { func, tabId }（facts 探针不算执行面）
  let clickReply = { ok: true, clicked: SUBMIT_WORD, url: SHOP, heldNav: null };
  let clickSeq = 0; // 只有第一次点击开新标签页
  const srcTab = { id: SRC, url: SHOP, title: '结算页', windowId: 1, status: 'complete', active: true };
  const newTab = { id: NEW, url: orderUrl, title: orderTitle, windowId: 1, status: 'complete', openerTabId: SRC, active: false };
  let newTabGone = false;
  let newDocId = 'doc-2'; // R2-02：NEW 文档代次可换代（switchDocOnProbe）
  // R3-02：规则读取瞬间的换站 / 换代复现窗口——点击注入时 arm，此后第一次 siteRules 读取 =
  // 权限检查（一次性 flip）。flip 后 NEW 的 article 回执返回禁站哨兵：读取落到没被检查过的
  // 文档上就能看到它，零读取的断言据此成立
  let ruleArmed = false;
  let siteFlipped = false;
  const R3_02_SENTINEL = 'R3-02 禁站正文哨兵：这段文字来自权限检查之后才换上的禁站文档';
  // R4-02：主帧读取完成后才换上的禁站文档，其内嵌框架的正文哨兵（>60 字，mergeFrameTexts
  // 的过短阈值滤不掉）——未修复代码的无绑定子帧采集会把它带进工具结果
  const R4_02_SENTINEL = 'R4-02 禁站子帧正文哨兵：这段文字来自主帧读取完成后才换上的禁站文档的内嵌框架，正文超过六十个字符的采集阈值，出现在结果里即为跨文档泄漏';
  globalThis.chrome = {
    // get/set/remove 三件套都要在：候选管线的探针权限检查经 src/perm/site-rules.js 的
    // getSiteState，其 storage() 入口校验 get/set/remove 齐全（缺了视为存储不可用）。
    // R2-02：siteRuleBlock 时 vela.test 有 block 规则（假存储无 onChanged，规则模块不缓存，
    // 每次都从当前假存储现读）
    storage: {
      local: {
        get: async (k) => {
          // R3-02：权限检查的 await 期间 tabs API 地址与主帧文档同步变化——flip 同步改
          // newTab 与 newDocId，检查之后的读取 / 探针落到没被检查过的文档上
          if (ruleArmed && !siteFlipped && k === 'siteRules' && (switchSiteOnRuleRead || switchDocOnRuleRead)) {
            siteFlipped = true;
            if (switchSiteOnRuleRead) {
              newTab.url = 'https://blocked.test/lobby';
              newTab.title = '拦截站大厅';
            }
            newDocId = switchSiteOnRuleRead ? 'blocked-doc' : 'doc-3';
          }
          return siteRuleBlock && k === 'siteRules' ? { siteRules: { v: 1, rules: { 'vela.test': { mode: 'block', updatedAt: 1 } } } } : {};
        },
        set: async () => {}, remove: async () => {},
      },
    },
    tabs: {
      query: async () => [srcTab],
      get: async (id) => {
        if (id === NEW && newTabGone) throw new Error('No tab with id: 2');
        const t = id === SRC ? srcTab : id === NEW ? newTab : null;
        if (!t) throw new Error(`No tab with id: ${id}`);
        return { ...t };
      },
      remove: async (id) => { removed.push(id); if (id === NEW) newTabGone = true; },
      onCreated: { addListener: (f) => listeners.created.push(f), removeListener: (f) => { listeners.created = listeners.created.filter((x) => x !== f); } },
      onUpdated: { addListener: (f) => listeners.updated.push(f), removeListener: (f) => { listeners.updated = listeners.updated.filter((x) => x !== f); } },
    },
    scripting: {
      executeScript: async ({ target, func }) => {
        const tid = target.tabId;
        // R2-02：documentIds 定点注入与 Chrome 同语义——失配（文档已换代）直接报错且**不执行**：
        // 注入不落到没被权限检查过的文档上，注入审计也不记（读取没有发生）
        if (target.documentIds && target.documentIds.length) {
          const cur = tid === SRC ? 'doc-1' : tid === NEW ? newDocId : null;
          if (!target.documentIds.includes(cur)) throw new Error(`No frame with documentId ${target.documentIds[0]}`);
        }
        // R3-02：读取凭据探针（injected.credProbe）——同一次注入带回本帧地址与注入命中的文档
        // id。返回读取当时的实况（此之后才发生的换站 / 换代由后续 documentIds 失配暴露）
        if (func === injected.credProbe) {
          inj.push({ func: 'cred', tabId: tid });
          const row = { result: { url: tid === SRC ? srcTab.url : newTab.url } };
          const curDoc = tid === SRC ? 'doc-1' : tid === NEW ? newDocId : 'doc-2';
          if (tid === NEW && switchDocOnProbe) newDocId = 'doc-3'; // R2-02b 触发点（与 docProbe catch-all 同款，幂等）
          if (!credNoDocId) row.documentId = curDoc;
          return [row];
        }
        if (func === injected.clickByRef) {
          inj.push({ func: 'click', tabId: tid });
          ruleArmed = true; // R3-02：点击已发生，此后第一次 siteRules 读取 = 新标签页的权限检查窗口
          if (clickSeq++ === 0) {
            queueMicrotask(() => {
              for (const f of [...listeners.created]) f({ id: NEW, openerTabId: SRC, url: '', title: '' });
              // deferNewTabComplete（R2-03a 评审复现时序）：complete 晚于点击工具返回才到
              // ——监听生命周期短于关联窗口时事件丢失，候选登记不出来
              if (!deferNewTabComplete) releaseNewTab();
            });
          }
          const r = clickReply;
          clickReply = { ok: true, clicked: '查看订单', url: orderUrl, heldNav: null }; // 后续点击默认成功
          return [{ result: { ...r } }];
        }
        if (func === injected.snapInteractive) {
          inj.push({ func: 'snap', tabId: tid });
          return [{
            result: tid === SRC
              ? { url: SHOP, title: '结算页', total: 1, truncated: false, items: [{ n: 1, tag: 'button', text: SUBMIT_WORD, path: 'html>body>button' }], tokens: { 'omx-1': 'tok-pay' } }
              : { url: orderUrl, title: orderTitle, total: 1, truncated: false, items: [{ n: 1, tag: 'button', text: '查看订单', path: 'html>body>button' }], tokens: { 'omx-1': 'tok-ord' } },
            documentId: tid === SRC ? 'doc-1' : 'doc-2',
          }];
        }
        if (func === injected.extractArticle) {
          // R3-02：审计带上定点注入的 documentIds——候选 / capture 读取绑定在哪个文档上一目了然
          inj.push({ func: 'article', tabId: tid, docIds: target.documentIds || null });
          const row = {
            result: tid === SRC
              ? { url: SHOP, title: '结算页', text: `请核对订单并点击${SUBMIT_WORD}。`, stats: { iframes: 0 } }
              : (siteFlipped && switchSiteOnRuleRead
                ? { url: newTab.url, title: newTab.title, text: R3_02_SENTINEL, stats: { iframes: 0 } } // 换站后的文档：禁站哨兵
                : { url: orderUrl, title: orderTitle, text: orderText, stats: { iframes: switchSiteAfterMainRead ? 1 : 0 } }),
          };
          if (!omitDocId) row.documentId = tid === SRC ? 'doc-1' : tid === NEW ? newDocId : 'doc-2'; // R2-02：回执带出实际执行的文档身份
          // R4-02：主帧读取成功后换站（评审复现步骤 3）——此刻起 NEW 的 tabs API 地址与文档
          // 身份指向禁站文档；后续无绑定的子帧采集（allFrames，无 documentIds 可失配）落在它上面
          if (tid === NEW && switchSiteAfterMainRead && newDocId !== 'blocked-doc') {
            newTab.url = 'https://blocked.test/lobby';
            newTab.title = '拦截站大厅';
            newDocId = 'blocked-doc';
          }
          return [row];
        }
        // R4-02：子帧正文采集（allFrames 注入，无 documentIds 绑定）——换站后 NEW 的子帧
        // 返回禁站哨兵（frameId 1；frameId 0 主帧行由 captureFrameRows 滤掉，给短文本即可）
        if (func === injected.extractFrameText) {
          inj.push({ func: 'frame', tabId: tid });
          return tid === NEW
            ? [{ frameId: 0, result: { url: newTab.url, text: '占位' } }, { frameId: 1, result: { url: newTab.url, text: R4_02_SENTINEL } }]
            : [{ frameId: 0, result: { url: SHOP, text: '占位' } }];
        }
        if (func === injected.overlayProbe) {
          inj.push({ func: 'overlay', tabId: tid });
          return [{ result: { maskCount: 0 } }];
        }
        // R2-03 S03：提交词命中位置探针——navLinkOnly 夹具模拟「正文命中全部来自导航链接」
        //（候选页正文/标题带提交词、但活 DOM 里词只在 <a> 文本里、标题没有）
        if (func === injected.navLinkProbe) {
          inj.push({ func: 'navlink', tabId: tid });
          const row = { result: tid === NEW && navLinkOnly ? { hit: true, navOnly: true } : { hit: true, navOnly: false } };
          if (!omitDocId) row.documentId = tid === SRC ? 'doc-1' : tid === NEW ? newDocId : 'doc-2';
          return [row];
        }
        if (func === injected.pageFacts) {
          inj.push({ func: 'facts', tabId: tid });
          return [{
            result: {
              ok: true, top: true, url: tid === SRC ? SHOP : orderUrl, signals: { ...SIGNALS },
              target: tid === SRC
                ? { kind: 'element', ok: true, tag: 'button', text: SUBMIT_WORD, cues: [SUBMIT_WORD], tabId: SRC, docId: 'doc-1', elemToken: 'tok-pay', gen: 1, desc: `按钮 ${SUBMIT_WORD}` }
                : { kind: 'element', ok: true, tag: 'button', text: '查看订单', cues: ['查看订单'], tabId: NEW, docId: 'doc-2', elemToken: 'tok-ord', gen: 1, desc: '按钮 查看订单' },
            },
            documentId: tid === SRC ? 'doc-1' : 'doc-2',
          }];
        }
        // 文档代次探针（probeDocId 注入 `() => true`）——按 target 返回该页 documentId。
        // R2-02：switchDocOnProbe 时基线探到旧代次后 NEW 立即换代（检查后换文档场景；触发点
        // 同时在 credProbe 分支——R3-02 起候选基线改从凭据来，未修复代码的基线探针仍走这里）
        inj.push({ func: 'docProbe', tabId: tid });
        const curDoc = tid === SRC ? 'doc-1' : tid === NEW ? newDocId : 'doc-2';
        if (tid === NEW && switchDocOnProbe) newDocId = 'doc-3';
        return [{ documentId: curDoc }];
      },
    },
  };
  // complete 事件的延迟释放（R2-03a：点击工具返回后才发 complete 的评审复现时序）
  const releaseNewTab = () => {
    for (const f of [...listeners.updated]) f(NEW, { status: 'complete', url: orderUrl, title: orderTitle });
  };
  return { SRC, NEW, SHOP, SUBMIT_WORD, listeners, removed, inj, srcTab, newTab,
    setClickReply: (r) => { clickReply = r; },
    releaseNewTab,
    closeNewTab: () => { newTabGone = true; },
    R4_02_SENTINEL };
};

test('验收 1i：生产链全闭环——真实点击经真实 tabs 事件登记候选 + 绑定探针，生产 gate 组合隐式跟随候选 tab，审批期 targetGen 失效拒绝执行', async () => {
  const clk = mkClock();
  const ORDER = 'https://vela.test/order?no=9';
  const fb = fakeBrowser({
    orderUrl: ORDER, orderTitle: '订单详情',
    orderText: '您的下一步操作已成功处理，订单已生成，预计 3 天送达。',
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  // 生产 gate 组合（chat-ui 同款）：resolveTarget → 状态袋 → gateTool → perm 判定。
  // permMode 可切换：前两幕 bypass（自动放行），审批失效幕 default（弹卡 → approve 制造审批间隙）。
  // 注意 deps 只认创建时的：每次 gate 现建一个 permGate（permMode 是闭包变量）
  let permMode = 'bypassPermissions';
  const seenGate = [];
  const approveCalls = [];
  // R2-02 顺修（评审四节）：执行面注入计数在「审批回调被走到」的瞬间采集快照——
  // 旧写法在整轮循环结束后才取快照再与自身比较，恒真，证明不了授权→复核拒绝间隙零注入
  const execInj = () => fb.inj.filter((x) => x.func === 'click' || x.func === 'overlay').length;
  let injAtApprove = null;
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    seenGate.push({ tool: tool.name, target });
    const pg = createPermGate({ getMode: () => permMode, isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const approve = async (req) => {
    approveCalls.push(req.tool.name);
    injAtApprove = execInj(); // 授权落定瞬间的执行面注入基线
    // 审批间隙（D2⑤ 复核的对象）：用户看卡期间目标失效（主帧换代 / 登录墙命中都会 bump）
    g.bumpTargetGen('doc-changed-during-approval');
    return true;
  };
  const readPage = byName('get_current_page');
  const tools = [
    byName('snapshot_interactive'),
    byName('click_element'),
    { ...readPage, run: async (a, ctx) => { seenGate.push({ tool: 'get_current_page@run', target: ctx.target || null }); return readPage.run(a, ctx); } },
  ];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 't1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 't2', name: 'click_element', arguments: { ref: '#1', on_new_tab: 'allow' } }] };
    if (turn === 3) { await drainProbes(g); return { toolCalls: [{ id: 't3', name: 'get_current_page', arguments: {} }] }; }
    if (turn === 4) { permMode = 'default'; return { toolCalls: [{ id: 't4', name: 'snapshot_interactive', arguments: { tab_id: 2 } }] }; }
    if (turn === 5) return { toolCalls: [{ id: 't5', name: 'click_element', arguments: { ref: '#2' } }] };
    return {};
  };

  // 第一幕点击回执明确成功（默认回执）——r43 R4-01 起，结构化拒绝（identity-changed 等）
  // = 明确未分发证明，不再被迟到候选探针冲销（旧第一幕的「回执说未执行、账本被冲销成
  // 成功」正是 R4-01 判定的缺陷；明确拒绝方向见下方 1i-R4 与 R4-01a/b 测试），M1 迟到
  // 冲销语义由 R2-01d（明确成功 + 快照验证失败 → 候选迟到冲销）继续承载
  const r = await runToolLoop({
    messages: [{ role: 'user', content: '下单并确认' }],
    tools, callModel, gate, approve, state: { navGuard: g }, maxSteps: 8,
  });
  assert.equal(r.stopReason, 'end');

  // ---- 第一幕：真实点击（allow）开出新页 → 真实 tabs 事件登记候选 → 绑定探针验证成功。
  // 点击回执明确成功——实例按成功回执结算，迟到候选证据与成功回执一致（不再承担冲销叙事）
  const cand = g.candidates[0];
  assert.ok(cand, '真实 tabs 事件登记了候选');
  assert.equal(cand.tabId, fb.NEW, '候选是点击开出的新标签页');
  assert.equal(cand.openerTabId, fb.SRC, 'opener 严格匹配源标签页');
  assert.equal(cand.source, 'tabs-event', '登记来源是真实 tabs 事件');
  assert.equal(cand.permissionState, 'granted', '探针权限检查通过后置 granted');
  assert.equal(cand.baseline.submitWord, fb.SUBMIT_WORD, '基线带点击目标文本（提交词）');
  assert.equal(cand.baseline.documentId, 'doc-2', '基线绑定登记时的文档代次');
  assert.equal(cand.actionIds.length, 1, '归属唯一（单 opener 单实例）');
  const clickAct = g.actions.get(cand.actionIds[0]);
  assert.equal(clickAct.kind, 'click', '归属到点击实例');
  assert.ok(cand.probes.some((p) => p.verdict === 'verified-success'), '绑定探针验证成功');
  assert.equal(clickAct.status, 'settled-success', '点击回执明确成功：实例按回执结算成功（r43 R4-01 起，明确拒绝不被迟到候选冲销——方向见 1i-R4 / R4-01a/b）');
  assert.equal(clickAct.receiptConclusion, 'verify-allowed', '证据资格状态挂账：明确成功允许候选验证');
  assert.equal(g.openFailures.size, 0, '键级失败同步解除（派生视图为空）');

  // ---- 第二幕：生产 gate 隐式解析跟随候选 tab——get_current_page 真实读到新页内容，旧页零动作
  const readCall = seenGate.find((x) => x.tool === 'get_current_page@run');
  assert.ok(readCall, '读页工具真实执行');
  assert.equal(readCall.target.tabId, fb.NEW, '执行 tab = 候选 tab');
  assert.equal(readCall.target.source, 'candidate', '目标来自候选提案（生产 resolveTarget 消费）');
  assert.ok(Number.isInteger(readCall.target.targetGen) && readCall.target.targetGen > 0, '候选目标带 targetGen');
  const gateRow = seenGate.find((x) => x.tool === 'get_current_page' && x.target);
  assert.equal(gateRow.target.tabId, fb.NEW, 'gate 解析与执行同一 tab');
  const readMsg = r.messages.filter((m) => m.role === 'tool' && m.name === 'get_current_page').at(-1);
  assert.ok(readMsg, '读页有工具回执');
  assert.ok(readMsg.content.includes('vela.test/order?no=9'), '真实读到的是候选页内容（订单页）');
  assert.ok(!readMsg.content.includes('vela.test/app/cart'), '不是旧任务页内容');

  // ---- 第三幕：审批期失效 → 执行前复核拒绝（真实 ask → approve 间隙里 bump 了 targetGen）
  assert.deepEqual(approveCalls, ['click_element'], '第三幕 click 走了真实审批路径（ask → approve）');
  assert.notEqual(injAtApprove, null, '审批回调真实被走到（执行面基线已采集）');
  const clickMsg = r.messages.filter((m) => m.role === 'tool' && m.name === 'click_element').at(-1);
  assert.ok(clickMsg, '第二次点击有工具回执');
  assert.ok(clickMsg.content.includes('目标标签页已切换或关闭，本次操作未执行'), '执行前复核拒绝：审批期 targetGen 已失效');
  assert.equal(execInj(), injAtApprove, '授权落定后零执行面注入（复核拒绝发生在注入之前，覆盖授权→拒绝间隙）');
  assert.equal(fb.inj.filter((x) => x.func === 'click').length, 1, '全程仅第一幕点击真实注入一次（被拒点击零注入）');

  const fin = await finishNavTurn(g, 'end');
  assert.deepEqual(fin, { terminal: 'completed' }, '候选闭环后正常收尾，不交还');
});

// r43 R4-01（点击方向）：点击回执结构化明确拒绝（identity-changed = 明确未分发证明）后，
// 迟到的候选探针成功不再冲销 pending_settle 失败实例、该候选撤销目标提案资格——承接 1i
// 改写前的第一幕场景（「回执说未执行、账本被冲销成成功」的旧语义按 R4-01 裁决废止）
test('验收 1i-R4：点击回执明确拒绝——失败不被迟到候选冲销、候选不提案、收尾交还', async () => {
  const clk = mkClock();
  const ORDER = 'https://vela.test/order?no=9';
  const fb = fakeBrowser({
    orderUrl: ORDER, orderTitle: '订单详情',
    orderText: '您的下一步操作已成功处理，订单已生成，预计 3 天送达。',
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('click_element')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 't1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 't2', name: 'click_element', arguments: { ref: '#1', on_new_tab: 'allow' } }] };
    return {};
  };
  // 点击回执给结构化明确拒绝——元素身份已变，点击未执行（明确未分发证明）
  fb.setClickReply({ ok: false, error: 'identity-changed', ref: 'omx-1' });
  const r = await runToolLoop({
    messages: [{ role: 'user', content: '下单并确认' }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');
  const clickMsg = r.messages.filter((m) => m.role === 'tool' && m.name === 'click_element').at(-1);
  assert.ok(clickMsg && clickMsg.isError, '明确拒绝按错误面返回');
  await drainProbes(g); // 迟到候选探针落定（真实 tabs 事件登记的候选照常探针）
  const cand = g.candidates[0];
  assert.ok(cand, '候选照常登记（候选登记链不受回执结论影响）');
  assert.ok(cand.probes.some((p) => p.verdict === 'verified-success'), '前置：迟到候选带成功证据');
  const clickAct = g.actions.get(cand.actionIds[0]);
  assert.equal(clickAct.kind, 'click', '归属到点击实例');
  assert.equal(clickAct.status, 'pending_settle', '明确未分发的失败保持在可恢复态（不被迟到候选冲销成 cleared）');
  assert.equal(clickAct.receiptConclusion, 'not-dispatched', '证据资格状态挂账：明确未分发');
  const prop = await g.proposeCandidateTarget({ taskId: g.taskId });
  assert.deepEqual(prop, { ...TARGET_INVALID }, '明确未分发实例的候选不得提案为目标');
  const fin = await finishNavTurn(g, 'end');
  assert.ok(fin && fin.terminal !== 'completed', `收尾不得 completed（失败交还，实得 ${JSON.stringify(fin)}）`);
});

test('验收 1i-M2：生产链登录墙阻断——候选探针判出登录墙即有范围阻断，生产 gate 不跟随被阻断候选，收尾交还', async () => {
  const clk = mkClock();
  const LOGIN = 'https://pay.test/login?next=%2Forder';
  const fb = fakeBrowser({
    orderUrl: LOGIN, orderTitle: '登录 - 统一认证平台',
    orderText: '您的提交订单请求需要验证身份，请先登录后继续。提交订单相关信息已保留。',
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const readPage = byName('get_current_page');
  const tools = [byName('snapshot_interactive'), byName('click_element'), readPage];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 'm1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 'm2', name: 'click_element', arguments: { ref: '#1', on_new_tab: 'allow' } }] };
    if (turn === 3) { await drainProbes(g); return { toolCalls: [{ id: 'm3', name: 'get_current_page', arguments: {} }] }; }
    return {};
  };
  // 与 1i 第一幕同款：点击回执结构化明确失败，主实例 pending_settle，等候选探针判定
  fb.setClickReply({ ok: false, error: 'identity-changed', ref: 'omx-1' });
  const r = await runToolLoop({
    messages: [{ role: 'user', content: '下单' }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');

  const cand = g.candidates[0];
  assert.ok(cand, '候选已由真实 tabs 事件登记');
  assert.ok(cand.probes.some((p) => p.verdict === 'login-wall'), '绑定探针判出登录墙');
  assert.equal(g.state, 'blocked', '登录墙立即进阻断态');
  const ev = g.blockedEvents.find((e) => e.origin === 'probe');
  assert.ok(ev, '有范围阻断事件（origin=probe）');
  assert.ok(ev.tabIds.has(fb.NEW), '阻断范围 = 候选 tab');
  const clickAct = g.actions.get(cand.actionIds[0]);
  assert.equal(clickAct.status, 'pending_settle', '登录墙证据不冲销失败实例');

  // 阻断候选不跟随：propose 拒绝，读页回退原任务页（结算页），登录页内容零出现
  const prop = await g.proposeCandidateTarget({ taskId: g.taskId });
  assert.deepEqual(prop, { ...TARGET_INVALID }, '有未闭合阻断的候选不提案');
  const readMsg = r.messages.filter((m) => m.role === 'tool' && m.name === 'get_current_page').at(-1);
  assert.ok(readMsg, '读页有工具回执');
  assert.ok(!readMsg.content.includes('请先登录'), '被阻断的登录页内容不给模型');
  assert.ok(readMsg.content.includes('vela.test/app/cart'), '读页回退到原任务页');

  const fin = await finishNavTurn(g, 'end');
  assert.equal(fin.terminal, 'returned', '阻断态收尾交还');
  const obj = JSON.parse(fin.message);
  assert.equal(obj.step, '任务在阻断状态下收尾', '登录墙交还文案（非「操作结果未得到确认」）');
});

// ---------- 验收 R2-01：提交路径候选链（type_text submit → Enter 开新页） ----------
// 评审 R2-01：PRD M1 指定正例载体是「允许存活的自发结果页」（type_text submit 提交验证
// 路径），此前增量只在 click_element 接了候选管线。三处缺口各自钉死：① 归属索引不认
// 提交语义输入实例（账本级）；② 候选成功不结算仍在待验证的提交记录（账本级）；③ 生产
// 链整体断链（真实 type_text → Enter → 新页 → 原页验证失败 → 新页成功 → completed）。
// 提交语义按账本身份认（B10 的 `submit ` 前缀，SUBMIT_KEY_PREFIX 单源），归属边界
// （普通代输入 / read / wait 不认、双 owner 仍 ambiguous）不放宽。

test('验收 R2-01a：提交语义输入实例纳入候选归属——原页验证失败在前、新页候选迟到成功，完整冲销', async () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const ledgerKey = 'submit type_text #1';
  const a1 = g.armAction({ retryKey: ledgerKey, kind: 'type', tabId: 1, gen: 0 });
  g.settleAction(a1.actionId, 'dispatched');
  g.expectSubmit({ tabId: 1, key: ledgerKey, baseline: { submitWord: 'vela 协议', title: '搜索页', chars: 120, nodes: 30 }, actionId: a1.actionId });
  clk.advance(50);
  // 原页快照验证失败先行（生产链走 noteSnapshot：消费待验证记录 + 失败入账 + 实例进可恢复态）
  g.noteSnapshot({ tabId: 1, docId: 'doc-1', verify: [{ actionId: a1.actionId, key: ledgerKey, ok: false, evidence: '原页已跳转，基线不符' }] });
  assert.equal(inst(g, a1.actionId).status, 'pending_settle', '原页验证失败 → 窗口可恢复态');
  assert.equal(g.pendingFor(1).length, 0, '验证失败消费了待验证提交记录');
  const c = candidate(g, { tabId: 2, submitWord: 'vela 协议' }); // 新页迟到发现（tabs 事件）
  assert.deepEqual(c.actionIds, [a1.actionId], '归属索引纳入提交语义输入实例（修复点①）');
  const v = probeOk(g, c, { url: 'https://vela.test/results?q=vela%20协议', title: 'vela 协议 - 搜索', text: 'vela 协议 的搜索结果 约 1,234 条。' });
  assert.equal(v.verdict, 'verified-success');
  assert.equal(inst(g, a1.actionId).status, 'cleared', '迟到新页成功冲销可恢复态（M1 正例载体闭环）');
  assert.equal(g.openFailures.size, 0, '键级失败同步解除（开放性由实例证据治理）');
  const res = await g.settleAsync('end');
  assert.deepEqual(res, { terminal: 'completed' }, '窗口内迟到证据：正常收尾不交还');
});

test('验收 R2-01b：候选成功先于原页复核——仍在待验证的提交记录由候选证据结算', async () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const ledgerKey = 'submit type_text #1';
  const a1 = g.armAction({ retryKey: ledgerKey, kind: 'type', tabId: 1, gen: 0 });
  g.settleAction(a1.actionId, 'dispatched');
  g.expectSubmit({ tabId: 1, key: ledgerKey, baseline: { submitWord: 'vela 协议' }, actionId: a1.actionId });
  assert.equal(g.pendingFor(1).length, 1, '待验证提交记录在账（原页还没复核）');
  clk.advance(100);
  const c = candidate(g, { tabId: 2, submitWord: 'vela 协议' });
  const v = probeOk(g, c, { url: 'https://vela.test/results?q=vela%20协议', title: 'vela 协议 - 搜索', text: 'vela 协议 的搜索结果 约 1,234 条。' });
  assert.equal(v.verdict, 'verified-success');
  assert.equal(g.pendingFor(1).length, 0, '候选成功结算待验证提交记录（修复点②：不再滞留等下一次快照）');
  assert.equal(inst(g, a1.actionId).status, 'settled-success', 'dispatched → settled-success（唯一可冲销态）');
  g.recordAttempt(ledgerKey, true, 1, a1.actionId); // 原页验证迟到失败（终态实例）
  const rec = g.attempts.get(ledgerKey);
  assert.ok(rec && rec.count === 0 && rec.lastFailed === false, '终态实例的迟到失败整体跳过（不重新记账，1k 同款）');
  assert.equal(g.openFailures.size, 0, '键级账本不被陈旧证据改写');
  const res = await g.settleAsync('end');
  assert.deepEqual(res, { terminal: 'completed' });
});

test('验收 R2-01c：归属边界不放宽——普通代输入 / read / wait 不进候选归属，双 owner 仍 ambiguous 不冲销', () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const plain = g.armAction({ retryKey: 'type_text #1', kind: 'type', tabId: 1, gen: 0 }); // 不带 submit 身份
  g.settleAction(plain.actionId, 'dispatched');
  const rd = g.armAction({ retryKey: 'read_tab id:9', kind: 'read', tabId: 1, gen: 0 });
  g.settleAction(rd.actionId, 'dispatched');
  const wt = g.armAction({ retryKey: 'wait_text 完成', kind: 'wait', tabId: 1, gen: 0 });
  g.settleAction(wt.actionId, 'dispatched');
  const c = candidate(g, { tabId: 2, submitWord: 'vela 协议' });
  assert.deepEqual(c.actionIds, [], '非提交动作类不进归属（含不带 submit 身份的 type）');

  const g2 = mkGuard(mkClock());
  const sub = g2.armAction({ retryKey: 'submit type_text #1', kind: 'type', tabId: 1, gen: 0 });
  g2.settleAction(sub.actionId, 'dispatched');
  const cl = clickInst(g2, { key: 'click_element #2', tabId: 1 });
  const c2 = candidate(g2, { tabId: 2, submitWord: 'vela 协议' });
  assert.equal(g2.candidates.at(-1).ambiguous, true, '提交 type + click 同 opener：归属索引 ≥2 → ambiguous（冻结口径不变）');
  probeOk(g2, c2);
  assert.equal(inst(g2, sub.actionId).status, 'dispatched', 'ambiguous 不冲销提交实例');
  assert.equal(inst(g2, cl.actionId).status, 'dispatched', 'ambiguous 不冲销点击实例');
});

// 提交路径假浏览器：typeByRef 注入按固定成功回执（带基线）；新标签页事件由 emitNewTab()
// 手动触发（评审复现时序——原页验证失败先行、候选迟到），探针读新页正文
const fakeTypeBrowser = ({ query, orderUrl, orderTitle, orderText,
  // R3-01：写入注入挂起回调 + 宏任务放行 + 未知回执——复现「候选探针先于写入回执」时序：
  // onTypeInject 在写入注入发出时同步调用（测试在此时机 emitNewTab），typeStallMs>0 让注入
  // 回执晚一个宏任务到达（微任务里的候选探针链先跑完），typeDispatchUnknown 让回执带
  // dispatch-unknown 标志
  onTypeInject = null, typeStallMs = 0, typeDispatchUnknown = false,
  // R4-01：写入回执明确拒绝（identity-changed 等 = 本次输入未执行的未分发证明）——复现
  // 「拒绝先到 / 候选先到」两方向的迟到候选冲销与目标提案资格
  typeRefusal = null,
  // R4-01：新页探针延迟（毫秒，只作用于 NEW 页的正文采集）——复现「候选在注入期间登记、
  // 探针晚于拒绝回执才返回」的迟到证据时序（评审复现步骤 3）
  probeStallMs = 0,
  // R4-03：创建事件与加载完成事件分离——emitNewTab() 只发 onCreated，complete 由
  // releaseNewTab() 手动补发（评审要求覆盖「加载完成晚于旧 9s 上限」的迟到时序）
  deferNewTabComplete = false }) => {
  const SRC = 1, NEW = 2;
  const SHOP = 'https://vela.test/search'; // 源页（搜索框所在页；路径与提交词都避开红线词表）
  const SIGNALS = { password: false, otpInputs: 0, oneCharInputs: 0, cardNumber: false };
  const listeners = { created: [], updated: [] };
  const inj = [];
  let origPageChanged = false; // Enter 后原页跳走 / 内容漂移：下一次 SRC 快照验证按失败回
  let emitted = false;
  const srcTab = { id: SRC, url: SHOP, title: '搜索页', windowId: 1, status: 'complete', active: true };
  const newTab = { id: NEW, url: orderUrl, title: orderTitle, windowId: 1, status: 'complete', openerTabId: SRC, active: false };
  const emitNewTab = () => {
    if (emitted) return;
    emitted = true;
    for (const f of [...listeners.created]) f({ id: NEW, openerTabId: SRC, url: '', title: '' });
    if (!deferNewTabComplete) for (const f of [...listeners.updated]) f(NEW, { status: 'complete', url: orderUrl, title: orderTitle });
  };
  const releaseNewTab = () => {
    for (const f of [...listeners.updated]) f(NEW, { status: 'complete', url: orderUrl, title: orderTitle });
  };
  globalThis.chrome = {
    storage: { local: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    tabs: {
      query: async () => [srcTab],
      get: async (id) => {
        const t = id === SRC ? srcTab : id === NEW ? newTab : null;
        if (!t) throw new Error(`No tab with id: ${id}`);
        return { ...t };
      },
      remove: async () => {},
      onCreated: { addListener: (f) => listeners.created.push(f), removeListener: (f) => { listeners.created = listeners.created.filter((x) => x !== f); } },
      onUpdated: { addListener: (f) => listeners.updated.push(f), removeListener: (f) => { listeners.updated = listeners.updated.filter((x) => x !== f); } },
    },
    scripting: {
      executeScript: async ({ target, func, args = [] }) => {
        const tid = target.tabId;
        // R2-02：documentIds 定点注入与 Chrome 同语义——失配（文档已换代）直接报错且不执行
        if (target.documentIds && target.documentIds.length) {
          const cur = tid === SRC ? 'doc-1' : tid === NEW ? 'doc-2' : null;
          if (!target.documentIds.includes(cur)) throw new Error(`No frame with documentId ${target.documentIds[0]}`);
        }
        // R3-02：读取凭据探针（injected.credProbe）——allow 候选登记的凭据源（type 路径同款）
        if (func === injected.credProbe) {
          inj.push({ func: 'cred', tabId: tid });
          return [{ result: { url: tid === SRC ? srcTab.url : newTab.url }, documentId: tid === SRC ? 'doc-1' : 'doc-2' }];
        }
        if (func === injected.typeByRef) {
          inj.push({ func: 'type', tabId: tid });
          if (onTypeInject) { try { onTypeInject(); } catch { /* 测试钩子异常不打断注入 */ } }
          const row = typeRefusal
            ? { ok: false, error: typeRefusal }
            : { ok: true, typedLen: query.length, baseline: { title: '搜索页', chars: 120, nodes: 30 } };
          if (!typeRefusal && typeDispatchUnknown) row.dispatchState = 'dispatch-unknown';
          if (typeStallMs > 0) return new Promise((res) => setTimeout(() => res([{ result: row }]), typeStallMs));
          return [{ result: row }];
        }
        if (func === injected.snapInteractive) {
          inj.push({ func: 'snap', tabId: tid });
          const base = tid === SRC
            ? { url: SHOP, title: origPageChanged ? '结果页' : '搜索页', total: 1, truncated: false, items: [{ n: 1, tag: 'input', text: '', path: 'html>body>input' }], tokens: { 'omx-1': 'tok-search' } }
            : { url: orderUrl, title: orderTitle, total: 1, truncated: false, items: [{ n: 1, tag: 'button', text: '查看订单', path: 'html>body>button' }], tokens: { 'omx-1': 'tok-ord' } };
          const verifies = args[1];
          if (tid === SRC && Array.isArray(verifies) && verifies.length) {
            // R3-03a：页面没变 → 核对成功回 ok:true（R2-01d 的失败路径不变：origPageChanged → ok:false）
            base.verifies = verifies.map((v) => ({ actionId: v.actionId, key: v.key, ok: !origPageChanged, evidence: origPageChanged ? '原页已跳转，基线不符' : '' }));
          }
          return [{ result: base, documentId: tid === SRC ? 'doc-1' : 'doc-2' }];
        }
        if (func === injected.extractArticle) {
          inj.push({ func: 'article', tabId: tid });
          const articleRow = [{
            result: tid === SRC
              ? { url: SHOP, title: '搜索页', text: `在搜索框输入并提交${query}。`, stats: { iframes: 0 } }
              : { url: orderUrl, title: orderTitle, text: orderText, stats: { iframes: 0 } },
            documentId: tid === SRC ? 'doc-1' : 'doc-2', // R2-02：回执带出实际执行的文档身份
          }];
          if (tid === NEW && probeStallMs > 0) return new Promise((res) => setTimeout(() => res(articleRow), probeStallMs));
          return articleRow;
        }
        if (func === injected.overlayProbe) {
          inj.push({ func: 'overlay', tabId: tid });
          return [{ result: { maskCount: 0 } }];
        }
        // R2-03 S03：提交词命中位置探针——夹具页词在正文里（链接外也有），navOnly=false
        if (func === injected.navLinkProbe) {
          inj.push({ func: 'navlink', tabId: tid });
          return [{ result: { hit: true, navOnly: false }, documentId: tid === SRC ? 'doc-1' : 'doc-2' }];
        }
        if (func === injected.pageFacts) {
          inj.push({ func: 'facts', tabId: tid });
          return [{
            result: {
              ok: true, top: true, url: tid === SRC ? SHOP : orderUrl, signals: { ...SIGNALS },
              // type_text 的探针绑定从顶层行 result.probe 取（bind = { tabId, docId, elemToken, gen, desc }，
              // runtime probeBindOf 贯穿给执行端复核）；target 槽位对 type 装的是待输入文本线索
              probe: tid === SRC
                ? { ok: true, elemToken: 'tok-search', desc: '输入框 搜索' }
                : { ok: true, elemToken: 'tok-ord', desc: '按钮 查看订单' },
              target: tid === SRC ? query : '查看订单',
            },
            documentId: tid === SRC ? 'doc-1' : 'doc-2',
          }];
        }
        // 文档代次探针（probeDocId 注入 `() => true`）
        inj.push({ func: 'docProbe', tabId: tid });
        return [{ documentId: tid === SRC ? 'doc-1' : 'doc-2' }];
      },
    },
  };
  // R3-03：暴露监听器账（观察护栏正常收敛 → 两表归零；修复前 finishAwait 抛错监听器残留）
  return { SRC, NEW, SHOP, listeners, emitNewTab, releaseNewTab, inj, setOrigPageChanged: (v) => { origPageChanged = v; } };
};

// 提交路径的探针排空与通用 drainProbes 同一实现（R2-03 起点击 allow 也挂生命周期探针）
const drainProbesType = drainProbes;

test('验收 R2-01d：生产链全闭环——真实 type_text submit 经真实 tabs 事件登记候选（提交词基线），原页快照验证失败在前、新页候选探针成功在后完整冲销，收尾正常完成', async () => {
  const clk = mkClock();
  const QUERY = 'vela 协议';
  const ORDER = 'https://vela.test/results?q=vela%20协议';
  const fb = fakeTypeBrowser({
    query: QUERY, orderUrl: ORDER, orderTitle: 'vela 协议 - 搜索',
    orderText: `「${QUERY}」的搜索结果 约 1,234 条。`,
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('type_text')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 'p1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 'p2', name: 'type_text', arguments: { ref: 1, text: QUERY, submit: true } }] };
    // Enter 开出的新页此刻才被 tabs 事件发现（评审复现时序：原页验证失败在前、候选在后）
    if (turn === 3) { fb.setOrigPageChanged(true); return { toolCalls: [{ id: 'p3', name: 'snapshot_interactive', arguments: { tab_id: 1 } }] }; }
    if (turn === 4) { fb.emitNewTab(); await drainProbesType(g); return {}; }
    return {};
  };
  const r = await runToolLoop({
    messages: [{ role: 'user', content: `搜索 ${QUERY} 并确认结果` }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 8,
  });
  assert.equal(r.stopReason, 'end');

  const typeMsg = r.messages.filter((m) => m.role === 'tool' && m.name === 'type_text').at(-1);
  assert.ok(typeMsg, 'type_text 有工具回执');
  assert.ok(typeMsg.content.includes('按回车提交'), '回执面不变：提交语义照旧回执、Enter 不作证据');

  const cand = g.candidates[0];
  assert.ok(cand, '真实 tabs 事件登记了候选（修复点③：提交注入前挂了候选观察）');
  assert.equal(cand.tabId, fb.NEW, '候选是 Enter 开出的新标签页');
  assert.equal(cand.openerTabId, fb.SRC, 'opener 严格匹配源标签页');
  assert.equal(cand.source, 'tabs-event', '登记来源是真实 tabs 事件');
  assert.equal(cand.permissionState, 'granted', '探针权限检查通过后置 granted');
  assert.equal(cand.baseline.submitWord, QUERY, '基线带提交词（键入文本）');
  assert.equal(cand.baseline.documentId, 'doc-2', '基线绑定登记时的文档代次');
  assert.equal(cand.actionIds.length, 1, '归属唯一（单 opener 单实例）');
  const typeAct = g.actions.get(cand.actionIds[0]);
  assert.equal(typeAct.kind, 'type', '归属到输入实例');
  assert.ok(String(typeAct.retryKey).startsWith('submit '), '提交语义按账本身份（B10 前缀）');
  assert.ok(cand.probes.some((p) => p.verdict === 'verified-success'), '绑定探针验证成功');
  assert.equal(typeAct.status, 'cleared', 'M1：原页验证失败进可恢复态后被候选探针迟到冲销');
  assert.equal(g.pendingFor(1).length, 0, '待验证提交记录已消费（原页验证失败路径）');
  assert.ok(g.detour.attempts.some((a) => a.outcome === 'submit-verify-failed'), '原页验证失败的绕路明细保留（记账不丢）');
  assert.equal(g.openFailures.size, 0, '键级失败同步解除');
  assert.deepEqual(g.deriveLedger().openFailures, new Set(), '派生视图：未解除失败实例集合为空');

  const fin = await finishNavTurn(g, 'end');
  assert.deepEqual(fin, { terminal: 'completed' }, '提交候选链闭环后正常收尾，不交还');
});

// ---------- 验收 R2-03：候选观察生命周期 / 目标提案归属 / 生产探针真实内容证据 ----------

test('验收 R2-03a：allow 候选观察生命周期长于工具调用——complete 晚于点击返回才到（评审复现），候选照常登记、目标提案照常跟随', async () => {
  const clk = mkClock();
  const ORDER = 'https://vela.test/order?no=9';
  const fb = fakeBrowser({
    orderUrl: ORDER, orderTitle: '订单详情',
    orderText: '您的下一步操作已成功处理，订单已生成，预计 3 天送达。',
    deferNewTabComplete: true, // 新页在点击期间创建、complete 在工具返回后才发（监听已摘则事件丢失）
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('click_element')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 't1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 't2', name: 'click_element', arguments: { ref: '#1', on_new_tab: 'allow' } }] };
    return {};
  };
  const r = await runToolLoop({
    messages: [{ role: 'user', content: '下单并确认' }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');
  // complete 现在才到（评审复现：到达时监听数量为 0、候选数量为 0）
  fb.releaseNewTab();
  await drainProbesType(g);

  const cand = g.candidates[0];
  assert.ok(cand, '候选已登记（修复点①：观察生命周期长于工具调用，complete 迟到不丢事件）');
  assert.equal(cand.tabId, fb.NEW, '候选是点击开出的新标签页');
  assert.equal(cand.source, 'tabs-event', '登记来源是真实 tabs 事件');
  assert.equal(cand.permissionState, 'granted', '探针权限检查通过后置 granted');
  assert.equal(cand.actionIds.length, 1, '归属唯一');
  assert.ok(cand.probes.some((p) => p.verdict === 'verified-success'), '绑定探针验证成功');

  const prop = await g.proposeCandidateTarget({ taskId: g.taskId });
  assert.equal(prop.tabId, fb.NEW, '目标提案跟随候选页（有效且唯一归属）');
  const fin = await finishNavTurn(g, 'end');
  assert.deepEqual(fin, { terminal: 'completed' }, '正常收尾');
});

test('验收 R2-03b：目标提案要求有效且唯一归属——零归属候选（探针成功 + granted）不得提案', async () => {
  const g = mkGuard(mkClock());
  // 零归属：候选的 opener 上没有任何在途动作（owners=[]，不 ambiguous 但无有效归属）
  const c = g.noteCandidate({ tabId: 2, openerTabId: 9, source: 'tabs-event', baseline: { submitWord: '下一步', documentId: 42 } });
  assert.deepEqual(c.actionIds, [], '前置：候选零归属');
  g.noteCandidatePermission(c.candidateId, true);
  probeOk(g, c);
  // 零归属候选不该成为目标页——它不是任何已记账动作的结果
  const prop = await g.proposeCandidateTarget({ taskId: 'T' });
  assert.deepEqual(prop, { ...TARGET_INVALID }, '修复点②：零归属候选不提案（不再只排除 ambiguous）');

  // 对照：有效且唯一归属的候选照常提案
  const g2 = mkGuard(mkClock());
  const a = clickInst(g2, { key: 'click_element #1', tabId: 1 });
  const c2 = candidate(g2, { tabId: 2 });
  assert.equal(g2.candidates.at(-1).ambiguous, false, '前置：归属唯一');
  g2.noteCandidatePermission(c2.candidateId, true);
  probeOk(g2, c2);
  const prop2 = await g2.proposeCandidateTarget({ taskId: 'T2' });
  assert.equal(prop2.tabId, 2, '唯一归属候选照常提案');
  assert.equal(prop2.proposedByActionId, a.actionId, '提案携带归属动作');
});

test('验收 R2-03c：生产探针真实采集命中位置——提交词命中全部来自导航链接时不算结果页证据，保守交还', async () => {
  // 新页是导航菜单页：正文文本带提交词（extractArticle 兜底整页文本），但活 DOM 里词只在
  // <a> 文本里、标题没有——真实探针应报告 navOnly=true，classifyContentEvidence 据此判证据不足
  const clk = mkClock();
  const fb = fakeBrowser({
    orderUrl: 'https://vela.test/menu', orderTitle: '站内导航',
    orderText: '导航：下一步 · 我的订单 · 首页 · 帮助',
    navLinkOnly: true,
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('click_element')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 't1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 't2', name: 'click_element', arguments: { ref: '#1', on_new_tab: 'allow' } }] };
    return {};
  };
  // 点击回执给明确失败（页面实际跳走、扩展读回执丢失的形态）——实例进可恢复态，
  // 等候选证据冲销；证据不足则保守保留失败
  fb.setClickReply({ ok: false, error: 'identity-changed', ref: 'omx-1' });
  const r = await runToolLoop({
    messages: [{ role: 'user', content: '进入下一步' }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');
  await drainProbesType(g);

  const cand = g.candidates[0];
  assert.ok(cand, '候选已登记（tabs 事件链不受影响）');
  assert.ok(cand.probes.length >= 1, '绑定探针跑过');
  assert.equal(cand.probes.at(-1).verdict, 'insufficient', '修复点③：导航链接命中不算结果页证据（不再恒 hitIsNavLink:false）');
  const clickAct = g.actions.get(cand.actionIds[0]);
  assert.equal(clickAct.status, 'pending_settle', '证据不足：可恢复态保守保留（不误冲销）');
  const prop = await g.proposeCandidateTarget({ taskId: g.taskId });
  assert.deepEqual(prop, { ...TARGET_INVALID }, '无 verified-success 证据的候选不提案');
  const fin = await finishNavTurn(g, 'end');
  assert.equal(fin.terminal, 'returned', '证据不足保守交还（提交词只在导航链接里的新页不是完成证据）');
});

// R2-02①：capture 读取与候选登记统一权限决策——网站被禁止时新标签页零读取（kickCandidate
// 内部的检查只挡登记，挡不住外层独立的 readTab；旧世界禁站页面照样收到 extractArticle 注入、
// 工具结果带正文）
test('验收 R2-02a：禁止站点的候选页零读取——capture 读取前查网站规则，禁站不注入不进结果', async () => {
  const clk = mkClock();
  const fb = fakeBrowser({
    orderUrl: 'https://vela.test/order?no=9', orderTitle: '订单详情',
    orderText: 'R2-02a 独有正文标记：订单已生成。您的下一步操作已成功处理。',
    siteRuleBlock: true, // vela.test 被禁止（生产 site-rules 模块经假存储现读）
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('click_element')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 't1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 't2', name: 'click_element', arguments: { ref: '#1' } }] }; // 默认 capture
    return {};
  };
  const r = await runToolLoop({
    messages: [{ role: 'user', content: '下单并确认' }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');
  const articleOnNew = fb.inj.filter((x) => x.func === 'article' && x.tabId === fb.NEW).length;
  assert.equal(articleOnNew, 0, '禁站页面零 extractArticle 注入（旧世界 capture 外层 readTab 照读）');
  const clickMsg = r.messages.filter((m) => m.role === 'tool' && m.name === 'click_element').at(-1);
  assert.ok(clickMsg, '点击有工具回执');
  assert.ok(!clickMsg.content.includes('R2-02a 独有正文标记'), '禁站正文不进工具结果');
  assert.ok(clickMsg.content.includes('已被禁止'), '回执说明禁站没有读取');
  assert.equal(g.candidates.length, 0, '禁站不登记候选');
  const fin = await finishNavTurn(g, 'end');
  assert.equal(fin.terminal, 'completed', '点击本身成功（禁站只拦读取，不算点击失败）');
});

// R2-02②：候选探针读取定点到登记时绑定的文档（documentIds 注入）——权限检查通过后文档
// 换代，注入落不进新文档、读取零发生（旧世界按 tabId 注入，读取落在没被检查过的新文档上）
test('验收 R2-02b：检查后换文档——候选读取定点基线文档，换代后零注入零证据', async () => {
  const clk = mkClock();
  const fb = fakeBrowser({
    orderUrl: 'https://vela.test/order?no=9', orderTitle: '订单详情',
    orderText: '您的下一步操作已成功处理，订单已生成，预计 3 天送达。',
    switchDocOnProbe: true, // 基线代次探到 doc-2 后 NEW 立即换代到 doc-3
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('click_element')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 't1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 't2', name: 'click_element', arguments: { ref: '#1', on_new_tab: 'allow' } }] };
    return {};
  };
  fb.setClickReply({ ok: false, error: 'identity-changed', ref: 'omx-1' });
  const r = await runToolLoop({
    messages: [{ role: 'user', content: '下单并确认' }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');
  await drainProbesType(g);
  const cand = g.candidates[0];
  assert.ok(cand, '候选照常登记（换代前的文档绑住了基线）');
  assert.equal(cand.baseline.documentId, 'doc-2', '基线绑定登记时的文档代次');
  const articleAll = fb.inj.filter((x) => x.func === 'article').length;
  assert.equal(articleAll, 0, '换代后零读取（旧世界按 tabId 注入，正文读落在换代后的新文档上）');
  assert.ok(!cand.probes.some((p) => p.verdict === 'verified-success'), '换代文档上没有证据可收');
  const clickAct = g.actions.get(cand.actionIds[0]);
  assert.equal(clickAct.status, 'pending_settle', '证据零发生：实例保守保留');
  const prop = await g.proposeCandidateTarget({ taskId: g.taskId });
  assert.deepEqual(prop, { ...TARGET_INVALID }, '换文档候选不提案');
});

// R2-02③：复核身份无法证明拒收——读取回执带不出 documentId 时证据不收（旧世界只在两边
// 都非空时比较，空值照收、误判 verified-success 冲销失败实例）
test('验收 R2-02c：复核探测身份无法证明——回执缺 documentId 时证据拒收，不冲销', async () => {
  const clk = mkClock();
  const fb = fakeBrowser({
    orderUrl: 'https://vela.test/order?no=9', orderTitle: '订单详情',
    orderText: '您的下一步操作已成功处理，订单已生成，预计 3 天送达。',
    omitDocId: true, // 读取回执不带 documentId（身份无法证明）
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('click_element')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 't1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 't2', name: 'click_element', arguments: { ref: '#1', on_new_tab: 'allow' } }] };
    return {};
  };
  fb.setClickReply({ ok: false, error: 'identity-changed', ref: 'omx-1' });
  const r = await runToolLoop({
    messages: [{ role: 'user', content: '下单并确认' }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');
  await drainProbesType(g);
  const cand = g.candidates[0];
  assert.ok(cand, '候选照常登记');
  assert.equal(fb.inj.filter((x) => x.func === 'article' && x.tabId === fb.NEW).length, 1, '读取发生在绑定的基线文档上（定点注入成功一次）');
  assert.ok(cand.probes.length >= 1, '探针回写发生过');
  assert.equal(cand.probes.at(-1).verdict, 'doc-changed', '身份无法证明 → 拒收（旧世界误判 verified-success）');
  const clickAct = g.actions.get(cand.actionIds[0]);
  assert.equal(clickAct.status, 'pending_settle', '证据拒收：失败实例不冲销（旧世界被误冲销）');
  const prop = await g.proposeCandidateTarget({ taskId: g.taskId });
  assert.deepEqual(prop, { ...TARGET_INVALID }, '身份无法证明的候选不提案');
  const fin = await finishNavTurn(g, 'end');
  assert.equal(fin.terminal, 'returned', '无有效证据 → 保守交还');
});

// r43 R4-02（读取链第二次注入）：capture 凭据路径的主帧定点读取成立（R3-02 修法）之后，
// 读取链还有第二次注入——readTab 见到主帧回执 stats.iframes>0 就调无绑定的 captureFrameRows
//（allFrames，无 documentIds 可失配）。主帧读取成功后标签页换站到禁站，子帧采集跨文档
// 命中禁站、哨兵正文进工具结果。修复：凭据在场一律跳过无绑定子帧采集（专用主帧读取），
// 普通 read_tab 的跨帧能力不变
test('验收 R4-02：capture 主帧读取成功后换站——子帧采集零注入、禁站哨兵零泄漏', async () => {
  const clk = mkClock();
  const ORDER = 'https://vela.test/order?no=9';
  const fb = fakeBrowser({
    orderUrl: ORDER, orderTitle: '订单详情',
    orderText: '您的下一步操作已成功处理，订单已生成，预计 3 天送达。',
    switchSiteAfterMainRead: true, // 主帧（凭据文档 doc-2）读取成功后 NEW 换站 blocked.test，子帧带禁站哨兵
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('click_element')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 't1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 't2', name: 'click_element', arguments: { ref: '#1', on_new_tab: 'capture' } }] };
    return {};
  };
  const r = await runToolLoop({
    messages: [{ role: 'user', content: '下单并看一眼订单页' }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');
  const clickMsg = r.messages.filter((m) => m.role === 'tool' && m.name === 'click_element').at(-1);
  assert.ok(clickMsg && !clickMsg.isError, 'capture 点击正常返回');
  // 前置：主帧读取发生在凭据文档上（定点 doc-2、一次），换站发生在主帧读取之后
  const arts = fb.inj.filter((x) => x.func === 'article' && x.tabId === fb.NEW);
  assert.equal(arts.length, 1, '主帧读取一次（capture 凭据定点）');
  assert.deepEqual(arts[0].docIds, ['doc-2'], '主帧读取定点凭据文档');
  assert.ok(String(fb.newTab.url).startsWith('https://blocked.test/'), '前置：主帧读取成功后标签页已换站（blocked.test）');
  // R4-02：换站后的子帧采集零注入（无绑定 allFrames 不再发生）
  assert.equal(fb.inj.filter((x) => x.func === 'frame').length, 0, '凭据路径跳过无绑定子帧采集：换站后零注入');
  assert.ok(!clickMsg.content.includes('禁站子帧正文哨兵'), '禁站哨兵零泄漏（工具结果不含跨文档正文）');
  assert.ok(clickMsg.content.includes('订单已生成'), '工具结果仍是凭据文档的主帧正文');
  const fin = await finishNavTurn(g, 'end');
  assert.deepEqual(fin, { terminal: 'completed' }, '收尾正常完成');
});

// R3-02①：capture 外层竞态——规则查询瞬间换站。旧世界：外层先按 tabs API 取地址、异步查
// 网站规则、然后无绑定 readTab（只认 tabId）——两段 await 窗口之间 NEW 换到禁站文档，禁站
// 正文进工具结果、kickCandidate 也把禁站文档绑成基线。修复后：读取凭据（url + documentId
// 同一次注入带回）先于一切判定，判定针对凭据 URL，读取定点凭据文档——换站后凭据文档已
// 不在，documentIds 定点注入失配，零读取零注入
test('验收 R3-02a：capture 读取凭据——规则查询期间换站，禁站文档零注入零泄漏', async () => {
  const clk = mkClock();
  const ORDER = 'https://vela.test/order?no=9';
  const fb = fakeBrowser({
    orderUrl: ORDER, orderTitle: '订单详情',
    orderText: '您的下一步操作已成功处理，订单已生成，预计 3 天送达。',
    switchSiteOnRuleRead: true, // siteRules 读取瞬间 NEW 换到禁站 blocked.test / blocked-doc
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('click_element')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 't1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 't2', name: 'click_element', arguments: { ref: '#1' } }] }; // 默认 capture
    return {};
  };
  const r = await runToolLoop({
    messages: [{ role: 'user', content: '下单并确认' }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');
  await drainProbesType(g);
  const articleOnNew = fb.inj.filter((x) => x.func === 'article' && x.tabId === fb.NEW);
  assert.equal(articleOnNew.length, 0, `换站窗口的禁站文档零 extractArticle 注入（实际 ${JSON.stringify(articleOnNew)}）`);
  const clickMsg = r.messages.filter((m) => m.role === 'tool' && m.name === 'click_element').at(-1);
  assert.ok(clickMsg, '点击有工具回执');
  assert.ok(!clickMsg.content.includes('R3-02 禁站正文哨兵'), '禁站正文不进工具结果');
  assert.ok(!clickMsg.content.includes('blocked.test'), '禁站地址不进工具结果');
  const fin = await finishNavTurn(g, 'end');
  assert.equal(fin.terminal, 'completed', '点击本身成功（凭据失配只拦读取，不算点击失败）');
});

// R3-02②：allow 候选登记的检查期间同站换代。旧世界：检查（getSiteState await）之后才
// probeDocId 取基线——基线绑到换代后的新文档上，定点读取「精确」命中没被检查过的文档。
// 修复后：凭据先于检查，基线 = 凭据文档；检查期间换代 → 定点注入失配，零读取零证据
test('验收 R3-02b：allow 候选凭据——检查期间换文档，读取不落在检查后的新文档上', async () => {
  const clk = mkClock();
  const fb = fakeBrowser({
    orderUrl: 'https://vela.test/order?no=9', orderTitle: '订单详情',
    orderText: '您的下一步操作已成功处理，订单已生成，预计 3 天送达。',
    switchDocOnRuleRead: true, // siteRules 读取瞬间 NEW 同站换代 doc-2 → doc-3
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('click_element')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 't1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 't2', name: 'click_element', arguments: { ref: '#1', on_new_tab: 'allow' } }] };
    return {};
  };
  const r = await runToolLoop({
    messages: [{ role: 'user', content: '下单并确认' }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');
  await drainProbesType(g);
  const cand = g.candidates[0];
  assert.ok(cand, '候选照常登记（凭据先于检查，基线是检查前的文档）');
  const articleAll = fb.inj.filter((x) => x.func === 'article');
  assert.equal(articleAll.length, 0, `换代窗口零读取：凭据文档已不在，定点注入失配（实际 ${JSON.stringify(articleAll)}）`);
  const articleLate = articleAll.filter((x) => x.docIds && x.docIds.includes('doc-3'));
  assert.equal(articleLate.length, 0, `检查后的新文档零注入（实际 ${JSON.stringify(articleLate)}）`);
  assert.equal(cand.baseline.documentId, 'doc-2', '基线 = 读取凭据的文档（检查前的代次）');
  assert.ok(!cand.probes.some((p) => p.verdict === 'verified-success'), '没被检查过的文档上没有证据可收');
});

// R3-02③：身份缺失不读取。旧世界 capture 不取凭据——tabs API 地址 + 无绑定 readTab 照读
// 照登记；修复后：凭据探针带不出 documentId（身份无法证明）→ 不读取、不登记、直接关闭
test('验收 R3-02c：capture 读取凭据身份缺失——documentId 带不出时零读取零登记', async () => {
  const clk = mkClock();
  const ORDER = 'https://vela.test/order?no=9';
  const fb = fakeBrowser({
    orderUrl: ORDER, orderTitle: '订单详情',
    orderText: '您的下一步操作已成功处理，订单已生成，预计 3 天送达。',
    credNoDocId: true, // 凭据探针回执只有 url，带不出 documentId（身份无法证明）
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('click_element')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 't1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 't2', name: 'click_element', arguments: { ref: '#1' } }] }; // 默认 capture
    return {};
  };
  const r = await runToolLoop({
    messages: [{ role: 'user', content: '下单并确认' }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');
  await drainProbesType(g);
  const articleOnNew = fb.inj.filter((x) => x.func === 'article' && x.tabId === fb.NEW);
  assert.equal(articleOnNew.length, 0, `身份证明不了就不读取（实际 ${JSON.stringify(articleOnNew)}）`);
  assert.equal(g.candidates.length, 0, '身份证明不了也不登记候选');
  const clickMsg = r.messages.filter((m) => m.role === 'tool' && m.name === 'click_element').at(-1);
  assert.ok(clickMsg, '点击有工具回执');
  assert.ok(clickMsg.content.includes('身份无法确认'), '回执说明身份缺失没有读取');
  const fin = await finishNavTurn(g, 'end');
  assert.equal(fin.terminal, 'completed', '点击本身成功');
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
    // r43 B02：收尾等待 = 剩余关联窗口（QA 计时器到点 = 窗口收敛时刻）。迟到证据挂在计时器
    // 回调里——早于终判、晚于探针注册，确定性地落在「收尾等待覆盖内」
    g.__onWaitFire = () => {
      clk.advance(500); // 窗口内
      const c = candidate(g, { tabId: 2 });
      assert.equal(probeOk(g, c).verdict, 'verified-success', '可靠成功证据迟到到达');
      assert.equal(inst(g, a1.actionId).status, 'cleared');
      resolveProbe();
    };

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
  // (D) r43 R4-03：真实 tabs 事件迟到候选（评审复现表第二行）——type_text submit 成功、
  // 原页快照验证失败进 pending_settle（窗口 20s）之后，新页 850ms 才创建（旧观察的 700ms
  // 创建宽限此刻已摘监听，距窗口截止仍有 19s+）。候选必须经真实 onCreated/onUpdated 登记、
  // 探针冲销失败实例；修复前监听已摘，失败实例无人冲销、保守交还
  {
    const clk = mkClock();
    const QUERY = 'vela 协议';
    const ORDER = 'https://vela.test/results?q=vela%20协议';
    const fb = fakeTypeBrowser({
      query: QUERY, orderUrl: ORDER, orderTitle: 'vela 协议 - 搜索',
      orderText: `「${QUERY}」的搜索结果 约 1,234 条。`,
    });
    const g = mkGuard(clk, async (id) => {
      try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
    });
    const gate = async ({ tool, args, bag }) => {
      const target = await resolveTarget(tool, args, bag && bag.navGuard);
      if (bag) bag.target = target;
      const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
      if (gv) return gv;
      const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
      return pg({ tool, args, target, nav: bag && bag.navGuard });
    };
    const tools = [byName('snapshot_interactive'), byName('type_text')];
    let turn = 0;
    const callModel = async () => {
      turn += 1;
      if (turn === 1) return { toolCalls: [{ id: 'd1', name: 'snapshot_interactive', arguments: {} }] };
      if (turn === 2) return { toolCalls: [{ id: 'd2', name: 'type_text', arguments: { ref: 1, text: QUERY, submit: true } }] };
      // 评审复现步骤 2：原页快照验证失败在前（实例进 pending_settle，窗口 20s 开）
      if (turn === 3) { fb.setOrigPageChanged(true); return { toolCalls: [{ id: 'd3', name: 'snapshot_interactive', arguments: { tab_id: 1 } }] }; }
      // 评审复现步骤 4：850ms 后创建与加载完成事件才到（真实 timer；>700ms 旧宽限），
      // 账本钟同步迟到量——距窗口截止仍有 19s+
      if (turn === 4) {
        await new Promise((r) => setTimeout(r, 850));
        clk.advance(850);
        fb.emitNewTab();
        await drainProbesType(g);
        return {};
      }
      return {};
    };
    const r = await runToolLoop({
      messages: [{ role: 'user', content: `搜索 ${QUERY} 并确认结果` }],
      tools, callModel, gate, state: { navGuard: g }, maxSteps: 8,
    });
    assert.equal(r.stopReason, 'end');
    const cand = g.candidates[0];
    assert.ok(cand, '850ms 迟到创建仍被观察接收（修复前：700ms 宽限外监听已摘，候选数量 0）');
    assert.equal(cand.tabId, fb.NEW, '迟到候选是 850ms 时才开出的新标签页');
    assert.ok(cand.probes.some((p) => p.verdict === 'verified-success'), '迟到候选探针验证成功');
    assert.equal(inst(g, cand.actionIds[0]).status, 'cleared', '失败实例被迟到候选冲销（修复前 returned）');
    const fin = await finishNavTurn(g, 'end');
    assert.deepEqual(fin, { terminal: 'completed' }, '迟到证据在关联窗口内到达：正常收尾不交还（修复前 returned）');
  }
});

// 验收 1m-R4（r43 R4-03）：加载完成晚于旧 9s 加载上限的迟到候选——创建事件 100ms 到
//（旧宽限内，标签页已入观察集），加载完成 ~9.9s 才到（旧观察在 700ms 宽限 + 9000ms 加载
// 封顶处已摘监听）；关联窗口 20s 内必须仍能经真实 onUpdated 登记候选并冲销失败实例
test('验收 1m-R4：真实 tabs 事件迟到候选（加载完成 >9000ms）——晚于旧观察寿命的加载完成仍登记候选、冲销失败实例、正常收尾', async () => {
  {
    const clk = mkClock();
    const QUERY = 'vela 协议';
    const ORDER = 'https://vela.test/results?q=vela%20协议';
    const fb = fakeTypeBrowser({
      query: QUERY, orderUrl: ORDER, orderTitle: 'vela 协议 - 搜索',
      orderText: `「${QUERY}」的搜索结果 约 1,234 条。`,
      deferNewTabComplete: true, // complete 由 releaseNewTab 手动补发（迟到 >9s）
    });
    const g = mkGuard(clk, async (id) => {
      try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
    });
    const gate = async ({ tool, args, bag }) => {
      const target = await resolveTarget(tool, args, bag && bag.navGuard);
      if (bag) bag.target = target;
      const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
      if (gv) return gv;
      const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
      return pg({ tool, args, target, nav: bag && bag.navGuard });
    };
    const tools = [byName('snapshot_interactive'), byName('type_text')];
    let turn = 0;
    const callModel = async () => {
      turn += 1;
      if (turn === 1) return { toolCalls: [{ id: 'e1', name: 'snapshot_interactive', arguments: {} }] };
      if (turn === 2) return { toolCalls: [{ id: 'e2', name: 'type_text', arguments: { ref: 1, text: QUERY, submit: true } }] };
      // 评审复现表第一行时序：创建事件 100ms 先到（旧宽限内，观察集收下标签页）
      if (turn === 3) {
        await new Promise((r) => setTimeout(r, 100));
        clk.advance(100);
        fb.emitNewTab();
        fb.setOrigPageChanged(true); // 原页快照验证失败在后（窗口 20s 开）
        return { toolCalls: [{ id: 'e3', name: 'snapshot_interactive', arguments: { tab_id: 1 } }] };
      }
      // 加载完成 ~9.9s 才到（>700ms 宽限 + 9000ms 加载封顶；距窗口截止仍有 ~10s）
      if (turn === 4) {
        await new Promise((r) => setTimeout(r, 9800));
        clk.advance(9800);
        fb.releaseNewTab();
        await drainProbesType(g);
        return {};
      }
      return {};
    };
    const r = await runToolLoop({
      messages: [{ role: 'user', content: `搜索 ${QUERY} 并确认结果` }],
      tools, callModel, gate, state: { navGuard: g }, maxSteps: 8,
    });
    assert.equal(r.stopReason, 'end');
    const cand = g.candidates[0];
    assert.ok(cand, '晚于 9s 加载上限的 complete 仍被观察接收（修复前：监听已摘，候选数量 0）');
    assert.equal(cand.tabId, fb.NEW, '迟到候选是加载完成时才登记的新标签页');
    assert.ok(cand.probes.some((p) => p.verdict === 'verified-success'), '迟到候选探针验证成功（新页正文真实读过）');
    assert.ok(fb.inj.some((x) => x.func === 'article' && x.tabId === fb.NEW), '探针链真实读过新页正文');
    assert.equal(inst(g, cand.actionIds[0]).status, 'cleared', '失败实例被迟到候选冲销（修复前 returned）');
    const fin = await finishNavTurn(g, 'end');
    assert.deepEqual(fin, { terminal: 'completed' }, '窗口内迟到加载证据：正常收尾不交还（修复前 returned）');
  }
});

// ---------- r43 B02：settleAsync 终判以关联窗口收敛为条件（评审 B02 三时序） ----------

test('r43 B02-A：首败零候选立刻收尾不提前终判——终判等待覆盖完整剩余窗口，窗口内迟到证据仍冲销（评审 B02 复现时序）', async () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const a1 = clickInst(g, { key: 'click_element #B02a', tabId: 1 });
  g.recordAttempt('click_element #B02a', true, 1, a1.actionId); // pending_settle；此刻零候选零探针
  const W = g.windowDeadlineTs;

  const settling = g.settleAsync('end'); // 首败后立刻收尾（不 await）——评审复现：此刻无探针
  // 收尾等待期间（真实浏览器：候选管线在窗口内完成登记与探针）迟到证据到达
  const c = candidate(g, { tabId: 2 });
  assert.deepEqual(c.actionIds, [a1.actionId], '窗口内迟到候选按 opener 归属失败实例');
  assert.equal(probeOk(g, c).verdict, 'verified-success');
  assert.equal(inst(g, a1.actionId).status, 'cleared', '终判等待内迟到证据冲销（修复前：零探针收尾同步即时终判 returned，证据无路可回）');
  const res = await settling;
  assert.deepEqual(res, { terminal: 'completed' }, '终判按冲销后的账本判定，不交还');
  assert.deepEqual(g.__waits, [W - clk.value()], '终判等待预算 = 完整剩余关联窗口（窗口收敛驱动，与探针有无无关）');
});

test('r43 B02-B：收尾等待期间经 registerProbe 新登记的探针同样被覆盖——落定生效、自动摘除（修复前探针集合只在调用时取一次）', async () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const a1 = clickInst(g, { key: 'click_element #B02b', tabId: 1 });
  g.recordAttempt('click_element #B02b', true, 1, a1.actionId);

  const settling = g.settleAsync('end'); // 进入窗口收敛等待
  // 等待期间候选管线真实次序：登记候选 → registerProbe 在途 → 证据回填 → 探针落定
  const c = candidate(g, { tabId: 2 });
  let fireProbe;
  const probePromise = new Promise((res) => { fireProbe = res; });
  g.registerProbe({ promise: probePromise, abort: () => {} });
  assert.equal(g.probes.size, 1, '等待期间新登记的探针进在途集');
  fireProbe(probeOk(g, c)); // 探针落定：证据生效
  assert.equal(inst(g, a1.actionId).status, 'cleared', '等待中注册的探针证据生效（修复前探针集合只取一次，这条路径不被收尾等待覆盖）');
  const res = await settling;
  assert.deepEqual(res, { terminal: 'completed' });
  assert.equal(g.probes.size, 0, '落定探针自动摘除');
});

test('r43 B02-C：探针提前落定不提前终判——收尾等待仍覆盖完整窗口，窗口内随后到达的证据照常生效（修复前 race 被探针赢走即提前终判）', async () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const a1 = clickInst(g, { key: 'click_element #B02c', tabId: 1 });
  g.recordAttempt('click_element #B02c', true, 1, a1.actionId);
  const W = g.windowDeadlineTs;

  // 探针先于收尾注册（旧 1m 的形态），收尾开始后立即落定——早于窗口收敛
  let resolveProbe;
  const probePromise = new Promise((res) => { resolveProbe = res; });
  g.registerProbe({ promise: probePromise, abort: () => {} });
  const settling = g.settleAsync('end');
  resolveProbe(); // 探针提前落定（微任务）；窗口此刻未收敛
  // 「探针落定之后、窗口收敛之内」的迟到证据：挂在收尾计时器回调（QA 虚拟计时器到点=窗口收敛时刻）
  g.__onWaitFire = () => {
    const c = candidate(g, { tabId: 2 });
    assert.equal(probeOk(g, c).verdict, 'verified-success', '探针早落定后、窗口内到达的证据仍在收尾等待覆盖内');
  };
  const res = await settling;
  assert.equal(inst(g, a1.actionId).status, 'cleared', '不因探针提前落定提前终判（修复前 allSettled 探针先赢，窗口内迟到证据无效）');
  assert.deepEqual(res, { terminal: 'completed' });
  assert.deepEqual(g.__waits, [W - clk.value()], '收尾等待按完整剩余窗口计时，不按探针落定截断');
});

// ---------- r43 B03：重试计数以实例账本为唯一权威（评审 B03 三反例） ----------

test('r43 B03-①：同键两个独立失败后重试第一个成功——键级计数回填派生值 1，独立失败实例保留不洗（修复前成功把整键计数清零）', async () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const a1 = clickInst(g, { key: 'click_element #B03a', tabId: 1 });
  g.recordAttempt('click_element #B03a', true, 1, a1.actionId); // 首败（窗口开 → pending_settle）
  const a3 = clickInst(g, { key: 'click_element #B03a', tabId: 1 });
  g.recordAttempt('click_element #B03a', true, 1, a3.actionId); // 同键第二独立失败
  assert.equal(g.attempts.get('click_element #B03a').count, 2, '两次独立失败记 2（窗口开着不提前超限，验收 1j 语义）');

  const a2 = g.armAction({ retryKey: 'click_element #B03a', kind: 'click', tabId: 1 });
  assert.equal(a2.retryOfActionId, a1.actionId, '重试关系指向最早的开放失败实例 a1');
  g.settleAction(a2.actionId, 'dispatched');
  g.recordAttempt('click_element #B03a', false, 1, a2.actionId); // 重试成功——只应解除被重试的 a1

  assert.equal(inst(g, a1.actionId).status, 'cleared', '重试链解除被重试实例 a1（历史失败转移 cleared）');
  assert.equal(inst(g, a2.actionId).status, 'settled-success', '重试实例 a2 自身语义闭合成功');
  assert.ok(inst(g, a3.actionId).status === 'pending_settle' || inst(g, a3.actionId).status === 'settled-failed', '独立失败实例 a3 保留（不被别人的成功洗掉）');
  assert.equal(g.attempts.get('click_element #B03a').count, 1, '键级计数=派生值 1（修复前：成功回写把整键清零成 0，重试次数凭空蒸发）');
  assert.equal(g.attempts.get('click_element #B03a').lastFailed, false, '本次成功按成功口径回写 lastFailed');
  assert.ok(g.openFailures.has('click_element #B03a'), 'a3 未解除 → 键保持开放（D1 守卫既已保住，此处复核）');
  assert.equal(g.checkRetry('click_element #B03a', 1), null, '计数 1 未超限，不误判');
});

test('r43 B03-②：同一 actionId 重复回写失败只计一次——聚合只随合法状态转移更新（修复前重复回写把计数顶到 2 误判超限）', async () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const a = clickInst(g, { key: 'click_element #B03b', tabId: 1 });
  g.recordAttempt('click_element #B03b', true, 1, a.actionId); // 首败 → pending_settle
  clk.advance(ASSOCIATE_WINDOW_MS + 50); // 窗口到期（旧实现在此回写会因计数 2 且窗口关触发 markReturned）
  g.recordAttempt('click_element #B03b', true, 1, a.actionId); // 同一实例重复回写失败（迟到 / 重复证据）

  assert.equal(inst(g, a.actionId).status, 'pending_settle', 'pending_settle 的重复失败回写被转移表拒绝，实例状态不动');
  assert.equal(g.attempts.get('click_element #B03b').count, 1, '同一实例只计一次（修复前：计数被顶到 2）');
  assert.equal(g.deriveLedger().attempts.get('click_element #B03b').count, 1, '键级计数与派生一致');
  assert.equal(g.checkRetry('click_element #B03b', 1), null, '不因重复回写误判超限交还');
});

test('r43 B03-③：open_tab 超时后确认已正确落地——待确认记录携带原 actionId 回填实例 cleared，收尾按完成（修复前实例停在 pending_settle 被终判 returned）', async () => {
  const clk = mkClock();
  const g = mkGuard(clk, async () => ({ id: 1, url: 'https://vela.test/x', status: 'complete' }));
  const key = 'open_tab https://vela.test/x';
  const armed = g.armAction({ retryKey: key, kind: 'nav', tabId: 1 });
  g.settleAction(armed.actionId, 'dispatched');
  g.recordAttempt(key, true, 1, armed.actionId); // 导航超时 → 失败入账（窗口开 → pending_settle）
  g.pendingNavConfirms.push({
    requestedUrl: 'https://vela.test/x', preNavUrl: 'https://vela.test/cart', tabId: 1, gen: 0,
    key, ts: clk.now(), actionId: armed.actionId, // B03：记录带原动作 id
  });

  const r = await g.confirmPendingNav(1);
  assert.equal(r.ok, true, '确认放行');
  assert.equal(inst(g, armed.actionId).status, 'cleared', '到达确认回填原动作实例（修复前：记录不带 actionId，实例无人认领）');
  assert.equal(g.attempts.get(key).count, 0, '键级计数随实例解除归零');
  assert.ok(!g.openFailures.has(key), '键级开放失败收口');
  const res = await g.settleAsync('end');
  assert.deepEqual(res, { terminal: 'completed' }, '收尾按完成（修复前 pending_settle 无证据终判 returned）');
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

// ---------- 验收 R3-03：观察护栏生命周期收敛 + 创建时刻归属 + 胜出资格筛选 ----------

// R3-03 生产复现（type_text submit）：finishAwait 词法作用域没有 finish 绑定 → 正常结束
// 必然 ReferenceError，调用端 .catch(() => '') 吞掉 → onCreated / onUpdated 监听器长期残留
//（旧任务持续响应新标签页事件）。修复后 Promise 正常完成、监听器零残留
test('验收 R3-03a：type_text submit 的后台观察正常收敛——finishAwait 正常完成，tabs 两个监听器零残留', async () => {
  const clk = mkClock();
  const QUERY = 'vela 协议';
  const fb = fakeTypeBrowser({
    query: QUERY, orderUrl: 'https://vela.test/results?q=vela%20协议', orderTitle: 'vela 协议 - 搜索',
    orderText: `「${QUERY}」的搜索结果 约 1,234 条。`,
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('type_text')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 'p1', name: 'snapshot_interactive', arguments: {} }] };
    // submit=true：Enter 不开新页（不 emitNewTab）——观察护栏走空观察，必须自行正常收敛
    if (turn === 2) return { toolCalls: [{ id: 'p2', name: 'type_text', arguments: { ref: 1, text: QUERY, submit: true } }] };
    // 原页快照核对：提交生效（无新页场景的正常确认路径），提交记录核销后收尾才谈得上「正常完成」
    if (turn === 3) return { toolCalls: [{ id: 'p3', name: 'snapshot_interactive', arguments: {} }] };
    return {};
  };
  const r = await runToolLoop({
    messages: [{ role: 'user', content: `搜索 ${QUERY} 并确认结果` }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');
  await drainProbesType(g);
  assert.equal(fb.listeners.created.length, 0, 'onCreated 监听器零残留（修复前 finishAwait 抛 ReferenceError 被 catch 吞掉、监听器长期残留）');
  assert.equal(fb.listeners.updated.length, 0, 'onUpdated 监听器零残留');
  const fin = await finishNavTurn(g, 'end');
  assert.deepEqual(fin, { terminal: 'completed' }, '观察收敛后正常收尾');
});

// R3-03 归属缺口①：allow 候选在加载完成后才登记，归属时间按登记时刻算——新页创建后、
// 加载完成前分发的第二个动作被错收归属（ambiguous），证据指认不了任何一个。修复后创建
// 事件当场记录时间，归属按创建时刻算
test('验收 R3-03b：候选归属按创建时刻算——新页创建后、加载完成前分发的第二个动作不进归属', async () => {
  const clk = mkClock();
  const ORDER = 'https://vela.test/order?no=9';
  const fb = fakeBrowser({
    orderUrl: ORDER, orderTitle: '订单详情',
    orderText: '您的下一步操作已成功处理，订单已生成，预计 3 天送达。',
    deferNewTabComplete: true, // 创建事件在点击注入期间发出，complete 迟到（评审复现窗口）
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('click_element')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 't0', name: 'snapshot_interactive', arguments: {} }] };
    // 第一个动作 allow：工具即返，观察生命周期挂在后台（创建事件此刻发出）
    if (turn === 2) return { toolCalls: [{ id: 't1', name: 'click_element', arguments: { ref: '#1', on_new_tab: 'allow' } }] };
    // 第二个动作在「创建之后、complete 之前」分发（时钟推进 50ms 钉住先后）
    if (turn === 3) { clk.advance(50); return { toolCalls: [{ id: 't2', name: 'click_element', arguments: { ref: '#1' } }] }; }
    // complete 现在才到——修复前此刻登记候选，第二个动作因 dispatchedTs <= 登记时刻被错收
    if (turn === 4) { fb.releaseNewTab(); await drainProbesType(g); return {}; }
    return {};
  };
  const r = await runToolLoop({
    messages: [{ role: 'user', content: '下单并确认' }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 8,
  });
  assert.equal(r.stopReason, 'end');
  const cand = g.candidates.find((c) => c.tabId === fb.NEW);
  assert.ok(cand, '候选已登记（complete 迟到不丢事件）');
  const clicks = [...g.actions.values()].filter((e) => e.kind === 'click');
  assert.equal(clicks.length, 2, '两次点击都进了账本');
  assert.deepEqual(cand.actionIds, [clicks[0].actionId], '归属只含创建时刻在途的第一个动作（修复前第二个动作被错收归属）');
  assert.equal(cand.ambiguous, false, '归属唯一不歧义（修复前 2 个归属 → ambiguous，证据指认不了任何一个）');
  const fin = await finishNavTurn(g, 'end');
  assert.deepEqual(fin, { terminal: 'completed' }, '收尾正常完成');
});

// R3-03 归属缺口②：胜出筛选早于资格过滤——较早的零归属成功候选把后续合法候选标
// superseded，提案层资格过滤后池子清空 → target-invalid。修复后胜出先过唯一归属 / 权限 /
// 阻断资格筛选，不合格候选不参赛也不压制别人
test('验收 R3-03c：候选胜出先过资格筛选——零归属成功候选不再压制后续唯一归属合法候选', async () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  // 候选甲：opener 上没有在途动作（零归属）但探针验证成功
  const cA = g.noteCandidate({ tabId: 2, openerTabId: 99, source: 'tabs-event', baseline: { submitWord: '提交订单', documentId: 42 } });
  g.noteCandidatePermission(cA.candidateId, true);
  probeOk(g, cA);
  // 候选乙：唯一归属合法实例，晚于甲登记
  const a1 = clickInst(g, { key: 'click_element #1', tabId: 1 });
  g.recordAttempt('click_element #1', true, 1, a1.actionId);
  clk.advance(10);
  const cB = g.noteCandidate({ tabId: 3, openerTabId: 1, source: 'tabs-event', baseline: { submitWord: '提交订单', documentId: 42 } });
  assert.deepEqual(cB.actionIds, [a1.actionId], '乙唯一归属到在途点击实例');
  g.noteCandidatePermission(cB.candidateId, true);
  probeOk(g, cB);
  const candB = g.candidates.find((c) => c.candidateId === cB.candidateId);
  assert.equal(candB.superseded, false, '合法候选不被零归属候选压制（修复前被标 superseded）');
  const prop = await g.proposeCandidateTarget({ taskId: g.taskId });
  assert.equal(prop.tabId, 3, '提案落到唯一归属合法候选（修复前池子被清空 → target-invalid）');
  assert.notEqual(prop.code, 'target-invalid', '不是无效目标');
});

// r43 S04-02：候选胜出与目标提案复用同一资格谓词（candidateQualified）——修复前两处各写
// 一份且漂移（提案层漏查未闭合阻断）：较早候选带阻断时提案层仍选它、再被选中后的阻断检查
// 打死 → target-invalid，池内较晚合法候选救不回来。修复后阻断检查并入池子过滤，带阻断的
// 候选不参赛也不挡死别人
test('验收 S04-02：胜出与提案同一资格谓词——较早候选带未闭合阻断不再挡死较晚合法候选', async () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const a1 = clickInst(g, { key: 'click_element #1', tabId: 1 });
  g.recordAttempt('click_element #1', true, 1, a1.actionId);
  // 候选甲：唯一归属、探针成功，但目标 tab 有未闭合登录墙阻断事件
  const cA = g.noteCandidate({ tabId: 2, openerTabId: 1, source: 'tabs-event', baseline: { submitWord: '提交订单', documentId: 42 } });
  g.noteCandidatePermission(cA.candidateId, true);
  probeOk(g, cA);
  g.noteLoginWall({ tabId: 2, url: 'https://vela.test/login', wall: 'login-wall' });
  clk.advance(10);
  // 候选乙：晚于甲登记，同一实例唯一归属、无阻断、合法
  const cB = g.noteCandidate({ tabId: 3, openerTabId: 1, source: 'tabs-event', baseline: { submitWord: '提交订单', documentId: 42 } });
  assert.deepEqual(cB.actionIds, [a1.actionId], '乙唯一归属到在途点击实例');
  g.noteCandidatePermission(cB.candidateId, true);
  probeOk(g, cB);
  const candB = g.candidates.find((c) => c.candidateId === cB.candidateId);
  assert.equal(candB.superseded, false, '较晚合法候选不被带阻断候选压制（胜出筛选含阻断资格）');
  const prop = await g.proposeCandidateTarget({ taskId: g.taskId });
  assert.equal(prop.tabId, 3, '提案落到较晚合法候选（修复前选中带阻断的甲后被阻断检查打死 → target-invalid）');
  assert.notEqual(prop.code, 'target-invalid', '不是无效目标');
});

// ---------- 验收 R3-01：提交候选先于写入回执——预挂提交记录 + 候选证据暂存 ----------

// R3-01 生产复现（成功回执）：写入注入期间 Enter 开出新页、候选探针在回执前完成——修复前
// noteProbe 找不到待验证记录直接把在途实例结算成功，随后成功回执又挂进一条幽灵待验证记录
//（收尾按「操作结果未得到确认」交还，与已成功的实例矛盾）。修复后回执分发前预挂 staged 提交
// 记录、候选证据暂存其上，明确成功后一次性核销
test('验收 R3-01a：候选探针先于成功回执——实例结算成功且零幽灵待验证记录，收尾正常完成', async () => {
  const clk = mkClock();
  const QUERY = 'vela 协议';
  const fb = fakeTypeBrowser({
    query: QUERY, orderUrl: 'https://vela.test/results?q=vela%20协议', orderTitle: 'vela 协议 - 搜索',
    orderText: `「${QUERY}」的搜索结果 约 1,234 条。`,
    // 写入注入期间 Enter 开出新页；注入回执晚一个宏任务——候选探针链（全微任务）先于回执完成
    onTypeInject: () => fb.emitNewTab(),
    typeStallMs: 5,
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('type_text')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 'p1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 'p2', name: 'type_text', arguments: { ref: 1, text: QUERY, submit: true } }] };
    return {};
  };
  const r = await runToolLoop({
    messages: [{ role: 'user', content: `搜索 ${QUERY} 并确认结果` }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');
  await drainProbesType(g);
  const cand = g.candidates.find((c) => c.tabId === fb.NEW);
  assert.ok(cand, '候选已登记');
  assert.ok(cand.probes.some((p) => p.verdict === 'verified-success'), '候选证据 verified-success');
  const typeAct = [...g.actions.values()].find((e) => e.kind === 'type');
  assert.ok(typeAct, '输入实例在账');
  assert.equal(typeAct.status, 'settled-success', '实例按候选证据+明确成功回执结算成功（一次性，不矛盾）');
  assert.equal(g.pendingFor(fb.SRC).length, 0, '零幽灵待验证记录（修复前成功回执再挂进 1 条）');
  const fin = await finishNavTurn(g, 'end');
  assert.deepEqual(fin, { terminal: 'completed' }, '收尾正常完成（修复前按「操作结果未得到确认」交还）');
});

// R3-01 生产复现（未知回执）：候选探针先于回执完成 + 写入回执 dispatch-unknown——修复前候选
// 证据把实例提前结算成 settled-success，未知回执无法再把终态实例改回未知态。修复后暂存证据
// 不结算，未知回执按未知收场（实例 dispatched-unknown）
test('验收 R3-01b：候选探针先于未知回执——未知结论不被候选提前覆盖，实例改回未知态', async () => {
  const clk = mkClock();
  const QUERY = 'vela 协议';
  const fb = fakeTypeBrowser({
    query: QUERY, orderUrl: 'https://vela.test/results?q=vela%20协议', orderTitle: 'vela 协议 - 搜索',
    orderText: `「${QUERY}」的搜索结果 约 1,234 条。`,
    onTypeInject: () => fb.emitNewTab(),
    typeStallMs: 5,
    typeDispatchUnknown: true, // 写入回执带 dispatch-unknown：结果未知
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('type_text')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 'p1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 'p2', name: 'type_text', arguments: { ref: 1, text: QUERY, submit: true } }] };
    return {};
  };
  const r = await runToolLoop({
    messages: [{ role: 'user', content: `搜索 ${QUERY} 并确认结果` }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');
  const typeMsg = r.messages.filter((m) => m.role === 'tool' && m.name === 'type_text').at(-1);
  assert.ok(typeMsg && typeMsg.isError, '未知回执按错误面返回');
  await drainProbesType(g);
  const typeAct = [...g.actions.values()].find((e) => e.kind === 'type');
  assert.ok(typeAct, '输入实例在账');
  assert.equal(typeAct.status, 'dispatched-unknown', '未知回执把实例收进未知态（修复前候选证据已把它提前结算成 settled-success，改不回来）');
  assert.equal(g.pendingFor(fb.SRC).length, 0, '零幽灵待验证记录（预挂记录随未知结论删除）');
  const fin = await finishNavTurn(g, 'end');
  assert.equal([...g.actions.values()].find((e) => e.kind === 'type').status, 'dispatched-unknown-final', '收尾终判维持未知态（不被候选证据覆盖成成功）');
  assert.deepEqual(fin, { terminal: 'completed' }, '任务层面正常收尾（未知记录已按 unknownOut 记回执面）');
});

// ---------- 验收 R4-01：明确未分发的实例不被迟到候选冲销、其候选不得提案 ----------
// R4 评审复现（真实 runToolLoop + fakeTypeBrowser + type_text）：写入回执明确拒绝
//（identity-changed =「本次输入未执行」的未分发证明）后，迟到的候选探针仍把 pending_settle
// 冲销成 cleared、finishNavTurn 变 completed；候选先到的反方向，拒绝回执保留失败但
// proposeCandidateTarget 仍返回该候选 tab。修法：回执分类结论作为动作实例的证据资格状态挂账
//（'pending' / 'verify-allowed' / 'not-dispatched' / 'unknown'）——明确未分发禁止消费迟到成功
// 证据，其候选撤销目标提案资格（独立阻断证据不受影响）。

// 方向一（拒绝先到，评审复现时序）：候选在注入期间登记（护栏尚挂）→ 新页探针 +10ms 返回
// → 写入拒绝回执 +5ms 先到（明确未分发，观察护栏摘除、staged 记录删）→ 迟到探针 +10ms 返回成功
test('验收 R4-01a：拒绝先到、候选迟到——明确未分发的失败不被迟到候选冲销，收尾不得 completed', async () => {
  const clk = mkClock();
  const QUERY = 'vela 协议';
  const fb = fakeTypeBrowser({
    query: QUERY, orderUrl: 'https://vela.test/results?q=vela%20协议', orderTitle: 'vela 协议 - 搜索',
    orderText: `「${QUERY}」的搜索结果 约 1,234 条。`,
    onTypeInject: () => fb.emitNewTab(), // 注入期间 Enter 开出新页（此刻候选观察护栏还挂着）
    typeStallMs: 5, // 写入拒绝回执 +5ms 先到
    probeStallMs: 10, // 新页正文探针 +10ms 迟到
    typeRefusal: 'identity-changed', // 写入回执明确拒绝：本次输入未执行
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('type_text')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 'p1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 'p2', name: 'type_text', arguments: { ref: 1, text: QUERY, submit: true } }] };
    return {};
  };
  const r = await runToolLoop({
    messages: [{ role: 'user', content: `搜索 ${QUERY} 并确认结果` }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');
  const typeMsg = r.messages.filter((m) => m.role === 'tool' && m.name === 'type_text').at(-1);
  assert.ok(typeMsg && typeMsg.isError, '明确拒绝按错误面返回');
  assert.ok(typeMsg.content.includes('本次输入未执行'), '回执明示本次输入未执行（未分发证明）');
  await drainProbesType(g); // 迟到探针在工具返回后才落——排空守卫探针让它落地
  const cand = g.candidates.find((c) => c.tabId === fb.NEW);
  assert.ok(cand && cand.probes.some((p) => p.verdict === 'verified-success'), '前置：迟到候选已带成功证据');
  const typeAct = [...g.actions.values()].find((e) => e.kind === 'type');
  assert.ok(typeAct, '输入实例在账');
  assert.equal(typeAct.status, 'pending_settle', '明确未分发的失败保持在可恢复态（不被迟到候选冲销成 cleared）');
  assert.equal(typeAct.receiptConclusion, 'not-dispatched', '证据资格状态：明确未分发（回执分类结论挂账）');
  const prop = await g.proposeCandidateTarget({ taskId: g.taskId });
  assert.deepEqual(prop, { ...TARGET_INVALID }, '明确未分发实例的候选不得提案为目标');
  const fin = await finishNavTurn(g, 'end');
  assert.ok(fin && fin.terminal !== 'completed', `收尾不得 completed（失败交还，实得 ${JSON.stringify(fin)}）`);
  assert.equal([...g.actions.values()].find((e) => e.kind === 'type').status, 'returned', '实例终判失败交还');
});

// 方向二（候选先到）：候选探针先成功（证据暂存预挂记录）、拒绝回执后到
test('验收 R4-01b：候选先到、拒绝回执后到——失败保留，该候选不得提案为目标', async () => {
  const clk = mkClock();
  const QUERY = 'vela 协议';
  const fb = fakeTypeBrowser({
    query: QUERY, orderUrl: 'https://vela.test/results?q=vela%20协议', orderTitle: 'vela 协议 - 搜索',
    orderText: `「${QUERY}」的搜索结果 约 1,234 条。`,
    onTypeInject: () => fb.emitNewTab(), // 写入注入期间 Enter 开出新页（候选先于回执）
    typeStallMs: 5, // 回执晚一个宏任务——候选探针链（全微任务）先完成
    typeRefusal: 'identity-changed',
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('type_text')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 'p1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 'p2', name: 'type_text', arguments: { ref: 1, text: QUERY, submit: true } }] };
    return {};
  };
  const r = await runToolLoop({
    messages: [{ role: 'user', content: `搜索 ${QUERY} 并确认结果` }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');
  await drainProbesType(g);
  const cand = g.candidates.find((c) => c.tabId === fb.NEW);
  assert.ok(cand && cand.probes.some((p) => p.verdict === 'verified-success'), '前置：候选证据先到（verified-success）');
  const typeAct = [...g.actions.values()].find((e) => e.kind === 'type');
  assert.ok(typeAct, '输入实例在账');
  assert.ok(typeAct.status === 'settled-failed' || typeAct.status === 'pending_settle', `拒绝回执后到：失败保留（暂存证据随预挂记录作废，实得 ${typeAct.status}）`);
  const prop = await g.proposeCandidateTarget({ taskId: g.taskId });
  assert.deepEqual(prop, { ...TARGET_INVALID }, '明确未分发实例的候选不得提案（修复前返回候选 tab）');
  assert.equal(typeAct.receiptConclusion, 'not-dispatched', '证据资格状态：明确未分发');
  const fin = await finishNavTurn(g, 'end');
  assert.ok(fin && fin.terminal !== 'completed', `收尾不得 completed（实得 ${JSON.stringify(fin)}）`);
});

// ---------- 验收 R5-01：点击路径回执未分类（pending）时候选探针先到——成功证据暂存，不提前结算 ----------
// R5 评审复现（真实 runToolLoop + fakeBrowser + click_element on_new_tab:'allow'）：点击回执
// 延迟 60ms 且为拒绝 / 未知，候选探针链（全微任务）先完成——探针见到的证据资格仍是
// 'pending'，修复前 noteProbe 直接 settleInstanceSuccess 提前打成成功终态；回执分类后到时
// 实例已终态：明确拒绝的失败被 recordAttempt 终态守卫丢弃（finishNavTurn completed、闭环
// 失败 0），未知回执的 dispatched-unknown 结算被终态幂等拒收——都与账面成功矛盾。修法：
// 回执未分类时成功证据暂存到实例上（stagedSuccessEvidence），明确成功（verify-allowed）才
// 消费结算；明确拒绝 / 未知废弃暂存资格；独立阻断证据（loginWall 等）不受影响。

test('验收 R5-01a：点击候选探针先落、明确拒绝回执后到——不提前结算成功，失败闭环入账', async () => {
  const clk = mkClock();
  const ORDER = 'https://vela.test/order?no=11';
  const fb = fakeBrowser({
    orderUrl: ORDER, orderTitle: '订单详情',
    orderText: '您的下一步操作已成功处理，订单已生成，预计 3 天送达。',
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  // 点击回执延迟 60ms（评审复现时序）：候选链（tabs 事件 → 凭据 → 权限 → 登记 → 探针）
  // 全微任务，先于回执落定——探针见到的证据资格还是 pending
  const origExec = globalThis.chrome.scripting.executeScript;
  globalThis.chrome.scripting.executeScript = async (opts) => {
    const out = await origExec(opts);
    if (opts.func === injected.clickByRef) await new Promise((r) => setTimeout(r, 60));
    return out;
  };
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('click_element')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 'p1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 'p2', name: 'click_element', arguments: { ref: '#1', on_new_tab: 'allow' } }] };
    return {};
  };
  // 点击回执明确拒绝：identity-changed = 本次输入未执行的未分发证明
  fb.setClickReply({ ok: false, error: 'identity-changed', ref: 'omx-1' });
  const r = await runToolLoop({
    messages: [{ role: 'user', content: '下单并确认' }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');
  const clickMsg = r.messages.filter((m) => m.role === 'tool' && m.name === 'click_element').at(-1);
  assert.ok(clickMsg && clickMsg.isError, '明确拒绝按错误面返回');
  await drainProbes(g); // 观察护栏探针排空（回执已落地，观察寿命按资格归零，不吊真实钟）
  const cand = g.candidates.find((c) => c.tabId === fb.NEW);
  assert.ok(cand && cand.probes.some((p) => p.verdict === 'verified-success'), '前置：候选探针先于回执落定（verified-success）');
  const clickAct = g.actions.get(cand.actionIds[0]);
  assert.ok(clickAct, '点击实例在账');
  assert.equal(clickAct.receiptConclusion, 'not-dispatched', '证据资格：明确未分发（拒绝回执分类挂账）');
  assert.ok(clickAct.status === 'pending_settle' || clickAct.status === 'settled-failed',
    `拒绝后到：失败闭环入账（不得提前结算成成功终态，实得 ${clickAct.status}）`);
  const prop = await g.proposeCandidateTarget({ taskId: g.taskId });
  assert.deepEqual(prop, { ...TARGET_INVALID }, '明确未分发实例的候选不得提案为目标');
  const fin = await finishNavTurn(g, 'end');
  assert.ok(fin && fin.terminal !== 'completed', `收尾不得 completed（失败交还，实得 ${JSON.stringify(fin)}）`);
  assert.equal(g.actions.get(cand.actionIds[0]).status, 'returned', '实例终判失败交还');
});

test('验收 R5-01b：点击候选探针先落、未知回执后到——不提前结算成功，实例进 dispatched-unknown', async () => {
  const clk = mkClock();
  const ORDER = 'https://vela.test/order?no=12';
  const fb = fakeBrowser({
    orderUrl: ORDER, orderTitle: '订单详情',
    orderText: '您的下一步操作已成功处理，订单已生成，预计 3 天送达。',
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const origExec = globalThis.chrome.scripting.executeScript;
  globalThis.chrome.scripting.executeScript = async (opts) => {
    const out = await origExec(opts);
    if (opts.func === injected.clickByRef) await new Promise((r) => setTimeout(r, 60));
    return out;
  };
  const gate = async ({ tool, args, bag }) => {
    const target = await resolveTarget(tool, args, bag && bag.navGuard);
    if (bag) bag.target = target;
    const gv = bag && bag.navGuard ? await bag.navGuard.gateTool({ tool, args, target }) : null;
    if (gv) return gv;
    const pg = createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' });
    return pg({ tool, args, target, nav: bag && bag.navGuard });
  };
  const tools = [byName('snapshot_interactive'), byName('click_element')];
  let turn = 0;
  const callModel = async () => {
    turn += 1;
    if (turn === 1) return { toolCalls: [{ id: 'q1', name: 'snapshot_interactive', arguments: {} }] };
    if (turn === 2) return { toolCalls: [{ id: 'q2', name: 'click_element', arguments: { ref: '#1', on_new_tab: 'allow' } }] };
    return {};
  };
  // 未知回执（dispatch-unknown 标志）：点没点上不能确认——资格改判 unknown、实例进独立未知态
  fb.setClickReply({ dispatchState: 'dispatch-unknown' });
  const r = await runToolLoop({
    messages: [{ role: 'user', content: '下单并确认' }],
    tools, callModel, gate, state: { navGuard: g }, maxSteps: 6,
  });
  assert.equal(r.stopReason, 'end');
  const clickMsg = r.messages.filter((m) => m.role === 'tool' && m.name === 'click_element').at(-1);
  assert.ok(clickMsg && clickMsg.isError, '未知结果按错误面返回');
  assert.ok(clickMsg.content.includes('不能确认点击是否已经发生'), '回执明示结果未知');
  await drainProbes(g);
  const cand = g.candidates.find((c) => c.tabId === fb.NEW);
  assert.ok(cand && cand.probes.some((p) => p.verdict === 'verified-success'), '前置：候选探针先于回执落定（verified-success）');
  const clickAct = g.actions.get(cand.actionIds[0]);
  assert.ok(clickAct, '点击实例在账');
  assert.equal(clickAct.receiptConclusion, 'unknown', '证据资格：未知（改判以最后一次分类为准）');
  assert.equal(clickAct.status, 'dispatched-unknown', `未知回执后到：实例进独立未知态（不得提前结算成成功终态，实得 ${clickAct.status}）`);
  const fin = await finishNavTurn(g, 'end');
  assert.deepEqual(fin, { terminal: 'completed' }, '任务层面正常收尾（未知记录已按 unknownOut 记回执面，与 R3-01b 同形）');
  assert.equal(g.actions.get(cand.actionIds[0]).status, 'dispatched-unknown-final', '实例终判未知收口');
});

// ---------- 验收 R5-02：观察收摊阈不得截断归属窗口内的合法观察期 ----------
// R5 评审复现：窗口未开（点击在途、失败还没落账）时 observationHoldMs 恒返固定一小拍
//（NAV_OBS_REASK_MS=250），finishAwait 的 sig 不随钟变——评审证伪了「生产真实钟下 hold
// 每拍都在变」的前提（首个验证落账前它就是常量），15 秒无变化收摊阈把监听摘掉；归属期限
//（dispatchedTs + 20s）内迟到的新标签页无人接收，失败实例无人冲销。修法：窗口未开时按
// 可翻转 dispatched 实例的实际分发时刻外推剩余归属期限——hold 随钟递减，任何钟域下 sig
// 每拍都在变，收摊阈只留给真没有可等证据的形态。测试全程手动推进拍（接管 setTimeout，
// 逐拍放行 + 虚拟钟同步推进），零真实时长等待，确定性复现两种钟域下的同一行为。

test('验收 R5-02：窗口未开的观察按剩余归属期限存活——15 秒收摊不再丢失窗口内迟到候选', async () => {
  const clk = mkClock();
  const fb = fakeBrowser({
    orderUrl: 'https://vela.test/order?no=5', orderTitle: '订单详情',
    orderText: '您的下一步操作已成功处理，订单已生成，预计 3 天送达。',
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const a1 = clickInst(g, { key: 'click_element #1', tabId: 1 }); // dispatchedTs=10000，归属期限 30000

  // 手动推进拍：接管 setTimeout——观察护栏每拍 NAV_OBS_POLL_MS 的等待落进队列、测试逐拍
  // 放行，每拍虚拟钟 +250ms 与真实时间流逝同构
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const pump = async (beats) => {
    for (let i = 0; i < beats; i++) {
      clk.advance(250);
      const run = q.splice(0);
      for (const fn of run) fn();
      await new Promise((r) => realSetTimeout(r, 0)); // 排空微任务与既有真实宏任务
    }
  };
  const q = [];
  globalThis.setTimeout = (fn) => { q.push(fn); return q.length; };
  globalThis.clearTimeout = () => {};
  let finP = null;
  try {
    const obs = guardNewTabs(1, 'allow', '', 'https://vela.test/app/cart', { nav: g, submitWord: '下一步' });
    assert.ok(obs, '前置：allow 观察护栏挂上（导出测试缝）');
    finP = obs.finishAwait();
    // 60 拍 = 15000ms：修复前 hold 恒 250、sig 恒定，idle 收摊阈恰在此拍数破循环摘监听；
    // 修复后 hold = 30000 − now 每拍递减、sig 每拍变，循环继续
    await pump(60);
    // 失败此刻落账（窗口开，deadline = 26100 + 20000），实例 pending_settle
    clk.advance(1100); // now = 26100
    g.recordAttempt('click_element #1', true, 1, a1.actionId);
    clk.advance(850); // now = 26950：距分发 16950 ≤ 20000，仍在归属期限内
    for (const f of [...fb.listeners.created]) f({ id: fb.NEW, openerTabId: 1, url: '', title: '' });
    fb.releaseNewTab(); // complete → 候选登记 + 探针（监听还活着就该收到）
    // 探针落定 + finishAwait 正常收尾（修复后：失败实例被冲销 → hold 归 0 → 3 拍宽限后退出）
    await pump(12);
    await Promise.race([
      finP,
      new Promise((_res, rej) => realSetTimeout(() => rej(new Error('观察护栏未在预期拍数内收尾')), 1000)),
    ]);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
  const cands = g.candidates.filter((c) => c.tabId === fb.NEW);
  assert.equal(cands.length, 1, '归属期限内迟到的新标签页必须被接收登记（收摊阈不得截断观察期）');
  assert.ok(
    cands[0] && cands[0].probes.some((p) => p.verdict === 'verified-success'),
    '候选探针落定 verified-success',
  );
  assert.equal(inst(g, a1.actionId).status, 'cleared', '失败实例被窗口内迟到证据冲销（cleared，不 orphan）');
  const res = await g.settleAsync('end');
  assert.equal(res.terminal, 'completed', '正常收尾');
});

// ---------- 验收 R5-02b：慢钟域（调用计数钟）的观察仍按收摊阈自终止 ----------
// R5-02 交付车道回放暴露的回归：test-type-text-unit 的 mkNav 钟是调用计数式（now 每次
// +1），R5-02 后 hold ≈ 20000 量级、每拍（真实 250ms）只递减 2~3——收摊阈的 sig 若拿
// hold 原始值，每拍都在变，15 秒无变化收摊永不触发，观察循环真跑 ~4 万拍（小时级真实
// 时长）才等到 hold≤0（该套件 type_text submit 用例把 finishAwait 挂成后台探针，整个
// offline 车道 300s 超时截断的根因）。契约口径：收摊阈认的是「按轮询步长计的推进」——
// hold 每拍递减不足一个 NAV_OBS_POLL_MS 时与常量同形，60 拍无推进必须照常收摊。
// 本测试用真实计时器（不接管 setTimeout）：红 = 22s 真实时长仍没收摊；绿 = 15s 阈收摊。

test('验收 R5-02b：慢钟域（调用计数钟）的观察仍按收摊阈自终止——hold 每拍微减不构成推进', async () => {
  let n = 0;
  const clk = { now: () => 1000 + n++ }; // 调用计数钟：每次询问 +1，无 advance（同 test-type-text-unit mkNav 域）
  const fb = fakeBrowser({
    orderUrl: 'https://vela.test/order?no=5b', orderTitle: '订单详情',
    orderText: '您的下一步操作已成功处理，订单已生成，预计 3 天送达。',
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const a1 = clickInst(g, { key: 'click_element #1b', tabId: 1 }); // dispatched 实例：hold ≈ 20000，窗口未开
  const obs = guardNewTabs(1, 'allow', '', 'https://vela.test/app/cart', { nav: g, submitWord: '下一步' });
  assert.ok(obs, '前置：allow 观察护栏挂上（导出测试缝）');
  const t0 = Date.now();
  await Promise.race([
    obs.finishAwait(),
    new Promise((_res, rej) => setTimeout(() => rej(new Error(
      `观察护栏未按收摊阈自终止（${Math.round(Date.now() - t0)}ms 仍在观察）——hold 每拍微减把 sig 每拍都撬动，收摊阈失效`,
    )), 22000)),
  ]);
  const wall = Date.now() - t0;
  assert.ok(wall >= 14000, `收摊走的是 15s 无变化阈而不是提前退出（实测 ${wall}ms）`);
  assert.ok(fb.listeners.created.length === 0, 'onCreated 监听器零残留');
  assert.ok(fb.listeners.updated.length === 0, 'onUpdated 监听器零残留');
});

// ---------- 验收 R5-03：关联截止时间是成功证据消费的硬边界 ----------
// R5 评审复现：窗口内创建、归属明确的新标签页迟迟不送 complete（模型在途），过截止后
// 613ms 才到——登记按创建时刻归属照收、探针回填照冲销，pending_settle 被洗成 cleared、
// finishNavTurn 变 completed。TRD 口径：到期保守终判，不重开窗；加载宽限不能延长证据
// 有效期。修法两层：登记服从剩余预算（截止后 noteCandidate 拒收）+ 探针回填服从剩余
// 预算（已登记候选的 owner 消费按实例截止时间硬跳过）。

test('验收 R5-03：截止后迟到的加载完成不再冲销失败——登记与探针都服从剩余预算', async () => {
  const clk = mkClock();
  const fb = fakeBrowser({
    orderUrl: 'https://vela.test/order?no=6', orderTitle: '订单详情',
    orderText: '您的下一步操作已成功处理，订单已生成，预计 3 天送达。',
  });
  const g = mkGuard(clk, async (id) => {
    try { return await globalThis.chrome.tabs.get(id); } catch { return null; }
  });
  const a1 = clickInst(g, { key: 'click_element #1', tabId: 1 }); // dispatchedTs=10000
  clk.advance(100); // 10100
  g.recordAttempt('click_element #1', true, 1, a1.actionId); // 失败开窗：deadline = 10100 + 20000 = 30100
  assert.equal(inst(g, a1.actionId).status, 'pending_settle', '前置：失败实例在账（pending_settle）');

  // 新页创建事件在窗口内到达（归属明确：距分发 100ms），complete 迟迟不来（模型在途）
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const q = [];
  const pump = async (beats) => {
    for (let i = 0; i < beats; i++) {
      clk.advance(250);
      const run = q.splice(0);
      for (const fn of run) fn();
      await new Promise((r) => realSetTimeout(r, 0));
    }
  };
  globalThis.setTimeout = (fn) => { q.push(fn); return q.length; };
  globalThis.clearTimeout = () => {};
  let finP = null;
  try {
    const obs = guardNewTabs(1, 'allow', '', 'https://vela.test/app/cart', { nav: g, submitWord: '下一步' });
    assert.ok(obs, '前置：allow 观察护栏挂上');
    finP = obs.finishAwait();
    for (const f of [...fb.listeners.created]) f({ id: fb.NEW, openerTabId: 1, url: '', title: '' });
    await pump(82); // now = 30600：过截止（30100）+500ms，complete 仍未送（模型在途）
    fb.releaseNewTab(); // 截止后 complete 才到（评审复现的 +613ms 迟到宽限同类形态）
    await pump(12); // 探针链落定 + finishAwait 收尾（观察侧 hold 已随窗口归 0）
    await Promise.race([
      finP,
      new Promise((_res, rej) => realSetTimeout(() => rej(new Error('观察护栏未在预期拍数内收尾')), 1000)),
    ]);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
  const cands = g.candidates.filter((c) => c.tabId === fb.NEW);
  assert.equal(cands.length, 0, '截止后的登记拒收（证据消费硬边界：登记服从剩余预算）');
  assert.equal(inst(g, a1.actionId).status, 'pending_settle', '截止后的迟到成功证据不冲销失败实例');
  const res = await g.settleAsync('end');
  assert.equal(res.terminal, 'returned', '到期保守终判：失败实例 returned，不得 completed');
  assert.equal(inst(g, a1.actionId).status, 'returned', '终判 returned');
});

test('验收 R5-03b：已登记候选的探针回填同样服从关联截止——owner 消费按实例截止时间硬跳过', async () => {
  const clk = mkClock();
  const g = mkGuard(clk);
  const a1 = clickInst(g, { key: 'click_element #2', tabId: 1 });
  clk.advance(100); // 10100
  g.recordAttempt('click_element #2', true, 1, a1.actionId); // deadline = 10100 + 20000 = 30100，pending_settle
  const c = candidate(g, { tabId: 2 });
  assert.ok(c.candidateId, '前置：窗口内登记成立');
  clk.advance(20613); // now = 30713：截止后 613ms（评审复现的迟到宽限）
  const v = probeOk(g, c);
  assert.ok(v, '前置：探针回执在（回填本身不被拒，消费被边界跳过）');
  assert.equal(inst(g, a1.actionId).status, 'pending_settle', '截止后的迟到成功证据不冲销失败实例（不重开窗）');
  const res = await g.settleAsync('end');
  assert.equal(res.terminal, 'returned', '收尾 returned 非 completed');
  assert.equal(inst(g, a1.actionId).status, 'returned', '终判 returned');
});

// ---------- S03 内核测试：navLinkProbe 真实命中位置（假 DOM 直驱真实注入函数） ----------
// 修复前 QA 夹具预构造 {hit, navOnly} 返回值（executeScript 假体直接回填），探针内核零覆盖
//——评审复现：导航链接 Vela + 正文 Article about Vela 仍 navOnly:true（「删全部链接同文词」
// 把正文里的同文词一并删掉）。本组用编程式假 DOM 直驱 exported navLinkProbe 本体：夹具给
// 输入（DOM 结构），命中位置由真实内核算出来。假 DOM 同时带老读面（querySelectorAll /
// textContent）与新读面（createTreeWalker / nodeValue / parentElement / tagName）。

const mkProbeHelpers = () => {
  const textOf = (n) => n.nodeType === 3 ? String(n.nodeValue || '') : n.children.map(textOf).join('');
  const T = (s) => ({ nodeType: 3, nodeValue: s, parentElement: null, children: [] });
  const E = (tag, kids = [], parent = null) => {
    const el = { nodeType: 1, tagName: tag.toUpperCase(), children: kids, parentElement: parent };
    Object.defineProperty(el, 'textContent', { get: () => textOf(el) });
    for (const k of kids) k.parentElement = el;
    return el;
  };
  const collectA = (n, out = []) => {
    for (const c of n.children) {
      if (c.nodeType !== 1) continue;
      if (c.tagName === 'A') out.push(c);
      collectA(c, out);
    }
    return out;
  };
  const walkText = function* (root) {
    for (const c of root.children) {
      if (c.nodeType === 3) yield c; else yield* walkText(c);
    }
  };
  const doc = (bodyKids, title) => {
    const body = E('body', bodyKids);
    return {
      body,
      title,
      documentElement: E('html', [body]),
      querySelectorAll: (sel) => (sel === 'a' ? collectA(body) : []),
      createTreeWalker: (root) => {
        const it = walkText(root);
        return { nextNode: () => { const r = it.next(); return r.done ? null : r.value; } };
      },
    };
  };
  return { T, E, doc };
};

test('S03 navLinkProbe 内核：按文本节点祖先判定命中位置——正文同文词不再被链接删词吃掉', () => {
  const { T, E, doc } = mkProbeHelpers();
  const savedDoc = globalThis.document;
  const mount = (kids, title) => {
    const d = doc(kids, title);
    globalThis.document = d;
    return d;
  };
  try {
    // 复现页（评审原文）：导航链接 Vela + 正文 Article about Vela——词在链接祖先之外也有命中
    mount([E('nav', [E('a', [T('Vela')])]), E('p', [T('Article about Vela')])], 'Shop');
    let r = injected.navLinkProbe('Vela');
    assert.deepEqual(r, { hit: true, navOnly: false }, `正文同文词不再吃掉：${JSON.stringify(r)}`);
    // 菜单恰好列着提交词（词只活在 <a> 文本里）——navOnly 语义保持 true
    mount([E('nav', [E('a', [T('取消订单')])]), E('p', [T('订单已确认，感谢购买')])], 'Shop');
    r = injected.navLinkProbe('取消订单');
    assert.deepEqual(r, { hit: true, navOnly: true }, `菜单专属词仍 navOnly：${JSON.stringify(r)}`);
    // 可见范围：script 里的同文词不算正文命中（与正文采集一致——不可见代码不是页面内容）
    mount([E('nav', [E('a', [T('Vela')])]), E('script', [T('var vela = 1;')])], 'Shop');
    r = injected.navLinkProbe('Vela');
    assert.deepEqual(r, { hit: true, navOnly: true }, `script 同文词不计正文：${JSON.stringify(r)}`);
    // 标题闸门保持：词在链接里 + 标题也有 → navOnly=false（不算导航专属）
    mount([E('nav', [E('a', [T('Vela')])]), E('p', [T('nothing here')])], 'Vela — 搜索结果');
    r = injected.navLinkProbe('Vela');
    assert.deepEqual(r, { hit: true, navOnly: false }, `标题命中闸门保持：${JSON.stringify(r)}`);
    // 词只在正文（页面没有导航链接）——真实命中位置：hit=true（找到）、navOnly=false
    mount([E('p', [T('Article about Vela')])], 'Shop');
    r = injected.navLinkProbe('Vela');
    assert.deepEqual(r, { hit: true, navOnly: false }, `正文专属词 hit 真实化：${JSON.stringify(r)}`);
    // 词哪儿都没有 → 未命中
    mount([E('p', [T('nothing at all')])], 'Shop');
    r = injected.navLinkProbe('Vela');
    assert.deepEqual(r, { hit: false, navOnly: false }, `零命中：${JSON.stringify(r)}`);
    // 空词 / body 缺失防御
    assert.deepEqual(injected.navLinkProbe('  '), { hit: false, navOnly: false }, '空词未命中');
    globalThis.document = { title: 'x', body: null, documentElement: null, querySelectorAll: () => [], createTreeWalker: () => ({ nextNode: () => null }) };
    assert.deepEqual(injected.navLinkProbe('x'), { hit: false, navOnly: false }, '无 body 防御不抛');
  } finally {
    globalThis.document = savedDoc;
  }
});

// ---------- R4-07 内核测试：词跨内联节点的纯链接命中不再漏判——按链接祖先聚合可见文本 ----------
// 引入提交 fed9433（S03 逐文本节点独立匹配）的反方向误判：链接整体可见文本 Vela，但拆成
// Ve + <b>la</b> 两个文本节点，没有任何单节点完整命中 → probe {hit:false,navOnly:false} →
// hitIsNavLink=false → extractArticle 聚合读面（innerText）拼出完整词 → bodyHit=true →
// 纯链接误获成功资格（评审复现页 <a href="/menu">Ve<b>la</b></a>）。修法：对最近 <a> 祖先
// 聚合全部可见文本判一次（聚合是逐节点匹配的超集，单节点完整命中的旧形状不受影响）。

test('R4-07 navLinkProbe 内核：词跨内联节点的纯链接命中按链接祖先聚合判位——不再漏报 navOnly', () => {
  const { T, E, doc } = mkProbeHelpers();
  const savedDoc = globalThis.document;
  const mount = (kids, title) => {
    const d = doc(kids, title);
    globalThis.document = d;
    return d;
  };
  try {
    // 评审复现页：词只活在链接里且跨内联节点拆分（Ve + <b>la</b>）——聚合后应判导航专属
    mount([E('a', [T('Ve'), E('b', [T('la')])])], 'Shop');
    let r = injected.navLinkProbe('Vela');
    assert.deepEqual(r, { hit: true, navOnly: true }, `拆分文本节点纯链接命中判导航专属（评审复现）：${JSON.stringify(r)}`);
    // 反例一（评审要求维护）：导航链接和普通正文均含完整提交词——正文证据仍允许（navOnly=false）。
    // 链接侧同样拆分：聚合判位不得把正文同文词吃掉（S03 修复保持）
    mount([E('a', [T('Ve'), E('b', [T('la')])]), E('p', [T('Article about Vela')])], 'Shop');
    r = injected.navLinkProbe('Vela');
    assert.deepEqual(r, { hit: true, navOnly: false }, `拆分链接 + 正文同文词仍允许正文证据：${JSON.stringify(r)}`);
    // 聚合仍守可见范围：链接里拆出的另一半藏在 script 里不算——可见文本拼不出完整词就未命中
    mount([E('a', [T('Ve'), E('script', [T('la')])])], 'Shop');
    r = injected.navLinkProbe('Vela');
    assert.deepEqual(r, { hit: false, navOnly: false }, `链接内隐藏容器不进聚合：${JSON.stringify(r)}`);
    // 单节点完整命中的旧形状（S03 既有钉）不受聚合改写影响
    mount([E('nav', [E('a', [T('取消订单')])]), E('p', [T('订单已确认，感谢购买')])], 'Shop');
    r = injected.navLinkProbe('取消订单');
    assert.deepEqual(r, { hit: true, navOnly: true }, `单节点完整命中形状保持：${JSON.stringify(r)}`);
  } finally {
    globalThis.document = savedDoc;
  }
});

test('R4-07 判定贯通：真实探针 + 生产 classifyContentEvidence——拆分纯链接命中不再误获成功资格', () => {
  const { T, E, doc } = mkProbeHelpers();
  const savedDoc = globalThis.document;
  try {
    // 评审观察到的误判终态：probe {hit:false,navOnly:false} → 接线层 hitIsNavLink=false →
    // 正文命中（extractArticle 聚合读面）→ positive=true → ok=true。这里按 browser-tools.js
    // 接线同款派生（hitIsNavLink = !!(hit && navOnly)）直驱真实分类器，钉终态翻转。
    const d = doc([E('a', [T('Ve'), E('b', [T('la')])])], 'Shop');
    globalThis.document = d;
    const link = injected.navLinkProbe('Vela');
    const g = mkGuard(mkClock());
    const c = candidate(g, { tabId: 2, submitWord: 'Vela' });
    const ev = g.classifyContentEvidence({
      candidate: g.candidates.find((x) => x.candidateId === c.candidateId),
      probe: {
        url: 'https://vela.test/menu', title: '站内导航', text: 'Vela',
        hitIsNavLink: !!(link.hit === true && link.navOnly === true),
      },
    });
    assert.equal(ev.bodyHit, true, '前置：正文聚合读面确有命中（评审 bodyHit=true）');
    assert.equal(ev.ok, false, `拆分纯链接命中不得误获成功资格：${JSON.stringify(ev)}`);
    assert.equal(ev.positive, false, `正向证据应为 false（navBlocked 拦下）：${JSON.stringify(ev)}`);
  } finally {
    globalThis.document = savedDoc;
  }
});

// ---------- R5-04/R5-05 内核测试 fixture：带可见性信息的富假 DOM ----------
// mkProbeHelpers 的元素没有样式 / hidden 语义——navLinkProbe 的渲染层隐藏判定在真实
// 浏览器走 checkVisibility / getComputedStyle，两者在 Node 都不存在（按可见降级）。
// 本 fixture 补两类可见性信号：① el.hidden = true（真实 DOM 的 hidden 属性布尔）；
// ② globalThis.getComputedStyle 桩（读元素挂的 __display / __visibility）——覆盖
// display:none 与 visibility:hidden 两条降级路径。既有三处夹具本体不动。
const mkVisProbeHelpers = () => {
  const base = mkProbeHelpers();
  // vis = { hidden: true } | { display: 'none' } | { visibility: 'hidden' } | 组合
  const E = (tag, kids = [], parent = null, vis = null) => {
    const el = base.E(tag, kids, parent);
    if (vis) {
      if (vis.hidden) el.hidden = true;
      if (vis.display) el.__display = vis.display;
      if (vis.visibility) el.__visibility = vis.visibility;
    }
    return el;
  };
  const withStyleStub = (fn) => {
    const saved = globalThis.getComputedStyle;
    globalThis.getComputedStyle = (el) => ({
      display: el.__display || 'block',
      visibility: el.__visibility || 'visible',
    });
    try {
      return fn();
    } finally {
      if (saved === undefined) delete globalThis.getComputedStyle;
      else globalThis.getComputedStyle = saved;
    }
  };
  return { T: base.T, E, doc: base.doc, withStyleStub };
};

// ---------- 验收 R5-04 内核：链接聚合与正文采集统一可见文本规则 ----------
// Codex R5 复现：<a href="/menu">Ve<span style="display:none">x</span>la</a> 提交词 Vela
// ——聚合读到隐藏 span 的 x 拼成 Vexla，纯链接命中判不出（{hit:false,navOnly:false}），
// 而真浏览器 innerText 正文 = Vela（display:none 不进渲染树）→ bodyHit=true → 纯链接
// 命中误获成功资格。修法：链接聚合排除隐藏后代（hidden 属性 / display:none /
// visibility:hidden），位置归属（最近 <a> 祖先）不变；正文侧同规则（隐藏容器里的同文词
// 不是页面内容）。

test('R5-04 navLinkProbe 内核：链接聚合排除隐藏后代——渲染层不可见的拆分文本不进聚合', () => {
  const { T, E, doc, withStyleStub } = mkVisProbeHelpers();
  const savedDoc = globalThis.document;
  try {
    // 评审复现页（style 路径）：display:none 的 span 夹在拆分文本之间——聚合只拼可见的 Ve+la
    withStyleStub(() => {
      globalThis.document = doc([E('a', [T('Ve'), E('span', [T('x')], null, { display: 'none' }), T('la')], null, { display: null })], 'Shop');
      let r = injected.navLinkProbe('Vela');
      assert.deepEqual(r, { hit: true, navOnly: true }, `display:none 后代不进聚合（评审复现）：${JSON.stringify(r)}`);
      // hidden 属性路径：真实 DOM 的 [hidden] 同样不进渲染树
      globalThis.document = doc([E('a', [T('Ve'), E('span', [T('x')], null, { hidden: true }), T('la')])], 'Shop');
      r = injected.navLinkProbe('Vela');
      assert.deepEqual(r, { hit: true, navOnly: true }, `hidden 属性后代不进聚合：${JSON.stringify(r)}`);
      // visibility:hidden 路径：降级判定链的第三条
      globalThis.document = doc([E('a', [T('Ve'), E('span', [T('x')], null, { visibility: 'hidden' }), T('la')])], 'Shop');
      r = injected.navLinkProbe('Vela');
      assert.deepEqual(r, { hit: true, navOnly: true }, `visibility:hidden 后代不进聚合：${JSON.stringify(r)}`);
    });
    // 正文侧统一可见规则：display:none 容器里的同文词不是页面内容——不产生正文命中
    withStyleStub(() => {
      globalThis.document = doc([E('a', [T('menu')]), E('p', [T('Article about Vela')], null, { display: 'none' })], 'Shop');
      let r = injected.navLinkProbe('Vela');
      assert.deepEqual(r, { hit: false, navOnly: false }, `隐藏正文不产生命中（与 innerText 读面一致）：${JSON.stringify(r)}`);
    });
    // 整条链接隐藏：可见文本里词不存在 → 零命中（此前聚合会误报 navOnly，方向同是保守，
    // 但统一规则后应与 innerText 读面一致判未命中）
    withStyleStub(() => {
      globalThis.document = doc([E('nav', [E('a', [T('Vela')], null, { display: 'none' })])], 'Shop');
      let r = injected.navLinkProbe('Vela');
      assert.deepEqual(r, { hit: false, navOnly: false }, `整条隐藏链接不构成命中：${JSON.stringify(r)}`);
    });
    // 无样式信息环境（Node 无 getComputedStyle、元素无 hidden）：降级按可见，既有形状不变
    globalThis.document = doc([E('a', [T('Ve'), E('b', [T('la')])])], 'Shop');
    const r = injected.navLinkProbe('Vela');
    assert.deepEqual(r, { hit: true, navOnly: true }, `无可见性信号环境按可见降级（R4-07 形状保持）：${JSON.stringify(r)}`);
  } finally {
    globalThis.document = savedDoc;
  }
});

test('R5-04 空白折叠：浏览器折叠后的跨内联词按折叠比对——聚合串多空格不再漏判', () => {
  const { T, E, doc } = mkVisProbeHelpers();
  const savedDoc = globalThis.document;
  try {
    // Codex R5-04 反例：<a>Vela <b> Pro</b></a> 提交词 "Vela Pro"——源码里跨元素边界
    // 有两段空白（'Vela ' + ' Pro'），浏览器渲染折叠成 "Vela Pro"；聚合原样拼接是
    // 'vela  pro'（双空格），includes 判不中 → 纯链接命中漏报。折叠后应判 navOnly
    globalThis.document = doc([E('a', [T('Vela '), E('b', [T(' Pro')])])], 'Shop');
    let r = injected.navLinkProbe('Vela Pro');
    assert.deepEqual(r, { hit: true, navOnly: true }, `跨内联空白折叠命中：${JSON.stringify(r)}`);
    // 折叠不放宽：可见文本拼不出词照旧未命中（隐藏侧规则不因折叠失效）
    globalThis.document = doc([E('a', [T('Ve'), E('b', [T('l a')])])], 'Shop');
    r = injected.navLinkProbe('Vela');
    assert.deepEqual(r, { hit: false, navOnly: false }, `折叠不制造命中：${JSON.stringify(r)}`);
    // 词侧折叠：提交词自带多余空白同样折叠后比对
    globalThis.document = doc([E('a', [T('Vela '), E('b', [T(' Pro')])])], 'Shop');
    r = injected.navLinkProbe('Vela   Pro');
    assert.deepEqual(r, { hit: true, navOnly: true }, `词侧空白同样折叠：${JSON.stringify(r)}`);
  } finally {
    globalThis.document = savedDoc;
  }
});

// ---------- 验收 R5-05 内核：正文与链接一致的跨内联节点匹配 ----------
// Codex R5 复现：链接（Ve+<b>la</b>）和合法正文（Article about Ve+<em>la</em>）同时跨
// 内联节点时，正文逐节点匹配两头都不完整 → bodyHit=false → 纯链接命中整体否决
//（{hit:true,navOnly:true} → insufficient → returned），真实正文证据被吃掉。8870202
//（R4 修复前链接侧也逐节点）同页形是 verified-success。修法：正文分支与链接分支一致
// 的跨内联节点匹配——按最近块级祖先聚合（相邻文本节点块级祖先不同则不拼接，跨块边界
// 不误拼），保留命中所属位置（链接命中记链接、正文命中记正文）。

test('R5-05 navLinkProbe 内核：正文按块级祖先聚合跨内联节点——链接拆分不再是正文命中的一票否决', () => {
  const { T, E, doc } = mkVisProbeHelpers();
  const savedDoc = globalThis.document;
  try {
    // Codex R5-05 复现页：链接与正文同时拆分——正文命中必须保留（navOnly=false）
    globalThis.document = doc([E('nav', [E('a', [T('Ve'), E('b', [T('la')])])]), E('span', [T('Article about Ve'), E('em', [T('la')])])], 'Shop');
    let r = injected.navLinkProbe('Vela');
    assert.deepEqual(r, { hit: true, navOnly: false }, `链接与正文同时拆分，正文证据保留（8870202 行为恢复）：${JSON.stringify(r)}`);
    // 正文专属拆分（链接无同文词）：正文聚合命中照常
    globalThis.document = doc([E('a', [T('menu')]), E('span', [T('Article about Ve'), E('em', [T('la')])])], 'Shop');
    r = injected.navLinkProbe('Vela');
    assert.deepEqual(r, { hit: true, navOnly: false }, `正文拆分命中（链接无同文词）：${JSON.stringify(r)}`);
    // 同块内 inline 拆分照常拼（块级祖先相同的相邻文本节点）
    globalThis.document = doc([E('p', [T('Article about Ve'), E('em', [T('la')]), T(' released today')])], 'Shop');
    r = injected.navLinkProbe('Vela');
    assert.deepEqual(r, { hit: true, navOnly: false }, `同块 inline 拆分正文命中：${JSON.stringify(r)}`);
    // 跨块不误拼：相邻两个块级祖先各持半词——不同桶不拼接，仍不算命中
    globalThis.document = doc([E('p', [T('end of prev Ve')]), E('p', [T('la start of next')])], 'Shop');
    r = injected.navLinkProbe('Vela');
    assert.deepEqual(r, { hit: false, navOnly: false }, `跨块级祖先不误拼：${JSON.stringify(r)}`);
    // 位置归属保持：正文命中在无链接页面照常报 hit（S03 形状，块级聚合是逐节点超集）
    globalThis.document = doc([E('p', [T('Article about Vela')])], 'Shop');
    r = injected.navLinkProbe('Vela');
    assert.deepEqual(r, { hit: true, navOnly: false }, `单节点正文命中形状保持：${JSON.stringify(r)}`);
  } finally {
    globalThis.document = savedDoc;
  }
});

test('R5-05 判定贯通：真实探针 + 生产 classifyContentEvidence——链接与正文同时拆分恢复正文证据（8870202 行为）', () => {
  const { T, E, doc } = mkVisProbeHelpers();
  const savedDoc = globalThis.document;
  try {
    // R4-07 贯通测试同款接线派生（hitIsNavLink = !!(hit && navOnly)）直驱真实分类器：
    // 复现页探针应报 navOnly=false → hitIsNavLink=false → 正文读面（innerText 聚合）
    // 的命中恢复正向证据 → ok=true（8870202 的 verified-success 行为）
    const d = doc([E('nav', [E('a', [T('Ve'), E('b', [T('la')])])]), E('span', [T('Article about Ve'), E('em', [T('la')])])], 'Shop');
    globalThis.document = d;
    const link = injected.navLinkProbe('Vela');
    const g = mkGuard(mkClock());
    const c = candidate(g, { tabId: 2, submitWord: 'Vela' });
    const ev = g.classifyContentEvidence({
      candidate: g.candidates.find((x) => x.candidateId === c.candidateId),
      probe: {
        url: 'https://vela.test/article', title: 'Shop', text: 'Article about Vela',
        hitIsNavLink: !!(link.hit === true && link.navOnly === true),
      },
    });
    assert.equal(ev.bodyHit, true, '前置：正文聚合读面确有命中');
    assert.equal(ev.ok, true, `链接与正文同时拆分恢复正文证据（verified-success 行为）：${JSON.stringify(ev)}`);
    assert.equal(ev.positive, true, `正向证据恢复（不被 navBlocked 拦下）：${JSON.stringify(ev)}`);
  } finally {
    globalThis.document = savedDoc;
  }
});
