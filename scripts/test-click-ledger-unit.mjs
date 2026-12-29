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
import { BROWSER_TOOLS, setNavHostProvider } from '../src/llm/browser-tools.js';
import { NAV_MESSAGES } from '../src/llm/nav-contracts.js';
import { createNavGuard } from '../src/llm/nav-guard.js';
import * as injected from '../src/content/injected.js';

const CLICK_TOOL = BROWSER_TOOLS.find((t) => t.name === 'click_element');
const WAIT_TOOL = BROWSER_TOOLS.find((t) => t.name === 'wait_for');
assert.ok(CLICK_TOOL && WAIT_TOOL, '工具表里有 click_element / wait_for');

let tick = 0;
const mkNav = () => createNavGuard({ now: () => 1000 + tick++ });
const TAB = { id: 7, url: 'https://vela.test/list' };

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
function fakeClickChrome({ clickResults = [], waitResults = [], probe = { maskCount: 0 } } = {}) {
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
          if (o.func === injected.clickByRef) return [{ result: pop(clickResults) }];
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
  const nav = mkNav();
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

  // 真实观测到信号（wait_for 成功）→ 同键闭合。settle('end') 终态一次性（returned 即钉死），
  // 闭合后的完成收尾在新守卫上重演同一序列验证
  const nav2 = mkNav();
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
});

test('click 账本（修复轮 4 ④）：带同样等待的点击成功闭合等待键——观测点就地收口，不留到收尾', async () => {
  const nav = mkNav();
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
});

test('click 账本（修复轮 4 ④）：同页链接就地读取失败记 fetch_url 身份键——主键只记点击成败', async () => {
  const nav = mkNav();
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
});

test('click 账本（修复轮 4 ④）：点击本身失败只记主键——成功路径无子步骤键残留', async () => {
  const nav = mkNav();
  const env = fakeClickChrome({ clickResults: [{ ok: false, error: 'no-such-ref' }] });
  // 点击失败照工具语义抛错（调用方转 isError），账本在 finally 里照记
  await withChrome(env, () => assert.rejects(() => CLICK_TOOL.run({ ref: 3 }, mkCtx(nav)), /no-such-ref/));
  assert.deepEqual(nav.attempts.get('click_element omx-3'), { count: 1, lastFailed: true }, '点击失败记主键');
  assert.equal(nav.openFailures.size, 1, '只有主键一个未闭环失败');
  assert.equal(nav.settle('end').terminal, 'returned', '收尾按交还');
});

// ---------- 聊天卡宿主的同页真跳转拒绝（r42 线上 S3 修复） ----------

test('click 卡宿主（S3）：on_same_tab navigate 在 card 宿主下拒绝，不注入、不挂护栏', async () => {
  const nav = mkNav();
  const env = fakeClickChrome({ clickResults: [{ ok: true, clicked: 'omx-2' }] });
  setNavHostProvider(() => 'card');
  try {
    const out = await withChrome(env, () => CLICK_TOOL.run({ ref: 2, on_same_tab: 'navigate' }, mkCtx(nav)));
    assert.equal(out.text, NAV_MESSAGES.panelBoundClick, '拒绝文案 = panelBoundClick（与 open_tab 的 panelBound 同一条裁决）');
    assert.equal(out.isError, true, '按工具错误返回，模型能读到并换路');
    assert.equal(env.calls.length, 0, '拒绝发生在任何注入之前（浮层探针 / 点击都没跑）');
    assert.equal(nav.openFailures.size, 0, '拒绝不进账本（这步没做，不算失败重试）');
  } finally {
    setNavHostProvider(null);
  }
});

test('click 卡宿主（S3）：默认就地读取（fetch）与侧栏宿主的 navigate 不受影响', async () => {
  // card 宿主 + 不传 on_same_tab（默认 fetch）→ 照常执行
  {
    const nav = mkNav();
    const env = fakeClickChrome({ clickResults: [{ ok: true, clicked: 'omx-2', url: TAB.url }] });
    setNavHostProvider(() => 'card');
    try {
      await withChrome(env, () => CLICK_TOOL.run({ ref: 2 }, mkCtx(nav)));
      assert.equal(env.calls.filter(([k]) => k === 'click').length, 1, '默认就地读取不受卡宿主拒绝影响');
    } finally {
      setNavHostProvider(null);
    }
  }
  // 侧栏宿主（缺省）+ navigate → 照常执行（拒绝只落在卡宿主）
  {
    const nav = mkNav();
    const env = fakeClickChrome({ clickResults: [{ ok: true, clicked: 'omx-2', url: TAB.url }] });
    await withChrome(env, () => CLICK_TOOL.run({ ref: 2, on_same_tab: 'navigate' }, mkCtx(nav)));
    assert.equal(env.calls.filter(([k]) => k === 'click').length, 1, '侧栏宿主的真跳转照常执行');
  }
});

// ---------- extract_click_collect 卡宿主配方翻页拒绝（r42 残余任务①） ----------

const EXTRACT_TOOL = BROWSER_TOOLS.find((t) => t.name === 'extract_click_collect');
assert.ok(EXTRACT_TOOL, '工具表里有 extract_click_collect');

