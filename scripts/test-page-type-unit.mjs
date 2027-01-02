// agent 页面输入原语（r41）桥·扩展两侧单元测试（node:test，不开浏览器）：
//   src/agent/protocol.js      helloCaps 带 pageTypeV1（加法协商，拼写与桥共用一份）
//   bridge/agents/page-type.js 常量钉值（op / 超时 / 完整工具名 / server 名副本）/
//                              handler 全路径（假依赖）/ typeDetail 敏感零回显 /
//                              formatPageTypeResult 各分支 / omxRefOf 复用（单向 import）
//   接线结构钉                 claude.js canUseTool 四个完整名 / client.js page.type 分支 /
//                              SW om:page-type 处理端（typeByRef 参数注入 / type-failed /
//                              活动标签核对 / 新标签护栏）/ injected.js 只认输入框与零原文回执
// 先例：test-page-act-unit.mjs（同形镜像，r41 的断言面与其对齐）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  helloCaps, PAGE_TYPE_CAP,
} from '../src/agent/protocol.js';
import {
  PAGE_TYPE_SERVER_NAME, PAGE_TYPE_CAP as BRIDGE_TYPE_CAP, PAGE_TYPE_TOOL_NAME, PAGE_TYPE_TOOL_FULL_NAME,
  PAGE_TYPE_OP, PAGE_TYPE_META_TIMEOUT_MS, PAGE_TYPE_DO_TIMEOUT_MS, PAGE_TYPE_EXEC_BUDGET_MS,
  PAGE_TYPE_UNSUPPORTED_TEXT, PAGE_TYPE_DENIED_TEXT, PAGE_TYPE_UNCERTAIN_TEXT, PAGE_TYPE_META_TIMEOUT_TEXT,
  typeDetail, formatPageTypeResult, pageTypeHandler, createPageTypeTools,
} from '../bridge/agents/page-type.js';
import { PAGE_ACT_SERVER_NAME, PAGE_ACT_SERVER_VERSION, PAGE_CLICK_TOOL_FULL_NAME, PAGE_SNAPSHOT_TOOL_FULL_NAME } from '../bridge/agents/page-act.js';
import { createDeliverySlot, createHoldStore } from '../bridge/agents/contracts.js';
import { PAGE_SERVER_NAME, parseCaps } from '../bridge/agents/page-tool.js';
import { redactToolInput, preToolUseHook, claudeAdapter, setQueryForTests } from '../bridge/agents/claude.js';
import { createTurnState, applyEvent, turnStateToMeta } from '../src/agent/render.js';
import * as injected from '../src/content/injected.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(`${root}${p}`, 'utf8');
const resultText = (r) => (r?.content?.[0]?.text ?? '');

// ---- caps 协商（加法字段，两侧共用一份拼写）----

test('helloCaps：pageTypeV1 加法协商（既有三个 cap 不动，新增字段）', () => {
  // r43 C：refContractV1 再加一项（K4 交付契约能力位）
  assert.deepEqual(helloCaps(), { pageReadV1: true, pageShotV1: true, pageActV1: true, pageTypeV1: true, refContractV1: true });
  assert.equal(PAGE_TYPE_CAP, 'pageTypeV1');
  assert.equal(PAGE_TYPE_CAP, BRIDGE_TYPE_CAP, '扩展与桥的 type cap 拼写一致');
});

test('parseCaps：type 位进桥侧归一（缺位按不支持，既有位不回退）', () => {
  // r43 C：parseCaps 增 refContract 位
  assert.deepEqual(parseCaps({ pageReadV1: true, pageShotV1: true, pageActV1: true, pageTypeV1: true }),
    { pageRead: true, shot: true, act: true, type: true, refContract: false });
  assert.deepEqual(parseCaps({ pageActV1: true }), { pageRead: false, shot: false, act: true, type: false, refContract: false }, 'r40 扩展无 type 位');
  assert.deepEqual(parseCaps({ pageTypeV1: 'yes' }), { pageRead: false, shot: false, act: false, type: false, refContract: false }, '只认 === true');
});

// ---- 桥侧常量钉值 ----

test('桥侧常量钉值：op / 超时 / 完整工具名 / server 名副本与版本', () => {
  assert.equal(PAGE_TYPE_OP, 'page.type');
  assert.equal(PAGE_TYPE_META_TIMEOUT_MS, 12000, 'meta 沿快照 12s');
  assert.equal(PAGE_TYPE_DO_TIMEOUT_MS, 36000, 'do 36s（PRD 钉值，与 click 同）');
  assert.equal(PAGE_TYPE_EXEC_BUDGET_MS, 8000, '写入预算镜像值 8s（实际执行在 SW 侧同值常量）');
  assert.equal(PAGE_TYPE_SERVER_NAME, 'vela-page');
  assert.equal(PAGE_TYPE_SERVER_NAME, PAGE_ACT_SERVER_NAME, 'page-type 副本与 page-act 的 server 名一致（防 import 环的同值副本）');
  assert.equal(PAGE_TYPE_SERVER_NAME, PAGE_SERVER_NAME, '与 page-tool 组装的 server 名一致');
  assert.equal(PAGE_TYPE_TOOL_NAME, 'page_type');
  assert.equal(PAGE_TYPE_TOOL_FULL_NAME, 'mcp__vela-page__page_type');
  assert.equal(PAGE_ACT_SERVER_VERSION, '1.3.0', 'server 版本 1.3.0（r43 确定性控制层）');
});

test('page-type.js 单向依赖：import page-act 复用 omxRefOf / originOnlyAddress，不回头引 page-tool / page-act 不引 page-type', () => {
  const pt = read('bridge/agents/page-type.js');
  // r43 B 包：同一条 import 带上 PAGE_ACT_GRANT_STALE_TEXT（票据失效文案）；r43 R2-12 再带
  // originOnlyAddress（地址脱敏共用函数，两条动作链单点）——单向性不变，结构钉逐字更新
  assert.ok(pt.includes("import { omxRefOf, PAGE_ACT_SERVER_NAME, PAGE_ACT_GRANT_STALE_TEXT, originOnlyAddress } from './page-act.js'"), '单向 import page-act');
  assert.ok(!pt.includes("from './page-tool.js'"), 'page-type 不 import page-tool（防环）');
  const pa = read('bridge/agents/page-act.js');
  assert.ok(!pa.includes("from './page-type.js'"), 'page-act 不回头 import page-type（防环）');
  assert.ok(pa.includes('export function originOnlyAddress'), '地址脱敏共用函数住 page-act（依赖方向的下游侧）');
});

// ---- handler 全路径（假依赖，与 test-page-act-unit.mjs 的 makeDeps 同形）----

function makeDeps({
  // r43 C：默认 caps 带 refContract（新桥+新扩展是测试世界的默认态）；缺位场景由各测试显式传入
  caps = { pageRead: true, type: true, refContract: true },
  meta = { url: 'https://vela.test/form', title: '表单页', tabId: 42, element: null },
  metaErr = null, doErr = null, outcome = 'allow',
  do: doResult = { url: 'https://vela.test/form', before: 'https://vela.test/form', typedLen: 5, note: '', submit: undefined, wait: null, uncertain: undefined, navChanged: false, newTabs: { closed: [], extra: 0 } },
} = {}) {
  const calls = { asked: 0, askReq: null, [PAGE_TYPE_OP]: [] };
  const deps = {
    caps,
    // r43 B06：身份关联依赖默认在位（同 test-page-act-unit 的默认世界：新桥+新扩展全要素）
    naTaskId: 'b-test',
    deliveryCtx: () => 'tu-1',
    deliverySwGen: () => 'sw-gen-1',
    requestExt: async (op, params, timeoutMs, failText) => {
      calls[op]?.push({ params, timeoutMs, failText });
      if (params?.mode === 'meta') {
        if (metaErr) throw metaErr;
        return meta;
      }
      if (doErr) throw doErr;
      return doResult;
    },
    // r43 B 包 grant 分路：page_type 确认走 onPermissionWithGrant + consumeGrant（执行授权通道）。
    // 假依赖同形更新（申报表未列此行，记偏差表）；字符串 onPermission 缺位时 handler fail-closed 拒答
    onPermissionWithGrant: async (req, ids) => {
      calls.asked += 1;
      calls.askReq = req;
      calls.grantIds = ids;
      return outcome === 'allow' ? { ok: true, grantTicket: 'g-test' } : { ok: false, outcome };
    },
    consumeGrant: (ticket, expected) => {
      calls.consume = (calls.consume || 0) + 1;
      calls.consumeExpected = expected;
      return true;
    },
  };
  return { deps, calls };
}

