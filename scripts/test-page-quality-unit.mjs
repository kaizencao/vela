// r39 读页质量判断 单元测试（node:test，不开浏览器）：
//   src/agent/page-quality.js       codepointLength / assemblePageStats（探针防御性组装、
//                                   iframes 换算「未捕获数」、失败返回 undefined 不回字段）
//   bridge/agents/page-tool.js      pageNeedsShot 谓词矩阵（截断优先 / 200 底线 / 1200 与
//                                   3000 边界 / linkRatio 0.65 边界 / iframe·canvas 线索）与
//                                   handler stats 分流（stats 在场走质量判断、缺失逐字节走
//                                   r35 现状 <200）
//   接线结构钉                      SW 并行探针与 stats 组装 / injected.js extractPageStats
//                                   在场 / hello caps 零新增 / 桥侧阈值独立（不 import LLM 侧）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { codepointLength, assemblePageStats, PAGE_STATS_BUDGET_MS } from '../src/agent/page-quality.js';
import {
  pageNeedsShot, readCurrentPageHandler, formatPageReadResult,
  PAGE_SHOT_TRIGGER_MIN, PAGE_TOOL_DESCRIPTION,
} from '../bridge/agents/page-tool.js';
import { helloCaps } from '../src/agent/protocol.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(`${root}${p}`, 'utf8');

const statsOf = (chars, { linkRatio = 0, iframes = 0, canvases = 0 } = {}) => ({ chars, linkRatio, iframes, canvases });

// ---- codepointLength ----
test('codepointLength：UTF-16 单元与码点、代理对成对跳过', () => {
  assert.equal(codepointLength('你好'), 2);
  assert.equal(codepointLength(''), 0);
  assert.equal(codepointLength(null), 0);
  assert.equal(codepointLength('ab😀cd'), 5); // 6 个 UTF-16 单元 − 1 个代理对
  assert.equal(codepointLength('😀'.repeat(3)), 3);
  // 相邻两对、孤立高代理（不成对不回收）
  assert.equal(codepointLength('😀😀'), 2);
  assert.equal(codepointLength('\ud800ab'), 3);
  assert.equal(codepointLength('a\udc00'), 2);
  const big = 'x'.repeat(60000) + '😀'.repeat(10);
  assert.equal(codepointLength(big), 60010);
});

// ---- assemblePageStats ----
test('assemblePageStats：正常组装与 iframes「未捕获数」换算', () => {
  const s = assemblePageStats({ probe: { iframes: 3, canvases: 2, linkRatio: 0.7 }, captured: 2, mergedText: '字'.repeat(1500) });
  assert.deepEqual(s, { chars: 1500, iframes: 1, canvases: 2, linkRatio: 0.7 });
  // captured ≥ 原始数：下限 0（与 r38 needsShotHint 口径一致）
  const s0 = assemblePageStats({ probe: { iframes: 1, canvases: 0, linkRatio: 0 }, captured: 2, mergedText: 'abc' });
  assert.equal(s0.iframes, 0);
  assert.equal(s0.chars, 3);
  // chars 是 codepoint 长度（截断前合并正文）
  const sEmoji = assemblePageStats({ probe: { iframes: 0, canvases: 0, linkRatio: 0 }, captured: 0, mergedText: '😀'.repeat(10) });
  assert.equal(sEmoji.chars, 10);
  // linkRatio 夹取 [0,1]
  const sClamp = assemblePageStats({ probe: { iframes: 0, canvases: 0, linkRatio: 1.5 }, captured: 0, mergedText: 'a' });
  assert.equal(sClamp.linkRatio, 1);
});

test('assemblePageStats：探针缺位 / 形状不对 → undefined（SW 不回 stats 字段，不是回全零）', () => {
  assert.equal(assemblePageStats({ probe: undefined, captured: 0, mergedText: 'x' }), undefined);
  assert.equal(assemblePageStats({ probe: null, captured: 0, mergedText: 'x' }), undefined);
  assert.deepEqual(assemblePageStats({ probe: { iframes: 1, canvases: 0, linkRatio: 0 }, captured: 0 }), { chars: 0, iframes: 1, canvases: 0, linkRatio: 0 }, 'mergedText 缺位由 codepointLength 兜底为 0，不因正文缺位失败');
  assert.equal(assemblePageStats({ probe: 'junk', captured: 0, mergedText: 'x' }), undefined);
  assert.equal(assemblePageStats({ probe: { iframes: 'many', canvases: 0, linkRatio: 0 }, captured: 0, mergedText: 'x' }), undefined);
  assert.equal(assemblePageStats({ probe: { iframes: -1, canvases: 0, linkRatio: 0 }, captured: 0, mergedText: 'x' }), undefined);
  assert.equal(assemblePageStats({ probe: { iframes: 1, canvases: NaN, linkRatio: 0 }, captured: 0, mergedText: 'x' }), undefined);
  assert.equal(assemblePageStats({ probe: { iframes: 1, canvases: 0, linkRatio: 'high' }, captured: 0, mergedText: 'x' }), undefined);
});

