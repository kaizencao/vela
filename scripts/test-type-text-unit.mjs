// 第四十二轮拟人操作四件套——type_text 身份复核与展示面脱敏单元（node:test，不开浏览器）。
// 分段（对应 TRD §6.7B 组名申报）：
//   type_text 身份与复核   执行端五重复核链、内核错误分类码换算、重试账本、闸门三路径贯穿、
//                          §9C 终局落库、manual_step_required 交还接线
//   type_text 脱敏矩阵     展示面单点（buildDisplayArgs / 审批卡 / 步骤行）零回显、红线卡换分类名、
//                          内核与探针的源码结构钉（四参旧路径逐字节行为、敏感复核二段、token 账本）
// 内核（injected.js）是页内自包含函数，Node 里跑不了 DOM——结构用源码钉，真实行为走浏览器车道。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BROWSER_TOOLS, buildDisplayArgs } from '../src/llm/browser-tools.js';
import { runToolLoop } from '../src/llm/tool-loop.js';
import { judge } from '../src/perm/runtime.js';
import { createNavGuard } from '../src/llm/nav-guard.js';
import { NAV_MESSAGES, RETURN_SCHEMA_KEYS, TYPE_TEXT_MESSAGES } from '../src/llm/nav-contracts.js';
import * as injected from '../src/content/injected.js';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const SOURCE = read('../src/content/injected.js');
// 切出源码里两个函数的正文：起止标记都取 export function 行
const sliceFn = (startMark, endMark) => {
  const a = SOURCE.indexOf(startMark);
  assert.ok(a >= 0, `源码里有 ${startMark}`);
  const b = SOURCE.indexOf(endMark, a + startMark.length);
  assert.ok(b > a, `${endMark} 排在 ${startMark} 之后`);
  return SOURCE.slice(a, b);
};
const KERNEL = sliceFn('export function typeByRef(', 'export function pageFacts(');
const PROBE = sliceFn('export function pageFacts(', 'export function waitSignal(');
const SNAP = sliceFn('export function snapInteractive(', 'export function clickByRef(');

const TYPE_TOOL = BROWSER_TOOLS.find((t) => t.name === 'type_text');
const MANUAL_TOOL = BROWSER_TOOLS.find((t) => t.name === 'manual_step_required');
assert.ok(TYPE_TOOL, '工具表里有 type_text');
assert.ok(MANUAL_TOOL, '工具表里有 manual_step_required');

let tick = 0;
const mkNav = () => createNavGuard({ now: () => 1000 + tick++ });
const TAB = { id: 7, url: 'https://vela.test/form', active: true, lastAccessed: 1 };
const CLEAR_SIGNALS = { password: false, otpInputs: 0, oneCharInputs: 0, cardNumber: false };
// 审批时闸门带回的探针绑定（复核链用这五元组钉住目标）
const mkBind = (over = {}) => ({ tabId: 7, docId: 'doc-A', elemToken: 'tok-1', gen: 1, desc: '<input「收件人」>', ...over });
// 守卫登记一份快照（tab 7 / doc-A / omx-3→tok-1），返回配套的 decision 与 run ctx
function setup({ refToken = 'tok-1', docId = 'doc-A' } = {}) {
  const nav = mkNav();
  nav.noteSnapshot({ tabId: 7, docId, refIdentity: new Map([['omx-3', refToken]]) });
  const bind = mkBind({ elemToken: refToken, docId, gen: nav.snapshotOf(7).gen });
  const decision = { action: 'run', target: bind };
  return { nav, bind, decision, ctx: { state: { navGuard: nav }, decision } };
}
async function withChrome(env, fn) {
  const saved = globalThis.chrome;
  globalThis.chrome = env && env.chrome ? env.chrome : env;
  try { return await fn(env); } finally {
    if (saved === undefined) delete globalThis.chrome;
    else globalThis.chrome = saved;
  }
}
// type_text 执行链的假 chrome：tabs.get / remove / onCreated / onUpdated + executeScript
// （func 必须是 injected.typeByRef 或 injected.extractArticle 才回包）。fireNewTab = 模拟
// 回车后页面自己开出新标签（form target=_blank）：typeByRef 回包时同步触发 capture 护栏的
// onCreated + onUpdated(status complete)，护栏随后会去读它（extract）并关掉它
function fakeChromeForRun({ kernel = null, tabPresent = true, tabUrl = TAB.url, fireNewTab = '', extract = null, extractThrow = false } = {}) {
  const calls = [];
  const removed = [];
  const tabListeners = { created: [], updated: [] };
  const NEW_TAB_ID = 99;
  return {
    calls,
    removed,
    tabListeners,
    chrome: {
      tabs: {
        get: async (id) => {
          calls.push(['get', id]);
          if (!tabPresent) throw new Error(`No tab with id: ${id}`);
          return { id, url: id === NEW_TAB_ID ? fireNewTab : tabUrl };
        },
        remove: async (id) => { calls.push(['remove', id]); removed.push(id); },
        onCreated: {
          addListener: (fn) => tabListeners.created.push(fn),
          removeListener: (fn) => { const i = tabListeners.created.indexOf(fn); if (i >= 0) tabListeners.created.splice(i, 1); },
        },
        onUpdated: {
          addListener: (fn) => tabListeners.updated.push(fn),
          removeListener: (fn) => { const i = tabListeners.updated.indexOf(fn); if (i >= 0) tabListeners.updated.splice(i, 1); },
        },
      },
      scripting: {
        executeScript: async (o) => {
          calls.push(['inject', o]);
          if (o.func === injected.extractArticle) {
            if (extractThrow) throw new Error('Cannot access contents of the page');
            return [{ result: extract || { title: '搜索结果', url: fireNewTab || tabUrl, text: '儿童自行车 A 款 · 销量第一', stats: { iframes: 0 } } }];
          }
          if (o.func !== injected.typeByRef) throw new Error('unexpected inject fn');
          if (kernel === 'throw') throw new Error('Frame with ID 0 is removed.');
          if (fireNewTab && kernel && kernel.ok === true) {
            for (const fn of tabListeners.created) fn({ id: NEW_TAB_ID, openerTabId: o.target.tabId, url: fireNewTab });
            for (const fn of tabListeners.updated) fn(NEW_TAB_ID, { status: 'complete', url: fireNewTab });
          }
          return [{ result: kernel }];
        },
      },
    },
  };
}
// typeFacts 的假 chrome：tabs.query（currentTab）+ executeScript（func 必须是 injected.pageFacts）
function fakeChromeForFacts({ probe = null, failAllFrames = false } = {}) {
  const calls = [];
  const row = (extra) => ({ documentId: 'doc-A', result: { top: true, url: TAB.url, signals: CLEAR_SIGNALS, ...extra } });
  const goodRows = [{ documentId: 'doc-A', result: { top: true, url: TAB.url, signals: CLEAR_SIGNALS, ...(probe ? { probe } : {}) } }];
  return {
    calls,
    chrome: {
      tabs: { query: async () => [TAB] },
      scripting: {
        executeScript: async (o) => {
          calls.push(o);
          if (o.func !== injected.pageFacts) throw new Error('unexpected inject fn');
          if (failAllFrames && o.target.allFrames === true) return [{ error: '隐藏框架读不了' }];
          return goodRows;
        },
      },
    },
  };
}
const injectCalls = (calls) => calls.filter((c) => c[0] === 'inject');

