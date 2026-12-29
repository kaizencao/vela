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
// 有五点是接线时定的，不是判定规则的一部分：
//   · 页面信号拿不到（注入超时、不可注入的页面）不等于「页面上没有密码框」：只按网址判，
//     并且本来会自动执行的改成问一次；
//   · 网站规则读不出来：有副作用的操作照常问一次，只读工具照常执行，不让存储故障打断这一轮；
//   · 闸门自己出错（结论不成形）：按「问」收口——每个工具都问，只读工具也问。宁可多问，不猜；
//   · 点击目标带着的链接地址和工具作用的那个网页同源的，不查「地址是本机 / 内网」那一类（sameOrigin）：
//     用户正开着这个网站，同源链接没有跨到新的服务上去。判定规则自己不知道页面地址；联网读取、
//     打开标签页没有所在网页可比，一律查。
//   · 本机 / 内网的网站不吃网站规则「总是允许」（PS-4）：judge 用完整网址过 isPrivateAddress 算出
//     sitePrivate 交给 decide（「总是允许」当没设规则算），并把它带在 ask 结论上给审批卡用——
//     这类网站的卡上不画「在本网站总是允许」。判定必须用完整网址：siteKey 去掉了协议和端口，
//     http://wiki/ 归一后只剩裸名 wiki，拿 site 判会漏掉裸名内网；裸名不点名的（site === ''）
//     界面上也没有网站行，谈不上总是允许。「禁止」照常生效，档位开关和「本对话不再询问」不在本轮范围。
//
// 批量点击采集执行中途的复查也在这里：recipeBaseline 把闸门审批时读到的页面事实收成基线，
// recheckRecipe 判点某一个目标之前要不要停（两个都是纯函数；读页面在 src/llm/browser-tools.js）。
// 闸门没带到基线时开跑前现读的那一版只用来比页面级（pageOnlyBaseline）

import { decide, siteKey } from './decide.js';
import { detectRedLine, pageTypeName, riskyWord, sensitivePage, targetLooksDismissible } from './redline.js';
import { isPrivateAddress } from './private-address.js';
import { GATE_FAILED } from '../llm/tool-loop.js';
import { NAV_REDLINE_MESSAGE, TYPE_TEXT_MESSAGES } from '../llm/nav-contracts.js';

// ---------- 工具分类 ----------
// tier  read 只读 / write 有副作用
// site  按哪个网站算：page = 工具作用的那个网页；url = 参数里的地址。不写 = 不按网站算（文件、下载）
// red   查哪几类红线：click = 敏感页面上点击 + 点击目标的文字 + 它带着的链接地址（同页的、开新标签页的、
//       下载的、外层是链接的都算；和工具作用的那个网页同源的链接不算）；recipe = 同 click，目标换成配方
//       会点到的每一个；open = 地址是本机 / 内网（不看同源）；shot = 截图外发的页面敏感
//       （网址关键词 + 页面信号）与页面地址本机 / 内网——整屏截图没有「点击目标」，危险词不适用。
//       不写 = 没有红线
// forceConfirm 数据扩围的强制确认（r37 截图外发）：不管档位、站点规则还是「本对话不再询问」，
//       每次都要用户明确批准；判定在 decide 里排在一切自动放行之前（grade 3 语义）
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
  // r42 type_text：按所在页面算、cue 判定用点击类（页面敏感 + 目标文字）；敏感输入框在 judge
  // 里前置硬拒绝（在红线之前——探针带回 sensitiveHit 就直接 block，零回显）
  type_text: { tier: 'write', site: 'page', red: 'click' },
  // r42 manual_step_required：模型的「这步我做不了，交还用户」声明——只读、不碰页面
  manual_step_required: { tier: 'read' },
  // r37 截图外发：不是 read 也不是普通 write——强制确认类（forceConfirm），
  // 每张都要用户在确认卡上批准；档位 / 网站规则「总是允许」/「本对话不再询问」都不放行。
  // red 'shot' 查页面敏感（网址关键词 + 页面信号）与页面地址本机 / 内网，命中不出卡直接拒绝
  capture_viewport: { tier: 'write', site: 'page', red: 'shot', forceConfirm: true },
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

// 截图外发撞红线的直接拒绝（r37）：不出确认卡，理由按规格钉死这句，不带堆栈
export const SHOT_BLOCK_NOTE = '已按红线规则拦截，未弹确认卡';
export const SHOT_REJECT_MESSAGE = '当前页包含敏感内容，不允许整屏外发。';

