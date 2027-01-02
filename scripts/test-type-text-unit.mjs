// 第四十二轮拟人操作四件套——type_text 身份复核与展示面脱敏单元（node:test，不开浏览器）。
// 分段（对应 TRD §6.7B 组名申报）：
//   type_text 身份与复核   执行端五重复核链、内核错误分类码换算、重试账本、闸门三路径贯穿、
//                          §9C 终局落库、manual_step_required 交还接线
//   type_text 脱敏矩阵     展示面单点（buildDisplayArgs / 审批卡 / 步骤行）零回显、红线卡换分类名、
//                          内核与探针的源码结构钉（四参旧路径逐字节行为、敏感复核二段、token 账本）
// 内核（injected.js）是页内自包含函数——结构用源码钉；R3-04 起动态类型变化回归用最小 DOM
// 桩在 Node 里真跑 typeByRef（withKernelDom），其余真实行为走浏览器车道。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BROWSER_TOOLS, buildDisplayArgs } from '../src/llm/browser-tools.js';
import { runToolLoop } from '../src/llm/tool-loop.js';
import { judge } from '../src/perm/runtime.js';
import { createNavGuard } from '../src/llm/nav-guard.js';
import { NAV_MESSAGES, RETURN_SCHEMA_KEYS, TYPE_TEXT_MESSAGES } from '../src/llm/nav-contracts.js';
import * as injected from '../src/content/injected.js';
import { formatPageTypeResult } from '../bridge/agents/page-type.js';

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

// R2-10：isError 文本 = 中文文案头 + 单行 K6 五字段块（VELA_NAV_ERROR code=… reason=…）——
// 逐行断言字段用（code/reason/deterministic/dispatchState 均为无空格 token）
const k6Field = (t, k) => {
  const line = String(t).split('\n').find((l) => l.startsWith('VELA_NAV_ERROR ')) || '';
  const m = line.match(new RegExp(`(?:^| )${k}=(\\S*)`));
  return m ? m[1] : null;
};

let tick = 0;
// r43 修复 B05 后：守卫带交付账本即契约任务（na 全程激活，引用必须经交付集解析）——本套件
// 钉的是 legacy 写入机械（noteSnapshot 直种账 / omxRef 复核 / 回执与账本键），统一剥掉交付
// 账本（na 世界由 verify-ref-contract-qa 与 test-nav-contracts-unit 的 B05 组盖）
const mkNav = () => {
  const nav = createNavGuard({ now: () => 1000 + tick++ });
  delete nav.delivery;
  return nav;
};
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
// type_text 执行链的假 chrome：tabs.get + executeScript（func 必须是 injected.typeByRef 才回包）
function fakeChromeForRun({ kernel = null, tabPresent = true, tabUrl = TAB.url } = {}) {
  const calls = [];
  return {
    calls,
    chrome: {
      tabs: {
        get: async (id) => {
          calls.push(['get', id]);
          if (!tabPresent) throw new Error(`No tab with id: ${id}`);
          return { id, url: tabUrl };
        },
        // R2-01：submit=true 执行端挂候选观察护栏（guardNewTabs 需要事件面）——本套件不测
        // tabs 事件链（verify-nav-ledger-qa R2-01d 盖），给哑监听让护栏挂上即可
        onCreated: { addListener: () => {}, removeListener: () => {} },
        onUpdated: { addListener: () => {}, removeListener: () => {} },
      },
      scripting: {
        executeScript: async (o) => {
          calls.push(['inject', o]);
          if (o.func !== injected.typeByRef) throw new Error('unexpected inject fn');
          if (kernel === 'throw') throw new Error('Frame with ID 0 is removed.');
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

test('type_text 执行链：复核 1 绑定缺失——探针失败分类给固定文案 + K6 身份块（R2-10），chrome 一次都不碰', async () => {
  const env = fakeChromeForRun({});
  const r1 = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, { state: {}, decision: { action: 'ask', probeError: 'refStale' } }));
  assert.equal(r1.isError, true);
  assert.ok(r1.text.startsWith(TYPE_TEXT_MESSAGES.refStale), 'refStale 文案头仍在；实际：' + r1.text.slice(0, 120));
  assert.equal(k6Field(r1.text, 'code'), 'stale_ref', 'R2-10：K6 code=stale_ref');
  assert.equal(k6Field(r1.text, 'reason'), 'doc-changed', '探针判过期 → doc-changed');
  assert.equal(k6Field(r1.text, 'deterministic'), 'true');
  assert.equal(k6Field(r1.text, 'dispatchState'), 'not-dispatched');
  const r2 = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, { state: {}, decision: { action: 'ask', probeError: 'probeFailed' } }));
  assert.equal(r2.isError, true);
  assert.ok(r2.text.startsWith(TYPE_TEXT_MESSAGES.probeFailed), 'probeFailed 文案头仍在');
  assert.equal(k6Field(r2.text, 'reason'), 'probe-failed', 'R2-10：探针失败给 probe-failed');
  const r3 = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, { state: {}, decision: {} }));
  assert.equal(r3.isError, true);
  assert.ok(r3.text.startsWith(TYPE_TEXT_MESSAGES.probeFailed));
  assert.equal(k6Field(r3.text, 'reason'), 'probe-failed');
  assert.equal(env.calls.length, 0, '绑定缺失在复核 1 就拒绝，不碰 chrome');
});

