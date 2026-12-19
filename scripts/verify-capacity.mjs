// e2e：容量提示 + 写满处理（第十九轮，TRD §4.6 / GB-1 写满时不丢内容）。
// 独立临时 profile，bridge 地址写在没人听的端口（ws://127.0.0.1:39299，不碰真实 bridge）。
// 主线（编号照开工规格）：
//   ① 页面 eval 分块写垃圾键把 chrome.storage.local 真写满 → 新对话发送（mock LLM 慢流）：
//      未保存横幅出现且文案逐字、两个按钮逐字；提问与流式回答全程留在页面、流式走完不中断
//   ② 80% 提示：写满前先垫到 ≥80%——输入框上方出现含「存储」与百分比的提示条；
//      × 只关本次页面会话；写满后即使关过也强制显示（换写满文案）
//   ③ 「导出这个对话」弹出既有导出弹层；「去设置清理」打开设置页：
//      进度条出现且 ≥80% 转警示橙、百分比文案成形、清理列表列出会话（标题对得上）
//   ④ 自动重试：删掉垃圾键 → onChanged 防抖重放保存路径 → 横幅消失、toast「已保存」、
//      chrome.storage.local 里真的有完整问答记录
//   ⑤ 全程无未捕获异常
// 用法：node scripts/verify-capacity.mjs
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, createChecker, launch, seedStorage, sleep, waitFor } from './lib/cdp.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';

const { check, summary } = createChecker();
const SHOTS = process.env.VELA_CAP_SHOTS || join(tmpdir(), 'vela-capacity-shots');
mkdirSync(SHOTS, { recursive: true });
const CHAT = () => `chrome-extension://${browser.extId}/src/chatpage/chat.html`;

// ---------- TRD 固定原文（storage/capacity.js 给的；写死，改了测试就红） ----------
const BANNER_TEXT = '未保存：存储已满，先导出或删除旧会话';
const EXPORT_LABEL = '导出这个对话';
const SETTINGS_LABEL = '去设置清理';
const SAVED_TOAST = '已保存';
const FULL_HINT = '存储已写满：有内容还没存上，导出或删除旧会话后会自动重试';
const CONV_TITLE = '容量测试会话';

