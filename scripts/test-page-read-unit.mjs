// agent 读页（r33）扩展侧单元测试（node:test，不开浏览器）：
//   src/agent/page-read.js    受限页判定 / 50k codepoint 截断 / 错误文案
//   src/agent/protocol.js     helloCaps（caps 加法协商）与 PAGE_READ_CAP 拼写
//   双份一致性                  bridge/agents/page-tool.js 与 src/agent/page-read.js 的
//                             truncateCodepoints 逐字节同一算法（private-address 双份同款先例）
//   接线结构钉                  client.js 反向请求分支 / SW 处理端 / bridge server 通道 /
//                             claude.js 放行与挂载 / compose.js F8 身份澄清，各关键串在场
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { truncateCodepoints, isRestrictedPageUrl, restrictedPageMessage, PAGE_READ_MAX_CODEPOINTS } from '../src/agent/page-read.js';
import { helloCaps, PAGE_READ_CAP, EXT_PROTOCOL_VERSION } from '../src/agent/protocol.js';
import { truncateCodepoints as bridgeTruncate, PAGE_READ_MAX_CODEPOINTS as BRIDGE_MAX, PAGE_READ_CAP as BRIDGE_CAP } from '../bridge/agents/page-tool.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(`${root}${p}`, 'utf8');

