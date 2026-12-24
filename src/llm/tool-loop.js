// LLM 任务模式的工具循环：请求模型 → 有工具调用则校验参数、（需要时）征得用户同意、执行、
// 把结果按协议回填 → 再请求模型，直到模型不再调用工具或步数用尽。
// 纯逻辑零 DOM / chrome 依赖：模型调用与工具执行都由调用方注入，Node 下可直接单测。
// 事件沿用 agent 归一化词汇（message_chunk / tool_call / tool_call_update / turn_end），
// UI 直接复用 agent/render.js 的状态归并与步骤渲染。

const RESULT_LIMIT = 24000; // 回填给模型的单个工具结果上限（字符）
const DISPLAY_LIMIT = 2000; // 步骤卡片里展示的结果上限

function truncate(s, n) {
  s = String(s ?? '');
  return s.length > n ? `${s.slice(0, n)}\n…（已截断，原长 ${s.length} 字符）` : s;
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
  if (args.__invalid !== undefined) return `参数不是合法 JSON：${truncate(args.__invalid, 200)}`;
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
 *   { action:'redline', redLine, card, target } 红线卡 | { action:'block', message, note? } 不执行。
 *   结论带 site 且是「网站规则自动放行」（run + site-allowed）或「网站禁止」（block + site-blocked）时，
 *   循环随 note 一起发 rowAction { kind: 'site-allowed' | 'site-blocked', site }，界面据此在步骤行上放
 *   「撤销」/「解除禁止」按钮；结论没带 site 就没有 rowAction。
 *   只读工具也要过一遍（闸门对它应当立刻返回）。交了闸门而它这一次抛错、没有返回、返回的不是对象、
 *   action 不认识：按「问」收口（GATE_FAILED）——每个工具都问，只读工具也问，宁可多问。
 *   完全没交闸门才是接线以前的行为：按工具自己的 needsApproval。
 * @param {Function} o.onEvent 归一化事件回调
 * @param {AbortSignal} o.signal
 * @param {number} o.maxSteps 最多请求模型的轮数
 * @param {object} [o.state] 调用方（界面层）为本轮建的共享状态袋（如截图预算 shotUsed），
 *        只读透传给 tool.run 的 ctx——循环本身不读写它
 * @returns {Promise<{stopReason:'end'|'cancelled'|'max_steps'|'error', error?:string, messages}>}
 */
export async function runToolLoop({ messages, tools, callModel, approve, gate, onEvent, signal, maxSteps = 12, state = null }) {
  const history = [...messages];
  const byName = new Map(tools.map((t) => [t.name, t]));
  const emit = (e) => { try { onEvent?.(e); } catch { /* 渲染异常不打断循环 */ } };
  let wroteText = false;
  const end = (stopReason, error = '') => {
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
      const title = stepTitle(tool || { name: call.name }, args);
      const detail = JSON.stringify(args, null, 2);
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
        try { got = await gate({ tool, args, title }); } catch { /* 抛错：下面同样按「问」收口 */ }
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
        if (act === 'block') { finish('failed', verdict.message || '用户不允许执行这个操作。', true); continue; }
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
        // state：调用方的本轮共享状态袋（截图额度记账），循环不读写，只透传
        const out = await tool.run(args, {
          signal,
          step,
          maxSteps,
          ...(state ? { state } : {}),
          ...(verdict ? { decision: verdict } : {}),
        });
        // 工具可返回字符串，或 { text, attachments } 带原文件附件
        if (out && typeof out === 'object' && typeof out.text === 'string') finish('completed', out.text, false, out.attachments);
        else finish('completed', typeof out === 'string' ? out : JSON.stringify(out, null, 2));
      } catch (e) {
        if (signal?.aborted) { finish('cancelled', '用户已停止'); return end('cancelled'); }
        finish('failed', `执行失败：${e?.message || e}`, true);
      }
    }
  }
  return end('max_steps');
}
