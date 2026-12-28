// 第四十二轮拟人操作四件套——nav-guard 状态层单元（node:test，不开浏览器、不装 chrome）。
// 分段（对应 TRD §6.7B 组名申报）：
//   nav-guard 转移表与阻断事件分组   信号 A/B 进入口、范围分表、换路闭环与计数、复核与账本
//   nav-guard 终局与五字段           settle 全分支、交还 JSON 五字段、文本等值标识不出扩展
// 守卫不碰浏览器全局（tabs.get / 时间经 deps 注入），Node 直接 import。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNavGuard, normNavUrl, pathPrefixMatch, crossMainDomain } from '../src/llm/nav-guard.js';
import { NAV_DETOUR_LIMIT, NAV_MESSAGES, RETURN_SCHEMA_KEYS } from '../src/llm/nav-contracts.js';

let tick = 0;
const mk = (deps = {}) => createNavGuard({ now: () => 1000 + tick++, ...deps });
// 信号 A 的标准触发：请求与落地跨主域
const SIGA = (over = {}) => ({
  requestedUrl: 'https://vela.test/go?x=1',
  landedUrl: 'https://other.example.org/land',
  tabId: 1,
  navStatus: 'completed',
  reachedOutside: true,
  ...over,
});
// 成功换路的到达回写（落地与请求一致 → 路径前缀匹配成立）
const ARRIVED = (url, tabId = 1) => ({ requestedUrl: url, landedUrl: url, tabId, navStatus: 'completed', reachedOutside: false });

// ---------- nav-guard 转移表与阻断事件分组 ----------

test('nav-guard 转移表：信号 A 进入 blocked——两 URL 进永久禁试，事件三元组（tab/urls/origin）落账，候选清空', () => {
  const g = mk();
  assert.equal(g.state, 'normal');
  g.noteNavigation(SIGA());
  assert.equal(g.state, 'blocked');
  assert.ok(g.blockedUrls.has('https://vela.test/go?x=1'), '请求 URL 进禁试集');
  assert.ok(g.blockedUrls.has('https://other.example.org/land'), '落地 URL 进禁试集');
  assert.equal(g.blockedEvents.length, 1);
  const ev = g.blockedEvents[0];
  assert.equal(ev.origin, 'signal-a');
  assert.equal(ev.closed, false);
  assert.deepEqual([...ev.tabIds], [1]);
  assert.ok(ev.urls.has('https://vela.test/go?x=1') && ev.urls.has('https://other.example.org/land'));
  assert.equal(g.candidate, null);
});

test('nav-guard 转移表：永久禁试集任何状态先查——open_tab / fetch_url / planNav 对禁试地址（hash 归一）一律拒绝且不终局', async () => {
  const g = mk();
  g.noteNavigation(SIGA());
  for (const [tool, args] of [
    ['open_tab', { url: 'https://vela.test/go?x=1#top' }],
    ['fetch_url', { url: 'https://other.example.org/land' }],
  ]) {
    const v = await g.gateTool({ tool, args, target: { tabId: 2 } });
    assert.deepEqual({ action: v.action, reason: v.reason }, { action: 'block', reason: 'nav-blocked-url' }, `${tool} 对禁试地址`);
    assert.equal(v.note, NAV_MESSAGES.reachedOutside);
    assert.equal(v.message, NAV_MESSAGES.blockedScope);
    assert.equal(v.terminal, undefined, '禁试集拒绝不终局（不写五字段）');
  }
  const p = g.planNav('https://vela.test/go?x=1', { tabId: 2 });
  assert.deepEqual({ action: p.action, reason: p.reason }, { action: 'block', reason: 'nav-blocked-url' });
  assert.equal(normNavUrl('https://vela.test/go?x=1#top'), 'https://vela.test/go?x=1', 'hash 去掉后同一地址');
});