test('输入 handler：caps 缺失自报升级提示，不问确认不发请求', async () => {
  const { deps, calls } = makeDeps({ caps: { pageRead: true, act: true } });
  const r = await pageTypeHandler(deps, { ref: '#1', text: 'hello' });
  assert.ok(r.isError && resultText(r) === PAGE_TYPE_UNSUPPORTED_TEXT);
  assert.equal(calls.asked, 0, '不弹确认');
  assert.ok(!calls[PAGE_TYPE_OP]?.length, '零反向请求');
});

test('输入 handler：ref 不成形 / text 非非空字符串都直接报错，不问确认不发请求', async () => {
  for (const input of [
    { ref: 'abc', text: 'hello' },
    { ref: '', text: 'hello' },
    { text: 'hello' },
    { ref: '#1' },
    { ref: '#1', text: '' },
    { ref: '#1', text: 42 },
    { ref: '#1', text: null },
  ]) {
    const { deps, calls } = makeDeps();
    const r = await pageTypeHandler(deps, input);
    assert.ok(r.isError, JSON.stringify(input));
    if (!('text' in input) || typeof input.text !== 'string' || input.text.length === 0) {
      assert.ok(resultText(r).includes('text 要是要写入的文字'), `${JSON.stringify(input)} → ${resultText(r)}`);
    } else {
      assert.ok(resultText(r).includes('page_snapshot_interactive 返回的序号'), `${JSON.stringify(input)} → ${resultText(r)}`);
    }
    assert.equal(calls.asked, 0, `${JSON.stringify(input)}：不弹确认`);
    assert.ok(!calls[PAGE_TYPE_OP]?.length, `${JSON.stringify(input)}：零反向请求`);
  }
});

test('输入 handler：meta（带 ref 反查）→ 恰一次确认（卡带元素与明文）→ do 钉 tabId，结果上屏', async () => {
  const { deps, calls } = makeDeps({
    meta: {
      url: 'https://vela.test/form', title: '表单页', tabId: 42,
      element: { tag: 'input', role: 'searchbox', text: '', aria: '站内搜索', value: '', href: '', link: null, disabled: false },
    },
  });
  const r = await pageTypeHandler(deps, { ref: '#3', text: '你好', wait_text: '结果', wait_ms: 5000 });
  assert.ok(!r.isError);
  assert.equal(calls.asked, 1, '恰一次确认');
  assert.equal(calls.askReq?.title, PAGE_TYPE_TOOL_NAME);
  assert.ok(calls.askReq?.detail.includes('向页面输入框写入 omx-3'), calls.askReq?.detail);
  assert.ok(calls.askReq?.detail.includes('目标元素：<input role=searchbox>「站内搜索」'), calls.askReq?.detail);
  // r43 修复轮 B14（TRD §3.5 冻结口径）：写入预览一律只给字符数，普通框也不回显原文
  //（旧断言「将写入：「你好」」冻结的是泄漏行为，申报清单第 1 条）
  assert.ok(calls.askReq?.detail.includes(`将写入 ${'你好'.length} 个字符（内容不展示）`), calls.askReq?.detail);
  assert.ok(!calls.askReq?.detail.includes('你好'), '审批卡不回显写入原文（B14）');
  assert.deepEqual(calls.grantIds, { actionRef: 'omx-3', tabId: 42 }, '授权带归一后的 ref 与 meta 的 tabId');
  assert.equal(calls.consume, 1, '票据核销恰一次');
  assert.deepEqual(calls.consumeExpected, { actionRef: 'omx-3', tabId: 42 }, '核销比对同一身份');
  assert.equal(calls[PAGE_TYPE_OP].length, 2, 'meta + do 两步');
  assert.deepEqual(calls[PAGE_TYPE_OP][0].params, {
    mode: 'meta', ref: 'omx-3',
    na: { taskId: 'b-test', toolUseId: 'tu-1', swGen: 'sw-gen-1' },
  }, 'ref 归一后进 meta（默认世界新桥+新扩展：na 全要素随行）');
  assert.equal(calls[PAGE_TYPE_OP][0].timeoutMs, 12000, 'meta 用 12s 反向超时');
  assert.equal(calls[PAGE_TYPE_OP][0].failText, PAGE_TYPE_META_TIMEOUT_TEXT, 'meta 带 page_type 专用超时文案（r41 复审采纳；requestExt 默认文案不动）');
  const doCall = calls[PAGE_TYPE_OP][1];
  assert.equal(doCall.params.mode, 'do');
  assert.equal(doCall.params.ref, 'omx-3');
  assert.equal(doCall.params.tabId, 42, 'do 钉 meta 的 tabId');
  assert.equal(doCall.params.text, '你好');
  assert.equal(doCall.params.clearFirst, true, '缺省覆盖式写入');
  assert.equal(doCall.params.submit, false);
  assert.equal(doCall.params.waitText, '结果');
  assert.equal(doCall.params.waitMs, 5000);
  assert.equal(doCall.timeoutMs, 36000, 'do 用 36s 反向超时');
  assert.equal(doCall.failText, PAGE_TYPE_UNCERTAIN_TEXT, 'do 带不确定措辞（桥侧超时 / 断开时写没写上不知道）');
  // 回执的 typedLen 是权威（假 do 回 5）——模型自己发的「你好」2 字符只是写入请求
  assert.ok(resultText(r).includes('已写入 5 个字符到 <input role=searchbox>「站内搜索」'), resultText(r));
  assert.ok(resultText(r).includes('（页面：https://vela.test/form）'), resultText(r));
});

test('输入 handler：敏感输入框零回显——审批卡只给字符数，detail 与结果文本都不含原文', async () => {
  const SECRET = 'S3cret-Vela-值';
  const { deps, calls } = makeDeps({
    meta: {
      url: 'https://vela.test/pay', title: '登录页', tabId: 42,
      element: { tag: 'input', role: '', text: '', aria: '', value: '（已隐藏）', note: '这是敏感输入框', href: '', link: null, disabled: false },
    },
    do: { url: 'https://vela.test/pay', before: 'https://vela.test/pay', typedLen: SECRET.length, note: '这是敏感输入框', submit: undefined, wait: null, navChanged: false, newTabs: { closed: [], extra: 0 } },
  });
  const r = await pageTypeHandler(deps, { ref: '#5', text: SECRET });
  assert.ok(!r.isError);
  const detail = calls.askReq?.detail || '';
  assert.ok(detail.includes(`将写入 ${SECRET.length} 个字符（内容不展示）`), detail);
  assert.ok(detail.includes('目标元素：<input>（这是敏感输入框）'), detail);
  assert.ok(!detail.includes(SECRET), '审批卡 detail 不含原文');
  assert.ok(!detail.includes('「'), '敏感卡不引用任何引号文本（textarea 的 text=已有内容，r41 复审第 2 条）');
  const out = resultText(r);
  assert.ok(out.includes(`已写入 ${SECRET.length} 个字符到 <input>（这是敏感输入框）`), out);
  assert.ok(!out.includes(SECRET), '结果文本不含原文');
  assert.ok(!out.includes('「'), '结果目标不带引号文本');
});

test('输入 handler：clear_first=false 追加 / submit=true 提交的透传与卡上说明', async () => {
  const a = makeDeps();
  await pageTypeHandler(a.deps, { ref: '#1', text: '更多', clear_first: false });
  assert.equal(a.calls[PAGE_TYPE_OP][1].params.clearFirst, false);
  assert.ok(a.calls.askReq?.detail.includes('保留输入框已有内容，追加写入'), a.calls.askReq?.detail);
  const b = makeDeps();
  await pageTypeHandler(b.deps, { ref: '#1', text: '查询', submit: true });
  assert.equal(b.calls[PAGE_TYPE_OP][1].params.submit, true);
  assert.ok(b.calls.askReq?.detail.includes('写入后将按 Enter 提交'), b.calls.askReq?.detail);
});

test('输入 handler：拒绝返回明确中文错误且不 do，仍然恰一次确认', async () => {
  const { deps, calls } = makeDeps({ outcome: 'deny' });
  const r = await pageTypeHandler(deps, { ref: '#1', text: 'hello' });
  // r43 B11：拒绝文案 = 原文案 + K6 块（manual-confirm / deterministic / not-dispatched）
  const denyText = resultText(r);
  assert.ok(r.isError && denyText.startsWith(PAGE_TYPE_DENIED_TEXT), '原拒绝文案原样保留在前');
  assert.ok(denyText.includes('VELA_NAV_ERROR code= reason=manual-confirm'), denyText);
  assert.ok(denyText.includes('deterministic=true dispatchState=not-dispatched'), denyText);
  assert.equal(calls[PAGE_TYPE_OP].length, 1, '只有 meta 无 do');
  assert.equal(calls.asked, 1);
});

