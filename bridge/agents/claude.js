// claude code 适配器：包 Claude Agent SDK 的 query()。
// 映射：stream_event 增量 → message_chunk/thought_chunk；tool_use → tool_call；
// tool_result → tool_call_update；canUseTool → permission_request（挂起等 respond）。
// SDK 未公开子进程 pid，取消统一走 AbortController，SDK 自己负责杀子进程；
// 杀不干净时（Windows 偶发，进程树里挂着守护进程）abort 宽限超时强制收场，见 startTurn。

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { REDLINE_TIMEOUT_MS, REDLINE_TIMEOUT_TEXT } from '../turn.js';
import { extractPrivateAddresses, REDLINE_REASON } from '../private-address.js';
import { PAGE_SERVER_NAME, PAGE_TOOL_FULL_NAME, createPageReadMcpServer } from './page-tool.js';
import { PAGE_SNAPSHOT_TOOL_FULL_NAME, PAGE_CLICK_TOOL_FULL_NAME } from './page-act.js';
import { PAGE_TYPE_TOOL_FULL_NAME } from './page-type.js';
import { createDeliverySlot } from './contracts.js';

// 测试缝：真实 query() 会拉起 CLI 子进程；测试用 setQueryForTests 换成假实现，
// 喂归一化 SDK 消息流走同一个 startTurn（生产路径零感知）。
let queryImpl = query;
export function setQueryForTests(fn) { queryImpl = fn; }

// 地址抽取与红线措辞的单一规则源在 ../private-address.js（r23 从本文件迁入：codex 适配器
// 也要用，经这里 import 会拖进 Claude SDK 依赖）；re-export 保持既有引用不破（claude-hook.test.js 等）。
export { extractPrivateAddresses, REDLINE_REASON };

const PROBE_TIMEOUT_MS = 3000;
// abort 后等 SDK 循环自行退出的宽限：超时说明 CLI 进程树没杀干净（for await 永不返回），
// 强制按取消收场——否则 busy 永久卡 true，下一轮报「上一轮还没结束」，面板停止也收不了场
const ABORT_GRACE_MS = 5000;

// SDK 自带捆绑的 CLI；VELA_CLAUDE_PATH 可指向用户自己的安装
export function claudeExecutablePath() {
  return process.env.VELA_CLAUDE_PATH || '';
}

