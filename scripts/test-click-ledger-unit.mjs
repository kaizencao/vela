// 第四十二轮修复轮 4 ④（B09③）——click_element 子步骤失败账本键单元（node:test，不开浏览器）。
// 子步骤失败（等待信号超时 / 同页链接就地读取失败）按信号身份独立进账：与 wait_for / fetch_url
// 共用同一把键（waitCondKey / fetchUrlKey 单一来源），不再折进 `click_element ${ref}` 主键——
// 旧实现折主键的话，无等待的重试成功会无证据冲掉等待子步骤的失败。闭合只由「信号真实观测到」
// 触发：对应工具成功、或带同样等待的点击成功。点击主键只记点击本身成败。
// 假 chrome 驱动 CLICK_TOOL.run（tabs.get / onCreated / onUpdated / remove / executeScript 按
// injected 函数分发），等侍计时用真实 setTimeout（CLICK_NAV_GRACE_MS 600ms + NEW_TAB_GRACE_MS
// 700ms 每次运行约 1.3 秒，总量可控）。域名口径照旧：一律 *.test 占位域名。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BROWSER_TOOLS } from '../src/llm/browser-tools.js';
import { createNavGuard } from '../src/llm/nav-guard.js';
import * as injected from '../src/content/injected.js';

const CLICK_TOOL = BROWSER_TOOLS.find((t) => t.name === 'click_element');
const WAIT_TOOL = BROWSER_TOOLS.find((t) => t.name === 'wait_for');
assert.ok(CLICK_TOOL && WAIT_TOOL, '工具表里有 click_element / wait_for');

let tick = 0;
// r43 修复 B05 后：守卫带交付账本即契约任务（na 全程激活，引用必须经交付集解析）——本套件
// 钉的是 legacy 点击账本机械（noteSnapshot 直种账 / omxRef 前置），统一剥掉交付账本
//（na 世界由 verify-ref-contract-qa 与 test-nav-contracts-unit 的 B05 组盖）
const mkNav = () => {
  const nav = createNavGuard({ now: () => 1000 + tick++ });
  delete nav.delivery;
  return nav;
};
const TAB = { id: 7, url: 'https://vela.test/list' };

// R1-F2（Codex R1）之后守卫在场时的点击前置：任务里 snapshot_interactive 成功过、ref 在
// 最近一次快照的账里。账本测试不关心这套前置，直种一份覆盖用到的 ref 的快照并设最近快照锚
//（生产路径由快照 run 回写账本时写入）——账本行为断言零改动
const seedSnap = (nav, refs = ['omx-3', 'omx-5']) => {
  nav.noteSnapshot({ tabId: TAB.id, docId: 'doc-A', refIdentity: new Map(refs.map((r) => [r, `t-${r}`])) });
  nav.__lastSnapTabId = TAB.id;
  return nav;
};

async function withChrome(env, fn) {
  const saved = globalThis.chrome;
  const savedFetch = globalThis.fetch;
  if (env.fetch) globalThis.fetch = env.fetch;
  globalThis.chrome = env.chrome;
  try { return await fn(env); } finally {
    if (saved === undefined) delete globalThis.chrome; else globalThis.chrome = saved;
    if (savedFetch === undefined) delete globalThis.fetch; else globalThis.fetch = savedFetch;
  }
}

// click 执行链的假 chrome：executeScript 按 injected 函数分发（clickByRef / waitSignal /
// overlayProbe 各自的结果队列，超出队列长度复用最后一个）；tabs.get 恒回同一标签页。
function fakeClickChrome({ clickResults = [], clickThrow = null, waitResults = [], probe = { maskCount: 0 } } = {}) {
  const calls = [];
  const pop = (arr) => (arr.length > 1 ? arr.shift() : arr[0]);
  return {
    calls,
    chrome: {
      tabs: {
        get: async (id) => ({ id, url: TAB.url }),
        remove: async () => {},
        onCreated: { addListener() {}, removeListener() {} },
        onUpdated: { addListener() {}, removeListener() {} },
      },
      scripting: {
        executeScript: async (o) => {
          calls.push([o.func === injected.clickByRef ? 'click' : o.func === injected.waitSignal ? 'wait' : 'probe', o]);
          if (o.func === injected.clickByRef) {
            if (clickThrow) throw new Error(clickThrow); // r43 B12：注入异常（文档销毁窗口等）= 结果未知
            return [{ result: pop(clickResults) }];
          }
          if (o.func === injected.waitSignal) return [{ result: pop(waitResults) }];
          if (o.func === injected.overlayProbe) return [{ result: probe }];
          throw new Error(`unexpected inject fn: ${o.func && o.func.name}`);
        },
      },
    },
  };
}
const mkCtx = (nav) => ({ state: { navGuard: nav }, target: { tabId: TAB.id }, decision: { action: 'run' } });

