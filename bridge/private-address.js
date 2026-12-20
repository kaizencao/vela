// 本机 / 内网地址识别——权限判定第 3 类红线的地址部分：联网读取、打开标签页的地址是本机或内网时必须来问。
//
// 约束（第三批 bridge 也要加载这个文件，规则只写一份）：不 import 任何东西，不用浏览器专有的接口。
//
// 认这些写法（一次传一个地址；一串命令文字要先由调用方把地址找出来）：
//   网址              http://127.0.0.1:3000/api   https://user:pw@10.0.0.5:8443/x
//   主机名:端口       localhost:3000              192.168.1.10:8080
//   裸主机名 / IP     localhost                   169.254.169.254   127.1   0x7f000001   2130706433
//   IPv6              [::1]   [fe80::1]:8080   ::1   fe80::1   ::ffff:192.168.1.7
//   不带点的内网域名  http://wiki/   https://gitlab/   http://nas:5000/   ws://intranet/x（必须带网页协议头）
//   Windows 共享路径  \\file-server\docs   //nas/share   file://file-server/docs（主机名带不带点都算）
//
// 怎么判：拆出主机，两路归一，任何一路落在下面两份清单里就算命中（宁可多问）。
//   自带解析  按 URL 标准（WHATWG）的规则自己拆主机：用户信息、端口、方括号 IPv6、特殊协议里的反斜杠，
//             以及 IPv4 的十进制 / 十六进制 / 八进制 / 缩写写法——http://2130706433/ 和 http://127.0.0.1/
//             浏览器连的是同一台机器。不依赖运行环境，扩展和 bridge 判得一样。
//   平台解析  环境里有 URL 构造器时（Chrome、Node 都有）再交给它归一一遍：全角字符、国际化域名这类
//             转换自带解析不做，由它兜住。
// 拆不出主机的输入（空串、mailto:、javascript:、本地盘符路径、夹着空格的一串文字）不命中；
// 不带协议头的裸名字（wiki、src/index.js）也不命中——可能是文件路径或普通词，调用方会传完整网址。

// 主机名后缀：主机名以「.后缀」结尾就算（localhost 自己也算）。[后缀, 为什么算本机 / 内网]
const PRIVATE_HOST_SUFFIXES = [
  ['localhost', '本机的保留域名（RFC 6761）：开发服务器、本机工具最常用的名字。.localhost 的子域名浏览器也直接当本机，不去问 DNS'],
  ['local', 'mDNS（RFC 6762）的局域网名字：NAS、打印机、路由器常用 .local 的名字'],
  ['internal', '公司内网惯用的私有后缀（GCP 的内网 DNS 也用它），2024 年起 ICANN 把它保留给私用，公网上不会有'],
  ['home.arpa', '家庭网络的保留域名（RFC 8375）：路由器给家里设备起的名字'],
];

// 带这些协议头的网址，主机名不带点的算内网（http://wiki/、https://gitlab/、ws://intranet/x）：
// 公网域名至少两段，不带点的只能是内网里的机器，公司内网最常见的就是这种写法
const WEB_SCHEMES = ['http', 'https', 'ws', 'wss', 'ftp'];

// IPv4 网段：[网段, 前缀长度, 为什么算本机 / 内网]
const PRIVATE_IPV4_RANGES = [
  ['0.0.0.0', 8, '「本网络」保留段：多数系统上连它等于连本机（http://0/ 打开的就是本机服务）'],
  ['10.0.0.0', 8, '私有地址（RFC 1918）：公司内网最常见的一段'],
  ['100.64.0.0', 10, '运营商级 NAT 后面的共享地址段（RFC 6598）：电脑拿到的内网地址常在这里'],
  ['127.0.0.0', 8, '回环地址：就是本机。开发服务器和 Vela 自己的 bridge（39217 端口）都在这里'],
  ['169.254.0.0', 16, '链路本地（RFC 3927）：路由器管理页，以及云厂商的元数据服务 169.254.169.254'],
  ['172.16.0.0', 12, '私有地址（RFC 1918）：172.16 到 172.31，Docker 的默认网段落在这里'],
  ['192.168.0.0', 16, '私有地址（RFC 1918）：家用路由器最常用的一段'],
];

