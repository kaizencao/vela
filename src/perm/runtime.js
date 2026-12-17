// 权限闸门（LLM 任务引擎）。src/perm/ 里判定规则的调用方：
// 工具循环（src/llm/tool-loop.js）每要执行一个工具，先经这里判一次该怎么处理。
//
// 这里不写判定规则，只做三件事：
//   1. 把这次调用的事实收齐——权限档位、工具的类别（只读 / 有副作用、按哪个网站算、查哪几类红线）、
//      页面信号、点击目标的文字；
//   2. 交给纯函数判定：redline.js 找红线，decide.js 定怎么处理；
//   3. 翻成工具循环认得的四种结论：run 直接执行 / ask 普通审批卡 / redline 红线卡 / block 不执行。
//
// judge 是纯函数（scripts/test-perm-runtime-unit.mjs）；createPermGate 把它包成交给 runToolLoop 的
// gate 回调，负责读页面事实（工具自带的 facts(args)）和网站规则。
//
// 有两点是接线时定的，不是判定规则的一部分：
//   · 页面信号拿不到（注入超时、不可注入的页面）不等于「页面上没有密码框」：只按网址判，
//     并且本来会自动执行的改成问一次；
//   · 网站规则读不出来：有副作用的操作照常问一次，只读工具照常执行，不让存储故障打断这一轮

import { decide, siteKey } from './decide.js';
import { detectRedLine, pageTypeName, riskyWord, sensitivePage } from './redline.js';

// ---------- 工具分类 ----------
// tier  read 只读 / write 有副作用
// site  按哪个网站算：page = 工具作用的那个网页；url = 参数里的地址。不写 = 不按网站算（文件、下载）
// red   查哪几类红线：click = 敏感页面上点击 + 点击目标的文字（+ 默认 fetch 模式下同页链接的地址）；
//       recipe = 同 click，目标换成配方会点到的每一个；open = 地址是本机 / 内网。不写 = 没有红线
// fileEdit  写文件 / 改文件（「自动接受编辑」只放行这一类）
// 注意：联网读取、打开标签页不是只读工具——它们会把请求发出去、把页面打开
const TOOL_POLICY = Object.freeze({
  get_current_page: { tier: 'read', site: 'page' },
  get_selection: { tier: 'read', site: 'page' },
  read_tab: { tier: 'read', site: 'page' },
  snapshot_interactive: { tier: 'read', site: 'page' },
  wait_for: { tier: 'read', site: 'page' },
  list_tabs: { tier: 'read' },
  list_files: { tier: 'read' },
  search_files: { tier: 'read' },
  read_file: { tier: 'read' },
  load_skill: { tier: 'read' },

  click_element: { tier: 'write', site: 'page', red: 'click' },
  extract_click_collect: { tier: 'write', site: 'page', red: 'recipe' },
  open_tab: { tier: 'write', site: 'url', red: 'open' },
  fetch_url: { tier: 'write', site: 'url', red: 'open' },
  download_file: { tier: 'write' }, // 下载的是模型生成的文本，没有地址可判
  write_file: { tier: 'write', fileEdit: true },
  edit_file: { tier: 'write', fileEdit: true },
});

/**
 * 按工具名取类别。认不出的工具按最保守的算：有副作用、不按网站算、没有红线（结果是问一次）。
 * @param {string} name
 * @returns {{ tier: 'read' | 'write', site?: 'page' | 'url', red?: 'click' | 'recipe' | 'open', fileEdit?: boolean }}
 */
export function classify(name) {
  return TOOL_POLICY[name] || { tier: 'write' };
}

// 自动执行时步骤行上的说明（decide 的 reason → 中文）。只读工具不写说明
export const NOTE_TEXT = Object.freeze({
  'bypass-mode': '自动放行已开启',
  'accept-edits': '已自动接受编辑',
  'conversation-allowed': '本对话已允许',
  'site-allowed': '已按网站规则自动允许',
  'read-only': '',
});

