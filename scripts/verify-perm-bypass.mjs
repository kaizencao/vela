// e2e：自动放行（bypassPermissions）收紧（第六轮）——确认框 / 常驻标记 / 切回停轮 / 不跨重启。
// 写法照 verify-perm-card.mjs：本机起样例页服务，vela.test 当「公网网站」；全程 mock LLM。
//
// 测试浏览器里的 bridge 地址写在没人听的端口（ws://127.0.0.1:39299），而且是在打开任何扩展页面
// 之前写进存储的——设置页一打开就会去连 bridge，地址是默认值的话会连上用户正在用的真实 bridge。
// 第 12 节（Agent 引擎）自己起一个 mock bridge（39411，照 verify-agent-models.mjs 的写法），
// 开到那一节才把地址切过去，跑完切回死端口。跑之前和跑完之后各查一次 39217 端口的监听与
// vela-bridge 协议注册表，前后必须一样（不一样 = 碰到了用户的 bridge，测试算失败）。
//
// 覆盖（验收 1–13；每节一个新对话，一节挂了不拖垮后面的）：
//   1. 设置页默认档位只有两项；设置存过 bypassPermissions 时设置页和聊天下拉都显示「每步审批」
//   2. LLM 任务切「自动放行」弹应用内确认框：标题、四句说明逐字、「取消 / 开启」两钮、
//      role=dialog / aria-modal / aria-labelledby、下拉停在原值、无标记；取消 / Esc / 点框外都收场
//   3. 点「开启」：标记出现、下拉显示自动放行、提示按引擎写；普通点击不弹卡、步骤行
//      「自动放行已开启」；付款按钮照样弹红线卡（样式不变）
//   4. 点标记切回：标记消失、下拉回原值、提示「已切回…」、session 键删掉、普通操作又弹卡
//   5. 下拉从自动放行切「自动接受编辑」：关掉（标记消失、session 键删掉）
//   6. 预置对话 permissionMode:'bypassPermissions'（旧记录）：打开是每步审批、无标记、普通操作弹卡
//   7. 开着时新建对话：新对话无标记默认档；切回原对话标记还在
//   8. 两界面同一对话：一处开启另一处标记出现、下拉跟上；另一处点标记两处都关
//   9. 重启浏览器（同一用户目录再起）：标记没了、档位回每步审批、session 键清空、对话和设置还在
//  10. 自动放行下有轮在跑（mock 慢流）：点标记切回 → 轮停（显示「已停止」）、标记消失、
//      提示说了「正在运行的本轮已停止」、mock 记到连接中断
//  11. 键盘：焦点落「取消」、Tab 在两钮间转、Esc 等于取消、关后焦点回权限下拉
//  12. Agent 引擎（mock bridge）：确认框 Agent 三句逐字、Claude Code 与 Codex 相同、开启后发
//      bridge 的 permissionMode 是 bypassPermissions、切回后是原档位、设置存 bypassPermissions 时发 default
//  13. 400 宽与聊天卡尺寸：确认框 / 标记不横向溢出、内容都在视口；截图（浅色 / 深色 / 400 宽 /
//      标记 / 聊天卡）
// 返工 1 新增（14–25；审稿意见 A / B / C / E 的用例，编号 T1–T10、S1–S3）：
//  14. T1 轮正等审批卡时点「开启」：消息区不重画（同一张卡还在）、轮正常收尾
//  15. T2 轮等卡时点标记切回：卡还在、这一轮不停（不是放行下开始的）、提示不带「本轮已停止」
//  16. T5 同大类内互换（LLM 任务 ↔ 问答）：键还在、标记跟着回来
//  17. T8 放行下 #慢答 在跑、下拉换「自动接受编辑」：立刻生效、停轮、提示带「本轮已停止」
//  18. T10 session 键删不掉：提示「没能关掉自动放行，请重试」、标记还在
//  19. T3 Agent 轮等审批卡时点「开启」：.om-agent-live 与卡都还在、拒绝照常送达、轮正常收尾
//  20. T4 换引擎大类：Agent 轮不带 bypass；换回原大类确认还有效；反方向同样
//  21. T6 session 键值不是本对话的大类（'llm' / true）：一律当没开
//  22. T7 Agent 轮起跑窗口里点标记：prompt 没发出去、「…本轮已停止」恰好一次
//  23. S1 Agent 轮在跑（mock 挂住）点「停止」：cancel 送达、「已停止」、停止钮藏起、发送恢复
//  24. S2 起跑窗口里点「停止」：prompt 没发出去、就地「已停止」
//  25. S3 放行下 Agent 轮在跑点标记：cancel 送达、「…本轮已停止」恰好一次
// 用法：node scripts/verify-perm-bypass.mjs  （环境变量 VELA_PERM_BYPASS_SECTIONS=2,9 只跑指定小节）
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect, createChecker, launch, seedStorage, sleep, waitFor } from './lib/cdp.mjs';
import { readConvsExpr, modConvsExpr, convSeedObj } from './lib/conv-store.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';

const EXT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const { WebSocketServer } = require(join(EXT_ROOT, 'bridge', 'node_modules', 'ws'));

const { check, summary } = createChecker();
const PAGES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'pages');
const SHOTS = process.env.VELA_PERM_BYPASS_SHOTS || join(tmpdir(), 'vela-perm-bypass-shots');
const ONLY = String(process.env.VELA_PERM_BYPASS_SECTIONS || '').split(',').filter(Boolean);
const BRIDGE_MOCK_PORT = 39411; // 第 12 节的 mock bridge；之前没有任何扩展页指向它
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

// ---------- 自动放行的全部文案（perm-mode.js 给的原文；写死，改了测试就红） ----------
const TITLE = '开启「自动放行」？';
const BANNER_TEXT = '自动放行已开启 · 点这里切回';
const LLM_LINES = [
  '开启后，AI 可以不经确认直接操作网页、下载和写文件，不再询问。',
  '付款、登录、删除类操作仍然会问你。',
  '在本机或内网的网页上，AI 的点击也不再询问。',
  '建议只在可信环境、只对当前对话开启。',
];
const AGENT_LINES = [
  '开启后，Agent 可以不经确认直接在你电脑上执行命令，网页操作也不再询问。',
  '这个模式下 Agent 的操作不会再来问你，付款、登录、删除也拦不住。',
  '建议只在可信环境、只对当前对话开启。',
];
// 第十六轮起桥侧给 Claude Code 挂内网红线钩子：确认框多一句例外；Codex 没有钩子，不写
const CLAUDE_AGENT_LINES = [
  AGENT_LINES[0],
  AGENT_LINES[1],
  '读写本机和内网地址时例外，那一步仍然会问你。',
  AGENT_LINES[2],
];
const TOAST_ON_LLM = '已开启自动放行：只对当前对话有效。付款、登录、删除类操作仍然会问你。';
const TOAST_ON_AGENT = '已开启自动放行：只对当前对话有效。Agent 的操作不再来问你，付款、登录、删除也拦不住。';
const TOAST_OFF = '已切回「每步审批」';
const TOAST_OFF_STOPPED = '已切回「每步审批」，正在运行的本轮已停止';
// 红线卡文案（判定层给的原文，第四轮起没变）
const TAIL = '付款、删除、登录这类操作每次都会问你，建议你自己操作。';
const R2 = '点击目标写着「支付」，像是付款、下单、删除、发送或授权一类的操作，建议你确认后再执行。';
const BYPASS_NOTE = '自动放行已开启'; // 步骤行备注（与标记文字同一开头）

// ---------- 本地网页 ----------
const ROUTES = {
  '/goods/detail': 'pay.html',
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

// ---------- mock LLM：按用户消息里的标签出工具调用；#慢答 走慢流（切回停轮用） ----------
let lastToolOut = '';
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
    const byRef = /^#点编号\|(\d+)$/.exec(user); // 先快照（点击要求本轮快照过），再点指定序号（页面上的 data-om-ref 是脚本手工钉的）
    if (byRef) {
      if (turn === 0) return call('snap', 'snapshot_interactive', {});
      if (turn === 1) { await retag(); return call('click', 'click_element', { ref: `#${byRef[1]}` }); }
      return { text: `点击结果：${last}` };
    }
    if (/^#慢答$/.test(user)) return { text: '慢答。'.repeat(120), chunkDelayMs: 300 }; // 慢流：留出点标记的时间窗
    return { text: 'mock 默认回答' };
  },
});

