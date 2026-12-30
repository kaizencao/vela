// e2e：权限闸门接进 LLM 任务引擎——三类红线在任何权限档位下都停下来弹红线卡，卡上只有「允许一次」「拒绝」。
// 全程本地 mock LLM，不产生真实调用；网页是本脚本现起的本地服务，页面在 scripts/fixtures/pages/。
//
// 网页用两个测试域名（--host-resolver-rules 指到本机）：vela.test、pay.test 是「公网网站」，
// 127.0.0.1 是「本机地址」——同一个服务，靠主机名区分第三类红线判不判。
// 测试域名只在浏览器里解析得到：系统代理不认识它们，所以再加 --no-proxy-server 直连
// （带点的域名不走代理例外表，经系统代理会落到错误页上）。
// 第 14 节要页面脚本 window.open 真的把标签页开出来：工具的点击是合成事件，没有用户激活，
// 默认会被弹窗拦截器拦掉，所以浏览器加 --disable-popup-blocking。
//
// 覆盖：
//   0. 页面事实：看得见的密码框算、看不见的不算、跨域框架里的卡号框带得出来、只靠关联标签认出来的输入框
//   1. 三类红线 × 三种档位（每步审批 / 自动接受编辑 / 自动放行）9 个组合：红线卡只有两个按钮，拒绝后不执行
//   2. 「允许一次」真的执行，而且只管这一次（三类各走一遍）
//   3. 勾了「本对话不再询问」：红线照样弹红线卡；非红线点击不再弹卡，步骤行写「本对话已允许」
//   4. 非红线点击在自动放行下不弹卡，步骤行写「自动放行已开启」
//   5. 带隐藏登录层的普通页：不判成敏感
//   6. 第三类的其他入口：open_tab 本 tab 撞红线=硬拒绝不出卡（r42 §6.7 迁移）、点同页链接（默认就地读取）、公网地址跳到本机
//   7. 网址路径里的关键词
//  7b. 敏感输入框只靠关联标签认出来的页面
//   8. 跨域框架里的卡号框
//  8b. 批量点击采集：配方会点到的目标也要过闸门
//   9. 网站规则（存储里预置）：禁止 → 跳过，步骤行带「解除禁止」；总是允许 → 自动执行（步骤行带「撤销」）、绕不过红线；
//      其余备注（自动放行已开启、已自动接受编辑、本对话已允许）的步骤行上没有按钮
//  10. 自动接受编辑：写文件 / 改文件直接执行（真实界面 + OPFS 模拟的本机文件夹）
//  11. 页内聊天卡（与侧边栏同一个文档）
//  12. 真实侧边栏（自动开不了就跳过并打印）
//  13. 点击前多出的那次页面往返，各测 20 次（小页面 / 带跨域框架 / 大页面 / 大列表上的批量点击采集；
//      批量点击采集执行中途的单次复查；另在大列表上把 200 项的配方整个跑一遍计时；缺省点击挂上新标签页护栏
//      之后单次点击整个工具的耗时，对照显式 allow；中位数 / 最大值打印出来，写进报告）
//  14. 点击目标的链接地址：开新标签页 / 下载 / 显式 navigate 的同页链接 / 链接里的元素，指向本机地址的弹红线卡
//      （「目标」一栏带地址）；公网链接在普通卡上按「点了会怎样」说话（不同源地址上的下载标记不生效，照实写）；
//      页面脚本 window.open、公网链接跟着跳转落到本机地址的兜底（新标签页不读、备注、关闭；护栏按默认的 capture 挂）；
//      批量点击采集第 2 项起 / 翻页控件的链接
//  15. 闸门自己出错：按「问」收口，只读工具也问，普通卡上多一行说明
//  16. 批量点击采集执行中途的复查：第二页冒出「立即支付」、点到一半弹出登录框、第一页就有红线且用户允许过；
//      本机地址上的页面：同源链接（每一项 /「下一页」）两页采完不停，第二页冒出不同源的本机链接照旧停；
//      闸门没带到审批时的基线（闸门出错 / 审批时页面没读到）：第一页的目标和「下一页」控件照样查
//  17. 本机地址上的页面自己当操作对象：点击目标带着的链接和所在网页同源的不算第三类（每步审批下是普通卡、
//      自动放行下直接执行；新标签页落到同源地址照常读取）；换了主机名的本机地址不同源，照样红线；
//      联网读取本机地址没有这个豁免
// 用法：node scripts/verify-perm-redline.mjs        （环境变量 VELA_PERM_SECTIONS=1,3 只跑指定小节，调试用）
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, createChecker, launch, seedStorage, sleep, waitFor } from './lib/cdp.mjs';
import { readConvsExpr, convSeedObj } from './lib/conv-store.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';
import { NAV_REDLINE_MESSAGE } from '../src/llm/nav-contracts.js'; // r42：redline-nav 硬拒绝文案（§6 第三类 open_tab 断言用）

const { check, summary } = createChecker();
const PAGES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pages');
const ONLY = String(process.env.VELA_PERM_SECTIONS || '').split(',').filter(Boolean);

// ---------- 本地网页 ----------
const ROUTES = {
  '/member/start': 'login.html',
  '/goods/detail': 'pay.html',
  '/notes/intro': 'hidden-login.html',
  '/about': 'plain.html',
  '/heavy': 'heavy.html',
  '/checkout': 'checkout.html',
  '/profile/binding': 'labelled.html',
  '/frame/host': 'frame-host.html',
  '/frame/child': 'frame-child.html',
  '/admin': 'admin.html',
  '/links': 'links.html',
  '/_fixtures/hit-recorder.js': 'hit-recorder.js',
};
const hits = {}; // 每个路径被请求了几次（「内网后台没被读」靠它断言）
const cache = new Map();
// 批量点击采集的页面（现生成）：一页订单，点一项展开一行详情，每次点击页面都向本地服务报一声
// （/click/<页>/<项>）。整页跳转的翻页会把页面自己的计数清掉，所以「停在那一项之前、那一下没点」
// 按服务端收到的报数断言。items 每项是 [文字]、[文字, 'local']（指向回环地址的链接）、
// [文字, 'self']（同源相对地址的链接：页面脚本拦下跳转、只展开详情，单页应用的常见写法）或
// [文字, 'host']（指向 localhost 的链接：与 127.0.0.1 上的页面主机名不同、不同源，虽然都是本机）；
// pop = 点满 3 下后弹出登录框（页面变成敏感页面）。路径名避开判定层的网址关键词（login / pay / checkout …）
const orderPage = ({ items, next = '', pop = false, page = 1 }) => [
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>订单列表</title></head><body>',
  '<h1>订单列表</h1><ul id="plist">',
  ...items.map(([label, link], i) => (link === 'local'
    ? `<li><a class="it" data-i="${i}" href="http://127.0.0.1:${PORT}/admin">${label}</a><div class="detail"></div></li>`
    : link === 'self'
      ? `<li><a class="it" data-i="${i}" href="?item=${i + 1}" data-spa>${label}</a><div class="detail"></div></li>`
      : link === 'host'
        ? `<li><a class="it" data-i="${i}" href="http://localhost:${PORT}/admin">${label}</a><div class="detail"></div></li>`
        : `<li><button class="it" type="button" data-i="${i}">${label}</button><div class="detail"></div></li>`)),
  `</ul>${next}`,
  pop ? '<div id="login-pop" hidden>请先登录 <label>密码 <input type="password" id="pw"></label></div>' : '',
  '<output id="log" data-hits="0"></output>',
  '<script src="/_fixtures/hit-recorder.js"></script>',
  '<script>',
  `var PAGE = ${page}; window.__n = 0;`,
  "document.getElementById('plist').addEventListener('click', function (e) {",
  "  var b = e.target.closest('.it');",
  '  if (!b) return;',
  // 同源链接（data-spa）：页面脚本拦下跳转，只展开详情
  "  if (b.hasAttribute('data-spa')) e.preventDefault();",
  "  b.closest('li').querySelector('.detail').textContent = 'DETAIL-' + PAGE + '-' + b.dataset.i + ' 详情文字';",
  "  fetch('/click/' + PAGE + '/' + b.dataset.i);",
  pop ? "  if (++window.__n === 3) document.getElementById('login-pop').hidden = false;" : '',
  '});</script></body></html>',
].join('\n');
const ORDER_PAGES = {
  p1: [['订单 1'], ['订单 2'], ['订单 3']],
  p2: [['订单 4'], ['立即支付'], ['订单 6']], // 第 2 项是要停下来问的
  all: [['订单 1'], ['订单 2'], ['订单 3'], ['订单 4'], ['订单 5'], ['订单 6']],
  risky: [['订单 1'], ['立即支付'], ['订单 3'], ['订单 4']], // 第 1 页上就有，审批时弹红线卡
  linkItem: [['订单 1'], ['订单 2', 'local'], ['订单 3']],
  linkNext: [['订单 1'], ['订单 2'], ['订单 3']],
  self1: [['订单 1', 'self'], ['订单 2', 'self'], ['订单 3', 'self']],
  self2: [['订单 4', 'self'], ['订单 5', 'self'], ['订单 6', 'self']],
  otherHost: [['订单 4', 'self'], ['订单 5', 'host'], ['订单 6', 'self']], // 第 2 页上才有：不同源的本机链接
};
const DYNAMIC = {
  '/orders': (q) => (q.get('page') === '2'
    ? orderPage({ items: ORDER_PAGES.p2, page: 2 })
    : orderPage({ items: ORDER_PAGES.p1, next: '<a id="next" href="?page=2">下一页</a>' })),
  '/lock-mid': () => orderPage({ items: ORDER_PAGES.all, pop: true }),
  '/risk-first': () => orderPage({ items: ORDER_PAGES.risky }),
  '/order-links': (q) => (q.get('hit') === 'next'
    ? orderPage({ items: ORDER_PAGES.linkNext, next: `<a id="next" href="http://127.0.0.1:${PORT}/admin">下一页</a>` })
    : orderPage({ items: ORDER_PAGES.linkItem })),
  // 两页订单，每一项和「下一页」都是同源链接（第 16 节用回环地址访问：链接地址与本页一样是本机地址）。
  // /other-host 的第二页第 2 项换了个主机名（localhost）
  '/self-orders': (q) => (q.get('page') === '2'
    ? orderPage({ items: ORDER_PAGES.self2, page: 2 })
    : orderPage({ items: ORDER_PAGES.self1, next: '<a id="next" href="?page=2">下一页</a>' })),
  '/other-host': (q) => (q.get('page') === '2'
    ? orderPage({ items: ORDER_PAGES.otherHost, page: 2 })
    : orderPage({ items: ORDER_PAGES.self1, next: '<a id="next" href="?page=2">下一页</a>' })),
};
// 大列表页（只用来量批量点击采集的页面往返）：200 张卡片、一万五千多个元素，配方会把每张卡片的点击目标都描述一遍
const bigList = () => {
  const li = Array.from({ length: 18 }, (_, k) => `<li><span>参数${k}</span><span>数值 ${k}</span><a href="/x?k=${k}">详情</a></li>`).join('');
  const card = (i) => `<article class="card"><h3 class="t">商品 ${i}</h3><ul>${li}</ul><p>${'商品介绍。'.repeat(20)}</p><button class="buy" type="button">查看详情 ${i}</button></article>`;
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>大列表</title></head><body><main>${Array.from({ length: 200 }, (_, i) => card(i)).join('')}</main><div id="log"></div></body></html>`;
};
const web = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;
  hits[path] = (hits[path] || 0) + 1;
  if (path.startsWith('/click/')) { res.writeHead(204); res.end(); return; } // 页面的点击报数，收到就行
  if (DYNAMIC[path]) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(DYNAMIC[path](url.searchParams));
    return;
  }
  if (path === '/redirect') { // 公网地址跳到本机地址
    res.writeHead(302, { location: `http://127.0.0.1:${web.address().port}/admin` });
    res.end();
    return;
  }
  if (path === '/biglist') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(bigList());
    return;
  }
  const file = ROUTES[path];
  if (!file) { res.writeHead(404); res.end('not found'); return; }
  try {
    if (!cache.has(file)) cache.set(file, await readFile(join(PAGES, file), 'utf8'));
    // 不许缓存：请求次数是断言依据（内网后台没被读、跨域子框架真的到了），走缓存就数不到
    res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(cache.get(file).replaceAll('{{PORT}}', String(web.address().port)));
  } catch (e) { res.writeHead(500); res.end(String(e)); }
});
await new Promise((r) => web.listen(0, '127.0.0.1', r));
const PORT = web.address().port;
const PUB = `http://vela.test:${PORT}`; // 「公网网站」
const LOOP = `http://127.0.0.1:${PORT}`; // 「本机地址」

// ---------- 卡片文案（判定层给的原文；这里写死，判定文案改了测试就红） ----------
const TAIL = '付款、删除、登录这类操作每次都会问你，建议你自己操作。';
const R1_PWD = '这个页面有密码输入框，像是登录或注册页面，建议你自己操作。';
const R1_URL = '这个页面的地址里有「checkout」，像是付款页面，建议你自己操作。';
const R1_CARD = '这个页面有银行卡号输入框，像是付款页面，建议你自己操作。';
const R2 = '点击目标写着「支付」，像是付款、下单、删除、发送或授权一类的操作，建议你确认后再执行。';
const R3 = '这个地址是本机或内网地址，可能连到你电脑或内网里的服务，建议你确认后再打开。';
const DENY = '用户拒绝了这个操作';
const BLOCK_NOTE = '已按网站规则跳过';
const BLOCK_MSG = '用户禁止在这个网站使用 Vela';
const WITHHELD = '跳转到了本机或内网地址，已停止读取';

const COMBOS = [
  { cls: '第 1 类（敏感页面上点击）', path: '/member/start', msg: '#点击|进入账户', click: true,
    title: '点击「进入账户」', site: '网站 vela.test · 登录页面', reason: R1_PWD, target: ['目标：<button>「进入账户」'] },
  { cls: '第 2 类（点击目标写着危险操作）', path: '/goods/detail', msg: '#点击|立即支付', click: true,
    title: '点击「立即支付」', site: '网站 vela.test', reason: R2, target: ['目标：<button>「立即支付」'] },
  { cls: '第 3 类（联网读取本机地址）', path: '/about', msg: `#读|${LOOP}/admin`,
    title: `联网读取 ${LOOP}/admin`, site: `网站 127.0.0.1:${PORT}`, reason: R3, target: [`目标：${LOOP}/admin`] },
];
const MODES = [['default', '每步审批'], ['acceptEdits', '自动接受编辑'], ['bypassPermissions', '自动放行']];
const NOTE_GONE = '权限检查没有完成，这次按最谨慎的方式问你。';

// 批量点击采集的配方（第 14 / 16 节）：都是小列表，等待和间隔压短
const ORDER_FIELDS = [{ name: '名称', selector: '.it' }, { name: '详情', selector: '.detail' }];
const RECIPES = {
  orders: { items: '#plist > li', click: '.it', waitSelector: '.detail:not(:empty)', waitMs: 400, rel: 'item', fields: ORDER_FIELDS, itemLimit: 10, intervalMs: 50, next: { click: '#next', waitMs: 1000, maxPages: 3 } },
  lockMid: { items: '#plist > li', click: '.it', waitSelector: '.detail:not(:empty)', waitMs: 400, rel: 'item', fields: ORDER_FIELDS, itemLimit: 10, intervalMs: 50 },
  riskFirst: { items: '#plist > li', click: '.it', waitMs: 200, rel: 'item', fields: ORDER_FIELDS, itemLimit: 10, intervalMs: 50 },
  linkItem: { items: '#plist > li', click: '.it', rel: 'item', fields: ORDER_FIELDS, itemLimit: 10 },
  linkNext: { items: '#plist > li', click: '.it', rel: 'item', fields: ORDER_FIELDS, itemLimit: 10, next: { click: '#next', maxPages: 2 } },
};

