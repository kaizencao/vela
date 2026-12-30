# r42 京东实测失败 · 根因调查报告（第一阶段）

- 日期：2026-12-30。分支 `round42-jd-rootcause`（基于 origin/main 7cca656，manifest 1.21.0）。
- 任务：只读取证失败会话 → 隔离复现 → 根因定位 → 建议最小修复范围。本阶段零实现代码改动。
- 证据文件：`assets/jd-owner-transcript.json`（owner 失败会话全量转写）、`assets/jd-repro-passport-login-wall.png`、`assets/jd-repro-chatpage-steps.png`。

## 结论（TL;DR）

**主根因是京东的墙，不是 r42 的代码。** 京东对未登录桌面端搜索有两道硬墙：登录墙（`passport.jd.com/new/login.aspx`，回跳 search.jd.com）和风控验证页（`cfe.m.jd.com/privatedomain/risk_handler/…`「京东验证」）。未登录的匿名会话无论用真实标签页提交搜索、还是 `fetch_url` 直取搜索地址，都拿不到任何搜索结果。引擎在墙前按设计硬停交还（`manual_step_required`），行为正确。「完全不可用」的体感 = 墙本身 + 绕路浪费的步骤 + 交还后任务不能自续。

r42 拟人化导航不是回归：失败会话转写里 r42 的各项机制（open_tab 导航管线、type_text 写前探针与提交确认语义、wait_for 拒绝未确认重试、manual_step_required、权限闸门与网站规则）**全部按设计工作**。把代码回滚到 1.20.0 同样到不了结果页——墙还在。

放行盲区属实：r42 复审只覆盖夹具测试（offline 42 组/909、全量 101 组/2461），真实京东从未进过任何测试车道。

## 一、只读取证

### 1.1 版本取证

- 生产现状：`E:\code\vela` 工作区内容 = 1.20.0（已回滚）；桥 0.13.0 存活（`/health` 正常，21:48:48 重启 pid 36212）。
- **实测时扩展为 1.21.0（r42）**——由失败会话转写里的 r42 专属文案与 main 源码逐一比对锁定：
  - type_text 提交确认语义「提交是否生效需重新 snapshot_interactive 确认（回车本身不算证据）」→ `src/llm/browser-tools.js:1646`
  - `manual_step_required` 工具 → `src/llm/browser-tools.js:1655`
  - wait_for 拒绝文案「提交结果尚未确认，请先调用 snapshot_interactive 确认后再重试」→ `src/llm/nav-contracts.js:19`
  - open_tab 附面板拒导航文案「当前会话面板依附于本页面…」→ chat-ui/浏览器工具层

### 1.2 桥侧取证（转写不在桥上）

- 桥只有三行启动日志（`bridge/index.js`），无逐会话日志、无转写 HTTP 端点；500 帧环形缓冲是内存态，随 21:48 重启清空。桥侧无转写可取。

### 1.3 会话恢复（扩展侧 LevelDB）

owner Chrome（Default profile）扩展存储 `mfhbg…/000515.log`（最后写入 2026-12-29 21:22）。写了两个零依赖只读解析器（放 Temp，未改仓库）：

- WAL 解析（`vela-jd-extract3.mjs`）：剥 32KB block 帧头 + 按 write batch（seq/put/key/value）解析。存储布局为**每会话一键** `conv:<uuid>` + `conversations.index` + `siteRules`。
- sstable 解析（`vela-sst-extract.mjs`）：footer/handle → index block → data block（含纯 JS snappy 解压、uvarint 前缀压缩键）——提取 `llmSettings`（000499.ldb）供隔离复现用，key 未落日志。

命中失败会话：**conv:b5e5aba1「帮我打开京东网页搜索儿童自行车排名前五的产品」**，engine=llm / llmMode=tools（LLM 任务模式），挂在 `bigmodel.cn/glm-coding` 页的聊天卡上，2026-12-29 21:13:24 – 21:15:24（约 2 分钟），18 步工具调用。供应商与复现所用一致（openai 兼容 provider，deepseek-flash）。会话期间写入了网站规则 `jd.com=allow`、`bigmodel.cn=allow`（时间戳与转写吻合）。

