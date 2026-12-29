// r42 拟人操作四件套——固定文案、交还 schema 键、终态枚举、超时值的单一导出常量源。
// 拟人化导航（open_tab / type_text / manual_step_required / nav-guard）与权限层（force-nav）
// 都从这里 import 常量；测试也按这些导出名断言，不各写一份字面量。
// injected.js 内嵌文案不受这里约束（源码原样嵌入 + 五出口比对单测，沿 r41 机制）。

// ---------- 导航管线（open_tab，F1） ----------

export const NAV_TIMEOUT_MS = 15000;      // 导航总预算（含 600ms 静默宽限，'current' 与 'new' 同管线）
export const NAV_QUIET_MS = 600;          // complete 后静默窗（窗内再发生 loading/url 变化→重新计时）
export const NAV_DETOUR_LIMIT = 2;        // 换路任务级上限（浏览器接受导航请求即计数）
export const RETRY_LIMIT = 1;             // 同动作原样重试上限（≤1 次）

export const NAV_MESSAGES = Object.freeze({
  reachedOutside: '到达了请求之外的地址',
  blockedScope: '任务已被阻断：到达了请求之外的地址，已停止并交还用户',
  tabChanged: '目标标签页已切换或关闭，本次操作未执行',
  navigating: '页面正在跳转，请稍后重试',
  retryExhausted: '同一操作已重试超限，请改用其他方式或向用户说明',
  resnapshotFirst: '提交结果尚未确认，请先调用 snapshot_interactive 确认后再重试',
  panelBound: '当前会话面板依附于本页面，本页导航会中断任务；请改用 target:\'new\' 或把任务移到侧栏 / 独立聊天页',
  // click_element on_same_tab:'navigate' 在聊天卡宿主下的同款拒绝（open_tab 的 panelBound 是 target:'new' 的口子，
  // 点击没有这个参数——替代路径是默认的就地读取）
  panelBoundClick: '当前会话面板依附于本页面，本页跳转会中断任务；请用默认的就地读取（不传 on_same_tab），或把任务移到侧栏 / 独立聊天页',
  // extract_click_collect 配方翻页（next）在聊天卡宿主下的同款拒绝（r42 残余任务①）：配方翻页
  // 多半是真跳转，宿主页跳走卡随页面销毁、正在跑的采集静默中止。配方的替代路径是去掉 next
  // （只采集当前页，单页采集不离开本页、照常可用），没有 on_same_tab 那样的参数可传
  panelBoundRecipe: '当前会话面板依附于本页面，配方翻页会跳走本页、连任务一起中断；请去掉配方的 next（只采集当前页），或把任务移到侧栏 / 独立聊天页',
  signalBAck: '已停止该路径的自动操作；可尝试其他真实路径，或交还用户处理',
  signalBAcked: '该路径已停止，请改用其他方式',
  returned: '任务已停止并交还用户处理',
  newTabOnce: '本任务已新开过标签页，不再新开（上限 1 个）',
  guardError: '任务状态校验失败，本次操作未执行',
});

// force-nav 撞红线的直接拒绝（不出导航确认卡，审批不能覆盖硬拒绝；与截图 redline-hard 同构、独立 reason）
export const NAV_REDLINE_MESSAGE = '当前导航目标命中红线规则，已拒绝';

// ---------- 确定性终局（F4） ----------

export const RETURN_SCHEMA_KEYS = Object.freeze(['step', 'expected_vs_actual', 'tried_paths', 'current_url', 'suggested_action']);
export const TERMINAL_STATES = Object.freeze(['completed', 'returned']);

// ---------- type_text（F3） ----------

export const TYPE_TEXT_MESSAGES = Object.freeze({
  sensitive: '这是敏感输入框，不能代填',
  refStale: 'ref 已过期（页面可能已重渲染或已跳转），请重新 snapshot_interactive', // 沿 typeByRef 既有文案
  identityChanged: '目标标签页或页面内容已变化，本次输入未执行',
  probeFailed: '无法读取目标输入框信息，已拒绝',
  writeFailed: '写入失败：页面可能已重渲染，请重新 snapshot_interactive',
});
