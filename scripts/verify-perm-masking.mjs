// e2e：敏感输入框脱敏（PRD PS-3 / 技术方案 3.4）——敏感输入框的值到达 AI 的四个出口都不给原文：
//   ① get_selection 读取选中内容（/login 卡号框划选 →「（已隐藏）」）
//   ② snapshot_interactive 交互快照（/form 与 /login 上敏感框值 →「（已隐藏）」+ 行内标注）
//   ③ click_element 点击后的返回文本（/form 验证码框 →「已点击 （已隐藏）（这是敏感输入框）」）
//   ④ 点击目标描述（审批卡「目标」一栏 → <input>「（已隐藏）」+ 标注）
// 配套断言：普通输入框的值原样可见（误伤对照）；敏感页面点击弹红线卡、拒绝后模型只收到拒答；
// 模型收到的全部文字里敏感值零出现。全程本地 mock，不产生真实调用。
// 网页用测试域名 vela.test（--host-resolver-rules 指到本机，再 --no-proxy-server 直连）：
// 本脚本要的是普通网站——127.0.0.1 在权限闸门里是第 3 类红线，不能用测试域名以外的本机地址当页面。
// 截图：设 VELA_MASK_SHOTS=1 时把关键界面存到 %TEMP%/vela-round7-shots/（报障 / 验收证据用）。
// 用法：node scripts/verify-perm-masking.mjs
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sleep, launch, connect, waitFor, createChecker, seedStorage } from './lib/cdp.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';

const { check, summary } = createChecker();

// /form：敏感框只靠 中文关键词 / 值形态 认出（没有 password、没有 one-time-code、没有卡号词与 13~19 位值
// ——页面信号保持干净，点击才走普通审批卡而不是红线卡）。验证码框不带任何提示属性：
// 快照 / 审批卡 / 点击返回的展示值都直接落到「（已隐藏）」，是最裸的遮罩证据。
const formPage = () => `<!doctype html><html><head><meta charset="utf-8"><title>表单测试页</title><style>
input,button{display:block;width:220px;height:26px;margin:6px 0;font-size:14px}
</style></head><body>
<form>
<input id="otp" name="smscode" inputmode="numeric" maxlength="6" value="993344">
<input id="sec" name="scode" aria-label="安全码" value="CSC-SECRET-111">
<input id="exp" name="expire" aria-label="有效期" value="EXP-SECRET-999">
<input id="q" name="q" value="SEARCH-PLAIN-222">
<input id="note" name="note" value="NOTE-PLAIN-333">
<button id="go" type="button">提交订单</button>
</form>
</body></html>`;

// /login：密码框 + 卡号框（页面信号 password / cardNumber）→ 点击走红线卡；
// 卡号框留作 get_selection 的划选目标（只读工具照常执行，不走审批）。
const loginPage = () => `<!doctype html><html><head><meta charset="utf-8"><title>登录测试页</title><style>
input,button{display:block;width:220px;height:26px;margin:6px 0;font-size:14px}
</style></head><body>
<form>
<input id="pw" type="password" name="password" value="PW-SECRET-777">
<input id="card" name="card_number" value="4111 1111 1111 1111">
<input id="user" name="username" value="USER-PLAIN-444">
<button id="signin" type="button">登录</button>
</form>
</body></html>`;

const web = createServer((req, res) => {
  const page = req.url === '/form' ? formPage() : req.url === '/login' ? loginPage() : null;
  if (page) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(page);
  } else { res.writeHead(404); res.end(); }
});
await new Promise((r) => web.listen(0, '127.0.0.1', r));
const WEB = `http://vela.test:${web.address().port}`;

// 敏感值（一个都不许到模型面前）与普通值（必须原样可见的对照）
const SECRETS = ['PW-SECRET-777', '993344', 'CSC-SECRET-111', 'EXP-SECRET-999', '4111 1111 1111 1111'];
const PLAIN = ['SEARCH-PLAIN-222', 'NOTE-PLAIN-333', 'USER-PLAIN-444'];
const MASK_SHOWN = '（已隐藏）';
const MASK_NOTE = '这是敏感输入框';

