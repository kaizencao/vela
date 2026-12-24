// r38 跨帧正文抽取：子帧行合并纯函数。零 chrome 依赖、不碰 DOM——Node 单测直接 import
//（scripts/test-frame-merge-unit.mjs）。两条读页路径共用这一份合并策略：
//   read_tab（src/llm/browser-tools.js readTab）  主帧 extractArticle 正文 + 子帧分节；
//   page.read（src/background/service-worker.js） 主帧 innerText + 子帧分节，整体走 50k 截断。
// rows 是 chrome.scripting.executeScript({allFrames:true}) 的结果行：{frameId, result:{url,text}}
// 或 {frameId, error}。主帧文本由调用方单独传入（frameId 0 的行不进合并）。

// 子帧正文过短阈值（<60 字的行丢弃——占位框架 / 空白框架没有可读正文）
export const MIN_FRAME_TEXT_CHARS = 60;
// 最多追加的子帧分节数（按正文长度取最长的前几个）
export const MAX_SUBFRAMES = 6;
// 单帧文本上限：超出截断并标注「（已截断）」
export const MAX_FRAME_CHARS = 12000;
// 子帧注入的独立预算（毫秒）：read_tab 与 page.read 的子帧采集共用。
// 独立于主帧预算（page.read 主帧 8s；桥侧反向请求超时 12s，子帧与主帧并行才不超时）
export const FRAME_TEXT_BUDGET_MS = 6000;

// 过滤掉的受限 scheme（与 src/content/injected.js extractFrameText 的源头过滤同款，双保险）
const BLOCKED_SCHEMES = /^(about|data|blob|javascript):/i;

// 分节头的 origin：取 new URL(url).origin；解析失败或 origin 为 'null'（file: 等无源地址）
// 用整段 url——显示层永远有来源可看
function frameOrigin(url) {
  try {
    const o = new URL(url).origin;
    return o && o !== 'null' ? o : url;
  } catch {
    return url;
  }
}

/**
 * 合并主帧文本与子帧行（纯函数，无副作用）。
 * @param {string} mainText 主帧正文（调用方已定型的文本，原样作为合并基底）
 * @param {Array<{frameId?:number, result?:{url?:string,text?:string}, error?:string}>} rows
 *        executeScript allFrames 的结果行；主帧行（frameId===0）由调用方滤掉或在此跳过
 * @param {{mainUrl?:string, minChars?:number, maxSubframes?:number, maxFrameChars?:number}} [opts]
 *        mainUrl：主帧地址（与它相同的子帧行丢弃）；其余覆盖导出常量（单测用）
 * @returns {{text:string, captured:number, dropped:number}}
 *        text：合并后文本——无一行通过过滤时与传入 mainText 逐字节一致（不加任何尾部标记）；
 *        captured：进入结果的子帧数（分节数）；dropped：结果行里没进输出的行数
 */
export function mergeFrameTexts(mainText, rows, opts = {}) {
  const main = String(mainText ?? '');
  const minChars = Number.isInteger(opts.minChars) ? opts.minChars : MIN_FRAME_TEXT_CHARS;
  const maxSubframes = Number.isInteger(opts.maxSubframes) ? opts.maxSubframes : MAX_SUBFRAMES;
  const maxFrameChars = Number.isInteger(opts.maxFrameChars) ? opts.maxFrameChars : MAX_FRAME_CHARS;
  const mainUrl = String(opts.mainUrl || '');
  const list = Array.isArray(rows) ? rows : [];
  const picked = [];
  for (const row of list) {
    // 注入失败 / 出错的行（部分 Chrome 把页内异常放进 error 字段）：当这个框架没读到
    if (!row || typeof row !== 'object' || row.error) continue;
    if (row.frameId === 0) continue; // 主帧行：主帧文本由调用方单独传，不进合并
    const r = row.result && typeof row.result === 'object' ? row.result : row;
    if (!r || typeof r !== 'object') continue; // result 缺失
    const url = String(r.url || '');
    const text = String(r.text ?? '');
    if (text.length < minChars) continue; // 过短
    if (BLOCKED_SCHEMES.test(url)) continue; // about:/data:/blob:/javascript:
    if (mainUrl && url === mainUrl) continue; // 与主帧同址
    if (text === main) continue; // 与主帧全文相同
    picked.push({ url, text });
  }
  if (!picked.length) return { text: main, captured: 0, dropped: list.length };
  // 正文长的排前面（同长保持行序——sort 稳定），取前 maxSubframes 个
  picked.sort((a, b) => b.text.length - a.text.length);
  const kept = picked.slice(0, maxSubframes);
  let out = main;
  for (const f of kept) {
    const clipped = f.text.length > maxFrameChars
      ? `${f.text.slice(0, maxFrameChars)}\n（已截断）`
      : f.text;
    out += `\n\n—— 内嵌框架正文（${frameOrigin(f.url)}）——\n${clipped}`;
  }
  return { text: out, captured: kept.length, dropped: list.length - kept.length };
}