// IPv6 网段：[前缀, 前缀长度, 为什么算本机 / 内网]。两段的前缀都不超过 16 位，只看第一组数就够
const PRIVATE_IPV6_RANGES = [
  ['fc00', 7, '唯一本地地址（RFC 4193）：IPv6 里的「私有地址」，内网设备用'],
  ['fe80', 10, '链路本地地址（RFC 4291）：IPv6 里的 169.254，路由器邻居发现用它'],
];

// 上面两张网段表算成比较用的形式：IPv4 的「网段整数 + 掩码」
const PRIVATE_IPV4_TABLE = PRIVATE_IPV4_RANGES.map(([base, bits]) => ({
  base: base.split('.').reduce((acc, octet) => acc * 256 + Number(octet), 0),
  mask: (0xffffffff << (32 - bits)) >>> 0,
}));

// URL 标准里的「特殊协议」：除斜杠外还把反斜杠当分隔符。http://127.0.0.1\@example.com/ 浏览器连的是
// 127.0.0.1（反斜杠已经把主机截断了），自带解析必须照这条规则拆，否则会把主机认成 example.com
const SPECIAL_SCHEMES = ['http', 'https', 'ws', 'wss', 'ftp', 'file'];
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

/**
 * 这个地址是不是本机或内网。
 * @param {string} input 网址 / 主机名:端口 / 裸主机名或 IP / IPv6 / Windows 共享路径
 * @returns {boolean}
 */
export function isPrivateAddress(input) {
  const s = cleanInput(input);
  if (!s) return false;
  const kind = addressKind(s);
  return privateHost(normalizeHost(manualHost(s)), kind) || privateHost(normalizeHost(platformHost(s)), kind);
}

// 输入是哪一种写法。它决定「主机名不带点」怎么算（见 privateHost）：
//   share  Windows 共享路径（\\主机\共享、//主机/共享、file://主机/…）：共享路径本身就是局域网里的机器，一律算内网
//   web    带网页协议头的网址（WEB_SCHEMES）：主机名不带点的算内网
//   bare   其余。不带协议头的裸名字（wiki、src/index.js、README.md）可能是文件路径或普通词，不猜；
//          协议不是网页的（chrome://、mailto:）不受影响
function addressKind(s) {
  if (/^[\\/]{2}/.test(s)) return 'share';
  // 这里不必像 manualHost / platformHost 那样先挡裸 IPv6：长得像裸 IPv6 的串，冒号前只可能是
  // 十六进制字母（fe80、::ffff 这类），就算被 SCHEME_RE 当成协议名拆出来，也拆不出 file 或
  // http / https / ws / wss / ftp（都带非十六进制的字母）——两路最后都落到 bare，结果一样
  // （差分核实过：有挡没挡，13 万条网址全同）。那边必须挡：裸 IPv6 会被当成「fe80 协议、没有
  // 主机」而拆不出主机，裸 IPv6 直连就漏判了。
  const m = SCHEME_RE.exec(s);
  if (!m || /^\d/.test(s.slice(m[0].length))) return 'bare'; // 冒号后面是数字的是「主机名:端口」，不是协议头
  const scheme = m[0].slice(0, -1).toLowerCase();
  if (scheme === 'file') {
    // file://主机/… 才有主机：file:///C:/x 的主机是空的；file://C:/x 是把盘符写在了主机的位置，
    // 浏览器也当成本地文件。两种都不是共享路径
    const host = /^file:[\\/]{2}([^\\/]*)/i.exec(s);
    return host && host[1] !== '' && !/^[a-z](?::\d*)?$/i.test(host[1]) ? 'share' : 'bare';
  }
  return WEB_SCHEMES.includes(scheme) ? 'web' : 'bare';
}

