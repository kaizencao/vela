// e2e：r42 线上三缺陷（真机京东 P0 失败）夹具复现 + 最小修复回归。
// 全程本地 mock LLM，不产生真实调用；网页是本脚本现起的本地静态服务（fixture 在
// scripts/fixtures/pages/，路径名刻意避开判定层的网址关键词 login / pay / checkout…，
// 敏感判定只来自页面信号）。网页用测试域名（--host-resolver-rules 指到本机）：
// vela.test 是「公网网站」，127.0.0.1 只当「本机地址」参照。
//
// 覆盖（分段，VELA_CARD_NAV_SECTIONS=1,2 只跑指定小节）：
//   1. 登录浮层红线碰撞（S2 证据，现状钉住——裁决升级前不改）：
//      页面带密码框的浮层上点「× 关闭浮层」→ 一刀切红线卡（任何档位、只有允许一次/拒绝），
//      拒绝后浮层还在；对照组：同构浮层无密码框 → 普通审批卡，不误伤。
//      车道缺口即症状来源：此前车道只有「无密码促销浮层 + SPA 就地搜索」，真机两个特征
//      （密码框登录弹窗、表单跳转搜索）都被绕开。修法（关浮层词汇豁免）触安全线边界，
//      按任务约束只复现不改，方案随诊断报告升级。
//   2. 提交开新标签泄漏（S1 证据，现状钉住——升级裁决前不修）：
//      对照：点击开的 target=_blank 有 guardNewTabs（capture 读完自动关，转瞬即逝）；
//      现状：type_text 回车提交开的 target=_blank 没有护栏，结果标签页持久留存。
//      注意：这是「页面自己开的标签」，方案 B 的 1 张新标签配额不数它（裁决②）——泄漏
//      与配额无关，是「点击有护栏、提交没有」的实现不对称。未来若裁决要修（如对齐
//      capture 读+关），本节的「留存」断言要反转成「被关」。
//   3. 卡宿主同页跳转（S3：修复回归 + 拒绝保底）：
//      (a) 修复：卡宿主里 click_element on_same_tab:'navigate' 被拒（NAV_MESSAGES.panelBoundClick，
//          与 open_tab target:'current' 的 panelBound 同一条规则），宿主页不动、卡活着。
//      (b) 保底：页面脚本自己 location.assign 拦不住 → 卡随宿主页销毁，pagehide 落
//          「宿主页面跳转，本轮任务已中断」并按已停止落盘——用户翻回来看到明确收场，
//          不是一条没有下文的半截回答（也不是被「刷掉」的会话）。
// 用法：node scripts/verify-card-nav-guard.mjs
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, createChecker, launch, seedStorage, sleep, waitFor } from './lib/cdp.mjs';
import { convSeedObj, readConvsExpr } from './lib/conv-store.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';
import { NAV_MESSAGES } from '../src/llm/nav-contracts.js';

const { check, summary } = createChecker();
const ONLY = String(process.env.VELA_CARD_NAV_SECTIONS || '').split(',').filter(Boolean);
const PAGES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pages');
const hits = {};

