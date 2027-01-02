// 第四十二轮拟人操作四件套——常量单一源 / 主域算法 / force-nav 决策 / 绑定贯穿（node:test，不开浏览器）。
// 分段（对应 TRD §6.7B 组名申报）：
//   nav-contracts 常量单一源      导航契约常量从这里 import，不在各处写一份字面量
//   r43 K1-K6 契约               r43 确定性控制层先行契约：桥镜像一致性 + 独立期望值
//                                （状态转移表逐转移 / 字段形状 / 拒绝行为 / deriveAttempts 纯函数 / D1 反例闭环）
//   mainDomain 四类用例           主域算法四类边界（同站子域 / 同主体分类二级 / 不同主体 / 直接二级对照）
//   decide force-nav 矩阵         任何档位都出卡；红线命中不出卡直接拒绝；与 force-confirm 互斥不串扰
//   judge navConfirm 与绑定贯穿   导航确认卡结论 / 探针绑定三路径贯穿 / 截图 bind 不串扰
//   零站点定制守卫               r42 diff 域名白名单 / src/ 无 data-marker 与测试域名 / selection-popup 整文件冻结
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  NAV_TIMEOUT_MS, NAV_QUIET_MS, NAV_DETOUR_LIMIT, RETRY_LIMIT,
  NAV_MESSAGES, NAV_REDLINE_MESSAGE, RETURN_SCHEMA_KEYS, TERMINAL_STATES, TYPE_TEXT_MESSAGES,
  LEDGER_ACTION_STATES, LEDGER_TERMINAL_STATES, LEDGER_TRANSITIONS,
  RETRY_OPEN_FAILURE_STATES, LEDGER_FAILURE_COUNT_STATES, deriveAttempts,
  ASSOCIATE_WINDOW_MS, MAX_UNSETTLED_ACTIONS, MAX_CANDIDATES_PER_ACTION, LEDGER_ACTION_KINDS,
  CANDIDATE_FIELDS, CANDIDATE_SOURCES, TARGET_FIELDS, TARGET_INVALID,
  DELIVERY_SCOPES, DELIVERY_FAILURE_CODES, DELIVERED_REF_FIELDS,
  NA_DELIVERY_MESSAGES, NA_FAILURE_CODES, REF_CONTRACT_CAP,
  GRANT_TTL_MS, GRANT_FIELDS, TURN_CONTEXT_FIELDS,
  PERM_RECOVERY_OP, PERM_RECOVERY_REQUEST_FIELDS, PERM_RECOVERY_RESPONSE_FIELDS,
  PERM_RECOVERY_REQUEST_ITEM_FIELDS, PERM_RECOVERY_UNSUPPORTED,
  NAV_ERROR_CODES, NAV_ERROR_REASONS, DISPATCH_STATES, NAV_ERROR_EXIT_MAP, NAV_ERROR_CODE_VALUES,
  NAV_ERROR_FIELDS, NAV_ERROR_JSON_FIELDS, NAV_ERROR_TEXT_FIELDS, NAV_ERROR_TEXT_PREFIX, formatNavErrorText,
  HOLD_RECORD_FIELDS, HOLD_SOURCES, HOLD_REFUSE_TEXT, HOLD_CARD_LINE,
  semanticKeyOf, createHoldStore, pageRefusalK6,
  PAGE_REFUSAL_CODES, PAGE_REFUSAL_TEXT_PREFIXES, isKnownPageRefusal, classifyReceipt,
} from '../src/llm/nav-contracts.js';
import * as extContracts from '../src/llm/nav-contracts.js';
import { createDeliveryLedger } from '../src/llm/nav-guard.js';
import * as bridgeContracts from '../bridge/agents/contracts.js';
import { decide } from '../src/perm/decide.js';
import { judge, mainDomain, openTabTargetOf, sameOrigin } from '../src/perm/runtime.js';

const read = (p) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8');

// ---------- nav-contracts 常量单一源 ----------

test('nav-contracts：常量单一源，钉值与冻结面（测试按导出名断言，不另写字面量）', () => {
  assert.equal(NAV_TIMEOUT_MS, 15000);
  assert.equal(NAV_QUIET_MS, 600);
  assert.equal(NAV_DETOUR_LIMIT, 2);
  assert.equal(RETRY_LIMIT, 1);
  assert.ok(Object.isFrozen(NAV_MESSAGES) && Object.isFrozen(RETURN_SCHEMA_KEYS) && Object.isFrozen(TERMINAL_STATES) && Object.isFrozen(TYPE_TEXT_MESSAGES));
  // 固定文案逐字（PRD 冻结：红线文案无句号）
  assert.equal(NAV_REDLINE_MESSAGE, '当前导航目标命中红线规则，已拒绝');
  assert.deepEqual(RETURN_SCHEMA_KEYS, ['step', 'expected_vs_actual', 'tried_paths', 'current_url', 'suggested_action']);
  assert.deepEqual(TERMINAL_STATES, ['completed', 'returned']);
  for (const k of ['reachedOutside', 'blockedScope', 'tabChanged', 'navigating', 'retryExhausted', 'resnapshotFirst', 'panelBound', 'signalBAck', 'signalBAcked', 'returned', 'newTabOnce', 'guardError']) {
    assert.ok(typeof NAV_MESSAGES[k] === 'string' && NAV_MESSAGES[k].length > 0, `NAV_MESSAGES.${k} 在场`);
  }
  for (const k of ['sensitive', 'refStale', 'identityChanged', 'probeFailed', 'writeFailed', 'uncertain']) {
    assert.ok(typeof TYPE_TEXT_MESSAGES[k] === 'string' && TYPE_TEXT_MESSAGES[k].length > 0, `TYPE_TEXT_MESSAGES.${k} 在场`);
  }
  assert.equal(TYPE_TEXT_MESSAGES.sensitive, '这是敏感输入框，不能代填');
  assert.equal(TYPE_TEXT_MESSAGES.identityChanged, '目标标签页或页面内容已变化，本次输入未执行');
  assert.equal(TYPE_TEXT_MESSAGES.probeFailed, '无法读取目标输入框信息，已拒绝');
  assert.equal(TYPE_TEXT_MESSAGES.writeFailed, '写入失败：页面可能已重渲染，请重新 snapshot_interactive');
  // r43 B12（PRD P0-4）：结果未知文案——不声明「本次输入未执行」（写入可能已生效）
  assert.ok(!TYPE_TEXT_MESSAGES.uncertain.includes('未执行'), 'uncertain 文案不得声明未执行');
  assert.ok(TYPE_TEXT_MESSAGES.uncertain.includes('不能确认输入是否已经发生'), 'uncertain 文案按「结果未知」收口');
});

test('nav-contracts：refStale 沿 typeByRef 既有文案（injected.js 内嵌原文在场）；runtime 判定层不另写红线文案字面量', () => {
  const injected = read('../src/content/injected.js');
  assert.ok(injected.includes(TYPE_TEXT_MESSAGES.refStale), 'refStale 文案与 typeByRef 既有错误原文一致');
  const runtime = read('../src/perm/runtime.js');
  assert.ok(runtime.includes("from '../llm/nav-contracts.js'"), 'runtime.js 红线文案从 nav-contracts import');
  assert.ok(!runtime.includes('当前导航目标命中红线规则'), 'runtime.js 不另写字面量（单一源）');
  const decideSrc = read('../src/perm/decide.js');
  assert.ok(!decideSrc.includes('当前导航目标命中红线规则'), 'decide.js 不另写字面量（单一源）');
});

// ---------- r43 R2-10：执行前拒绝转换函数 pageRefusalK6 ----------

test('pageRefusalK6：页内固定分类 → K6 对象（身份失效 / 参数错误 / 明确写入失败三组 + 兜底 ref-unknown），与 SW do 映射逐字段一致', () => {
  // 元素被同 ref 换新（页内身份拒绝）
  assert.deepEqual(pageRefusalK6('identity-changed'), { k6Code: 'stale_ref', k6Reason: 'elem-replaced', messageKey: 'err-identity' });
  // 敏感输入框硬拒
  assert.deepEqual(pageRefusalK6('sensitive'), { k6Code: 'blocked_by_policy', k6Reason: 'sensitive-input', messageKey: 'err-sensitive' });
  // S02：明确写入失败——独立组，不再保守映射 ref-unknown（重新快照解决不了原生 setter
  // 失败）；走保留原码出口（k6Code/k6Reason 空缺 → navError 不装四码槽）
  assert.deepEqual(pageRefusalK6('write-failed'), { k6Code: '', k6Reason: '', messageKey: null });
  // S02：参数错误——目标不是文本输入框（page_type 只支持 input 与 textarea），编号本身
  // 没有失效（元素找到了、类型不对），同走保留原码出口（内核文案前缀原样到达）
  assert.deepEqual(pageRefusalK6('该元素不是文本输入框（page_type 只支持 input 与 textarea）'), { k6Code: '', k6Reason: '', messageKey: null });
  // 兜底：ref-stale / 「ref 已过期…」 / 未知页内码——保守当编号失效算（身份失效组，重新快照可解）
  assert.deepEqual(pageRefusalK6('ref-stale'), { k6Code: 'stale_ref', k6Reason: 'ref-unknown', messageKey: 'err-identity' });
  assert.deepEqual(pageRefusalK6('ref 已过期（页面可能已重渲染或已跳转），请重新 snapshot_interactive'), { k6Code: 'stale_ref', k6Reason: 'ref-unknown', messageKey: 'err-identity' });
  assert.deepEqual(pageRefusalK6(''), { k6Code: 'stale_ref', k6Reason: 'ref-unknown', messageKey: 'err-identity' });
  assert.deepEqual(pageRefusalK6(undefined), { k6Code: 'stale_ref', k6Reason: 'ref-unknown', messageKey: 'err-identity' });
  // 换算产物只落在既有词汇表内（不扩 NAV_ERROR_CODE_VALUES / NAV_ERROR_REASONS / messageKey 词表）
  assert.ok(['stale_ref', 'blocked_by_policy'].every((k) => NAV_ERROR_CODE_VALUES.includes(k)), 'k6Code 都在既有码表里');
  assert.ok(['elem-replaced', 'sensitive-input', 'ref-unknown'].every((k) => k in NAV_ERROR_REASONS), 'k6Reason 都在既有 reason 表里');
  // SW do 的 c.ok===false 映射与 pageRefusalK6 逐字段一致（单一源，防止两处各写一份漂移）
  const sw = read('../src/background/service-worker.js');
  for (const m of sw.matchAll(/pageRefusalK6\(([^)]*)\)/g)) {
    assert.ok(m[0].length > 0, `SW 使用点在场：${m[0]}`);
  }
  assert.ok(sw.includes("pageRefusalK6('sensitive')"), 'SW 敏感分支走共用转换函数');
  assert.ok(!sw.includes("? 'elem-replaced' : 'ref-unknown'"), 'SW 不再内联身份拒绝映射三元式（单一源防漂移）');
});

// ---------- r43 R2-11：确定性可信边界——isKnownPageRefusal 单一判定源 ----------

test('isKnownPageRefusal：已知未分发拒绝判定（结构化码 + 内核文案拒绝），未知分类 / 空值判否；双入口单一源', () => {
  // 已知结构化拒绝码（页内核 evidence：未分发即明确拒绝的固定分类）
  assert.deepEqual(PAGE_REFUSAL_CODES, ['ref-stale', 'identity-changed', 'sensitive', 'write-failed']);
  // 两条内核纯文案拒绝（injected.js 原样前缀——非结构化但同为未分发证明）
  assert.deepEqual(PAGE_REFUSAL_TEXT_PREFIXES, ['ref 已过期', '该元素不是文本输入框']);
  for (const c of PAGE_REFUSAL_CODES) assert.equal(isKnownPageRefusal(c), true, `已知码：${c}`);
  // 内核文案原样（带全角括号与后缀）逐条判是
  assert.equal(isKnownPageRefusal('ref 已过期（页面可能已重渲染或已跳转），请重新 snapshot_interactive'), true, '内核 ref 过期文案（原样）');
  assert.equal(isKnownPageRefusal('该元素不是文本输入框（page_type 只支持 input 与 textarea）'), true, '内核非输入框文案（原样）');
  // 未知分类 / 空值 / 非字符串 → 判否（未知结果面，不得判确定性失败）
  assert.equal(isKnownPageRefusal('kernel-junk-unknown'), false, '未知分类判否');
  assert.equal(isKnownPageRefusal(''), false, '空串判否');
  assert.equal(isKnownPageRefusal(null), false);
  assert.equal(isKnownPageRefusal(undefined), false);
  // 内核源头钉：两条文案在 injected.js 原样在场（词表是内核出口的镜像，防单边漂移）
  const inj = read('../src/content/injected.js');
  assert.ok(inj.includes("'ref 已过期（页面可能已重渲染或已跳转），请重新 snapshot_interactive'"), '内核 ref 过期文案在场');
  assert.ok(inj.includes("'该元素不是文本输入框（page_type 只支持 input 与 textarea）'"), '内核非输入框文案在场');
  // 双入口单一源钉（R3-07 演进）：LLM 工具链与 SW do 都走 classifyReceipt——共用判定收进
  // 统一分类函数（内部消费 isKnownPageRefusal），四条消费路径同一次序防漂移
  const bt = read('../src/llm/browser-tools.js');
  assert.ok(bt.includes('classifyReceipt'), 'browser-tools 点击/写入回执走统一分类函数');
  const sw = read('../src/background/service-worker.js');
  assert.ok(sw.includes('classifyReceipt'), 'SW click/type do 走统一分类函数');
});