// ---------- type_text 身份与复核 ----------

test('type_text 执行链：复核 1 绑定缺失——探针失败分类给固定文案，chrome 一次都不碰', async () => {
  const env = fakeChromeForRun({});
  const r1 = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, { state: {}, decision: { action: 'ask', probeError: 'refStale' } }));
  assert.deepEqual(r1, { text: TYPE_TEXT_MESSAGES.refStale, isError: true });
  const r2 = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, { state: {}, decision: { action: 'ask', probeError: 'probeFailed' } }));
  assert.deepEqual(r2, { text: TYPE_TEXT_MESSAGES.probeFailed, isError: true });
  const r3 = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, { state: {}, decision: {} }));
  assert.deepEqual(r3, { text: TYPE_TEXT_MESSAGES.probeFailed, isError: true });
  assert.equal(env.calls.length, 0, '绑定缺失在复核 1 就拒绝，不碰 chrome');
});

test('type_text 执行链：复核 2 标签页没了——identityChanged，不注入；复核 3 代次 / 文档 / 元素标识任一漂移——refStale，不注入', async () => {
  // tabs.get 失败
  let env = fakeChromeForRun({ kernel: { ok: true, typedLen: 2 }, tabPresent: false });
  const { nav, ctx } = setup();
  let r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, ctx));
  assert.deepEqual(r, { text: TYPE_TEXT_MESSAGES.identityChanged, isError: true });
  assert.equal(injectCalls(env.calls).length, 0, '标签页没了不注入');

  // 代次漂移：同一 tab 再快照一次 → gen +1 ≠ bind.gen
  env = fakeChromeForRun({ kernel: { ok: true, typedLen: 2 } });
  const s2 = setup();
  s2.nav.noteSnapshot({ tabId: 7, docId: 'doc-A', refIdentity: new Map([['omx-3', 'tok-1']]) });
  r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, s2.ctx));
  assert.deepEqual(r, { text: TYPE_TEXT_MESSAGES.refStale, isError: true });
  assert.equal(injectCalls(env.calls).length, 0);

  // 文档漂移：快照 docId 换了
  env = fakeChromeForRun({});
  const s3 = setup();
  s3.nav.noteSnapshot({ tabId: 7, docId: 'doc-B', refIdentity: new Map([['omx-3', 'tok-1']]) });
  r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, s3.ctx));
  assert.deepEqual(r, { text: TYPE_TEXT_MESSAGES.refStale, isError: true });

  // 元素标识漂移：同一代次下 bind 里的 token 与快照映射对不上（元素被同 ref 换新）
  env = fakeChromeForRun({});
  const s4 = setup();
  const badBind = { ...s4.bind, elemToken: 'tok-OTHER' };
  r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, { state: s4.ctx.state, decision: { action: 'run', target: badBind } }));
  assert.deepEqual(r, { text: TYPE_TEXT_MESSAGES.refStale, isError: true });
  assert.equal(injectCalls(env.calls).length, 0, '三重复核失败都不注入');
});

test('type_text 执行链：写入成功——回执只回字符数（零回显、无 URL），注入载荷带 expect 五元组，账本与待验证登记齐', async () => {
  const kernel = { ok: true, typedLen: 7, baseline: { title: '结算', chars: 40, nodes: 120 } };
  const env = fakeChromeForRun({ kernel });
  const { nav, ctx } = setup();
  const out = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三的收货备注', submit: true }, ctx));
  assert.equal(out, '已在 #3 输入 7 个字符并按回车提交。提交是否生效需重新 snapshot_interactive 确认（回车本身不算证据）。');
  assert.ok(!out.includes('张三的收货备注') && !out.includes('vela.test'), '回执零回显：无原文、无 URL');
  const inj = injectCalls(env.calls)[0];
  assert.equal(inj[1].target.tabId, 7, '注入目标只有 tabId（文档身份靠复核 3 的 docId 比对钉）');
  assert.deepEqual(inj[1].args, ['omx-3', '张三的收货备注', true, true, { token: 'tok-1', ref: 'omx-3' }], '写入载荷：归一 ref / 原文 / 清空 / 回车 / expect');
  assert.equal(nav.lastObserved.get(7) && nav.lastObserved.get(7).url, TAB.url, '成功后最近观察回写（{url, ts} 形态）');
  const pend = nav.pendingFor(7);
  assert.equal(pend.length, 1, 'submit=true 登记「提交待验证」');
  assert.equal(pend[0].kind, 'submit');
  assert.deepEqual(pend[0].baseline, { title: '结算', chars: 40, nodes: 120 }, '提交前基线来自内核回执');
  const key = nav.typeTextKey({ desc: '<input「收件人」>', text: '张三的收货备注' });
  assert.equal(nav.attempts.get(key), undefined, 'B11④：submit=true 不即时清重试键——等快照验证结算再清（Enter 回执不算证据）');

  // 不提交：无待验证登记；成功即时清重试键
  const env2 = fakeChromeForRun({ kernel });
  const s2 = setup();
  const out2 = await withChrome(env2, () => TYPE_TOOL.run({ ref: 3, text: '张三的收货备注' }, s2.ctx));
  assert.equal(out2, '已在 #3 输入 7 个字符。');
  assert.equal(s2.nav.pendingFor(7).length, 0);
  assert.deepEqual(s2.nav.attempts.get(s2.nav.typeTextKey({ desc: '<input「收件人」>', text: '张三的收货备注' })), { count: 0, lastFailed: false }, '非提交成功即时清重试键');
});

