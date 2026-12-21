// 选中即上下文（第二十九轮）：把网页选中文字作为引用块拼进本条提问的纯函数。
// 本模块零 import、零 DOM / chrome 依赖，Node 可直接 import 单测（import 成功本身就是
// 「不碰浏览器全局」的断言）；读取链路（卡宿主 postMessage / 侧栏·聊天页 SW executeScript）
// 与 chip DOM 接线都在 chat-ui.js，widget / service-worker 侧的分支只搬文本。

// 引用块截 2000 字：与右键 qa 菜单同一口径（src/background/service-worker.js qa 分支的
// selectionText.slice(0, 2000)）——同一份选中文字从哪个入口进对话都截到一样长
export const QUOTE_MAX_CHARS = 2000;

// 引用 chip 的显示截断上限（全角半角按字符数计，与 makeTitle 的字符口径一致）
export const CHIP_MAX_CHARS = 40;

// 发送拼接（F4）：selection 为空（'' / 纯空白 / null）回原样——不产生空引用前缀，也不拦发送；
// 有引用时引用块在前、用户输入在后、空行分隔，只拼进当条消息文本（零新协议、零持久化字段，
// 历史消息自然可见）。selection 先 trim：widget 侧回传的是 getSelection 的原样文本，
// 首尾空白进引用块只会让 chip 与引用块难看
export function buildQuoteBlock(selection, input) {
  const sel = String(selection ?? '').trim();
  if (!sel) return input ?? '';
  return `【引用选中内容】\n${sel.slice(0, QUOTE_MAX_CHARS)}\n\n${String(input ?? '')}`;
}

// chip 显示文本（F3）：折叠空白（换行 / 制表 → 单空格，chip 是单行胶囊）后，
// 不超上限原样；超长截到 cap-1 字加省略号（总长恰好 = cap，40 字边界单测钉住）
export function clipChipText(s, max = CHIP_MAX_CHARS) {
  const text = String(s ?? '').replace(/\s+/g, ' ').trim();
  const cap = Number(max) > 0 ? Number(max) : CHIP_MAX_CHARS;
  if (text.length <= cap) return text;
  return `${text.slice(0, cap - 1)}…`;
}