test('type_text 执行链：复核 2 标签页没了——identityChanged + K6 tab-gone（R2-10），不注入；复核 3 代次 / 文档漂移 → doc-changed、元素标识漂移 → elem-replaced，不注入', async () => {
  // tabs.get 失败
  let env = fakeChromeForRun({ kernel: { ok: true, typedLen: 2 }, tabPresent: false });
  const { nav, ctx } = setup();
  let r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, ctx));
  assert.equal(r.isError, true);
  assert.ok(r.text.startsWith(TYPE_TEXT_MESSAGES.identityChanged), 'identityChanged 文案头仍在');
  assert.equal(k6Field(r.text, 'code'), 'stale_ref', 'R2-10：K6 code=stale_ref');
  assert.equal(k6Field(r.text, 'reason'), 'tab-gone', '标签页不存在 → tab-gone');
  assert.equal(k6Field(r.text, 'dispatchState'), 'not-dispatched');
  assert.equal(injectCalls(env.calls).length, 0, '标签页没了不注入');

  // 代次漂移：同一 tab 再快照一次 → gen +1 ≠ bind.gen
  env = fakeChromeForRun({ kernel: { ok: true, typedLen: 2 } });
  const s2 = setup();
  s2.nav.noteSnapshot({ tabId: 7, docId: 'doc-A', refIdentity: new Map([['omx-3', 'tok-1']]) });
  r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, s2.ctx));
  assert.equal(r.isError, true);
  assert.ok(r.text.startsWith(TYPE_TEXT_MESSAGES.refStale), 'refStale 文案头仍在');
  assert.equal(k6Field(r.text, 'reason'), 'doc-changed', 'R2-10：代次漂移 → doc-changed');
  assert.equal(injectCalls(env.calls).length, 0);

  // 文档漂移：快照 docId 换了
  env = fakeChromeForRun({});
  const s3 = setup();
  s3.nav.noteSnapshot({ tabId: 7, docId: 'doc-B', refIdentity: new Map([['omx-3', 'tok-1']]) });
  r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, s3.ctx));
  assert.equal(r.isError, true);
  assert.ok(r.text.startsWith(TYPE_TEXT_MESSAGES.refStale));
  assert.equal(k6Field(r.text, 'reason'), 'doc-changed', 'R2-10：文档漂移 → doc-changed');

  // 元素标识漂移：同一代次下 bind 里的 token 与快照映射对不上（元素被同 ref 换新）
  env = fakeChromeForRun({});
  const s4 = setup();
  const badBind = { ...s4.bind, elemToken: 'tok-OTHER' };
  r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, { state: s4.ctx.state, decision: { action: 'run', target: badBind } }));
  assert.equal(r.isError, true);
  assert.ok(r.text.startsWith(TYPE_TEXT_MESSAGES.refStale));
  assert.equal(k6Field(r.text, 'reason'), 'elem-replaced', 'R2-10：元素被替换 → elem-replaced');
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
  // r43 R2-05 拆分：LLM 引擎路径载荷带双开关 true,true（身份复核 + 敏感硬拒都显式开）
  assert.deepEqual(inj[1].args, ['omx-3', '张三的收货备注', true, true, { token: 'tok-1', ref: 'omx-3' }, true, true], '写入载荷：归一 ref / 原文 / 清空 / 回车 / expect / identityStrict / sensitiveHardReject');
  assert.equal(nav.lastObserved.get(7) && nav.lastObserved.get(7).url, TAB.url, '成功后最近观察回写（{url, ts} 形态）');
  const pend = nav.pendingFor(7);
  assert.equal(pend.length, 1, 'submit=true 登记「提交待验证」');
  assert.equal(pend[0].kind, 'submit');
  assert.deepEqual(pend[0].baseline, { submitWord: '张三的收货备注', title: '结算', chars: 40, nodes: 120 }, '提交前基线来自内核回执（r43 D2②：扩提交词文本字段，供候选内容证据比对）');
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

test('type_text 执行链：内核错误分类码换算（R2-10：isError 文本 = 文案头 + K6 块）——sensitive 不记重试账本（不算失败动作），其余三类记一次失败', async () => {
  for (const [code, want, wantReason, counted] of [
    ['ref-stale', TYPE_TEXT_MESSAGES.refStale, 'ref-unknown', true],
    ['identity-changed', TYPE_TEXT_MESSAGES.identityChanged, 'elem-replaced', true],
    ['sensitive', TYPE_TEXT_MESSAGES.sensitive, 'sensitive-input', false],
    ['write-failed', TYPE_TEXT_MESSAGES.writeFailed, '', true], // 保留原码：K6 块 code/reason 留空（页内未给分类）
  ]) {
    const env = fakeChromeForRun({ kernel: { ok: false, error: code } });
    const { nav, ctx } = setup();
    const r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, ctx));
    assert.equal(r.isError, true, code);
    assert.ok(r.text.startsWith(want), `${code}：文案头仍在；实际：${r.text.slice(0, 80)}`);
    assert.equal(k6Field(r.text, 'reason'), wantReason, `${code}：K6 reason`);
    assert.equal(k6Field(r.text, 'deterministic'), 'true', `${code}：执行前已知拒绝 → deterministic=true`);
    assert.equal(k6Field(r.text, 'dispatchState'), 'not-dispatched', `${code}：未注入 → not-dispatched`);
    const key = nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
    if (counted) assert.equal(nav.attempts.get(key).count, 1, `${code} 记一次失败`);
    else assert.equal(nav.attempts.get(key), undefined, 'sensitive 不进重试账本');
  }
  // r43 B12 反例（PRD P0-4）：注入本身抛错（注入超时 / 撞文档销毁窗口）= 结果未知——写入
  // 可能已生效。不得声明「本次输入未执行」（修复前在这里返回 identityChanged）、不计普通
  // 失败次数（修复前 count=1）；实例进独立未知态 dispatched-unknown（修复前 pending_settle），
  // 回执带 K6 五字段块（deterministic:false / dispatchState:dispatch-unknown）
  const env = fakeChromeForRun({ kernel: 'throw' });
  const { nav, ctx } = setup();
  const r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, ctx));
  assert.equal(r.isError, true);
  assert.ok(!r.text.includes('本次输入未执行'), `未知结果不得声明未执行；实际：${r.text}`);
  assert.ok(r.text.includes('VELA_NAV_ERROR'), '回执带 K6 五字段块');
  assert.ok(r.text.includes('deterministic=false') && r.text.includes('dispatchState=dispatch-unknown'), '未知结果五字段：deterministic:false / dispatch-unknown');
  const key = nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
  assert.equal(nav.attempts.get(key), undefined, '未知结果不计普通失败次数（修复前 count=1）');
  const inst = [...nav.actions.values()].find((e) => e.kind === 'type');
  assert.ok(inst, 'type 实例已入账');
  assert.equal(inst.status, 'dispatched-unknown', '实例进独立未知态（修复前 pending_settle）');
});

