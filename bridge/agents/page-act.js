// agent 页面操作原语（r40）：page_snapshot_interactive / page_click，挂在既有 SDK MCP
// server vela-page 上（version 1.1.0，read_current_page 同一个 server，模型看到的是同一组
// 浏览器工具）。依赖注入形态与 page-tool.js 对齐；本文件被 page-tool.js import（单向，
// 不回头 import 它——PAGE_SERVER_NAME 在这里留同值副本，单测钉两边相等，防 import 环）。
//
// 链路：CLI 调工具 → 本进程 handler → 桥→扩展反向请求 page.snapshot / page.click
//（server.js requestExt，id 配对）→ 扩展页 client.js → SW executeScript 复用 LLM 任务
// 引擎同款页内核（injected.js 的 snapInteractive / clickByRef / waitSignal / pageFacts）
// → 结构化结果回桥，这里翻成给模型看的文本。
//
// 确认语义（红线，机制 (b) 同 read_current_page）：每次调用恰好一次确认——
//   page_snapshot_interactive：page.snapshot meta（活动标签页地址，只读元数据）→
//     onPermission 恰问一次 → 允许后 page.snapshot full（钉 meta 的 tabId）。
//   page_click：page.click meta（活动标签 + 受限页校验 + pageFacts 反查点击目标，
//     反查失败不拦审批——执行时同款查找会明确失败）→ onPermission 恰问一次 →
//     允许后 page.click do（钉 meta 的 tabId，且扩展侧核对仍是活动标签才点）。
//   两个工具在 bypass 档也必问（CLI bypass 不调 canUseTool，确认只在这里发生）；
//   default / acceptEdits 档由 claude.js 的 canUseTool 对完整工具名逐个放行防双重询问。
//   拒绝返回明确中文错误，会话可继续；禁止任何自动批。
//
// 点击语义镜像 LLM 任务引擎的 click_element（src/llm/browser-tools.js，冻结面只读对齐）：
//   - 同页 <a> 默认拦截跳转（原页面不动、链接地址写进结果；本轮不代读链接内容）；
//     on_same_tab:'navigate' 显式真跳，跳转后旧快照序号失效（结果注明）。
//   - 等待信号 wait_text / wait_selector / wait_ms（缺省 8000、上限 30000）/ gone；
//     超时注明不报错。不带等待信号也不拦跳转时注明当前页地址。
//   - 点开的新标签页一律拦截关闭并注明地址（本轮无 capture / 无 on_new_tab 参数——
//     agent 侧读完即关的标签页纪律由 TAB_DISCIPLINE_HINT 引导，护栏兜底）。
//   - 点击引发的同页导航经 tabs API 检测（600ms 宽限），注明旧序号失效。
//
// caps 协商：hello caps 新增加法字段 pageActV1（src/agent/protocol.js helloCaps 上报，
// parseCaps 归一）。工具仍挂在 server 上（server 版本升 1.1.0，挂载条件不变）：
// 旧扩展（caps 无 pageActV1 但有 pageReadV1）调这两个工具 → 明确中文升级提示
//（UNSUPPORTED 先例：工具在、调用自报不可用，模型能向用户转述「请更新扩展」）。

// 本文件刻意不 createSdkMcpServer：server 仍由 page-tool.js 组装（三个工具同属一个
// server），这里只借 SDK 的 tool() 定义工具
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { formatNavErrorText, navErrorBlock, approvalRefusalText, semanticKeyOf, HOLD_CARD_LINE, classifyWireReceipt } from './contracts.js';

// 与 page-tool.js 的 PAGE_SERVER_NAME 同值（import 会成环，留同值副本 + 单测钉相等）
export const PAGE_ACT_SERVER_NAME = 'vela-page';
export const PAGE_ACT_SERVER_VERSION = '1.3.0';

// hello caps 里的页面操作能力标记（扩展侧 src/agent/protocol.js helloCaps 与这里共用这一份拼写）
export const PAGE_ACT_CAP = 'pageActV1';

// SDK MCP 工具名与完整名（canUseTool 按完整名逐个放行防双重询问）
export const PAGE_SNAPSHOT_TOOL_NAME = 'page_snapshot_interactive';
export const PAGE_SNAPSHOT_TOOL_FULL_NAME = `mcp__${PAGE_ACT_SERVER_NAME}__${PAGE_SNAPSHOT_TOOL_NAME}`;
export const PAGE_CLICK_TOOL_NAME = 'page_click';
export const PAGE_CLICK_TOOL_FULL_NAME = `mcp__${PAGE_ACT_SERVER_NAME}__${PAGE_CLICK_TOOL_NAME}`;

