// LLM 任务模式的工具循环：请求模型 → 有工具调用则校验参数、（需要时）征得用户同意、执行、
// 把结果按协议回填 → 再请求模型，直到模型不再调用工具或步数用尽。
// 纯逻辑零 DOM / chrome 依赖：模型调用与工具执行都由调用方注入，Node 下可直接单测。
// 事件沿用 agent 归一化词汇（message_chunk / tool_call / tool_call_update / turn_end），
// UI 直接复用 agent/render.js 的状态归并与步骤渲染。
// r42（§9C）：步骤标题 / 明细统一消费 buildDisplayArgs 展示副本（type_text 的写入内容
// 永不进卡片）；__invalid 的 UI 展示用固定错误（模型协议面保留截断原文）；run 结果支持
// {text, isError:true}；gate verdict 支持 terminal:true（nav-guard returned 终局，立即停止
// 模型循环，stopReason='returned'）；gate 链首步的 resolveTarget 结果经 state 袋贯穿进 run ctx。
// buildDisplayArgs 在 browser-tools.js（展示脱敏单点，TRD §3.9）；该模块顶部无 chrome
// 访问（都在函数内），Node 单测可导入；经它 → perm/runtime.js → 本模块的环形引用
// 全部是函数体内取值，模块求值期不解引用，安全。

import { buildDisplayArgs } from './browser-tools.js';
import { NA_DELIVERY_MESSAGES, formatNavErrorText, navErrorBlock } from './nav-contracts.js';

export const RESULT_LIMIT = 24000; // 回填给模型的单个工具结果上限（字符）；snapshot_interactive 的截断边界按它整行预截（r43 C，两边共用同一常量）
const DISPLAY_LIMIT = 2000; // 步骤卡片里展示的结果上限

function truncate(s, n) {
  s = String(s ?? '');
  return s.length > n ? `${s.slice(0, n)}\n…（已截断，原长 ${s.length} 字符）` : s;
}

// r43 C（K4）：SW 权威登记提交镜像（chrome 只在函数体内取，Node 单测无 chrome 时静默跳过——
// 本地提交照常，权威侧由执行前 verify 的 fail-closed 兜底）。stale-generation 不重试：
// SW 已换代 = 权威侧没有这批 staging，本地已提交的编号会执行前被 verify 拒（fail-closed）
async function naCommitMirror(navGuard, m) {
  if (typeof chrome === 'undefined' || !chrome.runtime || typeof chrome.runtime.sendMessage !== 'function') return;
  let swGen = navGuard.swGen || '';
  if (!swGen) {
    try {
      const h = await chrome.runtime.sendMessage({ type: NA_DELIVERY_MESSAGES.hello });
      if (h && h.ok === true && typeof h.swGen === 'string' && h.swGen) { swGen = h.swGen; navGuard.swGen = swGen; }
    } catch { return; }
  }
  try {
    await chrome.runtime.sendMessage({
      type: NA_DELIVERY_MESSAGES.commit,
      params: { // K4 信封：请求字段装 params（hub.handle 按 msg.params 读；与 browser-tools naMessage 同款）
        taskId: navGuard.taskId,
        batchId: m.batchId,
        deliveredEntryIds: m.entryIds,
        swGen,
      },
    });
  } catch { /* 传输失败同上：verify 兜底 */ }
}

// 轨迹修复（纯函数）：assistant.toolCalls 里没有等到 tool 结果消息的调用，就地补一条
// 「未执行」。旧版本停止的工具轮存过这种残缺轨迹——OpenAI / Anthropic 协议要求每个
// tool_call_id 都有响应，缺了的话这条轨迹每次回传都会被服务端 400 拒掉
// （「An assistant message with 'tool_calls' must be followed by tool messages…」）。
// 完整轨迹原样返回（新建数组，内容不变）。
export function repairToolTrail(messages) {
  const out = [];
  let pending = null; // [id, name]：最近一条 assistant.toolCalls 中尚无结果消息的调用
  const flush = () => {
    if (!pending) return;
    for (const [id, name] of pending) out.push({ role: 'tool', toolCallId: id, name, content: '（本轮已停止，这个工具调用没有执行）' });
    pending = null;
  };
  for (const m of messages) {
    if (m?.role === 'assistant' && m.toolCalls?.length) {
      flush(); // 上一组若有缺口，先在其后补齐（tool 消息滞后到别的轮次救不了协议校验）
      out.push(m);
      pending = m.toolCalls.map((c) => [c.id, c.name]);
    } else if (m?.role === 'tool' && pending) {
      pending = pending.filter(([id]) => id !== m.toolCallId);
      out.push(m);
    } else {
      flush();
      out.push(m);
    }
  }
  flush();
  return out;
}

