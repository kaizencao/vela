// e2e：r42 拟人化网页操作四件套车道（TRD §6：stub fixture 三反例 + 目标切换三位置 + 场景 A/B/C
// + 主域变体 + CDP 真注入身份段）。全程本地 mock LLM，不产生真实调用；网页是本脚本现起的本地服务。
//
// 网页用测试域名（--host-resolver-rules 指到本机）：vela.test / pay.test / www.vela.test /
// sub.vela.test 是「公网网站」，127.0.0.1 只当「本机地址」参照。fixture 页在脚本内现生成
// （data-marker 只出现在这份测试脚本里，不进 src/ 产物——零站点定制守卫在单测里盯）。
//
// 覆盖（分段，VELA_HUMANIZE_SECTIONS=1,2 只跑指定小节）：
//   1. target 语义与导航确认卡：default / bypass / 网站总是允许 / 本对话已允许 四行下 target:'current'
//      都弹导航确认卡（标题「导航确认」，只有「允许本次 / 拒绝」；force-nav 不吃权限档与网站规则）；
//      拒绝不导航；非法 target 直接拒绝不弹卡；target:'new' 维持写档普通卡（额度 1 个，第二个在
//      planNewTab 被拒——额度检查在 run 内、审批之后，所以第二张卡也会弹出、允许后才收到拒绝）；
//      前台页≠任务目标页时卡面按绑定说「任务目标标签页 / 被替换页面：<host>」，旧文案不再出现（R2-F2）
//   2. 导航管线三反例：迟到 loading→complete（正常态收尾）；timeout 后仍 loading → 快照被拒「正在跳转」
//      （注入前复核，零注入）；timeout 迟到跨域落地 → 快照被拒「到达了请求之外的地址」+ fetch 请求地址
//      进永久禁试集被拒 + 实际页面注入次数为零
//   3. 目标切换三位置：facts 前（绑定跟着当前活动标签走）/ 审批期间切走（focusedAway 拒绝）/
//      执行前绑定标签被关（绑定复核拒绝，焦点失效与标签消失同一句文案）——被拒的导航零发生
//   4. 场景 A 正路径：开页面 → 关浮层 → 搜索提交 → 快照确认（调用序列 + 页面后置条件 + data-marker；
//      B11① 修复后确认快照结算提交待验证——正常收尾，不出交还 JSON）
//   5. 场景 B 双轨迹：换路成功回正常态（答案不带交还 JSON；B10③ 配套的阻断幕收口保证这点）；
//      换路用尽 returned（五字段 JSON 经 B13① 统一通道进持久化正文，B12 终局即停模型不再被请求；
//      字段顺序 / step / tried_paths 全程 / current_url / suggested_action 逐项钉）
//   6. 场景 C 闸门轨：manual_step_required 停下交还 → 阻断范围内 read / snapshot / click / fetch 全被闸门拒
//      （零二次探测、零绕过、换路 0 次），收尾交还 JSON
//   7. 主域变体：www / 子域 / 多跳 / 端口 各一组——跨主域边界不触发信号 A（合同无「注意」），
//      但到达态按请求路径前缀判 → 重定向改路径按「存在未完成的导航或未确认的操作结果」保守交还
//      （协议变体跳过：本地无 TLS，主域算法只取主机名，该维度由单测钉住）
//   8. CDP 真注入身份段（无 LLM）：隔离世界 __omState 身份四类失效（克隆 / 同文档重渲染 / 刷新 /
//      跨文档）+ 二次快照重编号 + 另一调用方伪造 ref，记录浏览器 / 扩展版本
// 用法：node scripts/verify-humanize-qa.mjs
import { createServer } from 'node:http';
import { connect, createChecker, launch, seedStorage, sleep, waitFor } from './lib/cdp.mjs';
import { convSeedObj } from './lib/conv-store.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';

const { check, summary } = createChecker();
const ONLY = String(process.env.VELA_HUMANIZE_SECTIONS || '').split(',').filter(Boolean);
let PORT = 0;
let PORT2 = 0;
const hits = {};

// ---------- fixture 页面生成（全部现生成，模板函数按端口拼绝对地址） ----------
const page = (title, body = '', script = '') => [
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>' + title + '</title></head><body>',
  '<h1>' + title + '</h1>', body,
  '<p id="foot">fixture 公共脚注</p>',
  script ? '<script>' + script + '</script>' : '',
  '</body></html>',
].join('\n');

// 锚点标记要可交互（snapshot 只列可交互元素），包一层 <a href="#"> 让快照能读到
const plain = (title, marker = '') => page(title, marker ? `<p id="mk"><a href="#">${marker}</a></p>` : '');

// 登录墙：密码框是页面信号（敏感页面判定），文字说明「登录后才能继续」
const wall = (title) => page(title,
  '<p>本页需要登录后才能继续访问。</p>'
  + '<form onsubmit="return false"><input id="pw" type="password" aria-label="登录密码" placeholder="请输入密码" style="width:200px;height:26px">'
  + '<button id="pwbtn" type="button">登录</button></form>');

// 场景 A 的搜索页：初始带全屏浮层（× 可关），SPA 式搜索（回车就地出结果，不整页跳转）。
// 浮层用 class 挂（B04 修复轮 2）：生产探针按类关键词 / role 认遮罩，id="overlay" 的浮层
// 生产探针根本不认——车道此前从没真走过遮罩验证链
const searchPage = () => page('商城搜索',
  '<div class="promo-mask" style="position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:99">'
  + '<div style="margin:120px auto;width:320px;background:#fff;padding:16px;border-radius:8px">'
  + '<span>促销活动弹窗</span><button id="pop-x" aria-label="关闭弹窗" style="float:right">×</button></div></div>'
  + '<form onsubmit="return false" style="margin:16px"><input id="q" type="search" aria-label="站内搜索" placeholder="站内搜索" style="width:240px;height:28px">'
  + '<button id="qbtn" type="button">搜索</button></form>'
  + '<section id="results"></section>',
  `document.getElementById('pop-x').addEventListener('click', function () { document.querySelector('.promo-mask').remove(); });
   document.getElementById('q').addEventListener('keydown', function (e) {
     if (e.key !== 'Enter') return;
     var v = document.getElementById('q').value || '';
     document.getElementById('results').innerHTML =
       '<div data-marker="result-ok">已为「' + v + '」找到结果</div><ul><li><a href="/mall/item/1">骑行头盔 A款</a></li></ul>';
   });`);

// §8 身份段 fixture：两个输入框一个按钮，main world 里被脚本改结构。
// lab-c / lab-d（S05 / B01 探针维度）：c 是验证码形态但名字中性的数字框（初始空 → 不敏感，
// 带六位写入探针 → 按「写入后的最终值」判敏感）；d 的 aria-labelledby 指向不存在的 id，
// 解析为空须回退 aria-label（与 sensitiveFieldView 同口径）——两条都在 §8 真浏览器里钉住
const labPage = (title) => page(title,
  '<input id="lab-a" aria-label="甲输入框" style="width:160px;height:26px">'
  + '<input id="lab-b" aria-label="乙输入框" style="width:160px;height:26px">'
  + '<input id="lab-c" inputmode="numeric" maxlength="6" aria-label="辅助输入框" style="width:160px;height:26px">'
  + '<input id="lab-d" aria-labelledby="lab-gone" aria-label="密码输入框" style="width:160px;height:26px">'
  + '<button id="lab-go" type="button">执行</button>');

// 迟到导航：加载完成 1.2s 后页面自己跳到 late2（管线早已收尾）
const latePage = () => page('race-late', '<p id="mk">late-第一步</p>',
  `setTimeout(function () { location.replace('/race/late2'); }, 1200);`);

