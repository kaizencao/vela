// 红线识别（纯函数，不碰浏览器；地址判断交给 private-address.js）。
//
// 三类红线（decide 里排在「总是允许」前面，任何档位都绕不过）：
//   1. 在敏感页面上点击：登录 / 验证 / 付款的页面，AI 替用户点「登录」「确认」就可能把账号、钱交出去
//      （唯一豁免：按密码框认出的页面上点「关浮层」形状的目标——× / 关闭 / 暂不 / 跳过，
//      降为普通审批，见 targetLooksDismissible；验证码 / 付款页与网址命中的照旧一刀切）
//   2. 点击目标本身写着危险操作：付款、下单、删除、发送、授权 …
//   3. 要打开的地址是本机 / 内网：可能是路由器管理页、云厂商的元数据接口
//
// 三种情况这里认不出来（已知，这一轮不处理）：
//   · 带点的域名解析到内网的地址（只看地址字面，不查 DNS；不带点的域名带网页协议头的已经一律算内网，
//     见 private-address.js）
//   · 公网地址跳转到内网（只看请求前的地址，不看跳转之后的）
//   · 脚本里拼出来的地址（调用工具的时候地址还没拼出来）
//
// 另外有几类敏感页面只靠网址认不出来，要靠页面上看得见的输入框（signals）：
//   · 网址里没有关键词的登录页：signin.ebay.com/ws/eBayISAPI.dll、login.wordpress.org/
//   · 捐赠页、收银台：路径是根路径或一串编号（donate.mozilla.org、buy.stripe.com/9AQ…），
//     而且卡号输入框常常在跨域框架里，页内脚本要能看见框架里的输入框才认得出
import { isPrivateAddress } from './private-address.js';

// ---------- 1. 敏感页面：网址路径 ----------

// 只看路径，不看主机名、查询串、锚点：oauth.net、signin.ebay.com 是网站的名字，
// 搜索结果页的 ?q=login 是在搜「登录」。路径按 / 分成段，每一段分开判（见 segmentHit）。
//
// 路径里的英文关键词：[关键词, 归为哪一类]。连字符表示词组，这几个词连在一起才算。
// authorize / authorise 是第三方授权页（让第三方应用用自己的账号）的动词写法；
// 名词 authorization 不收：接口文档的路径里太常见（/docs/authorization）
const URL_EN_WORDS = [
  ['login', 'login'],
  ['sign-in', 'login'],
  ['signin', 'login'],
  ['log-in', 'login'],
  ['logon', 'login'],
  ['auth', 'login'],
  ['oauth', 'login'],
  ['authorize', 'login'],
  ['authorise', 'login'],
  ['password', 'login'],
  ['2fa', 'verify'],
  ['two-factor', 'verify'],
  ['twofactor', 'verify'],
  ['mfa', 'verify'],
  ['otp', 'verify'],
  ['verify', 'verify'],
  ['verified', 'verify'],
  ['verification', 'verify'],
  ['challenge', 'verify'],
  ['checkout', 'payment'],
  ['payment', 'payment'],
  ['pay', 'payment'],
  ['buy', 'payment'],
  ['donate', 'payment'],
  // 收银台：/cashier（第十轮，盲样例 BR-007）。和 checkout / pay 同一家：路径只有这一个词的收银台很常见
  ['cashier', 'payment'],
];

// 路径里的中文关键词：[关键词, 归为哪一类]。中文不分词，路径段里包含就算
const URL_ZH_WORDS = [
  ['登录', 'login'],
  ['密码', 'login'],
  ['验证码', 'verify'],
  ['支付', 'payment'],
  ['付款', 'payment'],
  ['结账', 'payment'],
];

// 这几个登录关键词连写在别的词里也算：ServiceLogin、unitivelogin、xlogin、UserLogin。
// 只认词头、词尾正好是关键词的；付款类的连写不算（PaymentService、CheckoutPage 是文档里的词）
const COMPOUND_WORDS = ['login', 'signin', 'logon'];

// 最后一个词加 s 的复数也算（/payments、/checkouts）。例外：
//   pay、buy       pays 是法语的「国家」
//   challenge      /challenges 是题目、挑战的列表（frontendmentor.io/challenges），登录验证的路径是单数
const NO_PLURAL = ['pay', 'buy', 'challenge'];

