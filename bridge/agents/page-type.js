// agent 页面输入原语（r41）：page_type，挂在既有 SDK MCP server vela-page 上（version 1.2.0，
// read_current_page / page_snapshot_interactive / page_click 同一个 server）。形态与 page-act.js
// 镜像（不 createSdkMcpServer，借 SDK tool()；被 page-tool.js import 挂载）。依赖注入形态与
// page-tool.js 对齐；本文件被 page-tool.js import，并单向 import page-act.js 复用 omxRefOf
//（page-act 不回头 import 本文件，不成环——PAGE_TYPE_SERVER_NAME 在这里留同值副本，
// 单测钉与 page-act.js 的 PAGE_ACT_SERVER_NAME 相等，防 import 环）。
//
// 链路：CLI 调工具 → 本进程 handler → 桥→扩展反向请求 page.type（server.js requestExt，
// id 配对）→ 扩展页 client.js → SW executeScript 复用 LLM 任务引擎同款页内核
//（injected.js 的 typeByRef / waitSignal / pageFacts）→ 结构化结果回桥，这里翻成给模型看的文本。
//
// 确认语义（红线，机制同 page_click）：每次调用恰好一次确认——page.type meta（活动标签 +
// 受限页校验 + pageFacts 反查目标输入框，反查失败不拦审批——执行时同款查找会明确失败）→
// onPermission 恰问一次 → 允许后 page.type do（钉 meta 的 tabId，且扩展侧核对仍是活动标签
// 才写）。bypass 档也必问（CLI bypass 不调 canUseTool，确认只在这里发生）；default /
// acceptEdits 档由 claude.js 的 canUseTool 对完整工具名放行防双重询问。拒绝返回明确中文
// 错误，会话可继续；禁止任何自动批。
//
// 敏感内容零回显（红线）：敏感输入框（isSensitiveInput 命中）的写入内容不出现在审批卡
// detail、工具结果文本与任何错误文案——审批卡只给字符数（「将写入 N 个字符（内容不展示）」），
// 结果文本同样不含原文；非敏感框审批卡显示明文（用户必须看得见要写什么才能批准）。
//
// 写入语义：只写 INPUT / TEXTAREA（其余元素含 select / button / contenteditable 明确中文
// 报错 not-editable）；clear_first 缺省 true 覆盖式写入，false 保留原值追加；submit=true
// 写入后向元素派发 Enter（搜索框 / 表单最常见的效果是当前页跳走）——跳转经 600ms 宽限 +
// tabs API 检测注明旧快照序号失效（沿 click），submit 开出的新标签页一律拦截关闭并注明
// 地址；等待信号 wait_text / wait_selector / wait_ms（缺省 8000、上限 30000）/ gone 沿
// page_click 同款，超时注明不报错。
//
// caps 协商：hello caps 新增加法字段 pageTypeV1（src/agent/protocol.js helloCaps 上报，
// parseCaps 归一）。工具仍挂在 server 上（挂载条件不变）：旧扩展（caps 无 pageTypeV1 但有
// pageActV1）调用 → 明确中文升级提示（UNSUPPORTED 先例：工具在、调用自报不可用，模型能
// 向用户转述「请更新扩展」）；旧桥不认识新工具自然不挂载。

// 本文件刻意不 createSdkMcpServer：server 仍由 page-tool.js 组装（四个工具同属一个 server），
// 这里只借 SDK 的 tool() 定义工具
import { tool } from '@anthropic-ai/claude-agent-sdk';

// omxRefOf 沿 page-act.js 复用（同文件单向 import 不成环）；server 名留同值副本 + 单测钉相等。
// r43 B 包：执行授权票据失效文案同源复用（page_type 与 click 同一授权通道）
import { omxRefOf, PAGE_ACT_SERVER_NAME, PAGE_ACT_GRANT_STALE_TEXT, originOnlyAddress } from './page-act.js';
import { formatNavErrorText, navErrorBlock, approvalRefusalText, semanticKeyOf, HOLD_CARD_LINE, classifyWireReceipt } from './contracts.js';

// 与 page-tool.js 的 PAGE_SERVER_NAME 同值（import page-tool 会成环，留同值副本 + 单测钉相等）
export const PAGE_TYPE_SERVER_NAME = 'vela-page';