// ---- pageNeedsShot 谓词矩阵 ----
test('pageNeedsShot：截断优先于一切（truncated=true → false）', () => {
  assert.equal(pageNeedsShot(statsOf(0), true), false);
  assert.equal(pageNeedsShot(statsOf(100), true), false);
  assert.equal(pageNeedsShot(statsOf(5000, { iframes: 3, canvases: 2, linkRatio: 0.9 }), true), false);
});

test('pageNeedsShot：绝对底线 chars<200（r35 行为不回退）', () => {
  assert.equal(pageNeedsShot(statsOf(199), false), true);
  assert.equal(pageNeedsShot(statsOf(0), false), true);
  assert.equal(pageNeedsShot(statsOf(200), false), true); // 200 仍落 <1200 弱正文，同样触发
  assert.equal(PAGE_SHOT_TRIGGER_MIN, 200, '阈值常量保留（降级路径底线语义）');
});

test('pageNeedsShot：弱正文 1200 边界与目录式 linkRatio 0.65 / 3000 边界', () => {
  assert.equal(pageNeedsShot(statsOf(1199), false), true);
  assert.equal(pageNeedsShot(statsOf(1200), false), false);
  assert.equal(pageNeedsShot(statsOf(1500, { linkRatio: 0.5 }), false), false);
  // 目录 / 导航式：linkRatio>0.65 且 chars<3000
  assert.equal(pageNeedsShot(statsOf(2999, { linkRatio: 0.66 }), false), true);
  assert.equal(pageNeedsShot(statsOf(3000, { linkRatio: 0.66 }), false), false);
  assert.equal(pageNeedsShot(statsOf(2500, { linkRatio: 0.65 }), false), false); // 严格大于
  assert.equal(pageNeedsShot(statsOf(2500, { linkRatio: 0.650001 }), false), true);
  assert.equal(pageNeedsShot(statsOf(5000, { linkRatio: 0.99 }), false), false); // 够长不看占比
});

test('pageNeedsShot：iframe / canvas 线索（正文再长也触发）', () => {
  assert.equal(pageNeedsShot(statsOf(5000, { iframes: 1 }), false), true);
  assert.equal(pageNeedsShot(statsOf(5000, { canvases: 1 }), false), true);
  assert.equal(pageNeedsShot(statsOf(5000, { iframes: 2, canvases: 1 }), false), true);
  assert.equal(pageNeedsShot(statsOf(5000), false), false);
});

test('pageNeedsShot：stats 不成形按最保守收口；组装与谓词端到端', () => {
  assert.equal(pageNeedsShot(null, false), true);
  assert.equal(pageNeedsShot(undefined, false), true);
  assert.equal(pageNeedsShot('junk', false), true);
  assert.equal(pageNeedsShot({}, false), true, '字段缺失 → chars 0 → 底线触发');
  // 探针 → 组装 → 谓词：富子帧已取到不算缺失内容
  const s = assemblePageStats({ probe: { iframes: 2, canvases: 0, linkRatio: 0.9 }, captured: 2, mergedText: '字'.repeat(2500) });
  assert.equal(pageNeedsShot(s, false), true, '目录式（linkRatio 0.9、chars 2500）触发');
});

// ---- handler stats 分流（假依赖，pageshot.test.js 同款装配）----
function makeDeps({
  caps = { pageRead: true, shot: true },
  full = { url: 'https://example.test/p', title: '例页', tabId: 7, text: '短正文', truncated: false },
  shotData = 'iVBORw0KGgoFAKE', shotErr = null,
} = {}) {
  const calls = { meta: 0, full: 0, shot: 0, shotParams: [], asked: 0 };
  const deps = {
    caps,
    requestExt: async (op, params) => {
      if (op === 'page.read') {
        if (params?.mode === 'meta') { calls.meta += 1; return { url: full.url, title: full.title, tabId: full.tabId }; }
        if (params?.mode === 'full') {
          calls.full += 1;
          return { url: full.url, title: full.title, tabId: full.tabId, text: full.text, truncated: full.truncated, ...(full.stats ? { stats: full.stats } : {}) };
        }
      }
      if (op === 'page.shot') {
        calls.shot += 1;
        calls.shotParams.push(params);
        if (shotErr) throw shotErr;
        return { data: shotData };
      }
      throw new Error(`unexpected op ${op}`);
    },
    onPermission: async () => { calls.asked += 1; return 'allow'; },
  };
  return { deps, calls };
}
const blocks = (r) => r?.content ?? [];
const blockText = (r) => blocks(r).filter((b) => b.type === 'text').map((b) => b.text).join('\n');

