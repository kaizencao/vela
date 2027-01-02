// agent 页面操作原语（r40）桥·扩展两侧单元测试（node:test，不开浏览器）：
//   src/agent/protocol.js     helloCaps 带 pageActV1（加法协商，与既有两个 cap 同法上报）
//   bridge/agents/page-act.js 常量钉值（op / 超时 / 完整工具名 / server 版本 1.1.0）/
//                             parseCaps act 位 / handler 全路径（假依赖）/ 格式化文本 / omxRefOf
//   接线结构钉                claude.js canUseTool 逐个放行 / client.js 反向请求分支 /
//                             SW om:page-snapshot·om:page-click 处理端 / server.js failText 加法参数
// 先例：test-page-shot-unit.mjs（scripts 侧 import bridge 模块 + 源码结构钉）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  helloCaps, PAGE_ACT_CAP,
} from '../src/agent/protocol.js';
import {
  PAGE_SERVER_NAME, parseCaps, createPageReadMcpServer, PAGE_TOOL_NAME as READ_TOOL_NAME,
} from '../bridge/agents/page-tool.js';
import {
  PAGE_ACT_SERVER_NAME, PAGE_ACT_SERVER_VERSION, PAGE_SNAPSHOT_OP, PAGE_SNAPSHOT_TIMEOUT_MS,
  PAGE_CLICK_OP, PAGE_CLICK_TIMEOUT_MS, PAGE_ACT_CAP as BRIDGE_ACT_CAP,
  PAGE_SNAPSHOT_TOOL_NAME, PAGE_SNAPSHOT_TOOL_FULL_NAME, PAGE_CLICK_TOOL_NAME, PAGE_CLICK_TOOL_FULL_NAME,
  PAGE_ACT_UNSUPPORTED_TEXT, PAGE_SNAPSHOT_DENIED_TEXT, PAGE_CLICK_DENIED_TEXT,
  PAGE_CLICK_UNCERTAIN_TEXT, PAGE_ACT_GRANT_STALE_TEXT, omxRefOf, formatPageSnapshotResult, formatPageClickResult,
  clickDetail, pageSnapshotHandler, pageClickHandler, createPageActTools,
} from '../bridge/agents/page-act.js';
import { createDeliverySlot, createHoldStore } from '../bridge/agents/contracts.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(`${root}${p}`, 'utf8');
const resultText = (r) => (r?.content?.[0]?.text ?? '');

// ---- caps 协商（加法字段，两侧共用一份拼写）----

test('helloCaps：pageActV1 加法协商（既有两个 cap 不动，新增字段）', () => {
  // r41：pageTypeV1 再加一项，pageActV1 原样；r43 C：refContractV1 再加一项（K4 交付契约能力位）
  assert.deepEqual(helloCaps(), { pageReadV1: true, pageShotV1: true, pageActV1: true, pageTypeV1: true, refContractV1: true });
  assert.equal(PAGE_ACT_CAP, 'pageActV1');
  assert.equal(PAGE_ACT_CAP, BRIDGE_ACT_CAP, '扩展与桥的 act cap 拼写一致');
});

test('parseCaps：act 位三态（真 / 缺位 / 类型不对），既有位不回退', () => {
  // r41：parseCaps 增 type 位，既有三位不回退；r43 C：增 refContract 位
  assert.deepEqual(parseCaps({ pageReadV1: true, pageShotV1: true, pageActV1: true }),
    { pageRead: true, shot: true, act: true, type: false, refContract: false });
  assert.deepEqual(parseCaps({ pageReadV1: true }), { pageRead: true, shot: false, act: false, type: false, refContract: false }, '旧扩展（1.18.0）无 act 位');
  assert.deepEqual(parseCaps(undefined), { pageRead: false, shot: false, act: false, type: false, refContract: false }, '更旧扩展无 caps');
  assert.deepEqual(parseCaps({ pageActV1: 'yes' }), { pageRead: false, shot: false, act: false, type: false, refContract: false }, '只认 === true');
});

// ---- 桥侧常量钉值 ----

test('桥侧常量钉值：op / 超时 / 完整工具名 / server 名与版本', () => {
  assert.equal(PAGE_SNAPSHOT_OP, 'page.snapshot');
  assert.equal(PAGE_SNAPSHOT_TIMEOUT_MS, 12000, '快照沿读页 12s');
  assert.equal(PAGE_CLICK_OP, 'page.click');
  assert.equal(PAGE_CLICK_TIMEOUT_MS, 36000, '点击 36s（PRD 钉值）');
  assert.equal(PAGE_ACT_SERVER_VERSION, '1.3.0');
  assert.equal(PAGE_ACT_SERVER_NAME, 'vela-page');
  assert.equal(PAGE_ACT_SERVER_NAME, PAGE_SERVER_NAME, 'page-act 副本与 page-tool 的 server 名一致（防 import 环的同值副本）');
  assert.equal(PAGE_SNAPSHOT_TOOL_NAME, 'page_snapshot_interactive');
  assert.equal(PAGE_SNAPSHOT_TOOL_FULL_NAME, 'mcp__vela-page__page_snapshot_interactive');
  assert.equal(PAGE_CLICK_TOOL_NAME, 'page_click');
  assert.equal(PAGE_CLICK_TOOL_FULL_NAME, 'mcp__vela-page__page_click');
  assert.equal(omxRefOf('#3'), 'omx-3');
  assert.equal(omxRefOf('omx-3'), 'omx-3');
  assert.equal(omxRefOf('3'), 'omx-3');
  // 前导空格会让 # 剥不掉（replace 先于 trim）——与 LLM 侧同一条算法的同款行为，钉死防走样
  assert.equal(omxRefOf(' #12 '), 'omx-#12');
});

test('omxRefOf 与 LLM 侧 omxRef 同一条算法（源码逐字比对，桥侧零扩展源码依赖的一行复制）', () => {
  const bt = read('src/llm/browser-tools.js');
  assert.ok(bt.includes("const omxRef = (raw) => `omx-${String(raw || '').replace(/^#?(omx-)?/, '').trim()}`;"), 'browser-tools.js 的 omxRef 原样在场');
  const pa = read('bridge/agents/page-act.js');
  assert.ok(pa.includes(".replace(/^#?(omx-)?/, '').trim()"), 'page-act.js 用同一替换式');
});

