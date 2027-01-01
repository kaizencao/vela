// 第四十二轮拟人操作四件套——nav-guard 状态层单元（node:test，不开浏览器、不装 chrome）。
// 分段（对应 TRD §6.7B 组名申报）：
//   nav-guard 转移表与阻断事件分组   信号 A/B 进入口、范围分表、换路闭环与计数、复核与账本
//   nav-guard 终局与五字段           settle 全分支、交还 JSON 五字段、文本等值标识不出扩展
// 修复轮钉住的行为（B07 待确认按记录自身期望结算 / B09 到达只闭相关事件 / B10②③ 额度只在
// 阻断态限、失败按键结算 / B13②③ 五字段归属与去查询串）都用断言钉死。
// 二轮修复追加钉（R2）：B05 同代次双 pending 并存（键带 kind）/ B07 失败进账建立事件归属、
// 结算与幕清扫只碰归属集（URL 推断废除）/ B08 幕清扫按归属键 / B12 成功统一 recordAttempt(false)
// 清账本 / B14 失败账本兜底 returned 归属（current_url 不再空串）。
// 守卫不碰浏览器全局（tabs.get / 时间经 deps 注入），Node 直接 import。
// 域名口径：脚本样例一律用 *.test 占位域名（零站点定制守卫 B16），区域后缀算法用例除外。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createNavGuard, normNavUrl, pathPrefixMatch, crossMainDomain } from '../src/llm/nav-guard.js';
import { ASSOCIATE_WINDOW_MS, NAV_DETOUR_LIMIT, NAV_MESSAGES, RETURN_SCHEMA_KEYS } from '../src/llm/nav-contracts.js';

let tick = 0;
// setTimer 同步到点（r43 B02：settleAsync 终判等待经 deps.setTimer 注入；单测假时钟不走真等待，
// 等待语义本身的钉在 verify-nav-ledger-qa 的 B02 三时序）
const mk = (deps = {}) => createNavGuard({ now: () => 1000 + tick++, setTimer: (fn) => { fn(); return 0; }, ...deps });
// 信号 A 的标准触发：请求与落地跨主域
const SIGA = (over = {}) => ({
  requestedUrl: 'https://vela.test/go?x=1',
  landedUrl: 'https://other.test/land',
  tabId: 1,
  navStatus: 'completed',
  reachedOutside: true,
  ...over,
});
// 成功换路的到达回写（落地与请求一致 → 路径前缀匹配成立）
const ARRIVED = (url, tabId = 1) => ({ requestedUrl: url, landedUrl: url, tabId, navStatus: 'completed', reachedOutside: false });
const unclosedCount = (g) => g.blockedEvents.filter((e) => !e.closed).length;

// ---------- nav-guard 转移表与阻断事件分组 ----------

test('nav-guard 转移表：信号 A 进入 blocked——两 URL 进永久禁试，事件三元组（tab/urls/origin）落账，候选清空', () => {
  const g = mk();
  assert.equal(g.state, 'normal');
  g.noteNavigation(SIGA());
  assert.equal(g.state, 'blocked');
  assert.ok(g.blockedUrls.has('https://vela.test/go?x=1'), '请求 URL 进禁试集');
  assert.ok(g.blockedUrls.has('https://other.test/land'), '落地 URL 进禁试集');
  assert.equal(g.blockedEvents.length, 1);
  const ev = g.blockedEvents[0];
  assert.equal(ev.origin, 'signal-a');
  assert.equal(ev.closed, false);
  assert.deepEqual([...ev.tabIds], [1]);
  assert.ok(ev.urls.has('https://vela.test/go?x=1') && ev.urls.has('https://other.test/land'));
  assert.equal(g.candidate, null);
});

