// e2e：审批卡按网站放开（第五轮）——普通审批卡上的网站行、「做了会怎样」、「在本网站总是允许」、
// 「管理网站规则」，以及「允许一次」的改名。
// 写法照 verify-site-rules.mjs：本机起样例页服务，vela.test 当「公网网站」，shop.vela.test（它的
// 子域）当第二个网站——子域是不同的网站。全程 mock LLM。
//
// 测试浏览器里的 bridge 地址写在没人听的端口（ws://127.0.0.1:39299），而且是在打开任何扩展页面
// 之前写进存储的——设置页一打开就会去连 bridge，地址是默认值的话会连上用户正在用的真实 bridge。
// 跑之前和跑完之后各查一次 39217 端口的监听与 vela-bridge 协议注册表，前后必须一样（不一样 =
// 碰到了用户的 bridge，测试算失败）。
//
// 覆盖（每节一个新对话，一节挂了不拖垮后面的）：
//   0. 设置页入口回归（openSettings 修 non-string hash）：没配供应商的新 profile 里点 agent 空状态卡
//      的「打开设置」（LLM 空状态卡探针：按代码路径不渲染，如实记录）；设置页地址不带 #
//   1. 有网站的卡的样子：子元素顺序、「网站 vela.test」、「做了会怎样」非空、三个按钮、勾选框、
//      「管理网站规则」；卡上没有红线卡那行 `.om-perm-site`
//   2. 不按网站算的卡（改文件 / 写文件）：没有网站行 / 网站按钮 / 管理入口；有「做了会怎样」和改动对比
//   3. 「在本网站总是允许」：这次执行、存储里是 allow、提示文字、步骤行备注加「撤销」；同一轮里
//      第二次点击不弹卡（「已按网站规则自动允许」加「撤销」）；shop.vela.test 上照样弹普通卡；
//      点「撤销」删规则后同样的操作又弹卡
//   4. 红线绕不过：vela.test 是「总是允许」时点付款按钮照样弹红线卡（样式不变）
//   5. 规则满 200 条：这次照常执行、还是 200 条、提示「网站规则已满…」、这一步没有「撤销」
//   6. 存储写不进去（临时把 chrome.storage.local.set 打桩成对 siteRules 拒绝）：这次照常执行、
//      提示「规则没存上…」、没有「撤销」；做完恢复
//   7. 「管理网站规则」：新标签页地址以 options.html#site=vela.test 结尾、添加框预填了网站；卡还在
//   8. 勾选框照旧：勾上点「允许一次」本对话不再问这类工具；「拒绝」什么都不记
//   9. 400 宽：卡 / 按钮行不横向溢出（各不超过 1px），页面不因这张卡变宽（页面自身的存量溢出来自
//      `#om-export` / `#om-regen`，不在本脚本范围）；再来一个 66 字符长主机名照样折行
//  10. 等存储时停止（set 打桩成挂住不返回）：三个按钮 disabled、卡还在；点「停止」轮取消、工具没执行、
//      卡没了；让 set 回来以后也不会执行、不弹提示
//  11. 设置页入口回归：顶栏齿轮 / 侧栏「设置」都直接打开设置页（地址不带 #）
//  12. 本机 / 内网的网站不吃「在本网站总是允许」（第八轮 PS-4）：127.0.0.1 的页面上普通卡只有
//      「允许一次」「拒绝」两个按钮（网站行、管理入口照旧）；允许一次不落规则、每步照弹；
//      存量 allow 规则也不生效（照样每步弹卡）；对照 vela.test 照旧三按钮、照旧落规则
// 用法：node scripts/verify-perm-card.mjs    （环境变量 VELA_PERM_SECTIONS=1,3 只跑指定小节，调试用）
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, createChecker, launch, seedStorage, sleep, waitFor } from './lib/cdp.mjs';
import { readConvsExpr, convSeedObj } from './lib/conv-store.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';

const { check, summary } = createChecker();
const PAGES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pages');
const SHOTS = process.env.VELA_PERM_CARD_SHOTS || join(tmpdir(), 'vela-perm-card-shots');
const ONLY = String(process.env.VELA_PERM_SECTIONS || '').split(',').filter(Boolean);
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
  '/shop': 'shop.html',
  '/about': 'plain.html',
  '/_fixtures/hit-recorder.js': 'hit-recorder.js',
};
const hits0 = {};
const cache = new Map();
const web = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  hits0[path] = (hits0[path] || 0) + 1;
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
const LONG_HOST = 'a1.b2.c3.panel-layout-check-with-a-very-long-label.example.com'; // 66 字符、5 个点

// ---------- 卡片文案（本轮新加的三种提示与步骤行备注，perm-card-logic.js 给的原文；写死，改了测试就红） ----------
const TOAST_STORED = (site) => `已记住：在 ${site} 上总是允许。付款、登录、删除类操作仍会问你。`;
const TOAST_FULL = '网站规则已满（200 条），这次只放行这一次。到设置页删掉几条再加。';
const TOAST_FAILED = '规则没存上，这次只放行这一次。';
const NOTE_SITE_ALLOW = (site) => `已允许，并把 ${site} 设为总是允许`;
const ALLOW_NOTE = '已按网站规则自动允许';
const CONV_NOTE = '本对话已允许';
// 红线卡文案（判定层给的原文，第四轮起没变）
const TAIL = '付款、删除、登录这类操作每次都会问你，建议你自己操作。';
const R2 = '点击目标写着「支付」，像是付款、下单、删除、发送或授权一类的操作，建议你确认后再执行。';