/**
 * 两个地址是不是同源：协议、主机名、端口都一样。纯函数。
 * 各用 new URL() 解析后比 protocol / hostname / port（解析时就归一了：主机名小写、默认端口为空），对 http / https
 * 与比 origin 等价。不直接比 origin：file: 地址的 origin 在 Chrome 里是 file://主机名、在 Node 里是 'null'，
 * 比 origin 会让同一条规则在浏览器和单测里结论不同
 * 任何一个解析不了都算不同源——调用方照旧查红线，宁可多问
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function sameOrigin(a, b) {
  try {
    const x = new URL(String(a || ''));
    const y = new URL(String(b || ''));
    return x.protocol === y.protocol && x.hostname === y.hostname && x.port === y.port;
  } catch {
    return false;
  }
}

// 通用多段公共后缀（r42 主域算法）：只信显式表，表外一律回退两段。全部是各区域注册体系的通用
// 条目，没有站点相关条目（算法数据，非站点定制）。表外的罕见区域体系归一过粗=漏阻断（危险侧），
// 如实披露（R9）——不做「误阻断面=零」的绝对承诺，不同注册主体的边界由测试样例验证
const MULTI_SUFFIX = new Set([
  // uk
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'net.uk', 'ltd.uk', 'plc.uk', 'sch.uk',
  // jp
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp', 'ed.jp', 'gr.jp', 'ad.jp', 'lg.jp',
  // cn
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn', 'mil.cn',
  // kr
  'co.kr', 'com.kr', 'or.kr', 'ne.kr', 're.kr', 'go.kr', 'edu.kr', 'mil.kr',
  // in
  'co.in', 'net.in', 'org.in', 'firm.in', 'gen.in', 'ind.in', 'ac.in', 'edu.in', 'res.in', 'gov.in', 'mil.in',
  // au
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'id.au', 'asn.au',
  // nz
  'co.nz', 'net.nz', 'org.nz', 'govt.nz', 'ac.nz', 'school.nz', 'geek.nz', 'gen.nz', 'maori.nz',
  // br
  'com.br', 'net.br', 'org.br', 'gov.br', 'edu.br',
  // 区域通用体系：com/net/org/edu/gov × 各区域
  ...['mx', 'ar', 'tr', 'sa', 'za', 'ke', 'ng', 'eg', 'sg', 'my', 'ph', 'vn', 'th', 'hk', 'tw', 'ua', 'pl', 'pt', 'gr', 'il', 'id']
    .flatMap((cc) => ['com', 'net', 'org', 'edu', 'gov'].map((s) => `${s}.${cc}`)),
  // 常见补充（逐条枚举）
  'co.il', 'idv.hk', 'com.sg', 'com.my', 'com.ph',
  'co.th', 'or.th', 'in.th', 'ac.th', 'co.id', 'or.id', 'web.id', 'sch.id', 'go.id', 'mil.id',
  'com.tr', 'com.ar', 'com.ua', 'com.pl', 'com.pt', 'com.gr', 'com.vn', 'com.mx',
  'net.vn', 'edu.vn', 'org.vn', 'gov.vn',
]);

/**
 * 主域归一（r42 F1 导航契约）：只比 hostname 的主域，协议与端口变化不算跨主域。
 * 算法=去 www.、去末尾点、小写；IPv4 / IPv6 原样比较不经分段；两段以内原样返回（含
 * localhost / 单标签 / example.com 这类直接二级）；两段以上查显式多段公共后缀表——命中取
 * 末三段（a.example.co.uk → example.co.uk），表外一律回退两段（a.example.com → example.com）
 * @param {string} hostname 主机名（不带协议与端口；解析过的新 URL 直接取 hostname）
 * @returns {string} 归一后的主域；输入为空返回空串
 */
export function mainDomain(hostname) {
  let h = String(hostname || '').toLowerCase().replace(/\.+$/, '');
  if (h.startsWith('www.')) h = h.slice(4);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':')) return h; // IPv4 / IPv6 原样比较，不经分段
  const parts = h.split('.').filter(Boolean);
  if (parts.length <= 2) return h;                    // 含 localhost / 单标签 / 直接二级（example.com 类）
  const last2 = parts.slice(-2).join('.');
  return MULTI_SUFFIX.has(last2) ? parts.slice(-3).join('.') : last2;  // 表外一律回退两段
}

/**
 * open_tab 的 target 语义（r42 F1）：省略 / undefined → 'current'（默认在本标签页导航，当前页面
 * 会被替换）。'new' = 前台新标签页。非法枚举值不进这里——tool-loop 的 validateArgs（schema enum）
 * 在 gate 之前就拒绝了，避免把错误参数默认成具有替换当前页面副作用的行为
 * @param {object} args
 * @returns {'current' | 'new' | *}
 */
export function openTabTargetOf(args) {
  const a = args && typeof args === 'object' ? args : {};
  return a.target === undefined || a.target === null ? 'current' : a.target;
}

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
 *     target   要点击的目标与文字线索；undefined = 这个工具不点页面。目标带着的链接地址在它的 link 里
 *     partial  true = 信号不全（有框架读不了）：找红线照用，不据此自动执行
 * @returns {GateVerdict}
 *   { action:'run', reason, note, baseline? }        直接执行，note 写进步骤行
 *   { action:'ask', target, baseline? }              普通审批卡；target 是已经读到的点击目标，卡片直接复用
 *   { action:'redline', redLine, card, target, baseline? } 红线卡；card = { title, site, reason, url }，url 只在
 *                                                联网读取 / 打开标签页时有（卡片「目标」一行显示的地址）；
 *                                                点击 / 配方落到第三类时「目标」一栏由审批详情带上那个地址
 *   { action:'block', reason, note, message }    不执行；message 是给模型的工具结果
 *   baseline 只批量点击采集有（闸门读到了页面时）：审批时读到的那一版页面事实收成的基线，工具循环
 *   经 decision 交给工具，执行中途的复查拿它当对照
 *   四种结论都带 site：这次操作落在的网站（siteKey 归一后的值）。不按网站算的工具（写文件、下载、
 *   list_tabs）、或者网址认不出网站的，没有这个字段——界面用它画步骤行上的「撤销」「解除禁止」
 *   ask 结论在本机 / 内网的网站上另带 sitePrivate: true（完整网址过 isPrivateAddress 判的）——
 *   审批卡据此不画「在本网站总是允许」
 */
