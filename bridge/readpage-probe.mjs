// 读页工具真实探针（产生 3 次真实 claude 调用，不进 CI）：node bridge/readpage-probe.mjs
// 规格摸底第 3 条的实证（假 query 测试 readpage-turn.test.js 只能钉接线，这里用真 CLI 钉行为）：
//   1. canUseTool 是否覆盖 SDK MCP 工具——真实 CLI 是否以完整名 mcp__vela-page__read_current_page 调用它；
//   2. bypass 档 PreToolUse 钩子（matcher '*'）是否对 MCP 工具名生效、bypass 下 CLI 是否真的不调 canUseTool；
//   3. 全权限档恰好一次用户确认（无双重询问）、拒绝返回明确中文错误。
// 不占 39217 端口：只起进程内 hub + 真实 query，反向通道用假 requestExt 应答固定页面内容。
import { createHub } from './turn.js';
import { claudeAdapter, setQueryForTests } from './agents/claude.js';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { PAGE_TOOL_FULL_NAME, PAGE_TOOL_NAME, PAGE_READ_DENIED_TEXT } from './agents/page-tool.js';

// ---- 观测包装：包住真实 query()，记录 canUseTool 与 PreToolUse 钩子看到的工具名 ----
// startTurn 组装好 options 后才进这里；包一层再委托真实现，生产路径零改动。
let rec = null; // 每轮换一个 { canUseTool: [], hookNames: [] }
setQueryForTests(({ prompt, options }) => {
  const origCanUseTool = options.canUseTool;
  if (typeof origCanUseTool === 'function') {
    options.canUseTool = async (toolName, input, extra) => {
      rec?.canUseTool.push(String(toolName));
      return origCanUseTool(toolName, input, extra);
    };
  }
  const hookEntries = options.hooks?.PreToolUse;
  if (Array.isArray(hookEntries)) {
    for (const entry of hookEntries) {
      entry.hooks = (entry.hooks || []).map((h) => async (input, toolUseID, ctx) => {
        rec?.hookNames.push(String(input?.tool_name || ''));
        return h(input, toolUseID, ctx);
      });
    }
  }
  return query({ prompt, options });
});

const PROBE_URL = 'https://probe.example/r33';
const PROBE_TITLE = 'R33 探针页';
const PROBE_TEXT = 'R33_PROBE_BODY_ANCHOR 这是探针假扩展回的正文。';
const PROBE_TAB_ID = 4242;

function makeRequestExt(log) {
  return async (op, params) => {
    if (op !== 'page.read') throw new Error(`探针假扩展不认识反向 op：${op}`);
    if (params?.mode === 'meta') {
      log.extMeta.push({ ...params });
      return { url: PROBE_URL, title: PROBE_TITLE, tabId: PROBE_TAB_ID };
    }
    if (params?.mode === 'full') {
      log.extFull.push({ ...params });
      return { url: PROBE_URL, title: PROBE_TITLE, tabId: PROBE_TAB_ID, text: PROBE_TEXT, truncated: false };
    }
    throw new Error(`探针假扩展不认识 mode：${params?.mode}`);
  };
}

function makeOnPermission(log, outcome) {
  return async (req) => {
    log.asks.push({ title: String(req?.title || ''), detail: String(req?.detail || ''), redLine: !!req?.redLine });
    return outcome; // 'allow' | 'deny'
  };
}

const PROMPT = '请调用 read_current_page 工具恰好一次读取当前页面，然后把页面标题原样回复给我，不要做其他任何事。';

async function runTurn({ permissionMode, permOutcome }) {
  const hub = createHub();
  hub.attachBroadcast(() => {});
  const session = hub.create({ agentId: 'claude-code', cwd: process.cwd(), contextDirs: [] });
  if (permissionMode) session.permissionMode = permissionMode;
  const log = { events: [], asks: [], extMeta: [], extFull: [], canUseTool: [], hookNames: [] };
  rec = log;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 240000);
  try {
    await claudeAdapter.startTurn(session, PROMPT, {
      emit: (ev) => log.events.push(ev),
      signal: ac.signal,
      onPermission: makeOnPermission(log, permOutcome),
      requestExt: makeRequestExt(log),
      caps: { pageRead: true },
    });
  } finally {
    clearTimeout(timer);
    rec = null;
  }
  return log;
}

const handlerAsks = (log) => log.asks.filter((a) => a.title === PAGE_TOOL_NAME);
const canUseToolAsks = (log) => log.asks.filter((a) => a.title === PAGE_TOOL_FULL_NAME);
const mcpCalls = (log) => log.events.filter((e) => e.kind === 'tool_call' && String(e.title || '').startsWith(PAGE_TOOL_FULL_NAME));
const mcpUpdates = (log) => {
  const ids = new Set(mcpCalls(log).map((e) => e.id));
  return log.events.filter((e) => e.kind === 'tool_call_update' && ids.has(e.id));
};
const finalText = (log) => log.events.filter((e) => e.kind === 'message_chunk').map((e) => e.text).join('');
const turnEnd = (log) => log.events.find((e) => e.kind === 'turn_end');

