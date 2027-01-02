// r38 跨帧正文抽取 单元测试（node:test，不开浏览器）：
//   src/agent/frame-merge.js   合并纯函数：过滤矩阵 / 排序 / 双上限 / 截断标注 /
//                              零回归逐字节（read_tab 与 page.read 两口径）
//   接线结构钉                  injected.js extractFrameText 自包含 / browser-tools.js readTab
//                              子帧注入与 needsShotHint 修正 / service-worker.js 并行子帧采集，
//                              主帧路径关键串原样在场（零回归）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  mergeFrameTexts, MIN_FRAME_TEXT_CHARS, MAX_SUBFRAMES, MAX_FRAME_CHARS, FRAME_TEXT_BUDGET_MS,
} from '../src/agent/frame-merge.js';
import { truncateCodepoints } from '../src/agent/page-read.js';
import { needsShotHint, SHOT_HINT_TEXT } from '../src/browser/viewport.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(`${root}${p}`, 'utf8');

// 结果行构造器：executeScript allFrames 的行形状（{frameId, result} / {frameId, error}）
const row = (frameId, url, text) => ({ frameId, result: { url, text } });
const errRow = (frameId, error = 'boom') => ({ frameId, error });

test('常量钉值：过滤阈值 60 / 子帧上限 6 / 单帧上限 12000 / 子帧注入预算 6000ms', () => {
  assert.equal(MIN_FRAME_TEXT_CHARS, 60);
  assert.equal(MAX_SUBFRAMES, 6);
  assert.equal(MAX_FRAME_CHARS, 12000);
  assert.equal(FRAME_TEXT_BUDGET_MS, 6000);
});

test('零子帧 → 逐字节一致（read_tab 与 page.read 两口径）', () => {
  const main = '主帧正文。\n\n第二段（含空行与尾部换行）\n';
  // 空行集
  assert.deepEqual(mergeFrameTexts(main, []), { text: main, captured: 0, dropped: 0 });
  // 只有 error 行 / 只有主帧行 / result 缺失 / 形状不对：全部当没有子帧
  const bad = [errRow(1), row(0, 'https://x.test/', '主帧行不进合并'), { frameId: 2 }, null, 'junk'];
  assert.deepEqual(mergeFrameTexts(main, bad), { text: main, captured: 0, dropped: bad.length });
  // read_tab 口径：captured=0 时正文段与改动前公式逐字节一致（header 原样、无尾部标记）
  const title = '测试页';
  const url = 'https://vela.test/plain.html';
  const body = `标题：${title}\n网址：${url}\n\n${mergeFrameTexts(main, bad, { mainUrl: url }).text}`;
  assert.equal(body, `标题：${title}\n网址：${url}\n\n${main}`);
  // page.read 口径：合并（空集）→ 50k 截断，输出与传入逐字节一致、truncated=false
  const t = truncateCodepoints(mergeFrameTexts(main, bad).text, 50000);
  assert.deepEqual(t, { text: main, truncated: false });
  // 主帧文本不再被归一化（主帧语义零回归：原样透传）
  const raw = '   主帧   \n\n\n\n\n尾随   ';
  assert.equal(mergeFrameTexts(raw, []).text, raw);
});

test('合并格式：主帧在前，其后按长度降序追加「—— 内嵌框架正文（origin）——」分节', () => {
  const main = '主帧正文';
  const short = '短的一帧正文（这个短一些，但足够六十字的门槛）：' + '短'.repeat(60);
  const rows = [
    row(1, 'https://frame.test:8000/short', short),
    row(2, 'https://other.test/doc', '长的一帧正文，这个更长：' + '内'.repeat(80)),
  ];
  const m = mergeFrameTexts(main, rows, { mainUrl: 'https://vela.test/page' });
  const expected = `${main}\n\n—— 内嵌框架正文（https://other.test）——\n长的一帧正文，这个更长：${'内'.repeat(80)}`
    + `\n\n—— 内嵌框架正文（https://frame.test:8000）——\n${short}`;
  assert.equal(m.text, expected);
  assert.equal(m.captured, 2);
  assert.equal(m.dropped, 0);
});