// CLI 侧的连接配置（ANTHROPIC_BASE_URL/token/默认模型映射）写在 ~/.claude/settings.json
// 的 env 块里，CLI 每次启动都应用它；而 bridge 由 vela-bridge:// 协议拉起，只继承
// Explorer 的进程环境，读不到这些变量。probe/listModels 必须合并 settings.json 的
// env 才能和 CLI 实际用的网关/模型一致（settings 覆盖进程环境，与 CLI 应用顺序相同）。
// 文件不存在/解析失败时退回纯环境变量。
export function claudeEnv() {
  let fileEnv = {};
  try {
    const parsed = JSON.parse(readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8'));
    if (parsed && typeof parsed.env === 'object' && parsed.env) fileEnv = parsed.env;
  } catch { /* 无配置文件或坏 JSON：环境变量兜底 */ }
  return { ...process.env, ...fileEnv };
}

// 登录态判定（尽力而为）：凭证文件存在或配置里有 token/key。mac 钥匙串探测不到，
// 此时误报“未登录”无碍——发起会话时 SDK 的真实报错会经 turn_end 透出。
export function claudeAuthed() {
  const env = claudeEnv();
  if (env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return true;
  return existsSync(join(homedir(), '.claude', '.credentials.json'));
}

function runVersion() {
  return new Promise((resolve) => {
    // Windows 下 claude 是 .cmd shim，必须带 shell 才能执行；整条命令串死防注入
    const command = process.platform === 'win32' ? 'claude --version' : 'claude';
    const args = process.platform === 'win32' ? [] : ['--version'];
    const child = execFile(command, args, { timeout: PROBE_TIMEOUT_MS, shell: process.platform === 'win32' }, (err, stdout) => {
      resolve(err ? null : (stdout || '').trim());
    });
    child.on('error', () => resolve(null));
  });
}

// 大任务派子智能体的引导。主线程串行 Glob/Grep/Read 步数多、上下文滚雪球，
// 每步都要全量重发（prefill 越来越长）；并行 Task 子智能体每路上下文小，
// 墙钟时间除以并行度。实测对比：串行 ~100 步 vs 3 路并行，是同问题下
// 两个前端速度差的主因。
export const LARGE_TASK_HINT = [
  'Task-splitting guidance: when a request requires exploring a large codebase or many files',
  '(for example, "analyze how X works across this project"), do not search file by file in the main conversation.',
  'Split the work into 2-4 parallel Task subagents, each scoped to a distinct module, directory, or question,',
  'then synthesize their reports into the final answer. Keep direct Grep/Glob/Read in the main conversation',
  'only for quick, small lookups. Parallel subagents finish faster and keep the main context small.',
].join(' ');

// 浏览器标签页纪律。agent 替用户点网页按钮/链接时容易开出一堆新标签页不管，更不能动
// 用户自己的主页面。CLI 驱动浏览器的行为协议层拦不住，只能进 system prompt。
export const TAB_DISCIPLINE_HINT = [
  'Browser-tab discipline: when operating web pages for the user, navigate the current tab',
  'instead of opening new ones whenever possible. If a click necessarily opens a new tab,',
  'read what you need from it and close it before moving on — do not leave stray tabs open,',
  'and do not open many tabs at once. Never close the user\'s original or currently active tab:',
  'it is their main page and must stay open exactly where they left it.',
].join(' ');

// ---- 自动放行下的内网红线（PreToolUse 钩子）----
//
// bypassPermissions 档下 CLI 不再调 canUseTool（跳过一切权限询问），桥侧拦不住任何操作；
// 钩子不受权限档影响、每步工具调用前都会跑（第十四轮实验已验证）。所以「自动放行也不是什么都放」：
// 只在 Claude Code + bypassPermissions 的会话上挂这个钩子，工具参数里找得到本机 / 内网地址
// 就走既有审批管线问一次（事件带 redLine: true，前端画红线卡），用户允许才放行。
// 每步审批档不挂钩子——canUseTool 本来就每步在问，再问一遍是重复。

// 钩子的 SDK 匹配器超时（秒）。桥侧 180 秒先到，这里只是 CLI 侧的兜底上限
export const REDLINE_HOOK_TIMEOUT_SEC = 300;

// 各收场结论下钩子给 CLI 的拒绝理由（permissionDecisionReason）。allow 的理由在钩子工厂里
export const REDLINE_DENY_MESSAGES = {
  deny: '用户在 Vela 中拒绝了该操作',
  timeout: REDLINE_TIMEOUT_TEXT, // 用户未在时限内决定，已按拒绝处理
  aborted: '用户在 Vela 中停止了本轮，操作未执行',
};

// 要不要挂内网红线钩子：只有 Claude Code + 自动放行。本文件就是 Claude Code 适配器，
// agent 不用判；每步审批 / 默认档靠 canUseTool，不重复挂
export function wantsPrivateAddressHook(session) {
  return (session?.permissionMode || '') === 'bypassPermissions';
}

/**
 * 钩子本体。四种收场：
 *   参数里没有本机 / 内网地址 → 返回空对象（对 CLI 不可见，按自动放行原本的路径走）；
 *   有 → 走审批管线（onPermission，事件带 redLine）等结论：allow 放行、其余三种按拒绝落地，
 *   理由见 REDLINE_DENY_MESSAGES（deny 用户拒绝 / timeout 未按时决定 / aborted 本轮已停止）。
 * turnSignal / hookSignal 中止、timeoutMs 兜底超时都按 aborted / timeout 收——审批管线自己的
 * 180 秒先到，这两个只是防御（见 bridge/turn.js 与第十四轮实验记录）。
 */
export function preToolUseHook({ onPermission, turnSignal, onToolUse, timeoutMs = REDLINE_TIMEOUT_MS } = {}) {
  return async (input, toolUseID, { signal: hookSignal } = {}) => {
    // r43 C 包：钩子第二参 toolUseID（sdk.d.ts 文档化）是 bypass 档的关联通道——CLI 不调
    // canUseTool，钩子在 handler 执行前照跑，先记下本轮当前 tool_use_id 再走内网红线扫描。
    // R2-06②：onToolUse 第二参带 tool_name（钩子第一参 tool_name 原样透传）——交付槽
    // 关联方据此只对页面工具 arm，普通工具不占槽
    if (typeof onToolUse === 'function') { try { onToolUse(String(toolUseID ?? ''), String(input?.tool_name || '')); } catch { /* 关联失败不拦工具 */ } }
    // R3-05：钩子拒绝 = 这个 tool_use 永远到不了 handler（没人来消费刚写下的关联）——
    // 每个拒绝出口先作废再返回（arm('') = 显式清槽），否则遗留的未决关联会把下一次
    // 合法页面调用黏成冲突（read 一律空串，整轮 naOn=false 退化）
    const voidAssociation = () => { if (typeof onToolUse === 'function') { try { onToolUse('', String(input?.tool_name || '')); } catch { /* 作废失败不拦工具 */ } } };
    if (turnSignal?.aborted) { voidAssociation(); return redlineDeny('aborted'); } // 轮已停止后才到的钩子：不再问，直接拒
    // page_type 的 text / wait_text 是自由文本（往表单里输内网地址是合法用法，r41 复审第 2 轮 B1）：
    // 原文参与扫描会把命中地址原样回显进红线卡（matched 渲染审批卡=回显），且钩子先于
    // pageTypeHandler 的每调用确认发生=同一调用问两次。构造剥除这两键的副本再扫（ref /
    // wait_selector 等其余键保留扫描，防御纵深）——page_type 从此不触发内网红线卡，唯一确认
    // 就是 handler 自己的每调用审批；其余工具的内网红线机制一律不动
    const scanInput = String(input?.tool_name || '') === PAGE_TYPE_TOOL_FULL_NAME
      && input?.tool_input && typeof input.tool_input === 'object'
      ? stripTypeFreeText(input.tool_input)
      : input?.tool_input;
    const matched = extractPrivateAddresses(scanInput);
    if (!matched.length) return {};
    const title = String(input?.tool_name || '');
    const outcome = await Promise.race([
      // 审批管线自己出错（不该发生）：按拒绝收口——钩子的故障既不打断这轮，也不悄悄放行。
      // 第二参带 hookSignal：hook 独立中止（D5③）接入桥侧审批的同一撤销路径——钩子这边按
      // 拒绝收场的同时，桥里还挂着的这张卡也同步撤下（不再等满 180 秒）
      Promise.resolve().then(() => onPermission({ title, detail: summarizeInput(input?.tool_input), redLine: true, matched, reason: REDLINE_REASON }, { abortSignal: hookSignal })).catch(() => 'deny'),
      signalOutcome(turnSignal),
      signalOutcome(hookSignal),
      new Promise((resolve) => { const t = setTimeout(() => resolve('timeout'), Math.max(0, timeoutMs)); if (typeof t.unref === 'function') t.unref(); }),
    ]);
    if (outcome === 'allow') {
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: '用户在 Vela 中允许了该操作' } };
    }
    voidAssociation(); // R3-05：拒绝 / 超时 / 中止都不执行工具，关联跟着作废
    return redlineDeny(outcome);
  };
}