export function judge(o) {
  const input = o && typeof o === 'object' ? o : {};
  const tool = input.tool && typeof input.tool === 'object' ? input.tool : { name: String(input.tool || '') };
  const name = String(tool.name || '');
  const args = input.args && typeof input.args === 'object' ? input.args : {};
  // classify 是纯名查表契约（签名不动）；force-nav 在 judge 内派生：open_tab 要在本标签页导航
  // （target='current'，省略也是 current）时——当前页面会被替换，语义对照截图 forceConfirm
  // （独立字段独立文案，互不串扰；TOOL_POLICY 表 open_tab 条目的 tier/site/red 字段不动）。
  // 'new' 不派生：新开标签页不替换任何页面，走既有 write 档
  let policy = classify(name);
  if (name === 'open_tab' && openTabTargetOf(args) === 'current') policy = { ...policy, forceNav: true };
  const page = input.page && typeof input.page === 'object' ? input.page : {};
  const target = page.target && typeof page.target === 'object' ? page.target : null;
  const clickTool = policy.red === 'click' || policy.red === 'recipe';

  // 截图外发（r37）：没有可截的目标（活动标签不可读 / 已关、独立聊天页没有前台网页）时不弹确认卡，
  // 直接给模型一句可读错误——卡弹了也没法执行
  if (policy.forceConfirm === true && page.noTarget === true) {
    return { action: 'block', reason: 'no-target', note: '没有可截图的目标页面', message: '当前页不可用：请切到目标页面后重试' };
  }

  // r42 type_text：探针判出敏感输入框（isSensitiveInput 全规则命中，或 inputType 是
  // password / email / tel 这类）——前置硬拒绝（在红线之前）：审批卡都不出、内容零回显。
  // 分类在 facts 侧做好（sensitiveHit 一个布尔），这里只认结论不给原因细节
  if (page.sensitiveHit === true) {
    return { action: 'block', reason: 'type-sensitive', note: '已按敏感输入规则拦截，未弹确认卡', message: TYPE_TEXT_MESSAGES.sensitive };
  }

  // 1. 作用在哪个网站：按参数里的地址，或者按工具作用的那个网页。地址要带协议头，siteKey 才认得出
  const url = policy.site === 'url' ? String(args.url || '') : policy.site === 'page' ? String(page.url || '') : '';
  const site = siteKey(url);
  // 这个网站是不是本机 / 内网：必须用完整网址判——siteKey 归一后没有协议和端口，http://wiki/
  // 剩下的裸名 wiki 不是私有网段写法，按 site 判会漏掉裸名内网。是私密地址的，「总是允许」不生效（decide），
  // 审批卡上也不画「在本网站总是允许」（sitePrivate 带在 ask 结论上）
  const sitePrivate = url ? isPrivateAddress(url) : false;

  // 2. 红线。点击类工具的次序固定：先第 1、2 类（页面、目标的文字），再查目标带着的链接地址（第 3 类）
  // 页面信号拿不到：只按网址判（网址上的关键词还算数），下面再决定要不要自动执行
  const hasSignals = page.ok === true && !!page.signals && typeof page.signals === 'object';
  // 信号不全（有框架读不了）：找红线照用，但不据此自动执行
  const full = hasSignals && page.partial !== true;
  const signals = (clickTool || policy.red === 'shot') && hasSignals ? page.signals : undefined;
  let redLine = null;
  let cue = ''; // 卡片标题里引用的那句页面原话
  let word = ''; // 命中的危险词（长文字从它出现的位置截取）
  let address = ''; // 第三类红线里那个本机 / 内网地址
  let hitPart = null; // 配方里命中红线的那个目标（首个 / 第几项 / 「下一页」）：红线卡「目标」一栏点出它
  if (policy.red === 'click') {
    // type_text 的线索是待输入文本：不吃关浮层豁免（表单提交类，裁决红线）
    const hit = clickRedLine(url, signals, target ? [target] : [], { noDismiss: name === 'type_text' });
    if (hit) ({ redLine, cue, word } = hit);
    // 点击目标带着的链接地址过第三类：同页的、开新标签页的、下载的、外层是链接的都算，不看 on_same_tab
    // 模式——拦下就地读取与真跳转都是去访问那个地址。和工具作用的这个网页同源的链接不算（linkRedLine）
    if (!redLine) {
      const byLink = linkRedLine(target, url);
      if (byLink) {
        redLine = byLink;
        address = linkOf(target);
        cue = cuesOf(target)[0] || '';
      }
    }
  } else if (policy.red === 'recipe') {
    // 配方里没有要点击的东西（只读字段）就没有点击红线。有点击就把每个目标的文字和链接地址都查一遍
    const recipe = args.recipe && typeof args.recipe === 'object' ? args.recipe : {};
    const clicks = !!String(recipe.click || '').trim();
    const paging = !!String(recipe.next?.click || '').trim();
    if (clicks || paging) {
      const list = target?.kind === 'recipe' ? target : {};
      const others = Array.isArray(list.others) ? list.others : [];
      // 会点到的目标，按执行的先后：首个、第 2 项起、最后「下一页」
      const parts = [
        ...(clicks ? [{ part: 'first', index: 1, t: list.first }] : []),
        ...others.map((t, i) => ({ part: 'item', index: i + 2, t })),
        ...(paging ? [{ part: 'next', index: 0, t: list.next }] : []),
      ];
      // 第 1、2 类和链接地址各查各的：链接地址不被前面的命中短路——开跑后第一页上和基线一样的目标不再
      // 查目标级，这里跳过去的链接地址就等于从头到尾没人查过。卡上显示的原因还是第 1、2 类优先
      const hit = clickRedLine(url, signals, parts.map((p) => p.t));
      const byLink = parts.find((p) => linkRedLine(p.t, url)) || null;
      // 卡上显示的原因：第 1、2 类优先，都没有命中才轮到链接地址（第 3 类）
      if (hit) ({ redLine, cue, word } = hit);
      else if (byLink) {
        redLine = detectRedLine({ kind: 'open', url: linkOf(byLink.t) });
        cue = cuesOf(byLink.t)[0] || '';
      }
      // 「目标」一栏点出哪一个。有不同源的本机 / 内网链接时点出带链接的那一个：这个地址只在这里给用户看，
      // 而开跑后第一页上和基线一样的目标不再复查——不在卡上点出来，它就等于没人查过。文字上的危险词
      //（第 2 类）标题里引着，页面敏感（第 1 类）的原因说的是整个页面，换了「目标」也不会看不到。
      // 没有这样的链接：点出文字命中的那个目标（第 2 类）
      hitPart = byLink || (hit && hit.target && parts.find((p) => p.t === hit.target)) || null;
      if (hitPart && hitPart === byLink) address = linkOf(byLink.t);
    }
  } else if (policy.red === 'open') {
    const hit = detectRedLine({ kind: 'open', url });
    if (hit) {
      redLine = hit;
      address = url;
    }
  } else if (policy.red === 'shot') {
    // 截图外发的红线：页面敏感（网址关键词 + 页面信号——密码框 / 验证码 / 卡号）优先，
    // 再查页面地址是不是本机 / 内网。整屏截图没有「点击目标」，危险词那类不适用。
    // 信号拿不到时只按网址判：decide 的强制确认路径本来就要问，不会因此自动执行
    const hit = shotRedLine(url, signals);
    if (hit) {
      redLine = hit;
      if (hit.kind === 3) address = url;
    }
  }

  // 3. 判定。网站规则读不出来时按「没设规则、没勾过、默认档位」判：有副作用的操作问到人为止。
  // 不按网站算的工具（写文件、下载）不看网站规则——传进来也不算
  const rulesOk = input.rulesOk !== false;
  let verdict = decide({
    tier: policy.tier,
    site,
    sitePrivate,
    siteState: rulesOk && site ? input.siteState : 'none',
    mode: rulesOk ? input.mode : 'default',
    conversationAllowed: rulesOk && input.conversationAllowed === true,
    fileEdit: policy.fileEdit === true,
    redLine,
    forceConfirm: policy.forceConfirm === true,
    forceNav: policy.forceNav === true,
  });
  // 点击类工具的页面信号拿不到（或不全）时，上面只按网址判了——网址干净不等于页面上没有密码框。
  // 结论是直接执行的一律改成问一次（block、redline 不变）
  if (clickTool && !full && verdict.action === 'run') verdict = { action: 'ask' };

  // 4. 翻成工具循环认得的结论
  const passed = page.target === undefined ? undefined : target;
  // 探针绑定贯穿（r42 type_text）：facts 带回的 bind 形状是 { tabId, docId, elemToken, gen, desc }——
  // 带 docId 的才算探针绑定（截图的 bind 是 { tabId, gen }，另一种形状，两条线各走各的）。
  // ask / redline / run 三种结论统一携带，bypass / 站点允许 / 对话允许等自动放行路径执行端可复核；
  // 绑定不可缺省——facts 带不出来时没有 target 字段，工具执行端自己兜底拒绝
  const probe = probeBindOf(page);
  // type_text：结论 target 统一是探针绑定（TRD §3.6「三路径统一携带绑定」）。page.target 槽位对
  // type_text 装的是待输入文本（第 2 类红线的判定线索），不是点击目标，不进结论
  const carried = name === 'type_text' && probe ? probe : passed;
  // 闸门读到了页面才有基线；没读到让工具开跑前自己现读一次（那一版只用来比页面级，见 pageOnlyBaseline）
  const withBase = (v) => (policy.red === 'recipe' && page.ok === true ? { ...v, baseline: recipeBaseline(page) } : v);
  if (verdict.action === 'run') {
    return withBase({
      action: 'run',
      reason: verdict.reason,
      note: NOTE_TEXT[verdict.reason] || '',
      ...(site ? { site } : {}),
      // 探针绑定贯穿；type_text 的结论 target 统一换绑（page.target 槽位装的是待输入文本线索）
      ...((probe && !passed) || (name === 'type_text' && probe) ? { target: probe } : {}),
      // 探针失败分类透传（r42 type_text）：refStale / probeFailed——执行端据此给对应固定文案
      ...(page.probeError ? { probeError: String(page.probeError) } : {}),
    });
  }
  if (verdict.action === 'block') {
    // 导航目标撞红线（r42 force-nav）：不出导航确认卡、执行端直接拒绝——独立文案，与截图
    // redline-hard 同构（审批不能覆盖硬拒绝）、独立 reason 互不串扰
    if (verdict.reason === 'redline-nav') {
      return { action: 'block', reason: 'redline-nav', note: NAV_REDLINE_MESSAGE, message: NAV_REDLINE_MESSAGE, ...(site ? { site } : {}) };
    }
    // 截图外发撞上红线（r37）：不出确认卡、执行端直接拒绝——审批不能覆盖硬拒绝
    if (verdict.reason === 'redline-hard') {
      return { action: 'block', reason: 'redline-hard', note: SHOT_BLOCK_NOTE, message: SHOT_REJECT_MESSAGE, ...(site ? { site } : {}) };
    }
    // 其余 block 只会因网站规则（decide 的第一个判断），一定带网站
    return { action: 'block', reason: 'site-blocked', note: BLOCK_NOTE, message: BLOCK_MESSAGE, ...(site ? { site } : {}) };
  }
  if (verdict.action === 'redline') {
    return withBase({
      action: 'redline',
      reason: 'redline',
      ...(site ? { site } : {}),
      redLine: verdict.redLine,
      card: cardText({ tool, args, policy, redLine: verdict.redLine, site, url, address, signals, cue, word }),
      // 配方里命中在第 2 项起（或是「下一页」）时把那一个点出来：审批卡原来的预览只列首个目标和翻页控件。
      // carried 对非 type_text 就是 passed（同一结论形状不动）；type_text 是探针绑定
      target: hitPart && carried ? { ...carried, hit: { part: hitPart.part, index: hitPart.index, address } } : carried,
      // 探针绑定贯穿（r42 type_text）：红线结论同样带上（点击目标与探针绑定不会同现——type_text 没有点击目标）
      ...(probe && !passed ? { target: probe } : {}),
    });
  }
  // ask 结论带上 sitePrivate（只在这一种结论上带）：审批卡据此不画「在本网站总是允许」。
  // run 结论不带——站点规则自动允许本来就不会在私密网站上发生；block、redline 的卡上也没有这个按钮
  const askV = withBase({
    action: 'ask',
    target: carried,
    ...(site ? { site } : {}),
    ...(sitePrivate ? { sitePrivate: true } : {}),
    // 探针失败分类透传（r42 type_text）：refStale / probeFailed——执行端据此给对应固定文案
    ...(page.probeError ? { probeError: String(page.probeError) } : {}),
  });
  // 探针绑定贯穿（r42 type_text）：ask 结论同样带上（没有点击目标时才占 target——type_text 没有点击目标）
  if (probe && !passed) askV.target = probe;
  // 截图外发（r37）：结论带 forceConfirm（确认卡据此画成「截图外发确认」、不记「本对话不再询问」、
  // 不画网站相关按钮），并把闸门读页时绑定的页面代次（bind）带给执行端——执行前 / 外发前照它复核
  if (policy.forceConfirm === true) {
    askV.forceConfirm = true;
    if (page.bind && typeof page.bind === 'object' && page.bind.tabId != null) askV.bind = page.bind;
  }
  // r42 force-nav：导航确认卡（chat-ui 据此画「导航确认」，不复用截图 forceConfirm 变量）。
  // requestedUrl 用 facts 带回的规范化目标地址（卡面 host 与实际导航同一份；facts 没带回时按参数
  // 原文兜底），bind=出卡时记录的 tab/窗口/宿主快照（执行前复核用，可缺省——解析失败时绑定缺省，
  // 执行端复核再拒）
  if (policy.forceNav === true) {
    askV.forceNav = true;
    askV.navConfirm = true;
    askV.requestedUrl = String(page.requestedUrl || args.url || '');
    const b = page.bind && typeof page.bind === 'object' && page.bind.tabId != null ? page.bind : null;
    if (b) askV.bind = b;
  }
  return askV;
}