### 1.4 owner 会话失败链（18 步摘要）

| # | 步骤 | 结果 |
|---|------|------|
| 0 | open_tab `www.jd.com`（新标签） | ✓ 开出 tab 1270441490 |
| 1 | snapshot_interactive | ✓ 但抓到的是**宿主页 bigmodel.cn**（错页） |
| 2–3 | list_tabs / fetch_url 首页 | ✓（「已允许，并把 jd.com 设为总是允许」） |
| 4 | open_tab 首页（同页语义） | ✗ 聊天卡绑定守卫拒绝（×2，step12 同） |
| 5 | read_tab 京东标签页 | ✓ 首页内容 |
| 6 | fetch_url `search.jd.com/Search?keyword=儿童自行车` | 「完成」但被重定向到 **cfe.m.jd.com risk_handler「京东验证」** |
| 7–9 | list_tabs / snapshot / type_text「儿童自行车」+回车 | ✓ 真实标签页提交（写前探针语义正常） |
| 10–11 | wait_for / snapshot | 提交后被带到 **passport.jd.com 登录墙**（ReturnUrl=search.jd.com） |
| 15 | click_element #1 | **ref 跨标签页泄漏**：京东快照的 ref 落在宿主页解析执行，把宿主页导航到 bigmodel.cn 首页 |
| 17 | manual_step_required | **正确硬停交还**：说明登录墙/风控拦截，请用户手动登录后续作 |

终答结构完整（step / expected_vs_actual / tried_paths / current_url / suggested_action），交还文案准确。

## 二、隔离复现（主路径）

环境：本工作区 origin/main 7cca656，`scripts/lib/cdp.mjs` 拉起独立 Chromium profile（Temp 下 `vela-e2e-*` 新目录，零 owner 浏览器数据）加载未打包扩展 1.21.0；LLM 任务模式；owner 真实供应商设置（sstable 提取）；同一示例 prompt「请打开京东网页搜索儿童自行车排名前五的产品」。LLM 任务不走桥，**全程未触碰真桥 39217**。

**复现成功——同一硬墙。** 9 步：

1. get_current_page ✕「目标标签页已切换或关闭」（合成环境瞬态，模型自行恢复）；
2. list_tabs → open_tab jd.com：审批卡放行后新标签开出成功（tab 到 `www.jd.com`）；
3. snapshot_interactive：这次**正确抓到京东标签页**；
4. type_text 输入「儿童自行车」+回车；
5. 提交被拦：标签页先跳 **cfe.m.jd.com risk_handler「京东验证」**（无可交互元素）；
6. snapshot 确认验证页无内容；fetch_url 搜索地址同样落 risk_handler；
7. 期间标签页出现 **passport.jd.com 登录墙**（与 owner 一致，见截图）；
8. `manual_step_required` 硬停交还：「请你在当前页手动完成京东的验证（滑块/图形验证），通过后回复我……」终答结构与 owner 会话同构。