test('handler：stats 在场——目录式页（正文 ≥200 也触发）/ iframe 页 / canvas 页 恰一次兜底', async () => {
  const dir = makeDeps({ full: { url: 'u', title: 't', tabId: 1, text: '标'.repeat(2500), truncated: false, stats: statsOf(2500, { linkRatio: 0.9 }) } });
  const r1 = await readCurrentPageHandler(dir.deps, {});
  assert.equal(dir.calls.shot, 1, '目录式链接页触发（旧 <200 判据够不着的场景）');
  assert.equal(blocks(r1).length, 2);
  assert.equal(blocks(r1)[1]?.type, 'image');
  const iframe = makeDeps({ full: { url: 'u', title: 't', tabId: 1, text: '正'.repeat(5000), truncated: false, stats: statsOf(5000, { iframes: 1 }) } });
  await readCurrentPageHandler(iframe.deps, {});
  assert.equal(iframe.calls.shot, 1, '可见 iframe 未捕获触发');
  const canvas = makeDeps({ full: { url: 'u', title: 't', tabId: 1, text: '正'.repeat(5000), truncated: false, stats: statsOf(5000, { canvases: 1 }) } });
  await readCurrentPageHandler(canvas.deps, {});
  assert.equal(canvas.calls.shot, 1, '可见 canvas 触发');
  const short = makeDeps({ full: { url: 'u', title: 't', tabId: 1, text: '短'.repeat(50), truncated: false, stats: statsOf(50) } });
  await readCurrentPageHandler(short.deps, {});
  assert.equal(short.calls.shot, 1, 'stats 在场时 <200 底线照常触发');
});

test('handler：stats 在场——普通正文页零兜底，结果与 r33 逐字节一致', async () => {
  const long = '文'.repeat(5000);
  const { deps, calls } = makeDeps({ full: { url: 'u2', title: 't2', tabId: 7, text: long, truncated: false, stats: statsOf(5000, { linkRatio: 0.1 }) } });
  const r = await readCurrentPageHandler(deps, {});
  assert.equal(calls.shot, 0, JSON.stringify(calls));
  assert.deepEqual(r, { content: [{ type: 'text', text: formatPageReadResult({ url: 'u2', title: 't2', text: long, truncated: false }) }] });
  // 已截断：stats 在场也永不触发
  const cut = makeDeps({ full: { url: 'u', title: 't', tabId: 1, text: 'z'.repeat(60000), truncated: true, stats: statsOf(60000, { iframes: 4 }) } });
  const rc = await readCurrentPageHandler(cut.deps, {});
  assert.equal(cut.calls.shot, 0);
  assert.deepEqual(rc, { content: [{ type: 'text', text: formatPageReadResult({ url: 'u', title: 't', text: 'z'.repeat(50000), truncated: true }) }] });
});

test('handler：stats 缺失（旧扩展 / 探针失败）——r35 现状 <200 判断逐字节保留', async () => {
  // ≥200 且无 stats：零兜底（新质量判据够不着，降级路径不误触发）
  const mid = '字'.repeat(600);
  const a = makeDeps({ full: { url: 'u', title: 't', tabId: 1, text: mid, truncated: false } });
  const ra = await readCurrentPageHandler(a.deps, {});
  assert.equal(a.calls.shot, 0, '600 字无 stats 不触发（质量判据只在 stats 在场时生效）');
  assert.deepEqual(ra, { content: [{ type: 'text', text: formatPageReadResult({ url: 'u', title: 't', text: mid, truncated: false }) }] });
  // <200 无 stats：恰一次兜底（r35 行为）
  const tiny = makeDeps({ full: { url: 'u', title: 't', tabId: 9, text: '短', truncated: false } });
  await readCurrentPageHandler(tiny.deps, {});
  assert.equal(tiny.calls.shot, 1);
  assert.deepEqual(tiny.calls.shotParams, [{ tabId: 9 }]);
  // 无 stats + 截断：零兜底
  const cut = makeDeps({ full: { url: 'u', title: 't', tabId: 1, text: '短', truncated: true } });
  await readCurrentPageHandler(cut.deps, {});
  assert.equal(cut.calls.shot, 0);
  // stats 形状坏（防御）→ 保守触发
  const bad = makeDeps({ full: { url: 'u', title: 't', tabId: 1, text: '正'.repeat(5000), truncated: false, stats: 'junk' } });
  const rb = await readCurrentPageHandler(bad.deps, {});
  assert.equal(blocks(rb).every((b) => b.type === 'text'), true, 'stats 非对象走降级路径（5000 字 ≥200 → 不触发）');
  assert.equal(bad.calls.shot, 0);
});