test('nav-guard 转移表：永久禁试集任何状态先查——open_tab / fetch_url / planNav 对禁试地址（hash 归一）一律拒绝且不终局', async () => {
  const g = mk();
  g.noteNavigation(SIGA());
  for (const [tool, args] of [
    ['open_tab', { url: 'https://vela.test/go?x=1#top' }],
    ['fetch_url', { url: 'https://other.test/land' }],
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

test('nav-guard 转移表：成功换路闭环——候选落账计数（detour-committed 进尝试明细）、到达匹配闭事件回 normal，禁试集与计数保留', () => {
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
  // B13③：换路尝试进 tried_paths 账本（不只到达失败才记）
  assert.deepEqual(g.detour.attempts, [{ url: 'https://vela.test/fix', count: 1, outcome: 'detour-committed' }]);
});

test('nav-guard 转移表：换路落地不符到达期望——按键记失败与尝试明细（B10③），状态不回正常', () => {
  const g = mk();
  g.noteNavigation(SIGA());
  g.planNav('https://vela.test/fix', { tabId: 1 });
  g.commitDetour('https://vela.test/fix');
  g.noteNavigation({ requestedUrl: 'https://vela.test/fix', landedUrl: 'https://other.test/x', tabId: 1, navStatus: 'completed', reachedOutside: false });
  assert.equal(g.state, 'blocked', '后置条件不成立不回正常');
  assert.equal(g.openFailures.size, 1, '未闭环失败按键记 1 个');
  assert.ok(g.openFailures.has('open_tab https://vela.test/fix'), '失败键=该次导航自己的重试键');
  assert.deepEqual(g.detour.attempts, [
    { url: 'https://vela.test/fix', count: 1, outcome: 'detour-committed' },
    { url: 'https://other.test/x', count: 1, outcome: 'postcond-failed' },
  ]);
});

test('nav-guard 转移表：到达期望按 origin + 路径前缀匹配（PRD 冻结口径）', () => {
  assert.equal(pathPrefixMatch('https://vela.test/docs', 'https://vela.test/docs/page2'), true);
  assert.equal(pathPrefixMatch('https://vela.test/docs', 'https://vela.test/other'), false);
  assert.equal(pathPrefixMatch('https://vela.test/', 'https://vela.test/anything'), true, '期望路径为根只比 origin');
  assert.equal(pathPrefixMatch('https://vela.test/a', 'https://other.test/a'), false, 'origin 不同不算');
  assert.equal(pathPrefixMatch('https://vela.test/a/b', 'https://vela.test/a'), false, '落地比期望浅不算');
  assert.equal(pathPrefixMatch('', 'https://vela.test/'), false, '解析不了保守 false');
});

test('nav-guard 转移表：换路额度只在阻断态限（B10②）——正常态导航不占额度不限流；回到阻断态额度用尽才终局', () => {
  const g = mk();
  assert.equal(NAV_DETOUR_LIMIT, 2);
  g.noteNavigation(SIGA());
  g.planNav('https://vela.test/fix1', { tabId: 1 });
  g.commitDetour('https://vela.test/fix1');
  g.noteNavigation(ARRIVED('https://vela.test/fix1'));
  g.noteNavigation(SIGA({ requestedUrl: 'https://vela.test/go2', landedUrl: 'https://second.test/l2' }));
  assert.equal(g.state, 'blocked', '再次越域新事件');
  g.planNav('https://vela.test/fix2', { tabId: 1 });
  g.commitDetour('https://vela.test/fix2');
  g.noteNavigation(ARRIVED('https://vela.test/fix2'));
  assert.equal(g.state, 'normal');
  assert.equal(g.detour.count, 2);
  // 正常态：历史额度用尽不影响普通导航（B10②——额度是「阻断态下允许的绕路次数」）
  assert.equal(g.planNav('https://vela.test/third', { tabId: 1 }), null, '正常态 planNav 放行');
  // 再次越域回到阻断态：额度已用尽 → 终局交还
  g.noteNavigation(SIGA({ requestedUrl: 'https://vela.test/go3', landedUrl: 'https://third.test/l3' }));
  assert.equal(g.state, 'blocked');
  const v = g.planNav('https://vela.test/fix3', { tabId: 1 });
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
  assert.ok(g.blockedEvents[0].urls.has('https://vela.test/obs'), '观察地址进事件范围（B08：来源 URL 也拦）');
  assert.deepEqual(g.signalB(3), { message: NAV_MESSAGES.signalBAcked }, '同范围幂等：合并不重置');
  assert.deepEqual(g.signalB(9), { message: NAV_MESSAGES.signalBAck }, '别的 tab：新事件并存');
  assert.equal(g.blockedEvents.length, 2);
});

test('nav-guard 转移表：信号 B 归属（B08）——无调用目标按最近观察 tab；无目标也无观察 → 保守交还如实说明', async () => {
  // 两个 tab 都有观察：取观察时间序最近的那个（tab 4）
  const g = mk();
  await g.noteObservation({ tabId: 3, url: 'https://vela.test/a' });
  await g.noteObservation({ tabId: 4, url: 'https://vela.test/b' });
  g.signalB(null);
  assert.equal(g.state, 'blocked');
  assert.ok([...g.blockedEvents.at(-1).tabIds].includes(4), '归属最近观察的 tab');
  // 保守路径：没有调用目标、也没有任何观察记录 → 不造无范围事件，直接交还
  const g2 = mk();
  assert.deepEqual(g2.signalB(null), { message: NAV_MESSAGES.returned });
  assert.equal(g2.state, 'returned');
  const obj = JSON.parse(g2.returnMessage());
  assert.equal(obj.step, '声明了人工步骤，但无法定位卡点所在页面，交还人工处理');
  assert.equal(obj.current_url, '', '无观察地址：current_url 如实留空');
});

test('nav-guard 转移表：信号 B 无换路候选 → 任务终态交还（returned）；returned 后 signalB 无动作', () => {
  const g = mk();
  g.noteNavigation(SIGA());
  g.planNav('https://vela.test/f1', { tabId: 1 });
  g.commitDetour('https://vela.test/f1');
  g.noteNavigation(ARRIVED('https://vela.test/f1'));
  g.noteNavigation(SIGA({ requestedUrl: 'https://vela.test/go2', landedUrl: 'https://second.test/l2' }));
  g.planNav('https://vela.test/f2', { tabId: 1 });
  g.commitDetour('https://vela.test/f2');
  g.noteNavigation(ARRIVED('https://vela.test/f2'));
  assert.equal(g.detour.count, NAV_DETOUR_LIMIT);
  assert.deepEqual(g.signalB(1), { message: NAV_MESSAGES.returned });
  assert.equal(g.state, 'returned');
  assert.equal(g.signalB(1), undefined, 'returned 后无动作');
});

test('nav-guard 转移表：成功换路只闭合相关事件（B09）——到达 tab 的闭，别的 tab 的未闭合事件保持阻断', async () => {
  const g = mk();
  g.noteNavigation(SIGA()); // tab 1 的信号 A 事件
  await g.noteObservation({ tabId: 5, url: 'https://vela.test/obs5' });
  g.signalB(5); // tab 5 的信号 B 事件并存（并集拦截）
  assert.equal(g.blockedEvents.length, 2);
  assert.equal(unclosedCount(g), 2);
  g.planNav('https://vela.test/fix', { tabId: 1 });
  g.commitDetour('https://vela.test/fix');
  g.noteNavigation(ARRIVED('https://vela.test/fix')); // tab 1 到达成功
  assert.equal(g.blockedEvents[0].closed, true, '到达 tab 的事件闭合');
  assert.equal(g.blockedEvents[1].closed, false, '别的 tab 的事件不被无关成功放行');
  assert.equal(g.state, 'blocked', '还有未闭合事件不回正常');
  // 第二次绕路把 tab 5 的事件也闭掉 → 回正常
  g.planNav('https://vela.test/fix5', { tabId: 5 });
  g.commitDetour('https://vela.test/fix5');
  g.noteNavigation(ARRIVED('https://vela.test/fix5', 5));
  assert.equal(g.blockedEvents[1].closed, true);
  assert.equal(g.state, 'normal', '全部事件闭合才回正常');
});

test('nav-guard 转移表：timeout 待确认复核——loading 拒绝保留 / 按记录自身期望结算 / 跨主域结算成信号 A / 关页清记录放行 / 无 getTab 保守拒绝', async () => {
  // loading：拒绝且记录保留
  let tab = { url: 'https://vela.test/now', status: 'loading' };
  let g = mk({ getTab: async () => tab });
  g.pendingNavConfirms.push({ requestedUrl: 'https://vela.test/x', preNavUrl: 'https://vela.test/', tabId: 5, gen: 1, ts: 1, key: 'open_tab https://vela.test/x' });
  assert.deepEqual(await g.confirmPendingNav(5), { ok: false, reason: NAV_MESSAGES.navigating });
  assert.equal(g.pendingNavConfirms.length, 1, 'loading 保留记录');
  const gateLoading = await g.gateTool({ tool: 'get_current_page', target: { tabId: 5 } });
  assert.equal(gateLoading.reason, 'navigating', 'gate 注入前复核 loading → 拒绝');

  // 同主域完成：放行并清记录；落地按记录自身期望结算（B07）——本次导航的键收口，
  // 别的键的未闭环失败不被洗（B10③）
  tab = { url: 'https://vela.test/x/ok', status: 'complete' };
  g.noteArrival('nav', false, { key: 'u' }); // 造一个别的键的未闭环失败
  assert.deepEqual(await g.confirmPendingNav(5), { ok: true, landedUrl: 'https://vela.test/x/ok' });
  assert.equal(g.pendingNavConfirms.length, 0);
  assert.equal(g.openFailures.has('open_tab https://vela.test/x'), false, '到达成功收口本次导航自己的键');
  assert.ok(g.openFailures.has('u'), '无关键的失败不被别的成功洗掉');
  assert.equal(g.lastObserved.get(5).url, 'https://vela.test/x/ok', '观察记 { url, ts }');

  // 跨主域完成：结算成信号 A（记录先清、事件落账）
  g.pendingNavConfirms.push({ requestedUrl: 'https://vela.test/y', preNavUrl: 'https://vela.test/', tabId: 5, gen: 1, ts: 2, key: 'open_tab https://vela.test/y' });
  tab = { url: 'https://third.test/x', status: 'complete' };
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
  const g4 = mk({ getTab: async () => ({ url: 'https://fourth.test/z', status: 'complete' }) });
  g4.pendingNavConfirms.push({ requestedUrl: 'https://vela.test/z', preNavUrl: '', tabId: 8, gen: 0, ts: 0 });
  const gateV4 = await g4.gateTool({ tool: 'get_current_page', target: { tabId: 8 } });
  assert.deepEqual({ action: gateV4.action, reason: gateV4.reason }, { action: 'block', reason: 'nav-reached-outside' });
  assert.equal(gateV4.note, NAV_MESSAGES.reachedOutside);
});

test('nav-guard 转移表：读类观察自动复核待确认——完成态落地即结算（跨主域补触发信号 A）', async () => {
  const g = mk({ getTab: async () => ({ url: 'https://fifth.test/w', status: 'complete' }) });
  g.pendingNavConfirms.push({ requestedUrl: 'https://vela.test/w', preNavUrl: '', tabId: 2, gen: 0, ts: 0 });
  await g.noteObservation({ tabId: 2, url: 'https://vela.test/obs2' });
  assert.equal(g.pendingNavConfirms.length, 0, '观察回写等待结算完成（B07）');
  assert.equal(g.state, 'blocked', '跨主域落地 → 信号 A');
  assert.equal(g.lastObserved.get(2).url, 'https://fifth.test/w', '落地地址覆盖观察');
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

test('nav-guard 转移表：快照回写判定——verify ok 按键结算（B11④）、fail 记重试账本与尝试明细、没带 verify 的 pending 保留', () => {
  const g = mk();
  // ok：pending 解除 + 同键未闭环失败收口（别的键不洗）；B11④ 的 recordAttempt(false) 在此一并钉住
  g.recordAttempt('ok1', true); // 造 ok1 的未闭环失败（attempts count 1 + openFailures）
  g.recordAttempt('unrelated', true); // 别的键的失败
  g.expectSubmit({ tabId: 7, baseline: { title: 't', chars: 1, nodes: 1 }, key: 'ok1' });
  g.noteSnapshot({ tabId: 7, docId: 'd2', refIdentity: new Map([['omx-1', 't1']]), verify: [{ key: 'ok1', kind: 'submit', ok: true, evidence: 'https://vela.test/after' }] });
  assert.equal(g.pendingFor(7).length, 0, '已解除');
  assert.ok(!g.openFailures.has('ok1'), '结算走 noteArrival(true)：同键收口');
  assert.ok(g.openFailures.has('unrelated'), '无关键的失败不洗');
  assert.deepEqual([g.attempts.get('ok1').count, g.attempts.get('ok1').lastFailed], [0, false], '验证成功补记 recordAttempt(false)');
  assert.equal(g.snapshotOf(7).gen, 1);
  assert.equal(g.snapshotOf(7).docId, 'd2');
  assert.equal(g.snapshotOf(7).refIdentity.get('omx-1'), 't1');

  // verify 在场但 ok:false：pending 解除 + recordAttempt(failed) + 尝试明细进 tried_paths
  g.expectSubmit({ tabId: 7, baseline: {}, key: 'fail1' });
  g.noteSnapshot({ tabId: 7, docId: 'd2', refIdentity: new Map(), verify: [{ key: 'fail1', kind: 'submit', ok: false }] });
  assert.equal(g.pendingFor(7).length, 0);
  assert.deepEqual([g.attempts.get('fail1').count, g.attempts.get('fail1').lastFailed], [1, true], '验证失败写重试账本');
  assert.deepEqual(g.detour.attempts.at(-1), { url: '', count: 0, outcome: 'submit-verify-failed' }, '验证失败进尝试明细（B13③）');

  // 没带 verify：pending 保留，等下一次快照；代次照常推进
  g.expectSubmit({ tabId: 7, baseline: {}, key: 'keep1' });
  g.noteSnapshot({ tabId: 7, docId: 'd3', refIdentity: new Map() });
  assert.equal(g.pendingFor(7).length, 1, '没带验证结果的 pending 保留');
  assert.equal(g.snapshotOf(7).gen, 3, '代次每快照 +1');

  // r43 A 申报反转（:304-353）：verify 结算同时走实例账本——armed→dispatched 实例经带
  // actionId 的 verify 结算 settled-success，重试链解除被重试实例（deriveLedger 派生实例集合）
  const gi = mk();
  const f1 = gi.armAction({ retryKey: 'v-key', kind: 'submit', tabId: 7 });
  gi.settleAction(f1.actionId, 'dispatched');
  gi.recordAttempt('v-key', true, 7, f1.actionId); // 首败：实例 settled-failed + 关联窗口开窗
  assert.equal(gi.actions.get(f1.actionId).status, 'pending_settle', '首败实例入账并进可恢复态（D1① 窗口开放即可）');
  assert.ok(gi.windowDeadlineTs != null, '首个失败实例冻结窗口截止');
  const r1 = gi.armAction({ retryKey: 'v-key', kind: 'submit', tabId: 7 });
  assert.equal(r1.retryOfActionId, f1.actionId, '重试实例指回最早的开放失败实例');
  gi.settleAction(r1.actionId, 'dispatched');
  gi.expectSubmit({ tabId: 7, baseline: {}, key: 'v-key', actionId: r1.actionId });
  gi.noteSnapshot({ tabId: 7, docId: 'd9', refIdentity: new Map(), verify: [{ actionId: r1.actionId, key: 'v-key', kind: 'submit', ok: true, evidence: 'https://vela.test/after' }] });
  assert.equal(gi.actions.get(r1.actionId).status, 'settled-success', 'verify ok 实例结算成功');
  assert.equal(gi.actions.get(f1.actionId).status, 'cleared', '重试成功解除被重试实例（D1② 重试链）');
  const led = gi.deriveLedger();
  assert.equal(led.openFailures.size, 0, '派生 openFailures（实例集合）空');
  assert.ok(!led.attempts.has('v-key'), '计数实例清零后键不进派生 attempts');
});

test('nav-guard 转移表：重试账本——1 次失败不终局、第 2 次失败即终局 markReturned、checkRetry 出 terminal、成功按键清零', async () => {
  const g = mk();
  assert.equal(g.checkRetry('k'), null);
  g.recordAttempt('k', true);
  assert.equal(g.checkRetry('k'), null, '失败 1 次：≤1 次重试预算内');
  assert.equal(g.openFailures.size, 1, '未闭环失败按键记');
  g.recordAttempt('k', true);
  assert.equal(g.state, 'returned', '同动作原样重试 ≤1：第 2 次失败即超限');
  const v = g.checkRetry('k');
  assert.deepEqual({ action: v.action, terminal: v.terminal, reason: v.reason }, { action: 'block', terminal: true, reason: 'returned' });
  assert.equal(v.note, NAV_MESSAGES.retryExhausted);
  assert.equal(JSON.parse(v.message).step, '同一操作已重试超限', '超限 step 不回显键内容（B13③）');
  assert.equal(JSON.parse(v.message).suggested_action, '请检查地址或手动操作', '超限建议动作');
  // 成功按键清零（B10③：只清自己键的未闭环失败）
  const g2 = mk();
  g2.recordAttempt('k', true);
  g2.recordAttempt('other', true);
  g2.recordAttempt('k', false);
  assert.deepEqual([g2.attempts.get('k').count, g2.attempts.get('k').lastFailed], [0, false]);
  assert.equal(g2.checkRetry('k'), null);
  assert.ok(!g2.openFailures.has('k'), '同键成功清自己的失败');
  assert.ok(g2.openFailures.has('other'), '别的键的失败保留');
  // r43 A 申报反转（:333）：实例层 D1 反例闭环——同键两次独立失败并存，重试成功只解除
  // 被重试的那一个；第三个实例（独立失败者）保留，键级开放性由实例层守卫
  const gi = mk();
  const a1 = gi.armAction({ retryKey: 'kk', kind: 'click', tabId: 1 });
  gi.settleAction(a1.actionId, 'dispatched');
  gi.recordAttempt('kk', true, 1, a1.actionId);
  const a3 = gi.armAction({ retryKey: 'kk', kind: 'click', tabId: 1 });
  assert.equal(a3.retryOfActionId, a1.actionId, '同键第二个实例 retryOf 仍指最早开放失败');
  gi.settleAction(a3.actionId, 'dispatched');
  gi.recordAttempt('kk', true, 1, a3.actionId); // A3 独立失败
  const ledD1 = gi.deriveLedger();
  assert.deepEqual([...ledD1.openFailures].sort(), [a1.actionId, a3.actionId].sort(), '两个开放失败实例并存');
  assert.equal(ledD1.attempts.get('kk').count, 2, '实例计数 = 计数控实例数');
  assert.equal(ledD1.attempts.get('kk').lastFailed, a3.actionId, 'lastFailed = 登记序最后的失败实例');
  const a2 = gi.armAction({ retryKey: 'kk', kind: 'click', tabId: 1 });
  assert.equal(a2.retryOfActionId, a1.actionId, '重试指回最早开放失败（登记序）');
  gi.settleAction(a2.actionId, 'dispatched');
  gi.recordAttempt('kk', false, 1, a2.actionId); // A2 重试 A1 成功
  assert.equal(gi.actions.get(a1.actionId).status, 'cleared', '只 A1 解除（重试链）');
  assert.equal(gi.actions.get(a3.actionId).status, 'pending_settle', 'A3 独立失败保留（不被洗，可恢复态）');
  assert.ok(gi.openFailures.has('kk'), 'A3 仍开放 → 键保持开放（D1 守卫：实例层不许键级洗白）');
  assert.equal(gi.settle('end').terminal, 'returned', '独立失败留存 → 收尾照实交还');
  // URL 工具在 gate 的重试预检：同地址（hash 归一同键）超限 → terminal
  const g3 = mk();
  const urlKey = `open_tab ${normNavUrl('https://vela.test/same')}`;
  g3.recordAttempt(urlKey, true);
  g3.recordAttempt(urlKey, true);
  const gv = await g3.gateTool({ tool: 'open_tab', args: { url: 'https://vela.test/same#x' } });
  assert.equal(gv.terminal, true, '同地址重试超限在 gate 即终局');
});

// R2-04：checkRetry 只看计数——同键两个 pending_settle 实例、窗口还开着时就把任务打成
// returned 不可逆终态，关联证据再也进不来。窗口开着拒绝继续分发但保持可恢复，终态统一
// 由窗口收敛后决定（settleAsync / 到期后终判口径）
test('nav-guard 重试账本（R2-04）：窗口开着 checkRetry 拒绝分发不终局——状态可恢复；窗口收敛后恢复终判', () => {
  // 窗口开着：两个失败实例都在 pending_settle 等关联证据
  let t = 5000;
  const g = mk({ now: () => t });
  const a1 = g.armAction({ retryKey: 'kk', kind: 'click', tabId: 1 });
  g.settleAction(a1.actionId, 'dispatched');
  g.recordAttempt('kk', true, 1, a1.actionId); // 首败 → 开窗 + pending_settle
  const a2 = g.armAction({ retryKey: 'kk', kind: 'click', tabId: 1 });
  g.settleAction(a2.actionId, 'dispatched');
  g.recordAttempt('kk', true, 1, a2.actionId); // 计数控实例 2 个 ≥ RETRY_LIMIT+1
  const v = g.checkRetry('kk', 1);
  assert.ok(v, '窗口内超限仍拒绝继续分发同键操作');
  assert.equal(v.terminal, false, '窗口未收敛：非 terminal（旧世界直接 markReturned 不可逆）');
  assert.equal(v.reason, 'retry-window-open');
  assert.equal(v.note, NAV_MESSAGES.retryWindowOpen);
  assert.equal(g.state, 'normal', '任务状态保持可恢复（不进 returned）');
  // 可恢复的实质：窗口内关联证据仍可进来——重试成功链式解除被重试实例
  const a3 = g.armAction({ retryKey: 'kk', kind: 'click', tabId: 1 });
  g.settleAction(a3.actionId, 'dispatched');
  g.recordAttempt('kk', false, 1, a3.actionId);
  assert.equal(g.actions.get(a1.actionId).status, 'cleared', '被重试实例经 retryOf 链解除');
  assert.equal(g.actions.get(a3.actionId).status, 'settled-success', '重试实例成功');
  assert.equal(g.actions.get(a2.actionId).status, 'pending_settle', '独立失败实例保留（D1）');
  assert.equal(g.state, 'normal', '冲销后任务仍可正常收尾');
  // 窗口收敛（到期）后无人冲销：恢复既有终判口径（终态统一由收敛后决定）
  const g4 = mk({ now: () => t });
  const b1 = g4.armAction({ retryKey: 'kk', kind: 'click', tabId: 1 });
  g4.settleAction(b1.actionId, 'dispatched');
  g4.recordAttempt('kk', true, 1, b1.actionId);
  const b2 = g4.armAction({ retryKey: 'kk', kind: 'click', tabId: 1 });
  g4.settleAction(b2.actionId, 'dispatched');
  g4.recordAttempt('kk', true, 1, b2.actionId);
  t = 5000 + ASSOCIATE_WINDOW_MS + 1; // 窗口到期，两个实例仍停在 pending_settle
  const v2 = g4.checkRetry('kk', 1);
  assert.equal(v2.terminal, true, '窗口到期：checkRetry 恢复 terminal 终判');
  assert.equal(g4.state, 'returned');
});

// R2-04：迟到成功确认经 recordAttempt(false, actionId) 与候选成功（noteProbe）收敛同一
// 实例成功结算——pending_settle 冲销的同时解除它的 retryOf 链（旧世界只冲销自己，被重试
// 实例滞留 pending_settle、计数残留 1）
test('nav-guard 重试账本（R2-04）：recordAttempt 迟到成功与候选成功同一结算——冲销同时解除 retryOf 链', () => {
  const g = mk();
  const a1 = g.armAction({ retryKey: 'kk', kind: 'click', tabId: 1 });
  g.settleAction(a1.actionId, 'dispatched');
  g.recordAttempt('kk', true, 1, a1.actionId); // 原动作失败 → pending_settle
  const a2 = g.armAction({ retryKey: 'kk', kind: 'click', tabId: 1 });
  assert.equal(a2.retryOfActionId, a1.actionId);
  g.settleAction(a2.actionId, 'dispatched');
  g.recordAttempt('kk', true, 1, a2.actionId); // 重试实例也失败 → pending_settle
  g.recordAttempt('kk', false, 1, a2.actionId); // 重试实例的迟到成功确认（原页复核）
  assert.equal(g.actions.get(a2.actionId).status, 'cleared', '重试实例冲销');
  assert.equal(g.actions.get(a1.actionId).status, 'cleared', '被重试实例经 retryOf 链一并解除（旧世界滞留 pending_settle）');
  assert.ok(!g.openFailures.has('kk'), '两个失败实例都解除后键级失败闭合');
  const led = g.deriveLedger();
  assert.equal(led.attempts.get('kk')?.count ?? 0, 0, '计数随冲销归零（旧世界残留 1）');
});

// R2-S01：键级记账（条目创建 / lastFailed / noteFailure）以状态转移成功为前置条件——
// 未知实例、非法转移的回写完全无副作用（旧世界这些痕迹先于转移校验发生）
test('nav-guard 重试账本（R2-S01）：recordAttempt 副作用以转移成功为前置——未知 / 非法 / 终态回写零副作用', () => {
  // 未知 actionId：转移被拒（unknown-action），键级零痕迹
  const g = mk();
  g.recordAttempt('ghost', true, 1, 'act-404');
  assert.equal(g.attempts.has('ghost'), false, '未知实例失败回写不建键级条目');
  assert.equal(g.openFailures.has('ghost'), false, '未知实例失败回写不记未闭环失败');
  assert.equal(g.failureTabs.has('ghost'), false, '未知实例失败回写不记归属 tab');
  g.recordAttempt('ghost2', false, 1, 'act-404');
  assert.equal(g.attempts.has('ghost2'), false, '未知实例成功回写不建键级条目');
  assert.equal(g.checkRetry('ghost'), null, '幽灵键不进重试账本');
  // 非法转移：armed 实例（未分发）的失败 / 成功回写被转移表拒绝，键级零副作用
  const g2 = mk();
  const armed = g2.armAction({ retryKey: 'kk', kind: 'click', tabId: 1 });
  g2.recordAttempt('kk', true, 1, armed.actionId);
  assert.equal(g2.actions.get(armed.actionId).status, 'armed', 'armed 实例不被失败回写结算');
  assert.equal(g2.attempts.has('kk'), false, '非法转移失败回写不建键级条目');
  assert.equal(g2.openFailures.has('kk'), false, '非法转移失败回写不记未闭环失败');
  g2.recordAttempt('kk', false, 1, armed.actionId);
  assert.equal(g2.actions.get(armed.actionId).status, 'armed', 'armed 实例不被成功回写结算');
  assert.equal(g2.attempts.has('kk'), false, '非法转移成功回写不建键级条目');
  // 终态重复回写完全无副作用（验收 1k 既有行为，R2-S01 一并钉住）
  const g3 = mk();
  const d = g3.armAction({ retryKey: 'kk', kind: 'click', tabId: 1 });
  g3.settleAction(d.actionId, 'dispatched');
  g3.recordAttempt('kk', false, 1, d.actionId); // settled-success（终态）
  g3.recordAttempt('kk', true, 1, d.actionId); // 成功后的迟到失败回写
  assert.equal(g3.actions.get(d.actionId).status, 'settled-success', '终态不被迟到失败改写');
  assert.equal(g3.attempts.get('kk').lastFailed, false, '键级 lastFailed 不被迟到失败翻转');
  assert.equal(g3.openFailures.has('kk'), false, '迟到失败不记未闭环失败');
});

// R2-02：候选探针的文档身份三态拒收——回执带不出 documentId（复核探测失败）时证据不收。
// 旧口径只在两边都非空时比较，空值跳过比较误判 verified-success 冲销失败实例
test('nav-guard 候选探针（R2-02）：文档身份缺失 / 无法证明拒收——不判 verified-success 不冲销', () => {
  const g = mk();
  const a1 = g.armAction({ retryKey: 'kk', kind: 'click', tabId: 1 });
  g.settleAction(a1.actionId, 'dispatched');
  g.recordAttempt('kk', true, 1, a1.actionId); // pending_settle
  const c = g.noteCandidate({ tabId: 2, openerTabId: 1, source: 'tabs-event', baseline: { submitWord: '提交订单', documentId: 42 } });
  const v = g.noteProbe({ candidateId: c.candidateId, documentId: null, probe: { url: 'https://vela.test/order', title: '订单详情', text: '您的提交订单请求已成功处理。' } });
  assert.deepEqual(v, { ok: false, error: 'doc-changed' }, '身份无法证明 → 拒收（旧世界空值跳过比较误判成功）');
  assert.equal(g.candidates.find((x) => x.candidateId === c.candidateId).probes.at(-1).verdict, 'doc-changed');
  assert.equal(g.actions.get(a1.actionId).status, 'pending_settle', '证据拒收不冲销失败实例');
  const v2 = g.noteProbe({ candidateId: c.candidateId, documentId: '', probe: { url: 'https://vela.test/order', title: '订单详情', text: '您的提交订单请求已成功处理。' } });
  assert.deepEqual(v2, { ok: false, error: 'doc-changed' }, '空串同按无法证明拒收');
  // 基线没绑文档的候选（存量形态）没有可比身份，维持放行
  const g2 = mk();
  const a2 = g2.armAction({ retryKey: 'kk2', kind: 'click', tabId: 1 });
  g2.settleAction(a2.actionId, 'dispatched');
  g2.recordAttempt('kk2', true, 1, a2.actionId);
  const c2 = g2.noteCandidate({ tabId: 2, openerTabId: 1, source: 'tabs-event', baseline: { submitWord: '提交订单' } });
  const v3 = g2.noteProbe({ candidateId: c2.candidateId, documentId: null, probe: { url: 'https://vela.test/order', title: '订单详情', text: '您的提交订单请求已成功处理。' } });
  assert.equal(v3.verdict, 'verified-success', '无文档基线：没有可比身份，证据照收');
  assert.equal(g2.actions.get(a2.actionId).status, 'cleared', '无基线候选的成功照常冲销');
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
  assert.equal(crossMainDomain('https://a.pub.test/', 'https://b.pub.test/'), false, '同主域子域');
  assert.equal(crossMainDomain('https://vela.test/', 'https://vela.test/page2'), false);
  assert.equal(crossMainDomain('https://a.example.co.uk/', 'https://b.example.co.uk/'), false, '同主体');
  assert.equal(crossMainDomain('https://a.example.co.uk/', 'https://a.other.co.uk/'), true, '不同主体');
  assert.equal(crossMainDomain('https://x.test/', 'https://y.test/'), true, '两段表外后缀各算各');
  assert.equal(crossMainDomain('http://192.168.1.5/', 'http://192.168.1.6/'), true, 'IP 各算各');
  assert.equal(crossMainDomain('', 'https://vela.test/'), false, '解析不了保守不误伤');
});

// ---------- nav-guard 终局与五字段 ----------

test('nav-guard 终局：settle——暂停类不结算（guard 随实例消亡）；正常收尾 completed；blocked 收尾转 returned；returned（B12）按交还结算', () => {
  assert.equal(mk().settle('max_steps'), null);
  assert.equal(mk().settle('cancelled'), null);
  assert.equal(mk().settle('error'), null);
  assert.deepEqual(mk().settle('end'), { terminal: 'completed' }, '干净正常收尾');
  // stopReason 'returned'（守卫终态停轮）也按交还结算，五字段 JSON 是唯一正文通道（B13①）
  const g0 = mk();
  const s0 = g0.settle('returned');
  assert.equal(s0.terminal, 'returned');
  assert.deepEqual(Object.keys(JSON.parse(s0.message)), [...RETURN_SCHEMA_KEYS]);
  assert.equal(g0.state, 'returned');
  const g = mk();
  g.signalB(1);
  const s = g.settle('end');
  assert.equal(s.terminal, 'returned');
  assert.ok(typeof s.message === 'string' && s.message.length > 0);
  const g2 = mk();
  g2.markReturned({ kind: 'retry' });
  assert.deepEqual({ terminal: g2.settle('end').terminal }, { terminal: 'returned' }, '已终态原样');
});

test('nav-guard 终局（r43 A）：settleAsync 实例终判矩阵——失败类 returned、armed/dispatched 保守 cancelled、unknown→final，收尾轮内幂等且任务终态分离', async () => {
  const g = mk();
  const f = g.armAction({ retryKey: 'm1', kind: 'submit', tabId: 2 });
  g.settleAction(f.actionId, 'dispatched');
  g.recordAttempt('m1', true, 2, f.actionId); // settled-failed + 开窗
  const inFlight = g.armAction({ retryKey: 'm2', kind: 'click', tabId: 3 });
  g.settleAction(inFlight.actionId, 'dispatched'); // dispatched 在途（守卫无副作用证据）
  assert.ok(g.windowDeadlineTs != null, '失败开窗');
  const s = await g.settleAsync('end');
  assert.equal(g.actions.get(f.actionId).status, 'returned', '失败实例窗口终判 returned');
  assert.equal(g.actions.get(inFlight.actionId).status, 'cancelled', '在途实例保守 cancelled');
  assert.equal(s.terminal, 'returned', '任务终态只由 settle() 判定（键级开放失败 → 交还）');
  const again = await g.settleAsync('end');
  assert.equal(again.terminal, s.terminal, 'settleAsync 收尾轮内幂等（缓存同一 Promise 结果）');
  // armed（未分发）实例 → cancelled；实例终态不自动置 guard.state（任务终态分离）
  const g2 = mk();
  const armed = g2.armAction({ retryKey: 'w', kind: 'wait', tabId: 1 });
  const s2 = await g2.settleAsync('end');
  assert.equal(g2.actions.get(armed.actionId).status, 'cancelled', 'armed → cancelled');
  assert.deepEqual(s2, { terminal: 'completed' }, 'cancelled 实例不触发任务交还——干净收尾');
  assert.equal(g2.state, 'normal', '实例终态不写任务终态');
});

test('nav-guard 终局：未验证 pending / 未闭环失败 / 待确认导航 → 正常收尾也交还', () => {
  const a = mk();
  a.expectSubmit({ tabId: 1, baseline: {}, key: 'p1' });
  const sa = a.settle('end');
  assert.equal(sa.terminal, 'returned');
  assert.equal(a.attempts.get('p1').count, 1, 'pending 结算为未验证失败');
  assert.equal(JSON.parse(sa.message).step, '操作结果未得到确认');
  const b = mk();
  b.noteArrival('nav', false, { key: 'u' });
  assert.equal(JSON.parse(b.settle('end').message).step, '存在未完成的导航或未确认的操作结果');
  const c = mk();
  c.pendingNavConfirms.push({ requestedUrl: 'https://vela.test/u', preNavUrl: '', tabId: 1, gen: 0, ts: 0 });
  assert.equal(c.settle('end').terminal, 'returned');
});

test('nav-guard 终局：到达态 postcond 失败不被同事件成功回写洗掉——按键留存（B10③），同键恢复成功才干净收尾', () => {
  const g = mk();
  assert.equal(g.planNav('https://vela.test/x-www'), null, '正常态 planNav 放行并登记到达态期望');
  // 302 改路径落到 www 域：completed 但 postcond 不符（origin 都不一样了）
  const v = g.noteNavigation({ requestedUrl: 'https://vela.test/x-www', landedUrl: 'https://www.vela.test/v-www', tabId: 3, navStatus: 'completed', reachedOutside: false });
  assert.equal(v && v.postcondOk, false, 'noteNavigation 带回到达态判定给接线层');
  assert.equal(g.state, 'normal', '同主域不算越域，不进阻断态');
  // browser-tools open_tab 接线：把 postcond 失败并进重试账本的 failed 位（不再被成功回写清掉）
  g.recordAttempt(`open_tab ${normNavUrl('https://vela.test/x-www')}`, true);
  assert.ok(g.openFailures.has('open_tab https://vela.test/x-www'), '失败按键留存');
  const s = g.settle('end');
  assert.equal(s.terminal, 'returned', 'postcond 失败留存 → 正常收尾也交还');
  assert.equal(JSON.parse(s.message).step, '存在未完成的导航或未确认的操作结果');
  // 对照：同键的导航成功照常结算既有失败（noteArrival 按键收口 + recordAttempt(false) 清当前键）
  const g2 = mk();
  g2.planNav('https://vela.test/p1');
  g2.noteNavigation({ requestedUrl: 'https://vela.test/p1', landedUrl: 'https://vela.test/p1', tabId: 1, navStatus: 'failed', reachedOutside: false });
  g2.recordAttempt(`open_tab ${normNavUrl('https://vela.test/p1')}`, true);
  g2.planNav('https://vela.test/p1');
  const v2 = g2.noteNavigation({ requestedUrl: 'https://vela.test/p1', landedUrl: 'https://vela.test/p1/sub', tabId: 1, navStatus: 'completed', reachedOutside: false });
  assert.equal(v2 && v2.postcondOk, true, '同源路径前缀匹配=到达成功');
  g2.recordAttempt(`open_tab ${normNavUrl('https://vela.test/p1')}`, false);
  assert.deepEqual(g2.settle('end'), { terminal: 'completed' }, '同键恢复成功后干净收尾');
});

test('nav-guard 终局：五字段 JSON——键序契约、tried_paths 覆盖换路与失败且去查询串（B13③）、current_url 按触发 tab 且去查询串（B13②）', async () => {
  const g = mk();
  g.noteNavigation(SIGA());
  g.planNav('https://vela.test/f1', { tabId: 1 });
  g.commitDetour('https://vela.test/f1');
  g.noteNavigation({ requestedUrl: 'https://vela.test/f1', landedUrl: 'https://miss.test/x?q=1', tabId: 1, navStatus: 'completed', reachedOutside: false });
  await g.noteObservation({ tabId: 9, url: 'https://vela.test/cur?token=abc' });
  g.markReturned({ kind: 'nav-block', tabId: 9, step: '卡在第二步', expectedVsActual: '期望表单页，落在错误页' });
  const obj = JSON.parse(g.returnMessage());
  assert.deepEqual(Object.keys(obj), [...RETURN_SCHEMA_KEYS], '键名与键序 = 契约单一源');
  assert.equal(obj.step, '卡在第二步');
  assert.equal(obj.expected_vs_actual, '期望表单页，落在错误页');
  assert.equal(obj.current_url, 'https://vela.test/cur', '取触发 tab 的最近观察，查询串不回显');
  assert.equal(obj.suggested_action, '请检查地址或手动操作', 'nav-block 固定建议');
  assert.ok(Array.isArray(obj.tried_paths) && obj.tried_paths.length === 2, 'tried_paths 覆盖换路尝试与到达失败（B13③）');
  assert.deepEqual(obj.tried_paths[0], { url: 'https://vela.test/f1', count: 1, outcome: 'detour-committed' });
  assert.deepEqual(obj.tried_paths[1], { url: 'https://miss.test/x', count: 1, outcome: 'postcond-failed' });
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

// ---------- 二轮修复追加钉（R2） ----------

test('nav-guard 二轮 B05：同代次 overlay 与 submit 两条 pending 并存互不覆盖，各自按键结算', () => {
  const g = mk();
  g.expectOverlay({ tabId: 4, baseline: { maskCount: 2 }, key: 'kov' });
  g.expectSubmit({ tabId: 4, baseline: { title: 't', chars: 1, nodes: 1 }, key: 'ksu' });
  assert.equal(g.pendingFor(4).length, 2, '同 tab 同代次两条待验证并存（键不带 kind 会互相覆盖只剩一条）');
  // 一条失败另一条成功：各自的账各结各的
  g.noteSnapshot({ tabId: 4, docId: 'd1', refIdentity: new Map(), verify: [
    { key: 'kov', kind: 'overlay', ok: false },
    { key: 'ksu', kind: 'submit', ok: true, evidence: 'https://vela.test/after' },
  ] });
  assert.equal(g.pendingFor(4).length, 0, '都按各自 verify 结算解除');
  assert.ok(!g.openFailures.has('ksu'), 'submit 验证成功收口自己的键');
  assert.ok(g.openFailures.has('kov'), 'overlay 验证失败留在账上（不被 submit 成功洗掉）');
  assert.equal(g.detour.attempts.at(-1).outcome, 'overlay-verify-failed', '失败的 kind 进尝试明细');
  // 没带 verify 结果的 kind 保留，另一 kind 照常结算
  const g2 = mk();
  g2.expectOverlay({ tabId: 4, baseline: { maskCount: 2 }, key: 'kov2' });
  g2.expectSubmit({ tabId: 4, baseline: { title: 't', chars: 1, nodes: 1 }, key: 'ksu2' });
  g2.noteSnapshot({ tabId: 4, docId: 'd2', refIdentity: new Map(), verify: [{ key: 'ksu2', kind: 'submit', ok: true }] });
  assert.equal(g2.pendingFor(4).length, 1, '没带 verify 的 overlay 保留等下一次快照');
  assert.equal(g2.pendingFor(4)[0].kind, 'overlay');
});

test('nav-guard 二轮 B07：失败进账建立事件归属——结算与幕清扫只碰归属集，URL 推断废除', async () => {
  const g = mk();
  g.noteNavigation(SIGA()); // 事件：tab 1，urls={go?x=1, other.test/land}，keys={open_tab go?x=1}
  const ev = g.blockedEvents[0];
  assert.ok(ev.keys.has('open_tab https://vela.test/go?x=1'), '事件创建时自持本次导航的动作键');
  // 失败进账（该 tab 的动作）登记进事件归属集
  g.recordAttempt('click_element #3', true, 1);
  assert.ok(ev.keys.has('click_element #3'), '失败键进事件归属集（键↔事件互相登记）');
  assert.ok(g.openFailures.has('click_element #3'));
  // 到达成功按归属结算：带同一键的 nav 到达关闭事件并收口归属键——即使到达的是别的 tab
  g.planNav('https://vela.test/fix', { tabId: 2 });
  g.commitDetour('https://vela.test/fix');
  g.noteArrival('nav', true, { key: 'open_tab https://vela.test/fix', evidence: 'https://vela.test/fix', tabId: 2 });
  assert.equal(ev.closed, false, '到达键不在事件归属集：tab 也不同 → 不闭（只碰归属集）');
  assert.equal(g.state, 'blocked');
  // 同键到达（重试成功）：事件归属集里有它 → 闭
  const g2 = mk();
  g2.noteNavigation(SIGA());
  const ev2 = g2.blockedEvents[0];
  g2.recordAttempt('open_tab https://vela.test/go?x=1', true, 1);
  assert.ok(ev2.keys.has('open_tab https://vela.test/go?x=1'), '重试失败的键同样登记（创建键一致）');
  g2.noteArrival('nav', true, { key: 'open_tab https://vela.test/go?x=1', evidence: 'https://vela.test/go?x=1', tabId: 1 });
  assert.equal(ev2.closed, true, '同键到达关闭事件（归属结算）');
  assert.ok(!g2.openFailures.has('open_tab https://vela.test/go?x=1'), '到达成功收口同键失败');
  // URL 推断废除：到达的落地地址出现在另一事件 urls 里，不因此关闭那个事件
  const g3 = mk();
  g3.noteNavigation(SIGA()); // event0：tab 1，urls 含 other.test/land
  await g3.noteObservation({ tabId: 5, url: 'https://other.test/land' });
  g3.signalB(5); // tab 5 的事件并存
  g3.noteArrival('nav', true, { key: 'open_tab https://other.test/land', evidence: 'https://other.test/land', tabId: 5 });
  assert.equal(g3.blockedEvents[0].closed, false, 'tab 1 的事件不被 tab 5 的成功放行（地址相同也不闭——URL 推断废除）');
  assert.equal(g3.blockedEvents[1].closed, true, '到达 tab 自己的事件正常闭合');
});

test('nav-guard 二轮 B08：阻断幕收场按归属键清扫——幕里登记的失败键收口，无归属的失败保留', async () => {
  const g = mk();
  g.noteNavigation(SIGA());
  // 幕里该 tab 的两个动作失败：一个进事件归属（tabId 对上），一个不进（别的 tab）
  g.recordAttempt('click_element #3', true, 1);
  g.recordAttempt('type_text k', true, 9);
  assert.equal(g.openFailures.size, 2);
  // 换路成功回正常：幕清扫只收口归属集里的键
  g.planNav('https://vela.test/fix', { tabId: 1 });
  g.commitDetour('https://vela.test/fix');
  g.noteNavigation(ARRIVED('https://vela.test/fix'));
  assert.equal(g.state, 'normal', '全部事件闭合回正常');
  assert.ok(!g.openFailures.has('click_element #3'), '归属键随幕收场');
  assert.ok(!g.openFailures.has('open_tab https://vela.test/go?x=1'), '创建键随幕收场');
  assert.ok(g.openFailures.has('type_text k'), '无归属的失败不幕清扫（保守留存，收尾按交还）');
  assert.equal(g.settle('end').terminal, 'returned', '留存的无归属失败让收尾交还');
});

test('nav-guard 二轮 B12：成功统一 recordAttempt(false)——noteArrival ok 清重试账本，completed 无关键到达也清自己的键', () => {
  const g = mk();
  g.recordAttempt('click_element #3', true, 1);
  assert.equal(g.attempts.get('click_element #3').count, 1);
  g.noteArrival('overlay', true, { key: 'click_element #3', evidence: 'x', tabId: 1 });
  assert.deepEqual([g.attempts.get('click_element #3').count, g.attempts.get('click_element #3').lastFailed], [0, false], '验证成功按到达键清账本');
  assert.ok(!g.openFailures.has('click_element #3'), '同键未闭环失败收口');
  // completed 无 exp 的导航：只清本次导航自己的键（B12 前只 closeFailure 不清账本计数）
  const g2 = mk();
  g2.recordAttempt('open_tab https://vela.test/p1', true, 3);
  g2.noteNavigation({ requestedUrl: 'https://vela.test/p1', landedUrl: 'https://vela.test/p1', tabId: 3, navStatus: 'completed', reachedOutside: false });
  assert.ok(!g2.openFailures.has('open_tab https://vela.test/p1'), '同键收口');
  assert.deepEqual([g2.attempts.get('open_tab https://vela.test/p1').count, g2.attempts.get('open_tab https://vela.test/p1').lastFailed], [0, false], '账本计数一并清零');
  // r43 A 申报反转（:576-640）→ r43 B03 再申报反转：带原实例 actionId 的成功回写经
  // pending_settle→cleared（转移表合法边）冲销——动作自己的到达证据就该认领自己的实例
  //（评审 B03-③：导航确认必须回填原动作实例）；候选探针 K2 仍是「无 actionId 证据」的
  // 冲销通道，纯键成功洗不动实例（closeFailure 守卫）。别的实例不受影响
  const gi = mk();
  const a1 = gi.armAction({ retryKey: 'nav-key', kind: 'nav', tabId: 3 });
  gi.settleAction(a1.actionId, 'dispatched');
  gi.recordAttempt('nav-key', true, 3, a1.actionId);
  const b1 = gi.armAction({ retryKey: 'other-key', kind: 'nav', tabId: 4 });
  gi.settleAction(b1.actionId, 'dispatched');
  gi.recordAttempt('other-key', true, 4, b1.actionId);
  gi.noteArrival('nav', true, { key: 'nav-key', evidence: 'https://vela.test/p1', tabId: 3, actionId: a1.actionId });
  assert.equal(gi.actions.get(a1.actionId).status, 'cleared', '同实例的迟到成功证据经 pending_settle→cleared 冲销（B03：带 actionId 的回写认领自己的实例）');
  assert.equal(gi.actions.get(b1.actionId).status, 'pending_settle', '别的实例不动');
  assert.ok(!gi.openFailures.has('nav-key'), '实例解除 → 键级开放失败收口');
  assert.ok(gi.openFailures.has('other-key'), '无关键失败保留');
  assert.deepEqual([gi.attempts.get('nav-key').count, gi.attempts.get('nav-key').lastFailed], [0, false], '键级计数随实例解除回填派生值');
});

test('nav-guard 二轮 B14：失败账本兜底 returned 归属——current_url 不再退回空串', async () => {
  const g = mk();
  // 无事件、无 pending、无待确认：只剩一条带 tabId 的未闭环失败——事件 / 待确认 / 待验证都推不出归属，
  // 走失败账本兜底（失败进账时记过 tabId → 按它自己的观察推 current_url）
  g.recordAttempt('click_element #3', true, 1);
  await g.noteObservation({ tabId: 1, url: 'https://vela.test/now?token=x' });
  const s = g.settle('end');
  assert.equal(s.terminal, 'returned', '未闭环失败留存 → 交还');
  const obj = JSON.parse(s.message);
  assert.equal(obj.current_url, 'https://vela.test/now', '归属按失败账本（tab 1 的失败 → 它自己的观察），查询串不回显');
  // 失败没带 tabId（旧接线）：推不出归属照旧空串，不取别的 tab 的观察充数
  const g2 = mk();
  g2.recordAttempt('u', true); // 无 tabId
  await g2.noteObservation({ tabId: 5, url: 'https://vela.test/other' });
  assert.equal(JSON.parse(g2.settle('end').message).current_url, '');
});

// ---------- 四轮修复追加钉（R4） ----------

test('nav-guard 四轮 B08①：先闭合事件的失败键在幕收场一并收口——多事件并存到正常态不误交还', async () => {
  // 事件 A（tab 1）先闭合：当时事件 B 还开着、幕未收场 → A 的归属键没被清扫（旧实现残留）
  const g = mk();
  g.noteNavigation(SIGA()); // 事件 A：tab 1，keys={open_tab go?x=1}
  g.recordAttempt('click_element #3', true, 1); // A 归属键（tabId 对上，登记进 A.keys）
  await g.noteObservation({ tabId: 5, url: 'https://other.test/land' });
  g.signalB(5); // 事件 B：tab 5，与 A 并存
  assert.equal(g.state, 'blocked');
  // 到达 tab 1 自己的创建键：闭合事件 A；B 仍开 → 幕不收场，A 的键暂留
  g.noteArrival('nav', true, { key: 'open_tab https://vela.test/go?x=1', evidence: 'https://vela.test/go?x=1', tabId: 1 });
  assert.equal(g.blockedEvents[0].closed, true, '事件 A 闭合');
  assert.equal(g.state, 'blocked', 'B 仍开 → 还在阻断态');
  assert.ok(g.openFailures.has('click_element #3'), 'A 的归属键在幕未收场时暂留（此刻收口才是错）');
  // B 后闭合进入正常态：幕收场要扫所有已闭合事件，A 暂留的键一并收口
  g.noteArrival('nav', true, { key: 'open_tab https://other.test/land', evidence: 'https://other.test/land', tabId: 5 });
  assert.equal(g.state, 'normal', 'B 闭合 → 幕收场回正常');
  assert.ok(!g.openFailures.has('click_element #3'), '先闭合事件的归属键随幕收口（旧实现只扫 closedNow，这里残留）');
  assert.ok(!g.openFailures.has('open_tab https://vela.test/go?x=1'), 'A 的创建键照旧收口');
  assert.equal(g.settle('end').terminal, 'completed', '正常态收尾不误交还');
});

test('nav-guard 四轮 B14①：失败 / 超时的空落地地址不覆写最近观察——交还面 current_url 不丢', async () => {
  const g = mk();
  g.noteNavigation(ARRIVED('https://vela.test/ok', 3)); // 成功导航建立 tab 3 的观察
  assert.equal(g.lastObserved.get(3).url, 'https://vela.test/ok');
  const tsBefore = g.lastObserved.get(3).ts;
  // 失败 / 超时落地地址为空：不覆写既有观察，ts 也不刷新（新鲜度属于地址，地址没换不假装刚看过）
  g.noteNavigation({ requestedUrl: 'https://vela.test/next', landedUrl: '', tabId: 3, navStatus: 'timeout', reachedOutside: false });
  assert.equal(g.lastObserved.get(3).url, 'https://vela.test/ok', '空地址不抹掉已知地址（旧实现覆写成空串）');
  assert.equal(g.lastObserved.get(3).ts, tsBefore, 'ts 不随空地址刷新');
  // 没有观察的 tab 也不因失败凭空建空档
  g.noteNavigation({ requestedUrl: 'https://vela.test/next', landedUrl: '', tabId: 4, navStatus: 'timeout', reachedOutside: false });
  assert.equal(g.lastObserved.get(4), undefined, '无观察的 tab 不凭空建档');
  // 交还归属该 tab 时 current_url 用保留的成功地址
  g.recordAttempt('click_element #1', true, 3);
  const s = g.settle('end');
  assert.equal(s.terminal, 'returned');
  assert.equal(JSON.parse(s.message).current_url, 'https://vela.test/ok', '交还归属用保留的成功地址，不被空地址洗掉');
});