// ---------- mock LLM：按用户消息里的标签出工具调用 ----------
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
let lastToolOut = '';
const omTags = new Map(); // 手钉的元素序号（id → ref）：快照会把全页 omx-* 抹掉重排，点之前 retag 把序号重钉回目标元素
const mock = await startMockLlm({
  respond: async (req) => { // async：#点编号 / #点两次 要先 retag（mock-llm 对 respond 的返回值有 await）
    const lastUser = req.messages.map((m) => m.role).lastIndexOf('user');
    const mine = req.messages.slice(lastUser + 1).filter((m) => m.role === 'tool').flatMap((m) => m.toolResults);
    const turn = mine.length;
    const last = turn ? String(mine.at(-1).content) : '';
    if (turn) lastToolOut = last;
    const user = req.messages[lastUser]?.text || '';
    const call = (id, name, args) => ({ toolCalls: [{ id: `${id}-${turn}`, name, arguments: args }] });
    const byRef = /^#点编号\|(\d+)$/.exec(user); // 先快照（点击要求本轮快照过），再点指定序号；点之前把序号重钉回目标
    if (byRef) {
      if (turn === 0) return call('snap', 'snapshot_interactive', {});
      if (turn === 1) { await retag(); return call('click', 'click_element', { ref: `#${byRef[1]}` }); }
      return { text: `点击结果：${last}` };
    }
    const twice = /^#点两次$/.exec(user); // 先快照，同一轮里点两下：第二下用来验证网站规则已生效、不再弹卡
    if (twice) {
      if (turn === 0) return call('snap', 'snapshot_interactive', {});
      if (turn === 1 || turn === 2) { await retag(); return call('click', 'click_element', { ref: '#1' }); }
      return { text: `点击结果：${last}` };
    }
    const click = /^#点击\|(.+)$/.exec(user); // 先快照，再按文字找到序号点它
    if (click) {
      if (turn === 0) return call('snap', 'snapshot_interactive', {});
      if (turn === 1) {
        const m = new RegExp(`#(\\d+) <(\\w+)[^>]*> ${esc(click[1])} \\|`).exec(last);
        if (!m) return { text: `快照里没找到「${click[1]}」：${last.slice(0, 300)}` };
        return call('click', 'click_element', { ref: `#${m[1]}` });
      }
      return { text: `点击结果：${last}` };
    }
    const read = /^#读\|(\S+)$/.exec(user);
    if (read) return turn === 0 ? call('read', 'fetch_url', { url: read[1] }) : { text: `读取结果：${last}` };
    if (user === '#改文件') {
      if (turn === 0) return call('edit', 'edit_file', { path: 'demo-proj/src/OrderService.java', old_string: '  // TODO: 退款逻辑', new_string: '  void refund() { /* EDITED */ }' });
      if (turn === 1) return call('write', 'write_file', { path: 'demo-proj/docs/new.md', content: 'WRITE-MARKER 新文件内容' });
      return { text: `改结果：${mine.map((r) => r.content).join(' | ')}` };
    }
    return { text: 'mock 默认回答' };
  },
});