// hello caps 里的页面输入能力标记（扩展侧 src/agent/protocol.js 的 PAGE_TYPE_CAP 与这里共用这一份拼写）
export const PAGE_TYPE_CAP = 'pageTypeV1';

// SDK MCP 工具名与完整名（canUseTool 按完整名逐个放行防双重询问）
export const PAGE_TYPE_TOOL_NAME = 'page_type';
export const PAGE_TYPE_TOOL_FULL_NAME = `mcp__${PAGE_TYPE_SERVER_NAME}__${PAGE_TYPE_TOOL_NAME}`;

// 桥→扩展反向请求的 op 名与超时：meta 沿快照 12s（executeScript 预算 8s + 回传余量）；
// do 36s（PRD 钉值，沿 click）：写入预算 8s + 等待信号至多 30s（注入预算再 +5s 余量）。
// 写入执行预算在扩展 SW 侧钉 8s（PAGE_ACT_EXEC_BUDGET_MS，与 click 同一份常量）——桥侧这份
// 只作文档镜像，不参与实际计时
export const PAGE_TYPE_OP = 'page.type';
export const PAGE_TYPE_META_TIMEOUT_MS = 12000;
export const PAGE_TYPE_DO_TIMEOUT_MS = 36000;
export const PAGE_TYPE_EXEC_BUDGET_MS = 8000; // SW 侧实际预算是 src/background/service-worker.js 的 PAGE_ACT_EXEC_BUDGET_MS（同值 8s）

// meta 超时文案（page_type 专用，r41 复审采纳 Codex 建议；requestExt 的默认文案保持不动）：
// 此时写入还没发生，措辞按「这次输入没有发生」收口，与 do 超时的 uncertain 文案分工
export const PAGE_TYPE_META_TIMEOUT_TEXT = `扩展没有在 ${PAGE_TYPE_META_TIMEOUT_MS / 1000} 秒内回应页面输入前的目标读取（页面可能正在跳转或没有响应），这次输入没有发生；请稍后重试，或先 page_snapshot_interactive 确认页面状态。`;

// page.type do 阶段桥侧超时 / 连接断开时的不确定措辞（requestExt 的 failText）：输入没写上
// 不知道，明确叮嘱不要假定输入 / 提交已发生（扩展侧明确报错走另一条文案，见 pageTypeHandler 的 catch）
export const PAGE_TYPE_UNCERTAIN_TEXT =
  '扩展没有在 36 秒内回应页面输入（页面可能关闭或无响应），不能确认输入是否已经发生'
  + '——不要假定输入已发生或提交已发生，请重新调用 page_snapshot_interactive 确认页面状态后再决定下一步。';

// 旧扩展（caps 无 pageTypeV1）调用时的升级提示（UNSUPPORTED 先例：工具在，调用自报不可用）
export const PAGE_TYPE_UNSUPPORTED_TEXT =
  '当前连接的 Vela 扩展不支持页面快照、点击与输入（扩展版本过旧，缺少 pageTypeV1 能力）。'
  + '请让用户在浏览器里更新 Vela 扩展后重试。';

// 拒绝文案（明确中文错误，会话可继续）：给模型的转述锚点
export const PAGE_TYPE_DENIED_TEXT =
  '用户在 Vela 中拒绝了这次页面输入。不要重复尝试输入，向用户说明你想做什么，或改用其他方式。';

// r43 修复 B06 身份严格（四态交叉表第 4 行收严为全场景，双向拒绝桥侧半边）：新桥 + 旧扩展
// （caps 无 refContractV1）的输入写入一律结构化拒绝——没有交付契约，执行前无法经 SW 权威
// 登记复核「审批过的那个输入框」还是不是同一个（审批与执行之间被页面换掉无法察觉；敏感框
// 零回显防线依赖这份复核），拒绝并注明升级路径。错误码 cap-missing 写进文案供测试钉住
export const PAGE_TYPE_CAP_MISSING_TEXT =
  '当前连接的 Vela 扩展缺少身份契约能力（refContractV1，扩展版本过旧），对输入框的写入'
  + '无法在执行前复核目标身份（错误码 cap-missing）。请让用户在浏览器里更新 Vela 扩展后重试；'
  + '在此之前不要对本页输入框发起写入。';

