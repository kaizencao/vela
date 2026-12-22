// 读页工具单元测试（r33）：node page-tool.test.js
// 纯函数 + handler 各路径（依赖注入假件，不开服务器、不开浏览器）：
//   截断（50k 边界 / 代理对不劈半 / 短文本不截）
//   caps 解析（true / 缺失 / 类型不对 / PAGE_READ_CAP 拼写）
//   结果文本（头部两行 / 空正文兜底 / truncated 标注）
//   handler：无 caps 不问不读直接报错；meta→恰一次确认→拒绝→明确中文错误；允许→带 tabId 全读；
//            meta 失败不问；full 失败报错；超长正文带截断标注
//   MCP server 形状（type/name/完整工具名）
import {
  PAGE_SERVER_NAME, PAGE_TOOL_NAME, PAGE_TOOL_FULL_NAME, PAGE_READ_OP,
  PAGE_READ_MAX_CODEPOINTS, PAGE_READ_TIMEOUT_MS, PAGE_READ_CAP,
  parseCaps, truncateCodepoints, formatPageReadResult, PAGE_READ_DENIED_TEXT,
  PAGE_READ_UNSUPPORTED_TEXT, readCurrentPageHandler, createPageReadMcpServer,
} from './agents/page-tool.js';

const assert = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) process.exitCode = 1;
};