test('过滤矩阵：error 行 / result 缺失 / 过短 / 受限 scheme / 与主帧同址 / 与主帧全文相同', () => {
  const mainUrl = 'https://vela.test/page';
  const main = '主帧正文，长度肯定超过六十个字符，用来与子帧全文相同时的去重对照。' + '主'.repeat(40);
  const pass = row(1, 'https://frame.test/doc', '通过的一帧：' + '正'.repeat(60));
  const rows = [
    errRow(2), // error 行
    { frameId: 3 }, // result 缺失
    row(4, 'https://frame.test/short', '太短'), // <60 字
    row(5, 'about:blank', 'x'.repeat(100)), // about:
    row(6, 'data:text/html,x', 'y'.repeat(100)), // data:
    row(7, 'blob:https://vela.test/uuid', 'z'.repeat(100)), // blob:
    row(8, 'javascript:void 0', 'w'.repeat(100)), // javascript:
    row(9, mainUrl, 'v'.repeat(100)), // 与主帧同址
    row(10, 'https://frame.test/same', main), // 与主帧全文相同
    pass,
  ];
  const m = mergeFrameTexts(main, rows, { mainUrl });
  assert.equal(m.captured, 1);
  assert.equal(m.dropped, rows.length - 1);
  assert.ok(m.text.startsWith(main));
  assert.ok(m.text.includes('—— 内嵌框架正文（https://frame.test）——\n通过的一帧：'));
  // 60 是边界：恰 60 字通过，59 字丢弃
  const sixty = '六'.repeat(60);
  const fiftyNine = '五'.repeat(59);
  const m60 = mergeFrameTexts('主帧', [row(1, 'https://f.test/a', sixty), row(2, 'https://f.test/b', fiftyNine)]);
  assert.equal(m60.captured, 1);
  assert.ok(m60.text.includes(sixty));
  assert.ok(!m60.text.includes(fiftyNine));
  // 不传 mainUrl 时不做同址过滤（缺省宽容）
  const mNoUrl = mergeFrameTexts('主帧正文不是这个', [row(1, 'https://vela.test/page', '同址的正文也照样进结果，只要长度够：' + 'x'.repeat(50))]);
  assert.equal(mNoUrl.captured, 1);
});

test('MAX_SUBFRAMES=6 生效：8 行有效取最长的 6 个，其余计入 dropped', () => {
  const rows = Array.from({ length: 8 }, (_, i) => row(i + 1, `https://f.test/${i}`, `第${i}帧：${'字'.repeat(100 + i)}`));
  const m = mergeFrameTexts('主帧', rows);
  assert.equal(m.captured, 6);
  assert.equal(m.dropped, 2);
  // 最长的 6 个在场（长度 105..110），最短的两个（100、101）不在
  for (let i = 5; i < 8; i++) assert.ok(m.text.includes(`第${i}帧：`), `第${i}帧应保留`);
  assert.ok(!m.text.includes('第0帧：'));
  assert.ok(!m.text.includes('第1帧：'));
  // opts 覆盖（单测旋钮）
  const m2 = mergeFrameTexts('主帧', rows, { maxSubframes: 2 });
  assert.equal(m2.captured, 2);
});

test('单帧 12000 截断：超出截断并标注「（已截断）」，恰在上限不标', () => {
  const exact = '整'.repeat(MAX_FRAME_CHARS);
  const m1 = mergeFrameTexts('主帧', [row(1, 'https://f.test/a', exact)]);
  assert.equal(m1.text, `主帧\n\n—— 内嵌框架正文（https://f.test）——\n${exact}`);
  const over = `${exact}超`;
  const m2 = mergeFrameTexts('主帧', [row(1, 'https://f.test/a', over)]);
  assert.equal(m2.text, `主帧\n\n—— 内嵌框架正文（https://f.test）——\n${exact}\n（已截断）`);
  assert.equal(m2.captured, 1);
});

test('origin：解析失败或无源地址（file: 的 origin 为 null）用整段 url', () => {
  const m = mergeFrameTexts('主帧', [
    row(1, 'file:///D:/doc/frame.html', '本机文件框架的正文，长度也要超过六十个字符才算数：' + '文'.repeat(40)),
    row(2, 'not a url at all', '坏地址框架的正文，长度也要超过六十个字符才算数：' + '坏'.repeat(40)),
  ]);
  assert.ok(m.text.includes('—— 内嵌框架正文（file:///D:/doc/frame.html）——'));
  assert.ok(m.text.includes('—— 内嵌框架正文（not a url at all）——'));
});

test('captured 计数驱动 needsShotHint：已取到的子帧不再计入提示（下限 0）', () => {
  // 可见 iframe 2 个，captured=1 → 提示里还剩 1 个线索
  assert.equal(needsShotHint({ chars: 9999, iframes: Math.max(0, 2 - 1) }), true);
  // 可见 iframe 1 个且已取到 → 无线索；正文够长 → 不提示
  assert.equal(needsShotHint({ chars: 9999, iframes: Math.max(0, 1 - 1) }), false);
  // 全部取到且正文强：不提示（与改动前无子帧页一致）
  assert.equal(needsShotHint({ chars: 9999, iframes: Math.max(0, 3 - 3), canvases: 0, linkRatio: 0 }), false);
  // 拿不到的仍计入（0 上限保底不出现负数线索）
  assert.equal(needsShotHint({ chars: 9999, iframes: Math.max(0, 0 - 0) }), false);
  assert.equal(SHOT_HINT_TEXT.includes('capture_viewport'), true);
});

test('接线结构钉：injected.extractFrameText 自包含（受限 scheme 过滤 + innerText 链）', () => {
  const src = read('src/content/injected.js');
  assert.ok(src.includes('export function extractFrameText()'));
  // 函数体不引用外部作用域（自包含约束）：受限 scheme 过滤、innerText 读取都在函数体内
  const fn = src.slice(src.indexOf('export function extractFrameText()'), src.indexOf('// 当前选区文本'));
  assert.ok(fn.includes("/^(about|data|blob|javascript):/i.test(u)"));
  assert.ok(fn.includes("document.body?.innerText || document.documentElement?.innerText"));
  assert.ok(fn.includes("return { url: u, text: t }"));
  assert.ok(!fn.includes('chrome.'));
});

