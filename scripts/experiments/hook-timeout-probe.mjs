// 第十四轮实验探针：Claude Agent SDK programmatic hooks.PreToolUse 回调超时行为实测。
// 每次调用跑一个用例（一次独立 SDK query()），把全部消息、stderr、钩子进出时间写成 JSONL 日志，
// 末尾打印并落盘一份 verdict（工具执行与否、钩子进出时刻等）。不注册进 test-all / CI（实验脚本）。
// 用法（先在一个临时目录 npm i @anthropic-ai/claude-agent-sdk@<版本>，探针从那里解析 SDK）：
//   node scripts/experiments/hook-timeout-probe.mjs --case <0..5> --out <日志.jsonl> \n//     --sdk-dir <含 node_modules 的临时目录> --work <干净的临时 work 目录>
//   加 --observe-cap-ms <毫秒> / --hard-cap-ms <毫秒> 调整用例 3 的观察窗与兜底（默认 180s / 420s）
//   node scripts/experiments/hook-timeout-probe.mjs --list   列出用例矩阵
// 注意：需要本机 Claude 登录态（SDK 会拉起捆绑 CLI，读 ~/.claude/settings.json 的 env 网关配置）；
// 实跑会产生真实模型调用，别在 CI 跑。
// 只做观察，不改任何全局配置；工作目录用 --work 指定的干净目录（每用例一个子目录）。

import { createRequire } from 'node:module';
import { mkdirSync, appendFileSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
function argOf(name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}
const hasFlag = (name) => args.includes(name);

const CASES = {
  0: { name: 'allow-immediate', desc: '对照：回调立即返回 allow', sleepMs: 0, resolve: 'allow', explicitTimeout: null },
  1: { name: 'deny-immediate', desc: '对照：回调立即返回 deny', sleepMs: 0, resolve: 'deny', explicitTimeout: null },
  2: { name: 'sleep90-default-timeout', desc: '回调 sleep 90s 再返回 allow，不设显式 timeout（验证默认超时 > 90s）', sleepMs: 90_000, resolve: 'allow', explicitTimeout: null },
  3: { name: 'hang-default-timeout', desc: '回调永不 resolve，不设显式 timeout；180s 后 AbortController 兜底放弃观察', sleepMs: null, resolve: 'never', explicitTimeout: null },
  4: { name: 'sleep90-timeout10s', desc: '回调 sleep 90s 再返回 allow，显式 timeout: 10（秒）：验证超时边界与超时后果', sleepMs: 90_000, resolve: 'allow', explicitTimeout: 10 },
  5: { name: 'sleep90-timeout300s', desc: '回调 sleep 90s 再返回 allow，显式 timeout: 300（秒）：验证 timeout 可配置、长等待可行', sleepMs: 90_000, resolve: 'allow', explicitTimeout: 300 },
};

if (hasFlag('--list')) {
  for (const [k, c] of Object.entries(CASES)) console.log(`case ${k}: ${c.name} — ${c.desc}`);
  process.exit(0);
}

const caseId = argOf('--case');
const outPath = argOf('--out');
const sdkDir = argOf('--sdk-dir') || process.cwd();
const workRoot = argOf('--work') || join(process.cwd(), 'work');
if (!(caseId in CASES) || !outPath) {
  console.error('用法: node probe.mjs --case <0..5> --out <日志文件> [--sdk-dir <dir>] [--work <dir>]  （--list 看矩阵）');
  process.exit(2);
}
const testCase = CASES[caseId];

// 解析 SDK 入口（探针脚本在仓库里也能跑：node_modules 在 sdkDir 下）
const requireFromSdk = createRequire(import.meta.url);
const entryPath = requireFromSdk.resolve('@anthropic-ai/claude-agent-sdk', { paths: [resolve(sdkDir)] });
const { query } = await import(pathToFileURL(entryPath).href);

// ---------- 日志 ----------
const t0 = Date.now();
mkdirSync(join(outPath, '..'), { recursive: true });
function log(kind, data) {
  appendFileSync(outPath, JSON.stringify({ t: Date.now() - t0, kind, ...data }) + '\n');
}
log('meta', {
  case: Number(caseId), name: testCase.name, desc: testCase.desc,
  node: process.version, platform: process.platform,
  sdkEntry: entryPath, pid: process.pid,
  explicitTimeoutSec: testCase.explicitTimeout,
});
// SDK 版本（package.json 不在 exports 里，按入口路径旁路读文件）
try {
  const pkgPath = join(entryPath, '..', 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const manifest = JSON.parse(readFileSync(join(entryPath, '..', 'manifest.json'), 'utf8'));
  log('meta', { sdkVersion: pkg.version, bundledCli: manifest.version });
} catch (e) {
  log('meta', { sdkVersion: 'unknown', readErr: String(e).slice(0, 200) });
}

// ---------- 每用例干净工作目录 ----------
const workDir = join(workRoot, `case-${caseId}-${Date.now()}`);
mkdirSync(workDir, { recursive: true });
log('meta', { workDir });

// ---------- 钩子 ----------
let hookEnteredAt = null;
let hookSignalAbortedAt = null;
const hookResult = { entered: false, exited: false, outcome: '', wallMs: null };

async function preToolUseHook(input, toolUseID, { signal }) {
  hookEnteredAt = Date.now();
  hookResult.entered = true;
  log('hook', {
    event: 'enter', toolName: input?.tool_name, toolUseId: toolUseID,
    cmd: String(input?.tool_input?.command ?? '').slice(0, 200),
    signalAbortedAtEntry: signal?.aborted ?? null,
  });
  if (signal && !signal.aborted) {
    signal.addEventListener('abort', () => {
      hookSignalAbortedAt = Date.now();
      log('hook', { event: 'signal-aborted', reason: String(signal.reason?.message ?? signal.reason ?? '').slice(0, 300) });
    }, { once: true });
  }
  if (testCase.resolve === 'never') {
    await new Promise(() => {}); // 永不 resolve
  }
  if (testCase.sleepMs > 0) await new Promise((r) => setTimeout(r, testCase.sleepMs));
  hookResult.exited = true;
  hookResult.wallMs = Date.now() - hookEnteredAt;
  const decision = testCase.resolve; // allow / deny
  hookResult.outcome = decision;
  log('hook', { event: 'exit', decision, wallMs: hookResult.wallMs });
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      permissionDecisionReason: `r14 probe case ${caseId}: ${decision}`,
    },
  };
}

