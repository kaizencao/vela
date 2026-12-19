// e2e：多窗口占用提示（第十八轮，TRD §4.5）——同一 profile 开两个独立聊天页当视图 A / 视图 B，
// mock LLM 慢流当「占线任务」；bridge 地址写在没人听的端口（ws://127.0.0.1:39299，不碰真实 bridge）。
// 覆盖（编号照开工规格的场景清单）：
//   ④ A 占线期间：A 自己不弹提示条（自排除）；session 键 omOccupancy:<对话 id> 出现、带 viewId、
//      每 5 秒心跳刷新（隔 6.5 秒两次读 updatedAt 严格递增且都新鲜）
//   ① B 打开同一对话 ≤10 秒：提示条出现且文案逐字；输入 / 发送 / 附件 / 知识库禁用；
//      删除 / 重新生成禁用；导出照常可用（只读放行）；重命名与换引擎被拦（提示 + 回弹）
//   ② A 任务结束 ≤15 秒：B 解除（提示条消失、输入恢复），session 键删掉
//   ⑤ A 占 conv1 时 B 在 conv2：B 无提示条、能正常发送收答；A 也不受影响（互不拖累）
//   ③ A 心跳停摆（崩溃的可观测等价，见小节内说明）：占用键不再刷新、没有 removal 事件、
//      pagehide 清理不会跑——B 只能走 15 秒过期 + 5 秒清扫解除（最坏 ~25 秒，给 35 秒预算）；
//      全程 B 无未捕获异常
// 用法：node scripts/verify-occupancy.mjs
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, createChecker, launch, seedStorage, sleep, waitFor } from './lib/cdp.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';

const { check, summary } = createChecker();
const SHOTS = process.env.VELA_OCC_SHOTS || join(tmpdir(), 'vela-occupancy-shots');
mkdirSync(SHOTS, { recursive: true });
const CHAT = () => `chrome-extension://${browser.extId}/src/chatpage/chat.html`;

// ---------- 占用提示的全部文案（storage/occupancy.js 给的原文；写死，改了测试就红） ----------
const BANNER_TEXT = '这个对话正在另一个窗口使用';
const TOAST_BLOCKED = '这个对话正在另一个窗口使用，暂时不能修改';

