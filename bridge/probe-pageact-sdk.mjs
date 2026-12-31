// r42 真链路探针（手动跑，不进 npm test / CI）：node bridge/probe-pageact-sdk.mjs
// 定位同 live-check.js（产生一次真实模型调用）。打真 claude.exe：SDK query → 真子进程 →
// 真 tools/call → 生产装配路径（claudeAdapter.startTurn 挂的 vela-page MCP server），
// 让模型调用 page_snapshot_interactive，断言工具结果是无 pageActV1 能力（旧扩展）时的
// 干净中文升级提示，而不是 r42 真机故障的 TypeError（"safeParseAsync is not a function"）。
//
// 场景=扩展 hello 上报 pageReadV1 但缺 pageActV1（parseCaps({pageReadV1:true})）：server
// 照常挂载（挂载条件只看 pageRead），snapshot / click / type 三个工具在、handler 自报升级
// 提示——这正是不带扩展侧确认管线时的「无扩展」形态；requestExt 若被调用即失败（handler
// 短路时不该发起任何反向请求）。
//
// 断言：
//   模型确实调用了 page_snapshot_interactive（tool_call 事件在）；
//   该调用的工具结果是 PAGE_ACT_UNSUPPORTED_TEXT 逐字（干净中文，可转述「请更新扩展」）；
//   全部工具结果里零 "safeParseAsync"、零 "is not a function"（r42 崩溃文案不复现）；
//   requestExt 零调用（升级提示短路，反向请求与确认卡都不发生）；
//   turn 正常收尾（turn_end，stopReason='end'——r42 同款链路下 CLI 消亡兜底不触发）。
import { parseCaps } from './agents/page-tool.js';
import { PAGE_ACT_UNSUPPORTED_TEXT } from './agents/page-act.js';
import { claudeAdapter } from './agents/claude.js';

const events = [];
const requestExtCalls = [];
const approvalAsked = []; // B2（Codex R1）：审批请求台账——探针默认拒绝，成功路径应零审批（见下方断言）
const ac = new AbortController();
const timeout = setTimeout(() => ac.abort(new Error('探针总超时 180 秒')), 180_000);

const session = { agentId: 'claude-code', cwd: process.cwd(), contextDirs: [], permissionMode: 'default' };

console.log('== r42 真链路探针：page_snapshot_interactive 经真 claude.exe ==');
await claudeAdapter.startTurn(
  session,
  '请调用 mcp__vela-page__page_snapshot_interactive 工具（不带任何参数），然后逐字转述该工具返回给你的完整文本，不要添加任何解释或评价。',
  {
    emit: (e) => {
      events.push(e);
      if (e.kind === 'message_chunk') process.stdout.write(e.text);
      else console.log(`\n[事件] ${JSON.stringify(e).slice(0, 400)}`);
    },
    signal: ac.signal,
    // B2（Codex R1）最小权限：不再无条件放行——任何审批请求记录在案并按探针场景拒绝
    //（探针只验证 page_snapshot_interactive 的 schema 链路，不授权文件修改 / 命令执行等
    // 任何副作用操作）。本场景无 pageActV1，page 工具在 handler 里短路自报升级提示，
    // 成功路径不应出现任何审批卡——出现即被拒绝并让下方「零审批」断言变红。
    onPermission: async (req) => {
      approvalAsked.push({ title: String(req?.title || ''), detail: String(req?.detail || '').slice(0, 80), reason: '探针场景默认拒绝：本探针只验证 schema 链路，不授权任何其他操作' });
      console.log(`[审批请求-按探针场景拒绝] ${req?.title} — ${String(req?.detail || '').slice(0, 80)}`);
      return 'deny';
    },
    requestExt: async (op, params) => { requestExtCalls.push({ op, params }); throw new Error(`探针不该发反向请求：${op}`); },
    caps: parseCaps({ pageReadV1: true }), // 有 pageReadV1（server 挂载），无 pageActV1（handler 自报升级提示）
  },
);
clearTimeout(timeout);

const results = events.filter((e) => e.kind === 'tool_call_update' && typeof e.result === 'string');
// S5（Codex R1）：snapCall / snapResult 按工具调用 id 关联，不再各自全局查找
const snapCall = events.find((e) => e.kind === 'tool_call' && String(e.title || '').includes('page_snapshot_interactive'));
const snapResult = results.find((e) => e.id === snapCall?.id && e.result.includes('不支持页面快照与点击'));
const turnEnd = events.find((e) => e.kind === 'turn_end');
const crashHit = results.find((e) => e.result.includes('safeParseAsync') || e.result.includes('is not a function'));

let ok = true;
const check = (name, cond, detail = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) ok = false;
};

check('模型调用了 page_snapshot_interactive', !!snapCall, snapCall ? String(snapCall.title) : '没有 tool_call 事件');
check('该调用的工具结果（按 id 关联）= 干净中文升级提示', !!snapResult, snapResult ? '' : `实际结果：${results.map((e) => e.result.slice(0, 60)).join(' | ') || '（无）'}`);
if (snapResult) {
  check('升级提示逐字等于 PAGE_ACT_UNSUPPORTED_TEXT', snapResult.result === PAGE_ACT_UNSUPPORTED_TEXT);
  check('该结果 status=failed（isError 升级提示）', snapResult.status === 'failed', `status=${snapResult.status}`);
}
check('全部工具结果零 r42 崩溃文案', !crashHit, crashHit ? crashHit.result.slice(0, 120) : '');
check('全程零审批请求（B2 最小权限：探针默认拒绝，成功路径无任何审批卡）', approvalAsked.length === 0, approvalAsked.length ? JSON.stringify(approvalAsked) : `审批请求 ${approvalAsked.length} 次`);
check('requestExt 零调用（升级提示短路）', requestExtCalls.length === 0, JSON.stringify(requestExtCalls));
check('turn 正常收尾', turnEnd?.stopReason === 'end', `stopReason=${turnEnd?.stopReason} error=${turnEnd?.error || '（无）'}`);

console.log('\n== 工具结果摘录（PR 用） ==');
for (const r of results) console.log(`--- status=${r.status} ---\n${r.result}\n`);
console.log(ok ? '探针结论：修复生效，无 r42 崩溃' : '探针结论：存在失败项，见上方 FAIL');
process.exitCode = ok ? 0 : 1;