// 桥→扩展反向请求的 op 名与超时：快照沿读页 12s（executeScript 预算 8s + 回传余量）；
// 点击 36s（PRD 钉值）：点击预算 8s + 等待信号至多 30s（注入预算再 +5s 余量）
export const PAGE_SNAPSHOT_OP = 'page.snapshot';
export const PAGE_SNAPSHOT_TIMEOUT_MS = 12000;
export const PAGE_CLICK_OP = 'page.click';
export const PAGE_CLICK_TIMEOUT_MS = 36000;

// click do 阶段桥侧超时 / 连接断开时的不确定措辞（requestExt 的 failText）：点没点上不知道，
// 明确叮嘱不要假定成功（扩展侧明确报错走另一条文案，见 pageClickHandler 的 catch）
export const PAGE_CLICK_UNCERTAIN_TEXT =
  '扩展没有在 36 秒内回应页面点击（页面可能关闭或无响应），不能确认点击是否已经发生'
  + '——不要假定点击成功，请重新调用 page_snapshot_interactive 确认页面状态后再决定下一步。';

// 旧扩展（caps 无 pageActV1）调用时的升级提示（UNSUPPORTED 先例：工具在，调用自报不可用）
export const PAGE_ACT_UNSUPPORTED_TEXT =
  '当前连接的 Vela 扩展不支持页面快照与点击（扩展版本过旧，缺少 pageActV1 能力）。'
  + '请让用户在浏览器里更新 Vela 扩展后重试。';

// 拒绝文案（明确中文错误，会话可继续）：给模型的转述锚点
export const PAGE_SNAPSHOT_DENIED_TEXT =
  '用户在 Vela 中拒绝了读取当前页面的可交互元素。不要重复尝试，改用会话里已有的信息回答，或向用户说明。';
export const PAGE_CLICK_DENIED_TEXT =
  '用户在 Vela 中拒绝了这次页面点击。不要重复尝试点击，向用户说明你想做什么，或改用其他方式。';

// 执行授权票据失效（r43 B 包）：allow 之后、真正执行之前票据核销没过（任务已取消 /
// 审批已过期 / 目标身份与审批时不一致）。操作没有发生——按「结果已知且未执行」收口。
export const PAGE_ACT_GRANT_STALE_TEXT =
  '这次页面操作的执行授权已失效（任务已取消、审批已过期或目标已变化），操作没有发生；请重新发起或向用户说明。';

// r43 修复 B06 身份严格（PRD §四 P0-3 / 验收 10，双向拒绝桥侧半边）：页面点击不再有旧协议
// 降级——身份链任一要素缺失就结构化拒绝。两条文案分工：能力位缺失 = 扩展版本过旧（协商
// 不出 refContractV1）；身份要素缺失 = 桥接组件没把关联带到（taskId / toolUseId / swGen 任一）。
// 错误码 cap-missing 写进文案（两端冻结的 NA_FAILURE_CODES 成员），供测试与用户钉住
export const PAGE_CLICK_CAP_MISSING_TEXT =
  '当前连接的 Vela 扩展缺少身份契约能力（refContractV1，扩展版本过旧），页面点击无法在执行前'
  + '经交付登记复核「审批过的那个元素还是不是同一个」（错误码 cap-missing）。'
  + '请让用户在浏览器里更新 Vela 扩展后重试；在此之前不要对本页发起点击。';
export const PAGE_CLICK_IDENTITY_TEXT =
  '这次页面点击缺少身份关联（taskId / toolUseId / swGen 任一缺失，错误码 cap-missing）：'
  + '没有交付证据的点击不执行。请更新 Vela 桥接组件后重试。';

// snapshot 序号归一化（与 src/llm/browser-tools.js 的 omxRef 同一条算法：桥侧零扩展源码
// 依赖，一行复制 + 单测钉两边同形）。'#3' / 'omx-3' / '3' 都收，统一成页内 data-om-ref 的值
export function omxRefOf(raw) {
  return `omx-${String(raw || '').replace(/^#?(omx-)?/, '').trim()}`;
}

