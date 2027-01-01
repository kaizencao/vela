// 自动放行下的内网红线钩子自测：node claude-hook.test.js（node:test，不开浏览器、不连 bridge）。
// 覆盖：private-address 双侧同源（字节一致）、地址抽取样例集、钩子挂载条件与选项形状、
// 钩子四种收场、红线审批的 180 秒时限与撤卡（可注入短时限）、事件可选字段与旧前端兼容。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

import { createHub, REDLINE_TIMEOUT_MS, REDLINE_TIMEOUT_TEXT, PERMISSION_TIMEOUT_MS } from './turn.js';
import {
  extractPrivateAddresses,
  wantsPrivateAddressHook,
  bypassHookOptions,
  preToolUseHook,
  REDLINE_HOOK_TIMEOUT_SEC,
  REDLINE_REASON,
  REDLINE_DENY_MESSAGES,
} from './agents/claude.js';
import { applyEvent, createTurnState } from '../src/agent/render.js';

const HERE = dirname(fileURLToPath(import.meta.url));

// ---------- 规则只写一份：bridge 的副本与扩展侧逐字节相同 ----------

test('bridge/private-address.js 与 src/perm/private-address.js 逐字节相同', () => {
  const a = readFileSync(join(HERE, '..', 'src', 'perm', 'private-address.js'));
  const b = readFileSync(join(HERE, 'private-address.js'));
  assert.ok(a.equals(b), '两侧文件字节不一致——改规则要两侧同步改（或跑复制命令）');
});

// ---------- 地址抽取 ----------

test('抽取：任务样例集里的本机 / 内网地址全部命中', () => {
  for (const text of [
    'curl http://192.168.1.10/',
    'fetch https://10.0.0.5:8443/x',
    'start localhost:3000',
    'ping 127.0.0.1',
    'curl [::1]:8080/',
    'ssh 10.1.2.3',
    'net use z: \\\\192.168.1.9\\共享',
    '打开 http://127.0.0.1:3000/api 看看',
    '读 file://file-server/docs 合同',
  ]) {
    const matched = extractPrivateAddresses({ command: text });
    assert.ok(matched.length >= 1, `应命中：${text}（得到 ${JSON.stringify(matched)}）`);
  }
});

test('抽取：普通命令一个都不命中（不误伤日常操作）', () => {
  for (const text of [
    'git status',
    'git commit -m "fix: bump version 1.2.3"',
    'npm install ws',
    'echo hello world',
    'ls -la src/',
    'node index.js',
    'curl https://example.com/api',
    'curl -sL https://www.anthropic.com/news | head -20',
    'grep -rn "TODO" src/',
    'sed "s|//old|//new|" file.txt',
    'dir C:\\Users\\me\\docs',
    'open https://example.com:8080/page',
  ]) {
    const matched = extractPrivateAddresses({ command: text });
    assert.deepEqual(matched, [], `不应命中：${text}（得到 ${JSON.stringify(matched)}）`);
  }
});

test('抽取：地址形参数整个值直接判；嵌套对象 / 数组照走；去重', () => {
  assert.deepEqual(extractPrivateAddresses({ url: 'http://192.168.1.10/admin' }), ['http://192.168.1.10/admin']);
  assert.deepEqual(extractPrivateAddresses({ host: '192.168.1.10', port: 8080 }), ['192.168.1.10']);
  assert.deepEqual(extractPrivateAddresses({ url: 'https://example.com/page' }), [], '公网网址不命中');
  assert.deepEqual(extractPrivateAddresses({ endpoint: 'example.com' }), [], '裸公网域名不命中');
  // 嵌套：options.headers 里藏着内网地址
  assert.ok(extractPrivateAddresses({ command: 'curl', options: { headers: { referer: 'http://10.0.0.5/x' } } }).length === 1);
  // 同一地址出现两次只留一条
  assert.deepEqual(extractPrivateAddresses({ command: 'ping 127.0.0.1 && ping 127.0.0.1' }), ['127.0.0.1']);
  // 空参 / 非字符串值不炸
  assert.deepEqual(extractPrivateAddresses(undefined), []);
  assert.deepEqual(extractPrivateAddresses({ n: 123, b: true, nil: null }), []);
});

// ---------- 钩子挂载：只有 Claude Code + 自动放行 ----------