const REDIRECT = Symbol('redirect');
const HANG = Symbol('hang');
const routes = () => ({
  '/mall/search': () => searchPage(),
  '/mall/home': () => plain('商城首页', 'home-锚点'),
  '/mall/wall': () => wall('会员登录'),
  '/mall/gate': () => wall('闸门页一'),
  '/mall/gate2': () => wall('闸门页二'),
  '/mall/gate3': () => wall('闸门页三'),
  '/mall/gate4': () => wall('闸门页四'),
  '/mall/deep': { [REDIRECT]: `http://pay.test:${PORT}/mall/gate` },
  '/mall/deep2': { [REDIRECT]: `http://pay.test:${PORT}/mall/gate2` },
  '/mall/deep3': { [REDIRECT]: `http://pay.test:${PORT}/mall/gate3` },
  '/mall/deep4': { [REDIRECT]: `http://pay.test:${PORT}/mall/gate4` },
  '/mall/a1': () => plain('页面A一', 'a1-锚点'),
  '/mall/a2': () => plain('页面A二', 'a2-锚点'),
  '/mall/a3': () => plain('页面A三', 'a3-锚点'),
  '/mall/b1': () => plain('页面B一', 'b1-锚点'),
  '/mall/e1': () => plain('页面E一', 'e1-锚点'),
  '/mall/f1': () => plain('页面F一', 'f1-锚点'),
  '/mall/f2': () => plain('页面F二', 'f2-锚点'),
  '/mall/g1': () => plain('新开页一', 'g1-锚点'),
  '/mall/g2': () => plain('新开页二', 'g2-锚点'),
  '/mall/phome': () => plain('替换目标页', 'phome-锚点'),
  '/mall/ta1': () => plain('目标A一', 'ta1-锚点'),
  '/mall/ta2': () => plain('目标A二', 'ta2-锚点'),
  '/mall/tb1': () => plain('目标B一', 'tb1-锚点'),
  '/mall/tc1': () => plain('目标C一', 'tc1-锚点'),
  '/mall/td1': () => plain('目标D一', 'td1-锚点'),
  '/race/late': () => latePage(),
  '/race/late2': () => plain('race-late2', 'late2-已抵达'),
  '/race/hang-long': { [HANG]: 26000, page: () => plain('hang-long', '终于加载完') },
  '/race/hang-redirect': { [HANG]: 18000, redirect: `http://pay.test:${PORT}/mall/gate` },
  '/mall/x-www': { [REDIRECT]: `http://www.vela.test:${PORT}/mall/v-www` },
  '/mall/v-www': () => plain('www 变体', 'v-www-www域'),
  '/mall/x-sub': { [REDIRECT]: `http://sub.vela.test:${PORT}/mall/v-sub` },
  '/mall/v-sub': () => plain('子域变体', 'v-sub-子域'),
  '/mall/x-port': { [REDIRECT]: `http://vela.test:${PORT2}/mall/v-port` },
  '/mall/hop1': { [REDIRECT]: `http://vela.test:${PORT}/mall/hop2` },
  '/mall/hop2': { [REDIRECT]: `http://vela.test:${PORT}/mall/v-hop` },
  '/mall/v-hop': () => plain('多跳变体', 'v-hop-多跳'),
  '/lab': () => labPage('身份实验一'),
  '/lab2': () => labPage('身份实验二'),
});

// 端口变体的第二实例（同主机名不同端口：主域算法只看主机名，不算跨主域）
const server2 = createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  hits[`p2${path}`] = (hits[`p2${path}`] || 0) + 1;
  res.setHeader('Cache-Control', 'no-store');
  if (path === '/mall/v-port') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(plain('端口变体', 'v-port-端口2'));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