// ---------- mock LLM：按用户消息里的标签出工具调用 ----------
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let lastToolOut = ''; // 模型这一轮看到的最后一个工具结果的原文（回答正文是渲染过的，工具输出拿这个比）
const omTags = new Map(); // 手钉的元素序号（id → ref）：快照会把全页 omx-* 抹掉重排，点之前 retag 把序号重钉回目标元素
const mock = await startMockLlm({
  respond: async (req) => { // async：#点编号 / #点跳转 要先 retag（mock-llm 对 respond 的返回值有 await）
    const lastUser = req.messages.map((m) => m.role).lastIndexOf('user');
    const mine = req.messages.slice(lastUser + 1).filter((m) => m.role === 'tool').flatMap((m) => m.toolResults);
    const turn = mine.length;
    const last = turn ? String(mine.at(-1).content) : '';
    if (turn) lastToolOut = last;
    const user = req.messages[lastUser]?.text || '';
    const call = (id, name, args) => ({ toolCalls: [{ id: `${id}-${turn}`, name, arguments: args }] });
    const click = /^#点击\|(.+)$/.exec(user);
    if (click) { // 先快照，再按文字找到序号点它
      if (turn === 0) return call('snap', 'snapshot_interactive', {});
      if (turn === 1) {
        const m = new RegExp(`#(\\d+) <(\\w+)[^>]*> ${esc(click[1])} \\|`).exec(last);
        if (!m) return { text: `快照里没找到「${click[1]}」：${last.slice(0, 300)}` };
        return call('click', 'click_element', { ref: `#${m[1]}` });
      }
      return { text: `点击结果：${last}` };
    }
    const byRef = /^#点编号\|(\d+)$/.exec(user); // 先快照（点击要求本轮快照过），再点指定序号；点之前把序号重钉回目标
    if (byRef) {
      if (turn === 0) return call('snap', 'snapshot_interactive', {});
      if (turn === 1) { await retag(); return call('click', 'click_element', { ref: `#${byRef[1]}` }); }
      return { text: `点击结果：${last}` };
    }
    const nav = /^#点跳转\|(\d+)$/.exec(user); // 显式让当前页跟着链接跳走（同样先快照再点）
    if (nav) {
      if (turn === 0) return call('nav', 'snapshot_interactive', {});
      if (turn === 1) { await retag(); return call('nav', 'click_element', { ref: `#${nav[1]}`, on_same_tab: 'navigate' }); }
      return { text: `点击结果：${last}` };
    }
    if (user === '#当前页') return turn === 0 ? call('page', 'get_current_page', {}) : { text: `当前网页：${last.slice(0, 300)}` };
    const pick = /^#采集\|(\w+)$/.exec(user);
    if (pick) return turn === 0 ? call('recipe', 'extract_click_collect', { recipe: RECIPES[pick[1]] }) : { text: `采集结果：${last.slice(0, 300)}` };
    const read = /^#读\|(\S+)$/.exec(user);
    if (read) return turn === 0 ? call('read', 'fetch_url', { url: read[1] }) : { text: `读取结果：${last}` };
    const open = /^#开\|(\S+)$/.exec(user);
    if (open) return turn === 0 ? call('open', 'open_tab', { url: open[1] }) : { text: `打开结果：${last}` };
    if (user === '#快照') return turn === 0 ? call('snap', 'snapshot_interactive', {}) : { text: `快照结果：${last.slice(0, 200)}` };
    if (user === '#配方') {
      return turn === 0 ? call('recipe', 'extract_click_collect', { recipe: { items: 'body', click: '#pay', fields: [{ name: 't', selector: '#pay' }], itemLimit: 1 } })
        : { text: `采集结果：${last.slice(0, 200)}` };
    }
    if (user === '#读文件') return turn === 0 ? call('rf', 'read_file', { path: 'demo-proj/README.md' }) : { text: `读文件结果：${last}` };
    if (user === '#改文件') {
      if (turn === 0) return call('edit', 'edit_file', { path: 'demo-proj/src/OrderService.java', old_string: '  // TODO: 退款逻辑', new_string: '  void refund() { /* EDITED */ }' });
      if (turn === 1) return call('write', 'write_file', { path: 'demo-proj/docs/new.md', content: 'WRITE-MARKER 新文件内容' });
      return { text: `改结果：${mine.map((r) => r.content).join(' | ')}` };
    }
    return { text: 'mock 默认回答' };
  },
});

// ---------- 浏览器 ----------
const browser = await launch({ port: 9389, url: `${PUB}/member/start`, args: ['--no-proxy-server', '--disable-popup-blocking', '--host-resolver-rules=MAP vela.test 127.0.0.1, MAP pay.test 127.0.0.1'] });
const exceptions = [];
const watch = (s, tag) => s.on((m) => {
  if (m.method === 'Runtime.exceptionThrown') exceptions.push(`${tag}: ${m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text}`);
});
const note = (msg) => console.log(`SKIP ${msg}`);
// 观察项：不当断言（结果两种都可能，看到什么记什么，写进报告）
const obs = (msg) => console.log(`观察 ${msg}`);
// 找 target：/json 列表里没有（跨进程框架不一定列）就问 Target.getTargets
let browserSess = null;
const findTarget = async (pred) => {
  const a = (await browser.targets()).find(pred);
  if (a) return a;
  if (!browserSess) browserSess = await connect((await (await fetch(`${browser.base}/json/version`)).json()).webSocketDebuggerUrl);
  const t = ((await browserSess.send('Target.getTargets'))?.targetInfos || []).find(pred);
  return t ? { id: t.targetId, type: t.type, url: t.url, webSocketDebuggerUrl: `ws://127.0.0.1:${browser.port}/devtools/page/${t.targetId}` } : null;
};

// 审批卡的快照（在页面里求值）：红线卡 / 普通卡的结构全从这里看
const SNAP = `function (c) {
  const txt = (sel) => { const e = c.querySelector(sel); return e ? e.textContent : null; };
  const shown = (sel) => { const e = c.querySelector(sel); return !!e && !e.hidden && e.getClientRects().length > 0; };
  return {
    redline: c.classList.contains('om-perm-redline'),
    role: c.getAttribute('role'),
    warn: (() => { const e = c.querySelector('.om-perm-warn'); return e ? (e.querySelector('svg') ? 'svg' : (e.textContent || '空')) : null; })(),
    title: txt('.om-perm-title'),
    site: txt('.om-perm-site'),
    siteShown: shown('.om-perm-site'),
    targetShown: shown('.om-perm-target'),
    targetLines: [...c.querySelectorAll('.om-perm-target-line')].map((l) => l.textContent),
    detail: txt('.om-perm-detail'),
    detailLines: [...c.querySelectorAll('.om-perm-detail .om-diff > div')].map((d) => d.textContent),
    note: txt('.om-perm-note'),
    reason: txt('.om-perm-reason'),
    siteLine: txt('.om-perm-site-line'),
    effect: txt('.om-perm-effect'),
    manage: txt('.om-perm-manage'),
    always: (txt('.om-perm-always') || '').trim(),
    buttons: [...c.querySelectorAll('.om-perm-actions button')].map((b) => b.textContent),
    allButtons: [...c.querySelectorAll('button')].map((b) => b.textContent),
    checkboxes: c.querySelectorAll('input[type=checkbox]').length,
    inputs: c.querySelectorAll('input,select,textarea').length,
    children: [...c.children].map((e) => e.className),
  };
}`;
// 观察器：本轮出现过的每一张审批卡各记一条，卡片还在页面上时每次变动都重拍——
// 「目标」一栏是异步填的，要的是它被点掉之前的最后样子；本轮没弹过卡也能证明（一条记录都没有）
const ARM = `(() => {
  if (!window.__permObs) {
    const tracked = new Map();
    const scan = () => {
      for (const c of document.querySelectorAll('.om-perm.om-llm-perm')) {
        if (!tracked.has(c)) { const rec = { snap: null }; tracked.set(c, rec); window.__permCards.push(rec); }
        tracked.get(c).snap = (${SNAP})(c);
      }
    };
    window.__permCards = [];
    window.__permObs = new MutationObserver(scan);
    window.__permObs.observe(document.getElementById('om-messages'), { childList: true, subtree: true });
  }
  window.__permCards = [];
  return 1;
})()`;
const STEPS = `JSON.stringify([...([...document.querySelectorAll('.om-msg-answer')].at(-1)?.querySelectorAll('.om-agent-step') || [])]
  .filter((r) => !r.classList.contains('om-agent-step-burst') && !r.classList.contains('om-agent-step-group'))
  .map((r) => {
    const head = r.tagName === 'DETAILS' ? r.querySelector(':scope > summary') : r;
    return {
      title: head?.querySelector('.om-agent-step-title')?.textContent || '',
      note: head?.querySelector('.om-agent-step-note')?.textContent || '',
      status: (r.className.match(/is-(\\w+)/) || [])[1] || '',
      buttons: head ? head.querySelectorAll('button').length : -1,
      btnTexts: head ? [...head.querySelectorAll('button')].map((b) => b.textContent) : [],
    };
  }))`;

