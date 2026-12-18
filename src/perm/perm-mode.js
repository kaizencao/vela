// 自动放行（bypassPermissions）的档位归一与全部文案：不碰 DOM、不碰 chrome.*，
// Node 单测直接 import（scripts/test-perm-mode-unit.mjs 逐字钉住）。
// 第六轮起的约定：
// - 自动放行不再写进对话记录，也不再出现在设置页默认档位里；「开着」只记在
//   chrome.storage.session 的 omBypass:<对话 id>，浏览器重启即清，不跨重启。
// - 对话记录里的 permissionMode 只认 default / acceptEdits；旧记录里的 bypassPermissions
//   与其他乱值一样按「不存在」处理。
// - 生效档位全仓库只有一个算法（effectivePermMode），别处不要再写一遍公式。

export const BYPASS_PREFIX = 'omBypass:';

// session 存储键：omBypass:<对话 id>，值恒为 true；关掉即删键
export function bypassKey(convId) {
  return BYPASS_PREFIX + String(convId || '');
}

// 是不是自动放行的 session 键（前缀匹配；前缀以外的键一律不认）
export function isBypassKey(key) {
  return typeof key === 'string' && key.startsWith(BYPASS_PREFIX);
}

// 对话记录里的档位：只认两种，其余（含旧版存下的 bypassPermissions）返回空串 = 不存在
export function normalizeConvMode(v) {
  return v === 'default' || v === 'acceptEdits' ? v : '';
}

// 设置页默认档位：只认两种；存过 bypassPermissions / 乱值 / 空 → 回「每步审批」
export function normalizeDefaultMode(v) {
  return v === 'acceptEdits' ? 'acceptEdits' : 'default';
}

// 生效档位唯一算法：自动放行开着 → bypassPermissions；否则对话记录档位（只认两种）
// → 设置页默认档位（同样只认两种）→ default。LLM 任务每轮读档位、Agent 轮组装参数、
// 界面下拉显示值都走这里。
export function effectivePermMode({ bypassOn = false, convMode = '', defaultMode = 'default' } = {}) {
  if (bypassOn) return 'bypassPermissions';
  const conv = normalizeConvMode(convMode);
  if (conv) return conv;
  return normalizeDefaultMode(defaultMode);
}

// ---- 文案（全部经 textContent 上屏，不拼 HTML）----

export const BYPASS_CONFIRM_TITLE = '开启「自动放行」？';

// 确认框说明，按引擎逐字固定。agentId 入参留给以后 bridge 批次区分（Claude Code 与
// Codex 现为同一段）；Agent 版刻意不提「本机」「内网」「例外」——那一句以后才来。
export function bypassConfirmLines({ engine, agentId } = {}) {
  if (engine === 'agent') {
    void agentId;
    return [
      '开启后，Agent 可以不经确认直接在你电脑上执行命令，网页操作也不再询问。',
      '这个模式下 Agent 的操作不会再来问你，付款、登录、删除也拦不住。',
      '建议只在可信环境、只对当前对话开启。',
    ];
  }
  return [
    '开启后，AI 可以不经确认直接操作网页、下载和写文件，不再询问。',
    '付款、登录、删除类操作仍然会问你。',
    '在本机或内网的网页上，AI 的点击也不再询问。',
    '建议只在可信环境、只对当前对话开启。',
  ];
}

// 开启成功的提示，按引擎写后果，并写明只对当前对话有效
export function bypassEnabledToast({ engine, agentId } = {}) {
  if (engine === 'agent') {
    void agentId;
    return '已开启自动放行：只对当前对话有效。Agent 的操作不再来问你，付款、登录、删除也拦不住。';
  }
  return '已开启自动放行：只对当前对话有效。付款、登录、删除类操作仍然会问你。';
}

// 切回后的提示：modeLabel 是回到的档位名（每步审批 / 自动接受编辑）；
// 停了正在跑的一轮时带「正在运行的本轮已停止」
export function bypassOffToast(modeLabel, stopped = false) {
  return stopped
    ? `已切回「${modeLabel}」，正在运行的本轮已停止`
    : `已切回「${modeLabel}」`;
}

// 对话顶部的常驻标记（按钮文字）。开头与工具步骤行的「自动放行已开启」备注一致
export const BYPASS_BANNER_TEXT = '自动放行已开启 · 点这里切回';

// session 存储写不进去时的提示
export const BYPASS_ERROR_TOAST = '没能开启自动放行，请重试';