const hooks = {
  PreToolUse: [{
    ...(testCase.explicitTimeout != null ? { timeout: testCase.explicitTimeout } : {}),
    hooks: [preToolUseHook],
  }],
};

// ---------- 看门狗 ----------
const OBSERVE_CAP_MS = Number(argOf('--observe-cap-ms') || 180_000); // 用例 3 的放弃观察上限
const HARD_CAP_MS = Number(argOf('--hard-cap-ms') || 420_000);      // 兜底，防止任何形态挂死探针
const abort = new AbortController();
let capped = null;
const hardTimer = setTimeout(() => { capped = 'hard-cap'; log('note', { msg: 'hard cap reached, aborting query' }); abort.abort(); }, HARD_CAP_MS);
let observeTimer = null;
if (caseId === '3' || hasFlag('--observe-cap')) {
  observeTimer = setTimeout(() => { capped = 'observe-cap'; log('note', { msg: `observe cap ${OBSERVE_CAP_MS}ms reached, aborting query` }); abort.abort(); }, OBSERVE_CAP_MS);
}

// ---------- 跑 query ----------
const PROMPT = `Run exactly one bash command: echo vela-r14-case-${caseId}. Nothing else.`;
log('meta', { prompt: PROMPT });

const options = {
  cwd: workDir,
  permissionMode: 'bypassPermissions', // 与真实接法一致：钩子挂在自动放行下
  maxTurns: 2,
  abortController: abort,
  stderr: (chunk) => log('stderr', { text: chunk }),
  hooks,
};

const seen = { toolUseIds: new Set(), toolResults: [], init: null, result: null };
try {
  for await (const message of query({ prompt: PROMPT, options })) {
    // 记录全部消息（裁剪大字段）
    log('msg', { message: clipMessage(message) });
    if (message.type === 'system' && message.subtype === 'init') {
      seen.init = { model: message.model, permissionMode: message.permissionMode, sessionId: message.session_id };
    }
    if (message.type === 'assistant') {
      for (const block of message.message?.content ?? []) {
        if (block.type === 'tool_use') seen.toolUseIds.add(block.id);
      }
    }
    if (message.type === 'user') {
      for (const block of message.message?.content ?? []) {
        if (block.type === 'tool_result') {
          seen.toolResults.push({
            toolUseId: block.tool_use_id,
            isError: !!block.is_error,
            text: clip(block.content, 600),
          });
        }
      }
    }
    if (message.type === 'result') {
      seen.result = {
        subtype: message.subtype,
        durationMs: message.duration_ms,
        numTurns: message.num_turns,
        permissionDenials: (message.permission_denials ?? []).map((d) => clip(d, 400)),
        resultText: clip(message.result, 600),
        isError: message.is_error,
      };
    }
  }
} catch (err) {
  log('error', { message: String(err?.message ?? err).slice(0, 600) });
} finally {
  clearTimeout(hardTimer);
  if (observeTimer) clearTimeout(observeTimer);
}

// ---------- 判定：工具到底执行没有 ----------
const echoed = seen.toolResults.filter((r) => String(r.text).includes(`vela-r14-case-${caseId}`));
const anyErrorResult = seen.toolResults.filter((r) => r.isError);
const verdict = {
  toolCallSeen: seen.toolUseIds.size > 0,
  toolResultCount: seen.toolResults.length,
  toolExecutedWithOutput: echoed.length > 0,
  toolResultError: anyErrorResult.length > 0,
  hookEntered: hookResult.entered,
  hookExited: hookResult.exited,
  hookOutcome: hookResult.outcome,
  hookWallMs: hookResult.wallMs,
  hookSignalAbortedAtMs: hookSignalAbortedAt != null ? hookSignalAbortedAt - t0 : null,
  queryCapped: capped,
  queryAbortedByUs: abort.signal.aborted,
  wallMsTotal: Date.now() - t0,
};
log('verdict', verdict);
writeFileSync(outPath.replace(/\.jsonl$/, '') + '.verdict.json', JSON.stringify(verdict, null, 2));
console.log(JSON.stringify(verdict, null, 2));

function clip(v, n) {
  try {
    let s = typeof v === 'string' ? v : JSON.stringify(v);
    s = String(s).replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n - 1) + '…' : s;
  } catch { return String(v).slice(0, n); }
}
function clipMessage(message) {
  try {
    const m = JSON.parse(JSON.stringify(message, (k, v) => (typeof v === 'string' && v.length > 800 ? v.slice(0, 800) + '…' : v)));
    return m;
  } catch { return { unserializable: true }; }
}