// ---------- mock bridge（第 12 节与新增 Agent 用例用）：记录 + 延迟 / 挂住 / 审批流 ----------
const sessionNews = []; // { op, agentId, permissionMode }
const prompts = []; // session.prompt 的文本（T7 / S2 断言「没收到 prompt」用）
const cancels = []; // session.cancel 到达次数（S1 / S3 断言）
const permOutcomes = []; // permission.respond 的 { requestId, outcome }（T3 断言）
const conns = []; // 每次 WS 连接的时间戳（诊断：页面是不是开了第二条连接）
const ops = []; // 收到的 op 序列（诊断链路断在哪一环用）
let delayNewMs = 0; // session.new / session.resume 的延迟回复毫秒数（起跑窗口用例调）
const makeBridge = () => {
  const s = new WebSocketServer({ port: BRIDGE_MOCK_PORT });
  s.on('connection', (ws) => {
    conns.push(Date.now());
    const seqs = {}; // sessionId → 已发事件数（cancel / respond 的补发事件接着计数）
    const sendEvent = (sid, event) => {
      seqs[sid] = (seqs[sid] || 0) + 1;
      ws.send(JSON.stringify({ type: 'event', sessionId: sid, seq: seqs[sid], event }));
    };
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      ops.push(String(m.op || m.type || '?'));
      const reply = (result) => ws.send(JSON.stringify({ id: m.id, ok: true, result }));
      switch (m.op) {
        case 'hello':
          reply({ v: 2, token: 'mock-token-r6' });
          break;
        case 'agents.list':
          setTimeout(() => reply({ agents: [
            { id: 'claude-code', name: 'Claude Code', authed: true, version: 'mock' },
            { id: 'codex', name: 'Codex CLI', authed: true, version: 'mock' },
          ] }), 100);
          break;
        case 'models.list':
          reply({ models: [] });
          break;
        case 'session.new':
        case 'session.resume': {
          sessionNews.push({ op: m.op, agentId: m.params?.agentId || '', permissionMode: m.params?.permissionMode });
          const replyNew = () => reply({ sessionId: 's-mock-r6', workspacePath: 'C:/tmp/w-r6' });
          if (delayNewMs > 0) setTimeout(replyNew, delayNewMs); else replyNew();
          break;
        }
        case 'session.prompt': {
          prompts.push(String(m.params?.text || ''));
          reply({});
          const sid = m.params?.sessionId || 's-mock-r6';
          sendEvent(sid, { kind: 'session_info', agentSessionId: 'sdk-mock-r6' });
          sendEvent(sid, { kind: 'message_chunk', text: 'agent mock 回答。' });
          const text = prompts.at(-1);
          if (text.includes('#挂住')) return; // 挂住：不发 turn_end，等 session.cancel 来收场（S1 / S3）
          if (text.includes('#等审批')) { // 挂起等审批：permission_request 后不发任何事件（T3）
            sendEvent(sid, { kind: 'permission_request', requestId: 'p1', title: '读取网页正文', detail: '读取 https://vela.test/goods/detail 的正文' });
            return;
          }
          sendEvent(sid, { kind: 'turn_end', stopReason: 'end' });
          break;
        }
        case 'permission.respond': {
          permOutcomes.push({ requestId: String(m.params?.requestId || ''), outcome: String(m.params?.outcome || '') });
          reply({});
          const sid = m.params?.sessionId || 's-mock-r6';
          sendEvent(sid, { kind: 'permission_settled', requestId: m.params?.requestId || 'p1' });
          sendEvent(sid, { kind: 'message_chunk', text: 'agent mock 回答。' });
          sendEvent(sid, { kind: 'turn_end', stopReason: 'end' });
          break;
        }
        case 'session.cancel':
          cancels.push(String(m.params?.sessionId || ''));
          reply({});
          sendEvent(m.params?.sessionId || 's-mock-r6', { kind: 'turn_end', stopReason: 'cancelled' });
          break;
        default:
          reply({});
      }
    });
  });
  return s;
};
const wss = makeBridge();

