// agent 读页工具 read_current_page（r33）：SDK 进程内 MCP 工具（createSdkMcpServer），
// 让 Claude Code agent 按需读取用户当前正在看的标签页 {url, title, text}。
//
// 链路：CLI 调工具 → 本进程 handler → 桥→扩展反向请求 page.read（server.js requestExt，
// id 配对）→ 扩展页 client.js → SW executeScript 读活动标签 → 回 {url,title,text}。
//
// 确认语义（红线 7，机制 (b)）：确认在 handler 内置审批管线里发生——
//   1) 先 page.read meta 取活动标签页地址（确认卡 detail 要展示目标页，只有地址可先取；
//      地址 / 标题是只读元数据，不算页面读取）；
//   2) onPermission 走既有审批管线，每次调用恰好一次确认（default / acceptEdits 档由
//      claude.js 的 canUseTool 对本工具名直接放行防双重询问；bypass 档 CLI 不调 canUseTool，
//      确认只在这里发生——全权限档覆盖）；拒绝返回明确中文错误，会话可继续；
//   3) 允许后 page.read full 读正文（扩展侧按 50k codepoint 截断，桥侧复核同款截断）。
// 禁止任何自动批：本工具在 bypass 档也必问。
//
// caps 协商（F4）：hello 的 caps 为加法字段（src/agent/protocol.js helloCaps 上报）。
//   新扩展（caps 带 pageReadV1）→ 工具可用；无 caps 的旧扩展 → 工具照样在，但调用返回
//   明确报错（比不挂载好：模型能向用户转述「请更新扩展」）；旧桥不认识 caps 字段，忽略不崩。
//
// r35 自动降级链：正文 trim 后不足 200 codepoint 且未被 50k 截断 → 经新反向 op page.shot
// 自动截活动标签可见区（SW 复用 queuedCapture 限频，扩展页上下文复用 r30 阶梯压缩），
// JPEG base64 以 MCP image block 附进工具结果（探针实证支持，bridge/imageshot-probe.mjs）。
// 旧扩展（caps 无 pageShotV1）纯文本注明；截图任何失败文本照常返回注明原因，不 error 工具。

import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';

// SDK MCP server 与工具名：CLI 里完整工具名为 mcp__<server>__<tool>（canUseTool 按它识别放行）
export const PAGE_SERVER_NAME = 'vela-page';
export const PAGE_TOOL_NAME = 'read_current_page';
export const PAGE_TOOL_FULL_NAME = `mcp__${PAGE_SERVER_NAME}__${PAGE_TOOL_NAME}`;

// 桥→扩展反向请求的 op 名与超时：扩展侧 executeScript 预算 8s（PRD 非功能），加回传余量
export const PAGE_READ_OP = 'page.read';
export const PAGE_READ_TIMEOUT_MS = 12000;

// 正文 50k codepoint 硬上限（PRD F5）：扩展侧先截断、桥侧复核同款截断
export const PAGE_READ_MAX_CODEPOINTS = 50000;

// hello caps 里的读页能力标记（扩展侧 helloCaps() 与这里共用这一份拼写）
export const PAGE_READ_CAP = 'pageReadV1';

// r35 读页自动兜底截图：正文过少时自动截活动标签可见区（反向 op page.shot）。
// caps 加法字段与反向 op 名同样与扩展侧共用这一份拼写（src/agent/protocol.js）
export const PAGE_SHOT_CAP = 'pageShotV1';
export const PAGE_SHOT_OP = 'page.shot';

// 兜底触发阈值：正文 trim 后不足 200 codepoint 且未被 50k 截断才算「过少」
export const PAGE_SHOT_TRIGGER_MIN = 200;

// hello caps 的桥侧解析（容错：非对象 / 缺字段 / 类型不对都按不支持算；多余字段忽略）
export function parseCaps(caps) {
  return { pageRead: caps?.[PAGE_READ_CAP] === true, shot: caps?.[PAGE_SHOT_CAP] === true };
}