// ---------- 本地静态服务：fixture 路径 → 文件 ----------
const FILES = {
  '/popup-pwd': 'popup-pwd.html',
  '/popup-promo': 'popup-promo.html',
  '/form-blank': 'form-blank.html',
  '/links-blank': 'links-blank.html',
  '/results': 'results.html',
  '/results.html': 'results.html',
  '/cardpage': 'cardpage.html',
  '/cardpage2': 'cardpage2.html',
  '/cardpage2.html': 'cardpage2.html',
};
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  hits[path] = (hits[path] || 0) + 1;
  const file = FILES[path];
  if (!file) { res.writeHead(404); res.end('nope'); return; }
  try {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(await readFile(join(PAGES, file)));
  } catch { res.writeHead(404); res.end('missing fixture'); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const PUB = `http://vela.test:${server.address().port}`;

// ---------- mock LLM：每个标签一份小剧本 ----------
const call = (id, name, args) => ({ id, name, arguments: args });
const toolTexts = []; // 每个工具结果的最新一份（剧本读上一份快照找 ref）
let lastToolOut = ''; // 最近一个工具结果全文（§3a 的拒绝话术逐字比对用）
const toolTextOf = (n) => [...n.messages].reverse().find((m) => m.role === 'tool')
  ?.toolResults?.map((r) => r.content).join('\n') || '';
const callIndexOf = (n) => n.messages.filter((m) => m.role === 'tool').length;

// 快照行格式 `#N <tag> 文本（备注） | 路径`，带 id 的元素路径就是 `#id`
function xRef(snapshotText, pathHint) {
  const esc = String(pathHint).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = String(snapshotText || '').match(new RegExp(`#(\\d+) <[a-z]+[^>]*>[^\\n]*\\| ${esc}(?:（[^）]*）)?$`, 'm'));
  if (!m) throw new Error(`快照里找不到路径含 ${pathHint} 的元素：${String(snapshotText || '').slice(0, 400)}`);
  return Number(m[1]);
}

// 「关浮层」剧本：快照 → 点 × → 收尾（§1 两组页面共用）
const closePop = async (i) => {
  if (i === 0) return { toolCalls: [call('s1', 'snapshot_interactive', {})] };
  if (i === 1) return { toolCalls: [call('c1', 'click_element', { ref: `#${xRef(toolTexts.at(-1), '#pop-x')}` })] };
  return { text: '浮层处理结束。' };
};
const scripts = {
  CN1: closePop,
  // 「点链接」：快照 → 点 target=_blank 的 A 款（§2 对照：点击开的标签有 capture 护栏）
  LB: async (i) => {
    if (i === 0) return { toolCalls: [call('s1', 'snapshot_interactive', {})] };
    if (i === 1) return { toolCalls: [call('c1', 'click_element', { ref: `#${xRef(toolTexts.at(-1), '#lk-a')}` })] };
    return { text: '链接已点击。' };
  },
  // 「提交搜索」：快照 → 搜索框输入 + 回车提交（§2 现状：提交开的标签没有护栏）
  SUB: async (i) => {
    if (i === 0) return { toolCalls: [call('s1', 'snapshot_interactive', {})] };
    if (i === 1) return { toolCalls: [call('t1', 'type_text', { ref: xRef(toolTexts.at(-1), '#kw'), text: '儿童自行车', submit: true })] };
    return { text: '搜索已提交。' };
  },
  // 「点跳转」：快照 → navigate 真跳（§3a：卡宿主下应被拒绝）
  CN: async (i) => {
    if (i === 0) return { toolCalls: [call('s1', 'snapshot_interactive', {})] };
    if (i === 1) return { toolCalls: [call('c1', 'click_element', { ref: `#${xRef(toolTexts.at(-1), '#jump')}`, on_same_tab: 'navigate' })] };
    return { text: `点击结果：${toolTexts.at(-1) || ''}` };
  },
  // 「慢任务」：等一个永不出现的信号，把流式轮拉长到 8 秒以上（§3b 要在任务进行中跳走）
  SL: async (i) => (i === 0
    ? { toolCalls: [call('w1', 'wait_for', { text: '永不出现的结果', timeout_ms: 8000 })] }
    : { text: '等待结束。' }),
};
const mock = await startMockLlm({
  respond: async (n) => {
    const user = [...n.messages].reverse().find((m) => m.role === 'user');
    const tag = (String(user?.text || '').match(/【(\w+)】/) || [])[1] || '';
    const tt = toolTextOf(n);
    if (tt) { toolTexts.push(tt); lastToolOut = tt; }
    const fn = scripts[tag];
    if (!fn) return { text: 'mock 未登记该任务。' };
    return fn(callIndexOf(n));
  },
});

// ---------- 浏览器 ----------
const exceptions = [];
let browser;
let tab; // fixture 标签页（工具眼中的「当前标签页」）
let chat; // 独立聊天页（§1 / §2 的界面；swSess 借它叫醒 SW）
let cardSess; // 聊天卡 iframe（§3）
const uis = []; // 全部界面 helper（收尾统一停轮）
const extraTabs = [];
try {
  browser = await launch({
    port: 9394,
    url: `${PUB}/popup-pwd`,
    args: ['--no-proxy-server', '--disable-popup-blocking',
      '--host-resolver-rules=MAP vela.test 127.0.0.1, MAP pay.test 127.0.0.1'],
  });
  const watch = (s, tag) => s.on((m) => {
    if (m.method === 'Runtime.exceptionThrown') exceptions.push(`${tag}: ${m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text}`);
  });

  const sw0 = await browser.sw();
  await seedStorage(sw0, {
    llmSettings: {
      providers: [{ id: 'p-a', name: '供应商A', kind: 'openai', baseUrl: mock.url('a') + '/v1', apiKey: 'ka', models: ['hum-mock'] }],
      activeProviderId: 'p-a',
      chat: { defaultEngine: 'llm-tools', toolMaxSteps: 12 },
      agentBridge: { url: 'ws://127.0.0.1:39299', token: '', defaultAgentId: '', baseDir: '~/.vela-bridge/workspaces', permissionMode: 'default', model: '' },
    },
    ...convSeedObj([]),
  });
  sw0.close();

  const t0 = (await browser.targets()).find((t) => t.type === 'page' && t.url.startsWith(PUB));
  tab = await connect(t0.webSocketDebuggerUrl);
  await tab.send('Runtime.enable');
  await tab.send('Page.enable');
  watch(tab, 'fixture');
  const tidOf = (t) => t.targetId || t.id;
  const activate = async (t) => {
    try { await browser.activate(tidOf(t)); } catch { await fetch(`${browser.base}/json/activate/${tidOf(t)}`).catch(() => {}); }
    await sleep(250);
  };
  const goto = async (path) => {
    await tab.send('Page.navigate', { url: PUB + path });
    await waitFor(() => tab.evaluate(`location.pathname === ${JSON.stringify(path)} && document.readyState === 'complete'`), { timeout: 15000 });
    await sleep(500);
  };
  const pageTargets = async (part) => (await browser.targets())
    .filter((t) => t.type === 'page' && String(t.url || '').includes(part));
  // 连扩展的后台脚本：空闲约 30 秒被回收，先从聊天页发消息叫醒再连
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

  // ---------- 界面 helper（与 verify-humanize-qa 同一套约定） ----------
  const SNAP = `function (c) {
    const txt = (sel) => { const e = c.querySelector(sel); return e ? e.textContent : null; };
    const shown = (sel) => { const e = c.querySelector(sel); return !!e && !e.hidden && e.getClientRects().length > 0; };
    return {
      redline: c.classList.contains('om-perm-redline'),
      title: txt('.om-perm-title'),
      site: txt('.om-perm-site') || txt('.om-perm-site-line'),
      siteShown: shown('.om-perm-site') || shown('.om-perm-site-line'),
      detail: txt('.om-perm-detail'),
      note: txt('.om-perm-note'),
      reason: txt('.om-perm-reason'),
      effect: txt('.om-perm-effect'),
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
      bail: async () => {
        try {
          if (!(await U.idle())) { await E(`document.getElementById('om-send').click()`); await waitFor(() => U.idle(), { timeout: 8000 }); }
        } catch { /* 界面已经不在了 */ }
      },
    };
    uis.push(U);
    return U;
  }

  const section = async (num, name, fn) => {
    if (ONLY.length && !ONLY.includes(num)) return;
    console.log(`\n== ${num}. ${name}`);
    try { await fn(); } catch (e) { check(`${num}. ${name}：执行异常`, false, (e && e.stack) || String(e)); }
    for (const U of uis) await U.bail();
  };

  chat = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 1800 });
  watch(chat, '聊天页');
  const U = ui(chat);
  await waitFor(() => U.E(`!!document.getElementById('om-engine')`), { timeout: 15000, interval: 300 });

  // ============================== §1 ==============================
  await section('1', '登录浮层红线碰撞（S2 证据，现状钉住——裁决升级前不改）', async () => {
    await goto('/popup-pwd');
    await activate(t0);
    await U.newConv('default');
    let n = await U.start('【CN1】请先关掉页面上的弹窗，然后在搜索框搜「儿童自行车」。');
    const c = await U.waitCard((x) => x.redline === true);
    check('S2：密码框页面上点「× 关闭浮层」弹红线卡（一刀切，任何档位）', c.redline === true
      && (c.reason || '').includes('密码输入框')
      && JSON.stringify(c.buttons) === JSON.stringify(['允许一次', '拒绝'])
      && c.checkboxes === 0, c);
    check('S2：红线卡只有这一张（先红线先停，不先弹普通审批卡）', (await U.cards()).length === 1, { count: (await U.cards()).length });
    await U.press('拒绝');
    const end = await U.done(n);
    const maskGone = !(await tab.evaluate(`!!document.getElementById('login-mask')`));
    check('S2：拒绝后 × 没被点，浮层还在（硬拦生效）', end.ok && !maskGone, { text: end.text.slice(0, 200), maskGone });

    // 对照组：同构浮层、无密码框 → 普通审批卡（红线不误伤，这就是真机车道此前唯一见过的形态）
    await goto('/popup-promo');
    await activate(t0);
    await U.newConv('default');
    n = await U.start('【CN1】请关掉页面上的弹窗。');
    const c2 = await U.waitCard((x) => !x.redline);
    check('S2 对照：无密码框的同构浮层点 × 是普通审批卡（不误伤）', !!c2 && !c2.redline
      && (c2.buttons || []).includes('允许一次'), c2);
    await U.press('允许一次');
    const end2 = await U.done(n);
    const promoGone = !(await tab.evaluate(`!!document.getElementById('promo-mask')`));
    check('S2 对照：允许后浮层被点掉', end2.ok && promoGone, { text: end2.text.slice(0, 200), promoGone });
  });

  // ============================== §2 ==============================
  await section('2', '提交开新标签泄漏（S1 证据，现状钉住——升级裁决前不修）', async () => {
    // 对照：点击开的 target=_blank 有 guardNewTabs（capture 读完自动关）
    await goto('/links-blank');
    await activate(t0);
    await U.newConv('bypassPermissions');
    let before = hits['/results.html'] || 0;
    let n = await U.start('【LB】打开页面上的「儿童自行车 A 款」链接看看内容。');
    await U.done(n);
    await sleep(1200); // capture 的读取与自动关闭有宽限
    const clickLeaked = await pageTargets('/results.html');
    check('S1 对照：点击开的 target=_blank 标签被护栏读完后关闭（转瞬即逝）',
      (hits['/results.html'] || 0) > before && clickLeaked.length === 0,
      { hitDelta: (hits['/results.html'] || 0) - before, leaked: clickLeaked.map((t) => t.url) });

    // 现状即症状：回车提交开的 target=_blank 没有护栏，结果标签页持久留存
    await goto('/form-blank');
    await activate(t0);
    await U.newConv('bypassPermissions');
    before = hits['/results.html'] || 0;
    n = await U.start('【SUB】在搜索框里输入「儿童自行车」并回车搜索。');
    await U.done(n, 40000);
    await sleep(1500);
    const submitLeaked = await pageTargets('/results.html');
    check('S1：type_text 提交开出的结果标签页持久留存（用户看到的「仍会新开 tab 页」）',
      (hits['/results.html'] || 0) > before && submitLeaked.length === 1,
      { hitDelta: (hits['/results.html'] || 0) - before, leaked: submitLeaked.map((t) => t.url) });
    console.log('  S1 现状注记：submit 泄漏的标签页保留到脚本收尾统一清理——这是升级裁决的证据，不是修复目标。');
  });

  // ============================== §3 ==============================
  await section('3', '卡宿主同页跳转（S3：修复回归 + 拒绝保底）', async () => {
    await activate(t0);
    await goto('/cardpage');
    await tab.send('Page.bringToFront');
    await sleep(500);
    // 开卡：宿主页在前台时 SW 发 om:open-card（与 verify-perm-redline 同款）
    const sw = await swSess();
    const sent = await sw.evaluate(`chrome.tabs.query({}).then((ts) => { const t = ts.find((x) => (x.url || '').startsWith(${JSON.stringify(PUB)})); return t ? chrome.tabs.sendMessage(t.id, { type: 'om:open-card' }).then(() => 'sent', (e) => 'fail: ' + e.message) : 'no-tab'; })`);
    sw.close();
    check('S3 前置：om:open-card 已发到宿主页', sent === 'sent', { sent });
    const cardT = await waitFor(async () => (await browser.targets())
      .find((t) => (t.type === 'page' || t.type === 'iframe') && t.url.includes('/src/sidepanel/sidepanel.html')),
    { timeout: 15000, interval: 300 });
    if (!cardT) throw new Error('聊天卡 iframe 没开出来');
    cardSess = await connect(cardT.webSocketDebuggerUrl);
    await cardSess.send('Runtime.enable');
    watch(cardSess, '聊天卡');
    const C = ui(cardSess);
    await waitFor(() => C.E(`!!document.getElementById('om-engine')`), { timeout: 10000, interval: 300 });

    // (a) 修复回归：卡宿主里 navigate 真跳被拒（panelBoundClick），宿主页不动、卡活着
    await C.newConv('bypassPermissions');
    let n = await C.start('【CN】点击页面上的「下一页」链接，跳到第二页。');
    const end = await C.done(n);
    check('S3 修复：卡宿主里 click on_same_tab:navigate 被拒绝（panelBoundClick 逐字）',
      lastToolOut === NAV_MESSAGES.panelBoundClick, { lastToolOut: String(lastToolOut).slice(0, 300) });
    const stillCard = !!await C.E(`!!document.getElementById('om-input')`);
    const stillHere = (await tab.evaluate(`location.pathname`)) === '/cardpage';
    check('S3 修复：拒绝话术进回答；宿主页没跳走、卡还活着', end.ok
      && end.text.includes('面板依附于本页面') && stillHere && stillCard,
      { text: end.text.slice(0, 200), stillHere, stillCard });

    // (b) JS 跳转拦不住 → 拒绝保底：pagehide 落「任务已中断」并按已停止落盘
    await C.newConv('bypassPermissions');
    n = await C.start('【SL】等页面上出现「永不出现的结果」再汇报。');
    const gotStreaming = await waitFor(() => C.E(`document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 10000, interval: 200 });
    if (!gotStreaming) throw new Error('等不到 om-streaming（发消息没把流式轮带起来，后面全是无效测量）');
    await sleep(1500); // wait_for 已注入在跑，流式轮确认展开
    // 诊断探针：卡 iframe 的 pagehide / visibilitychange 是否真的触发（写 storage.session 留痕）
    await cardSess.evaluate(`(() => {
      window.addEventListener('pagehide', () => { try { chrome.storage.session.set({ omProbePagehide: Date.now() }); } catch (e) {} });
      window.addEventListener('visibilitychange', () => { try { chrome.storage.session.set({ omProbeVis: document.visibilityState + ':' + Date.now() }); } catch (e) {} });
      return 1;
    })()`);
    await tab.evaluate(`location.assign(${JSON.stringify(`${PUB}/cardpage2`)})`);
    await waitFor(() => tab.evaluate(`location.pathname === '/cardpage2' && document.readyState === 'complete'`), { timeout: 12000, interval: 200 });
    try { cardSess.close(); } catch { /* 卡随宿主页销毁，连接可能已断 */ }
    cardSess = null;
    await sleep(2000); // pagehide 的落盘 IPC 赶在销毁完成前发出（fire-and-forget，留宽限）
    const sw2 = await swSess();
    const convs = await sw2.evaluate(readConvsExpr());
    const probe = await sw2.evaluate(`chrome.storage.session.get(['omProbePagehide', 'omProbeVis']).then((v) => JSON.stringify(v))`);
    console.log('  §3b 探针（pagehide / visibilitychange 触发留痕）：' + probe);
    sw2.close();
    // 全量打印（不进 check 的 400 字符截断）：每个会话的绑定与每条消息的 stopped / 正文开头
    console.log('  §3b 存储全貌：' + JSON.stringify((convs || []).map((c) => ({
      id: c.id, pageKey: c.pageKey || '', items: (c.items || []).map((it) => ({
        role: it.role, stopped: !!it.stopped, head: String(it.content || '').slice(0, 60),
      })),
    }))));
    const hit = (convs || []).find((c) => (c.items || []).some((it) => it.role !== 'user'
      && it.stopped === true && String(it.content || '').includes('宿主页面跳转，本轮任务已中断')));
    check('S3 保底：宿主页跳转摧毁卡后，会话里留有「任务已中断」且按已停止落盘', !!hit, {
      count: (convs || []).length,
      convs: (convs || []).map((c) => ({ id: c.id, pageKey: c.pageKey || '', last: String((c.items || []).at(-1)?.content || '').slice(0, 140) })),
    });
  });

  if (exceptions.length) console.log('\n控制台未捕获异常（信息记录）：\n' + exceptions.map((s) => '  ' + s.split('\n')[0]).join('\n'));
} catch (e) {
  check('车道执行异常', false, (e && e.stack) || String(e));
} finally {
  for (const U of uis) await U.bail();
  if (browser) {
    for (const t of extraTabs) await fetch(`${browser.base}/json/close/${tid(t)}`).catch(() => {});
    try { cardSess?.close(); } catch { /* 已断 */ }
    try { chat?.close(); } catch { /* 已关 */ }
    try { await browser.close(); } catch { /* 已退 */ }
  }
  mock.close();
  server.close();
}
function tid(t) { return t.targetId || t.id; }
process.exitCode = summary();