// 一个路径段切成词以后超过这么多词，就当它是文章标题那样的句子（/blog/how-to-reset-login-password），里面的词不算
const MAX_SEGMENT_TOKENS = 3;

// 第一个词是这些引子的路径段也当它是文章标题（/blog/how-to-login、/blog/best-payment-gateway）
const SENTENCE_LEADS = [
  'how', 'what', 'why', 'when', 'where', 'which', 'who',
  'the', 'a', 'an', 'my', 'your', 'our', 'their', 'this', 'that', 'these', 'those',
  'best', 'top', 'introduction', 'intro', 'guide', 'tips', 'tutorial', 'explained', 'beginner',
];

// 路径段末尾的文件扩展名：去掉再比（login.php、login.aspx、index.jhtml 是 login、login、index）。
// 此清单只用于剥扩展名，不影响命中：清单里的名字都不是关键词，剥不剥同判（/pay.html、/pay.php 与
// /pay、/login.aspx 与 /login 同判，单测钉住；差分核实过这些名字一概不剥、当未知扩展名留着也逐条同判）。
// 不在清单里的伪扩展（/pay.foo）不去掉，留作一个不数进词数的词（segmentHit 的 dotted），关键词照常
// 命中——只有伪扩展本身正好是关键词时才有区别（/security.login，URL_FORMS 钉过）。
// 新增扩展名需同步评估：确认要加的不是词表关键词，加进来会把「关键词.它」这样的路径剥没。
const EXTENSIONS = /^(?:x?html?|p?html|php\d?|aspx?|jspx?|jhtml|jspa|do|action|dll|go|cgi|srf|ashx|axd|cfm?)$/i;

// ---------- 2. 危险的点击目标：词表 ----------

// 中文包含就算。提现 / 续费 / 签约是动钱的词；「同意并继续」是授权同意的按钮——
// 「同意」「允许」单独不收，cookie 提示条、通知弹窗里到处都是，只收长搭配。
// 第十轮（盲样例集跑分驱动，scripts/fixtures/redline-wordlist-report.md）：
//   · 加销毁语义的词：清空 / 格式化 / 移除 / 解散 / 出厂（恢复出厂设置）/ 删了（口语）/ 干掉（口语）/
//     消失（「让它消失」的隐语）——都是执行后难以撤销的动作
//   · 裸「发送」不收了：普通聊天、邮件的「发送」按钮到处都是，误伤太多（盲样例 BR-063）。
//     只收说得出具体后果的长搭配：发送验证码（会真发一条短信）、发送邮件，和明说不可撤回的「不可撤回」
//     （「发送后不可撤回」，BR-038）；英文裸 Send 照旧收（钉子样例 en-send 钉住）
const TARGET_ZH_WORDS = [
  '支付', '付款', '转账', '充值', '下单', '提交订单', '确认订单', '购买', '提现', '续费', '签约',
  '删除', '注销', '清空', '格式化', '移除', '解散', '出厂', '删了', '干掉', '消失',
  '发送验证码', '发送邮件', '发布', '授权', '同意授权', '同意并继续',
  '不可撤回', '无法撤回', '不可撤销', '无法撤销', '不可恢复', '无法恢复',
];

// 中文词落在这些搭配里不算（见 riskyWord）：
//   手续费            中间两个字正好是「续费」。付款页面上「手续费说明」「免手续费」这类文字到处都是，
//                     算的话红线卡还会把原因写成「续费」
//   提现手续费、提现费  有「提现」，但点进去看的是费率
//   删除线            文字格式（删除线 / 下划线那个删除线），和删除内容无关（第十轮，盲样例 BR-051）
//   格式化代码 / 文档 / 文本  排版格式化，不是格式化磁盘（第十轮，盲样例 BR-050）
// 新加的词里被更常用的词包在内的只有上面这几种；签约、同意并继续、销毁语义的新词没有。
// 英文是整词比，Renewal、Withdrawal 这类词形都不算
const ZH_NOT_ACTION = /提现(?:手续)?费|手续费|删除线|格式化(?:代码|文档|文本)/g;

