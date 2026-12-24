// r39 读页质量统计（扩展侧纯函数）：page.read full 结果的加法字段 stats 的组装。
// 不碰 DOM / chrome.*，Node 单测直接 import（scripts/test-page-quality-unit.mjs）。
// 探针本身在 src/content/injected.js extractPageStats（自包含，executeScript 注入，
// SW 与主帧 / 子帧并行起跑）；这里只做防御性组装与口径换算：
//   chars     合并后正文的 codepoint 长度（50k 截断之前）；
//   iframes   max(0, 原始可见 iframe 数 − 已合并子帧数)——已取到正文的子帧不再算
//            「缺失内容」（与 r38 LLM 侧 needsShotHint 口径一致，src/llm/browser-tools.js readTab）；
//   canvases  可见 canvas 数，直接透传；
//   linkRatio 链接文本占比（0~1），直接透传。
// 探针失败（超时 / 异常 / 形状不对）→ 组装返回 undefined → SW 不回 stats 字段
//（不是回全零：全零会被桥侧误判成弱正文而触发兜底，规格红线 4）。stats 只是加法
// 信息字段：正文（text/truncated）的组装路径零改动，任何失败都不得影响正文结果。

// 统计探针的独立注入预算（毫秒）：与主帧（8s）/ 子帧（6s）并行起跑、各自独立限时，
// 并行总时长不超主帧既有预算（桥侧反向请求 12s 超时不受影响）
export const PAGE_STATS_BUDGET_MS = 6000;

// codepoint 长度：JS 字符串 length 是 UTF-16 单元，一个代理对算 1 个码点。
// 合并后正文可能很大，只做一次线性扫描（数「高代理后随低代理」的对数，逐对跳过）
export function codepointLength(s) {
  const str = String(s ?? '');
  const n = str.length;
  let pairs = 0;
  for (let i = 0; i < n - 1; i++) {
    if (str.charCodeAt(i) >= 0xd800 && str.charCodeAt(i) <= 0xdbff
      && str.charCodeAt(i + 1) >= 0xdc00 && str.charCodeAt(i + 1) <= 0xdfff) {
      pairs += 1;
      i += 1;
    }
  }
  return n - pairs;
}

// 防御性计数：非负有限数字才认（返回整数），其余返回 null（由调用方按探针失败收口）
function toCount(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

// 由探针原始值组装 stats；探针缺位 / 字段形状不对返回 undefined（调用方不回 stats 字段）。
// probe：extractPageStats 的返回 {iframes, canvases, linkRatio}；captured：合并进结果的
// 子帧数（mergeFrameTexts 的 captured）；mergedText：合并后正文（50k 截断之前）
export function assemblePageStats({ probe, captured, mergedText } = {}) {
  if (!probe || typeof probe !== 'object') return undefined;
  const iframesRaw = toCount(probe.iframes);
  const canvases = toCount(probe.canvases);
  const linkRatio = Number(probe.linkRatio);
  if (iframesRaw == null || canvases == null || !Number.isFinite(linkRatio)) return undefined;
  const merged = Number.isInteger(captured) && captured > 0 ? captured : 0;
  return {
    chars: codepointLength(mergedText),
    iframes: Math.max(0, iframesRaw - merged),
    canvases,
    linkRatio: Math.min(1, Math.max(0, linkRatio)),
  };
}