// 探针绑定（r42 type_text）：facts 带回的 bind 形状是 { tabId, docId, elemToken, gen, desc }——
// 带 docId 的才算探针绑定；截图的 bind 是 { tabId, gen }（另一种形状），两条线各走各的
function probeBindOf(page) {
  const b = page.bind && typeof page.bind === 'object' ? page.bind : null;
  return b && b.tabId != null && b.docId != null ? b : null;
}

// 截图外发的红线（r37）：先判页面敏感（kind 1，网址关键词 + 页面信号），再判页面地址本机 / 内网
//（kind 3）。detectRedLine 的 click 分支两样都查（targetText 为空，危险词不会命中）
function shotRedLine(url, signals) {
  return detectRedLine({ kind: 'click', url, signals, targetText: '' }) || detectRedLine({ kind: 'open', url });
}

// S2 关浮层豁免（r42 B 项）的共用判定：信号认出的密码框页面（by='password'）+ 目标线索里
// 有「关浮层」形状的（× / 关闭 / 暂不 / 跳过，redline.js targetLooksDismissible）→ 不整页
// 一刀切，降为逐条线索查——危险语义（第 2 类）与本机 / 内网地址（第 3 类）照旧拦。
// 目标是输入类元素（tag 是 input/textarea）一律不豁免：裁决口径「目标非凭证元素」，
// 点密码 / 验证码 / 卡号输入框这类目标不降级。
// 只认信号认出的密码页面：验证码 / 付款页与网址命中的照旧一刀切；凭证输入框的硬拒绝
// 零回显在 sensitive-input.js / injected.js 一层，不在这里
function dismissExempt(sig, targets) {
  if (!sig || sig.by !== 'password') return false;
  return targets.some((t) => {
    if (!t || typeof t !== 'object') return false;
    const tag = typeof t.tag === 'string' ? t.tag.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea') return false;
    return cuesOf(t).some((c) => targetLooksDismissible(c));
  });
}