// ---------- click 子步骤失败账本键（修复轮 4 ④ B09③） ----------

test('click 账本（修复轮 4 ④）：等待子步骤超时记 wait_for 身份独立键——无等待的重试成功不冲账，真实观测到才闭合', async () => {
  const nav = seedSnap(mkNav());
  // 第 1 次点击成功但等待信号超时：主键记成功（点击本身没失败），等待失败记 wait_for 身份键
  let env = fakeClickChrome({
    clickResults: [{ ok: true, clicked: 'omx-5', url: TAB.url }],
    waitResults: [{ ok: false, ms: 8000 }],
  });
  await withChrome(env, () => CLICK_TOOL.run({ ref: 5, wait_text: '加载完成' }, mkCtx(nav)));
  const plain = 'click_element omx-5';
  const waitKey = 'wait_for wait text 加载完成';
  assert.deepEqual(nav.attempts.get(plain), { count: 0, lastFailed: false }, '点击本身成功 → 主键不记失败（旧实现这里被子步骤折成失败）');
  assert.deepEqual(nav.attempts.get(waitKey), { count: 1, lastFailed: true }, '等待超时记 wait_for 身份键（与 wait_for 工具同键）');
  assert.ok(nav.openFailures.has(waitKey), '未闭环等待失败在账上');

  // 第 2 次同 ref 无等待重试成功：主键成功、不再触碰等待键——无证据不冲账（旧实现在这里洗白）
  env = fakeClickChrome({ clickResults: [{ ok: true, clicked: 'omx-5', url: TAB.url }] });
  await withChrome(env, () => CLICK_TOOL.run({ ref: 5 }, mkCtx(nav)));
  assert.deepEqual(nav.attempts.get(plain), { count: 0, lastFailed: false }, '重试成功主键照常解除');
  assert.deepEqual(nav.attempts.get(waitKey), { count: 1, lastFailed: true }, '无等待的重试成功不冲等待失败（B09③ 回归点）');
  assert.ok(nav.openFailures.has(waitKey), '等待失败仍未闭环 → 收尾照实交还');
  assert.equal(nav.settle('end').terminal, 'returned', '子步骤失败无证据时收尾按交还（不是完成）');

  // r43 A 申报反转（:85-155）：同一序列的实例账本层——等待子步骤实例 settled-failed、
  // 点击主实例 settled-success；无等待的重试成功只解除主实例，等待失败实例原样保留
  //（键级 openFailures 是实例层的投影，D1 守卫：别的实例仍开放时键不许摘）
  const insts = [...nav.actions.values()];
  const waitInst = insts.find((e) => e.kind === 'wait');
  const clickInsts = insts.filter((e) => e.kind === 'click');
  assert.equal(waitInst.status, 'pending_settle', '等待超时实例失败入账并进可恢复态（K1 失败入账 + D1①）');
  assert.equal(waitInst.retryKey, waitKey, '实例键与 wait_for 工具同键');
  assert.ok(clickInsts.every((e) => e.status === 'settled-success'), '两次点击本身都成功 → 主实例结算成功');
  const led1 = nav.deriveLedger();
  assert.deepEqual([...led1.openFailures], [waitInst.actionId], '派生 openFailures 是实例集合：只剩等待实例');
  assert.equal(led1.attempts.get(waitKey).count, 1, '实例计数=计数控实例数（settled-failed）');

  // 真实观测到信号（wait_for 成功）→ 同键闭合。settle('end') 终态一次性（returned 即钉死），
  // 闭合后的完成收尾在新守卫上重演同一序列验证
  const nav2 = seedSnap(mkNav());
  env = fakeClickChrome({
    clickResults: [{ ok: true, clicked: 'omx-5', url: TAB.url }],
    waitResults: [{ ok: false, ms: 8000 }],
  });
  await withChrome(env, () => CLICK_TOOL.run({ ref: 5, wait_text: '加载完成' }, mkCtx(nav2)));
  assert.ok(nav2.openFailures.has(waitKey), '同序列先复现未闭环等待失败');
  env = fakeClickChrome({ waitResults: [{ ok: true, ms: 60 }] });
  await withChrome(env, () => WAIT_TOOL.run({ text: '加载完成' }, { state: { navGuard: nav2 }, target: { tabId: TAB.id } }));
  assert.deepEqual(nav2.attempts.get(waitKey), { count: 0, lastFailed: false }, 'wait_for 成功按同键闭合');
  assert.ok(!nav2.openFailures.has(waitKey), '未闭环失败收口');
  assert.equal(nav2.settle('end').terminal, 'completed', '证据到手后收尾按完成');
  // r43 A 实例层：wait_for 重试实例（retryOf 指回等待失败实例）成功 → clearByRetryChain 解除被重试者
  const waitInsts = [...nav2.actions.values()].filter((e) => e.kind === 'wait');
  assert.equal(waitInsts.length, 2, '等待失败实例 + wait_for 重试实例');
  const [wFail, wRetry] = waitInsts;
  assert.equal(wRetry.retryOfActionId, wFail.actionId, '重试实例指回最早的开放失败实例');
  assert.equal(wRetry.status, 'settled-success', '重试实例成功结算');
  assert.equal(wFail.status, 'cleared', '被重试实例经重试链解除（D1②）');
  const led2 = nav2.deriveLedger();
  assert.equal(led2.openFailures.size, 0, '派生 openFailures 实例集合空');
  assert.ok(!led2.attempts.has(waitKey), '计数实例清零后键不再出现在派生 attempts');
});

