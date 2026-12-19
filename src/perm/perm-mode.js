// 自动放行（bypassPermissions）的档位归一与全部文案：不碰 DOM、不碰 chrome.*，
// Node 单测直接 import（scripts/test-perm-mode-unit.mjs 逐字钉住）。
// 第六轮起的约定：
// - 自动放行不再写进对话记录，也不再出现在设置页默认档位里；「开着」只记在
//   chrome.storage.session 的 omBypass:<对话 id>，浏览器重启即清，不跨重启。
// - 对话记录里的 permissionMode 只认 default / acceptEdits；旧记录里的 bypassPermissions
//   与其他乱值一样按「不存在」处理。
// - 生效档位全仓库只有一个算法（effectivePermMode），别处不要再写一遍公式。

export const BYPASS_PREFIX = 'omBypass:';

// session 存储键：omBypass:<对话 id>，值是用户确认过的引擎大类（'agent' | 'llm'）；关掉即删键。
// 确认框的文字和后果按大类写，确认只对「这个对话 + 这个大类」有效：对话换了大类，同一份
// 确认不跟过去（值也不是布尔 true——旧值、别的垃圾一律当没开）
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

// 引擎大类：agent | llm（LLM 的问答和任务同属一个大类）。确认框文案和放行范围都按大类算
export function engineKind(engine) { return engine === 'agent' ? 'agent' : 'llm'; }

// session 键的值：只认两个大类；true、旧值、别的垃圾一律当没开
export function normalizeBypassEngine(v) { return v === 'agent' || v === 'llm' ? v : ''; }

// 生效档位唯一算法：自动放行只在「用户确认过的那个大类」上生效——对话换了引擎大类，
// 同一份确认不跟过去（bypassEngine 与 engine 对不上按没开算）；然后对话记录档位（只认两种）
// → 设置页默认档位（同样只认两种）→ default。LLM 任务每轮读档位、Agent 轮组装参数、
// 界面下拉显示值都走这里。
export function effectivePermMode({ bypassEngine = '', engine = 'llm', convMode = '', defaultMode = 'default' } = {}) {
  const bypass = normalizeBypassEngine(bypassEngine);
  if (bypass && bypass === engineKind(engine)) return 'bypassPermissions';
  const conv = normalizeConvMode(convMode);
  if (conv) return conv;
  return normalizeDefaultMode(defaultMode);
}

// ---- 文案（全部经 textContent 上屏，不拼 HTML）----

export const BYPASS_CONFIRM_TITLE = '开启「自动放行」？';

// 确认框说明，按引擎逐字固定。Claude Code 与 Codex 分开：Claude Code 的桥侧挂了内网红线钩子
// （本机 / 内网地址照问），确认框要交代这个例外；Codex 没有钩子，不写那一句（写了就是假话）。
export function bypassConfirmLines({ engine, agentId } = {}) {
  if (engine === 'agent') {
    if (agentId === 'claude-code') {
      return [
        '开启后，Agent 可以不经确认直接在你电脑上执行命令，网页操作也不再询问。',
        '这个模式下 Agent 的操作不会再来问你，付款、登录、删除也拦不住。',
        '读写本机和内网地址时例外，那一步仍然会问你。',
        '建议只在可信环境、只对当前对话开启。',
      ];
    }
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

// 切回时删 session 键失败：界面与存储一致仍显示开着，但要让用户知道这一下没生效
export const BYPASS_OFF_ERROR_TOAST = '没能关掉自动放行，请重试';
