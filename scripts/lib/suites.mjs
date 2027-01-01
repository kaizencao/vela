// 测试登记表——全量入口（scripts/test-all.mjs）与防漏检查（scripts/test-registration.mjs）共用的唯一一份。
// scripts/ 顶层新增 verify-* / diag-* / test-* / *-test.mjs 必须在这里登记，否则防漏检查失败：
// 没登记的脚本总入口永远跑不到，等于没有测试。
//
// 每项 [名称, 命令参数, 选项]，按执行顺序排列（浏览器 e2e 多用固定调试端口，只能串行）。选项：
//   cwd     工作目录（缺省仓库根）
//   offline 离线组：不开浏览器、不联网——bridge 单测 / 冒烟、语法检查、单元、登记检查、打包
//   bridge  浏览器测试且需要 bridge 在线（127.0.0.1:39217 不在线时入口拉起本仓库 bridge）
//   network 需要真实外网，只有 --network 才跑
//   realLlm 需要真实模型，只有 --real-llm 才跑（产生调用）
//   diag    人工诊断用：任何模式都不跑（--list 可见），要用直接 node scripts/<文件>
//   timeoutSec 单独放宽这一项的超时上限（秒；缺省 300，见 test-all.mjs 的 run）——只放本地慢车道，
//           到点照样杀掉并显式记「超时截断，未完成」，不许静默当过
// 以上都没标的是普通浏览器测试（e2e，mock LLM / mock bridge，不需要 bridge 在线）。
// 分组判定见 groupOf。
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const BRIDGE = join(ROOT, 'bridge');