test('挂载条件：bypassPermissions 才挂，每步审批 / 默认 / 空档不挂', () => {
  assert.equal(wantsPrivateAddressHook({ permissionMode: 'bypassPermissions' }), true);
  assert.equal(wantsPrivateAddressHook({ permissionMode: 'acceptEdits' }), false);
  assert.equal(wantsPrivateAddressHook({ permissionMode: 'default' }), false);
  assert.equal(wantsPrivateAddressHook({ permissionMode: '' }), false);
  assert.equal(wantsPrivateAddressHook({}), false);
  assert.equal(wantsPrivateAddressHook(undefined), false);
});

test('钩子选项形状：matcher 全量、timeout 300 秒、可注入覆盖', () => {
  const turnSignal = new AbortController().signal;
  const o = bypassHookOptions({ onPermission: async () => 'allow', turnSignal });
  assert.deepEqual(Object.keys(o), ['hooks']);
  const list = o.hooks.PreToolUse;
  assert.equal(list.length, 1);
  assert.equal(list[0].matcher, '*');
  assert.equal(list[0].timeout, REDLINE_HOOK_TIMEOUT_SEC);
  assert.equal(REDLINE_HOOK_TIMEOUT_SEC, 300);
  assert.equal(typeof list[0].hooks[0], 'function');
  const o2 = bypassHookOptions({ onPermission: async () => 'allow', turnSignal, timeoutSec: 5 });
  assert.equal(o2.hooks.PreToolUse[0].timeout, 5);
});

// ---------- 钩子四种收场 ----------

const REDLINE_INPUT = { tool_name: 'WebFetch', tool_input: { url: 'http://192.168.1.10/admin' } };

test('钩子收场①：参数没有本机 / 内网地址 → 空对象（CLI 不可见），不进审批', async () => {
  let asked = 0;
  const hook = preToolUseHook({ onPermission: async () => { asked += 1; return 'allow'; } });
  const r = await hook({ tool_name: 'Bash', tool_input: { command: 'git status' } }, 't1', {});
  assert.deepEqual(r, {});
  assert.equal(asked, 0);
});

test('R2-06②：onToolUse 带 (toolUseID, toolName)——交付槽关联方据此只对页面工具 arm', async () => {
  const seen = [];
  const hook = preToolUseHook({ onPermission: async () => 'allow', onToolUse: (id, name) => { seen.push([id, name]); } });
  await hook({ tool_name: 'WebFetch', tool_input: { url: 'https://vela.test/a' } }, 'tu-a', {});
  await hook({ tool_name: 'mcp__vela-page__page_click', tool_input: { ref: '#1' } }, 'tu-b', {});
  assert.deepEqual(seen, [['tu-a', 'WebFetch'], ['tu-b', 'mcp__vela-page__page_click']], 'onToolUse 第二参带 tool_name（页面工具甄别的依据）');
});