test('输入 handler：meta 失败 → 页面输入失败：前缀；结构化明确回执（deterministic）→ 输入执行失败：前缀+K6 错误块；已发未观察 → 不确定措辞', async () => {
  // r43 D6 七层映射反转（TRD §3.4，与 page_click 同款）：仅 e.deterministic === true 判
  // 「扩展结构化明确回执」——旧接线按 e?.code 存在与否分流已废除（注入超时携带旧码不得
  // 误判成明确失败，也不降格 stale_ref）
  const metaErr = Object.assign(new Error('页面不允许扩展访问：https://vela.test/pay'), { code: 'restricted-page' });
  const a = await pageTypeHandler(makeDeps({ metaErr }).deps, { ref: '#1', text: 'x' });
  assert.ok(a.isError && resultText(a).startsWith('页面输入失败：'), resultText(a));
  const stale = Object.assign(new Error('ref 已过期（页面可能已重渲染或已跳转），请重新 snapshot_interactive'), {
    code: 'type-failed', navCode: 'stale_ref', reason: 'ref-unknown', deterministic: true, dispatchState: 'not-dispatched',
  });
  const b = await pageTypeHandler(makeDeps({ doErr: stale }).deps, { ref: '#1', text: 'x' });
  assert.ok(b.isError && resultText(b).startsWith('输入执行失败：'), resultText(b));
  assert.ok(resultText(b).includes('ref 已过期'));
  assert.ok(resultText(b).includes('VELA_NAV_ERROR code=stale_ref reason=ref-unknown'), resultText(b));
  assert.ok(resultText(b).includes('deterministic=true dispatchState=not-dispatched'), resultText(b));
  // 旧码在但不确定（注入超时 / SW 侧未走 navError 的错误）：本体转述 + K6 未知块（r43 R2-12
  // 反转：此前裸文本无块），不冒充明确失败
  const timedOut = Object.assign(new Error(PAGE_TYPE_UNCERTAIN_TEXT), { code: 'exec-timeout' });
  const c2 = await pageTypeHandler(makeDeps({ doErr: timedOut }).deps, { ref: '#1', text: 'x' });
  assert.ok(resultText(c2).startsWith(PAGE_TYPE_UNCERTAIN_TEXT), '带旧码但无 deterministic → 本体转述（e?.code 分流已废除）');
  assert.ok(resultText(c2).includes('VELA_NAV_ERROR code= reason= message=') && resultText(c2).includes('deterministic=false dispatchState=dispatch-unknown'), 'R2-12：带 K6 未知块');
  const c = await pageTypeHandler(makeDeps({ doErr: new Error(PAGE_TYPE_UNCERTAIN_TEXT) }).deps, { ref: '#1', text: 'x' });
  assert.ok(resultText(c).startsWith(PAGE_TYPE_UNCERTAIN_TEXT) && resultText(c).includes('VELA_NAV_ERROR'), '无 code → 本体转述 + 未知块（不写「输入执行失败」）');
  assert.ok(PAGE_TYPE_UNCERTAIN_TEXT.includes('不要假定输入已发生或提交已发生'), '不确定措辞带叮嘱');
});

// ---- B07③ 桥链 na 携带代次：meta 与 do 的 params.na 带桥侧当前代次（快照回执绑定） ----

test('B07 输入 handler：refContract 生效时 meta 与 do 的 na 都携带 swGen（deliverySwGen 桥侧当前代次）', async () => {
  const base = makeDeps();
  const { calls } = base;
  const deps = Object.assign(base.deps, {
    naTaskId: 'b-test',
    deliveryCtx: () => 'tu-sw1',
    deliveryRecord: { record: () => {}, take: () => null },
    deliverySwGen: () => 'sw-gen-1',
  });
  const r = await pageTypeHandler(deps, { ref: '#1', text: 'hello' });
  assert.ok(!r.isError, resultText(r));
  const ops = calls[PAGE_TYPE_OP];
  assert.ok(ops.some((c) => c.params?.mode === 'meta') && ops.some((c) => c.params?.mode !== 'meta'), 'meta 与 do 各至少一次');
  for (const c of ops) {
    assert.deepEqual(c.params?.na, { taskId: 'b-test', toolUseId: 'tu-sw1', swGen: 'sw-gen-1' }, `na 三元组（${c.params?.mode || 'do'}）`);
  }
});

// ---- B06 身份严格：缺任一身份要素 → 结构化拒绝（cap-missing），零请求零审批 ----

test('B06 输入 handler：缺任一身份要素（refContract 能力位 / taskId / toolUseId 关联 / swGen 代次）→ 结构化拒绝，不发生输入', async () => {
  const cases = [
    ['refContract 能力位缺失', (d) => { d.caps = { pageRead: true, type: true }; }],
    ['taskId 缺失', (d) => { delete d.naTaskId; }],
    ['toolUseId 关联缺失', (d) => { d.deliveryCtx = () => ''; }],
    ['swGen 代次缺失', (d) => { d.deliverySwGen = () => ''; }],
  ];
  for (const [label, mutate] of cases) {
    const base = makeDeps();
    const { calls } = base;
    mutate(base.deps);
    const r = await pageTypeHandler(base.deps, { ref: '#1', text: 'hello' });
    assert.ok(r.isError, `${label}：拒绝`);
    assert.ok(resultText(r).includes('cap-missing'), `${label}：拒绝码写进文案（${resultText(r)}）`);
    assert.equal(calls[PAGE_TYPE_OP].length, 0, `${label}：零输入反向请求（先拒绝后 meta）`);
    assert.equal(calls.asked, 0, `${label}：不弹审批`);
  }
});

test('输入 handler：not-editable（页面报非输入框）走明确失败前缀，错误原文透传', async () => {
  // SW 侧 typeByRef 明确失败经 navError 到达（S02：参数错误组走保留原码出口——
  // pageRefusalK6 不给 navCode/reason，code/reason 槽空缺；deterministic + not-dispatched 不变）
  const notEditable = Object.assign(new Error('该元素不是文本输入框（page_type 只支持 input 与 textarea）'), {
    code: 'type-failed', deterministic: true, dispatchState: 'not-dispatched',
  });
  const r = await pageTypeHandler(makeDeps({ doErr: notEditable }).deps, { ref: '#2', text: 'x' });
  assert.ok(r.isError && resultText(r).includes('page_type 只支持 input 与 textarea'), resultText(r));
  assert.ok(resultText(r).includes('VELA_NAV_ERROR code= reason='), resultText(r));
  assert.ok(!resultText(r).includes('ref-unknown'), 'S02 参数错误不再误导编号失效归因');
});

// ---- 格式化纯函数（给模型看的文本形态）----

test('formatPageTypeResult：普通写入 / 等待信号 / 导航失效 / 新标签拦截 / 不确定分支', () => {
  const base = { before: 'https://vela.test/f', ref: 'omx-2' };
  const el = { tag: 'input', role: '', text: '', aria: '搜索', value: '', href: '', link: null, disabled: false };
  const plain = formatPageTypeResult({ ...base, url: 'https://vela.test/f', typedLen: 4, note: '', element: el, newTabs: { closed: [], extra: 0 } });
  assert.ok(plain.includes('已写入 4 个字符到 <input>「搜索」'), plain);
  assert.ok(plain.includes('（页面：https://vela.test/f）'), plain);
  const wOk = formatPageTypeResult({ ...base, url: 'https://vela.test/f', typedLen: 4, note: '', element: el, wait: { ok: true, ms: 300 }, newTabs: { closed: [], extra: 0 } });
  assert.ok(wOk.includes('；等待信号已满足'), wOk);
  assert.ok(!wOk.includes('（页面：'), '有等待信号时不再注明页面地址');
  const wTo = formatPageTypeResult({ ...base, url: 'https://vela.test/f', typedLen: 4, note: '', element: el, wait: { ok: false, ms: 8000, timeout: true }, newTabs: { closed: [], extra: 0 } });
  assert.ok(wTo.includes('；等待信号超时（目标内容可能没加载出来）'), wTo);
  const nav = formatPageTypeResult({ ...base, url: 'https://vela.test/search?q=x', typedLen: 4, note: '', element: el, submit: true, navChanged: true, navTo: 'https://vela.test/search?q=x', newTabs: { closed: [], extra: 0 } });
  assert.ok(nav.includes('；已派发 Enter 提交'), nav);
  assert.ok(nav.includes('本次输入把当前页导航到了 https://vela.test/search?q=x'), nav);
  assert.ok(nav.includes('旧快照序号已失效') && nav.includes('重新 page_snapshot_interactive'), nav);
  const tabs = formatPageTypeResult({ ...base, url: 'https://vela.test/f', typedLen: 4, note: '', element: el, newTabs: { closed: ['https://vela.test/pop'], extra: 2 } });
  assert.ok(tabs.includes('已拦截并关闭新标签页：https://vela.test/pop'), tabs);
  assert.ok(tabs.includes('另有 2 个新标签页多开超上限，已直接关闭'), tabs);
  const unc = formatPageTypeResult({ ...base, url: '', typedLen: 0, note: '', element: el, uncertain: true, navChanged: true, navTo: 'https://vela.test/next', newTabs: { closed: [], extra: 0 } });
  assert.ok(unc.includes('不能确认输入是否已经生效'), unc);
  assert.ok(unc.includes('不要假定输入已发生或提交已发生'), unc);
  const noEl = formatPageTypeResult({ ...base, url: 'https://vela.test/f', typedLen: 3, note: '', element: null, newTabs: { closed: [], extra: 0 } });
  assert.ok(noEl.includes('已写入 3 个字符'), noEl);
  assert.ok(!noEl.includes('到 <'), '反查元素缺失时不硬凑目标名');
});