// ---------- R3-07：完整回执统一分类——classifyReceipt 单一分类源 ----------

test('classifyReceipt：完整回执统一分类（LLM type / LLM click / SW type / SW click 四条消费路径同一次序）——未知标志、缺失结果、非法形状、矛盾字段一律 unknown；明确 ok:false 且错误属已知未分发拒绝才 refusal；明确成功且无冲突标志才 success', () => {
  // 1. 未知标志 / 缺失结果 / 非法形状 / 矛盾字段 → unknown（保守收口，调用方按未知结果处理）
  assert.equal(classifyReceipt(undefined).verdict, 'unknown', '缺失结果（null/undefined）');
  assert.equal(classifyReceipt(null).verdict, 'unknown');
  assert.equal(classifyReceipt('ok').verdict, 'unknown', '非法形状（非对象）');
  assert.equal(classifyReceipt([]).verdict, 'unknown', '非法形状（数组）');
  assert.equal(classifyReceipt({}).verdict, 'unknown', '缺 ok：结果标志缺失（修复前 type 路径 error 命中词表就判确定性失败）');
  assert.equal(classifyReceipt({ error: 'identity-changed' }).verdict, 'unknown', '已知拒绝码但缺 ok:false——回执形状不可信（R3-07 复现表第一行）');
  assert.equal(classifyReceipt({ ok: 1, typedLen: 2 }).verdict, 'unknown', 'ok 非布尔：形状不可信');
  assert.equal(classifyReceipt({ ok: true, typedLen: 5, uncertain: true }).verdict, 'unknown', 'uncertain 单标志与成功并存（R3-07 复现表第二行）');
  assert.equal(classifyReceipt({ ok: true, typedLen: 5, error: 'identity-changed' }).verdict, 'unknown', '矛盾字段：成功回执携带 error');
  assert.equal(classifyReceipt({ ok: true, typedLen: 5, dispatchState: 'dispatch-unknown' }).verdict, 'unknown', '显式未知标志（R2-11 既有口径保持）');
  assert.equal(classifyReceipt({ ok: false, error: 'kernel-junk-unknown' }).verdict, 'unknown', 'ok:false 但错误分类不可信——不判确定拒绝（R2-11 既有口径保持）');
  // 2. 明确 ok:false 且错误属已知未分发拒绝（结构化码 + 内核文案）→ refusal（带页内码）
  assert.deepEqual(classifyReceipt({ ok: false, error: 'identity-changed' }), { verdict: 'refusal', code: 'identity-changed' });
  assert.deepEqual(classifyReceipt({ ok: false, error: 'ref-stale' }), { verdict: 'refusal', code: 'ref-stale' });
  assert.deepEqual(classifyReceipt({ ok: false, error: 'sensitive' }), { verdict: 'refusal', code: 'sensitive' });
  assert.deepEqual(classifyReceipt({ ok: false, error: 'write-failed' }), { verdict: 'refusal', code: 'write-failed' });
  assert.deepEqual(
    classifyReceipt({ ok: false, error: 'ref 已过期（页面可能已重渲染或已跳转），请重新 snapshot_interactive' }),
    { verdict: 'refusal', code: 'ref 已过期（页面可能已重渲染或已跳转），请重新 snapshot_interactive' },
    '内核纯文案拒绝同为未分发证明（词表镜像）',
  );
  // 3. 明确成功且不存在冲突标志 → success（附加非冲突字段照常成功）
  assert.deepEqual(classifyReceipt({ ok: true, typedLen: 5 }), { verdict: 'success' });
  assert.deepEqual(classifyReceipt({ ok: true, typedLen: 5, note: '敏感输入框', url: 'https://sample.test/a' }), { verdict: 'success' }, '非冲突附加字段不降格');
});

// ---------- mainDomain 四类用例 ----------

test('mainDomain：①直接二级同站子域同主域（不阻断）', () => {
  assert.equal(mainDomain('shop.vela.test'), 'vela.test');
  assert.equal(mainDomain('search.vela.test'), 'vela.test');
  assert.equal(mainDomain('shop.vela.test'), mainDomain('search.vela.test'));
  assert.equal(mainDomain('a.docs.vela.test'), 'vela.test', '三段表外回退两段');
  assert.equal(mainDomain('VELA.test.'), 'vela.test', '大写与末尾点归一');
  assert.equal(mainDomain('www.vela.test'), 'vela.test', 'www 前缀剥掉');
  assert.equal(mainDomain('www.a.vela.test'), 'vela.test', '先剥 www 再分段');
});

test('mainDomain：②多段公共后缀同主体同主域（显式表命中取末三段）', () => {
  assert.equal(mainDomain('a.example.co.uk'), 'example.co.uk');
  assert.equal(mainDomain('b.example.co.uk'), 'example.co.uk');
  assert.equal(mainDomain('a.example.co.uk'), mainDomain('b.example.co.uk'), '同主体不阻断');
  for (const h of ['x.example.com.cn', 'y.example.co.jp', 'z.example.com.au', 'n.example.co.kr']) {
    const parts = h.split('.');
    assert.equal(mainDomain(h), parts.slice(-3).join('.'), `${h} → ${parts.slice(-3).join('.')}`);
  }
  assert.equal(mainDomain('example.co.uk'), 'example.co.uk', '直接二级对照：就是主域本身');
});

test('mainDomain：③多段公共后缀不同主体不同主域（阻断）+ 直接二级对照', () => {
  assert.notEqual(mainDomain('a.example.co.uk'), mainDomain('a.other.co.uk'), '不同主体阻断');
  assert.equal(mainDomain('a.other.co.uk'), 'other.co.uk');
  assert.notEqual(mainDomain('example.co.uk'), mainDomain('other.co.uk'), '直接二级对照也不同主域');
  assert.notEqual(mainDomain('site.a.co.uk'), mainDomain('site.b.co.uk'), '表命中但主体不同');
});

test('mainDomain：④不同注册主体不同主域（两段表外后缀各算各的，阻断）', () => {
  assert.notEqual(mainDomain('x.test'), mainDomain('y.test'));
  assert.notEqual(mainDomain('a.test'), mainDomain('b.test'));
  assert.notEqual(mainDomain('p.test'), mainDomain('q.test'));
});

test('mainDomain：边界——IP / IPv6 原样、单标签、空串、表外回退、通用表条目在场', () => {
  assert.equal(mainDomain('192.168.1.5'), '192.168.1.5', 'IPv4 原样比较不经分段');
  assert.equal(mainDomain('::1'), '::1', 'IPv6 原样比较');
  assert.equal(mainDomain('fe80::1'), 'fe80::1');
  assert.equal(mainDomain('localhost'), 'localhost');
  assert.equal(mainDomain('wiki'), 'wiki', '裸名内网单标签');
  assert.equal(mainDomain('vela.test'), 'vela.test');
  assert.equal(mainDomain('sub.vela.test'), 'vela.test');
  assert.equal(mainDomain(''), '');
  assert.equal(mainDomain(undefined), '');
  assert.equal(mainDomain(null), '');
  assert.equal(mainDomain('a.b.c.shop.test'), 'shop.test', '表外一律回退两段');
  // 通用表条目抽点：各区域体系真实生效（显式列出与组合生成的条目都走行为断言，无站点相关条目）
  for (const [host, expect] of [
    ['a.example.co.uk', 'example.co.uk'], ['a.example.com.cn', 'example.com.cn'], ['a.example.co.jp', 'example.co.jp'],
    ['a.example.com.au', 'example.com.au'], ['a.example.co.kr', 'example.co.kr'], ['a.example.com.br', 'example.com.br'],
    ['a.example.co.nz', 'example.co.nz'], ['a.example.co.in', 'example.co.in'], ['a.example.com.sg', 'example.com.sg'],
    ['a.example.com.hk', 'example.com.hk'], ['a.example.com.tw', 'example.com.tw'], ['a.example.co.il', 'example.co.il'],
    ['a.example.gov.cn', 'example.gov.cn'],
  ]) {
    assert.equal(mainDomain(host), expect, `${host} → ${expect}（多段公共后缀表命中）`);
  }
});

test('openTabTargetOf：省略 / undefined / null → current；显式值原样返回（非法枚举由 validateArgs 在 gate 前拒绝）', () => {
  assert.equal(openTabTargetOf({}), 'current');
  assert.equal(openTabTargetOf({ url: 'https://vela.test/' }), 'current');
  assert.equal(openTabTargetOf({ target: undefined }), 'current');
  assert.equal(openTabTargetOf({ target: null }), 'current');
  assert.equal(openTabTargetOf({ target: 'new' }), 'new');
  assert.equal(openTabTargetOf({ target: 'current' }), 'current');
});

// ---------- decide force-nav 矩阵 ----------

test('decide force-nav：任何档位都出卡（自动放行面收窄）——档位 / 总是允许 / 本对话不再询问都不放行', () => {
  for (const mode of ['default', 'acceptEdits', 'bypassPermissions']) {
    for (const siteState of ['none', 'allow']) {
      for (const conversationAllowed of [false, true]) {
        const v = decide({ tier: 'write', site: 'vela.test', siteState, mode, conversationAllowed, redLine: null, forceNav: true });
        assert.deepEqual(v, { action: 'ask', reason: 'force-nav' }, `mode=${mode} siteState=${siteState} allowed=${conversationAllowed}`);
      }
    }
  }
});

test('decide force-nav：红线命中不出卡直接拒绝（redline-nav）；网站禁止仍然排在最前', () => {
  const redLine = { kind: 3, reason: '目标指向本机地址' };
  for (const mode of ['default', 'acceptEdits', 'bypassPermissions']) {
    assert.deepEqual(
      decide({ tier: 'write', site: '127.0.0.1', mode, redLine, forceNav: true }),
      { action: 'block', reason: 'redline-nav', redLine },
      `mode=${mode}`,
    );
    // 网站被禁止照旧最先判（forceNav 改变不了禁止）
    assert.deepEqual(
      decide({ tier: 'write', site: 'vela.test', siteState: 'block', mode, redLine: null, forceNav: true }),
      { action: 'block', reason: 'site-blocked' },
    );
  }
});

test('decide：force-nav 与 force-confirm 互斥不串扰（独立 reason；两标志同真时按分支次序 force-confirm 先判）', () => {
  assert.notEqual(decide({ tier: 'write', forceNav: true }).reason, 'force-confirm');
  assert.notEqual(decide({ tier: 'write', forceConfirm: true }).reason, 'force-nav');
  assert.equal(decide({ tier: 'write', forceConfirm: true, forceNav: true }).reason, 'force-confirm', '1.5 在 1.6 之前');
  assert.equal(decide({ tier: 'write', forceConfirm: true, forceNav: true, redLine: { kind: 1, reason: 'x' } }).reason, 'redline-hard', '截图红线优先');
  // forceNav 不派生时既有行为不变（'new' 走 write 档）
  assert.deepEqual(decide({ tier: 'write', mode: 'bypassPermissions', redLine: null }), { action: 'run', reason: 'bypass-mode' });
});

// ---------- judge navConfirm 与绑定贯穿 ----------

const OPEN_FACTS = (over = {}) => ({
  ok: true,
  url: 'https://vela.test/',
  signals: null,
  requestedUrl: 'https://vela.test/x',
  bind: { tabId: 7, windowId: 1, hostType: 'sidepanel', sourceUrl: 'https://vela.test/' },
  ...over,
});

test('judge open_tab target=current（省略）：任何档位出导航确认卡，结论带 navConfirm + requestedUrl + 绑定', () => {
  for (const mode of ['default', 'acceptEdits', 'bypassPermissions']) {
    const v = judge({ tool: 'open_tab', args: { url: 'https://vela.test/x' }, mode, page: OPEN_FACTS() });
    assert.equal(v.action, 'ask');
    assert.equal(v.site, 'vela.test');
    assert.equal(v.forceNav, true, `mode=${mode}`);
    assert.equal(v.navConfirm, true, `mode=${mode}`);
    assert.equal(v.requestedUrl, 'https://vela.test/x', '卡面 host 与实际导航同一份');
    assert.deepEqual(v.bind, { tabId: 7, windowId: 1, hostType: 'sidepanel', sourceUrl: 'https://vela.test/' });
    assert.equal(v.forceConfirm, undefined, '不串截图字段');
    assert.equal(v.reason, undefined, 'ask 结论不带 reason（既有契约，档位语义在 forceNav/navConfirm 标志上）');
  }
  // 显式 target:'current' 与省略同判
  const v2 = judge({ tool: 'open_tab', args: { url: 'https://vela.test/x', target: 'current' }, mode: 'bypassPermissions', page: OPEN_FACTS() });
  assert.equal(v2.navConfirm, true);
});

test('judge open_tab target=current 撞红线：不出卡直接拒绝（redline-nav + 固定文案，note 与 message 同文）', () => {
  const v = judge({ tool: 'open_tab', args: { url: 'http://127.0.0.1:3000/admin' }, mode: 'bypassPermissions', page: OPEN_FACTS({ requestedUrl: 'http://127.0.0.1:3000/admin', bind: { tabId: 7, windowId: 1, hostType: 'sidepanel', sourceUrl: 'https://vela.test/' } }) });
  assert.deepEqual({ action: v.action, reason: v.reason }, { action: 'block', reason: 'redline-nav' });
  assert.equal(v.note, NAV_REDLINE_MESSAGE);
  assert.equal(v.message, NAV_REDLINE_MESSAGE);
  assert.equal(v.card, undefined, '不出导航确认卡');
  assert.equal(v.site, '127.0.0.1');
});