// ---------- mock LLM：#容量慢答 走慢流（约 7 秒，留出「横幅出现但流式继续」的窗口），其余快答 ----------
const mock = await startMockLlm({
  respond: (req) => {
    const lastUser = req.messages.map((m) => m.role).lastIndexOf('user');
    const user = req.messages[lastUser]?.text || '';
    if (/^#容量慢答$/.test(user)) return { text: '写满也不丢。'.repeat(120), chunkDelayMs: 60 }; // 7 帧字 × 120 ≈ 7s
    return { text: 'mock 默认回答' };
  },
});

// ---------- 浏览器：独立 profile，固定调试端口 9473 ----------
const PROFILE = mkdtempSync(join(tmpdir(), 'vela-capacity-'));
const ARGS = ['--no-proxy-server', '--disable-backgrounding-occluded-windows', '--disable-features=CalculateNativeWinOcclusion'];
let browser = await launch({ port: 9473, url: 'about:blank', profileDir: PROFILE, args: ARGS });
const WATCHDOG_MS = Number(process.env.VELA_CAP_WATCHDOG_MS || 10 * 60 * 1000);
const watchdog = setTimeout(() => {
  console.error(`\n看门狗：${Math.round(WATCHDOG_MS / 60000)} 分钟没跑完，强制收场（多半是某个 CDP 调用挂死在半路）`);
  try { browser?.close(); } catch { /* 已关 */ }
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref?.();

// ---------- 页面内快照：未保存横幅 / 容量提示 / 消息区 ----------
const CAP = `(() => {
  const g = (id) => document.getElementById(id);
  const banner = g('om-unsaved-banner');
  const hint = g('om-cap-hint');
  return JSON.stringify({
    banner: !!banner && !banner.hidden,
    bannerText: banner ? (banner.querySelector('.om-unsaved-text') || {}).textContent || '' : '',
    exportLabel: g('om-unsaved-export') ? g('om-unsaved-export').textContent : '',
    settingsLabel: g('om-unsaved-settings') ? g('om-unsaved-settings').textContent : '',
    hint: !!hint && !hint.hidden,
    hintText: hint ? (hint.querySelector('.om-cap-hint-text') || {}).textContent || '' : '',
    answers: document.querySelectorAll('.om-msg-answer').length,
    questions: document.querySelectorAll('.om-msg-question').length,
    streaming: g('om-send') ? g('om-send').classList.contains('om-streaming') : false,
    questionText: (() => { const q = [...document.querySelectorAll('.om-msg-question')].at(-1); return q ? q.querySelector('.om-body')?.innerText || q.innerText : ''; })(),
    answerText: (() => { const a = [...document.querySelectorAll('.om-msg-answer')].at(-1); return a ? a.querySelector('.om-body')?.innerText || '' : ''; })(),
  });
})()`;

// 页面 eval：分块写垃圾键写满 chrome.storage.local（900KB → 填缝 → 1 字节塞到塞不动 →
// 512B 探针确认真的满：连半 KB 都写不进，会话记录（≥几百字节）必失败）
const FILL_FULL = `(async () => {
  const out = { written: 0, full: false };
  const trySet = async (k, v) => { try { await chrome.storage.local.set({ [k]: v }); return true; } catch { return false; } };
  for (const size of [900000, 9000, 900]) {
    for (let i = 0; ; i++) { if (!(await trySet('junk' + size + ':' + i, 'y'.repeat(size)))) break; out.written++; }
  }
  for (let i = 0; ; i++) { if (!(await trySet('junkTiny:' + i, 'y'))) break; out.written++; }
  try { await chrome.storage.local.set({ junkprobe: 'z'.repeat(512) }); }
  catch { out.full = true; }
  return JSON.stringify(out);
})()`;

const usageJson = `chrome.storage.local.getBytesInUse(null).then((n) => JSON.stringify({ used: n, quota: chrome.storage.local.QUOTA_BYTES }))`;

const section = async (num, name, fn) => {
  console.log(`\n== ${num}. ${name}`);
  try { await fn(); } catch (e) {
    check(`${num}. ${name}：执行异常`, false, (e && e.stack) || String(e));
  }
};

function ui(s) {
  const E = (expr) => s.evaluate(expr);
  const U = {
    E,
    cap: async () => JSON.parse(await E(CAP)),
    idle: () => E(`!document.getElementById('om-send').classList.contains('om-streaming')`),
    activeConvId: () => E(`document.querySelector('.om-conv-item.om-active')?.dataset.convId || ''`),
    newConv: async () => {
      await E(`document.getElementById('om-new').click()`);
      await waitFor(() => E(`document.querySelectorAll('#om-messages .om-msg').length === 0`), { timeout: 8000 });
      await sleep(200);
      return U.activeConvId();
    },
    setSelect: async (id, value) => {
      if ((await E(`document.getElementById('${id}').value`)) !== value) {
        await E(`(() => { const s = document.getElementById('${id}'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
        await sleep(400);
      }
      return E(`document.getElementById('${id}').value`);
    },
    rename: async (title) => {
      await E(`(() => { const t = document.querySelector('.om-conv-item.om-active .om-conv-edit'); t.click(); return 1; })()`);
      await waitFor(() => E(`!!document.querySelector('.om-conv-item.om-active .om-conv-title-input')`), { timeout: 5000 });
      await E(`(() => { const i = document.querySelector('.om-conv-item.om-active .om-conv-title-input'); i.value = ${JSON.stringify(title)}; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return 1; })()`);
      await waitFor(() => E(`document.querySelector('.om-conv-item.om-active .om-conv-title')?.textContent === ${JSON.stringify(title)}`), { timeout: 5000 });
    },
    // 非阻塞发送（慢流）：写入并点发送，等 om-streaming 出现即返回
    start: async (text) => {
      await E(`(() => { const i = document.getElementById('om-input'); i.value = ${JSON.stringify(text)}; document.getElementById('om-send').click(); return true; })()`);
      await waitFor(() => E(`document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 10000, interval: 150 });
    },
    done: async (timeout = 45000) => {
      const ok = await waitFor(async () => (await U.idle()) && (await E(`document.querySelectorAll('.om-msg-answer').length`)) >= 1, { timeout, interval: 300 });
      await sleep(500);
      return !!ok;
    },
    toastNow: () => E(`(() => { const t = document.getElementById('om-toast'); return t ? t.textContent : ''; })()`),
    waitToast: async (text) => {
      const r = await waitFor(async () => ((await U.toastNow()) === text ? text : null), { timeout: 3000, interval: 100 });
      if (!r) throw new Error(`等不到提示「${text}」；现在的提示条：「${await U.toastNow()}」`);
      return r;
    },
    bail: async () => {
      try {
        if (!(await U.idle())) { await E(`document.getElementById('om-send').click()`); await waitFor(() => U.idle(), { timeout: 8000 }); }
      } catch { /* 界面已经不在了 */ }
    },
  };
  return U;
}

const shot = async (s, name) => {
  await s.send('Page.bringToFront').catch(() => {});
  await sleep(150);
  const r = await s.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(SHOTS, name), Buffer.from(r.data, 'base64'));
  console.log(`SHOT ${name}`);
};

let chat;
let C;
const exceptions = [];
try {
  // ---------- 种子（开任何扩展页面之前）：供应商配 mock、bridge 指死端口 ----------
  const sw0 = await browser.sw();
  await seedStorage(sw0, {
    llmSettings: {
      providers: [{ id: 'p-a', name: '供应商A', kind: 'openai', baseUrl: mock.url('a') + '/v1', apiKey: 'ka', models: ['cap-mock'] }],
      activeProviderId: 'p-a',
      chat: { defaultEngine: 'llm', toolMaxSteps: 12 },
      agentBridge: { url: 'ws://127.0.0.1:39299', token: '', defaultAgentId: 'claude-code', baseDir: '~/.vela-bridge/workspaces', permissionMode: 'default', model: '' },
    },
    conversations: [],
  });
  sw0.close();

  chat = await browser.openTab(CHAT(), { wait: 1800 });
  C = ui(chat);
  chat.on((m) => { if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || 'unknown'); });
  await waitFor(() => C.E(`!!document.getElementById('om-engine')`));
  await C.newConv();
  await C.setSelect('om-engine', 'llm'); // 保险：不依赖 defaultEngine 种子
  const convId = await C.activeConvId();
  check('新对话已建（写满前建好：空会话已落盘）', /^conv:/.test(convId), convId);
  await C.rename(CONV_TITLE);

  // ---------- 1. 80% 提示：垫到 ≥80% 但未满 ----------
  await section('1', '80% 提示：垫 10 块 900KB（≈86%）→ 输入框上方出现含「存储」与百分比的提示；× 只关本次页面会话', async () => {
    const fill10 = await C.E(`(async () => { const chunk = 'x'.repeat(900000); let n = 0; for (let i = 0; i < 10; i++) { try { await chrome.storage.local.set({ ['junk:' + i]: chunk }); n++; } catch { break; } } return n; })()`);
    const usage = JSON.parse(await C.E(usageJson));
    const ratio = usage.used / usage.quota;
    check('垫 10 块后用量 ≥80% 且未写满（80% 提示的前置态）', ratio >= 0.8 && ratio < 0.995, { ...usage, ratio: ratio.toFixed(3), fill10 });
    const hintShown = await waitFor(async () => ((await C.cap()).hint ? (await C.cap()) : null), { timeout: 5000, interval: 150 });
    check('容量提示条出现（用量刷新驱动）', !!hintShown, await C.cap());
    check('提示文案含「存储」与百分比数字（如「存储已用 86%，快满了…」）',
      /存储已用 \d+%，/.test(hintShown?.hintText || '') && !hintShown.hintText.includes('已写满'), hintShown?.hintText);
    await shot(chat, 'capacity-hint-80.png');
    // × 关闭：只关本次页面会话（内存标记，不落盘）
    await C.E(`document.querySelector('#om-cap-hint .om-cap-hint-close').click()`);
    await sleep(300);
    check('× 后提示条收起', (await C.cap()).hint === false, await C.cap());
  });

  // ---------- 2. 写满 + 发送：横幅逐字 + 流式不中断 ----------
  let savedAnswer = '';
  await section('2', '写满 → 发送：未保存横幅逐字出现、两按钮逐字；提问与流式回答留在页面、慢流走完', async () => {
    const fill = JSON.parse(await C.E(FILL_FULL));
    check('垃圾键把 chrome.storage.local 真写满（探针写入失败）', fill.full === true, fill);
    // 发送（慢流 ≈7 秒）：首轮 persist 落在写满的存储上 → 标记 + 横幅；流式本身照常走
    await C.start('#容量慢答');
    const st = await waitFor(async () => ((await C.cap()).banner ? (await C.cap()) : null), { timeout: 8000, interval: 150 });
    check('未保存横幅在流式期间出现（首轮写失败即标记，不等收尾）', !!st, st || (await C.cap()));
    check('横幅文案逐字（TRD 固定原文）', st?.bannerText === BANNER_TEXT, st?.bannerText);
    check('按钮文案逐字：「导出这个对话」+「去设置清理」', st?.exportLabel === EXPORT_LABEL && st?.settingsLabel === SETTINGS_LABEL,
      { export: st?.exportLabel, settings: st?.settingsLabel });
    check('写满后容量提示强制显示并换成写满文案（80% 时被 × 关过也照显）',
      st?.hint === true && st?.hintText === FULL_HINT, st?.hintText);
    await shot(chat, 'capacity-banner.png');
    // 流式中途：提问与回答增量都在页面上
    const mid = await C.cap();
    check('提问留在页面上', mid.questions >= 1 && mid.questionText.includes('#容量慢答'), mid.questionText.slice(0, 60));
    check('慢流进行中（om-streaming 挂着）且已有回答增量', mid.streaming === true && mid.answerText.length > 0,
      { streaming: mid.streaming, len: mid.answerText.length });
    // 慢流走完：没有因写满而中断（720 字 = 「写满也不丢。」×120 全文）
    const done = await C.done(30000);
    const end = await C.cap();
    savedAnswer = end.answerText;
    const SLOW = '写满也不丢。'.repeat(120);
    check('流式走完不中断（回答含全部慢流文本）', done && end.streaming === false
      && savedAnswer.length === SLOW.length && savedAnswer.startsWith('写满也不丢。') && savedAnswer.endsWith('写满也不丢。'),
      { done, len: savedAnswer.length, expect: SLOW.length, tail: savedAnswer.slice(-40) });
    check('收尾后横幅仍在（没存上就一直在）', end.banner === true, { banner: end.banner });
  });

  // ---------- 3. 导出弹层 + 去设置清理 ----------
  let opts = null; // 设置页 CDP 会话
  await section('3', '「导出这个对话」弹既有导出弹层；「去设置清理」开设置页：进度条警示橙 + 清理列表', async () => {
    await C.E(`document.getElementById('om-unsaved-export').click()`);
    await waitFor(() => C.E(`(() => { const p = document.querySelector('.om-export-pop'); return p && !p.hidden; })()`), { timeout: 5000 });
    check('导出弹层出现（与顶栏导出同一弹层）', true);
    await shot(chat, 'capacity-export-pop.png');
    await C.E(`document.body.dispatchEvent(new MouseEvent('click', { bubbles: true }))`); // 点外收起
    await waitFor(() => C.E(`(() => { const p = document.querySelector('.om-export-pop'); return !p || p.hidden; })()`), { timeout: 5000 });
    // 去设置清理：openOptionsPage 开新标签
    await C.E(`document.getElementById('om-unsaved-settings').click()`);
    const optTarget = await waitFor(async () => (await browser.targets()).find((t) => t.type === 'page' && t.url.includes('options.html')) || null, { timeout: 10000, interval: 200 });
    check('设置页打开（openOptionsPage 的新标签）', !!optTarget, (await browser.targets()).map((t) => t.url).join('\n'));
    opts = await connect(optTarget.webSocketDebuggerUrl);
    await opts.send('Runtime.enable');
    await opts.send('Page.enable');
    await opts.send('Page.bringToFront').catch(() => {});
    await waitFor(() => opts.evaluate(`!!document.getElementById('om-cap-fill')`), { timeout: 8000 });
    await sleep(600); // 等首帧用量读取落位
    const bar = JSON.parse(await opts.evaluate(`(() => {
      const fill = document.getElementById('om-cap-fill');
      const text = document.getElementById('om-cap-text');
      const rows = [...document.querySelectorAll('#om-cap-list .om-cap-item')];
      return JSON.stringify({
        cls: fill ? fill.className : '',
        width: fill ? parseFloat(fill.style.width) : -1,
        text: text ? text.textContent : '',
        rows: rows.map((r) => (r.querySelector('.om-cap-item-title') || {}).textContent || ''),
      });
    })()`));
    check('设置页进度条在且 ≥80% 转警示橙（om-cap-warn）', bar.cls.includes('om-cap-warn'), bar);
    check('进度条宽度 ≥80%', bar.width >= 80, bar);
    check('百分比文案成形（已用 / 配额 / 百分比）', /已用 .+ \/ .+（\d+%）/.test(bar.text), bar.text);
    check('清理列表列出会话，标题对得上（按记录字节降序的会话记录）', bar.rows.some((t) => t === CONV_TITLE), bar.rows);
    await shot(opts, 'capacity-options.png');
    try { opts.close(); } catch { /* 已关 */ }
    opts = null;
    await browser.activate((await browser.targets()).find((t) => t.url.includes('chat.html'))?.id).catch(() => {});
    await sleep(300);
  });

  // ---------- 4. 清出空间 → 自动重试 → 横幅消失 + 「已保存」+ 记录真落盘 ----------
  await section('4', '删垃圾键 → onChanged 防抖重试：横幅消失、toast「已保存」、问答记录完整落盘', async () => {
    await C.E(`(async () => {
      const all = await chrome.storage.local.get(null);
      const junk = Object.keys(all).filter((k) => k.startsWith('junk'));
      await chrome.storage.local.remove(junk);
      return junk.length;
    })()`);
    // onChanged → 200ms 防抖 → saveConversations(conversations) 重放 → 差量补写成功 → 清标记
    const freed = await waitFor(async () => {
      const st = await C.cap();
      return !st.banner ? st : null;
    }, { timeout: 15000, interval: 150 });
    check('横幅消失（重试成功自动清标记）', !!freed, freed || (await C.cap()));
    await C.waitToast(SAVED_TOAST);
    // 记录真落盘：chrome.storage.local 里这条会话带完整问答
    const rec = JSON.parse(await C.E(`chrome.storage.local.get(${JSON.stringify(convId)}).then((o) => JSON.stringify(o[${JSON.stringify(convId)}] || null))`));
    const q = (rec?.items || []).find((i) => i.type === 'question');
    const a = (rec?.items || []).find((i) => i.type === 'answer');
    check('记录真落盘：提问与完整回答都在 chrome.storage.local 的会话记录里',
      !!rec && q?.content?.includes('#容量慢答') && a?.content?.includes('写满也不丢。') && (a?.content || '').length === savedAnswer.length,
      { title: rec?.title, items: rec?.items?.length, qLen: q?.content?.length, aLen: a?.content?.length });
    check('容量提示退回常态（用量降下来后隐藏）', (await C.cap()).hint === false, await C.cap());
    await shot(chat, 'capacity-recovered.png');
  });

  // ---------- 5. 无未捕获异常 ----------
  check('全程无未捕获异常（写满时每次失败的写都被包装接住，不冒泡成页面异常）', exceptions.length === 0, exceptions);
} catch (e) {
  check('执行异常', false, e.stack || e.message);
} finally {
  try { if (C) await C.bail(); } catch { /* 已不在 */ }
  try { chat?.close(); } catch { /* 已关 */ }
  try { browser?.close(); } catch { /* 已关 */ }
  await Promise.race([mock.close().catch(() => {}), sleep(3000)]);
  await sleep(400);
  for (let i = 0; i < 8; i++) {
    try { rmSync(PROFILE, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 }); break; }
    catch { if (i === 7) console.log(`注意：测试 profile 目录没能删掉（留给了系统清理）：${PROFILE}`); else await sleep(600); }
  }
}
console.log(`截图目录：${SHOTS}`);
process.exit(summary());