test('nav-guard 转移表：阻断态范围分表——页面工具按 tabId、URL 工具按事件 url；无关 tab / 地址不拦；观察增广未闭合事件', async () => {
  const g = mk();
  g.noteNavigation(SIGA());
  for (const name of ['get_current_page', 'snapshot_interactive', 'click_element', 'type_text', 'wait_for']) {
    const v = await g.gateTool({ tool: name, args: {}, target: { tabId: 1 } });
    assert.equal(v.reason, 'nav-blocked-scope', `${name} 在阻断 tab 上被拦`);
  }
  assert.equal(await g.gateTool({ tool: 'get_current_page', target: { tabId: 2 } }), null, '别的 tab 不拦');
  assert.equal(await g.gateTool({ tool: 'open_tab', args: { url: 'https://vela.test/fresh' }, target: { tabId: 2 } }), null, '合规换路地址放行');
  // 读类观察增广未闭合事件：新观察地址进事件范围，但不进永久禁试集
  await g.noteObservation({ tabId: 1, url: 'https://vela.test/seen-later' });
  assert.ok(!g.blockedUrls.has('https://vela.test/seen-later'), '观察地址不进永久禁试');
  const v = await g.gateTool({ tool: 'open_tab', args: { url: 'https://vela.test/seen-later#h' }, target: { tabId: 2 } });
  assert.equal(v.reason, 'nav-blocked-scope', '事件范围内的地址按范围拦（hash 归一）');
});

test('nav-guard 转移表：成功换路闭环——候选落账计数、到达匹配闭事件回 normal，禁试集与计数保留', () => {
  const g = mk();
  g.noteNavigation(SIGA());
  assert.equal(g.planNav('https://vela.test/fix', { tabId: 1 }), null);
  assert.equal(g.candidate, 'https://vela.test/fix', '阻断态记换路候选');
  assert.equal(g.navExpect.url, 'https://vela.test/fix', '到达态期望登记');
  g.commitDetour('https://vela.test/fix');
  assert.equal(g.detour.count, 1, '浏览器接受导航请求即计数');
  assert.equal(g.candidate, null, '每候选仅提交一次');
  g.commitDetour('https://vela.test/fix');
  assert.equal(g.detour.count, 1, '重复提交不重复计数');
  g.noteNavigation(ARRIVED('https://vela.test/fix'));
  assert.equal(g.state, 'normal', '到达匹配回正常');
  assert.equal(g.blockedEvents[0].closed, true, '触发事件闭合（范围不再拦截）');
  assert.equal(g.detour.count, 1, '计数保留');
  assert.equal(g.blockedUrls.size, 2, '禁试集保留（任务级不清）');
});

test('nav-guard 转移表：换路落地不符到达期望——记失败与尝试明细，状态不回正常', () => {
  const g = mk();
  g.noteNavigation(SIGA());
  g.planNav('https://vela.test/fix', { tabId: 1 });
  g.commitDetour('https://vela.test/fix');
  g.noteNavigation({ requestedUrl: 'https://vela.test/fix', landedUrl: 'https://other.example.org/x', tabId: 1, navStatus: 'completed', reachedOutside: false });
  assert.equal(g.state, 'blocked', '后置条件不成立不回正常');
  assert.equal(g.openFailed, 1, '未闭环失败 +1');
  assert.deepEqual(g.detour.attempts, [{ url: 'https://other.example.org/x', count: 1, outcome: 'postcond-failed' }]);
});

test('nav-guard 转移表：到达期望按 origin + 路径前缀匹配（PRD 冻结口径）', () => {
  assert.equal(pathPrefixMatch('https://vela.test/docs', 'https://vela.test/docs/page2'), true);
  assert.equal(pathPrefixMatch('https://vela.test/docs', 'https://vela.test/other'), false);
  assert.equal(pathPrefixMatch('https://vela.test/', 'https://vela.test/anything'), true, '期望路径为根只比 origin');
  assert.equal(pathPrefixMatch('https://vela.test/a', 'https://other.example.org/a'), false, 'origin 不同不算');
  assert.equal(pathPrefixMatch('https://vela.test/a/b', 'https://vela.test/a'), false, '落地比期望浅不算');
  assert.equal(pathPrefixMatch('', 'https://vela.test/'), false, '解析不了保守 false');
});