test('r42 D 项：type_text submit 意外开出的新标签页被 capture 护栏读取后关闭（正文附进结果）', async () => {
  const kernel = { ok: true, typedLen: 5, baseline: {} };
  const env = fakeChromeForRun({ kernel, fireNewTab: 'https://shop.test/results.html?kw=儿童自行车' });
  const { nav, ctx } = setup();
  const out = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '儿童滑板车', submit: true }, ctx));
  assert.ok(out.startsWith('已在 #3 输入 5 个字符并按回车提交。'), '提交回执还在前面');
  assert.ok(out.includes('已读取并关闭'), 'capture 护栏的读取说明进了结果');
  assert.ok(out.includes('儿童自行车 A 款 · 销量第一'), '新标签页正文附进结果');
  assert.ok(!out.includes('儿童滑板车'), '代输入原文仍零回显');
  assert.deepEqual(env.removed, [99], '新标签页被自动关闭');
  assert.equal(env.tabListeners.created.length, 0, '护栏摘干净监听（onCreated）');
  assert.equal(env.tabListeners.updated.length, 0, '护栏摘干净监听（onUpdated）');
  const pend = nav.pendingFor(7);
  assert.ok(pend.length === 1 && pend[0].kind === 'submit', '提交待验证登记不受护栏影响');
});

test('r42 D 项：submit 无新标签开出——回执不变、护栏收尾零痕迹', async () => {
  const kernel = { ok: true, typedLen: 5, baseline: {} };
  const env = fakeChromeForRun({ kernel });
  const { ctx } = setup();
  const out = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '儿童滑板车', submit: true }, ctx));
  assert.equal(out, '已在 #3 输入 5 个字符并按回车提交。提交是否生效需重新 snapshot_interactive 确认（回车本身不算证据）。');
  assert.deepEqual(env.removed, [], '没开新标签就没关任何标签页');
  assert.equal(env.tabListeners.created.length, 0, '护栏收尾摘干净监听');
});

test('r42 D 项：非提交代输入不装新标签护栏', async () => {
  const kernel = { ok: true, typedLen: 4, baseline: {} };
  const env = fakeChromeForRun({ kernel });
  const { ctx } = setup();
  const out = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, ctx));
  assert.equal(out, '已在 #3 输入 4 个字符。');
  assert.equal(env.tabListeners.created.length, 0, '不装护栏就没有监听');
});

test('type_text 执行链：内核错误分类码换算——sensitive 不记重试账本（不算失败动作），其余三类记一次失败', async () => {
  for (const [code, want, counted] of [
    ['ref-stale', TYPE_TEXT_MESSAGES.refStale, true],
    ['identity-changed', TYPE_TEXT_MESSAGES.identityChanged, true],
    ['sensitive', TYPE_TEXT_MESSAGES.sensitive, false],
    ['write-failed', TYPE_TEXT_MESSAGES.writeFailed, true],
  ]) {
    const env = fakeChromeForRun({ kernel: { ok: false, error: code } });
    const { nav, ctx } = setup();
    const r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, ctx));
    assert.deepEqual(r, { text: want, isError: true }, code);
    const key = nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
    if (counted) assert.equal(nav.attempts.get(key).count, 1, `${code} 记一次失败`);
    else assert.equal(nav.attempts.get(key), undefined, 'sensitive 不进重试账本');
  }
  // 注入本身抛错（文档销毁窗口等）：identityChanged + 记一次失败
  const env = fakeChromeForRun({ kernel: 'throw' });
  const { nav, ctx } = setup();
  const r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, ctx));
  assert.deepEqual(r, { text: TYPE_TEXT_MESSAGES.identityChanged, isError: true });
  const key = nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
  assert.equal(nav.attempts.get(key).count, 1);
});

test('type_text 执行链：同动作原样重试 ≤1——两次失败后第三次在重试预检就被拦，返回五字段 JSON', async () => {
  const env = fakeChromeForRun({ kernel: { ok: false, error: 'write-failed' } });
  const { nav, ctx } = setup();
  await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, ctx));
  await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, ctx));
  assert.equal(nav.state, 'returned', '第二次失败即终态交还');
  const env3 = fakeChromeForRun({ kernel: { ok: false, error: 'write-failed' } });
  const third = await withChrome(env3, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, ctx));
  assert.equal(third.isError, true);
  const obj = JSON.parse(third.text);
  assert.deepEqual(Object.keys(obj), [...RETURN_SCHEMA_KEYS], '重试超限返回五字段 JSON');
  assert.equal(injectCalls(env3.calls).length, 0, '重试预检在注入前拦下');
});

test('type_text 执行链（修复轮 4 ② B10）：submit=true 的失败记录点统一 `submit ${key}`——无 plain 残留，提交结算后收尾不交还', async () => {
  // 写入注入抛错：失败记在 submit 身份下，plain 键零残留（旧实现记 plain 键 → 收尾被残留带进误交还）
  let env = fakeChromeForRun({ kernel: 'throw' });
  const s1 = setup();
  const args = { ref: 3, text: '张三', submit: true };
  const r1 = await withChrome(env, () => TYPE_TOOL.run({ ...args }, s1.ctx));
  assert.deepEqual(r1, { text: TYPE_TEXT_MESSAGES.identityChanged, isError: true });
  const plain1 = s1.nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
  assert.equal(s1.nav.attempts.get(plain1), undefined, 'plain 键无残留（旧实现在这里记了失败）');
  assert.deepEqual(s1.nav.attempts.get(`submit ${plain1}`), { count: 1, lastFailed: true }, '失败记在 submit 身份下');
  assert.ok(s1.nav.openFailures.has(`submit ${plain1}`), '未闭环失败与结算键同身份');

  // 内核 ok:false（write-failed）：同样记 submit 身份
  env = fakeChromeForRun({ kernel: { ok: false, error: 'write-failed' } });
  const s2 = setup();
  const r2 = await withChrome(env, () => TYPE_TOOL.run({ ...args }, s2.ctx));
  assert.deepEqual(r2, { text: TYPE_TEXT_MESSAGES.writeFailed, isError: true });
  const plain2 = s2.nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
  assert.equal(s2.nav.attempts.get(plain2), undefined, 'plain 键无残留');
  assert.equal(s2.nav.attempts.get(`submit ${plain2}`).count, 1, '失败记在 submit 身份下');

  // 提交成功 → 快照验证 ok 结算 → settle('end') completed；先前同身份的失败一并收口
  env = fakeChromeForRun({ kernel: { ok: true, typedLen: 2, baseline: { title: 't', chars: 4, nodes: 9 } } });
  const s3 = setup();
  const sk3 = `submit ${s3.nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' })}`;
  s3.nav.recordAttempt(sk3, true, 7); // 前一轮提交失败留下的同身份未闭环键
  const out3 = await withChrome(env, () => TYPE_TOOL.run({ ...args }, s3.ctx));
  assert.ok(out3.includes('并按回车提交'), '提交回执');
  assert.equal(s3.nav.pendingFor(7).length, 1, '登记待验证');
  assert.equal(s3.nav.pendingFor(7)[0].key, sk3, '登记身份=失败记录身份（同一把键）');
  s3.nav.noteSnapshot({ tabId: 7, docId: 'doc-A', refIdentity: new Map([['omx-3', 'tok-1']]), verify: [{ key: sk3, kind: 'submit', ok: true, evidence: 'https://vela.test/after' }] });
  assert.ok(!s3.nav.openFailures.has(sk3), '结算收口 submit 身份（连带先前失败）');
  assert.equal(s3.nav.settle('end').terminal, 'completed', '提交结算后收尾不交还');
});