test('formatPageTypeResult / typeDetail：敏感框全链路零原文（note 在场，文本只有标注与字符数）', () => {
  const SECRET = '机密内容九九九';
  const el = { tag: 'input', role: '', text: '', aria: '', value: '（已隐藏）', note: '这是敏感输入框', href: '', link: null, disabled: false };
  const out = formatPageTypeResult({ before: 'u', url: 'u', typedLen: SECRET.length, note: '这是敏感输入框', element: el, newTabs: { closed: [], extra: 0 } });
  assert.ok(!out.includes(SECRET), '结果不含原文');
  const d = typeDetail({ ref: 'omx-9', element: el, text: SECRET, clearFirst: true, submit: false });
  assert.ok(!d.includes(SECRET), '审批卡不含原文');
  assert.ok(d.includes('目标元素：<input>（这是敏感输入框）'), d);
  assert.ok(d.includes(`将写入 ${SECRET.length} 个字符（内容不展示）`), d);
  assert.ok(!d.includes('「'), '敏感卡不引用任何引号文本（r41 复审第 2 条）');
  // 敏感判定来自回执 note（element 缺失时目标名拼不出来，标注照旧走行内）
  const outNoEl = formatPageTypeResult({ before: 'u', url: 'u', typedLen: SECRET.length, note: '这是敏感输入框', element: null, newTabs: { closed: [], extra: 0 } });
  assert.ok(outNoEl.includes('（这是敏感输入框）') && !outNoEl.includes(SECRET), outNoEl);
});

// r43 修复轮 B14（TRD §3.5 冻结口径）：写入预览一律只给字符数——meta 判普通的框同样不回显
// 要写的内容；字段已有内容（input 的 value / textarea 的正文）不上卡，只给无障碍名
test('B14 写入预览全量掩码：普通框卡只给字符数；字段已有内容（value/text）不上卡', () => {
  const CODE = '654321';
  // 反例①（Codex B14 复现 1）：空普通输入框写入六位数字——meta 未标敏感，旧实现卡上直接
  // 显示完整数字
  const d = typeDetail({
    ref: 'omx-4',
    element: { tag: 'input', role: '', text: '', aria: '站内搜索', value: '', href: '', link: null, disabled: false },
    text: CODE, clearFirst: true, submit: false,
  });
  assert.ok(d.includes(`将写入 ${CODE.length} 个字符（内容不展示）`), d);
  assert.ok(!d.includes(CODE), `写入原文不上卡：${d}`);
  // 反例②：普通 textarea 已有正文 / input 预置值——内容不上卡，无障碍名照常显示
  const d2 = typeDetail({
    ref: 'omx-6',
    element: { tag: 'textarea', role: '', text: '草稿正文机密内容', aria: '', value: '', href: '', link: null, disabled: false },
    text: 'x', clearFirst: false, submit: false,
  });
  assert.ok(d2.includes('目标元素：<textarea>（无文本）'), d2);
  assert.ok(!d2.includes('草稿正文机密内容'), d2);
  const d3 = typeDetail({
    ref: 'omx-7',
    element: { tag: 'input', role: '', text: '', aria: '', value: '预置内容不上卡', href: '', link: null, disabled: false },
    text: 'x', clearFirst: false, submit: false,
  });
  assert.ok(d3.includes('目标元素：<input>（无文本）'), d3);
  assert.ok(!d3.includes('预置内容不上卡'), d3);
  // 结果面同口径：非敏感目标行只引无障碍名，不引 text/value 内容
  const el = { tag: 'textarea', role: '', text: '草稿正文机密内容', aria: '', value: '', href: '', link: null, disabled: false };
  const out = formatPageTypeResult({ before: 'u', url: 'https://vela.test/f', typedLen: 3, note: '', element: el, newTabs: { closed: [], extra: 0 } });
  assert.ok(!out.includes('草稿正文机密内容'), out);
  assert.ok(out.includes('到 <textarea>（无文本）'), out);
});

// r43 修复轮 B14②③：敏感信号并集补 uncertain——未知回执的动态地址（navTo / newTabs）
// 只留 origin，查询串里的写入值不回显（Codex B14 反例 2：uncertain 回执完整输出跳转地址）
test('B14 uncertain 信号并集：未知回执动态地址只留 origin（无敏感标注也脱敏）', () => {
  const CODE = '123456';
  const out = formatPageTypeResult({
    before: '', url: '', typedLen: 0, note: '',
    element: { tag: 'input', role: '', text: '', aria: 'q', value: '', href: '', link: null, disabled: false },
    uncertain: true, navChanged: true, navTo: `https://vela.test/next?code=${CODE}`,
    newTabs: { closed: [`https://vela.test/pop?code=${CODE}`], extra: 1 },
  });
  assert.ok(out.includes('不能确认输入是否已经生效'), out);
  assert.ok(!out.includes(CODE), `未知回执不回显查询串：${out}`);
  assert.ok(!out.includes('?code='), out);
  assert.ok(out.includes('导航到了 https://vela.test'), '导航事实照常注明');
  assert.ok(out.includes('已拦截并关闭新标签页：https://vela.test'), '拦截事实照常注明');
  assert.ok(out.includes('另有 1 个新标签页多开超上限'), out);
});

test('typeDetail：反查失败两种收口 / 禁用标注', () => {
  assert.ok(typeDetail({ ref: 'omx-3', element: null, text: 'x' }).includes('无法预览目标输入框'), '读不到页面');
  assert.ok(typeDetail({ ref: 'omx-3', element: { ok: false }, text: 'x' }).includes('快照序号已找不到对应元素'), '序号过期');
  const d = typeDetail({
    ref: 'omx-3',
    element: { tag: 'button', role: '', text: '提交', aria: '', value: '', href: '', link: null, disabled: true },
    text: 'x',
  });
  assert.ok(d.includes('目标元素：<button>「提交」'), d);
  assert.ok(d.includes('（该元素当前是禁用状态）'), d);
});

// ---- 接线结构钉（改接线必须同步改这里）----

test('接线结构钉：claude.js canUseTool 四个完整名逐个放行（不搞前缀通配）', () => {
  const src = read('bridge/agents/claude.js');
  assert.ok(src.includes("import { PAGE_TYPE_TOOL_FULL_NAME } from './page-type.js'"));
  assert.ok(src.includes('toolName === PAGE_TYPE_TOOL_FULL_NAME'));
  assert.ok(src.includes('toolName === PAGE_SNAPSHOT_TOOL_FULL_NAME'), '既有快照放行保留');
  assert.ok(src.includes('toolName === PAGE_CLICK_TOOL_FULL_NAME'), '既有点击放行保留');
  assert.ok(src.includes('toolName === PAGE_TOOL_FULL_NAME'), '既有读页放行保留');
  assert.ok(src.includes('四个完整名'));
});

test('接线结构钉：client.js page.type 反向请求分支（转发 om:page-type，错误码透传）', () => {
  const src = read('src/agent/client.js');
  assert.ok(src.includes("m.op === 'page.type'"));
  assert.ok(src.includes("type: 'om:page-type'"));
  assert.ok(src.includes('后台没有回应页面操作'), 'SW 刚回收的兜底文案');
  // 既有分支原样（r40 的分支串逐字保留）
  assert.ok(src.includes("m.op === 'page.snapshot' || m.op === 'page.click'"));
  assert.ok(src.includes("type: m.op === 'page.snapshot' ? 'om:page-snapshot' : 'om:page-click'"));
  assert.ok(src.includes("m.op !== 'page.read'"));
});