// 50k codepoint 截断。与扩展侧 src/agent/page-read.js 逐字节同一算法
//（scripts/test-page-read-unit.mjs 钉住两边一致；private-address 双份同款先例）。
// JS 字符串长度是 UTF-16 单元：切口落在代理对中间时回收 1 位，不把 emoji 切成半个
export function truncateCodepoints(text, max = PAGE_READ_MAX_CODEPOINTS) {
  const s = String(text ?? '');
  if (s.length <= max) return { text: s, truncated: false };
  let cut = max;
  if (cut > 0 && cut < s.length) {
    const prev = s.charCodeAt(cut - 1);
    const next = s.charCodeAt(cut);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) cut -= 1;
  }
  return { text: s.slice(0, cut), truncated: true };
}

// 给模型看的工具说明：点名「用户当前正在看的标签页」「每次调用会在 Vela 里向用户确认」；
// r35 起披露兜底：正文过少时自动附可见区截图（模型可以预期图文混合结果）
export const PAGE_TOOL_DESCRIPTION =
  'Read the web page the user is currently viewing (their active browser tab). '
  + 'Returns the page URL, title and visible text (up to 50000 characters, truncated if longer). '
  + 'If the visible text turns out to be very short (under 200 characters, e.g. canvas, chart or '
  + 'image-only pages), a screenshot of the visible viewport is captured automatically and attached '
  + 'to the result as an image, so look at that image before answering. '
  + 'Use it when the user asks about the page they are looking at (for example "summarize this page" '
  + 'or "what does this page say"), or when their question clearly refers to the page currently open '
  + 'in the browser. Every call asks the user for one confirmation in the Vela UI before reading.';

// 工具结果的文本形态（tool_result 正常回流，前端零新 UI）
export function formatPageReadResult({ url, title, text, truncated }) {
  const body = String(text ?? '').trim() || '（页面没有可见正文）';
  const note = truncated
    ? `\n\n（注意：正文超过 ${PAGE_READ_MAX_CODEPOINTS} 字符上限已截断——以上只是前 ${PAGE_READ_MAX_CODEPOINTS} 个字符，不是全文）`
    : '';
  return `页面地址：${url || '（未知）'}\n页面标题：${title || '（无标题）'}\n\n${body}${note}`;
}