// ---------- 浏览器 ----------
const PROFILE = mkdtempSync(join(tmpdir(), 'vela-perm-card-'));
const ARGS = ['--no-proxy-server', `--host-resolver-rules=MAP vela.test 127.0.0.1, MAP shop.vela.test 127.0.0.1, MAP ${LONG_HOST} 127.0.0.1`];
const browser = await launch({ port: 9396, url: 'about:blank', profileDir: PROFILE, args: ARGS });
// 全局看门狗：任何一个 await 挂死都不会让脚本永远跑下去（正常全程几分钟）。到点杀浏览器强退。
const WATCHDOG_MS = Number(process.env.VELA_PERM_CARD_WATCHDOG_MS || 15 * 60 * 1000);
const watchdog = setTimeout(() => {
  console.error(`\n看门狗：${Math.round(WATCHDOG_MS / 60000)} 分钟没跑完，强制收场（多半是某个 CDP 调用挂死在半路）`);
  try { browser?.close(); } catch { /* 已关 */ }
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref?.();

// ---------- 审批卡 / 步骤行的页面内快照（与 verify-site-rules 同款） ----------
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
    buttons: [...c.querySelectorAll('.om-perm-actions button')].map((b) => ({ text: b.textContent, disabled: b.disabled })),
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

// 一个聊天界面（独立聊天页）的操作 helper（与 verify-site-rules 同款）
function ui(s) {
  const E = (expr) => s.evaluate(expr);
  const U = {
    E,
    answerCount: () => E(`document.querySelectorAll('.om-msg-answer').length`),
    lastAnswer: () => E(`(() => { const a = [...document.querySelectorAll('.om-msg-answer')].at(-1); return a ? a.querySelector('.om-body').innerText : ''; })()`),
    idle: () => E(`!document.getElementById('om-send').classList.contains('om-streaming')`),
    cards: async () => E(`window.__permCards.map((r) => r.snap)`),
    cardCount: () => E(`document.querySelectorAll('.om-perm.om-llm-perm').length`),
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
      if (!ok) {
        const dbg = await U.E(`JSON.stringify({ msgs: document.querySelectorAll('#om-messages .om-msg').length, answers: document.querySelectorAll('.om-msg-answer').length, streaming: document.getElementById('om-send')?.classList.contains('om-streaming'), engine: document.getElementById('om-engine')?.value, page: document.body.innerText.slice(0, 260) })`).catch((e) => 'eval失败: ' + e.message);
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
    tickAndAllow: async () => {
      await E(`(() => { const c = [...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1); c.querySelector('input[type=checkbox]').checked = true; c.querySelector('.om-perm-allow').click(); return true; })()`);
    },
    // 步骤行上的「撤销」按钮（挂在较早几轮的回答上也能找到：扫整个消息区）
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

// 断言：普通审批卡（与 verify-site-rules 同款钉法）。
// site 传网站的值 = 钉全：网站行文字、三个按钮（含禁用态全否）、「管理网站规则」、完整子元素顺序；
// site 传 null = 钉「没有网站相关的东西」（改文件 / 写文件 / 闸门出错）；不传 = 只钉公共部分
const NORMAL_CHILDREN_SITE = ['om-perm-title', 'om-perm-site-line', 'om-perm-effect', 'om-perm-detail', 'om-perm-always', 'om-perm-actions', 'om-perm-manage'];
const expectNormal = (c, title, site = 'vela.test') => !!c
  && c.redline === false && c.role === null && c.warn === null && c.reason === null
  && c.title === `请求执行：${title}` && typeof c.detail === 'string' && c.detail.length > 0
  && c.checkboxes === 1 && c.always === '本对话不再询问此类操作'
  && typeof c.effect === 'string' && c.effect.length > 0
  && JSON.stringify(c.buttons.map((b) => b.text)) === JSON.stringify(site ? ['允许一次', '在本网站总是允许', '拒绝'] : ['允许一次', '拒绝'])
  && c.buttons.every((b) => b.disabled === false)
  && (site === null
    ? c.siteLine === null && c.manage === null && c.children.includes('om-perm-site-line') === false && c.children.includes('om-perm-manage') === false
    : c.siteLine === `网站 ${site}` && c.manage === '管理网站规则')
  && JSON.stringify(c.children) === JSON.stringify(site ? NORMAL_CHILDREN_SITE : ['om-perm-title', 'om-perm-effect', 'om-perm-detail', 'om-perm-always', 'om-perm-actions']);
// 断言：红线卡（两处按钮、布局、文案都钉着；二十五轮 warn「⚠」字符换 triangle-alert 内联
// SVG——等强度同步：结构断言 role=alert + om-perm-redline 类 + warn 容器内存在 svg）
const expectRedline = (c) => !!c
  && c.redline === true && c.role === 'alert' && c.warn === 'svg'
  && String(c.title || '').startsWith('请求执行：点击「立即支付」')
  && c.site === '网站 vela.test' && c.siteShown === true
  && c.reason === R2 + TAIL
  && JSON.stringify(c.buttons.map((b) => b.text)) === JSON.stringify(['允许一次', '拒绝'])
  && JSON.stringify(c.allButtons) === JSON.stringify(['允许一次', '拒绝'])
  && c.checkboxes === 0 && c.inputs === 0 && c.always === ''
  && c.targetShown === true && (c.targetLines || []).some((l) => l.includes('目标：<button>「立即支付」'))
  && c.effect === null && c.siteLine === null && c.manage === null;
const CLICK_ROW = /^click_element: 点击 #\d+$/;
const READ_ROW = /^fetch_url: /;
// 步骤行上的备注与按钮（备注文字 + 按钮清单一起钉）
const notedBtn = (steps, titleRe, noteText, btnText, status = 'completed') => steps.some((r) => titleRe.test(r.title) && r.note === noteText && r.status === status
  && r.buttons === (btnText ? 1 : 0) && (btnText ? r.btnTexts?.[0] === btnText : (r.btnTexts || []).length === 0));

const section = async (num, name, fn) => {
  if (ONLY.length && !ONLY.includes(num)) return;
  console.log(`\n== ${num}. ${name}`);
  try { await fn(); } catch (e) {
    check(`${num}. ${name}：执行异常`, false, (e && e.stack) || String(e));
    try { if (U) await U.bail(); } catch { /* 界面已经不在了 */ }
  }
};

let chat; // 独立聊天页
let U;
let src; // 样例网页标签
let srcId = '';
// 快照会把全页 omx-* 抹掉按 DOM 序重排：点手钉序号之前，把那个序号从整页摘下来重钉到目标元素上
//（同一序号被钉过多个元素时，最后钉的那个赢——goto 后 mock 都先 retag 再点）
const retag = async () => {
  if (!omTags.size) return;
  await src.evaluate(`(() => { for (const [id, ref] of ${JSON.stringify([...omTags])}) { const el = document.getElementById(id); if (!el) continue; for (const old of document.querySelectorAll('[data-om-ref="' + ref + '"]')) old.removeAttribute('data-om-ref'); el.setAttribute('data-om-ref', ref); } return 1; })()`);
};
const extra = [];
const bailAll = async () => { for (const u of extra) { try { await u.bail(); } catch { /* 已关 */ } } extra.length = 0; if (U) await U.bail(); };
const shot = async (s, name) => {
  const r = await s.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(SHOTS, name), Buffer.from(r.data, 'base64'));
  console.log(`SHOT ${name}`);
};
// 聊天卡截图前先把卡滚进视口：卡可能落在消息区很靠下的位置，不滚拍到的只是输入框
const shotCard = async (s, name) => {
  await s.evaluate(`[...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1)?.scrollIntoView({ block: 'center', behavior: 'instant' })`);
  await sleep(300);
  await shot(s, name);
};

// 网页标签导航 + 手工钉 ref（cart=omx-1 普通按钮、pay=omx-2 危险按钮；两个样例页都有这两颗钮）
const goto = async (url) => {
  await src.send('Page.navigate', { url });
  await waitFor(() => src.evaluate(`location.href === ${JSON.stringify(url)} && document.readyState === 'complete' && !!document.getElementById('log')`), { timeout: 10000 });
  await sleep(600);
  await src.evaluate(`(() => {
    const cart = document.getElementById('cart'); const pay = document.getElementById('pay');
    if (cart) cart.setAttribute('data-om-ref', 'omx-1');
    if (pay) pay.setAttribute('data-om-ref', 'omx-2');
    return 1;
  })()`);
  omTags.set('cart', 'omx-1'); // 记进 retag 台账：快照重排后由 retag 重钉（ref 必须 ∈ 快照认领过的号段）
  omTags.set('pay', 'omx-2');
};
const pageHits = async () => Number(await src.evaluate(`Number(document.getElementById('log')?.dataset.hits) || 0`));
// 存储里的网站规则（经聊天页读，规则缓存在聊天页进程里）
const rules = async () => U.E(`chrome.storage.local.get('siteRules').then((o) => o.siteRules?.rules || {})`);
const clearRules = async () => { await U.E(`chrome.storage.local.remove('siteRules')`); await sleep(500); };
// 按网址预置规则，等规则缓存读到（与 verify-site-rules 同款）
const setRule = async (rulesObj) => {
  await U.E(`chrome.storage.local.set({ siteRules: { v: 1, rules: ${JSON.stringify(rulesObj)} } })`);
  const firstSite = Object.keys(rulesObj)[0];
  const firstUrl = firstSite === 'vela.test' ? `${PUB}/goods/detail` : `http://${firstSite}/`;
  await waitFor(async () => (await U.E(`import('/src/perm/site-rules.js').then((m) => m.getSiteState(${JSON.stringify(firstUrl)}))`)) === (rulesObj[firstSite]?.mode || 'none'), { timeout: 8000, interval: 150 });
  await sleep(500);
};
// 提示条（3 秒自己收起）：文字 + 种类一起读
const toastNow = async () => U.E(`(() => { const t = document.getElementById('om-toast'); return t ? t.textContent + '|' + t.className : ''; })()`);
const waitToast = async (text, kind) => {
  const r = await waitFor(async () => {
    const s = await toastNow();
    return s.startsWith(text + '|') && (!kind || s.includes(`om-toast--${kind}`)) ? s : null;
  }, { timeout: 2500, interval: 100 });
  if (!r) throw new Error(`等不到提示「${text}」；现在的提示条：${await toastNow()}`);
  return r;
};
// 第 6 / 10 节：把 chrome.storage.local.set 打桩（只对 siteRules 键生效，会话持久化照常走原函数），做完恢复
const patchSetReject = async () => U.E(`(() => {
  if (!window.__origSet) window.__origSet = chrome.storage.local.set.bind(chrome.storage.local);
  chrome.storage.local.set = (items) => (items && Object.prototype.hasOwnProperty.call(items, 'siteRules'))
    ? Promise.reject(new Error('模拟存储写失败'))
    : window.__origSet(items);
  return 1;
})()`);
const patchSetHang = async () => U.E(`(() => {
  if (!window.__origSet) window.__origSet = chrome.storage.local.set.bind(chrome.storage.local);
  chrome.storage.local.set = (items) => (items && Object.prototype.hasOwnProperty.call(items, 'siteRules'))
    ? new Promise((res) => { window.__hangRes = res; })
    : window.__origSet(items);
  return 1;
})()`);
const restoreSet = async () => U.E(`(() => { if (window.__origSet) { chrome.storage.local.set = window.__origSet; window.__origSet = null; window.__hangRes = null; } return 1; })()`);
// 溢出测量：卡、按钮行、页面三处的 scrollWidth − clientWidth（400 宽的验收线是 ≤1）；
// 顺带列出把页面撑宽的前几名（rect 右缘超出视口的元素，诊断用）
const overflow = async () => JSON.parse(await U.E(`(() => {
  const card = [...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1);
  const actions = card?.querySelector('.om-perm-actions');
  const doc = document.documentElement;
  const f = (el) => el ? el.scrollWidth - el.clientWidth : -1;
  const vw = doc.clientWidth;
  const wide = [...document.querySelectorAll('body *')]
    .filter((el) => el.getBoundingClientRect().right > vw + 1 && el.getClientRects().length)
    .slice(0, 6)
    .map((el) => el.tagName + '.' + String(el.className).split(' ').slice(0, 2).join('.') + '#' + (el.id || '') + ' r=' + Math.round(el.getBoundingClientRect().right));
  return JSON.stringify({ page: f(doc), card: f(card), actions: f(actions), wide });
})()`));
const closeTabs = async (list) => { for (const t of list) await fetch(`${browser.base}/json/close/${t.targetId || t.id}`).catch(() => {}); };

try {
  // ---------- 种子（第一阶段）：bridge 地址指到没人听的端口、不配任何供应商，必须在开任何扩展页面之前写好 ----------
  // 空供应商是给第 0 节用的：空状态卡只会在没配供应商的新 profile 里出现
  const sw0 = await browser.sw();
  await seedStorage(sw0, {
    llmSettings: {
      providers: [],
      activeProviderId: '',
      chat: { defaultEngine: 'llm-tools', toolMaxSteps: 12 },
      agentBridge: { url: 'ws://127.0.0.1:39299', token: '', defaultAgentId: '', baseDir: '~/.vela-bridge/workspaces', permissionMode: 'default', model: '' },
    },
    ...convSeedObj([]), // r17 起会话分键存储：空表 = 无 conv:<id> 记录 + 空 index
  });
  sw0.close();

  // 网页标签：启动时那个 about:blank；聊天页一份，所有小节共用（每节 newConv）
  const t0 = (await browser.targets()).find((t) => t.type === 'page' && t.url === 'about:blank');
  src = await connect(t0.webSocketDebuggerUrl);
  await src.send('Page.enable');
  srcId = t0.id;
  chat = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 1800 });
  U = ui(chat);
  await waitFor(() => U.E(`!!document.getElementById('om-engine')`));

  // ---------- 0. 设置页入口回归：空状态卡的「打开设置」（没配供应商的新 profile） ----------
  // openSettings 带上可选 hash 参数后被直挂成 click 监听器，浏览器传进来的是 MouseEvent，
  // 曾经在 hash.startsWith 上抛 TypeError、设置页四个入口全打不开——本节和第 11 节钉住这条回归
  await section('0', '空状态卡「打开设置」回归：没配供应商的新 profile 里点它，设置页照常打开（地址不带 #）', async () => {
    // agent 引擎的空状态卡：新会话默认 agent；bridge 指到死端口，refreshAgents 失败后出现
    const hasAgentCard = await waitFor(() => U.E(`!!document.getElementById('om-empty-agent-settings')`), { timeout: 12000, interval: 200 });
    check('没配供应商的新 profile：agent 空状态卡在（bridge 连不上）', hasAgentCard === true);
    if (hasAgentCard) {
      await U.E(`document.getElementById('om-empty-agent-settings').click()`);
      const t = await waitFor(async () => (await browser.targets()).find((x) => x.type === 'page' && (x.url || '').endsWith('/src/options/options.html')), { timeout: 10000, interval: 150 });
      check('agent 空状态卡「打开设置」：设置页打开、地址不带 #', !!t && !(t.url || '').includes('#'), t?.url);
      await closeTabs(t ? [t] : []);
    }
    // LLM 引擎的空状态卡：providersEmpty 时 currentEngine 把 'llm' 强制成 'agent'，按代码路径这张卡
    // 不渲染（存量行为，与本轮改动无关）——实测确认；若哪天渲染了，同样点一遍验证
    const hasLlmCard = await U.E(`!!document.getElementById('om-empty-settings')`);
    if (hasLlmCard) {
      await U.E(`document.getElementById('om-empty-settings').click()`);
      const t = await waitFor(async () => (await browser.targets()).find((x) => x.type === 'page' && (x.url || '').endsWith('/src/options/options.html')), { timeout: 10000, interval: 150 });
      check('LLM 空状态卡「打开设置」：设置页打开、地址不带 #', !!t && !(t.url || '').includes('#'), t?.url);
      await closeTabs(t ? [t] : []);
    }
    check('LLM 空状态卡（#om-empty-settings）没有渲染——这个入口只靠同一个 openSettings 函数的修复覆盖，没有单独点过',
      hasLlmCard === false, { llmEmptyCardRendered: hasLlmCard });
  });

  // ---------- 种子（第二阶段）：写进供应商配置，整页重载聊天页再进入正式小节 ----------
  // providersEmpty 只在页面 init 算一次，改完存储必须重载才生效
  const sw1 = await browser.sw();
  await seedStorage(sw1, {
    llmSettings: {
      providers: [{ id: 'p-a', name: '供应商A', kind: 'openai', baseUrl: mock.url('a') + '/v1', apiKey: 'ka', models: ['card-mock'] }],
      activeProviderId: 'p-a',
      chat: { defaultEngine: 'llm-tools', toolMaxSteps: 12 },
      agentBridge: { url: 'ws://127.0.0.1:39299', token: '', defaultAgentId: '', baseDir: '~/.vela-bridge/workspaces', permissionMode: 'default', model: '' },
    },
    ...convSeedObj([]), // r17 起会话分键存储：空表 = 无 conv:<id> 记录 + 空 index
  });
  sw1.close();
  await chat.send('Page.navigate', { url: `chrome-extension://${browser.extId}/src/chatpage/chat.html` });
  await waitFor(() => U.E(`!!document.getElementById('om-engine')`));

  // ---------- 1. 有网站的卡的样子 ----------
  await section('1', '有网站的卡：顺序 / 网站行 / 做了会怎样 / 三按钮 / 管理入口；没有红线卡那行', async () => {
    await clearRules();
    await goto(`${PUB}/goods/detail`);
    await U.newConv();
    const before = await pageHits();
    const n = await U.start('#点编号|1');
    const c = await U.waitCard((x) => /加入购物车/.test(x.detail || ''));
    check('有网站的卡从上到下都对：网站行、做了会怎样、三按钮、管理入口、勾选框；没有 .om-perm-site',
      expectNormal(c, c.title.replace('请求执行：', ''), 'vela.test')
      && c.site === null && c.siteShown === false && c.inputs === 1, c);
    await shotCard(chat, 'perm-card-with-site.png');
    await U.press('拒绝');
    const end = await U.done(n);
    check('拒绝收场：没执行（页面点击数不变）', end.ok && (await U.cards()).length === 1 && (await pageHits()) === before, { hits: [before, await pageHits()] });
  });

  // ---------- 2. 不按网站算的卡（改文件 / 写文件） ----------
  await section('2', '不按网站算的卡：没有网站行 / 网站按钮 / 管理入口；有做了会怎样和改动对比', async () => {
    const ORIG = 'package demo;\n\npublic class OrderService {\n  // TODO: 退款逻辑\n}\n';
    // OPFS 模拟本机文件夹，把文件选择框打桩成返回它的句柄（与 verify-perm-redline 第 10 节同一套办法）
    await U.E(`(async () => {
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
    await U.newConv();
    await U.E(`(() => { const p = document.querySelector('.om-kb-pop'); if (!p || p.hidden) document.getElementById('om-kb').click(); return 1; })()`);
    await waitFor(() => U.E(`!!document.querySelector('[data-kb-act="grant-dir"]')`));
    await U.E(`document.querySelector('[data-kb-act="grant-dir"]').click()`);
    await sleep(700);
    await U.E(`(() => { const p = document.querySelector('.om-kb-pop'); if (p && !p.hidden) document.getElementById('om-kb').click(); return 1; })()`);
    const kb = await U.E(`(async () => { const c = (await (${readConvsExpr()}))[0]; return c && c.knowledge && c.knowledge[0] ? c.knowledge[0].kind : ''; })()`);
    check('知识库里有本机文件夹（文件工具跟着这个对话）', kb === 'handle', kb);

    const n = await U.start('#改文件');
    const c1 = await U.waitCard((x) => /^请求执行：编辑文件 demo-proj\/src\/OrderService\.java/.test(x.title || '') && /EDITED/.test(x.detail || ''));
    check('改文件的卡：没有网站行 / 网站按钮 / 管理入口，有做了会怎样和修改前后对照',
      expectNormal(c1, c1.title.replace('请求执行：', ''), null) && c1.detail.includes('TODO') && c1.effect.length > 0, c1);
    await shotCard(chat, 'perm-card-edit-file.png');
    await U.press('拒绝');
    const c2 = await U.waitCard((x) => /^请求执行：新建文件 demo-proj\/docs\/new\.md/.test(x.title || ''));
    check('写文件的卡：同样没有网站三样，改动对比里有新内容',
      expectNormal(c2, c2.title.replace('请求执行：', ''), null) && c2.detail.includes('WRITE-MARKER'), c2);
    await shotCard(chat, 'perm-card-write-file.png');
    await U.press('拒绝');
    const end = await U.done(n);
    const d = JSON.parse(await U.E(`(async () => {
      const p = await (await navigator.storage.getDirectory()).getDirectoryHandle('demo-proj');
      const svc = await (await (await p.getDirectoryHandle('src')).getFileHandle('OrderService.java')).getFile().then((f) => f.text());
      let fresh = null;
      try { fresh = await (await (await p.getDirectoryHandle('docs')).getFileHandle('new.md')).getFile().then((f) => f.text()); } catch { /* 没建 */ }
      return JSON.stringify({ svc, fresh });
    })()`));
    check('都拒绝：文件没改、新文件没建', end.ok && d.svc === ORIG && d.fresh === null, { text: end.text.slice(0, 200), d });
  });

  // ---------- 3. 「在本网站总是允许」 ----------
  await section('3', '在本网站总是允许：这次执行、规则落库、提示、步骤行；第二次不弹卡；子域照样问；撤销后又问', async () => {
    await clearRules();
    await goto(`${PUB}/goods/detail`);
    await U.newConv();
    const before = await pageHits();
    // 同一轮点两下：第一下弹卡 → 点「在本网站总是允许」；第二下不该再弹卡
    let n = await U.start('#点两次');
    const c = await U.waitCard((x) => /加入购物车/.test(x.detail || ''));
    check('第一下弹普通卡（网站 vela.test）', expectNormal(c, c.title.replace('请求执行：', ''), 'vela.test'), c);
    await U.press('在本网站总是允许');
    const toast = await waitToast(TOAST_STORED('vela.test'), 'info');
    const end = await U.done(n);
    const st = await rules();
    const steps = await U.steps();
    check('提示文字与种类（info）', toast.includes('om-toast--info'), toast);
    check('这次照常执行：页面收到两次点击', end.ok && (await pageHits()) === before + 2, { hits: [before, await pageHits()] });
    check('存储里 vela.test 是总是允许，一共就这一条', st['vela.test']?.mode === 'allow' && Object.keys(st).length === 1, st);
    check('这一步的步骤行：备注「已允许，并把 vela.test 设为总是允许」加「撤销」',
      notedBtn(steps, CLICK_ROW, NOTE_SITE_ALLOW('vela.test'), '撤销'), steps);
    check('同一轮里第二次点击不弹卡：步骤行「已按网站规则自动允许」加「撤销」，全程只有一张卡',
      (await U.cards()).length === 1 && notedBtn(steps, CLICK_ROW, ALLOW_NOTE, '撤销'), { steps, cards: await U.cards() });

    // 换一个网站（子域）：照样弹普通卡，网站一行写的是 shop.vela.test
    await browser.activate(srcId);
    await sleep(600);
    await goto(`${SUB}/shop`);
    n = await U.start('#点击|加入购物车');
    const c2 = await U.waitCard((x) => /加入购物车/.test(x.detail || ''));
    check('子域是另一个网站：照样弹普通卡，网站一行写 shop.vela.test',
      expectNormal(c2, c2.title.replace('请求执行：', ''), 'shop.vela.test'), c2);
    await U.press('拒绝');
    await U.done(n);

    // 点「撤销」（按钮挂在第一轮的回答上：扫整个消息区）→ 规则删掉，同样的操作又弹卡
    await U.stepAction('撤销');
    await waitFor(async () => (await U.E(`import('/src/perm/site-rules.js').then((m) => m.getSiteState(${JSON.stringify(PUB + '/goods/detail')}))`)) === 'none', { timeout: 8000, interval: 150 });
    check('点「撤销」：规则从存储里删掉', Object.keys(await rules()).length === 0, await rules());
    await goto(`${PUB}/goods/detail`);
    n = await U.start('#点编号|1');
    const c3 = await U.waitCard((x) => /加入购物车/.test(x.detail || ''));
    check('撤销后：同一操作回到普通审批卡', expectNormal(c3, c3.title.replace('请求执行：', ''), 'vela.test') && (await U.cards()).length === 1, c3);
    const reloaded = await pageHits(); // goto 重新加载过页面：计数器清零重来
    await U.press('拒绝');
    const end3 = await U.done(n);
    check('拒绝后没有执行', end3.ok && (await pageHits()) === reloaded, { hits: [reloaded, await pageHits()] });
  });

  // ---------- 4. 红线绕不过 ----------
  await section('4', '红线绕不过：vela.test 是「总是允许」时点付款按钮照样弹红线卡（样子不变）', async () => {
    await setRule({ 'vela.test': { mode: 'allow', updatedAt: Date.now() } });
    await goto(`${PUB}/goods/detail`);
    await U.newConv();
    const before = await pageHits();
    const n = await U.start('#点编号|2');
    const red = await U.waitCard((x) => x.redline === true);
    check('总是允许绕不过红线：付款按钮照样弹红线卡（两颗钮、原因、目标都在）', expectRedline(red) && (await U.cards()).length === 1, red);
    await shotCard(chat, 'perm-card-redline-unchanged.png');
    await U.press('拒绝');
    const end = await U.done(n);
    check('拒绝后没有执行', end.ok && (await pageHits()) === before, { hits: [before, await pageHits()] });
    await clearRules();
  });

  // ---------- 5. 规则满 200 条 ----------
  await section('5', '规则满 200 条：这次照常执行、还是 200 条、提示「网站规则已满…」、这一步没有「撤销」', async () => {
    await clearRules();
    const big = {};
    for (let i = 0; i < 200; i++) big[`s${String(i).padStart(3, '0')}.example`] = { mode: i % 2 ? 'block' : 'allow', updatedAt: Date.now() - i * 1000 };
    await U.E(`chrome.storage.local.set({ siteRules: { v: 1, rules: ${JSON.stringify(big)} } })`);
    await sleep(600);
    await goto(`${PUB}/goods/detail`);
    await U.newConv();
    const before = await pageHits();
    const n = await U.start('#点编号|1');
    const c = await U.waitCard((x) => /加入购物车/.test(x.detail || ''));
    check('满了照样弹普通卡（本网站还没有规则）', expectNormal(c, c.title.replace('请求执行：', ''), 'vela.test'), c);
    await U.press('在本网站总是允许');
    const toast = await waitToast(TOAST_FULL, 'error');
    const end = await U.done(n);
    const st = await rules();
    const steps = await U.steps();
    check('提示文字与种类（error）', toast.includes('om-toast--error'), toast);
    check('这次照常执行：页面收到点击', end.ok && (await pageHits()) === before + 1, { hits: [before, await pageHits()] });
    check('还是 200 条，没有把 vela.test 加进去', Object.keys(st).length === 200 && !st['vela.test'], Object.keys(st).length);
    check('这一步的步骤行没有「撤销」（备注都没有）', notedBtn(steps, CLICK_ROW, '', '') && steps.some((r) => CLICK_ROW.test(r.title) && r.status === 'completed'), steps);
    await U.E(`chrome.storage.local.remove('siteRules')`);
    await sleep(400);
  });

  // ---------- 6. 存储写不进去 ----------
  await section('6', '存储写不进去：set 对 siteRules 拒绝 → 这次照常执行、提示「规则没存上…」、没有「撤销」', async () => {
    await clearRules();
    await patchSetReject();
    try {
      await goto(`${PUB}/goods/detail`);
      await U.newConv();
      const before = await pageHits();
      const n = await U.start('#点编号|1');
      const c = await U.waitCard((x) => /加入购物车/.test(x.detail || ''));
      check('存储打桩不影响弹卡', expectNormal(c, c.title.replace('请求执行：', ''), 'vela.test'), c);
      await U.press('在本网站总是允许');
      const toast = await waitToast(TOAST_FAILED, 'error');
      const end = await U.done(n);
      const st = await rules();
      const steps = await U.steps();
      check('提示文字与种类（error）', toast.includes('om-toast--error'), toast);
      check('这次照常执行：页面收到点击', end.ok && (await pageHits()) === before + 1, { hits: [before, await pageHits()] });
      check('没有把规则存进去（存储还是空的）', Object.keys(st).length === 0, st);
      check('这一步的步骤行没有「撤销」', notedBtn(steps, CLICK_ROW, '', '') && steps.some((r) => CLICK_ROW.test(r.title) && r.status === 'completed'), steps);
    } finally {
      await restoreSet();
    }
  });

  // ---------- 7. 「管理网站规则」 ----------
  await section('7', '管理网站规则：新标签页地址带 #site=vela.test、添加框预填；卡还在，拒绝能收场', async () => {
    await clearRules();
    await goto(`${PUB}/goods/detail`);
    await U.newConv();
    const n = await U.start('#点编号|1');
    const c = await U.waitCard((x) => /加入购物车/.test(x.detail || ''));
    await U.press('管理网站规则');
    const t = await waitFor(async () => (await browser.targets()).find((x) => x.type === 'page' && (x.url || '').endsWith('options.html#site=vela.test')), { timeout: 10000, interval: 150 });
    check('新开了设置页标签，地址以 options.html#site=vela.test 结尾', !!t, t?.url);
    if (t) {
      const opt = await connect(t.webSocketDebuggerUrl);
      await waitFor(() => opt.evaluate(`!!document.querySelector('#om-site-card .om-site-count')`), { timeout: 10000, interval: 150 });
      const addVal = await opt.evaluate(`document.querySelector('#om-site-card .om-site-add')?.value ?? null`);
      check('落地页把网站名预填进添加框（这个网站还没有规则）', addVal === 'vela.test', addVal);
      await shot(opt, 'perm-card-manage-landing.png');
      opt.close();
    }
    const c2 = await U.cardNow();
    check('审批卡还在（没有被关掉，也还没落定）', !!c2 && c2.title === c.title && (await U.cardCount()) === 1, c2);
    await shotCard(chat, 'perm-card-still-open.png');
    await U.press('拒绝');
    const end = await U.done(n);
    check('回到卡上点拒绝：正常收场', end.ok && end.text.includes('用户拒绝了这个操作'), end.text.slice(0, 160));
  });

  // ---------- 8. 勾选框照旧 ----------
  await section('8', '勾选框照旧：勾上点「允许一次」本对话不再问这类工具；「拒绝」什么都不记', async () => {
    await clearRules();
    await goto(`${PUB}/goods/detail`);
    await U.newConv();
    let n = await U.start('#点编号|1');
    await U.waitCard((x) => /加入购物车/.test(x.detail || ''));
    await U.tickAndAllow();
    let end = await U.done(n);
    check('勾选 + 允许一次：这次执行', end.ok && (await U.cards()).length === 1 && (await pageHits()) >= 1, { text: end.text.slice(0, 160) });
    // 同一个对话里 click_element 不再问
    n = await U.start('#点编号|1');
    end = await U.done(n);
    const steps = await U.steps();
    check('同一对话里同类工具不再问：步骤行「本对话已允许」，没有卡', end.ok && (await U.cards()).length === 0
      && notedBtn(steps, CLICK_ROW, CONV_NOTE, ''), { steps, cards: await U.cards() });
    // 换个工具（联网读取）：照样问；拒绝不记 → 再问
    n = await U.start(`#读|${PUB}/about`);
    await U.waitCard((x) => /^请求执行：联网读取/.test(x.title || ''));
    await U.press('拒绝');
    end = await U.done(n);
    check('联网读取弹卡、拒绝收场', end.ok && (await U.cards()).length === 1, { text: end.text.slice(0, 160) });
    n = await U.start(`#读|${PUB}/about`);
    const c = await U.waitCard((x) => /^请求执行：联网读取/.test(x.title || ''));
    check('拒绝什么都不记：同一个操作又弹卡', expectNormal(c, c.title.replace('请求执行：', ''), 'vela.test') && (await U.cards()).length === 1, c);
    await U.press('拒绝');
    await U.done(n);
  });

  // ---------- 9. 400 宽不横向溢出 ----------
  await section('9', '400 宽不横向溢出：卡 / 按钮行 ≤1 且页面不因卡变宽；长主机名再试一次；有截图', async () => {
    await clearRules();
    await chat.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
    await goto(`${PUB}/goods/detail`);
    await U.newConv();
    // 页面级基线：发消息之前页面本身就有的横向溢出（聊天页顶栏 / 回答动作钮在 400 宽下的固有表现，
    // 与审批卡无关——见报告「需要我定的事」）。断言钉的是：卡不溢出、按钮行不溢出、页面不因卡变宽
    const base = await overflow();
    let n = await U.start('#点编号|1');
    await U.waitCard((x) => /加入购物车/.test(x.detail || ''));
    let ovf = await overflow();
    check('400 宽：卡 / 按钮行都不横向溢出（按钮换行、文字折行），页面没有因卡变宽',
      ovf.card <= 1 && ovf.actions <= 1 && ovf.page <= base.page + 1, { base, ovf });
    await shotCard(chat, 'perm-card-400.png');
    await U.press('拒绝');
    await U.done(n);
    // 长主机名：网站一行 66 个字符，照样折行不溢出
    await goto(`http://${LONG_HOST}:${PORT}/goods/detail`);
    await U.newConv();
    const base2 = await overflow();
    n = await U.start('#点编号|1');
    const c = await U.waitCard((x) => (x.siteLine || '').includes(LONG_HOST));
    ovf = await overflow();
    check('400 宽 + 66 字符长主机名：卡 / 按钮行不溢出、网站一行原样折行、页面不因卡变宽',
      ovf.card <= 1 && ovf.actions <= 1 && ovf.page <= base2.page + 1 && c.siteLine === `网站 ${LONG_HOST}`, { base: base2, ovf, siteLine: c.siteLine });
    await shotCard(chat, 'perm-card-400-long-site.png');
    await chat.send('Emulation.clearDeviceMetricsOverride');
    await U.press('拒绝');
    await U.done(n);
  });

  // ---------- 10. 等存储时停止 ----------
  await section('10', '等存储时停止：三个按钮 disabled；停止 → 轮取消、工具没执行、卡没了；set 回来也不执行', async () => {
    await clearRules();
    await patchSetHang();
    try {
      await goto(`${PUB}/goods/detail`);
      await U.newConv();
      const before = await pageHits();
      const n = await U.start('#点编号|1');
      await U.waitCard((x) => /加入购物车/.test(x.detail || ''));
      await U.press('在本网站总是允许');
      // set 挂住：三个按钮都置为 disabled，卡还在
      const dis = await waitFor(async () => {
        const c = await U.cardNow();
        return c && c.buttons.length === 3 && c.buttons.every((b) => b.disabled) ? c : null;
      }, { timeout: 5000, interval: 120 });
      check('等待存储期间三个按钮都点不了（disabled），卡还在', !!dis, dis?.buttons);
      // 点「停止」（流式期间发送键就是停止键）
      await U.E(`document.getElementById('om-send').click()`);
      // 停止键一按发送钮先恢复（streaming=null），「已停止」标签要等收尾链（persist → renderMessages）
      // 才渲染出来：分两步等，先等轮结束 + 卡没了，再等标签
      const trace = [];
      const stopOk = await waitFor(async () => {
        const idle = await U.idle();
        const cards = await U.cardCount();
        trace.push(`idle=${idle} cards=${cards}`);
        return idle && cards === 0;
      }, { timeout: 10000, interval: 300 });
      const stoppedOk = await waitFor(async () => {
        const s = await U.E(`[...document.querySelectorAll('#om-messages .om-stopped')].at(-1)?.textContent || ''`);
        return s === '已停止' ? s : null;
      }, { timeout: 8000, interval: 200 });
      check('点停止：轮取消、卡消失、工具没有执行', stopOk === true && stoppedOk === '已停止' && (await pageHits()) === before,
        { hits: [before, await pageHits()], stopped: stoppedOk, trace });
      // 让挂着的 set 回来：也不执行、不弹提示、卡也不回来
      await U.E(`(() => { if (window.__hangRes) { window.__hangRes({ ok: true }); window.__hangRes = null; } return 1; })()`);
      await sleep(1500);
      const toastAfter = await toastNow();
      check('存储结果回来了也不算数：不执行、不弹「已记住」提示、卡不回来',
        (await pageHits()) === before && (await U.cardCount()) === 0 && !toastAfter.startsWith(TOAST_STORED('vela.test') + '|'), { hits: [before, await pageHits()], toast: toastAfter });
      check('这条规则也没有落进存储（挂住的写从未真正发生）', Object.keys(await rules()).length === 0, await rules());
    } finally {
      await restoreSet();
    }
  });

  // ---------- 11. 设置页入口回归：齿轮 / 侧栏「设置」直开设置页 ----------
  await section('11', '设置页入口回归：顶栏齿轮 / 侧栏「设置」都直接打开设置页（地址不带 #）；管理链接带 #site= 的已在第 7 节', async () => {
    const entry = async (sel, name) => {
      const known = new Set((await browser.targets()).filter((t) => t.type === 'page').map((t) => t.id));
      await U.E(`document.getElementById('${sel}').click()`);
      const t = await waitFor(async () => (await browser.targets()).find((x) => x.type === 'page' && !known.has(x.id) && (x.url || '').endsWith('/src/options/options.html')), { timeout: 10000, interval: 150 });
      check(`${name}：设置页打开、地址不带 #`, !!t && !(t.url || '').includes('#'), t?.url);
      await closeTabs(t ? [t] : []);
    };
    await entry('om-topbar-settings', '顶栏齿轮');
    await entry('om-settings', '侧栏「设置」');
  });

  // ---------- 12. 本机 / 内网的网站不吃「在本网站总是允许」（第八轮 PS-4） ----------
  await section('12', '本机网站（127.0.0.1）不吃「在本网站总是允许」：卡上没有这个按钮；允许一次不落规则、每步照弹；存量 allow 规则也不生效；vela.test 照旧', async () => {
    const LOCAL = `http://127.0.0.1:${PORT}`;
    await clearRules();

    // (a) 本机页面上的普通审批卡：有网站行（网站 127.0.0.1）和管理入口，但没有「在本网站总是允许」
    await goto(`${LOCAL}/goods/detail`);
    await U.newConv();
    let before = await pageHits();
    let n = await U.start('#点编号|1');
    const c = await U.waitCard((x) => /加入购物车/.test(x.detail || ''));
    check('本机网站的卡：网站行、做了会怎样、管理入口、勾选框都在，按钮只有「允许一次」「拒绝」',
      !!c && c.redline === false
      && /^请求执行：点击/.test(c.title || '') && c.siteLine === '网站 127.0.0.1'
      && c.manage === '管理网站规则' && c.checkboxes === 1 && typeof c.effect === 'string' && c.effect.length > 0
      && JSON.stringify(c.buttons.map((b) => b.text)) === JSON.stringify(['允许一次', '拒绝'])
      && c.buttons.every((b) => b.disabled === false), c);
    await shotCard(chat, 'round8-private-card-no-site-allow.png');
    await U.press('允许一次');
    const end = await U.done(n);
    check('允许一次照常执行；存储里没有任何规则（本机网站没有「总是允许」可落）',
      end.ok && (await pageHits()) === before + 1 && Object.keys(await rules()).length === 0,
      { hits: [before, await pageHits()], rules: await rules() });

    // (b) 允许一次不产生任何规则：同一轮点两下，两下都弹卡
    before = await pageHits();
    n = await U.start('#点两次');
    await U.waitCard((x) => /加入购物车/.test(x.detail || ''));
    await U.press('允许一次');
    await waitFor(async () => (await U.cardCount()) === 0, { timeout: 8000, interval: 100 });
    const cb = await U.waitCard((x) => /加入购物车/.test(x.detail || ''));
    check('同一轮第二次点击照样弹卡（按钮还是只有「允许一次」「拒绝」）',
      JSON.stringify(cb.buttons.map((b) => b.text)) === JSON.stringify(['允许一次', '拒绝']), cb);
    await U.press('允许一次');
    const end2 = await U.done(n);
    check('两下都执行；全程两张卡；规则一条没存',
      end2.ok && (await pageHits()) === before + 2 && (await U.cards()).length === 2 && Object.keys(await rules()).length === 0,
      { hits: [before, await pageHits()], cards: (await U.cards()).length, rules: await rules() });

    // (c) 存量规则也不生效：预置「在 127.0.0.1 总是允许」，还是每一步都弹卡
    await setRule({ '127.0.0.1': { mode: 'allow', updatedAt: Date.now() } });
    await U.newConv();
    before = await pageHits();
    n = await U.start('#点两次');
    const s1 = await U.waitCard((x) => /加入购物车/.test(x.detail || ''));
    check('存量 allow 规则下第一下照样弹卡（没有「在本网站总是允许」按钮）',
      s1.siteLine === '网站 127.0.0.1' && JSON.stringify(s1.buttons.map((b) => b.text)) === JSON.stringify(['允许一次', '拒绝']), s1);
    await shotCard(chat, 'round8-private-seeded-allow-still-asks.png');
    await U.press('允许一次');
    await waitFor(async () => (await U.cardCount()) === 0, { timeout: 8000, interval: 100 });
    await U.waitCard((x) => /加入购物车/.test(x.detail || ''));
    check('第二下也弹卡：存量规则没有自动放行', (await U.cards()).length === 2, { cards: (await U.cards()).length });
    await U.press('允许一次');
    const end3 = await U.done(n);
    const st = await rules();
    check('两下都执行；存量规则原样还在（允许一次不写规则）',
      end3.ok && (await pageHits()) === before + 2 && st['127.0.0.1']?.mode === 'allow' && Object.keys(st).length === 1,
      { hits: [before, await pageHits()], rules: st });

    // (d) 对照：外部网站照旧三按钮、照旧能落规则
    await clearRules();
    await goto(`${PUB}/goods/detail`);
    await U.newConv();
    before = await pageHits();
    n = await U.start('#点编号|1');
    const pub = await U.waitCard((x) => /加入购物车/.test(x.detail || ''));
    check('vela.test 的卡照旧：三按钮、网站行、管理入口',
      expectNormal(pub, pub.title.replace('请求执行：', ''), 'vela.test'), pub);
    await shotCard(chat, 'round8-public-vela-test-still-has-site-allow.png');
    await U.press('在本网站总是允许');
    await waitToast(TOAST_STORED('vela.test'), 'info');
    const end4 = await U.done(n);
    const st4 = await rules();
    check('vela.test 照旧落规则：存储里 vela.test 是总是允许',
      end4.ok && st4['vela.test']?.mode === 'allow' && Object.keys(st4).length === 1, st4);
  });

  check('全程无未捕获异常', true);
} catch (e) {
  check('执行异常', false, e.stack || e.message);
} finally {
  await bailAll();
  try { chat?.close(); } catch { /* 已关 */ }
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