function redlineDeny(outcome) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: REDLINE_DENY_MESSAGES[outcome] || REDLINE_DENY_MESSAGES.deny } };
}

// page_type 钩子扫描用的剥除副本（B1）：不改原 input，只去 text / wait_text 两个自由文本键
function stripTypeFreeText(toolInput) {
  const out = { ...toolInput };
  delete out.text;
  delete out.wait_text;
  return out;
}

function signalOutcome(signal) {
  return new Promise((resolve) => {
    if (!signal) return;
    if (signal.aborted) return resolve('aborted');
    signal.addEventListener('abort', () => resolve('aborted'), { once: true });
  });
}

// 组装进 query options 的钩子段（timeoutSec 秒给测试注入用；线上 300 秒）
export function bypassHookOptions({ onPermission, turnSignal, onToolUse, timeoutSec = REDLINE_HOOK_TIMEOUT_SEC } = {}) {
  return {
    hooks: {
      PreToolUse: [{ matcher: '*', timeout: timeoutSec, hooks: [preToolUseHook({ onPermission, turnSignal, onToolUse })] }],
    },
  };
}

// query() 的静态选项（不含 abortController / canUseTool 这类每轮新建的回调）。
// 导出给测试断言：systemPrompt 追加、cwd/model/权限模式透传。
export function baseQueryOptions(session) {
  return {
    cwd: session.cwd || homedir(),
    additionalDirectories: session.contextDirs.length ? session.contextDirs : undefined,
    resume: session.agentSessionId || undefined,
    permissionMode: session.permissionMode || 'default',
    model: session.model || undefined, // 留空用 SDK/CLI 默认模型
    includePartialMessages: true,
    // preset 后追加引导文案（大任务拆分 + 标签页纪律）。SDK 默认 snapshot: 会话首个请求
    // 把 system prompt 固化进 transcript，之后 resume 的旧会话不重读 append——只有新会话生效。
    systemPrompt: { type: 'preset', preset: 'claude_code', append: [LARGE_TASK_HINT, TAB_DISCIPLINE_HINT].join('\n\n') },
    ...(claudeExecutablePath() ? { pathToClaudeCodeExecutable: claudeExecutablePath() } : {}),
  };
}