test('接线结构钉：read_tab 子帧注入与 needsShotHint 修正在场，主帧路径原样', () => {
  const src = read('src/llm/browser-tools.js');
  // 子帧：独立一次 allFrames 注入 + 独立预算 + 静默降级
  assert.ok(src.includes('import { mergeFrameTexts, FRAME_TEXT_BUDGET_MS } from \'../agent/frame-merge.js\';'));
  assert.ok(src.includes('func: injected.extractFrameText'));
  assert.ok(src.includes("target: { tabId, allFrames: true }"));
  assert.ok(src.includes('FRAME_TEXT_BUDGET_MS'));
  assert.ok(src.includes('mergeFrameTexts(mainText, await captureFrameRows(tab.id)'));
  // 主帧路径零回归：runIn(extractArticle)、错误文案、body 组装公式。
  // R3-02 演进：readTab 增加凭据绑定分支（capture 传 documentId 时定点注入），无绑定缺省
  // 路径仍是 runIn(extractArticle)——read_tab / fetch_url 类调用方行为不变
  assert.ok(src.includes('await runIn(tab.id, injected.extractArticle)'));
  assert.ok(src.includes('runInDoc(tab.id, injected.extractArticle, [], 8000, [documentId])'));
  assert.ok(src.includes("if (!a) throw new Error('页面没有返回内容');"));
  assert.ok(src.includes("标题：${a.title || '（无标题）'}\\n网址：${a.url}"));
  // 只在主帧数到可见 iframe 时才注入子帧（无子帧页零额外注入）
  assert.ok(src.includes('(stats.iframes | 0) > 0'));
  // needsShotHint 的 iframes 入参修正：可见 iframe 数 − 已取到正文的子帧数
  assert.ok(src.includes('iframes: Math.max(0, (stats.iframes | 0) - merged.captured)'));
});

test('接线结构钉：page.read 主帧语义与错误路径原样 + 子帧并行采集与合并在场', () => {
  const src = read('src/background/service-worker.js');
  // 主帧：提取函数、预算常量、超时错误码、注入失败错误码原样在场
  assert.ok(src.includes("func: () => String(document.body?.innerText || document.documentElement?.innerText || '')"));
  assert.ok(src.includes('READPAGE_EXEC_BUDGET_MS = 8000'));
  assert.ok(src.includes("err.code = 'exec-timeout'"));
  assert.ok(src.includes("err.code = 'inject-failed'"));
  assert.ok(src.includes('truncateCodepoints(text, PAGE_READ_MAX_CODEPOINTS)'));
  // 子帧：并行起跑（不 await 主帧后才起）、allFrames、静默吞错、合并走唯一纯函数
  assert.ok(src.includes('func: extractFrameText'));
  assert.ok(src.includes('target: { tabId, allFrames: true }'));
  assert.ok(src.includes('const framesJob = captureFrameRowsForRead(tab.id);'));
  assert.ok(src.includes('mergeFrameTexts(text, await framesJob, { mainUrl: url })'));
  // 受限页检查仍在子帧注入之前（受限页零注入）
  const restrictedAt = src.indexOf('isRestrictedPageUrl(url)');
  const framesAt = src.indexOf('captureFrameRowsForRead(tab.id)');
  assert.ok(restrictedAt > 0 && framesAt > restrictedAt, '受限页检查必须在子帧采集之前');
  // 返回形状：r39 起基础五字段不变、stats 为加法字段（探针成功才带，失败整个字段缺席）
  assert.ok(src.includes('const result = { url, title, tabId: tab.id, text: t.text, truncated: t.truncated };'));
  assert.ok(src.includes('if (stats) result.stats = stats;'));
  assert.ok(src.includes('return result;'));
});

test('红线：manifest 仅版本变更、bridge 零接线（桥侧常量原样）', () => {
  const manifest = JSON.parse(read('manifest.json'));
  // r40：1.18.0 → 1.19.0（页面操作原语）；r41：1.19.0 → 1.20.0（页面输入原语）；
  // r42：1.20.0 → 1.21.0（拟人四件套）；r42 最小修复：1.21.0 → 1.22.0（ref 作用域 /
  // 任务目标页 / 策略五要素）；r43：1.22.0 → 1.23.0（确定性控制层骨架），权限表零改动
  assert.equal(manifest.version, '1.23.0');
  assert.deepEqual(manifest.permissions, ['storage', 'sidePanel', 'contextMenus', 'scripting', 'downloads', 'offscreen']);
  const pageTool = read('bridge/agents/page-tool.js');
  assert.equal(pageTool.includes('extractFrameText'), false, '桥不接触子帧抽取');
  assert.equal(pageTool.includes('mergeFrameTexts'), false, '桥不接触合并函数');
  assert.equal(pageTool.includes('PAGE_SHOT_TRIGGER_MIN = 200'), true, '兜底阈值不动');
});
