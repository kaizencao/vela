// 计划预览 + 时间线自测：node plan-timeline.test.js
//   planEventForTool 纯函数：TodoWrite 大小写不敏感、条目归一（activeForm 保留 / status 缺省 pending）、
//   非 TodoWrite / todos 非数组拒绝、空 todos 给空 entries
//   适配器（setQueryForTests 喂假 SDK 消息流走真 startTurn）：
//     A 流式丢块兜底全链路 —— content_block_start 先行（tool_call 带 ts），assistant 全量 input 发 plan（恰好一次），
//       tool_result 的 tool_call_update 不带 ts；
//     B assistant 全量块整个丢失 —— 累积的 input_json_delta 在 tool_result 处兜底发 plan；
//     C 非 TodoWrite 不发 plan；D todowrite 无任何 input 来源不发 plan；
//   前端 render 往返：tool_call(ts) / plan / tool_call_update(durationMs) → meta 携带 → stateFromMeta 回读
//   （合成 key m0 下 ts/durationMs 仍在）；旧 meta 无 plan 字段回读为空数组；空 plan 不落盘。
import { claudeAdapter, planEventForTool, setQueryForTests } from './agents/claude.js';
import { createTurnState, applyEvent, turnStateToMeta, stateFromMeta } from '../src/agent/render.js';

const assert = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) process.exitCode = 1;
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- 纯函数 ----
{
  const TODOS = [
    { content: '查资料', status: 'completed' },
    { content: '写代码', status: 'in_progress', activeForm: '正在写代码' },
    { content: '验证' },
  ];
  const ev = planEventForTool('TodoWrite', { todos: TODOS });
  assert('planEventForTool：TodoWrite 发 plan，条目归一（activeForm 保留 / status 缺省 pending）',
    eq(ev.entries, [{ content: '查资料', status: 'completed' }, { content: '写代码', status: 'in_progress', activeForm: '正在写代码' }, { content: '验证', status: 'pending' }]),
    JSON.stringify(ev));
  assert('planEventForTool：小写 todowrite 同样命中', planEventForTool('todowrite', { todos: [] })?.kind === 'plan' && planEventForTool('todowrite', { todos: [] }).entries.length === 0);
  assert('planEventForTool：大写 TODOWRITE 同样命中', planEventForTool('TODOWRITE', { todos: [{ content: 'x', status: 'pending' }] }) != null);
  assert('planEventForTool：非 TodoWrite 返回 null', planEventForTool('Bash', { todos: TODOS }) === null);
  assert('planEventForTool：todos 非数组返回 null', planEventForTool('TodoWrite', {}) === null && planEventForTool('TodoWrite', { todos: 'x' }) === null);
  assert('planEventForTool：无 input 返回 null', planEventForTool('TodoWrite', null) === null);
}

// ---- 适配器：假 query 走真 startTurn ----
const runTurn = async (messages) => {
  setQueryForTests(async function* () { for (const m of messages) yield m; });
  const events = [];
  const session = { cwd: '', contextDirs: [], agentSessionId: '', permissionMode: 'default', model: '' };
  await claudeAdapter.startTurn(session, 'go', {
    emit: (e) => events.push(e),
    signal: new AbortController().signal,
    onPermission: async () => 'allow',
  });
  return events;
};
const toolCall = (events, id) => events.find((e) => e.kind === 'tool_call' && e.id === id);
const planEvents = (events) => events.filter((e) => e.kind === 'plan');
const resultUpdate = (events, id) => events.find((e) => e.kind === 'tool_call_update' && e.id === id && e.status);

// A：流事件起步 + assistant 全量块到齐 —— plan 在这里发，恰好一次
{
  const TODOS = [{ content: '读文档', status: 'in_progress', activeForm: '正在读文档' }, { content: '改代码' }];
  const json = JSON.stringify({ todos: TODOS });
  const events = await runTurn([
    { type: 'system', subtype: 'init', session_id: 'ag-a' },
    { type: 'stream_event', event: { type: 'message_start' } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'u1', name: 'TodoWrite' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json.slice(0, 10) } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json.slice(10) } } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u1', name: 'TodoWrite', input: { todos: TODOS } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'u1', content: 'done' }] } },
    { type: 'result', subtype: 'success', result: '' },
  ]);
  assert('A：tool_call 带数字 ts（时间线用）', typeof toolCall(events, 'u1')?.ts === 'number', JSON.stringify(toolCall(events, 'u1')));
  assert('A：恰好发一次 plan', planEvents(events).length === 1, JSON.stringify(planEvents(events)));
  assert('A：plan 内容归一正确', planEvents(events)[0]?.entries?.length === 2
    && planEvents(events)[0].entries[0].content === '读文档'
    && planEvents(events)[0].entries[0].activeForm === '正在读文档'
    && planEvents(events)[0].entries[1].status === 'pending');
  const upd = resultUpdate(events, 'u1');
  assert('A：tool_result 的 tool_call_update 带 completed + 耗时、不带 ts', upd?.status === 'completed' && typeof upd?.durationMs === 'number' && !('ts' in upd), JSON.stringify(upd));
}