export const SUITES = [
  // ---- 离线组：不开浏览器、不联网（--offline；CI 只跑这一组）----
  ['bridge 单元（turn hub）', ['turn.test.js'], { cwd: BRIDGE, offline: true }],
  ['bridge server 协议收紧（来源 / token / 版本 / 事件投递 / root 约束）', ['server.test.js'], { cwd: BRIDGE, offline: true }],
  ['bridge 协议冒烟', ['smoke.js'], { cwd: BRIDGE, offline: true }],
  ['bridge claude 选项', ['claude-options.test.js'], { cwd: BRIDGE, offline: true }],
  ['bridge claude 内网红线钩子（地址抽取 / 四种收场 / 180 秒时限 / 撤卡）', ['claude-hook.test.js'], { cwd: BRIDGE, offline: true }],
  ['bridge codex 适配器', ['codex-adapter.test.js'], { cwd: BRIDGE, offline: true }],
  ['bridge 回滚：快照 / 还原三态 / 超 50MB 跳过 / turn-busy / remove 连带清理', ['rollback.test.js'], { cwd: BRIDGE, offline: true }],
  ['bridge 计划预览 + 时间线：TodoWrite → plan / ts / 流式丢块兜底 / render 往返', ['plan-timeline.test.js'], { cwd: BRIDGE, offline: true }],
  ['bridge 读页工具单元：截断（代理对安全）/ caps 三态 / 格式化 / handler 全路径 / MCP 形状', ['page-tool.test.js'], { cwd: BRIDGE, offline: true }],
  ['bridge 读页 turn 集成（假 query）：恰一次确认 / 反向通道 / 旧扩展不挂载 / bypass 单问', ['readpage-turn.test.js'], { cwd: BRIDGE, offline: true }],
  ['bridge 截图兜底单元 + turn 集成：阈值判定 / caps 三态 / 图片块组装 / 旧扩展降级 / 未知 caps 容忍', ['pageshot.test.js'], { cwd: BRIDGE, offline: true }],
  ['bridge SDK 鸭子 schema 回归（真 SDK 不 stub）：三方法齐备 / validateToolInput 正负例 / tools/call 全链路 / 泵存活钉（sdk-schema）', ['sdk-schema.test.js'], { cwd: BRIDGE, offline: true }],
  ['语法检查（全部 ES module）', ['--experimental-vm-modules', 'scripts/check-syntax.mjs'], { offline: true }],
  ['LLM 适配器 / 路由 / 工具循环 单元', ['scripts/test-llm-unit.mjs'], { offline: true }],
  ['本机知识库 / 文件工具 单元', ['scripts/test-kb-unit.mjs'], { offline: true }],
  ['search_files 覆盖完整性 + fetch_url 404 处理 单元', ['scripts/test-search-unit.mjs'], { offline: true }],
  ['思维导图大纲 / 导出 纯函数 单元', ['scripts/test-mindmap-unit.mjs'], { offline: true }],
  ['连续阅读链接跟随 / prompt 单元', ['scripts/test-read-unit.mjs'], { offline: true }],
  ['工具栏图标路由 / 独立聊天页复用 单元', ['scripts/test-chat-tab-unit.mjs'], { offline: true }],
  ['⌘K 命令面板纯函数：匹配 / 排序 / 循环取档 / 分节 单元', ['scripts/test-command-palette-unit.mjs'], { offline: true }],
  ['引用选中文字纯函数：发送拼接 / chip 截断 单元', ['scripts/test-selection-ref-unit.mjs'], { offline: true }],
  ['截图提问纯函数：文件名 / 等比缩放 / dataUrl→File / 截图 chip 替换 单元', ['scripts/test-screenshot-qa-unit.mjs'], { offline: true }],
  ['整页长图核心纯函数：预算钉值 / 帧几何与条带连续性 / 滚动面判定 单元', ['scripts/test-fullpage-core-unit.mjs'], { offline: true }],
  ['权限判定层：网站归一 / 审批判定 / 红线识别 / 敏感输入框 / 网站规则 纯函数 单元', ['scripts/test-perm-unit.mjs'], { offline: true }],
  ['capture_viewport 纯函数：代次绑定矩阵 / 截图预算 / 附件形状 / forceConfirm 判定 单元', ['scripts/test-viewport-unit.mjs'], { offline: true }],
  ['权限闸门接线：红线卡文字 / 工具循环四种结论 / 自动接受编辑 单元', ['scripts/test-perm-runtime-unit.mjs'], { offline: true }],
  ['r42 拟人导航单元：nav-contracts 常量单一源 / mainDomain 四类用例 / decide force-nav 矩阵 / judge navConfirm 与绑定贯穿', ['scripts/test-nav-contracts-unit.mjs'], { offline: true }],
  ['r42 拟人导航单元：nav-guard 转移表与阻断事件分组 / nav-guard 终局与五字段', ['scripts/test-nav-guard-unit.mjs'], { offline: true }],
  ['r42 拟人输入单元：type_text 身份与复核 / type_text 脱敏矩阵', ['scripts/test-type-text-unit.mjs'], { offline: true }],
  ['r42 修复轮 4 单元：click 子步骤失败账本键（wait_for / fetch_url 身份共键、证据闭合、主键只记点击）', ['scripts/test-click-ledger-unit.mjs'], { offline: true }],
  ['r42 最小修复单元：ref 标签页作用域 / 任务目标页锁定 / 策略五要素', ['scripts/test-r42-minfix-unit.mjs'], { offline: true }],
  ['r43 A 包导航账本 QA：验收 1a-m+2 可重放事件序列 / 生产收尾组合函数 / 生命周期矩阵 / A1A2A3 反例（离线）', ['scripts/verify-nav-ledger-qa.mjs'], { offline: true }],
  ['r43 B 包审批与执行授权 QA：验收 7a-h 调度器 / 响应锁 / hub 迟到矩阵 / 恢复链与契约两端一致（离线）', ['scripts/verify-perm-recovery-qa.mjs'], { offline: true }],
  ['r43 C 包 ref 交付契约 QA：编号域与换算 / 截断边界不授权 / token 不出页 / 多入口一致 / 新快照旧编号拒绝 / 审批等待期失效（离线）', ['scripts/verify-ref-contract-qa.mjs'], { offline: true }],
  ['r43 C 包 SW 生命周期 QA：六类状态表 / 四态交叉表 / 就绪握手 / na.delivery 四消息幂等失败码 / 两注入入口（离线）', ['scripts/verify-sw-lifecycle-qa.mjs'], { offline: true }],
  ['r43 D 包错误契约 QA：真 SW 原始出口起步的四码端到端 / 五字段无第六字段 / 注入超时不降格 stale_ref / 降级线两阶段 / cap-missing 交叉表④ / 方案 A 两引擎差异 / 哨兵不进 K6 错误面（离线）', ['scripts/verify-error-contract-qa.mjs'], { offline: true }],
  ['审批卡按网站放开：网站行 / 做了会怎样 / 总是允许落定 单元', ['scripts/test-perm-card-unit.mjs'], { offline: true }],
  ['自动放行：生效档位 / session 键名 / 确认框与提示文案 / 设置归一 单元', ['scripts/test-perm-mode-unit.mjs'], { offline: true }],
  ['敏感输入框脱敏：识别规则 / 遮罩视图 / 五个取值出口嵌入一致性 单元', ['scripts/test-sensitive-input.mjs'], { offline: true }],
  ['agent 读页扩展侧单元：受限页判定 / 截断孪生同源 / hello caps / 接线结构钉', ['scripts/test-page-read-unit.mjs'], { offline: true }],
  ['agent 截图兜底扩展侧单元：hello caps / 桥常量 / client·SW 接线结构钉 / screenshot-qa 零改动', ['scripts/test-page-shot-unit.mjs'], { offline: true }],
  ['跨帧正文抽取合并策略：过滤 / 排序 / 上限 / 截断标注 / 零回归逐字节 单元', ['scripts/test-frame-merge-unit.mjs'], { offline: true }],
  ['agent 读页质量判断：codepoint 计数 / stats 组装 / pageNeedsShot 判定矩阵 / 桥·扩展接线钉 单元', ['scripts/test-page-quality-unit.mjs'], { offline: true }],
  ['agent 页面操作原语：act caps 加法 / 桥 handler 全路径 / 点击与快照格式化 / omxRef 对齐 / 桥·扩展接线钉 单元', ['scripts/test-page-act-unit.mjs'], { offline: true }],
  ['agent 页面输入原语：type caps 加法 / 桥 handler 全路径 / 敏感框零回显 / 输入格式化 / 桥·扩展接线钉 单元', ['scripts/test-page-type-unit.mjs'], { offline: true }],
  ['会话分键存储：差量写 / 单键原子 / 旧表迁移与自愈 单元', ['scripts/test-storage-unit.mjs'], { offline: true }],
  ['多窗口占用：心跳 / 过期边界 / 自排除 / 降级与守卫接线 单元', ['scripts/test-occupancy-unit.mjs'], { offline: true }],
  ['容量提示与写满处理：常量钉值 / 未保存标记 / 逐条隔离与基线回归 / 接线与结构钉 单元', ['scripts/test-capacity-unit.mjs'], { offline: true }],
  ['备份 / 恢复：生成与密钥剔除 / 文件名 / 解析与合并 / 恢复导入与锁 单元', ['scripts/test-backup-unit.mjs'], { offline: true }],
  ['品牌标识一致性', ['scripts/test-brand.mjs'], { offline: true }],
  ['旧紫收编守卫：src/ 无旧紫族字面量 / 次要面零散十六进制 / A 档三页挂 tokens', ['scripts/test-old-purple-ban.mjs'], { offline: true }],
  ['打包扩展', ['scripts/package.mjs'], { offline: true }],
  ['测试登记完整性（防漏检查）', ['scripts/test-registration.mjs'], { offline: true }],

  // ---- 浏览器组：mock LLM / mock bridge，不需要 bridge 在线 ----
  ['扩展冒烟（SW / 三页面 / 会话交互）', ['scripts/smoke-test.mjs']],
  ['LLM 问答 + 任务模式 e2e（mock LLM）', ['scripts/verify-llm-chat.mjs']],
  ['本机知识库 + 文件工具 e2e（mock LLM）', ['scripts/verify-kb-tools.mjs']],
  ['聊天卡网页上下文跟随宿主页（mock LLM）', ['scripts/verify-card-ctx.mjs']],
  ['引用选中文字：页面卡链路 / chip / 发送拼接 / 活动页读取（mock LLM）', ['scripts/verify-selection-ref.mjs']],
  ['截图提问：截可视区 → 压缩 chip → LLM 收图片附件 / 受限页降级（mock LLM）', ['scripts/verify-screenshot-qa.mjs']],
  ['整页长图：逐屏滚动拼接 → 附件管线 / 边界拒绝与取消还原（mock LLM）', ['scripts/verify-fullpage-qa.mjs']],
  ['三十六轮体验修复：建议 chips 点击即发送 / 长图拒绝自动补截当前屏 / 补截失败不吞错（mock LLM）', ['scripts/verify-r36-ux.mjs']],
  ['划词工具条全量', ['scripts/verify-selection.mjs']],
  ['高亮真实输入路径', ['scripts/verify-highlight-input.mjs']],
  ['高亮像素终验', ['scripts/verify-hl-pixel.mjs']],
  ['高亮自检告警', ['scripts/verify-hl-diag.mjs']],
  ['高亮强制深色', ['scripts/verify-hl-forcedark.mjs']],
  ['跨行高亮不误报遮挡', ['scripts/verify-hl-multiline.mjs']],
  ['划词与页面滚动', ['scripts/verify-sel-scroll.mjs']],
  ['扩展重载后划词可用', ['scripts/verify-ext-reload.mjs']],
  ['扩展重载后旧聊天卡不刷错误并自动刷新', ['scripts/verify-ctx-invalid.mjs']],
  ['打包产物高亮', ['scripts/verify-package-hl.mjs']],
  ['剪贴板兜底', ['scripts/verify-copy-fallback.mjs']],
  ['沉浸式翻译回填', ['scripts/verify-immersive.mjs']],
  ['ARIA div 表格翻译（x.ai 型）', ['scripts/verify-aria-table.mjs']],
  ['顶栏导航与弹层翻译（x.ai 型）', ['scripts/verify-top-modal.mjs']],
  ['面板追问转 agent', ['scripts/verify-followup-agent.mjs']],
  ['agent 模型下拉跟随所选 agent（mock bridge）', ['scripts/verify-agent-models.mjs']],
  ['划词思维导图 e2e（mock LLM）', ['scripts/verify-mindmap.mjs']],
  ['网页媒体悬停 e2e（mock LLM）', ['scripts/verify-media.mjs']],
  ['连续阅读（跟随下一页）e2e（mock LLM）', ['scripts/verify-read-series.mjs']],
  ['下载网页为 Markdown e2e', ['scripts/verify-download-md.mjs']],
  // 排在下载之后、bridge 之前：相邻两项不用同一个调试端口（下载与 PDF 都是 9393）
  ['悬浮球 / 胶囊拖动换位与位置记忆', ['scripts/verify-ball-drag.mjs']],
  ['本页暂停（浮窗 / 划词 / 媒体钮让路）', ['scripts/verify-page-pause.mjs']],
  ['聊天入口一致性（图标 / 胶囊 / 独立聊天页，mock LLM）', ['scripts/verify-chat-entry.mjs']],
  ['聊天卡按页绑定会话 + 关页停跑（mock LLM）', ['scripts/verify-card-page-bind.mjs']],
  ['收起聊天卡不杀任务 + 任务角标（mock LLM）', ['scripts/verify-card-collapse-keep.mjs']],
  ['超长消息渲染截断（mock LLM）', ['scripts/verify-render-clamp.mjs']],
  ['⌘K 命令面板：呼出 / 过滤 / 键盘导航 / 动作执行 / 会话切换 / 流式不重画（mock LLM）', ['scripts/verify-command-palette.mjs']],
  ['PDF 标签页总结管线（mock LLM）', ['scripts/verify-pdf-doc.mjs']],
  ['LLM 任务循环点击采集 + 同页链接拦截（mock LLM）', ['scripts/verify-extract.mjs']],
  ['当前屏截图 capture_viewport：强制确认卡 / 每任务一张与轮数预算 / 代次作废 / 图片回灌与过期 / 敏感页拦截（mock LLM）', ['scripts/verify-viewport-shot.mjs']],
  // 红线组全跑约 11 分钟（第 13 节的页面往返计时测量占大头），300 秒必截断：单独放宽到 900 秒。
  // 本地车道（自带浏览器 / mock LLM / 本地服务），CI 只跑 --offline 不含它；放宽不影响其余脚本的 300 秒。
  ['红线闸门：三类红线 × 三种档位弹红线卡（mock LLM）', ['scripts/verify-perm-redline.mjs'], { timeoutSec: 900 }],
  ['网站规则：设置页面板 / #site= 定位 / 禁止与总是允许的效果（mock LLM）', ['scripts/verify-site-rules.mjs']],
  ['审批卡按网站放开：网站行 / 做了会怎样 / 在本网站总是允许（mock LLM）', ['scripts/verify-perm-card.mjs']],
  ['自动放行：确认框 / 常驻标记 / 切回停轮 / 不跨重启（mock LLM）', ['scripts/verify-perm-bypass.mjs']],
  ['敏感输入框脱敏：四个取值出口值不给原文（mock LLM）', ['scripts/verify-perm-masking.mjs']],
  ['会话分键存储迁移：全新装 / 旧表升级 / 坏状态自愈', ['scripts/verify-storage-migrate.mjs']],
  ['多窗口占用提示：双聊天页只读与解除（mock LLM）', ['scripts/verify-occupancy.mjs']],
  ['容量提示与写满处理：横幅 / 自动重试 / 存储占用面板（mock LLM）', ['scripts/verify-capacity.mjs']],
  ['备份全部会话 / 从备份恢复 e2e（设置页，下载捕获）', ['scripts/verify-backup-restore.mjs']],
  ['agent 读页工具：审批卡恰一次确认 / 拒绝可续聊 / hello caps / 真实 SW 读正文（mock bridge）', ['scripts/verify-readpage.mjs']],
  ['agent 读页截图兜底：正常页零触发 / 阈值页恰一帧含图 / 旧桥降级注明 / 直探收场码（mock bridge）', ['scripts/verify-pageshot.mjs']],
  ['跨帧正文抽取：read_tab / page.read 合并子帧、无子帧逐字节回归、失败静默降级、短主帧富子帧不触发截图兜底（mock LLM + mock bridge）', ['scripts/verify-frame-text.mjs']],
  ['agent 读页质量判断：目录页 / iframe·canvas 线索触发 / 普通页与取到帧页零行为 / 旧扩展模拟走 <200（mock bridge）', ['scripts/verify-page-quality.mjs']],
  ['agent 页面操作原语：快照编号与敏感掩码 / 点击等待信号 / 同页拦截注明 / navigate 真跳失效注明 / 新标签拦截 / 拒绝可续聊 / 旧扩展升级提示（mock bridge）', ['scripts/verify-page-act.mjs']],
  ['agent 页面输入原语：覆盖 / 追加 / 敏感框审批卡与零回显 / 非 input 拒写 / 等待信号 / Enter 提交导航注明 / 旧 ref 失效 / 拒绝可续聊（mock bridge）', ['scripts/verify-page-type.mjs']],
  // r42 车道八段（stub 三反例 + 目标切换 + 场景 A/B/C + 主域变体 + CDP 真注入），全跑约 10 分钟：放宽到 900 秒。
  ['r42 拟人四件套：open_tab 导航管线 stub 三反例 / 目标切换三位置 / 场景 A 浮层搜索 / 场景 B 换路与交还 / 场景 C 登录墙交还 / 主域边界变体 / CDP 真注入身份失效（mock LLM）', ['scripts/verify-humanize-qa.mjs'], { timeoutSec: 900 }],

  // ---- 浏览器组：需要 bridge 在线（入口确认 127.0.0.1:39217，不在线就拉起本仓库 bridge）----
  ['知识库同步到 Agent 工作区（bridge）', ['scripts/verify-kb-agent-sync.mjs'], { bridge: true }],
  ['卡片里 LLM 任务经 bridge 读写本机路径（bridge）', ['scripts/verify-kb-bridge.mjs'], { bridge: true }],
  ['会话导出（bridge）', ['scripts/verify-export.mjs'], { bridge: true }],
  ['设置页自动配对（bridge）', ['scripts/verify-auto-pair.mjs'], { bridge: true }],
  ['设置页检测/启动序列（bridge）', ['scripts/verify-button-sequence.mjs'], { bridge: true }],
  ['设置页启停按钮（bridge，含停止）', ['scripts/verify-agent-buttons.mjs'], { bridge: true }],

  // ---- 需要真实外网：--network 才跑 ----
  ['真实页高亮（Flink 文档）', ['scripts/diag-highlight-real.mjs'], { network: true }],
  ['打包产物 × 真实页高亮', ['scripts/verify-package-hl-flink.mjs'], { network: true }],

  // ---- 需要真实模型：--real-llm 才跑（产生调用）----
  ['真实供应商整页翻译', ['scripts/verify-translate-real.mjs'], { realLlm: true }],
  ['真实供应商 LLM 问答 + 任务模式', ['scripts/verify-llm-real.mjs'], { realLlm: true }],
  ['bridge 真实 claude turn', ['live-check.js'], { cwd: BRIDGE, realLlm: true, bridge: false }],
  ['读页真实探针：canUseTool 覆盖 MCP / bypass 钩子生效 / 三档恰一次确认', ['readpage-probe.mjs'], { cwd: BRIDGE, realLlm: true, bridge: false, timeoutSec: 900 }],
  ['截图兜底真实探针：SDK MCP 工具结果带 image 块（机械 + 模型双确认）', ['imageshot-probe.mjs'], { cwd: BRIDGE, realLlm: true, bridge: false, timeoutSec: 900 }],

  // ---- 人工诊断用：默认 / --offline / --e2e 都不跑，只进 --list ----
  ['高亮无色问题人工诊断（真实页 nightlies.apache.org）', ['scripts/diag-hl-real.mjs'], { diag: true }],
  ['二十五轮 UI 截图（审批卡 / 红线卡 / 建议 chips / 会话列表 / 浮窗任务态，亮暗各一套）', ['scripts/diag-r25-shots.mjs'], { diag: true }],
  ['二十六轮暗色 360px 走查截图（旧紫收编后：options / chat 空态与审批卡 / 浮窗任务态 / sel-panel / media）', ['scripts/diag-r26-shots.mjs'], { diag: true }],
  ['二十七轮走查截图（计划卡亮暗 / 时间线 / 回滚按钮与确认 / 还原提示行 / 旧桥降级真测）', ['scripts/diag-r27-shots.mjs'], { diag: true }],
];

// 分组：登记项归属哪条车道。判定顺序即优先级，从特例到一般。
export function groupOf(opts = {}) {
  if (opts.diag) return 'diag';
  if (opts.realLlm) return 'realLlm';
  if (opts.network) return 'network';
  if (opts.offline) return 'offline';
  if (opts.bridge) return 'bridge';
  return 'e2e';
}

export const GROUP_LABELS = {
  offline: '离线',
  e2e: '浏览器',
  bridge: '浏览器+bridge',
  network: '需要网络（--network）',
  realLlm: '需要真实模型（--real-llm）',
  diag: '诊断用',
};
