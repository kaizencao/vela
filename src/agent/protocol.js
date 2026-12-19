// bridge 握手协议版本的匹配检查（PS-6）：不碰 DOM / chrome.* / WebSocket，
// Node 单测直接 import（bridge/server.test.js 钉住文案）。client.js 握手后调用。
// - 扩展端协议版本（EXT_PROTOCOL_VERSION）与 bridge 返回的 v 比对；
// - bridge 缺失版本字段按 1（老 bridge）——此时明确报「请更新」，而不是静默降级；
// - bridge 协议比扩展新也报错（方向相反，提示更新扩展）。
// 文案进聊天顶栏的连接错误提示，说清两边各是几。

export const EXT_PROTOCOL_VERSION = 2;

// 返回错误文案（空串 = 匹配）。bridgeV 是 hello 响应里的 v 字段（可能缺失 / 非数字）。
export function protocolMismatch(extV = EXT_PROTOCOL_VERSION, bridgeV) {
  const bv = bridgeV === undefined || bridgeV === null || bridgeV === '' ? 1 : Number(bridgeV);
  if (!Number.isFinite(bv)) return `bridge 协议版本无法识别（扩展协议 ${extV}，bridge 返回 ${String(bridgeV)}）`;
  if (bv < extV) return `bridge 版本不匹配，请更新（扩展协议 ${extV}，bridge 协议 ${bv}）`;
  if (bv > extV) return `bridge 协议过新，请更新扩展（扩展协议 ${extV}，bridge 协议 ${bv}）`;
  return '';
}
