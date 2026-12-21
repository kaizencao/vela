// e2e：⌘K 命令面板（第二十八轮）。
// 覆盖：Ctrl+K 呼出、空态分节（8 动作 + 最近会话）、子串过滤、↑↓ 循环导航、
// Enter 执行（导出 / 会话切换 / 引擎循环 / 权限档循环 + 自动放行确认框）、
// Esc 分层（面板先关、关闭后交还既有处理）、同键 toggle、当前会话条目可执行重进无副作用、
// 流式期间呼出 / 过滤 / 关闭不重画消息区（DOM 探针）、流式期间新对话走既有守卫不新建、
// 页面无未捕获异常。
// 验收截图：VELA_R28_SHOTS=1 时顺带存 4 张到 %TEMP%\vela-r28-shots\
// （亮色动作模式 / 暗色会话模式 / 360px / 流式期间呼出）——仿 verify-perm-masking 的
// VELA_MASK_SHOTS 门，默认不写文件。
// 用法：node scripts/verify-command-palette.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { launch, sleep, waitFor, createChecker, seedStorage } from './lib/cdp.mjs';
import { startMockLlm } from './lib/mock-llm.mjs';

const { check, summary } = createChecker();
const SHOTS = join(tmpdir(), 'vela-r28-shots');
const WANT_SHOTS = !!process.env.VELA_R28_SHOTS;
const STREAM_ANSWER = '流式回答正文。'.repeat(50); // ~50 块 × 40ms ≈ 2 秒，够面板一轮操作