test('type_text 执行链（修复轮 4 ② B10）：submit=false 失败仍记 plain 键（语义不回归），sensitive 两种身份都不记', async () => {
  // 非提交写失败：plain 键（既有语义），submit 身份不被触碰
  let env = fakeChromeForRun({ kernel: { ok: false, error: 'write-failed' } });
  const s1 = setup();
  const r1 = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, s1.ctx));
  assert.deepEqual(r1, { text: TYPE_TEXT_MESSAGES.writeFailed, isError: true });
  const plain1 = s1.nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
  assert.equal(s1.nav.attempts.get(plain1).count, 1, '非提交失败记 plain 键');
  assert.equal(s1.nav.attempts.get(`submit ${plain1}`), undefined, '非提交不碰 submit 身份');

  // 敏感拒绝：submit=true 也不进账本（硬拒绝零回显语义不变，不算失败动作）
  env = fakeChromeForRun({ kernel: { ok: false, error: 'sensitive' } });
  const s2 = setup();
  const r2 = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三', submit: true }, s2.ctx));
  assert.deepEqual(r2, { text: TYPE_TEXT_MESSAGES.sensitive, isError: true });
  const plain2 = s2.nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
  assert.equal(s2.nav.attempts.get(plain2), undefined);
  assert.equal(s2.nav.attempts.get(`submit ${plain2}`), undefined, '敏感拒绝两种身份都不记');
});

test('typeFacts：探针成功组装绑定五元组 + 待输入文本作第 2 类线索进 target；注入 spec 带 signals 与 probe', async () => {
  const nav = mkNav();
  nav.noteSnapshot({ tabId: 7, docId: 'doc-A', refIdentity: new Map([['omx-3', 'tok-1']]) });
  const probe = { ok: true, ref: 'omx-3', tag: 'input', inputType: 'text', sensitiveHit: false, elemToken: 'tok-1', desc: '<input「收件人」>' };
  const env = fakeChromeForFacts({ probe });
  const facts = await withChrome(env, () => TYPE_TOOL.facts({ ref: 3, text: '张三' }, { nav }));
  assert.deepEqual(facts.bind, { tabId: 7, docId: 'doc-A', elemToken: 'tok-1', gen: 1, desc: '<input「收件人」>' });
  assert.equal(facts.ok, true);
  assert.deepEqual(facts.signals, CLEAR_SIGNALS);
  assert.deepEqual(facts.target, { kind: 'element', ok: false, cues: ['张三'] }, '文本线索进 target.cues（判定用，展示面换分类名）');
  const inj = env.calls[0];
  assert.equal(inj.func, injected.pageFacts);
  assert.deepEqual(inj.target, { tabId: 7, allFrames: true });
  assert.deepEqual(inj.args, [{ signals: true, probe: { ref: 'omx-3', writeText: '张三', clearFirst: true } }], 'B01：探针带待写文本与清空开关——敏感判定按写入后的最终值');
});

test('typeFacts：E1 兜底——ref 不在当前代次快照的映射里（或没接守卫 / 没快照过）直接 refStale，不注入', async () => {
  const cases = [];
  cases.push(['没接守卫', await withChrome(fakeChromeForFacts({ probe: {} }), () => TYPE_TOOL.facts({ ref: 3, text: '张三' }, {}))]);
  const nav1 = mkNav();
  cases.push(['没快照过这个 tab', await withChrome(fakeChromeForFacts({ probe: {} }), () => TYPE_TOOL.facts({ ref: 3, text: '张三' }, { nav: nav1 }))]);
  const nav2 = mkNav();
  nav2.noteSnapshot({ tabId: 7, docId: 'doc-A', refIdentity: new Map([['omx-1', 'tok-0']]) });
  cases.push(['ref 不在映射里', await withChrome(fakeChromeForFacts({ probe: {} }), () => TYPE_TOOL.facts({ ref: 3, text: '张三' }, { nav: nav2 }))]);
  for (const [name, facts] of cases) {
    assert.equal(facts.probeError, 'refStale', name);
    assert.equal(facts.ok, false, name);
    assert.equal(facts.url, TAB.url, name);
  }
  const nav3 = mkNav();
  nav3.noteSnapshot({ tabId: 7, docId: 'doc-A', refIdentity: new Map([['omx-3', 'tok-1']]) });
  const env = fakeChromeForFacts({ probe: { ok: true, elemToken: 'tok-1', desc: 'x' } });
  await withChrome(env, () => TYPE_TOOL.facts({ ref: 3, text: '张三' }, { nav: nav3 }));
  assert.equal(env.calls.length, 1, 'ref 在映射里才注入');
});

test('typeFacts：探针失败分类（ref-stale → refStale，其余 → probeFailed）、敏感命中透传、框架失败退顶层（partial 仍组装绑定）', async () => {
  const nav = mkNav();
  nav.noteSnapshot({ tabId: 7, docId: 'doc-A', refIdentity: new Map([['omx-3', 'tok-1']]) });
  const run = (probe, opts = {}) => withChrome(fakeChromeForFacts({ probe, ...opts }), () => TYPE_TOOL.facts({ ref: 3, text: '张三' }, { nav }));

  let f = await run({ ok: false, error: 'ref-stale' });
  assert.equal(f.probeError, 'refStale');
  assert.equal(f.bind, undefined, '探针失败没有绑定');
  f = await run({ ok: false, error: 'identity-changed' });
  assert.equal(f.probeError, 'probeFailed');
  f = await run(null);
  assert.equal(f.probeError, 'probeFailed', '没有探针载荷按 probeFailed');
  f = await run({ ok: true, ref: 'omx-3', tag: 'input', inputType: 'password', sensitiveHit: true, elemToken: 'tok-1', desc: '<input「密码」>' });
  assert.equal(f.sensitiveHit, true, '敏感命中布尔透传');
  assert.equal(f.bind.tabId, 7, '敏感命中也带绑定（judge 前置硬拒绝不需要，但形状统一）');
  f = await run({ ok: true, ref: 'omx-3', tag: 'input', inputType: 'text', sensitiveHit: false, elemToken: 'tok-1', desc: 'd' }, { failAllFrames: true });
  assert.equal(f.partial, true, '退顶层读的记信号不全');
  assert.deepEqual(f.bind, { tabId: 7, docId: 'doc-A', elemToken: 'tok-1', gen: 1, desc: 'd' }, '顶层行的 documentId 进绑定');
});