// ---- 截断 ----
{
  const r = truncateCodepoints('你好', 10);
  assert('短文本不截断', r.text === '你好' && r.truncated === false);
  const exactly = 'x'.repeat(PAGE_READ_MAX_CODEPOINTS);
  const re = truncateCodepoints(exactly);
  assert('恰好 50k 不截断', re.truncated === false && re.text.length === 50000);
  const over = 'y'.repeat(50001);
  const ro = truncateCodepoints(over);
  assert('50k+1 截到 50k 且标注', ro.truncated === true && ro.text.length === 50000);
  const aEmoji = 'a'.repeat(49999) + '😀'; // 切口正好落在代理对中间（high 在 49999）
  const ra = truncateCodepoints(aEmoji);
  assert('代理对不劈半', ra.truncated === true && ra.text.length === 49999
    && !/[\uD800-\uDFFF]$/.test(ra.text));
  const pairOnly = '😀'.repeat(30000); // 切口落在两对之间：两半都完整，不收刀
  const rp = truncateCodepoints(pairOnly);
  assert('切口在代理对之间不收刀', rp.truncated === true && rp.text.length === 50000
    && /[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(rp.text));
  const r0 = truncateCodepoints(null);
  assert('null 归一为空串', r0.text === '' && r0.truncated === false);
  const r2 = truncateCodepoints('abcdef', 3);
  assert('自定义上限', r2.text === 'abc' && r2.truncated === true);
}

// ---- caps ----
{
  assert('caps true 判支持', parseCaps({ pageReadV1: true }).pageRead === true);
  assert('caps 缺失判不支持', parseCaps(undefined).pageRead === false && parseCaps(null).pageRead === false);
  assert('caps 值不对判不支持', parseCaps({ pageReadV1: 'yes' }).pageRead === false
    && parseCaps({ pageReadV1: 1 }).pageRead === false);
  assert('多余字段忽略', parseCaps({ pageReadV1: true, future: 123 }).pageRead === true);
  assert('PAGE_READ_CAP 拼写', PAGE_READ_CAP === 'pageReadV1');
}

// ---- 结果文本 ----
{
  const t = formatPageReadResult({ url: 'https://a.example/b', title: '标题', text: '正文', truncated: false });
  assert('头部两行', t.startsWith('页面地址：https://a.example/b\n页面标题：标题\n\n正文'));
  assert('未截断无标注', !t.includes('截断'));
  const tt = formatPageReadResult({ url: '', title: '', text: '   ', truncated: false });
  assert('空正文兜底文案', tt.includes('（页面没有可见正文）') && tt.includes('页面地址：（未知）'));
  const tn = formatPageReadResult({ url: 'u', title: 't', text: 'x'.repeat(50000), truncated: true });
  assert('截断标注含 50000', tn.includes('50000') && tn.includes('截断') && tn.includes('不是全文'));
}

// ---- handler（假依赖）----
function makeDeps({ caps = { pageRead: true }, meta = { url: 'https://example.test/page', title: '例页', tabId: 42 }, full = { url: 'https://example.test/page', title: '例页', text: '页面正文', truncated: false }, metaErr = null, fullErr = null, outcome = 'allow' } = {}) {
  const calls = { meta: 0, full: 0, asked: 0, fullParams: [] };
  const deps = {
    caps,
    requestExt: async (op, params) => {
      if (op !== PAGE_READ_OP) throw new Error(`unexpected op ${op}`);
      if (params?.mode === 'meta') {
        calls.meta += 1;
        if (metaErr) throw metaErr;
        return meta;
      }
      if (params?.mode === 'full') {
        calls.full += 1;
        calls.fullParams.push(params);
        if (fullErr) throw fullErr;
        return full;
      }
      throw new Error(`unexpected mode ${params?.mode}`);
    },
    onPermission: async (req) => {
      calls.asked += 1;
      calls.askReq = req;
      return outcome;
    },
  };
  return { deps, calls };
}
const resultText = (r) => (r?.content?.[0]?.text ?? '');

{
  const { deps, calls } = makeDeps({ caps: null });
  const r = await readCurrentPageHandler(deps, {});
  assert('无 caps 直接报错', r.isError === true && resultText(r).includes('pageReadV1') && resultText(r).includes('不支持'));
  assert('无 caps 不问不读', calls.asked === 0 && calls.meta === 0 && calls.full === 0);
  assert('无 caps 文案让用户更新扩展', resultText(r).includes('更新 Vela 扩展'));
}
{
  const { deps, calls } = makeDeps();
  const r = await readCurrentPageHandler(deps, {});
  assert('成功路径非错误', !r.isError);
  assert('恰一次确认', calls.asked === 1);
  assert('确认卡展示目标页地址', calls.askReq?.title === PAGE_TOOL_NAME && calls.askReq?.detail === 'https://example.test/page');
  assert('确认后带 tabId 全读', calls.full === 1 && calls.fullParams[0]?.tabId === 42);
  assert('结果带地址标题正文', resultText(r).includes('页面地址：https://example.test/page')
    && resultText(r).includes('页面标题：例页') && resultText(r).includes('页面正文'));
  assert('meta 先于确认', calls.meta === 1);
}
{
  const { deps, calls } = makeDeps({ outcome: 'deny' });
  const r = await readCurrentPageHandler(deps, {});
  assert('拒绝返回明确中文错误', r.isError === true && resultText(r) === PAGE_READ_DENIED_TEXT
    && resultText(r).includes('拒绝'));
  assert('拒绝后不读正文', calls.full === 0);
}
{
  const { deps, calls } = makeDeps({ metaErr: new Error('连接断了') });
  const r = await readCurrentPageHandler(deps, {});
  assert('meta 失败不问确认', calls.asked === 0 && r.isError === true && resultText(r).includes('读取当前页面失败'));
}
{
  const { deps } = makeDeps({ fullErr: new Error('目标标签页已关闭或不存在') });
  const r = await readCurrentPageHandler(deps, {});
  assert('full 失败报错给模型', r.isError === true && resultText(r).includes('目标标签页已关闭或不存在'));
}
{
  const { deps } = makeDeps({ full: { url: 'u', title: 't', text: 'z'.repeat(60000), truncated: false } });
  const r = await readCurrentPageHandler(deps, {});
  assert('超长正文桥侧复核截断并标注', !r.isError && resultText(r).includes('已截断')
    && resultText(r).includes('页面地址：u'));
}

// ---- MCP server 形状 ----
{
  assert('完整工具名拼写', PAGE_TOOL_FULL_NAME === 'mcp__vela-page__read_current_page');
  assert('op 名拼写', PAGE_READ_OP === 'page.read');
  assert('超时 12s', PAGE_READ_TIMEOUT_MS === 12000);
  const s = createPageReadMcpServer(makeDeps().deps);
  assert('server 类型与名', s.type === 'sdk' && s.name === PAGE_SERVER_NAME);
  const entry = s.instance?._registeredTools?.[PAGE_TOOL_NAME];
  assert('工具已注册', !!entry && typeof entry.handler === 'function');
}

console.log('page-tool.test.js 完成');