export const BLOCK_NOTE = '已按网站规则跳过';
export const BLOCK_MESSAGE = '用户禁止在这个网站使用 Vela，请换用其他方式或直接告诉用户。';

// 红线卡原因行的后半句：红线每次都问，勾了「本对话不再询问」也不放过
const REDLINE_TAIL = '付款、删除、登录这类操作每次都会问你，建议你自己操作。';
const TITLE_CHARS = 40; // 标题里引用的页面原话最多这么长

/**
 * 判一次工具调用该怎么处理（纯函数，不碰浏览器）。
 * @param {{
 *   tool: string | { name: string, approvalText?: Function },
 *   args?: object,
 *   mode?: string,                 // 权限档位，缺省当 default
 *   conversationAllowed?: boolean, // 用户在这个对话里勾过「本对话不再询问此类操作」
 *   siteState?: string,            // 工具作用的网站的规则
 *   rulesOk?: boolean,             // false = 网站规则读不出来
 *   page?: { ok?: boolean, url?: string, signals?: object | null, target?: object | null, partial?: boolean },
 * }} o
 *   page 是工具的 facts(args) 带回的页面事实（src/llm/browser-tools.js）：
 *     ok       页面读到了没有；读不到时只有网址可信
 *     url      工具作用的网页地址
 *     signals  页面信号；null = 没要到
 *     target   要点击的目标与文字线索；undefined = 这个工具不点页面
 *     partial  true = 信号不全（有框架读不了）：找红线照用，不据此自动执行
 * @returns {GateVerdict}
 *   { action:'run', reason, note }               直接执行，note 写进步骤行
 *   { action:'ask', target }                     普通审批卡；target 是已经读到的点击目标，卡片直接复用
 *   { action:'redline', redLine, card, target }  红线卡；card = { title, site, reason, url }，url 只在
 *                                                联网读取 / 打开标签页时有（卡片「目标」一行显示的地址）
 *   { action:'block', reason, note, message }    不执行；message 是给模型的工具结果
 */