test('judge：敏感输入框前置硬拒绝（先于红线）——审批卡都不出，结论零回显', () => {
  const secret = '清空全部数据的机密文本';
  const v = judge({
    tool: TYPE_TOOL,
    args: { ref: 3, text: secret },
    page: { ok: true, url: TAB.url, signals: { password: true, otpInputs: 0, oneCharInputs: 0, cardNumber: false }, target: { kind: 'element', ok: false, cues: [secret] }, sensitiveHit: true },
  });
  assert.deepEqual({ action: v.action, reason: v.reason }, { action: 'block', reason: 'type-sensitive' }, '信号与文字线索都够红线，仍被敏感硬拒绝抢先');
  assert.equal(v.message, TYPE_TEXT_MESSAGES.sensitive);
  assert.ok(!JSON.stringify(v).includes(secret), '硬拒绝结论零回显');
});

test('judge：三路径贯穿——run / ask / redline 的结论 target 统一换绑探针绑定，线索文本不进结论；probeError 透传', () => {
  const bind = mkBind();
  const cue = { kind: 'element', ok: false, cues: ['张三'] };
  const page = (over = {}) => ({ ok: true, url: TAB.url, signals: CLEAR_SIGNALS, target: cue, ...over });
  // bypass + 信号全 → run，target = 探针绑定
  const vRun = judge({ tool: TYPE_TOOL, args: { ref: 3, text: '张三' }, mode: 'bypassPermissions', page: page({ bind }) });
  assert.equal(vRun.action, 'run');
  assert.deepEqual(vRun.target, bind);
  assert.ok(!('probeError' in vRun));
  assert.ok(!JSON.stringify(vRun).includes('张三'), 'run 结论零回显');
  // 默认档 → ask；没绑定 → target 留线索（判定面），带 site；probeError 透传
  const vAsk = judge({ tool: TYPE_TOOL, args: { ref: 3, text: '张三' }, page: page({ probeError: 'refStale' }) });
  assert.equal(vAsk.action, 'ask');
  assert.equal(vAsk.probeError, 'refStale');
  assert.deepEqual(vAsk.target, cue);
  assert.equal(vAsk.site, 'vela.test');
  // 默认档 + 绑定 → ask 的 target 也换绑
  const vAsk2 = judge({ tool: TYPE_TOOL, args: { ref: 3, text: '张三' }, page: page({ bind }) });
  assert.equal(vAsk2.action, 'ask');
  assert.deepEqual(vAsk2.target, bind);
  assert.ok(!JSON.stringify(vAsk2).includes('张三'));
});

test('judge：第 2 类红线卡换分类名——标题「输入内容命中敏感词规则」，不引原文不回显命中词', () => {
  const risky = '清空全部数据';
  const v = judge({
    tool: TYPE_TOOL,
    args: { ref: 3, text: risky },
    page: { ok: true, url: TAB.url, signals: CLEAR_SIGNALS, target: { kind: 'element', ok: false, cues: [risky] } },
  });
  assert.equal(v.action, 'redline');
  assert.equal(v.redLine.kind, 2);
  assert.equal(v.card.title, '输入内容命中敏感词规则');
  assert.ok(!JSON.stringify(v.card).includes(risky), '红线卡零回显');
});

test('judge：第 1 类红线卡用工具自己的审批标题（不引线索、不写「登录」进标题），页面类型照常上「网站」行', () => {
  const v = judge({
    tool: TYPE_TOOL,
    args: { ref: 3, text: '张三' },
    page: { ok: true, url: TAB.url, signals: { password: true, otpInputs: 0, oneCharInputs: 0, cardNumber: false }, target: { kind: 'element', ok: false, cues: ['张三'] } },
  });
  assert.equal(v.action, 'redline');
  assert.equal(v.redLine.kind, 1);
  assert.equal(v.card.title, '在页面输入框 #3 输入文本（2 字符）');
  assert.ok(!v.card.title.includes('登录') && !v.card.title.includes('张三'));
  assert.ok(v.card.site.includes('登录'), '页面类型（登录页面）进网站行');
});

test('manual_step_required：声明交还——没守卫照常收下；有守卫进阻断态；note 截 200 字', async () => {
  assert.equal(await MANUAL_TOOL.run({ note: '需要扫码确认' }, {}), '已记录：需要扫码确认');
  assert.equal(await MANUAL_TOOL.run({}, {}), '已交还用户处理。');
  const nav = mkNav();
  await nav.noteObservation({ tabId: 7, url: TAB.url });
  const out = await MANUAL_TOOL.run({ note: '需要扫码确认' }, { state: { navGuard: nav }, target: { tabId: 7 } });
  assert.ok(out.startsWith(NAV_MESSAGES.signalBAck), '正常态声明 → 阻断（可换路）');
  assert.ok(out.endsWith('\n卡点：需要扫码确认'));
  assert.equal(nav.state, 'blocked');
  const long = '长'.repeat(300);
  assert.equal(await MANUAL_TOOL.run({ note: long }, {}), `已记录：${'长'.repeat(200)}`, 'note 只收 200 字');
});

test('manual_step_required（修复轮 4 ③ B13①）：信号来源观察优先、target 兜底', async () => {
  // 有观察无 target：信号 B 归属最新观察 tab
  const navO = mkNav();
  await navO.noteObservation({ tabId: 9, url: 'https://vela.test/obs9' });
  await MANUAL_TOOL.run({ note: '卡住了' }, { state: { navGuard: navO } });
  assert.equal(navO.state, 'blocked');
  assert.ok(navO.blockedEvents.some((e) => e.tabIds.has(9)), '无 target 时归属最新观察 tab');
  // 无观察有 target：target 兜底
  const navT = mkNav();
  await MANUAL_TOOL.run({ note: '卡住了' }, { state: { navGuard: navT }, target: { tabId: 12 } });
  assert.ok(navT.blockedEvents.some((e) => e.tabIds.has(12)), '无观察时退回调用级 target');
  // 两者并存：观察优先（旧实现 target 压过观察——生产接线恒带 target，观察路径死路）
  const navP = mkNav();
  await navP.noteObservation({ tabId: 15, url: 'https://vela.test/obs15' });
  await MANUAL_TOOL.run({ note: '卡住了' }, { state: { navGuard: navP }, target: { tabId: 16 } });
  assert.ok(navP.blockedEvents.some((e) => e.tabIds.has(15)), '观察优先于 target');
  assert.ok(!navP.blockedEvents.some((e) => e.tabIds.has(16)), 'target 不再压过观察');
});