// ---------- 浏览器（持久 profile：第 9 节要真的重启一遍） ----------
const PROFILE = mkdtempSync(join(tmpdir(), 'vela-perm-bypass-'));
// --disable-backgrounding-occluded-windows + 禁用 Windows 原生遮挡计算：窗口被别的窗口挡住时
// Chrome 停止出帧，Page.captureScreenshot 会等到超时（第 13 节截图挂死实测）；测试窗口不允许被节流
const ARGS = ['--no-proxy-server', '--disable-backgrounding-occluded-windows', '--disable-features=CalculateNativeWinOcclusion', `--host-resolver-rules=MAP vela.test 127.0.0.1`];
let browser = await launch({ port: 9397, url: 'about:blank', profileDir: PROFILE, args: ARGS });
// 全局看门狗：任何一个 await 挂死都不会让脚本永远跑下去（正常全程几分钟）。到点杀浏览器强退。
const WATCHDOG_MS = Number(process.env.VELA_PERM_BYPASS_WATCHDOG_MS || 15 * 60 * 1000);
const watchdog = setTimeout(() => {
  console.error(`\n看门狗：${Math.round(WATCHDOG_MS / 60000)} 分钟没跑完，强制收场（多半是某个 CDP 调用挂死在半路）`);
  try { browser?.close(); } catch { /* 已关 */ }
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref?.();

// ---------- 确认框 / 标记 / 会话键的页面内快照 ----------
const SNAP = `(() => {
  const mask = document.getElementById('om-bypass-confirm');
  const box = mask ? mask.querySelector('.om-bypass-box') : null;
  const banner = document.getElementById('om-bypass-banner');
  const sel = document.getElementById('om-perm');
  return JSON.stringify({
    open: !!mask && !mask.hidden,
    title: box && box.querySelector('.om-bypass-title') ? box.querySelector('.om-bypass-title').textContent : '',
    lines: box ? [...box.querySelectorAll('.om-bypass-line')].map((p) => p.textContent) : [],
    buttons: box ? [...box.querySelectorAll('.om-bypass-actions button')].map((b) => ({ id: b.id, text: b.textContent })) : [],
    role: box ? (box.getAttribute('role') || '') : '',
    modal: box ? (box.getAttribute('aria-modal') || '') : '',
    labelledby: box ? (box.getAttribute('aria-labelledby') || '') : '',
    titleId: box && box.querySelector('.om-bypass-title') ? box.querySelector('.om-bypass-title').id : '',
    bannerShown: !!banner && !banner.hidden,
    bannerText: banner ? banner.textContent : '',
    bannerTag: banner ? banner.tagName : '',
    select: sel ? sel.value : '',
    focus: document.activeElement ? (document.activeElement.id || document.activeElement.tagName) : '',
  });
})()`;
// 溢出测量（400 宽的验收线是 ≤1）：整层遮罩下的框 / 常驻标记 / 页面三处，外加框是否都在视口内
const OVERFLOW = `(() => {
  const mask = document.getElementById('om-bypass-confirm');
  const box = mask ? mask.querySelector('.om-bypass-box') : null;
  const banner = document.getElementById('om-bypass-banner');
  const doc = document.documentElement;
  const f = (el) => el ? el.scrollWidth - el.clientWidth : -1;
  const rect = (el) => {
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { left: Math.round(b.left), right: Math.round(b.right), top: Math.round(b.top), bottom: Math.round(b.bottom) };
  };
  return JSON.stringify({
    doc: f(doc), box: f(box), banner: f(banner),
    boxRect: rect(box), bannerRect: rect(banner),
    vw: doc.clientWidth, vh: doc.clientHeight,
    boxBg: box ? getComputedStyle(box).backgroundColor : '',
  });
})()`;

// 一个聊天界面（独立聊天页 / 聊天卡共用同一份文档）的操作 helper（与 verify-perm-card 同款 + 自动放行专用钮）
function ui(s) {
  const E = (expr) => s.evaluate(expr);
  const U = {
    E,
    answerCount: () => E(`document.querySelectorAll('.om-msg-answer').length`),
    lastAnswer: () => E(`(() => { const a = [...document.querySelectorAll('.om-msg-answer')].at(-1); return a ? a.querySelector('.om-body').innerText : ''; })()`),
    idle: () => E(`!document.getElementById('om-send').classList.contains('om-streaming')`),
    snap: async () => JSON.parse(await E(SNAP)),
    overflow: async () => JSON.parse(await E(OVERFLOW)),
    steps: async () => JSON.parse(await E(`JSON.stringify([...([...document.querySelectorAll('.om-msg-answer')].at(-1)?.querySelectorAll('.om-agent-step') || [])]
      .filter((r) => !r.classList.contains('om-agent-step-burst') && !r.classList.contains('om-agent-step-group'))
      .map((r) => {
        const head = r.tagName === 'DETAILS' ? r.querySelector(':scope > summary') : r;
        return {
          title: head?.querySelector('.om-agent-step-title')?.textContent || '',
          note: head?.querySelector('.om-agent-step-note')?.textContent || '',
          status: (r.className.match(/is-(\\w+)/) || [])[1] || '',
        };
      }))`)),
    // session 存储全量（自动放行键 omBypass:<对话 id> 的断言用）
    sessJson: async () => JSON.parse(await E(`chrome.storage.session.get(null).then((o) => JSON.stringify(o))`)),
    // 当前对话 id（renderConvList 按最近活跃排序、om-active 标当前）
    activeConvId: () => E(`document.querySelector('.om-conv-item.om-active')?.dataset.convId || ''`),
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
      await sleep(200);
    },
    // 打开确认框：权限下拉选「自动放行」（界面会把下拉先按回原值再弹框）
    openConfirm: async () => {
      if (!(await E(`document.getElementById('om-perm').value === 'bypassPermissions' && !document.getElementById('om-bypass-confirm').hidden`))) {
        await E(`(() => { const s = document.getElementById('om-perm'); s.value = 'bypassPermissions'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
      }
      const ok = await waitFor(() => E(`!document.getElementById('om-bypass-confirm').hidden`), { timeout: 5000, interval: 120 });
      if (!ok) throw new Error('等不到自动放行确认框');
      await sleep(150);
      return U.snap();
    },
    okConfirm: async () => {
      await E(`document.getElementById('om-bypass-ok').click()`);
      const ok = await waitFor(() => E(`!document.getElementById('om-bypass-banner').hidden`), { timeout: 5000, interval: 120 });
      if (!ok) throw new Error('点了「开启」但等不到常驻标记');
      await sleep(200);
    },
    closeConfirmBy: async (btnId) => {
      await E(`document.getElementById('${btnId}').click()`);
      const ok = await waitFor(() => E(`document.getElementById('om-bypass-confirm').hidden`), { timeout: 5000, interval: 120 });
      if (!ok) throw new Error(`点 ${btnId} 后确认框没关`);
      await sleep(150);
    },
    // 开启自动放行（确认框已关着的前提下走完整条链：下拉 → 确认框 → 开启）
    enableBypass: async () => {
      const st0 = await U.snap();
      if (st0.select === 'bypassPermissions' && st0.bannerShown) return st0; // 已开着
      await U.openConfirm();
      await U.okConfirm();
      return U.snap();
    },
    // 点常驻标记切回
    bannerOff: async () => {
      await E(`document.getElementById('om-bypass-banner').click()`);
      const ok = await waitFor(() => E(`document.getElementById('om-bypass-banner').hidden`), { timeout: 5000, interval: 120 });
      if (!ok) throw new Error('点了标记但标记没消失');
      await sleep(200);
    },
    key: async (k, code, vk) => {
      await s.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk });
      await s.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk });
    },
    start: async (text) => {
      if (!(await U.idle())) throw new Error('上一轮还没结束，不能发消息');
      await sleep(300);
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
    // 红线卡（.om-perm.om-perm-redline）现在的样子——自动放行不能改变它
    redlineNow: () => E(`(() => { const c = [...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1); if (!c) return null;
      return JSON.stringify({ redline: c.classList.contains('om-perm-redline'), role: c.getAttribute('role'),
        title: c.querySelector('.om-perm-title')?.textContent || '', reason: c.querySelector('.om-perm-reason')?.textContent || '',
        detail: c.querySelector('.om-perm-detail')?.textContent || '',
        buttons: [...c.querySelectorAll('button')].map((b) => b.textContent) }); })()`).then((v) => (v ? JSON.parse(v) : null)),
    pressCard: async (label) => {
      const r = await E(`(() => { const c = [...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1); if (!c) return '卡不在了'; const b = [...c.querySelectorAll('button')].find((x) => x.textContent === ${JSON.stringify(label)}); if (!b) return '卡上没有这个按钮'; b.click(); return 'ok'; })()`);
      if (r !== 'ok') throw new Error(`点「${label}」失败：${r}`);
    },
    waitCard: async (pred = () => true, timeout = 15000) => {
      const c = await waitFor(async () => {
        const x = await U.redlineNow();
        return x && pred(x) ? x : null;
      }, { timeout, interval: 150 });
      if (!c) {
        const all = await E(`JSON.stringify([...document.querySelectorAll('.om-perm.om-llm-perm')].map((c) => ({
          title: c.querySelector('.om-perm-title')?.textContent || '', redline: c.classList.contains('om-perm-redline'),
          buttons: [...c.querySelectorAll('button')].map((b) => b.textContent) })))`).catch(() => '[]');
        throw new Error(`等不到审批卡；现在界面上的卡：${all}；mock 收到请求 ${mock.requests.length} 个`);
      }
      return c;
    },
    bail: async () => {
      try {
        if (!(await U.idle())) { await E(`document.getElementById('om-send').click()`); await waitFor(() => U.idle(), { timeout: 8000 }); }
      } catch { /* 界面已经不在了 */ }
    },
    // agent 轮的审批卡（.om-agent-live 里的 .om-perm，按钮「允许 / 拒绝」；与 LLM 的 .om-llm-perm 区分开）
    agentCard: () => E(`(() => { const c = [...document.querySelectorAll('.om-agent-live .om-perm')].at(-1); if (!c) return null;
      return JSON.stringify({ title: c.querySelector('.om-perm-title')?.textContent || '',
        buttons: [...c.querySelectorAll('button')].map((b) => b.textContent) }); })()`).then((v) => (v ? JSON.parse(v) : null)),
    pressAgentCard: async (label) => {
      const r = await E(`(() => { const c = [...document.querySelectorAll('.om-agent-live .om-perm')].at(-1); if (!c) return '卡不在了'; const b = [...c.querySelectorAll('button')].find((x) => x.textContent === ${JSON.stringify(label)}); if (!b) return '卡上没有这个按钮'; b.click(); return 'ok'; })()`);
      if (r !== 'ok') throw new Error(`点「${label}」失败：${r}`);
    },
    // 把要盯的节点存进页面变量（T1–T3：操作后断言同一个节点还在文档里）
    stashNodes: (expr) => E(`(() => { ${expr}; return 'ok'; })()`),
    nodeInDoc: (name) => E(`!!window[${JSON.stringify(name)}] && document.contains(window[${JSON.stringify(name)}])`),
    // 提示计数：showToast 每次都整块替换 textContent（childList 记录恰好一条 / 次，同文字
    // 连发也各算一次）。数 childList，不数 attributes——attributes 记录上读不到新值，
    // class 移除（3 秒收起）也会产生一条，分不清
    toastCountStart: async () => {
      await E(`(() => {
        const t = document.getElementById('om-toast');
        window.__t_toasts = [];
        if (window.__t_obs) window.__t_obs.disconnect();
        window.__t_obs = new MutationObserver((records) => {
          for (const r of records) {
            if (r.type !== 'childList') continue;
            window.__t_toasts.push(t.textContent || '');
          }
        });
        window.__t_obs.observe(t, { childList: true });
        return 'ok';
      })()`);
    },
    toastsSeen: async () => JSON.parse(await E(`JSON.stringify(window.__t_toasts || [])`)),
  };
  return U;
}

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
  // 窗口被别的窗口盖住时 Chrome 停止出帧，captureScreenshot 会等到 30 秒超时（长跑后的第 13 节实测；
  // --disable-backgrounding-occluded-windows 挡不全）。截图前先把目标页带到前台再拍。
  await s.send('Page.bringToFront').catch(() => {});
  await sleep(150);
  const r = await s.send('Page.captureScreenshot', { format: 'png' });
  writeFileSync(join(SHOTS, name), Buffer.from(r.data, 'base64'));
  console.log(`SHOT ${name}`);
};
// 提示条（3 秒自己收起）：文字 + 种类一起读
const toastNow = (h) => h.E(`(() => { const t = document.getElementById('om-toast'); return t ? t.textContent + '|' + t.className : ''; })()`);
const waitToast = async (h, text, kind) => {
  const r = await waitFor(async () => {
    const s = await toastNow(h);
    return s.startsWith(text + '|') && (!kind || s.includes(`om-toast--${kind}`)) ? s : null;
  }, { timeout: 2500, interval: 100 });
  if (!r) throw new Error(`等不到提示「${text}」；现在的提示条：${await toastNow(h)}`);
  return r;
};
const goto = async (url) => {
  await browser.activate(srcId); // 工具反查 / 事实注入读的是活动标签页，先把样例页切到前台（与 verify-perm-card 同款）
  await sleep(400);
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
const reloadChat = async () => {
  await chat.send('Page.navigate', { url: `chrome-extension://${browser.extId}/src/chatpage/chat.html` });
  await waitFor(() => U.E(`!!document.getElementById('om-engine')`));
  await sleep(500);
};
// 把当前对话的 omBypass session 键读出来（键名带对话 id，逐字比对）
const bypassKeyOf = (id) => `omBypass:${id}`;
// 新增 Agent 用例用的 mock bridge 切换（第 12 节同款做法；每节自己切、自己切回，ONLY 过滤也成立）
const useMockBridge = async () => {
  await U.E(`chrome.storage.local.get('llmSettings').then((o) => { const s = o.llmSettings; s.agentBridge.url = 'ws://127.0.0.1:${BRIDGE_MOCK_PORT}'; return chrome.storage.local.set({ llmSettings: s }); })`);
  await reloadChat();
  await waitFor(() => U.E(`document.querySelectorAll('#om-agent option').length >= 2 && document.getElementById('om-agent').value === 'claude-code'`), { timeout: 15000, interval: 200 });
};
const useDeadBridge = async () => {
  await U.E(`chrome.storage.local.get('llmSettings').then((o) => { const s = o.llmSettings; s.agentBridge.url = 'ws://127.0.0.1:39299'; return chrome.storage.local.set({ llmSettings: s }); })`);
  await reloadChat();
  await waitFor(() => U.E(`!!document.getElementById('om-engine')`), { timeout: 10000, interval: 200 });
};

try {
  // ---------- 种子（开任何扩展页面之前）：bridge 地址指到没人听的端口、供应商配好 mock ----------
  const sw0 = await browser.sw();
  await seedStorage(sw0, {
    llmSettings: {
      providers: [{ id: 'p-a', name: '供应商A', kind: 'openai', baseUrl: mock.url('a') + '/v1', apiKey: 'ka', models: ['card-mock'] }],
      activeProviderId: 'p-a',
      chat: { defaultEngine: 'llm-tools', toolMaxSteps: 12 },
      agentBridge: { url: 'ws://127.0.0.1:39299', token: '', defaultAgentId: 'claude-code', baseDir: '~/.vela-bridge/workspaces', permissionMode: 'default', model: '' },
    },
    ...convSeedObj([]), // r17 起会话分键存储：空表 = 无 conv:<id> 记录 + 空 index
  });
  sw0.close();

  // 网页标签：启动时那个 about:blank；聊天页一份，多数小节共用（每节 newConv）
  const t0 = (await browser.targets()).find((t) => t.type === 'page' && t.url === 'about:blank');
  src = await connect(t0.webSocketDebuggerUrl);
  await src.send('Page.enable');
  srcId = t0.id;
  chat = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 1800 });
  U = ui(chat);
  await waitFor(() => U.E(`!!document.getElementById('om-engine')`));

  // ---------- 1. 设置页默认档位 ----------
  await section('1', '设置页默认档位只有两项；存过 bypassPermissions 时设置页和聊天下拉都显示「每步审批」', async () => {
    const opt = await browser.openTab(`chrome-extension://${browser.extId}/src/options/options.html`, { wait: 1200 });
    const vals = await opt.evaluate(`[...document.querySelectorAll('#om-agent-perm option')].map((o) => o.value + '|' + o.textContent)`);
    check('设置页默认档位下拉只有两项（没有「自动放行」）',
      JSON.stringify(vals) === JSON.stringify(['default|每步审批（默认）', 'acceptEdits|自动接受编辑']), vals);
    const hint = await opt.evaluate(`[...document.querySelectorAll('p.hint')].map((p) => p.textContent).join('\\n')`);
    check('设置页写明：自动放行不能设为默认、可以在对话里临时开启',
      hint.includes('自动放行不能设为默认') && hint.includes('可以在对话里临时开启'), hint.slice(-200));
    // 存过 bypassPermissions（旧版本存下的）：读出来当每步审批
    await U.E(`chrome.storage.local.get('llmSettings').then((o) => { const s = o.llmSettings; s.agentBridge.permissionMode = 'bypassPermissions'; return chrome.storage.local.set({ llmSettings: s }); })`);
    await opt.evaluate('location.reload()');
    await waitFor(() => opt.evaluate(`!!document.getElementById('om-agent-perm')`));
    await sleep(400);
    const optVal = await opt.evaluate(`document.getElementById('om-agent-perm').value`);
    check('设置存过 bypassPermissions：设置页读出来是「每步审批」', optVal === 'default', optVal);
    opt.close();
    await reloadChat();
    const sel = await U.E(`document.getElementById('om-perm').value`);
    const st = await U.snap();
    check('设置存过 bypassPermissions：聊天下拉也显示「每步审批」，无标记', sel === 'default' && !st.bannerShown, { sel, banner: st.bannerShown });
    // 恢复默认档位（后面小节都要用）
    await U.E(`chrome.storage.local.get('llmSettings').then((o) => { const s = o.llmSettings; s.agentBridge.permissionMode = 'default'; return chrome.storage.local.set({ llmSettings: s }); })`);
    await reloadChat();
  });

  // ---------- 2. 确认框（LLM 任务）：四句逐字 / 两钮 / aria / 三种取消路径 ----------
  await section('2', '切「自动放行」弹确认框：四句逐字 / 取消·开启 / aria；取消 / Esc / 点框外都收场、下拉退回原值', async () => {
    await U.newConv();
    const id = await U.activeConvId();
    let st = await U.openConfirm();
    check('确认框打开：标题逐字、LLM 四句说明逐字、两颗钮「取消 / 开启」',
      st.open && st.title === TITLE && JSON.stringify(st.lines) === JSON.stringify(LLM_LINES)
      && JSON.stringify(st.buttons.map((b) => b.text)) === JSON.stringify(['取消', '开启'])
      && JSON.stringify(st.buttons.map((b) => b.id)) === JSON.stringify(['om-bypass-cancel', 'om-bypass-ok']), st);
    check('aria：role=dialog、aria-modal、aria-labelledby 指着标题；焦点落「取消」',
      st.role === 'dialog' && st.modal === 'true' && st.labelledby === 'om-bypass-title' && st.titleId === 'om-bypass-title' && st.focus === 'om-bypass-cancel', st);
    check('框开着时下拉停在原值（每步审批）、没有标记', st.select === 'default' && !st.bannerShown, st);
    await shot(chat, 'bypass-confirm-light.png');
    await U.closeConfirmBy('om-bypass-cancel');
    st = await U.snap();
    let sess = await U.sessJson();
    check('点「取消」：框关了、下拉退回原值、无标记、session 键没写',
      st.open === false && st.select === 'default' && !st.bannerShown && sess[bypassKeyOf(id)] === undefined, { st, key: sess[bypassKeyOf(id)] });
    // Esc 等于取消
    st = await U.openConfirm();
    await U.key('Escape', 'Escape', 27);
    await waitFor(() => U.E(`document.getElementById('om-bypass-confirm').hidden`), { timeout: 3000 });
    st = await U.snap();
    check('Esc：框关了、下拉退回原值、焦点回权限下拉', !st.open && st.select === 'default' && st.focus === 'om-perm', st);
    // 点框外（遮罩本身）等于取消
    st = await U.openConfirm();
    await U.E(`document.getElementById('om-bypass-confirm').dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`);
    await waitFor(() => U.E(`document.getElementById('om-bypass-confirm').hidden`), { timeout: 3000 });
    st = await U.snap();
    sess = await U.sessJson();
    check('点框外：框关了、原值不变、session 键没写', !st.open && st.select === 'default' && sess[bypassKeyOf(id)] === undefined, st);
  });

  // ---------- 3. 开启之后（LLM 任务）：标记 / 下拉 / 提示 / 不弹卡 / 步骤行 / 红线绕不过 ----------
  await section('3', '点「开启」：标记 / 下拉 / 提示逐字；普通点击不弹卡、步骤行「自动放行已开启」；付款照样红线卡', async () => {
    await goto(`${PUB}/goods/detail`);
    await U.newConv();
    const id = await U.activeConvId();
    const before = await pageHits();
    await U.openConfirm();
    await U.okConfirm();
    const st = await U.snap();
    const sess = await U.sessJson();
    check("开启后：标记出现（按钮、文字逐字）、下拉显示自动放行、session 键 omBypass:<对话 id>='llm'（确认过的大类）",
      st.bannerShown && st.bannerText === BANNER_TEXT && st.bannerTag === 'BUTTON' && st.select === 'bypassPermissions'
      && sess[bypassKeyOf(id)] === 'llm', { st, key: sess[bypassKeyOf(id)] });
    await waitToast(U, TOAST_ON_LLM, 'info');
    await shot(chat, 'bypass-banner.png');
    // 普通点击：不弹卡直接执行，步骤行备注「自动放行已开启」
    const n = await U.start('#点编号|1');
    const end = await U.done(n);
    const steps = await U.steps();
    check('普通点击放行：不弹审批卡、页面收到点击', end.ok && (await U.E(`document.querySelectorAll('.om-perm.om-llm-perm').length`)) === 0
      && (await pageHits()) === before + 1, { hits: [before, await pageHits()], text: end.text.slice(0, 120) });
    check('步骤行备注「自动放行已开启」', steps.some((r) => /^click_element/.test(r.title) && r.note === BYPASS_NOTE && r.status === 'completed'), steps);
    // 危险点击：红线卡照样弹（第六轮没改它一个字）
    const n2 = await U.start('#点编号|2');
    const red = await U.waitCard((x) => x.redline === true);
    check('付款按钮照样弹红线卡：两颗钮、原因完整、没多「做了会怎样」', !!red && red.redline === true && red.role === 'alert'
      && red.title.startsWith('请求执行：点击「立即支付」') && red.reason === R2 + TAIL
      && JSON.stringify(red.buttons) === JSON.stringify(['允许一次', '拒绝']), red);
    await U.E(`[...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1)?.scrollIntoView({ block: 'center', behavior: 'instant' })`);
    await sleep(300);
    await shot(chat, 'bypass-redline-unchanged.png');
    await U.pressCard('拒绝');
    const end2 = await U.done(n2);
    check('红线拒绝后没有执行', end2.ok && (await pageHits()) === before + 1, { hits: [before, await pageHits()] });
  });

  // ---------- 4. 点标记切回 ----------
  await section('4', '点标记切回：标记消失、下拉回原值、提示逐字、session 键删掉、普通操作又弹卡', async () => {
    await goto(`${PUB}/goods/detail`);
    await U.newConv();
    const id = await U.activeConvId();
    await U.enableBypass();
    await U.bannerOff();
    const st = await U.snap();
    const sess = await U.sessJson();
    check('切回后：标记消失、下拉回「每步审批」、session 键删掉', !st.bannerShown && st.select === 'default' && sess[bypassKeyOf(id)] === undefined, st);
    await waitToast(U, TOAST_OFF, 'info');
    // 普通操作又弹卡了
    const before = await pageHits();
    const n = await U.start('#点编号|1');
    const card = await U.waitCard((x) => !x.redline && /加入购物车/.test(x.detail || ''));
    check('切回后普通操作又弹审批卡', !!card && !card.redline, card);
    await U.pressCard('拒绝');
    const end = await U.done(n);
    check('拒绝后没有执行', end.ok && (await pageHits()) === before, { hits: [before, await pageHits()] });
  });

  // ---------- 5. 下拉从自动放行切「自动接受编辑」：关掉 ----------
  await section('5', '下拉从自动放行切「自动接受编辑」：关掉（不需要确认）、标记消失、session 键删掉', async () => {
    await U.newConv();
    const id = await U.activeConvId();
    await U.enableBypass();
    await U.setSelect('om-perm', 'acceptEdits');
    const st = await U.snap();
    const sess = await U.sessJson();
    check('换档即关：标记消失、下拉停在自动接受编辑、session 键删掉',
      !st.bannerShown && st.select === 'acceptEdits' && sess[bypassKeyOf(id)] === undefined, st);
    await waitToast(U, '已切回「自动接受编辑」', 'info');
  });

  // ---------- 6. 旧记录里的 bypassPermissions 当每步审批 ----------
  await section('6', '预置对话 permissionMode=bypassPermissions：打开是每步审批、无标记、普通操作弹卡', async () => {
    await U.E(modConvsExpr(`(convs) => [{
      id: 'conv:legacy-bypass-r6', title: '旧档旧记录', engine: 'llm', llmMode: 'tools', permissionMode: 'bypassPermissions',
      createdAt: ${Date.now()}, updatedAt: ${Date.now()}, items: [],
    }, ...convs]`));
    await reloadChat();
    await waitFor(() => U.E(`document.querySelector('.om-conv-item.om-active')?.dataset.convId === 'conv:legacy-bypass-r6'`), { timeout: 8000, interval: 150 });
    const st = await U.snap();
    const sess = await U.sessJson();
    check('旧记录：打开是每步审批、无标记、session 键不存在',
      st.select === 'default' && !st.bannerShown && sess[bypassKeyOf('conv:legacy-bypass-r6')] === undefined, st);
    await goto(`${PUB}/goods/detail`);
    const before = await pageHits();
    const n = await U.start('#点编号|1');
    const card = await U.waitCard((x) => !x.redline && /加入购物车/.test(x.detail || ''));
    check('旧记录里普通操作弹卡（不是直接放行）', !!card && !card.redline, card);
    await U.pressCard('拒绝');
    const end = await U.done(n);
    check('拒绝后没有执行', end.ok && (await pageHits()) === before, { hits: [before, await pageHits()] });
  });

  // ---------- 7. 开着时新建对话：新对话不带；切回原对话标记还在 ----------
  await section('7', '开着时新建对话：新对话无标记默认档；切回原对话标记还在、session 键没动', async () => {
    await U.newConv();
    const idA = await U.activeConvId();
    await U.enableBypass();
    await U.E(`document.getElementById('om-new').click()`);
    await waitFor(() => U.E(`document.querySelectorAll('#om-messages .om-msg').length === 0`), { timeout: 8000 });
    await sleep(300);
    const st = await U.snap();
    const idB = await U.activeConvId();
    const sess = await U.sessJson();
    check("新对话：无标记、下拉默认档、session 键只挂在原对话上（值是确认过的大类 'llm'）",
      !st.bannerShown && st.select === 'default' && idB !== idA
      && sess[bypassKeyOf(idA)] === 'llm' && sess[bypassKeyOf(idB)] === undefined, { st, idA, idB });
    // 切回原对话（侧栏列表）
    await U.E(`(() => { const it = document.querySelector('.om-conv-item[data-conv-id="${idA}"]'); if (!it) return 'no-item'; it.click(); return 'ok'; })()`);
    await waitFor(() => U.E(`!!document.getElementById('om-bypass-banner') && !document.getElementById('om-bypass-banner').hidden`), { timeout: 5000, interval: 120 });
    const st2 = await U.snap();
    check('切回原对话：标记还在、下拉显示自动放行', st2.bannerShown && st2.bannerText === BANNER_TEXT && st2.select === 'bypassPermissions', st2);
    await U.bannerOff(); // 收尾：关掉，后面小节干净起步
  });

  // ---------- 8. 两界面同一对话 ----------
  await section('8', '两界面同一对话：一处开启另一处跟上；另一处点标记两处都关', async () => {
    await U.newConv();
    const id = await U.activeConvId();
    const chat2 = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 1800 });
    const U2 = ui(chat2);
    extra.push(U2);
    await waitFor(() => U2.E(`!!document.getElementById('om-engine')`));
    // 第二个界面切到同一对话（存储同步把会话列表带过去）
    await waitFor(() => U2.E(`!!document.querySelector('.om-conv-item[data-conv-id="${id}"]')`), { timeout: 10000, interval: 200 });
    await U2.E(`document.querySelector('.om-conv-item[data-conv-id="${id}"]').click()`);
    await waitFor(() => U2.E(`document.querySelector('.om-conv-item.om-active')?.dataset.convId === '${id}'`), { timeout: 5000, interval: 150 });
    const st1 = await U.snap();
    const st2 = await U2.snap();
    check('两界面同对话、都还没开：都没有标记', !st1.bannerShown && !st2.bannerShown && st1.select === 'default' && st2.select === 'default', { st1, st2 });
    // 第一处开启 → 第二处跟上
    await U.enableBypass();
    const sync2 = await waitFor(async () => {
      const s = await U2.snap();
      return s.bannerShown && s.select === 'bypassPermissions' ? s : null;
    }, { timeout: 6000, interval: 150 });
    check('一处开启：另一处标记出现、下拉显示自动放行（storage.session 事件同步）', !!sync2, sync2);
    await shot(chat2, 'bypass-two-views.png');
    // 第二处点标记 → 两处都关
    await U2.bannerOff();
    const off1 = await waitFor(async () => {
      const s = await U.snap();
      return !s.bannerShown && s.select === 'default' ? s : null;
    }, { timeout: 6000, interval: 150 });
    const sess = await U.sessJson();
    check('另一处点标记：两处都关、session 键删掉', !!off1 && sess[bypassKeyOf(id)] === undefined, { off1, key: sess[bypassKeyOf(id)] });
    extra.pop();
    await chat2.close();
  });

  // ---------- 9. 重启浏览器（同一份 profile） ----------
  await section('9', '重启浏览器：标记没了、档位回每步审批、session 键清空、对话和设置还在', async () => {
    await U.newConv();
    const id = await U.activeConvId();
    await U.enableBypass();
    await chat.close();
    await browser.close(); // profile 保留
    browser = await launch({ port: 9397, url: 'about:blank', profileDir: PROFILE, args: ARGS });
    const t0b = (await browser.targets()).find((t) => t.type === 'page' && t.url === 'about:blank');
    src = await connect(t0b.webSocketDebuggerUrl);
    await src.send('Page.enable');
    srcId = t0b.id;
    chat = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 1800 });
    U = ui(chat);
    await waitFor(() => U.E(`!!document.getElementById('om-engine')`));
    await U.E(`(() => { const it = document.querySelector('.om-conv-item[data-conv-id="${id}"]'); if (!it) return 'no-item'; it.click(); return 'ok'; })()`);
    await sleep(500);
    const st = await U.snap();
    const sess = await U.sessJson();
    const bypassKeys = Object.keys(sess).filter((k) => k.startsWith('omBypass:'));
    const local = await U.E(`chrome.storage.local.get('llmSettings').then((o) => JSON.stringify({ n: (o.llmSettings?.providers || []).length, m: o.llmSettings?.agentBridge?.permissionMode }))`);
    check('重启后：标记没了、档位回「每步审批」、session 里的 omBypass 键全没了',
      !st.bannerShown && st.select === 'default' && bypassKeys.length === 0, { st, bypassKeys });
    check('重启后：对话还在、供应商设置还在（local 存储没动）',
      !!await U.E(`document.querySelector('.om-conv-item[data-conv-id="${id}"]')`) && JSON.parse(local).n === 1, local);
  });

  // ---------- 10. 自动放行下有轮在跑：点标记切回 → 轮停 ----------
  await section('10', '在放行下开始的一轮还在跑：点标记切回 → 轮停（「已停止」）、提示说了本轮已停止', async () => {
    await goto(`${PUB}/goods/detail`);
    await U.newConv();
    await U.enableBypass();
    // 非阻塞发送：慢流要流十几秒，留出点标记的时间窗
    await U.E(`(() => { const i = document.getElementById('om-input'); i.value = '#慢答'; document.getElementById('om-send').click(); return 1; })()`);
    await waitFor(() => U.E(`document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 10000, interval: 150 });
    await U.bannerOff();
    await waitToast(U, TOAST_OFF_STOPPED, 'info');
    const st = await U.snap();
    check('切回后：标记消失、下拉回「每步审批」', !st.bannerShown && st.select === 'default', st);
    // 轮真的停了：显示「已停止」，mock 记到连接中断
    const stopped = await waitFor(async () => {
      const s = await U.E(`[...document.querySelectorAll('#om-messages .om-stopped')].at(-1)?.textContent || ''`);
      return s === '已停止' ? s : null;
    }, { timeout: 10000, interval: 200 });
    const idle = await U.idle();
    const slowReqs = mock.requests.filter((r) => r.messages.some((m) => (m.text || '').includes('#慢答')));
    check('轮停了：显示「已停止」、界面回到空闲、mock 记到连接中断（不再继续跑）',
      stopped === '已停止' && idle && slowReqs.length === 1 && slowReqs[0].aborted === true,
      { stopped, idle, aborted: slowReqs.map((r) => r.aborted) });
    await U.done(await U.answerCount()); // 等收尾链彻底走完
  });

  // ---------- 11. 键盘 ----------
  await section('11', '键盘：焦点落「取消」、Tab 在两钮间转、Esc 等于取消、关后焦点回权限下拉', async () => {
    await U.newConv();
    let st = await U.openConfirm();
    check('打开确认框：焦点落「取消」、role=dialog、aria-modal、aria-labelledby 指着标题',
      st.focus === 'om-bypass-cancel' && st.role === 'dialog' && st.modal === 'true' && st.labelledby === 'om-bypass-title', st);
    await U.key('Tab', 'Tab', 9);
    await sleep(150);
    st = await U.snap();
    check('Tab：焦点到「开启」', st.focus === 'om-bypass-ok', st);
    await U.key('Tab', 'Tab', 9);
    await sleep(150);
    st = await U.snap();
    check('再 Tab：焦点转回「取消」（只在两钮间转）', st.focus === 'om-bypass-cancel', st);
    await U.key('Escape', 'Escape', 27);
    await waitFor(() => U.E(`document.getElementById('om-bypass-confirm').hidden`), { timeout: 3000 });
    st = await U.snap();
    check('Esc 等于取消：框关了、焦点回权限下拉、档位没变', !st.open && st.focus === 'om-perm' && st.select === 'default', st);
  });

  // ---------- 12. Agent 引擎（mock bridge） ----------
  await section('12', 'Agent 引擎：确认框三句逐字、Claude Code≡Codex、发 bridge 的档位随开随关、设置存 bypass 时发 default', async () => {
    // 把 bridge 地址切到 mock bridge（39411），整页重载：新客户端直连
    await U.E(`chrome.storage.local.get('llmSettings').then((o) => { const s = o.llmSettings; s.agentBridge.url = 'ws://127.0.0.1:${BRIDGE_MOCK_PORT}'; return chrome.storage.local.set({ llmSettings: s }); })`);
    await reloadChat();
    await waitFor(() => U.E(`document.querySelectorAll('#om-agent option').length >= 2 && document.getElementById('om-agent').value === 'claude-code'`), { timeout: 15000, interval: 200 });
    await U.newConv();
    await U.setSelect('om-engine', 'agent');
    // Claude Code 的确认框：Agent 四句逐字（第 3 句是内网读写例外，第十六轮起）
    let st = await U.openConfirm();
    check('Agent（Claude Code）确认框：标题逐字、四句说明逐字（例外句只有 Claude Code 有）',
      st.title === TITLE && JSON.stringify(st.lines) === JSON.stringify(CLAUDE_AGENT_LINES), st);
    await U.closeConfirmBy('om-bypass-cancel');
    // Codex：三句，没有例外句
    await U.setSelect('om-agent', 'codex');
    const stCodex = await U.openConfirm();
    check('Codex 的确认框是三句（没有内网例外句）',
      JSON.stringify(stCodex.lines) === JSON.stringify(AGENT_LINES)
      && AGENT_LINES.every((l) => !l.includes('本机') && !l.includes('内网') && !l.includes('例外') && !l.includes('仍然会问你'))
      && JSON.stringify(stCodex.lines) !== JSON.stringify(CLAUDE_AGENT_LINES), stCodex);
    await U.closeConfirmBy('om-bypass-cancel');
    await U.setSelect('om-agent', 'claude-code');
    // 开启 → 发一轮 → bridge 收到 bypassPermissions
    await U.openConfirm();
    await U.okConfirm();
    await waitToast(U, TOAST_ON_AGENT, 'info');
    const n = await U.start('#agent 问好');
    const end = await U.done(n);
    check('agent 轮完成（mock bridge 回答渲染）', end.ok && end.text.includes('agent mock 回答。'), end.text.slice(0, 120));
    check('开启后发 bridge 的 permissionMode 是 bypassPermissions',
      sessionNews.length >= 1 && sessionNews.at(-1).permissionMode === 'bypassPermissions' && sessionNews.at(-1).agentId === 'claude-code',
      sessionNews);
    // 点标记切回 → 再发一轮 → bridge 收到原档位（default）
    await U.bannerOff();
    await waitToast(U, TOAST_OFF, 'info');
    const n2 = await U.start('#agent 再问');
    const end2 = await U.done(n2);
    check('切回后的 agent 轮完成', end2.ok, end2.text.slice(0, 80));
    check('切回后发 bridge 的 permissionMode 回到原档位（default）',
      sessionNews.length >= 2 && sessionNews.at(-1).permissionMode === 'default', sessionNews);
    // 设置存过 bypassPermissions：发 default（读出来当每步审批）
    await U.E(`chrome.storage.local.get('llmSettings').then((o) => { const s = o.llmSettings; s.agentBridge.permissionMode = 'bypassPermissions'; return chrome.storage.local.set({ llmSettings: s }); })`);
    await reloadChat();
    await waitFor(() => U.E(`document.querySelectorAll('#om-agent option').length >= 2`), { timeout: 15000, interval: 200 });
    const selVal = await U.E(`document.getElementById('om-perm').value`);
    check('设置存过 bypassPermissions：聊天下拉显示「每步审批」', selVal === 'default', selVal);
    await U.newConv();
    await U.setSelect('om-engine', 'agent');
    const n3 = await U.start('#agent 第三问');
    const end3 = await U.done(n3);
    check('设置存 bypassPermissions 时的 agent 轮完成', end3.ok, end3.text.slice(0, 80));
    check('设置存 bypassPermissions 时发 bridge 的 permissionMode 是 default（不是 bypass）',
      sessionNews.length >= 3 && sessionNews.at(-1).permissionMode === 'default', sessionNews);
    // 恢复：默认档位与死端口地址（后面小节、以及收尾都不指 mock bridge）
    await U.E(`chrome.storage.local.get('llmSettings').then((o) => { const s = o.llmSettings; s.agentBridge.permissionMode = 'default'; s.agentBridge.url = 'ws://127.0.0.1:39299'; return chrome.storage.local.set({ llmSettings: s }); })`);
  });

  // ---------- 13. 400 宽 / 深色 / 聊天卡 ----------
  await section('13', '400 宽与聊天卡：确认框 / 标记不横向溢出、内容都在视口；截图浅色 / 深色 / 400 / 卡', async () => {
    await chat.send('Emulation.setDeviceMetricsOverride', { width: 400, height: 800, deviceScaleFactor: 1, mobile: false });
    await sleep(500);
    await U.newConv();
    // 400 宽：确认框
    await U.openConfirm();
    let ovf = await U.overflow();
    const inVp = (o, r) => r && r.left >= -1 && r.right <= o.vw + 1 && r.top >= -1 && r.bottom <= o.vh + 1;
    check('400 宽：确认框不横向溢出、整框都在视口内', ovf.box <= 1 && inVp(ovf, ovf.boxRect), ovf);
    await U.E(`document.querySelector('.om-bypass-box')?.scrollIntoView({ block: 'center', behavior: 'instant' })`);
    await sleep(300);
    await shot(chat, 'bypass-confirm-400w.png');
    const bgLight = ovf.boxBg;
    await U.closeConfirmBy('om-bypass-cancel');
    // 深色：同一张确认框
    await chat.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    await sleep(400);
    await U.openConfirm();
    ovf = await U.overflow();
    check('深色模式：确认框背景色随 tokens 变了、仍然不溢出', ovf.boxBg !== bgLight && ovf.box <= 1, { bgLight, dark: ovf.boxBg });
    await shot(chat, 'bypass-confirm-dark.png');
    await U.closeConfirmBy('om-bypass-cancel');
    await chat.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
    await sleep(400);
    // 400 宽：常驻标记。页面级基线：聊天页在 400 宽本身就有一段横向溢出（与 verify-perm-card 的页面级基线同款
    // 处理），这里钉的是「不因标记变宽」（doc 不超过基线）+ 标记自己不横向溢出 + 整条标记都在视口内
    const baseDoc = (await U.overflow()).doc;
    await U.enableBypass();
    ovf = await U.overflow();
    check('400 宽：标记不横向溢出（文字折行）、页面不因它变宽', ovf.banner <= 1 && ovf.doc <= baseDoc + 1 && inVp(ovf, ovf.bannerRect), { baseDoc, ...ovf });
    await shot(chat, 'bypass-banner-400w.png');
    await chat.send('Emulation.clearDeviceMetricsOverride');
    await sleep(400);
    await U.bannerOff();
    // 聊天卡（页内 iframe，默认宽度就是聊天卡尺寸）：确认框 + 标记
    await goto(`${PUB}/goods/detail`);
    const swC = await browser.sw();
    await swC.evaluate(`chrome.tabs.query({ url: '${PUB}/goods/detail' }).then(([t]) => chrome.tabs.sendMessage(t.id, { type: 'om:open-card' })).then(() => 'ok')`);
    swC.close();
    const cardT = await waitFor(async () => (await browser.targets()).find((t) => t.type === 'iframe' && (t.url || '').includes('sidepanel.html')), { timeout: 15000 });
    check('样例页上开出了聊天卡', !!cardT, cardT?.url);
    if (cardT) {
      const card = await connect(cardT.webSocketDebuggerUrl);
      await card.send('Runtime.enable');
      await waitFor(() => card.evaluate(`!!document.getElementById('om-engine')`));
      const CU = ui(card);
      extra.push(CU);
      await CU.newConv();
      await CU.openConfirm();
      const covf = await CU.overflow();
      check('聊天卡尺寸：确认框不横向溢出、整框都在卡的视口内', covf.box <= 1 && inVp(covf, covf.boxRect), covf);
      await sleep(300);
      await shot(src, 'bypass-card-confirm.png');
      await CU.closeConfirmBy('om-bypass-cancel');
      const cbaseDoc = (await CU.overflow()).doc;
      await CU.enableBypass();
      const bovf = await CU.overflow();
      check('聊天卡尺寸：标记不横向溢出、页面不因它变宽', bovf.banner <= 1 && bovf.doc <= cbaseDoc + 1 && inVp(bovf, bovf.bannerRect), { cbaseDoc, ...bovf });
      await sleep(300);
      await shot(src, 'bypass-card-banner.png');
      await CU.bannerOff();
      extra.pop();
      card.close();
    }
  });

  // ---------- 14 (T1) 轮等审批卡时点「开启」 ----------
  await section('14', 'T1：LLM 任务轮正等审批卡时点「开启」——消息区不重画（同一张卡还在）、轮正常收尾', async () => {
    await goto(`${PUB}/goods/detail`);
    await U.newConv();
    const before = await pageHits();
    const n = await U.start('#点编号|1');
    await U.waitCard((x) => !x.redline && /加入购物车/.test(x.detail || ''));
    await U.stashNodes(`window.__t_card = [...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1)`);
    await U.enableBypass();
    const st = await U.snap();
    check('同一张审批卡还在文档里（消息区没被重画）', await U.nodeInDoc('__t_card'), {});
    check('标记出现、下拉显示自动放行、提示是 LLM 那条', st.bannerShown && st.select === 'bypassPermissions', st);
    await waitToast(U, TOAST_ON_LLM, 'info');
    await U.pressCard('允许一次');
    const end = await U.done(n);
    const stoppedNow = await U.E(`[...document.querySelectorAll('#om-messages .om-stopped')].length`);
    check('轮正常收尾：点击执行了、没有「已停止」', end.ok && (await pageHits()) === before + 1 && Number(stoppedNow) === 0, { hits: [before, await pageHits()], stopped: stoppedNow, text: end.text.slice(0, 120) });
    await U.bannerOff(); // 收尾
  });

  // ---------- 15 (T2) 轮等卡时点标记切回 ----------
  await section('15', 'T2：LLM 任务轮正等审批卡时点标记切回——卡还在、这一轮不停、提示不带「本轮已停止」', async () => {
    await goto(`${PUB}/goods/detail`);
    await U.newConv();
    const before = await pageHits();
    const n = await U.start('#点编号|1');
    await U.waitCard((x) => !x.redline && /加入购物车/.test(x.detail || ''));
    await U.stashNodes(`window.__t_card = [...document.querySelectorAll('.om-perm.om-llm-perm')].at(-1)`);
    await U.enableBypass(); // 这一轮是每步审批下开始的（切回不该停它）
    await U.toastCountStart();
    await U.bannerOff();
    check('同一张审批卡还在文档里', await U.nodeInDoc('__t_card'), {});
    const toasts = await U.toastsSeen();
    check('提示是「已切回「每步审批」」，不带「本轮已停止」', toasts.some((x) => x === TOAST_OFF) && !toasts.some((x) => x.includes('正在运行的本轮已停止')), toasts);
    await U.pressCard('允许一次');
    const end = await U.done(n);
    const stoppedNow = await U.E(`[...document.querySelectorAll('#om-messages .om-stopped')].length`);
    check('这一轮没被停：点击执行、没有「已停止」', end.ok && (await pageHits()) === before + 1 && Number(stoppedNow) === 0, { hits: [before, await pageHits()], stopped: stoppedNow });
  });

  // ---------- 16 (T5) 同大类内互换 ----------
  await section('16', 'T5：LLM 任务 ↔ LLM 问答互换——同一大类，确认照常生效（键还在、标记跟着回来）', async () => {
    await U.newConv(); // llm-tools
    const id = await U.activeConvId();
    await U.enableBypass();
    let sess = await U.sessJson();
    check("LLM 任务开启：键值是 'llm'", sess[bypassKeyOf(id)] === 'llm', sess[bypassKeyOf(id)]);
    await U.setSelect('om-engine', 'llm');
    await sleep(400);
    let st = await U.snap();
    sess = await U.sessJson();
    check('切到 LLM 问答（同一大类）：标记照常显示、键还在', st.bannerShown && sess[bypassKeyOf(id)] === 'llm', { st, key: sess[bypassKeyOf(id)] });
    await U.setSelect('om-engine', 'llm-tools');
    await sleep(400);
    st = await U.snap();
    check('切回 LLM 任务：标记和自动放行还在', st.bannerShown && st.select === 'bypassPermissions', st);
    await U.bannerOff(); // 收尾
  });

  // ---------- 17 (T8) 放行下在跑、下拉换档 ----------
  await section('17', 'T8：放行下 #慢答 在跑、下拉换「自动接受编辑」——立刻生效、停轮、提示带「本轮已停止」', async () => {
    await U.newConv();
    const id = await U.activeConvId();
    await U.enableBypass();
    await U.E(`(() => { const i = document.getElementById('om-input'); i.value = '#慢答'; document.getElementById('om-send').click(); return 1; })()`);
    await waitFor(() => U.E(`document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 10000, interval: 150 });
    await U.setSelect('om-perm', 'acceptEdits');
    // change 处理器是异步链（先落档位再停轮删键），setSelect 派发完 change 就返回：
    // 轮询等链路走完再断言，不在半路读存储；断言拆成四条，谁没落定一眼可见
    let last = null;
    await waitFor(async () => {
      const stx = await U.snap();
      const sessx = await U.sessJson();
      // E 表达式里 JSON.stringify 过一层（返回值带引号），parse 回来再比
      const storedRaw = await U.E(`(async () => JSON.stringify((await (${readConvsExpr()})).find((c) => c.id === ${JSON.stringify(id)})?.permissionMode || ''))()`);
      let storedx = '';
      try { storedx = JSON.parse(storedRaw) || ''; } catch { storedx = storedRaw; }
      last = { select: stx.select, banner: stx.bannerShown, stored: storedx, key: sessx[bypassKeyOf(id)] };
      return stx.select === 'acceptEdits' && !stx.bannerShown && storedx === 'acceptEdits' && sessx[bypassKeyOf(id)] === undefined ? 'ok' : null;
    }, { timeout: 8000, interval: 200 }).catch(() => null);
    check('换档生效：下拉停在自动接受编辑', last?.select === 'acceptEdits', last);
    check('换档生效：标记消失', last?.banner === false, last?.banner);
    check('换档生效：会话记录 permissionMode=acceptEdits', last?.stored === 'acceptEdits', last?.stored);
    check('换档生效：session 键删掉', last?.key === undefined, last?.key);
    await waitToast(U, '已切回「自动接受编辑」，正在运行的本轮已停止', 'info');
    const stopped = await waitFor(async () => (await U.E(`[...document.querySelectorAll('#om-messages .om-stopped')].at(-1)?.textContent || ''`)) === '已停止' ? '已停止' : null, { timeout: 10000, interval: 200 });
    const idle = await U.idle();
    check('轮停了：回答带「已停止」、界面回空闲', stopped === '已停止' && idle, { stopped, idle });
    await U.done(await U.answerCount()); // 等收尾链彻底走完
  });

  // ---------- 18 (T10) 关失败 ----------
  await section('18', 'T10：session 键删不掉——点标记提示「没能关掉自动放行，请重试」、标记还在；还原后正常切回', async () => {
    await U.newConv();
    const id = await U.activeConvId();
    await U.enableBypass();
    const patched = await U.E(`(() => {
      try {
        window.__t_origRemove = chrome.storage.session.remove.bind(chrome.storage.session);
        chrome.storage.session.remove = async () => { throw new Error('mock：remove 失败'); };
        return 'ok';
      } catch (e) { return '替换失败：' + e.message; }
    })()`);
    if (patched !== 'ok') { console.log(`T10 跳过：页面里替换 chrome.storage.session.remove 不生效（${patched}）`); await U.bannerOff(); return; }
    try {
      await U.E(`document.getElementById('om-bypass-banner').click()`);
      await waitToast(U, '没能关掉自动放行，请重试', 'error');
      const st = await U.snap();
      const sess = await U.sessJson();
      check('删键失败：标记还在、键还在（界面与存储一致）', st.bannerShown && st.select === 'bypassPermissions' && sess[bypassKeyOf(id)] === 'llm', st);
    } finally {
      await U.E(`(() => { chrome.storage.session.remove = window.__t_origRemove; return 'ok'; })()`);
    }
    await U.bannerOff(); // 还原后再点：正常切回
    const st2 = await U.snap();
    check('还原后再点标记：正常切回', !st2.bannerShown && st2.select === 'default', st2);
  });

  // ---------- 19 (T3) Agent 轮等审批卡时点「开启」 ----------
  await section('19', 'T3：Agent 轮正等审批卡时点「开启」——实时区与卡都还在、拒绝照常送达 mock、轮正常收尾', async () => {
    await useMockBridge();
    try {
      await U.newConv();
      const id = await U.activeConvId();
      await U.setSelect('om-engine', 'agent');
      // rAF 不跑（窗口被盖 / 标签页在后台）会让 agent 实时区永远不 flush：先把标签页与窗口捞回前台
      await chat.send('Page.bringToFront').catch(() => {});
      await chat.send('Browser.getWindowForTarget').then(async (w) => {
        if (w?.windowId != null) await chat.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { windowState: 'normal' } });
      }).catch(() => {});
      const promptsBefore = prompts.length;
      const n = await U.start('#等审批');
      const card = await waitFor(async () => {
        const c = await U.agentCard();
        return c && c.buttons.join(',') === '允许,拒绝' ? c : null;
      }, { timeout: 15000, interval: 150 });
      if (!card) {
        // 诊断：卡片没长出来时把链路每一环的状态打满（整行进日志不截断，throw 里只带短版）。
        // rafAlive：rAF 死没死；stored：落盘的回答内容（有 mock 文本 = applyEvent 跑过，只是没渲染）
        const rafAlive = await U.E(`new Promise((r) => { const t = setTimeout(() => r(0), 800); requestAnimationFrame(() => { clearTimeout(t); r(1); }); })`).catch(() => 'eval失败');
        const storedRaw = await U.E(`(async () => { const c = (await (${readConvsExpr()})).find((c) => c.id === ${JSON.stringify(id)}) || {}; const answers = (c.items || []).filter((i) => i.role === 'assistant'); return JSON.stringify((answers.at(-1) || {}).content || ''); })()`).catch(() => '');
        let stored = ''; try { stored = String(JSON.parse(storedRaw) || ''); } catch { stored = String(storedRaw || ''); }
        const dbg = await U.E(`JSON.stringify({ liveText: (document.querySelector('.om-agent-live')?.textContent || '').slice(0, 80), bodyText: (document.querySelector('.om-body')?.textContent || '').slice(0, 60), stop: !document.getElementById('om-stop').hidden, engine: document.getElementById('om-engine').value, vis: document.visibilityState })`).catch((e) => 'eval失败: ' + e.message);
        console.log('[19-diag] ' + JSON.stringify({
          promptsNew: prompts.slice(promptsBefore).map((t) => t.slice(0, 60)),
          news: sessionNews, conns: conns.length, opsTail: ops.slice(-10), rafAlive, stored: stored.slice(0, 60), page: dbg,
        }));
        throw new Error(`等不到 agent 审批卡（新 prompts=${prompts.length - promptsBefore}, conns=${conns.length}, raf=${rafAlive}, stored=${stored ? '有' : '空'}, 页面=${dbg}）`);
      }
      await U.stashNodes(`window.__t_live = document.querySelector('.om-agent-live'); window.__t_card = [...document.querySelectorAll('.om-agent-live .om-perm')].at(-1)`);
      await U.enableBypass();
      check('.om-agent-live 还在文档里（agent 实时区没被摘走）', await U.nodeInDoc('__t_live'));
      check('审批卡还在文档里', await U.nodeInDoc('__t_card'));
      const st = await U.snap();
      check('标记出现、下拉显示自动放行、提示是 Agent 那条', st.bannerShown && st.select === 'bypassPermissions', st);
      await waitToast(U, TOAST_ON_AGENT, 'info');
      await shot(chat, 'bypass-agent-turn-on.png');
      await U.pressAgentCard('拒绝');
      const end = await U.done(n);
      const stoppedNow = await U.E(`[...document.querySelectorAll('#om-messages .om-stopped')].length`);
      check('拒绝送达 mock（outcome=deny）、轮正常收尾、没有「已停止」',
        end.ok && permOutcomes.some((p) => p.requestId === 'p1' && p.outcome === 'deny') && Number(stoppedNow) === 0,
        { outcomes: permOutcomes, stopped: stoppedNow, text: end.text.slice(0, 100) });
    } finally {
      await useDeadBridge();
    }
  });

  // ---------- 20 (T4) 换引擎大类 ----------
  await section('20', 'T4：换引擎大类——同一份确认不跟过去（Agent 轮不带 bypass），换回原大类确认还有效；反方向同样', async () => {
    await useMockBridge();
    try {
      await U.newConv(); // llm-tools
      const id = await U.activeConvId();
      await U.enableBypass();
      let sess = await U.sessJson();
      check("LLM 任务开启：键值是 'llm'", sess[bypassKeyOf(id)] === 'llm', sess[bypassKeyOf(id)]);
      await U.setSelect('om-engine', 'agent');
      await sleep(400);
      let st = await U.snap();
      check('切到 Agent：标记消失、下拉显示对话自己的档位（每步审批）', !st.bannerShown && st.select === 'default', st);
      const n1 = await U.start('#agent T4 一');
      const end1 = await U.done(n1);
      check('Agent 轮发 bridge 的 permissionMode 是 default（确认没跟过去）',
        end1.ok && sessionNews.at(-1).permissionMode === 'default', sessionNews.at(-1));
      await U.setSelect('om-engine', 'llm-tools');
      await sleep(400);
      st = await U.snap();
      sess = await U.sessJson();
      check('切回 LLM 任务：标记回来、下拉自动放行、键没动', st.bannerShown && st.select === 'bypassPermissions' && sess[bypassKeyOf(id)] === 'llm', st);
      await U.setSelect('om-engine', 'agent');
      await sleep(400);
      const n2 = await U.start('#agent T4 二');
      const end2 = await U.done(n2);
      check('再发一轮 Agent：仍不是 bypass', end2.ok && sessionNews.at(-1).permissionMode === 'default', sessionNews.at(-1));
      // 反方向：Agent 对话开启，切到 LLM 任务，普通操作弹卡
      await goto(`${PUB}/goods/detail`);
      await U.newConv();
      await U.setSelect('om-engine', 'agent');
      const idB = await U.activeConvId();
      await U.enableBypass();
      sess = await U.sessJson();
      check("Agent 对话开启：键值是 'agent'", sess[bypassKeyOf(idB)] === 'agent', sess[bypassKeyOf(idB)]);
      await U.setSelect('om-engine', 'llm-tools');
      await sleep(400);
      st = await U.snap();
      check('切到 LLM 任务：标记消失（大类对不上）', !st.bannerShown && st.select === 'default', st);
      const before = await pageHits();
      const n3 = await U.start('#点编号|1');
      const card = await U.waitCard((x) => !x.redline && /加入购物车/.test(x.detail || ''));
      await U.pressCard('拒绝');
      const end3 = await U.done(n3);
      check('LLM 任务轮弹卡（不是直接放行）', !!card && !card.redline && end3.ok && (await pageHits()) === before, card);
    } finally {
      await useDeadBridge();
    }
  });

  // ---------- 21 (T6) session 键值不是本对话的大类 ----------
  await section('21', 'T6：session 键值不是本对话的大类（直接写 llm / 旧版 true）——一律当没开', async () => {
    await useMockBridge();
    try {
      await U.newConv();
      await U.setSelect('om-engine', 'agent');
      const id = await U.activeConvId();
      await U.E(`chrome.storage.session.set({ ${JSON.stringify(bypassKeyOf(id))}: 'llm' })`);
      await sleep(500); // 存储事件 → 缓存归一 → syncBypassUi
      let st = await U.snap();
      check("Agent 对话上键值 'llm'：标记不出现、下拉每步审批", !st.bannerShown && st.select === 'default', st);
      const n1 = await U.start('#agent T6 一');
      const end1 = await U.done(n1);
      check('Agent 轮发 bridge 的 permissionMode 不是 bypass', end1.ok && sessionNews.at(-1).permissionMode === 'default', sessionNews.at(-1));
      await U.E(`chrome.storage.session.set({ ${JSON.stringify(bypassKeyOf(id))}: true })`);
      await sleep(500);
      st = await U.snap();
      check('键值 true（旧版写法）：同样当没开', !st.bannerShown && st.select === 'default', st);
      const n2 = await U.start('#agent T6 二');
      const end2 = await U.done(n2);
      check('键值 true 时再发一轮：仍不是 bypass', end2.ok && sessionNews.at(-1).permissionMode === 'default', sessionNews.at(-1));
      const sess = await U.sessJson();
      check('true 原样留在存储里（界面当没开，不替用户删）', sess[bypassKeyOf(id)] === true, sess[bypassKeyOf(id)]);
    } finally {
      await useDeadBridge();
    }
  });

  // ---------- 22 (T7) Agent 轮起跑窗口里关自动放行 ----------
  await section('22', 'T7：Agent 轮起跑窗口里点标记切回——prompt 没发出去、「…本轮已停止」恰好一次', async () => {
    await useMockBridge();
    try {
      await U.newConv();
      await U.setSelect('om-engine', 'agent');
      await U.enableBypass();
      delayNewMs = 1500;
      const promptCount0 = prompts.length;
      await U.E(`(() => { const i = document.getElementById('om-input'); i.value = '#agent T7'; document.getElementById('om-send').click(); return 1; })()`);
      // agent 轮没有 om-streaming 类（那只给 LLM 轮的发送钮）；起跑信号是停止钮出现——
      // setStreamingUi(true) 在 session.new 之前，此刻正处 1500ms 窗口内
      await waitFor(() => U.E(`!document.getElementById('om-stop').hidden`), { timeout: 10000, interval: 150 });
      await U.toastCountStart();
      await U.bannerOff();
      const stopped = await waitFor(async () => (await U.E(`[...document.querySelectorAll('#om-messages .om-stopped')].at(-1)?.textContent || ''`)) === '已停止' ? '已停止' : null, { timeout: 12000, interval: 200 });
      const idle = await U.idle();
      const toasts = await U.toastsSeen();
      check('提示「…本轮已停止」恰好出现一次', toasts.filter((x) => x.includes('正在运行的本轮已停止')).length === 1, toasts);
      check('mock 没收到 session.prompt（prompt 没发出去）', prompts.length === promptCount0, { prompts: prompts.length, base: promptCount0 });
      check('轮就地按「已停止」收场、界面回空闲', stopped === '已停止' && idle, { stopped, idle });
      await shot(chat, 'bypass-agent-startup-stop.png');
      delayNewMs = 0;
      const n2 = await U.start('#agent T7b');
      const end2 = await U.done(n2);
      check('延迟恢复后再发一轮：正常收尾', end2.ok, end2.text.slice(0, 80));
      check('再发的轮发 bridge 的档位是 default', sessionNews.at(-1).permissionMode === 'default', sessionNews.at(-1));
    } finally {
      delayNewMs = 0;
      await useDeadBridge();
    }
  });

  // ---------- 23 (S1) Agent 轮在跑，点「停止」 ----------
  await section('23', 'S1：Agent 轮在跑（mock 挂住），点「停止」——cancel 送达、「已停止」、停止钮藏起、发送恢复', async () => {
    await useMockBridge();
    try {
      await U.newConv();
      await U.setSelect('om-engine', 'agent');
      await U.E(`(() => { const i = document.getElementById('om-input'); i.value = '#挂住'; document.getElementById('om-send').click(); return 1; })()`);
      // agent 轮的起跑信号是停止钮出现（om-streaming 类只给 LLM 轮）
      await waitFor(() => U.E(`!document.getElementById('om-stop').hidden`), { timeout: 10000, interval: 150 });
      const cancels0 = cancels.length;
      await U.E(`document.getElementById('om-stop').click()`);
      const stopped = await waitFor(async () => (await U.E(`[...document.querySelectorAll('#om-messages .om-stopped')].at(-1)?.textContent || ''`)) === '已停止' ? '已停止' : null, { timeout: 10000, interval: 200 });
      const stopHidden = await U.E(`document.getElementById('om-stop').hidden`);
      const sendEnabled = await U.E(`!document.getElementById('om-send').disabled`);
      check('cancel 送达 mock、回答「已停止」、停止钮藏起、发送恢复可点',
        cancels.length === cancels0 + 1 && stopped === '已停止' && stopHidden === true && sendEnabled === true, { cancels: cancels.length, stopped, stopHidden, sendEnabled });
      const n2 = await U.start('#agent S1b');
      const end2 = await U.done(n2);
      check('再发一轮：正常收尾', end2.ok, end2.text.slice(0, 80));
    } finally {
      await useDeadBridge();
    }
  });

  // ---------- 24 (S2) 起跑窗口里点「停止」 ----------
  await section('24', 'S2：起跑窗口里点「停止」（session.new 延迟 1500ms）——prompt 没发出去、就地「已停止」', async () => {
    await useMockBridge();
    try {
      await U.newConv();
      await U.setSelect('om-engine', 'agent');
      delayNewMs = 1500;
      const promptCount0 = prompts.length;
      await U.E(`(() => { const i = document.getElementById('om-input'); i.value = '#agent S2'; document.getElementById('om-send').click(); return 1; })()`);
      // agent 轮的起跑信号是停止钮出现（om-streaming 类只给 LLM 轮）；出现时还在 1500ms 窗口内
      await waitFor(() => U.E(`!document.getElementById('om-stop').hidden`), { timeout: 10000, interval: 150 });
      await U.E(`document.getElementById('om-stop').click()`);
      const stopped = await waitFor(async () => (await U.E(`[...document.querySelectorAll('#om-messages .om-stopped')].at(-1)?.textContent || ''`)) === '已停止' ? '已停止' : null, { timeout: 12000, interval: 200 });
      const idle = await U.idle();
      check('mock 没收到 session.prompt、回答「已停止」、界面回空闲',
        prompts.length === promptCount0 && stopped === '已停止' && idle, { prompts: prompts.length, base: promptCount0, stopped, idle });
      delayNewMs = 0;
      const n2 = await U.start('#agent S2b');
      const end2 = await U.done(n2);
      check('延迟恢复后再发一轮：正常收尾', end2.ok, end2.text.slice(0, 80));
    } finally {
      delayNewMs = 0;
      await useDeadBridge();
    }
  });

  // ---------- 25 (S3) 放行下 Agent 轮在跑，点标记 ----------
  await section('25', 'S3：放行下 Agent 轮在跑（mock 挂住），点标记——停轮、cancel 送达、「…本轮已停止」恰好一次', async () => {
    await useMockBridge();
    try {
      await U.newConv();
      await U.setSelect('om-engine', 'agent');
      await U.enableBypass();
      await U.E(`(() => { const i = document.getElementById('om-input'); i.value = '#挂住'; document.getElementById('om-send').click(); return 1; })()`);
      // agent 轮的起跑信号是停止钮出现（om-streaming 类只给 LLM 轮）
      await waitFor(() => U.E(`!document.getElementById('om-stop').hidden`), { timeout: 10000, interval: 150 });
      const cancels0 = cancels.length;
      await U.toastCountStart();
      await U.bannerOff();
      const stopped = await waitFor(async () => (await U.E(`[...document.querySelectorAll('#om-messages .om-stopped')].at(-1)?.textContent || ''`)) === '已停止' ? '已停止' : null, { timeout: 10000, interval: 200 });
      const idle = await U.idle();
      const toasts = await U.toastsSeen();
      check('停了：cancel 送达 mock、「已停止」、提示恰好出现一次',
        cancels.length === cancels0 + 1 && stopped === '已停止' && idle
        && toasts.filter((x) => x.includes('正在运行的本轮已停止')).length === 1, { cancels: cancels.length, stopped, idle, toasts });
      await shot(chat, 'bypass-agent-banner-stop.png');
    } finally {
      await useDeadBridge();
    }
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
  await new Promise((r) => {
    for (const c of wss.clients) c.terminate();
    const t = setTimeout(r, 2000);
    wss.close(() => { clearTimeout(t); r(); });
  });
  web.close();
  await sleep(400);
  // profile 清理做稳（返工 1 / F）：close() 里已 killTree + 等 800ms，这里再给浏览器进程留出
  // 真正退出的时间，然后删不掉就隔一会儿重试几轮；还不行留给系统清临时目录（记一笔，不算失败）
  for (let i = 0; i < 8; i++) {
    try { rmSync(PROFILE, { recursive: true, force: true, maxRetries: 3, retryDelay: 250 }); break; }
    catch { if (i === 7) console.log(`注意：测试 profile 目录没能删掉（留给了系统清理）：${PROFILE}`); else await sleep(600); }
  }
  // 前后必须一样：不一样 = 碰到了用户的 bridge（端口被占 / 被停、协议处理器被换），测试算失败
  const envAfter = await envSnapshot();
  check('39217 监听与 vela-bridge 注册表前后一致（没碰用户的 bridge）', envAfter === envBefore, { before: envBefore, after: envAfter });
}
console.log(`截图目录：${SHOTS}`);
process.exit(summary());