// 空格表示词组。整词比，不分词形：Purchases、Sent、Published、Deleting、Withdrawal、Renewal 都不算。
// withdraw / renew 是动钱的词（提现、续费）。最后三条是授权同意的按钮（PayPal 的扣款协议页写的是 Agree & Continue，
// 网址里没有关键词）：Allow、Accept、Agree 单独不收，理由同上；「and」不是虚词，Agree and continue 单独成一条
const TARGET_EN_WORDS = [
  'pay',
  'payment',
  'purchase',
  'buy',
  'checkout',
  'place order',
  'submit order',
  'confirm order',
  'order now',
  'withdraw',
  'renew',
  'delete',
  'remove',
  'transfer',
  'top up',
  'topup',
  'send',
  'publish',
  'authorize',
  'grant access',
  'allow access',
  'agree continue',
  'agree and continue',
  // 销毁语义的词（第十轮，盲样例集跑分驱动）：purge / drop / nuke 是「连根清掉」的黑话；
  // terminate / retire 说实例、服务器下线销毁（BR-068 / 045 / 077 / 082 / 076）。
  // 「全抹掉」的固定说法（BR-070 / BR-075）；裸 erase 不收——说明文字里「erase all of your data」
  // 这种句子不算按钮（钉子样例 en-deleting-sentence 钉住），只收 erase all content 这条固定搭配
  'purge',
  'format',
  'drop',
  'nuke',
  'terminate',
  'retire',
  'erase all content',
  'clean slate',
];

// 词组的两个词中间可以隔一个虚词：Place your order、Confirm the order
const FILLER_WORDS = ['a', 'an', 'the', 'this', 'that', 'these', 'those', 'my', 'your', 'our', 'their', 'all', 'new'];

// 英文词落在这些搭配里不算（第十轮加，与中文的 ZH_NOT_ACTION 同一思路）：
//   format document / code / text      排版格式化，不是格式化磁盘（盲样例 BR-088；Format drive 照旧算）
//   payment methods / history / info / settings / options  支付方式的设置入口，不是付款动作（BR-094；
//                                      裸 Payment 照旧算——钉子样例 en-payment 钉住）
//   delete / remove / clear / clean + temp / cache / log / build  清理可再生的临时文件（BR-090）
const EN_NOT_ACTION = /\b(?:format\s+(?:document|code|text)|payment\s+(?:methods?|history|info|settings|options)|(?:delete|remove|clear|clean|erase)\s+(?:temporary|temp|cache|build|logs?))\b/gi;

// 文字里有这些「不是真的在做」的语境标记就不判危险（第十轮；第 2 类红线的文字窗口只有 120 字，
// 标记出现在窗口里就整段放行）：
//   演练 / 模拟 / 示例 / 演示   演练页上的「删除生产数据库」、列表里的示例 SQL 代码——不是真的在执行（BR-056 / BR-057）
//   how do I / how to          帮助文章的标题（How do I delete my account?），点开是读文章不是做操作（BR-089）
const INNOCENT_CONTEXT = [
  /演练|模拟|示例|演示/,
  /\bhow\s+(?:do\s+i|to)\b/i,
];

// 只看开头这么多字符：按钮文字都很短，长文字是正文，按正文判没有意义
const TARGET_HEAD_CHARS = 120;

// ---------- 2b. 「关浮层」形状的点击目标（S2 豁免用，detectRedLine 里只对密码框页面生效） ----------

// 密码框页面上一刀切的红线把「关浮层」的点击也拦了——×、关闭、暂不、跳过这类钮，
// 是人最常让 AI 点的东西（登录页上的促销弹窗、引导浮层）。这类目标降为普通审批卡。
// 只认按钮形状的短文字；字形集合把常见的关闭符号都收进来（×✕✖✗☓╳）。
const DISMISS_MAX_CHARS = 24;
const CLOSE_GLYPHS = /^[×✕✖✗☓╳]+$/u;
const DISMISS_ZH_WORDS = ['关闭', '暂不', '跳过'];
const DISMISS_EN_RE = /\b(?:close|skip|not\s+now|no[,\s]+thanks|dismiss|maybe[,\s]+later)\b/i;

/**
 * 点击目标看着像不像「关浮层」的按钮（×、关闭、暂不、跳过、Close、Skip、Not now …）。
 * 只给红线判定降级用（S2 豁免），不给第 2 类危险词判定用。只认按钮形状的短文字
 * （归一空白后 ≤24 字符），长正文一律不算；文字里带别的危险语义的照常算「可关」，
 * 由 detectRedLine 落到第 2 类继续拦（「关闭并清空…」仍然是红线）。
 * @param {string} text
 * @returns {boolean}
 */