// B：assistant 全量块整个丢失 —— 累积的入参分片在 tool_result 处兜底
{
  const TODOS = [{ content: '兜底路径', status: 'pending' }];
  const json = JSON.stringify({ todos: TODOS });
  const events = await runTurn([
    { type: 'system', subtype: 'init', session_id: 'ag-b' },
    { type: 'stream_event', event: { type: 'message_start' } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'u2', name: 'todowrite' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json } } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'u2', content: 'ok' }] } },
    { type: 'result', subtype: 'success', result: '' },
  ]);
  assert('B：assistant 丢失时按分片缓冲兜底发 plan（恰好一次、内容正确）',
    planEvents(events).length === 1 && eq(planEvents(events)[0].entries, [{ content: '兜底路径', status: 'pending' }]), JSON.stringify(planEvents(events)));
}

// C：非 TodoWrite 不发 plan（assistant 全量 input 到达也不发）
{
  const events = await runTurn([
    { type: 'system', subtype: 'init', session_id: 'ag-c' },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u3', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'u3', content: '' }] } },
    { type: 'result', subtype: 'success', result: '' },
  ]);
  assert('C：Bash 不发 plan', planEvents(events).length === 0);
}

// D：todowrite 但没有任何 input 来源（无分片、无 assistant 全量块）——不发 plan 也不炸
{
  const events = await runTurn([
    { type: 'system', subtype: 'init', session_id: 'ag-d' },
    { type: 'stream_event', event: { type: 'message_start' } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'u4', name: 'TodoWrite' } } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'u4', content: '' }] } },
    { type: 'result', subtype: 'success', result: '' },
  ]);
  assert('D：无 input 来源的 todowrite 不发 plan', planEvents(events).length === 0);
  assert('D：tool_result 照常落地 completed', resultUpdate(events, 'u4')?.status === 'completed');
}

// ---- 前端 render 往返：plan + ts 持久化与回读 ----
{
  const PLAN = [{ content: '第一步', status: 'completed' }, { content: '第二步', status: 'in_progress', activeForm: '进行中' }];
  const st = createTurnState();
  applyEvent(st, { kind: 'tool_call', id: 't1', title: 'Bash: ls', ts: 1700000000000 });
  applyEvent(st, { kind: 'plan', entries: PLAN });
  applyEvent(st, { kind: 'tool_call_update', id: 't1', status: 'completed', durationMs: 500 });
  const meta = turnStateToMeta(st, 'claude-code');
  assert('meta 携带 plan', eq(meta.plan, PLAN), JSON.stringify(meta.plan));
  const persisted = meta.steps[0];
  assert('meta 步骤携带 ts 与 durationMs', persisted.id === 't1' && persisted.ts === 1700000000000 && persisted.durationMs === 500, JSON.stringify(persisted));
  const back = stateFromMeta(meta);
  assert('回读 plan 一致', eq(back.plan, PLAN));
  const step = back.steps.get('m0');
  assert('回读步骤：合成 key 下 ts / durationMs / status 仍在', step?.ts === 1700000000000 && step?.durationMs === 500 && step?.status === 'completed', JSON.stringify(step));
  // 空 plan 是常态：不制造持久化噪音
  const empty = turnStateToMeta(createTurnState(), 'claude-code');
  assert('空 plan 不落 meta.plan 字段', !('plan' in empty));
  // 旧版本消息没有 plan 字段：回读为空数组，不炸
  const legacy = stateFromMeta({ agentId: 'claude-code', agentSessionId: '', steps: [], thought: '' });
  assert('旧 meta 无 plan 字段回读为空数组', Array.isArray(legacy.plan) && legacy.plan.length === 0);
}

console.log('plan-timeline.test.js 完成');