截图：`assets/jd-repro-passport-login-wall.png`（登录墙）、`assets/jd-repro-chatpage-steps.png`（聊天页步骤视图），全套在 `%TEMP%\vela-jd-repro\`。

与 owner 会话的差异只有墙的「门面」顺序（无 cookie 环境先风控页、owner 真实环境直接登录墙）和步骤 1 的快照目标（本次抓对）。两条路径都指向同一结论：**匿名京东搜索不可达**。

## 三、根因分析

### 主根因（环境硬约束，非代码回归）

京东 PC 端搜索要求登录；对无 cookie / 自动化特征会话先弹风控验证页。三条自动化路径全被堵死：真实标签页提交 → 登录墙；`fetch_url` 直取 → 风控页；想换交互标签页 → 被聊天卡绑定守卫拒绝（该守卫是有意设计，防止宿主页导航杀任务）。引擎在墙前硬停交还是红线设计的正确执行。

r42 各机制在真实京东上的表现（对照转写逐项核对）：open_tab 导航管线 ✓（开新标签、nav_status=completed）；type_text 写前探针 + 提交确认语义 ✓（拒绝未确认重试）；manual_step_required ✓（一次声明即收尾）；权限闸门/网站规则 ✓（审批、`总是允许`、自动放行备注全部正确落账）。**r42 设计在本站点没有失效点；失效的是「以为拟人化导航能过京东」这个预期。**

### 次要发现（工具层质量缺陷，不是不可用的原因，按优先级）

1. **【B】ref 无标签页作用域**（误点击风险）：`click_element` / `type_text` 的 ref 只有序号（`src/llm/browser-tools.js:1369`、`:1412`），执行时按**当前标签页**解析（`currentTab()`，`src/llm/browser-tools.js:94`、`:147-148`）。A 页快照的 ref 落在 B 页会按同序号误执行——owner 会话 step15 把宿主页误导航。这是全部发现里唯一有真实副作用的。
2. **【A】snapshot_interactive 不带标签页参数**（`src/llm/browser-tools.js:1324`）：open_tab 开新标签后立即快照抓到宿主页（owner step1），浪费 3 步恢复。
3. **【C】被拒的 open_tab 会重试**：拒绝文案清晰但模型重复尝试 ×2（owner step4/12），浪费步骤与轮次。
4. **【D】fetch_url 落验证页时 status=completed**：内容是「京东验证」页但结论读起来像成功，模型需自行识别；结果未注明 finalUrl ≠ 请求 URL。

## 四、建议最小修复范围（P0，限定改动面）

- **P0-1 ref 标签页作用域校验**（对齐 B）：快照时把来源 tabId 记入步骤上下文；`click_element` / `type_text` / `wait_for` 执行前校验「快照来源标签页 == 执行目标标签页」，不一致直接失败并要求重新 snapshot_interactive。改动面：`src/llm/browser-tools.js` 三个工具执行入口 + snapshot 返回元数据；不加新工具、不动协议、不动权限层。
- **P0-2 登录墙 / 验证墙早识别**（减少绕路）：`read_tab` / `snapshot_interactive` / `fetch_url` 结果里发现 URL 落在 passport 类登录域或 risk/验证页特征（标题含「验证」「欢迎登录」+ ReturnUrl 参数、finalUrl ≠ 请求 URL）时，在结果尾部追加一句「已撞登录/验证墙，自动路径到此为止，建议 manual_step_required 交还」。改动面：`browser-tools.js` 结果注释层；引导语已有（`:1991`），无需新机制。
- **P1（可另立轮次）**：snapshot_interactive 增加显式 tabId 参数（对齐 A）；open_tab 拒绝文案加「勿重试」（对齐 C）；任务模式 system prompt 在 `LARGE_TASK_HINT` 同处追加「电商/强登录站点搜索大概率撞登录墙：试一次、撞墙即交还」策略引导。

**修复预期要说清**：P0 全部落地后，匿名京东搜索**依然到不了结果页**（墙是京东的）；修的是「绕路更少、误动作为零、交还更快」。示例要真跑通，前置条件是用户浏览器已登录京东（cookie 在 profile 里）——这是使用条件，不是代码能修的；建议在使用说明/任务开场提示里注明，并把「电商搜索排名」这类示例从验收脚本换成已登录场景或非强登录站点。

## 五、红线遵循说明

- 本阶段零实现代码改动（仓库内仅新增本报告与 assets）；`E:\code\vela` 未被修改（真桥未动，39217 全程在线）。
- 复现用独立临时 profile，零 owner 浏览器数据；owner llmSettings 提取到 `%TEMP%`，key 未落日志、未回显。
- 报告不含仓库 slug，用「本仓库 / 本仓库扩展」指代。
