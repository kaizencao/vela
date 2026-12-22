// agent 读页（r33）扩展侧纯函数：受限页判定 / 50k codepoint 截断。
// 不碰 DOM / chrome.*，Node 单测直接 import（scripts/test-page-read-unit.mjs）。
//
// 截断算法与 bridge/agents/page-tool.js 的 truncateCodepoints 逐字节同一份
//（双份同款，private-address 先例；单测钉住两边一致）——桥侧对扩展送来的正文复核
// 同款截断，扩展侧截了桥就不再截，但扩展侧漏截时桥兜底，50k 硬上限双侧成立。

export const PAGE_READ_MAX_CODEPOINTS = 50000;

// 50k codepoint 截断。JS 字符串长度是 UTF-16 单元：切口落在代理对中间时回收 1 位，
// 不把 emoji 切成半个。与 bridge/agents/page-tool.js 逐字节同一算法。
export function truncateCodepoints(text, max = PAGE_READ_MAX_CODEPOINTS) {
  const s = String(text ?? '');
  if (s.length <= max) return { text: s, truncated: false };
  let cut = max;
  if (cut > 0 && cut < s.length) {
    const prev = s.charCodeAt(cut - 1);
    const next = s.charCodeAt(cut);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) cut -= 1;
  }
  return { text: s.slice(0, cut), truncated: true };
}

// 受限页判定：只放行 http / https / file（file 依赖用户开过「允许访问文件网址」，
// 没开时 executeScript 明确报错，同样落在这里的错误出口）。其余一律受限——
// chrome://、about:（含 about:blank）、edge:、devtools:、view-source:、data:、
// Chrome 应用商店（Web Store 政策禁止注入）等，扩展拿不到 / 不允许读正文。
export function isRestrictedPageUrl(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { return true; }
  const scheme = u.protocol.replace(/:$/, '');
  if (scheme !== 'http' && scheme !== 'https' && scheme !== 'file') return true;
  if (u.hostname === 'chromewebstore.google.com') return true;
  if (u.hostname === 'chrome.google.com' && u.pathname.startsWith('/webstore')) return true;
  return false;
}

// 受限页的明确错误（含页面地址，PRD F6：绝不静默空结果）
export function restrictedPageMessage(url) {
  const u = String(url || '').trim();
  return `无法读取当前页面：${u || '（地址未知）'}——浏览器内置页 / 应用商店页 / 空白页不允许扩展读取正文`;
}