// 计划预览：TodoWrite 工具调用 → plan 事件。纯函数，测试直接喂数据。
// 只认 todos 数组；条目归一为 {content, status, activeForm?}，status 缺省按 pending。
export function planEventForTool(name, input) {
  if (!/^todowrite$/i.test(String(name || ''))) return null;
  const todos = input?.todos;
  if (!Array.isArray(todos)) return null;
  return {
    kind: 'plan',
    entries: todos.map((t) => ({
      content: String(t?.content || ''),
      status: String(t?.status || 'pending'),
      ...(t?.activeForm ? { activeForm: String(t.activeForm) } : {}),
    })),
  };
}

export const claudeAdapter = {
  id: 'claude-code',
  name: 'Claude Code',
  loginCommand: ['claude', 'login'],

  async probe() {
    const version = await runVersion();
    return {
      id: this.id,
      name: this.name,
      version: version || '',
      authed: version ? claudeAuthed() : false,
      loginCommand: this.loginCommand,
      // CLI 默认模型（settings env 的 ANTHROPIC_MODEL）：让前端「默认模型」选项显示真实落点，
      // 避免静默落到带 [1M] 后缀的网关变体
      defaultModel: claudeEnv().ANTHROPIC_MODEL || '',
    };
  },

  // 模型列表：问 agent 背后的 LLM 网关（ANTHROPIC_BASE_URL 指向的中转或官方）。
  // 首选 GET {base}/v1/models；网关不实现该路由（或订阅登录无 key 401）时，
  // 回退 settings env 的默认模型映射（ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL）
  // ——网关用户在这里显式配置过别名落点，这些 id 就是 CLI 实际可用的模型；
  // 两条路都拿不到才抛错，上层捕获后回退预设别名，不阻塞聊天。
  async listModels() {
    const env = claudeEnv();
    const base = (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
    const headers = { 'anthropic-version': '2023-06-01' };
    if (env.ANTHROPIC_AUTH_TOKEN) headers.authorization = `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`;
    if (env.ANTHROPIC_API_KEY) headers['x-api-key'] = env.ANTHROPIC_API_KEY;
    try {
      const res = await fetch(`${base}/v1/models?limit=100`, { headers, signal: AbortSignal.timeout(8000) });
      if (res.ok) {
        const data = await res.json();
        const ids = (Array.isArray(data?.data) ? data.data : [])
          .map((m) => (typeof m?.id === 'string' ? m.id : ''))
          .filter(Boolean);
        if (ids.length) return ids;
      }
    } catch { /* 网络不通/超时 → 走默认模型映射回退 */ }
    const mapped = [...new Set(['OPUS', 'SONNET', 'HAIKU', 'FABLE']
      .map((k) => env[`ANTHROPIC_DEFAULT_${k}_MODEL`])
      .filter((v) => typeof v === 'string' && v))];
    if (mapped.length) return mapped;
    throw new Error('模型列表不可得：网关不支持 /v1/models 且未配置默认模型映射');
  },

  // 跑一个 turn：文本增量、思考增量、工具调用、审批、结果全部经 emit 出去。
  // 结束保证发 turn_end（含 abort 宽限超时的强制收场）；signal 已中止时 stopReason='cancelled'。
  // r43 B 包：onPermissionWithGrant / consumeGrant / isCtxLive / sessionCtx 由 server.runTurn
  // 按「本轮不可变上下文」注入（页面执行 handler 走 grant 通道，其余消费者字符串路径不变）。
  async startTurn(session, text, { emit, signal, onPermission, onPermissionWithGrant, consumeGrant, isCtxLive, sessionCtx, requestExt, caps, holds }) {
    const abort = new AbortController();
    let ended = false;
    const endTurn = (ev) => { if (ended) return; ended = true; emit(ev); };
    let hungResolve = null;
    let graceTimer = 0;
    const onAbort = () => {
      abort.abort();
      graceTimer = setTimeout(() => hungResolve?.({ hung: true }), ABORT_GRACE_MS);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    let streamed = 0;
    let sawResult = false; // SDK 的 result 消息是否到达过：没到就结束 = CLI 异常死亡（r42 兜底依据）
    const toolSeen = new Set();
    const toolT0 = new Map(); // tool_use id -> 开始时间戳，tool_result 到达时算耗时
    const toolNameById = new Map(); // tool_use id -> 工具名：tool_result 到达时反查（流式丢块兜底用）
    const planEmitted = new Set(); // 已发过 plan 的 tool_use id：每次 TodoWrite 调用只发一次
    const toolInputBuf = new Map(); // tool_use id -> input_json_delta 累积（assistant 全量块丢失时的兜底）
    const streamBlockIds = new Map(); // stream 块序号 -> tool_use id：input_json_delta 只带序号，靠它路由

    // r43 C 包（refContractV1 桥链关联，TRD §3.2）：本轮交付任务域 + tool_use_id 关联通道。
    // 关联双通道（C 前置验证①回填）：default/acceptEdits 档 canUseTool 的 options.toolUseID、
    // bypass 档 PreToolUse 钩子第二参——都在 handler 执行前 arm 进交付槽；页面 handler
    // 经 deliveryCtx 读取（读取即捕获关联；读算消费），经 deliveryRecord 建立 tool_use_id → staging
    // 关联；SDK tool_result（is_error=false）到达后经反向 op na.delivery.commit 关联提交。
    // 证据不足（关联缺失 / 提交超时 / is_error=true）→ SW staging 丢弃 = 拒绝授权（fail-closed）
    // B07①：关联写进交付槽（createDeliverySlot）——「未读走又 arm 不同关联」冲突黏住、读出
    // 空串（冻结注释「多未决关联时拒绝」的兜底），不再是无设防的可变单值覆写；读算消费，
    // 串行工具随后 arm 新关联是正常换槽
    const naTaskId = `b-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const naSlot = createDeliverySlot();
    let naSwGenCur = ''; // B07③：快照回执带回的 SW 代次（deliveryRecord.record 时捕获，meta/do 的 na 携带）
    const naStaging = new Map(); // tool_use_id → {taskId, batchId, snapshotId, stagingId, swGen}
    const deliveryDeps = {
      naTaskId,
      deliveryCtx: () => naSlot.read(),
      deliverySwGen: () => naSwGenCur,
      deliveryRecord: {
        record(id, rec) {
          if (id && rec && rec.taskId != null) naStaging.set(String(id), rec);
          if (rec && rec.swGen != null && String(rec.swGen)) naSwGenCur = String(rec.swGen); // 快照回执绑定本代次
        },
        take(id) { const k = String(id ?? ''); const rec = naStaging.get(k) || null; naStaging.delete(k); return rec; },
      },
      // r43 E（D7）：executionHold（server.runTurn 注入 {store, taskId: session.id, source:'bridge'}）
      // —— page-act / page-type handler 消费：审批卡明示 / 用户允许解除 / do 前登记 / 回执结算
      ...(holds && holds.store ? { holds } : {}),
    };

    const options = {
      ...baseQueryOptions(session),
      abortController: abort,
      canUseTool: async (toolName, input, options) => {
        // r43 C 包：canUseTool 的 options.toolUseID（sdk.d.ts 必填字段）是关联通道之一——
        // 页面工具先记本轮当前 tool_use_id 再走放行，页面 handler 经 deliveryCtx 读取。
        // B07①：写进交付槽——串行工具下正常换槽；交错的多未决关联冲突黏住、读出空串。
        // R2-06②：交付槽只对页面工具 arm——普通工具没有 deliveryCtx() 消费动作，白占槽
        // 会顶掉页面工具的未决关联，下一次快照 arm 被误判成冲突、整轮读出空串（评审复现）
        if (toolName === PAGE_SNAPSHOT_TOOL_FULL_NAME
          || toolName === PAGE_CLICK_TOOL_FULL_NAME
          || toolName === PAGE_TYPE_TOOL_FULL_NAME) {
          naSlot.arm(String(options?.toolUseID ?? ''));
        }
        // r33 读页：read_current_page 的确认在工具 handler 内置管线里做（审批卡要展示
        // 目标标签页地址，得先 page.read meta 取到；canUseTool 时机上拿不到地址）。这里对
        // 该工具名直接放行防双重询问——default / acceptEdits 档 CLI 会调 canUseTool，
        // 放行后 handler 恰问一次；bypass 档 CLI 不调 canUseTool，确认只发生在 handler，
        // 全权限档同样恰好一次。禁止任何自动批的口径不变：别的工具照旧走 onPermission。
        // r40 页面操作原语（page_snapshot_interactive / page_click）同机制：确认都在
        // handler 内置管线（审批卡要展示目标地址 / 反查的元素文本），完整名在这里逐个
        // 列举放行（不搞前缀通配——新工具忘了配确认语义时宁可双重询问也不悄悄放行）。
        // r41 页面输入原语（page_type）同机制加入，四个完整名。
        if (toolName === PAGE_TOOL_FULL_NAME
          || toolName === PAGE_SNAPSHOT_TOOL_FULL_NAME
          || toolName === PAGE_CLICK_TOOL_FULL_NAME
          || toolName === PAGE_TYPE_TOOL_FULL_NAME) return { behavior: 'allow', updatedInput: input };
        const outcome = await onPermission({ title: toolName, detail: summarizeInput(input) });
        if (outcome === 'allow') return { behavior: 'allow', updatedInput: input };
        return { behavior: 'deny', message: '用户在 Vela 中拒绝了该操作' };
      },
      // 自动放行档：bypass 下 CLI 不调 canUseTool，桥侧对操作零拦截——挂内网红线钩子补上
      // 「访问本机 / 内网地址要问一次」（每步审批档不挂，canUseTool 本来就在问）。signal 是
      // 本轮的中止信号：停止按钮 / session.cancel 时钩子按拒绝收场、等待中的卡片由桥撤下。
      // onToolUse：bypass 档的 tool_use_id 关联通道（canUseTool 不在场，钩子第二参顶上）。
      // R2-06②：与 canUseTool 同一口径——只对三个页面工具 arm（钩子第一参的 tool_name
      // 甄别），普通工具不占交付槽、不制造冲突
      ...(wantsPrivateAddressHook(session)
        ? bypassHookOptions({ onPermission, turnSignal: signal, onToolUse: (id, toolName) => {
            if (toolName === PAGE_SNAPSHOT_TOOL_FULL_NAME
              || toolName === PAGE_CLICK_TOOL_FULL_NAME
              || toolName === PAGE_TYPE_TOOL_FULL_NAME) naSlot.arm(id);
          } })
        : {}),
      // r33 读页：扩展 hello 上报 pageReadV1 能力才挂 SDK 进程内 MCP 读页工具（旧扩展
      // 不挂载——工具不存在，模型自然不会调）；r40 起该 server（vela-page 1.1.0）同时
      // 带页面操作原语 page_snapshot_interactive / page_click，act 能力缺失由 handler
      // 自报升级提示（挂载条件不变）。strictMcpConfig 只认 options.mcpServers，
      // 不读宿主机器用户自己的 .mcp.json / settings / 插件 MCP 配置——桥托管的会话
      // 不应吃宿主的 MCP（PRD F1 明确）。requestExt 没接上（异常装配）时同样不挂。
      // mcpServers 必须是「记录」按 server 名作 key：真实 CLI 探针实证传数组时完整工具名
      // 变成 mcp__<数组下标>__read_current_page（mcp__0__…），canUseTool 的放行分支比对
      // mcp__vela-page__… 永不命中 → default 档双重询问；key 用 PAGE_SERVER_NAME 才得到
      // mcp__vela-page__read_current_page。
      ...(caps?.pageRead && typeof requestExt === 'function'
        ? {
            mcpServers: { [PAGE_SERVER_NAME]: createPageReadMcpServer({ caps, requestExt, onPermission, onPermissionWithGrant, consumeGrant, isCtxLive, ...deliveryDeps }) },
            strictMcpConfig: true,
          }
        : {}),
    };

    // TodoWrite 首次拿到全量 input 时发一次 plan：assistant 全量块优先，
    // 没到过就用累积的入参分片兜底（防流式丢块）。成功即清缓冲。
    const tryEmitPlan = (id, name, input) => {
      if (planEmitted.has(id)) return;
      const ev = planEventForTool(name, input);
      if (!ev) return;
      planEmitted.add(id);
      toolInputBuf.delete(id);
      emit(ev);
    };

    // r42 兜底：CLI 消亡（迭代器结束但没有 result 消息）或迭代器抛错时，turn_end error 本身
    // 前端渲染不出来——扩展侧 agent 轮的 live 渲染只画 message_chunk 正文，state.error 无人
    // 消费（r42 真机「卡片全程零反馈、进程消亡无痕迹」的桥侧成因）。先发一条可见错误进正文
    // 再收场。协议零新事件种类：message_chunk / turn_end 都是既有 kind，error 是 turn_end
    // 既有字段；旧前端把文案当正文画，新前端同款。
    const endTurnError = (message) => {
      emit({ kind: 'message_chunk', text: (streamed > 0 ? '\n\n' : '') + message });
      endTurn({ kind: 'turn_end', stopReason: 'error', error: message });
    };

    const hung = new Promise((resolve) => { hungResolve = resolve; });
    try {
      const it = queryImpl({ prompt: text, options })[Symbol.asyncIterator]();
      while (true) {
        // 逐条 race：abort 宽限超时后 hung 落定 → 放弃卡死的循环，走下方强制收场
        const r = await Promise.race([it.next(), hung]);
        if (!r || r.done || r.hung) break;
        const message = r.value;
        if (signal.aborted) break;
        switch (message.type) {
          case 'system':
            if (message.subtype === 'init' && message.session_id) {
              session.agentSessionId = message.session_id;
              emit({ kind: 'session_info', agentSessionId: message.session_id });
            }
            break;
          case 'stream_event': {
            const ev = message.event ?? {};
            if (ev.type === 'content_block_delta' && ev.delta) {
              if (ev.delta.type === 'text_delta' && ev.delta.text) {
                streamed += ev.delta.text.length;
                emit({ kind: 'message_chunk', text: ev.delta.text });
              } else if (ev.delta.type === 'thinking_delta' && ev.delta.thinking) {
                emit({ kind: 'thought_chunk', text: ev.delta.thinking });
              } else if (ev.delta.type === 'input_json_delta' && ev.delta.partial_json) {
                // 工具入参分片累积：assistant 全量块丢失时，tool_result 前用它兜底还原计划
                const id = streamBlockIds.get(ev.index);
                if (id != null) toolInputBuf.set(id, (toolInputBuf.get(id) || '') + ev.delta.partial_json);
              }
            } else if (ev.type === 'message_start') {
              streamBlockIds.clear(); // 块序号按消息重排：新消息开始清掉上一条的映射
            } else if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
              const id = ev.content_block.id;
              streamBlockIds.set(ev.index, id);
              toolNameById.set(id, ev.content_block.name || '');
              if (!toolSeen.has(id)) {
                toolSeen.add(id);
                const t0 = Date.now();
                toolT0.set(id, t0);
                // parent_tool_use_id 非空 = 子智能体内部的工具调用，前端按它归组
                emit({ kind: 'tool_call', id, title: toolTitle(ev.content_block.name, {}), ts: t0, parentId: message.parent_tool_use_id || '' });
              }
            }
            break;
          }
          case 'assistant': {
            // 完整 tool_use 块在此有全量 input：未见的补发 tool_call，
            // 已见的发 tool_call_update 补 detail（流事件起步时 input 还是空的）
            for (const block of message.message?.content ?? []) {
              if (block.type !== 'tool_use') continue;
              const input = block.input ?? {};
              toolNameById.set(block.id, block.name || '');
              if (!toolSeen.has(block.id)) {
                toolSeen.add(block.id);
                const t0 = Date.now();
                toolT0.set(block.id, t0);
                emit({ kind: 'tool_call', id: block.id, title: toolTitle(block.name, input), detail: formatToolInput(redactToolInput(block.name, input)), ts: t0, parentId: message.parent_tool_use_id || '' });
              } else {
                emit({ kind: 'tool_call_update', id: block.id, title: toolTitle(block.name, input), detail: formatToolInput(redactToolInput(block.name, input)) });
              }
              // 计划预览：TodoWrite 首次拿到全量 input 在这里发（此后 tool_result 兜底不会再发）
              tryEmitPlan(block.id, block.name, input);
            }
            break;
          }
          case 'user': {
            for (const block of message.message?.content ?? []) {
              if (block.type === 'tool_result') {
                const t0 = toolT0.get(block.tool_use_id);
                toolT0.delete(block.tool_use_id);
                emit({
                  kind: 'tool_call_update',
                  id: block.tool_use_id,
                  status: block.is_error ? 'failed' : 'completed',
                  result: formatToolResult(block.content),
                  ...(t0 != null ? { durationMs: Date.now() - t0 } : {}),
                });
                // 防流式丢块：assistant 全量块没到过时，TodoWrite 靠累积的入参分片在这里补发计划
                const rname = toolNameById.get(block.tool_use_id);
                if (rname) tryEmitPlan(block.tool_use_id, rname, parseJsonOrNull(toolInputBuf.get(block.tool_use_id)));
                // r43 C 包：快照 tool_result 已写入会话 → 关联提交 staging（is_error=true → 丢弃）。
                // 提交条件=「SDK 工具结果已成功写入会话」（TRD §3.2 桥链提交点）；fire-and-forget，
                // 提交失败 / 超时不收场——SW 侧 staging 未被提交同样不会进权威交付集（证据不足拒绝授权）
                const naRec = deliveryDeps.deliveryRecord.take(block.tool_use_id);
                if (naRec && typeof requestExt === 'function') {
                  Promise.resolve(requestExt('na.delivery.commit', {
                    taskId: naRec.taskId,
                    toolUseId: block.tool_use_id,
                    ok: !block.is_error,
                    swGen: naRec.swGen || '',
                  }, 8000)).catch(() => {});
                }
              }
            }
            break;
          }
          case 'result': {
            sawResult = true;
            // 无增量（如纯工具轮次后直接出结果）时兜底整段输出
            if (streamed === 0 && message.subtype === 'success' && message.result) {
              emit({ kind: 'message_chunk', text: message.result });
              streamed += 1;
            }
            if (typeof message.total_cost_usd === 'number' || typeof message.duration_ms === 'number') {
              emit({
                kind: 'usage',
                ...(typeof message.total_cost_usd === 'number' ? { costUSD: message.total_cost_usd } : {}),
                ...(typeof message.duration_ms === 'number' ? { durationMs: message.duration_ms } : {}),
              });
            }
            break;
          }
          default:
            break; // 未知消息类型丢弃
        }
      }
      if (!signal.aborted && !sawResult) {
        // 迭代器干净结束但没有 result 消息：CLI 子进程异常死亡（正常收尾必有 result）。
        // 兜底发可见错误结束轮次，不再静默收成 stopReason:'end'
        endTurnError('本轮没有正常结束：Claude Code 进程在给出结果前退出。上面的进度仅供参考，可重发消息重试。');
      } else {
        endTurn({ kind: 'turn_end', stopReason: signal.aborted ? 'cancelled' : 'end' });
      }
    } catch (err) {
      if (signal.aborted) {
        endTurn({ kind: 'turn_end', stopReason: 'cancelled' });
      } else {
        endTurnError(`本轮没有正常结束：${err?.message || String(err)}`);
      }
    } finally {
      // r43 C 包：清本轮残留关联——未提交的 staging 随之失效（下轮新任务域，旧关联不跨轮）
      naStaging.clear();
      naSlot.reset();
      naSwGenCur = '';
      clearTimeout(graceTimer);
      signal.removeEventListener('abort', onAbort);
    }
  },
};

function toolTitle(name, input) {
  const detail = summarizeInput(input);
  return detail ? `${name}: ${detail}` : `${name}`;
}

// 入参分片累积串 → JSON（不成形/为空返回 null，兜底路径静默放弃）
function parseJsonOrNull(s) {
  if (!s) return null;
  try { return JSON.parse(s); } catch { return null; }
}

// 审批卡与工具行的单行摘要：挑最有辨识度的字段，截 120 字符
function summarizeInput(input) {
  const s = typeof input === 'string' ? input
    : input?.command || input?.file_path || input?.path || input?.pattern || input?.url || input?.prompt || '';
  const line = String(s).replace(/\s+/g, ' ').trim();
  return line.length > 120 ? line.slice(0, 117) + '…' : line;
}

// 步骤详情的完整输入：逐键一行 `key: value`（标量原样，其余 JSON 化），截 1200 字符
function formatToolInput(input) {
  if (input == null) return '';
  if (typeof input !== 'object') return capLine(String(input), 1200);
  const lines = [];
  for (const [k, v] of Object.entries(input)) {
    const val = typeof v === 'string' ? v : JSON.stringify(v);
    lines.push(`${k}: ${String(val).replace(/\s+/g, ' ').trim()}`);
  }
  return capLine(lines.join('\n'), 1200);
}

// page_type 的写入原文不进步骤详情（r41 复审第 1 条：审批卡对敏感框只给字符数，步骤行
// 不能把 text 原文旁路出去——两个 emit 出口都先过这里）。掩码按「非敏感框也可能刚被用户
// 改成敏感框」的保守口径：text 与 wait_text 一律只给字符数——wait_text 常与 text 同值
//（等页面回显刚写入的内容，r41 复审第 2 轮 B2），原文落步骤详情=同一条旁路；其余键原样
// 保留给排查。
// 边界声明（r41 复审第 2 轮 S3）：这里的零回显承诺覆盖 Vela 自身持久化的消息元数据
//（步骤详情 / 审批卡 / 工具结果文本）；Claude CLI 原生 transcript 是 SDK 的独立持久化
// 路径，不在本承诺范围内（复审档案记录为已知边界）。
export function redactToolInput(toolName, input) {
  if (toolName !== PAGE_TYPE_TOOL_FULL_NAME || input == null || typeof input !== 'object') return input;
  const out = { ...input };
  if ('text' in out) out.text = `（${String(out.text ?? '').length} 字符，内容不展示）`;
  if ('wait_text' in out) out.wait_text = `（${String(out.wait_text ?? '').length} 字符，内容不展示）`;
  return out;
}

// 步骤详情的工具结果：content 为字符串或块数组——text 块取文本；image 块（r35 读页自动
// 截图兜底）换占位符，base64 大块不进 UI；其余块 JSON 化，整体截 2500 字符
function formatToolResult(content) {
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    text = content.map((b) => (typeof b === 'string' ? b : b?.type === 'text' ? (b.text ?? '') : b?.type === 'image' ? '[图片]' : JSON.stringify(b))).join('\n');
  } else if (content != null) text = JSON.stringify(content);
  return capLine(text.trim(), 2500);
}

function capLine(s, max) {
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}