// 点击红线：先判页面（敏感页面上点什么都算），再把每个目标的每条文字线索单独过一遍——
// 线索不拼接：危险词只看开头 120 个字符，拼在一起会把后面的线索挤出去。
// 返回 { redLine, cue, word, target }，没有红线返回 null；页面命中时 target 是 null。
// 密码框页面上点「关浮层」形状的目标不算页面命中（dismissExempt，S2 豁免）。
// opts.noDismiss：整条通路不吃豁免——type_text 的判定线索是待输入文本（表单提交类），
// 输入的内容长得像「关闭」不等于在点关浮层按钮，裁决口径「不得扩大到表单提交」
function clickRedLine(url, signals, targets, opts = {}) {
  const page = detectRedLine({ kind: 'click', url, signals, targetText: '' });
  if (page && !opts.noDismiss && !dismissExempt(sensitivePage({ url, signals }), targets)) {
    const first = targets.find((t) => cuesOf(t).length);
    return { redLine: page, cue: first ? cuesOf(first)[0] : '', word: '', target: null };
  }
  for (const t of targets) {
    // noDismiss 时按凭证元素算（targetTag=input 永不豁免）；点击目标带真实标签名，输入类的照旧不豁免
    const tag = opts.noDismiss ? 'input' : (t && t.tag);
    for (const text of cuesOf(t)) {
      const hit = detectRedLine({ kind: 'click', url, signals, targetText: text, targetTag: tag });
      if (hit) return { redLine: hit, cue: text, word: riskyWord(text) || '', target: t };
    }
  }
  return null;
}