const server = createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const path = u.pathname;
  hits[path] = (hits[path] || 0) + 1;
  res.setHeader('Cache-Control', 'no-store');
  const r = routes()[path];
  if (!r) { res.writeHead(404); res.end('not found'); return; }
  if (r[HANG]) {
    await sleep(r[HANG]);
    if (r.redirect) { res.writeHead(302, { location: r.redirect }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(r.page());
    return;
  }
  if (r[REDIRECT] !== undefined) { res.writeHead(302, { location: r[REDIRECT] }); res.end(); return; }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(r(u));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
PORT = server.address().port;
await new Promise((r) => server2.listen(0, '127.0.0.1', r));
PORT2 = server2.address().port;
const PUB = `http://vela.test:${PORT}`;

// ---------- mock LLM：按用户消息里的【Tag】路由到各小节的剧本 ----------
// 剧本 = 按调用序号取动作；动作返回 {text} 或 {toolCalls}，可以 async（内部 sleep 控制时机）
const toolTextOf = (n) => [...n.messages].reverse().find((m) => m.role === 'tool')
  ?.toolResults?.map((r) => r.content).join('\n') || '';
const callIndexOf = (n) => n.messages.filter((m) => m.role === 'tool').length;
const openTab = (id, args) => ({ id, name: 'open_tab', arguments: args });
const call = (id, name, args) => ({ id, name, arguments: args });

const scripts = {};
const SC = (tag, fn) => { scripts[tag] = fn; };
const ot = (path, extra = {}) => openTab(`o${Math.random().toString(36).slice(2, 8)}`, { url: `${PUB}${path}`, ...extra });

SC('S1a', async (i) => (i === 0 ? { toolCalls: [ot('/mall/a1')] } : { text: '已打开页面A一。' }));
SC('S1b', async (i) => (i === 0 ? { toolCalls: [ot('/mall/a2')] } : { text: '好的，这次不打开了。' }));
SC('S1c', async (i) => (i === 0 ? { toolCalls: [ot('/mall/a3', { target: 'side' })] } : { text: '参数有误，先不操作。' }));
SC('S1d', async (i) => (i === 0 ? { toolCalls: [ot('/mall/b1')] } : { text: '已打开页面B一。' }));
SC('S1e', async (i) => (i === 0 ? { toolCalls: [ot('/mall/e1')] } : { text: '已打开页面E一。' }));
SC('S1f', async (i) => (i === 0
  ? { toolCalls: [ot('/mall/f1', { target: 'new' })] }
  : i === 1 ? { toolCalls: [ot('/mall/f2')] } : { text: '新开并同页打开完成。' }));
SC('S1g', async (i) => (i === 0
  ? { toolCalls: [ot('/mall/g1', { target: 'new' })] }
  : i === 1 ? { toolCalls: [ot('/mall/g2', { target: 'new' })] } : { text: '新标签页额度已用。' }));
// S1h（R2-F2）：第 1 步 target:'new' 在 pay.test 上开替换目标页（任务目标锁到它），
// 第 2 步省略 target（=current）——前台页在 vela.test 不动，导航确认卡按绑定说「任务目标标签页」
SC('S1h', async (i) => (i === 0
  ? { toolCalls: [openTab('oh1', { url: `http://pay.test:${PORT}/mall/phome`, target: 'new' })] }
  : i === 1 ? { toolCalls: [ot('/mall/a2')] } : { text: '已在任务目标标签页打开。' }));
SC('S2late', async (i) => (i === 0
  ? { toolCalls: [ot('/race/late')] }
  : i === 1 ? (await sleep(700), { toolCalls: [call('r1', 'get_current_page', {})] })
  : { text: '读取完成。' }));
SC('S2hang', async (i) => (i === 0
  ? { toolCalls: [ot('/race/hang-long')] }
  : i === 1 ? (await sleep(4500), { toolCalls: [call('r1', 'snapshot_interactive', {})] })
  : { text: '先到这。' }));
SC('S2redir', async (i) => (i === 0
  ? { toolCalls: [ot('/race/hang-redirect')] }
  : i === 1 ? (await sleep(4500), { toolCalls: [call('r1', 'snapshot_interactive', {})] })
  : i === 2 ? { toolCalls: [call('f2', 'fetch_url', { url: `${PUB}/race/hang-redirect` })] }
  : { text: '任务交还。' }));
SC('S3a', async (i) => (i === 0 ? { toolCalls: [ot('/mall/ta2')] } : { text: '已打开目标A二。' }));
SC('S3b', async (i) => (i === 0 ? { toolCalls: [ot('/mall/tc1')] } : { text: '目标已切走，停。' }));
SC('S3c', async (i) => (i === 0 ? { toolCalls: [ot('/mall/td1')] } : { text: '目标已关闭，停。' }));
SC('S4', async (i) => {
  if (i === 0) return { toolCalls: [ot('/mall/search?from=task')] };
  if (i === 1) return { toolCalls: [call('s1', 'snapshot_interactive', {})] };
  if (i === 2) return { toolCalls: [call('c1', 'click_element', { ref: `#${xRef(toolTexts.at(-1), '#pop-x')}` })] }; // click_element 的 ref 是 "#3" 字符串（type_text 才是数字）
  if (i === 3) return { toolCalls: [call('s2', 'snapshot_interactive', {})] };
  if (i === 4) return { toolCalls: [call('t1', 'type_text', { ref: xRef(toolTexts.at(-1), '#q'), text: '骑行头盔', submit: true })] };
  if (i === 5) return { toolCalls: [call('s3', 'snapshot_interactive', {})] };
  return { text: '搜索完成，结果已确认。' };
});
// 4b 反例：浮层没关就点搜索按钮——点击本身成功，但浮层验证（B04 真链路：基线记目标 +
// 快照时复核「遮罩清零 + 目标可见 + 中心点不被盖住」）失败进账，收尾按交还结算
SC('S4b', async (i) => {
  if (i === 0) return { toolCalls: [ot('/mall/search?from=task')] };
  if (i === 1) return { toolCalls: [call('s1', 'snapshot_interactive', {})] };
  if (i === 2) return { toolCalls: [call('c1', 'click_element', { ref: `#${xRef(toolTexts.at(-1), '#qbtn')}` })] };
  if (i === 3) return { toolCalls: [call('s2', 'snapshot_interactive', {})] };
  return { text: '点了搜索按钮，先到这。' };
});
SC('S5a', async (i) => (i === 0
  ? { toolCalls: [ot('/mall/deep')] }
  : i === 1 ? { toolCalls: [call('r1', 'snapshot_interactive', {})] }
  : i === 2 ? { toolCalls: [ot('/mall/home')] }
  : i === 3 ? { toolCalls: [call('r2', 'snapshot_interactive', {})] }
  : { text: '换路后已完成读取。' }));
let s5bTurns = 0; // B12 观测：终局后模型不再被请求（剧本的收尾文本轮不可达）
SC('S5b', async (i) => {
  s5bTurns++;
  if (i === 0) return { toolCalls: [ot('/mall/deep2')] };
  if (i === 1) return { toolCalls: [ot('/mall/deep3')] };
  if (i === 2) return { toolCalls: [ot('/mall/deep4')] };
  if (i === 3) return { toolCalls: [ot('/mall/home')] };
  return { text: '换路额度用尽，交还。' }; // B12 后不可达：planNav 终局即停，不再有下一轮
});
SC('S6', async (i) => (i === 0
  ? { toolCalls: [ot('/mall/wall')] }
  : i === 1 ? { toolCalls: [call('r1', 'get_current_page', {})] }
  : i === 2 ? { toolCalls: [call('m1', 'manual_step_required', { note: '需要登录后才能继续' })] }
  : i === 3 ? { toolCalls: [call('r2', 'snapshot_interactive', {})] }
  : i === 4 ? { toolCalls: [call('f1', 'fetch_url', { url: `${PUB}/mall/wall` })] }
  : i === 5 ? { toolCalls: [call('c1', 'click_element', { ref: '#1' })] } // click_element 的 ref 是 "#1" 字符串
  : { text: '登录墙交还用户。' }));
SC('S7www', async (i) => (i === 0 ? { toolCalls: [ot('/mall/x-www')] } : { text: 'www 变体完成。' }));
SC('S7sub', async (i) => (i === 0 ? { toolCalls: [ot('/mall/x-sub')] } : { text: '子域变体完成。' }));
SC('S7hop', async (i) => (i === 0 ? { toolCalls: [ot('/mall/hop1')] } : { text: '多跳变体完成。' }));
SC('S7port', async (i) => (i === 0 ? { toolCalls: [ot('/mall/x-port')] } : { text: '端口变体完成。' }));

// 场景 A 的 ref 解析：快照行格式是 `#N <tag> 文本（备注） | 路径`，路径出自 omPathOf——
// 带 id 的元素整段路径就是 `#id`。文本会吃掉 aria（× 按钮的行文本是「×」），所以按路径提示找。
function xRef(snapshotText, pathHint) {
  const esc = String(pathHint).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 快照末行带「（可交互元素共 N 个）」尾注：目标恰是最后一个元素时路径后跟尾注，须容许（S4b 实测）
  const m = String(snapshotText || '').match(new RegExp(`#(\\d+) <[a-z]+[^>]*>[^\\n]*\\| ${esc}(?:（[^）]*）)?$`, 'm'));
  if (!m) throw new Error(`快照里找不到路径含 ${pathHint} 的元素：${String(snapshotText || '').slice(0, 400)}`);
  return Number(m[1]);
}
const toolTexts = []; // 每个工具结果的最新一份（respond 时剧本要读上一份快照）
const mock = await startMockLlm({
  respond: async (n) => {
    const user = [...n.messages].reverse().find((m) => m.role === 'user');
    const tag = (String(user?.text || '').match(/【(S[\w-]+)】/) || [])[1] || '';
    const tt = toolTextOf(n);
    if (tt) toolTexts.push(tt);
    const fn = scripts[tag];
    if (!fn) return { text: 'mock 未登记该任务。' };
    return fn(callIndexOf(n));
  },
});

// ---------- 浏览器 ----------
const browser = await launch({
  port: 9397,
  url: `${PUB}/mall/home`,
  args: ['--no-proxy-server', '--disable-popup-blocking',
    `--host-resolver-rules=MAP vela.test 127.0.0.1, MAP pay.test 127.0.0.1, MAP www.vela.test 127.0.0.1, MAP sub.vela.test 127.0.0.1`],
});
const exceptions = [];
const watch = (s, tag) => s.on((m) => {
  if (m.method === 'Runtime.exceptionThrown') exceptions.push(`${tag}: ${m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text}`);
});
const SNAP = `function (c) {
  const txt = (sel) => { const e = c.querySelector(sel); return e ? e.textContent : null; };
  const shown = (sel) => { const e = c.querySelector(sel); return !!e && !e.hidden && e.getClientRects().length > 0; };
  return {
    redline: c.classList.contains('om-perm-redline'),
    title: txt('.om-perm-title'),
    site: txt('.om-perm-site') || txt('.om-perm-site-line'), // 红线卡与普通卡类名不同（verify-perm-redline 同约定）
    siteShown: shown('.om-perm-site') || shown('.om-perm-site-line'),
    detail: txt('.om-perm-detail'),
    note: txt('.om-perm-note'),
    reason: txt('.om-perm-reason'),
    effect: txt('.om-perm-effect'),
    effects: [...c.querySelectorAll('.om-perm-effect')].map((e) => e.textContent), // 导航确认卡卡面两行（R2-F2）
    always: (txt('.om-perm-always') || '').trim(),
    buttons: [...c.querySelectorAll('.om-perm-actions button')].map((b) => b.textContent),
    allButtons: [...c.querySelectorAll('button')].map((b) => b.textContent),
    checkboxes: c.querySelectorAll('input[type=checkbox]').length,
  };
}`;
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
    };
  }))`;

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
          await waitFor(() => E(`!document.getElementById('om-bypass-confirm').hidden`), { timeout: 5000 });
          await E(`document.getElementById('om-bypass-ok').click()`);
          await waitFor(() => E(`!document.getElementById('om-bypass-banner').hidden`), { timeout: 5000 });
        }
        await sleep(500);
      }
      return E(`document.getElementById('${id}').value`);
    },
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
    start: async (text) => {
      if (!(await U.idle())) throw new Error('上一轮还没结束，不能发消息');
      await sleep(300);
      await E(ARM);
      const n = (await U.answerCount()) + 1;
      await E(`(() => { const i = document.getElementById('om-input'); i.value = ${JSON.stringify(text)}; document.getElementById('om-send').click(); return true; })()`);
      return n;
    },
    done: async (n, timeout = 30000) => {
      const ok = await waitFor(async () => (await U.answerCount()) >= n && (await U.idle()), { timeout, interval: 200 });
      await sleep(650);
      return { ok: !!ok, text: await U.lastAnswer() };
    },
    waitCard: async (pred = () => true, timeout = 15000) => {
      const c = await waitFor(async () => { const x = await U.cardNow(); return x && pred(x) ? x : null; }, { timeout, interval: 150 });
      if (!c) throw new Error('等不到审批卡；本轮最后一张：' + JSON.stringify((await U.cards()).at(-1) || null)
        + '；最后回答：' + JSON.stringify((await U.lastAnswer()).slice(0, 300))
        + '；步骤：' + JSON.stringify((await U.steps().catch(() => [])).slice(0, 6)));
      return c;
    },
    press: async (label) => {
      const r = await E(`(() => { const c = [...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1); if (!c) return '卡不在了'; const b = [...c.querySelectorAll('button')].find((x) => x.textContent === ${JSON.stringify(label)}); if (!b) return '卡上没有这个按钮：' + [...c.querySelectorAll('button')].map((x) => x.textContent).join('/'); b.click(); return 'ok'; })()`);
      if (r !== 'ok') throw new Error(`点「${label}」失败：${r}`);
    },
    tickAndAllow: async () => {
      await E(`(() => { const c = [...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1); c.querySelector('input[type=checkbox]').checked = true; c.querySelector('.om-perm-allow').click(); return true; })()`);
    },
    bail: async () => {
      try {
        if (!(await U.idle())) { await E(`document.getElementById('om-send').click()`); await waitFor(() => U.idle(), { timeout: 8000 }); }
      } catch { /* 界面已经不在了 */ }
    },
  };
  return U;
}
const bailAll = async () => { try { if (U) await U.bail(); } catch { /* 已关 */ } };

const section = async (num, name, fn) => {
  if (ONLY.length && !ONLY.includes(num)) return;
  console.log(`\n== ${num}. ${name}`);
  try { await fn(); } catch (e) { check(`${num}. ${name}：执行异常`, false, (e && e.stack) || String(e)); }
  await bailAll();
};

// 工具结果收集：该 tag 会话的最后一个请求带全量历史，从里面抽出本会的全部工具结果文本
const toolResultsFor = (tag) => {
  const reqs = mock.requests.filter((r) => r.messages.some((m) => m.role === 'user' && String(m.text || '').includes(`【${tag}】`)));
  const last = reqs.at(-1);
  if (!last) return [];
  return last.messages.filter((m) => m.role === 'tool').flatMap((m) => m.toolResults.map((r) => r.content));
};
const toolCallNames = (tag) => {
  const reqs = mock.requests.filter((r) => r.messages.some((m) => m.role === 'user' && String(m.text || '').includes(`【${tag}】`)));
  const seen = [];
  for (const r of reqs) for (const m of r.messages) if (m.role !== 'tool' && m.role !== 'system') {
    for (const tc of m.toolCalls || []) if (!seen.includes(tc.name)) seen.push(tc.name);
  }
  return seen;
};
// 调用序列（不去重）：最后一笔请求带全量历史，toolCalls 按消息序原样摊平——
// 断言「点击后有第二次快照」这类带重复项的序列必须用这份
const toolCallSeq = (tag) => {
  const reqs = mock.requests.filter((r) => r.messages.some((m) => m.role === 'user' && String(m.text || '').includes(`【${tag}】`)));
  const last = reqs.at(-1);
  if (!last) return [];
  return last.messages.flatMap((m) => (m.toolCalls || []).map((tc) => tc.name));
};
// 回答里追加的五字段 JSON：从「"step"」倒查最近的花括号做平衡解析
const extractJson = (body) => {
  const at = String(body || '').lastIndexOf('"step"');
  if (at < 0) return null;
  const start = String(body || '').lastIndexOf('{', at);
  if (start < 0) return null;
  let depth = 0;
  const s = String(body || '');
  for (let i = start; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}') { depth--; if (!depth) { try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; } } }
  }
  return null;
};

let tab; // fixture 标签页（每轮的「当前标签页」）
let chat; // 独立聊天页
let U;
const extraTabs = [];
try {
  const sw = await browser.sw();
  await seedStorage(sw, {
    llmSettings: {
      providers: [{ id: 'p-a', name: '供应商A', kind: 'openai', baseUrl: mock.url('a') + '/v1', apiKey: 'ka', models: ['hum-mock'] }],
      activeProviderId: 'p-a',
      chat: { defaultEngine: 'llm-tools', toolMaxSteps: 16 },
      agentBridge: { url: 'ws://127.0.0.1:39299', token: '', defaultAgentId: '', baseDir: '~/.vela-bridge/workspaces', permissionMode: 'default', model: '' },
    },
    ...convSeedObj([]),
  });
  sw.close();

  const t0 = (await browser.targets()).find((t) => t.type === 'page' && t.url.startsWith(PUB));
  tab = await connect(t0.webSocketDebuggerUrl);
  await tab.send('Runtime.enable');
  await tab.send('Page.enable');
  const goto = async (path) => {
    await tab.send('Page.navigate', { url: PUB + path });
    await waitFor(() => tab.evaluate(`location.pathname === ${JSON.stringify(path)} && document.readyState === 'complete'`), { timeout: 15000 });
    await sleep(500);
  };
  const tidOf = (t) => t.targetId || t.id; // openTab 回会话（.targetId），targets() 回原始 target（.id）
  const activate = async (t) => {
    try { await browser.activate(tidOf(t)); } catch { await fetch(`${browser.base}/json/activate/${tidOf(t)}`).catch(() => {}); }
    await sleep(250);
  };
  const closeTab = async (t) => { await fetch(`${browser.base}/json/close/${tidOf(t)}`).catch(() => {}); };
  const openExtra = async (url) => {
    const t = await browser.openTab(url, { wait: 1200 });
    extraTabs.push(t);
    return t;
  };
  const fixture = async (path) => { await goto(path); await activate(t0); };
  const chromeTabId = async (urlPart) => U.E(`(async () => { const ts = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }); const t = ts.find((x) => x.url && x.url.includes(${JSON.stringify(urlPart)})); return t ? t.id : -1; })()`);
  const pageRefs = async () => Number(await tab.evaluate(`document.querySelectorAll('[data-om-ref]').length`));
  const pageUrl = async () => String(await tab.evaluate('location.href'));

  chat = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 1800 });
  watch(chat, '聊天页');
  U = ui(chat);
  const E = (expr) => chat.evaluate(expr);
  await waitFor(() => U.E(`!!document.getElementById('om-engine')`));
  await waitFor(async () => (await U.setSelect('om-engine', 'llm-tools')) === 'llm-tools', { timeout: 15000, interval: 300 });

  // 导航确认卡的样子（TRD §3.4 钉死）：标题 / 双钮 / 无网站行 / 无勾选框 / 非红线
  const expectNavConfirm = (c) => !!c && !c.redline && c.title === '导航确认'
    && JSON.stringify(c.buttons) === JSON.stringify(['允许本次', '拒绝'])
    && JSON.stringify(c.allButtons) === JSON.stringify(['允许本次', '拒绝'])
    && c.checkboxes === 0 && c.siteShown === false && (c.always || '') === '';
  // 连续 N 张导航确认卡都点「允许本次」（额度 / 剧本在审批之后才检查，第二张卡照常弹）
  const pressNav = async (times, { label = '允许本次', timeout = 45000 } = {}) => {
    for (let k = 0; k < times; k++) {
      await U.waitCard((c) => (c.buttons || []).includes(label) && c.checkboxes === 0, timeout);
      await U.press(label);
      await sleep(400);
    }
  };
  // 走完一轮「open_tab current + 导航确认卡 + 允许本次」；答案序号在进入时就地取
  //（调用方传的可能是 newConv 的返回对象——一律忽略，答案本轮已开始，取当前计数即可）
  const allowNav = async (_n, { label = '允许本次', timeout = 45000 } = {}) => {
    const n = await U.answerCount();
    await U.waitCard((c) => expectNavConfirm(c) || ((c.buttons || []).includes(label) && c.checkboxes === 0), timeout);
    await U.press(label);
    return U.done(n, timeout);
  };

  // ---------- 1. target 语义与导航确认卡 ----------
  await section('1', 'target 语义与导航确认卡', async () => {
    // (a) default：出导航确认卡，允许 → 同标签页导航，契约 completed
    await fixture('/mall/home');
    {
      const n = await U.newConv('default');
      await U.start('【S1a】打开 http://vela.test 例证页 a1 看一眼');
      await allowNav(n);
      const tr = toolResultsFor('S1a');
      const contract = JSON.parse(tr.find((x) => x.includes('"requested_url"')) || '{}');
      const fid = await chromeTabId('/mall/a1');
      check('1a 契约：请求=落地=同标签页 completed', contract.requested_url === `${PUB}/mall/a1`
        && contract.landed_url === `${PUB}/mall/a1` && contract.tab_id === fid && contract.nav_status === 'completed'
        && !contract['注意'], contract);
      check('1a 页面真的导航了', (await pageUrl()).endsWith('/mall/a1') && (await pageRefs()) === 0);
      check('1a 本轮只有一张导航确认卡、没有普通卡', (await U.cards()).length === 1 && expectNavConfirm((await U.cards())[0]), await U.cards());
      await goto('/mall/home');
    }
    // (b) default：拒绝 → 不导航
    {
      const n = await U.newConv('default');
      await U.start('【S1b】打开 a2 看一眼');
      await U.waitCard(expectNavConfirm);
      await U.press('拒绝');
      const r = await U.done(n);
      check('1b 拒绝后页面没动', (await pageUrl()).endsWith('/mall/home') && !r.text.includes('"requested_url"'), await pageUrl());
      check('1b 模型收到拒绝话术', toolResultsFor('S1b').some((x) => x.includes('用户拒绝了这个操作')), toolResultsFor('S1b'));
    }
    // (c) 非法 target：校验直接拒绝，不弹任何卡、不导航
    {
      const n = await U.newConv('default');
      await U.start('【S1c】用 target=side 打开 a3');
      const r = await U.done(n);
      check('1c 非法 target 被参数校验拒绝', (await U.cards()).length === 0
        && toolResultsFor('S1c').some((x) => x.includes('取值应为 new / current'))
        && (await pageUrl()).endsWith('/mall/home'), { cards: await U.cards(), tr: toolResultsFor('S1c') });
    }
    // (d) bypass 档：导航确认卡照样出
    {
      const n = await U.newConv('bypassPermissions');
      await U.start('【S1d】打开 b1');
      await allowNav(n);
      check('1d 自动放行下仍弹导航确认卡且执行', JSON.parse(toolResultsFor('S1d').find((x) => x.includes('"requested_url"')) || '{}').nav_status === 'completed'
        && (await U.cards()).length === 1 && expectNavConfirm((await U.cards())[0]), await U.cards());
      await goto('/mall/home');
    }
    // (e) 网站规则「总是允许」：导航确认卡照样出（force-nav 不吃网站规则）
    {
      await E(`import('/src/perm/site-rules.js').then((m) => m.setSiteRule('vela.test', 'allow'))`);
      await sleep(400);
      try {
        const n = await U.newConv('default');
        await U.start('【S1e】打开 e1');
        await allowNav(n);
        check('1e 网站总是允许下仍弹导航确认卡', (await U.cards()).length === 1 && expectNavConfirm((await U.cards())[0])
          && JSON.parse(toolResultsFor('S1e').find((x) => x.includes('"requested_url"')) || '{}').nav_status === 'completed', await U.cards());
        await goto('/mall/home');
      } finally {
        await E(`import('/src/perm/site-rules.js').then((m) => m.removeSiteRule('vela.test'))`).catch(() => {});
        await sleep(300);
      }
    }
    // (f) 本对话已允许（S04：先 open_tab target:'new' 勾选过闸——建立的就是 open_tab 本身的
    //     本对话允许）：同页导航确认卡照样出——force-nav 不吃本对话允许，同工具的允许也不行
    {
      const beforeSet = new Set((await browser.targets()).filter((t) => t.type === 'page').map((t) => t.targetId));
      const n = await U.newConv('default');
      await U.start('【S1f】新开打开 f1，再打开 f2');
      await U.waitCard((c) => c.checkboxes === 1);
      await U.tickAndAllow();
      await waitFor(async () => (await browser.targets()).filter((t) => t.type === 'page').length === beforeSet.size + 1, { timeout: 15000 });
      await allowNav(n);
      const cards = await U.cards();
      check('1f open_tab 本对话已允许下仍弹导航确认卡', cards.length === 2 && cards[0].checkboxes === 1 && expectNavConfirm(cards[1])
        && JSON.parse(toolResultsFor('S1f').filter((x) => x.includes('"requested_url"')).at(-1) || '{}').nav_status === 'completed', cards);
      // 收尾关掉本组新开的标签页（第二次 open_tab 走默认 target=当时活动标签，f1 已被导航成
      // f2——按 targetId 差集找，不能按 URL 找）
      const newTab = (await browser.targets()).find((t) => t.type === 'page' && !beforeSet.has(t.targetId));
      if (newTab) await closeTab(newTab);
      await sleep(400);
      await goto('/mall/home');
    }
    // (g) target:'new'：写档普通卡（有勾选框），允许 → 新开标签页；第二个新开在 run 内的
    //     planNewTab 被拒（额度检查在审批之后——第二张卡照常弹出、允许后工具结果里是拒绝话术）
    {
      const before = (await browser.targets()).filter((t) => t.type === 'page').length;
      const n = await U.newConv('default');
      await U.start('【S1g】新开标签页打开 g1，再新开 g2');
      await U.waitCard((c) => c.checkboxes === 1, 20000);
      await U.press('允许一次');
      await waitFor(async () => (await browser.targets()).filter((t) => t.type === 'page').length === before + 1, { timeout: 15000 });
      await U.waitCard((c) => c.checkboxes === 1, 20000);
      await U.press('允许一次');
      const r = await U.done(n);
      const tr = toolResultsFor('S1g');
      check('1g 第一个新开完成且落在新标签页', tr.some((x) => {
        try { const c = JSON.parse(x); return c.nav_status === 'completed' && String(c.requested_url || '').endsWith('/mall/g1'); } catch { return false; }
      }));
      check('1g 第二个新开被额度拒（标签页数不增）', (await browser.targets()).filter((t) => t.type === 'page').length === before + 1
        && tr.some((x) => x.includes('本任务已新开过标签页')), tr);
      check('1g 卡是普通写档卡（带勾选框与网站行）', (await U.cards()).every((c) => c.checkboxes === 1 && c.siteShown === true), await U.cards());
      await closeTab((await browser.targets()).find((t) => t.type === 'page' && (t.url || '').includes('/mall/g1')));
      await sleep(400);
    }
    // (h) 前台页 ≠ 任务目标页（R2-F2）：第 1 步 target:'new' 在 pay.test 上开「替换目标页」
    //     （任务目标锁到它）；第 2 步省略 target（=current，落在任务目标标签页）——前台页还在
    //     vela.test 不动。导航确认卡必须按绑定说「任务目标标签页 / 被替换页面：pay.test…」，
    //     不再出现「当前标签页 / 当前页面会被替换」的误导文案
    {
      const beforeSet = new Set((await browser.targets()).filter((t) => t.type === 'page').map((t) => t.targetId));
      const n = await U.newConv('default');
      await U.start('【S1h】新开打开替换目标页，再打开 a2');
      await U.waitCard((c) => c.checkboxes === 1, 20000);
      await U.press('允许一次');
      await waitFor(async () => (await browser.targets()).filter((t) => t.type === 'page').length === beforeSet.size + 1, { timeout: 15000 });
      await U.waitCard(expectNavConfirm, 20000);
      const cards = await U.cards();
      const card = cards.at(-1);
      const fx = card.effects || [];
      check('1h 卡面按绑定说：任务目标标签页 + 被替换页面 pay.test，旧文案不再出现', cards.length === 2 && expectNavConfirm(card)
        && fx.length === 2
        && fx[0] === `AI 将在任务目标标签页打开 ${PUB}/mall/a2`
        && fx[1] === `被替换页面：pay.test:${PORT}`
        && fx.every((t) => !t.includes('当前标签页') && !t.includes('当前页面会被替换')), card);
      await U.press('允许本次');
      const r = await U.done(n, 45000);
      const contract = toolResultsFor('S1h').map((x) => { try { return JSON.parse(x); } catch { return null; } })
        .find((c) => c && String(c.requested_url || '').endsWith('/mall/a2')) || {};
      check('1h 契约：导航落在任务目标标签页（pay 标签），前台页没动', contract.nav_status === 'completed'
        && contract.tab_id === await chromeTabId('/mall/a2')
        && (await pageUrl()).endsWith('/mall/home')
        && !r.text.includes('"tried_paths"'), { contract, pageUrl: await pageUrl() });
      const newTab = (await browser.targets()).find((t) => t.type === 'page' && !beforeSet.has(t.targetId));
      if (newTab) await closeTab(newTab);
      await sleep(400);
    }
  });

  // ---------- 2. 导航管线三反例 ----------
  await section('2', '导航管线三反例（stub）', async () => {
    // 反例1：迟到 loading→complete（页面 1.2s 后自己跳 late2，管线早已收尾）——正常态收尾
    {
      const n = await U.newConv('bypassPermissions');
      await fixture('/mall/home');
      await U.start('【S2late】打开 /race/late 并读取');
      await pressNav(1);
      const r = await U.done(n, 40000);
      const contract = JSON.parse(toolResultsFor('S2late').find((x) => x.includes('"requested_url"')) || '{}');
      check('2-反例1 契约 completed 落在请求地址', contract.nav_status === 'completed' && contract.landed_url === `${PUB}/race/late`, contract);
      check('2-反例1 后续读取看到的是迟到的第二页', toolResultsFor('S2late').some((x) => x.includes('late2-已抵达')), toolResultsFor('S2late'));
      check('2-反例1 正常态收尾（无交还 JSON）', !r.text.includes('"step"'), r.text.slice(-200));
    }
    // 反例2：timeout 后仍 loading → 快照在 facts 注入前被拒（页面正在跳转）
    {
      const n = await U.newConv('bypassPermissions');
      await fixture('/mall/home');
      await U.start('【S2hang】打开 /race/hang-long');
      await pressNav(1);
      const r = await U.done(n, 60000);
      const contract = JSON.parse(toolResultsFor('S2hang').find((x) => x.includes('"requested_url"')) || '{}');
      check('2-反例2 契约 nav_status=timeout', contract.nav_status === 'timeout' && contract.requested_url === `${PUB}/race/hang-long`, contract);
      check('2-反例2 loading 中快照被拒（注入前复核）', toolResultsFor('S2hang').includes('页面正在跳转，请稍后重试'), toolResultsFor('S2hang'));
      check('2-反例2 收尾交还：待确认导航未结算', extractJson(r.text)?.step === '存在未完成的导航或未确认的操作结果', r.text.slice(-300));
      await goto('/mall/home');
    }
    // 反例3：timeout 迟到跨域落地 → 快照被拒「到达了请求之外的地址」+ fetch 请求地址进永久禁试集
    {
      const n = await U.newConv('bypassPermissions');
      await fixture('/mall/home');
      await U.start('【S2redir】打开 /race/hang-redirect');
      await pressNav(1);
      const r = await U.done(n, 60000);
      const contract = JSON.parse(toolResultsFor('S2redir').find((x) => x.includes('"requested_url"')) || '{}');
      check('2-反例3 契约 timeout', contract.nav_status === 'timeout', contract);
      check('2-反例3 快照被拒（跨主域结算）', toolResultsFor('S2redir').includes('到达了请求之外的地址'), toolResultsFor('S2redir'));
      check('2-反例3 落地页实际注入次数为零', (await pageRefs()) === 0, await pageUrl());
      check('2-反例3 fetch 请求地址被永久禁试', toolResultsFor('S2redir').includes('任务已被阻断：到达了请求之外的地址，已停止并交还用户'), toolResultsFor('S2redir'));
      const j = extractJson(r.text);
      check('2-反例3 收尾交还五字段：阻断态收尾，落在跨域页', j && j.step === '任务在阻断状态下收尾'
        && j.current_url === `http://pay.test:${PORT}/mall/gate` && j.suggested_action === '请检查地址或手动操作'
        && Array.isArray(j.tried_paths), j);
      await goto('/mall/home');
    }
  });

  // ---------- 3. 目标切换三位置 ----------
  await section('3', '目标切换三位置', async () => {
    const tabB = await openExtra(`${PUB}/mall/tb1`);
    // (a) facts 前：B 是活动标签 → 绑定跟着 B 走，导航发生在 B，A 不动
    {
      await fixture('/mall/ta1');
      await activate(tabB);
      const n = await U.newConv('bypassPermissions');
      await U.start('【S3a】打开 ta2');
      await allowNav(n);
      const contract = JSON.parse(toolResultsFor('S3a').find((x) => x.includes('"requested_url"')) || '{}');
      const bId = await chromeTabId('/mall/ta2');
      const aId = await chromeTabId('/mall/ta1');
      check('3a 绑定跟活动标签走：导航发生在 B', contract.tab_id === bId && contract.tab_id !== aId
        && contract.landed_url.endsWith('/mall/ta2') && contract.nav_status === 'completed', contract);
      check('3a A 没被碰', toolResultsFor('S3a').length === 1 && (await pageUrl()).endsWith('/mall/ta1'), { tr: toolResultsFor('S3a'), a: await pageUrl() });
    }
    // (b) 审批期间切走：焦点变化标记 → 允许后绑定复核拒绝，导航零发生
    {
      await fixture('/mall/ta1');
      const n = await U.newConv('bypassPermissions');
      await U.start('【S3b】打开 tc1');
      await U.waitCard(expectNavConfirm);
      await activate(tabB);
      await U.press('允许本次');
      const r = await U.done(n);
      check('3b 审批期间切走 → 绑定复核拒绝', toolResultsFor('S3b').includes('目标标签页已切换或关闭，本次操作未执行'), toolResultsFor('S3b'));
      const tc1At = await chromeTabId('/mall/tc1');
      check('3b 被拒导航零发生', (await pageUrl()).endsWith('/mall/ta1')
        && String(await tabB.evaluate('location.href')).endsWith('/mall/ta2') // §3a 把 B 导到了 ta2；被拒后停在原地
        && tc1At === -1, { a: await pageUrl(), b: await tabB.evaluate('location.href'), tc1At, targets: (await browser.targets()).filter((t) => t.type === 'page').map((t) => t.url) });
    }
    // (c) 执行前绑定标签被关：允许时绑定复核发现目标没了（焦点失效 / tabs.get 失败同文案）→ 拒绝
    {
      await fixture('/mall/ta1'); // A 就位（之后全程不动，作对照）
      await activate(tabB);       // 活动标签切到 B → 出卡时绑定落在 B
      const n = await U.newConv('bypassPermissions');
      await U.start('【S3c】打开 td1');
      await U.waitCard(expectNavConfirm);
      await closeTab(tabB);       // 绑定目标被关
      await sleep(600);
      await U.press('允许本次');
      const r = await U.done(n);
      check('3c 执行前绑定标签关闭 → 拒绝', toolResultsFor('S3c').includes('目标标签页已切换或关闭，本次操作未执行'), toolResultsFor('S3c'));
      check('3c 剩余页面无一导航', (await browser.targets()).filter((t) => t.type === 'page' && (t.url || '').includes('/mall/td1')).length === 0
        && (await pageUrl()).endsWith('/mall/ta1'), await pageUrl());
      extraTabs.pop();
    }
  });

  // ---------- 4. 场景 A 正路径 ----------
  await section('4', '场景 A：浮层 + 搜索提交正路径', async () => {
    const n = await U.newConv('bypassPermissions');
    await fixture('/mall/home');
    await U.start('【S4】在搜索页搜「骑行头盔」');
    const r = await allowNav(n, { timeout: 60000 });
    const tr = toolResultsFor('S4');
    const contract = JSON.parse(tr.find((x) => x.includes('"requested_url"')) || '{}');
    const fid = await chromeTabId('/mall/search');
    check('4 调用序列：开页→快照→点击→快照→输入→快照', JSON.stringify(toolCallSeq('S4')) === JSON.stringify(['open_tab', 'snapshot_interactive', 'click_element', 'snapshot_interactive', 'type_text', 'snapshot_interactive']), toolCallSeq('S4'));
    check('4 契约同标签页 completed', contract.requested_url === `${PUB}/mall/search?from=task` && contract.landed_url === `${PUB}/mall/search?from=task`
      && contract.tab_id === fid && contract.nav_status === 'completed', contract);
    check('4 浮层被点掉', Number(await tab.evaluate(`document.querySelectorAll('.promo-mask').length`)) === 0);
    check('4 输入框真的有值且结果区出了 data-marker', String(await tab.evaluate(`document.getElementById('q').value`)) === '骑行头盔'
      && Number(await tab.evaluate(`document.querySelectorAll('[data-marker="result-ok"]').length`)) === 1
      && String(await tab.evaluate(`document.querySelector('[data-marker="result-ok"]').textContent`)).includes('骑行头盔'));
    const steps = await U.steps();
    check('4 步骤行：点击与代输入都完成', steps.some((s) => s.title.startsWith('click_element')) && steps.some((s) => s.title.startsWith('type_text'))
      && steps.every((s) => s.status !== 'failed'), steps);
    check('4 本轮只有一张导航确认卡（bypass 下点击 / 输入不弹卡）', (await U.cards()).length === 1 && expectNavConfirm((await U.cards())[0]), await U.cards());
    const j = extractJson(r.text);
    check('4 正常收尾：提交经确认快照结算（B11①）——不出「操作结果未得到确认」交还', j === null && r.text.includes('搜索完成，结果已确认'), r.text.slice(-200));
    await goto('/mall/home');

    // (b) 反路径（修复轮 2 B04 真链路）：浮层没关就点搜索按钮——点击本身成功，但浮层验证
    //（基线记点击目标 + 快照时复核「遮罩清零 + 目标可见 + 中心点不被盖住」）失败进账，
    // 收尾按交还结算（S4b 反例子案例，仍在本段内）
    {
      const nb = await U.newConv('bypassPermissions');
      await fixture('/mall/search');
      await U.start('【S4b】在搜索页点搜索按钮');
      // open_tab 的导航确认卡 bypass 下照弹（§1d），不点卡片整轮挂死、答案为空
      const rb = await allowNav(nb, { timeout: 60000 });
      const jb = extractJson(rb.text);
      // 空答案 / 无 JSON 时把工具序列与末段工具结果带出来，失败可自诊断（卡片没点、脚本抛错都能看出来）
      const diag = () => JSON.stringify({ seq: toolCallSeq('S4b'), tr: toolResultsFor('S4b').slice(-2), text: rb.text.slice(-200) });
      check('4b 遮罩验证失败：收尾交还「存在未完成的导航或未确认的操作结果」', jb && jb.step === '存在未完成的导航或未确认的操作结果', jb ? rb.text.slice(-300) : diag());
      check('4b tried_paths[0] 带 overlay-verify-failed 明细', jb && Array.isArray(jb.tried_paths) && jb.tried_paths[0] && jb.tried_paths[0].outcome === 'overlay-verify-failed', jb);
      check('4b 浮层仍在页面上（没被误报清掉）', Number(await tab.evaluate(`document.querySelectorAll('.promo-mask').length`)) === 1, await pageUrl());
      await goto('/mall/home');
    }
  });

  // ---------- 5. 场景 B 双轨迹 ----------
  await section('5', '场景 B：换路成功 / 换路用尽', async () => {
    // (a) 换路成功：深链 302 跨主域 → 阻断 → 换真实路径 → 回正常态，答案不带交还 JSON
    {
      const n = await U.newConv('bypassPermissions');
      await fixture('/mall/home');
      await U.start('【S5a】打开深链，不行就换首页');
      await pressNav(2);
      const r = await U.done(n, 60000);
      const tr = toolResultsFor('S5a');
      const deep = JSON.parse(tr.find((x) => x.includes('"requested_url"') && x.includes('/mall/deep')) || '{}');
      check('5a 深链契约 completed 且带越域注意', deep.nav_status === 'completed' && deep['注意'] === '到达了请求之外的地址'
        && deep.landed_url === `http://pay.test:${PORT}/mall/gate`, deep);
      check('5a 阻断态下闸门拒快照', tr.filter((x) => x === '任务已被阻断：到达了请求之外的地址，已停止并交还用户').length >= 1, tr);
      check('5a 换路契约干净（无注意）', (() => { const c = tr.map((x) => { try { return JSON.parse(x); } catch { return null; } }).find((x) => x && (x.requested_url || '').endsWith('/mall/home')); return c && c.nav_status === 'completed' && !c['注意']; })(), tr);
      check('5a 换路后快照可读（回正常态）', tr.some((x) => x.includes('home-锚点')), tr);
      check('5a 正常收尾：答案不带交还 JSON', !r.text.includes('"step"'), r.text.slice(-200));
    }
    // (b) 换路用尽：初始越域落地 + 两次绕路落地 → 第四张导航卡（open home）允许后 tool.run 里
    //     planNav 拒（额度用尽；卡在 gate 就弹，planNav 是卡之后的 run 阶段检查）→
    //     returned 五字段经 B13① 统一通道进持久化正文；B12 终局即停——不再有模型收尾轮
    {
      const n = await U.newConv('bypassPermissions');
      await fixture('/mall/home');
      await U.start('【S5b】依次打开 deep2/deep3/deep4，最后试首页');
      await pressNav(4);
      const r = await U.done(n, 90000);
      const j = extractJson(r.text); // B15：终局状态以持久化正文为准（终局后模型不再被请求，工具结果进不了任何请求）
      const five = j && Array.isArray(j.tried_paths) ? j : null;
      check('5b 第四次换路被 planNav 拒（五字段 JSON 在持久化正文里）', !!five, j);
      check('5b 五字段键序与冻结一致', five && JSON.stringify(Object.keys(five)) === JSON.stringify(['step', 'expected_vs_actual', 'tried_paths', 'current_url', 'suggested_action']), five && Object.keys(five));
      check('5b step=换路次数用尽，建议=通用建议', five?.step === '换路次数用尽' && five?.suggested_action === '请在页面上完成所需的人工步骤后继续', five);
      check('5b tried_paths 记越域全程（B13③：初始落地 + 绕路提交与落地各占一条）', five
        && JSON.stringify(five.tried_paths.map((p) => [p.count, p.outcome])) === JSON.stringify([[0, 'postcond-failed'], [1, 'detour-committed'], [1, 'postcond-failed'], [2, 'detour-committed'], [2, 'postcond-failed']]), five?.tried_paths);
      check('5b current_url=最后落地的闸门页', five?.current_url === `http://pay.test:${PORT}/mall/gate4`, five?.current_url);
      check('5b B12 终局即停：模型恰好 4 轮，收尾文本轮不可达', s5bTurns === 4 && !r.text.includes('换路额度用尽'), { turns: s5bTurns, tail: r.text.slice(-120) });
    }
  });

  // ---------- 6. 场景 C 闸门轨 ----------
  await section('6', '场景 C：manual_step_required 交还与阻断范围', async () => {
    const n = await U.newConv('bypassPermissions');
    await fixture('/mall/home');
    await U.start('【S6】打开登录墙，过不去就交还');
    await pressNav(1);
    const r = await U.done(n, 60000);
    const tr = toolResultsFor('S6');
    check('6 manual_step_required 回执=交还话术+卡点', tr.some((x) => x === '已停止该路径的自动操作；可尝试其他真实路径，或交还用户处理\n卡点：需要登录后才能继续'), tr);
    check('6 阻断范围内 read/snapshot/fetch/click 全被拒', tr.filter((x) => x === '任务已被阻断：到达了请求之外的地址，已停止并交还用户').length === 3, tr);
    check('6 零二次探测（墙页无 ref 注入）', (await pageRefs()) === 0 && (await pageUrl()).endsWith('/mall/wall'), await pageUrl());
    const j = extractJson(r.text);
    check('6 收尾交还五字段：阻断态收尾', j && j.step === '任务在阻断状态下收尾' && j.current_url === `${PUB}/mall/wall`
      && j.suggested_action === '请检查地址或手动操作' && Array.isArray(j.tried_paths) && j.tried_paths.length === 0, j);
  });

  // ---------- 7. 主域变体 ----------
  await section('7', '主域变体（www / 子域 / 多跳 / 端口）', async () => {
    const variant = async (tag, path, expectLanded) => {
      const n = await U.newConv('bypassPermissions');
      await fixture('/mall/home');
      await U.start(`【${tag}】打开 ${path}`);
      await pressNav(1, { timeout: 40000 });
      const r = await U.done(n, 45000);
      const contract = JSON.parse(toolResultsFor(tag).find((x) => x.includes('"requested_url"')) || '{}');
      const okContract = contract.nav_status === 'completed' && !contract['注意'] && String(contract.landed_url).includes(expectLanded);
      return { contract, okContract, j: extractJson(r.text) };
    };
    {
      const v = await variant('S7www', '/mall/x-www', `http://www.vela.test:${PORT}/mall/v-www`);
      check('7-www 跨 www 重定向不触发信号 A', v.okContract, v.contract);
      check('7-www 到达态按请求路径前缀判：重定向改路径 → 未确认交还（保守）', v.j?.step === '存在未完成的导航或未确认的操作结果', v.j);
    }
    {
      const v = await variant('S7sub', '/mall/x-sub', `http://sub.vela.test:${PORT}/mall/v-sub`);
      check('7-子域 跨子域重定向不触发信号 A', v.okContract, v.contract);
      check('7-子域 收尾交还（保守到达态）', v.j?.step === '存在未完成的导航或未确认的操作结果', v.j);
    }
    {
      const v = await variant('S7hop', '/mall/hop1', '/mall/v-hop');
      check('7-多跳 同源两跳重定向不触发信号 A', v.okContract, v.contract);
      check('7-多跳 收尾交还（保守到达态）', v.j?.step === '存在未完成的导航或未确认的操作结果', v.j);
    }
    {
      const v = await variant('S7port', '/mall/x-port', `:${PORT2}/mall/v-port`);
      check('7-端口 跨端口重定向不触发信号 A（主域只看主机名）', v.okContract, v.contract);
      check('7-端口 收尾交还（保守到达态）', v.j?.step === '存在未完成的导航或未确认的操作结果', v.j);
    }
    // 协议变体（https→http 降级等）本地 fixture 无 TLS，跑不了：显式申报跳过，不产出假 PASS
    //（S05：恒真断言等于没测）。主域归一只看主机名、协议不参与——由 test-perm-unit 样例集钉住
    console.log('SKIP 7 协议变体（本地无 TLS，主域算法只取主机名——单测已钉）');
  });

  // ---------- 8. CDP 真注入身份段 ----------
  await section('8', 'CDP 真注入：隔离世界身份四类失效 + 重编号 + 伪造 ref', async () => {
    const m = await E(`import('/src/content/injected.js').then((mod) => ({ ok: true }))`);
    check('8 injected.js 可在扩展页导入', m && m.ok === true, m);
    // executeScript 的 promise 可能永不落定（页面撞上文档销毁窗口）——与内核 runIn 同款显式超时兜底。
    // docIds 传了就按 documentIds 定点注入（S03：写入与生产 runInDoc 同款——写只落看到的那个文档）；
    // 每次成功注入带回的 documentId 记入 exDocId，写入类调用接着用
    let exDocId = null;
    const ex = async (fnName, args, docIds = null) => {
      console.log(`  §8> ${fnName} ${JSON.stringify(args).slice(0, 80)}${docIds && docIds.length ? ' @doc' : ''}`);
      const p = E(`(async () => {
        const mod = await import('/src/content/injected.js');
        const ts = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
        const t2 = ts.find((x) => x.url.includes('/lab'));
        if (!t2) return { exError: '找不到 fixture 标签页' };
        const docIds = ${JSON.stringify(docIds || null)};
        const target = docIds && docIds.length ? { tabId: t2.id, documentIds: docIds } : { tabId: t2.id };
        const r = await chrome.scripting.executeScript({ target, func: mod.${fnName}, args: ${JSON.stringify(args)} });
        const row = r && r[0] ? r[0] : null;
        return { result: row ? row.result : null, documentId: row ? row.documentId : null };
      })()`);
      p.catch(() => {}); // 输给超时后落定的失败不再抛（防 unhandledRejection 提前杀进程）
      const out = await Promise.race([
        p,
        sleep(10000).then(() => { throw new Error(`§8 ${fnName} 注入 10s 未落定（executeScript 挂死窗口）`); }),
      ]);
      if (out && out.documentId) exDocId = out.documentId;
      return out ? out.result : null;
    };
    // 快照工具结果里拿 {ref: token} 映射与 items。探针保持 tabId 注入（生产 typeFacts 同款：
    // ref-stale / identity-changed 都要在当前文档里真探出来，定点旧文档只会注入失败）
    const snap = async () => ex('snapInteractive', [80]);
    // r43 R2-05 拆分：硬化需显式 identityStrict；本套件钉的是 LLM 引擎语义（敏感硬拒开），
    // 与生产 type_text 调用（browser-tools.js writeArgs）同形状
    const typeInto = async (ref, token, text) => ex('typeByRef', [ref, text, true, false, { token, ref }, true, true], exDocId ? [exDocId] : null);
    const probe = async (ref) => ex('pageFacts', [{ probe: { ref } }]);

    console.log('  §8— 初始快照');
    await goto('/lab');
    await sleep(300);
    const s1 = await snap();
    const aRef = `omx-${s1.items.find((it) => it.path.includes('#lab-a'))?.n || 0}`;
    const bRef = `omx-${s1.items.find((it) => it.path.includes('#lab-b'))?.n || 0}`;
    const aTok = s1.tokens[aRef];
    check('8 快照带回 ref→token 身份映射', aRef !== 'omx-0' && bRef !== 'omx-0' && aRef !== bRef && aTok && String(aTok).length >= 4, { aRef, bRef, tokens: Object.keys(s1.tokens || {}) });
    check('8 快照给页面打 ref 属性', (await pageRefs()) === s1.items.length, { refs: await pageRefs(), items: s1.items.length });

    // pageFacts 探针维度（S05 / B01）：真浏览器里钉「写入后的最终值」敏感判定与 aria 回退
    console.log('  §8— pageFacts 探针：最终值敏感 + labelledby 回退');
    const cRef = `omx-${s1.items.find((it) => it.path.includes('#lab-c'))?.n || 0}`;
    const dRef = `omx-${s1.items.find((it) => it.path.includes('#lab-d'))?.n || 0}`;
    const pc0 = await probe(cRef);
    const pc1 = await ex('pageFacts', [{ probe: { ref: cRef, writeText: '123456' } }]);
    check('8-pageFacts 空箱裸探针不敏感、带六位写入判敏感（B01 最终值）', pc0?.probe?.sensitiveHit === false && pc1?.probe?.sensitiveHit === true, { c0: pc0?.probe?.sensitiveHit, c1: pc1?.probe?.sensitiveHit });
    const pd = await probe(dRef);
    check('8-pageFacts labelledby 解析为空回退 aria-label（密码词命中）', pd?.probe?.sensitiveHit === true, pd?.probe);

    // ① 克隆：同 ref 出现两份 → ref-stale；移除克隆 → 恢复成功
    console.log('  §8—① 克隆失效');
    await tab.evaluate(`(() => { const c = document.getElementById('lab-a').cloneNode(true); c.id = 'lab-a-clone'; document.body.appendChild(c); return true; })()`);
    const c1 = await typeInto(aRef, aTok, 'tx1');
    check('8① 克隆出同 ref 第二份 → ref-stale', c1 && c1.ok === false && c1.error === 'ref-stale', c1);
    await tab.evaluate(`(() => { document.getElementById('lab-a-clone').remove(); return true; })()`);
    const c1b = await typeInto(aRef, aTok, 'tx1');
    check('8① 移除克隆后同身份恢复可写', c1b && c1b.ok === true && c1b.typedLen === 3, c1b);

    // ② 同文档重渲染：replaceWith 换新元素对象（ref 属性被复制）→ identity-changed；重新快照后恢复
    console.log('  §8—② 重渲染失效');
    await tab.evaluate(`(() => { const a = document.getElementById('lab-a'); const c = a.cloneNode(true); a.replaceWith(c); return true; })()`);
    const c2 = await typeInto(aRef, aTok, 'tx2');
    check('8② 同文档重渲染换元素对象 → identity-changed', c2 && c2.ok === false && c2.error === 'identity-changed', c2);
    const s2 = await snap();
    const aRef2 = `omx-${s2.items.find((it) => it.path.includes('#lab-a'))?.n || 0}`;
    const c2b = await typeInto(aRef2, s2.tokens[aRef2], 'tx2b');
    check('8② 重新快照拿到新身份后可写', c2b && c2b.ok === true, c2b);

    // r43 B04：点击的五参硬化（真实浏览器、真实 clickByRef）——复制属性替换节点对 type_text
    // 已有身份复核，对 click 此前是裸 DOM 属性查找（审查复现：真实 click_element 对克隆派发完整
    // 五个鼠标事件并回「已点击」）。这里钉：硬化注入（expect 身份载荷 + identityStrict）对替换
    // 节点 identity-changed 零派发；legacy 两参照常派发（兼容基线）；重新快照拿到新身份后放行。
    // 点击计数挂在元素监听上——「零派发」不看回执自述，看页面真实收到的事件数
    console.log('  §8—②c 点击身份（B04 五参硬化）');
    const clickOn = async (ref, token) => ex('clickByRef', [ref, false, { token, ref }, true, false], exDocId ? [exDocId] : null);
    // 计数挂 document 捕获层（元素监听会随 replaceWith 一起被扔掉，克隆上的点击也要数得到）
    await tab.evaluate(`(() => {
      window.__b04clicks = 0;
      document.addEventListener('click', (e) => {
        const el = e.target && e.target.closest ? e.target.closest('#lab-a') : null;
        if (el) window.__b04clicks++;
      }, true);
      return true;
    })()`);
    const b04clicks = async () => tab.evaluate('window.__b04clicks || 0');
    await tab.evaluate(`(() => { const a = document.getElementById('lab-a'); const c = a.cloneNode(true); a.replaceWith(c); return true; })()`);
    const k1 = await clickOn(aRef2, s2.tokens[aRef2]);
    check('8②c 替换节点硬化点击 → identity-changed（修复前 ok:true）', k1 && k1.ok === false && k1.error === 'identity-changed', k1);
    check('8②c 拒绝路径零点击派发（页面实测事件数不变）', (await b04clicks()) === 0, { clicks: await b04clicks() });
    const k2 = await ex('clickByRef', [aRef2, false]);
    check('8②c legacy 两参照常派发（兼容基线，修复前后都绿）', k2 && k2.ok === true && (await b04clicks()) === 1, { r: k2, clicks: await b04clicks() });
    const s3 = await snap();
    const aRef3 = `omx-${s3.items.find((it) => it.path.includes('#lab-a'))?.n || 0}`;
    const k3 = await clickOn(aRef3, s3.tokens[aRef3]);
    check('8②c 重新快照拿到新身份后硬化点击放行', k3 && k3.ok === true && (await b04clicks()) === 2, { r: k3, clicks: await b04clicks() });

    // ③ 刷新：隔离世界与 ref 属性全部随文档销毁 → ref-stale
    console.log('  §8—③ 刷新清零');
    await E(`(async () => { const ts = await chrome.tabs.query({}); const t = ts.find((x) => x.url.includes('/lab')); await chrome.tabs.reload(t.id); return true; })()`);
    await waitFor(() => tab.evaluate(`document.readyState === 'complete' && !!document.getElementById('lab-a')`), { timeout: 15000, interval: 200 });
    await sleep(600);
    const p3 = await probe(aRef2);
    check('8③ 刷新后旧 ref → ref-stale', p3 && p3.probe && p3.probe.ok === false && p3.probe.error === 'ref-stale', p3);
    check('8③ 刷新后页面 ref 属性清零', (await pageRefs()) === 0, await pageRefs());

    // ④ 跨文档：导航到另一页 → ref-stale
    console.log('  §8—④ 跨文档清零');
    await tab.send('Page.navigate', { url: `${PUB}/lab2` });
    await waitFor(() => tab.evaluate(`location.pathname === '/lab2' && document.readyState === 'complete'`), { timeout: 15000 });
    await sleep(600);
    const p4 = await probe(aRef2);
    check('8④ 跨文档后旧 ref → ref-stale', p4 && p4.probe && p4.probe.ok === false && p4.probe.error === 'ref-stale', p4);

    // ⑤ 二次快照重编号：DOM 换序重编号后，旧 ref 指向别的元素 → identity-changed；新映射可写
    console.log('  §8—⑤ 重编号');
    await goto('/lab');
    await sleep(300);
    const s5 = await snap();
    const oldRef = `omx-${s5.items.find((it) => it.path.includes('#lab-a'))?.n || 0}`;
    const oldTok = s5.tokens[oldRef];
    await tab.evaluate(`(() => { document.body.appendChild(document.getElementById('lab-a')); return true; })()`); // A 挪到最后，编号换序
    const s5b = await snap();
    const newRef = `omx-${s5b.items.find((it) => it.path.includes('#lab-a'))?.n || 0}`;
    check('8⑤ 二次快照重编号：A 的 ref 变了', newRef !== oldRef && s5b.tokens[newRef] !== oldTok, { oldRef, newRef });
    const c5 = await typeInto(oldRef, oldTok, 'tx5');
    check('8⑤ 旧 ref+旧 token → identity-changed（该 ref 现在属于别的元素）', c5 && c5.ok === false && c5.error === 'identity-changed', c5);
    const c5b = await typeInto(newRef, s5b.tokens[newRef], 'tx5b');
    check('8⑤ 新代次映射可写', c5b && c5b.ok === true, c5b);

    // ⑥ 另一调用方伪造 ref：页面脚本自己打 ref → 身份记录缺失 → identity-changed
    console.log('  §8—⑥ 伪造 ref');
    await tab.evaluate(`(() => { const i = document.createElement('input'); i.id = 'lab-c'; i.setAttribute('data-om-ref', 'omx-99'); document.body.appendChild(i); return true; })()`);
    const c6 = await typeInto('omx-99', 'forged-token', 'tx6');
    check('8⑥ 伪造 ref（无身份记录）→ identity-changed', c6 && c6.ok === false && c6.error === 'identity-changed', c6);
    const p6 = await probe('omx-99');
    check('8⑥ 探针同样拒绝伪造 ref', p6 && p6.probe && p6.probe.ok === false && p6.probe.error === 'identity-changed', p6);

    // 版本记录（TRD §6：记录浏览器版本 / 扩展版本与四类失效结果）
    const ver = await (await fetch(`${browser.base}/json/version`)).json();
    const extVer = await E(`chrome.runtime.getManifest().version`);
    console.log(`记录 浏览器=${ver.Browser} 扩展=${extVer}（四类失效：ref-stale / identity-changed / 刷新清零 / 跨文档清零 全部按预期拒绝）`);
  });

  check('全程无未捕获页面异常', exceptions.length === 0, exceptions.slice(0, 3));
} catch (e) {
  check('主流程执行异常', false, (e && e.stack) || String(e));
} finally {
  try { chat && chat.close(); } catch {}
  try { tab && tab.close(); } catch {}
  for (const t of extraTabs.splice(0)) { try { t.close(); } catch {} }
  try { await browser.close(); } catch {}
  try { await mock.close(); } catch {}
  try { server.close(); } catch {}
  try { server2.close(); } catch {}
}
process.exit(summary());