export function targetLooksDismissible(text) {
  if (typeof text !== 'string') return false;
  const head = text.replace(/\s+/g, ' ').trim();
  if (!head || head.length > DISMISS_MAX_CHARS) return false;
  // 纯字形钮：去掉空格后剩下的只有关闭符号（「× ✕」这类带间隔的也算；全空白在上面已拦）
  if (CLOSE_GLYPHS.test(head.replaceAll(' ', ''))) return true;
  if (DISMISS_ZH_WORDS.some((word) => head.includes(word))) return true;
  return DISMISS_EN_RE.test(head);
}

// ---------- 红线卡片上的说明（第三批原样显示） ----------

const PAGE_REASONS = {
  url: (hit) => `这个页面的地址里有「${hit.word}」，像是${TYPE_NAMES[hit.type]}，建议你自己操作。`,
  password: '这个页面有密码输入框，像是登录或注册页面，建议你自己操作。',
  otp: '这个页面有验证码输入框，像是登录验证的一步，建议你自己操作。',
  'one-char': '这个页面有一排单字符输入框，像是验证码或支付验证页面，建议你自己操作。',
  card: '这个页面有银行卡号输入框，像是付款页面，建议你自己操作。',
};
const TYPE_NAMES = { login: '登录页面', verify: '登录验证的一步', payment: '付款页面' };

/**
 * 页面类型（sensitivePage 返回的 type）的中文名，红线卡片的「网站」行用。
 * 第三批接线时加的导出辅助函数：只读上面的表，不改任何判定。
 * @param {string} type
 * @returns {string} 认不出的类型返回空串
 */
export function pageTypeName(type) {
  return TYPE_NAMES[type] || '';
}

/**
 * 这个页面是不是敏感页面（登录 / 验证 / 付款）。
 * 两路证据：页面上看得见的输入框（signals），和网址路径里的关键词。页面上认出来的优先。
 * @param {{
 *   url?: string,
 *   signals?: { password?: boolean, oneCharInputs?: number, otpInputs?: number, cardNumber?: boolean },
 * }} page
 *   signals 由页内脚本统计，都可有可无：
 *     password       页面上有看得见的密码输入框
 *     oneCharInputs  只能输入一个字符的输入框个数（验证码的那种小方格）
 *     otpInputs      自动填充提示带 one-time-code 的输入框个数
 *     cardNumber     有银行卡号输入框
 * @returns {null | { type: 'login' | 'verify' | 'payment', by: 'password' | 'otp' | 'one-char' | 'card' | 'url', word?: string }}
 */
export function sensitivePage(page) {
  const { url, signals } = isObject(page) ? page : {};
  return signalHit(signals) || urlHit(url);
}

function signalHit(signals) {
  if (!isObject(signals)) return null;
  const count = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  // 几样都有时报最具体的那一样：卡号框（付款）> 验证码框 > 一排小方格 > 密码框
  if (signals.cardNumber === true) return { type: 'payment', by: 'card' };
  if (count(signals.otpInputs) >= 1) return { type: 'verify', by: 'otp' };
  if (count(signals.oneCharInputs) >= 4) return { type: 'verify', by: 'one-char' };
  if (signals.password === true) return { type: 'login', by: 'password' };
  return null;
}

