// 第四十二轮拟人操作四件套——常量单一源 / 主域算法 / force-nav 决策 / 绑定贯穿（node:test，不开浏览器）。
// 分段（对应 TRD §6.7B 组名申报）：
//   nav-contracts 常量单一源      导航契约常量从这里 import，不在各处写一份字面量
//   mainDomain 四类用例           主域算法四类边界（同站子域 / 同主体分类二级 / 不同主体 / 直接二级对照）
//   decide force-nav 矩阵         任何档位都出卡；红线命中不出卡直接拒绝；与 force-confirm 互斥不串扰
//   judge navConfirm 与绑定贯穿   导航确认卡结论 / 探针绑定三路径贯穿 / 截图 bind 不串扰
//   零站点定制守卫               r42 diff 域名白名单 / src/ 无 data-marker 与测试域名 / bridge 与 selection-popup 零改动
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  NAV_TIMEOUT_MS, NAV_QUIET_MS, NAV_DETOUR_LIMIT, RETRY_LIMIT,
  NAV_MESSAGES, NAV_REDLINE_MESSAGE, RETURN_SCHEMA_KEYS, TERMINAL_STATES, TYPE_TEXT_MESSAGES,
} from '../src/llm/nav-contracts.js';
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
  for (const k of ['reachedOutside', 'blockedScope', 'tabChanged', 'navigating', 'retryExhausted', 'resnapshotFirst', 'panelBound', 'panelBoundClick', 'panelBoundRecipe', 'signalBAck', 'signalBAcked', 'returned', 'newTabOnce', 'guardError']) {
    assert.ok(typeof NAV_MESSAGES[k] === 'string' && NAV_MESSAGES[k].length > 0, `NAV_MESSAGES.${k} 在场`);
  }
  // 卡宿主 click navigate 的拒绝文案（S3 修复）：与 panelBound 同一裁决的两条接口文案，逐字钉住
  assert.equal(NAV_MESSAGES.panelBoundClick, '当前会话面板依附于本页面，本页跳转会中断任务；请用默认的就地读取（不传 on_same_tab），或把任务移到侧栏 / 独立聊天页');
  // 卡宿主配方翻页的拒绝文案（r42 残余任务①，与 panelBoundClick 同一条裁决；替代路径是去掉 next
  // 只采集当前页——配方没有 on_same_tab 那样的参数），逐字钉住
  assert.equal(NAV_MESSAGES.panelBoundRecipe, '当前会话面板依附于本页面，配方翻页会跳走本页、连任务一起中断；请去掉配方的 next（只采集当前页），或把任务移到侧栏 / 独立聊天页');
  for (const k of ['sensitive', 'refStale', 'identityChanged', 'probeFailed', 'writeFailed']) {
    assert.ok(typeof TYPE_TEXT_MESSAGES[k] === 'string' && TYPE_TEXT_MESSAGES[k].length > 0, `TYPE_TEXT_MESSAGES.${k} 在场`);
  }
  assert.equal(TYPE_TEXT_MESSAGES.sensitive, '这是敏感输入框，不能代填');
  assert.equal(TYPE_TEXT_MESSAGES.identityChanged, '目标标签页或页面内容已变化，本次输入未执行');
  assert.equal(TYPE_TEXT_MESSAGES.probeFailed, '无法读取目标输入框信息，已拒绝');
  assert.equal(TYPE_TEXT_MESSAGES.writeFailed, '写入失败：页面可能已重渲染，请重新 snapshot_interactive');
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

test('nav-contracts：零站点定制守卫——r42 diff 新增行不出现白名单外域名字面量；src/ 生产源无 data-marker、无测试域名；bridge/ 与 selection-popup.js 零改动', () => {
  const git = (...args) => { try { return execFileSync('git', args, { encoding: 'utf8' }); } catch { return ''; } };
  const mb = git('merge-base', 'main', 'HEAD').trim();
  const base = mb || 'd2703e4'; // r42 主线基线；浅克隆（CI）无历史时退化——守卫为本地红线执行面，CI 里近似免检
  if (!mb) console.log('    （守卫降级：无 git 历史基线，仅扫描未跟踪新文件与 src/ 全量字面量）');
  const changed = new Set();
  for (const out of [git('diff', '--name-only', base), git('ls-files', '--others', '--exclude-standard')])
    for (const l of out.split('\n')) { const p = l.trim().replaceAll('\\', '/'); if (p) changed.add(p); }

  // 红线①：bridge/ 目录零 diff；selection-popup.js 整文件冻结
  const bridgeHits = [...changed].filter((p) => p.startsWith('bridge/'));
  assert.deepEqual(bridgeHits, [], `bridge/ 目录零改动（红线①）：${bridgeHits.join(', ')}`);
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
    if (/(^|\.)test$/.test(s)) return file.startsWith('scripts/'); // 测试占位 TLD 只进 scripts/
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