// B06 身份要素缺失（桥接组件没把关联带到：taskId / toolUseId / swGen 任一）——同收 cap-missing
export const PAGE_TYPE_IDENTITY_TEXT =
  '这次页面输入缺少身份关联（taskId / toolUseId / swGen 任一缺失，错误码 cap-missing）：'
  + '没有交付证据的写入不执行。请更新 Vela 桥接组件后重试。';

function textResult(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

// page_type 审批卡 detail：把 meta 反查到的目标输入框与要写入的内容翻成一行行文字（镜像
// clickDetail——#3 是什么用户判断不了）。红线（TRD §3.5 冻结口径，r43 修复轮 B14 收口）：
// 写入预览一律只给字符数、绝不回显要写的内容；目标行只给标签与无障碍名（字段的「名字」），
// 不引任何 text/value 内容文本。反查失败不拦审批（沿 click 文案）
export function typeDetail({ ref, element, text, clearFirst, submit }) {
  const lines = [];
  const d = element && typeof element === 'object' ? element : null;
  const content = String(text ?? '');
  if (!d) {
    lines.push('（当前页面读取不了，无法预览目标输入框；执行时若序号过期会失败，不会误写别的元素）');
  } else if (d.ok === false) {
    lines.push('（快照序号已找不到对应元素——页面可能刷新或重渲染过；执行时同样找不到会失败，不会误写别的元素）');
  } else {
    // r43 修复轮 B14（TRD §3.5 冻结口径）：写入预览一律只给字符数、绝不回显原文——不再按
    // meta 敏感标注分流（meta 未识别的敏感框 / 普通框里已有的内容都会从旧明文分支漏出去）。
    // 目标行：字段（input/textarea）只引无障碍名（aria-label/title/placeholder，是字段的
    // 「名字」不是「内容」），已有内容（text = textarea 的 innerText、value = 现值）不进卡面；
    // 非字段元素（page_type 写不了，防御面）照旧给自身文本帮助辨认
    const sensitive = d.note === '这是敏感输入框' || d.sensitive === true;
    const isField = d.tag === 'input' || d.tag === 'textarea';
    const label = isField
      ? String(d.aria || '').trim()
      : String(d.text || d.aria || d.value || '').replace(/\s+/g, ' ').trim();
    lines.push(sensitive
      ? `目标元素：<${d.tag}>（这是敏感输入框）`
      : `目标元素：<${d.tag}${d.role ? ` role=${d.role}` : ''}>${label ? `「${label}」` : '（无文本）'}`);
    lines.push(`将写入 ${content.length} 个字符（内容不展示）`);
    if (d.disabled) lines.push('（该元素当前是禁用状态）');
  }
  if (clearFirst === false) lines.push('保留输入框已有内容，追加写入');
  if (submit) lines.push('写入后将按 Enter 提交（页面可能跳转或开新标签页，跳转后旧快照序号失效）');
  return `向页面输入框写入 ${ref}\n${lines.join('\n')}`;
}

// 输入结果的文本形态（镜像 formatPageClickResult 的组装）。入参是扩展 page.type do 的结构化
// 回执 + ref + meta 反查的目标元素（handler 并进去，给「写到哪了」一个名字）。回执不含写入
// 内容原文，这里也翻不出来
export function formatPageTypeResult(r = {}) {
  // 敏感合并全阶段信号（r41 复审第 2 轮 B3 + r43 修复轮 B14②）：meta 反查
  //（element.note / element.sensitive）、do 回执（r.note）、回执不可信（R3-08 classifyWireReceipt
  // 判非 success：未知标志 / 形状违约 / 空对象）——任一命中即按敏感收口。未知并入：未知回执
  // 往往伴随 submit 跳转，navTo / newTabs 带着写入值的查询串回显=泄漏（B14③ 复现：uncertain
  // 回执完整输出跳转地址）；未知回执的动态地址一律只留 origin（「未知回执不输出动态地址」）。
  // r43 R3-08：未知判定与 handler / hold 结算同一分类源——单标志 dispatch-unknown 回执
  // 不再从展示层漏成成功文案与完整地址
  const d = r.element && typeof r.element === 'object' && r.element.ok !== false ? r.element : null;
  const unknown = classifyWireReceipt(r).verdict !== 'success';
  const sensitive = unknown || r.note === '这是敏感输入框' || d?.note === '这是敏感输入框' || d?.sensitive === true;
  // 敏感时的地址脱敏（r41 复审第 2 轮 B4）：submit 的表单 GET 跳转会把写入值带进 URL 查询
  // 参数，r.url / r.navTo / newTabs.closed 三个地址出口原样拼进结果文本=回显敏感原文（含
  // 查询参数值）。sensitive 为真只保留 origin（协议+主机+端口），path / query / hash 全去；
  // 「导航发生了 / 旧序号失效 / 新标签已拦截关闭」这些事实照常注明。解析失败 / 不透明 origin
  // 返回空串（调用侧给占位文案）——绝不退回原文。非敏感照旧完整地址。r43 R2-12：脱敏本体
  // 提为 page-act 的 originOnlyAddress 共用函数（page_click 的未知回执同走这份，两条动作链
  // 「未知回执不输出动态地址」单点防漂移）
  const addr = (u) => (sensitive ? originOnlyAddress(u) : String(u ?? ''));
  let note;
  if (unknown) {
    // 写入注入预算超时 / 撞文档销毁窗口：写没写上不知道，叮嘱模型先重新快照（导航检测照跑，
    // 页面去了哪仍会注明——那是「页面可能正在跳转」的实证；地址出口同过 addr 脱敏）
    note = '输入已发出，但页面没有按时返回写入结果（页面可能正在跳转或没有响应），不能确认输入是否已经生效；不要假定输入已发生或提交已发生，请重新 page_snapshot_interactive 确认页面状态后再决定下一步';
  } else {
    const where = d
      ? (sensitive
        // 敏感框目标不带引号文本（textarea 的 text 是已有内容，r41 复审第 2 条）：只给标签与标注
        ? `到 <${d.tag}>（这是敏感输入框）`
        // 非敏感目标（B14 同口径）：字段只引无障碍名（字段「名字」），不引 text/value 内容文本
        : `到 <${d.tag}${d.role ? ` role=${d.role}` : ''}>${(() => {
          const isField = d.tag === 'input' || d.tag === 'textarea';
          const label = isField
            ? String(d.aria || '').trim()
            : String(d.text || d.aria || d.value || '').replace(/\s+/g, ' ').trim();
          return label ? `「${label}」` : '（无文本）';
        })()}`)
      : '';
    note = `已写入 ${Number(r.typedLen) || 0} 个字符${where}`;
    // 回执注记去重（B3）：敏感标注已在目标行里时不重复追加；element 缺失（meta 反查失败）
    // 时目标行不存在，行内标注照旧——模型仍需要知道写进的是敏感框，注记不得被吞
    if (r.note && !(sensitive && d)) note += `（${r.note}）`;
    if (r.submit) note += '；已派发 Enter 提交';
    if (r.wait && typeof r.wait === 'object') {
      note += r.wait.ok ? '；等待信号已满足' : '；等待信号超时（目标内容可能没加载出来）';
    } else {
      note += `（页面：${addr(r.url) || (sensitive ? '（地址不展示）' : '（未知）')}）`;
    }
  }
  if (r.navChanged && r.navTo) {
    note += `\n注意：本次输入把当前页导航到了 ${addr(r.navTo) || '（地址不展示）'}。若是整页跳转，旧快照序号已失效，要操作新页面先重新 page_snapshot_interactive`;
  }
  const tabs = r.newTabs && typeof r.newTabs === 'object' ? r.newTabs : null;
  if (tabs && Array.isArray(tabs.closed)) {
    for (const u of tabs.closed) note += `\n已拦截并关闭新标签页：${addr(u) || '（地址不展示）'}`;
    if (tabs.extra) note += `\n另有 ${tabs.extra} 个新标签页多开超上限，已直接关闭`;
  }
  return note;
}

// 给模型看的工具说明：点名「用户当前标签页」「每次确认」「敏感内容不回显」「submit 语义」
export const PAGE_TYPE_TOOL_DESCRIPTION =
  'Type text into a text input (input / textarea) on the web page the user is currently viewing, '
  + 'by the numbered ref from page_snapshot_interactive (like "#3"). Overwrites the field by '
  + 'default; pass clear_first: false to append after the existing value. submit: true presses '
  + 'Enter after typing (a search box or form usually navigates the current page — the navigation '
  + 'is detected and noted, old snapshot refs become invalid; new tabs opened by the submit are '
  + 'intercepted and closed automatically). Only INPUT and TEXTAREA elements are writable — other '
  + 'elements fail with a clear error. The typed text is sensitive: for sensitive-looking fields '
  + '(password / verification code / card number) the confirmation card shows the character count '
  + 'only and the result never echoes the text. Optional wait signals: wait_text / wait_selector '
  + 'wait for content to appear after typing (wait_ms timeout, default 8000, max 30000; gone: '
  + 'true waits for disappearance). The page has side effects: the user sees which field gets '
  + 'what text and must approve. Every call asks the user for one confirmation in the Vela UI '
  + 'before typing.';

// SDK 的 tool() 只认 Zod schema 或 Zod raw shape——沿 page-act.js 的鸭子判定同款（有 parse +
// safeParse 就当 Zod schema）。字段级校验不在这里重复——ref 形状 / text 非空 / 等待参数的
// 钳制都由 handler 做唯一一份，这层只拦「根本不是对象」的输入。
// r42 同款修复（见 page-act.js 的块注释）：SDK 0.3.300 运行时走 safeParseAsync，鸭子 schema
// 三个方法必须齐备，异步方法委托同一份 validate，返回形状与 safeParse 逐字段相同
function typeToolSchema() {
  const validate = (input) => {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, message: 'page_type 的参数必须是一个对象' };
    }
    return { ok: true, value: input };
  };
  const settle = (input) => {
    const r = validate(input);
    return r.ok
      ? { success: true, data: r.value }
      : { success: false, error: { issues: [{ message: r.message }] } };
  };
  return {
    parse(input) {
      const r = validate(input);
      if (!r.ok) throw new Error(r.message);
      return r.value;
    },
    safeParse(input) {
      return settle(input);
    },
    async safeParseAsync(input) {
      return settle(input);
    },
  };
}
const PAGE_TYPE_INPUT_SCHEMA = typeToolSchema();