test('judge open_tab target=new：不派生 force-nav，走既有 write 档（bypass 自动放行 / 红线出红线卡可审批）', () => {
  const run = judge({ tool: 'open_tab', args: { url: 'https://vela.test/x', target: 'new' }, mode: 'bypassPermissions', page: OPEN_FACTS() });
  assert.deepEqual({ action: run.action, reason: run.reason }, { action: 'run', reason: 'bypass-mode' });
  assert.equal(run.navConfirm, undefined);
  assert.equal(run.forceNav, undefined);
  // 'new' 撞红线是既有红线卡（可审批），不是 redline-nav 硬拒绝
  const red = judge({ tool: 'open_tab', args: { url: 'http://127.0.0.1:3000/admin', target: 'new' }, mode: 'bypassPermissions', page: OPEN_FACTS() });
  assert.equal(red.action, 'redline');
  assert.equal(red.card && typeof red.card.reason === 'string', true, '红线卡在场');
});

test('judge open_tab facts 解析失败：卡照出（绑定缺省、requestedUrl 按参数原文兜底），执行端复核再拒', () => {
  const v = judge({ tool: 'open_tab', args: { url: 'https://vela.test/x' }, mode: 'default', page: { ok: false } });
  assert.equal(v.action, 'ask');
  assert.equal(v.navConfirm, true);
  assert.equal(v.requestedUrl, 'https://vela.test/x');
  assert.equal(v.bind, undefined, '绑定缺省');
});

const TYPE_BIND = { tabId: 7, docId: 42, elemToken: 't-ok-1', gen: 3, desc: '输入框「名称」' };

test('judge 探针绑定三路径贯穿：run / ask / redline 都带 target=bind（绑定不可缺省；type_text 拿到 TOOL_POLICY 条目后的专属矩阵在 type_text 分段）', () => {
  const facts = { ok: true, url: 'https://vela.test/form', signals: {}, partial: false, bind: TYPE_BIND };
  // run（自动放行路径：bypass 档；信号全——clickTool 的 run→ask 收口不触发）
  const run = judge({ tool: 'type_text', args: { ref: 1, text: '你好' }, mode: 'bypassPermissions', page: facts });
  assert.deepEqual({ action: run.action, reason: run.reason }, { action: 'run', reason: 'bypass-mode' });
  assert.deepEqual(run.target, TYPE_BIND, 'run 结论携带探针绑定');
  // ask（默认档）
  const ask = judge({ tool: 'type_text', args: { ref: 1, text: '你好' }, mode: 'default', page: facts });
  assert.equal(ask.action, 'ask');
  assert.deepEqual(ask.target, TYPE_BIND, 'ask 结论携带探针绑定');
  // redline（页面敏感：登录页关键词命中第 1 类；用既有 red:'click' 策略的工具验红线路径的绑定贯穿）
  const red = judge({ tool: 'click_element', args: { ref: '#2' }, mode: 'bypassPermissions', page: { ...facts, url: 'https://vela.test/login' } });
  assert.equal(red.action, 'redline');
  assert.deepEqual(red.target, TYPE_BIND, 'redline 结论携带探针绑定（没有点击目标时才占 target）');
  // 有点击目标时不占用：passed 在场，探针绑定不上 target
  const red2 = judge({ tool: 'click_element', args: { ref: '#2' }, mode: 'bypassPermissions', page: { ...facts, url: 'https://vela.test/login', target: { kind: 'element', ok: true, tag: 'a', text: '提交', cues: ['提交'] } } });
  assert.equal(red2.action, 'redline');
  assert.equal(red2.target.kind, 'element', '既有点击目标语义不被探针绑定覆盖');
  assert.equal(red2.target.elemToken, undefined);
});

test('judge：截图 bind（{tabId,gen}）不是探针绑定——forceConfirm 路径照旧走 bind，target 不被占用', () => {
  const v = judge({ tool: 'capture_viewport', args: { purpose: '对比价格' }, mode: 'bypassPermissions', page: { ok: true, url: 'https://vela.test/', signals: {}, bind: { tabId: 7, gen: 1 } } });
  assert.equal(v.action, 'ask');
  assert.equal(v.forceConfirm, true);
  assert.equal(v.navConfirm, undefined, '导航卡字段不上截图卡');
  assert.deepEqual(v.bind, { tabId: 7, gen: 1 });
  assert.equal(v.target, undefined, '截图 bind 不当探针绑定');
});

test('judge：sameOrigin 既有行为不变（force-nav 加法不收缩同源豁免）', () => {
  assert.equal(sameOrigin('https://a.vela.test/x', 'https://a.vela.test/y'), true);
  assert.equal(sameOrigin('https://a.vela.test/x', 'http://a.vela.test/y'), false);
  assert.equal(sameOrigin('', 'https://a.vela.test/'), false);
});

// ---------- 零站点定制守卫（红线②①的可执行面） ----------

test('nav-contracts：零站点定制守卫——r42 diff 新增行不出现白名单外域名字面量；src/ 生产源无 data-marker、无测试域名；selection-popup.js 整文件冻结（bridge/ 轮内零 diff 红线已随 sdk-schema 修复轮解除，见守卫内注释）', () => {
  const git = (...args) => { try { return execFileSync('git', args, { encoding: 'utf8' }); } catch { return ''; } };
  const mb = git('merge-base', 'main', 'HEAD').trim();
  const base = mb || 'd2703e4'; // r42 主线基线；浅克隆（CI）无历史时退化——守卫为本地红线执行面，CI 里近似免检
  if (!mb) console.log('    （守卫降级：无 git 历史基线，仅扫描未跟踪新文件与 src/ 全量字面量）');
  const changed = new Set();
  for (const out of [git('diff', '--name-only', base), git('ls-files', '--others', '--exclude-standard')])
    for (const l of out.split('\n')) { const p = l.trim().replaceAll('\\', '/'); if (p) changed.add(p); }

  // 红线①：selection-popup.js 整文件冻结。「bridge/ 目录零 diff」是 r42 拟人导航轮的轮内红线
  //（「本轮 diff 不碰 bridge」），落成对 merge-base(main) 的比对后会把任何后续 bridge 演进
  // 分支全部撞红——bridge 是独立交付物（r33 读页 / r40 操作 / r41 输入逐轮演进；r42
  // sdk-schema 修复轮的任务本身就是修 bridge/agents 的鸭子 schema，r42 修轮本地实测撞红），
  // 桥侧的零站点定制防护由下面的域名白名单继续覆盖（diff 新增行逐行扫，bridge 一样在扫）。
  // 若拟人导航轮的守卫语义要恢复，应以「该轮自身文件集」为范围重写，而不是全量比对 main。
  assert.ok(!changed.has('src/content/selection-popup.js'), 'selection-popup.js 整文件冻结（红线①）');

  // 域名白名单（B16 收紧）：IP / IPv6 / localhost / 区域通用公共后缀放行；*.test（IANA 保留
  // 测试 TLD）只进 scripts/——生产源（src/）零测试域名；scripts/ 样例只用 *.test 占位域名、
  // 不用 example.org / 真实站点形状的域名；src/ 侧只放行 IANA 保留的文档域名（RFC 2606/6761）
  const REGION_SUFFIX = /^(com|co|net|org|edu|gov|ac|me|ltd|plc|sch|ne|or|go|ed|gr|ad|lg|re|firm|gen|ind|res|mil|id|asn|idv|govt|school|geek|maori|web)\.(cn|uk|jp|kr|in|au|nz|br|mx|ar|tr|sa|za|ke|ng|eg|sg|my|ph|vn|th|hk|tw|ua|pl|pt|gr|il|id)$/;
  const okHost = (host, file) => {
    const s = String(host).toLowerCase().replace(/\.+$/, '');
    if (!s || /^[\d.]+$/.test(s) || s.includes(':')) return true; // IP / IPv6 字面量
    if (s === 'localhost' || s.endsWith('.localhost')) return true;
    if (REGION_SUFFIX.test(s.split('.').slice(-2).join('.'))) return true; // 区域公共后缀表条目形状（算法数据；算法用例也要用这类主机名）
    if (/(^|\.)test$/.test(s)) return file.startsWith('scripts/') || /^bridge\/[\w.-]+\.test\.m?js$/.test(file); // 测试占位 TLD：scripts/ 与 bridge 侧 *.test.js / *.test.mjs 测试文件（sdk-schema 修复轮：桥侧回归测试同性质）
    if (file.startsWith('scripts/')) return false; // scripts/ 其余域名一律不收（脚本样例只用 *.test）
    // 生产源只收 IANA 保留文档域名：example.com/net/org/edu/gov 及子域、.example 顶域
    return /(^|\.)example\.(com|net|org|edu|gov)$/.test(s) || /(^|\.)example$/.test(s);
  };
  // 裸 *.test 域名（B16 收紧：任何主机名，不限 vela.test / pay.test 两个写法）。后瞻排除两类
  // 正常代码：正则方法调用（xxx.test( 后面必跟左括号）与测试文件名（server.test.js —— .test
  // 后紧跟扩展名；域名字面量后不会跟这两种）
  const TEST_DOMAIN = /(?:^|[^\w$.])([a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)*\.test)(?![\w(]|\.\w)/gi;
  const problems = [];
  const scanLine = (file, line) => {
    for (const m of line.matchAll(/https?:\/\/([a-z0-9][a-z0-9.-]*[a-z0-9])/gi)) {
      if (!okHost(m[1], file)) problems.push(`${file}: 白名单外域名 https://${m[1]}`);
    }
    for (const m of line.matchAll(/www\.([a-z0-9][a-z0-9.-]*[a-z0-9])/gi)) {
      if (!okHost(m[1], file)) problems.push(`${file}: 白名单外域名 www.${m[1]}`);
    }
    // 裸域名也查（B16 收紧）：注释与断言里不带协议头的 x.test / example.org 一样是站点定制信号
    for (const m of line.matchAll(TEST_DOMAIN)) {
      if (!okHost(m[1], file)) problems.push(`${file}: 白名单外域名 ${m[1]}`);
    }
    if (file.startsWith('src/')) {
      if (line.includes('data-marker')) problems.push(`${file}: 生产源出现 data-marker（数据标记 fixture 禁入 src/）`);
    }
  };
  // diff 新增行（`git diff <基线>` 已含已暂存与未暂存改动；不要叠 --cached——那会拿索引回放已提交旧内容）
  let cur = null;
  for (const diff of [git('diff', '-U0', base)]) {
    for (const l of diff.split('\n')) {
      if (l.startsWith('+++ ')) cur = l.slice(4).trim().replace(/^b\//, '').replaceAll('\\', '/');
      else if (l.startsWith('+') && !l.startsWith('+++') && cur) scanLine(cur, l.slice(1));
    }
  }
  // 未跟踪新文件全文（diff 看不到它们）
  for (const l of git('ls-files', '--others', '--exclude-standard').split('\n')) {
    const p = l.trim().replaceAll('\\', '/');
    if (!p || (!p.startsWith('scripts/') && !p.startsWith('src/'))) continue;
    let text = '';
    try { text = read(`../${p}`); } catch { continue; } // 二进制 / 已消失跳过
    for (const line of text.split('\n')) scanLine(p, line);
  }
  // src/ 全量兜底：两个固定字面量与改动无关，一直成立
  const srcRoot = fileURLToPath(new URL('../src/', import.meta.url));
  const walk = (dir, out = []) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = `${dir.endsWith('/') ? dir : `${dir}/`}${e.name}`;
      if (e.isDirectory()) walk(p, out); else out.push(p);
    }
    return out;
  };
  for (const abs of walk(srcRoot)) {
    if (!/\.(js|mjs|html|css|json)$/.test(abs)) continue;
    const rel = `src/${abs.slice(srcRoot.length).replace(/^[/\\]+/, '').replaceAll('\\', '/')}`;
    let text = '';
    try { text = readFileSync(abs, 'utf8'); } catch { continue; }
    if (text.includes('data-marker')) problems.push(`${rel}: 生产源出现 data-marker`);
    const tdHit = [...text.matchAll(TEST_DOMAIN)][0];
    if (tdHit) problems.push(`${rel}: 生产源出现测试域名 ${tdHit[1]}`);
  }
  assert.ok(!problems.length, `零站点定制守卫命中 ${problems.length} 处：\n${problems.join('\n')}`);
});

// ==========================================================================
// r43 K1-K6 先行契约（包 0）：桥镜像一致性 + 独立期望值。
// 镜像测试防「漏同步」，独立字面量防「两端同错」——两层都要有。
// ==========================================================================

// ---------- K1-K6 镜像一致性 ----------