export function judge(o) {
  const input = o && typeof o === 'object' ? o : {};
  const tool = input.tool && typeof input.tool === 'object' ? input.tool : { name: String(input.tool || '') };
  const name = String(tool.name || '');
  const policy = classify(name);
  const args = input.args && typeof input.args === 'object' ? input.args : {};
  const page = input.page && typeof input.page === 'object' ? input.page : {};
  const target = page.target && typeof page.target === 'object' ? page.target : null;
  const clickTool = policy.red === 'click' || policy.red === 'recipe';

  // 1. 作用在哪个网站：按参数里的地址，或者按工具作用的那个网页。地址要带协议头，siteKey 才认得出
  const url = policy.site === 'url' ? String(args.url || '') : policy.site === 'page' ? String(page.url || '') : '';
  const site = siteKey(url);

  // 2. 红线
  // 页面信号拿不到：只按网址判（网址上的关键词还算数），下面再决定要不要自动执行
  const hasSignals = page.ok === true && !!page.signals && typeof page.signals === 'object';
  // 信号不全（有框架读不了）：找红线照用，但不据此自动执行
  const full = hasSignals && page.partial !== true;
  const signals = clickTool && hasSignals ? page.signals : undefined;
  let redLine = null;
  let cue = ''; // 卡片标题里引用的那句页面原话
  let word = ''; // 命中的危险词（长文字从它出现的位置截取）
  let address = ''; // 第三类红线里那个本机 / 内网地址
  if (policy.red === 'click') {
    const hit = clickRedLine(url, signals, target ? [target] : []);
    if (hit) ({ redLine, cue, word } = hit);
    // 默认的 fetch 模式会把同页链接拦下、就地读取目标：读之前这个链接的地址也要过闸门。
    // navigate 是真跳转（跳到哪判不了），新标签页链接不在这里读，都不查
    if (!redLine && target?.sameTabLink && args.on_same_tab !== 'navigate') {
      const link = detectRedLine({ kind: 'open', url: target.sameTabLink });
      if (link) {
        redLine = link;
        address = target.sameTabLink;
        cue = cuesOf(target)[0] || '';
      }
    }
  } else if (policy.red === 'recipe') {
    // 配方里没有要点击的东西（只读字段）就没有点击红线。有点击就把每个目标的文字都查一遍
    const recipe = args.recipe && typeof args.recipe === 'object' ? args.recipe : {};
    const clicks = !!String(recipe.click || '').trim();
    const paging = !!String(recipe.next?.click || '').trim();
    if (clicks || paging) {
      const list = target?.kind === 'recipe' ? target : {};
      const others = Array.isArray(list.others) ? list.others : [];
      const hit = clickRedLine(url, signals, [...(clicks ? [list.first, ...others] : []), list.next].filter(Boolean));
      if (hit) ({ redLine, cue, word } = hit);
    }
  } else if (policy.red === 'open') {
    const hit = detectRedLine({ kind: 'open', url });
    if (hit) {
      redLine = hit;
      address = url;
    }
  }

  // 3. 判定。网站规则读不出来时按「没设规则、没勾过、默认档位」判：有副作用的操作问到人为止。
  // 不按网站算的工具（写文件、下载）不看网站规则——传进来也不算
  const rulesOk = input.rulesOk !== false;
  let verdict = decide({
    tier: policy.tier,
    site,
    siteState: rulesOk && site ? input.siteState : 'none',
    mode: rulesOk ? input.mode : 'default',
    conversationAllowed: rulesOk && input.conversationAllowed === true,
    fileEdit: policy.fileEdit === true,
    redLine,
  });
  // 点击类工具的页面信号拿不到（或不全）时，上面只按网址判了——网址干净不等于页面上没有密码框。
  // 结论是直接执行的一律改成问一次（block、redline 不变）
  if (clickTool && !full && verdict.action === 'run') verdict = { action: 'ask' };

  // 4. 翻成工具循环认得的结论
  const passed = page.target === undefined ? undefined : target;
  if (verdict.action === 'run') {
    return { action: 'run', reason: verdict.reason, note: NOTE_TEXT[verdict.reason] || '' };
  }
  if (verdict.action === 'block') {
    return { action: 'block', reason: 'site-blocked', note: BLOCK_NOTE, message: BLOCK_MESSAGE };
  }
  if (verdict.action === 'redline') {
    return {
      action: 'redline',
      reason: 'redline',
      redLine: verdict.redLine,
      card: cardText({ tool, args, policy, redLine: verdict.redLine, site, url, address, signals, cue, word }),
      target: passed,
    };
  }
  return { action: 'ask', target: passed };
}

// 点击红线：先判页面（敏感页面上点什么都算），再把每个目标的每条文字线索单独过一遍——
// 线索不拼接：危险词只看开头 120 个字符，拼在一起会把后面的线索挤出去。
// 返回 { redLine, cue, word }，没有红线返回 null
function clickRedLine(url, signals, targets) {
  const page = detectRedLine({ kind: 'click', url, signals, targetText: '' });
  if (page) {
    const first = targets.find((t) => cuesOf(t).length);
    return { redLine: page, cue: first ? cuesOf(first)[0] : '', word: '' };
  }
  for (const t of targets) {
    for (const text of cuesOf(t)) {
      const hit = detectRedLine({ kind: 'click', url, signals, targetText: text });
      if (hit) return { redLine: hit, cue: text, word: riskyWord(text) || '' };
    }
  }
  return null;
}

// 一个目标的文字线索（injected.pageFacts 带回的 cues），目标读不到时是空数组
function cuesOf(t) {
  return t && typeof t === 'object' && Array.isArray(t.cues) ? t.cues.filter((c) => typeof c === 'string' && c) : [];
}