test('tool-loop §9C：nav-guard returned 终局——落库即停（不再请求模型），剩余调用补「未执行」，审批卡永不被问', async () => {
  const nav = mkNav();
  nav.markReturned({ kind: 'nav-block' });
  const terminal = await nav.gateTool({ tool: 'get_current_page', args: {}, target: { tabId: 7 } });
  assert.equal(terminal.terminal, true, '前置：returned 结论是终局 block');
  const modelCalls = [];
  const callModel = async () => {
    modelCalls.push(1);
    return modelCalls.length === 1
      ? { text: '', toolCalls: [{ id: 'c1', name: 'type_text', arguments: { ref: 3, text: '张三' } }, { id: 'c2', name: 'noop', arguments: {} }] }
      : { text: '不该再请求模型', toolCalls: [] };
  };
  const events = [];
  const noopTool = { name: 'noop', description: '', parameters: { type: 'object', properties: {} }, run: async () => { throw new Error('不该执行'); } };
  const r = await runToolLoop({
    messages: [], tools: [TYPE_TOOL, noopTool], callModel,
    gate: async () => terminal,
    approve: async () => { throw new Error('终局不弹审批卡'); },
    onEvent: (e) => events.push(e),
    maxSteps: 12,
    state: { navGuard: nav },
  });
  assert.equal(r.stopReason, 'returned');
  assert.equal(modelCalls.length, 1, '终局后不再请求模型');
  const toolRows = r.messages.filter((m) => m.role === 'tool');
  assert.equal(toolRows.length, 2);
  const five = JSON.parse(toolRows[0].content);
  assert.deepEqual(Object.keys(five), [...RETURN_SCHEMA_KEYS], '终局结论按五字段 JSON 落库');
  assert.equal(toolRows[0].isError, true);
  assert.equal(toolRows[1].content, '（本轮已停止，这个工具调用没有执行）', '同轮剩余调用由 end() 补「未执行」');
  const cancelled = events.find((e) => e.kind === 'tool_call_update' && e.id === 'c2');
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.result, '本轮已停止，未执行');
});

test('tool-loop §9C-3：执行前复核失败 {text,isError:true}——按 failed 落库且循环继续', async () => {
  const env = fakeChromeForRun({ kernel: { ok: false, error: 'ref-stale' } });
  const { bind, ctx } = setup();
  const modelCalls = [];
  const callModel = async (req) => {
    modelCalls.push(1);
    if (modelCalls.length === 1) return { text: '', toolCalls: [{ id: 'c1', name: 'type_text', arguments: { ref: 3, text: '张三' } }] };
    req.onText('改用其他方式完成');
    return { toolCalls: [] };
  };
  const events = [];
  const r = await withChrome(env, () => runToolLoop({
    messages: [], tools: [TYPE_TOOL], callModel,
    gate: async () => ({ action: 'run', target: bind }),
    onEvent: (e) => events.push(e),
    maxSteps: 4,
    state: ctx.state,
  }));
  assert.equal(r.stopReason, 'end');
  const toolRow = r.messages.find((m) => m.role === 'tool');
  assert.equal(toolRow.isError, true);
  assert.equal(toolRow.content, TYPE_TEXT_MESSAGES.refStale);
  const last = r.messages[r.messages.length - 1];
  assert.equal(last.role, 'assistant');
  assert.equal(last.content, '改用其他方式完成', '失败落库后循环照常继续');
});

test('tool-loop §9C-5：状态袋与调用级 target 贯穿——gate 拿到同一袋，run ctx 带上 state / target / decision', async () => {
  const bag = { navGuard: mkNav(), target: { tabId: 7 } };
  let seen = null;
  const probeTool = { name: 'probe', description: '', parameters: { type: 'object', properties: {} }, run: async (a, ctx) => { seen = ctx; return 'ok'; } };
  let modelCalls = 0;
  const r = await runToolLoop({
    messages: [], tools: [probeTool],
    callModel: async (req) => { modelCalls += 1; if (modelCalls === 1) return { text: '', toolCalls: [{ id: 'c1', name: 'probe', arguments: {} }] }; req.onText('好'); return { toolCalls: [] }; },
    gate: async ({ bag: got }) => {
      assert.equal(got, bag, 'gate 的 bag 就是调用方的状态袋');
      return { action: 'run', note: '放行' };
    },
    onEvent: () => {},
    maxSteps: 3,
    state: bag,
  });
  assert.equal(r.stopReason, 'end');
  assert.equal(seen.state, bag);
  assert.deepEqual(seen.target, { tabId: 7 }, 'bag.target 贯穿进 run ctx');
  assert.equal(seen.decision.action, 'run');
  assert.equal(seen.step, 0);
  assert.equal(seen.maxSteps, 3);
});

test('tool-loop §9C：敏感硬拒绝进真循环——工具不执行、审批不被问、事件流（展示面）零回显', async () => {
  const secret = '清空全部数据的机密文本';
  const verdict = judge({
    tool: TYPE_TOOL,
    args: { ref: 3, text: secret },
    page: { ok: true, url: TAB.url, signals: CLEAR_SIGNALS, target: { kind: 'element', ok: false, cues: [secret] }, sensitiveHit: true },
  });
  let modelCalls = 0;
  const events = [];
  const r = await runToolLoop({
    messages: [], tools: [TYPE_TOOL],
    callModel: async (req) => { modelCalls += 1; if (modelCalls === 1) return { text: '', toolCalls: [{ id: 'c1', name: 'type_text', arguments: { ref: 3, text: secret } }] }; req.onText('已交还'); return { toolCalls: [] }; },
    gate: async () => verdict,
    approve: async () => { throw new Error('硬拒绝不弹审批卡'); },
    onEvent: (e) => events.push(e),
    maxSteps: 4,
    state: {},
  });
  assert.equal(r.stopReason, 'end');
  const toolRow = r.messages.find((m) => m.role === 'tool');
  assert.equal(toolRow.content, TYPE_TEXT_MESSAGES.sensitive);
  const call = events.find((e) => e.kind === 'tool_call' && e.id === 'c1');
  assert.equal(call.title, 'type_text: 输入 #3', '步骤标题只有序号（字符数在 detail）');
  assert.ok(call.detail.includes('textLen'), 'display 走 buildDisplayArgs 单点');
  assert.ok(!JSON.stringify(events).includes(secret), '事件流零回显（display 掩码，模型协议面的原始 args 不进事件）');
});