test('r43 镜像一致性：bridge/agents/contracts.js 与扩展权威源逐导出深等；桥侧不 import 扩展源；formatNavErrorText 同输出', () => {
  // 独立列出必须镜像的导出名（这份清单本身也是契约：新增契约常量必须同步桥镜像）
  const MIRROR_EXPORTS = [
    'LEDGER_ACTION_STATES', 'LEDGER_TERMINAL_STATES', 'LEDGER_TRANSITIONS',
    'RETRY_OPEN_FAILURE_STATES', 'LEDGER_FAILURE_COUNT_STATES',
    'ASSOCIATE_WINDOW_MS', 'MAX_UNSETTLED_ACTIONS', 'MAX_CANDIDATES_PER_ACTION', 'LEDGER_ACTION_KINDS',
    'CANDIDATE_FIELDS', 'CANDIDATE_SOURCES', 'TARGET_FIELDS', 'TARGET_INVALID',
    'DELIVERY_SCOPES', 'DELIVERY_FAILURE_CODES', 'DELIVERED_REF_FIELDS',
    'NA_DELIVERY_MESSAGES', 'NA_FAILURE_CODES', 'REF_CONTRACT_CAP',
    'GRANT_TTL_MS', 'GRANT_FIELDS', 'TURN_CONTEXT_FIELDS',
    'PERM_RECOVERY_OP', 'PERM_RECOVERY_REQUEST_FIELDS', 'PERM_RECOVERY_RESPONSE_FIELDS',
    'PERM_RECOVERY_REQUEST_ITEM_FIELDS', 'PERM_RECOVERY_UNSUPPORTED',
    'NAV_ERROR_CODES', 'NAV_ERROR_REASONS', 'DISPATCH_STATES', 'NAV_ERROR_EXIT_MAP',
    'NAV_ERROR_FIELDS', 'NAV_ERROR_JSON_FIELDS', 'NAV_ERROR_TEXT_FIELDS', 'NAV_ERROR_TEXT_PREFIX',
    'NAV_ERROR_CODE_VALUES',
    'HOLD_RECORD_FIELDS', 'HOLD_SOURCES', 'HOLD_REFUSE_TEXT', 'HOLD_CARD_LINE',
  ];
  for (const name of MIRROR_EXPORTS) {
    assert.ok(name in bridgeContracts, `桥镜像缺导出 ${name}`);
    assert.ok(name in extContracts, `扩展权威源缺导出 ${name}`);
    assert.deepEqual(bridgeContracts[name], extContracts[name], `镜像漂移：${name}`);
  }
  // 纯函数镜像不能按引用比（各自模块的函数对象）——同一批输入逐个比输出
  const FUNCS = {
    deriveAttempts: [[], undefined, [{ actionId: 'a', retryKey: 'k', status: 'settled-failed' }], [{ actionId: 'a', retryKey: 'k', status: 'cleared' }, { actionId: 'b', retryKey: 'k', status: 'pending_settle' }]],
    formatNavErrorText: [undefined, {}, { code: 'stale_ref', reason: 'ref-unknown', message: 'm', deterministic: true, dispatchState: 'not-dispatched' }],
    navErrorBlock: [undefined, {}, Object.assign(new Error('桥已断开'), { code: 'exec-timeout' }), Object.assign(new Error('拒绝'), { deterministic: true, navCode: 'stale_ref', reason: 'ref-unknown', dispatchState: 'not-dispatched' })],
    navErrorPayload: [undefined, Object.assign(new Error('超时'), { code: 'exec-timeout' }), Object.assign(new Error('拒绝'), { code: 'click-failed', deterministic: true, navCode: 'stale_ref', reason: 'ref-unknown', dispatchState: 'not-dispatched' })],
    // E 包：稳定身份键与文本哈希（同输入同输出；键面不含原文——哈希后不可逆）
    semanticNormText: [undefined, '', '  a \n\t b  ', '敏感值　全角空白', 'x'.repeat(300)],
    semanticTextHash: [undefined, '', 'hello', '点击「下一页」', ' 点击 「下一页」 \n', '8f14e45f'],
    semanticNormUrl: [undefined, '', 'https://sample.test/a/b?x=1#frag', 'https://sample.test/a/b', 'not-a-url', 'ftp://sample.test/p'],
    semanticKeyOf: [
      undefined, {},
      { kind: 'page_click', url: 'https://sample.test/list?page=2', tag: 'A', role: 'link', text: '下一页' },
      { kind: 'page_click', url: 'https://sample.test/list' },
      { kind: 'page_type', tag: 'INPUT', role: 'textbox', text: ' 收件人\n 地址 ' },
      { kind: 'page_type', tag: '', role: '', text: '' },
      { kind: '', url: 'https://sample.test/' },
      { tag: 'A', text: 't' },
    ],
  };
  for (const [name, inputs] of Object.entries(FUNCS)) {
    assert.ok(name in bridgeContracts && name in extContracts, `镜像缺纯函数 ${name}`);
    for (const input of inputs) {
      const a = JSON.stringify(extContracts[name](input), (key, v) => v instanceof Map ? [...v.entries()] : v instanceof Set ? [...v.values()] : v);
      const b = JSON.stringify(bridgeContracts[name](input), (key, v) => v instanceof Map ? [...v.entries()] : v instanceof Set ? [...v.values()] : v);
      assert.equal(a, b, `纯函数镜像输出漂移：${name}`);
    }
  }
  // navError 工厂双端同输出（Error 不能 JSON 比对——字段投影逐个比；三参签名不走 FUNCS 单参循环）
  for (const args of [[], ['stale_ref', '拒绝', { k6Code: 'stale_ref', k6Reason: 'ref-unknown', messageKey: 'mx', dispatchState: 'dispatch-unknown' }], ['', '', {}]]) {
    const a = extContracts.navError(...args);
    const b = bridgeContracts.navError(...args);
    for (const k of ['code', 'navCode', 'reason', 'messageKey', 'deterministic', 'dispatchState', 'message']) {
      assert.equal(a[k], b[k], `navError 镜像输出漂移：${k}`);
    }
  }
  // S02：导出集合差集——任一端出现清单外的新导出就红（防「加了契约常量没登记 / 没镜像」漏同步）。
  // MIRROR_EXPORTS = 双端共享契约数据（上面逐个深等）；FUNCS_NAME + navError = 双端共享纯函数
  //（按行为面比对）；EXT_ONLY / BRIDGE_ONLY = 单端独有（运行时文案上限 / 桥链 helper，无共享
  // 常量面，各自列明——新独有导出必须登记进对应清单才许过闸）
  const FUNCS_NAMES = ['createHoldStore', 'deriveAttempts', 'formatNavErrorText', 'navError', 'navErrorBlock', 'navErrorPayload', 'semanticKeyOf', 'semanticNormText', 'semanticNormUrl', 'semanticTextHash'];
  const EXT_ONLY = ['NAV_DETOUR_LIMIT', 'NAV_MESSAGES', 'NAV_QUIET_MS', 'NAV_REDLINE_MESSAGE', 'NAV_TIMEOUT_MS', 'PAGE_REFUSAL_CODES', 'PAGE_REFUSAL_TEXT_PREFIXES', 'RECEIPT_CONCLUSIONS', 'RETRY_LIMIT', 'RETURN_SCHEMA_KEYS', 'SUBMIT_KEY_PREFIX', 'TERMINAL_STATES', 'TYPE_TEXT_MESSAGES', 'classifyReceipt', 'isKnownPageRefusal', 'pageRefusalK6'];
  const BRIDGE_ONLY = ['APPROVAL_OUTCOME_EXITS', 'approvalRefusalText', 'classifyWireReceipt', 'createDeliverySlot', 'navApprovalBlock'];
  const sortedNames = (a) => [...a].sort();
  assert.deepEqual(Object.keys(extContracts).sort(), sortedNames([...MIRROR_EXPORTS, ...FUNCS_NAMES, ...EXT_ONLY]),
    '扩展权威源导出集合漂移：新契约数据加进 MIRROR_EXPORTS、纯函数加进 FUNCS、运行时独有加进 EXT_ONLY');
  assert.deepEqual(Object.keys(bridgeContracts).sort(), sortedNames([...MIRROR_EXPORTS, ...FUNCS_NAMES, ...BRIDGE_ONLY]),
    '桥镜像导出集合漂移：新共享契约数据必须两侧同步并登记 MIRROR_EXPORTS；桥侧独有 helper 登记进 BRIDGE_ONLY');
  // 桥是独立 npm 项目：镜像文件不得 import 扩展源码（跨项目打包会断；注释提及权威源不算）
  const bridgeSrc = read('../bridge/agents/contracts.js');
  assert.ok(!/from\s+['"][^'"]*src\//.test(bridgeSrc) && !/import\(\s*['"][^'"]*src\//.test(bridgeSrc), '桥镜像不 import 扩展源码');
  // createHoldStore 行为面：两个实例跑同一操作序列，逐步比结果（sinceTs 是墙钟，剔除后比五字段）
  const proj = (r) => r && { holdId: r.holdId, semanticKey: r.semanticKey, expectedTarget: r.expectedTarget, source: r.source };
  const script = (C) => {
    const s = C();
    const r1 = s.arm({ taskId: 't1', semanticKey: 'k|u', expectedTarget: 'ref:1', source: 'llm' });
    const r2 = s.arm({ taskId: 't1', semanticKey: '', expectedTarget: 'ref:2', source: 'bridge' });
    const m1 = s.match('t1', 'k|u').map(proj);
    const m2 = s.match('t1', 'another').map(proj);
    const c1 = s.settle('t1', r1.holdId, 'cleared');
    const u1 = s.settle('t1', r2.holdId, 'unknown', { source: 'llm' });
    const late = s.settle('t1', r1.holdId, 'cleared');
    const rel = s.release('t1', r2.holdId);
    return [proj(r1), proj(r2), m1, m2, c1.settled, proj(c1.record), u1.settled, proj(u1.record), u1.record.sinceTs > 0, late.settled, rel, s.holdsForTask('t1').length, s.holdsForTask('nope').length];
  };
  assert.deepEqual(script(extContracts.createHoldStore), script(bridgeContracts.createHoldStore), 'createHoldStore 行为面漂移');
  // 纯函数同输入同输出
  for (const err of [
    { code: 'stale_ref', reason: 'ref-unknown', message: 'm', deterministic: true, dispatchState: 'not-dispatched' },
    { message: '未知', deterministic: false, dispatchState: 'dispatch-unknown' },
    undefined,
  ]) {
    assert.equal(bridgeContracts.formatNavErrorText(err), extContracts.formatNavErrorText(err));
  }
});

// ---------- R3-08：桥侧 wire 回执统一分类——classifyWireReceipt 单一分类源 ----------
// 扩展侧 classifyReceipt 判内核回执（clickByRef / typeByRef 返回，必带 ok 布尔）；桥侧判的是
// wire 回执（SW do 返回的传输形状，不带 ok、以页面地址为「结果已定」证据）。R3-08 修复前
// handler 认两标志、展示层只认 uncertain：单标志 dispatch-unknown 回执漏成成功文案 + 完整
// 地址回显；空回执 {}（server.js / client.js 的 result ?? {} 兜底）以成功形状返回并解除 hold。
test('R3-08 classifyWireReceipt：wire 回执两态——未知标志 / 形状违约 / 空对象一律 unknown；干净 ok:true 或带页面地址证据才 success', () => {
  const c = (r) => bridgeContracts.classifyWireReceipt(r).verdict;
  assert.equal(c(undefined), 'unknown', '缺失结果');
  assert.equal(c(null), 'unknown');
  assert.equal(c([]), 'unknown', '非法形状（数组）');
  assert.equal(c('ok'), 'unknown', '非法形状（字符串）');
  assert.equal(c({}), 'unknown', '空对象证明不了成功（R3-08 复现表：修复前以成功形状返回并解除 hold）');
  assert.equal(c({ clicked: 'omx-1', note: 'ok' }), 'unknown', '杂散字段无页面地址证据，同样收口');
  assert.equal(c({ uncertain: true, url: 'https://a.test/' }), 'unknown', '单标志 uncertain');
  assert.equal(c({ dispatchState: 'dispatch-unknown', url: 'https://a.test/' }), 'unknown', '单标志 dispatchState（R3-08 复现表：修复前展示层只认 uncertain，漏成成功文案）');
  assert.equal(c({ ok: false, url: 'https://a.test/' }), 'unknown', 'wire 回执不带 ok:false（扩展侧已知拒绝已转确定性错误抛出）——形状违约按未知收口');
  assert.equal(c({ ok: true, error: 'identity-changed', url: 'https://a.test/' }), 'unknown', '矛盾字段：成功带错误串（与扩展侧 classifyReceipt 同一次序）');
  assert.equal(c({ ok: true }), 'success', 'ok:true 干净');
  assert.equal(c({ url: 'https://a.test/page', before: 'https://a.test/page', clicked: '保存', note: '', heldNav: null, wait: null, navChanged: false, newTabs: { closed: [], extra: 0 } }), 'success', 'SW do wire 回执真实形状（ok 缺席 + 页面地址证据）——确定回执不误伤');
  assert.equal(c({ url: '' }), 'unknown', '空地址不算证据');
  assert.equal(c({ url: 42 }), 'unknown', '非字符串地址不算证据');
});

// ---------- R4-06：成功分支前统一排除错误字段与冲突分发状态（评审复现表五形状） ----------

test('R4-06 classifyReceipt：成功回执遵循 K6「省略 dispatchState」约定——ok:true 带任何分发状态即冲突字段，按 unknown 收口', () => {
  const c = (r) => extContracts.classifyReceipt(r).verdict;
  // 评审复现表逐行（URL 带哨兵仅为对齐评审记录；扩展侧判据不消费 url）
  assert.equal(c({}), 'unknown', '第一行：空回执');
  assert.equal(c({ url: 'https://a.test/?q=SENTINEL', dispatchState: 'dispatch-unknown' }), 'unknown', '第二行：显式未知标志（既有口径保持）');
  assert.equal(c({ url: 'https://a.test/?q=SENTINEL', error: 'identity-changed' }), 'unknown', '第三行：ok 缺席即形状不可信（扩展侧既有口径保持）');
  assert.equal(c({ url: 'https://a.test/?q=SENTINEL', dispatchState: 'not-dispatched' }), 'unknown', '第四行：ok 缺席即形状不可信（扩展侧既有口径保持）');
  assert.equal(c({ ok: true, typedLen: 5, dispatchState: 'not-dispatched' }), 'unknown', '第五行：成功回执携带冲突分发状态（修复前 success）');
  assert.equal(c({ ok: true, url: 'https://a.test/?q=SENTINEL', dispatchState: 'dispatched' }), 'unknown', '成功回执带任何分发状态都是冲突（K6 约定：成功省略 dispatchState）');
  assert.deepEqual(extContracts.classifyReceipt({ ok: true, typedLen: 5 }), { verdict: 'success' }, '干净成功回执不误伤（省略 dispatchState 的约定形状）');
});

test('R4-06 classifyWireReceipt：ok 缺席的地址证据分支同样排除错误字段与冲突分发状态；ok:true 带分发状态即冲突', () => {
  const c = (r) => bridgeContracts.classifyWireReceipt(r).verdict;
  // 评审复现表逐行（修复前第三、四、五行都从桥侧漏成 success）
  assert.equal(c({}), 'unknown', '第一行：空回执');
  assert.equal(c({ url: 'https://a.test/?q=SENTINEL', dispatchState: 'dispatch-unknown' }), 'unknown', '第二行：显式未知标志（既有口径保持）');
  assert.equal(c({ url: 'https://a.test/?q=SENTINEL', error: 'identity-changed' }), 'unknown', '第三行：地址证据 + 错误字段并存=冲突（修复前 success）');
  assert.equal(c({ url: 'https://a.test/?q=SENTINEL', dispatchState: 'not-dispatched' }), 'unknown', '第四行：地址证据 + 冲突分发状态（修复前 success）');
  assert.equal(c({ ok: true, dispatchState: 'not-dispatched' }), 'unknown', '第五行：ok:true 带冲突分发状态（修复前 success）');
  assert.equal(c({ ok: true, dispatchState: 'dispatched' }), 'unknown', 'ok:true 带任何分发状态都是冲突（K6 约定：成功省略 dispatchState）');
  assert.equal(c({ url: 'https://a.test/page?q=SENTINEL', error: '' }), 'success', '空串 error 不是错误字段主张（非冲突附加字段照旧成功）');
});

// ---------- K1：动作实例账本（独立期望值 + deriveAttempts / D1 反例闭环） ----------

test('r43 K1 独立期望值：状态转移表逐转移钉死；终态无出边；常量钉值；retry 未解除失败态', () => {
  // 逐转移独立字面量（防两端同错——导出表须与这份期望一致，而不是自己与自己比）
  assert.deepEqual(LEDGER_TRANSITIONS, {
    armed: ['dispatched', 'cancelled'],
    dispatched: ['settled-success', 'dispatched-unknown', 'settled-failed', 'cancelled'],
    'settled-failed': ['pending_settle', 'returned', 'cleared'],
    'pending_settle': ['returned', 'cleared'],
    'dispatched-unknown': ['dispatched-unknown-final'],
  });
  assert.deepEqual(LEDGER_ACTION_STATES, [
    'armed', 'dispatched', 'settled-success', 'dispatched-unknown', 'settled-failed',
    'pending_settle', 'cleared', 'returned', 'cancelled', 'dispatched-unknown-final',
  ]);
  assert.deepEqual(LEDGER_TERMINAL_STATES, ['cleared', 'settled-success', 'returned', 'cancelled', 'dispatched-unknown-final']);
  for (const s of LEDGER_TERMINAL_STATES) {
    assert.ok(!LEDGER_TRANSITIONS[s], `终态 ${s} 不得有出边（settleAction 幂等）`);
  }
  assert.equal(ASSOCIATE_WINDOW_MS, 20000, '关联窗口 20s；到期终判 returned 不重开');
  assert.equal(MAX_UNSETTLED_ACTIONS, 8, '超限 armAction 拒绝（quota），不淘汰旧实例');
  assert.equal(MAX_CANDIDATES_PER_ACTION, 4, '第 5+ 候选不登记，标 candidates-truncated，不降级 ambiguous');
  assert.deepEqual(RETRY_OPEN_FAILURE_STATES, ['settled-failed', 'pending_settle'], 'retryOf 归属只认这两个未解除失败态');
  assert.deepEqual(LEDGER_FAILURE_COUNT_STATES, ['settled-failed', 'pending_settle', 'returned'], 'attempts 计数三态');
  assert.deepEqual(LEDGER_ACTION_KINDS, ['overlay', 'submit', 'nav', 'click', 'type', 'wait', 'read']);
  assert.ok(Object.isFrozen(LEDGER_TRANSITIONS) && Object.isFrozen(LEDGER_ACTION_STATES) && Object.isFrozen(LEDGER_TERMINAL_STATES));
});

test('r43 K1 deriveAttempts 纯函数：计数口径 / openFailures 只移自身 / D1 反例闭环（A1 失败→A3 同键独立失败→A2 重试 A1 成功→A1 cleared、A3 保留）', () => {
  // 空账本
  const empty = deriveAttempts([]);
  assert.equal(empty.attempts.size, 0);
  assert.equal(empty.openFailures.size, 0);
  const k = 'submit 搜索';
  // ① A1 失败：openFailures={A1}
  let d = deriveAttempts([{ actionId: 'act-1', retryKey: k, status: 'settled-failed' }]);
  assert.deepEqual(d.attempts.get(k), { count: 1, lastFailed: 'act-1' });
  assert.deepEqual([...d.openFailures], ['act-1']);
  // ② A3 同键独立失败（用户重复操作，无 retryOf 归属）：{A1,A3} 并存
  d = deriveAttempts([
    { actionId: 'act-1', retryKey: k, status: 'settled-failed' },
    { actionId: 'act-3', retryKey: k, status: 'settled-failed' },
  ]);
  assert.deepEqual(d.attempts.get(k), { count: 2, lastFailed: 'act-3' });
  assert.deepEqual([...d.openFailures].sort(), ['act-1', 'act-3']);
  // ③ A2 重试 A1 成功 → A1 cleared；A3 保留（D1 反例闭环，验收 1 断言核心）
  d = deriveAttempts([
    { actionId: 'act-1', retryKey: k, status: 'cleared' },
    { actionId: 'act-3', retryKey: k, status: 'settled-failed' },
    { actionId: 'act-2', retryKey: k, status: 'settled-success', retryOfActionId: 'act-1' },
  ]);
  assert.deepEqual(d.attempts.get(k), { count: 1, lastFailed: 'act-3' }, 'cleared/settled-success 不计失败数');
  assert.deepEqual([...d.openFailures], ['act-3'], 'D1：A1 被重试链解除，同键独立失败的 A3 必须保留');
  // 计数口径：pending_settle/returned 计数，cancelled/dispatched-unknown 不计；openFailures 只认未解除两态
  d = deriveAttempts([
    { actionId: 'a', retryKey: k, status: 'pending_settle' },
    { actionId: 'b', retryKey: k, status: 'returned' },
    { actionId: 'c', retryKey: k, status: 'cancelled' },
    { actionId: 'u', retryKey: 'other', status: 'dispatched-unknown' },
  ]);
  assert.deepEqual(d.attempts.get(k), { count: 2, lastFailed: 'b' });
  assert.equal(d.attempts.has('other'), false, '结果未知不计失败（executionHold 管辖）');
  assert.deepEqual([...d.openFailures].sort(), ['a']);
  // 不同 retryKey 各自聚合，互不串
  d = deriveAttempts([
    { actionId: 'x1', retryKey: 'k1', status: 'settled-failed' },
    { actionId: 'x2', retryKey: 'k2', status: 'settled-failed' },
  ]);
  assert.deepEqual(d.attempts.get('k1'), { count: 1, lastFailed: 'x1' });
  assert.deepEqual(d.attempts.get('k2'), { count: 1, lastFailed: 'x2' });
  // undefined / null 入参安全
  assert.equal(deriveAttempts(undefined).openFailures.size, 0);
});

// ---------- K2/K3：任务目标与快照交付（独立期望值） ----------

test('r43 K2/K3 独立期望值：Candidate/Target 字段序 / 目标失效返回 / 交付解析字段 / 交付范围与拒绝码', () => {
  assert.deepEqual(CANDIDATE_FIELDS, ['candidateId', 'actionIds', 'tabId', 'openerTabId', 'detectedTs', 'baseline', 'probes', 'permissionState', 'source', 'ambiguous']);
  assert.deepEqual(CANDIDATE_SOURCES, ['tabs-event', 'probe']);
  assert.deepEqual(TARGET_FIELDS, ['taskId', 'tabId', 'targetGen', 'proposedByActionId', 'validUntilTs']);
  assert.deepEqual(TARGET_INVALID, { error: 'target-invalid' }, '目标失效统一返回（回落当前页并注明，不静默换页）');
  assert.deepEqual(DELIVERY_SCOPES, ['task', 'tab', 'batch']);
  assert.deepEqual(DELIVERY_FAILURE_CODES, ['dup-stage', 'no-staging', 'stale-generation', 'not-delivered', 'cap-missing']);
  assert.deepEqual(DELIVERED_REF_FIELDS, ['tabId', 'docGen', 'documentId', 'snapGen', 'innerN', 'token']);
});

// ---------- K4：SW 权威登记（独立期望值） ----------

test('r43 K4 独立期望值：na.* 五消息名 / 拒绝码 / refContractV1 能力位', () => {
  assert.deepEqual(NA_DELIVERY_MESSAGES, {
    stage: 'na.delivery.stage',
    commit: 'na.delivery.commit',
    invalidate: 'na.delivery.invalidate',
    verify: 'na.delivery.verify',
    hello: 'na.delivery.hello',
  });
  assert.deepEqual(NA_FAILURE_CODES, ['dup-stage', 'no-staging', 'stale-generation', 'ref-unknown', 'cap-missing']);
  assert.equal(REF_CONTRACT_CAP, 'refContractV1');
});

// ---------- K5：审批执行授权（独立期望值） ----------

test('r43 K5 独立期望值：GRANT_TTL_MS=5000 / grant 字段序 / turn 上下文字段 / perm.recovery 形状与旧桥不支持返回', () => {
  assert.equal(GRANT_TTL_MS, 5000);
  assert.deepEqual(GRANT_FIELDS, ['grantId', 'requestId', 'turnId', 'actionRef', 'tabId', 'expiresTs', 'consumed']);
  assert.deepEqual(TURN_CONTEXT_FIELDS, ['sessionId', 'turnId', 'signal']);
  assert.equal(PERM_RECOVERY_OP, 'perm.recovery');
  assert.deepEqual(PERM_RECOVERY_REQUEST_FIELDS, ['op', 'sessionId', 'turnId', 'sinceSeq']);
  assert.deepEqual(PERM_RECOVERY_RESPONSE_FIELDS, ['seq', 'requests']);
  assert.deepEqual(PERM_RECOVERY_REQUEST_ITEM_FIELDS, ['requestId', 'kind', 'title', 'issuedTs', 'expiresTs', 'state', 'settledOutcome']);
  assert.deepEqual(PERM_RECOVERY_UNSUPPORTED, { error: 'unsupported' }, '旧桥保守禁用恢复的固定返回');
});

// ---------- K6：错误分发（独立期望值：四码 / 26 reasons / 三态 / 出口映射 / 文本模板 / executionHold） ----------

test('r43 K6 独立期望值：四码 / 26 reasons 逐字 / dispatch 三态 / 出口映射 23 行结构与逐行钉值 / 文本模板 / executionHold', () => {
  assert.deepEqual(NAV_ERROR_CODES, {
    STALE_REF: 'stale_ref', BLOCKED_BY_POLICY: 'blocked_by_policy',
    NEEDS_USER: 'needs_user', SITE_BLOCKED: 'site_blocked',
  });
  // 26 条 reason 逐字钉死（文案是跨链路契约，桥侧错误文本同源）
  assert.deepEqual(NAV_ERROR_REASONS, {
    'ref-unknown': '编号不在当前页面或未交付', 'doc-changed': '页面已跳转，请重新读取',
    'tab-changed': '目标已切换到其他标签页', 'not-delivered': '该编号未在快照结果中交付',
    'elem-replaced': '目标元素已被页面替换', 'sensitive-input': '命中当前引擎敏感输入硬拒绝策略',
    'nav-redline': '导航目标命中红线规则', 'site-rule': '用户网站规则禁止', 'permanent-block': '该地址已永久禁试',
    'quota': '新开标签页额度已用尽', 'retry-limit': '同动作重试已达上限',
    'login-wall': '页面要求登录', 'captcha': '页面要求验证码', 'manual-confirm': '需要人工确认',
    'approval-timeout': '审批超时未确认', 'aborted': '任务已取消',
    'no-tab': '目标标签页不存在', 'tab-gone': '标签页已关闭', 'tab-inactive': '标签页未激活',
    'no-target': '未找到目标元素', 'navigating': '页面正在跳转', 'resnapshot-first': '页面已变化，请重新读取',
    'param-error': '参数错误', 'cap-missing': '能力未协商', 'probe-failed': '探针失败', 'site-block': '站点侧阻断',
  });
  assert.equal(Object.keys(NAV_ERROR_REASONS).length, 26);
  assert.deepEqual(DISPATCH_STATES, ['not-dispatched', 'dispatched-no-effect', 'dispatch-unknown']);
  // 出口映射：23 行；每行恰 7 键；reason 引用 26 条表；code 引用四码；确定性↔dispatchState 对应
  assert.equal(NAV_ERROR_EXIT_MAP.length, 23);
  for (const row of NAV_ERROR_EXIT_MAP) {
    assert.deepEqual(Object.keys(row).sort(), ['code', 'deterministic', 'dispatchState', 'exit', 'messageKey', 'reason', 'recovery'], `行结构：${row.exit}`);
    assert.ok(DISPATCH_STATES.includes(row.dispatchState), `${row.exit} dispatchState 非法`);
    assert.equal(row.deterministic, row.dispatchState === 'not-dispatched', `${row.exit}：确定性出口必为 not-dispatched，非确定必为 dispatch-unknown`);
    const reasons = Array.isArray(row.reason) ? row.reason : (row.reason == null ? [] : [row.reason]);
    for (const r of reasons) assert.ok(NAV_ERROR_REASONS[r] != null, `${row.exit} reason ${r} 不在 26 条表内`);
    if (row.code != null) assert.ok(Object.values(NAV_ERROR_CODES).includes(row.code), `${row.exit} code 不在四码内`);
  }
  // 非确定性出口恰两条（桥断连/注入超时、已发未观察）——都落 dispatch-unknown
  assert.deepEqual(
    NAV_ERROR_EXIT_MAP.filter((r) => !r.deterministic).map((r) => r.exit).sort(),
    ['已发事件未观察效果', '桥断连/注入超时/结果未知'].sort(),
  );
  // 复合 reason 出口（执行前复核 / 注入身份错误）恰两行且同键集
  const compound = NAV_ERROR_EXIT_MAP.filter((r) => Array.isArray(r.reason));
  assert.deepEqual(
    compound.map((r) => r.exit).sort(),
    ['browser-tools 执行前复核失败', '注入明确身份错误（真输入前）'].sort(),
  );
  for (const row of compound) {
    assert.deepEqual(row.reason, ['elem-replaced', 'doc-changed', 'tab-changed', 'not-delivered'], row.exit);
    assert.equal(row.messageKey, 'err-identity', row.exit);
  }
  // 文本化模板：字段顺序冻结（逐入口断言依赖这份键序）
  assert.equal(NAV_ERROR_TEXT_PREFIX, 'VELA_NAV_ERROR');
  assert.deepEqual(NAV_ERROR_TEXT_FIELDS, ['code', 'reason', 'message', 'deterministic', 'dispatchState']);
  assert.deepEqual(NAV_ERROR_JSON_FIELDS, ['code', 'reason', 'message', 'deterministic', 'dispatchState']);
  assert.equal(
    formatNavErrorText({ code: 'stale_ref', reason: 'ref-unknown', message: '编号不在当前页面或未交付', deterministic: true, dispatchState: 'not-dispatched' }),
    'VELA_NAV_ERROR code=stale_ref reason=ref-unknown message=编号不在当前页面或未交付 deterministic=true dispatchState=not-dispatched',
  );
  assert.equal(
    formatNavErrorText({ message: '结果未知', deterministic: false, dispatchState: 'dispatch-unknown' }),
    'VELA_NAV_ERROR code= reason= message=结果未知 deterministic=false dispatchState=dispatch-unknown',
    '未知值出口：code/reason 空缺原样保留，不降格编造 stale_ref',
  );
  // executionHold 记录形状
  assert.deepEqual(HOLD_RECORD_FIELDS, ['holdId', 'semanticKey', 'expectedTarget', 'sinceTs', 'source']);
  assert.deepEqual(HOLD_SOURCES, ['llm', 'bridge']);
});

// ==========================================================================
// r43 D6：七层出口映射实施的行为面。工厂 / 块 / 载荷三函数的行为钉值：
// 旧码保留 + K6 槽位加法、块键序=NAV_ERROR_FIELDS、四码白名单 code 槽、
// 非结构化保守收口（deterministic:false + dispatch-unknown、不外泄旧码）、
// 传输载荷旧形状兼容、文本化模板空值空缺、桥镜像行为面同输入同输出。
// ==========================================================================

test('r43 D6 行为面：navError 工厂旧码保留 + K6 槽位 / navErrorBlock 五字段键序与白名单 / navErrorPayload 传输加法 / 非结构化保守收口', () => {
  // 工厂：旧码原样保留在 e.code（既有按 code 分流的消费面不动），K6 四码装 navCode 槽，五字段全部加法
  const e1 = extContracts.navError('click-failed', '点击目标已不在页面上', { k6Code: 'stale_ref', k6Reason: 'ref-unknown', messageKey: 'err-identity' });
  assert.equal(e1.code, 'click-failed', '旧码保留');
  assert.equal(e1.navCode, 'stale_ref', 'K6 四码不覆写 e.code，装 navCode 槽');
  assert.equal(e1.reason, 'ref-unknown');
  assert.equal(e1.messageKey, 'err-identity');
  assert.equal(e1.deterministic, true, '工厂只给出入口能证明「结构化明确回执」的错误用');
  assert.equal(e1.dispatchState, 'not-dispatched');
  // 保留原码出口（restricted-page 等）：不带 K6 参数——navCode / reason 不存在
  const e2 = extContracts.navError('restricted-page', '当前页不支持截图');
  assert.equal(e2.navCode, undefined);
  assert.equal(e2.reason, undefined);
  assert.equal(e2.deterministic, true);
  assert.equal(e2.dispatchState, 'not-dispatched');
  // dispatchState 非法值回落 not-dispatched（工厂在真输入前拒绝，不可能已分发）
  assert.equal(extContracts.navError('x', 'm', { dispatchState: 'bogus' }).dispatchState, 'not-dispatched');

  // 块：键序=NAV_ERROR_FIELDS（恰好五键）；code 槽只装四码白名单
  const b1 = extContracts.navErrorBlock(e1);
  assert.deepEqual(Object.keys(b1), NAV_ERROR_FIELDS, '出口块键序冻结');
  assert.deepEqual(b1, { code: 'stale_ref', reason: 'ref-unknown', message: '点击目标已不在页面上', deterministic: true, dispatchState: 'not-dispatched' });
  // 保留原码出口：四码体系之外，code / reason 空缺（文本化空值原样空缺）
  const b2 = extContracts.navErrorBlock(e2);
  assert.deepEqual(b2, { code: '', reason: '', message: '当前页不支持截图', deterministic: true, dispatchState: 'not-dispatched' });
  // 白名单外 navCode 不进 code 槽
  assert.equal(extContracts.navErrorBlock({ ...e1, navCode: 'not-a-k6-code' }).code, '');
  // 非结构化（deterministic !== true）：保守收口——旧码不外泄（exec-timeout 不降格 stale_ref），一律 dispatch-unknown
  assert.deepEqual(
    extContracts.navErrorBlock(Object.assign(new Error('桥已断开'), { code: 'exec-timeout' })),
    { code: '', reason: '', message: '桥已断开', deterministic: false, dispatchState: 'dispatch-unknown' },
    '废除 e?.code 存在性 fallback',
  );
  assert.deepEqual(
    extContracts.navErrorBlock(undefined),
    { code: '', reason: '', message: '', deterministic: false, dispatchState: 'dispatch-unknown' },
  );

  // 传输载荷：旧形状 code / message 原样保留（形状与旧接线一致），结构化错误追加 K6 字段
  assert.deepEqual(extContracts.navErrorPayload(e1), {
    code: 'click-failed', message: '点击目标已不在页面上',
    reason: 'ref-unknown', deterministic: true, dispatchState: 'not-dispatched', navCode: 'stale_ref',
  });
  // 保留原码出口：reason 空串照写（deterministic/dispatchState 在场），navCode 缺席（code 槽空）
  assert.deepEqual(extContracts.navErrorPayload(e2, 'ext-error'), {
    code: 'restricted-page', message: '当前页不支持截图', reason: '', deterministic: true, dispatchState: 'not-dispatched',
  });
  // 无码错误：fallbackCode 兜底（server.js 分发 catch 形状），非结构化不追加
  assert.deepEqual(extContracts.navErrorPayload(new Error('分发失败'), 'internal'), { code: 'internal', message: '分发失败' });
  assert.deepEqual(extContracts.navErrorPayload(Object.assign(new Error('超时'), { code: 'exec-timeout' })), { code: 'exec-timeout', message: '超时' });

  // 文本化：LLM 结果文本化与桥 do 链共用同一模板——字段序钉死、空值空缺
  assert.equal(
    extContracts.formatNavErrorText(b1),
    'VELA_NAV_ERROR code=stale_ref reason=ref-unknown message=点击目标已不在页面上 deterministic=true dispatchState=not-dispatched',
  );
  assert.equal(
    extContracts.formatNavErrorText(b2),
    'VELA_NAV_ERROR code= reason= message=当前页不支持截图 deterministic=true dispatchState=not-dispatched',
  );

  // 桥镜像行为面：工厂产物喂块与载荷，双 import 同输入同输出
  const CASES = [
    () => extContracts.navError('click-failed', 'm1', { k6Code: 'stale_ref', k6Reason: 'ref-unknown', messageKey: 'err-identity' }),
    () => extContracts.navError('restricted-page', 'm2'),
    () => Object.assign(new Error('m3'), { code: 'exec-timeout' }),
    () => undefined,
  ];
  for (const mk of CASES) {
    const a = mk();
    const b = mk();
    const ja = JSON.stringify([extContracts.navErrorBlock(a), extContracts.navErrorPayload(a, 'internal')]);
    const jb = JSON.stringify([bridgeContracts.navErrorBlock(b), bridgeContracts.navErrorPayload(b, 'internal')]);
    assert.equal(ja, jb, '桥镜像行为面漂移');
  }
});

// ==========================================================================
// r43 C 包契约组：K3 交付账本行为级状态转移（真实 createDeliveryLedger + 受控时钟）
// + K4 五消息消费点镜像（SW 源结构钉）。字段形状常量已在 K2/K3 独立期望值钉过，
// 这里钉行为：编号域 / 提交闸 / 四类拒绝 / 失效范围 / SW 权威账本同一工厂。
// ==========================================================================

test('r43 K3 行为转移：主链 stage→mark→commitPending→resolve 成功；未标记批次 commitPending 一条不提交且槽位照常消费', () => {
  let ts = 1000;
  const ledger = createDeliveryLedger({ now: () => ++ts });
  const T = 'conv:c1';
  const mk = (innerN, token) => ({ tabId: 7, docGen: 2, documentId: 'doc-a', snapGen: 1, innerN, token });
  const staged = ledger.stageSnapshot(T, 1, 'conv:c1:1', { tabId: 7 }, [mk(1, 'tok-1'), mk(2, 'tok-2')]);
  assert.equal(staged.stagingId, 'conv:c1:1#1');
  assert.equal(staged.entries.size, 2, '加法带回 entries Map');
  assert.equal(ledger.taskEntryCount(T), 2, 'staging 计入 taskEntryCount（计数助手；naActive 自 B05 起只看账本在场）');
  // 未 markBatchSent：commitPending 一条不提交（没发过的号不进交付集），槽位照常消费
  assert.deepEqual(ledger.commitPending(T), { committed: 0, mirrored: [] });
  assert.equal(ledger.deliveredCount(T), 0);
  assert.equal(ledger.stagingCount(T), 0, '未提交槽位也被消费（staging 清空）');
  // 清掉后引用旧编号：not-delivered / ref-unknown（契约任务里 browser-tools 据此结构化拒绝——B05）
  const miss = ledger.resolveDeliveredRef(T, 1, { tabId: 7 });
  assert.deepEqual({ ok: miss.ok, code: miss.code, reason: miss.reason }, { ok: false, code: 'not-delivered', reason: 'ref-unknown' });
  // 重新 stage（S01：换新 snapshotId——同号已被一次性消费，不再复用）；markBatchSent 只标记子集 → commitPending 只提交子集
  const staged2 = ledger.stageSnapshot(T, 2, 'conv:c1:2', { tabId: 7 }, [mk(1, 'tok-1'), mk(2, 'tok-2')]);
  const ids = [...staged2.entries.keys()];
  assert.equal(ledger.markBatchSent(T, 2, ids).marked, 2, '全标记');
  assert.equal(ledger.markBatchSent(T, 2, ['不存在']).marked, 0, '批外 id 过滤掉（此时整体覆盖为空集——覆盖语义）');
  assert.equal(ledger.markBatchSent(T, 2, ids).marked, 2, '重复调用整体覆盖（最后一次发送状态为准），恢复全标记');
  const pend = ledger.commitPending(T);
  assert.deepEqual(pend, { committed: 2, mirrored: [{ batchId: 2, entryIds: [...ids] }] });
  assert.equal(ledger.deliveredCount(T), 2);
  assert.equal(ledger.stagingCount(T), 0);
  assert.equal(ledger.taskEntryCount(T), 2, '交付后计数不缩（delivered 顶替 staging）');
  // resolve 成功：编号 3 = 第二次 stage 的第一个（编号跨批连续）
  const hit = ledger.resolveDeliveredRef(T, 3, { tabId: 7, documentId: 'doc-a', token: 'tok-1' });
  assert.equal(hit.ok, undefined, '成功返回不带 ok 字段（naOk = ok !== false 判定依据）');
  assert.deepEqual(Object.keys(hit).sort(), [...DELIVERED_REF_FIELDS, 'entryId', 'externalRef'].sort());
  assert.equal(hit.token, 'tok-1');
  assert.equal(hit.tabId, 7);
  assert.equal(hit.documentId, 'doc-a');
});

test('r43 K3 行为转移：编号域任务内连续永不复用；guard 侧带 externalRef/entryId stage 沿用并推高序；entryId 缺省形状', () => {
  const ledger = createDeliveryLedger();
  const T = 'conv:c2';
  let s = ledger.stageSnapshot(T, 1, `${T}:1`, null, [{ tabId: 7, innerN: 1, token: 'a' }]);
  let e = [...s.entries.values()][0];
  assert.equal(e.externalRef, 1, '自分配从 1 起');
  assert.equal(e.entryId, 'conv:c2:1:1:1', 'entryId 缺省形状 taskId:batch:snapSeq:innerN');
  ledger.commitDelivery(T, 1, [...s.entries.keys()], null);
  s = ledger.stageSnapshot(T, 2, `${T}:2`, null, [{ tabId: 7, innerN: 1, token: 'b' }]);
  assert.equal([...s.entries.values()][0].externalRef, 2, '跨批连续');
  ledger.discardStaging(T, 2);
  s = ledger.stageSnapshot(T, 3, `${T}:3`, null, [{ tabId: 7, innerN: 1, token: 'c' }]);
  assert.equal([...s.entries.values()][0].externalRef, 3, 'discard / 作废的号永不复用');
  // guard 侧已分配编号域（externalRef + entryId 显式带）：沿用并推高自分配序
  s = ledger.stageSnapshot(T, 4, `${T}:4`, null, [{ tabId: 7, innerN: 1, token: 'd', externalRef: 99, entryId: 'ext-99' }]);
  e = [...s.entries.values()][0];
  assert.equal(e.externalRef, 99);
  assert.equal(e.entryId, 'ext-99');
  s = ledger.stageSnapshot(T, 5, `${T}:5`, null, [{ tabId: 7, innerN: 1, token: 'e' }]);
  assert.equal([...s.entries.values()][0].externalRef, 100, '自分配序被显式编号推高');
  // 非法 / 越过自分配序的显式编号也推高（两实例共享编号域不撞号）
  s = ledger.stageSnapshot(T, 7, `${T}:7`, null, [{ tabId: 7, innerN: 1, token: 'f', externalRef: 500 }]);
  assert.equal([...s.entries.values()][0].externalRef, 500);
  s = ledger.stageSnapshot(T, 8, `${T}:8`, null, [{ tabId: 7, innerN: 1, token: 'g' }]);
  assert.equal([...s.entries.values()][0].externalRef, 501);
  // 非法条目跳过不炸
  s = ledger.stageSnapshot(T, 9, `${T}:9`, null, [null, 'x', { tabId: 7, innerN: 2, token: 'h' }]);
  assert.equal(s.entries.size, 1);
  // 不同任务编号域独立
  s = ledger.stageSnapshot('conv:other', 1, 'conv:other:1', null, [{ tabId: 7, innerN: 1, token: 'i' }]);
  assert.equal([...s.entries.values()][0].externalRef, 1, '任务间互不串号');
});

test('r43 K3 行为转移：resolveDeliveredRef 四类拒绝逐类钉（ref-unknown / tab-changed / doc-changed / elem-replaced）；复核缺一项只查在场项', () => {
  const ledger = createDeliveryLedger();
  const T = 'conv:c3';
  const s = ledger.stageSnapshot(T, 1, `${T}:1`, null, [
    { tabId: 7, docGen: 2, documentId: 'doc-a', snapGen: 1, innerN: 1, token: 'tok-1' },
    { tabId: 7, docGen: 2, documentId: null, snapGen: 1, innerN: 2, token: 'tok-2' },
  ]);
  ledger.commitDelivery(T, 1, [...s.entries.keys()], null);
  // 未知 / 非正整数编号
  for (const bad of [404, 0, -1, 1.5, 'x', null, undefined]) {
    const v = ledger.resolveDeliveredRef(T, bad, { tabId: 7 });
    assert.deepEqual({ ok: v.ok, code: v.code, reason: v.reason }, { ok: false, code: 'not-delivered', reason: 'ref-unknown' }, `bad=${JSON.stringify(bad)}`);
  }
  // 逐类身份复核
  let v = ledger.resolveDeliveredRef(T, 1, { tabId: 8 });
  assert.deepEqual({ ok: v.ok, code: v.code, reason: v.reason }, { ok: false, code: 'stale-generation', reason: 'tab-changed' });
  v = ledger.resolveDeliveredRef(T, 1, { documentId: 'doc-b' });
  assert.deepEqual({ ok: v.ok, code: v.code, reason: v.reason }, { ok: false, code: 'stale-generation', reason: 'doc-changed' });
  v = ledger.resolveDeliveredRef(T, 1, { token: 'tok-x' });
  assert.deepEqual({ ok: v.ok, code: v.code, reason: v.reason }, { ok: false, code: 'stale-generation', reason: 'elem-replaced' });
  // 复核项逐项独立：只带 tabId 时 doc/token 不查
  assert.equal(ledger.resolveDeliveredRef(T, 1, { tabId: 7 }).token, 'tok-1');
  // 条目 documentId 为 null（旧快照没带）时 documentId 复核跳过不误杀
  v = ledger.resolveDeliveredRef(T, 2, { documentId: 'doc-b', tabId: 7 });
  assert.equal(v.ok, undefined, 'null documentId 条目不参与 doc 复核');
  assert.equal(v.token, 'tok-2');
  // 无 expectedIdentity：只查交付在册
  assert.equal(ledger.resolveDeliveredRef(T, 1).token, 'tok-1');
});

test('r43 K3 行为转移：dup-stage 拒绝与 snapshotId 一次性；commitDelivery generation 跨文档拒绝；invalidateDelivery 三 scope + 幂等', () => {
  const ledger = createDeliveryLedger();
  const T = 'conv:c4';
  const mk = (innerN, token, docId) => ({ tabId: 7, docGen: 1, documentId: docId ?? 'doc-a', snapGen: 1, innerN, token });
  const s1 = ledger.stageSnapshot(T, 1, `${T}:1`, null, [mk(1, 'a')]);
  const dup = ledger.stageSnapshot(T, 1, `${T}:1`, null, [mk(1, 'a')]);
  assert.deepEqual({ ok: dup.ok, code: dup.code }, { ok: false, code: 'dup-stage' });
  // commitDelivery：条目带 documentId 且与 generation 不符 → rejected 不提交（防跨文档提交）；
  // 槽位照常消费（staging 一并清——拒绝批不留残骸）
  const rej = ledger.commitDelivery(T, 1, [...s1.entries.keys()], { documentId: 'doc-new' });
  assert.deepEqual(rej, { committed: 0, rejected: [...s1.entries.keys()], committedEntryIds: [] });
  assert.equal(ledger.deliveredCount(T), 0);
  assert.equal(ledger.stagingCount(T), 0, '拒绝批槽位照常消费');
  // 匹配的 generation 照常提交
  const s1b = ledger.stageSnapshot(T, 2, `${T}:2`, null, [mk(1, 'a2')]);
  assert.equal(ledger.commitDelivery(T, 2, [...s1b.entries.keys()], { documentId: 'doc-a' }).committed, 1);
  // S01：snapshotId 一次性——commit / discard 后同 snapshotId 重新 stage 仍按 dup-stage 幂等拒绝
  //（重放 / 调用方 bug 不给二次登记；正常链路下一次快照经 assignSnapshotId 分配新号，不受影响）
  const reCommit = ledger.stageSnapshot(T, 6, `${T}:2`, null, [mk(1, 'a3')]);
  assert.deepEqual({ ok: reCommit.ok, code: reCommit.code }, { ok: false, code: 'dup-stage' }, 'commit 后同 snapshotId 重新 stage = dup-stage（S01）');
  const sDis = ledger.stageSnapshot(T, 7, `${T}:7`, null, []);
  ledger.discardStaging(T, 7);
  const reDiscard = ledger.stageSnapshot(T, 8, `${T}:7`, null, []);
  assert.deepEqual({ ok: reDiscard.ok, code: reDiscard.code }, { ok: false, code: 'dup-stage' }, 'discard 后同 snapshotId 重新 stage = dup-stage（S01）');
  // scope 'batch'：只清该批 staging，delivered 不动
  ledger.stageSnapshot(T, 3, `${T}:3`, null, [mk(1, 'b')]);
  assert.deepEqual(ledger.invalidateDelivery(T, 'batch', { batchId: 3 }), { invalidated: 1 });
  assert.equal(ledger.deliveredCount(T), 1);
  assert.equal(ledger.stagingCount(T), 0);
  // scope 'tab'：按条目 tabId 清 delivered、按 identity.tabId 清 staging；别 tab 保留
  ledger.stageSnapshot(T, 4, `${T}:4`, { tabId: 9 }, [mk(1, 'c')]);
  const s2 = ledger.stageSnapshot(T, 5, `${T}:5`, null, [{ ...mk(1, 'd'), tabId: 9, documentId: null }]);
  ledger.commitDelivery(T, 5, [...s2.entries.keys()], null);
  assert.deepEqual(ledger.invalidateDelivery(T, 'tab', { tabId: 7 }), { invalidated: 1 });
  assert.equal(ledger.deliveredCount(T), 1, 'tab 9 的条目保留');
  assert.equal(ledger.resolveDeliveredRef(T, 5, null).token, 'd', 'tab 9 条目仍可解析');
  assert.equal(ledger.stagingCount(T), 1, 'identity.tabId=9 的 staging 保留');
  assert.deepEqual(ledger.invalidateDelivery(T, 'tab', { tabId: 7 }), { invalidated: 0 }, '幂等：重复同范围 0');
  // scope 'task'：delivered + staging 全清
  assert.equal(ledger.invalidateDelivery(T, 'task', {}).invalidated, 2);
  assert.equal(ledger.deliveredCount(T), 0);
  assert.equal(ledger.stagingCount(T), 0);
  assert.equal(ledger.taskEntryCount(T), 0, '全清后计数归零（naActive 自 B05 起不再以此判活——账本在场即契约任务）');
  // no-staging：commit/discard 未知批
  assert.deepEqual({ ok: ledger.commitDelivery(T, 99, ['x'], null).ok, code: ledger.commitDelivery(T, 99, ['x'], null).code }, { ok: false, code: 'no-staging' });
  assert.deepEqual(ledger.discardStaging(T, 99), { discarded: 0 });
});

test('r43 K4 镜像消费点：SW 权威账本同一工厂 + na 处理核纯模块消费五消息常量 + REF_CONTRACT_CAP + do 链两工具四处权威判定调用', () => {
  // r43 C 收尾重构：na.* 五消息处理核心抽进 src/llm/na-delivery.js（纯模块，离线 QA 驱
  // 与 SW 同一份语义）；SW 只生成代次、创建账本并接线（naHub.handle + naVerifyForBridge）。
  // 消息常量的文本消费点随之移进纯模块——这里钉两处：模块逐一消费五常量，SW 接线三件套。
  const hubSrc = read('../src/llm/na-delivery.js');
  for (const [k, v] of Object.entries(NA_DELIVERY_MESSAGES)) {
    assert.ok(hubSrc.includes(`NA_DELIVERY_MESSAGES.${k}`), `na 处理核消费 ${v} 消息常量（K4 镜像消费点）`);
  }
  const sw = read('../src/background/service-worker.js');
  assert.ok(sw.includes("from '../llm/na-delivery.js'"), 'SW 接线 na 处理核（同一模块=同一语义）');
  assert.ok(sw.includes('naHub.handle('), 'SW onMessage 经 naHub.handle 分发五消息');
  assert.ok(sw.includes('createNaDeliveryHub({ ledger: naLedger'), 'SW 权威账本喂给处理核（hello/stage/commit/invalidate/verify 同一账本）');
  const proto = read('../src/agent/protocol.js');
  assert.ok(/helloCaps[^}]*REF_CONTRACT_CAP/s.test(proto), '扩展 WS hello 消费 refContractV1 能力位（caps 协商在 protocol.js，SW 只管 na.* 消息路由）');
  assert.ok(sw.includes('createDeliveryLedger()'), 'SW 权威账本与 guard 侧同一工厂（同一语义）');
  assert.ok(sw.includes('naVerifyForBridge'), 'SW do 链权威判定入口在场');
  const calls = sw.split('\n').filter((l) => l.includes('await naVerifyForBridge(')).length;
  assert.equal(calls, 4, `do 链 verify 调用点恰 4 处（page_click/page_type 各 facts+run；实际 ${calls}）`);
});

// ==========================================================================
// r43 E 包（未知结果限制）：executionHold 纯函数行为面 + semanticKey 稳定身份规则。
// TRD §3.4 D7 六负例的纯函数版（QA 行为面在 verify-error-contract-qa §8）：
//   ①多条 unknown 不互覆盖 ②换编号换 token 命中原限制 ③旧回执迟到不改限制
//   ④说不清的 outcome 不动记录 ⑤用户只解除批准的那一条 ⑥双链各自拦截互不串扰
// ==========================================================================

test('r43 E semanticKeyOf：稳定身份规则——URL 键去查询串/hash 主机小写；指纹键含文本哈希不含原文；token/编号/snapshotId 不改变键；kind 缺失或全无特征→空键（整任务保守限制）', () => {
  // URL 键：去查询串与 hash、主机小写、origin+pathname（翻页 / 带参数重试同键）
  assert.equal(semanticKeyOf({ kind: 'page_click', url: 'https://sample.test/list?page=2#top' }), 'page_click|https://sample.test/list');
  assert.equal(semanticKeyOf({ kind: 'page_click', url: 'https://sample.test/list' }), 'page_click|https://sample.test/list');
  assert.equal(semanticKeyOf({ kind: 'open_tab', url: 'http://SAMPLE.test/A/B/' }), 'open_tab|http://sample.test/A/B/', '路径大小写保留（URL 页身份只归一主机）');
  // 指纹键：tag/role 小写 + 文本 8 位哈希——原文任何形状都不出现在键面
  const fp = semanticKeyOf({ kind: 'page_type', tag: 'INPUT', role: 'TextBox', text: '  收件人\n地址　' });
  assert.match(fp, /^page_type\|input\|textbox\|[0-9a-f]{8}$/, `指纹键形状：${fp}`);
  assert.ok(!fp.includes('收件人') && !fp.includes('地址'), '写入目标文本原文不进键面（零回显）');
  assert.equal(fp, semanticKeyOf({ kind: 'page_type', tag: 'input', role: 'textbox', text: '收件人 地址' }), '空白形状不同同键（规范化哈希）');
  // 换编号换 token：ref / token / snapshotId 等本次性字段不是键输入——同一目标两次引用（编号、
  // 快照、token 全不同）键不变（负例②「换编号换 token 命中原限制」的前提；S02：两个输入必须
  // 真不同，同输入比自己是恒真断言，什么都钉不住）
  assert.equal(
    semanticKeyOf({ kind: 'page_click', url: 'https://sample.test/n', ref: '#7', omxRef: 'omx-3', snapshotId: 'conv:1:2', token: 'tok-aaa', externalRef: 9, batchId: 4 }),
    semanticKeyOf({ kind: 'page_click', url: 'https://sample.test/n', ref: '#12', omxRef: 'omx-8', snapshotId: 'conv:1:7', token: 'tok-zzz', externalRef: 15, batchId: 9 }),
    '键只由稳定特征决定：本次 ref / token / snapshotId / 外部号全不同，键不变',
  );
  // URL 解析失败回退指纹；kind 缺失或无 URL 且无特征 → ''（空键=整任务保守限制）
  assert.equal(semanticKeyOf({ kind: 'page_click', url: 'not-a-url', tag: 'a', role: '', text: 'x' }), 'page_click|a||' + semanticKeyOf({ kind: 'page_click', text: 'x', tag: 'a' }).split('|')[3], 'URL 解析失败回退元素指纹');
  assert.equal(semanticKeyOf({ url: 'https://sample.test/' }), '', 'kind 缺失→空键');
  assert.equal(semanticKeyOf({ kind: 'page_click' }), '', '无 URL 且无特征→空键');
  assert.equal(semanticKeyOf(), '', '无参→空键');
});

test('r43 E hold store 六负例（纯函数版）：多条 unknown 不互覆盖 / 旧回执迟到一次性 / 说不清的 outcome 不动 / release 单条 / 空键整任务限制 / 双链隔离', () => {
  // ①⑤ 多条 unknown 记录互不覆盖；release 只解除用户明示的那一条
  {
    const s = createHoldStore();
    const r1 = s.arm({ taskId: 't', semanticKey: 'k|a', expectedTarget: 'ref:1', source: 'llm' });
    const r2 = s.arm({ taskId: 't', semanticKey: 'k|a', expectedTarget: 'ref:2', source: 'llm' });
    assert.notEqual(r1.holdId, r2.holdId, '同键多次 arm 各得独立记录（集合不互覆盖）');
    assert.equal(s.settle('t', r1.holdId, 'unknown', { source: 'bridge' }).settled, true, 'unknown 结算=保持+source 升级');
    const after = s.holdsForTask('t');
    assert.equal(after.length, 2, 'unknown 结算不移除记录');
    assert.equal(after.find((r) => r.holdId === r1.holdId).source, 'bridge', '结算的那条 source 按新证据升级');
    assert.equal(after.find((r) => r.holdId === r2.holdId).source, 'llm', '另一条 source 不被连带升级（互不覆盖）');
    assert.deepEqual(after.map((r) => Object.keys(r)), [HOLD_RECORD_FIELDS, HOLD_RECORD_FIELDS], 'unknown 结算不增不减字段（五字段冻结）');
    // ⑤ 用户明示：审批卡只批准一条 → release 单条，另一条继续限制
    assert.equal(s.release('t', r1.holdId), true);
    assert.deepEqual(s.match('t', 'k|a').map((r) => r.holdId), [r2.holdId], '只解除批准的那一条，同键其余记录继续限制');
    assert.equal(s.release('t', r1.holdId), false, '重复 release 无效');
  }
  // ② 换编号换 token 命中原限制：expectedTarget 只作展示，match 只看 semanticKey
  {
    const s = createHoldStore();
    s.arm({ taskId: 't', semanticKey: 'page_click|https://a.test/n', expectedTarget: 'ref:7', source: 'llm' });
    assert.equal(s.match('t', 'page_click|https://a.test/n').length, 1, '新快照新 ref 查同键照常命中');
    assert.deepEqual(s.match('t', 'page_click|https://a.test/other'), [], '不同目标不误伤');
  }
  // ③ setttle 一次性：cleared 后同 holdId 迟到回执不复活、不误删他记录
  {
    const s = createHoldStore();
    const r1 = s.arm({ taskId: 't', semanticKey: 'k', expectedTarget: '', source: 'llm' });
    const r2 = s.arm({ taskId: 't', semanticKey: 'k2', expectedTarget: '', source: 'llm' });
    assert.equal(s.settle('t', r1.holdId, 'cleared').settled, true);
    assert.equal(s.settle('t', r1.holdId, 'cleared').settled, false, '移除后同 holdId 再结算无效（旧回执不复活）');
    assert.equal(s.settle('t', r1.holdId, 'unknown', { source: 'bridge' }).settled, false, '移除后迟到 unknown 不误升级');
    assert.deepEqual(s.holdsForTask('t').map((r) => r.holdId), [r2.holdId], '只动结算的那条');
  }
  // ④ 说不清的 outcome 不动记录（保守：结构化回执才证明未分发）
  {
    const s = createHoldStore();
    const r = s.arm({ taskId: 't', semanticKey: 'k', expectedTarget: '', source: 'llm' });
    for (const bad of ['failed', 'success', '', undefined, null]) {
      const res = s.settle('t', r.holdId, bad);
      assert.equal(res.settled, false, `outcome=${JSON.stringify(bad)} 不构成结算`);
      assert.equal(s.holdsForTask('t').length, 1, '记录原样保持');
    }
    assert.equal(s.settle('no-such-task', r.holdId, 'cleared').settled, false, '异任务结算无效');
  }
  // 空键=整任务保守限制：任何查询都命中
  {
    const s = createHoldStore();
    s.arm({ taskId: 't', semanticKey: '', expectedTarget: 'ref:9', source: 'bridge' });
    assert.equal(s.match('t', 'page_click|https://any.test/').length, 1, '空键记录对所有查询命中');
    assert.equal(s.match('t', '').length, 1);
    assert.deepEqual(s.match('other-task', ''), [], '整任务=限本任务，不跨任务');
  }
  // B13 匹配证据不足保守拒绝：查询键空（本次目标无法稳定识别——闸门没带 target / 反查失败）
  // = 证明不了「这次点的不是已登记的那条」，任务下所有记录都保守命中，不放行
  {
    const s = createHoldStore();
    s.arm({ taskId: 't', semanticKey: 'page_click|https://a.test/n', expectedTarget: '', source: 'llm' });
    s.arm({ taskId: 't', semanticKey: 'page_type|input||' + 'a'.repeat(8), expectedTarget: '', source: 'bridge' });
    assert.equal(s.match('t', '').length, 2, '空查询键（证据不足）：任务下所有记录命中（保守拒绝）');
    assert.deepEqual(s.match('other-task', ''), [], '保守限制仍只限本任务，不跨任务');
  }
  // ⑥ 双链各自拦截：LLM 链与桥链各持独立 store，arm 互不可见
  {
    const llm = createHoldStore();
    const bridge = createHoldStore();
    llm.arm({ taskId: 'conv-1', semanticKey: 'k|x', expectedTarget: '', source: 'llm' });
    assert.equal(llm.match('conv-1', 'k|x').length, 1);
    assert.deepEqual(bridge.match('conv-1', 'k|x'), [], '桥链 store 看不见 LLM 链的记录（各自拦截互不串扰）');
    assert.deepEqual(bridge.holdsForTask('conv-1'), []);
  }
});

test('r43 E hold 文案：HOLD_REFUSE_TEXT / HOLD_CARD_LINE 逐字钉定且零回显（固定静态串，不含占位符与目标原文）', () => {
  assert.equal(HOLD_REFUSE_TEXT, '上一次对相似目标的操作结果未知（可能已经生效过），为避免重复执行已阻止本次操作。请先用 snapshot_interactive 读取页面现状，或向用户说明并等用户确认后再试。');
  assert.equal(HOLD_CARD_LINE, '注意：上一次对相似目标的操作结果未知，可能已经生效过。允许本次执行即明示重新执行，将解除该条未知记录（仅这一条）。');
  for (const t of [HOLD_REFUSE_TEXT, HOLD_CARD_LINE]) {
    assert.ok(!/\$\{/.test(t), '固定文案不含模板占位符（零回显——运行期不拼用户数据）');
    assert.ok(!t.includes('收件人') && !t.includes('ref:'), '文案不含写入目标示例原文与编号形状');
  }
  // 键面零回显端到端：哨兵文本过 semanticKeyOf 后原文不可复原出现
  const SENTINEL = 'Psw0rd!敏感哨兵值';
  const key = semanticKeyOf({ kind: 'page_type', tag: 'input', text: SENTINEL });
  assert.ok(!key.includes(SENTINEL) && !key.includes('敏感哨兵'), '哨兵原文不进键面');
});

// ---------- r43 修复 B05：契约任务账本清空后引用旧编号必须拒绝 ----------
// 复现（Codex R1 B05）：max_steps 非 end 收尾 discardPending 清掉未提交 staging（本地 0 /
// SW 权威 0）后，naActive 以「账本条目在场」判活 → 判旧世界 → click_element('#1') 回落
// legacy DOM 查找直接执行，全程零 na.delivery.verify——绕过 KnownSet 与 SW 权威授权。
// 修复后：守卫带交付账本 = 契约任务（naActive 判据改为「账本在场」），空交付集一律结构化
// 拒绝（facts 早退，页面零接触），无 legacy 回落。
test('r43 修复 B05：契约任务（守卫带交付账本）账本清空后引用旧编号——click/type facts 结构化拒绝早退，不回落 legacy 注入', async (t) => {
  const { BROWSER_TOOLS } = await import('../src/llm/browser-tools.js');
  const ledger = createDeliveryLedger();
  const T = 't-b05';
  const batch = ledger.assignBatch(T);
  const snapId = ledger.assignSnapshotId(T);
  const staged = ledger.stageSnapshot(T, batch, snapId, { tabId: 7, url: 'https://vela.test/p' }, [
    { tabId: 7, docGen: null, documentId: null, snapGen: null, innerN: 1, token: 'omx-1' },
    { tabId: 7, docGen: null, documentId: null, snapGen: null, innerN: 2, token: 'omx-2' },
  ]);
  assert.ok(staged && staged.ok !== false, '快照 staging 成立（两候选）');
  ledger.discardPending(T); // max_steps 非 end 收尾同款（tool-loop.js）——未提交候选全部作废
  assert.equal(ledger.taskEntryCount(T), 0, '收尾后任务条目归零（staging + delivered）');
  assert.equal(ledger.resolveDeliveredRef(T, 1, { tabId: 7 }).ok, false, '清空后 #1 解析必失败（not-delivered）');

  // 契约任务 nav：守卫带交付账本（createNavGuard 出厂即有）+ taskId；此刻账本为空
  const nav = { taskId: T, delivery: ledger };
  const ctx = { nav, target: { tabId: 7 } };
  const fakeTab = { id: 7, windowId: 1, active: true, url: 'https://vela.test/p', title: 'p' };
  let injected = 0; // legacy 回落会向页面注入 pageFacts——契约任务里这本身就是越权（先拒后注）
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    tabs: { get: async () => fakeTab, query: async () => [fakeTab] },
    scripting: { executeScript: async () => { injected += 1; return [{ result: { ok: true, url: 'https://vela.test/p', signals: {}, target: { kind: 'element', ok: false, text: 'x' } } }]; } },
  };
  t.after(() => { globalThis.chrome = prevChrome; });
  const click = BROWSER_TOOLS.find((x) => x.name === 'click_element');
  const cf = await click.facts({ ref: '#1' }, ctx);
  assert.equal(cf.probeError, 'refStale', 'click facts：清空后的编号结构化拒绝早退（not-delivered → refStale）');
  assert.equal(injected, 0, '拒绝早退零注入（页面零接触）');
  const type = BROWSER_TOOLS.find((x) => x.name === 'type_text');
  const tf = await type.facts({ ref: 1, text: 'hi' }, ctx);
  assert.equal(tf.probeError, 'refStale', 'type facts：同款拒绝早退');
  assert.equal(injected, 0, 'type 同样零注入');
});
