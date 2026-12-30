// e2e：网站规则（第四轮）——设置页「权限与网站」面板、#site= 定位、「禁止 / 总是允许」的效果、
// 亲手发起的一轮里只读工具能读被禁止的网页本身。
// 写法照 verify-perm-redline.mjs：本机起固定样例页的服务，vela.test 当「公网网站」，
// shop.vela.test（它的另一个子域）当第二个网站——子域是不同的网站。全程 mock LLM。
//
// 测试浏览器里的 bridge 地址写在没人听的端口（ws://127.0.0.1:39299），而且是在打开任何扩展页面
// 之前写进存储的（launch 先开 about:blank，种子经 SW 写完才开设置页 / 聊天页）——设置页一打开就会
// 去连 bridge，地址是默认值的话会连上用户正在用的真实 bridge。跑之前和跑完之后各查一次
// 39217 端口的监听与 vela-bridge 协议注册表，前后必须一样（不一样 = 碰到了用户的 bridge，测试算失败）。
//
// 覆盖：
//   1. 设置页面板：空状态 / 添加（网址归一）/ 搜索 / 改档 / 删除 / 重载还在 / 保存全部不碰规则 /
//      覆盖保留最近使用 / 非法输入 / 清空全部的两段确认
//   2. 规则满 200 条：加满后拒绝新增，删一条又能加
//   3. #site= 定位：有规则滚到行并高亮约 2 秒；没有规则预填输入框并聚焦；空 / 非法不动；hashchange 也认
//   4. 「禁止」：联网读取 / 读当前页 / 点击都不弹卡、每步写「已按网站规则跳过」带「解除禁止」；
//      list_tabs 不列被禁网站的标签页并注明条数；点「解除禁止」删规则、按钮消失备注留着、回到普通卡
//   5. 「总是允许」：非红线操作自动执行带「撤销」并记最近使用（面板里显示「今天」）；红线照样弹卡；
//      点「撤销」删规则、回到普通卡
//   6. 亲手发起的例外（页内聊天卡「总结此页」）：被禁网页上只读工具读得到页面本身，点击照旧跳过；
//      顺带抽查卡片界面里的步骤行也有「解除禁止」
//   7. 重启浏览器（同一份 profile）：规则还在、「禁止」照常生效
// 用法：node scripts/verify-site-rules.mjs        （环境变量 VELA_SITE_SECTIONS=1,4 只跑指定小节，调试用）
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, createChecker, launch, seedStorage, sleep, waitFor } from './lib/cdp.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';

const { check, summary } = createChecker();
const PAGES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pages');
const SHOTS = process.env.VELA_SITE_SHOTS || join(tmpdir(), 'vela-site-rules-shots'); // 截图目录：默认系统临时目录，VELA_SITE_SHOTS 可覆盖
const ONLY = String(process.env.VELA_SITE_SECTIONS || '').split(',').filter(Boolean);
mkdirSync(SHOTS, { recursive: true });

// ---------- 用户的 bridge 不能碰：前后各查一次 39217 监听与 vela-bridge 注册表 ----------
const sh = (cmd, args) => new Promise((res) => execFile(cmd, args, { encoding: 'utf8', timeout: 15000 }, (e, stdout, stderr) => res({ code: e && typeof e.code === 'number' ? e.code : 0, out: `${stdout || ''}\n${stderr || ''}`.trim() })));
async function envSnapshot() {
  if (process.platform !== 'win32') return 'skip';
  const ps = await sh('powershell', ['-NoProfile', '-Command', '$c = Get-NetTCPConnection -LocalPort 39217 -State Listen -ErrorAction SilentlyContinue; if ($c) { "LISTEN " + ($c | Select-Object -First 1).OwningProcess } else { "NONE" }']);
  const reg = await sh('reg', ['query', 'HKCU\\Software\\Classes\\vela-bridge\\shell\\open\\command']);
  return JSON.stringify({ port: ps.out.trim(), regCode: reg.code, reg: reg.code === 0 ? reg.out.replace(/\s+/g, ' ').trim() : 'MISSING' });
}
const envBefore = await envSnapshot();

// ---------- 本地网页 ----------
const ROUTES = {
  '/goods/detail': 'pay.html',
  '/about': 'plain.html',
  '/shop': 'shop.html',
  '/admin': 'admin.html',
  '/_fixtures/hit-recorder.js': 'hit-recorder.js',
};
const hits = {};
const cache = new Map();
const web = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  hits[path] = (hits[path] || 0) + 1;
  const file = ROUTES[path];
  if (!file) { res.writeHead(404); res.end('not found'); return; }
  try {
    if (!cache.has(file)) cache.set(file, await readFile(join(PAGES, file), 'utf8'));
    res.writeHead(200, { 'content-type': file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(cache.get(file).replaceAll('{{PORT}}', String(web.address().port)));
  } catch (e) { res.writeHead(500); res.end(String(e)); }
});
await new Promise((r) => web.listen(0, '127.0.0.1', r));
const PORT = web.address().port;
const PUB = `http://vela.test:${PORT}`; // 「公网网站」
const SUB = `http://shop.vela.test:${PORT}`; // 第二个网站：vela.test 的子域

// ---------- 卡片文案（判定层给的原文；这里写死，判定文案改了测试就红） ----------
const TAIL = '付款、删除、登录这类操作每次都会问你，建议你自己操作。';
const R2 = '点击目标写着「支付」，像是付款、下单、删除、发送或授权一类的操作，建议你确认后再执行。';
const BLOCK_NOTE = '已按网站规则跳过';
const ALLOW_NOTE = '已按网站规则自动允许';
const BLOCK_MSG = '用户禁止在这个网站使用 Vela';
const INVALID_ERROR = '请输入网址或主机名，例如 docs.example.com';
const FULL_ERROR = '网站规则已满（200 条），先删掉几条再添加。';
const TAIL_NOTE = '（另有 2 个标签页在禁止的网站上，没有列出）';

