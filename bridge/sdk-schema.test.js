// SDK 鸭子 schema 回归测试（r42 真机故障修复）：node sdk-schema.test.js
// 打真 SDK（@anthropic-ai/claude-agent-sdk，不 stub）：真 createSdkMcpServer + 真 tool() 注册
// page-act.js / page-type.js 的鸭子 schema（createPageReadMcpServer 生产装配路径），钉死：
//   注册判定与运行时判定解耦——SDK 注册只查 typeof safeParse，运行时 McpServer.validateToolInput
//   对无 _zod 标记的 schema 走 await schema.safeParseAsync(args)（SDK 0.3.300 实证）。
//   r42 前鸭子 schema 只有 parse + safeParse → 注册能过、每次调用必抛 TypeError
//  （"safeParseAsync is not a function"，1.21.0 / 1.22.0 两次真机任务失败同因）。
// 覆盖：
//   四个工具注册后的 schema 三方法齐备（parse / safeParse / safeParseAsync）
//   validateToolInput 正例不抛异常、原样透传入参；负例得到 InvalidParams（code -32602）
//   而非 TypeError，错误文本含 "Invalid arguments for tool" 与中文参数说明
//   真 tools/call 请求处理器全链路（validateToolInput → executeToolHandler）：handler 可达，
//   无 caps 时干净中文不支持文案（isError 结果），带假反向应答时正常快照文本（非 isError）
//   泵存活钉（P1-1 结论）：损坏版鸭子 schema 复制品（无 safeParseAsync）经真 tools/call 反复
//   调用 → 每次转成 isError 工具结果（不炸泵），健壮工具随后照常执行
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { PAGE_SERVER_NAME, PAGE_TOOL_NAME, createPageReadMcpServer } from './agents/page-tool.js';
import { PAGE_TYPE_TOOL_NAME, PAGE_TYPE_UNSUPPORTED_TEXT } from './agents/page-type.js';
import {
  PAGE_SNAPSHOT_TOOL_NAME,
  PAGE_CLICK_TOOL_NAME,
  PAGE_ACT_UNSUPPORTED_TEXT,
  PAGE_SNAPSHOT_OP,
} from './agents/page-act.js';

const assert = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) process.exitCode = 1;
};
const resultText = (r) => (r?.content?.[0]?.text ?? '');

// 生产装配路径：真 createSdkMcpServer + 真 tool() + 真鸭子 schema（page-act/page-type 内部构造）
// r43 B 包：读页走字符串审批（onPermission），点击 / 输入 / 快照走 grant 通道（onPermissionWithGrant
// + consumeGrant）——假依赖两条通道都给（onPermission 缺位会让 read_current_page 拒答）
const server = createPageReadMcpServer({
  caps: { pageRead: true, act: true, type: true },
  requestExt: async () => ({}),
  onPermission: async () => 'allow',
  onPermissionWithGrant: async () => ({ ok: true, grantTicket: 'g-schema' }),
  consumeGrant: () => true,
});
const inst = server.instance;
const TOOL_NAMES = [PAGE_TOOL_NAME, PAGE_SNAPSHOT_TOOL_NAME, PAGE_CLICK_TOOL_NAME, PAGE_TYPE_TOOL_NAME];
const registered = (name) => inst._registeredTools[name];

// ---- 1. 注册后的 schema 三方法齐备（运行时 safeParseAsync 判定的前提）----
{
  const DUCK_TOOLS = [PAGE_SNAPSHOT_TOOL_NAME, PAGE_CLICK_TOOL_NAME, PAGE_TYPE_TOOL_NAME];
  for (const name of TOOL_NAMES) {
    const s = registered(name)?.inputSchema;
    assert(`${name} 已注册`, !!s);
    assert(`${name} schema 三方法齐备`, typeof s?.parse === 'function' && typeof s?.safeParse === 'function'
      && typeof s?.safeParseAsync === 'function',
    `parse:${typeof s?.parse} safeParse:${typeof s?.safeParse} safeParseAsync:${typeof s?.safeParseAsync}`);
  }
  // 鸭子 schema（page-act/page-type 构造的普通对象）无 _zod 标记——运行时走 safeParseAsync 分支；
  // read_current_page 的空 raw shape 在 tool() 注册时被 SDK 转成真 Zod 对象（带 _zod）——
  // r42 前就不受影响的原因，钉住这个差别
  for (const name of DUCK_TOOLS) {
    assert(`${name} 是鸭子 schema（无 _zod 标记）`, !registered(name)?.inputSchema?._zod);
  }
  assert('read_current_page 是真 Zod schema（带 _zod，r42 前就不受影响）', !!registered(PAGE_TOOL_NAME)?.inputSchema?._zod);
  assert('server 注册面恰为四个页面工具', Object.keys(inst._registeredTools).sort().join(',')
    === TOOL_NAMES.slice().sort().join(','), Object.keys(inst._registeredTools).join(','));
  assert('server 名为 vela-page', PAGE_SERVER_NAME === 'vela-page');
}