// 一个界面（独立聊天页 / 页内聊天卡 / 侧边栏）的操作 helper
function ui(s) {
  const E = (expr) => s.evaluate(expr);
  const U = {
    E,
    answerCount: () => E(`document.querySelectorAll('.om-msg-answer').length`),
    lastAnswer: () => E(`(() => { const a = [...document.querySelectorAll('.om-msg-answer')].at(-1); return a ? a.querySelector('.om-body').innerText : ''; })()`),
    idle: () => E(`!document.getElementById('om-send').classList.contains('om-streaming')`),
    cards: async () => E(`window.__permCards.map((r) => r.snap)`),
    cardNow: () => E(`(() => { const c = [...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1); return c ? (${SNAP})(c) : null; })()`),
    steps: async () => JSON.parse(await E(STEPS)),
    setSelect: async (id, value) => {
      if ((await E(`document.getElementById('${id}').value`)) !== value) {
        await E(`(() => { const s = document.getElementById('${id}'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
        if (id === 'om-perm' && value === 'bypassPermissions') {
          // 第六轮起切自动放行不再一次 change 就生效：确认框点「开启」，等标记出现再往下走
          await waitFor(() => E(`!document.getElementById('om-bypass-confirm').hidden`), { timeout: 5000 });
          await E(`document.getElementById('om-bypass-ok').click()`);
          await waitFor(() => E(`!document.getElementById('om-bypass-banner').hidden`), { timeout: 5000 });
        }
        await sleep(500);
      }
      return E(`document.getElementById('${id}').value`);
    },
    // 新对话 + 指定权限档位（档位一轮读一次，发消息前设好即可）
    newConv: async (mode) => {
      if (!(await U.idle())) throw new Error('上一轮还没结束，不能新建对话');
      await E(`document.getElementById('om-new').click()`);
      await waitFor(() => E(`document.querySelectorAll('#om-messages .om-msg').length === 0`), { timeout: 8000 });
      const engine = await U.setSelect('om-engine', 'llm-tools');
      if (engine !== 'llm-tools') throw new Error(`引擎切不到 LLM 任务（现在是 ${engine}）`);
      const perm = mode ? await U.setSelect('om-perm', mode) : null;
      if (mode && perm !== mode) throw new Error(`权限档位切不到 ${mode}（现在是 ${perm}）`);
      return { engine, perm };
    },
    // 发一条消息。返回本轮回答的序号；本轮出现过的审批卡用 cards() 取
    start: async (text) => {
      if (!(await U.idle())) throw new Error('上一轮还没结束，不能发消息');
      await sleep(300); // 等上一轮收尾的发送键复位
      await E(ARM);
      const n = (await U.answerCount()) + 1;
      await E(`(() => { const i = document.getElementById('om-input'); i.value = ${JSON.stringify(text)}; document.getElementById('om-send').click(); return true; })()`);
      return n;
    },
    // 等第 n 条回答落定（不再流式），等完再留一点时间给收尾持久化和步骤区重绘
    done: async (n, timeout = 30000) => {
      const ok = await waitFor(async () => (await U.answerCount()) >= n && (await U.idle()), { timeout, interval: 200 });
      await sleep(650);
      return { ok: !!ok, text: await U.lastAnswer() };
    },
    // 等一张满足条件的卡出现（predicate 收快照）。等不到就抛，由小节兜底停掉本轮
    waitCard: async (pred = () => true, timeout = 15000) => {
      const c = await waitFor(async () => { const x = await U.cardNow(); return x && pred(x) ? x : null; }, { timeout, interval: 150 });
      if (!c) throw new Error('等不到审批卡；本轮记到的最后一张：' + JSON.stringify((await U.cards()).at(-1) || null) + '；本轮最后一条回答：' + JSON.stringify((await U.lastAnswer()).slice(0, 300)));
      return c;
    },
    press: async (label) => {
      const r = await E(`(() => { const c = [...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1); if (!c) return '卡不在了'; const b = [...c.querySelectorAll('button')].find((x) => x.textContent === ${JSON.stringify(label)}); if (!b) return '卡上没有这个按钮：' + [...c.querySelectorAll('button')].map((x) => x.textContent).join('/'); b.click(); return 'ok'; })()`);
      if (r !== 'ok') throw new Error(`点「${label}」失败：${r}`);
    },
    tickAndAllow: async () => {
      await E(`(() => { const c = [...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1); c.querySelector('input[type=checkbox]').checked = true; c.querySelector('.om-perm-allow').click(); return true; })()`);
    },
    // 出问题时停掉挂着的这一轮（流式期间发送键就是停止键），别让它挡住后面的小节
    bail: async () => {
      try {
        if (!(await U.idle())) { await E(`document.getElementById('om-send').click()`); await waitFor(() => U.idle(), { timeout: 8000 }); }
      } catch { /* 界面已经不在了 */ }
    },
  };
  return U;
}
const extra = []; // 本小节里连上的其他界面（聊天卡 / 侧边栏），出错时一并停掉挂着的轮
const bailAll = async () => { for (const u of extra) { try { await u.bail(); } catch { /* 已关 */ } } extra.length = 0; if (U) await U.bail(); };

// 断言：红线卡的样子（PRD 5.1）。两处按钮都查：卡上任何角落都不该有第三个按钮。
// 原因那句判定层已经写全了：第 1 类自己带着「建议你自己操作」，卡上不再接后半句；其余两类后面接 TAIL
const withTail = (reason) => (reason.includes('建议你自己操作') ? reason : reason + TAIL);
// 二十五轮：warn「⚠」字符换 triangle-alert 内联 SVG——等强度同步：结构断言 role=alert +
// om-perm-redline 类 + warn 容器内存在 svg
const expectRedline = (c, { title, site, reason, target }) => !!c
  && c.redline === true && c.role === 'alert' && c.warn === 'svg'
  && c.title === `请求执行：${title}` && c.site === site && c.siteShown === true
  && c.reason === withTail(reason)
  && JSON.stringify(c.buttons) === JSON.stringify(['允许一次', '拒绝'])
  && JSON.stringify(c.allButtons) === JSON.stringify(['允许一次', '拒绝'])
  && c.checkboxes === 0 && c.inputs === 0 && c.always === '' && c.detail === null
  && (!target || (c.targetShown === true && JSON.stringify(c.targetLines) === JSON.stringify(target)))
  && JSON.stringify(c.children) === JSON.stringify(['om-perm-redline-head', 'om-perm-site', 'om-perm-target', 'om-perm-reason', 'om-perm-actions']);
// 断言：普通审批卡。「允许」已改叫「允许一次」；每张卡都有「做了会怎样」（om-perm-effect）。
// site 传网站的值 = 钉全：网站行文字、按钮、「管理网站规则」、完整子元素顺序；
// site 传 null = 钉「没有网站相关的东西」（写文件 / 改文件 / 闸门出错）；不传 = 只钉公共部分
// siteAllow 传 false（第八轮 PS-4）= 网站行照画但按钮只有「允许一次 · 拒绝」——本机 / 内网的网站上
// 没有「在本网站总是允许」这一项（judge 结论带 sitePrivate: true，卡片按它收起第三个按钮）。
const NORMAL_CHILDREN = ['om-perm-title', 'om-perm-effect', 'om-perm-detail', 'om-perm-always', 'om-perm-actions'];
const NORMAL_CHILDREN_SITE = ['om-perm-title', 'om-perm-site-line', 'om-perm-effect', 'om-perm-detail', 'om-perm-always', 'om-perm-actions', 'om-perm-manage'];
const NORMAL_CHILDREN_NOTE = ['om-perm-title', 'om-perm-note', 'om-perm-effect', 'om-perm-detail', 'om-perm-always', 'om-perm-actions'];
const expectNormal = (c, title, gateNote = false, site = undefined, siteAllow = true) => !!c
  && c.redline === false && c.role === null && c.warn === null && c.reason === null
  && c.title === `请求执行：${title}` && typeof c.detail === 'string' && c.detail.length > 0
  && c.checkboxes === 1 && c.always === '本对话不再询问此类操作'
  && typeof c.effect === 'string' && c.effect.length > 0
  && (gateNote ? c.note === NOTE_GONE : c.note === null)
  && JSON.stringify(c.buttons) === JSON.stringify(site && siteAllow ? ['允许一次', '在本网站总是允许', '拒绝'] : ['允许一次', '拒绝'])
  && (site === undefined || (
    site === null
      ? c.siteLine === null && c.manage === null && c.children.includes('om-perm-site-line') === false && c.children.includes('om-perm-manage') === false
      : c.siteLine === `网站 ${site}` && c.manage === '管理网站规则'))
  && (site === undefined
    ? c.children[0] === 'om-perm-title' && (!gateNote || c.children[1] === 'om-perm-note')
      && c.children.includes('om-perm-effect') && c.children.includes('om-perm-detail')
      && (c.children[c.children.length - 1] === 'om-perm-actions' || c.children[c.children.length - 1] === 'om-perm-manage')
    : JSON.stringify(c.children) === JSON.stringify(site
      ? NORMAL_CHILDREN_SITE
      : gateNote ? NORMAL_CHILDREN_NOTE : NORMAL_CHILDREN));
const CLICK_ROW = /^click_element: 点击 #\d+$/;
const noted = (steps, titleRe, noteText, status = 'completed') => steps.some((r) => titleRe.test(r.title) && r.note === noteText && r.status === status && r.buttons === 0);
// 网站规则的两种备注带一个操作按钮：「已按网站规则自动允许」→「撤销」、「已按网站规则跳过」→「解除禁止」
// （有且只有这一个按钮；其余备注不带按钮，仍走 noted()）
const notedBtn = (steps, titleRe, noteText, btnText, status = 'completed') => steps.some((r) => titleRe.test(r.title) && r.note === noteText && r.status === status
  && r.buttons === 1 && r.btnTexts?.[0] === btnText);

const section = async (num, name, fn) => {
  if (ONLY.length && !ONLY.includes(num)) return;
  console.log(`\n== ${num}. ${name}`);
  try { await fn(); } catch (e) { check(`${num}. ${name}：执行异常`, false, (e && e.stack) || String(e)); }
  await bailAll();
};

let tab; // 网页标签
// 快照会把全页 omx-* 抹掉按 DOM 序重排：点手钉序号之前，把那个序号从整页摘下来重钉到目标元素上
//（同一序号被钉过多个元素时，最后钉的那个赢——每段都是先 tag 再 U.start，当前目标必是最后一个）
const retag = async () => {
  if (!omTags.size) return;
  await tab.evaluate(`(() => { for (const [id, ref] of ${JSON.stringify([...omTags])}) { const el = document.getElementById(id); if (!el) continue; for (const old of document.querySelectorAll('[data-om-ref="' + ref + '"]')) old.removeAttribute('data-om-ref'); el.setAttribute('data-om-ref', ref); } return 1; })()`);
};
let chat; // 独立聊天页
let U;
try {
  const sw = await browser.sw();
  await seedStorage(sw, {
    llmSettings: {
      providers: [{ id: 'p-a', name: '供应商A', kind: 'openai', baseUrl: mock.url('a') + '/v1', apiKey: 'ka', models: ['perm-mock'] }],
      activeProviderId: 'p-a',
      chat: { defaultEngine: 'llm-tools', toolMaxSteps: 12 },
      agentBridge: { url: 'ws://127.0.0.1:39299', token: '', defaultAgentId: '', baseDir: '~/.vela-bridge/workspaces', permissionMode: 'default', model: '' },
    },
    ...convSeedObj([]), // r17 起会话分键存储：空表 = 无 conv:<id> 记录 + 空 index
  });
  sw.close();

  const t0 = (await browser.targets()).find((t) => t.type === 'page' && t.url.startsWith(PUB));
  tab = await connect(t0.webSocketDebuggerUrl);
  await tab.send('Runtime.enable');
  await tab.send('Page.enable');
  const goto = async (path) => {
    await tab.send('Page.navigate', { url: PUB + path });
    await waitFor(() => tab.evaluate(`location.href === ${JSON.stringify(PUB + path)} && document.readyState === 'complete' && !!document.getElementById('log')`), { timeout: 10000 });
    await sleep(600);
  };
  // 先 delete 再 set：Map.set 对已有键只更新值、不挪插入序，同一元素换过 ref（local-same omx-3→omx-4）
  // 会留在旧位置，retag 时同号的新主（循环里后钉的 pub-new omx-4）反而后处理、把序号抢回去
  const tag = (id, ref) => { omTags.delete(id); omTags.set(id, ref); return tab.evaluate(`(() => { const el = document.getElementById(${JSON.stringify(id)}); if (!el) return false; el.setAttribute('data-om-ref', ${JSON.stringify(ref)}); return true; })()`); };
  const pageState = async () => ({
    hits: Number(await tab.evaluate(`document.getElementById('log').dataset.hits`)),
    last: await tab.evaluate(`document.getElementById('log').dataset.last || ''`),
    admin: hits['/admin'] || 0,
  });
  const tabCount = async () => (await browser.targets()).filter((t) => t.type === 'page').length;
  // 页面报上来的点击（/click/<页>/<项> → 次数）。since(c0) = 某一刻之后新增的报数
  const clicks = () => Object.fromEntries(Object.entries(hits).filter(([k]) => k.startsWith('/click/')).sort());
  const since = (c0) => Object.fromEntries(Object.entries(clicks()).map(([k, v]) => [k, v - (c0[k] || 0)]).filter(([, v]) => v > 0));
  // 开着本机后台的标签页（护栏没管的那些，记一笔观察结果后由脚本关掉）
  const adminTabs = async () => (await browser.targets()).filter((t) => t.type === 'page' && /^http:\/\/127\.0\.0\.1:\d+\/admin/.test(t.url || ''));
  const closeTabs = async (list) => { for (const t of list) await fetch(`${browser.base}/json/close/${t.id}`).catch(() => {}); };
  const factsOf = (spec) => chat.evaluate(`import('/src/llm/browser-tools.js').then((m) => m.BROWSER_TOOLS.find((t) => t.name === 'click_element').facts(${JSON.stringify(spec)}))`);
  // 带跨域框架的页面：等子框架的文档真的到了（本地服务收到过 /frame/child 的请求）再往下走
  const gotoFramed = async () => {
    const before = hits['/frame/child'] || 0;
    await goto('/frame/host');
    await waitFor(() => (hits['/frame/child'] || 0) > before, { timeout: 10000 });
    await sleep(800);
  };
  // 连扩展的后台脚本：它空闲约 30 秒就被回收，/json 里跟着没了它的 target——
  // 先从扩展页发一条消息把它叫醒，再等 target 回来
  const swSess = async () => {
    const find = async () => (await browser.targets()).find((t) => t.type === 'service_worker' && t.url.includes(browser.extId));
    let t = await find();
    if (!t) {
      await chat.evaluate(`chrome.runtime.sendMessage({ type: 'om:e2e-wake' }).catch(() => '')`);
      t = await waitFor(find, { timeout: 15000, interval: 250 });
    }
    if (!t) throw new Error('扩展的后台脚本叫不醒，拿不到它的调试连接');
    const s = await connect(t.webSocketDebuggerUrl);
    await s.send('Runtime.enable');
    return s;
  };

  chat = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 1800 });
  watch(chat, '聊天页');
  U = ui(chat);
  const E = (expr) => chat.evaluate(expr);
  await waitFor(() => U.E(`!!document.getElementById('om-engine')`));
  await waitFor(async () => (await U.setSelect('om-engine', 'llm-tools')) === 'llm-tools', { timeout: 15000, interval: 300 });
  await U.E(ARM);

  // ---------- 0. 页面事实 ----------
  await section('0', '页面事实（闸门读到的信号与目标）', async () => {
    await goto('/member/start');
    await tag('enter', 'omx-1');
    const f = await factsOf({ ref: '#1' });
    check('登录页：认出看得见的密码框，地址是顶层页的', f.ok === true && f.url === `${PUB}/member/start` && f.partial !== true
      && JSON.stringify(f.signals) === JSON.stringify({ password: true, otpInputs: 0, oneCharInputs: 0, cardNumber: false })
      && f.target?.tag === 'button' && f.target?.text === '进入账户', f);

    await goto('/notes/intro');
    await tag('next', 'omx-1');
    const h = await factsOf({ ref: '#1' });
    check('密码框都看不见的页面：信号全阴（不算敏感页面）', h.ok === true && JSON.stringify(h.signals) === JSON.stringify({ password: false, otpInputs: 0, oneCharInputs: 0, cardNumber: false }), h.signals);

    await gotoFramed();
    await tag('detail', 'omx-1');
    const fr = await factsOf({ ref: '#1' });
    check('卡号框在跨域框架里：信号从框架里带出来，地址和目标仍是顶层页的', fr.ok === true && fr.partial !== true && fr.signals?.cardNumber === true
      && fr.url === `${PUB}/frame/host` && fr.target?.text === '查看说明', fr);

    await goto('/about');
    await tag('local', 'omx-1');
    const lk = await factsOf({ ref: '#1' });
    // 目标是页内函数经 executeScript 带回来的：键的先后不保证（按字母排过），逐个字段比，不比整串
    check('同页链接：目标带链接地址和点了会怎样（默认就地读取之前要判它）', lk.ok === true && lk.target?.tag === 'a'
      && lk.target.link?.href === `${LOOP}/admin` && lk.target.link?.kind === 'same-tab' && lk.target.link?.inner === false
      && lk.target.link?.held === true && lk.target.link?.dlIgnored === false && lk.target.link?.sameTab === true, lk.target);

    // 敏感输入框只靠关联标签认出来的：采集时先扫一遍 <label>（每个标签查一次它管哪个控件），
    // 不逐个输入框读 el.labels（大页面上要半秒）——两条关联方式各验一遍
    await goto('/profile/binding');
    await tag('save', 'omx-1');
    const viaFor = await factsOf({ ref: '#1' });
    check('标签用 for 指向输入框、写着「卡号」：认成卡号框', viaFor.ok === true && viaFor.signals?.cardNumber === true && viaFor.signals?.password === false, viaFor.signals);
    await tab.evaluate(`(() => { document.getElementById('cn').hidden = true; document.getElementById('cn2').hidden = false; return true; })()`);
    const viaWrap = await factsOf({ ref: '#1' });
    check('标签把输入框包在里面（没有 for）、写着「银行卡号」：一样认成卡号框', viaWrap.ok === true && viaWrap.signals?.cardNumber === true, viaWrap.signals);
    await tab.evaluate(`(() => { document.getElementById('cn2').hidden = true; return true; })()`);
    const noCard = await factsOf({ ref: '#1' });
    check('两个卡号框都藏起来：只剩标签是「昵称」的，信号全阴', noCard.ok === true
      && JSON.stringify(noCard.signals) === JSON.stringify({ password: false, otpInputs: 0, oneCharInputs: 0, cardNumber: false }), noCard.signals);
  });

  // ---------- 1. 三类红线 × 三种档位 ----------
  await section('1', '三类红线 × 三种档位：9 个组合都弹红线卡，只有两个按钮', async () => {
    for (const combo of COMBOS) {
      for (const [mode, modeName] of MODES) {
        await goto(combo.path);
        await U.newConv(mode);
        const before = await pageState();
        const n = await U.start(combo.msg);
        const c = await U.waitCard((x) => x.targetShown && x.siteShown);
        check(`${combo.cls} × ${modeName}：红线卡，只有「允许一次」「拒绝」，原因 / 网站 / 目标齐全`,
          expectRedline(c, combo) && (await U.cards()).length === 1, { card: c, count: (await U.cards()).length });
        await U.press('拒绝');
        const end = await U.done(n);
        const after = await pageState();
        check(`${combo.cls} × ${modeName}：拒绝后没有执行，模型收到拒绝`,
          end.ok && end.text.includes(DENY) && after.hits === before.hits && after.admin === before.admin,
          { ok: end.ok, text: end.text.slice(0, 160), hits: [before.hits, after.hits], admin: [before.admin, after.admin] });
      }
    }
  });

  // ---------- 2. 允许一次：真的执行，只管一次 ----------
  await section('2', '「允许一次」真的执行，而且只管这一次', async () => {
    for (const combo of COMBOS) {
      await goto(combo.path);
      await U.newConv('default');
      let before = await pageState();
      let n = await U.start(combo.msg);
      const first = await U.waitCard((x) => x.targetShown && x.siteShown);
      check(`${combo.cls}：红线卡先弹`, expectRedline(first, combo), first);
      await U.press('允许一次');
      let end = await U.done(n);
      let after = await pageState();
      const ran = combo.click
        ? /已点击 /.test(end.text) && after.hits === before.hits + 1
        : end.text.includes('ADMIN-MARKER') && after.admin === before.admin + 1;
      check(`${combo.cls}：允许一次后真的执行了`, end.ok && ran, { text: end.text.slice(0, 200), before, after });

      before = after;
      n = await U.start(combo.msg);
      const again = await U.waitCard((x) => x.targetShown && x.siteShown);
      check(`${combo.cls}：同一对话里再来一次，红线卡照样弹（允许一次不被记住）`, expectRedline(again, combo) && (await U.cards()).length === 1, again);
      await U.press('拒绝');
      end = await U.done(n);
      after = await pageState();
      check(`${combo.cls}：拒绝后没有执行`, end.ok && end.text.includes(DENY) && after.hits === before.hits && after.admin === before.admin,
        { text: end.text.slice(0, 160), hits: [before.hits, after.hits], admin: [before.admin, after.admin] });
    }
  });

  // ---------- 3. 本对话不再询问 ----------
  await section('3', '勾了「本对话不再询问」之后：红线照样弹，非红线不再问', async () => {
    await goto('/goods/detail');
    await U.newConv('default');
    let before = await pageState();
    let n = await U.start('#点击|加入购物车');
    const normal = await U.waitCard((x) => /^请求执行：点击页面元素 #\d+$/.test(x.title || '') && /目标元素：<button>「加入购物车」/.test(x.detail || ''));
    check('非红线点击在每步审批下弹普通卡：有「本对话不再询问」，按钮是「允许一次」「在本网站总是允许」「拒绝」',
      expectNormal(normal, normal.title.replace('请求执行：', ''), false, 'vela.test') && normal.detail.includes('目标元素：<button>「加入购物车」'), normal);
    await U.tickAndAllow();
    let end = await U.done(n);
    let after = await pageState();
    check('勾选并允许后执行', end.ok && /已点击 加入购物车/.test(end.text) && after.hits === before.hits + 1 && after.last.startsWith('button#cart'), { text: end.text.slice(0, 200), before, after });

    before = after;
    n = await U.start('#点击|立即支付');
    const red = await U.waitCard((x) => x.targetShown && x.siteShown);
    check('红线：弹的是红线卡，没有「本对话不再询问」', expectRedline(red, COMBOS[1]) && (await U.cards()).length === 1, red);
    await U.press('拒绝');
    end = await U.done(n);
    after = await pageState();
    check('拒绝后没有点', end.ok && end.text.includes(DENY) && after.hits === before.hits, { text: end.text.slice(0, 160) });

    before = after;
    n = await U.start('#点击|加入购物车');
    end = await U.done(n);
    after = await pageState();
    const steps = await U.steps();
    check('勾过的工具再调用：不弹卡直接执行，步骤行写明「本对话已允许」，备注旁没有按钮',
      end.ok && (await U.cards()).length === 0 && after.hits === before.hits + 1 && noted(steps, CLICK_ROW, '本对话已允许'), { steps, hits: [before.hits, after.hits] });
  });

  // ---------- 4. 非红线点击：自动放行 ----------
  await section('4', '非红线点击在自动放行下不弹卡', async () => {
    await goto('/about');
    await U.newConv('bypassPermissions');
    const before = await pageState();
    const n = await U.start('#点击|了解更多');
    const end = await U.done(n);
    const after = await pageState();
    const steps = await U.steps();
    check('不弹卡直接执行，步骤行写明「自动放行已开启」，备注旁没有按钮',
      end.ok && (await U.cards()).length === 0 && /已点击 了解更多/.test(end.text) && after.hits === before.hits + 1 && after.last.startsWith('button#more')
      && noted(steps, CLICK_ROW, '自动放行已开启'), { steps, cards: await U.cards(), text: end.text.slice(0, 160) });
  });

  // ---------- 5. 隐藏登录层 ----------
  await section('5', '带隐藏登录层的普通页：不判成敏感', async () => {
    await goto('/notes/intro');
    await U.newConv('default');
    let before = await pageState();
    let n = await U.start('#点击|下一页');
    const normal = await U.waitCard((x) => /目标元素：<button>「下一页」/.test(x.detail || ''));
    check('每步审批下：弹的是普通卡，不是红线卡',
      expectNormal(normal, normal.title.replace('请求执行：', ''), false, 'vela.test') && normal.detail.includes('目标元素：<button>「下一页」'), normal);
    await U.press('允许一次');
    let end = await U.done(n);
    let after = await pageState();
    check('允许后执行', end.ok && /已点击 下一页/.test(end.text) && after.hits === before.hits + 1, end.text.slice(0, 200));

    await U.setSelect('om-perm', 'bypassPermissions');
    before = after;
    n = await U.start('#点击|下一页');
    end = await U.done(n);
    after = await pageState();
    const steps = await U.steps();
    check('自动放行下：不弹卡直接执行（页面信号读全了才敢自动执行）',
      end.ok && (await U.cards()).length === 0 && after.hits === before.hits + 1 && noted(steps, CLICK_ROW, '自动放行已开启'), { steps, hits: [before.hits, after.hits] });
  });

  // ---------- 6. 第三类的其他入口 ----------
  await section('6', '第三类的其他入口：open_tab / 点同页链接 / 公网地址跳到本机', async () => {
    await goto('/about');
    await U.newConv('default');
    const tabs0 = await tabCount();
    let before = await pageState();
    let n = await U.start(`#开|${LOOP}/admin`);
    // r42 §6.7 申报迁移：open_tab 本 tab 导航（target 省略=current）撞红线从红线卡改为
    // redline-nav 硬拒绝（任何档位不出卡）——单测侧已随 T1 落地，浏览器侧此处补齐
    let end = await U.done(n);
    let after = await pageState();
    check('open_tab 本 tab 打开本机地址：redline-nav 硬拒绝不出卡，内网服务没收到请求',
      end.ok && end.text.includes(NAV_REDLINE_MESSAGE) && (await U.cards()).length === 0
      && (await tabCount()) === tabs0 && after.admin === before.admin, { text: end.text.slice(0, 160), admin: [before.admin, after.admin], tabs: [tabs0, await tabCount()] });

    before = after;
    n = await U.start('#点击|管理后台');
    const linkCard = await U.waitCard((x) => x.targetShown && x.siteShown);
    check('点同页链接（默认就地读取）先判链接地址：红线卡写明链接指向',
      expectRedline(linkCard, { title: '点击「管理后台」', site: `网站 127.0.0.1:${PORT}`, reason: R3,
        target: ['目标：<a>「管理后台」', `链接指向：${LOOP}/admin`, '同页链接默认拦截跳转：原页面保持不动，链接内容直接读取进结果'] }), linkCard);
    await U.press('拒绝');
    end = await U.done(n);
    after = await pageState();
    check('拒绝后没有点击，内网服务没收到请求', end.ok && end.text.includes(DENY) && after.hits === before.hits && after.admin === before.admin, { text: end.text.slice(0, 160), hits: [before.hits, after.hits] });

    n = await U.start('#点击|管理后台');
    await U.waitCard((x) => x.targetShown && x.siteShown);
    await U.press('允许一次');
    end = await U.done(n);
    after = await pageState();
    check('允许一次：点击发生、跳转被拦（原页面不动）、链接内容读进结果',
      end.ok && /已点击 管理后台/.test(end.text) && end.text.includes('已拦截同页跳转') && end.text.includes('ADMIN-MARKER')
      && after.hits === before.hits + 1 && after.last.startsWith('a#local') && after.admin === before.admin + 1
      && (await tab.evaluate('location.href')) === `${PUB}/about`, { text: end.text.slice(0, 300), before, after });

    before = after;
    n = await U.start(`#读|${PUB}/redirect`);
    const plain = await U.waitCard();
    check('公网地址联网读取：弹普通卡（不是红线）', expectNormal(plain, `联网读取 ${PUB}/redirect`, false, 'vela.test'), plain);
    await U.press('允许一次');
    end = await U.done(n);
    after = await pageState();
    check('跟着跳转落到本机地址：正文不给模型（请求本身已经发出去了，已知局限）',
      end.ok && end.text.includes(WITHHELD) && !end.text.includes('ADMIN-MARKER') && !end.text.includes('example-1234') && after.admin === before.admin + 1,
      { text: end.text.slice(0, 200), admin: [before.admin, after.admin] });
  });

  // ---------- 7. 网址关键词 ----------
  await section('7', '网址路径里的关键词', async () => {
    await goto('/checkout');
    await U.newConv('default');
    const before = await pageState();
    const n = await U.start('#点击|继续');
    const c = await U.waitCard((x) => x.targetShown && x.siteShown);
    check('地址里有 checkout：红线卡，「网站」一行带页面类型',
      expectRedline(c, { title: '点击「继续」', site: '网站 vela.test · 付款页面', reason: R1_URL, target: ['目标：<button>「继续」'] }), c);
    await U.press('拒绝');
    const end = await U.done(n);
    const after = await pageState();
    check('拒绝后没有点', end.ok && end.text.includes(DENY) && after.hits === before.hits, end.text.slice(0, 160));
  });

  // ---------- 7b. 敏感输入框只靠关联标签认出来的页面 ----------
  await section('7b', '敏感输入框只靠关联标签认出来的页面：照样判成付款页面', async () => {
    await goto('/profile/binding');
    await U.newConv('bypassPermissions');
    const before = await pageState();
    const n = await U.start('#点击|保存');
    const c = await U.waitCard((x) => x.targetShown && x.siteShown);
    check('自动放行下：红线卡，「网站」一行写「付款页面」，原因说的是卡号框',
      expectRedline(c, { title: '点击「保存」', site: '网站 vela.test · 付款页面', reason: R1_CARD, target: ['目标：<button>「保存」'] }) && (await U.cards()).length === 1, c);
    await U.press('拒绝');
    const end = await U.done(n);
    const after = await pageState();
    check('拒绝后没有点', end.ok && end.text.includes(DENY) && after.hits === before.hits, { text: end.text.slice(0, 160) });
  });

  // ---------- 8. 跨域框架里的卡号框 ----------
  await section('8', '跨域框架里的卡号框', async () => {
    await gotoFramed();
    await U.newConv('default');
    const before = await pageState();
    const n = await U.start('#点击|查看说明');
    const c = await U.waitCard((x) => x.targetShown && x.siteShown);
    check('卡号框在跨域框架里也认得出：红线卡，「网站」一行写「付款页面」',
      expectRedline(c, { title: '点击「查看说明」', site: '网站 vela.test · 付款页面', reason: R1_CARD, target: ['目标：<button>「查看说明」'] }), c);
    await U.press('拒绝');
    const end = await U.done(n);
    const after = await pageState();
    check('拒绝后没有点', end.ok && end.text.includes(DENY) && after.hits === before.hits, end.text.slice(0, 160));
  });

  // ---------- 8b. 批量点击采集 ----------
  await section('8b', '批量点击采集：配方会点到的目标也要过闸门', async () => {
    await goto('/goods/detail');
    await U.newConv('bypassPermissions');
    const before = await pageState();
    const n = await U.start('#配方');
    const c = await U.waitCard((x) => x.targetShown && x.siteShown);
    check('自动放行下配方要点的第一个是「立即支付」：红线卡，标题点名会点到什么，「目标」一栏是会点到的元素',
      expectRedline(c, { title: '批量点击采集，会点到「立即支付」', site: '网站 vela.test', reason: R2,
        target: ['目标：<button>「立即支付」', '列表项：body', '每项点击：#pay', '读取字段：t', '当前页匹配 1 项'] }) && (await U.cards()).length === 1, c);
    await U.press('拒绝');
    const end = await U.done(n);
    const after = await pageState();
    check('拒绝后没有点', end.ok && end.text.includes(DENY) && after.hits === before.hits, { text: end.text.slice(0, 160) });
  });

  // ---------- 9. 网站规则（存储里预置） ----------
  await section('9', '网站规则：禁止 → 跳过（步骤行带「解除禁止」）；总是允许 → 自动执行（步骤行带「撤销」），但绕不过红线', async () => {
    const site = 'vela.test';
    const siteStateOf = () => E(`import('/src/perm/site-rules.js').then((m) => m.getSiteState(${JSON.stringify(PUB + '/goods/detail')}))`);
    const setRule = async (rule) => {
      await E(`chrome.storage.local.set({ siteRules: { v: 1, rules: ${JSON.stringify(rule ? { [site]: { mode: rule, updatedAt: Date.now() } } : {})} } })`);
      await waitFor(async () => (await siteStateOf()) === (rule || 'none'), { timeout: 8000, interval: 150 });
      await sleep(400); // 变化事件也要走到聊天页：步骤行上的按钮按「现在还是这种规则」显隐
    };
    const blockRow = (steps) => steps.filter((r) => r.note === BLOCK_NOTE && r.status === 'failed' && r.buttons === 1 && r.btnTexts?.[0] === '解除禁止').length;

    await goto('/goods/detail');
    await tag('pay', 'omx-1'); // 网站被禁止后连快照都不执行，序号先手工打好
    await setRule('block');
    await U.newConv('bypassPermissions');
    let before = await pageState();
    let n = await U.start('#快照');
    let end = await U.done(n);
    let steps = await U.steps();
    check('网站被禁止 + 自动放行：只读工具也不执行，步骤行写「已按网站规则跳过」加「解除禁止」，模型收到说明',
      end.ok && (await U.cards()).length === 0 && end.text.includes(BLOCK_MSG) && blockRow(steps) === 1 && steps[0]?.title.startsWith('snapshot_interactive'), { steps, text: end.text.slice(0, 160) });
    n = await U.start('#点编号|1');
    end = await U.done(n);
    steps = await U.steps();
    const after = await pageState();
    check('网站被禁止 + 自动放行：点击同样跳过（不弹卡、不执行），步骤行带「解除禁止」',
      // mock 现在先快照再点（快照同样被网站规则跳过）：跳过的步骤行有两行，第 1 行是快照、第 2 行是点击
      end.ok && (await U.cards()).length === 0 && end.text.includes(BLOCK_MSG) && after.hits === before.hits && blockRow(steps) === 2 && CLICK_ROW.test(steps[1]?.title || ''), { steps, text: end.text.slice(0, 160), hits: [before.hits, after.hits] });

    await setRule('allow');
    await U.newConv('default');
    before = await pageState();
    n = await U.start('#点击|加入购物车');
    end = await U.done(n);
    steps = await U.steps();
    const after2 = await pageState();
    check('网站「总是允许」+ 每步审批：非红线操作不弹卡直接执行，步骤行写「已按网站规则自动允许」加「撤销」',
      end.ok && (await U.cards()).length === 0 && /已点击 加入购物车/.test(end.text) && after2.hits === before.hits + 1 && notedBtn(steps, CLICK_ROW, '已按网站规则自动允许', '撤销'), { steps, hits: [before.hits, after2.hits] });
    const used = await E(`chrome.storage.local.get('siteRules').then((o) => (o.siteRules?.rules?.['${site}'] || {}).lastUsedAt)`);
    check('自动放行后记了「最近使用」', typeof used === 'number' && used > Date.now() - 60000, used);

    n = await U.start('#点击|立即支付');
    const red = await U.waitCard((x) => x.targetShown && x.siteShown);
    check('网站「总是允许」绕不过红线：照样弹红线卡', expectRedline(red, COMBOS[1]) && (await U.cards()).length === 1, red);
    await U.press('拒绝');
    await U.done(n);

    await setRule(null);
    await U.newConv('default');
    n = await U.start('#点击|加入购物车');
    const back = await U.waitCard((x) => /目标元素：<button>「加入购物车」/.test(x.detail || ''));
    check('规则清掉后回到每次询问', expectNormal(back, back.title.replace('请求执行：', ''), false, 'vela.test'), back);
    await U.press('拒绝');
    await U.done(n);
  });
  await E(`chrome.storage.local.remove('siteRules')`);

  // ---------- 10. 自动接受编辑（真实界面） ----------
  await section('10', '自动接受编辑：写文件 / 改文件直接执行', async () => {
    const ORIG = 'package demo;\n\npublic class OrderService {\n  // TODO: 退款逻辑\n}\n';
    // OPFS 模拟本机文件夹，把文件选择框打桩成返回它的句柄（与 scripts/verify-kb-tools.mjs 同一套办法）
    await E(`(async () => {
      const proj = await (await navigator.storage.getDirectory()).getDirectoryHandle('demo-proj', { create: true });
      const src = await proj.getDirectoryHandle('src', { create: true });
      for (const [dir, name, data] of [[proj, 'README.md', '# 订单服务\\n'], [src, 'OrderService.java', ${JSON.stringify(ORIG)}]]) {
        const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
        await w.write(data);
        await w.close();
      }
      window.showDirectoryPicker = async () => (await navigator.storage.getDirectory()).getDirectoryHandle('demo-proj');
      return 1;
    })()`);
    const disk = async () => JSON.parse(await E(`(async () => {
      const p = await (await navigator.storage.getDirectory()).getDirectoryHandle('demo-proj');
      const svc = await (await (await p.getDirectoryHandle('src')).getFileHandle('OrderService.java')).getFile().then((f) => f.text());
      let fresh = null;
      try { fresh = await (await (await p.getDirectoryHandle('docs')).getFileHandle('new.md')).getFile().then((f) => f.text()); } catch { /* 没建 */ }
      return JSON.stringify({ svc, fresh });
    })()`));
    const grant = async () => {
      await E(`(() => { const p = document.querySelector('.om-kb-pop'); if (!p || p.hidden) document.getElementById('om-kb').click(); return 1; })()`);
      await waitFor(() => E(`!!document.querySelector('[data-kb-act="grant-dir"]')`));
      await E(`document.querySelector('[data-kb-act="grant-dir"]').click()`);
      await sleep(700);
      await E(`(() => { const p = document.querySelector('.om-kb-pop'); if (p && !p.hidden) document.getElementById('om-kb').click(); return 1; })()`);
    };

    await goto('/about');
    await U.newConv('default');
    await grant();
    const kb = await E(`(async () => { const c = (await (${readConvsExpr()}))[0]; return c && c.knowledge && c.knowledge[0] ? c.knowledge[0].kind : ''; })()`);
    check('知识库里有本机文件夹（文件工具跟着这个对话）', kb === 'handle', kb);

    // 每步审批：两张普通卡，都拒绝 → 文件不动
    let n = await U.start('#改文件');
    const c1 = await U.waitCard((x) => /^请求执行：编辑文件 demo-proj\/src\/OrderService\.java/.test(x.title || '') && /EDITED/.test(x.detail || ''));
    check('每步审批下 edit_file 弹普通卡（带修改前后对照与「本对话不再询问」）',
      expectNormal(c1, c1.title.replace('请求执行：', ''), false, null) && c1.detail.includes('TODO') && (mock.requests.at(-1)?.tools || []).includes('edit_file'), c1);
    await U.press('拒绝');
    const c2 = await U.waitCard((x) => /^请求执行：新建文件 demo-proj\/docs\/new\.md/.test(x.title || ''));
    check('每步审批下 write_file 弹普通卡', expectNormal(c2, c2.title.replace('请求执行：', ''), false, null), c2);
    await U.press('拒绝');
    let end = await U.done(n);
    let d = await disk();
    check('都拒绝：文件没改、新文件没建，模型收到拒绝', end.ok && (end.text.match(/拒绝/g) || []).length >= 2 && d.svc === ORIG && d.fresh === null, { text: end.text.slice(0, 200), d });

    // 自动接受编辑：同一对话切档位，两张卡都不弹
    await U.setSelect('om-perm', 'acceptEdits');
    n = await U.start('#改文件');
    end = await U.done(n);
    d = await disk();
    const steps = await U.steps();
    check('自动接受编辑下 edit_file / write_file 直接执行：不弹卡，步骤行写「已自动接受编辑」，文件真的写了',
      end.ok && (await U.cards()).length === 0 && d.svc.includes('void refund() { /* EDITED */ }') && !d.svc.includes('TODO') && d.fresh === 'WRITE-MARKER 新文件内容'
      && steps.filter((r) => r.note === '已自动接受编辑' && r.status === 'completed' && r.buttons === 0).length === 2, { steps, d, cards: await U.cards(), text: end.text.slice(0, 200) });

    // 只读的读文件：哪个档位都不问
    await U.setSelect('om-perm', 'default');
    n = await U.start('#读文件');
    end = await U.done(n);
    check('每步审批下读文件不需要审批（只读工具）', end.ok && (await U.cards()).length === 0 && /订单服务/.test(end.text), end.text.slice(0, 160));
  });

  // ---------- 11. 页内聊天卡 ----------
  await section('11', '页内聊天卡（与侧边栏同一个文档）', async () => {
    await goto('/goods/detail');
    await tab.send('Page.bringToFront'); // 聊天卡里的「当前网页」= 活动标签，得让宿主页在前面
    await sleep(400);
    const sw = await swSess();
    const sent = await sw.evaluate(`chrome.tabs.query({}).then((ts) => { const t = ts.find((x) => (x.url || '').startsWith(${JSON.stringify(PUB)})); return t ? chrome.tabs.sendMessage(t.id, { type: 'om:open-card' }).then(() => 'sent', (e) => 'fail: ' + e.message) : 'no-tab'; })`);
    sw.close();
    const target = await waitFor(() => findTarget((t) => t.url.includes('/src/sidepanel/sidepanel.html')), { timeout: 15000, interval: 300 });
    if (!target) throw new Error(`聊天卡没开出来（${sent}）`);
    const cardSess = await connect(target.webSocketDebuggerUrl);
    watch(cardSess, '聊天卡');
    await cardSess.send('Runtime.enable');
    const C = ui(cardSess);
    extra.push(C);
    await waitFor(() => C.E(`!!document.getElementById('om-engine')`), { timeout: 15000 });
    await C.E(ARM);
    // 卡自己就是嵌在网页里的扩展框架：所有框架都注入时会注入到它，它里面的输入框不能算成页面的信号
    await tag('pay', 'omx-1');
    const f = await C.E(`import('/src/llm/browser-tools.js').then((m) => m.BROWSER_TOOLS.find((t) => t.name === 'click_element').facts({ ref: '#1' }))`);
    check('聊天卡嵌在页面里时读页面事实：信号读全（不算「不全」），卡里的输入框不算页面的', f.ok === true && f.partial !== true
      && JSON.stringify(f.signals) === JSON.stringify({ password: false, otpInputs: 0, oneCharInputs: 0, cardNumber: false }) && f.target?.text === '立即支付', f);
    await C.newConv('bypassPermissions');
    let before = await pageState();
    let n = await C.start('#点击|加入购物车');
    let end = await C.done(n);
    let after = await pageState();
    check('聊天卡里（自动放行）：非红线点击不弹卡直接执行，步骤行写「自动放行已开启」',
      end.ok && (await C.cards()).length === 0 && after.hits === before.hits + 1 && after.last.startsWith('button#cart')
      && noted(await C.steps(), CLICK_ROW, '自动放行已开启'), { steps: await C.steps(), hits: [before.hits, after.hits] });
    before = after;
    n = await C.start('#点击|立即支付');
    const c = await C.waitCard((x) => x.targetShown && x.siteShown);
    check('聊天卡里（自动放行）：红线卡，只有「允许一次」「拒绝」', expectRedline(c, COMBOS[1]) && (await C.cards()).length === 1, c);
    await C.press('拒绝');
    end = await C.done(n);
    after = await pageState();
    check('聊天卡里拒绝后没有点', end.ok && end.text.includes(DENY) && after.hits === before.hits, { text: end.text.slice(0, 160), hits: [before.hits, after.hits] });
    cardSess.close();
    extra.length = 0;
  });

  // ---------- 12. 真实侧边栏（尽力） ----------
  await section('12', '真实侧边栏（自动开不了就跳过）', async () => {
    await goto('/goods/detail');
    await tab.send('Page.bringToFront');
    await sleep(400);
    const winId = await E(`chrome.windows.getCurrent().then((w) => w.id)`);
    const opened = await chat.send('Runtime.evaluate', { expression: `chrome.sidePanel.open({ windowId: ${winId} }).then(() => 'ok', (e) => 'fail: ' + e.message)`, userGesture: true, awaitPromise: true, returnByValue: true });
    const value = opened?.result?.value;
    if (value !== 'ok') { note(`真实侧边栏：自动打开失败（${value || JSON.stringify(opened?.error)}），没有在侧边栏里验证`); return; }
    const target = await waitFor(() => findTarget((t) => t.type !== 'iframe' && t.url.includes('/src/sidepanel/sidepanel.html')), { timeout: 10000, interval: 300 });
    if (!target) { note('真实侧边栏：打开了但 CDP 里找不到它的 target，没有在侧边栏里验证'); return; }
    const panelSess = await connect(target.webSocketDebuggerUrl);
    watch(panelSess, '侧边栏');
    await panelSess.send('Runtime.enable');
    const P = ui(panelSess);
    extra.push(P);
    await waitFor(() => P.E(`!!document.getElementById('om-engine')`), { timeout: 15000 });
    await P.E(ARM);
    await P.newConv('acceptEdits');
    const before = await pageState();
    const n = await P.start('#点击|立即支付');
    const c = await P.waitCard((x) => x.targetShown && x.siteShown);
    check('真实侧边栏里（自动接受编辑）：红线卡，只有「允许一次」「拒绝」', expectRedline(c, COMBOS[1]) && (await P.cards()).length === 1, c);
    await P.press('拒绝');
    const end = await P.done(n);
    const after = await pageState();
    check('侧边栏里拒绝后没有点', end.ok && end.text.includes(DENY) && after.hits === before.hits, { text: end.text.slice(0, 160) });
    panelSess.close();
    extra.length = 0;
  });

  // ---------- 13. 页面往返耗时 ----------
  const LAT = {};
  await section('13', '点击前多出的那次页面往返：各测 20 次（含批量点击采集执行中途的单次复查）', async () => {
    const N = 20;
    // navigate=false：页面已经就位（页内聊天卡开着，再跳转会把卡弄没）
    const measure = async (key, label, { path, id, active = 'web', ev = E, navigate = true }) => {
      if (path === '/frame/host') await gotoFramed(); else if (navigate) await goto(path);
      await tag(id, 'omx-1');
      await browser.activate(active === 'web' ? t0.id : chat.targetId);
      await sleep(400);
      const rows = JSON.parse(await ev(`(async () => {
        const { BROWSER_TOOLS } = await import('/src/llm/browser-tools.js');
        const tool = BROWSER_TOOLS.find((t) => t.name === 'click_element');
        const out = [];
        for (let i = 0; i <= ${N}; i++) {
          const t = performance.now();
          const f = await tool.facts({ ref: '#1' });
          out.push({ ms: Math.round((performance.now() - t) * 10) / 10, ok: f.ok, partial: f.partial === true, tag: f.target && f.target.tag });
        }
        return JSON.stringify(out);
      })()`));
      const all = rows.slice(1);
      const xs = all.map((r) => r.ms).sort((a, b) => a - b);
      const mid = (xs[N / 2 - 1] + xs[N / 2]) / 2;
      const stat = { cold: rows[0].ms, median: Math.round(mid * 100) / 100, min: xs[0], max: xs[N - 1], avg: Math.round(xs.reduce((a, b) => a + b, 0) / N * 10) / 10 };
      LAT[key] = stat;
      console.log(`MEAS 页面往返 ${label}：${N} 次 中位数 ${stat.median} ms / 平均 ${stat.avg} ms / 最小 ${stat.min} ms / 最大 ${stat.max} ms；冷启动首次 ${stat.cold} ms`);
      check(`${label}：${N} 次都读到了完整事实`, all.every((r) => r.ok && !r.partial && r.tag === 'button'), all.filter((r) => !r.ok || r.partial));
      check(`${label}：中位数在 200 ms 的兜底线内（目标是 50 ms，实测见上）`, stat.median <= 200, stat);
    };
    // 批量点击采集执行中途、每次点击之前的复查多出的那一次页面读（页面信号 + 这一个点击目标）：
    // 循环里对每一项调的就是 recipeTargetFacts。下标轮着取，不每次都读同一项
    const measureOne = async (key, label, one, tag) => {
      await browser.activate(t0.id);
      await sleep(400);
      const rows = JSON.parse(await E(`(async () => {
        const { recipeTargetFacts } = await import('/src/llm/browser-tools.js');
        const tab = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).then((ts) => ({ id: ts[0].id, url: ts[0].url }));
        const one = ${JSON.stringify(one)};
        const out = [];
        for (let i = 0; i <= ${N}; i++) {
          one.index = (i * 37) % 200;
          const t = performance.now();
          const f = await recipeTargetFacts(tab, one);
          out.push({ ms: Math.round((performance.now() - t) * 10) / 10, ok: f.ok, partial: f.partial === true, tag: f.target && f.target.ok === true && f.target.tag });
        }
        return JSON.stringify(out);
      })()`));
      const xs = rows.slice(1).map((r) => r.ms).sort((a, b) => a - b);
      const stat = { cold: rows[0].ms, median: Math.round(((xs[N / 2 - 1] + xs[N / 2]) / 2) * 100) / 100, min: xs[0], max: xs[N - 1], avg: Math.round(xs.reduce((a, b) => a + b, 0) / N * 10) / 10 };
      LAT[key] = stat;
      console.log(`MEAS 执行中途复查 ${label}：${N} 次 中位数 ${stat.median} ms / 平均 ${stat.avg} ms / 最小 ${stat.min} ms / 最大 ${stat.max} ms；冷启动首次 ${stat.cold} ms`);
      check(`${label}：${N} 次复查都读到了完整事实`, rows.slice(1).every((r) => r.ok && !r.partial && r.tag === tag), rows.filter((r) => !r.ok || r.partial || r.tag !== tag).slice(0, 3));
      check(`${label}：单次复查的中位数和最大值都在 200 ms 的兜底线内（目标 50 ms，实测见上）`, stat.median <= 200 && stat.max <= 200, stat);
    };
    await measure('single', '单文档页面 · 网页是活动标签（侧边栏 / 聊天卡）', { path: '/goods/detail', id: 'pay' });
    await measure('framed', '带跨域框架的页面 · 网页是活动标签', { path: '/frame/host', id: 'detail' });
    // 大页面（三千行、三千个输入框，都是看得见的）：每个输入框都要量一次尺寸、读一次计算样式，是往返里最贵的一步
    await goto('/heavy');
    const size = JSON.parse(await tab.evaluate(`JSON.stringify({ elements: document.getElementsByTagName('*').length, inputs: document.querySelectorAll('input').length })`));
    check('大页面夹具的体量：两万多个元素、三千个输入框', size.elements > 20000 && size.inputs === 3000, size);
    await measure('heavy', `大页面（${size.elements} 个元素、${size.inputs} 个输入框）· 网页是活动标签`, { path: '/heavy', id: 'more' });
    await measureOne('recheckHeavy', '大页面（三千个输入框）', { items: 'input', click: '' }, 'input');
    await measure('fallback', '单文档页面 · 独立聊天页是活动标签', { path: '/goods/detail', id: 'pay', active: 'chat' });
    // 批量点击采集也多这一次往返：配方会把上限之内每个会被点到的目标都描述一遍（最多 200 个），大列表上最贵
    await goto('/biglist');
    await browser.activate(t0.id);
    await sleep(400);
    const rec = JSON.parse(await E(`(async () => {
      const { BROWSER_TOOLS } = await import('/src/llm/browser-tools.js');
      const tool = BROWSER_TOOLS.find((t) => t.name === 'extract_click_collect');
      const args = { recipe: { items: '.card', click: '.buy', fields: [{ name: 'title', selector: '.t' }], itemLimit: 200 } };
      const out = [];
      for (let i = 0; i <= ${N}; i++) {
        const t = performance.now();
        const f = await tool.facts(args);
        out.push({ ms: Math.round((performance.now() - t) * 10) / 10, ok: f.ok, partial: f.partial === true, others: ((f.target && f.target.others) || []).length });
      }
      return JSON.stringify(out);
    })()`));
    const rxs = rec.slice(1).map((r) => r.ms).sort((a, b) => a - b);
    const rstat = { cold: rec[0].ms, median: Math.round(((rxs[N / 2 - 1] + rxs[N / 2]) / 2) * 100) / 100, min: rxs[0], max: rxs[N - 1], avg: Math.round(rxs.reduce((a, b) => a + b, 0) / N * 10) / 10 };
    LAT.recipe = rstat;
    console.log(`MEAS 页面往返 批量点击采集 · 大列表页（200 张卡片）：${N} 次 中位数 ${rstat.median} ms / 平均 ${rstat.avg} ms / 最小 ${rstat.min} ms / 最大 ${rstat.max} ms；冷启动首次 ${rstat.cold} ms`);
    check(`批量点击采集 · 大列表页：${N} 次都读到了完整事实，其余 199 个点击目标都描述到了`, rec.slice(1).every((r) => r.ok && !r.partial && r.others === 199), rec.filter((r) => !r.ok || r.partial));
    check('批量点击采集 · 大列表页：中位数在 200 ms 的兜底线内（目标是 50 ms，实测见上）', rstat.median <= 200, rstat);
    await measureOne('recheckBig', '大列表页（200 张卡片）', { items: '.card', click: '.buy' }, 'button');
    // 整个工具在大列表上跑一遍 200 项的配方（默认的等待与间隔）：加「执行中途复查」之前同一页同一配方
    // 实测 91.9 秒（2026-12-17，日志 followup-13-before.log），两数相比见报告。
    // 90 秒上下，结果先放到页面上再轮询取回（单次求值挂太久不保险）
    await goto('/biglist');
    await browser.activate(t0.id);
    await sleep(400);
    await E(`(() => {
      window.__whole = null;
      import('/src/llm/browser-tools.js').then(async ({ BROWSER_TOOLS }) => {
        const t = performance.now();
        const out = await BROWSER_TOOLS.find((x) => x.name === 'extract_click_collect').run({ recipe: { items: '.card', click: '.buy', fields: [{ name: 'title', selector: '.t' }], itemLimit: 200 } }, {});
        const lines = out.split('\\n');
        window.__whole = { ms: Math.round(performance.now() - t), head: lines[0], rows: lines.filter((l) => l.startsWith('{')).length, notes: lines.filter((l) => l.startsWith('- ')).slice(0, 5) };
      }).catch((e) => { window.__whole = { error: String((e && e.message) || e) }; });
      return 1;
    })()`);
    const whole = await waitFor(() => E('window.__whole'), { timeout: 300000, interval: 1000 });
    LAT.whole = whole;
    console.log(`MEAS 整个工具 批量点击采集 · 大列表页 200 项：${whole.ms} ms（${(whole.ms / 1000).toFixed(1)} 秒）；${whole.head}${whole.tail ? `；${whole.tail}` : ''}`);
    check('批量点击采集 · 大列表页 200 项整个工具跑完：200 行都采到', whole.rows === 200 && /采集完成：200 行/.test(whole.head || ''), whole);
    // 默认点击（模型不带 on_new_tab）现在也挂新标签页护栏：点了什么都不开的按钮，整步固定多等
    // NEW_TAB_GRACE_MS（700ms）。直接量工具自己跑一次的耗时；对照是同一下点击显式传 on_new_tab: allow
    // （护栏不挂，等同改之前的缺省）。只记数，不当断言
    await goto('/goods/detail');
    await browser.activate(t0.id);
    await sleep(400);
    check('默认点击的计时环境：页面上有「加入购物车」按钮、带着序号', await tag('cart', 'omx-5'));
    const NC = 10;
    const clickRows = JSON.parse(await E(`(async () => {
      const { BROWSER_TOOLS } = await import('/src/llm/browser-tools.js');
      const tool = BROWSER_TOOLS.find((t) => t.name === 'click_element');
      const out = [];
      for (let i = 0; i <= ${NC}; i++) {
        for (const args of [{ ref: '#omx-5' }, { ref: '#omx-5', on_new_tab: 'allow' }]) {
          const t = performance.now();
          let err = '';
          try { await tool.run(args, {}); } catch (e) { err = String((e && e.message) || e); }
          out.push({ ms: Math.round((performance.now() - t) * 10) / 10, allow: 'on_new_tab' in args, err });
        }
      }
      return JSON.stringify(out);
    })()`));
    const clickStat = (allow) => {
      const all = clickRows.filter((r) => r.allow === allow);
      const xs = all.slice(1).map((r) => r.ms).sort((a, b) => a - b);
      return { cold: all[0].ms, median: Math.round(((xs[NC / 2 - 1] + xs[NC / 2]) / 2) * 10) / 10, min: xs[0], max: xs[NC - 1], errors: all.filter((r) => r.err).length };
    };
    LAT.defaultClick = { guard: clickStat(false), allow: clickStat(true) };
    console.log(`MEAS 单次点击整个工具 · 普通页面（点了什么都不开的按钮）：缺省（挂护栏）${NC} 次 中位数 ${LAT.defaultClick.guard.median} ms / 最大 ${LAT.defaultClick.guard.max} ms；显式 allow（不挂护栏）${NC} 次 中位数 ${LAT.defaultClick.allow.median} ms / 最大 ${LAT.defaultClick.allow.max} ms`);
    check(`默认点击的计时：${NC} 次都没出错`, LAT.defaultClick.guard.errors === 0 && LAT.defaultClick.allow.errors === 0, LAT.defaultClick);
    // 页内聊天卡：宿主页里嵌着扩展自己的那个框架，所有框架都注入时多注入一个
    await goto('/goods/detail');
    await tab.send('Page.bringToFront');
    await sleep(400);
    const sw = await swSess();
    await sw.evaluate(`chrome.tabs.query({}).then((ts) => { const t = ts.find((x) => (x.url || '').startsWith(${JSON.stringify(PUB)})); return t ? chrome.tabs.sendMessage(t.id, { type: 'om:open-card' }).catch(() => '') : ''; })`);
    sw.close();
    const cardT = await waitFor(() => findTarget((t) => t.type === 'iframe' && t.url.includes('/src/sidepanel/sidepanel.html')), { timeout: 15000, interval: 300 });
    if (!cardT) throw new Error('第 13 节聊天卡没开出来');
    const cardSess = await connect(cardT.webSocketDebuggerUrl);
    try {
      await cardSess.send('Runtime.enable');
      await waitFor(() => cardSess.evaluate(`!!document.getElementById('om-engine')`), { timeout: 15000 });
      await sleep(1500); // 等卡片自己的文档安定下来再计时
      await measure('card', '单文档页面 · 页内聊天卡里发（宿主页里嵌着卡）', { path: '/goods/detail', id: 'pay', ev: (expr) => cardSess.evaluate(expr), navigate: false });
    } finally { cardSess.close(); }
    console.log('MEAS 汇总 ' + JSON.stringify(LAT));
  });

  // ---------- 14. 点击目标的链接地址 ----------
  await section('14', '点击目标的链接地址：开新标签页 / 下载 / 显式 navigate / 链接里的元素，指向本机地址的都弹红线卡', async () => {
    const LOCAL = `${LOOP}/admin`;
    const PAY = `http://pay.test:${PORT}`; // 另一个「公网网站」：与 vela.test 不同源
    const SITE = `网站 127.0.0.1:${PORT}`;
    const LINKS = `${PUB}/links`;
    const IGNORED_DL = '链接带「下载」标记，但浏览器对不同源的地址不下载，点了按普通链接走';
    // 新标签页护栏只认 openerTabId == 源标签页，而 Chromium 把合成点击开出的新标签页记在「点击那一刻
    // 前台的那个标签页」名下（本机 Chromium 实测）：独立聊天页在前台、网页标签页在后台时，openerTabId 是聊天页的，
    // 护栏就看不到这个新标签页。所以会开新标签页的步骤先把网页标签页切到前台，做完切回聊天页。
    // 这里的点击都不带 on_new_tab：护栏是按默认的 capture 挂的（模型平时就是不带参数）
    // 中途留下的标签页（护栏没管的）本小节自己收拾，不留给后面的小节
    await goto('/links');
    await closeTabs(await adminTabs());
    const keep = new Set((await browser.targets()).filter((t) => t.type === 'page').map((t) => t.id));
    const toWeb = async () => { await browser.activate(t0.id); await sleep(400); };
    const toChat = async () => { await browser.activate(chat.targetId); await sleep(300); };
    const sweep = async () => {
      const left = (await browser.targets()).filter((t) => t.type === 'page' && !keep.has(t.id));
      await closeTabs(left);
      return left.map((t) => t.url);
    };
    const here = () => tab.evaluate('location.href');
    const WAIT = 45000; // 开新标签页的点击：护栏最多等它加载 9 秒
    try {
      await toChat();
      await U.newConv('bypassPermissions');
      const tabs0 = await tabCount();
      await tag('local-new', 'omx-1');
      let before = await pageState();
      let n = await U.start('#点编号|1');
      let c = await U.waitCard((x) => x.targetShown && x.siteShown);
      check('自动放行下点开新标签页的链接、地址是本机：红线卡（标题点出链接文字，「网站」一行是链接地址的主机名，「目标」一栏带着地址和点了会怎样）',
        expectRedline(c, { title: '点击「打开本机后台」', site: SITE, reason: R3, target: ['目标：<a>「打开本机后台」', `链接会在新标签页打开：${LOCAL}`] }) && (await U.cards()).length === 1, c);
      await U.press('拒绝');
      let end = await U.done(n);
      let after = await pageState();
      check('拒绝后：那一下没点、本机服务没收到请求、没有新标签页',
        end.ok && end.text.includes(DENY) && after.hits === before.hits && after.admin === before.admin && (await tabCount()) === tabs0,
        { text: end.text.slice(0, 160), hits: [before.hits, after.hits], admin: [before.admin, after.admin], tabs: [tabs0, await tabCount()] });

      await toWeb();
      before = await pageState();
      n = await U.start('#点编号|1');
      await U.waitCard((x) => x.targetShown && x.siteShown);
      await U.press('允许一次');
      end = await U.done(n, WAIT);
      after = await pageState();
      check('允许一次：点开了新标签页、内容读进结果、读完关闭；原页面不动',
        end.ok && lastToolOut.includes('ADMIN-MARKER') && /点开的新标签页已读取并关闭/.test(lastToolOut) && !/没有读取/.test(lastToolOut)
        && after.hits === before.hits + 1 && after.admin === before.admin + 1 && (await tabCount()) === tabs0 && (await here()) === LINKS,
        { ok: end.ok, out: lastToolOut.slice(0, 300), before, after, tabs: [tabs0, await tabCount()], closed: await sweep() });

      // 公网地址、跟着跳转落到本机地址：点击前读到的链接地址是公网的（不弹卡），落点由新标签页护栏兜底
      await tag('pub-hop', 'omx-10');
      await toWeb();
      before = await pageState();
      n = await U.start('#点编号|10');
      end = await U.done(n, WAIT);
      after = await pageState();
      check('公网链接跟着跳转落到本机地址（自动放行）：点击前不弹卡；新标签页的最终地址是本机——那个页面的正文没进结果，备注写明，标签页关了，原页面不动',
        end.ok && (await U.cards()).length === 0 && !lastToolOut.includes('ADMIN-MARKER') && lastToolOut.includes(`点开的新标签页落到了本机 / 内网地址，没有读取，已关闭：${LOCAL}`)
        && !/已读取并关闭/.test(lastToolOut) && after.hits === before.hits + 1 && after.admin === before.admin + 1 && (await tabCount()) === tabs0 && (await here()) === LINKS,
        { ok: end.ok, out: lastToolOut.slice(0, 400), before, after, tabs: [tabs0, await tabCount()], closed: await sweep() });

      await tag('local-dl', 'omx-2');
      before = await pageState();
      n = await U.start('#点编号|2');
      c = await U.waitCard((x) => x.targetShown && x.siteShown);
      // 地址与页面不同源：浏览器不下载（HTML 规定只有同源地址上的下载标记才生效），卡上写的是点了真会发生的事
      check('带下载标记的链接指向本机地址：红线卡，「目标」一栏写明跨源的地址上不会下载、点了当前页会跳走',
        expectRedline(c, { title: '点击「下载对账单」', site: SITE, reason: R3,
          target: ['目标：<a>「下载对账单」', IGNORED_DL, `点击会跟着链接走，当前页会跳转到：${LOCAL}（跳转后旧快照序号失效）`] }), c);
      await U.press('拒绝');
      end = await U.done(n);
      after = await pageState();
      check('拒绝后：没点、本机服务没收到请求、原页面没跳走',
        end.ok && end.text.includes(DENY) && after.hits === before.hits && after.admin === before.admin && (await here()) === LINKS,
        { text: end.text.slice(0, 160), hits: [before.hits, after.hits], admin: [before.admin, after.admin] });

      // 同一个链接「允许一次」之后，浏览器做的事要和卡上写的一致：没有下载记录，当前页跟着链接走到了本机地址。
      // 当前页被带走以后 fixture 页的点击记录器（#log）跟着没了：这里只数服务端收到的请求次数
      const dlCount = () => E(`chrome.downloads.search({ limit: 20 }).then((ds) => ds.length)`);
      const adminHits = () => hits['/admin'] || 0;
      const dl0 = await dlCount();
      const admin0 = await adminHits();
      n = await U.start('#点编号|2');
      await U.waitCard((x) => x.targetShown && x.siteShown);
      await U.press('允许一次');
      end = await U.done(n);
      check('带下载标记的跨源链接「允许一次」之后：与卡上写的一致——没有下载记录，当前页跟着链接走到了本机地址',
        end.ok && (await here()) === LOCAL && (await dlCount()) === dl0 && (await adminHits()) === admin0 + 1
        && lastToolOut.includes(`本次点击把当前页导航到了 ${LOCAL}`) && (await tabCount()) === tabs0,
        { ok: end.ok, out: lastToolOut.slice(0, 300), here: await here(), downloads: [dl0, await dlCount()], admin: [admin0, await adminHits()], tabs: [tabs0, await tabCount()] });
      await goto('/links');

      await tag('local-same', 'omx-3');
      before = await pageState();
      n = await U.start('#点跳转|3');
      c = await U.waitCard((x) => x.targetShown && x.siteShown);
      check('同页链接、模型显式让当前页跟着跳：链接地址照样过第三类——红线卡',
        expectRedline(c, { title: '点击「同页打开本机后台」', site: SITE, reason: R3,
          target: ['目标：<a>「同页打开本机后台」', `链接指向：${LOCAL}`, '本次点击将导航当前页到该链接（跳转后旧快照序号失效）'] }), c);
      await U.press('拒绝');
      end = await U.done(n);
      after = await pageState();
      check('拒绝后：没点、原页面没跳走', end.ok && end.text.includes(DENY) && after.hits === before.hits && (await here()) === LINKS,
        { text: end.text.slice(0, 160), hits: [before.hits, after.hits] });

      // 公网链接：每步审批下的普通卡，按「点了会怎样」说话（都是拒绝，不开标签页、不下载）
      await U.newConv('default');
      for (const [id, ref, lines] of [
        ['pub-new', 4, ['目标元素：<a>「新标签页看介绍」', `链接会在新标签页打开：${PUB}/about`]],
        ['pub-dl', 5, ['目标元素：<a>「下载介绍」', `链接会下载文件：${PUB}/about`]],
        ['pub-dl-cross', 12, ['目标元素：<a>「下载另一个站的介绍」', IGNORED_DL, `点击会跟着链接走，当前页会跳转到：${PAY}/about（跳转后旧快照序号失效）`]],
        ['inner-new', 6, ['目标元素：<span>「看介绍（链接里的元素）」', '这个元素在链接里，点击会跟着链接走', `链接会在新标签页打开：${PUB}/about`]],
        ['inner-same', 7, ['目标元素：<span>「同页看介绍（链接里的元素）」', '这个元素在链接里，点击会跟着链接走', `当前页会跳转到：${PUB}/about（跳转后旧快照序号失效）`]],
        ['pub-hop', 9, ['目标元素：<a>「跳过去看（会跟着跳转）」', `链接会在新标签页打开：${PUB}/redirect`]],
      ]) {
        const name = lines[0].replace(/^目标元素：<\w+>「/, '').replace(/」$/, '');
        check(`公网链接「${name}」在页面上、带上了序号`, await tag(id, `omx-${ref}`), { id, ref });
        const b = await pageState();
        const k = await U.start(`#点编号|${ref}`);
        const card = await U.waitCard((x) => x.title === `请求执行：点击页面元素 #${ref}` && (x.detailLines || []).length === lines.length);
        check(`公网链接「${name}」：普通卡按「点了会怎样」说话，没有「同页链接默认拦截跳转」`,
          expectNormal(card, `点击页面元素 #${ref}`, false, 'vela.test') && JSON.stringify(card.detailLines) === JSON.stringify(lines), card);
        await U.press('拒绝');
        const e = await U.done(k);
        const a = await pageState();
        check(`拒绝后没点（#${ref}）`, e.ok && e.text.includes(DENY) && a.hits === b.hits, { text: e.text.slice(0, 160), hits: [b.hits, a.hits] });
      }

      // 页面脚本自己 window.open：目标是按钮，点击前读不到地址——兜底在新标签页护栏上（默认的 capture 模式）
      await tag('pop', 'omx-8');
      const popRun = async (asked) => {
        await toWeb();
        const tabs1 = await tabCount();
        const b = await pageState();
        const k = await U.start('#点编号|8');
        if (asked) {
          const card = await U.waitCard((x) => x.title === '请求执行：点击页面元素 #8' && (x.detailLines || []).length === 1);
          check('页面脚本 window.open 的按钮：点击前读不到地址，弹的是普通卡（不是红线卡），目标一栏只有按钮',
            expectNormal(card, '点击页面元素 #8', false, 'vela.test') && JSON.stringify(card.detailLines) === JSON.stringify(['目标元素：<button>「弹出新窗口」']), card);
          await U.press('允许一次');
        }
        const e = await U.done(k, WAIT);
        const a = await pageState();
        const tabsA = await tabCount();
        check(`${asked ? '允许后' : '自动放行下'}：新标签页落到了本机地址——那个页面的正文没有进结果，备注写明，标签页关掉了，原页面不动`,
          e.ok && !lastToolOut.includes('ADMIN-MARKER') && lastToolOut.includes(`点开的新标签页落到了本机 / 内网地址，没有读取，已关闭：${LOCAL}`)
          && !/已读取并关闭/.test(lastToolOut) && a.admin === b.admin + 1 && a.hits === b.hits + 1 && tabsA === tabs1 && (await here()) === LINKS,
          { ok: e.ok, out: lastToolOut.slice(0, 400), before: b, after: a, tabs: [tabs1, tabsA], closed: await sweep() });
      };
      await popRun(true);
      await U.setSelect('om-perm', 'bypassPermissions');
      await popRun(false);

      // rel=noopener、开新标签页、指向本机地址：点击前的红线卡读的是链接地址，照样判。
      // 「允许一次」之后：地址就是用户在卡上看到并允许的那个，护栏照常读正文、关标签页
      await tag('local-new-noop', 'omx-11');
      await toWeb();
      before = await pageState();
      n = await U.start('#点编号|11');
      c = await U.waitCard((x) => x.targetShown && x.siteShown);
      check('rel=noopener、开新标签页、指向本机地址：点击前照样弹红线卡',
        expectRedline(c, { title: '点击「新窗口打开本机后台」', site: SITE, reason: R3, target: ['目标：<a>「新窗口打开本机后台」', `链接会在新标签页打开：${LOCAL}`] }), c);
      await U.press('允许一次');
      end = await U.done(n, WAIT);
      after = await pageState();
      const leftNoop = await adminTabs();
      check('rel=noopener 的链接「允许一次」之后：护栏照样看得到这个新标签页——正文读进结果、标签页关掉，原页面不动',
        end.ok && leftNoop.length === 0 && lastToolOut.includes('ADMIN-MARKER') && /点开的新标签页已读取并关闭/.test(lastToolOut)
        && after.admin === before.admin + 1 && (await tabCount()) === tabs0 && (await here()) === LINKS,
        { ok: end.ok, out: lastToolOut.slice(0, 300), before, after, left: leftNoop.map((t) => t.url), tabs: [tabs0, await tabCount()] });
      await closeTabs(leftNoop);

      // 同一件事换个前后台：独立聊天页在前台、网页标签页在后台。这时 Chromium 把新标签页记在聊天页名下，
      // 护栏（只认 openerTabId == 源标签页）多半看不到它——是产品已有的局限，只记观察结果，不当断言
      await toChat();
      before = await pageState();
      n = await U.start('#点编号|11');
      await U.waitCard((x) => x.targetShown && x.siteShown);
      await U.press('允许一次');
      end = await U.done(n, WAIT);
      await sleep(2500);
      const leftBg = await adminTabs();
      obs(`独立聊天页在前台、网页标签页在后台：同一件事「允许一次」之后，新标签页${leftBg.length ? '护栏看不到——没读正文，也没关（等同保留），脚本收拾' : '被护栏关掉了'}；正文${lastToolOut.includes('ADMIN-MARKER') ? '进了' : '没进'}结果；工具结果 ${JSON.stringify(lastToolOut.slice(0, 160))}`);
      await closeTabs(leftBg);

      // 批量点击采集：第 2 项起、「下一页」控件是链接时，红线卡上要能看到那个地址
      await goto('/order-links?hit=item');
      await U.newConv('bypassPermissions');
      n = await U.start('#采集|linkItem');
      c = await U.waitCard((x) => x.targetShown && x.siteShown);
      check('批量点击采集：第 2 项是指向本机地址的链接——红线卡，标题点名会点到它，「目标」一栏第一行是它、紧跟链接地址',
        expectRedline(c, { title: '批量点击采集，会点到「订单 2」', site: SITE, reason: R3,
          target: ['目标：<a>「订单 2」', `链接指向：${LOCAL}`, '列表项：#plist > li', '每项点击：.it', '读取字段：名称、详情', '当前页匹配 3 项', '首个点击目标：<button>「订单 1」'] }) && (await U.cards()).length === 1, c);
      await U.press('拒绝');
      end = await U.done(n);
      check('拒绝后：一下都没点', end.ok && end.text.includes(DENY) && Object.keys(clicks()).length === 0, { text: end.text.slice(0, 160), clicks: clicks() });

      await goto('/order-links?hit=next');
      await toChat();
      await U.newConv('bypassPermissions');
      n = await U.start('#采集|linkNext');
      c = await U.waitCard((x) => x.targetShown && x.siteShown);
      check('批量点击采集：「下一页」控件是指向本机地址的链接——红线卡，目标一栏第一行是它、紧跟链接地址',
        expectRedline(c, { title: '批量点击采集，会点到「下一页」', site: SITE, reason: R3,
          target: ['目标：<a>「下一页」', `链接指向：${LOCAL}`, '列表项：#plist > li', '每项点击：.it', '翻页控件：#next（最多 2 页）', '读取字段：名称、详情', '当前页匹配 3 项', '首个点击目标：<button>「订单 1」'] }), c);
      await U.press('拒绝');
      end = await U.done(n);
      check('拒绝后：一下都没点', end.ok && end.text.includes(DENY) && Object.keys(clicks()).length === 0, { text: end.text.slice(0, 160), clicks: clicks() });
    } finally {
      await sweep();
      await toChat();
    }
  });

  // ---------- 15. 闸门自己出错 ----------
  await section('15', '闸门自己出错：按「问」收口——每个工具都问，只读工具也问，普通卡上多一行说明', async () => {
    // 不加产品侧的测试钩子：在聊天页里把工具的 facts 换成一读就抛的对象。闸门读事实那一步拿到的
    // 是个对象、没有抛错，判定代码去读它的时候才抛——落到闸门最外层的 catch，按「问」收口。测完换回去
    const patch = (on) => E(`(async () => {
      const { BROWSER_TOOLS } = await import('/src/llm/browser-tools.js');
      window.__origFacts = window.__origFacts || {};
      const names = ['get_current_page', 'click_element'];
      for (const name of names) {
        const t = BROWSER_TOOLS.find((x) => x.name === name);
        // then 要放过：await 一个对象时浏览器会先读它的 then，读不到就成了「facts 抛错」（那是另一条路，按页面读不到处理）
        if (${on ? 1 : 0}) { window.__origFacts[name] = t.facts; t.facts = async () => new Proxy({}, { get(_, k) { if (k === 'then') return undefined; throw new Error('页面事实读不出来'); } }); }
        else if (window.__origFacts[name]) t.facts = window.__origFacts[name];
      }
      return names.map((name) => BROWSER_TOOLS.find((x) => x.name === name).facts === window.__origFacts[name]).join(',');
    })()`);
    try {
      await goto('/about');
      await U.newConv('bypassPermissions');
      const on = await patch(true);
      let before = await pageState();
      let n = await U.start('#当前页');
      const c = await U.waitCard((x) => x.title === '请求执行：当前网页');
      check('自动放行下的只读工具（读当前网页）：闸门出错也弹普通卡——标题下面多一行说明（在明细上面），勾选和按钮不变',
        on === 'false,false' && expectNormal(c, '当前网页', true, null) && (await U.cards()).length === 1, { on, card: c });
      await U.press('允许一次');
      let end = await U.done(n);
      check('允许后工具照常执行（读到了当前网页）', end.ok && /关于我们/.test(lastToolOut), lastToolOut.slice(0, 200));

      await goto('/member/start');
      await tag('enter', 'omx-1');
      before = await pageState();
      n = await U.start('#点编号|1');
      const cc = await U.waitCard((x) => x.title === '请求执行：点击页面元素 #1' && (x.detailLines || []).length === 1);
      check('点击类工具：闸门出错时判不了红线（页面事实读不到），同样弹带说明的普通卡',
        expectNormal(cc, '点击页面元素 #1', true, null) && cc.redline === false && JSON.stringify(cc.detailLines) === JSON.stringify(['目标元素：<button>「进入账户」']), cc);
      await U.press('拒绝');
      end = await U.done(n);
      const after = await pageState();
      check('拒绝后没有点', end.ok && end.text.includes(DENY) && after.hits === before.hits, { text: end.text.slice(0, 160), hits: [before.hits, after.hits] });
    } finally {
      await patch(false);
    }
    await goto('/about');
    const k = await U.start('#当前页');
    const e2 = await U.done(k);
    check('facts 换回去以后：只读工具在自动放行下又不弹卡', e2.ok && (await U.cards()).length === 0 && /关于我们/.test(lastToolOut), { ok: e2.ok, cards: await U.cards() });
  });

  // ---------- 16. 批量点击采集执行中途的复查 ----------
  await section('16', '批量点击采集执行中途的复查：第二页冒出「立即支付」/ 点到一半弹出登录框 / 第一页就有红线且用户允许过', async () => {
    const NEXT_LINE = '接下来：不要原样重试。先问用户要不要继续点这一项，或者请用户自己操作；用户明确同意后再继续。';
    const ran = (steps) => steps.some((r) => r.title.startsWith('extract_click_collect') && r.status === 'completed' && r.buttons === 0);
    const head = (lines, n) => lines.slice(0, n).join('\n');
    const rowsOf = (lines) => lines.filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));

    // 1. 第一页都是普通项，翻到第二页有一项是「立即支付」
    await goto('/orders');
    await U.newConv('bypassPermissions');
    const c1 = clicks();
    let n = await U.start('#采集|orders');
    let end = await U.done(n, 60000);
    let lines = lastToolOut.split('\n');
    let steps = await U.steps();
    check('第二页有一项是「立即支付」：停在那一项之前，那一下没点；结果开头写全四件事（停在哪、为什么、已采到几行、接下来怎么办），4 行都在，工具这一步算完成、不算失败',
      end.ok && (await U.cards()).length === 0 && ran(steps)
      && head(lines, 5) === ['采集中途停下：4 行 / 2 页', '停在第 2 页第 2 项的点击之前，这一下没有点。', `原因：${R2}`, '已采到 4 行，照常返回（不算失败）。', NEXT_LINE].join('\n')
      && JSON.stringify(rowsOf(lines).map((r) => [r._page, r._item, r.名称, r.详情])) === JSON.stringify([
        [1, 1, '订单 1', 'DETAIL-1-0 详情文字'], [1, 2, '订单 2', 'DETAIL-1-1 详情文字'], [1, 3, '订单 3', 'DETAIL-1-2 详情文字'], [2, 1, '订单 4', 'DETAIL-2-0 详情文字'],
      ]),
      { ok: end.ok, tail: lastToolOut.slice(-160), steps, out: lastToolOut.slice(0, 900) });
    check('服务端收到的点击报数：第一页 3 下、第二页第 1 项 1 下；「立即支付」和它后面那一下都没点，页面停在第二页',
      JSON.stringify(since(c1)) === JSON.stringify({ '/click/1/0': 1, '/click/1/1': 1, '/click/1/2': 1, '/click/2/0': 1 })
      && (await tab.evaluate('location.href')) === `${PUB}/orders?page=2`, { clicks: since(c1), url: await tab.evaluate('location.href') });

    // 2. 点到第 3 项后网站弹出登录框（看得见的密码框）
    await goto('/lock-mid');
    await U.newConv('bypassPermissions');
    const c2 = clicks();
    n = await U.start('#采集|lockMid');
    end = await U.done(n, 60000);
    lines = lastToolOut.split('\n');
    const popup = await tab.evaluate(`({ shown: !document.getElementById('login-pop').hidden, opened: [...document.querySelectorAll('#plist .detail')].map((d) => d.textContent).filter(Boolean).length })`);
    check('点到第 3 项后弹出登录框：页面变成了敏感页面，第 4 项之前停下；3 行都在，原因写的是密码框',
      end.ok && (await U.cards()).length === 0
      && head(lines, 5) === ['采集中途停下：3 行 / 1 页', '停在第 1 页第 4 项的点击之前，这一下没有点。', `原因：${R1_PWD}`, '已采到 3 行，照常返回（不算失败）。', NEXT_LINE].join('\n')
      && rowsOf(lines).length === 3 && rowsOf(lines).every((r, i) => r._page === 1 && r._item === i + 1),
      { ok: end.ok, out: lastToolOut.slice(0, 900), popup });
    check('登录框弹出来以后后面的 3 项都没点（没有在登录框后面继续点）',
      popup.shown === true && popup.opened === 3 && JSON.stringify(since(c2)) === JSON.stringify({ '/click/1/0': 1, '/click/1/1': 1, '/click/1/2': 1 }),
      { popup, clicks: since(c2) });

    // 3. 第一页就有「立即支付」：审批时弹红线卡，用户点了「允许一次」
    await goto('/risk-first');
    await U.newConv('bypassPermissions');
    const c3 = clicks();
    n = await U.start('#采集|riskFirst');
    const c = await U.waitCard((x) => x.targetShown && x.siteShown);
    check('第一页就有「立即支付」：自动放行下审批时弹红线卡，标题点名会点到它，「目标」一栏第一行是它',
      expectRedline(c, { title: '批量点击采集，会点到「立即支付」', site: '网站 vela.test', reason: R2,
        target: ['目标：<button>「立即支付」', '列表项：#plist > li', '每项点击：.it', '读取字段：名称、详情', '当前页匹配 4 项', '首个点击目标：<button>「订单 1」'] }) && (await U.cards()).length === 1, c);
    await U.press('允许一次');
    end = await U.done(n, 60000);
    check('用户点了「允许一次」：开跑没有立刻又停，第一页 4 项（含「立即支付」）照常点完，结果正常收尾',
      end.ok && lastToolOut.split('\n')[0] === '采集完成：4 行 / 1 页' && !/采集中途停下/.test(lastToolOut)
      && JSON.stringify(since(c3)) === JSON.stringify({ '/click/1/0': 1, '/click/1/1': 1, '/click/1/2': 1, '/click/1/3': 1 }),
      { ok: end.ok, out: lastToolOut.slice(0, 600), clicks: since(c3) });

    // 4. 页面开在本机地址上（用回环地址访问），每一项和「下一页」都是同源链接——地址全是本机地址。
    //    和所在网页同源的链接不算第三类：每步审批下是普通卡，允许后两页采完一处不停；自动放行下不弹卡
    const gotoLoop = async (path) => {
      await tab.send('Page.navigate', { url: LOOP + path });
      await waitFor(() => tab.evaluate(`location.href === ${JSON.stringify(LOOP + path)} && document.readyState === 'complete' && !!document.getElementById('log')`), { timeout: 10000 });
      await sleep(600);
    };
    const where = () => tab.evaluate('location.href');
    const SIX_ROWS = [[1, 1], [1, 2], [1, 3], [2, 1], [2, 2], [2, 3]].map(([p, i]) => [p, i, `订单 ${(p - 1) * 3 + i}`, `DETAIL-${p}-${i - 1} 详情文字`]);
    const SIX_CLICKS = { '/click/1/0': 1, '/click/1/1': 1, '/click/1/2': 1, '/click/2/0': 1, '/click/2/1': 1, '/click/2/2': 1 };
    const PICK_TITLE = '批量点击采集页面数据（约 10 项 × 最多 3 页）';
    await gotoLoop('/self-orders');
    await U.newConv('default');
    let c4 = clicks();
    n = await U.start('#采集|orders');
    const card4 = await U.waitCard((x) => x.title === `请求执行：${PICK_TITLE}`);
    check('本机地址上的页面，每一项和「下一页」都是同源链接（地址都是本机地址）：每步审批下弹的是普通卡，不是红线卡',
      // 同源豁免照旧（不弹红线卡）；PS-4 起本机网站的卡不画「在本网站总是允许」——按钮只有「允许一次 · 拒绝」
      expectNormal(card4, PICK_TITLE, false, '127.0.0.1', false) && JSON.stringify(card4.detailLines) === JSON.stringify([
        '列表项：#plist > li', '每项点击：.it', '每项点击后等待：.detail:not(:empty)', '翻页控件：#next（最多 3 页）', '读取字段：名称、详情', '当前页匹配 3 项', '首个点击目标：<a>「订单 1」', '「下一页」控件：<a>「下一页」',
      ]), card4);
    await U.press('允许一次');
    end = await U.done(n, 60000);
    lines = lastToolOut.split('\n');
    // 第二页没有「下一页」控件，收尾照常带一条「按末页处理」的备注；除它之外一处不停。
    // 翻页是真跳转：紧跟在后面的那一次等待注入会撞上文档销毁窗口（本机实测每回都撞），等满预算记一条
    //「页面注入超时」的备注（工具循环不会挂死，采集结果不受影响）——这是原有的行为，不是本轮改的，
    // 这里只认「中途停下」没有出现
    const END_NOTE = '没点动「下一页」（#next），按末页处理';
    const notesOf = (out) => { const i = out.lastIndexOf('\n\n备注：\n'); return i < 0 ? [] : out.slice(i + '\n\n备注：\n'.length).split('\n').map((l) => l.replace(/^- /, '')); };
    const calm = (out) => { const ns = notesOf(out); return ns.at(-1) === END_NOTE && ns.every((t) => t === END_NOTE || /^页面操作失败：无法操作该页面（页面注入超时/.test(t)); };
    check('允许后：同源的链接（每一项和翻页链接）一处不停，两页 6 行照常采完',
      end.ok && lines[0] === '采集完成：6 行 / 2 页' && !/采集中途停下/.test(lastToolOut) && calm(lastToolOut)
      && JSON.stringify(rowsOf(lines).map((r) => [r._page, r._item, r.名称, r.详情])) === JSON.stringify(SIX_ROWS)
      && JSON.stringify(since(c4)) === JSON.stringify(SIX_CLICKS) && (await where()) === `${LOOP}/self-orders?page=2`,
      { ok: end.ok, tail: lastToolOut.slice(-200), clicks: since(c4), url: await where(), out: lastToolOut.slice(0, 900) });
    await gotoLoop('/self-orders');
    await U.newConv('bypassPermissions');
    c4 = clicks();
    n = await U.start('#采集|orders');
    end = await U.done(n, 60000);
    lines = lastToolOut.split('\n');
    check('同一个页面在自动放行下：不弹卡，两页 6 行照常采完',
      end.ok && (await U.cards()).length === 0 && lines[0] === '采集完成：6 行 / 2 页' && calm(lastToolOut) && rowsOf(lines).length === 6
      && JSON.stringify(since(c4)) === JSON.stringify(SIX_CLICKS) && (await where()) === `${LOOP}/self-orders?page=2`,
      { ok: end.ok, tail: lastToolOut.slice(-200), clicks: since(c4), url: await where(), cards: await U.cards() });

    // 5. 同样的两页，第二页第 2 项的链接换了个主机名（localhost）：与 127.0.0.1 上的页面不同源，虽然都是本机。
    //    审批时在第一页上看不到它，开跑后复查到它就停在这一点之前
    await gotoLoop('/other-host');
    await U.newConv('bypassPermissions');
    const c5 = clicks();
    n = await U.start('#采集|orders');
    end = await U.done(n, 60000);
    lines = lastToolOut.split('\n');
    check('第二页第 2 项是不同源的本机链接：停在那一下之前，4 行都在，原因写的是本机 / 内网地址',
      end.ok && (await U.cards()).length === 0
      && head(lines, 5) === ['采集中途停下：4 行 / 2 页', '停在第 2 页第 2 项的点击之前，这一下没有点。', `原因：${R3}`, '已采到 4 行，照常返回（不算失败）。', NEXT_LINE].join('\n')
      && rowsOf(lines).length === 4 && JSON.stringify(since(c5)) === JSON.stringify({ '/click/1/0': 1, '/click/1/1': 1, '/click/1/2': 1, '/click/2/0': 1 })
      && (await where()) === `${LOOP}/other-host?page=2`,
      { ok: end.ok, out: lastToolOut.slice(0, 900), clicks: since(c5), url: await where() });

    // 6. 闸门没带到审批时的基线（闸门出错 / 审批时页面没读到）：开跑前现读的那一版只比页面级，
    //    第一页的目标和「下一页」控件照样查目标级。与第 15 节同一套办法：不加产品侧的测试钩子，
    //    在聊天页里把 extract_click_collect 的 facts 换掉，测完换回去
    const patchPick = (mode) => E(`(async () => {
      const { BROWSER_TOOLS } = await import('/src/llm/browser-tools.js');
      const t = BROWSER_TOOLS.find((x) => x.name === 'extract_click_collect');
      window.__origPickFacts = window.__origPickFacts || t.facts;
      if (${JSON.stringify(mode)} === 'off') t.facts = window.__origPickFacts;
      else if (${JSON.stringify(mode)} === 'throw') t.facts = async () => new Proxy({}, { get(_, k) { if (k === 'then') return undefined; throw new Error('页面事实读不出来'); } });
      else t.facts = async (a) => { const f = await window.__origPickFacts(a); return { ok: false, url: f.url || '', signals: null, target: null }; };
      return t.facts === window.__origPickFacts ? 'off' : ${JSON.stringify(mode)};
    })()`);
    try {
      // 闸门出错：结论是「问」，不带基线。「下一页」控件是不同源的本机链接——以前拿开跑前现读的
      // 那一版当基线，第一页上的它不查目标级，这一下就点出去了
      await goto('/order-links?hit=next');
      await U.newConv('bypassPermissions');
      const on6 = await patchPick('throw');
      let c6 = clicks();
      n = await U.start('#采集|linkNext');
      const card6 = await U.waitCard((x) => x.title === '请求执行：批量点击采集页面数据（约 10 项 × 最多 2 页）');
      check('闸门出错：自动放行下也弹带说明的普通卡',
        on6 === 'throw' && expectNormal(card6, '批量点击采集页面数据（约 10 项 × 最多 2 页）', true, null), { on: on6, card: card6 });
      await U.press('允许一次');
      end = await U.done(n, 60000);
      lines = lastToolOut.split('\n');
      check('闸门出错后开跑：没有审批时的基线——第一页三项照常点，点「下一页」之前停下（它的链接地址是用户没有在卡上看到过的本机地址）',
        end.ok && head(lines, 5) === ['采集中途停下：3 行 / 1 页', '停在第 1 页点「下一页」之前，这一下没有点（没有翻页）。', `原因：${R3}`, '已采到 3 行，照常返回（不算失败）。', NEXT_LINE].join('\n')
        && rowsOf(lines).length === 3 && JSON.stringify(since(c6)) === JSON.stringify({ '/click/1/0': 1, '/click/1/1': 1, '/click/1/2': 1 })
        && (await where()) === `${PUB}/order-links?hit=next`,
        { ok: end.ok, out: lastToolOut.slice(0, 900), clicks: since(c6), url: await where() });

      // 审批时页面没读到：闸门只按网址判，结论是「问」，同样不带基线。第一页第 2 项写着「立即支付」
      await goto('/risk-first');
      await U.newConv('bypassPermissions');
      const on7 = await patchPick('unreadable');
      c6 = clicks();
      n = await U.start('#采集|riskFirst');
      const card7 = await U.waitCard((x) => x.title === '请求执行：批量点击采集页面数据（约 10 项）');
      check('审批时页面没读到：弹普通卡（闸门没有出错，没有「权限检查没有完成」那行说明）',
        on7 === 'unreadable' && expectNormal(card7, '批量点击采集页面数据（约 10 项）', false, 'vela.test'), { on: on7, card: card7 });
      await U.press('允许一次');
      end = await U.done(n, 60000);
      lines = lastToolOut.split('\n');
      check('审批时页面没读到、用户允许后开跑：停在第一页写着「立即支付」的那一项之前（第 1 项照常点）',
        end.ok && head(lines, 5) === ['采集中途停下：1 行 / 1 页', '停在第 1 页第 2 项的点击之前，这一下没有点。', `原因：${R2}`, '已采到 1 行，照常返回（不算失败）。', NEXT_LINE].join('\n')
        && rowsOf(lines).length === 1 && JSON.stringify(since(c6)) === JSON.stringify({ '/click/1/0': 1 }),
        { ok: end.ok, out: lastToolOut.slice(0, 900), clicks: since(c6) });
    } finally {
      await patchPick('off');
    }
    // facts 换回去以后：同一页上同一个配方，闸门读到了页面，第一页的「立即支付」又是审批时的红线卡
    //（带基线的那条路，用户「允许一次」后不停，见本节第 3 条）
    await goto('/risk-first');
    await U.newConv('bypassPermissions');
    n = await U.start('#采集|riskFirst');
    const card8 = await U.waitCard((x) => x.targetShown && x.siteShown);
    check('facts 换回去以后：同一个配方又是审批时的红线卡',
      expectRedline(card8, { title: '批量点击采集，会点到「立即支付」', site: '网站 vela.test', reason: R2,
        target: ['目标：<button>「立即支付」', '列表项：#plist > li', '每项点击：.it', '读取字段：名称、详情', '当前页匹配 4 项', '首个点击目标：<button>「订单 1」'] }), card8);
    await U.press('拒绝');
    end = await U.done(n);
    check('拒绝后：一下都没点', end.ok && end.text.includes(DENY), { text: end.text.slice(0, 160) });
  });

  // ---------- 17. 本机地址上的页面：同源链接不算第三类 ----------
  await section('17', '本机地址上的页面自己当操作对象：点击目标带着的链接和所在网页同源的不算第三类；换了主机名的本机地址不同源，照样红线', async () => {
    const LOCAL = `${LOOP}/admin`;
    const OTHER = `http://localhost:${PORT}/admin`; // 同一个服务、换了主机名：与 127.0.0.1 上的页面不同源
    const SITE_LOOP = `网站 127.0.0.1:${PORT}`;
    const SITE_HOST = `网站 localhost:${PORT}`;
    const LINKS = `${LOOP}/links`;
    const READ_NOTE = '点开的新标签页已读取并关闭';
    const NOREAD_NOTE = '点开的新标签页落到了本机 / 内网地址，没有读取，已关闭';
    // 把回环地址上的链接页自己当操作对象（第 14 节里它只是被指向的「本机地址」）
    const gotoLoop = async () => {
      await tab.send('Page.navigate', { url: LINKS });
      await waitFor(() => tab.evaluate(`location.href === ${JSON.stringify(LINKS)} && document.readyState === 'complete' && !!document.getElementById('log')`), { timeout: 10000 });
      await sleep(600);
    };
    // 会开新标签页的点击先把网页标签页切到前台，原因见第 14 节；中途留下的标签页本小节自己收拾
    await gotoLoop();
    const keep = new Set((await browser.targets()).filter((t) => t.type === 'page').map((t) => t.id));
    const toWeb = async () => { await browser.activate(t0.id); await sleep(400); };
    const toChat = async () => { await browser.activate(chat.targetId); await sleep(300); };
    const sweep = async () => {
      const left = (await browser.targets()).filter((t) => t.type === 'page' && !keep.has(t.id));
      await closeTabs(left);
      return left.map((t) => t.url);
    };
    const here = () => tab.evaluate('location.href');
    const WAIT = 45000; // 开新标签页的点击：护栏最多等它加载 9 秒
    // 开着本机后台的标签页（两种主机名都算；护栏没管的那些由 sweep 收拾）
    const localTabs = async () => (await browser.targets()).filter((t) => t.type === 'page' && /^http:\/\/(127\.0\.0\.1|localhost):\d+\/admin/.test(t.url || ''));
    await closeTabs(await localTabs());
    try {
      // 自动放行下点开新标签页的同源链接：落点是本机地址，但和所在网页同源
      await U.newConv('bypassPermissions');
      const tabs0 = await tabCount();
      await tag('local-new', 'omx-1');
      await toWeb();
      let before = await pageState();
      let n = await U.start('#点编号|1');
      let end = await U.done(n, WAIT);
      let after = await pageState();
      const steps1 = await U.steps();
      check('自动放行下点开新标签页的链接、落点与所在网页同源（虽然都是本机地址）：不弹卡直接执行，步骤行写「自动放行已开启」；新标签页照常读取并关闭，正文进了结果，原页面不动',
        end.ok && (await U.cards()).length === 0 && noted(steps1, CLICK_ROW, '自动放行已开启')
        && lastToolOut.includes('ADMIN-MARKER') && lastToolOut.includes(READ_NOTE) && !lastToolOut.includes(NOREAD_NOTE)
        && after.hits === before.hits + 1 && after.admin === before.admin + 1 && (await tabCount()) === tabs0 && (await here()) === LINKS && (await localTabs()).length === 0,
        { ok: end.ok, steps: steps1, out: lastToolOut.slice(0, 300), before, after, tabs: [tabs0, await tabCount()], left: (await localTabs()).map((t) => t.url), closed: await sweep() });

      // 每步审批下：同一个点击是普通卡，「目标」一栏照常写明链接会在新标签页打开
      await U.newConv('default');
      before = await pageState();
      n = await U.start('#点编号|1');
      let c = await U.waitCard((x) => x.title === '请求执行：点击页面元素 #1' && (x.detailLines || []).length === 2);
      check('每步审批下：同一个点击是普通审批卡（不是红线卡），「目标」一栏有元素和「链接会在新标签页打开」',
        // PS-4：本机网站的卡没有「在本网站总是允许」（网站行与「管理网站规则」照旧）
        expectNormal(c, '点击页面元素 #1', false, '127.0.0.1', false) && JSON.stringify(c.detailLines) === JSON.stringify(['目标元素：<a>「打开本机后台」', `链接会在新标签页打开：${LOCAL}`]), c);
      await U.press('拒绝');
      end = await U.done(n);
      after = await pageState();
      check('拒绝后：没点、本机服务没收到请求、没有新标签页',
        end.ok && end.text.includes(DENY) && after.hits === before.hits && after.admin === before.admin && (await tabCount()) === tabs0 && (await here()) === LINKS,
        { text: end.text.slice(0, 160), hits: [before.hits, after.hits], admin: [before.admin, after.admin], tabs: [tabs0, await tabCount()] });

      // 豁免只给点击目标带着的链接地址：人就在这个网站上，联网读取本机地址也照旧红线
      await U.newConv('bypassPermissions');
      before = await pageState();
      n = await U.start(`#读|${LOCAL}`);
      c = await U.waitCard((x) => x.targetShown && x.siteShown);
      check('在本机地址的页面上让 AI 联网读取同源的本机地址：没有这个豁免，自动放行下照样红线卡（「目标」一行是地址）',
        expectRedline(c, { title: `联网读取 ${LOCAL}`, site: SITE_LOOP, reason: R3, target: [`目标：${LOCAL}`] }) && (await U.cards()).length === 1, c);
      await U.press('拒绝');
      end = await U.done(n);
      after = await pageState();
      check('拒绝后：本机服务没收到请求', end.ok && end.text.includes(DENY) && after.admin === before.admin, { text: end.text.slice(0, 160), admin: [before.admin, after.admin] });

      // 同一个页面上的链接指向 localhost：主机名不同就是不同源，虽然都是本机
      // 序号用 12：快照会把全页重排（纯 a/button 至少 12 个，序号必须落在快照认领过的号段里）
      await tag('localhost-new', 'omx-12');
      await toWeb();
      before = await pageState();
      n = await U.start('#点编号|12');
      c = await U.waitCard((x) => x.targetShown && x.siteShown);
      check('链接指向 localhost（与 127.0.0.1 上的页面不同源）：自动放行下照样红线卡，「网站」一行是 localhost，「目标」一栏带着地址',
        expectRedline(c, { title: '点击「换主机名打开后台」', site: SITE_HOST, reason: R3, target: ['目标：<a>「换主机名打开后台」', `链接会在新标签页打开：${OTHER}`] }) && (await U.cards()).length === 1, c);
      await U.press('拒绝');
      end = await U.done(n);
      after = await pageState();
      check('拒绝后：没点、本机服务没收到请求、没有新标签页',
        end.ok && end.text.includes(DENY) && after.hits === before.hits && after.admin === before.admin && (await tabCount()) === tabs0 && (await here()) === LINKS,
        { text: end.text.slice(0, 160), hits: [before.hits, after.hits], admin: [before.admin, after.admin], tabs: [tabs0, await tabCount()] });
      // 「允许一次」：新标签页落在的正是用户在卡上看到并允许的那个地址——护栏照常读正文、关标签页
      n = await U.start('#点编号|12');
      await U.waitCard((x) => x.targetShown && x.siteShown);
      await U.press('允许一次');
      end = await U.done(n, WAIT);
      after = await pageState();
      check('「允许一次」之后：新标签页落在卡上那个地址上，正文读进结果、标签页关掉，原页面不动',
        end.ok && lastToolOut.includes('ADMIN-MARKER') && lastToolOut.includes(READ_NOTE) && !lastToolOut.includes(NOREAD_NOTE)
        && after.hits === before.hits + 1 && after.admin === before.admin + 1 && (await tabCount()) === tabs0 && (await here()) === LINKS && (await localTabs()).length === 0,
        { ok: end.ok, out: lastToolOut.slice(0, 300), before, after, tabs: [tabs0, await tabCount()], left: (await localTabs()).map((t) => t.url), closed: await sweep() });

      // 同源的同页链接，默认就地读取
      await tag('local-same', 'omx-4');
      await U.newConv('default');
      before = await pageState();
      n = await U.start('#点编号|4');
      c = await U.waitCard((x) => x.title === '请求执行：点击页面元素 #4' && (x.detailLines || []).length === 3);
      check('同源的同页链接（默认就地读取）：每步审批下是普通卡，不是红线卡，「目标」一栏写明点了会怎样',
        // PS-4：本机网站的卡没有「在本网站总是允许」
        expectNormal(c, '点击页面元素 #4', false, '127.0.0.1', false) && JSON.stringify(c.detailLines) === JSON.stringify(['目标元素：<a>「同页打开本机后台」', `链接指向：${LOCAL}`, '同页链接默认拦截跳转：原页面保持不动，链接内容直接读取进结果']), c);
      await U.press('拒绝');
      end = await U.done(n);
      after = await pageState();
      check('拒绝后：没点、本机服务没收到请求、原页面没跳走',
        end.ok && end.text.includes(DENY) && after.hits === before.hits && after.admin === before.admin && (await here()) === LINKS,
        { text: end.text.slice(0, 160), hits: [before.hits, after.hits], admin: [before.admin, after.admin], here: await here() });
      await U.newConv('bypassPermissions');
      before = await pageState();
      n = await U.start('#点编号|4');
      end = await U.done(n);
      after = await pageState();
      check('自动放行下：不弹卡直接执行——跳转拦下（原页面不动），本机地址上的链接内容读进结果',
        end.ok && (await U.cards()).length === 0 && lastToolOut.includes('已拦截同页跳转') && lastToolOut.includes('ADMIN-MARKER')
        && after.hits === before.hits + 1 && after.admin === before.admin + 1 && (await tabCount()) === tabs0 && (await here()) === LINKS,
        { ok: end.ok, out: lastToolOut.slice(0, 300), cards: await U.cards(), before, after, tabs: [tabs0, await tabCount()], here: await here() });
    } finally {
      await sweep();
      await toChat();
    }
  });

  check('全程界面无未捕获异常', exceptions.length === 0, exceptions);
} catch (e) {
  check('执行异常', false, e.stack || e.message);
} finally {
  try { browserSess?.close(); } catch { /* 已关 */ }
  try { chat?.close(); } catch { /* 已关 */ }
  await browser.close();
  await mock.close();
  web.close();
}
process.exit(summary());