test('MCP 形状：一个 server 四个工具（vela-page 1.2.0）', () => {
  const deps = { caps: { pageRead: true, act: true }, requestExt: async () => ({}), onPermission: async () => 'allow' };
  const s = createPageReadMcpServer(deps);
  assert.equal(s.type, 'sdk');
  assert.equal(s.name, PAGE_SERVER_NAME);
  const reg = s.instance?._registeredTools;
  assert.ok(reg?.[READ_TOOL_NAME] && typeof reg[READ_TOOL_NAME].handler === 'function', 'read_current_page 在');
  assert.ok(reg?.[PAGE_SNAPSHOT_TOOL_NAME] && typeof reg[PAGE_SNAPSHOT_TOOL_NAME].handler === 'function', 'page_snapshot_interactive 在');
  assert.ok(reg?.[PAGE_CLICK_TOOL_NAME] && typeof reg[PAGE_CLICK_TOOL_NAME].handler === 'function', 'page_click 在');
  const tools = createPageActTools(deps);
  assert.equal(tools.length, 2);
});

// ---- handler 全路径（假依赖，与 page-tool.test.js 的 makeDeps 同形）----

function makeDeps({
  // r43 C + B06：默认新桥+新扩展全要素（caps 带 refContract + 身份关联依赖在位）——
  // 缺位场景由各测试显式传入（缺任一身份要素 → 结构化拒绝，有专项测试）
  caps = { pageRead: true, act: true, refContract: true },
  meta = { url: 'https://vela.test/page', title: '例页', tabId: 42, element: null },
  metaErr = null, doErr = null, outcome = 'allow',
  snap = {
    url: 'https://vela.test/page', title: '例页', total: 2, truncated: false,
    items: [{ n: 1, tag: 'button', role: '', text: '保存', aria: '', value: '', path: 'body > button' }],
    na: { taskId: 'b-test', batchId: 1, snapshotId: 'b-test:1', stagingId: 'b-test:1#1', swGen: 'sw-gen-1', entries: [{ n: 1, external: 1 }, { n: 2, external: 2 }] },
  },
  click = { url: 'https://vela.test/page', before: 'https://vela.test/page', clicked: '保存', note: '', heldNav: null, wait: null, navChanged: false, newTabs: { closed: [], extra: 0 } },
} = {}) {
  const calls = { asked: 0, askReq: null, [PAGE_SNAPSHOT_OP]: [], [PAGE_CLICK_OP]: [] };
  const deps = {
    caps,
    naTaskId: 'b-test',
    deliveryCtx: () => 'tu-1',
    deliverySwGen: () => 'sw-gen-1',
    deliveryRecord: { record: () => {}, take: () => null },
    requestExt: async (op, params, timeoutMs, failText) => {
      calls[op]?.push({ params, timeoutMs, failText });
      if (op === PAGE_SNAPSHOT_OP) {
        if (params?.mode === 'meta') {
          if (metaErr) throw metaErr;
          return { url: meta.url, title: meta.title, tabId: meta.tabId };
        }
        return snap;
      }
      if (op === PAGE_CLICK_OP) {
        if (params?.mode === 'meta') {
          if (metaErr) throw metaErr;
          return meta;
        }
        if (doErr) throw doErr;
        return click;
      }
      throw new Error(`unexpected op ${op}`);
    },
    // r43 B 包 grant 分路：page-act 的确认走 onPermissionWithGrant + consumeGrant（执行授权通道）。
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

test('快照 handler：meta → 恰一次确认 → full 钉 tabId，结果编号上屏', async () => {
  const { deps, calls } = makeDeps();
  const r = await pageSnapshotHandler(deps, {});
  assert.ok(!r.isError);
  assert.equal(calls.asked, 1, '恰一次确认');
  assert.equal(calls.askReq?.title, PAGE_SNAPSHOT_TOOL_NAME);
  assert.equal(calls.askReq?.detail, 'https://vela.test/page', '确认卡展示目标页地址');
  assert.deepEqual(calls.grantIds, { actionRef: 'snapshot', tabId: 42 }, '授权带动作标识与 meta 的 tabId');
  assert.equal(calls.consume, 1, '票据核销恰一次');
  assert.deepEqual(calls.consumeExpected, { actionRef: 'snapshot', tabId: 42 }, '核销比对同一身份');
  assert.equal(calls[PAGE_SNAPSHOT_OP].length, 2, 'meta + full 两步反向请求');
  assert.deepEqual(calls[PAGE_SNAPSHOT_OP][0], { params: { mode: 'meta' }, timeoutMs: 12000, failText: undefined });
  assert.equal(calls[PAGE_SNAPSHOT_OP][1].params.tabId, 42, 'full 钉 meta 的 tabId');
  assert.ok(resultText(r).includes('#1 <button> 保存'), resultText(r));
  assert.ok(resultText(r).includes('编号在本任务内有效'), '结果带用法提示（na 登记后的口径；外部映射与页内序号一致时编号不变）');
});

test('快照 handler：无 act caps 自报升级提示，不问不读', async () => {
  const { deps, calls } = makeDeps({ caps: { pageRead: true } });
  const r = await pageSnapshotHandler(deps, {});
  assert.ok(r.isError && resultText(r).includes('更新 Vela 扩展'));
  assert.equal(resultText(r), PAGE_ACT_UNSUPPORTED_TEXT);
  assert.equal(calls.asked, 0);
  assert.ok(!calls[PAGE_SNAPSHOT_OP]?.length, '零反向请求');
});

test('快照 handler：拒绝返回明确中文错误且不读 full', async () => {
  const { deps, calls } = makeDeps({ outcome: 'deny' });
  const r = await pageSnapshotHandler(deps, {});
  // r43 B11（行 17-19）：拒绝文案 = 原中文文案 + 换行 + K6 五字段块（用户拒绝 → manual-confirm，
  // code 空缺不进四码体系、deterministic、not-dispatched）
  const denyText = resultText(r);
  assert.ok(r.isError && denyText.startsWith(PAGE_SNAPSHOT_DENIED_TEXT), '原拒绝文案原样保留在前');
  assert.ok(denyText.includes('VELA_NAV_ERROR code= reason=manual-confirm'), denyText);
  assert.ok(denyText.includes('deterministic=true dispatchState=not-dispatched'), denyText);
  assert.equal(calls[PAGE_SNAPSHOT_OP].length, 1, '只有 meta 无 full');
  assert.equal(calls.asked, 1, '仍然恰一次确认');
});

test('快照 / 点击 handler：票据核销失败 → 授权失效文案，操作不发生（r43 B 包 grant 分路）', async () => {
  const a = makeDeps();
  a.deps.consumeGrant = () => false;
  const ra = await pageSnapshotHandler(a.deps, {});
  assert.ok(ra.isError && resultText(ra) === PAGE_ACT_GRANT_STALE_TEXT, resultText(ra));
  assert.equal(a.calls[PAGE_SNAPSHOT_OP].length, 1, '只有 meta 无 full');
  const b = makeDeps();
  b.deps.consumeGrant = () => false;
  const rb = await pageClickHandler(b.deps, { ref: '#1' });
  assert.ok(rb.isError && resultText(rb) === PAGE_ACT_GRANT_STALE_TEXT, resultText(rb));
  assert.equal(b.calls[PAGE_CLICK_OP].length, 1, '只有 meta 无 do');
});

test('快照 handler：max_items 透传 full', async () => {
  const { deps, calls } = makeDeps();
  await pageSnapshotHandler(deps, { max_items: 150 });
  assert.equal(calls[PAGE_SNAPSHOT_OP][1].params.maxItems, 150);
});

test('点击 handler：ref 不成形直接报错，不问确认不发请求', async () => {
  const { deps, calls } = makeDeps();
  const r = await pageClickHandler(deps, { ref: 'abc' });
  assert.ok(r.isError && resultText(r).includes('page_snapshot_interactive 返回的序号'));
  assert.equal(calls.asked, 0);
  assert.ok(!calls[PAGE_CLICK_OP]?.length, '零反向请求');
});

test('点击 handler：meta（反查目标）→ 恰一次确认（卡带元素文本）→ do 钉 tabId，结果上屏', async () => {
  const { deps, calls } = makeDeps({
    meta: {
      url: 'https://vela.test/page', title: '例页', tabId: 42,
      element: { tag: 'button', role: '', text: '保存全部', aria: '', value: '', href: '', link: null, disabled: false },
    },
  });
  const r = await pageClickHandler(deps, { ref: '#3', wait_text: '已保存', wait_ms: 5000 });
  assert.ok(!r.isError);
  assert.equal(calls.asked, 1);
  assert.equal(calls.askReq?.title, PAGE_CLICK_TOOL_NAME);
  assert.ok(calls.askReq?.detail.includes('目标元素：<button>「保存全部」'), calls.askReq?.detail);
  assert.ok(calls.askReq?.detail.includes('点击后等待文本出现：已保存'));
  assert.deepEqual(calls.grantIds, { actionRef: 'omx-3', tabId: 42 }, '授权带归一后的 ref 与 meta 的 tabId');
  assert.equal(calls.consume, 1, '票据核销恰一次');
  assert.equal(calls[PAGE_CLICK_OP].length, 2, 'meta + do 两步');
  assert.deepEqual(calls[PAGE_CLICK_OP][0].params, {
    mode: 'meta', ref: 'omx-3',
    na: { taskId: 'b-test', toolUseId: 'tu-1', swGen: 'sw-gen-1' },
  }, 'ref 归一后进 meta（默认世界新桥+新扩展：na 全要素随行）');
  const doCall = calls[PAGE_CLICK_OP][1];
  assert.equal(doCall.params.mode, 'do');
  assert.equal(doCall.params.ref, 'omx-3');
  assert.equal(doCall.params.tabId, 42, 'do 钉 meta 的 tabId');
  assert.equal(doCall.params.waitText, '已保存');
  assert.equal(doCall.params.waitMs, 5000);
  assert.equal(doCall.params.gone, false);
  assert.equal(doCall.params.onSameTab, 'fetch', '缺省 fetch（拦下同页跳转）');
  assert.equal(doCall.timeoutMs, 36000, 'do 用 36s 反向超时');
  assert.equal(doCall.failText, PAGE_CLICK_UNCERTAIN_TEXT, 'do 带不确定措辞（桥侧超时 / 断开时点没点上不知道）');
  assert.ok(resultText(r).includes('已点击 保存'), resultText(r));
});

test('点击 handler：on_same_tab=navigate 原样透传；gone 透传', async () => {
  const { deps, calls } = makeDeps();
  await pageClickHandler(deps, { ref: '#1', on_same_tab: 'navigate', gone: true, wait_selector: '.done' });
  const doCall = calls[PAGE_CLICK_OP][1];
  assert.equal(doCall.params.onSameTab, 'navigate');
  assert.equal(doCall.params.gone, true);
  assert.equal(doCall.params.waitSelector, '.done');
});

test('点击 handler：无 act caps 自报升级提示；拒绝路径不 do', async () => {
  const a = await pageClickHandler(makeDeps({ caps: { pageRead: true } }).deps, { ref: '#1' });
  assert.ok(a.isError && resultText(a) === PAGE_ACT_UNSUPPORTED_TEXT);
  const { deps, calls } = makeDeps({ outcome: 'deny' });
  const r = await pageClickHandler(deps, { ref: '#1' });
  // r43 B11：拒绝文案 = 原文案 + K6 块（manual-confirm / deterministic / not-dispatched）
  const denyText = resultText(r);
  assert.ok(r.isError && denyText.startsWith(PAGE_CLICK_DENIED_TEXT), '原拒绝文案原样保留在前');
  assert.ok(denyText.includes('VELA_NAV_ERROR code= reason=manual-confirm'), denyText);
  assert.ok(denyText.includes('deterministic=true dispatchState=not-dispatched'), denyText);
  assert.equal(calls[PAGE_CLICK_OP].length, 1, '只有 meta 无 do');
});

// ---- B07③ 桥链 na 携带代次：meta 与 do 的 params.na 带桥侧当前代次（快照回执绑定） ----

test('B07 点击 handler：refContract 生效时 meta 与 do 的 na 都携带 swGen（deliverySwGen 桥侧当前代次）', async () => {
  const base = makeDeps();
  const { calls } = base;
  const deps = Object.assign(base.deps, {
    caps: { pageRead: true, act: true, refContract: true },
    naTaskId: 'b-test',
    deliveryCtx: () => 'tu-sw1',
    deliveryRecord: { record: () => {}, take: () => null },
    deliverySwGen: () => 'sw-gen-1',
  });
  const r = await pageClickHandler(deps, { ref: '#1' });
  assert.ok(!r.isError, resultText(r));
  const ops = calls[PAGE_CLICK_OP];
  assert.ok(ops.some((c) => c.params?.mode === 'meta') && ops.some((c) => c.params?.mode !== 'meta'), 'meta 与 do 各至少一次');
  for (const c of ops) {
    assert.deepEqual(c.params?.na, { taskId: 'b-test', toolUseId: 'tu-sw1', swGen: 'sw-gen-1' }, `na 三元组（${c.params?.mode || 'do'}）`);
  }
});

// ---- B06 身份严格：缺任一身份要素 → 结构化拒绝（cap-missing），零请求零审批 ----

test('B06 点击 handler：缺任一身份要素（refContract 能力位 / taskId / toolUseId 关联 / swGen 代次）→ 结构化拒绝，不发生点击', async () => {
  const cases = [
    ['refContract 能力位缺失', (d) => { d.caps = { pageRead: true, act: true }; }],
    ['taskId 缺失', (d) => { delete d.naTaskId; }],
    ['toolUseId 关联缺失', (d) => { d.deliveryCtx = () => ''; }],
    ['swGen 代次缺失', (d) => { d.deliverySwGen = () => ''; }],
  ];
  for (const [label, mutate] of cases) {
    const base = makeDeps();
    const { calls } = base;
    mutate(base.deps);
    const r = await pageClickHandler(base.deps, { ref: '#1' });
    assert.ok(r.isError, `${label}：拒绝`);
    assert.ok(resultText(r).includes('cap-missing'), `${label}：拒绝码写进文案（${resultText(r)}）`);
    assert.equal(calls[PAGE_CLICK_OP].length, 0, `${label}：零点击反向请求（先拒绝后 meta）`);
    assert.equal(calls.asked, 0, `${label}：不弹审批`);
  }
});

// ---- B07① 交付槽：多未决关联拒绝兜底（冻结注释「多未决关联时拒绝」的落点） ----

test('B07 交付槽：先后关联正常换槽；未消费又 arm 不同关联 → 冲突黏住读出为空（fail-closed），reset 才恢复', () => {
  const slot = createDeliverySlot();
  slot.arm('tu-1');
  assert.equal(slot.read(), 'tu-1', '首次关联可读出');
  slot.arm('tu-2');
  assert.equal(slot.read(), 'tu-2', '串行工具换槽：新关联顶掉旧关联（旧关联已被消费语义）');
  slot.arm('tu-3');
  slot.arm('tu-4');
  assert.equal(slot.read(), '', '未消费又 arm 不同关联 → 冲突：读出空串（调用方 naOn=false 走结构化拒绝）');
  slot.arm('tu-4');
  assert.equal(slot.read(), '', '冲突黏住：同 id 重 arm 也不自己恢复（直到本轮 reset）');
  slot.reset();
  assert.equal(slot.read(), '', 'reset 后为空');
  slot.arm('tu-5');
  assert.equal(slot.read(), 'tu-5', 'reset 后可重新关联');
  // R2-06①：一次性消费——读后槽清空，空关联明确失效。旧语义只清 pending 保留 cur，
  // 已消费的旧关联会被喂给下一个没有新关联的工具调用（评审复现：pageClickHandler 照发
  // meta+do 两次反向请求）
  assert.equal(slot.read(), '', '消费后再读 → 空串（一次性消费，旧关联不复用）');
  slot.arm('');
  assert.equal(slot.read(), '', '空 id 不算关联（不复活上一次）');
});

test('R2-06① handler 级：关联被消费后，下一次未 arm 的 page_click 结构化拒绝（cap-missing），零反向请求', async () => {
  const slot = createDeliverySlot();
  slot.arm('tu-1'); // 上一轮工具的关联
  const first = makeDeps();
  first.deps.deliveryCtx = () => slot.read();
  const r1 = await pageClickHandler(first.deps, { ref: '#1' });
  assert.ok(!r1.isError, '第一次调用：读到关联，正常走 meta+do');
  assert.ok(first.calls[PAGE_CLICK_OP].some((c) => c.params?.mode !== 'meta'), '第一次调用：do 反向请求照发');
  const second = makeDeps({ outcome: 'allow' });
  second.deps.deliveryCtx = () => slot.read();
  const r2 = await pageClickHandler(second.deps, { ref: '#1' });
  assert.ok(r2.isError, '第二次调用：槽已消费读出空串 → toolUseId 缺失 → 结构化拒绝');
  assert.ok(resultText(r2).includes('cap-missing'), `拒绝码写进文案（${resultText(r2).slice(0, 80)}）`);
  assert.equal(second.calls[PAGE_CLICK_OP].length, 0, '零 do 反向请求（旧关联不复用，评审复现收口）');
});

// ---- R3-05：关联在任何提前返回前领取——无效调用 / 空关联 / hook 拒绝都显式作废 ----

test('R3-05 交付槽：arm 空 id = 显式作废遗留的未消费关联（评审复现：无效调用遗留 A、arm("") 不作废，下一次合法调用照带 A）', () => {
  const slot = createDeliverySlot();
  slot.arm('tu-a');
  slot.arm(''); // 下一次页面工具调用关联通道缺席（toolUseID 没带到）
  assert.equal(slot.read(), '', '空 id 作废遗留：读出空串（naOn=false / 结构化拒绝），不复活 tu-a');
});

test('R3-05 点击 handler：无效 ref 提前返回作废本次关联——arm 空关联后下一次调用结构化拒绝、零反向请求', async () => {
  const slot = createDeliverySlot();
  slot.arm('tu-a'); // 上一次调用的关联（那次调用参数无效提前返回，没消费）
  const bad = makeDeps();
  bad.deps.deliveryCtx = () => slot.read();
  const rb = await pageClickHandler(bad.deps, { ref: 'abc' });
  assert.ok(rb.isError, '无效 ref 直接报错');
  assert.equal(bad.calls[PAGE_CLICK_OP].length, 0, '无效调用零反向请求');
  slot.arm(''); // 下一次调用：关联通道缺席
  const next = makeDeps();
  next.deps.deliveryCtx = () => slot.read();
  const r2 = await pageClickHandler(next.deps, { ref: '#1' });
  assert.ok(r2.isError && resultText(r2).includes('cap-missing'), `遗留关联已作废 → 结构化拒绝（${resultText(r2).slice(0, 80)}）`);
  assert.equal(next.calls[PAGE_CLICK_OP].length, 0, '零反向请求：tu-a 不得喂给这一次调用');
});

test('R3-05 点击 handler：无效 ref 提前返回不黏下一次——arm 新关联后合法调用照常走且带本次关联', async () => {
  const slot = createDeliverySlot();
  slot.arm('tu-a');
  const bad = makeDeps();
  bad.deps.deliveryCtx = () => slot.read();
  await pageClickHandler(bad.deps, { ref: 'abc' });
  slot.arm('tu-b'); // 下一次合法调用的关联
  const good = makeDeps();
  good.deps.deliveryCtx = () => slot.read();
  const rg = await pageClickHandler(good.deps, { ref: '#1' });
  assert.ok(!rg.isError, `合法调用不被上一次无效调用拖累（冲突黏住退化）（${resultText(rg).slice(0, 80)}）`);
  assert.equal(good.calls[PAGE_CLICK_OP][0]?.params?.na?.toolUseId, 'tu-b', 'meta 反向请求带本次关联');
  assert.equal(good.calls[PAGE_CLICK_OP][1]?.params?.na?.toolUseId, 'tu-b', 'do 反向请求同');
});

test('R3-05 快照 handler：caps 缺位提前返回同样作废本次关联——下一次快照 na 不再带上旧关联（交付登记链不挂假关联）', async () => {
  const slot = createDeliverySlot();
  slot.arm('tu-a');
  const bad = makeDeps({ caps: { pageRead: true } });
  bad.deps.deliveryCtx = () => slot.read();
  const rb = await pageSnapshotHandler(bad.deps, {});
  assert.ok(rb.isError, 'caps 缺位直接报错');
  assert.ok(!bad.calls[PAGE_SNAPSHOT_OP]?.length, '零反向请求');
  slot.arm('');
  const next = makeDeps();
  next.deps.deliveryCtx = () => slot.read();
  const r2 = await pageSnapshotHandler(next.deps, {});
  assert.ok(!r2.isError, '快照只读：关联缺失走旧协议仍可用（fail-closed 由提交缺口兜底）');
  const full = next.calls[PAGE_SNAPSHOT_OP].find((c) => c.params?.mode !== 'meta');
  assert.equal(full?.params?.na, undefined, '空关联已作废：na 不附带（stale toolUseId 不进交付登记链）');
});

test('R3-05 SW 身份门：click / type 两处 do naMode 门对 taskId 同样排除空串（与 toolUseId / swGen 同一规范）', () => {
  const sw = read('src/background/service-worker.js');
  const naModes = sw.match(/const naMode = !!\(na &&[^\n]*/g) || [];
  assert.equal(naModes.length, 2, 'click / type 两处 do 身份门');
  for (const line of naModes) {
    assert.ok(line.includes("String(na.taskId) !== ''"), `taskId 空串排除（空串 taskId 不得算 naMode）：${line.slice(0, 90)}`);
    assert.ok(line.includes("String(na.toolUseId) !== ''") && line.includes("String(na.swGen) !== ''"), '既有字段规范保留');
  }
});

test('点击 handler：结构化明确回执（deterministic）→ 失败文案+K6 错误块；已发未观察（带旧码但不确定）→ 原样转述；桥侧超时 → 不确定措辞', async () => {
  // r43 D6 七层映射反转（TRD §3.4）：仅 e.deterministic === true 判「扩展结构化明确回执」——
  // 旧接线按 e?.code 存在与否分流已废除（注入超时携带旧码不得误判成明确失败，也不降格 stale_ref）
  const refExpired = Object.assign(new Error('ref 已过期（页面可能已重渲染或已跳转），请重新 snapshot_interactive'), {
    code: 'click-failed', navCode: 'stale_ref', reason: 'ref-unknown', deterministic: true, dispatchState: 'not-dispatched',
  });
  const a = await pageClickHandler(makeDeps({ doErr: refExpired }).deps, { ref: '#1' });
  assert.ok(a.isError && resultText(a).startsWith('点击执行失败：'), resultText(a));
  assert.ok(resultText(a).includes('ref 已过期'));
  assert.ok(resultText(a).includes('VELA_NAV_ERROR code=stale_ref reason=ref-unknown'), resultText(a));
  assert.ok(resultText(a).includes('deterministic=true dispatchState=not-dispatched'), resultText(a));
  // 旧码在但不确定（注入超时 / SW 侧未走 navError 的错误）：按已发未观察收口——本体转述 +
  // K6 未知块（r43 R2-12 反转：此前裸文本无块），不加「点击执行失败：」前缀、不冒充明确失败
  const timedOut = Object.assign(new Error(PAGE_CLICK_UNCERTAIN_TEXT), { code: 'exec-timeout' });
  const b = await pageClickHandler(makeDeps({ doErr: timedOut }).deps, { ref: '#1' });
  assert.ok(resultText(b).startsWith(PAGE_CLICK_UNCERTAIN_TEXT), '带旧码但无 deterministic → 本体转述（e?.code 分流已废除）');
  assert.ok(resultText(b).includes('VELA_NAV_ERROR code= reason= message=') && resultText(b).includes('deterministic=false dispatchState=dispatch-unknown'), 'R2-12：带 K6 未知块');
  const plain = await pageClickHandler(makeDeps({ doErr: new Error(PAGE_CLICK_UNCERTAIN_TEXT) }).deps, { ref: '#1' });
  assert.ok(resultText(plain).startsWith(PAGE_CLICK_UNCERTAIN_TEXT) && resultText(plain).includes('VELA_NAV_ERROR'), '无 code → 本体转述 + 未知块（不写「点击执行失败」）');
  const metaErr = Object.assign(new Error('页面不允许扩展访问：https://vela.test/pay'), { code: 'restricted-page' });
  const c = await pageClickHandler(makeDeps({ metaErr }).deps, { ref: '#1' });
  assert.ok(c.isError && resultText(c).startsWith('页面点击失败：'), resultText(c));
});

// ---- 格式化纯函数（给模型看的文本形态）----

test('formatPageSnapshotResult：编号行 / 敏感标注 / 截断尾注 / 空页收口', () => {
  const t = formatPageSnapshotResult({
    title: '表单页', url: 'https://vela.test/f', total: 90, truncated: true,
    items: [
      { n: 1, tag: 'input', role: '', text: '', aria: '', value: '（已隐藏）', note: '这是敏感输入框', path: '#pw' },
      { n: 2, tag: 'a', role: 'link', text: '下一页', aria: '', value: '', path: 'nav > a' },
    ],
  });
  assert.ok(t.includes('页面：表单页（https://vela.test/f）'));
  assert.ok(t.includes('#1 <input> （已隐藏）（这是敏感输入框） | #pw'));
  assert.ok(t.includes('#2 <a role=link> 下一页 | nav > a'));
  assert.ok(t.includes('只列出前 2 个') && t.includes('共 90 个'));
  assert.ok(!formatPageSnapshotResult({ items: [] }).split('\n')[1].includes('#'), '空列表不给编号行');
  const plain = formatPageSnapshotResult({ title: 'x', url: 'u', total: 5, truncated: false, items: [{ n: 1, tag: 'button', text: 'go', aria: '', value: '', path: 'p' }] });
  assert.ok(plain.includes('（可交互元素共 5 个）\n'), '未截断的尾注原样');
});

test('formatPageClickResult：普通点击 / 拦下同页链接注明地址 / 页内锚点 / 等待信号 / 导航失效 / 新标签拦截', () => {
  const base = { before: 'https://vela.test/list', ref: 'omx-2' };
  assert.ok(formatPageClickResult({ ...base, url: 'https://vela.test/list', clicked: '刷新', note: '', heldNav: null, wait: null, navChanged: false, newTabs: { closed: [], extra: 0 } })
    .includes('已点击 刷新（页面：https://vela.test/list）'), '普通点击注明当前页');
  const held = formatPageClickResult({ ...base, url: 'https://vela.test/list', clicked: '详情', heldNav: 'https://vela.test/detail', wait: null, navChanged: false, newTabs: { closed: [], extra: 0 } });
  assert.ok(held.includes('（已拦截同页跳转，当前页保持不动）'), held);
  assert.ok(held.includes('链接地址：https://vela.test/detail'), held);
  assert.ok(held.includes('本轮不代读链接内容'), held);
  const anchor = formatPageClickResult({ ...base, url: 'https://vela.test/list', clicked: '跳到底部', heldNav: 'https://vela.test/list#foot', wait: null, navChanged: false, newTabs: { closed: [], extra: 0 } });
  assert.ok(anchor.includes('页内锚点，无内容要读'), anchor);
  // R3-08：fixture 对齐 wire 回执真实形状（SW do 回执恒带 url）——无页面地址的回执证明不了
  // 结果已定，分类为未知（success 措辞与完整地址出口只属于带证据的确定回执）
  const wOk = formatPageClickResult({ ...base, url: 'https://vela.test/list', clicked: '加载', heldNav: null, wait: { ok: true, ms: 320 }, navChanged: false, newTabs: { closed: [], extra: 0 } });
  assert.ok(wOk.includes('；等待信号已满足'), wOk);
  const wTo = formatPageClickResult({ ...base, url: 'https://vela.test/list', clicked: '加载', heldNav: null, wait: { ok: false, ms: 8000, timeout: true }, navChanged: false, newTabs: { closed: [], extra: 0 } });
  assert.ok(wTo.includes('；等待信号超时（目标内容可能没加载出来）'), wTo);
  const nav = formatPageClickResult({ ...base, url: 'https://vela.test/list', clicked: '下一页', heldNav: null, wait: null, navChanged: true, navTo: 'https://vela.test/list?page=2', newTabs: { closed: [], extra: 0 } });
  assert.ok(nav.includes('本次点击把当前页导航到了 https://vela.test/list?page=2'), nav);
  assert.ok(nav.includes('旧快照序号已失效') && nav.includes('重新 page_snapshot_interactive'), nav);
  const tabs = formatPageClickResult({ ...base, url: 'https://vela.test/list', clicked: '开窗', heldNav: null, wait: null, navChanged: false, newTabs: { closed: ['https://vela.test/pop', 'https://vela.test/pop2'], extra: 1 } });
  assert.ok(tabs.includes('已拦截并关闭新标签页：https://vela.test/pop'), tabs);
  assert.ok(tabs.includes('另有 1 个新标签页多开超上限，已直接关闭'), tabs);
  const sens = formatPageClickResult({ ...base, url: 'https://vela.test/list', clicked: '（已隐藏）', note: '这是敏感输入框', heldNav: null, wait: null, navChanged: false, newTabs: { closed: [], extra: 0 } });
  assert.ok(sens.includes('已点击 （已隐藏）（这是敏感输入框）'), sens);
  assert.ok(formatPageClickResult({ ...base, uncertain: true, clicked: '', heldNav: null, wait: null, navChanged: true, navTo: 'https://vela.test/next', newTabs: { closed: [], extra: 0 } })
    .includes('不能确认点击是否已经生效'), '不确定点击注明状态');
});

test('clickDetail：反查失败两种收口 / 元素行 / 链接说明 / 禁用标注', () => {
  assert.ok(clickDetail({ ref: 'omx-3', element: null }).includes('无法预览目标元素'), '读不到页面');
  assert.ok(clickDetail({ ref: 'omx-3', element: { ok: false } }).includes('快照序号已找不到对应元素'), '序号过期');
  const d = clickDetail({
    ref: 'omx-3',
    element: { tag: 'a', role: 'link', text: '详情', aria: '', value: '', href: 'https://vela.test/detail', link: { href: 'https://vela.test/detail', kind: 'same-tab', inner: false, held: true, dlIgnored: false, sameTab: true }, disabled: false },
  });
  assert.ok(d.includes('目标元素：<a role=link>「详情」'), d);
  assert.ok(d.includes('链接指向：https://vela.test/detail'), d);
  assert.ok(d.includes('同页链接默认拦截跳转'), d);
  const dNav = clickDetail({
    ref: 'omx-3', onSameTab: 'navigate',
    element: { tag: 'a', role: '', text: '下一页', aria: '', value: '', href: 'https://vela.test/p2', link: { href: 'https://vela.test/p2', kind: 'same-tab', inner: false, held: true, dlIgnored: false, sameTab: true }, disabled: false },
  });
  assert.ok(dNav.includes('本次点击将导航当前页到该链接（跳转后旧快照序号失效）'), dNav);
  const dTab = clickDetail({
    ref: 'omx-3',
    element: { tag: 'button', role: '', text: '开新页', aria: '', value: '', href: '', link: { href: 'https://vela.test/pop', kind: 'new-tab', inner: false, held: false, dlIgnored: false, sameTab: false }, disabled: true },
  });
  assert.ok(dTab.includes('链接会在新标签页打开：https://vela.test/pop'), dTab);
  assert.ok(dTab.includes('（该元素当前是禁用状态）'), dTab);
  const dNote = clickDetail({ ref: 'omx-3', element: { tag: 'input', role: '', text: '', aria: '', value: '（已隐藏）', note: '这是敏感输入框', href: '', link: null, disabled: false } });
  assert.ok(dNote.includes('（这是敏感输入框）'), dNote);
});

// ---- 接线结构钉（改接线必须同步改这里）----

test('接线结构钉：claude.js canUseTool 对两个新工具完整名逐个放行（不搞前缀通配）', () => {
  const src = read('bridge/agents/claude.js');
  assert.ok(src.includes("import { PAGE_SNAPSHOT_TOOL_FULL_NAME, PAGE_CLICK_TOOL_FULL_NAME } from './page-act.js'"));
  assert.ok(src.includes('toolName === PAGE_SNAPSHOT_TOOL_FULL_NAME'));
  assert.ok(src.includes('toolName === PAGE_CLICK_TOOL_FULL_NAME'));
  assert.ok(src.includes('toolName === PAGE_TOOL_FULL_NAME'), '既有读页放行保留');
});

test('接线结构钉：client.js page.snapshot / page.click 反向请求分支（转发 SW，D6 错误协议入口）', () => {
  const src = read('src/agent/client.js');
  assert.ok(src.includes("m.op === 'page.snapshot' || m.op === 'page.click'"));
  assert.ok(src.includes("type: m.op === 'page.snapshot' ? 'om:page-snapshot' : 'om:page-click'"));
  assert.ok(src.includes('后台没有回应页面操作'), 'SW 刚回收的兜底文案');
  // 既有分支原样（page-read 单测钉住的串逐字保留）
  assert.ok(src.includes("m.op !== 'page.read'"));
  assert.ok(src.includes("type: 'om:read-active-page'"));
  // r43 D6：错误回执走 navErrorPayload（旧 code/message 形状不动，K6 字段加法；e?.code 存在性 fallback 废除）
  assert.ok(src.includes('navErrorPayload(e)'));
});

test('接线结构钉：SW om:page-snapshot / om:page-click 处理端（页内核复用 / 预算 / 护栏）', () => {
  const src = read('src/background/service-worker.js');
  assert.ok(src.includes("msg?.type === 'om:page-snapshot'"));
  assert.ok(src.includes("msg?.type === 'om:page-click'"));
  assert.ok(src.includes('pageSnapshotForAgent'));
  assert.ok(src.includes('pageClickForAgent'));
  assert.ok(src.includes('guardNewTabsBlock'));
  assert.ok(src.includes('snapInteractive, clickByRef, waitSignal, pageFacts') || src.includes('snapInteractive, clickByRef, typeByRef, waitSignal, pageFacts'), '页内核从 injected.js 复用（r41 起 import 清单加法加 typeByRef）');
  // r43 B04：契约 do 注入带身份复核载荷 + identityStrict/sensitiveHardReject 独立布尔 + documentId 定点（旧两参形状已升级）
  assert.ok(src.includes('args: clickArgs'), 'clickByRef 契约注入走组装好的 args（expect+双布尔）');
  assert.ok(src.includes('[ref, suppressNav, clickExpect, true, false]'), 'clickByRef 五参硬化形状（identityStrict=true / sensitiveHardReject=false）');
  assert.ok(src.includes('documentIds: [String(nv.documentId)]'), 'documentId 在场时注入定点到快照看到的主帧文档');
  assert.ok(src.includes("tab.active !== true || !tab.windowId"), 'do 前核对仍是活动标签');
  // r43 D6 七层映射反转：click/type 路径的旧 e.code 赋值改走 navError（K6 字段加法钉死）；
  // read/shot 两条读类路径不在 D 包范围，旧形状保留（tab-inactive=shot、restricted-page=read）
  assert.ok(src.includes("e.code = 'tab-inactive'"), 'shot 路径保留旧形状（不在 D 包七层映射范围）');
  assert.ok(src.includes("e.code = 'restricted-page'"), 'read 路径保留旧形状（不在 D 包七层映射范围）');
  assert.ok(src.includes('const PAGE_ACT_EXEC_BUDGET_MS = 8000'));
  assert.ok(src.includes('const PAGE_ACT_NAV_GRACE_MS = 600'));
  assert.ok(src.includes("navError('click-failed'"), 'click do 明确失败改走 navError（K6 stale_ref/ref-unknown）');
  assert.ok(src.includes("navError('tab-gone', '目标标签页已关闭或不存在'"), 'do tab-gone 改走 navError');
  // R3-07：click / type 两条 do 路径的回执分类统一走 classifyReceipt（与 LLM 侧同一次序：
  // 未知标志 / 缺失结果 / 矛盾字段 → 未知收口；明确 ok:false + 已知拒绝才确定性失败）
  assert.ok((src.match(/classifyReceipt\(/g) || []).length >= 2, 'click 与 type 两处消费点都走统一分类函数（R3-07）');
  assert.ok(src.includes("from '../llm/nav-contracts.js'") && src.includes('classifyReceipt'), '分类函数从契约单一源 import');
});

test('接线结构钉：server.js requestExt 的 failText 加法可选参数（缺省保既有文案逐字节）', () => {
  const src = read('bridge/server.js');
  assert.ok(src.includes('function requestExt(ws, op, params = {}, timeoutMs = PAGE_READ_TIMEOUT_MS, failText = null)'));
  assert.ok(src.includes("failText || '与扩展的连接已断开，无法读取页面'"));
  assert.ok(src.includes('requestExt: (op, params, timeoutMs, failText) => requestExt(ws, op, params, timeoutMs, failText)'), '注入转发加法参数');
  assert.ok(src.includes('扩展没有在 ${Math.round(timeoutMs / 1000)} 秒内回应页面读取'), '缺省超时文案逐字节保留');
});

test('page-tool.js 装配：server 版本取 PAGE_ACT_SERVER_VERSION，act 位进 parseCaps，单向 import', () => {
  const src = read('bridge/agents/page-tool.js');
  assert.ok(src.includes('version: PAGE_ACT_SERVER_VERSION'));
  // r41：page_type 同挂本 server（装配串加法扩充，原串不再逐字）
  assert.ok(src.includes('tools: [readPage, ...createPageActTools(deps), ...createPageTypeTools(deps)]'));
  assert.ok(src.includes('act: caps?.[PAGE_ACT_CAP] === true'));
  assert.ok(src.includes("from './page-act.js'"));
  const act = read('bridge/agents/page-act.js');
  assert.ok(!act.includes("from './page-tool.js'"), 'page-act 不回头 import page-tool（防环）');
});

// ---------- R3-08：桥侧回执可信性单一分类源——单标志未知 / 空回执不再漏成成功文案与地址 ----------

test('R3-08 点击 handler：单标志 dispatch-unknown 回执（缺 uncertain）——isError + K6 未知块，禁成功措辞，url / heldNav / navTo / newTabs.closed 四出口零回显', async () => {
  const { deps } = makeDeps({
    click: {
      url: 'https://a.test/page?q=URL-SENTINEL', before: 'https://a.test/page', clicked: 'omx-1', note: '',
      heldNav: 'https://a.test/held?q=HELD-SENTINEL',
      dispatchState: 'dispatch-unknown',
      navChanged: true, navTo: 'https://pay.test/next?q=NAV-SENTINEL',
      newTabs: { closed: ['https://pay.test/pop?q=TAB-SENTINEL'], extra: 0 },
    },
  });
  const r = await pageClickHandler(deps, { ref: '#1' });
  assert.equal(r.isError, true, '单标志未知回执 isError（R3-08 复现表第一行：修复前「已点击」+ 完整地址）');
  const t = resultText(r);
  assert.ok(!t.includes('已点击'), '禁成功措辞（展示层判定与 handler / hold 结算同一分类源）');
  for (const s of ['URL-SENTINEL', 'HELD-SENTINEL', 'NAV-SENTINEL', 'TAB-SENTINEL']) {
    assert.ok(!t.includes(s), `动态地址出口零回显：${s}`);
  }
  assert.ok(t.includes('点击已发出'), '未知回执走不确定措辞分支');
  assert.ok(t.includes('deterministic=false dispatchState=dispatch-unknown'), 'K6 未知块照旧');
  assert.ok(t.includes('导航到了 https://pay.test'), '导航事实保留（地址只留 origin）');
  assert.ok(t.includes('已拦截并关闭新标签页：https://pay.test'), '拦截事实保留（地址只留 origin）');
});

test('R3-08 点击 handler：空回执 {}（传输层 result ?? {} 兜底）——按未知收口：isError + K6 块 + 禁成功措辞，hold 记录保持', async () => {
  const store = createHoldStore();
  const { deps } = makeDeps({ click: {} });
  deps.holds = { store, taskId: 'b-test' };
  const r = await pageClickHandler(deps, { ref: '#1' });
  assert.equal(r.isError, true, '空回执不以成功形状返回（修复前「已点击」成功形状）');
  const t = resultText(r);
  assert.ok(!t.includes('已点击'), '禁成功措辞');
  assert.ok(t.includes('deterministic=false dispatchState=dispatch-unknown'), '空回执带 K6 未知块');
  assert.equal(store.holdsForTask('b-test').length, 1, 'hold 保持（修复前正常回执分支 settle cleared 解除）');
});

test('R3-08 点击 handler：确定回执（带页面地址证据）照旧成功措辞 + 完整地址 + hold 结算解除——单一分类源不误伤成功面', async () => {
  const store = createHoldStore();
  const { deps } = makeDeps({
    click: {
      url: 'https://a.test/page?q=可见参数', before: 'https://a.test/page', clicked: '保存', note: '',
      heldNav: null, wait: null, navChanged: false, newTabs: { closed: [], extra: 0 },
    },
  });
  deps.holds = { store, taskId: 'b-test' };
  const r = await pageClickHandler(deps, { ref: '#1' });
  assert.ok(!r.isError, '确定回执保持成功形状');
  const t = resultText(r);
  assert.ok(t.includes('已点击 保存'), '成功措辞');
  assert.ok(t.includes('（页面：https://a.test/page?q=可见参数）'), '确定回执完整地址（脱敏只给未知回执）');
  assert.equal(store.holdsForTask('b-test').length, 0, '确定回执解除 hold（既有结算路径保持）');
});

test('R4-06 点击 handler：地址证据 + 错误字段 / 冲突分发状态（评审复现表第三、四行）——不再漏成成功，isError + 哨兵零回显 + hold 保持', async () => {
  for (const conflict of [{ error: 'identity-changed' }, { dispatchState: 'not-dispatched' }]) {
    const store = createHoldStore();
    const { deps } = makeDeps({
      click: {
        url: 'https://a.test/page?q=URL-SENTINEL', before: 'https://a.test/page', clicked: '保存', note: '',
        heldNav: null, wait: null, navChanged: false, newTabs: { closed: [], extra: 0 },
        ...conflict,
      },
    });
    deps.holds = { store, taskId: 'b-test' };
    const r = await pageClickHandler(deps, { ref: '#1' });
    assert.equal(r.isError, true, `isError（${JSON.stringify(conflict)}：修复前「已点击」成功形状）`);
    const t = resultText(r);
    assert.ok(!t.includes('已点击'), '禁成功措辞');
    assert.ok(!t.includes('URL-SENTINEL'), '查询串哨兵零回显（未知回执动态地址只留 origin）');
    assert.ok(t.includes('deterministic=false dispatchState=dispatch-unknown'), 'K6 未知块照旧');
    assert.equal(store.holdsForTask('b-test').length, 1, 'hold 保持（修复前按成功 settle cleared 解除）');
  }
});