test('click 账本（修复轮 4 ④）：带同样等待的点击成功闭合等待键——观测点就地收口，不留到收尾', async () => {
  const nav = seedSnap(mkNav());
  const waitKey = 'wait_for wait text 加载完成';
  // 第 1 次：等待超时进账
  let env = fakeClickChrome({
    clickResults: [{ ok: true, clicked: 'omx-5', url: TAB.url }],
    waitResults: [{ ok: false, ms: 8000 }],
  });
  await withChrome(env, () => CLICK_TOOL.run({ ref: 5, wait_text: '加载完成' }, mkCtx(nav)));
  assert.ok(nav.openFailures.has(waitKey));
  // 第 2 次：同样带等待的重试，信号真实观测到 → 点击的观测点就地闭合 wait_for 身份键
  env = fakeClickChrome({
    clickResults: [{ ok: true, clicked: 'omx-5', url: TAB.url }],
    waitResults: [{ ok: true, ms: 120 }],
  });
  await withChrome(env, () => CLICK_TOOL.run({ ref: 5, wait_text: '加载完成' }, mkCtx(nav)));
  assert.deepEqual(nav.attempts.get(waitKey), { count: 0, lastFailed: false }, '带同样等待的点击成功闭合同键');
  assert.ok(!nav.openFailures.has(waitKey), '未闭环失败收口');
  assert.equal(nav.settle('end').terminal, 'completed', '正常完成路径不留残留键');
  // r43 A 实例层：带同样等待的点击 = 等待子步骤的重试路径——失败实例 cleared、重试实例成功
  const waitInsts = [...nav.actions.values()].filter((e) => e.kind === 'wait');
  assert.equal(waitInsts.length, 2, '两轮同款等待 = 两个等待实例');
  const [wFail, wRetry] = waitInsts;
  assert.equal(wRetry.retryOfActionId, wFail.actionId, '重试链成立（同键最早开放失败）');
  assert.equal(wFail.status, 'cleared', '被重试实例解除');
  assert.equal(wRetry.status, 'settled-success', '重试实例成功');
  assert.equal(nav.deriveLedger().openFailures.size, 0, '实例集合派生空——观测点就地收口在实例层同款成立');
});