test('nav-guard 转移表：换路计数用尽（>2）→ planNav 拒绝并 markReturned（terminal + 五字段）', () => {
  const g = mk();
  assert.equal(NAV_DETOUR_LIMIT, 2);
  g.noteNavigation(SIGA());
  g.planNav('https://vela.test/fix1', { tabId: 1 });
  g.commitDetour('https://vela.test/fix1');
  g.noteNavigation(ARRIVED('https://vela.test/fix1'));
  g.noteNavigation(SIGA({ requestedUrl: 'https://vela.test/go2', landedUrl: 'https://second.example.org/l2' }));
  assert.equal(g.state, 'blocked', '再次越域新事件');
  g.planNav('https://vela.test/fix2', { tabId: 1 });
  g.commitDetour('https://vela.test/fix2');
  g.noteNavigation(ARRIVED('https://vela.test/fix2'));
  assert.equal(g.state, 'normal');
  assert.equal(g.detour.count, 2);
  const v = g.planNav('https://vela.test/third', { tabId: 1 });
  assert.deepEqual({ action: v.action, terminal: v.terminal, reason: v.reason }, { action: 'block', terminal: true, reason: 'returned' });
  assert.equal(v.note, NAV_MESSAGES.returned);
  assert.equal(g.state, 'returned');
  assert.equal(JSON.parse(v.message).suggested_action, '请在页面上完成所需的人工步骤后继续');
});

test('nav-guard 转移表：信号 B——有候选进阻断（signalBAck）+ 观察地址进事件；同范围幂等（signalBAcked）；别 tab 新事件并存', async () => {
  const g = mk();
  await g.noteObservation({ tabId: 3, url: 'https://vela.test/obs' });
  assert.deepEqual(g.signalB(3), { message: NAV_MESSAGES.signalBAck });
  assert.equal(g.state, 'blocked');
  assert.equal(g.blockedEvents[0].origin, 'signal-b');
  assert.ok(g.blockedEvents[0].urls.has('https://vela.test/obs'), '观察地址进事件范围');
  assert.deepEqual(g.signalB(3), { message: NAV_MESSAGES.signalBAcked }, '同范围幂等：合并不重置');
  assert.deepEqual(g.signalB(9), { message: NAV_MESSAGES.signalBAck }, '别的 tab：新事件并存');
  assert.equal(g.blockedEvents.length, 2);
});

test('nav-guard 转移表：信号 B 无换路候选 → 任务终态交还（returned）；returned 后 signalB 无动作', () => {
  const g = mk();
  g.noteNavigation(SIGA());
  g.planNav('https://vela.test/f1', { tabId: 1 });
  g.commitDetour('https://vela.test/f1');
  g.noteNavigation(ARRIVED('https://vela.test/f1'));
  g.noteNavigation(SIGA({ requestedUrl: 'https://vela.test/go2', landedUrl: 'https://second.example.org/l2' }));
  g.planNav('https://vela.test/f2', { tabId: 1 });
  g.commitDetour('https://vela.test/f2');
  g.noteNavigation(ARRIVED('https://vela.test/f2'));
  assert.equal(g.detour.count, NAV_DETOUR_LIMIT);
  assert.deepEqual(g.signalB(1), { message: NAV_MESSAGES.returned });
  assert.equal(g.state, 'returned');
  assert.equal(g.signalB(1), undefined, 'returned 后无动作');
});