test('type_text 执行链（R2-11 回执统一分类）：空回执 / 未知标志与成功并存 / 未知错误分类一律按未知结果收口；内核已知文案拒绝仍判确定性失败', async () => {
  // ① 空回执（注入返回 null）：按未知结果收口——不判普通失败、不记账、实例进未知态
  let env = fakeChromeForRun({});
  let s = setup();
  let r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, s.ctx));
  assert.equal(r.isError, true);
  assert.ok(String(r.text).includes(TYPE_TEXT_MESSAGES.uncertain), `空回执带不确定文案；实际：${String(r.text).slice(0, 120)}`);
  assert.equal(k6Field(r.text, 'deterministic'), 'false', '空回执不判确定性');
  assert.equal(k6Field(r.text, 'dispatchState'), 'dispatch-unknown');
  let k = s.nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
  assert.equal(s.nav.attempts.get(k), undefined, '空回执不计普通失败次数（修复前按 writeFailed 普通失败）');
  let inst = [...s.nav.actions.values()].find((e) => e.kind === 'type');
  assert.equal(inst && inst.status, 'dispatched-unknown', '空回执实例进未知态（修复前 pending_settle）');

  // ② ok:true 与 dispatch-unknown 并存：不给成功回执（评审复现第二反例——修复前 settled-success
  // 且解除 hold，允许后续自动重发）；成功要求明确成功回执且无未知标志
  env = fakeChromeForRun({ kernel: { ok: true, typedLen: 5, dispatchState: 'dispatch-unknown' } });
  s = setup();
  r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, s.ctx));
  assert.equal(r.isError, true);
  assert.ok(String(r.text).includes(TYPE_TEXT_MESSAGES.uncertain), '成功字段与未知标志并存 → 未知收口');
  assert.equal(k6Field(r.text, 'deterministic'), 'false');
  assert.equal(k6Field(r.text, 'dispatchState'), 'dispatch-unknown');
  k = s.nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
  assert.equal(s.nav.attempts.get(k), undefined, '未知并存不记成功清键也不记失败');
  assert.equal(s.nav.pendingFor(7).length, 0, '未知并存不登记提交待验证');
  inst = [...s.nav.actions.values()].find((e) => e.kind === 'type');
  assert.equal(inst && inst.status, 'dispatched-unknown');

  // ③ 未知错误分类：ok:false 但错误不在已知拒绝集合——不判确定性失败（可信边界）
  env = fakeChromeForRun({ kernel: { ok: false, error: 'kernel-junk-unknown' } });
  s = setup();
  r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, s.ctx));
  assert.equal(r.isError, true);
  assert.equal(k6Field(r.text, 'deterministic'), 'false', '未知分类不判确定性失败（修复前按 writeFailed 普通失败）');
  assert.equal(k6Field(r.text, 'dispatchState'), 'dispatch-unknown');
  k = s.nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
  assert.equal(s.nav.attempts.get(k), undefined, '未知分类不计普通失败次数');

  // ④ 防过度降格：内核两条已知文案拒绝仍判确定性失败（hold 解除、按普通失败记账）——
  // 词表收窄不许把真拒绝吞进未知面。S02 三组口径：ref 过期是身份失效（K6 走 ref-unknown
  // 兜底，重新快照可解）；目标不是文本输入框是参数错误（编号本身没失效，保留原码出口
  // code/reason 空缺，不再误导模型往「编号失效」方向重读页面）
  {
    const txt = 'ref 已过期（页面可能已重渲染或已跳转），请重新 snapshot_interactive';
    env = fakeChromeForRun({ kernel: { ok: false, error: txt } });
    s = setup();
    r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, s.ctx));
    assert.equal(r.isError, true, txt.slice(0, 12));
    assert.equal(k6Field(r.text, 'deterministic'), 'true', '已知文案拒绝是确定性失败');
    assert.equal(k6Field(r.text, 'dispatchState'), 'not-dispatched');
    assert.equal(k6Field(r.text, 'code'), 'stale_ref');
    assert.equal(k6Field(r.text, 'reason'), 'ref-unknown', '身份失效文案换算保守 ref-unknown 兜底');
    k = s.nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
    assert.equal(s.nav.attempts.get(k) && s.nav.attempts.get(k).count, 1, '已知文案拒绝记一次失败');
  }
  {
    const txt = '该元素不是文本输入框（page_type 只支持 input 与 textarea）';
    env = fakeChromeForRun({ kernel: { ok: false, error: txt } });
    s = setup();
    r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, s.ctx));
    assert.equal(r.isError, true, txt.slice(0, 12));
    assert.equal(k6Field(r.text, 'deterministic'), 'true', '已知文案拒绝是确定性失败（S02 不降格未知面）');
    assert.equal(k6Field(r.text, 'dispatchState'), 'not-dispatched');
    assert.equal(k6Field(r.text, 'code'), '', 'S02 参数错误走保留原码出口（不再冒充 stale_ref）');
    assert.equal(k6Field(r.text, 'reason'), '', 'S02 参数错误不再误导 ref-unknown');
    k = s.nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
    assert.equal(s.nav.attempts.get(k) && s.nav.attempts.get(k).count, 1, '参数错误拒绝照旧记一次失败');
  }
});