// ---- 2. validateToolInput 正例：不抛异常，入参原样透传 ----
{
  // S1（Codex R1）：透传断言从「非空对象」收紧——只判非空对象时丢成 {} 也能过。
  // 改为逐字段深比较；鸭子 schema 的 settle 原样透传（data === input），三个鸭子工具
  // 额外钉引用相等（不改写、不丢键），read_current_page 走真 Zod 解析只比深比较
  const deepEq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const DUCK = new Set([PAGE_SNAPSHOT_TOOL_NAME, PAGE_CLICK_TOOL_NAME, PAGE_TYPE_TOOL_NAME]);
  const cases = [
    [PAGE_SNAPSHOT_TOOL_NAME, {}],
    [PAGE_SNAPSHOT_TOOL_NAME, { max_items: 5 }],
    [PAGE_CLICK_TOOL_NAME, { ref: '#3' }],
    [PAGE_TYPE_TOOL_NAME, { ref: '#3', text: '你好' }],
    [PAGE_TOOL_NAME, {}],
  ];
  for (const [name, args] of cases) {
    let r = null, thrown = null;
    try { r = await inst.validateToolInput(registered(name), args, name); } catch (e) { thrown = e; }
    assert(`validateToolInput 正例透传原样：${name} ${JSON.stringify(args)}`,
      !thrown && deepEq(r, args) && (DUCK.has(name) ? r === args : true),
      thrown ? `${thrown.constructor.name}: ${thrown.message}` : `返回 ${JSON.stringify(r)}${r === args ? '（引用相等）' : ''}`);
  }
}

// ---- 3. validateToolInput 负例：InvalidParams 错误文本，而非 TypeError ----
{
  const cases = [
    [PAGE_SNAPSHOT_TOOL_NAME, 'not-an-object'],
    [PAGE_SNAPSHOT_TOOL_NAME, null],
    [PAGE_CLICK_TOOL_NAME, 42],
    [PAGE_CLICK_TOOL_NAME, ['array']],
    [PAGE_TYPE_TOOL_NAME, 'string'],
  ];
  for (const [name, args] of cases) {
    let thrown = null;
    try { await inst.validateToolInput(registered(name), args, name); } catch (e) { thrown = e; }
    const msg = String(thrown?.message || '');
    assert(`负例 InvalidParams 而非 TypeError：${name} ${JSON.stringify(args)}`,
      thrown !== null
      && thrown instanceof TypeError === false
      && thrown.code === -32602
      && msg.includes('Invalid arguments for tool')
      && !msg.includes('safeParseAsync is not a function'),
    thrown ? `${thrown.constructor.name} code=${thrown.code}: ${msg.slice(0, 120)}` : '未抛错');
  }
  // 中文参数说明进错误文本（模型可转述给用户）
  let e1 = null;
  try { await inst.validateToolInput(registered(PAGE_SNAPSHOT_TOOL_NAME), 'bad', PAGE_SNAPSHOT_TOOL_NAME); } catch (e) { e1 = e; }
  assert('负例错误文本带中文参数说明', e1 && String(e1.message).includes('参数必须是一个对象'));
}