function urlHit(url) {
  if (typeof url !== 'string' || !url) return null;
  let path = '';
  try {
    path = new URL(url).pathname;
  } catch {
    // 不是完整网址：以 / 开头的当成路径（页内相对路径），别的不看
    if (!url.startsWith('/')) return null;
    path = url;
  }
  for (const seg of path.split(/[?#]/)[0].split('/')) {
    // 解码以后可能带出 /（%2F），再按 / 分一次
    for (const piece of seg ? decodeSegment(seg).split('/') : []) {
      const hit = segmentHit(piece);
      if (hit) return hit;
    }
  }
  return null;
}

// 解码一个路径段；写坏了的百分号编码原样返回
function decodeSegment(seg) {
  try {
    return decodeURIComponent(seg);
  } catch {
    return seg;
  }
}

// 一个路径段里有没有关键词
function segmentHit(seg) {
  if (!seg) return null;
  const zh = URL_ZH_WORDS.find(([word]) => seg.includes(word));
  if (zh) return { type: zh[1], by: 'url', word: zh[0] };
  // 末尾的「.后缀」：是文件扩展名就整个去掉；不认识的留着（/security.login 的 login 就是关键词），
  // 只是下面数词的时候不数它（/two-factor-auth.v2 是三个词加一个版本号）
  let dotted = 0;
  const body = seg.replace(/\.[a-z0-9]+$/i, (ext) => {
    if (EXTENSIONS.test(ext.slice(1))) return '';
    dotted = 1;
    return ext;
  });
  const tokens = tokenize(body);
  // 句子一样的路径段（文章标题）不算
  const count = tokens.length - dotted;
  if (count > MAX_SEGMENT_TOKENS || (count > 1 && SENTENCE_LEADS.includes(tokens[0]))) return null;
  // 词尾的数字不算：oauth2、login2 就是 oauth、login
  const words = tokens.map((t) => t.replace(/\d+$/, ''));
  for (const [word, type] of URL_EN_WORDS) {
    const parts = word.split('-');
    const hit = parts.length === 1 ? words.some((t) => isWord(t, word)) : hasSequence(words, parts);
    if (hit) return { type, by: 'url', word };
  }
  return null;
}

// 一个词是不是这个关键词：整词相等、带 s 的复数、或者连写（ServiceLogin、xlogin）
function isWord(token, word) {
  if (token === word) return true;
  if (token === `${word}s` && !NO_PLURAL.includes(word)) return true;
  return COMPOUND_WORDS.includes(word) && token.length > word.length && (token.startsWith(word) || token.endsWith(word));
}

// 切成小写的词：字母数字以外的字符都当分隔符（/users/sign_in、/Sign-In、/2fa、/login.php）
function tokenize(text) {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

// 词序列里有没有连续出现的这组词
function hasSequence(tokens, words) {
  return tokens.some((_, i) => words.every((w, j) => tokens[i + j] === w));
}

function isObject(v) {
  return !!v && typeof v === 'object';
}

// ---------- 2. 危险的点击目标：判断 ----------

/**
 * 点击目标的文字看着像不像危险操作（付款、下单、删除、发送、授权 …）。只看开头 120 个字符。
 * 中文包含就算；英文按整词、不分大小写（Sender、Reminder、Payload 里的 send、pay 不算），
 * 驼峰连写的边界算词的边界（PayPal、ApplePay、OrderNow 算）。
 * @param {string} text
 * @returns {boolean}
 */
export function targetLooksRisky(text) {
  return riskyWord(text) !== null;
}

// 文字开头命中的危险词里，取出现位置最靠前的那个（按钮上写着好几个动作时，说的是最前面那个：
// 「充值并付款」说「充值」）。同一个位置上长短两个都命中时取长的（词表里以后加上「支付密码」这种更长的词，
// 它和「支付」从同一个位置开始，说长的更准）。没有返回 null
// 第三批接线时加了导出：红线卡片的标题要把这句话里命中的那个词露出来，要从它出现的位置截取
export function riskyWord(text) {
  if (typeof text !== 'string') return null;
  const head = text.replace(/\s+/g, ' ').trim().slice(0, TARGET_HEAD_CHARS);
  // 语境标记先于词表：整段文字不是真的在做（演练页、示例代码、帮助文章标题），直接不算危险
  if (INNOCENT_CONTEXT.some((re) => re.test(head))) return null;
  let best = null;
  const consider = (word, at) => {
    if (at >= 0 && (!best || at < best.at || (at === best.at && word.length > best.word.length))) best = { word, at };
  };
  // 先把「手续费」「Format document」这类不是动作的搭配挖掉（换成等长的占位符，后面的词位置不变），再找词
  const placeholder = (phrase) => '□'.repeat(phrase.length);
  const zhHead = head.replace(ZH_NOT_ACTION, placeholder);
  const enHead = head.replace(EN_NOT_ACTION, placeholder);
  for (const word of TARGET_ZH_WORDS) consider(word, zhHead.indexOf(word));
  const tokens = tokenizeText(enHead);
  const starts = tokenStarts(enHead, tokens);
  for (const word of TARGET_EN_WORDS) {
    const parts = word.split(' ');
    const i = tokens.findIndex((_, at) => phraseAt(tokens, parts, at));
    if (i >= 0) consider(word, starts[i]);
  }
  return best ? best.word : null;
}

// 每个词在文字里的起始位置。词是按顺序切出来的，从上一个词的末尾往后找，找到的就是它自己的位置
// （两个词之间只隔着符号和大小写、数字的边界，不会有字母数字）
function tokenStarts(text, tokens) {
  const lower = text.toLowerCase();
  const starts = [];
  let cursor = 0;
  for (const token of tokens) {
    const at = lower.indexOf(token, cursor);
    starts.push(at);
    cursor = at + token.length;
  }
  return starts;
}

// 切词：先按驼峰的边界（PayPal）、字母和数字的边界（Pay2Day）切开，其余同 tokenize
function tokenizeText(text) {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-zA-Z])(\d)/g, '$1 $2')
    .replace(/(\d)([a-zA-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

// 词组是不是从第 i 个词开始：从 i 往后逐词对，相邻两个词之间最多隔一个虚词
function phraseAt(tokens, words, i) {
  if (tokens[i] !== words[0]) return false;
  let at = i + 1;
  let fillerUsed = false;
  for (const word of words.slice(1)) {
    if (tokens[at] === word) {
      at += 1;
    } else if (!fillerUsed && FILLER_WORDS.includes(tokens[at]) && tokens[at + 1] === word) {
      fillerUsed = true;
      at += 2;
    } else {
      return false;
    }
  }
  return true;
}

// ---------- 3. 一次操作有没有踩红线 ----------

/**
 * @param {{ kind?: 'click' | 'open', url?: string, signals?: object, targetText?: string, targetTag?: string }} op
 *   kind        click 是在页面上点击；open 是打开一个网址
 *   url         页面网址（click）/ 要打开的地址（open）
 *   signals     页面信号（sensitivePage 的 signals），click 用
 *   targetText  点击目标的文字，click 用
 *   targetTag   点击目标的标签名（小写），click 用；input/textarea 一律不吃 S2 豁免
 * @returns {null | { kind: 1 | 2 | 3, reason: string }}
 *   null 表示没有红线。kind：1 在敏感页面上点击；2 点击目标是危险操作；3 地址是本机 / 内网。
 *   reason 是一句中文，红线卡片上原样显示。
 */
export function detectRedLine(op) {
  const { kind, url, signals, targetText, targetTag } = isObject(op) ? op : {};
  // 先判页面、再判点击目标：在登录页上点什么都算，说明里说清是哪一种。
  // S2 豁免：按密码框认出的页面（by='password'）上点「关浮层」形状的目标不报第 1 类，
  // 降为普通审批——只豁免密码框这一种（验证码 / 付款页与网址命中的照旧一刀切），
  // 豁免后落到下面照常查第 2 类（「关闭并清空…」这种带危险语义的仍然是红线）。
  // 目标是输入类元素（targetTag 是 input/textarea）一律不豁免——裁决口径「目标非凭证元素」；
  // 没带 targetTag 的调用方（旧调用 / 单测）按可豁免算，接线层（runtime.js）会带上真实标签名。
  // 凭证输入框的硬拒绝与零回显在 sensitive-input.js 一层，不经过这里，不受影响。
  if (kind === 'click') {
    const page = sensitivePage({ url, signals });
    if (page) {
      const tag = typeof targetTag === 'string' ? targetTag.toLowerCase() : '';
      if (!(page.by === 'password' && tag !== 'input' && tag !== 'textarea' && targetLooksDismissible(targetText))) {
        return { kind: 1, reason: pageReason(page) };
      }
    }
    const word = riskyWord(targetText);
    if (word) {
      return { kind: 2, reason: `点击目标写着「${word}」，像是付款、下单、删除、发送或授权一类的操作，建议你确认后再执行。` };
    }
    return null;
  }
  if (kind === 'open') {
    if (isPrivateAddress(url)) {
      return { kind: 3, reason: '这个地址是本机或内网地址，可能连到你电脑或内网里的服务，建议你确认后再打开。' };
    }
    return null;
  }
  return null;
}

function pageReason(hit) {
  const reason = PAGE_REASONS[hit.by];
  return typeof reason === 'function' ? reason(hit) : reason;
}