test('nav-guard 转移表：timeout 待确认复核——loading 拒绝保留 / 同主域放行结算 / 跨主域结算成信号 A / 关页清记录放行 / 无 getTab 保守拒绝', async () => {
  // loading：拒绝且记录保留
  let tab = { url: 'https://vela.test/now', status: 'loading' };
  let g = mk({ getTab: async () => tab });
  g.pendingNavConfirms.push({ requestedUrl: 'https://vela.test/x', preNavUrl: 'https://vela.test/', tabId: 5, gen: 1, ts: 1 });
  assert.deepEqual(await g.confirmPendingNav(5), { ok: false, reason: NAV_MESSAGES.navigating });
  assert.equal(g.pendingNavConfirms.length, 1, 'loading 保留记录');
  const gateLoading = await g.gateTool({ tool: 'get_current_page', target: { tabId: 5 } });
  assert.equal(gateLoading.reason, 'navigating', 'gate 注入前复核 loading → 拒绝');

  // 同主域完成：放行并清记录；落地按 noteNavigation(completed) 结算（清未闭环失败）
  tab = { url: 'https://vela.test/landed', status: 'complete' };
  g.noteArrival('nav', false, 'u'); // 造一个未闭环失败
  assert.deepEqual(await g.confirmPendingNav(5), { ok: true, landedUrl: 'https://vela.test/landed' });
  assert.equal(g.pendingNavConfirms.length, 0);
  assert.equal(g.openFailed, 0, '可确认落地清未闭环失败');
  assert.equal(g.lastObserved.get(5), 'https://vela.test/landed');

  // 跨主域完成：结算成信号 A（记录先清、事件落账）
  g.pendingNavConfirms.push({ requestedUrl: 'https://vela.test/y', preNavUrl: 'https://vela.test/', tabId: 5, gen: 1, ts: 2 });
  tab = { url: 'https://third.example.org/x', status: 'complete' };
  const c3 = await g.confirmPendingNav(5);
  assert.equal(c3.ok, false);
  assert.equal(c3.reason, NAV_MESSAGES.reachedOutside);
  assert.equal(g.state, 'blocked', '跨主域落地进信号 A');
  const gateScope = await g.gateTool({ tool: 'get_current_page', target: { tabId: 5 } });
  assert.equal(gateScope.reason, 'nav-blocked-scope', '记录已清：待确认不再拦，由阻断范围分表接手');

  // 标签页已关：清记录放行（后续工具自然失败）
  const g2 = mk({ getTab: async () => null });
  g2.pendingNavConfirms.push({ requestedUrl: 'https://vela.test/z', preNavUrl: '', tabId: 6, gen: 0, ts: 0 });
  assert.deepEqual(await g2.confirmPendingNav(6), { ok: true, settled: 'failed' });
  assert.equal(g2.pendingNavConfirms.length, 0);

  // 无 getTab（没接注入依赖）：保守当还在跳，拒绝但不移除
  const g3 = mk();
  g3.pendingNavConfirms.push({ requestedUrl: 'https://vela.test/w', preNavUrl: '', tabId: 7, gen: 0, ts: 0 });
  assert.deepEqual(await g3.confirmPendingNav(7), { ok: false, reason: NAV_MESSAGES.navigating });
  assert.equal(g3.pendingNavConfirms.length, 1);

  // gate 内复核撞跨主域：nav-reached-outside 结论
  const g4 = mk({ getTab: async () => ({ url: 'https://fourth.example.org/z', status: 'complete' }) });
  g4.pendingNavConfirms.push({ requestedUrl: 'https://vela.test/z', preNavUrl: '', tabId: 8, gen: 0, ts: 0 });
  const gateV4 = await g4.gateTool({ tool: 'get_current_page', target: { tabId: 8 } });
  assert.deepEqual({ action: gateV4.action, reason: gateV4.reason }, { action: 'block', reason: 'nav-reached-outside' });
  assert.equal(gateV4.note, NAV_MESSAGES.reachedOutside);
});

test('nav-guard 转移表：读类观察自动复核待确认——完成态落地即结算（跨主域补触发信号 A）', async () => {
  const g = mk({ getTab: async () => ({ url: 'https://fifth.example.org/w', status: 'complete' }) });
  g.pendingNavConfirms.push({ requestedUrl: 'https://vela.test/w', preNavUrl: '', tabId: 2, gen: 0, ts: 0 });
  await g.noteObservation({ tabId: 2, url: 'https://vela.test/obs2' });
  // 复核是顺带的（fire-and-forget，不拖观察路径）：让出一个宏任务等它结算
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(g.pendingNavConfirms.length, 0, '观察回写顺带复核');
  assert.equal(g.state, 'blocked', '跨主域落地 → 信号 A');
  assert.equal(g.lastObserved.get(2), 'https://fifth.example.org/w', '落地地址覆盖观察');
});