// 一个目标的文字线索（injected.pageFacts 带回的 cues），目标读不到时是空数组
function cuesOf(t) {
  return t && typeof t === 'object' && Array.isArray(t.cues) ? t.cues.filter((c) => typeof c === 'string' && c) : [];
}

// 一个目标带着的链接地址（injected.pageFacts 的 target.link.href），没有是空串
const linkOf = (t) => (t && typeof t === 'object' && t.link && typeof t.link === 'object' && typeof t.link.href === 'string' ? t.link.href : '');

// 点击目标带着的链接地址是不是第 3 类红线（地址是本机 / 内网）：和工具作用的那个网页（pageUrl）同源的
// 链接不算——用户正开着这个网站，同源链接没有跨到新的服务上去，连 href="#" 都解析成本机地址，弹卡只会
// 让人习惯性地点「允许一次」。不同源的本机 / 内网地址照旧查；pageUrl 为空、解析不了都算不同源。
// 只对点击目标带着的链接地址生效：联网读取、打开标签页走 policy.red === 'open'，不经这里
const linkRedLine = (t, pageUrl) => {
  const link = linkOf(t);
  if (!link || sameOrigin(link, pageUrl)) return null;
  return detectRedLine({ kind: 'open', url: link });
};

// 红线卡上的三段文字：标题（引用页面原话）、「网站」一行、原因一行
function cardText({ tool, args, policy, redLine, site, url, address, signals, cue, word }) {
  const fallback = typeof tool.approvalText === 'function' ? String(tool.approvalText(args) || tool.name) : String(tool.name || '');
  const recipe = policy.red === 'recipe';
  // r42 type_text（§3.9 展示面脱敏）：判定 cue 是待输入文本原文，展示 cue 换分类名——
  // 标题不引原文、不回显命中词，第 1 类直接用工具自己的审批标题
  const typeTool = String(tool.name || '') === 'type_text';
  const quote = (s) => `「${s}」`;
  let title = fallback;
  let siteLine = site ? `网站 ${site}` : '';
  if (redLine.kind === 1) {
    const typeName = pageTypeName((sensitivePage({ url, signals }) || {}).type);
    if (typeName) siteLine = siteLine ? `${siteLine} · ${typeName}` : `网站 ${typeName}`;
    if (cue && !typeTool) title = recipe ? `批量点击采集，会点到${quote(head(cue))}` : `点击${quote(head(cue))}`;
  } else if (redLine.kind === 2) {
    title = typeTool ? '输入内容命中敏感词规则'
      : recipe ? `批量点击采集，会点到${quote(around(cue, word))}` : `点击${quote(around(cue, word))}`;
  } else if (redLine.kind === 3) {
    // 点击（含配方）落到这一类时标题说的是那次点击，没有文字线索就用原来的标题；地址的主机名写在
    // 「网站」一行。「目标」一栏里的地址由审批详情带上（tool.approvalDetail 读 decision.target）
    if (policy.red !== 'open' && cue && !typeTool) title = recipe ? `批量点击采集，会点到${quote(head(cue))}` : `点击${quote(head(cue))}`;
    const host = hostOf(address);
    if (host) siteLine = `网站 ${host}`;
  }
  // 原因这句里已经说了「建议你自己操作」（敏感页面的那几句）就不再接后半句，不重复
  const tail = redLine.reason.includes('建议你自己操作') ? '' : REDLINE_TAIL;
  return { title, site: siteLine, reason: `${redLine.reason}${tail}`, url: policy.red === 'open' ? address : '' };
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

// ---------- 批量点击采集执行中途的复查 ----------
// 审批只看到了批准那一刻的页面；循环要点几十上百次，页面中途会变（点着点着弹出登录框、翻到第二页后
// 列表里冒出「立即支付」）。所以每次点击之前现读一次，与审批时用户看到的那一版对照。
// 判定不另写规则：还是 redline.js 的 detectRedLine（审批时用的同一套）

/**
 * 把闸门审批时读到的页面事实收成基线：当时是不是敏感页面、第一页上限内每个点击目标的文字和地址。
 * 纯函数。工具循环把结论经 decision 交给工具，执行中途的复查拿它当对照
 * @param {{ ok?: boolean, url?: string, signals?: object | null, target?: object | null }} page 闸门读到的事实
 * @returns {{ sensitive: boolean, items: Array<object | null>, next: object | null }}
 *   items 与第一页的列表项按下标一一对应（第 i 项的点击目标就是 items[i]）；那一项没有点击目标、
 *   或者读不到的，是 null
 */
export function recipeBaseline(page) {
  const p = page && typeof page === 'object' ? page : {};
  const d = p.target && p.target.kind === 'recipe' && !p.target.error ? p.target : {};
  const keep = (t) => (t && typeof t === 'object' ? { cues: cuesOf(t), link: linkOf(t), linkKind: linkKindOf(t) } : null);
  const others = (Array.isArray(d.others) ? d.others : []).map(keep);
  const hasSignals = p.ok === true && !!p.signals && typeof p.signals === 'object';
  return {
    sensitive: !!detectRedLine({ kind: 'click', url: String(p.url || ''), signals: hasSignals ? p.signals : undefined, targetText: '' }),
    // 一个点击目标都没读到（列表是空的、目标读不出来）就是空数组
    items: d.first == null && !others.length ? [] : [keep(d.first), ...others],
    next: keep(d.next),
  };
}

const linkKindOf = (t) => (t && typeof t === 'object' && t.link && typeof t.link === 'object' ? String(t.link.kind || '') : '');

/**
 * 闸门没带到审批时的基线（没接闸门、闸门出错、审批时页面没读到）用的那一版：开跑前现读的页面事实，
 * 只用来比页面级。第一页的每个目标和「下一页」控件在基线里都是「没有」——这一版用户没有看过，
 * 不算「批准时已经看到了它」，复查照样查目标级。纯函数；形状与 recipeBaseline 相同
 * @param {Parameters<typeof recipeBaseline>[0]} page 开跑前现读的页面事实
 * @returns {{ sensitive: boolean, items: [], next: null }}
 */
export function pageOnlyBaseline(page) {
  return { ...recipeBaseline(page), items: [], next: null };
}

// 基线里的那个目标与现在读到的是不是同一个：文字线索、链接地址、链接点了会怎样都一样
function sameTarget(known, t) {
  return JSON.stringify(known.cues) === JSON.stringify(cuesOf(t)) && known.link === linkOf(t) && known.linkKind === linkKindOf(t);
}

/**
 * 点配方里的某一个目标之前判一次要不要停（纯函数）。停的条件只有三条：
 *   页面级  现在是敏感页面（第 1 类）而基线里不是（密码框页面上点「关浮层」形状的目标
 *           不算——S2 豁免，与审批时同一条）；
 *   目标级  这一个目标的文字像危险操作（第 2 类）；
 *   目标级  这一个目标的链接地址是本机 / 内网（第 3 类）——和现在这个网页（now.url）同源的链接不算，
 *           与审批时同一条规则；now.url 读不到时照旧查。
 * 第一页上基线里有的目标（文字、地址和基线里一样）不再查目标级：用户批准时已经看到了它，
 * 对红线点过「允许一次」的，开跑不能立刻又停。「在本机 / 内网的页面上点击」不是红线。
 * 基线只能是审批时的那一版（recipeBaseline）——闸门没带到时用 pageOnlyBaseline，第一页的目标照样查。
 * 页面读不到（注入超时、不可注入的页面）时只按网址判第 1 类，查不出红线就继续。
 * @param {{
 *   page: number,                  // 现在是第几页（从 1 起）
 *   part: 'item' | 'next',         // 要点的是列表项里的目标，还是「下一页」控件
 *   index: number,                 // part 为 item 时是列表项的下标（从 0 起）
 *   now: { ok?: boolean, url?: string, signals?: object | null, target?: object | null }, // 刚读到的页面事实
 *   base: { sensitive: boolean, items: Array<object | null>, next: object | null },     // 审批时的基线
 * }} o
 * @returns {{ kind: number, reason: string } | null} 要停时是 detectRedLine 的原句；不停返回 null
 */
export function recheckRecipe({ page, part, index, now, base } = {}) {
  const cur = now && typeof now === 'object' ? now : {};
  const b = base && typeof base === 'object' ? base : { sensitive: false, items: [], next: null };
  // 1. 页面级（密码框页面上点「关浮层」形状的目标不算命中，与审批时同一条 S2 豁免）
  const hasSignals = cur.ok === true && !!cur.signals && typeof cur.signals === 'object';
  const pageHit = detectRedLine({ kind: 'click', url: String(cur.url || ''), signals: hasSignals ? cur.signals : undefined, targetText: '' });
  if (pageHit && !b.sensitive) {
    const sig = hasSignals ? sensitivePage({ url: String(cur.url || ''), signals: cur.signals }) : null;
    if (!dismissExempt(sig, [cur.target])) return pageHit;
  }
  // 2. 目标级。目标读不到就没有可点的，不算（点击那一步自己会报找不到）
  const t = cur.target;
  if (!cur.ok || !t || t.kind !== 'element' || t.ok !== true) return null;
  const known = part === 'next' ? b.next : page === 1 && Array.isArray(b.items) ? b.items[index] : null;
  if (known && sameTarget(known, t)) return null;
  for (const text of cuesOf(t)) {
    const hit = detectRedLine({ kind: 'click', url: '', signals: null, targetText: text });
    if (hit) return hit;
  }
  return linkRedLine(t, String(cur.url || ''));
}

/**
 * 执行中途复查的一步：读一次页面（read 由工具提供），再按 recheckRecipe 判。
 * 读的代码自己抛错按停处理——不吞掉错误接着点，reason 里写明是复查出的错
 * @param {() => Promise<object>} read 读页面事实，返回 { ok, url, signals, target }
 * @param {Parameters<typeof recheckRecipe>[0]} o
 * @returns {Promise<{ kind: number, reason: string, error?: true } | null>}
 */
export async function recheckStep(read, o) {
  let now = null;
  try { now = await read(); } catch (e) {
    return { kind: 0, error: true, reason: `执行前复查页面时出错（${(e && e.message) || String(e)}），没有继续点击` };
  }
  return recheckRecipe({ ...o, now });
}

/**
 * 用户在红线卡上看到并「允许一次」的那个链接地址（纯函数）。点击类工具弹红线卡时「目标」一栏
 * 写着会点到的那个目标和它带着的链接地址；click_element 的新标签页兜底据此放行——新标签页落到的
 * 正是这个地址，才照常读正文（和同页链接允许后读进结果一致）。跟着跳转落过去的别的地址、页面脚本
 * 自己 window.open 开的，没有给用户看过，不读。能走到工具这一步，红线卡一定是点了「允许一次」
 * @param {object | null | undefined} decision 闸门交给工具的结论
 * @returns {string} 地址；不是红线卡的结论、或者目标不带链接地址，返回空串
 */
export function allowedLocalAddress(decision) {
  const d = decision && typeof decision === 'object' ? decision : null;
  if (!d || d.action !== 'redline') return '';
  const t = d.target && typeof d.target === 'object' ? d.target : {};
  const hit = t.hit && typeof t.hit === 'object' ? t.hit : {};
  return typeof hit.address === 'string' ? hit.address : linkOf(t);
}

/**
 * 造一个交给 runToolLoop 的 gate 回调。读事实的几个函数都由界面侧注入，任何一步出错都不抛：
 * 工具自带的 facts 抛错、读不出对象，只当「页面读不到」，照常出结论。最外层还是出错（判定
 * 代码自己抛了）时按「问」收口——返回 GATE_FAILED，每个工具都问，只读工具也问，宁可多问。
 * 闸门出错不能打断这一轮，也不能悄悄放行
 * @param {{
 *   getMode: () => string,                 // 本轮的权限档位（一轮读一次）
 *   isAllowed: (toolName: string) => boolean, // 这个对话里勾过「本对话不再询问此类操作」的工具
 *   getSiteState: (url: string) => Promise<string>,
 *   touchSiteRule?: (url: string) => Promise,
 *   userSite?: string,                     // 用户亲手发起的这一轮所在的网站（siteKey 归一过；没有传空）
 * }} o
 *   userSite：用户从某个网页上亲手发起的任务（划词提问、总结此页、页面追问），这一轮里只读工具可以读
 *   那个网页本身——哪怕它的网站被禁止了：人自己就在这个页面上，替他读一眼他正看着的内容不算越权。
 *   只对「读」类工具、只对正好是这个网站、只对「禁止」这一条规则生效；有副作用的操作照常受规则约束，
 *   别的禁止网站也不放行
 */
export function createPermGate({ getMode, isAllowed, getSiteState, touchSiteRule, userSite } = {}) {
  return async ({ tool, args, target, nav } = {}) => {
    try {
      const name = String(tool?.name || '');
      const a = args && typeof args === 'object' ? args : {};
      let page = {};
      // r42：调用级 target 贯穿（§3.8 同一 target 对象走 resolveTarget→guard→facts→judge→run）——
      // 工具 facts 要用就取第二参的 { target }；nav = 任务级导航守卫（快照代次与 ref 身份映射
      // 的权威账本，type_text 的探针分类要查它）；不带这些参数的旧工具 / 旧测试不受影响
      try { page = (await tool?.facts?.(a, { target, nav })) || {}; } catch { page = {}; }
      if (!page || typeof page !== 'object') page = {};
      const policy = classify(name);
      const url = policy.site === 'url' ? String(a.url || '') : String(page.url || '');
      // 网站规则只有按网站算的工具才去读；读不出来记下来，judge 据此收口
      let siteState = 'none';
      let rulesOk = true;
      if (siteKey(url)) {
        try { siteState = await getSiteState(url); } catch { rulesOk = false; }
      }
      // 用户亲手发起的这一轮：只读工具读被禁止的那个网页本身，按「没设规则」判
      if (siteState === 'block' && policy.tier === 'read' && userSite && siteKey(url) === siteKey(userSite)) {
        siteState = 'none';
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
      // 判定代码自己出错：不返回「没有结论」（那样只读工具会直接执行）。按「问」收口
      return GATE_FAILED;
    }
  };
}