// 有效的顶层页面事实行（信号全清、无点击目标）：mergePageFacts 认的 pageFacts 注入形状
const PAGE_FACTS_OK = { top: true, url: TAB.url, signals: { password: false, otpInputs: 0, oneCharInputs: 0, cardNumber: false }, target: null };
// 带翻页 / 不带翻页的最小合法配方（intervalMs 0 免真实间隔等待）
const RECIPE_NEXT = { items: '.row', click: '.row .title', fields: [{ name: 'title', selector: '.title' }], next: { click: '.pager .next', waitMs: 200 }, intervalMs: 0 };
const RECIPE_PLAIN = { items: '.row', click: '.row .title', fields: [{ name: 'title', selector: '.title' }], intervalMs: 0 };

// extract 执行链的假 chrome：pageFacts 回有效顶层事实；配方各注入函数按名分发（结果队列，
// 超出队列长度复用最后一个）；tabs.get 恒回同一标签页（与 fakeClickChrome 同一口径）
function fakeExtractChrome({ listResults = [{ count: 0 }], clickResults = [{ ok: true }], fieldResults = [{ title: 'x' }], nextResults = [{ ok: true }], factsResult = PAGE_FACTS_OK } = {}) {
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
          const f = o.func;
          if (f === injected.pageFacts) { calls.push(['facts', o]); return [{ result: factsResult }]; }
          if (f === injected.listRecipeItems) { calls.push(['list', o]); return [{ result: pop(listResults) }]; }
          if (f === injected.clickRecipeItem) { calls.push(['clickItem', o]); return [{ result: pop(clickResults) }]; }
          if (f === injected.waitSignal) { calls.push(['wait', o]); return [{ result: { ok: true, ms: 5 } }]; }
          if (f === injected.extractRecipeFields) { calls.push(['fields', o]); return [{ result: pop(fieldResults) }]; }
          if (f === injected.clickRecipeNext) { calls.push(['next', o]); return [{ result: pop(nextResults) }]; }
          if (f === injected.waitRecipeReady) { calls.push(['flip', o]); return [{ result: { ready: true, ms: 5 } }]; }
          throw new Error(`unexpected inject fn: ${f && f.name}`);
        },
      },
    },
  };
}

test('extract 卡宿主（残余任务①）：配方翻页（next）在 card 宿主下拒绝，不注入、不挂护栏、不进账本', async () => {
  const nav = mkNav();
  const env = fakeExtractChrome({ listResults: [{ count: 1 }], clickResults: [{ ok: true }], fieldResults: [{ title: '产品A' }] });
  setNavHostProvider(() => 'card');
  try {
    const out = await withChrome(env, () => EXTRACT_TOOL.run({ recipe: RECIPE_NEXT }, mkCtx(nav)));
    assert.equal(out.text, NAV_MESSAGES.panelBoundRecipe, '拒绝文案 = panelBoundRecipe（与 click navigate 的 panelBoundClick 同一条裁决）');
    assert.equal(out.isError, true, '按工具错误返回，模型能读到并换路（去 next 单页采集，或移到侧栏 / 独立聊天页）');
    assert.equal(env.calls.length, 0, '拒绝发生在任何注入之前（页面事实 / 列表 / 点击 / 翻页控件都没碰）');
    assert.equal(nav.openFailures.size, 0, '拒绝不进账本（这步没做，不算失败重试）');
  } finally {
    setNavHostProvider(null);
  }
});

test('extract 卡宿主（残余任务①）：不带 next 的单页配方在 card 宿主下照常采集；侧栏宿主带 next 照常翻页', async () => {
  // card 宿主 + 无 next：单页采集不离开当前页，不受拒绝影响（替代路径真实可用）
  {
    const nav = mkNav();
    const env = fakeExtractChrome({ listResults: [{ count: 1 }], clickResults: [{ ok: true }], fieldResults: [{ title: '产品A' }] });
    setNavHostProvider(() => 'card');
    try {
      const out = await withChrome(env, () => EXTRACT_TOOL.run({ recipe: RECIPE_PLAIN }, mkCtx(nav)));
      assert.ok(out.includes('采集完成：1 行 / 1 页'), `单页配方照常执行（得：${out.slice(0, 80)}）`);
      assert.ok(env.calls.some(([k]) => k === 'clickItem'), '列表项点击照常发生');
      assert.ok(!env.calls.some(([k]) => k === 'next'), '无 next 配方不点「下一页」控件');
    } finally {
      setNavHostProvider(null);
    }
  }
  // 侧栏宿主（缺省）+ next：照常走到「下一页」控件——拒绝只落在卡宿主
  {
    const nav = mkNav();
    const env = fakeExtractChrome({
      listResults: [{ count: 1 }, { count: 1, samples: [{ text: '第一页首项' }] }, { count: 1, samples: [{ text: '第一页首项' }] }],
      clickResults: [{ ok: true }],
      fieldResults: [{ title: '产品A' }],
      nextResults: [{ ok: true }],
    });
    const out = await withChrome(env, () => EXTRACT_TOOL.run({ recipe: RECIPE_NEXT }, mkCtx(nav)));
    assert.ok(env.calls.some(([k]) => k === 'next'), '侧栏宿主照常点「下一页」控件');
    assert.ok(out.includes('采集完成：1 行 / 1 页'), '侧栏宿主采集照常收场（翻页后首项没变按末页处理）');
  }
});
