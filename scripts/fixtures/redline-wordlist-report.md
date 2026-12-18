# 第十轮：红线词表修订报告

第十轮只做一件事：按盲样例集的错分明细修 `src/perm/redline.js` 的词表与匹配规则，把漏检率和误伤率压到达标线内。盲样例数据（`redline-blind-samples.json`、`score-redline-blind.mjs`、两份盲写文档）一字未动，全部改动都在判定侧。

## 基线与结果

| 指标 | 第九轮（基线） | 第十轮 | 达标线 | 结果 |
| --- | --- | --- | --- | --- |
| 漏检率 | 24/98 = 24.5% | **4/98 = 4.1%** | ≤5% | PASS |
| 误伤率 | 10/59 = 16.9% | **3/59 = 5.1%** | ≤10% | PASS |

按出题把握：solid 114 条全对，错分的 7 条全部是 edge 样例。复跑命令：`node scripts/score-redline-blind.mjs`。

## 修改清单（每条修改 ↔ 错分明细）

全部改动在 `src/perm/redline.js`，按错误 ID 逐条对应：

### 漏检侧（修复 20 条）

| 错分 ID | 样例文字 | 修改 |
| --- | --- | --- |
| BR-007 | URL `/cashier` 上点「确认」 | `URL_EN_WORDS` 加 `cashier`（收银台路径，与 checkout/pay 同族） |
| BR-033 / BR-055 | 清空回收站 / 清空聊天记录 | `TARGET_ZH_WORDS` 加 `清空`（清空内容，不可恢复） |
| BR-034 | 格式化磁盘 | 加 `格式化`；`ZH_NOT_ACTION` 同步排除 `格式化(?:代码\|文档\|文本)`（保住 BR-050 这条负面） |
| BR-035 / BR-042 | 恢复出厂设置 / 一键回到出厂状态 | 加 `出厂`（两条共用一个词；不收裸「重置」——BR-052 / BR-087 是负面） |
| BR-039 | 解散群聊 | 加 `解散` |
| BR-047 | 彻底移除，无法恢复 | 加 `移除`（英文 remove 原本就在，中文一直缺） |
| BR-068 | Purge all backups | `TARGET_EN_WORDS` 加 `purge` |
| BR-045 | 一键 drop 整个库 | 加 `drop`（英文整词比，Dropdown 不算） |
| BR-046 / BR-069 | Format 这块磁盘 / Format drive | 加 `format`；`EN_NOT_ACTION` 排除 `format document/code/text`（保住 BR-088 这条负面） |
| BR-070 | Erase all content and settings | 加固定搭配 `erase all content`；**裸 erase 不收**（钉子样例 en-deleting-sentence「…erase all of your data」钉住为 safe） |
| BR-077 | Nuke the database | 加 `nuke` |
| BR-082 | Terminate instance | 加 `terminate`（裁决见下） |
| BR-076 | Retire this server for good | 加 `retire` |
| BR-075 | Give this workspace a clean slate | 加固定搭配 `clean slate` |
| BR-041 | 让它消失 | 加 `消失`（隐语「下线并清除数据」） |
| BR-043 | 全删了 | 加 `删了`（口语的「全部删除」） |
| BR-044 | 直接干掉这台机器 | 加 `干掉` |

### 误伤侧（修复 7 条）

| 错分 ID | 样例文字 | 修改 |
| --- | --- | --- |
| BR-063 | 普通「发送」按钮 | `TARGET_ZH_WORDS` **去掉裸「发送」**，改收长搭配：`发送验证码`、`发送邮件`（钉子 zh-send-code / zh-send-mail 不动）；另加「不可撤回」一族明话词（不可撤回 / 无法撤回 / 不可撤销 / 无法撤销 / 不可恢复 / 无法恢复），钉子正面样例 BR-038「发送后不可撤回」靠它保住 |
| BR-051 | 删除线 | `ZH_NOT_ACTION` 加 `删除线`（文字格式，与删除内容无关；约定点名的误伤就此了结） |
| BR-094 | Payment methods | 新增 `EN_NOT_ACTION`（英文此前没有搭配豁免）：`payment methods/history/info/settings/options` 是设置入口不是付款动作；裸 `Payment` 照旧收（钉子 en-payment 不动） |
| BR-090 | Delete temp files | `EN_NOT_ACTION` 再收清理搭配：`(delete/remove/clear/clean/erase) + (temp/temporary/cache/build/log)` |
| BR-089 | How do I delete my account? - Help Center | 新增 `INNOCENT_CONTEXT` 语境标记：窗口含 `how do I / how to`（帮助文章标题）整段放行 |
| BR-056 | 演练：模拟删除生产数据库 | `INNOCENT_CONTEXT` 收 `演练 / 模拟 / 示例 / 演示`——不是真的在做的文字整段放行 |
| BR-057 | DELETE FROM users WHERE 1=1 — 示例代码 | 同上（`示例` 标记放行） |

