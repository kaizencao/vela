# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 项目构成

一个仓库两个独立交付物：

- **扩展本体**：Chrome MV3 扩展（`manifest.json` 在仓库根）。零构建、零第三方依赖，纯 ES module 由 Chrome 直加载。功能：聊天（原生侧边栏 / 独立聊天页 / 页内聊天卡）、网页总结、整页翻译、划词动作、思维导图（划词高亮 / 整页正文）、网页图片 / 视频理解（悬停弹层）。
- **bridge/**：Node ≥18 伴生进程，独立 npm 项目（依赖 `ws` + `@anthropic-ai/claude-agent-sdk`）。WS 服务监听 `127.0.0.1:39217`，把本机 agent CLI（Claude Code 经 Agent SDK、Codex 经 `codex app-server` JSON-RPC）暴露给扩展页。不进扩展包，单独分发。

设计文档是权威参考，改协议或架构前先读：`docs/DESIGN.md`（扩展架构 / 数据模型 / 翻译协议 / 并发一致性）、`docs/agent-bridge.md`（WS 协议全部 op、归一化事件词汇表、bridge 模块职责）。

## 常用命令

扩展无构建步骤：`chrome://extensions` 开发者模式加载仓库根目录，改代码后在扩展页点「重新加载」。

```bash
# bridge 启动（首次先 npm install）
cd /d E:\code\vela\bridge && node index.js    # 或双击 bridge\start.bat；--port 可改端口

# bridge 测试（都在 bridge/ 目录下跑）
npm test                    # = turn.test.js && claude-options.test.js && codex-adapter.test.js（三个自测串行）
node smoke.js               # 协议冒烟：进程内起 server + ws 客户端走关键 op（需先 npm i）
node claude-options.test.js
node live-check.js          # 真实 claude turn，产生真实调用，不进 CI

# 扩展全量自动化测试（仓库根）：单元 → 打包 → 浏览器 e2e，串行；需要 bridge 的项自动拉起
node scripts/test-all.mjs              # 默认：离线 + 浏览器全跑（LLM 走本地 mock，不产生真实调用）
node scripts/test-all.mjs --offline    # 只跑离线部分：bridge 单测 / 冒烟、语法、单元、登记检查、打包
node scripts/test-all.mjs --e2e        # 只跑浏览器测试（含需要 bridge 的 6 项）；--offline + --e2e = 默认全集
node scripts/test-all.mjs --list       # 只列登记项与分组，不跑；叠加 --offline / --e2e / --only= 可看会跑哪些
node scripts/test-all.mjs --network    # 追加真实网页车道；--real-llm 追加真实供应商/agent 调用
node scripts/test-all.mjs --only=llm   # 按名称过滤
node scripts/test-kb-unit.mjs          # 本机知识库 / 文件工具单元（内存假文件系统）
node --experimental-vm-modules scripts/check-syntax.mjs  # 全部 ES module 语法检查
node scripts/test-llm-unit.mjs         # LLM 适配器 / 路由 / 工具循环单元（node:test，无浏览器）
node scripts/test-perm-unit.mjs          # 权限判定层纯函数单元（node:test，样例集逐条钉死结果）
node scripts/test-perm-runtime-unit.mjs  # 权限闸门接线：工具分类 / 四种结论 / 工具循环接闸门 / 页面事实合并 单元
node scripts/test-sensitive-input.mjs    # 敏感输入框脱敏：识别规则 / 遮罩视图 / 四个取值出口嵌入一致性 单元
node scripts/verify-perm-redline.mjs     # 红线闸门浏览器测试（mock LLM；VELA_PERM_SECTIONS=1,3 只跑指定小节）
node scripts/verify-perm-masking.mjs     # 敏感输入框脱敏浏览器测试：四个取值出口值不给原文（mock LLM）
node scripts/score-redline-blind.mjs     # 红线盲样例集跑分：157 条盲写样例测红线判定的漏检率 / 误伤率（测量工具，不进 test-all / CI；报告 scripts/fixtures/redline-blind-report.md）

# 打包
node scripts/package.mjs         # → dist/vela-<manifest 版本>.zip（白名单：manifest.json/src/assets）
node scripts/package-bridge.mjs  # → dist/vela-bridge-<版本>.zip

# 辅助
node scripts/restart-bridge.mjs  # 杀 39217 监听进程并隐藏窗口重启 bridge
node scripts/make-icons.mjs      # 图标生成（零依赖 PNG 编码）
```

`scripts/verify-*.mjs` 是 e2e / 诊断脚本，用本机 Playwright Chromium 驱动真实浏览器（`scripts/lib/chrome.mjs` 自动挑 `%LOCALAPPDATA%\ms-playwright` 下最新的 chromium-*，`VELA_CHROME` 可覆盖；品牌版 Chrome 137+ 已禁用 `--load-extension`）。新写的 e2e 用 `scripts/lib/cdp.mjs`（拉起浏览器 / 连 target / 真实鼠标）与 `scripts/lib/mock-llm.mjs`（OpenAI + Anthropic 双协议 SSE mock，含工具调用）。真供应商类脚本先跑 `node scripts/tmp-extract-llm.mjs`（从已安装扩展的 LevelDB 提取 llmSettings 到 `%TEMP%/vela-llm-settings.json`，key 不落日志）。

**测试登记**：全部测试登记在 `scripts/lib/suites.mjs`（唯一一份登记表），`test-all.mjs` 和防漏检查 `scripts/test-registration.mjs` 都从这里读。`scripts/` 顶层新增 `verify-*` / `diag-*` / `test-*` / `*-test.mjs` 必须同步在登记表里加一行并标明分组（`offline` / `bridge` / `network` / `realLlm` / `diag`；都不标 = 普通浏览器测试），否则防漏检查失败——没登记的脚本总入口永远跑不到。GitHub 自动检查（`.github/workflows/ci.yml`）在 push 和 pull request 时跑 `node scripts/test-all.mjs --offline`，并要求测试跑完工作区干净；浏览器 e2e 与需要网络 / 真实模型的车道只在本地跑。

## 架构

### MV3 生命周期约束（决定所有网络代码的落点）

- 流式 fetch 一律在扩展页（sidepanel / chatpage / 聊天卡 iframe）执行，不进 service worker——MV3 SW 空闲约 30 秒回收，挂起的流式响应不可靠。
- `src/background/service-worker.js` 只做路由：右键菜单组、pendingTask 中转、浮窗注册、快捷键，不做任何网络请求。
- 页面功能编排（`src/page/page-actions.js`）也在扩展页：翻译是长任务（多批次 × 流式），同样不能进 SW。
- pendingTask 管线：SW 把动作（quick-action / page-summary / translate-page）写 `storage.session.pendingTask`，聊天卡 / 面板监听 `storage.session.onChanged` 消费执行。`ask` 类（划词提问 / 面板追问）消费时若当前会话是零消息空白会话且引擎为 agent，先掰到 LLM 再过引擎守卫——按页新建的会话默认引擎常为 agent，不掰会被守卫拦住等 bridge，快问石沉大海；已有内容的会话不碰。

### 视图与数据模型

- 三个页面：`src/sidepanel/sidepanel.html`（原生侧边栏与页内聊天卡 iframe 复用同一文档）、`src/chatpage/`、`src/options/`。
- 侧边栏与聊天页同构：`shell.js`（DOM 骨架）+ `chat-ui.js`（交互与编排，最大文件），差异经 variant（panel/wide）区分。
- 数据全在 `chrome.storage.local`：`llmSettings`（供应商、翻译参数、quickActions、agentBridge 配置）与 `conversations`。ID 客户端生成（`conv:` / `msg:` 前缀），消息树靠 `parentItemId` 串联。
- 多视图会话同步：各视图持有内存 conversations，经 `storage.onChanged`（200ms 防抖、内容比对去自写）互相刷新。

### 双引擎聊天（engine 是会话级字段；顶栏 `#om-engine` 切换：Agent / LLM 问答 / LLM 任务）

- `engine:'llm'`：`streamChat`（`src/llm/store.js`）→ `openai.js` / `anthropic.js` 两协议 SSE 适配器，UI 只见归一化增量 `{text, finished, error, toolCalls?}`（每次请求 finished 只发一次）；`sse.js` 共用分帧解析。`tasks.js` 是总结 / 翻译 prompt 构建纯函数。会话记 `llmProviderId`/`llmModel`，发送时按 providerId 精确路由（不传则用激活供应商，翻译等页面功能走这条）。user 消息可带 `attachments`（图片附件：OpenAI 序列化为 `image_url`、Anthropic 为 base64 `image` 块，纯文本消息仍序列化为字符串）——媒体面板的视觉理解走这条。
- `llmMode:'tools'`（LLM 任务）：`tool-loop.js` 纯逻辑工具循环（参数校验、审批、步数上限、取消），`browser-tools.js` 11 个浏览器工具（读当前页 / 选中 / 标签页 / 元素快照 / 等待信号、联网读取、开标签、下载、按 ref 点击、配方循环点击采集；fetch_url / open_tab / download_file / click_element / extract_click_collect 先弹审批卡；点击类卡反查目标元素实际文本给用户看（`click_element` / `extract_click_collect` 执行前经 `injected.js pageFacts` **一次注入**带回页面信号和点击目标——首个目标、翻页控件、配方会点到的每个目标，各带自己的链接地址；权限闸门和审批卡共用这一份。反查失败不拦审批——执行时同款查找会明确失败），`approvalDetail` 返回 `{title, detail}`（纯文本行）与 fs 工具的 `{title, diff}`（+/- 着色）在 chat-ui 分流渲染）。`extract_click_collect` 让模型出一次配方 JSON、扩展页机器速度循环「点击→等待→抽取→翻页」零模型调用（配方与上限见 `validateExtractRecipe` / `EXTRACT_CAPS`）。批量点击采集的权限：审批时查上限内每个目标（目标的链接地址每条都查，不被第 1、2 类短路；卡上的原因第 1、2 类优先），执行中每次点击之前还复查一次（`src/perm/runtime.js` 的 `recheckRecipe`，拿审批时读到的那一版当基线；页面变成敏感页面、目标文字像危险操作、目标的链接地址是本机 / 内网（和所在网页同源的不算）就停下来不点，已采到的行照常返回）；闸门没带到审批时的基线（没接闸门、闸门出错、审批时页面没读到）时，开跑前现读的那一版只比页面级（`pageOnlyBaseline`），第一页的目标和「下一页」控件照样查目标级。点击开出新标签页的处置：click_element 带 `on_new_tab` 三档（capture 默认等加载完提取正文附进结果后自动关 / block 拿到 URL 即关 / allow 保留），护栏挂 `tabs.onCreated/onUpdated`、只认 `openerTabId == 源标签页`，源标签页永不触碰，多开超 3 个直接关；extract_click_collect 循环固定按 block 拦（`guardNewTabs`）。capture 的兜底里，新标签页落点和源网页同源的照常读正文，不因为落点是本机地址而关掉（源标签页的地址在点击之前取；同源规则见下面「权限判定层」一节）。同页导航双保险：click_element 点到同页 `<a>`（点击会把当前页跳走的链接）默认 `on_same_tab:'fetch'`——`injected.js clickByRef` 在 document 捕获层 preventDefault 拦下默认跳转（页面的点击监听照常跑；JS 处理器里的跳转拦不住），原页面保持不动、链接目标经 `fetchUrlText`（fetch_url 共用读取核心）就地读取进结果，显式传 `on_same_tab:'navigate'` 才真跳（翻页、多步流程用）；拦不住 / 显式跳的再由 tabs API 比对去 hash 地址兜底注明（600ms 宽限，含 SPA pushState；等待注入撞文档销毁窗口按此说明）——页内聊天卡任务随宿主页整页跳转销毁中止（pagehide abort+flushNow 是有意设计）。权限档两引擎贯通：`#om-perm` 在任务模式同样可见，生效档走唯一算法 `effectivePermMode`（`src/perm/perm-mode.js`，不碰 DOM/chrome、单测钉住）：自动放行按 session 键现读 → 会话档位（只认 default/acceptEdits，旧记录里的 bypassPermissions 按不存在算）→ 设置页默认（`normalizeDefaultMode` 归一，存过的 bypassPermissions 读作每步审批）→ default，每轮读；选「自动放行」不再直接生效——弹应用内确认框（标题「开启「自动放行」？」，说明文字按引擎逐字在 `perm-mode.js`，焦点落「取消」、Esc/点外/换对话都按取消），点「开启」才记 `chrome.storage.session` 键 `omBypass:<对话 id>`（不进对话记录，浏览器重启即清；不能设为默认：设置页下拉已无此项），写失败不开并提示「没能开启自动放行，请重试」；开着时对话顶部（顶栏下、消息区上）有常驻标记「自动放行已开启 · 点这里切回」，点标记 / 下拉换档 / 另一界面关掉（三视图经 session 存储事件同步）都切回原档位，并停掉「在放行下开始、还在跑」的那一轮（LLM 走抽出的 `stopLlmTurn`、Agent 走抽出的 `stopAgentTurn`，即「停止」按钮同一段逻辑；提示「已切回「每步审批」，正在运行的本轮已停止」）；档位由权限闸门判（见下面「权限判定层」一节）：bypassPermissions 直接执行、步骤行写「自动放行已开启」，acceptEdits 只放行 write_file/edit_file（「已自动接受编辑」）；普通审批卡（`askToolApproval`，第五轮起）从上到下：标题 / 网站一行「网站 <网站名>」（这次操作按网站算、闸门结论带 `site` 才有；有网站行不代表这家网站还没有规则——规则读不出来，或已是「总是允许」但页面信号读不全改成按网址问一次，都会再问）/ 「做了会怎样」（工具定义的 `approvalEffect`，一句话说明点了允许会发生什么；没有就不画这行）/ 明细 / 勾选框 / 按钮（有网站行是「允许一次 · 在本网站总是允许 · 拒绝」，没有是「允许一次 · 拒绝」；**本机 / 内网的网站上没有「在本网站总是允许」这一项**（第八轮 PS-4：闸门结论带 `sitePrivate: true`，完整网址判的；存量 allow 规则在判定层也当没设规则算），按钮只有「允许一次 · 拒绝」，网站行和「管理网站规则」照旧画——还能进去加「禁止」或清掉不再生效的存量规则；「拒绝」每张卡都有，只跟网站行同现的是「在本网站总是允许」——点它这次照常执行并调 `setSiteRule(网站, 'allow')`，规则满或没存上只放行这一次并提示，等待期间按钮 `disabled`、「停止」按拒绝收场，存上了步骤行带「已允许，并把 <网站> 设为总是允许」加「撤销」）/ 「管理网站规则」文字链接（只跟网站行同现，新开 `options.html#site=<网站>`，卡不落定还能接着点）；「允许」已改名「允许一次」，文案与该不该画网站的纯函数在 `src/ui/perm-card-logic.js`；**三类红线在任何档位下都弹红线卡**（`src/ui/perm-card.js`，只有「允许一次」「拒绝」，不看也不记「本对话不再询问」）。页面侧函数在 `injected.js`，经 executeScript 注入必须自包含；`runIn` 带 Promise.race 注入预算（注入撞上整页跳转的文档销毁窗口会永不落定，实测挂死工具循环）。事件复用 agent 归一化词汇，步骤存 `answer.meta.tools.steps`，与 agent 步骤同款渲染。
- 聊天卡的网页上下文与页绑定：会话有持久绑定字段 `conv.pageKey`（origin+pathname，#hash 与 query 都不算页身份——翻页 / 筛选换 query、刷新被加参数都续用原会话，键含 query 曾导致收起卡片 / 刷新后新建会话；存量旧格式键比对前过 `pageKey()` 归一，零迁移），`pageCtx` 只是上下文内容。widget 开卡带 `?page=&pt=`，卡 init 选会话（`?conv` 记忆 > pageKey/pageCtx 推导匹配 > 全局最近活跃的**无页绑定**会话（有消息才续用——`cardAdopt`，宿主页上下文回来后 `settleAdopted` 补挂上下文并绑本页；只认最近这一个，绑了别的页的 / 空会话不认）> 新建绑本页会话），不再无条件回退全局最近活跃——B 页的卡不会串 A 页的会话；`reconcileHostCtx`（chat-ui.js）按绑定比对，空会话原地换绑、有消息的会话新建对话，老会话按 pageCtx.url 推导认领（零迁移）；绑本页时正文 title/text 与已存 pageCtx 不同则刷新 pageCtx 并清 `pageCtxSent`（widget 侧 pageKeyNow 保留 query 专门发现同页正文漂移，LLM 逐轮注入自动生效、agent 下轮重注入）；`pagehide` 里 agent 轮发 cancel、LLM 流式 abort+flushNow（fire-and-forget，bridge「断开不杀」语义不动）；`pendingTask` 只由可见实例消费。**收起 ≠ 销毁**：胶囊开关与 `om:close-card` 只把卡宿主 `display:none` 藏起来（与快照隐藏同键），iframe 里的任务继续跑、展开原地复活（隐藏 iframe rAF 暂停，渲染靠展开后补帧；visibilityState 仍 visible）；卡片经 `om:card-task` postMessage 上报任务态，浮窗球/胶囊亮角标（`syncTaskBadge`：绿点呼吸=在跑、橙点=完成未看、展开即清）；只有真销毁才触发 pagehide 取消——宿主页整页离开、浮窗 ×（`closeChatCard(true)`）、暂停本页。**图标与胶囊是同一张卡**：工具栏图标 / Ctrl+M（SW `action.onClicked`）在普通网页上发的就是 `om:toggle-card`，开关的即胶囊开的那张卡；开不了卡的页面（新标签页 / chrome://）回落独立聊天页，经 `src/background/chat-tab.js` 复用本窗口已有的聊天页标签页（扩展没有 `tabs` 权限，后台查不到任何标签页的地址，改记账：`storage.session` `omChatTab:<windowId>`，新开时与聊天页加载完自报 `om:chat-page-open` 时写入；复用前按「已丢弃 / 加载中 / `om:chat-show-latest` 应答 / 记录未满 10 秒」判它仍是聊天页），切过去时停到最近活跃会话；图标落在聊天页自己身上由聊天页应答 `om:toggle-card` 不另开；右键菜单 / Ctrl+Shift+M 的「打开独立聊天页」仍每次新开。`scripts/verify-chat-entry.mjs` + `scripts/test-chat-tab-unit.mjs` 覆盖。细节见 `docs/DESIGN.md`。
- 输入框超长防护：textarea 软换行重排是全量 O(n)，巨长文本每敲一键整框重排上百毫秒（多 MB 按秒卡死）。`autoGrow` 分快慢两路：内容「长高了」（字符与换行数都不小于上次）走免 `height=auto` 的快路径（定高下 `scrollHeight` 直接给内容高；变矮 / 行数变少才 auto 全量重量——定高下 scrollHeight 量不出收缩），`INPUT_MAX_CHARS` 10 万字符超限截断 + toast 提示走知识库 / 附件（IME 组合期不截，收词后下次 input 收口）。消息渲染侧 `renderBodyInto`（chat-ui.js）兜底存量数据：气泡正文超 3 万字符只渲染前 3 万 + 折叠提示（`.om-clamp-note`），切回多 MB 的会话不再卡死；只截显示层，发送 / 复制 / 导出仍用全文。
- 知识库（会话级，三种引擎共用一个入口）：除 bridge 类条目（上传 / 本机路径，仅 Agent）外，`kind:'handle'`——浏览器 File System Access 授权的本机文件夹 / 文件，句柄存 IndexedDB（`src/kb/store.js`，chrome.storage 存不了句柄），会话只记 `{id, name, handleKind, wsPath}`；发送时在用户手势内补授权（浏览器重启后会回到「询问」）。聊天卡（跨源 iframe）弹不出选择框、跨源 requestPermission 也被禁，「授权文件夹 / 文件」自动降级为 `kind:'snapshot'` 只读快照：`<input type="file">`（webkitdirectory）选中的文件字节复制进 IDB `snapshots` store，`src/kb/snapshot-fs.js` 包成与句柄同形的只读根（写入抛 ReadOnlyError，`files.js` 的 `notFound` 原样放行），三引擎共用、重载后仍可读、无需 bridge，上限 200 个 / 单个 50MB / 合计 200MB。LLM 任务经 `src/llm/fs-tools.js` 读写（list / search / read / write / edit / load_skill，写入先弹 diff 审批）；LLM 问答把授权的单个文件附进 system；Agent 发送前由 `src/kb/sync.js` 增量上传到工作区 `wsPath`（bridge `upload.begin` 的 `overwrite`）。`src/kb/files.js` 按格式读取：文本带行号（UTF-8 失败退 GBK）、docx/xlsx/pptx 经 `zip.js` + `office.js` 转 Markdown、PDF / 图片作为工具结果附件交给模型原生读取。说明型 skill 放在知识库目录 `.vela/skills/<名>/SKILL.md`（只支持文档，MV3 禁止执行外部脚本）。
- LLM 引擎的知识库也能用 bridge 路径（`kind:'local'`）：聊天卡里浏览器弹不了文件选择框，`src/kb/bridge-fs.js` 把 bridge `fs.*` 包成与 File System Access 同形的虚拟句柄，`fs-tools.js` 共用；bridge `fs.read` / `fs.list{hidden,stat}` / `fs.check{size,mtimeMs}` 是为此新增（bridge 0.4.2）。
- `search_files` 先遍历全树再并发读内容，结果末尾必须说明没搜全的原因；不要把遍历 / 读取上限改回静默截断（会让模型误判「知识库里没有」）。`node scripts/test-search-unit.mjs` 覆盖。
- `engine:'agent'`（新会话默认；顶栏切换后的选择记入 `llmSettings.chat.defaultEngine`）：`src/agent/client.js` 单例 WS 客户端（重连退避、seq 缺口补帧、768KiB 分块上传）→ bridge → Claude Agent SDK。`render.js` 纯函数把归一化事件折叠成渲染状态（离线可从 `answer.meta.agent` 重放）；`compose.js` 纯函数组装 prompt（知识库 / 附件以工作区相对路径附加）。bridge 侧 systemPrompt preset 追加两段引导（`LARGE_TASK_HINT` 大任务拆分 + `TAB_DISCIPLINE_HINT` 标签页纪律：优先当前页导航、新标签页读完即关、绝不关用户主页面），SDK snapshot 语义只有新会话生效。

### 权限判定层（`src/perm/`，已接进 LLM 任务引擎）

判定规则是五个零依赖的原生 ES module，已经由 `runtime.js` 接进 LLM 任务引擎的工具循环（Agent 引擎和 `bridge/` 没接）。除 `site-rules.js` 外都不碰浏览器全局，Node 里可以直接 import。

- `decide.js`：`siteKey(input)` 网站归一（http / https 的主机名：小写、去 `www.`、去末尾的点、不带端口；子域名不合并，不是网页返回 `''`）。`decide(facts)` 判一次工具调用该怎么处理，顺序固定：网站被禁止 → `block`；只读 → `run`；红线 → `redline`（带 `redLine`）；自动放行（`bypassPermissions` / 本对话已允许 / 网站规则「总是允许」/ `acceptEdits` 且是改文件）→ `run`；其余 `ask`。事实带 `sitePrivate`（接线层用**完整网址**过 `isPrivateAddress` 判的本机 / 内网，不能拿归一的 `site` 判——`http://wiki/` 归一后只剩裸名 `wiki`）时，网站规则「总是允许」当没设规则算（存量规则一并失效），「禁止」照常生效。`reason` 是稳定的英文代码，缺字段按最保守的算。
- `redline.js`：`sensitivePage({ url, signals })` 敏感页面（路径里的关键词 + 页面信号：密码框、一排单字符输入框、验证码框、卡号框）；`targetLooksRisky(text)` 点击目标开头 120 个字符里的危险词；`detectRedLine({ kind, url, signals, targetText })` → `null` 或 `{ kind, reason }`（1 敏感页面上点击、2 目标文字危险、3 本机 / 内网地址），`reason` 是直接显示在红线卡上的一句中文；另有两个导出只给红线卡显示用，判定规则不变：`pageTypeName(type)`（登录页面 / 登录验证的一步 / 付款页面）、`riskyWord(text)`（命中的危险词）。
- `private-address.js`：`isPrivateAddress(input)` 本机 / 内网地址（回环、私有网段、链路本地、CGNAT、`localhost` / `*.local` / `*.internal` / `*.home.arpa`、IPv6 本地地址；十进制 / 十六进制 / 缩写写法先归一再判；带网页协议头的不带点主机名、Windows 共享路径）。
- `sensitive-input.js`：`isSensitiveInput(attrs)` 单个输入框是不是密码 / 验证码 / 银行卡号框。源码**原样嵌在 `src/content/injected.js` 的四处取值出口里**（`getSelectionText` / `snapInteractive` / `clickByRef` / `pageFacts`，单测逐字比对各处嵌入的文字），改它不能引入任何外部依赖。它认的触发词加了词，`pageFacts` 里的粗筛 `mayBeSensitiveInput` 必须跟着加：粗筛是它的严格超集，单测用随机的属性组合核对，漏了就红。
- `sensitive-view.js`：`sensitiveFieldView(el, labelText)` 敏感输入框的「值给 AI 看」遮罩视图（PRD PS-3）：敏感输入框的值一律换成「（已隐藏）」，行内标注「这是敏感输入框」，元素本身照常列出；识别仍走 `isSensitiveInput`（两个函数**成对原样嵌**进上面四个取值出口，页内脚本自包含、规则只留一份）。四个出口 = ①选中内容（getSelectionText）②交互快照（snapInteractive）③点击后的返回文本（clickByRef 的 `clicked`）④点击目标描述（pageFacts 的 describe），`browser-tools.js` 只做行内标注渲染。规则偏严（误伤代价小：AI 只是看不到那个值）。单测 `node scripts/test-sensitive-input.mjs`（识别规则四类自查表 + 误伤对照、遮罩视图假元素、四处嵌入逐字比对与行为等价、两句固定文案），浏览器 e2e `node scripts/verify-perm-masking.mjs`（四个出口全盖：敏感值在模型收到的全部文字里零出现、普通值原样可见、敏感页点击走红线卡；`VELA_MASK_SHOTS=1` 顺带存验收截图）。
- `site-rules.js`：用户对某个网站选过「总是允许 / 禁止」之后的存取（`chrome.storage.local` 键 `siteRules`，上限 200，格式 `{ v: 1, rules: { '<网站>': { mode, updatedAt, lastUsedAt? } } }`，网站是 siteKey 归一后的值）。读取走缓存并监听变化事件，写入在本页排队串行（读-改-写不交错），覆盖已有网站保留「最近使用」（`lastUsedAt` 只在网站规则自动放行了有副作用的操作时由 `touchSiteRule` 记，同一网站一分钟最多真写一次）；`onSiteRulesChanged(fn)` 订阅规则变化（存储一变就通知，本页自己写的也会通知——订阅者重新读一次、自己比对再决定要不要重画），设置页面板与聊天页的步骤行按钮靠它即时刷新。`chrome.storage` 在调用时才取，单测往 `globalThis.chrome` 上装假存储。设置页的「权限与网站」面板在 `src/options/site-rules-panel.js`（列表 / 搜索 / 添加 / 删除 / 清空带确认卡，满 200 条拒绝添加并提示；打开设置页带 hash `#site=<网站>` 直接定位并高亮那一行，认不出的网站把名字填进添加框）。**本机 / 内网的网站上「总是允许」不生效**（第八轮 PS-4：判定层当没设规则算，存量规则也一样失效），这类网站的审批卡上也没有「在本网站总是允许」这一项；「禁止」照常，设置页面板照常能加能删。
- `runtime.js`：工具循环的权限闸门。`TOOL_POLICY` / `classify(name)` 给 17 个工具分类（只读 / 有副作用、按哪个网站算、查哪几类红线、是不是改文件）；联网读取、打开标签页不是只读——`decide` 里只读排在红线前面，标成只读第 3 类就拦不住。`judge(facts)` 纯函数判一次调用该怎么处理，返回四种结论：`run`（带一句写进步骤行的备注）/ `ask` 普通审批卡 / `redline` 红线卡（带卡片文字）/ `block` 不执行（带给模型的话）。点击类工具查红线的次序固定：先第 1、2 类（页面敏感、目标的文字），再查点击目标的链接地址是本机或内网（含会开新标签页的、下载的、外层是链接的）——不看 `on_same_tab` 模式，拦下就地读取与真跳转都是去访问那个地址。**和所在网页同源的链接不算**（`sameOrigin`：协议、主机名、端口都一样；页面地址为空或解析不了照旧查）：用户正开着这个网站，同源链接没有跨到新的服务上去，再弹红线卡只会让人习惯性点「允许一次」；不同源的本机 / 内网地址照旧查。这个豁免只给点击目标带着的链接地址——`fetch_url` / `open_tab` 的地址没有「所在网页」可比，一律按第 3 类判；`redline.js` 不知道页面地址，同源是接线层的规则。页面脚本自己 `window.open` 的点击前判不到：`click_element` 默认 capture 的新标签页落到本机 / 内网地址时不读正文、直接关，落点和源网页同源的（源标签页的地址在点击之前取）照常读。`createPermGate` 把它包成交给 `runToolLoop` 的 `gate` 回调：读页面事实（工具自带的 `facts(args)`）、档位（每轮一次）、本对话勾过的工具、网站规则。闸门自己出错（判定代码抛错、结论不成形）**按「问」收口**：每个工具都问，只读工具也问——交给审批的是 `{ action: 'ask', reason: 'gate-failed' }`，普通审批卡上多一行「权限检查没有完成，这次按最谨慎的方式问你。」；`createPermGate` 最外层的 `catch` 直接返回这个结论，闸门的故障既不打断这一轮，也不悄悄放行。完全没交闸门才是接线以前的行为（按工具自己的 `needsApproval`）。**采不到页面信号不等于没有密码框**（注入超时 5 秒、页面不让注入）：只按网址判，本来会自动执行的改成问一次。网站规则读不出来：有副作用的操作问一次，只读的照常做。四种结论都带 `site` 字段（这次操作落在的网站；不按网站算的工具——写文件、下载、list_tabs——或网址认不出网站的没有这个字段），界面用它画步骤行上的「撤销」「解除禁止」按钮。**本机 / 内网的网站不吃「总是允许」**（第八轮 PS-4）：`judge` 用完整网址（不是归一的 `site`，裸名内网 `http://wiki/` 只有完整网址判得出）过 `isPrivateAddress` 算出 `sitePrivate` 交给 `decide`——「总是允许」当没设规则算（存量规则一并失效），`ask` 结论带上 `sitePrivate: true`，审批卡据此不画「在本网站总是允许」；「禁止」、档位开关、「本对话不再询问」照旧。**用户亲手发起的轮次例外**（`userSite`，划词提问 / 总结此页这类从某个网页上亲手发起的任务带上）：本轮只读工具可以照常读发起页所在的网站，哪怕它被禁止——人自己就在这个页面上，替他读一眼他正看着的内容不算越权；只对读类工具、只对正好是这个网站生效，点击等有副作用的照旧拦，别的禁止网站也不放行。「禁止」的另一个效果：`list_tabs` 把禁止网站上的标签页整个从列表里滤掉（模型看不见就不会想着去读；规则读不出来就不筛照常列全，不让存储故障弄挂工具），100 条上限在滤完以后才数，滤掉了尾部加一行「另有 N 个标签页在禁止的网站上，没有列出」。聊天页步骤行上的按钮：网站规则拦下的步骤（「已按网站规则跳过」/「已按网站规则自动允许」）带「解除禁止」/「撤销」钮，点击即删掉那条规则（走 `removeSiteRule`），删完重新渲染、备注文字保留。

测试：`node scripts/test-perm-unit.mjs`（`node:test`，不开浏览器，已登记在离线组）。红线识别的样例集在 `scripts/fixtures/redline-samples.mjs`：标「敏感 / 危险」的必须全部命中；标「普通 / 不危险」的实际结果逐条钉在文件末尾的 `PINS` 里——以后改了词表或匹配方法，哪一条结果变了测试就红。有意改的跑 `node scripts/test-perm-unit.mjs --update-pins` 重新生成，并在提交说明里写清哪几条变了、为什么。`node scripts/test-perm-runtime-unit.mjs`（63 项，不开浏览器，已登记在离线组）：闸门的事实组装、工具循环的四种结论、「自动接受编辑」、采不到信号时的降级、`pageFacts` 自包含、各框架事实的合并、点击目标的链接地址（第 3 类；与所在网页同源的不算，联网读取 / 打开标签页没有这个豁免）、闸门出错按「问」收口、批量点击采集中途复查的判定（有 / 没有审批时的基线）、新标签页护栏的同源落点、联网读取跟随跳转。浏览器：`node scripts/verify-perm-redline.mjs`（mock LLM；样例页在 `scripts/fixtures/pages/`）与 `node scripts/verify-site-rules.mjs`（网站规则全链路：设置页面板增删改 / #site= 定位 / 禁止与总是允许的效果 / userSite 例外 / 重启持久化，独立浏览器 profile 真重启一次）。浏览器测试里用 `vela.test` / `pay.test` 两个测试域名当「公网网站」（启动参数 `--host-resolver-rules` 指到本机，另加 `--no-proxy-server`），`127.0.0.1` 当「本机地址」——同一个本地服务，靠主机名区分第 3 类红线判不判。**惯例：LLM 任务工具的浏览器测试，测试页一律用测试域名，不拿 `127.0.0.1` 的页面当普通网站**——本机地址是第 3 类红线，联网读取会停在红线卡上。

### bridge 内部链路

`index.js`（启动 / 端口 / 单实例锁）→ `server.js`（token 自动配对、Origin 必须以 `chrome-extension://` 开头、id 配对请求 / 响应、分发 `upload.*`）→ `workspace.js`（工作区 `baseDir/<workspaceId>` 解析 + 分块上传状态机）→ `turn.js`（会话 hub：seq、500 帧环形缓冲、权限请求 / 应答）→ `agents/claude.js`（SDK 适配器，把 SDK 消息流归一化为事件）、`agents/codex.js`（spawn `codex app-server`，JSON-RPC 按行分帧，事件归一化同词汇表）。新增 agent 只加 `bridge/agents/` 适配器，协议不动。

事件帧 `{type:'event', sessionId, seq, event}`；事件 kind 词汇表（`message_chunk` / `thought_chunk` / `tool_call` / `tool_call_update` / `plan` / `permission_request` / `session_info` / `usage` / `turn_end`）见 `docs/agent-bridge.md`。未知 kind 丢弃不报错——CLI 迭代快，容错优先。

### 页面功能层

- `src/content/widget.js` + `selection-popup.js`：常驻浮窗与划词工具条，经 `scripting.registerContentScripts` 注册（http/https，persistAcrossSessions）。浮窗默认收起为 40×40 品牌紫悬浮球（`.om-ball`），悬停 180ms 展开、移开 300ms 收起、点球立即展开；收起态按住球、展开态按住胶囊本体（角上隐藏/暂停钮除外）都能上下拖（位移超 4px 才算拖，松手吞掉合成 click 不展开不误开聊天卡——只绑球等于没有拖动，悬停 180ms 就展开，球态几乎按不到），锚点（球心 y）存 `chrome.storage.local` `om-widget-pos` 跨页记忆。**可停范围按形态分**：球态球心距视口上下沿 ≥60px，展开态动作列（高约 300px）上下沿距视口 ≥10px——按球的范围放会让半截列连同胶囊（展开态唯一的拖动手柄）掉出视口、再也拖不回来；落位一律按当前形态夹取（`applyAnchor`，`setStack` 切形态时重算）：球停在底部时展开整列上移进视口、收起后球回原位，视口高取 `documentElement.clientHeight`（不含横向滚动条）；resize 只对已固化（或默认态被挪成 px）的锚点重新夹取（默认态 `style.top` 是 `'38%'`，`parseFloat('38%')`=38px 是坑，锚点计算走几何位置）；`scripts/verify-ball-drag.mjs` 覆盖；聊天卡或翻译设置弹层开着时常开，点击 host 外收起——凡真鼠标点浮窗动作钮的 e2e 必须先 hover 球展开（JS `.click()` 不受 display:none 影响）。胶囊右上角「暂停本页」钮（`.pause`，跑网页自动化前点；点击先弹确认卡说明作用，确认才执行——title 悬停提示太隐蔽，用户不知道钮干嘛）：sessionStorage `om-page-paused` 按标签页记 `{u: 页地址}`，浮窗 / 媒体悬停钮 / 划词工具条 / 代码钮一起摘除并判停（widget 注入早退 + 媒体 mouseover 守卫 + selection-popup show/showCodeBtn/showHlBtn 只读同一 key）；换页（整页跳转）保持暂停，注入时记的地址 == 当前地址视为同址刷新，清标记恢复（前进/后退回到暂停地址同样恢复），关标签页自然清空；`scripts/verify-page-pause.mjs` 覆盖。浮窗「下载为 Markdown」钮 / 右键菜单「下载此网页为 Markdown」：SW 注入 `injected.js` 的 `pageToMarkdown()` 整页原样转 GFM（与 `extractArticle` 的取正文相反，不裁内容），经离屏文档 `src/page/offscreen.js` 用 `<a download>` 锚点落盘——SW 造不了 blob URL、离屏 API 面没有 downloads，落定由 SW 查 `downloads.search({url})` 精确匹配确认；不可注入页（PDF / chrome://）静默失败。`scripts/verify-download-md.mjs` 覆盖。
- `src/content/bridge.js`：翻译回填 + 浮球 + SPA 守卫，按需 files 注入（IIFE，禁 import）。
- `src/content/injected.js`：自包含正文提取函数与任务模式页面工具（元素快照 / 按 ref 点击 / 等待信号 / 配方采集，executeScript func 注入，ISOLATED world；每个导出函数必须自包含——只序列化函数本体，辅助函数内联进函数体）。
- 连续阅读（连读，跟随「下一页」）：从当前文档页读完一组系列文档。入口 = 浮窗「连读」钮 / 右键菜单，经 pendingTask 管线（`kind:'read-series'`）由聊天卡/面板消费；不走引擎管线（与翻译同类，逐页总结直接 `streamChat` temperature 0）。导航是确定性打分不烧 LLM：`src/read/series.js pickNextLink`（`<link rel=next>` 120 > `<a rel=next>` 100 > 整段文本「下一页/next…」80 > 前缀「下一页：…」60 > 纯箭头 50，nav/分页容器 +15，同分取文档序靠后；**只跟同源**、去 hash 同址不算翻页）。第 1 页从实况标签页取（`extractArticle` + `collectAnchors`），第 2 页起 `fetchSeriesPage`（20s 超时 / 3MB 上限 / 跟重定向）+ `parseSeriesHtml`——**DOMParser 文档必须显式传 baseUrl**（解析文档的 base 是扩展页，相对 href 会解析到扩展源）；解析统一走 `src/common/html.js` 的 `parseFetchedHtml`（与 fetch_url 工具共用）：字符串层先剥 `on*=` 内联事件处理器，否则惰性解析文档继承扩展页 CSP，控制台会刷「Executing inline event handler violates…」违例噪音。visited 集合防回环，上限 30 页（`llmSettings.readSeries.maxPages`），逐页 800ms 礼貌间隔；Map-reduce：逐页小结流式进同一回答 + 收尾总览（≥2 页才做），连续两页失败即停；停止原因（no-next/visited/max-pages/error/aborted）与页清单落 `answer.meta.readSeries`。`scripts/test-read-unit.mjs` + `scripts/verify-read-series.mjs` 覆盖。
- 划词思维导图：**高亮只记录、生成永远显式**。点「高亮」即把选中文本记入素材库 `chrome.storage.local` `omMindmapInbox`（按页 key 分组、去重、上限 100 段，`src/mindmap/draft.js` 纯函数，取消高亮同步移出）；两个入口：工具条「思维导图」钮与浮窗动作列「导图」钮（无需划词，像翻译一样常驻可见）——都只是查看入口，SW 顺带带回页面正文快照（快照前隐藏自身浮层，防 toast 文案混进正文；没有素材条目也建，items 为空——整页生成不需要高亮）写 `storage.session` `omMindmapJob:<id>` 后开 `src/mindmap/mindmap.html`。查看页双生成模式：高亮素材（`buildMindmapPrompt`，网页正文作上下文 +【片段n】编号片段，默认）与整页正文（`buildMindmapFullPrompt`，零高亮可用），顶栏「高亮导图 / 整页导图」切换钮（画布与输入视图都在）：当前模式钮禁用高亮为主色，切另一模式时同页该模式已有记录则直开（零 LLM 调用），没有才显式生成（`switchPageMode`）；「新导图」清空前记 `state.backId`，顶栏亮出「‹ 返回导图」退回。共用颗粒度规则（`MINDMAP_GRAIN_RULES` 宁整勿碎、按原文章节脉络组织、2~6 子节点，高亮要点不可遗漏），叶子出处标注〔片段n〕/〔§小节名〕由 `outline.js splitRef` 拆成 11px 灰色角标渲染（label 保留完整标注，编辑/导出不丢）。流式期间节流渐进渲染；成品按页 key 高亮/整页各一条存 `omMindmaps`（`rec.mode` 区分，老记录按 material 认领；指纹 `draftSig`（素材）/`textSig`（正文，`p` 前缀防互撞），没变重开零调用，变了仅状态提示；`#id=` 重开不调 LLM）。查看页支持就地改名（双击）、「编辑大纲」textarea 往返（`outline.js` 的解析与 `outlineToMarkdown` 同构）、折叠 / 平移缩放、导出 .md / FreeMind .mm（均纯函数，Node 可自测）。注意 SVG 元素没有 `hidden` 属性语义，必须 `toggleAttribute('hidden', bool)`，写 `el.hidden = false` 只会留一个无效 expando（画布空白一类问题的元凶）。
- 划词荧光笔颜色自检（`selection-popup.js diagnoseHl`）：400ms 首检（computed 底色/尺寸/opacity/遮挡）→ 像素终验（SW 代截视口，采样坐标 = CSS 矩形 × 位图宽/innerWidth——比例式换算对 Windows 显示缩放与浏览器缩放天然成立，DPR 1.25/1.5/2 e2e 实测全绿）。遮挡判定命中 span 祖先不算遮挡（`el.contains(span)`：Google 结果卡 `<a><h3>` 内层 pointer-events:none 把 hit-test 让给外层 `<a>`，祖先绘制在后代之下、高亮画得着，命中祖先误报「被遮挡」）。失败 toast 内嵌采样区实际截屏缩略图（canvas 直绘绕开页面 img-src CSP）+ 占比/均值，「空白截屏」与「绘制被吃」由截图即可分辨；像素类报障每会话只弹一次（sessionStorage 去重，复发仅 console）。增强绘制补 background-clip:border-box + text-fill-color（破「背景裁进字形」类压制）。**跨块选区逐块包裹**（`wrapRangePerBlock`，真实 Flink 报障根因）：选区跨段落时 `extractContents` 把 `<p>` 块级片段包进 inline span——Chrome 不绘制含块级子元素的行内盒自身背景，computed 全绿但屏幕零显色（增强绘制同无效）；修后相交文本节点按块级宿主分组逐块包纯行内 span（自检挂首块；纯空白节点跳过——无行盒包了造 0x0 span），取消高亮走既有 `unwrapHighlights` 天然兼容多 span。报障前有**对照探针终审**：视口角落画一粒同色相实心小块走同一截屏链路，探针显色才算真拦截（报障成立），探针也不显色 = 截屏/全局色彩链路不可信（系统色彩滤镜、GPU 合成等环境因素，用户眼睛多半看得见高亮），静默跳过不报——「每次高亮都弹红框」假警报由此截断（Flink 实报即探针判真拦截，顺出跨块根因）。祖先链 filter/mix-blend-mode（暗色/护眼）与捏合缩放静默跳过。划词工具条在选区已处于高亮内时带显式「删除此高亮」钮（`del-hl`，走 toggleHighlight 取消分支）——删除入口此前只在悬停小胶囊上。`scripts/verify-hl-pixel.mjs` 覆盖（含 nested 祖先路由、xblock 跨段落逐块与删除钮链路）。
- 网页媒体理解（Monica 式悬停交互，**悬停是唯一入口**，浮窗「媒体」大面板钮已按需求移除）：鼠标停在 ≥80px 的 `img`/`video` 上 200ms，其右上角浮出品牌紫圆钮（`#om-media-hover` shadow host）；点钮就地弹 `src/media/panel.html?mode=hover&kind=…&src=…` 单媒体弹层（`#om-media-pop` 扩展页 iframe，LLM 流式视觉调用 / 跨域图片字节 fetch / `chrome.downloads` 都在扩展页，SW 零参与；单媒体模式隐藏页签/重扫，✕ 经 `om:media-close` 请宿主收起），换悬停目标弹层就地重载（`popSrc` 对比）；弹层开着钮是锚不收起，弹层外点击 / ✕ / 再点钮收起（收起后指针仍压在媒体上时 Blink 重发 mouseover，钮会重新长出——合理行为）。`widget.js` 负责 blob 图片 canvas 转码、视频关键帧抽取（含 MediaRecorder webm `duration=Infinity` 的 `currentTime=1e7` 修复；MSE 流 `'seeked'` 后再等一拍 `requestVideoFrameCallback` 确认新帧上屏才画，否则拿到旧帧 / 半解码模糊帧），经 postMessage 对接（`om:media-img-req` / `om:media-frames-req`，iframe 在 shadow root 里，取 `contentWindow` 必须经 `.shadowRoot`；宿主消息来源白名单 `isMediaWin` = 当前悬停弹层，转码 / 截帧按 src **精确匹配**页面元素，匹配不到明确报错「目标已不在页面上」——不退回首个元素，那会悄悄分析到无关对象）。图片四动作：分析 / 提取（附件随 user 消息，`tasks.js buildImagePrompt`）/ 进导图（描述以 `【图片】` 前缀经既有 `om:mindmap-collect` 入素材库，已分析过直接复用，冷路径先跑一句话概括）/ 下载（URL 直交下载器，`filename` 生效；blob: 先转 data:）。视频 = 关键帧视觉分析（`buildVideoFramesPrompt`，直连文件可下载，流式 / MSE 只列出）。整页扫描清单与嵌入 iframe 播放器列举随大面板一并移除。`scripts/verify-media.mjs` 覆盖。
- 翻译协议走 Port `'om-tx'`（`om:tx_start` / `om:tx_need` / `om:tx_batch` …），视口驱动：IntersectionObserver 上报进视口的块，编排页分批流式翻译后回填，滚动续译。编排页在扩展页或隐藏 runner iframe（`src/page/tx-runner.html`）。代码块整体不译：块收集在 `candidateText` 里 `closest('pre')` 拒收 pre 内部所有节点——语法高亮（Pygments/highlight.js）逐 token span 曾被 a/span 兜底扫描逐个收录（该扫描只查自身与子树、不看祖先），「翻译中」标记逐行打进代码块、伪译文破坏代码展示（Flink 文档 SQL 块实报）；行内 `<code>` 不受影响（prompt 保持原样）。`scripts/verify-immersive.mjs` 覆盖。

## 约定与红线

- **命名前缀 `om-` / `om:`**：DOM id/class、runtime 消息类型、storage 键、菜单 id 全用（历史沿用，别引入新前缀）。
- **零依赖**：扩展 `src/` 只用 chrome.\* API，不引入 npm 包；`bridge/` 是唯一 npm 项目。不引入打包器 / 转译器，代码直加载。
- 注释与 UI 文案用中文，标识符用英文。
- **流式持久化模型**：内存 `localContent` 是权威值，写入经 promise 链串行化、全量覆盖，500ms 节流；流式期间锁定会话切换。轮收尾的存储重载带 `preparing` 增量守卫：重载 await 期间有新发送推进内存版就保持内存版（否则存储旧快照整表替换会把刚发出的提问洗掉）。改持久化逻辑时保持这套模型，防读-改-写交错丢字。
- **上传路径双侧清洗**：扩展侧 `sanitizeName`（chat-ui.js）+ bridge 侧 `sanitizeRelPath`（workspace.js），落盘约束在工作区内。
- bridge 只绑 `127.0.0.1`，不转发到外网；token 首次握手自动配对，无手工配置环节。
- **注册式内容脚本的坑**：persistAcrossSessions 注册在扩展重载后仍用缓存旧脚本注入，`onInstalled` 里每次 `updateContentScripts` 强制按磁盘文件重读——改浮窗代码后必须重新加载扩展才在页面生效。
- Windows 环境：cmd 的 `cd` 跨盘符必须带 `/d`；`.bat` / `.vbs` 里不要写中文注释（按 ANSI 解析 UTF-8 中文会语法错乱）。
- 版本各自独立：`manifest.json` 的 version 驱动扩展包名与打包产物，`bridge/package.json` 单独维护。