test('钩子收场②：命中 → 走审批并等结论；允许 → 放行，事件字段齐全', async () => {
  const seen = [];
  const hook = preToolUseHook({ onPermission: async (req) => { seen.push(req); return 'allow'; } });
  const r = await hook(REDLINE_INPUT, 't2', {});
  assert.equal(seen.length, 1);
  assert.equal(seen[0].title, 'WebFetch');
  assert.equal(seen[0].redLine, true);
  assert.deepEqual(seen[0].matched, ['http://192.168.1.10/admin']);
  assert.equal(seen[0].reason, REDLINE_REASON);
  assert.equal(seen[0].detail, 'http://192.168.1.10/admin');
  assert.equal(r.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(r.hookSpecificOutput.permissionDecision, 'allow');
});

test('钩子收场③：用户拒绝 → 拒绝落地，理由逐字', async () => {
  const hook = preToolUseHook({ onPermission: async () => 'deny' });
  const r = await hook(REDLINE_INPUT, 't3', {});
  assert.equal(r.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(r.hookSpecificOutput.permissionDecisionReason, '用户在 Vela 中拒绝了该操作');
  assert.equal(REDLINE_DENY_MESSAGES.deny, '用户在 Vela 中拒绝了该操作');
});

test('钩子收场④：本轮已停止 → 不再问、按拒绝落地（开跑前已停 / 等待中停都算）', async () => {
  // 开跑前已停
  const stopped = new AbortController();
  stopped.abort();
  let asked = 0;
  const hook1 = preToolUseHook({ onPermission: async () => { asked += 1; return 'allow'; }, turnSignal: stopped.signal });
  const r1 = await hook1(REDLINE_INPUT, 't4', {});
  assert.equal(asked, 0);
  assert.equal(r1.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(r1.hookSpecificOutput.permissionDecisionReason, '用户在 Vela 中停止了本轮，操作未执行');
  // 等待中停：审批挂着不答，turnSignal 中止 → 钩子落地
  const ac = new AbortController();
  const hook2 = preToolUseHook({ onPermission: () => new Promise(() => {}), turnSignal: ac.signal });
  const pending = hook2(REDLINE_INPUT, 't5', {});
  ac.abort();
  const r2 = await pending;
  assert.equal(r2.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(r2.hookSpecificOutput.permissionDecisionReason, REDLINE_DENY_MESSAGES.aborted);
});

test('钩子兜底超时（可注入短时限）→ 按超时拒绝，文案与桥侧一致', async () => {
  const hook = preToolUseHook({ onPermission: () => new Promise(() => {}), timeoutMs: 30 });
  const t0 = Date.now();
  const r = await hook(REDLINE_INPUT, 't6', {});
  assert.ok(Date.now() - t0 >= 25, '应等到注入的超时才落地');
  assert.equal(r.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(r.hookSpecificOutput.permissionDecisionReason, REDLINE_TIMEOUT_TEXT);
});

test('钩子兜底：审批管线抛错按拒绝收口，不打断也不放行', async () => {
  const hook = preToolUseHook({ onPermission: async () => { throw new Error('hub 炸了'); } });
  const r = await hook(REDLINE_INPUT, 't7', {});
  assert.equal(r.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(r.hookSpecificOutput.permissionDecisionReason, REDLINE_DENY_MESSAGES.deny);
});

// ---------- 桥侧红线审批：事件字段 / 180 秒 / 撤卡 ----------

function setup() {
  const frames = [];
  const hub = createHub();
  hub.attachBroadcast((f) => frames.push(f));
  const s = hub.create({ agentId: 'claude-code', permissionMode: 'bypassPermissions' });
  return { hub, frames, s };
}

test('红线审批事件带 redLine / matched / reason；普通审批事件不带（旧前端兼容）', async () => {
  const { hub, frames, s } = setup();
  const p = hub.requestPermission(s, { title: 'WebFetch', detail: 'http://127.0.0.1/', redLine: true, matched: ['http://127.0.0.1/'], reason: REDLINE_REASON });
  const ev = frames.at(-1).event;
  assert.equal(ev.kind, 'permission_request');
  assert.equal(ev.redLine, true);
  assert.deepEqual(ev.matched, ['http://127.0.0.1/']);
  assert.equal(ev.reason, REDLINE_REASON);
  hub.respondPermission(s, ev.requestId, 'allow');
  assert.equal(await p, 'allow');
  assert.equal(frames.filter((f) => f.event.kind === 'permission_settled').length, 0, '用户 respond 的收场不发 settled');

  const p2 = hub.requestPermission(s, { title: 'Bash', detail: 'npm test' });
  const ev2 = frames.at(-1).event;
  // r43：全部审批事件带 issuedTs/expiresTs（TRD §3.3 第 7 条「所有审批都带时限」）；
  // 申报表未列此行——原 deepEqual 整卡形状断言改为逐字段，记偏差表
  assert.equal(ev2.kind, 'permission_request');
  assert.equal(ev2.redLine, undefined, '普通审批事件不带红线字段');
  assert.equal(ev2.matched, undefined);
  assert.equal(ev2.reason, undefined);
  assert.equal(typeof ev2.issuedTs, 'number', '审批事件带 issuedTs');
  assert.equal(typeof ev2.expiresTs, 'number', '审批事件带 expiresTs');
  hub.respondPermission(s, ev2.requestId, 'deny');
  assert.equal(await p2, 'deny');
});

test('红线审批 180 秒常量；到点（注入短时限）自动拒绝并补发 settled', async () => {
  assert.equal(REDLINE_TIMEOUT_MS, 180 * 1000);
  assert.equal(REDLINE_TIMEOUT_TEXT, '用户未在时限内决定，已按拒绝处理');
  assert.equal(PERMISSION_TIMEOUT_MS, 30 * 60 * 1000, '普通审批的 30 分钟时限不变');

  const { hub, frames, s } = setup();
  const p = hub.requestPermission(s, { title: 'Bash', detail: 'x', redLine: true, matched: ['127.0.0.1'], reason: REDLINE_REASON }, { timeoutMs: 40 });
  const requestId = frames.at(-1).event.requestId;
  const t0 = Date.now();
  assert.equal(await p, 'timeout', '红线超时 resolve timeout（消费方 === allow 判定照旧当拒绝）');
  assert.ok(Date.now() - t0 >= 35, '按注入的短时限落地');
  const settled = frames.find((f) => f.event.kind === 'permission_settled')?.event;
  assert.ok(settled, '超时补发 permission_settled');
  assert.equal(settled.requestId, requestId, 'settled 指向同一张卡');
  assert.equal(settled.outcome, 'deny');
  assert.equal(settled.reason, 'timeout');
  assert.equal(settled.message, REDLINE_TIMEOUT_TEXT);
});

test('普通审批不设 timeoutMs：短等内不落地、无 settled；respond 后正常收场', async () => {
  const { hub, frames, s } = setup();
  const p = hub.requestPermission(s, { title: 'Write', detail: 'a.txt' });
  await new Promise((r) => setTimeout(r, 60));
  let done = false;
  p.then(() => { done = true; });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(done, false, '30 分钟时限不会在测试里到点');
  assert.equal(frames.filter((f) => f.event.kind === 'permission_settled').length, 0);
  hub.respondPermission(s, frames.at(-1).event.requestId, 'allow');
  assert.equal(await p, 'allow');
});

test('红线审批：本轮中止 → 撤卡（resolve aborted）并补发 settled；普通审批同路撤销（r43 反转）', async () => {
  const { hub, frames, s } = setup();
  // runTurn 每轮的接线形状：turnCtx 捕获进 session.turnCtx，abort.signal 的监听调 abortAllPermissions
  const ac = new AbortController();
  s.turnSeq += 1;
  const turnCtx = { sessionId: s.id, turnId: s.turnSeq, signal: ac.signal };
  s.turnCtx = turnCtx;
  const p = hub.requestPermission(s, { title: 'WebFetch', detail: 'x', redLine: true, matched: ['10.0.0.5'], reason: REDLINE_REASON }, { sessionCtx: turnCtx });
  ac.abort();
  hub.abortAllPermissions(turnCtx);
  assert.equal(await p, 'aborted');
  const settled = frames.find((f) => f.event.kind === 'permission_settled')?.event;
  assert.ok(settled, '中止补发 permission_settled');
  assert.equal(settled.reason, 'aborted');
  assert.equal(settled.outcome, 'deny');

  // r43 反转（申报表行）：普通审批不再「不受中止影响」——取消与 hook 独立中止接同一撤销路径，
  // 本轮停掉时挂着的普通卡一并撤下并补发 settled，前端不再留一张永远等不到收场的卡
  const s2 = hub.create({ agentId: 'claude-code' });
  const frames2 = [];
  hub.attachBroadcast((f) => { if (f.sessionId === s2.id) frames2.push(f); });
  const ac2 = new AbortController();
  s2.turnSeq += 1;
  const turnCtx2 = { sessionId: s2.id, turnId: s2.turnSeq, signal: ac2.signal };
  s2.turnCtx = turnCtx2;
  const p2 = hub.requestPermission(s2, { title: 'Bash', detail: 'y' }, { sessionCtx: turnCtx2 });
  ac2.abort();
  hub.abortAllPermissions(turnCtx2);
  assert.equal(await p2, 'aborted', '普通审批随本轮中止一并撤销');
  const settled2 = frames2.find((f) => f.event.kind === 'permission_settled')?.event;
  assert.ok(settled2, '普通审批中止也补发 settled（失效依据可验证）');
  assert.equal(settled2.reason, 'aborted');
  assert.equal(settled2.outcome, 'deny');
});

test('红线审批：用户 respond 与超时只收一个（先到先收，后到无效）', async () => {
  const { hub, frames, s } = setup();
  const p = hub.requestPermission(s, { title: 'Bash', detail: 'z', redLine: true, matched: ['localhost:3000'], reason: REDLINE_REASON }, { timeoutMs: 30 });
  const id = frames.at(-1).event.requestId;
  hub.respondPermission(s, id, 'allow');
  assert.equal(await p, 'allow', '先 respond 先收');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(frames.filter((f) => f.event.kind === 'permission_settled').length, 0, '收过之后超时不再补发 settled');
});

test('grant 分路（r43 B 包）：WithGrant allow 建票据、核销恰一次；本轮中止作废票据', async () => {
  const { hub, frames, s } = setup();
  const ac = new AbortController();
  s.turnSeq += 1;
  const turnCtx = { sessionId: s.id, turnId: s.turnSeq, signal: ac.signal };
  s.turnCtx = turnCtx;
  const gp = hub.requestPermissionWithGrant(turnCtx, { title: 'page_click', detail: '#btn' }, { actionRef: 'omx-1', tabId: 3 });
  const requestId = frames.at(-1).event.requestId;
  hub.respondPermission(s, requestId, 'allow');
  const g = await gp;
  assert.ok(g.ok === true && typeof g.grantTicket === 'string', 'allow 返回 {ok, grantTicket}');
  assert.equal(hub.consumeGrant(turnCtx, g.grantTicket, { actionRef: 'omx-1', tabId: 3 }), true, '首次同步核销 true');
  assert.equal(hub.consumeGrant(turnCtx, g.grantTicket, { actionRef: 'omx-1', tabId: 3 }), false, '重复核销 false（最多消费一次）');
  assert.equal(hub.consumeGrant(turnCtx, '不存在的票据'), false, '伪造票据 false');

  // 取消后迟到的允许：票据已作废，consume 一次都不会过（迟到响应矩阵第 1 行）
  const gp2 = hub.requestPermissionWithGrant(turnCtx, { title: 'page_click', detail: '#b2' }, { actionRef: 'omx-2', tabId: 3 });
  hub.respondPermission(s, frames.at(-1).event.requestId, 'allow');
  const g2 = await gp2;
  assert.ok(g2.ok === true, '第二张照常拿到票据');
  ac.abort();
  hub.abortAllPermissions(turnCtx);
  assert.equal(hub.consumeGrant(turnCtx, g2.grantTicket, { actionRef: 'omx-2', tabId: 3 }), false, '撤销后票据作废，consume 0 次');
  assert.equal(hub.respondPermission(s, requestId, 'allow'), false, '已收场的卡不再响应');
});

// ---------- 前端状态归并：可选字段进 render.js，旧事件照旧 ----------

test('render.applyEvent：红线事件带出 redLine / matched / reason；旧事件无这些字段', () => {
  const st = createTurnState();
  applyEvent(st, { kind: 'permission_request', requestId: 'p1', title: 'WebFetch', detail: 'd' });
  assert.equal(st.permission.redLine, undefined, '旧事件照普通审批卡画');
  applyEvent(st, { kind: 'permission_settled', requestId: 'p1' });
  assert.equal(st.permission, null);

  applyEvent(st, { kind: 'permission_request', requestId: 'p2', title: 'Bash', detail: 'curl http://127.0.0.1/', redLine: true, matched: ['http://127.0.0.1/'], reason: REDLINE_REASON });
  assert.equal(st.permission.redLine, true);
  assert.deepEqual(st.permission.matched, ['http://127.0.0.1/']);
  assert.equal(st.permission.reason, REDLINE_REASON);
  assert.equal(st.changed.meta, true);
});

test('render.applyEvent：超时 settled 定格成已拒绝状态；其余 settled 撤卡', () => {
  const st = createTurnState();
  applyEvent(st, { kind: 'permission_request', requestId: 'p3', title: 'Bash', detail: 'x', redLine: true, matched: ['127.0.0.1'], reason: REDLINE_REASON });
  applyEvent(st, { kind: 'permission_settled', requestId: 'p3', outcome: 'deny', reason: 'timeout', message: REDLINE_TIMEOUT_TEXT });
  assert.ok(st.permission, '超时：卡不撤');
  assert.deepEqual(st.permission.settled, { reason: 'timeout', message: REDLINE_TIMEOUT_TEXT });
  assert.equal(st.permission.requestId, 'p3');

  applyEvent(st, { kind: 'permission_settled', requestId: 'p3', outcome: 'deny', reason: 'aborted' });
  assert.equal(st.permission, null, '中止：卡撤下');

  // requestId 对不上不动当前卡
  applyEvent(st, { kind: 'permission_request', requestId: 'p4', title: 'Bash', detail: 'y' });
  applyEvent(st, { kind: 'permission_settled', requestId: 'p9', reason: 'aborted' });
  assert.ok(st.permission && st.permission.requestId === 'p4');
});