// 红线卡上的三段文字：标题（引用页面原话）、「网站」一行、原因一行
function cardText({ tool, args, policy, redLine, site, url, address, signals, cue, word }) {
  const fallback = typeof tool.approvalText === 'function' ? String(tool.approvalText(args) || tool.name) : String(tool.name || '');
  const recipe = policy.red === 'recipe';
  const quote = (s) => `「${s}」`;
  let title = fallback;
  let siteLine = site ? `网站 ${site}` : '';
  if (redLine.kind === 1) {
    const typeName = pageTypeName((sensitivePage({ url, signals }) || {}).type);
    if (typeName) siteLine = siteLine ? `${siteLine} · ${typeName}` : `网站 ${typeName}`;
    if (cue) title = recipe ? `批量点击采集，会点到${quote(head(cue))}` : `点击${quote(head(cue))}`;
  } else if (redLine.kind === 2) {
    title = recipe ? `批量点击采集，会点到${quote(around(cue, word))}` : `点击${quote(around(cue, word))}`;
  } else if (redLine.kind === 3) {
    // 点同页链接落到这一类时标题说的是那次点击；地址写在「网站」一行
    if (policy.red === 'click' && cue) title = `点击${quote(head(cue))}`;
    const host = hostOf(address);
    if (host) siteLine = `网站 ${host}`;
  }
  return { title, site: siteLine, reason: `${redLine.reason}${REDLINE_TAIL}`, url: policy.red === 'open' ? address : '' };
}

const head = (s) => (s.length > TITLE_CHARS ? `${s.slice(0, TITLE_CHARS)}…` : s);

// 长文字从危险词出现的位置截取：按钮文字之外的线索（列表项的整段文字）里，词常常在后面
function around(s, word) {
  if (s.length <= TITLE_CHARS) return s;
  const start = Math.max(0, s.indexOf(word) - 16);
  return `${start > 0 ? '…' : ''}${s.slice(start, start + TITLE_CHARS)}${start + TITLE_CHARS < s.length ? '…' : ''}`;
}

// 地址的主机名（带端口），卡片「网站」一行用；解析不了退回 siteKey
function hostOf(input) {
  try { return new URL(String(input)).host; } catch { return siteKey(input); }
}

/**
 * 造一个交给 runToolLoop 的 gate 回调。读事实的几个函数都由界面侧注入，任何一步出错都不抛
 * （返回 null，工具循环按「没有结论」走原来的审批流程）——闸门出错不能打断这一轮。
 * @param {{
 *   getMode: () => string,                 // 本轮的权限档位（一轮读一次）
 *   isAllowed: (toolName: string) => boolean, // 这个对话里勾过「本对话不再询问此类操作」的工具
 *   getSiteState: (url: string) => Promise<string>,
 *   touchSiteRule?: (url: string) => Promise,
 * }} o
 */
export function createPermGate({ getMode, isAllowed, getSiteState, touchSiteRule } = {}) {
  return async ({ tool, args }) => {
    try {
      const name = String(tool?.name || '');
      const a = args && typeof args === 'object' ? args : {};
      let page = {};
      try { page = (await tool?.facts?.(a)) || {}; } catch { page = {}; }
      if (!page || typeof page !== 'object') page = {};
      const policy = classify(name);
      const url = policy.site === 'url' ? String(a.url || '') : String(page.url || '');
      // 网站规则只有按网站算的工具才去读；读不出来记下来，judge 据此收口
      let siteState = 'none';
      let rulesOk = true;
      if (siteKey(url)) {
        try { siteState = await getSiteState(url); } catch { rulesOk = false; }
      }
      let allowed = false;
      try { allowed = isAllowed(name) === true; } catch { /* 当没勾过 */ }
      let mode = 'default';
      try { mode = getMode() || 'default'; } catch { /* 用默认档位 */ }
      const verdict = judge({ tool, args: a, mode, conversationAllowed: allowed, siteState, rulesOk, page });
      // 被网站规则自动放行：记一次「最近使用」。不等它，写不写进去都不影响这次执行
      if (verdict.action === 'run' && verdict.reason === 'site-allowed') {
        try { touchSiteRule?.(url)?.catch?.(() => {}); } catch { /* 存储故障不影响执行 */ }
      }
      return verdict;
    } catch {
      return null;
    }
  };
}