// ---------- mock LLM：按用户消息里的标签出工具调用 ----------
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let lastToolOut = ''; // 模型这一轮看到的最后一个工具结果的原文（list_tabs 的筛选结果拿这个比）
const omTags = new Map(); // 手钉的元素序号（id → ref）：快照会把全页 omx-* 抹掉重排，点之前 retag 把序号重钉回目标元素
const mock = await startMockLlm({
  respond: async (req) => { // async：#点编号 要先 retag（mock-llm 对 respond 的返回值有 await）
    const lastUser = req.messages.map((m) => m.role).lastIndexOf('user');
    const mine = req.messages.slice(lastUser + 1).filter((m) => m.role === 'tool').flatMap((m) => m.toolResults);
    const turn = mine.length;
    const last = turn ? String(mine.at(-1).content) : '';
    if (turn) lastToolOut = last;
    const user = req.messages[lastUser]?.text || '';
    const call = (id, name, args) => ({ toolCalls: [{ id: `${id}-${turn}`, name, arguments: args }] });
    if (/请总结下面的网页内容/.test(user)) { // 「总结此页」：读页 → 快照 → 点一下 → 收尾
      if (turn === 0) return call('page', 'get_current_page', {});
      if (turn === 1) return call('snap', 'snapshot_interactive', {});
      if (turn === 2) return call('click', 'click_element', { ref: '#1' });
      return { text: `总结：${last}` };
    }
    const click = /^#点击\|(.+)$/.exec(user);
    if (click) {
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
    if (user === '#当前页') return turn === 0 ? call('page', 'get_current_page', {}) : { text: `当前网页：${last.slice(0, 300)}` };
    if (user === '#列标签') return turn === 0 ? call('tabs', 'list_tabs', {}) : { text: `标签页：${last}` };
    const read = /^#读\|(\S+)$/.exec(user);
    if (read) return turn === 0 ? call('read', 'fetch_url', { url: read[1] }) : { text: `读取结果：${last}` };
    return { text: 'mock 默认回答' };
  },
});

// ---------- 浏览器（持久 profile：第 7 节要真的重启一遍） ----------
const PROFILE = mkdtempSync(join(tmpdir(), 'vela-site-rules-'));
const ARGS = ['--no-proxy-server', '--host-resolver-rules=MAP vela.test 127.0.0.1, MAP shop.vela.test 127.0.0.1'];
let browser = await launch({ port: 9394, url: 'about:blank', profileDir: PROFILE, args: ARGS });
// 全局看门狗：任何一个 await 挂死都不会让脚本永远跑下去（正常全程几分钟）。到点杀浏览器强退。
const WATCHDOG_MS = Number(process.env.VELA_SITE_WATCHDOG_MS || 15 * 60 * 1000);
const watchdog = setTimeout(() => {
  console.error(`\n看门狗：${Math.round(WATCHDOG_MS / 60000)} 分钟没跑完，强制收场（多半是某个 CDP 调用挂死在半路）`);
  try { browser?.close(); } catch { /* 已关 */ }
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref?.();

// ---------- 审批卡 / 步骤行的页面内快照（与 verify-perm-redline 同款） ----------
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
    note: txt('.om-perm-note'),
    reason: txt('.om-perm-reason'),
    siteLine: txt('.om-perm-site-line'),
    effect: txt('.om-perm-effect'),
    manage: txt('.om-perm-manage'),
    always: (txt('.om-perm-always') || '').trim(),
    buttons: [...c.querySelectorAll('.om-perm-actions button')].map((b) => b.textContent),
    allButtons: [...c.querySelectorAll('button')].map((b) => b.textContent),
    checkboxes: c.querySelectorAll('input[type=checkbox]').length,
    inputs: c.querySelectorAll('input').length,
    children: [...c.children].map((e) => e.className),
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
      buttons: head ? head.querySelectorAll('button').length : -1,
      btnTexts: head ? [...head.querySelectorAll('button')].map((b) => b.textContent) : [],
    };
  }))`;

// 一个聊天界面（独立聊天页 / 页内聊天卡共用同一文档）的操作 helper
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
        await sleep(500);
      }
      return E(`document.getElementById('${id}').value`);
    },
    newConv: async () => {
      if (!(await U.idle())) throw new Error('上一轮还没结束，不能新建对话');
      await E(`document.getElementById('om-new').click()`);
      await waitFor(() => E(`document.querySelectorAll('#om-messages .om-msg').length === 0`), { timeout: 8000 });
      const engine = await U.setSelect('om-engine', 'llm-tools');
      if (engine !== 'llm-tools') throw new Error(`引擎切不到 LLM 任务（现在是 ${engine}）`);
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
      // 诊断（只在超时打）：本轮结束时界面上的消息 / 流式态 / 引擎 / 页面可见文字开头
      if (!ok) {
        const dbg = await U.E(`JSON.stringify({ msgs: document.querySelectorAll('#om-messages .om-msg').length, answers: document.querySelectorAll('.om-msg-answer').length, bodies: document.querySelectorAll('.om-msg-answer .om-body').length, streaming: document.getElementById('om-send')?.classList.contains('om-streaming'), engine: document.getElementById('om-engine')?.value, page: document.body.innerText.slice(0, 260) })`).catch((e) => 'eval失败: ' + e.message);
        console.log(`DEBUG done(ok=${ok}, n=${n}, mockReqs=${mock.requests.length}): ` + dbg);
      }
      return { ok: !!ok, text: await U.lastAnswer() };
    },
    waitCard: async (pred = () => true, timeout = 15000) => {
      const c = await waitFor(async () => { const x = await U.cardNow(); return x && pred(x) ? x : null; }, { timeout, interval: 150 });
      if (!c) throw new Error('等不到审批卡；本轮记到的最后一张：' + JSON.stringify((await U.cards()).at(-1) || null) + '；本轮最后一条回答：' + JSON.stringify((await U.lastAnswer()).slice(0, 300)));
      return c;
    },
    press: async (label) => {
      const r = await E(`(() => { const c = [...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1); if (!c) return '卡不在了'; const b = [...c.querySelectorAll('button')].find((x) => x.textContent === ${JSON.stringify(label)}); if (!b) return '卡上没有这个按钮：' + [...c.querySelectorAll('button')].map((x) => x.textContent).join('/'); b.click(); return 'ok'; })()`);
      if (r !== 'ok') throw new Error(`点「${label}」失败：${r}`);
    },
    // 步骤行上的「撤销 / 解除禁止」按钮（.om-agent-step-action）
    stepAction: async (label) => {
      const r = await E(`(() => { const b = [...document.querySelectorAll('.om-agent-step-action')].find((x) => x.textContent === ${JSON.stringify(label)}); if (!b) return 'no-btn'; b.click(); return 'ok'; })()`);
      if (r !== 'ok') throw new Error(`点步骤行的「${label}」失败：${r}`);
    },
    bail: async () => {
      try {
        if (!(await U.idle())) { await E(`document.getElementById('om-send').click()`); await waitFor(() => U.idle(), { timeout: 8000 }); }
      } catch { /* 界面已经不在了 */ }
    },
  };
  return U;
}

// 断言：普通审批卡（title 由调用方传——点击卡按目标文字显示，这里不猜）。
// 这里的卡都在 vela.test 上（点击 / 联网读取按网站算）：带网站行、三个按钮、「管理网站规则」
const expectNormal = (c, title, site = 'vela.test') => !!c
  && c.redline === false && c.role === null && c.warn === null && c.reason === null
  && c.title === `请求执行：${title}` && typeof c.detail === 'string' && c.detail.length > 0
  && c.checkboxes === 1 && c.always === '本对话不再询问此类操作'
  && typeof c.effect === 'string' && c.effect.length > 0
  && c.siteLine === `网站 ${site}` && c.manage === '管理网站规则'
  && JSON.stringify(c.buttons) === JSON.stringify(['允许一次', '在本网站总是允许', '拒绝'])
  && JSON.stringify(c.allButtons) === JSON.stringify(['允许一次', '在本网站总是允许', '拒绝', '管理网站规则'])
  && JSON.stringify(c.children) === JSON.stringify(['om-perm-title', 'om-perm-site-line', 'om-perm-effect', 'om-perm-detail', 'om-perm-always', 'om-perm-actions', 'om-perm-manage'])
  && c.note === null;
// 断言：红线卡（还是那两个按钮，网站规则不豁免；二十五轮 warn「⚠」字符换 triangle-alert
// 内联 SVG——等强度同步：结构断言 role=alert + om-perm-redline 类 + warn 容器内存在 svg）
const expectRedline = (c) => !!c
  && c.redline === true && c.role === 'alert' && c.warn === 'svg'
  && String(c.title || '').startsWith('请求执行：点击「立即支付」')
  && c.site === '网站 vela.test' && c.siteShown === true
  && c.reason === R2 + TAIL
  && JSON.stringify(c.buttons) === JSON.stringify(['允许一次', '拒绝'])
  && JSON.stringify(c.allButtons) === JSON.stringify(['允许一次', '拒绝'])
  && c.checkboxes === 0 && c.inputs === 0 && c.always === ''
  && c.targetShown === true && (c.targetLines || []).some((l) => l.includes('目标：<button>「立即支付」'));
const CLICK_ROW = /^click_element: 点击 #\d+$/;
const PAGE_ROW = /^get_current_page: 当前网页$/;
const READ_ROW = /^fetch_url: /;
// 网站规则的两种备注带一个操作按钮：「已按网站规则自动允许」→「撤销」、「已按网站规则跳过」→「解除禁止」
const notedBtn = (steps, titleRe, noteText, btnText, status = 'completed') => steps.some((r) => titleRe.test(r.title) && r.note === noteText && r.status === status
  && r.buttons === 1 && r.btnTexts?.[0] === btnText);

const section = async (num, name, fn) => {
  if (ONLY.length && !ONLY.includes(num)) return;
  console.log(`\n== ${num}. ${name}`);
  try { await fn(); } catch (e) { check(`${num}. ${name}：执行异常`, false, (e && e.stack) || String(e)); }
};

let opts; // 设置页
const ensureOpts = async () => { if (!opts) opts = await openOptions(); return opts; };
let chat; // 独立聊天页
let U;
let src; // 网页标签
let srcId = '';
// 快照会把全页 omx-* 抹掉按 DOM 序重排：点手钉序号之前，把那个序号从整页摘下来重钉到目标元素上
//（同一序号被钉过多个元素时，最后钉的那个赢——各节打钉后 mock 都先 retag 再点）
const retag = async () => {
  if (!omTags.size) return;
  await src.evaluate(`(() => { for (const [id, ref] of ${JSON.stringify([...omTags])}) { const el = document.getElementById(id); if (!el) continue; for (const old of document.querySelectorAll('[data-om-ref="' + ref + '"]')) old.removeAttribute('data-om-ref'); el.setAttribute('data-om-ref', ref); } return 1; })()`);
};
let CU = null; // 页内聊天卡（第 6 节）
const extra = [];
const bailAll = async () => { for (const u of extra) { try { await u.bail(); } catch { /* 已关 */ } } extra.length = 0; if (CU) { try { await CU.bail(); } catch { /* 已关 */ } } if (U) await U.bail(); };
const shot = async (s, name) => {
  const r = await s.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(SHOTS, name), Buffer.from(r.data, 'base64'));
  console.log(`SHOT ${name}`);
};
// 设置页截图前先把面板滚进视口：面板在页面很靠下，不滚拍到的只是顶部的模型供应商区块
const shotCard = async (s, name) => {
  await s.evaluate(`document.getElementById('om-site-card')?.scrollIntoView({ block: 'center', behavior: 'instant' })`);
  await sleep(300);
  await shot(s, name);
};

// 设置页快捷操作（session = 设置页标签的调试会话）
const O = (session) => {
  const E = (expr) => session.evaluate(expr);
  const count = () => E(`document.querySelector('#om-site-card .om-site-count')?.textContent || ''`);
  return {
    E,
    count,
    rows: () => E(`JSON.stringify([...document.querySelectorAll('#om-site-card tbody tr')].map((tr) => ({ site: tr.dataset.site || '', hl: tr.classList.contains('om-site-hl'), sel: tr.querySelector('select') ? tr.querySelector('select').value : null, used: tr.querySelector('.om-site-used')?.textContent || '' })))`),
    bodyText: () => E(`document.querySelector('#om-site-card tbody')?.textContent || ''`),
    errText: () => E(`(() => { const e = document.querySelector('#om-site-card .om-site-error'); return e && !e.hidden ? e.textContent : ''; })()`),
    addInput: () => E(`document.querySelector('#om-site-card .om-site-add')?.value ?? null`),
    focusedIsAdd: () => E(`document.activeElement === document.querySelector('#om-site-card .om-site-add')`),
    rules: () => E(`chrome.storage.local.get('siteRules').then((o) => o.siteRules?.rules || {})`),
    waitCount: async (n) => {
      const ok = await waitFor(async () => (await count()) === `已用 ${n} / 200`, { timeout: 10000, interval: 150 });
      if (!ok) throw new Error(`面板计数没到 ${n}：${await count()}`);
    },
    add: async (text, mode) => {
      await E(`(() => { const c = document.getElementById('om-site-card'); c.querySelector('.om-site-add').value = ${JSON.stringify(text)}; c.querySelector('.om-site-add-mode').value = ${JSON.stringify(mode)}; c.querySelector('.om-site-add-btn').click(); return 1; })()`);
      await sleep(400);
    },
    search: async (q) => {
      await E(`(() => { const s = document.querySelector('#om-site-card .om-site-search'); s.value = ${JSON.stringify(q)}; s.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
      await sleep(250);
    },
    rowSel: async (siteName, value) => {
      await E(`(() => { const tr = [...document.querySelectorAll('#om-site-card tbody tr')].find((t) => t.dataset.site === ${JSON.stringify(siteName)}); if (!tr) return 'no-row'; const s = tr.querySelector('select'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', { bubbles: true })); return 1; })()`);
      await sleep(400);
    },
    del: async (siteName) => {
      await E(`(() => { const tr = [...document.querySelectorAll('#om-site-card tbody tr')].find((t) => t.dataset.site === ${JSON.stringify(siteName)}); if (!tr) return 'no-row'; tr.querySelector('.om-site-del').click(); return 1; })()`);
      await sleep(400);
    },
    clearAll: async (yes) => {
      await E(`document.querySelector('#om-site-card .om-site-clear').click()`);
      await sleep(250);
      const text = await E(`(() => { const r = document.querySelector('#om-site-card .om-site-confirm'); return r && !r.hidden ? (r.querySelector('.om-site-confirm-text')?.textContent || '') : ''; })()`);
      await E(`document.querySelector('#om-site-card ${yes ? '.om-site-clear-yes' : '.om-site-clear-no'}').click()`);
      await sleep(400);
      return text;
    },
  };
};
const openOptions = async (hash = '') => {
  const s = await browser.openTab(`chrome-extension://${browser.extId}/src/options/options.html${hash}`, { wait: 1200 });
  await waitFor(() => s.evaluate(`!!document.querySelector('#om-site-card .om-site-count')`), { timeout: 10000, interval: 150 });
  return s;
};
// 带初始 hash 的设置页：openTab 的 /json/new 会把地址里的 # 当成 HTTP 请求自己的 fragment 丢掉，
// 所以开 about:blank 再 Page.navigate 过去（fragment 原样保留，算一次真正的首读定位）
const openOptionsAt = async (fullUrl) => {
  const s = await browser.openTab('about:blank', { wait: 300 });
  await s.send('Page.enable');
  await s.send('Page.navigate', { url: fullUrl });
  await waitFor(() => s.evaluate(`!!document.querySelector('#om-site-card .om-site-count')`), { timeout: 10000, interval: 150 });
  return s;
};