test('nav-guard 转移表：提交待验证——非快照工具 resnapshot-first 拒绝，snapshot_interactive 豁免，别的 tab 不拦', async () => {
  const g = mk();
  g.expectSubmit({ tabId: 4, baseline: { title: 't', chars: 10, nodes: 3 }, key: 'ks1' });
  const v = await g.gateTool({ tool: 'click_element', args: {}, target: { tabId: 4 } });
  assert.deepEqual({ action: v.action, reason: v.reason }, { action: 'block', reason: 'resnapshot-first' });
  assert.equal(v.note, NAV_MESSAGES.resnapshotFirst);
  assert.equal(await g.gateTool({ tool: 'snapshot_interactive', target: { tabId: 4 } }), null, '解除 pending 的快照不受拒');
  assert.equal(await g.gateTool({ tool: 'get_current_page', target: { tabId: 6 } }), null, '别的 tab 不拦');
  g.clearPendingFor(4);
  assert.equal(await g.gateTool({ tool: 'click_element', args: {}, target: { tabId: 4 } }), null, '解除后放行');
});

test('nav-guard 转移表：遮罩基线 0 不登记；>0 按 tab:gen 登记 overlay 待验证（click 用）', () => {
  const g = mk();
  assert.equal(g.genOf(4), 0, '无快照代次 0');
  g.expectOverlay({ tabId: 4, baseline: { maskCount: 0 }, key: 'k0' });
  assert.equal(g.pendingActions.size, 0, '普通点击（无遮罩）不登记');
  g.noteSnapshot({ tabId: 4, docId: 'd1', refIdentity: new Map() });
  assert.equal(g.genOf(4), 1);
  g.expectOverlay({ tabId: 4, baseline: { maskCount: 2 }, key: 'k1' });
  const p = [...g.pendingActions.values()][0];
  assert.deepEqual([p.kind, p.tabId, p.gen, p.verified], ['overlay', 4, 1, false]);
  assert.equal(g.pendingFor(4).length, 1);
});

test('nav-guard 转移表：快照回写判定——verify ok 结算 noteArrival、fail 记重试账本、没带 verify 的 pending 保留', () => {
  const g = mk();
  // ok：pending 解除 + noteArrival(true)（清未闭环失败）
  g.noteArrival('nav', false, 'u'); // openFailed 1
  g.expectSubmit({ tabId: 7, baseline: { title: 't', chars: 1, nodes: 1 }, key: 'ok1' });
  g.noteSnapshot({ tabId: 7, docId: 'd2', refIdentity: new Map([['omx-1', 't1']]), verify: [{ key: 'ok1', kind: 'submit', ok: true, evidence: 'https://vela.test/after' }] });
  assert.equal(g.pendingFor(7).length, 0, '已解除');
  assert.equal(g.openFailed, 0, '结算走 noteArrival(true)');
  assert.equal(g.snapshotOf(7).gen, 1);
  assert.equal(g.snapshotOf(7).docId, 'd2');
  assert.equal(g.snapshotOf(7).refIdentity.get('omx-1'), 't1');

  // verify 在场但 ok:false：pending 解除 + recordAttempt(failed)
  g.expectSubmit({ tabId: 7, baseline: {}, key: 'fail1' });
  g.noteSnapshot({ tabId: 7, docId: 'd2', refIdentity: new Map(), verify: [{ key: 'fail1', kind: 'submit', ok: false }] });
  assert.equal(g.pendingFor(7).length, 0);
  assert.deepEqual([g.attempts.get('fail1').count, g.attempts.get('fail1').lastFailed], [1, true], '验证失败写重试账本');

  // 没带 verify：pending 保留，等下一次快照；代次照常推进
  g.expectSubmit({ tabId: 7, baseline: {}, key: 'keep1' });
  g.noteSnapshot({ tabId: 7, docId: 'd3', refIdentity: new Map() });
  assert.equal(g.pendingFor(7).length, 1, '没带验证结果的 pending 保留');
  assert.equal(g.snapshotOf(7).gen, 3, '代次每快照 +1');
});