// 工具执行体（依赖注入便于单测；caps 缺失 / ref 不成形 / text 非空串不符时直接报错，
// 不发起反向请求也不弹确认——注定失败的调用不该打扰用户）。requestExt(op, params,
// timeoutMs?, failText?) 返回 Promise（server.js 注入，超时 / 连接断开时 reject）；
// r43 B 包起确认走执行授权通道：onPermissionWithGrant({title, detail}, {actionRef, tabId})
// 返回 Promise<{ok, grantTicket?|outcome?}>（server.runTurn 注入，绑本轮不可变上下文），
// allow 后 consumeGrant(grantTicket, expected) 同步核销——票据失效 / 身份不符 / 任务已取消
// → 这次输入不发生。每次调用恰好一次确认（红线）
export async function pageTypeHandler(deps = {}, input = {}) {
  const { caps, requestExt, onPermissionWithGrant, consumeGrant, naTaskId, deliveryCtx, deliverySwGen, holds } = deps;
  // R3-05：本次 tool_use 关联在任何提前返回前先领取（无效 ref / 空 text / caps 缺位等
  // 提前返回都算本次调用消费或作废自己的关联，上次遗留的未消费关联不得黏给下一次调用）
  const toolUseId = typeof deliveryCtx === 'function' ? String(deliveryCtx() || '') : '';
  if (!caps?.type) return textResult(PAGE_TYPE_UNSUPPORTED_TEXT);
  if (typeof onPermissionWithGrant !== 'function') return textResult(PAGE_TYPE_DENIED_TEXT);
  const ref = omxRefOf(input?.ref);
  // ref 不成形直接报错，不发起反向请求也不弹确认（同 page_click 对注定失败调用的口径）
  if (!/^omx-\d+$/.test(ref)) {
    return textResult('ref 要用 page_snapshot_interactive 返回的序号，如 "#3"');
  }
  if (typeof input?.text !== 'string' || input.text.length === 0) {
    return textResult('text 要是要写入的文字（非空字符串）');
  }
  const text = input.text;
  const clearFirst = input?.clear_first !== false;
  const submit = input?.submit === true;
  const waitText = String(input?.wait_text || '');
  const waitSelector = String(input?.wait_selector || '');
  const waitMs = input?.wait_ms;
  const gone = input?.gone === true;
  // r43 C 包：refContractV1 生效 → meta/do 都带 na，扩展侧先经 SW 权威登记解析外部整数
  //（meta 反查预览、do 执行前复核），解析失败结构化报错不注入。
  // B07③：na 携带 swGen（同 page_click——快照回执绑定的桥侧当前代次，SW do 前核换代）。
  // B06 身份严格（双向拒绝桥侧半边）：写入不再退旧协议——身份链四要素缺任一 → 结构化拒绝
  //（cap-missing），零请求零审批（覆盖原「敏感框 + 缺 refContractV1」分支：全场景收严）
  const swGen = String(deliverySwGen?.() ?? '');
  if (caps?.refContract !== true) return textResult(PAGE_TYPE_CAP_MISSING_TEXT);
  if (!naTaskId || !toolUseId || !swGen) return textResult(PAGE_TYPE_IDENTITY_TEXT);
  const naParam = { na: { taskId: naTaskId, toolUseId, swGen } };
  let meta;
  try {
    meta = await requestExt(PAGE_TYPE_OP, { mode: 'meta', ref, ...naParam }, PAGE_TYPE_META_TIMEOUT_MS, PAGE_TYPE_META_TIMEOUT_TEXT);
  } catch (e) {
    // B11：deterministic 错误（扩展结构化明确回执）保五字段块，不再只留 message；桥侧超时 /
    // 断开（非 deterministic）维持旧文案（与 do 阶段 catch 同款分流）
    const head = `页面输入失败：${e?.message || e}`;
    return textResult(e?.deterministic === true ? `${head}\n${formatNavErrorText(navErrorBlock(e))}` : head);
  }
  // 恰好一次确认：detail=反查到的目标输入框 + 要写入什么（敏感框只给字符数，零回显——红线；
  // 反查失败不拦审批——执行时同款查找会明确失败，不会误写别的元素）。actionRef=ref、
  // tabId=meta 带回的那页：票据核销时逐字比对，审批与写入之间目标被换掉就不写
  const actionRef = ref;
  const tabId = meta?.tabId ?? null;
  // r43 E（D7）：executionHold 查限——同稳定目标（元素指纹，键不含写入文本原文）上次操作
  // 结果未知 → 审批卡明示。卡上「允许」= 用户明示重新执行（解除路径②，只解除本次匹配到的
  // 具体记录）；拒绝不解除。键面即使拿到元素 value（敏感框是掩码占位）也只进哈希不进卡面
  const holdTask = holds && holds.store ? holds : null;
  const holdEl = meta?.element && typeof meta.element === 'object' ? meta.element : null;
  const holdKey = holdTask ? semanticKeyOf({
    kind: 'page_type',
    tag: holdEl?.tag, role: holdEl?.role,
    text: holdEl ? String(holdEl.text || holdEl.aria || holdEl.value || '') : '',
  }) : '';
  const holdHits = holdTask ? holdTask.store.match(holdTask.taskId, holdKey) : [];
  // 审批绑定具体 holdId（B13）：卡面那行明示对应的是这一条记录；一次允许只解除一条，
  // 其余记录（同目标多次 unknown / 整任务限制）继续限制
  const holdBound = holdHits[0] || null;
  const grant = await onPermissionWithGrant({
    title: PAGE_TYPE_TOOL_NAME,
    detail: typeDetail({ ref, element: meta?.element ?? null, text, clearFirst, submit })
      + (holdHits.length ? `\n${HOLD_CARD_LINE}` : ''),
  }, { actionRef, tabId });
  // B11（D6 行 17-19）：拒绝 / 超时 / 中止按 outcome 差异化 + 五字段块
  if (!grant?.ok) return textResult(approvalRefusalText(PAGE_TYPE_DENIED_TEXT, grant));
  if (!consumeGrant?.(grant.grantTicket, { actionRef, tabId })) return textResult(PAGE_ACT_GRANT_STALE_TEXT);
  // 用户明示重新执行：只解除绑定到这次审批的那一条（其他记录不动）
  if (holdTask && holdBound) holdTask.store.release(holdTask.taskId, holdBound.holdId);
  // armed 即登记在途未知记录；回执确定才解除（超时 / uncertain 保持限制）
  const holdRec = holdTask ? holdTask.store.arm({ taskId: holdTask.taskId, semanticKey: holdKey, expectedTarget: ref, source: 'bridge' }) : null;
  let r;
  try {
    // tabId：确认时看到的那页（meta 带回），扩展侧 do 还会核对它仍是活动标签，防确认间隙切走写错页。
    // failText：桥侧超时 / 断开时写没写上不确定（pageTypeHandler 的 catch 按 code 区分两类失败）
    r = await requestExt(PAGE_TYPE_OP, {
      mode: 'do', ref, tabId: meta?.tabId, text, clearFirst, submit,
      waitText, waitSelector, waitMs, gone, ...naParam,
    }, PAGE_TYPE_DO_TIMEOUT_MS, PAGE_TYPE_UNCERTAIN_TEXT);
  } catch (e) {
    // D6 deterministic 贯通（TRD §3.4，与 page_click 同款）：仅 e.deterministic === true 判
    // 「扩展结构化明确回执」（真输入前拒绝，结果已知）——旧文案后追加单行 K6 错误块；其余
    //（桥侧超时 / 断开 / 注入超时等已发未观察）保持不确定措辞原样——不再按 e?.code 存在
    // 与否分流，注入超时携带的旧码不再误判成明确失败，也不得降格成 stale_ref
    if (e?.deterministic === true) {
      if (holdTask && holdRec) holdTask.store.settle(holdTask.taskId, holdRec.holdId, 'cleared'); // 未分发证明
      return textResult(`输入执行失败：${e?.message || e}\n${formatNavErrorText(navErrorBlock(e))}`);
    }
    // r43 R2-12：桥侧超时 / 断连 = 结果未知（写入可能已发生）——与 uncertain 回执同出口：
    // isError + K6 未知结果块（此前裸文本无块）；hold 记录保持（下次同目标先吃明示卡）
    const text = String(e?.message || e);
    const msgLine = text.replace(/\s+/g, ' ').trim(); // K6 块 message 必须单行（行式解析）
    return textResult(`${text}\n${formatNavErrorText({ code: '', reason: '', message: msgLine, deterministic: false, dispatchState: 'dispatch-unknown' })}`);
  }
  // r43 E：回执证据结算——确定回执 = 结果已定 → 解除本条；未知回执（未知标志 / 形状违约 /
  // 空对象等证明不了成功的形状，R3-08 统一走 classifyWireReceipt）= 写没写上不知道 → 记录保持。
  // 空回执 {}（传输层 result ?? {} 兜底）证明不了成功，不再走「正常回执」分支解除 hold
  const unknownReceipt = classifyWireReceipt(r).verdict !== 'success';
  if (holdTask && holdRec && !unknownReceipt) {
    holdTask.store.settle(holdTask.taskId, holdRec.holdId, 'cleared');
  }
  // r43 R2-12：未知回执不再以成功形状返回——isError + K6 未知结果块（模型据
  // deterministic=false 知道：未知结果不计普通失败、不要假定输入或提交已发生）；hold 保持
  if (unknownReceipt) {
    const text = formatPageTypeResult({ ...r, ref, element: meta?.element ?? null });
    return textResult(`${text}\n${formatNavErrorText({ code: '', reason: '', message: PAGE_TYPE_UNCERTAIN_TEXT, deterministic: false, dispatchState: 'dispatch-unknown' })}`);
  }
  return { content: [{ type: 'text', text: formatPageTypeResult({ ...r, ref, element: meta?.element ?? null }) }] };
}

// 组装工具（每轮 startTurn 由 createPageReadMcpServer 带上：捕获当轮的 requestExt /
// onPermission 闭包）。server 名与版本在 page-tool.js 侧组装 server 时用。
export function createPageTypeTools(deps = {}) {
  const type = tool(PAGE_TYPE_TOOL_NAME, PAGE_TYPE_TOOL_DESCRIPTION, PAGE_TYPE_INPUT_SCHEMA, (input) => pageTypeHandler(deps, input));
  return [type];
}