test('接线结构钉：SW om:page-type 处理端（meta/do 同形复用 / typeByRef 参数注入 / type-failed / 护栏）', () => {
  const src = read('src/background/service-worker.js');
  assert.ok(src.includes("msg?.type === 'om:page-type'"));
  assert.ok(src.includes('pageTypeForAgent'));
  assert.ok(src.includes('pageTypeMetaForAgent'));
  // r43 R2-05（方案 A 拆分）：契约 do 走七参注入——expect 身份载荷 + identityStrict=true
  //（身份复核开启）+ sensitiveHardReject=false（敏感硬拒关闭：审批后可写，方案 A）
  assert.ok(src.includes('args: typeArgs'), 'typeByRef 契约注入走组装好的 args');
  assert.ok(src.includes('const typeArgs = [ref, params.text, clearFirst, submit, typeExpect, true, false]'), '桥路径七参（身份复核开、敏感硬拒关——方案 A 审批后可写）');
  assert.ok(src.includes('func: typeByRef'));
  // r43 R2-05：注入层敏感回执分支保留作开关接线兜底（方案 A 下内核不再回 sensitive；万一
  // 开关意外回退，冻结出口宁拒不回显）——r43 R2-10 起出口对象走共用转换函数 pageRefusalK6
  //（'sensitive' → {k6Code:'blocked_by_policy', k6Reason:'sensitive-input', messageKey:'err-sensitive'}，
  // 映射逐字段由 test-nav-contracts-unit 的 pageRefusalK6 钉组钉死）；文案与 LLM type_text 同源不变
  assert.ok(src.includes("pageRefusalK6('sensitive')"), '敏感写入拒绝走冻结出口（共用转换函数单一映射）');
  assert.ok(src.includes("'这是敏感输入框，不能代填'"), '敏感拒绝文案与 TYPE_TEXT_MESSAGES.sensitive 同源');
  // r43 D6 七层映射反转：SW 侧 type-failed / click-failed 改走 navError（K6 stale_ref/ref-unknown）
  assert.ok(src.includes("navError('type-failed'"), 'type do 明确失败改走 navError');
  assert.ok(src.includes('为免写错页放弃本次输入'), 'do 前核对仍是活动标签的文案');
  assert.ok(src.includes('guardNewTabsBlock(tab.id)'), '写入前挂新标签页护栏');
  assert.ok(src.includes('const PAGE_ACT_EXEC_BUDGET_MS = 8000'), '写入注入预算复用 click 的 8s 常量');
  assert.ok(src.includes('Math.min(Math.max(Number(params.waitMs) || 8000, 200), 30000)'), '等待信号钳制 200~30000');
  // r40 的处理端原样（frozen 面：只加不改）；r43 D6：click-failed 同走 navError；r43 B04：click do 契约注入同款硬化
  assert.ok(src.includes("msg?.type === 'om:page-click'"));
  assert.ok(src.includes('args: clickArgs'), 'clickByRef 契约注入走组装好的 args（expect+双布尔，B04 五参拆分）');
  assert.ok(src.includes("navError('click-failed'"), 'click do 明确失败改走 navError');
  assert.ok(src.includes('snapInteractive, clickByRef, typeByRef, waitSignal, pageFacts'), 'typeByRef 加入 injected.js 复用清单');
});

test('接线结构钉：injected.js typeByRef 只认输入框、回执零原文、原生 setter 写入', () => {
  const src = read('src/content/injected.js');
  // r43 R2-05（方案 A 拆分）：七参签名——expect 载荷 + identityStrict（硬化需显式开，仿
  // clickByRef）+ sensitiveHardReject（桥 false / LLM true）；旧四参调用行为逐字节不变
  assert.ok(src.includes('export function typeByRef(ref, text, clearFirst, submit, expect, identityStrict, sensitiveHardReject)'));
  assert.ok(src.includes("el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA'"), '只认 INPUT/TEXTAREA');
  assert.ok(src.includes("['text', 'password', 'email', 'search', 'tel', 'url', 'number', 'date', 'month', 'week', 'time', 'datetime-local']"), 'input 子类型白名单（checkbox / radio / submit / file 拒写，r41 复审第 3 条）');
  assert.ok(src.includes('该元素不是文本输入框（page_type 只支持 input 与 textarea）'), 'not-editable 中文报错');
  assert.ok(src.includes("Object.getOwnPropertyDescriptor(proto, 'value')?.set"), '原生 value setter（React 受控组件兼容）');
  assert.ok(src.includes("new Event('input', { bubbles: true })") && src.includes("new Event('change', { bubbles: true })"), '派发 input/change 事件');
  // 花括号配对抠出 typeByRef 整个函数体（内嵌的敏感函数模板串里 ${} 都是配对的，计数不受扰）
  const start = src.indexOf('export function typeByRef');
  const open = src.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  const body = src.slice(start, end);
  const ret = body.slice(body.lastIndexOf('return {'));
  assert.ok(ret.includes('typedLen:'), '回执只给字符数');
  assert.ok(!/\btext\s*[,}]|\.\.\.text\b/.test(ret), '回执对象不带写入原文（没有 text 属性 / 展开）');
});

test('claude.js 步骤详情掩码：page_type 的 tool_call detail 不含写入原文（SECRET 模式，r41 复审第 1 条）', () => {
  const SECRET = '步骤行不该出现的原文九九九';
  const redacted = redactToolInput(PAGE_TYPE_TOOL_FULL_NAME, { ref: '#3', text: SECRET, submit: true });
  assert.ok(!JSON.stringify(redacted).includes(SECRET), '掩码后的 input 不含原文');
  assert.equal(redacted.text, `（${SECRET.length} 字符，内容不展示）`, 'text 只给字符数（与审批卡同口径）');
  assert.equal(redacted.ref, '#3', '其余键原样保留');
  assert.equal(redacted.submit, true, '其余键原样保留');
  // B2（r41 复审第 2 轮）：wait_text 与 text 同值是合法调用（等页面回显刚写入的内容），
  // wait_text 原文落步骤详情=同一条旁路，与 text 同口径掩码
  const same = redactToolInput(PAGE_TYPE_TOOL_FULL_NAME, { ref: '#1', text: '123456', wait_text: '123456' });
  assert.equal(same.wait_text, '（6 字符，内容不展示）', 'wait_text 与 text 同口径只给字符数（B2）');
  assert.ok(!JSON.stringify(same).includes('123456'), 'wait_text 原文不落在掩码副本里');
  // 非 page_type 工具原样放行（不掩别的工具的输入）
  const other = { command: 'ls ' + SECRET };
  assert.equal(redactToolInput('Bash', other), other, '非 page_type 返回原对象');
  assert.equal(redactToolInput(PAGE_TYPE_TOOL_FULL_NAME, null), null, '空 input 原样');
  // 两个 emit 出口都过掩码（tool_call 与 tool_call_update）
  const src = read('bridge/agents/claude.js');
  assert.equal((src.match(/formatToolInput\(redactToolInput\(block\.name, input\)\)/g) || []).length, 2,
    'tool_call 与 tool_call_update 两个出口都先过 redactToolInput');
});

test('B1：bypass 钩子对 page_type 剥除 text/wait_text 再扫——不再触发红线卡；page_click 负对照照旧触发', async () => {
  const LOCAL = 'http://localhost:39217/admin';
  let asked = 0;
  let req = null;
  const hook = preToolUseHook({ onPermission: async (r) => { asked += 1; req = r; return 'allow'; } });
  // page_type：text / wait_text 是自由文本（往表单里输内网地址是合法用法），钩子剥除后不再命中，
  // 返回空对象走自动放行原路径——唯一确认留给 handler 自己的每调用审批（修掉回显 + 二次确认）
  const pt = await hook({ tool_name: PAGE_TYPE_TOOL_FULL_NAME, tool_input: { ref: '#3', text: LOCAL, wait_text: LOCAL } }, 'tu1', {});
  assert.deepEqual(pt, {}, 'page_type 返回空对象（钩子对 CLI 不可见）');
  assert.equal(asked, 0, 'onPermission 未被调——修掉二次确认');
  // 防御纵深：page_type 其余键（wait_selector）保留扫描
  const ws = await hook({ tool_name: PAGE_TYPE_TOOL_FULL_NAME, tool_input: { ref: '#3', text: '普通文字', wait_selector: LOCAL } }, 'tu2', {});
  assert.notDeepEqual(ws, {}, 'page_type 其余键保留扫描（防御纵深）');
  assert.equal(asked, 1, 'wait_selector 命中照常问');
  // 负对照：page_click 同地址照旧走红线卡（其余工具的内网红线机制不动），matched 非空防扫描失效回归
  req = null;
  const pc = await hook({ tool_name: PAGE_CLICK_TOOL_FULL_NAME, tool_input: { ref: '#3', url: LOCAL } }, 'tu3', {});
  assert.equal(asked, 2, 'page_click 的内网红线钩子照常问');
  assert.equal(req?.redLine, true, '负对照走红线卡管线');
  assert.ok(Array.isArray(req?.matched) && req.matched.length > 0, 'matched 非空（防扫描失效回归）');
  assert.equal(pc.hookSpecificOutput?.permissionDecision, 'allow', '允许后照常放行');
});