test('nav-guard 转移表：重试账本——1 次失败不终局、第 2 次失败即终局 markReturned、checkRetry 出 terminal、成功清零', async () => {
  const g = mk();
  assert.equal(g.checkRetry('k'), null);
  g.recordAttempt('k', true);
  assert.equal(g.checkRetry('k'), null, '失败 1 次：≤1 次重试预算内');
  assert.equal(g.openFailed, 1);
  g.recordAttempt('k', true);
  assert.equal(g.state, 'returned', '同动作原样重试 ≤1：第 2 次失败即超限');
  const v = g.checkRetry('k');
  assert.deepEqual({ action: v.action, terminal: v.terminal, reason: v.reason }, { action: 'block', terminal: true, reason: 'returned' });
  assert.equal(v.note, NAV_MESSAGES.retryExhausted);
  assert.equal(JSON.parse(v.message).suggested_action, '请检查地址或手动操作', '超限建议动作');
  // 成功清零
  const g2 = mk();
  g2.recordAttempt('k', true);
  g2.recordAttempt('k', false);
  assert.deepEqual([g2.attempts.get('k').count, g2.attempts.get('k').lastFailed], [0, false]);
  assert.equal(g2.checkRetry('k'), null);
  assert.equal(g2.openFailed, 0);
  // URL 工具在 gate 的重试预检：同地址（hash 归一同键）超限 → terminal
  const g3 = mk();
  const urlKey = `open_tab ${normNavUrl('https://vela.test/same')}`;
  g3.recordAttempt(urlKey, true);
  g3.recordAttempt(urlKey, true);
  const gv = await g3.gateTool({ tool: 'open_tab', args: { url: 'https://vela.test/same#x' } });
  assert.equal(gv.terminal, true, '同地址重试超限在 gate 即终局');
});

test('nav-guard 转移表：type_text 重试键——等值文本同键、等长不同文本异键、键不含原文（等值标识不出扩展）', () => {
  const g = mk();
  const k1 = g.typeTextKey({ desc: '输入框「名称」', text: '秘密值Abc' });
  const k2 = g.typeTextKey({ desc: '输入框「名称」', text: '秘密值Abc' });
  const k3 = g.typeTextKey({ desc: '输入框「名称」', text: '一共有六个字' });
  const k4 = g.typeTextKey({ desc: '输入框「邮箱」', text: '秘密值Abc' });
  assert.equal(k1, k2, '等值文本同键');
  assert.notEqual(k1, k3, '等长不同文本异键');
  assert.notEqual(k1, k4, '元素描述参与键');
  assert.ok(!k1.includes('秘密值Abc') && !k3.includes('一共有六个字'), '键不含原文');
  assert.match(k1, /^type_text .+ t1$/);
  assert.match(k3, / t2$/, '第二个文本拿到独立标识');
});

test('nav-guard 转移表：新开一次额度——commitNewTab 后拒绝；returned 下终局最先', () => {
  const g = mk();
  assert.equal(g.planNewTab(), null);
  g.commitNewTab();
  const v = g.planNewTab();
  assert.deepEqual({ action: v.action, reason: v.reason }, { action: 'block', reason: 'new-tab-once' });
  assert.equal(v.note, NAV_MESSAGES.newTabOnce);
  g.markReturned({ kind: 'nav-block' });
  assert.equal(g.planNewTab().terminal, true, 'returned 下 planNewTab 也终局');
});

test('nav-guard 转移表：returned 终局最先——gateTool / planNav 一律 terminal block + 五字段 JSON', async () => {
  const g = mk();
  g.markReturned({ kind: 'nav-block', tabId: 3 });
  await g.noteObservation({ tabId: 3, url: 'https://vela.test/z' });
  for (const p of [
    g.gateTool({ tool: 'get_current_page', target: { tabId: 3 } }),
    g.gateTool({ tool: 'open_tab', args: { url: 'https://vela.test/any' }, target: { tabId: 3 } }),
    Promise.resolve(g.planNav('https://vela.test/any2', { tabId: 3 })),
    Promise.resolve(g.planNav('https://vela.test/go?x=1', { tabId: 3 })), // 禁试地址也一样按 returned 终局
  ]) {
    const v = await p;
    assert.deepEqual({ action: v.action, terminal: v.terminal, reason: v.reason }, { action: 'block', terminal: true, reason: 'returned' });
    assert.equal(v.note, NAV_MESSAGES.returned);
    assert.deepEqual(Object.keys(JSON.parse(v.message)), [...RETURN_SCHEMA_KEYS]);
  }
});