test('click 账本（修复轮 4 ④）：同页链接就地读取失败记 fetch_url 身份键——主键只记点击成败', async () => {
  const nav = seedSnap(mkNav());
  const env = fakeClickChrome({ clickResults: [{ ok: true, clicked: 'omx-3', heldNav: 'https://vela.test/detail', url: TAB.url }] });
  const out = await withChrome({
    ...env,
    fetch: async () => { throw new Error('network down'); }, // 就地读取失败
  }, () => CLICK_TOOL.run({ ref: 3 }, mkCtx(nav)));
  assert.ok(out.includes('链接内容直接读取失败'), '失败照实进回执');
  const plain = 'click_element omx-3';
  const fetchKey = 'fetch_url https://vela.test/detail';
  assert.deepEqual(nav.attempts.get(plain), { count: 0, lastFailed: false }, '点击本身成功 → 主键不记失败');
  assert.deepEqual(nav.attempts.get(fetchKey), { count: 1, lastFailed: true }, '读取失败记 fetch_url 身份键（与 fetch_url 工具同键）');
  assert.ok(nav.openFailures.has(fetchKey), '未闭环读取失败在账上');
  assert.equal(nav.settle('end').terminal, 'returned', '收尾按交还');
  // r43 A 实例层：就地读取失败实例 settled-failed，键与 fetch_url 工具同键
  const readInst = [...nav.actions.values()].find((e) => e.kind === 'read');
  assert.equal(readInst.status, 'pending_settle', '读取失败实例失败入账进可恢复态');
  assert.equal(readInst.retryKey, fetchKey, '实例键 = fetch_url 身份键');
  assert.equal(readInst.kind, 'read', '实例 kind=read');
});

test('click 账本（修复轮 4 ④）：点击本身失败只记主键——成功路径无子步骤键残留', async () => {
  const nav = seedSnap(mkNav());
  // r43 R2-11：未知错误分类不再判确定性失败（走未知回执，见 B12 组与 error-contract QA）——
  // 本测试钉的是已知结构化拒绝（identity-changed，injected.js 真实出口码）的确定性失败路径
  const env = fakeClickChrome({ clickResults: [{ ok: false, error: 'identity-changed' }] });
  // 点击失败照工具语义抛错（调用方转 isError），账本在 finally 里照记
  await withChrome(env, () => assert.rejects(() => CLICK_TOOL.run({ ref: 3 }, mkCtx(nav)), /identity-changed/));
  assert.deepEqual(nav.attempts.get('click_element omx-3'), { count: 1, lastFailed: true }, '点击失败记主键');
  assert.equal(nav.openFailures.size, 1, '只有主键一个未闭环失败');
  assert.equal(nav.settle('end').terminal, 'returned', '收尾按交还');
  // r43 A 实例层 + R2-S01：确定性失败以 settleAction 转移为前置入账（关联窗口开着落
  // pending_settle 可恢复态，D1①）；无子步骤（无等待 / 无就地读取）→ 单实例
  const insts = [...nav.actions.values()];
  assert.deepEqual(insts.map((e) => [e.kind, e.status]), [['click', 'pending_settle']], '只有点击主实例一个失败实例');
});

// ---------- r43 B12（PRD P0-4）：未知结果独立收口 ----------

test('click 账本（r43 B12）：注入异常 = 结果未知——回执 K6 未知块、实例进 dispatched-unknown、不计普通失败次数、hold 保持', async () => {
  const nav = seedSnap(mkNav());
  const env = fakeClickChrome({ clickThrow: 'Frame with ID 0 is removed.' });
  // 修复前：工具把注入异常原样上抛（循环层按「执行失败：」普通失败记账，实例进 pending_settle）
  const out = await withChrome(env, () => CLICK_TOOL.run({ ref: 3 }, mkCtx(nav)));
  assert.equal(out && out.isError, true, '未知结果按 isError 回执（修复前工具直接抛普通错误）');
  assert.ok(!String(out.text).includes('已点击'), `未知结果不声明已点击；实际：${String(out.text).slice(0, 120)}`);
  assert.ok(String(out.text).includes('VELA_NAV_ERROR'), '回执带 K6 五字段块');
  assert.ok(String(out.text).includes('deterministic=false') && String(out.text).includes('dispatchState=dispatch-unknown'), '未知结果五字段：deterministic:false / dispatch-unknown');
  assert.equal(nav.attempts.get('click_element omx-3'), undefined, '不计普通失败次数（修复前 count=1）');
  const inst = [...nav.actions.values()].find((e) => e.kind === 'click');
  assert.ok(inst, 'click 实例已入账');
  assert.equal(inst.status, 'dispatched-unknown', '实例进独立未知态（修复前 pending_settle）');
  assert.equal(nav.holds.holdsForTask(nav.taskId).length, 1, '在途未知 hold 记录保持（executionHold 拦同目标重发）');
  // 轮收尾终判：dispatched-unknown → dispatched-unknown-final（K1 转移表既有行，B12 接通生产路径）
  await nav.settleAsync('end');
  assert.equal(inst.status, 'dispatched-unknown-final', '轮收尾把未知实例终判为 dispatched-unknown-final');
});