// ---- R3-05：关联在任何提前返回前领取 + hook 拒绝出口同样作废 ----

test('R3-05 输入 handler：空 text 提前返回作废本次关联——arm 新关联后合法调用照常走带本次关联；arm 空关联后结构化拒绝零反向请求', async () => {
  const slot = createDeliverySlot();
  slot.arm('tu-a'); // 上一次调用的关联（那次调用空 text 提前返回，没消费）
  const bad = makeDeps();
  bad.deps.deliveryCtx = () => slot.read();
  const rb = await pageTypeHandler(bad.deps, { ref: '#1', text: '' });
  assert.ok(rb.isError, '空 text 直接报错');
  assert.equal(bad.calls[PAGE_TYPE_OP].length, 0, '无效调用零反向请求');
  slot.arm('tu-b');
  const good = makeDeps();
  good.deps.deliveryCtx = () => slot.read();
  const rg = await pageTypeHandler(good.deps, { ref: '#1', text: 'hello' });
  assert.ok(!rg.isError, `合法调用不被上一次无效调用拖累（冲突黏住退化）（${resultText(rg).slice(0, 80)}）`);
  assert.equal(good.calls[PAGE_TYPE_OP][0]?.params?.na?.toolUseId, 'tu-b', 'meta 反向请求带本次关联');
  slot.arm(''); // 再下一次：关联通道缺席
  const next = makeDeps();
  next.deps.deliveryCtx = () => slot.read();
  const r2 = await pageTypeHandler(next.deps, { ref: '#1', text: 'hello' });
  assert.ok(r2.isError && resultText(r2).includes('cap-missing'), `遗留关联已作废 → 结构化拒绝（${resultText(r2).slice(0, 80)}）`);
  assert.equal(next.calls[PAGE_TYPE_OP].length, 0, '零反向请求：旧关联不复用');
});

test('R3-05 钩子红线拒绝：拒绝出口同样作废关联通道——下一次合法调用不被黏成冲突读空', async () => {
  const slot = createDeliverySlot();
  // claude.js bypass 钩子的关联通道接线原样（只对页面工具 arm）
  const onToolUse = (id, toolName) => {
    if (toolName === PAGE_SNAPSHOT_TOOL_FULL_NAME || toolName === PAGE_CLICK_TOOL_FULL_NAME || toolName === PAGE_TYPE_TOOL_FULL_NAME) slot.arm(id);
  };
  const hook = preToolUseHook({ onPermission: async () => 'deny', onToolUse });
  const res = await hook({ tool_name: PAGE_CLICK_TOOL_FULL_NAME, tool_input: { ref: '#3', url: 'http://localhost:39217/admin' } }, 'tu-red', {});
  assert.equal(res.hookSpecificOutput?.permissionDecision, 'deny', '红线拒绝生效（工具不会执行）');
  assert.equal(slot.read(), '', '被拒调用的关联已作废（handler 永远到不了，没人消费）');
  slot.arm('tu-next');
  assert.equal(slot.read(), 'tu-next', '下一次合法调用带自己的关联，不再冲突黏住读空（整轮退化）');
});

test('R3-05 钩子 aborted 拒绝：同样作废关联（轮已停止，工具永远到不了 handler）', async () => {
  const slot = createDeliverySlot();
  const onToolUse = (id, toolName) => {
    if (toolName === PAGE_SNAPSHOT_TOOL_FULL_NAME || toolName === PAGE_CLICK_TOOL_FULL_NAME || toolName === PAGE_TYPE_TOOL_FULL_NAME) slot.arm(id);
  };
  const hook = preToolUseHook({ onPermission: async () => 'allow', onToolUse, turnSignal: { aborted: true } });
  const res = await hook({ tool_name: PAGE_TYPE_TOOL_FULL_NAME, tool_input: { ref: '#1', text: 'hello' } }, 'tu-ab', {});
  assert.equal(res.hookSpecificOutput?.permissionDecision, 'deny', 'aborted 按 deny 收口');
  assert.equal(slot.read(), '', 'aborted 拒绝同样作废刚写下的关联');
  slot.arm('tu-next');
  assert.equal(slot.read(), 'tu-next', '下一次调用不受影响');
});

test('B3/B4：do 回执 note 判敏合并 + 敏感时三个地址出口只留 origin、注记不吞', () => {
  const CODE = '123456';
  // B3 复现：meta 元素非敏感（text 是已有内容 OLD）但 do 回执判敏——间隙变敏感，OLD 不得被引号回显
  const race = formatPageTypeResult({ url: `https://vela.test/typed?code=${CODE}`, typedLen: 6, note: '这是敏感输入框', element: { tag: 'textarea', role: '', text: 'OLD', aria: '', value: '', href: '', link: null, disabled: false }, newTabs: { closed: [], extra: 0 } });
  assert.ok(!race.includes('OLD'), 'meta/do 间隙变敏感：已有内容不回显');
  assert.ok(race.includes('到 <textarea>（这是敏感输入框）'), race);
  assert.ok(!race.includes('「'), race);
  assert.ok(!race.includes('（这是敏感输入框）（这是敏感输入框）'), '目标行已带敏感标注时回执注记不重复');
  // B3 注记不吞：element 缺失（meta 反查失败）时目标行不存在，行内敏感标注照旧
  const noEl = formatPageTypeResult({ url: 'https://vela.test/f', typedLen: 6, note: '这是敏感输入框', element: null, newTabs: { closed: [], extra: 0 } });
  assert.ok(noEl.includes('（这是敏感输入框）'), 'element 缺失：行内标注照旧（注记不得被吞）');
  // B3 补断言：r.note 为非敏感注记时照常追加
  const noted = formatPageTypeResult({ url: 'https://vela.test/f', typedLen: 3, note: '追加写入完成', element: { tag: 'input', role: '', text: '', aria: 'q', value: '', href: '', link: null, disabled: false }, newTabs: { closed: [], extra: 0 } });
  assert.ok(noted.includes('（追加写入完成）'), noted);
  // B4 硬线：敏感时 url / navTo / tabs.closed 三出口只留 origin——查询参数值与 path 不得出现在任何出口；
  // 「导航发生 / 旧序号失效 / 新标签拦截」的事实照常注明
  const el = { tag: 'input', role: '', text: '', aria: '', value: '（已隐藏）', note: '这是敏感输入框', href: '', link: null, disabled: false };
  const b4 = formatPageTypeResult({
    url: `https://vela.test/typed?code=${CODE}`, typedLen: 6, note: '这是敏感输入框', element: el, submit: true,
    navChanged: true, navTo: `https://vela.test/typed?code=${CODE}&tab=2#frag`,
    newTabs: { closed: [`https://127.0.0.1:9355/popup?code=${CODE}`], extra: 1 },
  });
  assert.ok(!b4.includes(CODE), '敏感原文（查询参数值）不出现在任何出口');
  assert.ok(!b4.includes('/typed'), 'path 也去（只留 origin）');
  assert.ok(!b4.includes('#frag'), 'hash 也去');
  assert.ok(b4.includes('（页面：https://vela.test）'), b4);
  assert.ok(b4.includes('导航到了 https://vela.test'), b4);
  assert.ok(b4.includes('旧快照序号已失效'), '导航事实照常注明');
  assert.ok(b4.includes('已拦截并关闭新标签页：https://127.0.0.1:9355'), b4);
  assert.ok(b4.includes('另有 1 个新标签页多开超上限，已直接关闭'), '拦截事实照常注明');
  // B4 uncertain 分支同口径（地址出口在 if/else 外，Codex 指出的旁路）
  const uncB4 = formatPageTypeResult({ url: '', typedLen: 0, note: '这是敏感输入框', element: null, uncertain: true, navChanged: true, navTo: `https://vela.test/next?code=${CODE}`, newTabs: { closed: [], extra: 0 } });
  assert.ok(!uncB4.includes(CODE) && uncB4.includes('导航到了 https://vela.test'), 'uncertain 分支地址出口同口径');
  // 敏感 + 地址解析失败 → 占位文案，绝不退回原文（R3-08：fixture 对齐 wire 形状——空串地址
  // 的回执证明不了结果已定、按未知收口，测「解析失败」用不成形的非空地址）
  const opaque = formatPageTypeResult({ url: 'not-a-url', typedLen: 2, note: '这是敏感输入框', element: el, newTabs: { closed: [], extra: 0 } });
  assert.ok(opaque.includes('（页面：（地址不展示））'), opaque);
  // 非敏感完全不受影响：地址原样（含查询参数）
  const plainEl = { tag: 'input', role: '', text: '', aria: 'q', value: '', href: '', link: null, disabled: false };
  const plainNav = formatPageTypeResult({ url: 'https://vela.test/f', typedLen: 2, note: '', element: plainEl, submit: true, navChanged: true, navTo: `https://vela.test/search?q=${CODE}`, newTabs: { closed: [], extra: 0 } });
  assert.ok(plainNav.includes(`https://vela.test/search?q=${CODE}`), '非敏感地址出口保持原样');
});