// ---------- type_text 脱敏矩阵 ----------

test('buildDisplayArgs 单点：type_text 只出字符数掩码，__invalid 固定错误，其他工具原样透传', () => {
  assert.deepEqual(buildDisplayArgs({ name: 'type_text' }, { ref: 3, text: '机密内容', clear_first: false, submit: true }), { ref: 3, clear_first: false, submit: true, textLen: 4 });
  assert.deepEqual(buildDisplayArgs({ name: 'type_text' }, { ref: 'abc', text: 42 }), { ref: '?', clear_first: false, submit: false, textLen: 0 }, '非法形状兜底');
  assert.deepEqual(buildDisplayArgs({ name: 'type_text' }, { __invalid: '{"ref"' }), { __invalid: '参数不是合法 JSON' });
  assert.deepEqual(buildDisplayArgs({ name: 'open_tab' }, { __invalid: 'x' }), { __invalid: '参数不是合法 JSON' }, '__invalid 对所有工具固定');
  assert.deepEqual(buildDisplayArgs({ name: 'open_tab' }, { url: 'https://vela.test/' }), { url: 'https://vela.test/' });
  assert.deepEqual(buildDisplayArgs(undefined, { a: 1 }), { a: 1 }, '未知工具可选访问不抛');
});

test('审批卡与步骤行零回显：approvalText / approvalDetail / summarize 只见序号与字符数；probeError 三变体各有对应说明', async () => {
  const secret = '机密表单内容';
  assert.equal(TYPE_TOOL.approvalText({ ref: 3, text: secret }), '在页面输入框 #3 输入文本（6 字符）');
  assert.equal(TYPE_TOOL.summarize({ ref: 3, submit: true }), '输入 #3 并提交');
  assert.equal(TYPE_TOOL.summarize({ ref: 3 }), '输入 #3');
  const bind = mkBind();
  const d1 = await TYPE_TOOL.approvalDetail({ ref: 3, text: secret, clear_first: false, submit: true }, bind, {});
  assert.equal(d1.title, '在页面输入框 #3 输入文本（6 字符）');
  assert.equal(d1.detail, [
    '目标元素：<input「收件人」>',
    '输入内容：6 字符（内容不展示）',
    '不清空原有内容，在现有内容后追加',
    '输入后按回车提交',
  ].join('\n'));
  assert.ok(!d1.detail.includes(secret), '明细零回显');
  const d2 = await TYPE_TOOL.approvalDetail({ ref: 3, text: secret }, null, { probeError: 'refStale' });
  assert.ok(d2.detail.includes('ref 已过期：页面可能已重渲染或跳转'));
  const d3 = await TYPE_TOOL.approvalDetail({ ref: 3, text: secret }, null, { probeError: 'probeFailed' });
  assert.ok(d3.detail.includes('无法读取目标输入框信息'));
  const d4 = await TYPE_TOOL.approvalDetail({ ref: 3, text: secret }, null, {});
  assert.ok(d4.detail.includes('无法预览目标输入框'));
  for (const d of [d2, d3, d4]) {
    assert.ok(!d.detail.includes(secret), '探针失败变体也零回显');
    assert.ok(d.detail.includes('6 字符（内容不展示）'));
  }
  assert.equal(TYPE_TOOL.approvalEffect(), 'AI 会在这个输入框里代输入内容');
});