test('工具描述：质量判断措辞在场、旧「under 200 characters」措辞退场', () => {
  assert.ok(PAGE_TOOL_DESCRIPTION.includes('mostly links such as a table of contents'));
  assert.ok(PAGE_TOOL_DESCRIPTION.includes('embedded frames or canvas'));
  assert.ok(!PAGE_TOOL_DESCRIPTION.includes('under 200 characters'));
  assert.ok(PAGE_TOOL_DESCRIPTION.includes('captured automatically'));
});

// ---- 接线结构钉 ----
test('接线结构钉：SW 并行探针 / 独立预算 / stats 加法组装与失败省略', () => {
  const sw = read('src/background/service-worker.js');
  assert.ok(sw.includes('extractPageStats'), 'SW 引入探针函数');
  assert.ok(sw.includes('capturePageStatsForRead(tab.id)'), 'stats 探针与主帧 / 子帧并行起跑');
  assert.ok(sw.includes('PAGE_STATS_BUDGET_MS'), '独立预算');
  assert.ok(sw.includes('assemblePageStats({ probe: await statsJob, captured: merged.captured, mergedText: text })'), '组装口径（未捕获子帧换算 + 截断前 chars）');
  assert.ok(sw.includes('if (stats) result.stats = stats;'), '探针失败 → 整个 stats 字段不回（不是回全零）');
  assert.ok(sw.includes('capturePageStatsForRead'), '探针采集函数在场');
  // 主帧正文路径零改动（r38 红线）：合并与截断的原文串仍在
  assert.ok(sw.includes("mergeFrameTexts(text, await framesJob, { mainUrl: url })"));
  assert.ok(sw.includes('READPAGE_EXEC_BUDGET_MS = 8000'));
  assert.equal(PAGE_STATS_BUDGET_MS, 6000, '统计探针独立预算 6s');
});

test('接线结构钉：injected.js extractPageStats 自包含在场，与 extractArticle stats 口径同源', () => {
  const inj = read('src/content/injected.js');
  assert.ok(inj.includes('export function extractPageStats()'));
  const fn = inj.slice(inj.indexOf('export function extractPageStats()'), inj.indexOf('// 当前选区文本'));
  assert.ok(fn.includes("document.querySelectorAll('iframe')"));
  assert.ok(fn.includes("document.querySelectorAll('canvas')"));
  assert.ok(fn.includes("document.querySelectorAll('a')"));
  assert.ok(fn.includes("document.body?.innerText || document.documentElement?.innerText"), '分母与主帧正文同源');
  assert.ok(!/\bimport\b/.test(fn), '函数体自包含（零 import）');
});

test('零新协商：hello caps 不变（字段存在性即协商），桥侧阈值独立不 import LLM 侧', () => {
  // r40：pageActV1 是加法字段（page_snapshot_interactive / page_click 的协商位）；page-tool.js
  // 新增同项目兄弟模块 import（page-act.js，桥内文件，仍是零扩展源码依赖）。
  // r41：pageTypeV1 再加一项（page_type 的协商位）；page-tool.js 新增兄弟模块 import（page-type.js）
  assert.deepEqual(helloCaps(), { pageReadV1: true, pageShotV1: true, pageActV1: true, pageTypeV1: true, refContractV1: true }); // r43 C：refContractV1 加法
  const pageTool = read('bridge/agents/page-tool.js');
  const imports = pageTool.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('import '));
  assert.deepEqual(imports, [
    "import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';",
    "import { createPageActTools, PAGE_ACT_CAP, PAGE_ACT_SERVER_VERSION } from './page-act.js';",
    "import { createPageTypeTools, PAGE_TYPE_CAP } from './page-type.js';",
    "import { REF_CONTRACT_CAP } from './contracts.js';",
  ], '桥侧 import = SDK + 桥内兄弟模块 page-act.js / page-type.js / contracts.js（零扩展源码依赖，阈值独立演化）'); // r43 C：contracts.js 是桥内字面镜像，仍零扩展源码依赖——结构钉同步，记偏差表
  assert.ok(pageTool.includes('0.65') && pageTool.includes('1200') && pageTool.includes('3000'), '阈值就地内联（viewport.js 同款）');
  // 冻结面：LLM 侧谓词文件不在本轮改动内（只读校验其关键串仍在）
  const vp = read('src/browser/viewport.js');
  assert.ok(vp.includes('export function needsShotHint'));
  const pkg = JSON.parse(read('bridge/package.json'));
  assert.equal(pkg.version, '0.15.0');
});