test('版本钉：manifest 1.23.0 / bridge 0.15.0', () => {
  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest.version, '1.23.0');
  const pkg = JSON.parse(read('bridge/package.json'));
  assert.equal(pkg.version, '0.15.0');
});

test('工具组装：createPageTypeTools 返回 1 个工具（page_type），MCP server 四工具齐', async () => {
  const { createPageReadMcpServer, PAGE_TOOL_NAME: READ } = await import('../bridge/agents/page-tool.js');
  const { PAGE_SNAPSHOT_TOOL_NAME, PAGE_CLICK_TOOL_NAME } = await import('../bridge/agents/page-act.js');
  const deps = { caps: { pageRead: true, type: true }, requestExt: async () => ({}), onPermission: async () => 'allow', onPermissionWithGrant: async () => ({ ok: true, grantTicket: 'g-t' }), consumeGrant: () => true };
  const tools = createPageTypeTools(deps);
  assert.equal(tools.length, 1);
  const s = createPageReadMcpServer(deps);
  const reg = s.instance?._registeredTools;
  assert.ok(reg?.[READ] && typeof reg[READ].handler === 'function', 'read_current_page 在');
  assert.ok(reg?.[PAGE_SNAPSHOT_TOOL_NAME] && typeof reg[PAGE_SNAPSHOT_TOOL_NAME].handler === 'function', 'page_snapshot_interactive 在');
  assert.ok(reg?.[PAGE_CLICK_TOOL_NAME] && typeof reg[PAGE_CLICK_TOOL_NAME].handler === 'function', 'page_click 在');
  assert.ok(reg?.[PAGE_TYPE_TOOL_NAME] && typeof reg[PAGE_TYPE_TOOL_NAME].handler === 'function', 'page_type 在');
});

// S1（r41 复审第 2 轮）：行为级掩码回归——真 startTurn（setQueryForTests 喂 SDK 消息流）→
// 归一化事件 → render.js 状态 → turnStateToMeta 持久化面，验掩码在真实管线上生效（不只查
// 纯函数）。敏感结果由真 pageTypeHandler 产出（B4 出口即真实现）再喂回 tool_result。
// 注意：本测试把全局 queryImpl 换成了假实现，结束时不恢复（文件内此后再无 startTurn 用户）；
// 若往后在本文件追加用例，请放在本测试之前。
test('S1 行为级掩码回归：真 startTurn→turnStateToMeta，持久化步骤的详情/标题/结果零原文', async () => {
  const SECRET = 'VelaS1Secret机密九九九';
  // 第一段：真 handler 产出敏感结果（meta 判敏 + do 回执 note 合并 + 地址 origin-only）
  const handlerDeps = {
    // r43 C：caps 带 refContract（新桥+新扩展默认态；缺位场景走 cap-missing 拒绝，有专项测试）
    // B06：身份关联依赖在位（同 makeDeps 默认世界），否则处理器先拒绝、到不了敏感结果
    caps: { pageRead: true, type: true, refContract: true },
    naTaskId: 't-s1',
    deliveryCtx: () => 'tu-s1',
    deliverySwGen: () => 'sw-gen-s1',
    requestExt: async (op, params) => (params?.mode === 'meta'
      ? { url: 'https://vela.test/pay', title: '登录页', tabId: 7, element: { tag: 'input', role: '', text: '', aria: '', value: '（已隐藏）', note: '这是敏感输入框', href: '', link: null, disabled: false } }
      : { url: `https://vela.test/typed?code=${SECRET}`, typedLen: SECRET.length, note: '这是敏感输入框', submit: true, navChanged: true, navTo: `https://vela.test/typed?code=${SECRET}&t=2`, newTabs: { closed: [], extra: 0 } }),
    onPermission: async () => 'allow',
    onPermissionWithGrant: async () => ({ ok: true, grantTicket: 'g-s1' }),
    consumeGrant: () => true,
  };
  const toolR = await pageTypeHandler(handlerDeps, { ref: '#5', text: SECRET, submit: true, wait_text: SECRET });
  const outText = resultText(toolR);
  assert.ok(!outText.includes(SECRET) && !outText.includes('?code='), 'handler 产物本身零原文零查询参数（B3/B4 前置）');
  // 第二段：真 startTurn（假 query 喂 SDK 消息流）走生产 emit → render → meta 全链
  setQueryForTests(async function* () {
    yield { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-s1', name: PAGE_TYPE_TOOL_FULL_NAME, input: { ref: '#5', text: SECRET, wait_text: SECRET, submit: true } }] }, parent_tool_use_id: null };
    yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-s1', is_error: false, content: [{ type: 'text', text: outText }] }] } };
    yield { type: 'result', subtype: 'success', result: 'ok' };
  });
  const events = [];
  await claudeAdapter.startTurn({ contextDirs: [] }, '输入敏感框并提交', {
    emit: (ev) => events.push(ev),
    signal: new AbortController().signal,
    onPermission: async () => 'allow',
    requestExt: async () => ({}),
    caps: undefined,
  });
  const st = createTurnState();
  for (const ev of events) applyEvent(st, ev);
  const meta = turnStateToMeta(st, 'claude-code');
  const step = meta.steps.find((s) => String(s.title).includes('page_type'));
  assert.ok(step, 'page_type 步骤进了持久化面');
  assert.ok(!JSON.stringify(step).includes(SECRET), '持久化步骤整体零原文');
  assert.ok(String(step.detail).includes(`text: （${SECRET.length} 字符，内容不展示）`), 'detail 的 text 只给字符数（B2 行为级）');
  assert.ok(String(step.detail).includes(`wait_text: （${SECRET.length} 字符，内容不展示）`), 'detail 的 wait_text 只给字符数（B2 行为级）');
  assert.ok(String(step.title).includes(SECRET) === false, '步骤标题零原文（toolTitle 不含自由文本键）');
  assert.ok(String(step.result).includes('（页面：https://vela.test）'), '持久化结果敏感地址只留 origin（B4 行为级）');
  assert.ok(!String(step.result).includes('?code='), '持久化结果零查询参数');
  assert.ok(String(step.result).includes('导航到了 https://vela.test'), '导航事实保留');
  assert.ok(String(step.result).includes('到 <input>（这是敏感输入框）'), '敏感标注在持久化结果里');
});

// ---- R2-05（方案 A 拆分）：真实输入内核行为测试——假 DOM 跑真 typeByRef（不开浏览器）----
// clickByRef 五参拆分（identityStrict / sensitiveHardReject 独立布尔）镜像到 typeByRef：
// 桥路径 identityStrict=true + sensitiveHardReject=false（审批后可写——方案 A 掩码+审批+零回显，
// 敏感信号转脱敏回执 note）；LLM 路径 (true, true) 维持敏感硬拒。修复前合并 hardened 曾把
// 敏感硬拒带给桥路径（敏感写入在注入层被拒），违反方案 A。
const KSECRET = 'VelaR2Secret99';
function kernelEnv({ aria = '验证码', value = '' } = {}) {
  const saved = {
    document: globalThis.document,
    location: globalThis.location,
    HTMLTextAreaElement: globalThis.HTMLTextAreaElement,
    HTMLInputElement: globalThis.HTMLInputElement,
    KeyboardEvent: globalThis.KeyboardEvent,
    __omState: globalThis.__omState,
  };
  const events = [];
  class FakeArea {
    constructor() {
      this.tagName = 'TEXTAREA';
      this.isConnected = true;
      this.labels = [];
      this.aria = aria;
      this._value = value;
    }
    get type() { return 'textarea'; }
    getAttribute(n) { return n === 'aria-label' ? this.aria : null; }
    focus() {}
    dispatchEvent(e) { events.push(String(e?.type)); return true; }
  }
  Object.defineProperty(FakeArea.prototype, 'value', {
    get() { return this._value; },
    set(v) { this._value = String(v ?? ''); },
    configurable: true,
  });
  const el = new FakeArea();
  globalThis.HTMLTextAreaElement = FakeArea;
  globalThis.HTMLInputElement = class FakeInput {};
  globalThis.KeyboardEvent = saved.KeyboardEvent || class { constructor(t, o) { this.type = t; Object.assign(this, o || {}); } };
  globalThis.document = {
    title: 'r43 kernel',
    body: { innerText: 'r43 kernel body', children: [] },
    querySelectorAll: (sel) => (sel.startsWith('[data-om-ref') ? [el] : []),
    querySelector: (sel) => (sel.startsWith('[data-om-ref') ? el : null),
    getElementById: () => null,
  };
  globalThis.location = { href: 'https://vela.test/form' };
  globalThis.__omState = { elems: new WeakMap() };
  globalThis.__omState.elems.set(el, { token: 'tok-k1', ref: 'omx-1' });
  return {
    el,
    events,
    restore() {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete globalThis[k];
        else globalThis[k] = v;
      }
    },
  };
}