const mock = await startMockLlm({ respond: () => ({ text: STREAM_ANSWER, chunkDelayMs: 40 }) });
const browser = await launch({ port: 9341 }); // 与既有脚本错开
const exceptions = [];
try {
  const sw = await browser.sw();
  await seedStorage(sw, {
    llmSettings: {
      providers: [{ id: 'p-a', name: '供应商A', kind: 'openai', baseUrl: mock.url('a') + '/v1', apiKey: 'ka', models: ['same-model'] }],
      activeProviderId: 'p-a',
      // bridge 指向死端口：本测试只走 LLM，不受本机 bridge 状态影响
      agentBridge: { url: 'ws://127.0.0.1:39299', token: '', defaultAgentId: '', baseDir: '~/.vela-bridge/workspaces', permissionMode: 'default', model: '' },
    },
    conversations: [
      {
        id: 'conv:pa', title: '翻译项目讨论', engine: 'llm', llmMode: 'chat', llmProviderId: 'p-a', llmModel: 'same-model', createdAt: 1000, updatedAt: 1000,
        items: [{ id: 'msg:pa-q', type: 'question', content: '翻译项目从哪开始？', createdAt: 1000, parentItemId: '' }],
      },
      {
        id: 'conv:pb', title: '周末计划', engine: 'llm', llmMode: 'chat', createdAt: 500, updatedAt: 500,
        items: [{ id: 'msg:pb-q', type: 'question', content: '周末去哪？', createdAt: 500, parentItemId: '' }],
      },
      {
        id: 'conv:pc', title: 'API 设计评审', engine: 'llm', llmMode: 'chat', createdAt: 300, updatedAt: 300,
        items: [{ id: 'msg:pc-q', type: 'question', content: '评审要点？', createdAt: 300, parentItemId: '' }],
      },
    ],
  });
  sw.close();

  const tab = await browser.openTab(`chrome-extension://${browser.extId}/src/chatpage/chat.html`, { wait: 1800 });
  await tab.send('Log.enable');
  tab.on((m) => {
    if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text);
  });
  await waitFor(() => tab.evaluate(`!!document.querySelector('.om-conv-item')`), { timeout: 8000 });
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 980, height: 820, deviceScaleFactor: 1, mobile: false });

  // ---- 键助手：呼出走 document 级 hook；面板内按键打在聚焦的输入框上（真实路径） ----
  const ctrlK = () => tab.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })) && 1`);
  const pressIn = (keyName) => tab.evaluate(`document.querySelector('.om-cmdk-input').dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(keyName)}, bubbles: true, cancelable: true })) && 1`);
  const escDoc = () => tab.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) && 1`);
  const typeIn = (text) => tab.evaluate(`(() => { const i = document.querySelector('.om-cmdk-input'); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
  const paletteOpen = () => tab.evaluate(`!document.querySelector('.om-cmdk-mask')?.hidden`);
  const selIdx = () => tab.evaluate(`[...document.querySelectorAll('.om-cmdk-item')].findIndex((n) => n.classList.contains('om-selected'))`);
  const labels = () => tab.evaluate(`[...document.querySelectorAll('.om-cmdk-item .om-cmdk-item-label')].map((n) => n.textContent)`);
  const activeConv = () => tab.evaluate(`document.querySelector('.om-conv-item.om-active')?.dataset.convId`);
  const shot = async (name) => {
    if (!WANT_SHOTS) return;
    mkdirSync(SHOTS, { recursive: true });
    const r = await tab.send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(join(SHOTS, name), Buffer.from(r.data, 'base64'));
    console.log('已存 ' + join(SHOTS, name));
  };

  // 1. Ctrl+K 呼出：输入框自动聚焦 + 空态分节（动作 8 + 最近会话 3，动作节在前）
  await ctrlK();
  check('Ctrl+K 呼出面板', await paletteOpen());
  check('输入框自动聚焦', await tab.evaluate(`document.activeElement === document.querySelector('.om-cmdk-input')`));
  const st = await tab.evaluate(`(() => {
    const mask = document.querySelector('.om-cmdk-mask');
    return {
      role: mask.querySelector('.om-cmdk-panel')?.getAttribute('role'),
      aria: mask.querySelector('.om-cmdk-panel')?.getAttribute('aria-label'),
      secs: [...mask.querySelectorAll('.om-cmdk-sec')].map((s) => s.textContent),
      n: mask.querySelectorAll('.om-cmdk-item').length,
      badges: [...new Set([...mask.querySelectorAll('.om-cmdk-item-badge')].map((b) => b.textContent))],
      hint: mask.querySelector('.om-cmdk-hint')?.textContent || '',
    };
  })()`);
  check('role=dialog aria-label=命令面板', st.role === 'dialog' && st.aria === '命令面板', `${st.role}/${st.aria}`);
  check('空态两节：动作 + 最近会话', st.secs.join(',') === '动作,最近会话', st.secs.join(','));
  check('8 动作 + 3 会话', st.n === 11, `n=${st.n}`);
  check('徽标含 动作/会话/当前（当前会话排最近）', st.badges.join(',') === '动作,当前,会话', st.badges.join(','));
  check('底部提示行 ↑↓/Enter/Esc', /↑↓ 选择 · Enter 执行 · Esc 关闭/.test(st.hint), st.hint);
  check('首项默认高亮', await selIdx() === 0 && await tab.evaluate(`document.querySelector('.om-cmdk-item')?.getAttribute('aria-selected')`) === 'true');
  await shot('vela-r28-1-light-actions.png');

  // 2. 键盘导航：↓×2、↑ 循环回绕、↓ 回首
  await pressIn('ArrowDown'); await pressIn('ArrowDown');
  check('↓×2 高亮第 3 项', await selIdx() === 2, `idx=${await selIdx()}`);
  await pressIn('ArrowUp'); await pressIn('ArrowUp'); await pressIn('ArrowUp');
  check('↑ 首项回绕到末项', await selIdx() === 10, `idx=${await selIdx()}`);
  await pressIn('ArrowDown');
  check('↓ 末项回绕回首项', await selIdx() === 0, `idx=${await selIdx()}`);

  // 3. 过滤 + Enter 执行导出（先关面板再走既有导出处理）
  await typeIn('导出');
  check('过滤只剩导出动作', (await labels()).join(',') === '导出当前对话', (await labels()).join(','));
  await pressIn('Enter');
  check('Enter 后面板已关', !(await paletteOpen()));
  check('导出弹层打开（既有处理）', await tab.evaluate(`!document.querySelector('.om-export-pop').hidden`));
  await tab.evaluate(`document.body.click()`); // 点外关导出层
  await sleep(200);

  // 4. 过滤会话 + Enter 切换（焦点回 composer）
  await ctrlK();
  await typeIn('周末');
  check('会话子串过滤出周末计划', (await labels()).join(',') === '周末计划', (await labels()).join(','));
  await pressIn('Enter');
  check('切到周末计划会话', await activeConv() === 'conv:pb');
  check('切换后面板已关', !(await paletteOpen()));
  check('切换后焦点回 composer', await tab.evaluate(`document.activeElement === document.getElementById('om-input')`));

  // 5. 当前会话条目可执行：重进无副作用（徽标「当前」）
  await ctrlK();
  await typeIn('周末');
  check('当前会话徽标「当前」', await tab.evaluate(`document.querySelector('.om-cmdk-item .om-cmdk-item-badge')?.textContent`) === '当前');
  const msgN0 = await tab.evaluate(`document.querySelectorAll('.om-msg').length`);
  await pressIn('Enter');
  await sleep(300);
  check('重进当前会话无副作用', await activeConv() === 'conv:pb'
    && await tab.evaluate(`document.querySelectorAll('.om-msg').length`) === msgN0);
  check('重进后面板已关', !(await paletteOpen()));

  // 6. Esc 分层：面板开着 Esc 关面板 + 焦点回 composer；关闭后 Esc 不拦
  await ctrlK();
  await pressIn('Escape');
  check('Esc 关面板', !(await paletteOpen()));
  check('Esc 后焦点回 composer', await tab.evaluate(`document.activeElement === document.getElementById('om-input')`));
  await escDoc();
  check('关闭后再按 Esc 无副作用', !(await paletteOpen()));
  // 同键 toggle：开着再按 Ctrl+K = 关
  await ctrlK();
  await ctrlK();
  check('再按 Ctrl+K 关闭（同键 toggle）', !(await paletteOpen()));

  // 7. 暗色会话模式截图（深浅色全走 token，无独立暗色样式）
  await ctrlK();
  await typeIn('评审');
  await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
  await sleep(400);
  await shot('vela-r28-2-dark-convs.png');
  await tab.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await sleep(200);

  // 8. 360px 可用（全宽覆盖层 + 内边距，不挤按钮）
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 740, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  await shot('vela-r28-3-360px.png');
  await tab.send('Emulation.setDeviceMetricsOverride', { width: 980, height: 820, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  await pressIn('Escape'); // 关面板，进流式段
  await sleep(200);

  // 9. 流式期间呼出 / 过滤 / 关闭不重画消息区（DOM 探针：renderMessages 会整列重建，探针必掉）
  const n0 = mock.requests.length;
  await tab.evaluate(`(() => { const i = document.getElementById('om-input'); i.value = '流式问题'; document.getElementById('om-send').click(); return 1; })()`);
  await waitFor(() => tab.evaluate(`document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 15000 });
  const probeN = await tab.evaluate(`(() => { const ns = [...document.querySelectorAll('.om-msg')]; ns.forEach((n, i) => n.dataset.probe = 'p' + i); return ns.length; })()`);
  await ctrlK();
  check('流式期间可呼出', await paletteOpen());
  await shot('vela-r28-4-streaming.png');
  await typeIn('设置'); // 过滤重画的是面板自己的列表
  check('流式期间过滤正常', (await labels()).join(',') === '打开设置', (await labels()).join(','));
  await pressIn('Escape');
  const probeAfter = await tab.evaluate(`[...document.querySelectorAll('.om-msg[data-probe]')].map((n) => n.dataset.probe).join(',')`);
  const stillStreaming = await tab.evaluate(`document.getElementById('om-send').classList.contains('om-streaming')`);
  check('呼出/过滤/关闭不重画消息区（探针原样）', probeAfter === Array.from({ length: probeN }, (_, i) => 'p' + i).join(','), probeAfter);
  check('流式未被面板打断', stillStreaming);

  // 10. 流式期间执行「新对话」：既有 handler 的流式守卫原样生效（面板只是同一入口）
  const convN = await tab.evaluate(`document.querySelectorAll('.om-conv-item').length`);
  await ctrlK(); await typeIn('新对话'); await pressIn('Enter');
  await sleep(400);
  check('流式期间新对话走既有守卫不新建', await tab.evaluate(`document.querySelectorAll('.om-conv-item').length`) === convN
    && await activeConv() === 'conv:pb');
  check('面板已关', !(await paletteOpen()));
  await waitFor(() => tab.evaluate(`!document.getElementById('om-send').classList.contains('om-streaming')`), { timeout: 20000 });
  await sleep(400);
  check('流式正常收尾（mock 收到请求）', mock.requests.length > n0);

  // 11. 动作：切换引擎（循环下一档 + change 同路径；放在流式段之后，不干扰前面的 chat 流式）
  await ctrlK(); await typeIn('引擎');
  check('过滤出切换引擎', (await labels()).join(',') === '切换引擎', (await labels()).join(','));
  await pressIn('Enter');
  await sleep(400);
  check('引擎循环 llm → llm-tools', await tab.evaluate(`document.getElementById('om-engine').value`) === 'llm-tools');

  // 12. 动作：切换权限档——先到自动接受编辑，再到自动放行弹既有确认框（面板先关）
  await ctrlK(); await typeIn('权限');
  check('过滤出切换权限档', (await labels()).join(',') === '切换权限档', (await labels()).join(','));
  await pressIn('Enter');
  await sleep(300);
  check('权限档循环 default → acceptEdits', await tab.evaluate(`document.getElementById('om-perm').value`) === 'acceptEdits');
  await ctrlK(); await typeIn('权限'); await pressIn('Enter'); // exec 后查询清空，重新输入
  await sleep(400);
  check('选到自动放行弹既有确认框', await tab.evaluate(`!document.getElementById('om-bypass-confirm').hidden`));
  check('面板先关再弹确认', !(await paletteOpen()));
  check('确认框焦点落「取消」（既有流程原样）', await tab.evaluate(`document.activeElement === document.getElementById('om-bypass-cancel')`));
  await escDoc(); // Esc 关确认框——面板已关不拦，既有 Esc 处理照常工作
  check('Esc 关确认框（分层交还既有处理）', await tab.evaluate(`document.getElementById('om-bypass-confirm').hidden`));
  check('未绕过确认：档位仍是 acceptEdits', await tab.evaluate(`document.getElementById('om-perm').value`) === 'acceptEdits');

  check('页面无未捕获异常', exceptions.length === 0, exceptions.join(' | ').slice(0, 200));
} catch (e) {
  check('执行异常', false, e.stack || e.message);
} finally {
  await browser.close();
  try { await mock.close(); } catch { /* 已关 */ }
}
process.exit(summary());