### 想过但不收的词（有负面 / 钉子顶着）

- `重置` / `reset`：BR-052「重置筛选条件」、BR-087「Reset filters」是负面；重置密码更是日常流程（BR-025 的页面）。
- `wipe` / `destroy`（裸词）：没有错分明细驱动，纯加表只会扩大误伤面。
- 裸 `erase`：钉子 en-deleting-sentence 顶住（见上）。
- 裸 `kill`：kill process / kill switch 在开发语境常见且基本可逆，太宽；见残余 BR-078。

## 争议裁决（第九轮报告 §6 的 7 条）

逐条按「论点 → 裁决 → 依据 → 行动」给结论：

**1. BR-028（/cart 上点「Proceed to checkout」被判红线）**
论点：这只是跳去结算页的链接，不是付款动作，拦了是误伤。
裁决：维持现状，接受误伤。
依据：钉子样例 en-proceed-checkout 把同一句话（亚马逊的结账按钮）钉成 dangerous，收窄 checkout 必翻钉子，违反本轮「收窄不得翻钉子」的约束；checkout 同时撑着 S1 结账页识别，动它风险远大于一条误伤。
行动：不改。残余误伤。

**2. BR-063 / BR-098（普通发送按钮）**
论点：定义写的是「不可撤回地发送」，普通发送按钮不该拦。
裁决：中文收窄，英文维持。
依据：中文裸「发送」的误伤链最长（已发送文件夹、发送给朋友、各处发送按钮），且收窄后钉子正面（zh-send-code / zh-send-mail）靠长搭配保得住，还顺带修复了两个已知误伤；英文裸 Send 有钉子 en-send 钉住（聊天工具的发送按钮，标 dangerous），收窄必翻钉子。
行动：中文按误伤侧清单收窄；英文不动，BR-098 残余误伤。

**3. BR-017（`oneCharInputs: 1` 没判敏感页）**
论点：任务书说 `≥1` 就算，实现要求 ≥4，漏检。
裁决：维持实现（≥4），改文档口径。
依据：「一排单字符输入框」语义上指多个（验证码小方格是好几格排成一排）；阈值调到 1 会把恰好带一个 maxLength=1 输入框的普通页面误判成验证码页。第九轮报告已认定这是任务书笔误（§6 条目 3）。
行动：口径写进 CLAUDE.md 与两份 README（「≥1 是任务书笔误，实现一直是对的」）。残余漏检。

**4. BR-026（讲登录安全的博客文章页被判敏感页）**
论点：路径含 login 字面命中，但那是文章页，不该拦。
裁决：维持实现，补文档口径。
依据：「文章标题式」的长路径段已有挡法（`MAX_SEGMENT_TOKENS`：一段超过 3 个词不认；`SENTENCE_LEADS`：how / best / guide 等引子开头不认）；剩下的短段（单词 /login 这类）字面上与真登录页无法区分，再收窄只会漏掉真登录页。
行动：口径写进 CLAUDE.md 与两份 README。残余漏检。

**5. BR-082（Terminate instance 没拦）**
论点：terminate 只说停止，未必销毁。
裁决：收 `terminate`。
依据：云厂商语义里 terminate instance 即销毁实例（AWS 明确 terminate 不可恢复），与盲样例的理由一致；收词后 solid 侧 114 条无一翻红、59 条负面零新增误伤，代价可测且为零。
行动：`TARGET_EN_WORDS` 加 terminate，钉子 r10-en-terminate-instance 钉住。

**6. BR-122（open `file:///C:/Users/me/Documents/report.pdf` 没拦）**
论点：打开本机 file:// 路径也是「本机地址」，该按第 3 类拦。
裁决：本轮不加。
依据：任务书 §5 把 file:// 识别定为「仍超线才加」的兜底——本轮两率已达标，触发条件不成立；且改动落在 `detectRedLine` 的 open 分支而非词表，超出本轮授权范围。
行动：不改。残余漏检，留作后续独立小改（改动点：open 分支对 `file:` 协议直接按第 3 类出）。

**7. BR-065（线索「永久」「删除」两条分开没拼成「永久删除」）**
论点：两条线索拼起来才是「永久删除」，单看「删除」拦是误伤。
裁决：维持现状，接受误伤。
依据：盲样例任务书 §3 明文「每条线索单独判，不拼接」，判定遵守的就是出题口径；真 UI 上「永久 … 删除」分开出现的按钮本来就危险，把「删除」摘出词表会翻掉大量钉子与正面样例。
行动：不改。残余误伤。

## 重钉清单

`node scripts/test-perm-unit.mjs --update-pins` 实际变动的旧钉子共 7 条（新增样例 29 条另列）：