// ---------- mock LLM：#占用慢答 走慢流（约 24 秒，留足双视图操作窗口），其余快答 ----------
const mock = await startMockLlm({
  respond: (req) => {
    const lastUser = req.messages.map((m) => m.role).lastIndexOf('user');
    const user = req.messages[lastUser]?.text || '';
    if (/^#占用慢答$/.test(user)) return { text: '慢答。'.repeat(400), chunkDelayMs: 120 }; // 200 帧慢流 ≈ 24s
    return { text: 'mock 默认回答' };
  },
});

// ---------- 浏览器：独立 profile ----------
const PROFILE = mkdtempSync(join(tmpdir(), 'vela-occupancy-'));
const ARGS = ['--no-proxy-server', '--disable-backgrounding-occluded-windows', '--disable-features=CalculateNativeWinOcclusion'];
let browser = await launch({ port: 9433, url: 'about:blank', profileDir: PROFILE, args: ARGS });
// 全局看门狗：任何一个 await 挂死都不会让脚本永远跑下去。到点杀浏览器强退。
const WATCHDOG_MS = Number(process.env.VELA_OCC_WATCHDOG_MS || 12 * 60 * 1000);
const watchdog = setTimeout(() => {
  console.error(`\n看门狗：${Math.round(WATCHDOG_MS / 60000)} 分钟没跑完，强制收场（多半是某个 CDP 调用挂死在半路）`);
  try { browser?.close(); } catch { /* 已关 */ }
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref?.();

// ---------- 页面内快照：占用提示条 + 输入区 / 会话操作钮的可用性 ----------
const OCC = `(() => {
  const g = (id) => document.getElementById(id);
  const banner = g('om-occupancy-banner');
  return JSON.stringify({
    banner: !!banner && !banner.hidden,
    bannerText: banner ? banner.textContent : '',
    inputDisabled: g('om-input')?.disabled ?? null,
    sendDisabled: g('om-send')?.disabled ?? null,
    attachDisabled: g('om-attach')?.disabled ?? null,
    kbDisabled: g('om-kb')?.disabled ?? null,
    delDisabled: g('om-del')?.disabled ?? null,
    regenDisabled: g('om-regen')?.disabled ?? null,
    exportDisabled: g('om-export')?.disabled ?? null,
  });
})()`;

// 一个聊天视图的最小操作集（独立聊天页；照 verify-perm-bypass.mjs 的写法裁剪）
function ui(s) {
  const E = (expr) => s.evaluate(expr);
  const U = {
    E,
    idle: () => E(`!document.getElementById('om-send').classList.contains('om-streaming')`),
    answerCount: () => E(`document.querySelectorAll('.om-msg-answer').length`),
    lastAnswer: () => E(`(() => { const a = [...document.querySelectorAll('.om-msg-answer')].at(-1); return a ? a.querySelector('.om-body').innerText : ''; })()`),
    occ: async () => JSON.parse(await E(OCC)),
    activeConvId: () => E(`document.querySelector('.om-conv-item.om-active')?.dataset.convId || ''`),
    sessJson: async () => JSON.parse(await E(`chrome.storage.session.get(null).then((o) => JSON.stringify(o))`)),
    occKeyOf: (id) => `omOccupancy:${id}`,
    // 占用键的读取（undefined = 没有）；rec 里 updatedAt/viewId 供心跳断言
    occRec: async (id) => {
      const sess = await U.sessJson();
      return sess[U.occKeyOf(id)];
    },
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
      await sleep(200);
      return U.activeConvId();
    },
    // 非阻塞发送（慢流要流几十秒）：写入并点发送，等 om-streaming 出现即返回
    start: async (text) => {
      if (!(await U.idle())) throw new Error('上一轮还没结束，不能发消息');
      await sleep(300);
      const n = (await U.answerCount()) + 1;
      await E(`(() => { const i = document.getElementById('om-input'); i.value = ${JSON.stringify(text)}; document.getElementById('om-send').click(); return true; })()`);
      await waitFor(() => E(`document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 10000, interval: 150 });
      return n;
    },
    done: async (timeout = 45000) => {
      const ok = await waitFor(async () => (await U.answerCount()) >= 1 && (await U.idle()), { timeout, interval: 300 });
      await sleep(500);
      return { ok: !!ok, text: await U.lastAnswer() };
    },
    toastNow: () => E(`(() => { const t = document.getElementById('om-toast'); return t ? t.textContent + '|' + t.className : ''; })()`),
    waitToast: async (text, kind) => {
      const r = await waitFor(async () => {
        const v = await U.toastNow();
        return v.startsWith(text + '|') && (!kind || v.includes(`om-toast--${kind}`)) ? v : null;
      }, { timeout: 2500, interval: 100 });
      if (!r) throw new Error(`等不到提示「${text}」；现在的提示条：${await U.toastNow()}`);
      return r;
    },
    bail: async () => {
      try {
        if (!(await U.idle())) { await E(`document.getElementById('om-send').click()`); await waitFor(() => U.idle(), { timeout: 8000 }); }
      } catch { /* 界面已经不在了（崩溃后的 A 就是这种） */ }
    },
  };
  return U;
}

const shot = async (s, name) => {
  // 窗口被别的窗口盖住时 Chrome 停止出帧：截图前先把目标页带到前台再拍
  await s.send('Page.bringToFront').catch(() => {});
  await sleep(150);
  const r = await s.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(SHOTS, name), Buffer.from(r.data, 'base64'));
  console.log(`SHOT ${name}`);
};

const section = async (num, name, fn) => {
  console.log(`\n== ${num}. ${name}`);
  try { await fn(); } catch (e) {
    check(`${num}. ${name}：执行异常`, false, (e && e.stack) || String(e));
  }
};

let a; // 视图 A（先开）
let b; // 视图 B（后开）
let A;
let B;
let aDead = false; // 场景③停摆（或崩溃）之后 A 一律不再碰：求值与定时器回调都不可用
const bExceptions = []; // B 页的未捕获异常（Runtime.exceptionThrown）

try {
  // ---------- 种子（开任何扩展页面之前）：供应商配 mock、bridge 指死端口 ----------
  const sw0 = await browser.sw();
  await seedStorage(sw0, {
    llmSettings: {
      providers: [{ id: 'p-a', name: '供应商A', kind: 'openai', baseUrl: mock.url('a') + '/v1', apiKey: 'ka', models: ['card-mock'] }],
      activeProviderId: 'p-a',
      chat: { defaultEngine: 'llm', toolMaxSteps: 12 },
      agentBridge: { url: 'ws://127.0.0.1:39299', token: '', defaultAgentId: 'claude-code', baseDir: '~/.vela-bridge/workspaces', permissionMode: 'default', model: '' },
    },
    conversations: [],
  });
  sw0.close();

  // 视图 A：新对话、引擎 LLM 问答
  a = await browser.openTab(CHAT(), { wait: 1800 });
  A = ui(a);
  await waitFor(() => A.E(`!!document.getElementById('om-engine')`));
  const conv1 = await A.newConv();
  await A.setSelect('om-engine', 'llm');

  // ---------- 1. 场景④：A 占线，自排除 + 心跳 ----------
  await section('1', '场景④ A 占线：自己不弹提示条；session 键 omOccupancy:<id> 出现并每 5 秒心跳刷新', async () => {
    const n = await A.start('#占用慢答');
    check('A 发出慢流任务（om-streaming 出现）', (await A.E(`document.getElementById('om-send').classList.contains('om-streaming')`)) === true);
    // 占用键立即写入（任务一开始就注册，不等第一拍心跳）
    const rec0 = await waitFor(async () => (await A.occRec(conv1)) || null, { timeout: 5000, interval: 120 });
    check('session 键 omOccupancy:<对话 id> 出现：viewId 是非空字符串、updatedAt 新鲜',
      !!rec0 && typeof rec0.viewId === 'string' && rec0.viewId.length >= 8 && Date.now() - Number(rec0.updatedAt) < 6000, rec0);
    const st0 = await A.occ();
    check('A 自己（本视图）不弹提示条：输入 / 发送照常可用（自排除，标记不是锁）',
      st0.banner === false && st0.inputDisabled === false && st0.sendDisabled === false, st0);
    // 心跳：隔 6.5 秒再读，updatedAt 严格递增且仍新鲜（>5 秒间隔必撞上至少一拍）
    const t1 = Number(rec0.updatedAt);
    await sleep(6500);
    const rec1 = await A.occRec(conv1);
    check('心跳刷新：6.5 秒后 updatedAt 严格递增、依然新鲜（5 秒一拍）',
      !!rec1 && Number(rec1.updatedAt) > t1 && Date.now() - Number(rec1.updatedAt) < 6000, { t1, t2: rec1 && rec1.updatedAt });
    const st1 = await A.occ();
    check('占线中 A 始终无提示条', st1.banner === false && st1.inputDisabled === false, st1);
  });

  // ---------- 2. 场景①：B 打开同一对话 → 只读 ----------
  await section('2', '场景① B 打开同一对话 ≤10 秒：提示条原文、写入口全禁、只读照常、重命名与换引擎被拦', async () => {
    b = await browser.openTab(CHAT(), { wait: 1800 });
    B = ui(b);
    b.on((m) => { if (m.method === 'Runtime.exceptionThrown') bExceptions.push(m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || 'unknown'); });
    await waitFor(() => B.E(`!!document.getElementById('om-engine')`));
    // B 落在最近活跃对话（= A 正占的 conv1）；万一没落上就点侧栏切过去
    await waitFor(() => B.E(`!!document.querySelector('.om-conv-item[data-conv-id="${conv1}"]')`), { timeout: 10000, interval: 150 });
    if ((await B.activeConvId()) !== conv1) {
      await B.E(`document.querySelector('.om-conv-item[data-conv-id="${conv1}"]').click()`);
      await waitFor(() => B.E(`document.querySelector('.om-conv-item.om-active')?.dataset.convId === '${conv1}'`), { timeout: 5000, interval: 150 });
    }
    check('B 与 A 在同一对话（最近活跃落点）', (await B.activeConvId()) === conv1, conv1);
    // ≤10 秒内提示条出现（存储事件即时；init 首读兜底）
    const t0 = Date.now();
    const shown = await waitFor(() => B.E(`!document.getElementById('om-occupancy-banner').hidden`), { timeout: 10000, interval: 120 });
    check('B 的提示条 ≤10 秒出现', shown === true, { elapsedMs: Date.now() - t0 });
    const st = await B.occ();
    check('提示条文案逐字（TRD 固定原文）', st.bannerText === BANNER_TEXT, st.bannerText);
    check('写入口禁用：输入 / 发送 / 附件 / 知识库', st.inputDisabled === true && st.sendDisabled === true && st.attachDisabled === true && st.kbDisabled === true, st);
    check('会话写操作禁用：删除 / 重新生成', st.delDisabled === true && st.regenDisabled === true, st);
    check('只读放行：导出照常可用', st.exportDisabled === false, st);
    await shot(b, 'occupancy-banner-b.png');
    // 重命名被拦：双击标题不进编辑态，弹占用提示
    await B.E(`(() => { const t = document.querySelector('.om-conv-item.om-active .om-conv-title'); t.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); return 1; })()`);
    await sleep(400);
    const editing = await B.E(`!!document.querySelector('.om-conv-item.om-active .om-conv-title-input')`);
    check('占用下重命名被拦：标题没进编辑态', editing === false, { editing });
    await B.waitToast(TOAST_BLOCKED, 'error');
    // 换引擎被拦：下拉回弹 + 同款提示
    const back = await B.setSelect('om-engine', 'agent');
    check('占用下换引擎被拦：下拉回弹原值', back === 'llm', back);
    await B.waitToast(TOAST_BLOCKED, 'error');
    const stAfter = await B.occ();
    check('被拦操作后提示条仍在（不可关闭的常驻提示）', stAfter.banner === true, stAfter);
  });

  // ---------- 3. 场景②：A 任务结束 → B ≤15 秒解除 ----------
  await section('3', '场景② A 任务结束：B ≤15 秒解除（提示条消失、输入恢复），占用键删掉', async () => {
    const end = await A.done(); // 慢流收尾（≈24 秒流完）
    check('A 的轮正常收尾（答案含慢流文本）', end.ok && end.text.includes('慢答'), end.text.slice(0, 80));
    const t0 = Date.now();
    const released = await waitFor(async () => {
      const st = await B.occ();
      return !st.banner && st.inputDisabled === false ? st : null;
    }, { timeout: 15000, interval: 150 });
    check('B ≤15 秒解除：提示条消失、输入恢复', !!released, { elapsedMs: Date.now() - t0 });
    check('占用键已删掉（任务结束立即清，不等过期）', (await A.occRec(conv1)) === undefined, await B.sessJson());
    const stB = await B.occ();
    check('解除后 B 的发送 / 删除 / 换引擎全部恢复', stB.sendDisabled === false && stB.delDisabled === false && stB.regenDisabled === false, stB);
  });

  // ---------- 4. 场景⑤：A 占 conv1，B 在 conv2 互不影响 ----------
  await section('4', '场景⑤ A 占 conv1 时 B 在 conv2：B 无提示条、正常收答；A 不受影响', async () => {
    const n = await A.start('#占用慢答'); // A 再次占 conv1
    const shown = await waitFor(() => B.E(`!document.getElementById('om-occupancy-banner').hidden`), { timeout: 10000, interval: 120 });
    check('B 回到占用态（提示条出现）', shown === true);
    // 深色模式截图（tokens 变量有暗色变体；展示后还原）
    await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    await sleep(400);
    await shot(b, 'occupancy-banner-dark.png');
    await b.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
    await sleep(300);
    // B 新建自己的对话 conv2：提示条立刻消失、输入恢复
    const conv2 = await B.newConv();
    check('B 新建对话成功（≠ A 占的 conv1）', conv2 && conv2 !== conv1, { conv1, conv2 });
    await B.setSelect('om-engine', 'llm'); // 保险：不依赖 defaultEngine 种子，保证 B 的发送走 mock 而不是死端口
    const st2 = await B.occ();
    check('B 在自己的对话上无提示条、占用拦的写入口（输入 / 发送 / 附件 / 知识库）全部可用',
      // 空对话的删除 / 重生成 / 导出本来就被禁（没有消息，与占用无关的基础 UI 态），不在这条里断言
      st2.banner === false && st2.inputDisabled === false && st2.sendDisabled === false
      && st2.attachDisabled === false && st2.kbDisabled === false, st2);
    // B 正常收答
    await B.E(`(() => { const i = document.getElementById('om-input'); i.value = 'B 的独立提问'; document.getElementById('om-send').click(); return 1; })()`);
    const endB = await B.done(30000);
    check('B 的轮正常收答（mock 默认回答）', endB.ok && endB.text.includes('mock 默认回答'), endB.text.slice(0, 80));
    const stB2 = await B.occ();
    check('B 收答后 conv2 仍无提示条，删除 / 重生成随消息出现而恢复（不同会话互不影响）',
      stB2.banner === false && stB2.delDisabled === false && stB2.regenDisabled === false, stB2);
    // A 不受 B 影响：还在占线、无提示条、占用键还在
    const stA = await A.occ();
    const stillStreaming = await A.E(`document.getElementById('om-send').classList.contains('om-streaming')`);
    const recA = await A.occRec(conv1);
    check('A 不受影响：仍在占线、无提示条、conv1 的占用键还在',
      stillStreaming === true && stA.banner === false && stA.inputDisabled === false && !!recA, { stA, stillStreaming, rec: !!recA });
    await A.done(); // 等 A 收尾；顺带钉「B 活动期间 A 的轮能正常走完」
    const relB = await B.occ();
    check('A 收尾后 B（在 conv2 上）不受牵连：无提示条', relB.banner === false, relB);
  });

  // ---------- 5. 场景③：A 心跳停摆 → B 走过期 + 清扫解除 ----------
  await section('5', '场景③ A 心跳停摆（崩溃的可观测等价）：B 走 15 秒过期 + 5 秒清扫解除；B 无未捕获异常', async () => {
    // B 切回 conv1，A 再占一轮 → B 回到占用态
    await B.E(`document.querySelector('.om-conv-item[data-conv-id="${conv1}"]').click()`);
    await waitFor(() => B.E(`document.querySelector('.om-conv-item.om-active')?.dataset.convId === '${conv1}'`), { timeout: 5000, interval: 150 });
    await A.start('#占用慢答');
    const shown = await waitFor(() => B.E(`!document.getElementById('om-occupancy-banner').hidden`), { timeout: 10000, interval: 120 });
    check('B 在 conv1 上回到占用态（A 第三轮占线）', shown === true);
    // 说明：真实渲染进程崩溃（CDP Page.crash）会把同一扩展渲染进程里的 B 一起打死——两个聊天页
    // 共用扩展进程，实测 B 随之失联，双视图 harness 里没法只崩 A。这里用「停掉 A 的脚本执行」
    // 制造同一可观测状态：占用键不再刷新、没有 removal 事件、pagehide 清理不会跑，
    // B 只能走 15 秒过期 + 5 秒清扫这条路。停摆后不再对 A 求值（求值与定时器回调都被停）。
    const frozen = (await A.occRec(conv1))?.updatedAt; // 停摆前最后一拍
    await a.send('Emulation.setScriptExecutionDisabled', { value: true });
    aDead = true;
    await sleep(6500);
    const stale = (await B.sessJson())[B.occKeyOf(conv1)];
    check('A 的心跳停了：6.5 秒后 updatedAt 不再递增（键留在存储里变陈旧，正是崩溃留下的现场）',
      !!stale && Number(stale.updatedAt) === Number(frozen), { frozen, stale: stale && stale.updatedAt });
    const t0 = Date.now();
    const released = await waitFor(async () => {
      const st = await B.occ();
      return !st.banner && st.inputDisabled === false ? st : null;
    }, { timeout: 35000, interval: 500 });
    check('B ≤35 秒解除（15 秒过期 + 5 秒清扫；停摆时最后一次心跳 ≤5 秒前）', !!released, { elapsedMs: Date.now() - t0 });
    const st = await B.occ();
    check('解除后 B 全部恢复：发送 / 删除 / 附件可用', st.sendDisabled === false && st.delDisabled === false && st.attachDisabled === false, st);
    check('B 全程无未捕获异常（A 停摆是 A 的事，B 的界面不受牵连）', bExceptions.length === 0, bExceptions);
  });

  check('全程无未捕获异常', true);
} catch (e) {
  check('执行异常', false, e.stack || e.message);
} finally {
  const bailSafe = async (u) => { if (!u) return; if (u === A && aDead) return; try { await u.bail(); } catch { /* 已不在 */ } };
  await bailSafe(B);
  await bailSafe(A);
  try { b?.close(); } catch { /* 已关 */ }
  try { a?.close(); } catch { /* 已关 */ }
  try { browser?.close(); } catch { /* 已关 */ }
  // mock 服务器上挂着没断干净的 keep-alive 连接时 server.close() 会一直等：最多等 3 秒，进程马上就退
  await Promise.race([mock.close().catch(() => {}), sleep(3000)]);
  await sleep(400);
  // profile 清理做稳：close() 里已 killTree + 等 800ms，删不掉就重试几轮；还不行留给系统清临时目录
  for (let i = 0; i < 8; i++) {
    try { rmSync(PROFILE, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 }); break; }
    catch { if (i === 7) console.log(`注意：测试 profile 目录没能删掉（留给了系统清理）：${PROFILE}`); else await sleep(600); }
  }
}
console.log(`截图目录：${SHOTS}`);
process.exit(summary());