test('nav-guard 转移表：crossMainDomain——同主域子域不算跨、多段公共后缀按主体、两段国别域与 IP 各算各、解析不了 false', () => {
  assert.equal(crossMainDomain('https://a.example.com/', 'https://b.example.com/'), false, '同主域子域');
  assert.equal(crossMainDomain('https://vela.test/', 'https://vela.test/page2'), false);
  assert.equal(crossMainDomain('https://a.example.co.uk/', 'https://b.example.co.uk/'), false, '同主体');
  assert.equal(crossMainDomain('https://a.example.co.uk/', 'https://a.other.co.uk/'), true, '不同主体');
  assert.equal(crossMainDomain('https://x.test/', 'https://y.test/'), true, '两段表外后缀各算各');
  assert.equal(crossMainDomain('http://192.168.1.5/', 'http://192.168.1.6/'), true, 'IP 各算各');
  assert.equal(crossMainDomain('', 'https://vela.test/'), false, '解析不了保守不误伤');
});

// ---------- nav-guard 终局与五字段 ----------

test('nav-guard 终局：settle——非 end 不结算（guard 随实例消亡）；正常收尾 completed；blocked 收尾转 returned', () => {
  assert.equal(mk().settle('max_steps'), null);
  assert.equal(mk().settle('cancelled'), null);
  assert.equal(mk().settle('error'), null);
  assert.deepEqual(mk().settle('end'), { terminal: 'completed' }, '干净正常收尾');
  const g = mk();
  g.signalB(1);
  const s = g.settle('end');
  assert.equal(s.terminal, 'returned');
  assert.ok(typeof s.message === 'string' && s.message.length > 0);
  const g2 = mk();
  g2.markReturned({ kind: 'retry' });
  assert.deepEqual({ terminal: g2.settle('end').terminal }, { terminal: 'returned' }, '已终态原样');
});

test('nav-guard 终局：未验证 pending / 未闭环失败 / 待确认导航 → 正常收尾也交还', () => {
  const a = mk();
  a.expectSubmit({ tabId: 1, baseline: {}, key: 'p1' });
  const sa = a.settle('end');
  assert.equal(sa.terminal, 'returned');
  assert.equal(a.attempts.get('p1').count, 1, 'pending 结算为未验证失败');
  assert.equal(JSON.parse(sa.message).step, '操作结果未得到确认');
  const b = mk();
  b.noteArrival('nav', false, 'u');
  assert.equal(JSON.parse(b.settle('end').message).step, '存在未完成的导航或未确认的操作结果');
  const c = mk();
  c.pendingNavConfirms.push({ requestedUrl: 'https://vela.test/u', preNavUrl: '', tabId: 1, gen: 0, ts: 0 });
  assert.equal(c.settle('end').terminal, 'returned');
});