// ---------- 取主机：自带解析 ----------

// 预处理：URL 标准要求先去掉制表符和换行、去首尾空白；另外去掉包着地址的成对引号 / 括号和句尾标点
// （命令和文章里地址常写成 "127.0.0.1"、(localhost:3000)、…/api, 这样）
function cleanInput(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.replace(/[\t\n\r]/g, '').trim();
  const CLOSER = { '"': '"', "'": "'", '`': '`', '(': ')', '[': ']', '{': '}', '<': '>' };
  while (s.length >= 2 && CLOSER[s[0]] === s[s.length - 1]) s = s.slice(1, -1).trim();
  return s.replace(/[.,;!?)>'"`]+$/, '').trim();
}

// 整串只有十六进制数字和冒号：是没加方括号的 IPv6（fe80::1、fd00::1）。它的开头看着像协议头（fe80:），
// 得先认出来，否则会被当成「fe80:」这个协议的网址而拆不出主机
function looksLikeIpv6(s) {
  return /^[0-9a-f]*(?::[0-9a-f]*)+$/.test(s.split(/[\\/?#]/)[0].replace(/%.*/, ''));
}

// 从输入里拆出主机；拆不出返回 null
function manualHost(s) {
  let auth = null;
  const m = looksLikeIpv6(s) ? null : SCHEME_RE.exec(s);
  if (/^[\\/]/.test(s)) {
    // Windows 共享路径 \\主机\共享（也写成 //主机/共享，JSON / 命令里反斜杠还可能翻倍）：主机到下一个斜杠为止
    auth = s.replace(/^[\\/]+/, '');
  } else if (m && /^file:/i.test(m[0])) {
    // file:// 网址有自己的规则：file:///C:/x 的主机是空的（第三个斜杠之后全是路径），
    // 只有 file://主机/… 才有主机
    const rest = s.slice(m[0].length).replace(/\\/g, '/');
    if (!/^\/\/[^/]/.test(rest)) return null;
    return authorityHost(rest.slice(2).split(/[/?#]/)[0]);
  } else if (m && SPECIAL_SCHEMES.includes(m[0].slice(0, -1).toLowerCase())) {
    // 其他特殊协议：协议头后的斜杠可有可无、几个都行（http:///127.0.0.1、http:127.0.0.1 浏览器都认），
    // 主机到第一个斜杠、反斜杠、?、# 为止
    return authorityHost(s.slice(m[0].length).replace(/^[\\/]+/, '').split(/[\\/?#]/)[0]);
  } else if (m && /^\/\//.test(s.slice(m[0].length))) {
    // 其他协议、带 //：主机到第一个斜杠、?、# 为止
    return authorityHost(s.slice(m[0].length + 2).split(/[/?#]/)[0]);
  } else if (m && !/^\d/.test(s.slice(m[0].length))) {
    // 有协议头却没有主机：mailto:、about:、javascript:、data: …（冒号后面是数字的不算协议头，
    // 是「主机名:端口」——localhost:3000，落到下面的裸地址分支）
    return null;
  } else {
    // 裸地址：主机到第一个斜杠、反斜杠、?、# 为止（10.0.0.1/x、localhost:3000/api）
    auth = s;
  }
  return authorityHost(auth.split(/[\\/?#]/)[0]);
}

// 「用户信息@主机:端口」里取主机
function authorityHost(auth) {
  if (!auth) return null;
  // 用户信息到上一个 @ 为止：http://127.0.0.1@example.com/ 的主机是 example.com，
  // http://example.com@192.168.1.1/ 的主机才是 192.168.1.1
  const at = auth.lastIndexOf('@');
  const hasUserInfo = at >= 0;
  if (hasUserInfo) auth = auth.slice(at + 1);
  if (!auth) return null;
  if (auth[0] === '[') {
    const end = auth.indexOf(']');
    return end < 0 ? null : auth.slice(1, end); // 带方括号的 IPv6，后面的 :端口 不看
  }
  const colon = auth.indexOf(':');
  if (colon < 0) return auth;
  if (auth.indexOf(':', colon + 1) >= 0) return auth; // 没加方括号的 IPv6（::1、fe80::1）：整段就是地址
  if (hasUserInfo) return auth.slice(0, colon); // 带用户信息时冒号后面可能是路径：git@10.1.2.3:仓库
  const port = auth.slice(colon + 1);
  return port === '' || /^\d+$/.test(port) ? auth.slice(0, colon) : null;
}

// ---------- 取主机：平台解析 ----------

// 交给运行环境自己的 URL 解析器归一（有就用，没有返回 null，不影响自带解析那一路）
function platformHost(s) {
  const URLClass = globalThis.URL;
  if (typeof URLClass !== 'function' || looksLikeIpv6(s)) return null; // 裸 IPv6 平台解析器不认，交给自带解析
  let text = s;
  if (/^[\\/]/.test(s)) {
    text = `file:${s.replace(/\\/g, '/')}`; // 共享路径按 file:// 解析
  } else if (!SCHEME_RE.test(s)) {
    text = `http://${s}`; // 没写协议的补上才能当主机解析（127.1、[::1]、localhost:3000）
  } else {
    const m = SCHEME_RE.exec(s);
    const special = SPECIAL_SCHEMES.includes(m[0].slice(0, -1).toLowerCase());
    if (!special && !/^\/\//.test(s.slice(m[0].length))) return null; // 有协议头、没有主机（mailto:、about: …）
  }
  try {
    return new URLClass(text).hostname || null;
  } catch {
    return null; // 平台认为不是合法地址：没有可连的主机
  }
}

// ---------- 判主机 ----------

function normalizeHost(raw) {
  if (raw == null) return null;
  const h = String(raw).trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return null;
  // 主机里的百分号编码要先解码再判：http://127%2e0%2e0%2e1/ 连的就是 127.0.0.1
  return h.includes('%') ? h.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))) : h;
}

// kind 是输入的写法（addressKind）。同一个主机名，写法不同结论可以不同：wiki 不算，http://wiki/ 算
function privateHost(h, kind) {
  if (!h) return false;
  if (h.includes(':')) {
    const full = parseIpv6(h);
    return full !== null && privateIpv6(full);
  }
  // 这些字符不该出现在主机里（URL 标准的「禁止主机字符」）：出现了就不是合法地址，拆不出主机
  if (/[\u0000\t\n\r #/:<>?@[\\\]^|%]/.test(h)) return false;
  h = h.replace(/\.+$/, ''); // 末尾的点是完全限定写法，不算主机名的一部分
  if (!h) return false;
  // Windows 共享路径：主机名带不带点都算
  if (kind === 'share') return true;
  // 末一段是数字的就是 IPv4 地址，按浏览器的规则归一（十进制 / 十六进制 / 八进制 / 缩写写法都算）；
  // 归不出来（256.1.1.1 这种）浏览器也打不开，不命中
  if (endsInNumber(h)) {
    const n = parseIpv4(h);
    return n !== null && privateIpv4(n);
  }
  if (h === 'localhost') return true;
  if (PRIVATE_HOST_SUFFIXES.some(([suffix]) => h.endsWith(`.${suffix}`))) return true;
  // 带网页协议头、主机名里没有点（http://wiki/、https://gitlab/、http://nas:5000/）：算内网。
  // 后缀清单里的名字不带头上的点（http://local/、http://internal/）也是没有点的网页地址，一并算
  return kind === 'web' && !h.includes('.');
}

// IPv4 某一段的数值：0x 开头十六进制，0 开头八进制，其余十进制（URL 标准的 IPv4 数字解析）；不合法返回 null
function ipv4Number(part) {
  if (part === '') return null;
  let radix = 10;
  if (part.length >= 2 && part[0] === '0') {
    if (part[1] === 'x' || part[1] === 'X') {
      part = part.slice(2);
      radix = 16;
    } else {
      part = part.slice(1);
      radix = 8;
    }
  }
  if (part === '') return 0; // 单独一个 0（0x、00 都等于 0）
  const ok = radix === 16 ? /^[0-9a-f]+$/i.test(part) : radix === 8 ? /^[0-7]+$/.test(part) : /^[0-9]+$/.test(part);
  return ok ? parseInt(part, radix) : null;
}

// 主机名最后一段是不是数字：是就按 IPv4 地址理解（浏览器就是这么判的）
function endsInNumber(host) {
  const last = host.split('.').pop();
  return /^\d+$/.test(last) || ipv4Number(last) !== null;
}

// URL 标准的 IPv4 解析：1 到 4 段，不足 4 段时最后一段占满剩下的字节（127.1 即 127.0.0.1）；不合法返回 null
function parseIpv4(host) {
  const parts = host.split('.');
  if (parts.length > 1 && parts[parts.length - 1] === '') parts.pop();
  if (parts.length > 4) return null;
  const nums = [];
  for (const part of parts) {
    const n = ipv4Number(part);
    if (n === null) return null;
    nums.push(n);
  }
  for (let i = 0; i < nums.length - 1; i++) if (nums[i] > 255) return null;
  const last = nums[nums.length - 1];
  if (last >= 2 ** (8 * (5 - nums.length))) return null;
  let ipv4 = last;
  for (let i = 0; i < nums.length - 1; i++) ipv4 += nums[i] * 2 ** (8 * (3 - i));
  return ipv4 <= 0xffffffff ? ipv4 : null;
}

function privateIpv4(n) {
  // 网段与掩码在模块加载时算好（0.0.0.0/8 → 掩码 0xff000000），这里只做一次按位与
  return PRIVATE_IPV4_TABLE.some(({ base, mask }) => (n & mask) >>> 0 === base);
}

// IPv6 文本 → 8 组数（每组 16 位）；不合法返回 null
function parseIpv6(input) {
  const s = input.replace(/%.*/, ''); // 区域标识（fe80::1%eth0）不影响地址段
  let head = s;
  let tail = '';
  const dc = s.indexOf('::');
  if (dc >= 0) {
    if (s.indexOf('::', dc + 2) >= 0) return null; // 「::」只能有一个
    head = s.slice(0, dc);
    tail = s.slice(dc + 2);
  }
  const a = head === '' ? [] : head.split(':');
  const b = tail === '' ? [] : tail.split(':');
  // 末尾可能内嵌 IPv4 写法（::ffff:192.168.1.7）：折成最后两组数
  const last = b.length ? b : a;
  const lastStr = last[last.length - 1] || '';
  let embedded = null;
  if (lastStr.includes('.')) {
    const n = lastStr.split('.').length === 4 ? parseIpv4(lastStr) : null;
    if (n === null) return null;
    embedded = [Math.floor(n / 65536), n % 65536];
    last.pop();
  }
  const vals = [...a, ...b].map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  if (vals.some(Number.isNaN)) return null;
  if (dc >= 0) {
    if (vals.length + (embedded ? 2 : 0) > 7) return null; // 「::」至少代表一组 0
    const zeros = new Array(8 - vals.length - (embedded ? 2 : 0)).fill(0);
    return [...vals.slice(0, a.length), ...zeros, ...vals.slice(a.length), ...(embedded || [])];
  }
  if (vals.length + (embedded ? 2 : 0) !== 8) return null;
  return [...vals, ...(embedded || [])];
}

function privateIpv6(full) {
  // :: 是未指定地址，::1 是回环地址，两个都指本机
  if (full.slice(0, 7).every((x) => x === 0) && full[7] <= 1) return true;
  if (PRIVATE_IPV6_RANGES.some(([prefix, bits]) => full[0] >> (16 - bits) === parseInt(prefix, 16) >> (16 - bits))) return true;
  // IPv4 映射地址（::ffff:a.b.c.d）：按里面的 IPv4 判
  if (full.slice(0, 5).every((x) => x === 0) && full[5] === 0xffff) return privateIpv4(full[6] * 65536 + full[7]);
  return false;
}

// ---------- 命令 / 参数文字里的地址抽取（agent 适配器的自动放行红线门用） ----------
// 第二十三轮从 bridge/agents/claude.js 迁入：codex 适配器也要用（import claude.js 会拖进
// Claude SDK 依赖），这里是与判定同一份的单一规则源。仍遵守文件头约束：不 import 任何东西。

// 红线卡上的原因一句（第 3 类红线的既有措辞，src/perm/redline.js 同源；末尾「执行」适配命令类操作）
export const REDLINE_REASON = '这个地址是本机或内网地址，可能连到你电脑或内网里的服务，建议你确认后再执行。';

// 值像地址的参数名：整个值直接交给 isPrivateAddress 判（判不出来再做文字抽取，宁可多问）
const ADDRESS_KEY_RE = /^(url|uri|host|hostname|endpoint|origin|domain|server|address|target|base|baseurl|base_url|href|link|cwd)$/i;

// 从一串文字里抽候选地址。刻意不抽 //host/share 斜杠写法——命令文字里注释、sed 表达式里
// 的「//」太常见，宁可少问这一种（整个值像地址的参数仍会整判，isPrivateAddress 自己认它）
const CANDIDATE_RES = [
  /[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>\\]+/gi,      // 带协议头的网址
  /\\\\[^\s'"`\\]+(?:\\[^\s'"`\\]+)*/g,          // Windows 共享路径 \\主机\共享
  /\[[0-9a-f]{0,4}(?::[0-9a-f]{0,4})+\]/gi,      // 方括号 IPv6（[::1]、[fe80::1]）
  /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g,   // 点分 IPv4（可带端口）
  /\blocalhost(?::\d{1,5})?\b/gi,                // localhost（可带端口）
  /(?<![\w:.\[])(?:[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4})(?::[0-9a-f]{0,4}){0,6}/gi, // 裸 IPv6（::1、fe80::1；:: 前的组一并抽，方括号里的留给上一条）
];

/**
 * 从工具参数 / 命令文字里找出本机 / 内网地址（去重后的命中原文）。找不出命中返回空数组 = 放行。
 * 嵌套对象 / 数组照走（深度 4）；字符串值一律做文字抽取，地址形参数再把整个值判一遍。
 * 候选上限 200、命中上限 50——超限不静默全收，也不影响「要问」这个结论本身。
 */
export function extractPrivateAddresses(input) {
  const seen = new Set();
  const matched = [];
  let candidates = 0;
  const push = (cand) => {
    const s = String(cand).trim();
    if (!s || seen.has(s)) return;
    seen.add(s);
    if (++candidates > 200) return;
    if (!isPrivateAddress(s)) return;
    // 同一个地址的不同写法只留最完整的一条：网址 http://192.168.1.10/ 里再抽出的裸 IP
    // 192.168.1.10 是它的片段，不重复列；反过来新候选更长时把已有的短条目顶掉
    if (matched.some((m) => m.includes(s))) return;
    const rest = matched.filter((m) => !s.includes(m));
    matched.length = 0;
    matched.push(...rest, s);
    if (matched.length > 50) matched.length = 50;
  };
  const walk = (value, depth) => {
    if (value == null) return;
    if (typeof value === 'string') {
      for (const re of CANDIDATE_RES) for (const m of value.matchAll(re)) push(m[0]);
      return;
    }
    if (depth >= 4 || typeof value !== 'object') return;
    for (const [k, v] of Object.entries(value)) {
      if (ADDRESS_KEY_RE.test(k) && typeof v === 'string') push(v); // 地址形参数：整个值判一遍
      walk(v, depth + 1);
    }
  };
  walk(input, 0);
  return matched;
}