// ---- 4. 真 tools/call 请求处理器全链路：handler 可达 ----
{
  const callHandler = inst.server._requestHandlers.get('tools/call');
  assert('tools/call 请求处理器已注册', typeof callHandler === 'function');
  const call = (name, args) => callHandler({ method: 'tools/call', params: { name, arguments: args } }, {});

  // 无 caps 的 server：handler 可达且返回干净中文不支持文案（P0-3 探针断言的进程内对照）
  const bare = createPageReadMcpServer({ caps: {}, requestExt: async () => ({}), onPermission: async () => 'allow', onPermissionWithGrant: async () => ({ ok: true, grantTicket: 'g-bare' }), consumeGrant: () => true });
  const bareCall = bare.instance.server._requestHandlers.get('tools/call');
  const r1 = await bareCall({ method: 'tools/call', params: { name: PAGE_SNAPSHOT_TOOL_NAME, arguments: {} } }, {});
  assert('无 caps：handler 可达，干净中文不支持文案（非 safeParseAsync 崩溃）',
    r1.isError === true && resultText(r1) === PAGE_ACT_UNSUPPORTED_TEXT && !resultText(r1).includes('safeParseAsync'),
    resultText(r1).slice(0, 80));
  const r2 = await bareCall({ method: 'tools/call', params: { name: PAGE_TYPE_TOOL_NAME, arguments: { ref: '#1', text: 'x' } } }, {});
  assert('无 caps：page_type 同款干净文案', r2.isError === true && resultText(r2).includes('不支持') && resultText(r2) === PAGE_TYPE_UNSUPPORTED_TEXT
    && resultText(r2) !== '' && !resultText(r2).includes('safeParseAsync'), resultText(r2).slice(0, 60));

  // 带假反向应答：正例全链路（确认→读快照→格式化文本），handler 真正执行
  const calls = { meta: 0, full: 0 };
  const full = createPageReadMcpServer({
    caps: { pageRead: true, act: true, type: true },
    requestExt: async (op, params) => {
      if (op !== PAGE_SNAPSHOT_OP) throw new Error(`unexpected op ${op}`);
      if (params?.mode === 'meta') { calls.meta += 1; return { url: 'https://vela.test/p', title: '快照页', tabId: 7 }; }
      if (params?.mode === 'full') {
        calls.full += 1;
        assert('full 阶段钉住 meta 的 tabId', params?.tabId === 7);
        return { url: 'https://vela.test/p', title: '快照页', total: 2, items: [{ n: 1, tag: 'a', text: '链接一', path: 'body>a' }] };
      }
      throw new Error(`unexpected mode ${params?.mode}`);
    },
    onPermission: async () => 'allow',
    onPermissionWithGrant: async (req, ids) => {
      calls.grant = (calls.grant || 0) + 1;
      calls.grantIds = ids;
      return { ok: true, grantTicket: 'g-full' };
    },
    consumeGrant: (ticket, expected) => {
      calls.consume = (calls.consume || 0) + 1;
      calls.consumeExpected = expected;
      return true;
    },
  });
  const fullCall = full.instance.server._requestHandlers.get('tools/call');
  const r3 = await fullCall({ method: 'tools/call', params: { name: PAGE_SNAPSHOT_TOOL_NAME, arguments: {} } }, {});
  assert('正例全链路：快照文本返回（非 isError）', !r3.isError && resultText(r3).includes('页面：快照页')
    && resultText(r3).includes('#1 <a> 链接一') && resultText(r3).includes('page_click'), resultText(r3).slice(0, 60));
  assert('正例全链路：meta→full 各恰一次', calls.meta === 1 && calls.full === 1);
  // r43 B 包：快照走 grant 通道——授权恰一次、核销恰一次，且带 meta 的 tabId
  assert('正例全链路：grant 授权 + 核销各恰一次', calls.grant === 1 && calls.consume === 1);
  assert('正例全链路：票据核对带 tabId=7', calls.consumeExpected?.tabId === 7);
}

// ---- 5. 泵存活钉（P1-1 实证结论）：损坏版复制品不炸请求泵 ----
// 注册判定（typeof safeParse）与运行时判定（safeParseAsync）解耦的对照面：无 safeParseAsync
// 的鸭子 schema 每次调用转成 isError 工具结果（SDK 的 tools/call catch 兜住 TypeError），
// 同 server 上健壮工具随后照常执行——r42 转录里两次 safeParseAsync 错误后对话继续与此一致。
{
  function brokenDuckSchema() {
    const validate = (input) => (input !== null && typeof input === 'object' && !Array.isArray(input))
      ? { ok: true, value: input }
      : { ok: false, message: '参数必须是一个对象' };
    return {
      parse(i) { const r = validate(i); if (!r.ok) throw new Error(r.message); return r.value; },
      safeParse(i) { const r = validate(i); return r.ok ? { success: true, data: r.value } : { success: false, error: { issues: [{ message: r.message }] } }; },
    };
  }
  const s2 = createSdkMcpServer({
    name: 'vela-pump-pin',
    version: '0.0.0-pin',
    tools: [
      tool('broken_tool', '损坏版鸭子 schema（无 safeParseAsync）', brokenDuckSchema(), async () => ({ content: [{ type: 'text', text: 'BROKEN-REACHED' }] })),
      tool('healthy_tool', '健壮工具（空 raw shape）', {}, async () => ({ content: [{ type: 'text', text: 'HEALTHY-OK' }] })),
    ],
  });
  const brokenCall = s2.instance.server._requestHandlers.get('tools/call');
  const call = (name, args) => brokenCall({ method: 'tools/call', params: { name, arguments: args } }, {});
  for (let i = 1; i <= 2; i++) {
    const r = await call('broken_tool', {});
    assert(`泵存活钉 ${i}/2：TypeError 转成 isError 工具结果（不炸泵）`,
      r.isError === true && resultText(r).includes('safeParseAsync is not a function'),
      resultText(r).slice(0, 60));
  }
  const ok = await call('healthy_tool', {});
  assert('泵存活钉：两次 TypeError 后健壮工具照常执行', !ok.isError && resultText(ok) === 'HEALTHY-OK', resultText(ok));
}
console.log('sdk-schema.test.js 完成');