test('type_text 执行链（R3-07 ①缺 ok）：已知拒绝码但缺 ok:false——形状不可信按未知收口，不判确定性失败', async () => {
  // 点击 / SW 路径本来要求 ok===false 才判确定性；type 路径此前只看错误串命中词表（r.ok !== true
  // && isKnownPageRefusal）——缺 ok:false 的回执也判确定性失败：hold 解除 + 记一次普通失败 +
  // 实例 pending_settle，两端分类出现差异。统一后按未知结果收口
  const env = fakeChromeForRun({ kernel: { error: 'identity-changed' } });
  const s = setup();
  const r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, s.ctx));
  assert.equal(r.isError, true, '缺 ok:false 的回执按未知收口（修复前判确定性 identityChanged 失败）');
  assert.ok(!String(r.text).includes('本次输入未执行'), '未知收口不声明未执行；实际：' + String(r.text).slice(0, 120));
  assert.equal(k6Field(r.text, 'deterministic'), 'false', '形状不可信不判确定性（修复前 true）');
  assert.equal(k6Field(r.text, 'dispatchState'), 'dispatch-unknown');
  const k = s.nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
  assert.equal(s.nav.attempts.get(k), undefined, '不计普通失败次数（修复前 count=1）');
  const inst = [...s.nav.actions.values()].find((e) => e.kind === 'type');
  assert.equal(inst && inst.status, 'dispatched-unknown', '实例进未知态（修复前 pending_settle）');
});

test('type_text 执行链（R3-07 ②uncertain 单标志）：与成功并存——不给成功回执，按未知收口', async () => {
  const env = fakeChromeForRun({ kernel: { ok: true, typedLen: 5, uncertain: true } });
  const s = setup();
  const r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, s.ctx));
  assert.equal(r.isError, true, 'uncertain 单标志 → 未知收口（修复前按成功回执「已输入 5 个字符」）');
  assert.ok(String(r.text).includes(TYPE_TEXT_MESSAGES.uncertain), '带不确定文案；实际：' + String(r.text).slice(0, 120));
  assert.equal(k6Field(r.text, 'deterministic'), 'false');
  assert.equal(k6Field(r.text, 'dispatchState'), 'dispatch-unknown');
  const k = s.nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
  assert.equal(s.nav.attempts.get(k), undefined, '不记成功清键也不记失败');
  assert.equal(s.nav.pendingFor(7).length, 0, '不登记提交待验证');
  const inst = [...s.nav.actions.values()].find((e) => e.kind === 'type');
  assert.equal(inst && inst.status, 'dispatched-unknown', '实例进未知态（修复前 settled-success）');
});

test('type_text 执行链（R3-07 ③矛盾字段）：成功回执携带 error——不给成功面，按未知收口', async () => {
  const env = fakeChromeForRun({ kernel: { ok: true, typedLen: 5, error: 'identity-changed' } });
  const s = setup();
  const r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, s.ctx));
  assert.equal(r.isError, true, '成功带 error → 未知收口（修复前按成功回执）');
  assert.ok(String(r.text).includes(TYPE_TEXT_MESSAGES.uncertain), '带不确定文案；实际：' + String(r.text).slice(0, 120));
  const inst = [...s.nav.actions.values()].find((e) => e.kind === 'type');
  assert.equal(inst && inst.status, 'dispatched-unknown', '实例进未知态（修复前 settled-success）');
});

test('type_text 执行链（R3-07 ④敏感实例收场）：sensitive 硬拒回执文本口径不变，实例显式 cancelled', async () => {
  // 明确 ok:false 的已知拒绝仍是确定性失败（deterministic=true / not-dispatched、不进重试账本）；
  // 实例此前滞留 dispatched 占未决额度（Codex 复现表第三行）——显式转 cancelled
  const env = fakeChromeForRun({ kernel: { ok: false, error: 'sensitive' } });
  const s = setup();
  const r = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, s.ctx));
  assert.equal(r.isError, true);
  assert.ok(String(r.text).startsWith(TYPE_TEXT_MESSAGES.sensitive), '敏感硬拒文案不变；实际：' + String(r.text).slice(0, 80));
  assert.equal(k6Field(r.text, 'deterministic'), 'true', '明确 ok:false 的已知拒绝仍是确定性失败');
  assert.equal(k6Field(r.text, 'dispatchState'), 'not-dispatched');
  const k = s.nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
  assert.equal(s.nav.attempts.get(k), undefined, 'sensitive 不进重试账本（既有口径）');
  const inst = [...s.nav.actions.values()].find((e) => e.kind === 'type');
  assert.equal(inst && inst.status, 'cancelled', '敏感硬拒实例显式 cancelled（修复前滞留 dispatched）');
});

test('type_text 执行链：同动作原样重试 ≤1——两次失败后第三次在重试预检就被拦，返回五字段 JSON', async () => {
  const env = fakeChromeForRun({ kernel: { ok: false, error: 'write-failed' } });
  const { nav, ctx } = setup();
  await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, ctx));
  await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, ctx));
  // r43 A（D1 任务终态分离 / 验收 1j「不提前进入重试超限终态」）：实例背书的失败在关联
  // 窗口内各入可恢复实例（pending_settle），任务级终局不在此刻触发——重试纪律改由第三次
  // 原样重试的预检 enforce（下方断言：非 terminal 拒绝 + 零注入），用户可见的「重试 ≤1」不变。
  // R2-04：窗口开着时拒绝不再带终局五字段 JSON（旧世界把可冲销的账打成 returned 不可逆），
  // 改为「拒绝继续分发但保留可恢复状态」的非 terminal 阻断；窗口收敛后的终判由 settleAsync /
  // checkRetry 到期口径驱动（钉在 test-nav-guard-unit R2-04 组）
  assert.equal(nav.state, 'normal', '窗口内第二次失败不提前终局（1j）');
  const key = nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
  const insts = [...nav.actions.values()].filter((e) => e.retryKey === key);
  assert.ok(insts.length >= 2 && insts.every((e) => e.status === 'pending_settle'), '两次失败各入可恢复实例（D1①）');
  const env3 = fakeChromeForRun({ kernel: { ok: false, error: 'write-failed' } });
  const third = await withChrome(env3, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, ctx));
  assert.equal(third.isError, true);
  assert.equal(third.text, NAV_MESSAGES.retryWindowOpen, 'R2-04：窗口开着拒绝分发但不终局（旧世界五字段 JSON terminal）');
  assert.equal(nav.state, 'normal', '拒绝后任务状态保持可恢复');
  assert.equal(injectCalls(env3.calls).length, 0, '重试预检在注入前拦下');
});