test('click 账本（r43 B12）：SW uncertain 回执（ok + dispatchState=dispatch-unknown）——不声明已点击、实例进未知态、hold 保持', async () => {
  const nav = seedSnap(mkNav());
  const env = fakeClickChrome({ clickResults: [{ ok: true, dispatchState: 'dispatch-unknown' }] });
  // 修复前：ok=true 也好、回执带 dispatch-unknown 也好，回执一律写「已点击 omx-3」（声明成功），
  // 实例照常 settled-success（holdUnknown 赋值后无人消费）
  const out = await withChrome(env, () => CLICK_TOOL.run({ ref: 3 }, mkCtx(nav)));
  assert.equal(out && out.isError, true, 'uncertain 回执按 isError 收口（修复前按成功回执「已点击」）');
  assert.ok(!String(out.text).includes('已点击'), `不声明已点击（修复前「已点击 omx-3」）；实际：${String(out.text).slice(0, 120)}`);
  assert.ok(String(out.text).includes('deterministic=false') && String(out.text).includes('dispatchState=dispatch-unknown'), '带 K6 未知块');
  assert.equal(nav.attempts.get('click_element omx-3'), undefined, '不计普通失败次数');
  const inst = [...nav.actions.values()].find((e) => e.kind === 'click');
  assert.equal(inst && inst.status, 'dispatched-unknown', '实例进独立未知态（修复前 settled-success）');
  assert.equal(nav.holds.holdsForTask(nav.taskId).length, 1, 'hold 记录保持');
});

test('click 账本（R3-07 回执统一分类）：uncertain 单标志 / 成功带 error 矛盾回执——不声明已点击、实例进未知态', async () => {
  // ① uncertain 单标志与成功并存：修复前 ok=true 直接落成功面（「已点击 omx-3」+ settled-success
  // + 解除 hold），允许后续自动重发已可能发生的点击；统一分类后成功要求无冲突标志
  let nav = seedSnap(mkNav());
  let env = fakeClickChrome({ clickResults: [{ ok: true, clicked: 'omx-3', uncertain: true }] });
  let out = await withChrome(env, () => CLICK_TOOL.run({ ref: 3 }, mkCtx(nav)));
  assert.equal(out && out.isError, true, 'uncertain 单标志按未知收口（修复前按成功回执「已点击」）');
  assert.ok(!String(out.text).includes('已点击'), `不声明已点击；实际：${String(out.text).slice(0, 120)}`);
  assert.ok(String(out.text).includes('deterministic=false') && String(out.text).includes('dispatchState=dispatch-unknown'), '带 K6 未知块');
  assert.equal(nav.attempts.get('click_element omx-3'), undefined, '不计普通失败次数');
  let inst = [...nav.actions.values()].find((e) => e.kind === 'click');
  assert.equal(inst && inst.status, 'dispatched-unknown', '实例进未知态（修复前 settled-success）');
  assert.equal(nav.holds.holdsForTask(nav.taskId).length, 1, 'hold 记录保持');

  // ② 矛盾字段：成功回执携带 error——结果自相矛盾，不给成功面（修复前按成功回执）
  nav = seedSnap(mkNav());
  env = fakeClickChrome({ clickResults: [{ ok: true, clicked: 'omx-3', error: 'identity-changed' }] });
  out = await withChrome(env, () => CLICK_TOOL.run({ ref: 3 }, mkCtx(nav)));
  assert.equal(out && out.isError, true, '成功带 error 按未知收口（修复前按成功回执「已点击」）');
  assert.ok(!String(out.text).includes('已点击'), `不声明已点击；实际：${String(out.text).slice(0, 120)}`);
  assert.equal(nav.attempts.get('click_element omx-3'), undefined, '不计普通失败次数');
  inst = [...nav.actions.values()].find((e) => e.kind === 'click');
  assert.equal(inst && inst.status, 'dispatched-unknown', '实例进未知态');
});
