// r42 最小修复单元（node:test，不开浏览器）——修正根因后的三件 P0 的回归钉。
// 分段：
//   ref 标签页作用域   跨页 ref 执行被拒并指路重快照（click_element / type_text）、同页不受影响、
//                      无归属不拦（P0-1，AC-1）
//   任务目标页锁定     open_tab 成功记录 / 显式 tab_id 优先 / 目标页已关回退 / 无目标页兼容现状
//                     （P0-2，AC-2 / AC-3）——随 P0-2 提交补齐
//   策略五要素         任务模式系统提示带观察优先 / 浮层处置 / 拟人路径 / 动态规划 / 风险分级
//                     （P0-3，AC-4）——随 P0-3 提交补齐
// 假 chrome 驱动工具 run / facts，域名口径照旧 *.test 占位域名。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BROWSER_TOOLS } from '../src/llm/browser-tools.js';
import { createNavGuard } from '../src/llm/nav-guard.js';
import * as injected from '../src/content/injected.js';

const CLICK_TOOL = BROWSER_TOOLS.find((t) => t.name === 'click_element');
const TYPE_TOOL = BROWSER_TOOLS.find((t) => t.name === 'type_text');
assert.ok(CLICK_TOOL && TYPE_TOOL, '工具表里有 click_element / type_text');

// P0-1 规格钉死的跨页报错原文（验收标准 AC-1 的文案）
const REF_FOREIGN_TAB = '该元素引用来自另一标签页的快照，请先对目标标签页 snapshot_interactive 后再操作';

let tick = 0;
const mkNav = () => createNavGuard({ now: () => 1000 + tick++ });
const TAB = { id: 7, url: 'https://vela.test/list' };
const OTHER = { id: 8, url: 'https://other.test/page' };

async function withChrome(env, fn) {
  const saved = globalThis.chrome;
  globalThis.chrome = env && env.chrome ? env.chrome : env;
  try { return await fn(env); } finally {
    if (saved === undefined) delete globalThis.chrome;
    else globalThis.chrome = saved;
  }
}

// click 执行链的假 chrome：executeScript 按 injected 函数分发（与 test-click-ledger-unit 同款）
function fakeClickChrome({ clickResult = { ok: true, clicked: 'omx-3', url: TAB.url } } = {}) {
  const calls = [];
  return {
    calls,
    chrome: {
      tabs: {
        get: async (id) => (id === TAB.id ? { ...TAB } : id === OTHER.id ? { ...OTHER } : { id, url: 'https://x.test/' }),
        remove: async () => {},
        onCreated: { addListener() {}, removeListener() {} },
        onUpdated: { addListener() {}, removeListener() {} },
      },
      scripting: {
        executeScript: async (o) => {
          calls.push([o.func === injected.clickByRef ? 'click' : o.func === injected.waitSignal ? 'wait' : 'probe', o]);
          if (o.func === injected.clickByRef) return [{ result: clickResult }];
          if (o.func === injected.overlayProbe) return [{ result: { maskCount: 0 } }];
          throw new Error(`unexpected inject fn: ${o.func && o.func.name}`);
        },
      },
    },
  };
}
const injectCalls = (calls) => calls.filter((c) => c[0] !== 'probe');

// typeFacts 的假 chrome：ctx.target 带显式 tabId 时走 tabs.get，不带时 currentTab 走 tabs.query
function fakeFactsChrome({ probe = null } = {}) {
  const calls = [];
  const row = (extra) => ({ documentId: 'doc-A', result: { top: true, url: OTHER.url, signals: { password: false, otpInputs: 0, oneCharInputs: 0, cardNumber: false }, ...(extra || {}) } });
  return {
    calls,
    chrome: {
      tabs: {
        get: async (id) => (id === TAB.id ? { ...TAB } : { ...OTHER, id }),
        query: async () => [OTHER],
      },
      scripting: {
        executeScript: async (o) => {
          calls.push(o);
          if (o.func !== injected.pageFacts) throw new Error('unexpected inject fn');
          return [row(probe ? { probe } : {})];
        },
      },
    },
  };
}

// ---------- ref 标签页作用域（P0-1 / AC-1） ----------

test('P0-1 click_element：A 标签页快照的 ref 在 B 标签页执行被拒，文案指路重快照，零注入', async () => {
  const nav = mkNav();
  nav.noteSnapshot({ tabId: TAB.id, docId: 'doc-A', refIdentity: new Map([['omx-3', 'tok-1']]) });
  const env = fakeClickChrome({});
  const r = await withChrome(env, () => CLICK_TOOL.run({ ref: '#3' }, { state: { navGuard: nav }, target: { tabId: OTHER.id }, decision: { action: 'run' } }));
  assert.deepEqual(r, { text: REF_FOREIGN_TAB, isError: true }, '跨页 ref 拒绝并指路');
  assert.equal(injectCalls(env.calls).length, 0, '拒绝在注入前，页面零接触');
});