test('50k codepoint 截断（扩展侧）', () => {
  const r = truncateCodepoints('你好', 10);
  assert.deepEqual(r, { text: '你好', truncated: false });
  assert.equal(truncateCodepoints('x'.repeat(50000)).truncated, false);
  const over = truncateCodepoints('y'.repeat(50001));
  assert.equal(over.truncated, true);
  assert.equal(over.text.length, 50000);
  // 代理对不劈半：切口在代理对中间时回收 1 位
  const split = truncateCodepoints('a'.repeat(49999) + '😀');
  assert.equal(split.truncated, true);
  assert.equal(split.text.length, 49999);
  assert.ok(!/[\uD800-\uDFFF]$/.test(split.text));
  // 切口落在两对之间：整对完整，不收刀
  const between = truncateCodepoints('😀'.repeat(30000));
  assert.equal(between.text.length, 50000);
  assert.ok(/[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(between.text));
  assert.deepEqual(truncateCodepoints(null), { text: '', truncated: false });
  assert.deepEqual(truncateCodepoints('abcdef', 3), { text: 'abc', truncated: true });
});

test('受限页判定：只放行 http/https/file（WebStore 内含禁）', () => {
  assert.equal(isRestrictedPageUrl('https://example.com/a?b=1'), false);
  assert.equal(isRestrictedPageUrl('http://example.com/'), false);
  assert.equal(isRestrictedPageUrl('file:///D:/doc.html'), false);
  assert.equal(isRestrictedPageUrl('chrome://newtab'), true);
  assert.equal(isRestrictedPageUrl('chrome://settings/'), true);
  assert.equal(isRestrictedPageUrl('about:blank'), true);
  assert.equal(isRestrictedPageUrl('about:srcdoc'), true);
  assert.equal(isRestrictedPageUrl('edge://extensions'), true);
  assert.equal(isRestrictedPageUrl('view-source:https://example.com'), true);
  assert.equal(isRestrictedPageUrl('devtools://devtools/bundle'), true);
  assert.equal(isRestrictedPageUrl('https://chromewebstore.google.com/detail/x/abc'), true);
  assert.equal(isRestrictedPageUrl('https://chrome.google.com/webstore/category/extensions'), true);
  assert.equal(isRestrictedPageUrl('https://chrome.google.com/'), false); // 非 webstore 路径不限
  assert.equal(isRestrictedPageUrl(''), true);
  assert.equal(isRestrictedPageUrl('not a url'), true);
});

test('受限页错误文案含页面地址（PRD F6）', () => {
  const m = restrictedPageMessage('chrome://settings/');
  assert.ok(m.includes('chrome://settings/'));
  assert.ok(m.includes('无法读取当前页面'));
  assert.ok(restrictedPageMessage('').includes('（地址未知）'));
});

test('helloCaps：caps 加法协商（桥 parseCaps 只认 === true 的已知字段）', () => {
  // r35：pageShotV1 是加法字段（helloCaps 增项，桥 parseCaps 增 shot），pageReadV1 原样
  // r40：pageActV1 再加一项（page_snapshot_interactive / page_click 的协商位）
  // r41：pageTypeV1 再加一项（page_type 的协商位）
  assert.deepEqual(helloCaps(), { pageReadV1: true, pageShotV1: true, pageActV1: true, pageTypeV1: true, refContractV1: true }); // r43 C：refContractV1 加法
  assert.equal(PAGE_READ_CAP, 'pageReadV1');
  assert.equal(BRIDGE_CAP, PAGE_READ_CAP, '扩展与桥的 cap 拼写一致');
  // 协议版本语义不变（红线 5：hello 现有字段与 v=2 语义不动，caps 是加法字段）
  assert.equal(EXT_PROTOCOL_VERSION, 2);
});

test('双份一致：truncateCodepoints 桥/扩展逐字节同一算法，上限同值', () => {
  assert.equal(String(truncateCodepoints), String(bridgeTruncate));
  assert.equal(PAGE_READ_MAX_CODEPOINTS, BRIDGE_MAX);
  assert.equal(PAGE_READ_MAX_CODEPOINTS, 50000);
});

test('接线结构钉：反向请求通道两端的关键串在场', () => {
  const client = read('src/agent/client.js');
  // hello 带上 caps
  assert.ok(client.includes('caps: helloCaps()'));
  // 反向请求分支：只认 page.read，转发 SW，应答帧带 id/ok
  assert.ok(client.includes("m.type === 'request'"));
  assert.ok(client.includes("m.op !== 'page.read'"));
  assert.ok(client.includes("type: 'om:read-active-page'"));
  assert.ok(client.includes('ws.send(JSON.stringify(ok ? { id: m.id, ok: true, result } : { id: m.id, ok: false, error }))'));

  const sw = read('src/background/service-worker.js');
  assert.ok(sw.includes("msg?.type === 'om:read-active-page'"));
  assert.ok(sw.includes('readActivePageForAgent'));
  assert.ok(sw.includes("params.mode === 'meta'"));
  assert.ok(sw.includes('isRestrictedPageUrl(url)'));
  assert.ok(sw.includes('READPAGE_EXEC_BUDGET_MS = 8000'));

  const server = read('bridge/server.js');
  assert.ok(server.includes('ws.extCaps = msg.params?.caps'));
  assert.ok(server.includes('caps: parseCaps(ws.extCaps)'));
  assert.ok(server.includes("send(ws, { type: 'request', id, op, params })"));
  assert.ok(server.includes("if (!msg.op)"));

  const claude = read('bridge/agents/claude.js');
  assert.ok(claude.includes('toolName === PAGE_TOOL_FULL_NAME'));
  assert.ok(claude.includes('strictMcpConfig: true'));
  // r43 B 包：grant 分路接线后 MCP 依赖扩展（onPermissionWithGrant / consumeGrant / isCtxLive）；
  // r43 C 包：交付关联依赖 ...deliveryDeps（naTaskId / naToolUseCur / naStaging）——结构钉同步，记偏差表
  assert.ok(claude.includes('createPageReadMcpServer({ caps, requestExt, onPermission, onPermissionWithGrant, consumeGrant, isCtxLive, ...deliveryDeps })'));

  const pageTool = read('bridge/agents/page-tool.js');
  assert.ok(pageTool.includes("title: PAGE_TOOL_NAME"));
  assert.ok(pageTool.includes('detail: String(meta?.url'));
});

test('接线结构钉：compose.js F8 身份澄清（about:blank 不产出误导性上下文）', () => {
  const compose = read('src/agent/compose.js');
  assert.ok(compose.includes('/^about:/i.test(url)'));
  assert.ok(compose.includes('地址与正文都不可得，没有可用的网页上下文'));
  assert.ok(compose.includes('本次没有提取到页面正文'));
  assert.ok(compose.includes("raw.slice(0, 6000)"));
});