// 按网址预置规则，等规则读到（getSiteState 与按钮两侧都就绪）。会话缺省用聊天页，单独跑某节时用设置页
const setRule = async (rulesObj, s) => {
  const S = s || U || O(await ensureOpts());
  await S.E(`chrome.storage.local.set({ siteRules: { v: 1, rules: ${JSON.stringify(rulesObj)} } })`);
  const firstSite = Object.keys(rulesObj)[0];
  const firstUrl = firstSite === 'vela.test' ? `${PUB}/goods/detail` : `http://${firstSite}/`;
  await waitFor(async () => (await S.E(`import('/src/perm/site-rules.js').then((m) => m.getSiteState(${JSON.stringify(firstUrl)}))`)) === (rulesObj[firstSite]?.mode || 'none'), { timeout: 8000, interval: 150 });
  await sleep(500); // 变化事件走到各聊天界面：步骤行按钮按「现在还是这种规则」显隐
};
const pageHits = async () => Number(await src.evaluate(`Number(document.getElementById('log')?.dataset.hits) || 0`));
const closeTabs = async (list) => { for (const t of list) await fetch(`${browser.base}/json/close/${t.targetId || t.id}`).catch(() => {}); };

try {
  // ---------- 种子：bridge 地址指到没人听的端口，必须在开任何扩展页面之前写好 ----------
  const sw0 = await browser.sw();
  await seedStorage(sw0, {
    llmSettings: {
      providers: [{ id: 'p-a', name: '供应商A', kind: 'openai', baseUrl: mock.url('a') + '/v1', apiKey: 'ka', models: ['site-mock'] }],
      activeProviderId: 'p-a',
      chat: { defaultEngine: 'llm-tools', toolMaxSteps: 12 },
      agentBridge: { url: 'ws://127.0.0.1:39299', token: '', defaultAgentId: '', baseDir: '~/.vela-bridge/workspaces', permissionMode: 'default', model: '' },
    },
    conversations: [],
  });
  sw0.close();

  // ---------- 1. 设置页面板 ----------
  await section('1', '设置页面板：空状态 / 添加 / 搜索 / 改档 / 删除 / 覆盖保留最近使用 / 非法输入 / 清空全部', async () => {
    opts = await openOptions();
    const o = O(opts);
    check('空状态：计数、空行、两段固定说明、确认行默认藏着', (await o.count()) === '已用 0 / 200'
      && (await o.bodyText()) === '还没有网站规则。'
      && (await o.E(`document.querySelector('#om-site-card .om-site-confirm').hidden`)) === true
      && (await o.E(`document.querySelector('#om-site-card .om-site-default')?.textContent || document.querySelector('#om-site-card p.hint')?.textContent || ''`)).includes('只读操作直接做')
      && (await o.E(`[...document.querySelectorAll('#om-site-card p.hint')].map((p) => p.textContent).join('|')`)).includes('不需要点「保存全部」')
      && (await o.E(`[...document.querySelectorAll('#om-site-card p.hint')].map((p) => p.textContent).join('|')`)).includes('现在只管「LLM 任务」引擎'), { body: await o.bodyText() });
    check('工具栏与表头的可访问名', (await o.E(`document.querySelector('#om-site-card .om-site-search').getAttribute('aria-label')`)) === '搜索网址'
      && (await o.E(`document.querySelector('#om-site-card .om-site-add').getAttribute('aria-label')`)) === '添加网站'
      && (await o.E(`document.querySelector('#om-site-card .om-site-add-mode').getAttribute('aria-label')`)) === '新网站的规则'
      && JSON.stringify(await o.E(`[...document.querySelectorAll('#om-site-card thead th')].map((t) => t.textContent)`)) === JSON.stringify(['网址', '规则', '最近使用', '删除']));
    await shotCard(opts, 'site-rules-empty.png');

    // 添加：禁止 vela.test（主机名），总是允许一条完整网址（归一到子域）
    await o.add('vela.test', 'block');
    await o.waitCount(1);
    let rows = JSON.parse(await o.rows());
    check('添加「禁止」：行出现、下拉是禁止、输入框清空、新行高亮', rows.length === 1 && rows[0].site === 'vela.test' && rows[0].sel === 'block'
      && (await o.addInput()) === '' && rows[0].hl === true && (await o.errText()) === '', rows);
    await o.add('https://www.shop.vela.test/goods/1?x=2', 'allow');
    await o.waitCount(2);
    rows = JSON.parse(await o.rows());
    const shopRow = rows.find((r) => r.site === 'shop.vela.test');
    check('添加完整网址：归一到主机名（去 www.、去端口 / 路径）、档位是总是允许', !!shopRow && shopRow.sel === 'allow'
      && !rows.some((r) => r.site.includes('www.') || r.site.includes(':')), rows);
    let st = await o.rules();
    check('存储里的键就是归一后的主机名', !!st['shop.vela.test'] && st['shop.vela.test'].mode === 'allow' && !!st['vela.test'], Object.keys(st));
    await shotCard(opts, 'site-rules-with-rules.png');

    // 搜索：包含匹配不分大小写，计数不受过滤影响
    await o.search('SHOP');
    rows = JSON.parse(await o.rows());
    check('搜索不分大小写：只剩匹配的行，计数照常显示', rows.length === 1 && rows[0].site === 'shop.vela.test' && (await o.count()) === '已用 2 / 200', rows);
    await shotCard(opts, 'site-rules-searching.png');
    await o.search('nomatch-xyz');
    check('没有匹配：显示「没有匹配的网站。」，计数还在', (await o.bodyText()) === '没有匹配的网站。' && (await o.count()) === '已用 2 / 200', await o.bodyText());
    await o.search('');

    // 改档：改成总是允许 → 存储跟着变；选「每次询问」= 删行
    await o.rowSel('vela.test', 'allow');
    st = await o.rules();
    check('行上下拉改成总是允许：存储立即更新（不用点保存全部）', st['vela.test']?.mode === 'allow', st['vela.test']);
    await o.rowSel('vela.test', '');
    await o.waitCount(1);
    st = await o.rules();
    check('选「每次询问」：行消失，规则从存储里删掉', !st['vela.test'], Object.keys(st));
    await o.add('vela.test', 'block');
    await o.waitCount(2);

    // 改成禁止再改回来（子域的行也过一遍）
    await o.rowSel('shop.vela.test', 'block');
    st = await o.rules();
    check('子域行改成禁止：存储更新', st['shop.vela.test']?.mode === 'block', st['shop.vela.test']);
    await o.rowSel('shop.vela.test', 'allow');
    st = await o.rules();
    check('子域行改回总是允许', st['shop.vela.test']?.mode === 'allow', st['shop.vela.test']);

    // 覆盖保留最近使用：预置一小时前的 lastUsedAt，再从输入框加同一网站
    const HOUR = 3600000;
    await o.E(`chrome.storage.local.set({ siteRules: { v: 1, rules: { 'vela.test': { mode: 'block', updatedAt: Date.now() }, 'shop.vela.test': { mode: 'allow', updatedAt: Date.now(), lastUsedAt: Date.now() - ${HOUR} } } } })`);
    await o.waitCount(2);
    await o.add('https://www.shop.vela.test/other', 'allow');
    await o.waitCount(2);
    st = await o.rules();
    check('重复添加同一网站：覆盖档位，保留原来的「最近使用」', st['shop.vela.test']?.mode === 'allow'
      && Math.abs((st['shop.vela.test'].lastUsedAt || 0) - (Date.now() - HOUR)) < 300000, st['shop.vela.test']);

    // 非法输入：红色提示，不入库
    await o.add('javascript:alert(1)', 'block');
    check('认不出的输入：红字提示，计数不变', (await o.errText()) === INVALID_ERROR && (await o.count()) === '已用 2 / 200', await o.errText());
    st = await o.rules();
    check('非法输入没有写进存储', Object.keys(st).length === 2, Object.keys(st));
    await o.add('', 'block');
    check('空输入：同样的提示', (await o.errText()) === INVALID_ERROR, await o.errText());

    // 删除一条
    await o.del('vela.test');
    await o.waitCount(1);
    st = await o.rules();
    check('点 ✕ 删除：行与存储都删掉，不用确认', !st['vela.test'] && !(JSON.parse(await o.rows())).some((r) => r.site === 'vela.test'), Object.keys(st));
    check('删除按钮的 title / 可访问名', (await o.E(`document.querySelector('#om-site-card .om-site-del')?.title`)) === '删除这条规则'
      && (await o.E(`document.querySelector('#om-site-card .om-site-del')?.getAttribute('aria-label')`)) === '删除这条规则');

    // 关掉再打开还在；「保存全部」不碰网站规则
    await opts.send('Page.reload');
    await waitFor(() => opts.evaluate(`!!document.querySelector('#om-site-card .om-site-count')`), { timeout: 10000, interval: 150 });
    await o.waitCount(1);
    check('重开设置页：规则还在', JSON.parse(await o.rows()).some((r) => r.site === 'shop.vela.test'), await o.rows());
    const beforeSave = JSON.stringify(await o.rules());
    await o.E(`document.getElementById('om-save').click()`);
    await sleep(1500);
    check('点「保存全部」：网站规则原样不动', JSON.stringify(await o.rules()) === beforeSave, await o.rules());

    // 清空全部：两段确认，取消不动、确认全清
    const confirmText = await o.clearAll(false);
    check('清空全部：先出确认行（原文案），取消后什么都没变', confirmText === '确定清空全部网站规则？清空以后每个网站都回到每次询问。'
      && (await o.count()) === '已用 1 / 200' && JSON.parse(await o.rows()).length === 1, confirmText);
    await o.clearAll(true);
    await o.waitCount(0);
    st = await o.rules();
    check('确认清空：全部删掉', Object.keys(st).length === 0 && (await o.bodyText()) === '还没有网站规则。', st);
  });

  // ---------- 2. 规则满 200 条 ----------
  await section('2', '规则满 200 条：拒绝新增，删一条又能加', async () => {
    const o = O(await ensureOpts());
    const big = {};
    for (let i = 0; i < 200; i++) big[`s${String(i).padStart(3, '0')}.example`] = { mode: i % 2 ? 'block' : 'allow', updatedAt: Date.now() - i * 1000 };
    await o.E(`chrome.storage.local.set({ siteRules: { v: 1, rules: ${JSON.stringify(big)} } })`);
    await o.waitCount(200);
    await o.add('new-site.example', 'allow');
    check('满了再加：红字提示满员，不入库', (await o.errText()) === FULL_ERROR && (await o.count()) === '已用 200 / 200', await o.errText());
    let st = await o.rules();
    check('满员时输入的网站没有写进存储', !st['new-site.example'], 'ok');
    await o.del('s000.example');
    await o.waitCount(199);
    await o.add('new-site.example', 'allow');
    await o.waitCount(200);
    st = await o.rules();
    check('删一条之后又能加', !!st['new-site.example'] && JSON.parse(await o.rows()).some((r) => r.site === 'new-site.example'), 'ok');
    const confirmText = await o.clearAll(true);
    await o.waitCount(0);
    check('清理：确认文案不变，清空回到 0', confirmText === '确定清空全部网站规则？清空以后每个网站都回到每次询问。' && Object.keys(await o.rules()).length === 0, confirmText);
  });

  // ---------- 3. #site= 定位 ----------
  await section('3', '#site= 定位：有规则滚到行并高亮，没有规则预填输入框，空 / 非法不动', async () => {
    const o = O(opts);
    await o.E(`chrome.storage.local.set({ siteRules: { v: 1, rules: { 'docs.example.com': { mode: 'allow', updatedAt: Date.now() }, 'mail.docs.example.com': { mode: 'block', updatedAt: Date.now() - 1000 } } } })`);
    await o.waitCount(2);
    // 新开一个带 hash 的设置页：启动定位
    const t1 = await openOptionsAt(`chrome-extension://${browser.extId}/src/options/options.html#site=docs.example.com`);
    const o1 = O(t1);
    const E1 = (e) => t1.evaluate(e);
    const hlOk = await waitFor(async () => {
      const rows = JSON.parse(await E1(`JSON.stringify([...document.querySelectorAll('#om-site-card tbody tr')].map((tr) => ({ site: tr.dataset.site || '', hl: tr.classList.contains('om-site-hl') })))`));
      return rows.some((r) => r.site === 'docs.example.com' && r.hl);
    }, { timeout: 5000, interval: 120 });
    check('#site= 有规则：滚到那一行并高亮（om-site-hl）', hlOk === true, await o1.rows());
    await shot(t1, 'site-rules-hash-highlight.png');
    // 高亮约 2 秒后自己退掉
    await sleep(2600);
    const hlGone = JSON.parse(await E1(`JSON.stringify([...document.querySelectorAll('#om-site-card tbody tr')].map((tr) => tr.classList.contains('om-site-hl')))`)).every((x) => !x);
    check('高亮约 2 秒后退掉', hlGone, await o1.rows());
    // hashchange：同一个标签里换 hash，没规则的网站 → 预填输入框并聚焦
    await E1(`location.hash = '#site=missing.example'`);
    await sleep(400);
    check('#site= 没有规则：滚到添加行、把网站填进输入框并聚焦', (await o1.addInput()) === 'missing.example' && (await o1.focusedIsAdd()) === true, await o1.addInput());
    // 空 hash、非法网站：什么都不做
    await E1(`location.hash = '#site='`);
    await sleep(300);
    check('#site= 空的：输入框不动、没有高亮', (await o1.addInput()) === 'missing.example' && (await o1.errText()) === '', await o1.addInput());
    await E1(`location.hash = '#site=javascript:alert(1)'`);
    await sleep(300);
    check('#site= 认不出的网站：什么都不做', (await o1.addInput()) === 'missing.example' && (await o1.errText()) === '', await o1.addInput());
    t1.close();
    // 窄窗口（500px）：面板里有规则（含一条 62 字符、带 5 个点的长主机名）时不许横向溢出
    const LONG_SITE = 'a1.b2.c3.panel-layout-check-with-a-very-long-label.example.com'; // 62 字符、5 个点
    await o.E(`chrome.storage.local.set({ siteRules: { v: 1, rules: { ${JSON.stringify(LONG_SITE)}: { mode: 'block', updatedAt: Date.now() }, 'vela.test': { mode: 'allow', updatedAt: Date.now() } } } })`);
    await o.waitCount(2);
    await opts.send('Emulation.setDeviceMetricsOverride', { width: 500, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
    const ovf = JSON.parse(await opts.evaluate(`(() => {
      const card = document.getElementById('om-site-card');
      const table = card?.querySelector('table');
      const doc = document.documentElement;
      const f = (el) => el ? el.scrollWidth - el.clientWidth : -1;
      return JSON.stringify({ page: f(doc), card: f(card), table: f(table) });
    })()`));
    check('窄窗口 500px：面板 / 表格 / 页面都不横向溢出（长主机名，余量 1px）', ovf.page <= 1 && ovf.card <= 1 && ovf.table <= 1, ovf);
    await shotCard(opts, 'site-rules-narrow.png');
    await opts.send('Emulation.clearDeviceMetricsOverride');
    await o.E(`chrome.storage.local.set({ siteRules: { v: 1, rules: {} } })`);
    await o.waitCount(0);
  });

  // ---------- 4. 「禁止」的效果 ----------
  await section('4', '「禁止」：读 / 点都跳过不弹卡（步骤行带「解除禁止」）；list_tabs 藏起被禁网站的标签页；点「解除禁止」删规则', async () => {
    chat = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 1800 });
    U = ui(chat);
    await waitFor(() => U.E(`!!document.getElementById('om-engine')`));
    const eng = await U.setSelect('om-engine', 'llm-tools');
    if (eng !== 'llm-tools') throw new Error(`引擎切不到 LLM 任务（现在是 ${eng}）`);

    // 网页标签：启动时那个 about:blank
    const t0 = (await browser.targets()).find((t) => t.type === 'page' && t.url === 'about:blank');
    src = await connect(t0.webSocketDebuggerUrl);
    await src.send('Page.enable');
    srcId = t0.id;
    const goto = async (url) => {
      await src.send('Page.navigate', { url });
      await waitFor(() => src.evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete' && !!document.getElementById('log')`), { timeout: 10000 });
      await sleep(600);
    };
    await goto(`${PUB}/goods/detail`);
    await src.evaluate(`(() => { const el = document.getElementById('cart'); if (el) el.setAttribute('data-om-ref', 'omx-1'); return true; })()`);
    omTags.set('cart', 'omx-1'); // 记进 retag 台账：快照重排后由 retag 重钉（ref 必须 ∈ 快照认领过的号段）
    await setRule({ 'vela.test': { mode: 'block', updatedAt: Date.now() } });
    await U.newConv();

    // 联网读取被禁网站的网页：跳过，不弹卡
    let n = await U.start(`#读|${PUB}/goods/detail`);
    let end = await U.done(n);
    let steps = await U.steps();
    check('禁止：联网读取被禁的网页不弹卡、不执行，步骤行「已按网站规则跳过」加「解除禁止」，模型收到说明',
      end.ok && (await U.cards()).length === 0 && end.text.includes(BLOCK_MSG)
      && notedBtn(steps, READ_ROW, BLOCK_NOTE, '解除禁止', 'failed'), { steps, text: end.text.slice(0, 200) });

    // 读当前页（活动标签就是这个被禁的网页）：同样跳过
    await browser.activate(srcId);
    await sleep(600);
    n = await U.start('#当前页');
    end = await U.done(n);
    steps = await U.steps();
    check('禁止：读当前页（被禁网页本身）同样跳过，步骤行带「解除禁止」',
      end.ok && (await U.cards()).length === 0 && end.text.includes(BLOCK_MSG)
      && notedBtn(steps, PAGE_ROW, BLOCK_NOTE, '解除禁止', 'failed'), { steps, text: end.text.slice(0, 200) });

    // 点击被禁网页上的普通按钮：跳过，页面点击数不变
    const before = await pageHits();
    n = await U.start('#点编号|1');
    end = await U.done(n);
    steps = await U.steps();
    const after = await pageHits();
    check('禁止：点击普通按钮同样跳过（页面没收到点击），步骤行带「解除禁止」',
      end.ok && (await U.cards()).length === 0 && after === before && end.text.includes(BLOCK_MSG)
      && notedBtn(steps, CLICK_ROW, BLOCK_NOTE, '解除禁止', 'failed'), { steps, hits: [before, after] });

    // list_tabs：被禁网站的标签页不列出来，尾注说明条数
    const tb = await browser.openTab(`${PUB}/about`, { wait: 900 });
    const tc = await browser.openTab(`${SUB}/about`, { wait: 900 });
    n = await U.start('#列标签');
    end = await U.done(n);
    check('禁止：list_tabs 不列被禁网站的标签页，别的网站照列，尾注写明条数',
      end.ok && lastToolOut.includes(`${SUB}/about`) && !lastToolOut.includes(`${PUB}/about`)
      && !lastToolOut.includes(`${PUB}/goods/detail`) && lastToolOut.includes(TAIL_NOTE), lastToolOut.slice(-400));
    await closeTabs([tb, tc]);
    await browser.activate(srcId);
    await sleep(600);

    // 点「解除禁止」：规则删掉、按钮消失、备注留着；同一操作再来一次变成普通卡
    // （按钮挂在较早几轮的回答上：这一轮之前发过 list_tabs，最后一条回答没有步骤行——所以要扫整个消息区）
    await U.stepAction('解除禁止');
    await waitFor(async () => (await U.E(`import('/src/perm/site-rules.js').then((m) => m.getSiteState(${JSON.stringify(PUB + '/goods/detail')}))`)) === 'none', { timeout: 8000, interval: 150 });
    const stepState = async () => JSON.parse(await U.E(`JSON.stringify({ btns: document.querySelectorAll('#om-messages .om-agent-step-action').length, notes: [...document.querySelectorAll('#om-messages .om-agent-step-note')].filter((n) => n.textContent === ${JSON.stringify(BLOCK_NOTE)}).length })`));
    const btnGone = await waitFor(async () => {
      const o = await stepState();
      return o.btns === 0 && o.notes >= 1 ? o : null;
    }, { timeout: 8000, interval: 200 });
    check('点「解除禁止」：规则删掉、按钮消失、备注行留着', btnGone !== null
      && Object.keys(await U.E(`chrome.storage.local.get('siteRules').then((o) => o.siteRules?.rules || {})`)).length === 0, btnGone);
    await U.newConv();
    n = await U.start('#点编号|1');
    const c = await U.waitCard((x) => /目标元素：<button>「加入购物车」/.test(x.detail || ''));
    check('解除禁止后：同一操作回到普通审批卡', expectNormal(c, c.title.replace('请求执行：', '')) && (await U.cards()).length === 1, c);
    await U.press('拒绝');
    await U.done(n);
  });

  // ---------- 5. 「总是允许」的效果 ----------
  await section('5', '「总是允许」：非红线操作自动执行带「撤销」并记最近使用；红线照样弹卡；点「撤销」回到普通卡', async () => {
    await setRule({ 'vela.test': { mode: 'allow', updatedAt: Date.now() } });
    await src.evaluate(`(() => { const p = document.getElementById('pay'); if (p) p.setAttribute('data-om-ref', 'omx-2'); return true; })()`);
    omTags.set('pay', 'omx-2'); // 记进 retag 台账：快照重排后由 retag 重钉（ref 必须 ∈ 快照认领过的号段）
    await browser.activate(srcId);
    await sleep(600);
    await U.newConv();
    let before = await pageHits();
    let n = await U.start('#点编号|1');
    let end = await U.done(n);
    let steps = await U.steps();
    let after = await pageHits();
    check('总是允许 + 每步审批：非红线点击不弹卡直接执行，步骤行「已按网站规则自动允许」带「撤销」',
      end.ok && (await U.cards()).length === 0 && after === before + 1 && /已点击 加入购物车/.test(end.text)
      && notedBtn(steps, CLICK_ROW, ALLOW_NOTE, '撤销'), { steps, hits: [before, after] });
    const used = await U.E(`chrome.storage.local.get('siteRules').then((o) => (o.siteRules?.rules?.['vela.test'] || {}).lastUsedAt)`);
    check('自动执行记了「最近使用」', typeof used === 'number' && used > Date.now() - 60000, used);
    // 设置页的「最近使用」一列显示「今天 HH:mm」
    const o = O(await ensureOpts());
    const todayOk = await waitFor(async () => {
      const rows = JSON.parse(await o.rows());
      return rows.some((r) => r.site === 'vela.test' && /^今天 \d{2}:\d{2}$/.test(r.used));
    }, { timeout: 8000, interval: 200 });
    check('设置页面板：该网站「最近使用」显示「今天 HH:mm」', todayOk === true, await o.rows());

    // 红线绕不过：点「立即支付」照样弹红线卡
    n = await U.start('#点编号|2');
    const red = await U.waitCard((x) => x.targetShown && x.siteShown);
    check('总是允许绕不过红线：点「立即支付」照样弹红线卡', expectRedline(red) && (await U.cards()).length === 1, red);
    await U.press('拒绝');
    await U.done(n);

    // 点「撤销」：规则删掉，回到普通卡（按钮在较早几轮的回答上，扫整个消息区）
    await U.stepAction('撤销');
    await waitFor(async () => (await U.E(`import('/src/perm/site-rules.js').then((m) => m.getSiteState(${JSON.stringify(PUB + '/goods/detail')}))`)) === 'none', { timeout: 8000, interval: 150 });
    const allowState = async () => JSON.parse(await U.E(`JSON.stringify({ btns: document.querySelectorAll('#om-messages .om-agent-step-action').length, notes: [...document.querySelectorAll('#om-messages .om-agent-step-note')].filter((n) => n.textContent === ${JSON.stringify(ALLOW_NOTE)}).length })`));
    const btnGone = await waitFor(async () => {
      const o = await allowState();
      return o.btns === 0 && o.notes >= 1 ? o : null;
    }, { timeout: 8000, interval: 200 });
    check('点「撤销」：规则删掉、按钮消失、备注行留着', btnGone !== null
      && Object.keys(await U.E(`chrome.storage.local.get('siteRules').then((o) => o.siteRules?.rules || {})`)).length === 0, btnGone);
    await U.newConv();
    before = await pageHits();
    n = await U.start('#点编号|1');
    const c = await U.waitCard((x) => /目标元素：<button>「加入购物车」/.test(x.detail || ''));
    check('撤销后：同一操作回到普通审批卡', expectNormal(c, c.title.replace('请求执行：', '')) && (await U.cards()).length === 1, c);
    await U.press('拒绝');
    end = await U.done(n);
    check('拒绝后没有执行', end.ok && end.text.includes('用户拒绝了这个操作') && (await pageHits()) === before, { text: end.text.slice(0, 160), hits: [before, await pageHits()] });
  });

  // ---------- 6. 亲手发起的例外（页内聊天卡「总结此页」） ----------
  await section('6', '亲手发起的例外（页内聊天卡「总结此页」）：只读工具读得到被禁网页本身，点击照旧跳过；卡片步骤行也有「解除禁止」', async () => {
    await setRule({ 'vela.test': { mode: 'block', updatedAt: Date.now() } });
    src = await browser.openTab(`${PUB}/shop`, { wait: 1500 }); // openTab 顺带把新标签激活
    srcId = src.targetId;
    await browser.activate(srcId);
    await sleep(800);
    const sw6 = await browser.sw();
    await sw6.evaluate(`chrome.tabs.query({ url: '${PUB}/shop' }).then(([t]) => chrome.tabs.sendMessage(t.id, { type: 'om:open-card' })).then(() => 'ok')`);
    sw6.close();
    const cardT = await waitFor(async () => (await browser.targets()).find((t) => t.type === 'iframe' && (t.url || '').includes('sidepanel.html')), { timeout: 15000 });
    check('被禁网页上开出了聊天卡', !!cardT, cardT?.url);
    if (!cardT) throw new Error('聊天卡没开出来，本节无法继续');
    const card = await connect(cardT.webSocketDebuggerUrl);
    await card.send('Runtime.enable');
    await waitFor(() => card.evaluate(`!!document.getElementById('om-engine')`));
    CU = ui(card);
    await CU.E(ARM);
    const sw7 = await browser.sw();
    await sw7.evaluate(`chrome.storage.session.set({ pendingTask: { kind: 'page-summary' } }).then(() => 'ok')`);
    sw7.close();
    const done = await waitFor(async () => (await CU.answerCount()) >= 1 && (await CU.idle()), { timeout: 60000, interval: 300 });
    await sleep(800);
    const steps = await CU.steps();
    const cards = await CU.cards();
    check('例外生效：get_current_page / snapshot 都完成（不弹卡），模型的读工具输出里有网页正文', done && cards.length === 0
      && steps[0]?.title.startsWith('get_current_page') && steps[0]?.status === 'completed'
      && steps[1]?.title.startsWith('snapshot_interactive') && steps[1]?.status === 'completed', { cards: cards.length, steps });
    const summaryReqs = mock.requests.filter((r) => r.messages.some((m) => m.role === 'user' && /请总结下面的网页内容/.test(m.text || '')));
    const pageOut = JSON.stringify((summaryReqs[1]?.messages || []).filter((m) => m.role === 'tool').flatMap((m) => m.toolResults || []).map((r) => r.content));
    check('读工具真的读到了页面（正文里有「咖啡壶」）', pageOut.includes('咖啡壶'), pageOut.slice(0, 300));
    check('有副作用的点击照旧跳过：步骤行「已按网站规则跳过」加「解除禁止」（卡片界面抽查）',
      steps[2]?.title.startsWith('click_element') && steps[2]?.status === 'failed' && steps[2]?.note === BLOCK_NOTE
      && steps[2]?.buttons === 1 && steps[2]?.btnTexts?.[0] === '解除禁止', steps[2]);
    const ans = await CU.lastAnswer();
    check('模型收到禁止说明（点击的结果），总结没有继续点下去', ans.includes(BLOCK_MSG), ans.slice(0, 200));
    card.close();
    CU = null;
  });

  // ---------- 7. 重启浏览器（同一份 profile） ----------
  await section('7', '重启浏览器：规则还在、「禁止」照常生效', async () => {
    const oBefore = O(await ensureOpts());
    const rulesBefore = await oBefore.rules();
    check('重启前的存储：一条 vela.test 禁止', !!rulesBefore['vela.test'] && rulesBefore['vela.test'].mode === 'block'
      && Object.keys(rulesBefore).length === 1, rulesBefore);
    await browser.close(); // profile 保留
    browser = await launch({ port: 9394, url: 'about:blank', profileDir: PROFILE, args: ARGS });
    const o2 = await openOptions();
    const o2h = O(o2);
    await o2h.waitCount(1);
    const rows = JSON.parse(await o2h.rows());
    check('重启后设置页：规则还在（vela.test 禁止）', rows.length === 1 && rows[0].site === 'vela.test' && rows[0].sel === 'block', rows);
    o2.close();

    const chat2 = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 1800 });
    const U2 = ui(chat2);
    extra.push(U2);
    await waitFor(() => U2.E(`!!document.getElementById('om-engine')`));
    const engine = await U2.E(`document.getElementById('om-engine').value`);
    check('重启后聊天页：默认引擎还是 LLM 任务（设置跟着 profile 持久化）', engine === 'llm-tools', engine);
    const t0 = (await browser.targets()).find((t) => t.type === 'page' && t.url === 'about:blank');
    const src2 = await connect(t0.webSocketDebuggerUrl);
    await src2.send('Page.enable');
    await src2.send('Page.navigate', { url: `${PUB}/goods/detail` });
    await waitFor(() => src2.evaluate(`location.href === ${JSON.stringify(`${PUB}/goods/detail`)} && document.readyState === 'complete' && !!document.getElementById('log')`), { timeout: 10000 });
    await sleep(600);
    // 网站规则开机即读：不用再等变化事件，直接发一轮
    await U2.newConv();
    const n = await U2.start(`#读|${PUB}/goods/detail`);
    const end = await U2.done(n);
    const steps = await U2.steps();
    check('重启后禁止照常生效：联网读取跳过，步骤行带「解除禁止」', end.ok && (await U2.cards()).length === 0
      && end.text.includes(BLOCK_MSG) && notedBtn(steps, READ_ROW, BLOCK_NOTE, '解除禁止', 'failed'), { steps, text: end.text.slice(0, 200) });
    await U2.stepAction('解除禁止');
    await waitFor(async () => (await U2.E(`import('/src/perm/site-rules.js').then((m) => m.getSiteState(${JSON.stringify(PUB + '/goods/detail')}))`)) === 'none', { timeout: 8000, interval: 150 });
    check('重启后点「解除禁止」也能删掉规则', Object.keys(await U2.E(`chrome.storage.local.get('siteRules').then((o) => o.siteRules?.rules || {})`)).length === 0, 'ok');
    await U2.bail();
    chat2.close();
  });

  check('全程无未捕获异常', true);
} catch (e) {
  check('执行异常', false, e.stack || e.message);
} finally {
  await bailAll();
  try { browser?.close(); } catch { /* 已关 */ }
  // mock 服务器上挂着没断干净的 keep-alive 连接时 server.close() 会一直等：最多等 3 秒，进程马上就退
  await Promise.race([mock.close().catch(() => {}), sleep(3000)]);
  web.close();
  await sleep(400);
  try { rmSync(PROFILE, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch { /* Windows 句柄未释放时放弃：临时目录留给系统清 */ }
  // 前后必须一样：不一样 = 碰到了用户的 bridge（端口被占 / 被停、协议处理器被换），测试算失败
  const envAfter = await envSnapshot();
  check('39217 监听与 vela-bridge 注册表前后一致（没碰用户的 bridge）', envAfter === envBefore, { before: envBefore, after: envAfter });
}
console.log(`截图目录：${SHOTS}`);
process.exit(summary());