function textResult(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

// 拒绝文案（明确中文错误，会话可继续）：给模型的转述锚点
export const PAGE_READ_DENIED_TEXT = '用户在 Vela 中拒绝了读取当前页面。不要重复尝试读取，改用会话里已有的信息回答，或向用户说明。';

export const PAGE_READ_UNSUPPORTED_TEXT =
  '当前连接的 Vela 扩展不支持读取页面（扩展版本过旧，缺少 pageReadV1 能力）。'
  + '请让用户在浏览器里更新 Vela 扩展后重试。';

// r35 兜底降级文案：新桥 + 旧扩展（caps 无 pageShotV1）时正文过少也不截图，纯文本注明。
// 工具照常可用（读到的正文原样给模型），只是没有图
export const PAGE_SHOT_LEGACY_TEXT = '扩展版本较旧，无法自动截图';

// 兜底截图的中文说明（成功路径）：给模型的转述锚点——说明为什么会有图
export const PAGE_SHOT_NOTE_TEXT =
  '（页面正文过少，已自动截屏辅助识别：下面是页面当前可见区截图，请结合图片内容回答。）';

// r35 兜底截图请求：tabId 钉住确认时看到的那页；12s 超时沿用反向通道默认值
//（server.js requestExt 缺省 PAGE_READ_TIMEOUT_MS）。任何失败（tab-gone / tab-inactive /
// 限频 / 压缩失败 / 超时 / 连接断开）都不打断读页——转成 { ok:false, reason } 由调用方
// 拼降级文本，绝不 error 整个工具。dataUrl 前缀防御性剥掉（扩展侧承诺回裸 base64）
async function requestShotFallback(requestExt, tabId) {
  try {
    const r = await requestExt(PAGE_SHOT_OP, { tabId });
    const data = String(r?.data || '').replace(/^data:[^,]*,/, '');
    if (!data) return { ok: false, reason: '扩展返回的截图为空' };
    return { ok: true, data };
  } catch (e) {
    return { ok: false, reason: String(e?.message || e) };
  }
}

// 工具执行体（依赖注入便于单测；caps 缺失时直接报错，不发起读取也不弹确认——
// 注定失败的调用不该打扰用户）。requestExt(op, params) 返回 Promise（server.js 注入，
// 超时 / 连接断开时 reject）；onPermission({title, detail}) 返回 Promise<'allow'|'deny'|…>。
export async function readCurrentPageHandler(deps = {}, _input = {}) {
  const { caps, requestExt, onPermission } = deps;
  if (!caps?.pageRead) return textResult(PAGE_READ_UNSUPPORTED_TEXT);
  let meta;
  try {
    meta = await requestExt(PAGE_READ_OP, { mode: 'meta' });
  } catch (e) {
    return textResult(`读取当前页面失败：${e?.message || e}`);
  }
  // 恰好一次确认：detail=目标标签页地址（PRD 交互说明；复用既有审批卡渲染）
  const outcome = await onPermission({
    title: PAGE_TOOL_NAME,
    detail: String(meta?.url || '') || '（无法取得目标标签页地址）',
  });
  if (outcome !== 'allow') return textResult(PAGE_READ_DENIED_TEXT);
  let page;
  try {
    // tabId：确认时看到的那页（meta 带回），防确认间隙用户切走读错页
    page = await requestExt(PAGE_READ_OP, { mode: 'full', tabId: meta?.tabId });
  } catch (e) {
    return textResult(`读取当前页面失败：${e?.message || e}`);
  }
  const t = truncateCodepoints(page?.text, PAGE_READ_MAX_CODEPOINTS);
  const baseText = formatPageReadResult({
    url: page?.url ?? meta?.url ?? '',
    title: page?.title ?? meta?.title ?? '',
    text: t.text,
    truncated: t.truncated,
  });
  // r35 自动降级链（规格 §1）：正文 trim 后 ≥200 codepoint、或已被截断（扩展侧 truncated
  // 标注 / 桥侧复核，内容充足）→ 与 r33 行为逐字节一致，零 page.shot 发出。过少且未截断
  // 才走兜底：把当前可见区截图以 MCP image block 附进工具结果（探针实证支持，
  // bridge/imageshot-probe.mjs）。确认语义不变：兜底发生在已允许的这次读页调用内部，
  // 不新增审批面。
  const wasTruncated = page?.truncated === true || t.truncated;
  if (wasTruncated || t.text.trim().length >= PAGE_SHOT_TRIGGER_MIN) {
    return { content: [{ type: 'text', text: baseText }] };
  }
  if (!caps?.shot) {
    // 新桥 + 旧扩展：工具照常可用（正文原样返回），纯文本注明没有图的原因
    return { content: [{ type: 'text', text: `${baseText}\n\n（页面正文过少，本可自动截屏辅助识别——${PAGE_SHOT_LEGACY_TEXT}。）` }] };
  }
  const shot = await requestShotFallback(requestExt, meta?.tabId);
  if (!shot.ok) {
    // 截图失败 / 页面切走 / 标签页已关 / 超时：文本回答照常返回，注明原因，绝不 error 整个工具
    return { content: [{ type: 'text', text: `${baseText}\n\n（页面正文过少，本想自动截屏辅助识别，但没能截到：${shot.reason}。请基于以上文本回答，必要时请用户手动截图。）` }] };
  }
  return {
    content: [
      { type: 'text', text: `${baseText}\n\n${PAGE_SHOT_NOTE_TEXT}` },
      { type: 'image', data: shot.data, mimeType: 'image/jpeg' },
    ],
  };
}

// 组装 SDK MCP server（每轮 startTurn 新建：捕获当轮的 requestExt / onPermission 闭包）
export function createPageReadMcpServer(deps = {}) {
  const readPage = tool(PAGE_TOOL_NAME, PAGE_TOOL_DESCRIPTION, {}, (input) => readCurrentPageHandler(deps, input));
  return createSdkMcpServer({ name: PAGE_SERVER_NAME, version: '1.0.0', tools: [readPage] });
}