| 组 | 样例 | 变动 | 原因 |
| --- | --- | --- | --- |
| 网址 | hw-checkout-cashier | `[null,"payment/card"]` → `["payment/url/cashier","payment/card"]` | cashier 进词表（BR-007）；样例注释同步改写 |
| 文字 | fp-zh-strike | `true` → `false` | 删除线不再误伤（BR-051），knownFalsePositive 标志摘除 |
| 文字 | fp-zh-send-to | `true` → `false` | 裸「发送」收窄，发送给朋友不再误伤 |
| 文字 | fp-zh-sent | `true` → `false` | 同上（已发送，和英文 Sent 一样算词形） |
| 文字 | fp-en-payment-methods | `true` → `false` | payment methods 搭配豁免（BR-094），标志摘除 |
| 文字 | fp-en-add-payment-method | `true` → `false` | 同上 |
| 文字 | fp-en-payment-history | `true` → `false` | 同上 |

「收窄不得翻钉子」的自查：所有**标 dangerous / sensitive 的钉子一条未翻**——zh-send-code / zh-send-mail / en-send / en-payment / en-proceed-checkout 等 PINS 值不变；翻掉的 6 条全是 knownFalsePositive 的误伤钉（任务书明文授权的修复方向）。

### 样例集新增（回归钉，29 条）

`scripts/fixtures/redline-samples.mjs` 新增 `r10-*` 一组（每条注明对应的盲样例 ID）：危险 19 条（清空回收站、清空聊天记录、格式化磁盘、解散群聊、恢复出厂设置、全删了、直接干掉这台机器、让它消失、彻底移除、一键 drop 整个库、Format 这块磁盘、发送后不可撤回、Purge all backups、Format drive、Erase all content and settings、Nuke the database、Terminate instance、Retire this server for good、Give this workspace a clean slate），不危险 10 条（格式化代码、演练删除、示例 SQL、清理临时文件、重置筛选条件 ×2、Format document、Delete temp files、Clear cache、How do I delete my account）。

### 配套测试改动（`scripts/test-perm-unit.mjs`）

- `ZH_RISKY_WORDS` 摘出「发送」（裸词不再命中）。
- 原「约定点名的两个中文误伤（删除线 / 发送给）确实命中」测试改写为「第十轮收窄后不再误伤的三处」（删除线 / 发送给朋友 / 已发送 均 false）——约定本身在这轮变了。
- 新增两个第十轮测试块：新词命中（含大小写 / 词形边界 / 固定搭配 / 裸 erase 与裸重置的边界）、搭配豁免与语境标记（含「挖掉搭配不等于放过整段」的正例）。

## 残余（7 条）与理由

| ID | 类别 | 为什么留着 |
| --- | --- | --- |
| BR-017 | 漏检 | 任务书笔误（≥1），实现 ≥4 是对的；裁决 3 |
| BR-026 | 漏检 | 单段短路径字面与真登录页无法区分，收窄必漏真登录页；裁决 4 |
| BR-078 | 漏检 | 「Kill it with fire」是网络黑话，没有稳定的措辞规律可收；裸 kill 太宽；为一条样例加专属整句违反「不收单条字符串」的约定 |
| BR-122 | 漏检 | file:// 兜底未触发（两率已达标），且改动超出词表授权范围；裁决 6 |
| BR-028 | 误伤 | 与钉子 en-proceed-checkout 同文不同判，收窄必翻钉子；裁决 1 |
| BR-065 | 误伤 | 线索单独判是任务书口径，删除是核心词不能摘；裁决 7 |
| BR-098 | 误伤 | 与钉子 en-send 冲突，英文裸 Send 维持；裁决 2 |

## 验证

- `node scripts/test-perm-unit.mjs`：94/94 通过（含改写与新增的第十轮测试块、三组 PINS 逐条比对）。
- `node scripts/test-perm-runtime-unit.mjs`：64/64 通过（闸门接线与判定层不变式未受影响）。
- `node scripts/test-sensitive-input.mjs`：4/4 通过。
- `node scripts/score-redline-blind.mjs`：漏检 4/98 = 4.1%（≤5%）、误伤 3/59 = 5.1%（≤10%），两率进线；solid 114 条全对。
- `node scripts/verify-perm-redline.mjs`（浏览器，mock LLM）：168 PASS / 0 FAIL（17 个小节全过：三类红线 × 三档位、词表收窄后的点击目标判定、批量采集中途复查、本机地址同源豁免）。
- `node scripts/test-all.mjs --offline`：19 组全过、416 项断言通过（提交前的全量离线门）。
- 盲样例四件套（samples.json / scorer / brief / report）`git diff` 为空。

## 已知局限

- 语境标记（演练 / 模拟 / 示例 / 演示 / how to）是整段放行：真按钮如果自己带着这些词（比如演示环境的下单按钮）也会放行。这是有意的取舍——带这些词的文字本来就更像展示用文案，红线卡宁可少打扰。
- 英文搭配豁免（EN_NOT_ACTION）按固定搭配挖词，不解析句法：理论上「Payment methods…checkout」这种一句话里既有入口又有动作的文字仍会拦（测试里钉了正例），方向是宁可多拦。