test('P0-1 click_element：同页 ref 照常执行（不受作用域校验影响）；账本里查不到归属（没快照过）也不拦', async () => {
  // 同页：快照与执行都在 tab 7，点击注入照常发生
  const nav = mkNav();
  nav.noteSnapshot({ tabId: TAB.id, docId: 'doc-A', refIdentity: new Map([['omx-3', 'tok-1']]) });
  let env = fakeClickChrome({});
  let out = await withChrome(env, () => CLICK_TOOL.run({ ref: 3 }, { state: { navGuard: nav }, target: { tabId: TAB.id }, decision: { action: 'run' } }));
  assert.ok(out.includes('已点击 omx-3'), '同页 ref 正常执行');
  assert.equal(injectCalls(env.calls).length, 1, '点击注入发生了一次');

  // 没快照过任何标签页：无从比对归属，不拦（格式校验与页内身份复核照旧兜底）
  const nav2 = mkNav();
  env = fakeClickChrome({});
  out = await withChrome(env, () => CLICK_TOOL.run({ ref: 3 }, { state: { navGuard: nav2 }, target: { tabId: OTHER.id }, decision: { action: 'run' } }));
  assert.ok(out.includes('已点击 omx-3'), '无归属不拦');

  // 没接守卫（旧接线）：照旧执行
  env = fakeClickChrome({});
  out = await withChrome(env, () => CLICK_TOOL.run({ ref: 3 }, { target: { tabId: OTHER.id }, decision: { action: 'run' } }));
  assert.ok(out.includes('已点击 omx-3'), '旧接线不受影响');
});

test('P0-1 typeFacts：ref 在别的标签页快照账里 → probeError=refForeignTab（不再是笼统 refStale）；同页归属维持 refStale 语义', async () => {
  // 快照记在 tab 7，事实读取目标是 tab 8（ctx.target 显式）→ 跨页
  const nav = mkNav();
  nav.noteSnapshot({ tabId: TAB.id, docId: 'doc-A', refIdentity: new Map([['omx-3', 'tok-1']]) });
  let env = fakeFactsChrome({});
  let facts = await withChrome(env, () => TYPE_TOOL.facts({ ref: 3, text: '张三' }, { target: { tabId: OTHER.id }, nav }));
  assert.equal(facts.probeError, 'refForeignTab', '跨页引用单独分类');
  assert.equal(facts.ok, false);
  assert.equal(env.calls.length, 0, '跨页引用不注入探针');

  // 快照与目标同 tab，但 ref 不在映射里 → 仍是 refStale（既有语义不回归）
  const nav2 = mkNav();
  nav2.noteSnapshot({ tabId: OTHER.id, docId: 'doc-B', refIdentity: new Map([['omx-1', 'tok-0']]) });
  env = fakeFactsChrome({});
  facts = await withChrome(env, () => TYPE_TOOL.facts({ ref: 3, text: '张三' }, { target: { tabId: OTHER.id }, nav: nav2 }));
  assert.equal(facts.probeError, 'refStale', '没快照过这个 ref 仍是 refStale');

  // 没接守卫 → refStale（旧路径）
  env = fakeFactsChrome({});
  facts = await withChrome(env, () => TYPE_TOOL.facts({ ref: 3, text: '张三' }, { target: { tabId: OTHER.id } }));
  assert.equal(facts.probeError, 'refStale');
});

test('P0-1 type_text：跨页 ref 执行被拒（probeError=refForeignTab → 规格文案），审批卡明细带跨页说明', async () => {
  // 执行端：复核 1 绑定缺失时按 refForeignTab 给跨页文案，chrome 一次都不碰
  const env = fakeClickChrome({});
  const r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, { state: {}, decision: { action: 'ask', probeError: 'refForeignTab' } }));
  assert.deepEqual(r, { text: REF_FOREIGN_TAB, isError: true });
  assert.equal(env.calls.length, 0, '跨页 ref 不碰 chrome');

  // 审批卡明细：跨页说明行 + 零回显
  const d = await TYPE_TOOL.approvalDetail({ ref: 3, text: '机密内容' }, null, { probeError: 'refForeignTab' });
  assert.ok(d.detail.includes('ref 来自另一标签页的快照'), '明细指路重快照');
  assert.ok(!d.detail.includes('机密内容'), '明细零回显');
  // refStale 的既有说明行不受影响
  const d2 = await TYPE_TOOL.approvalDetail({ ref: 3, text: '机密内容' }, null, { probeError: 'refStale' });
  assert.ok(d2.detail.includes('ref 已过期：页面可能已重渲染或跳转'));
});