// 极简 JSON Schema 校验：只覆盖工具定义里用到的 type/required/enum，够挡住模型乱填
export function validateArgs(schema, args) {
  if (!schema || schema.type !== 'object') return '';
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '参数必须是 JSON 对象';
  // 畸形 JSON 的失败结果不携带原文（B03）：原始文本会经工具消息进事件流 / 轨迹（后续还会被
  // 审批卡第一帧画进 DOM）。固定文案足以让模型重试；原文只留在模型协议面的 raw 字段里不外漏
  if (args.__invalid !== undefined) return '参数不是合法 JSON（原文不回显），请按工具参数 schema 重新构造参数';
  for (const k of schema.required ?? []) {
    if (args[k] === undefined || args[k] === null || args[k] === '') return `缺少必填参数 ${k}`;
  }
  for (const [k, v] of Object.entries(args)) {
    const p = schema.properties?.[k];
    if (!p) continue;
    const t = Array.isArray(v) ? 'array' : typeof v;
    const want = p.type === 'integer' ? 'number' : p.type;
    if (want && t !== want) return `参数 ${k} 类型应为 ${p.type}`;
    if (p.type === 'integer' && !Number.isInteger(v)) return `参数 ${k} 应为整数`;
    if (p.enum && !p.enum.includes(v)) return `参数 ${k} 取值应为 ${p.enum.join(' / ')}`;
  }
  return '';
}

// 步骤标题：「工具名: 关键参数摘要」，与 agent 适配器同格式（步骤渲染按冒号前取工具名）
function stepTitle(tool, args) {
  const brief = tool?.summarize?.(args) || '';
  return brief ? `${tool?.name || '?'}: ${brief}` : tool?.name || '?';
}

// 闸门自己出错时的结论：按「问」收口——每个工具都问，只读工具也问（宁可多问，不猜）。
// 交给审批的 decision 就是它，界面据 reason 在普通审批卡上多写一行说明。
// src/perm/runtime.js 的 createPermGate 最外层出错也返回它
export const GATE_FAILED = Object.freeze({ action: 'ask', reason: 'gate-failed' });

// 闸门的结论成不成形：得是对象，action 是四种之一；redline 还得带卡片文字（界面只认 card）
function validVerdict(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const act = v.action;
  if (act === 'redline') return !!v.card && typeof v.card === 'object';
  return act === 'run' || act === 'ask' || act === 'block';
}

/**
 * @param {object} o
 * @param {Array} o.messages 统一消息形状（见 openai.js toOpenAiMessages）
 * @param {Array} o.tools [{name, description, parameters, needsApproval?, summarize?, run(args,{signal, decision})}]
 *   run 的 decision 是闸门对这次调用的结论（没交闸门时没有）：批量点击采集拿它带回审批时读到的页面事实
 * @param {Function} o.callModel ({messages, tools, signal, onText}) => Promise<{toolCalls?, error?}>
 * @param {Function} o.approve ({tool, args, title, decision}) => Promise<boolean | {ok, stored?, site?, note?}>
 *   布尔是老契约（true 执行，其余算拒绝）。对象是「在本网站总是允许」的落定：
 *   ok=true 就执行本次调用；stored===true 且 site 是非空字符串时，执行之前先发一帧
 *   tool_call_update，带 note 和 rowAction { kind: 'site-allowed', site }（步骤行画「撤销」）；
 *   规则没存上（stored 缺省或 false）就没有这一帧，其余处理和布尔完全一样
 * @param {Function} [o.gate] 权限闸门（界面侧提供）：每次工具调用在参数校验之后、审批之前问一次，返回
 *   { action:'run', note? } 直接执行（note 写进步骤行）| { action:'ask' } 普通审批卡 |
 *   { action:'redline', redLine, card, target } 红线卡 | { action:'block', message, note? } 不执行 |
 *   { action:'block', terminal:true, message } r42 nav-guard returned 终局（立即停止模型循环）。
 *   调用时带 bag（调用方状态袋原样传入，界面闸门在其中写 resolveTarget 结果供 run ctx 取回）。
 *   结论带 site 且是「网站规则自动放行」（run + site-allowed）或「网站禁止」（block + site-blocked）时，
 *   循环随 note 一起发 rowAction { kind: 'site-allowed' | 'site-blocked', site }，界面据此在步骤行上放
 *   「撤销」/「解除禁止」按钮；结论没带 site 就没有 rowAction。
 *   只读工具也要过一遍（闸门对它应当立刻返回）。交了闸门而它这一次抛错、没有返回、返回的不是对象、
 *   action 不认识：按「问」收口（GATE_FAILED）——每个工具都问，只读工具也问，宁可多问。
 *   完全没交闸门才是接线以前的行为：按工具自己的 needsApproval。
 * @param {Function} o.onEvent 归一化事件回调
 * @param {AbortSignal} o.signal
 * @param {number} o.maxSteps 最多请求模型的轮数
 * @param {object} [o.state] 调用方（界面层）为本轮建的共享状态袋（如截图预算 shotUsed、r42 导航
 *        守卫与 resolveTarget 结果 target），只读透传给 tool.run 的 ctx（target 除外）——循环本身不写它
 * @returns {Promise<{stopReason:'end'|'cancelled'|'max_steps'|'error'|'returned', error?:string, messages}>}
 */