let failed = 0;
function check(ok, label, detail) {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail !== undefined ? ` — ${detail}` : ''}`);
}

console.log(`== 第 1 轮：default 档，允许（真实 CLI + MCP 读页工具）==`);
const t1 = await runTurn({ permissionMode: 'default', permOutcome: 'allow' });
check(t1.canUseTool.includes(PAGE_TOOL_FULL_NAME), 'canUseTool 覆盖 SDK MCP 工具（真实 CLI 以完整名调用）', JSON.stringify(t1.canUseTool));
check(canUseToolAsks(t1).length === 0, 'canUseTool 对该工具直接放行，没有经它问用户（防双重询问）', JSON.stringify(t1.asks));
check(handlerAsks(t1).length >= 1 && handlerAsks(t1).every((a) => a.detail === PROBE_URL && !a.redLine), '确认恰来自工具 handler 内置管线，detail=目标页地址', JSON.stringify(t1.asks));
check(handlerAsks(t1).length === mcpCalls(t1).length, '每次工具调用恰好一次确认', `asks=${t1.asks.length} calls=${mcpCalls(t1).length}`);
check(t1.extMeta.length >= 1 && t1.extFull.length >= 1 && t1.extFull.every((p) => p.tabId === PROBE_TAB_ID), 'meta→full 反向请求到达扩展，full 钉在 meta 的 tabId', `meta=${t1.extMeta.length} full=${JSON.stringify(t1.extFull)}`);
check(mcpUpdates(t1).some((u) => u.status === 'completed' && String(u.result || '').includes(PROBE_URL)), '工具结果 completed 且带页面地址', JSON.stringify(mcpUpdates(t1).map((u) => ({ status: u.status, result: String(u.result || '').slice(0, 80) }))));
check(finalText(t1).includes(PROBE_TITLE), '模型把读到的标题回复了出来', finalText(t1).slice(0, 120));
check(turnEnd(t1)?.stopReason === 'end', 'turn_end end', JSON.stringify(turnEnd(t1)));

console.log(`\n== 第 2 轮：bypassPermissions 档，允许（钩子对 MCP 工具名是否生效）==`);
const t2 = await runTurn({ permissionMode: 'bypassPermissions', permOutcome: 'allow' });
check(t2.hookNames.includes(PAGE_TOOL_FULL_NAME), 'bypass 档 PreToolUse 钩子对 MCP 工具名生效（matcher "*" 收到完整名）', JSON.stringify(t2.hookNames));
check(t2.canUseTool.length === 0, 'bypass 档 CLI 不调 canUseTool（第十四轮结论复证）', JSON.stringify(t2.canUseTool));
check(handlerAsks(t2).length >= 1 && canUseToolAsks(t2).length === 0, 'bypass 档确认只发生在 handler，恰好一次', JSON.stringify(t2.asks));
check(mcpUpdates(t2).some((u) => u.status === 'completed'), 'bypass 档允许后工具照常读到页面', JSON.stringify(mcpUpdates(t2).map((u) => u.status)));
check(turnEnd(t2)?.stopReason === 'end', 'turn_end end', JSON.stringify(turnEnd(t2)));

console.log(`\n== 第 3 轮：default 档，拒绝（明确中文错误）==`);
const t3 = await runTurn({ permissionMode: 'default', permOutcome: 'deny' });
check(handlerAsks(t3).length >= 1, '拒绝路径同样先经 handler 恰一次确认', JSON.stringify(t3.asks));
const failedUpdate = mcpUpdates(t3).find((u) => u.status === 'failed');
check(!!failedUpdate && String(failedUpdate.result || '').includes(PAGE_READ_DENIED_TEXT), '拒绝返回明确中文错误进工具结果（isError）', JSON.stringify({ status: failedUpdate?.status, result: String(failedUpdate?.result || '').slice(0, 120) }));
check(turnEnd(t3)?.stopReason === 'end', '拒绝不炸轮，turn_end end', JSON.stringify(turnEnd(t3)));
check(finalText(t3).length > 0, '拒绝后模型照常回复（会话可继续）', finalText(t3).slice(0, 120));

console.log(`\n== 探针结论 ==`);
console.log(`canUseTool 覆盖 MCP 工具：${t1.canUseTool.includes(PAGE_TOOL_FULL_NAME) ? '是' : '否'}（完整名 ${PAGE_TOOL_FULL_NAME}）`);
console.log(`bypass 钩子对 MCP 名生效：${t2.hookNames.includes(PAGE_TOOL_FULL_NAME) ? '是' : '否'}；bypass 调 canUseTool 次数：${t2.canUseTool.length}`);
console.log(`三档确认来源均唯一在 handler：${[t1, t2, t3].every((l) => canUseToolAsks(l).length === 0 && handlerAsks(l).length >= 1) ? '是' : '否'}`);
process.exit(failed ? 1 : 0);