test('内核结构钉（typeByRef）：五参签名 + hardened 三段次序——写前复核 → 复核二段（敏感）→ 写入失败分类 → 双回执分岔', () => {
  assert.ok(KERNEL.startsWith('export function typeByRef(ref, text, clearFirst, submit, expect) {'), '五参签名（第 5 参 expect 是 r42 写前复核载荷）');
  assert.ok(KERNEL.includes("const hardened = expect != null && typeof expect === 'object';"));
  const marks = [...KERNEL.matchAll(/if \(hardened\) \{/g)].map((m) => m.index);
  assert.equal(marks.length, 3, '三段 hardened：①写前复核 ⑤复核二段 ⑥写入回执');
  // ①段：ref 全量唯一命中 + 身份成对校验
  assert.ok(KERNEL.includes("if (hits.length !== 1) return { ok: false, error: 'ref-stale' };"));
  assert.ok(KERNEL.includes('rec.token !== expect.token || rec.ref !== expect.ref'));
  // 旧路径（四参）缺 ref 的报错原文与 TYPE_TEXT_MESSAGES.refStale 逐字一致
  assert.ok(KERNEL.includes(`error: '${TYPE_TEXT_MESSAGES.refStale}'`), '旧路径报错原文与常量一致');
  const iLegacyMiss = KERNEL.indexOf(`error: '${TYPE_TEXT_MESSAGES.refStale}'`);
  assert.ok(iLegacyMiss > marks[0] && iLegacyMiss < marks[1], '旧路径缺 ref 报错在①段 else 分支');
  // ⑤段：复核二段——重新查询 + 对象同一 + 成对一致 + 完整敏感复核（含 email / tel）
  assert.ok(KERNEL.includes('hits2.length !== 1 || hits2[0] !== el'));
  assert.ok(KERNEL.includes('rec2.token !== rec.token || rec2.ref !== rec.ref'));
  const iSensitive = KERNEL.indexOf("return { ok: false, error: 'sensitive' };");
  assert.ok(iSensitive > marks[1] && iSensitive < marks[2], 'sensitive 分类码只在复核二段（旧路径不触发）');
  assert.ok(KERNEL.includes('isSensitiveInput(attrs2)'));
  assert.ok(KERNEL.includes("type2 === 'email'") && KERNEL.includes("type2 === 'tel'"));
  // 修复轮 2 B01：现值同样查敏——预置值本身像验证码 / 卡号的框，最终值表达式在 clear_first
  // 缺省清空时把预置值洗掉会漏判；现值与最终值任一命中即硬拒绝（值只进判定零回显）
  assert.ok(KERNEL.includes('const attrsNow = { ...attrs2, value: curValue };'), '现值复判用同一份 attrs 换值');
  assert.ok(KERNEL.includes("if (type2 !== 'password') {"), '现值复判跳过密码框（掩码口径不变）');
  // 修复轮 2 B06：写后回读实值——number / date / time 原生 setter 静默清空不抛，
  // 空写不进（写了变空 / 清了没清）按写失败收口，不派发事件
  assert.ok(KERNEL.includes("if (hardened && (next ? String(el.value || '') === '' : String(el.value || '') !== '')) wrote = false;"), '回读按空/非空比对（原生归一化差异不算失败），仅 hardened 路径');
  // ⑥段：写入失败立即早退（不再派发 input/change/Enter，半失败状态不当提交推给页面）+ 提交前基线 + 双回执分岔
  const iWrote = KERNEL.indexOf('if (hardened && !wrote) {');
  assert.ok(iWrote > marks[1] && iWrote < marks[2], 'write-failed 早退在复核二段之后、hardened 回执之前');
  const iEvents = KERNEL.indexOf("new Event('input'");
  assert.ok(iEvents > iWrote, 'B02③：input/change 派发在 write-failed 早退之后——失败路径零派发');
  const iBaseline = KERNEL.indexOf('const baseline = hardened');
  const iEnter = KERNEL.indexOf("key: 'Enter'");
  assert.ok(iBaseline > iEvents && iEnter > iBaseline, 'B11③：提交前基线在 input/change 之后、Enter 派发之前采');
  const iLegacyOk = KERNEL.lastIndexOf('ok: true');
  assert.ok(iLegacyOk > marks[2], '旧回执在 hardened 写入失败检查之后');
  const hardenedFace = KERNEL.slice(marks[2], iLegacyOk);
  assert.ok(hardenedFace.includes('baseline,') && KERNEL.includes('title: document.title'), 'hardened 回执带提交前基线');
  assert.ok(!hardenedFace.includes('url:'), 'hardened 回执无 URL（§3.6 零回显）');
  // 旧回执：ok:true 无条件（write 失败仍 ok）、带 note / url / submit——既有行为逐字节不变
  const legacyFace = KERNEL.slice(iLegacyOk);
  assert.ok(!legacyFace.includes('wrote'), '旧回执不看 wrote（write 失败仍 ok:true）');
  assert.ok(legacyFace.includes("...(view ? { note: view.note } : {})"));
  assert.ok(legacyFace.includes("url: location.href.split('#')[0]"));
  assert.ok(legacyFace.includes('submit: submit || undefined'));
  assert.ok(SOURCE.includes('expect 为空（桥 page_type / SW om:page-type 的'), '四参旧路径兼容契约写在文档注释里');
});

test('内核结构钉（pageFacts 探针）：omx 序号白名单、三种分类码、机器载荷字段、describe 的 value 不进 desc', () => {
  assert.ok(PROBE.includes("want.probe && typeof want.probe === 'object'"));
  assert.ok(PROBE.includes('/^omx-\\d+$/.test(pref)'), 'ref 只认 omx-数字');
  const iStale = PROBE.indexOf("error: 'ref-stale'");
  const iIdentity = PROBE.indexOf("error: 'identity-changed'");
  const iProbeFail = PROBE.indexOf("error: 'probe-failed'");
  assert.ok(iStale > 0 && iIdentity > iStale && iProbeFail > iIdentity, '三种分类码齐且按判定次序出现');
  assert.ok(PROBE.includes('sensitiveHit: sensitive'));
  assert.ok(PROBE.includes('elemToken: prec.token'));
  assert.ok(PROBE.includes('isSensitiveInput(attrs) === true || ptype === \'password\' || ptype === \'email\' || ptype === \'tel\''), '敏感 = 全规则 + password/email/tel 类型');
  assert.ok(PROBE.includes('value: ptype === \'password\' ? \'\' : pValue'), '密码框的值不出页面；非密码用本次写入后的最终值');
  assert.ok(PROBE.includes("(pClear ? '' : String(pel.value || '')) + pWrite"), 'B01：探针敏感判定按写入后的最终值——空验证码框写六位也算敏感');
  assert.ok(PROBE.includes("isSensitiveInput({ ...attrs, value: String(pel.value || '') })"), 'B01 修复轮 2：现值同样查敏——预置值像敏感值的框，最终值洗掉预置值也不能漏');
  assert.ok(PROBE.includes("clean(pel.getAttribute('aria-label'))"), 'aria-labelledby 解析为空回退 aria-label（与 sensitiveFieldView 同判）');
  assert.ok(PROBE.includes('describe 的 value 不进 desc'), '审批卡元素描述只看标签与文字线索');
  assert.ok(PROBE.includes('desc: d ?'));
});

test('内核结构钉（snapInteractive）：隔离世界身份账本——token 生成、(token, ref) 成对入账、tokens 表随结果带回', () => {
  assert.ok(SNAP.includes('const S = (globalThis.__omState ||= { elems: new WeakMap() });'));
  assert.ok(SNAP.includes('Date.now().toString(36)'), 'token 来自时间 + 随机');
  assert.ok(SNAP.includes('S.elems.set(el, { token, ref: `omx-${n}` })'), '成对入账（防互换属性）');
  assert.ok(SNAP.includes('tokens[`omx-${n}`] = token;'), 'token 表随快照结果带回（refIdentity 账本的数据源）');
  assert.ok(/items,\s*tokens,/.test(SNAP), '返回形状带 tokens');
  assert.ok(SNAP.includes('...(verifyOut ? { verifies: verifyOut } : {})'), 'B11①：待验证探针的核对结果随快照带回');
  // 修复轮 2 B04：overlay 验证从「只看遮罩计数」收紧为三条——遮罩清零 + 目标落点成立 +
  // 目标中心点不被遮罩盖住（换了个新弹层不再当通过）
  assert.ok(SNAP.includes('ok: nowMask === 0 && targetOk && !hitMask'), 'overlay 验证 = 遮罩清零 + 目标落点成立 + 中心点不被盖住');
  assert.ok(SNAP.includes("else if (!t) targetOk = true; // 目标已随弹层一起移除（× 关闭钮模式）"), '目标随弹层移除是合法通过态');
  assert.ok(SNAP.includes('let hiddenWith = true;'), '目标不可见时按祖先链判「藏在弹层后面」');
  assert.ok(SNAP.includes('p.closest(MASK_SEL)'), 'elementFromPoint 命中遮罩类元素即判盖住');
  assert.ok(SNAP.includes("out.target = { sel: parts.join(' > '), x: Math.round(cx), y: Math.round(cy) };"), '基线探针带点击目标短路径与视口中心点');
  // 修复轮 2 B03：submit 验证从「任一数字变了」收紧为 结构变化 + 内容增长 + 无错误页线索
  assert.ok(SNAP.includes('const struct = nowNodes !== b.nodes || bodySig() !== b.sig;'), '结构项 = 节点数或 body 子元素签名变化');
  assert.ok(SNAP.includes('const grew = nowChars > b.chars;'), '内容严格增长（没多出内容不算提交生效）');
  assert.ok(SNAP.includes('ok: struct && grew && !errClue'), '三条件同时成立才算提交生效');
  assert.ok(SNAP.includes('[role="alert"],[class*="error" i],[class*="alert" i]'), '错误页线索（可见的 alert/error）直接否决');
});
