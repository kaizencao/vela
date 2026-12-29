// 权限判定（纯函数，不碰浏览器）。第三批的审批闸门每次要执行工具前调一次 decide，按返回的动作走：
//   block    网站被用户禁止，不做（工具结果里说明原因）
//   run      直接执行；reason 写明是哪条规则放行的（界面据此写步骤行的说明）
//   redline  红线，必须来问（任何档位都绕不过）
//   ask      默认：弹审批卡
//
// 判定和界面分开：这里只收事实、只出结论，全部可以在 Node 里单测（scripts/test-perm-unit.mjs）。

const MODES = ['default', 'acceptEdits', 'bypassPermissions'];
const SITE_STATES = ['none', 'allow', 'block'];

/**
 * 网址或主机名 → 「网站」。网站是网站规则和权限判定的单位。
 * 取主机名，转小写，去掉末尾的点，去掉开头的 www.；不带端口；不合并子域名（mail.example.com 和
 * example.com 是两个网站），localhost 的不同端口是同一个网站。
 * 不是网页的返回空串：chrome://、about:、file:、扩展自己的页面、空串、解析不了的。
 * @param {string} input 网址或主机名
 * @returns {string}
 */
export function siteKey(input) {
  if (typeof input !== 'string') return '';
  const s = input.trim();
  if (!s) return '';
  let host = '';
  try {
    const u = new URL(s);
    if (u.protocol === 'http:' || u.protocol === 'https:') host = u.hostname;
  } catch {
    // 没写协议头，下面补上再试
  }
  if (!host) {
    // 没写协议的补 http:// 再试：example.com、www.Example.com、example.com:8080、localhost:3000。
    // 「名字:端口」看着像「协议:路径」，所以有协议头模样的要分清：冒号后面是端口数字、名字像主机名
    // （带点、或者是 localhost）才当主机名；其余（chrome://…、mailto:…、tel:10086）不是网页
    const m = /^[a-z][a-z0-9+.-]*:/i.exec(s);
    if (m) {
      const name = m[0].slice(0, -1).toLowerCase();
      const looksLikeHostPort = /^\d*(?:[/?#]|$)/.test(s.slice(m[0].length)) && (name.includes('.') || name === 'localhost');
      if (!looksLikeHostPort) return '';
    }
    try {
      host = new URL(`http://${s}`).hostname;
    } catch {
      return '';
    }
  }
  host = host.toLowerCase().replace(/\.+$/, '');
  return host.startsWith('www.') ? host.slice(4) : host;
}

// 自动放行的条件，从上到下第一个成立的生效。同时成立时报范围最大的那一条：它单独就足以放行，
// 把别的条件撤掉结果也不变——用户想知道「想让它重新问我，得关掉哪一个」，答案就是它。
// 所以档位开关（顶栏的自动放行、自动接受编辑）排在卡片上的勾选（本对话不再询问、本网站总是允许）前面。
const AUTO_RUN = [
  ['bypassPermissions', () => true, 'bypass-mode'],
  ['acceptEdits', (f) => f.fileEdit === true, 'accept-edits'], // 只放行写文件、改文件
  [null, (f) => f.conversationAllowed === true, 'conversation-allowed'],
  [null, (f, mode, siteState) => siteState === 'allow', 'site-allowed'],
];

/**
 * 一次工具调用该怎么处理。
 * @param {{
 *   tier?: 'read' | 'write',
 *   site?: string,
 *   siteState?: 'none' | 'allow' | 'block',
 *   mode?: 'default' | 'acceptEdits' | 'bypassPermissions',
 *   conversationAllowed?: boolean,
 *   fileEdit?: boolean,
 *   redLine?: null | { kind: 1 | 2 | 3, reason: string },
 * }} facts
 *   tier               read 只读 / write 有副作用（缺省当有副作用）
 *   site               工具作用的网站（siteKey 的结果），'' 表示不按网站算（写文件、下载这类）
 *   siteState          该网站的规则：none 未设置 / allow 总是允许 / block 禁止（缺省当未设置）
 *   sitePrivate        该网站是本机 / 内网（接线层用完整网址过 isPrivateAddress 算的；缺省当不是）。
 *                      这类网站不吃「总是允许」——存量规则也当没设规则算；「禁止」照常生效。
 *                      只认这里的事实：decide 拿不到完整网址，也不能拿 site 判（siteKey 去掉了
 *                      协议和端口，http://wiki/ 归一后只剩裸名 wiki，按它判会漏掉裸名内网）
 *   mode               权限档位（缺省当 default，每一步都问）
 *   conversationAllowed 用户在审批卡上勾过「本对话不再询问此类操作」
 *   fileEdit           是写文件 / 改文件（acceptEdits 只放行这一类）
 *   redLine            红线识别的结果（redline.js 的 detectRedLine），没有就传 null
 *   forceConfirm       数据扩围操作的强制确认（r37 截图外发 capture_viewport）：不管档位、
 *                      网站规则「总是允许」还是「本对话不再询问」，都必须用户明确批准这一次——
 *                      判定排在只读放行与一切自动放行之前（报告 §6.1 grade 3 语义）。缺省当 false
 *   forceNav           本 tab 导航的强制确认（r42 force-nav，open_tab target='current'）：语义对照
 *                      forceConfirm——不管档位、网站规则「总是允许」还是「本对话不再询问」，
 *                      都必须用户明确批准这一次（当前页面会被替换）；红线命中不出卡直接拒绝。
 *                      缺省当 false
 * @returns {{ action: 'block' | 'run' | 'redline' | 'ask', reason?: string, redLine?: object }}
 *   reason 是稳定的英文代码，界面负责翻译成文案：
 *     site-blocked        网站被禁止
 *     read-only           只读工具
 *     redline             红线
 *     bypass-mode         自动放行已开启
 *     accept-edits        自动接受编辑
 *     conversation-allowed 本对话已允许
 *     site-allowed        已按网站规则自动允许
 *     redline-hard        截图外发撞上红线：不出卡、执行端直接拒绝（审批不能覆盖硬拒绝）
 *     force-confirm       数据扩围的强制确认
 *     force-nav           本 tab 导航的强制确认（r42）
 *     redline-nav         导航目标撞上红线：不出卡、执行端直接拒绝（独立文案，与 redline-hard 互不串扰）
 *   ask 不带 reason。
 */
export function decide(facts) {
  const f = facts && typeof facts === 'object' ? facts : {};
  const tier = f.tier === 'read' ? 'read' : 'write';
  let siteState = SITE_STATES.includes(f.siteState) ? f.siteState : 'none';
  // 本机 / 内网的网站不吃「总是允许」（PS-4）：用户一句话就跨过了「不得访问本机」的边界，
  // 而且存量规则也可能是在没意识到的地方存下的。这里只动 allow——「禁止」是收紧，照常生效。
  if (f.sitePrivate === true && siteState === 'allow') siteState = 'none';
  const mode = MODES.includes(f.mode) ? f.mode : 'default';

  // 1. 网站被禁止：什么档位都不做
  if (siteState === 'block') return { action: 'block', reason: 'site-blocked' };
  // 1.5 数据扩围的强制确认（r37 截图外发）：排在只读放行与一切自动放行之前——
  //     站点规则的「总是允许」不放行截图，档位 / 「本对话不再询问」也不放行，每张都要用户点头。
  //     红线（敏感页 / 本机内网地址）命中直接拒绝，不出卡（审批不能覆盖硬拒绝）
  if (f.forceConfirm === true) {
    if (f.redLine) return { action: 'block', reason: 'redline-hard', redLine: f.redLine };
    return { action: 'ask', reason: 'force-confirm' };
  }
  // 1.6 本 tab 导航的强制确认（r42 force-nav）：语义对照 1.5——任何档位都出卡，自动放行面收窄；
  //     红线命中不出卡直接拒绝（独立文案，截图 redline-hard 同构、独立 reason 互不串扰）
  if (f.forceNav === true) {
    if (f.redLine) return { action: 'block', reason: 'redline-nav', redLine: f.redLine };
    return { action: 'ask', reason: 'force-nav' };
  }
  // 2. 只读工具：直接做
  if (tier === 'read') return { action: 'run', reason: 'read-only' };
  // 3. 红线：排在「总是允许」前面，所以网站规则和「本对话不再询问」都绕不过它
  if (f.redLine) return { action: 'redline', reason: 'redline', redLine: f.redLine };
  // 4. 自动放行
  const hit = AUTO_RUN.find(([needMode, ok]) => (!needMode || mode === needMode) && ok(f, mode, siteState));
  if (hit) return { action: 'run', reason: hit[2] };
  // 5. 默认：问
  return { action: 'ask' };
}