function textResult(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

// 快照结果的文本形态（镜像 LLM 侧 snapshot_interactive 的 run 输出，追加 page_click 用法提示）。
// r43 C 包：refContractV1 生效时扩展回执带 na.entries（omx 序号 → 任务内外部整数映射），
// 文本行改用外部整数——页内 omx-<innerN> 不暴露给模型（R2 C05）；旧协议（无 na）维持原编号
export function formatPageSnapshotResult(snap = {}) {
  const items = Array.isArray(snap.items) ? snap.items : [];
  const naEntries = Array.isArray(snap?.na?.entries) ? snap.na.entries : [];
  const extByN = new Map();
  for (const e of naEntries) {
    if (e && Number.isInteger(e.n) && Number.isInteger(e.external) && e.external > 0) extByN.set(e.n, e.external);
  }
  const labelOf = (it) => `#${extByN.get(Number(it?.n)) ?? Number(it?.n)}`;
  const lines = items.map((it) =>
    `${labelOf(it)} <${it.tag}${it.role ? ` role=${it.role}` : ''}> ${it.text || it.aria || it.value || '（无文本）'}${it.note ? `（${it.note}）` : ''} | ${it.path}`);
  const tail = snap.truncated
    ? `\n（可交互元素共 ${snap.total} 个，只列出前 ${items.length} 个；更靠后的元素没有编号，可调大 max_items）`
    : `\n（可交互元素共 ${snap.total} 个）`;
  const hint = snap?.na
    ? '\n（编号在本任务内有效且不复用；页面刷新 / 跳转后旧编号作废，要重新 page_snapshot_interactive）'
    : '\n（用 page_click 点击元素时引用这里的序号，如 "#3"）';
  return `页面：${snap.title || '（无标题）'}（${snap.url || '（未知）'}）\n${lines.join('\n') || '（页面没有可见的可交互元素）'}${tail}${hint}`;
}

// 链接点了会怎样的说明行（审批卡 detail 用；镜像 browser-tools.js linkLines，按本轮语义收窄：
// 拦下的同页链接不代读内容，只注明地址）。只有真会被拦下的同页链接才说「默认拦截跳转」
function linkLinesOf(d, onSameTab) {
  const L = d.link;
  if (!L || typeof L !== 'object' || !L.href) return [];
  const inLink = L.inner ? ['这个元素在链接里，点击会跟着链接走'] : [];
  if (L.kind === 'new-tab') return [...inLink, `链接会在新标签页打开：${L.href}（点开的新标签页会被自动拦截关闭，地址写进结果）`];
  if (L.kind === 'download') return [...inLink, `链接会下载文件：${L.href}`];
  if (L.held) {
    return [
      `链接指向：${L.href}`,
      onSameTab === 'navigate'
        ? '本次点击将导航当前页到该链接（跳转后旧快照序号失效）'
        : '同页链接默认拦截跳转：原页面保持不动，链接地址写进结果（本轮不代读链接内容）',
    ];
  }
  // 同页链接但 clickByRef 拦不下的（<area>、链接里的元素）：点了当前页真会跳走
  const jump = `当前页会跳转到：${L.href}（跳转后旧快照序号失效）`;
  return L.inner ? [...inLink, jump] : [`点击会跟着链接走，${jump}`];
}

// page_click 审批卡 detail：把 meta 反查到的目标元素翻成一行行文字（镜像 browser-tools.js
// elementLines——#3 是什么用户判断不了，翻成「<button>「删除全部」」才行）。反查失败不拦审批
export function clickDetail({ ref, element, waitText = '', waitSelector = '', onSameTab = 'fetch' }) {
  const lines = [];
  const d = element && typeof element === 'object' ? element : null;
  if (!d) {
    lines.push('（当前页面读取不了，无法预览目标元素；执行时若序号过期会失败，不会误点别的元素）');
  } else if (d.ok === false) {
    lines.push('（快照序号已找不到对应元素——页面可能刷新或重渲染过；执行时同样找不到会失败，不会误点别的元素）');
  } else {
    lines.push(`目标元素：<${d.tag}${d.role ? ` role=${d.role}` : ''}>「${d.text || d.aria || d.value || '（无文本）'}」`);
    if (d.note) lines.push(`（${d.note}）`); // 敏感输入框：值不给原文，行内标注（PS-3）
    lines.push(...linkLinesOf(d, onSameTab));
    if (d.disabled) lines.push('（该元素当前是禁用状态）');
  }
  if (waitText) lines.push(`点击后等待文本出现：${waitText}`);
  if (waitSelector) lines.push(`点击后等待选择器出现：${waitSelector}`);
  return `点击页面元素 ${ref}\n${lines.join('\n')}`;
}

// originOnlyAddress：地址脱敏共用函数（r43 R2-12 从 page-type 的 formatPageTypeResult 提出）：
// 只留 origin（协议+主机+端口），path / query / hash 全去。解析失败 / 不透明 origin 返回空串
//（调用侧给占位文案）——绝不退回原文。两条动作链的「未知回执不输出动态地址」（D8）与
// page_type 的敏感合并信号（B14③）都走这一份
export function originOnlyAddress(u) {
  try {
    const o = new URL(String(u ?? '')).origin;
    return o && o !== 'null' ? o : '';
  } catch { return ''; }
}

// 点击结果的文本形态（镜像 browser-tools.js click_element 的 run note 组装；差异：
// 拦下的同页链接不代读内容，只注明地址）。入参是扩展 page.click do 的结构化回执 + ref
export function formatPageClickResult(r = {}) {
  const ref = r.ref || '';
  // r43 R2-12（D8 两条动作链统一）：未知回执的动态地址一律只留 origin——navTo /
  // newTabs.closed 是「页面可能正在跳转」的实证 outlet，查询串可能带着敏感值回显
  //（page_type B14③ 复现同款：uncertain 回执完整输出跳转地址）。确定回执照旧完整地址。
  // r43 R3-08：未知判定与 handler / hold 结算统一走 classifyWireReceipt 单一分类源——
  // 单标志 dispatch-unknown 回执不再从展示层漏成成功文案，空回执 {} 同按未知收口；
  // url / heldNav 两个动态地址出口只在 success 分支出现，未知回执到不了那里
  const unknown = classifyWireReceipt(r).verdict !== 'success';
  const addr = (u) => (unknown ? originOnlyAddress(u) : String(u ?? ''));
  let note;
  if (unknown) {
    // 点击注入预算超时 / 撞文档销毁窗口：点没点上不知道，叮嘱模型先重新快照（导航检测照跑，
    // 页面去了哪仍会注明——那是「页面可能正在跳转」的实证）
    note = '点击已发出，但页面没有按时返回点击结果（页面可能正在跳转或没有响应），不能确认点击是否已经生效；不要假定点击成功，请重新 page_snapshot_interactive 确认页面状态后再决定下一步';
  } else {
    // r43 C 包：na 回执带 naExternal（任务内外部整数）→ 展示模型引用的编号；旧协议维持
    // 扩展带回的 clicked（页内 omx 序号）——页内 token 不暴露给模型
    const refShown = r.naExternal != null ? `#${r.naExternal}` : (r.clicked || ref);
    note = `已点击 ${refShown}`;
    if (r.note) note += `（${r.note}）`; // 点的是敏感输入框：返回文本没有原值，行内标注（PS-3）
    const before = String(r.before || '').split('#')[0];
    if (r.heldNav) {
      note += '（已拦截同页跳转，当前页保持不动）';
      if (r.heldNav.split('#')[0] === before) {
        note += '；页内锚点，无内容要读';
      } else {
        note += `；链接地址：${r.heldNav}（本轮不代读链接内容；需要内容时可读取该地址，或请用户打开后重新 page_snapshot_interactive）`;
      }
    } else if (r.wait && typeof r.wait === 'object') {
      note += r.wait.ok ? '；等待信号已满足' : '；等待信号超时（目标内容可能没加载出来）';
    } else {
      note += `（页面：${r.url || '（未知）'}）`;
    }
  }
  if (r.navChanged && r.navTo) {
    note += `\n注意：本次点击把当前页导航到了 ${addr(r.navTo) || '（地址不展示）'}。若是整页跳转，旧快照序号已失效，要操作新页面先重新 page_snapshot_interactive`;
  }
  const tabs = r.newTabs && typeof r.newTabs === 'object' ? r.newTabs : null;
  if (tabs && Array.isArray(tabs.closed)) {
    for (const u of tabs.closed) note += `\n已拦截并关闭新标签页：${addr(u) || '（地址不展示）'}`;
    if (tabs.extra) note += `\n另有 ${tabs.extra} 个新标签页多开超上限，已直接关闭`;
  }
  return note;
}

// 给模型看的工具说明：点名「用户当前正在看的标签页」「每次调用会在 Vela 里向用户确认」
export const PAGE_SNAPSHOT_TOOL_DESCRIPTION =
  'List the interactive elements (links, buttons, form fields, tabs) of the web page the user is '
  + 'currently viewing (their active browser tab). Each element gets a numbered ref (like #3) that '
  + 'page_click uses to click it. Values of sensitive-looking fields (password / verification code '
  + '/ card number) are masked and never returned. Use it before page_click, or when you need to '
  + 'know what is clickable on the page the user is looking at. Optional max_items caps how many '
  + 'elements are listed (default 80, max 300). Every call asks the user for one '
  + 'confirmation in the Vela UI before reading.';

export const PAGE_CLICK_TOOL_DESCRIPTION =
  'Click an element on the web page the user is currently viewing, by the numbered ref from '
  + 'page_snapshot_interactive (like "#3"). Clicking a same-page link is intercepted by default: '
  + 'the current page stays put and the link URL is noted in the result (its content is NOT '
  + 'fetched); pass on_same_tab: "navigate" to really navigate (old snapshot refs become invalid, '
  + 'the result notes it). Optional wait signals: wait_text / wait_selector wait for content to '
  + 'appear after the click (wait_ms timeout, default 8000, max 30000; without signals wait_ms is '
  + 'a fixed delay; gone: true waits for disappearance). New tabs opened by the click are '
  + 'intercepted and closed automatically (the URL is noted in the result). The page has side '
  + 'effects: the user sees exactly which element will be clicked and must approve. Every call '
  + 'asks the user for one confirmation in the Vela UI before clicking.';

// SDK 的 tool() 只认 Zod schema 或 Zod raw shape——纯 JSON Schema 对象会被拒（"inputSchema
// must be a Zod schema or raw shape"，实证）。SDK 又不 re-export zod；为不给 bridge 加第三个
// 直接依赖，按 SDK 对 schema 的鸭子判定（有 parse + safeParse 就当 Zod schema：校验走
// safeParse；tools/list 转 JSON Schema 失败时回落 {type:'object',properties:{}}，参数说明
// 放在工具描述文本里）。字段级校验不在这里重复——ref 形状 / 等待参数的钳制都由 handler 做
//（唯一一份），这层只拦「根本不是对象」的输入。
//
// r42 真机故障修复：SDK 0.3.300 的 McpServer.validateToolInput 对无 _zod 标记的 schema 走
// await schema.safeParseAsync(args)——注册判定只查 typeof safeParse，运行时调的却是
// safeParseAsync。只有 parse + safeParse 的鸭子 schema 注册能过、调用必抛
// TypeError（"safeParseAsync is not a function"，1.21.0 / 1.22.0 两次真机任务失败同因）。
// 所以鸭子 schema 必须三个方法齐备：parse / safeParse / safeParseAsync，异步方法委托同一份
// validate（规则只写一份），返回形状与 safeParse 逐字段相同。回归测试 sdk-schema.test.js
// 打真 SDK 钉住这条链路。
function actToolSchema() {
  const validate = (input) => {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, message: 'page_snapshot_interactive / page_click 的参数必须是一个对象' };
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
const PAGE_ACT_INPUT_SCHEMA = actToolSchema();

// 工具执行体（依赖注入便于单测；caps 缺失时直接报错，不发起反向请求也不弹确认——
// 注定失败的调用不该打扰用户）。requestExt(op, params, timeoutMs?, failText?) 返回 Promise
//（server.js 注入，超时 / 连接断开时 reject）；r43 B 包起确认走执行授权通道：
// onPermissionWithGrant({title, detail}, {actionRef, tabId}) 返回 Promise<{ok, grantTicket?|outcome?}>
//（server.runTurn 注入，绑本轮不可变上下文）；allow 后 consumeGrant(grantTicket, expected)
// 同步核销（票据失效 / 身份不符 / 任务已取消 → 操作不发生）。每次调用恰好一次确认（红线）。
export async function pageSnapshotHandler(deps = {}, input = {}) {
  const { caps, requestExt, onPermissionWithGrant, consumeGrant, naTaskId, deliveryCtx, deliveryRecord } = deps;
  // R3-05：本次 tool_use 关联在任何提前返回前先领取——canUseTool / 钩子对页面工具先 arm，
  // handler 的每个提前返回（caps 缺位 / 确认管线缺失）都属于本次调用，领取即消费或作废，
  // 上次遗留的未消费关联不得黏给下一次调用
  const toolUseId = typeof deliveryCtx === 'function' ? String(deliveryCtx() || '') : '';
  if (!caps?.act) return textResult(PAGE_ACT_UNSUPPORTED_TEXT);
  if (typeof onPermissionWithGrant !== 'function') return textResult(PAGE_SNAPSHOT_DENIED_TEXT);
  // r43 C 包：refContractV1 双向生效（桥 hello caps 已带 + 扩展 caps.refContract）才走交付
  // 登记链——关联通道（canUseTool / PreToolUse 钩子）写下的 tool_use_id 在 handler 开头捕获，
  // 快照经 na 参数进 SW 权威登记并带回外部整数映射；关联缺失（两条通道都没到）→ 不带 na，
  // 走旧协议（fail-closed 由提交缺口兜底：staging 没建立就不会有授权）
  const naOn = caps?.refContract === true && !!naTaskId && !!toolUseId;
  let meta;
  try {
    meta = await requestExt(PAGE_SNAPSHOT_OP, { mode: 'meta' }, PAGE_SNAPSHOT_TIMEOUT_MS);
  } catch (e) {
    // B11（D6 行 10/11 等）：deterministic 错误（扩展结构化明确回执）保五字段块，不再只留
    // message；桥侧超时 / 断开（非 deterministic）维持旧文案（与 do 阶段 catch 同款分流）
    const head = `读取当前页面失败：${e?.message || e}`;
    return textResult(e?.deterministic === true ? `${head}\n${formatNavErrorText(navErrorBlock(e))}` : head);
  }
  // 恰好一次确认：detail=目标标签页地址（复用既有审批卡渲染）；actionRef 钉快照动作，
  // tabId 钉住确认时看到的那页（票据核销时比对，防确认间隙换页）
  const actionRef = 'snapshot';
  const tabId = meta?.tabId ?? null;
  const grant = await onPermissionWithGrant({
    title: PAGE_SNAPSHOT_TOOL_NAME,
    detail: String(meta?.url || '') || '（无法取得目标标签页地址）',
  }, { actionRef, tabId });
  // B11（D6 行 17-19）：拒绝 / 超时 / 中止按 outcome 差异化 + 五字段块（code 空缺不进四码体系）
  if (!grant?.ok) return textResult(approvalRefusalText(PAGE_SNAPSHOT_DENIED_TEXT, grant));
  if (!consumeGrant?.(grant.grantTicket, { actionRef, tabId })) return textResult(PAGE_ACT_GRANT_STALE_TEXT);
  let snap;
  try {
    snap = await requestExt(PAGE_SNAPSHOT_OP, {
      mode: 'full',
      tabId: meta?.tabId,
      maxItems: input?.max_items,
      ...(naOn ? { na: { taskId: naTaskId, toolUseId } } : {}),
    }, PAGE_SNAPSHOT_TIMEOUT_MS);
  } catch (e) {
    // B11：同 meta catch——deterministic 错误保五字段块
    const head = `读取当前页面失败：${e?.message || e}`;
    return textResult(e?.deterministic === true ? `${head}\n${formatNavErrorText(navErrorBlock(e))}` : head);
  }
  if (naOn && snap?.na && snap.na?.batchId != null) {
    // staging 关联：SDK tool_result（is_error=false）到达后由 claude.js 经反向 op
    // na.delivery.commit 提交进 SW 权威交付集；is_error=true / 超时未提交 → 丢弃
    deliveryRecord?.record?.(toolUseId, {
      taskId: String(snap.na.taskId || naTaskId),
      batchId: snap.na.batchId,
      snapshotId: snap.na.snapshotId,
      stagingId: snap.na.stagingId,
      swGen: String(snap.na.swGen || ''),
    });
  }
  return { content: [{ type: 'text', text: formatPageSnapshotResult(snap) }] };
}

export async function pageClickHandler(deps = {}, input = {}) {
  const { caps, requestExt, onPermissionWithGrant, consumeGrant, naTaskId, deliveryCtx, deliverySwGen, holds } = deps;
  // R3-05：本次 tool_use 关联在任何提前返回前先领取（无效 ref / caps 缺位等提前返回都算
  // 本次调用消费或作废自己的关联，上次遗留的未消费关联不得黏给下一次调用）
  const toolUseId = typeof deliveryCtx === 'function' ? String(deliveryCtx() || '') : '';
  if (!caps?.act) return textResult(PAGE_ACT_UNSUPPORTED_TEXT);
  if (typeof onPermissionWithGrant !== 'function') return textResult(PAGE_CLICK_DENIED_TEXT);
  const ref = omxRefOf(input?.ref);
  // ref 不成形直接报错，不发起反向请求也不弹确认（同 read_current_page 对注定失败调用的口径）
  if (!/^omx-\d+$/.test(ref)) {
    return textResult('ref 要用 page_snapshot_interactive 返回的序号，如 "#3"');
  }
  const waitText = String(input?.wait_text || '');
  const waitSelector = String(input?.wait_selector || '');
  const waitMs = input?.wait_ms;
  const gone = input?.gone === true;
  const onSameTab = input?.on_same_tab === 'navigate' ? 'navigate' : 'fetch';
  // r43 C 包：refContractV1 生效 → meta/do 都带 na，扩展侧先经 SW 权威登记解析外部整数
  //（meta 反查预览、do 执行前复核），解析失败结构化报错不注入。
  // B07③：na 携带 swGen（桥侧当前代次 = 最近一次快照回执带回的）——SW do 前权威判定核换代，
  // SW 重建后外部编号重新分配，旧请求解析不到新代次编号（fail-closed）。
  // B06 身份严格（双向拒绝桥侧半边）：点击不再退旧协议——身份链四要素（能力位 / taskId /
  // toolUseId 关联 / swGen 代次）缺任一 → 结构化拒绝（cap-missing），零请求零审批。
  // 快照（只读）不受限，旧协议照旧
  const swGen = String(deliverySwGen?.() ?? '');
  if (caps?.refContract !== true) return textResult(PAGE_CLICK_CAP_MISSING_TEXT);
  if (!naTaskId || !toolUseId || !swGen) return textResult(PAGE_CLICK_IDENTITY_TEXT);
  const naParam = { na: { taskId: naTaskId, toolUseId, swGen } };
  let meta;
  try {
    meta = await requestExt(PAGE_CLICK_OP, { mode: 'meta', ref, ...naParam }, PAGE_CLICK_TIMEOUT_MS);
  } catch (e) {
    // B11：deterministic 错误（扩展结构化明确回执）保五字段块，不再只留 message；桥侧超时 /
    // 断开（非 deterministic）维持旧文案（与 do 阶段 catch 同款分流）
    const head = `页面点击失败：${e?.message || e}`;
    return textResult(e?.deterministic === true ? `${head}\n${formatNavErrorText(navErrorBlock(e))}` : head);
  }
  // 恰好一次确认：detail=反查到的目标元素实际文本（meta 阶段 pageFacts 一次注入带回；
  // 反查失败不拦审批——执行时同款查找会明确失败，不会误点别的元素）。actionRef=ref、
  // tabId=meta 带回的那页：票据核销时逐字比对，审批与执行之间目标被换掉就不执行
  const actionRef = ref;
  const tabId = meta?.tabId ?? null;
  // r43 E（D7）：executionHold 查限——同稳定目标（链接地址页身份 / 元素指纹；键不含页内
  // token / 外部编号）上次操作结果未知 → 审批卡明示。卡上「允许」= 用户明示重新执行
  //（解除路径②，只解除本次匹配到的具体记录）；拒绝不解除。桥链审批必弹，不存在
  // 静默自动放行路径——「普通自动允许不得解除」由「只在处理器 release」保证
  const holdTask = holds && holds.store ? holds : null;
  const holdEl = meta?.element && typeof meta.element === 'object' ? meta.element : null;
  const holdKey = holdTask ? semanticKeyOf({
    kind: 'page_click',
    url: holdEl?.link && typeof holdEl.link.href === 'string' ? holdEl.link.href : '',
    tag: holdEl?.tag, role: holdEl?.role,
    text: holdEl ? String(holdEl.text || holdEl.aria || holdEl.value || '') : '',
  }) : '';
  const holdHits = holdTask ? holdTask.store.match(holdTask.taskId, holdKey) : [];
  // 审批绑定具体 holdId（B13）：卡面那行明示对应的是这一条记录；一次允许只解除一条，
  // 其余记录（同目标多次 unknown / 整任务限制）继续限制
  const holdBound = holdHits[0] || null;
  const grant = await onPermissionWithGrant({
    title: PAGE_CLICK_TOOL_NAME,
    detail: clickDetail({ ref, element: meta?.element ?? null, waitText, waitSelector, onSameTab })
      + (holdHits.length ? `\n${HOLD_CARD_LINE}` : ''),
  }, { actionRef, tabId });
  // B11（D6 行 17-19）：拒绝 / 超时 / 中止按 outcome 差异化 + 五字段块
  if (!grant?.ok) return textResult(approvalRefusalText(PAGE_CLICK_DENIED_TEXT, grant));
  if (!consumeGrant?.(grant.grantTicket, { actionRef, tabId })) return textResult(PAGE_ACT_GRANT_STALE_TEXT);
  // 用户明示重新执行：只解除绑定到这次审批的那一条（其他记录不动）
  if (holdTask && holdBound) holdTask.store.release(holdTask.taskId, holdBound.holdId);
  // armed 即登记在途未知记录；回执确定才解除（超时 / uncertain 保持限制）
  const holdRec = holdTask ? holdTask.store.arm({ taskId: holdTask.taskId, semanticKey: holdKey, expectedTarget: ref, source: 'bridge' }) : null;
  let r;
  try {
    // tabId：确认时看到的那页（meta 带回），扩展侧 do 还会核对它仍是活动标签，防确认间隙切走点错页。
    // failText：桥侧超时 / 断开时点没点上不确定（pageClickHandler 的 catch 按 code 区分两类失败）
    r = await requestExt(PAGE_CLICK_OP, {
      mode: 'do', ref, tabId: meta?.tabId,
      waitText, waitSelector, waitMs, gone, onSameTab, ...naParam,
    }, PAGE_CLICK_TIMEOUT_MS, PAGE_CLICK_UNCERTAIN_TEXT);
  } catch (e) {
    // D6 deterministic 贯通（TRD §3.4）：仅 e.deterministic === true 判「扩展结构化明确回执」
    //（真输入前拒绝，结果已知）——旧文案后追加单行 K6 错误块；其余（桥侧超时 / 断开 /
    // 注入超时等已发未观察）保持不确定措辞原样——不再按 e?.code 存在与否分流，注入超时
    // 携带的旧码不再误判成明确失败，也不得降格成 stale_ref
    if (e?.deterministic === true) {
      if (holdTask && holdRec) holdTask.store.settle(holdTask.taskId, holdRec.holdId, 'cleared'); // 未分发证明
      return textResult(`点击执行失败：${e?.message || e}\n${formatNavErrorText(navErrorBlock(e))}`);
    }
    // r43 R2-12：桥侧超时 / 断连 = 结果未知（点击可能已发生）——与 uncertain 回执同出口：
    // isError + K6 未知结果块（此前裸文本无块）；hold 记录保持（下次同目标先吃明示卡）
    const text = String(e?.message || e);
    const msgLine = text.replace(/\s+/g, ' ').trim(); // K6 块 message 必须单行（行式解析）
    return textResult(`${text}\n${formatNavErrorText({ code: '', reason: '', message: msgLine, deterministic: false, dispatchState: 'dispatch-unknown' })}`);
  }
  // r43 E：回执证据结算——确定回执 = 结果已定 → 解除本条；未知回执（未知标志 / 形状违约 /
  // 空对象等证明不了成功的形状，R3-08 统一走 classifyWireReceipt）= 点没点上不知道 → 记录保持。
  // 空回执 {}（传输层 result ?? {} 兜底）证明不了成功，不再走「正常回执」分支解除 hold
  const unknownReceipt = classifyWireReceipt(r).verdict !== 'success';
  if (holdTask && holdRec && !unknownReceipt) {
    holdTask.store.settle(holdTask.taskId, holdRec.holdId, 'cleared');
  }
  // r43 R2-12：未知回执不再以成功形状返回——isError + K6 未知结果块（模型据
  // deterministic=false 知道：未知结果不计普通失败、不要假定点击成功）；hold 保持
  if (unknownReceipt) {
    const text = formatPageClickResult({ ...r, ref });
    return textResult(`${text}\n${formatNavErrorText({ code: '', reason: '', message: PAGE_CLICK_UNCERTAIN_TEXT, deterministic: false, dispatchState: 'dispatch-unknown' })}`);
  }
  return { content: [{ type: 'text', text: formatPageClickResult({ ...r, ref }) }] };
}

// 组装两个工具（每轮 startTurn 由 createPageReadMcpServer 带上：捕获当轮的
// requestExt / onPermission 闭包）。server 名与版本在 page-tool.js 侧组装 server 时用。
export function createPageActTools(deps = {}) {
  const snapshot = tool(PAGE_SNAPSHOT_TOOL_NAME, PAGE_SNAPSHOT_TOOL_DESCRIPTION, PAGE_ACT_INPUT_SCHEMA, (input) => pageSnapshotHandler(deps, input));
  const click = tool(PAGE_CLICK_TOOL_NAME, PAGE_CLICK_TOOL_DESCRIPTION, PAGE_ACT_INPUT_SCHEMA, (input) => pageClickHandler(deps, input));
  return [snapshot, click];
}
