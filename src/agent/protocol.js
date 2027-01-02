// bridge 握手协议版本的匹配检查（PS-6）：不碰 DOM / chrome.* / WebSocket，
// Node 单测直接 import（bridge/server.test.js 钉住文案）。client.js 握手后调用。
// - 扩展端协议版本（EXT_PROTOCOL_VERSION）与 bridge 返回的 v 比对；
// - bridge 缺失版本字段按 1（老 bridge）——此时明确报「请更新」，而不是静默降级；
// - bridge 协议比扩展新也报错（方向相反，提示更新扩展）。
// 文案进聊天顶栏的连接错误提示，说清两边各是几。

export const EXT_PROTOCOL_VERSION = 2;

// hello 参数里的能力标记（r33 读页加法协商）：桥 parseCaps 只认 pageReadV1 === true，
// 旧桥不认识 caps 字段整个忽略（不崩）；旧扩展不发 caps → 桥按不支持算，读页工具自报不可用。
// 拼写与 bridge/agents/page-tool.js 的 PAGE_READ_CAP 共用这一份（单测钉两边一致）。
export const PAGE_READ_CAP = 'pageReadV1';

// r35 读页自动兜底截图能力（page.shot 反向 op）：同样加法协商，拼写与桥共用这一份
export const PAGE_SHOT_CAP = 'pageShotV1';

// r40 页面操作原语能力（page.snapshot / page.click 反向 op，agent 的
// page_snapshot_interactive / page_click 工具）：加法协商，拼写与桥共用这一份
//（bridge/agents/page-act.js 的 PAGE_ACT_CAP；单测钉两边一致）
export const PAGE_ACT_CAP = 'pageActV1';

// r41 页面输入原语能力（page.type 反向 op，agent 的 page_type 工具）：加法协商，
// 拼写与桥共用这一份（bridge/agents/page-type.js 的 PAGE_TYPE_CAP；单测钉两边一致）
export const PAGE_TYPE_CAP = 'pageTypeV1';

// r43 ref 交付集契约能力（K4）：快照走 na.delivery 登记幂等、执行前 SW 权威 verify、
// 外部整数编号域、tool_use_id→staging 关联。双向协商：扩展 hello caps 带它（桥 parseCaps 认）；
// 桥 hello 响应 caps 也带它（扩展据此决定桥链是否走 na 参数，四象限见 TRD §3.2）。
// 拼写与桥共用这一份（bridge/agents/contracts.js 镜像；单测钉两边一致）
export const REF_CONTRACT_CAP = 'refContractV1';

// hello 的 caps 参数：不碰 DOM / chrome.*，Node 单测直接 import
export function helloCaps() {
  return { [PAGE_READ_CAP]: true, [PAGE_SHOT_CAP]: true, [PAGE_ACT_CAP]: true, [PAGE_TYPE_CAP]: true, [REF_CONTRACT_CAP]: true };
}

// 返回错误文案（空串 = 匹配）。bridgeV 是 hello 响应里的 v 字段（可能缺失 / 非数字）。
export function protocolMismatch(extV = EXT_PROTOCOL_VERSION, bridgeV) {
  const bv = bridgeV === undefined || bridgeV === null || bridgeV === '' ? 1 : Number(bridgeV);
  if (!Number.isFinite(bv)) return `bridge 协议版本无法识别（扩展协议 ${extV}，bridge 返回 ${String(bridgeV)}）`;
  if (bv < extV) return `bridge 版本不匹配，请更新（扩展协议 ${extV}，bridge 协议 ${bv}）`;
  if (bv > extV) return `bridge 协议过新，请更新扩展（扩展协议 ${extV}，bridge 协议 ${bv}）`;
  return '';
}