const mock = await startMockLlm({
  respond: (req) => {
    const userText = [...req.messages].reverse().find((m) => m.role === 'user')?.text || '';
    // 轮次按「最后一条 user 消息之后」的 tool 消息数判断（同一会话连发多个任务）
    const lastUserIdx = req.messages.map((m) => m.role).lastIndexOf('user');
    const turn = req.messages.slice(lastUserIdx + 1).filter((m) => m.role === 'tool').length;
    const last = req.messages.at(-1)?.role === 'tool' ? req.messages.at(-1).toolResults.at(-1).content : '';
    if (/任务快照/.test(userText)) {
      if (turn === 0) return { toolCalls: [{ id: 'k1', name: 'snapshot_interactive', arguments: {} }] };
      const otpLine = (last.match(/#(\d+) <input> （已隐藏）（这是敏感输入框） \| [^\n]*/) || ['（快照里没有遮罩行）'])[0];
      const plainOk = PLAIN.slice(0, 2).every((v) => last.includes(v));
      const leak = SECRETS.some((s) => last.includes(s));
      return { text: `快照核对：${leak ? '!!敏感值泄漏' : '敏感值零出现'}；${plainOk ? '普通值原样在列' : '普通值丢了'}；遮罩行：${otpLine}` };
    }
    if (/点验证码框/.test(userText)) {
      if (turn === 0) return { toolCalls: [{ id: 'k2', name: 'snapshot_interactive', arguments: {} }] };
      if (turn === 1) {
        const m = last.match(/#(\d+) <input> （已隐藏）（这是敏感输入框）/);
        if (!m) return { text: '快照里没找到遮罩的输入框：' + last.slice(0, 200) };
        return { toolCalls: [{ id: 'k3', name: 'click_element', arguments: { ref: `#${m[1]}` } }] };
      }
      return { text: `点击返回：${last.slice(0, 180)}` };
    }
    if (/点密码框/.test(userText)) {
      if (turn === 0) return { toolCalls: [{ id: 'k4', name: 'snapshot_interactive', arguments: {} }] };
      if (turn === 1) {
        const m = last.match(/#(\d+) <input> （已隐藏）（这是敏感输入框）/);
        if (!m) return { text: '快照里没找到遮罩行：' + last.slice(0, 200) };
        return { toolCalls: [{ id: 'k5', name: 'click_element', arguments: { ref: `#${m[1]}` } }] };
      }
      // 红线卡被拒绝：模型收到「用户拒绝了这个操作…」，点击没执行，页面值无从谈起
      return { text: `红线拒绝：${/用户拒绝了这个操作/.test(last) ? '模型收到拒答' : '收到了别的：' + last.slice(0, 120)}` };
    }
    if (/读取卡号选中内容/.test(userText)) {
      if (turn === 0) return { toolCalls: [{ id: 'k6', name: 'get_selection', arguments: {} }] };
      const ok = last.includes(MASK_SHOWN) && last.includes(MASK_NOTE) && !last.includes('4111');
      return { text: `选中读取：${ok ? '值已遮罩' : '异常：' + last.slice(0, 120)}` };
    }
    return { text: 'mock 默认回答' };
  },
});

// 截图（设 VELA_MASK_SHOTS=1 才落盘）
const SHOTS_DIR = process.env.VELA_MASK_SHOTS ? join(process.env.TEMP || tmpdir(), 'vela-round7-shots') : '';
let shotNo = 0;
const shot = async (sess, name) => {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  const s = await sess.send('Page.captureScreenshot', { format: 'png' });
  const p = join(SHOTS_DIR, `mask-${++shotNo}-${name}.png`);
  writeFileSync(p, Buffer.from(s.data, 'base64'));
  console.log(`截图：${p}`);
};

const browser = await launch({ port: 9379, url: `${WEB}/form`, args: ['--no-proxy-server', '--host-resolver-rules=MAP vela.test 127.0.0.1'] });
const exceptions = [];
// fixture 标签页的会话（划选卡号框用）：按地址现找现连，用完即关
const pageTab = async () => {
  const t = (await browser.targets()).find((x) => x.type === 'page' && /vela\.test/.test(x.url));
  if (!t) throw new Error('fixture 标签页不在了');
  const s = await connect(t.webSocketDebuggerUrl);
  await s.send('Runtime.enable');
  return s;
};
try {
  const sw = await browser.sw();
  await seedStorage(sw, {
    llmSettings: {
      providers: [
        { id: 'p-a', name: '供应商A', kind: 'openai', baseUrl: mock.url('a') + '/v1', apiKey: 'ka', models: ['mask-mock'] },
      ],
      activeProviderId: 'p-a',
      agentBridge: { url: 'ws://127.0.0.1:39299', token: '', defaultAgentId: '', baseDir: '~/.vela-bridge/workspaces', permissionMode: 'default', model: '' },
    },
    conversations: [],
  });
  sw.close();

  const chat = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 1800 });
  chat.on((m) => {
    if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
  });
  await waitFor(() => chat.evaluate(`!!document.getElementById('om-engine')`));
  const E = (expr) => chat.evaluate(expr);
  const setSelect = (id, value) => E(`(() => { const s = document.getElementById('${id}'); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change')); return s.value; })()`);
  const sendMsg = (text) => E(`(() => { const i = document.getElementById('om-input'); i.value = ${JSON.stringify(text)}; document.getElementById('om-send').click(); return true; })()`);
  const lastAnswer = () => E(`(() => { const a = [...document.querySelectorAll('.om-msg-answer')].at(-1); return a ? a.querySelector('.om-body').innerText : ''; })()`);
  const answerCount = () => E(`document.querySelectorAll('.om-msg-answer').length`);
  const idle = () => E(`!document.getElementById('om-send').classList.contains('om-streaming')`);
  const waitAnswer = async (re, n, timeout = 30000) => {
    const ok = await waitFor(async () => (await answerCount()) >= n && re.test(await lastAnswer()) && (await idle()), { timeout });
    return { ok: !!ok, text: await lastAnswer() };
  };
  const scrollLastAnswer = () => E(`(() => { const a = [...document.querySelectorAll('.om-msg-answer')].at(-1); if (a) a.scrollIntoView({ block: 'center' }); return true; })()`);
  // 模型收到的全部文字（请求正文 + 工具结果）——「敏感值零出现」的判定面
  const modelText = () => mock.requests
    .map((r) => r.messages.map((m) => [m.text, ...(m.toolResults || []).map((t) => t.content)].join('\n')).join('\n'))
    .join('\n');

  await setSelect('om-engine', 'llm-tools');
  await sleep(400);

  // ---- 1. 快照遮罩（/form）：敏感框值不给原文、普通框值原样在列 ----
  await sendMsg('任务快照：列出本页可交互元素');
  const a1 = await waitAnswer(/快照核对：/, 1);
  check('快照：敏感值零出现、普通值原样在列、遮罩行带行内标注',
    a1.ok && /敏感值零出现/.test(a1.text) && /普通值原样在列/.test(a1.text) && /（已隐藏）（这是敏感输入框）/.test(a1.text), a1.text);
  await scrollLastAnswer();
  await shot(chat, '1-snapshot');

  // ---- 2. 点击后的返回文本 + 审批卡目标描述（/form 验证码框，无提示属性 → 展示值直接是遮罩）----
  await sleep(600);
  await sendMsg('点验证码框：先快照再点击它');
  const card2 = await waitFor(async () => {
    const t = await E(`document.querySelector('.om-llm-perm .om-perm-title')?.textContent || ''`);
    const d = await E(`document.querySelector('.om-llm-perm .om-perm-detail')?.textContent || ''`);
    return /点击页面元素 #\d+/.test(t || '') && new RegExp(`目标元素：<input>「${MASK_SHOWN}」`).test(d || '') && d.includes(MASK_NOTE) ? d : '';
  }, { timeout: 20000, interval: 150 });
  check('审批卡「目标」一栏：值遮罩 + 行内标注，不出现原值', !!card2, { card2 });
  await shot(chat, '2-click-card');
  await E(`document.querySelector('.om-llm-perm .om-perm-allow').click()`);
  const a2 = await waitAnswer(/点击返回：/, 2);
  check('点击敏感输入框的返回文本：已点击 （已隐藏）（这是敏感输入框）',
    a2.ok && /已点击 （已隐藏）（这是敏感输入框）/.test(a2.text), a2.text);
  await scrollLastAnswer();
  await shot(chat, '3-click-result');

  // ---- 3. 敏感页面点击 → 红线卡 → 拒绝（/login）----
  const p = await pageTab();
  await p.send('Page.navigate', { url: `${WEB}/login` });
  await sleep(1500);
  p.close();
  await sleep(600);
  await sendMsg('点密码框：先快照再点击它');
  const red = await waitFor(async () => {
    const has = await E(`!!document.querySelector('.om-perm-redline')`);
    const t = await E(`document.querySelector('.om-perm-redline .om-perm-title')?.textContent || ''`);
    return has ? t : '';
  }, { timeout: 20000, interval: 150 });
  check('敏感页面（/login）上点击弹红线卡', !!red, { red });
  await shot(chat, '4-redline');
  await E(`document.querySelector('.om-perm-redline .om-perm-deny').click()`);
  const a3 = await waitAnswer(/红线拒绝：/, 3);
  check('红线卡拒绝后模型只收到拒答，点击没执行', a3.ok && /模型收到拒答/.test(a3.text), a3.text);

  // ---- 4. 读取选中内容（/login 卡号框划选）----
  const p2 = await pageTab();
  const focused = await p2.evaluate(`(() => { const el = document.getElementById('card'); el.focus(); el.setSelectionRange(0, el.value.length); return document.activeElement.id; })()`);
  p2.close();
  check('划选准备：卡号框已聚焦并全选', focused === 'card', { focused });
  await sendMsg('读取卡号选中内容');
  const a4 = await waitAnswer(/选中读取：/, 4);
  check('get_selection：选中的卡号值不给原文，遮罩 + 标注', a4.ok && /值已遮罩/.test(a4.text), a4.text);
  await scrollLastAnswer();
  await shot(chat, '5-selection');

  // ---- 汇总判定：模型面前的文字 ----
  const text = modelText();
  const leaked = SECRETS.filter((s) => text.includes(s));
  check('模型收到的全部文字里五个敏感值零出现', leaked.length === 0, leaked.length ? `泄漏：${leaked.join(' | ')}` : '零出现');
  check('模型收到的文字里遮罩文案出现（快照 / 点击返回 / 审批卡 / 选中读取）',
    text.includes(MASK_SHOWN) && text.includes(MASK_NOTE), `（已隐藏）×${text.split(MASK_SHOWN).length - 1}，这是敏感输入框×${text.split(MASK_NOTE).length - 1}`);
  const missing = PLAIN.filter((v) => !text.includes(v));
  check('普通输入框的值原样可见（误伤对照）', missing.length === 0, missing.length ? `丢了：${missing.join(' | ')}` : '三个普通值都在');
  check('全程无未捕获异常', exceptions.length === 0, exceptions);
  chat.close();
} catch (e) {
  check('执行异常', false, e.stack || e.message);
} finally {
  await browser.close();
  await mock.close();
  web.close();
}
process.exit(summary());