export async function runToolLoop({ messages, tools, callModel, approve, gate, onEvent, signal, maxSteps = 12, state = null }) {
  const history = [...messages];
  const byName = new Map(tools.map((t) => [t.name, t]));
  const emit = (e) => { try { onEvent?.(e); } catch { /* 渲染异常不打断循环 */ } };
  let wroteText = false;
  const end = (stopReason, error = '') => {
    // r43 C：非 'end' 收尾 = 模型没看到（或不会引用）最后一批工具结果——未提交的交付候选
    // 全部作废（staging 从此解析不到，引用即 'not-delivered'）。'end' 不 discard：提交已在
    // 每次模型返回后完成
    if (stopReason !== 'end') {
      try {
        const gd = state && state.navGuard;
        if (gd && gd.delivery && gd.taskId && typeof gd.delivery.discardPending === 'function') gd.delivery.discardPending(gd.taskId);
      } catch { /* 收尾清理不抛 */ }
    }
    // 协议完整性收尾：assistant.toolCalls 的每个 id 都必须有对应的 tool 消息（OpenAI /
    // Anthropic 都硬性要求）。停止 / 出错可能落在某个工具中途，剩余调用没有回填——这样的
    // 轨迹一旦落库，本会话之后的每次请求都会被服务端 400 拒掉。就地补「未执行」结果
    const last = [...history].reverse().find((m) => m.role === 'assistant' && m.toolCalls?.length);
    if (last) {
      const answered = new Set(history.filter((m) => m.role === 'tool').map((m) => m.toolCallId));
      for (const c of last.toolCalls) {
        if (answered.has(c.id)) continue;
        emit({ kind: 'tool_call_update', id: c.id, status: 'cancelled', result: '本轮已停止，未执行', durationMs: 0 });
        history.push({ role: 'tool', toolCallId: c.id, name: c.name, content: '（本轮已停止，这个工具调用没有执行）' });
      }
    }
    emit({ kind: 'turn_end', stopReason, ...(error ? { error } : {}) });
    return { stopReason, ...(error ? { error } : {}), messages: history };
  };

  // B12：守卫终态即时停轮。工具结算（run 结果 / 抛错）里可能已经 markReturned——planNav
  // 拒绝、checkRetry 超限、signalB 无候选、wait_for 两次同键超时都在 tool.run 内发生，
  // 此前循环看不见守卫状态，还会继续请求模型直至 max_steps（终态后多出的模型调用既浪费
  // 又会在最后一步误入 max_steps 暂停）。终态后剩余调用由 end() 按既有补齐逻辑标 cancelled
  const guardReturned = () => !!(state && state.navGuard && state.navGuard.state === 'returned');

  for (let step = 0; step < maxSteps; step++) {
    if (signal?.aborted) return end('cancelled');
    let text = '';
    let sep = wroteText; // 多步之间的正文用空行隔开
    const r = await callModel({
      messages: history,
      tools,
      signal,
      onText: (t) => {
        if (!t) return;
        if (sep) { emit({ kind: 'message_chunk', text: '\n\n' }); sep = false; }
        text += t;
        wroteText = true;
        emit({ kind: 'message_chunk', text: t });
      },
    });
    if (signal?.aborted) {
      // 中断前已流出的正文也要进返回的 messages：调用方持久化整条轨迹，继续轮才不丢这段
      if (text) history.push({ role: 'assistant', content: text });
      return end('cancelled');
    }
    if (r?.error) {
      if (text) history.push({ role: 'assistant', content: text });
      return end('error', r.error);
    }
    // r43 C（K3 提交时点）：模型已收到本轮工具结果 → 把「实际发送」的交付候选提交进交付集，
    // 并向 SW 权威登记镜像（fire-and-forget：镜像失败不回滚本地提交，执行前 verify 兜底）。
    // 提交后才开始处理工具调用——编号在模型引用它之前已可解析；最终回答轮（无工具调用）
    // 也走到这里，通常没有 staged 批次，开销为零
    try {
      const gd = state && state.navGuard;
      const ledger = gd && gd.delivery;
      if (ledger && gd.taskId && typeof ledger.commitPending === 'function') {
        const res = ledger.commitPending(gd.taskId);
        for (const m of res.mirrored || []) naCommitMirror(gd, m);
      }
    } catch { /* 提交异常不拦模型循环：没提交上的编号执行前 verify 会拒（fail-closed） */ }
    const calls = r?.toolCalls ?? [];
    if (!calls.length) {
      // 收尾正文同样入轨：不带工具调用的最终回答只存在于这里，不落轨迹下一轮就看不到
      if (text) history.push({ role: 'assistant', content: text });
      return end('end');
    }

    history.push({ role: 'assistant', content: text, toolCalls: calls });
    for (const call of calls) {
      if (signal?.aborted) return end('cancelled');
      const tool = byName.get(call.name);
      const id = call.id;
      const args = call.arguments ?? {};
      // 展示面统一走 buildDisplayArgs 单点（r42 §3.9）：type_text 只出字符数掩码、__invalid
      // 固定错误；未知工具经可选访问不抛（§9C-1）。模型协议面（validateArgs / history）仍用原始 args
      const display = buildDisplayArgs(tool || { name: call.name }, args);
      const title = stepTitle(tool || { name: call.name }, display);
      const detail = JSON.stringify(display, null, 2);
      emit({ kind: 'tool_call', id, title, detail });
      const t0 = Date.now();
      // attachments：PDF / 图片等原文件（base64），由适配器按协议放进工具结果或随后的用户消息
      const finish = (status, content, isError = false, attachments = null) => {
        emit({ kind: 'tool_call_update', id, status, result: truncate(content, DISPLAY_LIMIT), durationMs: Date.now() - t0 });
        history.push({
          role: 'tool', toolCallId: id, name: call.name, content: truncate(content, RESULT_LIMIT),
          ...(isError ? { isError: true } : {}),
          ...(attachments?.length ? { attachments } : {}),
        });
      };
      if (!tool) { finish('failed', `错误：没有名为 ${call.name} 的工具`, true); continue; }
      const bad = validateArgs(tool.parameters, args);
      if (bad) { finish('failed', `参数错误：${bad}`, true); continue; }
      // 权限闸门：run 直接执行（放行规则写进步骤行），block 不执行；ask / redline 走审批卡（结论随请求
      // 交给界面：红线卡与普通卡在这里分流）。闸门自己出错不打断本轮，按「问」收口（GATE_FAILED）：
      // 交了闸门才有这一步；没交闸门按工具自己的 needsApproval
      let verdict = null;
      if (gate) {
        let got = null;
        // bag：调用方的状态袋原样带给界面侧组合闸门（r42：界面闸门在其中写 resolveTarget
        // 的结果，run ctx 经同一袋取回贯穿——§9C-5）
        try { got = await gate({ tool, args, title, bag: state }); } catch { /* 抛错：下面同样按「问」收口 */ }
        if (signal?.aborted) { finish('cancelled', '用户已停止'); return end('cancelled'); }
        verdict = validVerdict(got) ? got : GATE_FAILED;
      }
      const act = verdict?.action;
      if (act === 'run' || act === 'block') {
        // 步骤行按钮的数据：网站禁止 →「解除禁止」，网站规则自动放行 →「撤销」。
        // 和备注搭同一帧 tool_call_update 发（实践中两者总是同时有）；结论没带 site 就没有 rowAction
        const rowAction =
          verdict.site && ((act === 'block' && verdict.reason === 'site-blocked') || (act === 'run' && verdict.reason === 'site-allowed'))
            ? { kind: act === 'block' ? 'site-blocked' : 'site-allowed', site: verdict.site }
            : null;
        if (verdict.note || rowAction) {
          emit({ kind: 'tool_call_update', id, ...(verdict.note ? { note: verdict.note } : {}), ...(rowAction ? { rowAction } : {}) });
        }
        if (act === 'block') {
          // terminal:true（r42 nav-guard returned 终局）：作为工具结果落库后立即停止模型循环
          //（不再请求模型直至 max_steps），stopReason='returned'；剩余调用由 end() 补「未执行」
          if (verdict.terminal === true) {
            finish('failed', verdict.message || verdict.note || '任务已交还用户。', true);
            return end('returned');
          }
          // D6：闸门 block 结论带 K6 块（runtime 四出口附加字段）→ 失败文本后追加单行错误块
          //（LLM 链文本化模板）；不带块的其他 block 结论文本字节不变
          const blockMsg = verdict.message || '用户不允许执行这个操作。';
          finish('failed', verdict.navError ? `${blockMsg}\n${formatNavErrorText(verdict.navError)}` : blockMsg, true); continue;
        }
      }
      if (act !== 'run' && (tool.needsApproval || act === 'ask' || act === 'redline')) {
        // 审批落定：布尔（允许 / 拒绝）或「在本网站总是允许」的对象 { ok, stored, site, note }。
        // ok=true 就执行本次调用；规则确实存上了（stored===true 且带 site）才在执行之前发一帧
        // 备注 + rowAction，步骤行上出「撤销」——没存上（满了 / 存储坏了）就没有这帧，没有「撤销」
        let ok = false;
        let siteAllow = null;
        try {
          const r = await approve({ tool, args, title, decision: verdict });
          if (r && typeof r === 'object') {
            ok = r.ok === true;
            if (ok && r.stored === true && typeof r.site === 'string' && r.site) {
              siteAllow = { site: r.site, note: typeof r.note === 'string' ? r.note : '' };
            }
          } else ok = r === true;
        } catch { ok = false; }
        if (signal?.aborted) { finish('cancelled', '用户已停止'); return end('cancelled'); }
        if (!ok) { finish('failed', tool.deniedText || '用户拒绝了这个操作。请不要重试同一操作，改用其他方式或直接回答。', true); continue; }
        if (siteAllow) {
          emit({
            kind: 'tool_call_update', id,
            ...(siteAllow.note ? { note: siteAllow.note } : {}),
            rowAction: { kind: 'site-allowed', site: siteAllow.site },
          });
        }
      }
      try {
        // decision：闸门的结论原样交给工具（没交闸门时没有）。
        // step / maxSteps：本次调用在循环里的位置（r37 截图预算「剩余轮数不足不发起」用，只读）；
        // state：调用方的本轮共享状态袋（截图额度记账 / r42 导航守卫与 resolveTarget 结果），
        // 循环除读 state.target 贯穿外不读写，只透传；target：界面闸门 resolveTarget 的结果
        //（没交闸门 / 没解析出就没有，向后兼容）
        const out = await tool.run(args, {
          signal,
          step,
          maxSteps,
          ...(state ? { state } : {}),
          ...(verdict ? { decision: verdict } : {}),
          ...(state?.target ? { target: state.target } : {}),
        });
        // 工具可返回字符串，或 { text, attachments } 带原文件附件；
        // r42（§9C-3）：{ text, isError:true } = 执行前复核失败 → 按 failed 落库（模型协议面同失败）
        if (out && typeof out === 'object' && typeof out.text === 'string') {
          if (out.isError === true) finish('failed', out.text, true);
          else finish('completed', out.text, false, out.attachments);
        }
        else finish('completed', typeof out === 'string' ? out : JSON.stringify(out, null, 2));
        if (guardReturned()) return end('returned'); // B12：终态后不再请求模型
      } catch (e) {
        if (signal?.aborted) { finish('cancelled', '用户已停止'); return end('cancelled'); }
        // D6 文本化模板（LLM 链入口）：结构化错误（deterministic===true，真输入前明确回执）
        // 换单行 K6 错误块；其余保持旧文本字节不变（已发未观察不冒充确定）
        finish('failed', e?.deterministic === true ? formatNavErrorText(navErrorBlock(e)) : `执行失败：${e?.message || e}`, true);
        if (guardReturned()) return end('returned'); // B12：终态后不再请求模型
      }
    }
  }
  return end('max_steps');
}