test('nav-guard 终局：到达态 postcond 失败不被同事件回写洗掉——noteNavigation 带回判定，接线层并进 failed 位（重定向改路径 → settle 交还）', () => {
  const g = mk();
  assert.equal(g.planNav('https://vela.test/x-www'), null, '正常态 planNav 放行并登记到达态期望');
  // 302 改路径落到 www 域：completed 但 postcond 不符（origin 都不一样了）
  const v = g.noteNavigation({ requestedUrl: 'https://vela.test/x-www', landedUrl: 'https://www.vela.test/v-www', tabId: 3, navStatus: 'completed', reachedOutside: false });
  assert.equal(v && v.postcondOk, false, 'noteNavigation 带回到达态判定给接线层');
  assert.equal(g.state, 'normal', '同主域不算越域，不进阻断态');
  // browser-tools open_tab 接线：把 postcond 失败并进重试账本的 failed 位（不再被成功回写清掉）
  g.recordAttempt(`open_tab ${normNavUrl('https://vela.test/x-www')}`, true);
  const s = g.settle('end');
  assert.equal(s.terminal, 'returned', 'postcond 失败留存 → 正常收尾也交还');
  assert.equal(JSON.parse(s.message).step, '存在未完成的导航或未确认的操作结果');
  // 对照：postcond 真成功的导航照常结算既有失败（recordAttempt(false) 清当前键 + 成功回写 closeFailure）
  const g2 = mk();
  g2.planNav('https://vela.test/p1');
  g2.noteNavigation({ requestedUrl: 'https://vela.test/p1', landedUrl: 'https://vela.test/p1', tabId: 1, navStatus: 'failed', reachedOutside: false });
  g2.recordAttempt(`open_tab ${normNavUrl('https://vela.test/p1')}`, true);
  g2.planNav('https://vela.test/p2');
  const v2 = g2.noteNavigation({ requestedUrl: 'https://vela.test/p2', landedUrl: 'https://vela.test/p2/sub', tabId: 1, navStatus: 'completed', reachedOutside: false });
  assert.equal(v2 && v2.postcondOk, true, '同源路径前缀匹配=到达成功');
  g2.recordAttempt(`open_tab ${normNavUrl('https://vela.test/p2')}`, false);
  assert.deepEqual(g2.settle('end'), { terminal: 'completed' }, '恢复成功后干净收尾');
});

test('nav-guard 终局：五字段 JSON——RETURN_SCHEMA_KEYS 键序、tried_paths 数组对象、current_url 按触发 tab、suggested_action 固定映射', async () => {
  const g = mk();
  g.noteNavigation(SIGA());
  g.planNav('https://vela.test/f1', { tabId: 1 });
  g.commitDetour('https://vela.test/f1');
  g.noteNavigation({ requestedUrl: 'https://vela.test/f1', landedUrl: 'https://miss.example.org/x', tabId: 1, navStatus: 'completed', reachedOutside: false });
  await g.noteObservation({ tabId: 9, url: 'https://vela.test/cur' });
  g.markReturned({ kind: 'nav-block', tabId: 9, step: '卡在第二步', expectedVsActual: '期望表单页，落在错误页' });
  const obj = JSON.parse(g.returnMessage());
  assert.deepEqual(Object.keys(obj), [...RETURN_SCHEMA_KEYS], '键名与键序 = 契约单一源');
  assert.equal(obj.step, '卡在第二步');
  assert.equal(obj.expected_vs_actual, '期望表单页，落在错误页');
  assert.equal(obj.current_url, 'https://vela.test/cur', '取触发 tab 的最近观察');
  assert.equal(obj.suggested_action, '请检查地址或手动操作', 'nav-block 固定建议');
  assert.ok(Array.isArray(obj.tried_paths) && obj.tried_paths.length === 1, 'tried_paths 是数组');
  assert.deepEqual(obj.tried_paths[0], { url: 'https://miss.example.org/x', count: 1, outcome: 'postcond-failed' });
  // suggested_action：映射 / 缺省 / 显式覆盖
  const g2 = mk();
  g2.markReturned({ kind: 'login-wall' });
  assert.equal(JSON.parse(g2.returnMessage()).suggested_action, '请登录后重试');
  const g3 = mk();
  g3.markReturned({});
  assert.equal(JSON.parse(g3.returnMessage()).suggested_action, '请在页面上完成所需的人工步骤后继续', '无分类依据用通用建议（不凭空分类）');
  const g4 = mk();
  g4.markReturned({ suggestedAction: '请重试' });
  assert.equal(JSON.parse(g4.returnMessage()).suggested_action, '请重试', '显式覆盖优先');
  // markReturned 幂等：首次入账优先
  g4.markReturned({ kind: 'login-wall', step: '别的' });
  assert.equal(JSON.parse(g4.returnMessage()).step, '任务停止', '终态幂等');
});