test('type_text 执行链（修复轮 4 ② B10 + r43 B12）：submit=true 的确定失败记录点统一 `submit ${key}`——无 plain 残留；注入异常 = 结果未知按 K6 未知块收口，两种身份都不记失败', async () => {
  // 写入注入抛错（B12）：结果未知——不声明「本次输入未执行」、plain / submit 两种身份都不计
  // 失败次数（修复前 submit 身份记 count=1），实例进 dispatched-unknown；hold 记录保持
  let env = fakeChromeForRun({ kernel: 'throw' });
  const s1 = setup();
  const args = { ref: 3, text: '张三', submit: true };
  const r1 = await withChrome(env, () => TYPE_TOOL.run({ ...args }, s1.ctx));
  assert.equal(r1.isError, true);
  assert.ok(!r1.text.includes('本次输入未执行') && r1.text.includes('dispatchState=dispatch-unknown'), '未知结果按 K6 未知块回执（修复前 identityChanged 在这里）');
  const plain1 = s1.nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
  assert.equal(s1.nav.attempts.get(plain1), undefined, 'plain 键无残留');
  assert.equal(s1.nav.attempts.get(`submit ${plain1}`), undefined, '未知结果不计普通失败次数（修复前 submit 身份 count=1）');
  const inst1 = [...s1.nav.actions.values()].find((e) => e.kind === 'type');
  assert.equal(inst1 && inst1.status, 'dispatched-unknown', '实例进独立未知态（修复前 pending_settle）');

  // 内核 ok:false（write-failed）：同样记 submit 身份（R2-10：文本带保留原码 K6 块）
  env = fakeChromeForRun({ kernel: { ok: false, error: 'write-failed' } });
  const s2 = setup();
  const r2 = await withChrome(env, () => TYPE_TOOL.run({ ...args }, s2.ctx));
  assert.equal(r2.isError, true);
  assert.ok(r2.text.startsWith(TYPE_TEXT_MESSAGES.writeFailed));
  assert.equal(k6Field(r2.text, 'code'), '', '保留原码出口：code 空缺');
  assert.equal(k6Field(r2.text, 'reason'), '');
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
  // r43 A（申报 :225-247 反转）：快照验证按 actionId 回填（实例账本语义）——登记时挂的
  // type 实例经 noteSnapshot → noteArrival → recordAttempt 一次结算成功
  const pendActionId = s3.nav.pendingFor(7)[0].actionId;
  assert.equal(typeof pendActionId, 'string', '待验证带 actionId（实例账本）');
  s3.nav.noteSnapshot({ tabId: 7, docId: 'doc-A', refIdentity: new Map([['omx-3', 'tok-1']]), verify: [{ actionId: pendActionId, key: sk3, kind: 'submit', ok: true, evidence: 'https://vela.test/after' }] });
  assert.ok(!s3.nav.openFailures.has(sk3), '结算收口 submit 身份（连带先前失败；实例结算 + 键级收口同点）');
  assert.equal(s3.nav.settle('end').terminal, 'completed', '提交结算后收尾不交还');
});