test('R2-05 内核行为（方案 A 拆分）：桥路径敏感框审批后照写入（note 随回执脱敏、零回显零 URL）；LLM 路径维持敏感硬拒零派发；expect 缺 identityStrict 回退旧路径', () => {
  // ①桥路径（identityStrict=true, sensitiveHardReject=false）：敏感 textarea 真写入——
  // ok:true + typedLen + note + baseline；回执零原文零 URL（§3.6）；input/change 真实派发
  let env = kernelEnv();
  try {
    const r = injected.typeByRef('omx-1', KSECRET, true, false, { token: 'tok-k1', ref: 'omx-1' }, true, false);
    assert.equal(r.ok, true, `桥路径敏感框写入应成功（方案 A 审批后可写），实际 ${JSON.stringify(r)}`);
    assert.equal(r.typedLen, KSECRET.length, '回执只给字符数');
    assert.equal(r.note, '这是敏感输入框', '敏感信号转脱敏注记随回执带回（formatPageTypeResult 据此全地址只留 origin）');
    assert.ok(r.baseline && typeof r.baseline === 'object', '硬化回执带提交前基线');
    assert.ok(!JSON.stringify(r).includes(KSECRET), '回执零写入原文');
    assert.ok(!('url' in r), '硬化回执无 URL（§3.6 零回显）');
    assert.equal(env.el.value, KSECRET, '页上值真的写进去了');
    assert.deepEqual(env.events, ['input', 'change'], 'input/change 已派发（写入确实生效）');
  } finally { env.restore(); }
  // ②LLM 路径（identityStrict=true, sensitiveHardReject=true）：维持敏感硬拒——
  // {ok:false, error:'sensitive'}，真输入前收口：零写入零事件派发
  env = kernelEnv();
  try {
    const r2 = injected.typeByRef('omx-1', KSECRET, true, false, { token: 'tok-k1', ref: 'omx-1' }, true, true);
    assert.deepEqual(r2, { ok: false, error: 'sensitive' }, 'LLM 引擎路径敏感硬拒不回归');
    assert.equal(env.el.value, '', '硬拒路径零写入');
    assert.deepEqual(env.events, [], '硬拒路径零事件派发');
  } finally { env.restore(); }
  // ③expect 载荷缺 identityStrict：不硬化（仿 clickByRef），回退旧路径——回执带 URL、
  // 敏感框照写不拒（旧世界兼容面：硬化必须显式开启）
  env = kernelEnv();
  try {
    const r3 = injected.typeByRef('omx-1', KSECRET, true, false, { token: 'tok-k1', ref: 'omx-1' });
    assert.equal(r3.ok, true, 'expect 无 identityStrict 按旧路径走（不硬化）');
    assert.ok('url' in r3, '旧路径回执带 URL（旧回执形状不变）');
    assert.equal(env.el.value, KSECRET, '旧路径照写入');
  } finally { env.restore(); }
});

// ---------- R3-08：桥侧回执可信性单一分类源——单标志未知 / 空回执不再漏成成功文案与地址 ----------

test('R3-08 输入 handler：单标志 dispatch-unknown 回执（缺 uncertain）——isError + K6 未知块，禁成功措辞，敏感收口与地址脱敏', async () => {
  const { deps } = makeDeps({
    do: {
      url: 'https://a.test/form?q=URL-SENTINEL', before: 'https://a.test/form', typedLen: 0, note: '',
      dispatchState: 'dispatch-unknown',
      navChanged: true, navTo: 'https://pay.test/search?q=NAV-SENTINEL',
      newTabs: { closed: ['https://pay.test/pop?q=TAB-SENTINEL'], extra: 0 },
    },
  });
  const r = await pageTypeHandler(deps, { ref: '#3', text: '内容' });
  assert.equal(r.isError, true, '单标志未知回执 isError（R3-08 复现表第二行：修复前「已写入 0 个字符」+ 完整地址）');
  const t = resultText(r);
  assert.ok(!t.includes('已写入'), '禁成功措辞（展示层判定与 handler / hold 结算同一分类源）');
  for (const s of ['URL-SENTINEL', 'NAV-SENTINEL', 'TAB-SENTINEL']) {
    assert.ok(!t.includes(s), `动态地址出口零回显：${s}`);
  }
  assert.ok(t.includes('输入已发出'), '未知回执走不确定措辞分支（敏感收口并入未知标志，B14③ 同口径）');
  assert.ok(t.includes('deterministic=false dispatchState=dispatch-unknown'), 'K6 未知块照旧');
  assert.ok(t.includes('导航到了 https://pay.test'), '导航事实保留（地址只留 origin）');
});

test('R3-08 输入 handler：空回执 {}（传输层 result ?? {} 兜底）——按未知收口：isError + K6 块 + 禁成功措辞，hold 记录保持', async () => {
  const store = createHoldStore();
  const { deps } = makeDeps({ do: {} });
  deps.holds = { store, taskId: 'b-test' };
  const r = await pageTypeHandler(deps, { ref: '#3', text: '内容' });
  assert.equal(r.isError, true, '空回执不以成功形状返回（修复前「已写入 0 个字符」成功形状）');
  const t = resultText(r);
  assert.ok(!t.includes('已写入'), '禁成功措辞');
  assert.ok(t.includes('deterministic=false dispatchState=dispatch-unknown'), '空回执带 K6 未知块');
  assert.equal(store.holdsForTask('b-test').length, 1, 'hold 保持（修复前正常回执分支 settle cleared 解除）');
});

test('R3-08 输入 handler：确定回执（带页面地址证据）照旧成功措辞 + hold 结算解除——单一分类源不误伤成功面', async () => {
  const store = createHoldStore();
  const { deps } = makeDeps({
    do: {
      url: 'https://a.test/form?q=可见参数', before: 'https://a.test/form', typedLen: 5, note: '',
      submit: undefined, wait: null, navChanged: false, newTabs: { closed: [], extra: 0 },
    },
  });
  deps.holds = { store, taskId: 'b-test' };
  const r = await pageTypeHandler(deps, { ref: '#3', text: '内容' });
  assert.ok(!r.isError, '确定回执保持成功形状');
  const t = resultText(r);
  assert.ok(t.includes('已写入 5 个字符'), '成功措辞');
  assert.equal(store.holdsForTask('b-test').length, 0, '确定回执解除 hold（既有结算路径保持）');
});

test('R4-06 输入 handler：地址证据 + 错误字段 / 冲突分发状态（评审复现表第三、四行）——不再漏成「已写入」成功形状，isError + 哨兵零回显 + hold 保持', async () => {
  for (const conflict of [{ error: 'identity-changed' }, { dispatchState: 'not-dispatched' }]) {
    const store = createHoldStore();
    const { deps } = makeDeps({
      do: {
        url: 'https://a.test/form?q=TYPE-SENTINEL', before: 'https://a.test/form', typedLen: 0, note: '',
        submit: undefined, wait: null, uncertain: undefined, navChanged: false, newTabs: { closed: [], extra: 0 },
        ...conflict,
      },
    });
    deps.holds = { store, taskId: 'b-test' };
    const r = await pageTypeHandler(deps, { ref: '#1', text: '哨兵写入值' });
    assert.equal(r.isError, true, `isError（${JSON.stringify(conflict)}：修复前「已写入 0 个字符」成功形状）`);
    const t = resultText(r);
    assert.ok(!/已写入 \d+ 个字符/.test(t), '禁成功措辞');
    assert.ok(!t.includes('TYPE-SENTINEL') && !t.includes('哨兵写入值'), '查询串哨兵与写入值零回显（未知回执动态地址只留 origin）');
    assert.ok(t.includes('deterministic=false dispatchState=dispatch-unknown'), 'K6 未知块照旧');
    assert.equal(store.holdsForTask('b-test').length, 1, 'hold 保持（修复前按成功 settle cleared 解除）');
  }
});