test('type_text 执行链（修复轮 4 ② B10 + R2-10）：submit=false 失败仍记 plain 键（语义不回归），sensitive 两种身份都不记', async () => {
  // 非提交写失败：plain 键（既有语义），submit 身份不被触碰
  let env = fakeChromeForRun({ kernel: { ok: false, error: 'write-failed' } });
  const s1 = setup();
  const r1 = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三' }, s1.ctx));
  assert.equal(r1.isError, true);
  assert.ok(r1.text.startsWith(TYPE_TEXT_MESSAGES.writeFailed), 'R2-10：文案头 + 保留原码块');
  const plain1 = s1.nav.typeTextKey({ desc: '<input「收件人」>', text: '张三' });
  assert.equal(s1.nav.attempts.get(plain1).count, 1, '非提交失败记 plain 键');
  assert.equal(s1.nav.attempts.get(`submit ${plain1}`), undefined, '非提交不碰 submit 身份');

  // 敏感拒绝：submit=true 也不进账本（硬拒绝零回显语义不变，不算失败动作）
  env = fakeChromeForRun({ kernel: { ok: false, error: 'sensitive' } });
  const s2 = setup();
  const r2 = await withChrome(env, () => TYPE_TOOL.run({ ref: 3, text: '张三', submit: true }, s2.ctx));
  assert.equal(r2.isError, true);
  assert.ok(r2.text.startsWith(TYPE_TEXT_MESSAGES.sensitive), '敏感文案头不变（R2-10：后接 K6 块）');
  assert.equal(k6Field(r2.text, 'code'), 'blocked_by_policy');
  assert.equal(k6Field(r2.text, 'reason'), 'sensitive-input');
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
  assert.ok(toolRow.content.startsWith(TYPE_TEXT_MESSAGES.refStale), 'R2-10：文案头仍在，后面接 K6 块');
  assert.equal(k6Field(toolRow.content, 'code'), 'stale_ref');
  assert.equal(k6Field(toolRow.content, 'reason'), 'ref-unknown');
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
  assert.ok(toolRow.content.startsWith(TYPE_TEXT_MESSAGES.sensitive), '敏感文案本体不变（recovery 交还用户，文案冻结）');
  assert.equal(
    toolRow.content,
    `${TYPE_TEXT_MESSAGES.sensitive}\nVELA_NAV_ERROR code=blocked_by_policy reason=sensitive-input message=${TYPE_TEXT_MESSAGES.sensitive} deterministic=true dispatchState=not-dispatched`,
    'D6：LLM 结果文本化——拒绝文案后接 K6 五字段错误块行（键序冻结）',
  );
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

test('内核结构钉（typeByRef）：七参签名 + hardened 三段次序——写前复核 → 复核二段（敏感分流）→ 写入失败分类 → 双回执分岔', () => {
  // r43 R2-05（方案 A 拆分，仿 clickByRef 五参）：硬化需显式 identityStrict；sensitiveHardReject
  // 独立布尔——桥路径 false（审批后可写，敏感转脱敏注记）/ LLM 路径 true（维持硬拒）
  assert.ok(KERNEL.startsWith('export function typeByRef(ref, text, clearFirst, submit, expect, identityStrict, sensitiveHardReject) {'), '七参签名（expect 载荷 + 双开关）');
  assert.ok(KERNEL.includes("const hardened = expect != null && typeof expect === 'object' && identityStrict === true;"), '硬化需显式 identityStrict（仿 clickByRef；expect 无开关回退旧路径）');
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
  // R3-04 演进：sensitive 分类码的入集点从一处变三处（meta / 复核二段 / 回读段）——
  // 首个在 meta 区（focus 之前收口），复核二段仍有自己的（旧路径不触发不变）
  const iSensitive = KERNEL.indexOf("return { ok: false, error: 'sensitive' };");
  assert.ok(iSensitive > marks[0] && iSensitive < marks[1], 'sensitive 首个入集点在 meta 区（⑤段之前、focus 前收口）');
  assert.ok(KERNEL.indexOf("return { ok: false, error: 'sensitive' };", iSensitive + 10) > marks[1] && KERNEL.indexOf("return { ok: false, error: 'sensitive' };", iSensitive + 10) < marks[2], '复核二段与回读段的入集点在⑤段之后');
  // r43 R3-04：敏感信号单调累积——meta（focus 前）命中即刻入集，实际回读值入集；后续阶段
  // 只能置位不能清除。三处入集点：meta（⑤段之前、focus 之前收口）、复核二段、回读段
  assert.ok(SOURCE.includes('敏感信号单调累积'), 'R3-04 并集契约写在文档注释里');
  const iMetaHit = KERNEL.indexOf('if (metaHit && hardened) {'); // r43 R4-04：meta 判敏统一为 view（全规则）或裸 password/email/tel 类型
  const iFocus = KERNEL.indexOf('el.focus()');
  assert.ok(iMetaHit > marks[0] && iMetaHit < marks[1] && iMetaHit < iFocus, 'meta 命中入集在⑤段之前、focus 之前');
  assert.ok(KERNEL.includes("if (sensitiveHardReject === true) return { ok: false, error: 'sensitive' }; // 回执形状与复核二段硬拒一致（R2-05 钉死）"), 'meta 硬拒回执形状与复核二段一致');
  assert.ok(KERNEL.includes("sensNote = (view && view.note) || '这是敏感输入框';"), 'meta 桥路径命中记注记不拒写');
  assert.ok(KERNEL.includes("metaType === 'password' || metaType === 'email' || metaType === 'tel'"), 'r43 R4-04：meta 判敏与预检/复核二段统一（全规则 + 裸 password/email/tel）');
  const iBack = KERNEL.indexOf("isSensitiveInput({ ...attrs2, type: backType, value: backValue })");
  const iWrote0 = KERNEL.indexOf(')) wrote = false;');
  assert.ok(iBack > iWrote0 && iBack < KERNEL.indexOf("if (hardened && !wrote) {"), '回读值入集在写后回读之后、write-failed 早退之前');
  assert.ok(!KERNEL.includes('sensNote = \'\'') || KERNEL.indexOf("let sensNote = '';") < KERNEL.indexOf('if (metaHit && hardened) {'), 'sensNote 只在声明处初始化（单调：无清除路径）');
  assert.ok(KERNEL.includes('isSensitiveInput(attrs2)'));
  assert.ok(KERNEL.includes("type2 === 'email'") && KERNEL.includes("type2 === 'tel'"));
  // 修复轮 2 B01：现值同样查敏——预置值本身像验证码 / 卡号的框，最终值表达式在 clear_first
  // 缺省清空时把预置值洗掉会漏判；现值与最终值任一命中即硬拒绝（值只进判定零回显）
  assert.ok(KERNEL.includes('const attrsNow = { ...attrs2, value: curValue };'), '现值复判用同一份 attrs 换值');
  assert.ok(KERNEL.includes("if (type2 !== 'password') {"), '现值复判跳过密码框（掩码口径不变）');
  // r43 R2-05（方案 A 拆分）：敏感处置按 sensitiveHardReject 分流——true 硬拒；false 不拒写、
  // sensNote 脱敏注记随硬化回执带回（桥侧据此全地址只留 origin）。判定口径本身不变
  assert.ok(KERNEL.includes('if (sensitiveHardReject === true) return { ok: false, error: \'sensitive\' };'), '敏感硬拒收在显式开关后（桥路径 false 不再拒写）');
  assert.ok(KERNEL.includes("sensNote = '这是敏感输入框';"), '非硬拒路径敏感信号转脱敏注记');
  assert.ok(KERNEL.includes('...(sensNote ? { note: sensNote } : {})'), '硬化回执带脱敏注记（零原文零 URL 不变）');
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
  assert.ok(SOURCE.includes('expect 为空（旧四参调用）保持既有行为逐字节不变'), '四参旧路径兼容契约写在文档注释里');
});

// ---------- R3-04：敏感信号单调累积（动态类型变化回归，TRD §3.5 D8） ----------
// 内核是 executeScript 注入的页内自包含函数；这里立一个只给 typeByRef 用的最小 DOM 桩在
// Node 里真跑它（document / Event / KeyboardEvent / HTMLInputElement 空原型——value 描述符
// 不存在 → setter 走直赋，正好落进测试元素的自定义 value 存取器）。结构仍用上面的源码钉，
// 动态类型变化这类行为回归用本桩

// 最小输入框元素：属性面 + 动态 type（focus 处理器可在回调里翻转型别）+ 可选的写值变换
//（模拟页面 setter 归一化——写进去和读回来的内容可以不一样）
const mkFieldEl = ({ type = 'text', value = '', attrs = {}, onFocus = null, transform = null } = {}) => {
  let stored = value;
  const el = {
    tagName: 'INPUT',
    isConnected: true,
    labels: [],
    maxLength: -1,
    _type: type,
    getAttribute: (n) => (attrs[n] != null ? String(attrs[n]) : null),
    focus() { if (onFocus) onFocus(el); },
    get type() { return el._type; },
    set type(v) { el._type = v; },
  };
  Object.defineProperty(el, 'value', {
    get: () => stored,
    set: (v) => { stored = transform ? transform(String(v == null ? '' : v)) : String(v == null ? '' : v); },
  });
  return el;
};

// DOM 桩：替换全局 document / Event / KeyboardEvent，跑完恢复。dispatchEvent 记账进 events
const withKernelDom = (el, fn) => {
  const g = globalThis;
  const saved = { d: g.document, E: g.Event, K: g.KeyboardEvent, H: g.HTMLInputElement, HT: g.HTMLTextAreaElement };
  const events = [];
  g.HTMLInputElement = g.HTMLInputElement || class {};
  g.HTMLTextAreaElement = g.HTMLTextAreaElement || class {};
  g.Event = class { constructor(t) { this.type = t; } };
  g.KeyboardEvent = class { constructor(t, o) { this.type = t; this.key = o && o.key; } };
  g.document = {
    title: '搜索页',
    body: { innerText: '正文', children: [] },
    querySelectorAll: (sel) => (sel === '*' ? [] : el ? [el] : []),
    getElementById: () => null,
  };
  el.dispatchEvent = (e) => { events.push(String(e && e.type)); return true; };
  try {
    return { events, out: fn() };
  } finally {
    g.document = saved.d; g.Event = saved.E; g.KeyboardEvent = saved.K;
    g.HTMLInputElement = saved.H; g.HTMLTextAreaElement = saved.HT;
  }
};

// 把元素注册进内核的成对身份账本（token/ref 与 expect 载荷一致）
const registerEl = (el) => {
  globalThis.__omState = { elems: new WeakMap() };
  globalThis.__omState.elems.set(el, { token: 'tok-1', ref: 'omx-3' });
};

// D8①（评审复现场景，桥路径）：快照时是普通框、执行那一刻已变 password、focus 处理器又把
// 它翻回 text。focus 前的敏感命中必须计入并集且不被后续阶段清除——桥回执带注记（page_type
// 的结果格式化据此把全部地址出口只留 origin；注记丢失时 submit 跳转地址原样回显写入值）
test('内核（R3-04 D8①桥路径）：执行时变 password、focus 后翻回 text——focus 前命中不清除，注记随回执带回', () => {
  const el = mkFieldEl({
    attrs: { name: 'note', placeholder: '备注' },
    onFocus: (e) => { e._type = 'text'; }, // focus 处理器把 password 翻回 text
  });
  el._type = 'password'; // 快照后、执行前：普通框已换成密码框
  registerEl(el);
  const { events, out } = withKernelDom(el, () =>
    injected.typeByRef('omx-3', '普通备注', true, false, { token: 'tok-1', ref: 'omx-3' }, true, false));
  assert.equal(out.ok, true, '桥路径（sensitiveHardReject=false）审批后照写入');
  assert.equal(out.note, '这是敏感输入框', 'focus 前的敏感命中不清除：注记随回执带回（实际：' + JSON.stringify(out.note) + '）');
  assert.ok(events.includes('input') && events.includes('change'), '写入照常派发');
});

// D8②（同场景 LLM 路径）：sensitiveHardReject=true 维持硬拒——focus 前命中在 focus 与写入
// 之前就收口，不碰不写不派发
test('内核（R3-04 D8②LLM 路径）：执行时变 password、focus 后翻回 text——硬拒在 focus 之前收口', () => {
  const el = mkFieldEl({
    attrs: { name: 'note', placeholder: '备注' },
    onFocus: (e) => { e._type = 'text'; },
  });
  el._type = 'password';
  registerEl(el);
  const { events, out } = withKernelDom(el, () =>
    injected.typeByRef('omx-3', '普通备注', true, false, { token: 'tok-1', ref: 'omx-3' }, true, true));
  assert.equal(out.ok, false, 'LLM 路径维持硬拒（实际：' + JSON.stringify(out) + '）');
  assert.equal(out.error, 'sensitive', '敏感分类码');
  assert.deepEqual(events, [], '硬拒在任何派发之前（focus 前收口，零事件）');
  assert.equal(el.value, '', '值未写入');
});

// D8③（回读值并入集）：页面 setter 归一化把写入值变形成卡号形态——12 位写入（形态规则
// 13-19 位才算卡号，写入时不算敏感），存值补一位后回读 13 位命中。回读命中按同一开关分流
test('内核（R3-04 D8③回读值）：页面归一化把写入值变成卡号形态——回读命中按同一开关分流', () => {
  const mk = () => mkFieldEl({
    attrs: { name: 'loyalty', placeholder: '会员号' },
    transform: (v) => `${v}0`, // 页面 setter 存值时补一位（归一化变形）
  });
  // 桥路径：写入照常收场，注记带回
  const el1 = mk();
  registerEl(el1);
  const bridge = withKernelDom(el1, () =>
    injected.typeByRef('omx-3', '411111111111', true, false, { token: 'tok-1', ref: 'omx-3' }, true, false));
  assert.equal(bridge.out.ok, true, '桥路径写入照常收场');
  assert.equal(bridge.out.note, '这是敏感输入框', '回读命中：注记随回执带回（实际：' + JSON.stringify(bridge.out.note) + '）');
  assert.ok(bridge.events.includes('input'), '桥路径事件照常派发');
  // LLM 路径：硬拒，不再派发任何事件（值已落框、页面未被告知——与 write-failed 同一姿势）
  const el2 = mk();
  registerEl(el2);
  const llm = withKernelDom(el2, () =>
    injected.typeByRef('omx-3', '411111111111', true, false, { token: 'tok-1', ref: 'omx-3' }, true, true));
  assert.equal(llm.out.ok, false, 'LLM 路径按敏感硬拒（实际：' + JSON.stringify(llm.out) + '）');
  assert.equal(llm.out.error, 'sensitive', '敏感分类码');
  assert.deepEqual(llm.events, [], '回读命中不再派发事件');
});

// ---------- r43 R4-04：focus 前后判据统一——email / tel 纳入单调累积 ----------
// 评审 R4-04 复现：meta（focus 前）普通框、do 执行前变 email / tel、focus 处理器翻回 text。
// focus 前只按 sensitiveFieldView（= isSensitiveInput 全规则）判，裸 email / tel 类型不在全
// 规则里 → 漏判：桥侧无注记，submit 跳转地址（?q=<写入值>）原样回显；LLM 侧不硬拒。
// password 行为 R3-04 D8①② 已闭合，这里把同一形状参数化成三种类型钉死统一判据，并串接
// 真实 formatPageTypeResult 断言地址出口只留 origin（桥侧保留审批后写入，LLM 保留硬拒）。
const R4_TYPE_FILL = '哨兵写入值';
for (const t of ['password', 'email', 'tel']) {
  test(`内核（r43 R4-04 桥路径·${t}）：执行时变 ${t}、focus 后翻回 text——注记带回且真实格式化结果不回显写入值`, () => {
    const el = mkFieldEl({
      attrs: { name: 'note', placeholder: '备注' },
      onFocus: (e) => { e._type = 'text'; }, // focus 处理器把动态类型翻回 text
    });
    el._type = t; // 快照后、执行前：普通框已换成动态类型
    registerEl(el);
    const { events, out } = withKernelDom(el, () =>
      injected.typeByRef('omx-3', R4_TYPE_FILL, true, false, { token: 'tok-1', ref: 'omx-3' }, true, false));
    assert.equal(out.ok, true, '桥路径（sensitiveHardReject=false）审批后照写入');
    assert.equal(out.note, '这是敏感输入框', `focus 前 ${t} 命中不清除：注记随回执带回（实际：` + JSON.stringify(out.note) + '）');
    assert.ok(events.includes('input') && events.includes('change'), '写入照常派发');
    // 串接真实结果格式化：submit 表单 GET 跳转把写入值带进查询串，敏感收口必须只留 origin
    const text = formatPageTypeResult({
      ok: true, note: out.note, typedLen: R4_TYPE_FILL.length, submit: true,
      navChanged: true, navTo: `https://a.test/?q=${R4_TYPE_FILL}`, url: `https://a.test/?q=${R4_TYPE_FILL}`,
    });
    assert.ok(!text.includes(R4_TYPE_FILL), '真实格式化结果零回显写入值（地址出口只留 origin）');
  });
  test(`内核（r43 R4-04 LLM 路径·${t}）：执行时变 ${t}、focus 后翻回 text——硬拒在 focus 之前收口`, () => {
    const el = mkFieldEl({
      attrs: { name: 'note', placeholder: '备注' },
      onFocus: (e) => { e._type = 'text'; },
    });
    el._type = t;
    registerEl(el);
    const { events, out } = withKernelDom(el, () =>
      injected.typeByRef('omx-3', R4_TYPE_FILL, true, false, { token: 'tok-1', ref: 'omx-3' }, true, true));
    assert.equal(out.ok, false, `LLM 路径对 ${t} 维持硬拒（实际：` + JSON.stringify(out) + '）');
    assert.equal(out.error, 'sensitive', '敏感分类码');
    assert.deepEqual(events, [], '硬拒在任何派发之前（focus 前收口，零事件）');
    assert.equal(el.value, '', '值未写入');
  });
}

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

// ---------- R3-03：观察护栏生命周期（finishAwait 正常完成 + 监听器零残留） ----------

test('R3-03：allow 观察护栏 finishAwait 正常完成——Promise 落定空串且两个 tabs 监听器全部摘除', async () => {
  const ns = await import('../src/llm/browser-tools.js');
  const { guardNewTabs } = ns;
  assert.equal(typeof guardNewTabs, 'function', '观察护栏可单测（命名导出存在；修复前未导出）');
  const created = [];
  const updated = [];
  const nav = mkNav();
  // 哑事件面：护栏挂 / 摘监听器都记账，断言归零
  const env = {
    chrome: {
      tabs: {
        onCreated: {
          addListener: (f) => created.push(f),
          removeListener: (f) => { const i = created.indexOf(f); if (i >= 0) created.splice(i, 1); },
        },
        onUpdated: {
          addListener: (f) => updated.push(f),
          removeListener: (f) => { const i = updated.indexOf(f); if (i >= 0) updated.splice(i, 1); },
        },
      },
    },
  };
  await withChrome(env, async () => {
    const guard = guardNewTabs(7, 'allow', '', TAB.url, { nav, submitWord: '下一步' });
    assert.ok(guard, 'allow + 候选管线在场 → 观察护栏挂着');
    // 修复前：finishAwait 词法作用域里没有 finish 绑定 → return finish() 抛 ReferenceError
    //（被生产调用端的 .catch(() => '') 吞掉），监听器长期残留
    const out = await guard.finishAwait();
    assert.equal(out, '', '正常完成返回空串（allow 只观察）');
    assert.equal(created.length, 0, 'onCreated 监听器零残留');
    assert.equal(updated.length, 0, 'onUpdated 监听器零残留');
  });
});
