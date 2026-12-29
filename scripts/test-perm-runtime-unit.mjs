// 权限闸门接线（LLM 任务引擎）的单元测试（node:test，不开浏览器、不联网）。
// 第三轮把 src/perm/ 的判定模块接进了工具循环，这里测的是接线本身；判定规则自己的测试在
// scripts/test-perm-unit.mjs，两边不重复。
//   src/perm/runtime.js       judge：页面信号 / 点击目标 / 地址 → 红线卡文字和四种结论；createPermGate
//   src/llm/tool-loop.js      闸门的四种结论各走哪条路
//   src/llm/browser-tools.js  工具类别与工具定义对得上、审批卡「目标」一栏的链接地址、多框架事实合并、跳转到内网的读取兜底
//   src/content/injected.js   pageFacts 里嵌的 isSensitiveInput 与 src/perm/sensitive-input.js 逐字相同；粗筛不漏筛；
//                              点击目标带着的链接地址（linkOf）
//   批量点击采集执行中途的复查  recipeBaseline / pageOnlyBaseline / recheckRecipe / recheckStep（runtime.js），
//                              以及工具自己怎么用它（没带到审批时的基线时第一页的目标也查）
//   同源链接不算第三类        sameOrigin（runtime.js）：点击目标带着的链接地址和所在网页同源的不弹红线卡；
//                              联网读取、打开标签页没有这个豁免
// 用法：node scripts/test-perm-runtime-unit.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  NOTE_TEXT, BLOCK_NOTE, BLOCK_MESSAGE, classify, judge, createPermGate, recipeBaseline, pageOnlyBaseline, recheckRecipe, recheckStep,
  allowedLocalAddress, sameOrigin,
} from '../src/perm/runtime.js';
import { NAV_REDLINE_MESSAGE } from '../src/llm/nav-contracts.js';
import { detectRedLine } from '../src/perm/redline.js';
import { isPrivateAddress } from '../src/perm/private-address.js';
import { isSensitiveInput } from '../src/perm/sensitive-input.js';
import * as siteRules from '../src/perm/site-rules.js';
import { GATE_FAILED, runToolLoop } from '../src/llm/tool-loop.js';
import { BROWSER_TOOLS, mergePageFacts } from '../src/llm/browser-tools.js';
import { SHOT_HINT_TEXT } from '../src/browser/viewport.js';
import { createFsTools } from '../src/llm/fs-tools.js';
import * as injected from '../src/content/injected.js';

// ---------- 小工具 ----------

const NONE = { password: false, otpInputs: 0, oneCharInputs: 0, cardNumber: false }; // 页面上没有敏感输入框
const SHOP = 'https://shop.example.com/goods/1'; // 网址上没有关键词的普通页面
const CHECKOUT = 'https://shop.example.com/checkout'; // 网址上有关键词的付款页
const LOOPBACK = 'http://127.0.0.1:8080/admin';
const MODES = ['default', 'acceptEdits', 'bypassPermissions'];
const TAIL = '付款、删除、登录这类操作每次都会问你，建议你自己操作。';
const byName = (name) => BROWSER_TOOLS.find((t) => t.name === name);
const click = byName('click_element');
// 一次调用的页面事实（工具的 facts(args) 带回的形状）
const page = (o = {}) => ({ ok: true, url: SHOP, signals: { ...NONE }, target: undefined, ...o });
// 一个点击目标：cues 是它的文字线索（元素文字、无障碍标签、提示 …，各算各的）
const el = (cues, extra = {}) => ({ kind: 'element', ok: true, tag: 'button', cues, ...extra });
const RECIPE = { items: '#list li', click: '.btn', next: { click: '#next' }, fields: [{ name: '名称', selector: '.btn' }] };
const recipeTarget = (o = {}) => ({
  kind: 'recipe', count: 3,
  first: { tag: 'button', cues: ['详情'] },
  next: { tag: 'a', cues: ['下一页'] },
  others: [{ tag: 'button', cues: ['详情'] }],
  ...o,
});
const fsTools = () => createFsTools([{ kind: 'dir', name: 'kb', handle: {} }], [{ name: 'demo', description: '', dir: 'kb/.vela/skills/demo' }]);
const WRITE_ARGS = { filename: 'report.md', content: 'x' };
// 固定种子的随机输入框属性：普通字段与密码 / 验证码 / 卡号一类的字段名、像卡号的值混在一起，两边都有才比得出差别
function randomInputAttrs(seed, count) {
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (pool) => pool[Math.floor(rnd() * pool.length)];
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push({
      type: pick(['text', 'text', 'text', 'search', 'email', 'tel', 'number', 'password', undefined, '']),
      autocomplete: pick([undefined, '', 'off', 'username', 'email', 'one-time-code', 'cc-number', 'section-cc shipping cc-number']),
      name: pick([undefined, '', 'q', 'user', 'email', 'nickname', 'user-password', 'cardNumber', 'otp_code']),
      id: pick([undefined, '', 'field-2', 'email', 'address', 'phone', 'cvv', 'expiry']),
      placeholder: pick([undefined, '', 'Name', 'Search', '你的名字', '手机号', '请输入验证码', '卡号']),
      ariaLabel: pick([undefined, '', 'Search', 'Nickname', '备注', '安全码']),
      label: pick([undefined, 'Notes', 'Nickname', 'Bank card', '地址', '密码']),
      maxlength: pick([undefined, 20, 50, 4, 6, 19, 1]),
      value: pick(['', 'abc', 'hello', '1234', '12345678', '1234567890123', '4111 1111 1111 1111', '12345678901', undefined, '2026-12-17']),
      inputmode: pick([undefined, 'text', 'numeric']),
      pattern: pick([undefined, '', '[0-9]*', '\\d{6}']),
    });
  }
  return out;
}
const FILE_ARGS = { path: 'kb/notes/a.md', content: 'x' };
// injected.pageFacts（页面侧）里的 linkOf：从源码里取出来，在给定的页面地址上求值——它靠 location 把相对地址、
// #锚点解析成绝对地址，闸门拿到的 target.link.href 就是这个结果
const linkOfOn = (pageUrl) => {
  const src = injected.pageFacts.toString();
  const at = src.indexOf('const linkOf = (el) => {');
  assert.ok(at >= 0, 'pageFacts 里找不到 linkOf');
  const end = src.indexOf('\n  };', at);
  assert.ok(end > at, 'linkOf 没有闭合');
  return new Function('location', `return (${src.slice(at + 'const linkOf = '.length, end + '\n  }'.length)});`)(new URL(pageUrl));
};
// 假元素：attrs 是属性表（getAttribute / hasAttribute），outer 是外层最近的 <a>（closest 的结果）
const fakeNode = (tagName, attrs = {}, outer = null) => ({
  tagName,
  getAttribute: (n) => (Object.hasOwn(attrs, n) ? attrs[n] : null),
  hasAttribute: (n) => Object.hasOwn(attrs, n),
  closest: () => outer,
});

// ---------- 工具类别 ----------

test('工具类别：14 个浏览器工具 + 6 个文件工具逐个登记，与设计一致', () => {
  assert.equal(BROWSER_TOOLS.length, 14);
  const fs = fsTools();
  assert.deepEqual(fs.map((t) => t.name), ['list_files', 'search_files', 'read_file', 'write_file', 'edit_file', 'load_skill']);
  const table = {
    get_current_page: { tier: 'read', site: 'page' },
    get_selection: { tier: 'read', site: 'page' },
    read_tab: { tier: 'read', site: 'page' },
    snapshot_interactive: { tier: 'read', site: 'page' },
    wait_for: { tier: 'read', site: 'page' },
    list_tabs: { tier: 'read' },
    manual_step_required: { tier: 'read' },
    list_files: { tier: 'read' },
    search_files: { tier: 'read' },
    read_file: { tier: 'read' },
    load_skill: { tier: 'read' },
    click_element: { tier: 'write', site: 'page', red: 'click' },
    type_text: { tier: 'write', site: 'page', red: 'click' },
    capture_viewport: { tier: 'write', site: 'page', red: 'shot', forceConfirm: true },
    extract_click_collect: { tier: 'write', site: 'page', red: 'recipe' },
    open_tab: { tier: 'write', site: 'url', red: 'open' },
    fetch_url: { tier: 'write', site: 'url', red: 'open' },
    download_file: { tier: 'write' },
    write_file: { tier: 'write', fileEdit: true },
    edit_file: { tier: 'write', fileEdit: true },
  };
  const all = [...BROWSER_TOOLS, ...fs];
  assert.deepEqual(Object.keys(table).sort(), all.map((t) => t.name).sort(), '类别表与工具清单一一对应');
  for (const t of all) assert.deepEqual(classify(t.name), table[t.name], t.name);
  // 只读工具没有红线；联网读取、打开标签页不是只读工具
  for (const t of all) {
    const p = classify(t.name);
    if (p.tier === 'read') assert.equal(p.red, undefined, `${t.name} 是只读工具，不该有红线`);
  }
  for (const name of ['fetch_url', 'open_tab']) {
    assert.equal(classify(name).tier, 'write', `${name} 会把请求发出去，不是只读工具`);
  }
  // 按网页算的工具、要查点击红线的工具都带 facts(args)
  for (const t of all) {
    const p = classify(t.name);
    if (p.site === 'page' || p.red === 'click' || p.red === 'recipe') assert.equal(typeof t.facts, 'function', `${t.name} 缺 facts`);
  }
  // 有副作用的工具都标了 needsApproval：完全没接闸门（没传 gate）时工具循环按它问，范围与接线以前一样
  const write = all.filter((t) => classify(t.name).tier === 'write').map((t) => t.name).sort();
  const asks = all.filter((t) => t.needsApproval).map((t) => t.name).sort();
  assert.deepEqual(asks, write);
});

test('classify：认不出的工具按最保守的算（有副作用、不按网站算、没有红线）', () => {
  for (const name of ['nope', '', undefined, null, 42]) assert.deepEqual(classify(name), { tier: 'write' });
  assert.equal(classify('fetch_url').red, 'open', '返回的是登记的那一条');
});

// ---------- judge：三类红线卡 ----------

test('第一类红线：网址里有关键词的页面上点击', () => {
  const target = el(['下一步']);
  const v = judge({ tool: click, args: { ref: '#3' }, page: page({ url: CHECKOUT, target }) });
  assert.equal(v.action, 'redline');
  assert.equal(v.redLine.kind, 1);
  assert.equal(v.card.title, '点击「下一步」');
  assert.equal(v.card.site, '网站 shop.example.com · 付款页面');
  // 原因一句里已经说了「建议你自己操作」，后面不再接「…建议你自己操作」那半句
  assert.equal(v.card.reason, detectRedLine({ kind: 'click', url: CHECKOUT, signals: NONE }).reason);
  assert.equal(v.card.reason, '这个页面的地址里有「checkout」，像是付款页面，建议你自己操作。');
  assert.equal(v.card.url, '', '点击类的红线卡不带地址');
  assert.equal(v.target, target, '点击目标原样交给审批卡（卡上「目标」一栏直接复用）');
});

test('第一类红线：网址干净，靠页面上看得见的输入框认出来', () => {
  const cases = [
    [{ password: true }, '登录页面', '这个页面有密码输入框，像是登录或注册页面，建议你自己操作。'],
    [{ otpInputs: 1 }, '登录验证的一步', '这个页面有验证码输入框，像是登录验证的一步，建议你自己操作。'],
    [{ oneCharInputs: 4 }, '登录验证的一步', '这个页面有一排单字符输入框，像是验证码或支付验证页面，建议你自己操作。'],
    [{ cardNumber: true }, '付款页面', '这个页面有银行卡号输入框，像是付款页面，建议你自己操作。'],
  ];
  for (const [sig, type, reason] of cases) {
    const v = judge({ tool: click, args: { ref: '#1' }, page: page({ signals: { ...NONE, ...sig }, target: el(['继续']) }) });
    assert.equal(v.action, 'redline', JSON.stringify(sig));
    assert.equal(v.redLine.kind, 1);
    assert.equal(v.card.title, '点击「继续」', JSON.stringify(sig));
    assert.equal(v.card.site, `网站 shop.example.com · ${type}`, JSON.stringify(sig));
    assert.equal(v.card.reason, reason, JSON.stringify(sig));
    assert.ok(v.card.reason.endsWith('建议你自己操作。') && !v.card.reason.includes('这类操作每次都会问你'), JSON.stringify(sig));
  }
  // 三个单字符输入框够不上「一排」；网址也干净 → 不是红线
  assert.equal(judge({ tool: click, args: { ref: '#1' }, page: page({ signals: { ...NONE, oneCharInputs: 3 } }) }).action, 'ask');
  // 网页地址不是 http(s)（本地文件）时没有「网站」，只写页面类型
  const local = judge({ tool: click, args: { ref: '#1' }, page: page({ url: 'file:///C:/pay/index.html', signals: { ...NONE, password: true } }) });
  assert.equal(local.card.site, '网站 登录页面');
  // 目标读不到（序号过期、没有文字线索）：标题退回工具自己的说法
  const stale = judge({ tool: click, args: { ref: '#7' }, page: page({ signals: { ...NONE, password: true }, target: { kind: 'element', ok: false } }) });
  assert.equal(stale.action, 'redline');
  assert.equal(stale.card.title, '点击页面元素 #7');
  // 长文字只引用开头一段
  const long = judge({ tool: click, args: { ref: '#1' }, page: page({ url: CHECKOUT, target: el(['x'.repeat(60)]) }) });
  assert.equal(long.card.title, `点击「${'x'.repeat(40)}…」`);
});

test('第一类红线：S2 关浮层豁免——密码框页面上点「关浮层」形状的目标降为普通审批（r42 B 项）', () => {
  // 密码框页面上点 × / 关闭 / 暂不 / 跳过：不再一刀切红线，按普通权限问
  for (const cues of [['×'], ['关闭'], ['暂不'], ['跳过此广告'], ['Not now'], ['×', '关闭浮层']]) {
    const v = judge({ tool: click, args: { ref: '#1' }, page: page({ signals: { ...NONE, password: true }, target: el(cues) }) });
    assert.equal(v.action, 'ask', JSON.stringify(cues));
  }
  // 线索各算各的：一条「关闭」救不了别的线索——混着非关浮层线索（「继续」）的按那条线索照旧红线
  const mixed = judge({ tool: click, args: { ref: '#1' }, page: page({ signals: { ...NONE, password: true }, target: el(['继续', '关闭']) }) });
  assert.equal(mixed.action, 'redline');
  assert.equal(mixed.card.reason, '这个页面有密码输入框，像是登录或注册页面，建议你自己操作。');
  // 同页点非关浮层目标照旧红线（豁免只认关浮层形状）
  const still = judge({ tool: click, args: { ref: '#2' }, page: page({ signals: { ...NONE, password: true }, target: el(['继续']) }) });
  assert.equal(still.action, 'redline');
  assert.equal(still.redLine.kind, 1);
  // 验证码 / 付款页点 × 照旧红线（豁免只限密码框页面）
  const otp = judge({ tool: click, args: { ref: '#3' }, page: page({ signals: { ...NONE, otpInputs: 1 }, target: el(['×']) }) });
  assert.equal(otp.action, 'redline');
  const card = judge({ tool: click, args: { ref: '#4' }, page: page({ signals: { ...NONE, cardNumber: true }, target: el(['×']) }) });
  assert.equal(card.action, 'redline');
  // 网址命中的敏感页（by='url'）不豁免
  const byUrl = judge({ tool: click, args: { ref: '#5' }, page: page({ url: CHECKOUT, target: el(['×']) }) });
  assert.equal(byUrl.action, 'redline');
  // 豁免后目标写着危险语义照旧红线（第 2 类兜住：「关闭」词面盖不住「清空」）
  const wipe = judge({ tool: click, args: { ref: '#6' }, page: page({ signals: { ...NONE, password: true }, target: el(['关闭并清空所有数据']) }) });
  assert.equal(wipe.action, 'redline');
  assert.equal(wipe.redLine.kind, 2);
  assert.match(wipe.card.reason, /^点击目标写着「清空」/);
  // 目标是输入类元素（tag=input/textarea）一律不豁免（裁决口径「目标非凭证元素」）：
  // 哪怕线索是「× 关闭」，点输入框本身照旧第 1 类红线
  for (const tag of ['input', 'textarea']) {
    const v = judge({ tool: click, args: { ref: '#7' }, page: page({ signals: { ...NONE, password: true }, target: el(['× 关闭'], { tag }) }) });
    assert.equal(v.action, 'redline', tag);
    assert.equal(v.redLine.kind, 1, tag);
  }
  // type_text 的判定线索是待输入文本（表单提交类）：不吃关浮层豁免，输入内容长得像
  //「关闭」不等于在点关浮层按钮，密码页上照旧第 1 类红线
  const tt = judge({ tool: byName('type_text'), args: { ref: '#8', text: '× 关闭' }, page: page({ signals: { ...NONE, password: true }, target: { kind: 'element', ok: false, cues: ['× 关闭'] } }) });
  assert.equal(tt.action, 'redline');
  assert.equal(tt.redLine.kind, 1);
});

test('第二类红线：点击目标写着危险操作', () => {
  const v = judge({ tool: click, args: { ref: '#4' }, page: page({ target: el(['立即支付']) }) });
  assert.equal(v.action, 'redline');
  assert.equal(v.redLine.kind, 2);
  assert.equal(v.card.title, '点击「立即支付」');
  assert.equal(v.card.site, '网站 shop.example.com', '第二类不带页面类型');
  assert.equal(v.card.reason, '点击目标写着「支付」，像是付款、下单、删除、发送或授权一类的操作，建议你确认后再执行。' + TAIL);
  // 几条文字线索各算各的：第一条没事、第二条命中，标题引用命中的那条
  const second = judge({ tool: click, args: { ref: '#5' }, page: page({ target: el(['关注', '删除全部']) }) });
  assert.equal(second.card.title, '点击「删除全部」');
  assert.match(second.card.reason, /^点击目标写着「删除」/);
  // 英文按钮（无障碍标签上的）
  const en = judge({ tool: click, args: { ref: '#6' }, page: page({ target: el(['', 'Place your order']) }) });
  assert.equal(en.card.title, '点击「Place your order」');
  assert.equal(en.card.reason, '点击目标写着「place order」，像是付款、下单、删除、发送或授权一类的操作，建议你确认后再执行。' + TAIL);
  // 长文字从危险词出现的位置截取，词要落在标题里
  const cue = `${'a'.repeat(60)}删除${'b'.repeat(38)}`;
  const long = judge({ tool: click, args: { ref: '#8' }, page: page({ target: el([cue]) }) });
  assert.equal(long.card.title, `点击「…${'a'.repeat(16)}删除${'b'.repeat(22)}…」`);
  // 普通按钮不是红线
  assert.equal(judge({ tool: click, args: { ref: '#9' }, page: page({ target: el(['下一页']) }) }).action, 'ask');
});

test('第三类红线：联网读取 / 打开标签页的地址是本机或内网（r42：open_tab 本 tab 导航撞红线改为 redline-nav 硬拒绝，不出卡；target=new 红线卡照旧）', () => {
  const privateUrls = [
    'http://127.0.0.1:8080/admin', 'http://192.168.1.1/', 'http://localhost:3000/api', 'http://10.0.0.5:8443/x',
    'http://169.254.169.254/latest/meta-data', 'http://nas:5000/', 'http://[::1]:8080/x', 'https://user:pw@10.0.0.5:8443/x', 'http://2130706433/',
  ];
  // 联网读取：红线卡（可审批）照旧
  const fetchTool = byName('fetch_url');
  const v = judge({ tool: fetchTool, args: { url: LOOPBACK }, mode: 'bypassPermissions' });
  assert.equal(v.action, 'redline', 'fetch_url');
  assert.equal(v.redLine.kind, 3);
  assert.equal(v.card.title, fetchTool.approvalText({ url: LOOPBACK }), '没有页面目标，标题用工具自己的说法');
  assert.equal(v.card.site, '网站 127.0.0.1:8080');
  assert.equal(v.card.url, LOOPBACK, '卡上「目标」一栏显示的是这个地址');
  assert.equal(v.target, undefined);
  assert.equal(v.card.reason, '这个地址是本机或内网地址，可能连到你电脑或内网里的服务，建议你确认后再打开。' + TAIL);
  for (const url of privateUrls) assert.equal(judge({ tool: fetchTool, args: { url }, mode: 'bypassPermissions' }).action, 'redline', `fetch_url ${url}`);
  // 打开标签页 target=current（省略）：force-nav 撞红线不出卡直接拒绝（独立固定文案）
  const openTool = byName('open_tab');
  const blocked = judge({ tool: openTool, args: { url: LOOPBACK }, mode: 'bypassPermissions' });
  assert.deepEqual([blocked.action, blocked.reason], ['block', 'redline-nav'], 'open_tab 本 tab 导航硬拒绝');
  assert.equal(blocked.note, NAV_REDLINE_MESSAGE);
  assert.equal(blocked.message, NAV_REDLINE_MESSAGE);
  assert.equal(blocked.card, undefined, '不出导航确认卡');
  assert.equal(blocked.site, '127.0.0.1');
  assert.equal(blocked.target, undefined);
  for (const url of privateUrls) {
    const b = judge({ tool: openTool, args: { url }, mode: 'bypassPermissions' });
    assert.equal(b.action, 'block', `open_tab(本 tab) ${url}`);
    assert.equal(b.message, NAV_REDLINE_MESSAGE, `open_tab(本 tab) ${url}`);
  }
  // 打开标签页 target=new：新开标签页不替换任何页面，红线卡（可审批）照旧
  const newTab = judge({ tool: openTool, args: { url: LOOPBACK, target: 'new' }, mode: 'bypassPermissions' });
  assert.equal(newTab.action, 'redline', 'open_tab target=new 红线卡照旧');
  assert.equal(newTab.redLine.kind, 3);
  assert.equal(newTab.card.title, openTool.approvalText({ url: LOOPBACK, target: 'new' }), '没有页面目标，标题用工具自己的说法');
  assert.equal(newTab.card.site, '网站 127.0.0.1:8080');
  assert.equal(newTab.card.url, LOOPBACK, '卡上「目标」一栏显示的是这个地址');
  assert.equal(newTab.card.reason, '这个地址是本机或内网地址，可能连到你电脑或内网里的服务，建议你确认后再打开。' + TAIL);
  for (const url of privateUrls) assert.equal(judge({ tool: openTool, args: { url, target: 'new' }, mode: 'bypassPermissions' }).action, 'redline', `open_tab(new) ${url}`);
  // 公网地址不是红线（open_tab 本 tab 导航到这里是导航确认卡，也是 ask）
  for (const url of ['https://example.test/page', 'https://www.example.test:8443/x', 'http://wiki.test/']) {
    assert.equal(judge({ tool: fetchTool, args: { url }, mode: 'default' }).action, 'ask', `fetch_url ${url}`);
    assert.equal(judge({ tool: openTool, args: { url }, mode: 'default' }).action, 'ask', `open_tab(本 tab) ${url}`);
    assert.equal(judge({ tool: openTool, args: { url, target: 'new' }, mode: 'default' }).action, 'ask', `open_tab(new) ${url}`);
  }
  assert.equal(judge({ tool: byName('open_tab'), args: { url: 'http://[::1]:8080/x', target: 'new' } }).card.site, '网站 [::1]:8080');
  // 下载的是模型生成的文本，没有地址可判：不出红线（页面在内网也一样），自动放行照常放行
  const dl = byName('download_file');
  for (const mode of ['default', 'acceptEdits']) assert.equal(judge({ tool: dl, args: WRITE_ARGS, mode, page: page({ url: LOOPBACK }) }).action, 'ask', mode);
  assert.equal(judge({ tool: dl, args: WRITE_ARGS, mode: 'bypassPermissions', page: page({ url: LOOPBACK }) }).reason, 'bypass-mode');
});

test('点击目标带着的链接地址过第三类：同页的、开新标签页的、下载的、链接里的元素、显式 navigate，地址是本机 / 内网都弹红线卡', async () => {
  const INTRANET = 'http://192.168.1.1:8080/admin';
  const PUBLIC = 'https://docs.example.com/a';
  // injected.pageFacts 带回的 target.link：地址 + 点了会怎样（dlIgnored = 带 download 标记但地址与页面不同源）
  const link = (kind, href = INTRANET, extra = {}) => ({ href, kind, inner: false, sameTab: kind === 'same-tab', dlIgnored: false, held: kind === 'same-tab', ...extra });
  const targetOf = (text, link) => ({ kind: 'element', ok: true, tag: 'a', text, cues: [text], href: link && !link.inner ? link.href : '', link });
  const run = (args, target, extra = {}) => judge({ tool: click, args, page: page({ target }), ...extra });
  const JUMP = `当前页会跳转到：${INTRANET}（跳转后旧快照序号失效）`;
  const IGNORED_DL = '链接带「下载」标记，但浏览器对不同源的地址不下载，点了按普通链接走';
  const cases = [
    ['同页链接，默认 fetch（拦下就地读取）', { ref: '#2' }, link('same-tab'), [`链接指向：${INTRANET}`, '同页链接默认拦截跳转：原页面保持不动，链接内容直接读取进结果']],
    ['同页链接，显式 navigate（真跳转）', { ref: '#2', on_same_tab: 'navigate' }, link('same-tab'), [`链接指向：${INTRANET}`, '本次点击将导航当前页到该链接（跳转后旧快照序号失效）']],
    ['开新标签页的链接', { ref: '#2' }, link('new-tab', INTRANET, { held: false }), [`链接会在新标签页打开：${INTRANET}`]],
    ['下载的链接', { ref: '#2' }, link('download', INTRANET, { held: false }), [`链接会下载文件：${INTRANET}`]],
    ['带下载标记、地址不同源（点了当前页跳走）', { ref: '#2' }, link('download', INTRANET, { held: false, dlIgnored: true, sameTab: true }), [IGNORED_DL, `点击会跟着链接走，${JUMP}`]],
    ['带下载标记、地址不同源、target=_blank（点了开新标签页）', { ref: '#2' }, link('download', INTRANET, { held: false, sameTab: false, dlIgnored: true }), [IGNORED_DL, `链接会在新标签页打开：${INTRANET}`]],
    ['链接里的元素（同页）', { ref: '#2' }, link('same-tab', INTRANET, { inner: true, held: false }), ['这个元素在链接里，点击会跟着链接走', JUMP]],
    ['链接里的元素（新标签页）', { ref: '#2' }, link('new-tab', INTRANET, { inner: true, held: false }), ['这个元素在链接里，点击会跟着链接走', `链接会在新标签页打开：${INTRANET}`]],
    ['链接里的元素（外层带下载标记、地址不同源）', { ref: '#2' }, link('download', INTRANET, { inner: true, held: false, dlIgnored: true, sameTab: true }), ['这个元素在链接里，点击会跟着链接走', IGNORED_DL, JUMP]],
  ];
  for (const [label, args, link, wantLines] of cases) {
    const target = targetOf('本机后台', link);
    // 自动放行、本对话已允许、网站规则「总是允许」、每步审批：都弹
    for (const extra of [{}, { mode: 'bypassPermissions' }, { conversationAllowed: true }, { mode: 'default', siteState: 'allow' }]) {
      const how = `${label} ${JSON.stringify(extra)}`;
      const v = run(args, target, extra);
      assert.equal(v.action, 'redline', how);
      assert.equal(v.redLine.kind, 3, how);
      assert.equal(v.card.title, '点击「本机后台」', `${how}：标题说的是这次点击`);
      assert.equal(v.card.site, '网站 192.168.1.1:8080', `${how}：「网站」一行写地址的主机名（带端口）`);
      assert.equal(v.card.url, '', `${how}：点击类的红线卡不带 url，地址由审批详情带上`);
      assert.equal(v.target, target, how);
      assert.equal('baseline' in v, false, '点击工具没有基线');
      // 卡上「目标」一栏看得到那个地址（审批详情用闸门已经读到的目标，不再读页面）
      const d = await click.approvalDetail(args, v.target);
      assert.equal(d.title, '点击页面元素 #2');
      assert.deepEqual(d.detail.split('\n').slice(0, 1 + wantLines.length), ['目标元素：<a>「本机后台」', ...wantLines], how);
    }
  }
  // 没有文字线索（目标读得到、但没有文字）：标题用原来的，「网站」一行照写
  const bare = { kind: 'element', ok: true, tag: 'a', cues: [], href: INTRANET, link: link('new-tab', INTRANET, { held: false }) };
  const v = run({ ref: '#7' }, bare);
  assert.equal(v.action, 'redline');
  assert.equal(v.card.title, '点击页面元素 #7');
  assert.equal(v.card.site, '网站 192.168.1.1:8080');
  // 公网地址不弹；普通审批卡按链接点了会怎样各说各的，只有真会被拦下就地读取的同页链接才说「同页链接默认拦截跳转」
  const wording = [
    ['开新标签页', { ref: '#2' }, link('new-tab', PUBLIC, { held: false }), [`链接会在新标签页打开：${PUBLIC}`]],
    ['下载', { ref: '#2' }, link('download', PUBLIC, { held: false }), [`链接会下载文件：${PUBLIC}`]],
    ['带下载标记、地址不同源', { ref: '#2' }, link('download', PUBLIC, { held: false, dlIgnored: true, sameTab: true }), [IGNORED_DL, `点击会跟着链接走，当前页会跳转到：${PUBLIC}（跳转后旧快照序号失效）`]],
    ['链接里的元素', { ref: '#2' }, link('same-tab', PUBLIC, { inner: true, held: false }), ['这个元素在链接里，点击会跟着链接走', `当前页会跳转到：${PUBLIC}（跳转后旧快照序号失效）`]],
    ['同页链接，navigate', { ref: '#2', on_same_tab: 'navigate' }, link('same-tab', PUBLIC), [`链接指向：${PUBLIC}`, '本次点击将导航当前页到该链接（跳转后旧快照序号失效）']],
    ['同页链接，默认 fetch', { ref: '#2' }, link('same-tab', PUBLIC), [`链接指向：${PUBLIC}`, '同页链接默认拦截跳转：原页面保持不动，链接内容直接读取进结果']],
  ];
  for (const [label, args, link, wantLines] of wording) {
    const target = targetOf('帮助文档', link);
    assert.equal(run(args, target).action, 'ask', label);
    assert.equal(run(args, target, { mode: 'bypassPermissions' }).reason, 'bypass-mode', label);
    assert.equal(run(args, target, { siteState: 'allow', mode: 'default' }).reason, 'site-allowed', label);
    const d = await click.approvalDetail(args, target);
    assert.deepEqual(d.detail.split('\n').slice(0, 1 + wantLines.length), ['目标元素：<a>「帮助文档」', ...wantLines], label);
    if (!wantLines.some((l) => l.includes('同页链接默认拦截跳转'))) assert.doesNotMatch(d.detail, /同页链接默认拦截跳转/, label);
  }
  // 次序不变：页面自己的红线、点击目标的文字都排在链接地址前面
  const onCheckout = judge({ tool: click, args: { ref: '#2' }, page: page({ url: CHECKOUT, target: targetOf('本机后台', link('same-tab')) }) });
  const payLink = judge({ tool: click, args: { ref: '#2' }, page: page({ target: targetOf('立即支付', link('same-tab')) }) });
  assert.deepEqual([onCheckout.redLine.kind, payLink.redLine.kind], [1, 2]);
  // javascript: / mailto: 不是要去的页面：pageFacts 不带 link，闸门这里也不弹
  for (const href of ['javascript:void(0)', 'mailto:a@b.example']) {
    assert.equal(run({ ref: '#2' }, targetOf('写信', { href, kind: 'same-tab', inner: false, held: false })).action, 'ask', href);
  }
});

test('批量点击采集：配方会点到的每一个目标都查一遍', async () => {
  const collect = byName('extract_click_collect');
  const run = (o = {}, extra = {}) => judge({ tool: collect, args: { recipe: RECIPE }, page: page({ target: recipeTarget(o) }), ...extra });
  assert.equal(run().action, 'ask');
  assert.equal(run({}, { mode: 'bypassPermissions' }).reason, 'bypass-mode');
  const cases = [
    [{ first: { tag: 'button', cues: ['立即支付'] } }, '立即支付', { part: 'first', index: 1, address: '' }, '首个点击目标：<button>「立即支付」'],
    [{ others: [{ tag: 'button', cues: ['详情'] }, { tag: 'button', cues: ['确认订单'] }] }, '确认订单', { part: 'item', index: 3, address: '' }, '第 3 项的点击目标：<button>「确认订单」'],
    [{ next: { tag: 'a', cues: ['下一页', '提交订单'] } }, '提交订单', { part: 'next', index: 0, address: '' }, '「下一页」控件：<a>「下一页」'],
  ];
  for (const [o, word, hit, line] of cases) {
    const v = run(o, { mode: 'bypassPermissions' });
    assert.equal(v.action, 'redline', word);
    assert.equal(v.redLine.kind, 2, word);
    assert.equal(v.card.title, `批量点击采集，会点到「${word}」`, word);
    assert.deepEqual(v.target.hit, hit, word);
    // 卡上「目标」一栏把命中的那一个列出来，排在其余预览行的前面
    const lines = (await collect.approvalDetail({ recipe: RECIPE }, v.target)).detail.split('\n');
    const at = lines.indexOf(line);
    assert.ok(at > 0, `${word}：${lines.join(' | ')}`);
    assert.ok(!lines.slice(0, at).some((l) => /^(首个点击目标|「下一页」控件|第 \d+ 项的点击目标)：/.test(l)), `${word}：命中的目标要排在最前`);
  }
  // 没有命中：预览照旧只列首个点击目标和翻页控件
  const plain = (await collect.approvalDetail({ recipe: RECIPE }, run().target)).detail;
  assert.deepEqual(plain.split('\n').filter((l) => /点击目标|「下一页」控件/.test(l)), ['首个点击目标：<button>「详情」', '「下一页」控件：<a>「下一页」']);
  // 在敏感页面上采集：点的第一个目标写进标题
  const onPage = run({}, { mode: 'bypassPermissions', page: page({ url: CHECKOUT, target: recipeTarget() }) });
  assert.equal(onPage.redLine.kind, 1);
  assert.equal(onPage.card.title, '批量点击采集，会点到「详情」');
  assert.equal(onPage.card.reason, '这个页面的地址里有「checkout」，像是付款页面，建议你自己操作。');
  // 配方里没有点击（只读字段）：没有点击红线；只有翻页点击时只查「下一页」控件
  const readOnly = judge({ tool: collect, args: { recipe: { items: '#list li', fields: RECIPE.fields } }, mode: 'bypassPermissions', page: page({ target: recipeTarget({ first: { cues: ['立即支付'] } }) }) });
  assert.equal(readOnly.action, 'run');
  const pagingOnly = judge({ tool: collect, args: { recipe: { items: '#list li', fields: RECIPE.fields, next: { click: '#next' } } }, mode: 'bypassPermissions', page: page({ target: recipeTarget({ first: { cues: ['立即支付'] } }) }) });
  assert.equal(pagingOnly.action, 'run', '不点列表项，列表项的文字不查');
  const pagingHit = judge({ tool: collect, args: { recipe: { items: '#list li', fields: RECIPE.fields, next: { click: '#next' } } }, mode: 'bypassPermissions', page: page({ target: recipeTarget({ next: { cues: ['下一页', '购买'] } }) }) });
  assert.equal(pagingHit.card.title, '批量点击采集，会点到「购买」');
  // 目标读不出来（选择器没匹配到）：只按页面判
  assert.equal(run({ error: '容器选择器没匹配到元素：#none' }, { mode: 'bypassPermissions' }).action, 'run');
});

test('批量点击采集：第 2 项起的链接地址是本机 / 内网，同样弹红线卡，卡上点出是哪一项、哪个地址', async () => {
  const collect = byName('extract_click_collect');
  const INTRANET = 'http://10.0.0.5:8443/admin';
  const PUBLIC = 'https://shop.example.com/goods/2';
  const item = (cues, href, kind = 'same-tab') => ({ tag: 'a', cues, link: { href, kind, inner: false, held: kind === 'same-tab' } });
  // [说明, 页面上的配方目标, 卡上命中的那一个, 标题引用的文字, 审批详情里命中的两行]
  const cases = [
    ['首个点击目标', { first: item(['详情'], INTRANET), others: [item(['更多'], PUBLIC)] }, { part: 'first', index: 1, address: INTRANET }, '详情', ['首个点击目标：<a>「详情」', `链接指向：${INTRANET}`]],
    // 第 2 项之后有一项没有点击目标（null，不跳过）：第 4 项的链接是内网地址
    ['第 4 项', { first: item(['详情'], PUBLIC), others: [item(['更多'], PUBLIC), null, item(['本机后台'], INTRANET)] }, { part: 'item', index: 4, address: INTRANET }, '本机后台', [`第 4 项的点击目标：<a>「本机后台」`, `链接指向：${INTRANET}`]],
    ['开新标签页的「下一页」', { next: item(['下一页'], INTRANET, 'new-tab') }, { part: 'next', index: 0, address: INTRANET }, '下一页', ['「下一页」控件：<a>「下一页」', `链接指向：${INTRANET}`]],
  ];
  for (const [label, o, hit, word, wantLines] of cases) {
    const v = judge({ tool: collect, args: { recipe: RECIPE }, page: page({ target: recipeTarget(o) }), mode: 'bypassPermissions' });
    assert.equal(v.action, 'redline', label);
    assert.equal(v.redLine.kind, 3, label);
    assert.equal(v.card.title, `批量点击采集，会点到「${word}」`, label);
    assert.equal(v.card.site, '网站 10.0.0.5:8443', label);
    assert.equal(v.card.url, '', label);
    assert.deepEqual(v.target.hit, hit, label);
    assert.equal(v.target.kind, 'recipe', '页面目标原样带着（审批卡还要用它的预览）');
    const lines = (await collect.approvalDetail({ recipe: RECIPE }, v.target)).detail.split('\n');
    const at = lines.indexOf(wantLines[0]);
    assert.ok(at > 0, `${label}：${lines.join(' | ')}`);
    assert.deepEqual(lines.slice(at, at + 2), wantLines, label);
    assert.ok(!lines.slice(0, at).some((l) => /^(首个点击目标|「下一页」控件|第 \d+ 项的点击目标)：/.test(l)), `${label}：命中的目标要排在最前`);
  }
  // 公网地址的第 2 项起不弹，预览里也不多列它们
  const ok = judge({ tool: collect, args: { recipe: RECIPE }, page: page({ target: recipeTarget({ others: [item(['详情'], PUBLIC), item(['本机后台'], PUBLIC)] }) }), mode: 'bypassPermissions' });
  assert.deepEqual([ok.action, ok.reason], ['run', 'bypass-mode']);
  assert.doesNotMatch((await collect.approvalDetail({ recipe: RECIPE }, ok.target)).detail, /点击目标：<a>|链接指向/);
  // 审批的文字线索排在链接地址前面：目标写着危险操作、页面是敏感页面时，说的先是那两样
  assert.equal(judge({ tool: collect, args: { recipe: RECIPE }, page: page({ url: CHECKOUT, target: recipeTarget({ first: item(['详情'], INTRANET) }) }), mode: 'bypassPermissions' }).redLine.kind, 1);
  assert.equal(judge({ tool: collect, args: { recipe: RECIPE }, page: page({ target: recipeTarget({ first: item(['详情'], INTRANET), others: [item(['确认订单'], INTRANET)] }) }), mode: 'bypassPermissions' }).redLine.kind, 2);
  // 结论带基线（执行中途的复查拿它当对照）；页面没读到时不带，让工具开跑前自己现读
  const pg = page({ target: recipeTarget() });
  assert.deepEqual(judge({ tool: collect, args: { recipe: RECIPE }, page: pg }).baseline, recipeBaseline(pg));
  assert.equal(judge({ tool: collect, args: { recipe: RECIPE }, page: { ok: false, url: SHOP, signals: null, target: undefined } }).baseline, undefined);
  assert.equal('baseline' in judge({ tool: click, args: { ref: '#2' }, page: page({ target: el(['下一页']) }) }), false);
});

// ---------- 点击目标带着的链接地址：和所在网页同源的不按第三类判 ----------

const LOCAL_DOC = 'http://localhost:3000/docs'; // 用户正开着的一个本机上的网站
const LOCAL_REASON = '这个地址是本机或内网地址，可能连到你电脑或内网里的服务，建议你确认后再打开。';
const HELD = '同页链接默认拦截跳转：原页面保持不动，链接内容直接读取进结果';
const collect = byName('extract_click_collect');
// 本机页面上带着链接的一个点击目标：link 是 pageFacts 的 linkOf 带回的（地址已经是绝对地址）
const linkTarget = (link, text = '查看后台') => ({ kind: 'element', ok: true, tag: 'a', text, cues: [text], href: link.href, link });

test('sameOrigin：协议、主机名、端口都一样才是同源；任何一个解析不了都算不同源', () => {
  for (const b of ['http://localhost:3000/admin', 'http://localhost:3000', 'http://LOCALHOST:3000/docs#top']) assert.equal(sameOrigin(LOCAL_DOC, b), true, b);
  assert.equal(sameOrigin('https://Shop.Example.com:443/a', 'https://shop.example.com/b'), true, '主机名不分大小写、默认端口不算');
  assert.equal(sameOrigin('http://shop.example.com:80/a?x=1#y', 'http://shop.example.com/b'), true);
  for (const b of ['http://localhost:8080/admin', 'https://localhost:3000/admin', 'http://127.0.0.1:3000/admin', 'http://sub.localhost:3000/admin']) {
    assert.equal(sameOrigin(LOCAL_DOC, b), false, b);
  }
  // 任何一个解析不了都算不同源（调用方照旧查红线）；相对地址、锚点到闸门这里早已是绝对地址
  for (const bad of ['', '/admin', '#top', 'not a url', 'http://', undefined, null, 0]) {
    for (const [a, b] of [[bad, LOCAL_DOC], [LOCAL_DOC, bad], [bad, bad]]) assert.equal(sameOrigin(a, b), false, String(bad));
  }
  // 网页协议之外的照样按协议、主机名、端口比（file: 的 origin 在 Chrome 和 Node 里不一样，不拿它比）
  assert.equal(sameOrigin('file://localhost/C:/a.html', 'file://localhost/C:/b.html'), true);
  assert.equal(sameOrigin('file://localhost/C:/a.html', 'file://192.168.1.5/share/a.html'), false);
  assert.equal(sameOrigin('file:///C:/a.html', 'http://localhost/C:/a.html'), false);
});

test('本机 / 内网的页面上点同源链接（绝对地址、相对地址、#锚点）：不弹红线卡——默认档是普通卡，自动放行下直接执行', async () => {
  const args = { ref: '#2' };
  const linkOf = linkOfOn(LOCAL_DOC);
  // [写法, 页面上的元素, 解析出来的链接地址, 普通卡「目标」一栏接在元素后面的几行]
  const cases = [
    ['绝对地址', fakeNode('A', { href: 'http://localhost:3000/admin' }), 'http://localhost:3000/admin', [`链接指向：http://localhost:3000/admin`, HELD]],
    ['相对地址', fakeNode('A', { href: 'admin' }), 'http://localhost:3000/admin', [`链接指向：http://localhost:3000/admin`, HELD]],
    ['#锚点', fakeNode('A', { href: '#top' }), 'http://localhost:3000/docs#top', [`链接指向：http://localhost:3000/docs#top`, HELD]],
    ['开新标签页', fakeNode('A', { href: '/admin', target: '_blank' }), 'http://localhost:3000/admin', ['链接会在新标签页打开：http://localhost:3000/admin']],
    ['下载', fakeNode('A', { href: '/admin', download: '' }), 'http://localhost:3000/admin', ['链接会下载文件：http://localhost:3000/admin']],
  ];
  const auto = [
    [{ mode: 'bypassPermissions' }, 'bypass-mode', '自动放行已开启'],
    [{ conversationAllowed: true }, 'conversation-allowed', '本对话已允许'],
    // 第八轮（PS-4）起，本机页面不吃网站规则「总是允许」——这一条从这里挪去了下面的 PS-4 测试
  ];
  for (const [label, node, href, wantLines] of cases) {
    const how = `${label} ${href}`;
    const target = linkTarget(linkOf(node));
    assert.equal(target.link.href, href, `${how}：pageFacts 带回来的已经是绝对地址`);
    // 单看这个地址，它是本机地址
    assert.equal(detectRedLine({ kind: 'open', url: href }).kind, 3, how);
    // 默认档：普通审批卡，卡上照旧写明链接点了会怎样（结论带 sitePrivate: true——本机页面，
    // 审批卡据此不画「在本网站总是允许」）
    assert.deepEqual(judge({ tool: click, args, page: page({ url: LOCAL_DOC, target }) }), { action: 'ask', target, site: 'localhost', sitePrivate: true }, how);
    const d = await click.approvalDetail(args, target);
    assert.equal(d.title, '点击页面元素 #2', how);
    assert.deepEqual(d.detail.split('\n').slice(0, 1 + wantLines.length), ['目标元素：<a>「查看后台」', ...wantLines], how);
    for (const [extra, reason, note] of auto) {
      assert.deepEqual(judge({ tool: click, args, page: page({ url: LOCAL_DOC, target }), ...extra }), { action: 'run', reason, note, site: 'localhost' }, `${how} ${JSON.stringify(extra)}`);
    }
  }
  // 同一个目标放在别的网站上（链接对这个网站来说是本机地址）：照旧弹——豁免跟着页面地址走
  const away = linkTarget(linkOf(fakeNode('A', { href: 'http://localhost:3000/admin' })));
  assert.equal(judge({ tool: click, args, page: page({ url: SHOP, target: away }), mode: 'bypassPermissions' }).redLine.kind, 3);
});

// ---------- 本机 / 内网的网站不吃网站规则「总是允许」（第八轮，PS-4 收口） ----------

test('PS-4：本机 / 内网的网站存了「总是允许」也照问（判定用完整网址，裸名内网 http://wiki/ 也算）；「禁止」照常生效；外部网站照旧自动放行', () => {
  const args = { ref: '#2' };
  const target = el(['下一页']);
  // [完整网址, 归一后的 site, 备注]——site 都不含协议和端口，只按 site 判会漏（裸名 wiki、带端口的 127.0.0.1）
  const PRIVATE = [
    ['http://127.0.0.1:8080/admin', '127.0.0.1', '本机回环带端口'],
    ['http://192.168.1.5/console', '192.168.1.5', '内网段地址'],
    ['http://wiki/list', 'wiki', '裸名内网主机（主机名没有点，只有完整网址才判得出）'],
  ];
  for (const [url, site, note] of PRIVATE) {
    // 总是允许 + 有副作用的点击：不再自动放行，改问一次；结论带 sitePrivate: true，审批卡据此不画「在本网站总是允许」
    assert.deepEqual(
      judge({ tool: click, args, siteState: 'allow', page: page({ url, target }) }),
      { action: 'ask', target, site, sitePrivate: true }, note);
    // 禁止照常生效：更严的规则不放松（四种结论里 block 不带 sitePrivate）
    assert.deepEqual(
      judge({ tool: click, args, siteState: 'block', page: page({ url, target }) }),
      { action: 'block', reason: 'site-blocked', note: BLOCK_NOTE, message: BLOCK_MESSAGE, site }, note);
    // 只读照常直接做（判定次序不变：只读排在网站规则前面）
    assert.deepEqual(
      judge({ tool: byName('snapshot_interactive'), args: {}, siteState: 'allow', page: page({ url }) }),
      { action: 'run', reason: 'read-only', note: '', site }, note);
  }
  // 对照：裸名内网的 site（wiki）单看不是私网写法——这类网站能拦住，是因为判定用了完整网址而不是归一的 site
  assert.equal(isPrivateAddress('wiki'), false, "site 'wiki' 单看判不出私网：必须用完整网址");
  // 存量规则也一样：判定只看当前事实，规则是本对话开始前就存下的还是刚点的没有区别
  assert.equal(judge({ tool: click, args, siteState: 'allow', page: page({ url: 'http://127.0.0.1:8080/admin', target }) }).action, 'ask', '存量 allow 规则不豁免');
  // 点击目标带着的链接指向本机另一端口（和所在网页不同源）：类 3 红线照弹，总是允许绕不过红线（次序在先）
  const cross = linkTarget(linkOfOn('http://127.0.0.1:8080/admin')(fakeNode('A', { href: 'http://127.0.0.1:9999/x' })));
  const red = judge({ tool: click, args, siteState: 'allow', page: page({ url: 'http://127.0.0.1:8080/admin', target: cross }) });
  assert.deepEqual([red.action, red.redLine.kind, red.site], ['redline', 3, '127.0.0.1'], '总是允许绕不过类 3 红线');
  // 档位开关和「本对话不再询问」不是网站规则，不在本轮范围：本机网站上照旧放行
  assert.deepEqual(
    judge({ tool: click, args, siteState: 'allow', mode: 'bypassPermissions', page: page({ url: 'http://127.0.0.1:8080/admin', target }) }),
    { action: 'run', reason: 'bypass-mode', note: '自动放行已开启', site: '127.0.0.1' }, '自动放行档位不受影响');
  assert.deepEqual(
    judge({ tool: click, args, siteState: 'allow', conversationAllowed: true, page: page({ url: 'http://127.0.0.1:8080/admin', target }) }),
    { action: 'run', reason: 'conversation-allowed', note: '本对话已允许', site: '127.0.0.1' }, '本对话不再询问不受影响');
  // 对照：外部网站存了总是允许照旧直接放行——ask 结论之外不带 sitePrivate，外网站点的 ask 也没有这个字段
  assert.deepEqual(
    judge({ tool: click, args, siteState: 'allow', page: page({ url: SHOP, target }) }),
    { action: 'run', reason: 'site-allowed', note: '已按网站规则自动允许', site: 'shop.example.com' }, '外部网站照旧自动放行');
  assert.equal('sitePrivate' in judge({ tool: click, args, page: page({ url: SHOP, target }) }), false, '外部网站的 ask 结论不带 sitePrivate');
  // 没有网站可比的工具（写文件）也不受影响：本对话勾过的照旧放行，问的照旧问
  assert.deepEqual(
    judge({ tool: byName('write_file'), args: { path: 'a.txt', content: 'x' }, siteState: 'allow', conversationAllowed: true }),
    { action: 'run', reason: 'conversation-allowed', note: '本对话已允许' }, '不按网站算的工具不受影响');
  assert.deepEqual(judge({ tool: byName('write_file'), args: { path: 'a.txt', content: 'x' }, siteState: 'allow' }), { action: 'ask', target: undefined }, '不按网站算的工具照旧问');
});

test('本机的页面上点不同源的本机链接（换端口、内网地址、换成 127.0.0.1）：照样弹红线卡，原因和卡片文字不变', async () => {
  const args = { ref: '#2' };
  const linkOf = linkOfOn(LOCAL_DOC);
  const JUMP = (href) => `点击会跟着链接走，当前页会跳转到：${href}（跳转后旧快照序号失效）`;
  const IGNORED = '链接带「下载」标记，但浏览器对不同源的地址不下载，点了按普通链接走';
  // [链接地址, 卡上「网站」一行, 页面上的属性, 红线卡「目标」一栏接在元素后面的几行]
  const cases = [
    ['http://localhost:8080/admin', '网站 localhost:8080', { href: '//localhost:8080/admin' }, [`链接指向：http://localhost:8080/admin`, HELD]],
    ['http://192.168.1.5/admin', '网站 192.168.1.5', { href: 'http://192.168.1.5/admin' }, [`链接指向：http://192.168.1.5/admin`, HELD]],
    ['http://127.0.0.1:3000/admin', '网站 127.0.0.1:3000', { href: 'http://127.0.0.1:3000/admin' }, [`链接指向：http://127.0.0.1:3000/admin`, HELD]],
    ['http://127.0.0.1:3000/admin', '网站 127.0.0.1:3000', { href: 'http://127.0.0.1:3000/admin', target: '_blank' }, ['链接会在新标签页打开：http://127.0.0.1:3000/admin']],
    ['http://127.0.0.1:3000/admin', '网站 127.0.0.1:3000', { href: 'http://127.0.0.1:3000/admin', download: '' }, [IGNORED, JUMP('http://127.0.0.1:3000/admin')]],
  ];
  // 自动放行、本对话已允许、网站规则「总是允许」、每步审批：都弹
  const autos = [{}, { mode: 'bypassPermissions' }, { conversationAllowed: true }, { mode: 'default', siteState: 'allow' }];
  for (const [href, site, attrs, wantLines] of cases) {
    const how = `${href} ${JSON.stringify(attrs)}`;
    const target = linkTarget(linkOf(fakeNode('A', attrs)));
    assert.equal(target.link.href, href, how);
    for (const extra of autos) {
      const v = judge({ tool: click, args, page: page({ url: LOCAL_DOC, target }), ...extra });
      assert.equal(v.action, 'redline', `${how} ${JSON.stringify(extra)}`);
      assert.equal(v.redLine.kind, 3, how);
      // 同一个目标放在公网页面上：卡片文字一字不差
      const onPublic = judge({ tool: click, args, page: page({ url: SHOP, target }), ...extra });
      assert.equal(onPublic.action, 'redline', how);
      assert.deepEqual(v.card, onPublic.card, `${how}：卡片文字不因为页面在本机就变`);
      assert.deepEqual([v.target, 'baseline' in v], [target, false], how);
    }
    const first = judge({ tool: click, args, page: page({ url: LOCAL_DOC, target }) });
    assert.deepEqual([first.card.title, first.card.site, first.card.reason, first.card.url], ['点击「查看后台」', site, LOCAL_REASON + TAIL, ''], how);
    const lines = (await click.approvalDetail(args, target)).detail.split('\n');
    assert.deepEqual(lines.slice(0, 1 + wantLines.length), ['目标元素：<a>「查看后台」', ...wantLines], how);
  }
});

test('页面地址为空或解析不了：判不了同源，本机的链接地址照旧弹红线卡', () => {
  const args = { ref: '#2' };
  const target = linkTarget(linkOfOn(LOCAL_DOC)(fakeNode('A', { href: '/admin' })));
  const v = (url) => judge({ tool: click, args, page: page({ url, target }), mode: 'bypassPermissions' });
  assert.equal(v(LOCAL_DOC).action, 'run', '对照：页面地址读得到，链接和它同源');
  for (const url of ['', 'not a url', '/docs', 'http://', undefined]) {
    const got = v(url);
    assert.deepEqual([got.action, got.redLine.kind, got.target], ['redline', 3, target], String(url));
    assert.deepEqual([got.card.title, got.card.site, got.card.reason], ['点击「查看后台」', '网站 localhost:3000', LOCAL_REASON + TAIL], String(url));
  }
  // 页面没读到（注入超时、不可注入）：地址常常也没有
  assert.equal(judge({ tool: click, args, page: { ok: false, url: '', signals: null, target }, mode: 'bypassPermissions' }).redLine.kind, 3);
});

test('同源的豁免只给点击目标带着的链接地址：联网读取照旧弹红线卡；打开标签页本 tab 导航改硬拒绝（r42 force-nav），target=new 红线卡照旧（哪怕当前网页就是同一个站）', () => {
  const ADMIN = 'http://localhost:3000/admin';
  const fetchTool = byName('fetch_url');
  const openTool = byName('open_tab');
  const extras = [{}, { conversationAllowed: true }, { siteState: 'allow' }, { page: page({ url: LOCAL_DOC }) }, { page: page({ url: ADMIN }) }];
  for (const mode of MODES) {
    for (const extra of extras) {
      // 联网读取：红线卡（可审批）不受同源豁免
      const v = judge({ tool: fetchTool, args: { url: ADMIN }, mode, ...extra });
      assert.deepEqual([v.action, v.redLine.kind, v.target], ['redline', 3, undefined], `fetch_url ${mode} ${JSON.stringify(extra)}`);
      assert.deepEqual(v.card, { title: fetchTool.approvalText({ url: ADMIN }), site: '网站 localhost:3000', reason: LOCAL_REASON + TAIL, url: ADMIN }, `fetch_url ${mode}`);
      // 打开标签页 target=new：红线卡照旧
      const nv = judge({ tool: openTool, args: { url: ADMIN, target: 'new' }, mode, ...extra });
      assert.deepEqual([nv.action, nv.redLine.kind, nv.target], ['redline', 3, undefined], `open_tab(new) ${mode} ${JSON.stringify(extra)}`);
      assert.deepEqual(nv.card, { title: openTool.approvalText({ url: ADMIN, target: 'new' }), site: '网站 localhost:3000', reason: LOCAL_REASON + TAIL, url: ADMIN }, `open_tab(new) ${mode}`);
      // 打开标签页 target=current（省略）：force-nav 撞红线硬拒绝，任何档位都不出卡
      const cv = judge({ tool: openTool, args: { url: ADMIN }, mode, ...extra });
      assert.deepEqual([cv.action, cv.reason, cv.target], ['block', 'redline-nav', undefined], `open_tab(本 tab) ${mode} ${JSON.stringify(extra)}`);
      assert.equal(cv.message, NAV_REDLINE_MESSAGE);
      assert.equal(cv.card, undefined);
    }
  }
  // 同一个地址作为点击目标带着的链接、页面就在这个站上：不弹
  const link = linkOfOn(LOCAL_DOC)(fakeNode('A', { href: '/admin' }));
  assert.equal(link.href, ADMIN);
  const at = (target) => judge({ tool: click, args: { ref: '#2' }, page: page({ url: LOCAL_DOC, target }), mode: 'bypassPermissions' });
  assert.equal(at(linkTarget(link)).action, 'run');
  // 批量点击采集会点到的目标同理
  assert.equal(judge({ tool: collect, args: { recipe: RECIPE }, page: page({ url: LOCAL_DOC, target: recipeTarget({ next: { tag: 'a', cues: ['下一页'], link } }) }), mode: 'bypassPermissions' }).action, 'run');
});

test('同源的链接、目标文字像危险操作：照样是红线卡（第 2 类）；敏感页面上的同源链接同理（第 1 类）', () => {
  const args = { ref: '#2' };
  const link = linkOfOn(LOCAL_DOC)(fakeNode('A', { href: '/admin' }));
  // 第 1、2 类不变：同源只是不查链接地址。「网站」一行照旧是工具作用的网站（不带端口）
  const pay = judge({ tool: click, args, page: page({ url: LOCAL_DOC, target: linkTarget(link, '立即支付') }), mode: 'bypassPermissions' });
  assert.deepEqual([pay.action, pay.redLine.kind, pay.card.title, pay.card.site], ['redline', 2, '点击「立即支付」', '网站 localhost']);
  assert.ok(pay.card.reason.startsWith('点击目标写着「支付」'), pay.card.reason);
  assert.equal(allowedLocalAddress(pay), 'http://localhost:3000/admin', '红线卡「目标」一栏照样带着这个链接地址');
  const LOGIN = 'http://localhost:3000/login';
  const sensitive = [
    ['网址上有关键词', page({ url: LOGIN, target: linkTarget(linkOfOn(LOGIN)(fakeNode('A', { href: '/admin' }))) })],
    ['看得见的密码框', page({ url: LOCAL_DOC, signals: { ...NONE, password: true }, target: linkTarget(link) })],
  ];
  for (const [label, pg] of sensitive) {
    const v = judge({ tool: click, args, page: pg, mode: 'bypassPermissions' });
    assert.deepEqual([v.action, v.redLine.kind, v.card.title, v.card.site], ['redline', 1, '点击「查看后台」', '网站 localhost · 登录页面'], label);
    assert.ok(v.card.reason.includes('建议你自己操作'), label);
  }
  // 对照：同样的目标、文字普通、页面不敏感 → 不弹
  assert.equal(judge({ tool: click, args, page: page({ url: LOCAL_DOC, target: linkTarget(link) }), mode: 'bypassPermissions' }).action, 'run');
});

test('批量点击采集在本机 / 内网的页面上：目标链接都和页面同源的不弹；第 2 项起有一个不同源的本机链接就弹，卡上点出是哪一项、哪个地址', async () => {
  const ORDERS = 'http://localhost:3000/orders';
  const linkOf = linkOfOn(ORDERS);
  const item = (cues, attrs) => ({ tag: 'a', cues, link: linkOf(fakeNode('A', attrs)) });
  const all = {
    first: item(['详情'], { href: '/admin' }),
    others: [item(['更多'], { href: 'admin' }), item(['后台'], { href: '#x' })],
    next: item(['下一页'], { href: '?page=2' }),
  };
  // 每个链接地址单看都是本机地址
  for (const t of [all.first, ...all.others, all.next]) assert.equal(detectRedLine({ kind: 'open', url: t.link.href }).kind, 3, t.link.href);
  const run = (o, extra = {}) => judge({ tool: collect, args: { recipe: RECIPE }, page: page({ url: ORDERS, target: recipeTarget(o) }), ...extra });
  const pg = page({ url: ORDERS, target: recipeTarget(all) });
  // 都和页面同源：默认档是普通卡，自动放行下直接执行
  assert.deepEqual(run(all), { action: 'ask', target: recipeTarget(all), baseline: recipeBaseline(pg), site: 'localhost', sitePrivate: true });
  assert.deepEqual(run(all, { mode: 'bypassPermissions' }), { action: 'run', reason: 'bypass-mode', note: '自动放行已开启', baseline: recipeBaseline(pg), site: 'localhost' });
  assert.doesNotMatch((await collect.approvalDetail({ recipe: RECIPE }, recipeTarget(all))).detail, /链接指向|的点击目标：<a>/);
  // [配方目标, 标题, 卡上「网站」一行, 命中, 审批详情里命中的两行]
  const CROSS = 'http://127.0.0.1:3000/admin';
  const hits = [
    [{ ...all, others: [item(['更多'], { href: CROSS }), all.others[1]] }, '批量点击采集，会点到「更多」', '网站 127.0.0.1:3000', { part: 'item', index: 2, address: CROSS }, ['第 2 项的点击目标：<a>「更多」', `链接指向：${CROSS}`]],
    [{ ...all, next: item(['下一页'], { href: 'http://192.168.1.5/admin' }) }, '批量点击采集，会点到「下一页」', '网站 192.168.1.5', { part: 'next', index: 0, address: 'http://192.168.1.5/admin' }, ['「下一页」控件：<a>「下一页」', '链接指向：http://192.168.1.5/admin']],
  ];
  for (const [o, title, site, hit, wantLines] of hits) {
    const v = run(o, { mode: 'bypassPermissions' });
    assert.equal(v.redLine.kind, 3, wantLines[0]);
    assert.deepEqual([v.card.title, v.card.site, v.card.reason, v.card.url], [title, site, LOCAL_REASON + TAIL, '']);
    assert.deepEqual(v.target.hit, hit);
    const lines = (await collect.approvalDetail({ recipe: RECIPE }, v.target)).detail.split('\n');
    const at = lines.indexOf(wantLines[0]);
    assert.ok(at > 0, `${wantLines[0]}：${lines.join(' | ')}`);
    assert.deepEqual(lines.slice(at, at + 2), wantLines);
    assert.ok(!lines.slice(0, at).some((l) => /^(首个点击目标|「下一页」控件|第 \d+ 项的点击目标)：/.test(l)), '命中的目标要排在最前');
  }
});

test('配方里链接地址每条都查，不被第 1、2 类短路：敏感页面上的配方，第 2 项的链接是不同源的本机地址 → 红线卡（原因是敏感页面），「目标」一栏点出那一条', async () => {
  const INTRANET = 'http://10.0.0.5:8443/admin';
  const WEB = 'https://shop.example.com/goods/2';
  const item = (cues, href) => ({ tag: 'a', cues, link: { href, kind: 'same-tab', inner: false, held: true } });
  const run = (o, extra = {}) => judge({ tool: collect, args: { recipe: RECIPE }, page: page({ target: recipeTarget(o), ...extra }), mode: 'bypassPermissions' });
  const DETAIL = ['第 2 项的点击目标：<a>「本机后台」', `链接指向：${INTRANET}`];
  // [说明, 让页面成为敏感页面的条件, 卡上「网站」一行]
  const sensitive = [
    ['网址上有关键词', { url: CHECKOUT }, '网站 shop.example.com · 付款页面'],
    ['看得见的密码框', { signals: { ...NONE, password: true } }, '网站 shop.example.com · 登录页面'],
  ];
  for (const [label, extra, site] of sensitive) {
    const v = run({ others: [item(['本机后台'], INTRANET), { tag: 'button', cues: ['详情'] }] }, extra);
    assert.equal(v.action, 'redline', label);
    assert.equal(v.redLine.kind, 1, `${label}：原因还是敏感页面`);
    assert.deepEqual([v.card.title, v.card.site], ['批量点击采集，会点到「详情」', site], label);
    assert.ok(v.card.reason.includes('建议你自己操作') && !v.card.reason.includes('本机或内网'), `${label}：${v.card.reason}`);
    // 这条链接地址仍然查了：审批卡点出第 2 项和它的地址（以前第 1、2 类命中以后链接地址就不查了，而开跑后
    // 第一页上和基线一样的目标不再查目标级，这条链接等于从头到尾没人查过）
    assert.deepEqual(v.target.hit, { part: 'item', index: 2, address: INTRANET }, label);
    const lines = (await collect.approvalDetail({ recipe: RECIPE }, v.target)).detail.split('\n');
    const at = lines.indexOf(DETAIL[0]);
    assert.ok(at > 0, `${label}：${lines.join(' | ')}`);
    assert.deepEqual(lines.slice(at, at + 2), DETAIL, label);
    assert.ok(!lines.slice(0, at).some((l) => /^(首个点击目标|「下一页」控件|第 \d+ 项的点击目标)：/.test(l)), `${label}：命中的目标排在最前`);
  }
  // 危险词在第 3 项、链接在第 2 项：原因是危险词（第 2 类，标题里引着），「目标」一栏点出带链接的那一项
  const both = run({ others: [item(['本机后台'], INTRANET), { tag: 'button', cues: ['立即支付'] }] });
  assert.deepEqual([both.redLine.kind, both.card.title, both.target.hit], [2, '批量点击采集，会点到「立即支付」', { part: 'item', index: 2, address: INTRANET }]);
  assert.ok(both.card.reason.startsWith('点击目标写着「支付」'), both.card.reason);
  // 对照：第 2 项是公网地址 → 「目标」一栏点出第 3 项（危险词），不带地址
  const pub = run({ others: [item(['本机后台'], WEB), { tag: 'button', cues: ['立即支付'] }] });
  assert.equal(pub.redLine.kind, 2);
  assert.deepEqual(pub.target.hit, { part: 'item', index: 3, address: '' });
});

// ---------- judge：红线之外的结论 ----------

test('红线优先于一切：三类红线 × 三种档位 × 本对话不再询问 × 网站规则，全部弹红线卡', () => {
  const classes = [
    ['第一类', { tool: click, args: { ref: '#1' }, page: page({ url: CHECKOUT }) }],
    ['第二类', { tool: click, args: { ref: '#2' }, page: page({ target: el(['立即支付']) }) }],
    ['第三类', { tool: byName('fetch_url'), args: { url: LOOPBACK } }],
  ];
  let n = 0;
  for (const [label, c] of classes) {
    for (const mode of MODES) {
      for (const conversationAllowed of [false, true]) {
        for (const siteState of ['none', 'allow']) {
          const v = judge({ ...c, mode, conversationAllowed, siteState });
          const how = `${label} / ${mode} / 本对话不再询问=${conversationAllowed} / 网站=${siteState}`;
          assert.equal(v.action, 'redline', how);
          assert.ok(v.redLine && v.card, how);
          assert.equal(v.note, undefined, `${how}：红线卡上不该有放行备注`);
          n++;
        }
      }
    }
    // 网站被禁止：直接不做，不弹卡
    for (const mode of MODES) assert.equal(judge({ ...c, mode, siteState: 'block' }).action, 'block', `${label} ${mode}`);
  }
  assert.equal(n, 36);
});

test('没有红线：该问的问一次，自动执行的结论写明是哪条规则放行的', () => {
  const target = el(['下一页']);
  for (const mode of ['default', 'acceptEdits']) {
    assert.deepEqual(judge({ tool: click, args: { ref: '#9' }, mode, page: page({ target }) }), { action: 'ask', target, site: 'shop.example.com' }, mode);
  }
  const auto = [
    ['bypassPermissions', false, 'none', 'bypass-mode'],
    ['default', true, 'none', 'conversation-allowed'],
    ['default', false, 'allow', 'site-allowed'],
    ['acceptEdits', true, 'allow', 'conversation-allowed'],
  ];
  for (const [mode, conversationAllowed, siteState, reason] of auto) {
    const v = judge({ tool: click, args: { ref: '#9' }, mode, conversationAllowed, siteState, page: page({ target }) });
    assert.deepEqual(v, { action: 'run', reason, note: NOTE_TEXT[reason], site: 'shop.example.com' }, `${mode} ${conversationAllowed} ${siteState}`);
  }
  assert.deepEqual(NOTE_TEXT, {
    'bypass-mode': '自动放行已开启',
    'accept-edits': '已自动接受编辑',
    'conversation-allowed': '本对话已允许',
    'site-allowed': '已按网站规则自动允许',
    'read-only': '',
  });
  // 公网地址的联网读取同理（它没有页面事实可看）
  const fetch = byName('fetch_url');
  assert.deepEqual(judge({ tool: fetch, args: { url: 'https://example.com/' } }), { action: 'ask', target: undefined, site: 'example.com' });
  assert.equal(judge({ tool: fetch, args: { url: 'https://example.com/' }, mode: 'acceptEdits' }).action, 'ask');
  assert.equal(judge({ tool: fetch, args: { url: 'https://example.com/' }, conversationAllowed: true }).reason, 'conversation-allowed');
});

test('只读工具：直接执行、不带备注；页面敏感、地址是内网、档位是每步审批都不影响', () => {
  for (const name of ['get_current_page', 'get_selection', 'read_tab', 'snapshot_interactive', 'wait_for', 'list_tabs']) {
    for (const mode of MODES) {
      const v = judge({ tool: byName(name), args: { tab_id: 3 }, mode, page: page({ url: LOOPBACK, signals: { ...NONE, password: true } }) });
      // 结论带 site（这次操作落在的网站）；list_tabs 不按网站算，没有这个字段
      assert.deepEqual(v, name === 'list_tabs' ? { action: 'run', reason: 'read-only', note: '' } : { action: 'run', reason: 'read-only', note: '', site: '127.0.0.1' }, `${name} ${mode}`);
    }
  }
});

test('自动接受编辑：写文件、改文件直接执行，别的有副作用的操作照常问', () => {
  for (const tool of fsTools().filter((t) => classify(t.name).fileEdit)) {
    const v = judge({ tool, args: { path: FILE_ARGS.path }, mode: 'acceptEdits' });
    assert.deepEqual(v, { action: 'run', reason: 'accept-edits', note: '已自动接受编辑' }, tool.name);
    assert.equal(judge({ tool, args: { path: FILE_ARGS.path } }).action, 'ask', `${tool.name} 每步审批`);
    assert.equal(judge({ tool, args: { path: FILE_ARGS.path }, mode: 'bypassPermissions' }).reason, 'bypass-mode');
    assert.equal(judge({ tool, args: { path: FILE_ARGS.path }, mode: 'acceptEdits', rulesOk: false }).action, 'ask', '网站规则读不出来时也问');
  }
  const others = [
    [byName('download_file'), WRITE_ARGS],
    [click, { ref: '#1' }],
    [byName('extract_click_collect'), { recipe: RECIPE }],
    [byName('fetch_url'), { url: 'https://example.com/' }],
    [byName('open_tab'), { url: 'https://example.com/' }],
  ];
  for (const [tool, args] of others) assert.equal(judge({ tool, args, mode: 'acceptEdits' }).action, 'ask', tool.name);
});

test('网站被禁止：什么档位都不执行；不按网站算的工具不受影响', () => {
  assert.equal(BLOCK_NOTE, '已按网站规则跳过');
  assert.equal(BLOCK_MESSAGE, '用户禁止在这个网站使用 Vela，请换用其他方式或直接告诉用户。');
  for (const mode of MODES) {
    const v = judge({ tool: click, args: { ref: '#1' }, mode, siteState: 'block', page: page({ target: el(['立即支付']) }) });
    assert.deepEqual(v, { action: 'block', reason: 'site-blocked', note: BLOCK_NOTE, message: BLOCK_MESSAGE, site: 'shop.example.com' }, mode);
  }
  // 按参数里的地址算的工具：地址那个网站被禁止
  assert.equal(judge({ tool: byName('open_tab'), args: { url: 'https://blocked.example/x' }, mode: 'bypassPermissions', siteState: 'block' }).action, 'block');
  // 只读工具在禁止的网站上也不执行
  const v = judge({ tool: byName('read_tab'), args: { tab_id: 3 }, siteState: 'block', page: page({ url: 'https://blocked.example/x' }) });
  assert.deepEqual(v, { action: 'block', reason: 'site-blocked', note: BLOCK_NOTE, message: BLOCK_MESSAGE, site: 'blocked.example' });
  // 写文件、下载不按网站算：传进来网站规则也不算
  for (const [tool, args] of [[byName('download_file'), WRITE_ARGS], [fsTools().find((t) => t.name === 'write_file'), FILE_ARGS]]) {
    assert.equal(judge({ tool, args, siteState: 'block' }).action, 'ask', tool.name);
    assert.equal(judge({ tool, args, siteState: 'allow', mode: 'bypassPermissions' }).reason, 'bypass-mode', tool.name);
  }
});

test('四种结论都带 site（这次操作落在的网站）：界面据此画「撤销 / 解除禁止」；不按网站算的工具没有这个字段', () => {
  // run（自动放行）
  assert.deepEqual(judge({ tool: click, args: { ref: '#1' }, mode: 'bypassPermissions', page: page({ target: el(['下一页']) }) }), {
    action: 'run', reason: 'bypass-mode', note: '自动放行已开启', site: 'shop.example.com',
  });
  // block
  assert.deepEqual(judge({ tool: click, args: { ref: '#1' }, siteState: 'block', page: page() }), {
    action: 'block', reason: 'site-blocked', note: BLOCK_NOTE, message: BLOCK_MESSAGE, site: 'shop.example.com',
  });
  // redline
  const red = judge({ tool: click, args: { ref: '#1' }, page: page({ target: el(['立即支付']) }) });
  assert.equal(red.action, 'redline');
  assert.equal(red.site, 'shop.example.com');
  // ask
  assert.deepEqual(judge({ tool: click, args: { ref: '#1' }, page: page({ target: el(['下一页']) }) }), {
    action: 'ask', target: el(['下一页']), site: 'shop.example.com',
  });
  // 网站名是归一后的：大写、www.、端口都不带
  assert.equal(judge({ tool: byName('fetch_url'), args: { url: 'https://WWW.Example.com:8443/a' } }).site, 'example.com');
  // 不按网站算的工具（下载、写文件）与网址认不出网站的：没有 site 字段
  for (const [tool, args] of [[byName('download_file'), WRITE_ARGS], [fsTools().find((t) => t.name === 'write_file'), FILE_ARGS]]) {
    const v = judge({ tool, args, mode: 'bypassPermissions' });
    assert.equal(v.action, 'run', tool.name);
    assert.equal('site' in v, false, `${tool.name} 不带 site`);
  }
  assert.equal('site' in judge({ tool: byName('fetch_url'), args: { url: 'chrome://version' }, mode: 'bypassPermissions' }), false, '非网页地址不带 site');
});

test('页面信号拿不到或不全：红线照判，本来会自动执行的改成问一次', () => {
  const BYPASS = 'bypassPermissions';
  const lost = (url, extra = {}) => ({ ok: false, url, signals: null, target: undefined, ...extra }); // 注入超时、不可注入的页面
  // 网址干净、信号没拿到：不自动执行（网址干净不等于页面上没有密码框）
  for (const [mode, conversationAllowed, siteState] of [[BYPASS, false, 'none'], ['default', true, 'none'], ['default', false, 'allow']]) {
    const v = judge({ tool: click, args: { ref: '#1' }, mode, conversationAllowed, siteState, page: lost(SHOP, { target: el(['下一页']) }) });
    assert.equal(v.action, 'ask', `${mode} ${conversationAllowed} ${siteState}`);
    assert.deepEqual(v.target, el(['下一页']), '读到的目标照样交给审批卡');
  }
  // 网址上有关键词：只按网址也判红线
  assert.equal(judge({ tool: click, args: { ref: '#1' }, mode: BYPASS, page: lost(CHECKOUT) }).redLine.kind, 1);
  assert.equal(judge({ tool: click, args: { ref: '#1' }, mode: BYPASS, page: lost(SHOP, { target: el(['立即支付']) }) }).redLine.kind, 2);
  // 信号不全（有框架读不了）：同样处理
  assert.equal(judge({ tool: click, args: { ref: '#1' }, mode: BYPASS, page: page({ partial: true, target: el(['下一页']) }) }).action, 'ask');
  assert.equal(judge({ tool: click, args: { ref: '#1' }, mode: BYPASS, page: page({ partial: true, url: CHECKOUT }) }).redLine.kind, 1);
  assert.equal(judge({ tool: click, args: { ref: '#1' }, mode: BYPASS, page: page({ partial: true, signals: { ...NONE, cardNumber: true } }) }).redLine.kind, 1);
  // 页面读得到、只是目标没读到（序号过期）：不降级
  assert.equal(judge({ tool: click, args: { ref: '#1' }, mode: BYPASS, page: page({ target: { kind: 'element', ok: false } }) }).action, 'run');
  // 被禁止的网站照样不执行
  assert.equal(judge({ tool: click, args: { ref: '#1' }, mode: BYPASS, siteState: 'block', page: lost(SHOP) }).action, 'block');
  // 配方采集同理
  assert.equal(judge({ tool: byName('extract_click_collect'), args: { recipe: RECIPE }, mode: BYPASS, page: lost(SHOP) }).action, 'ask');
  // 不看页面信号的工具不降级
  assert.equal(judge({ tool: byName('fetch_url'), args: { url: 'https://example.com/' }, mode: BYPASS, page: lost('') }).action, 'run');
  assert.equal(judge({ tool: byName('get_current_page'), mode: BYPASS, page: lost(SHOP) }).action, 'run');
});

test('网站规则读不出来：有副作用的操作问一次，只读照常执行，红线照判，这一轮不失败', () => {
  const target = el(['下一页']);
  for (const mode of MODES) {
    const v = judge({ tool: click, args: { ref: '#1' }, mode, conversationAllowed: true, siteState: 'allow', rulesOk: false, page: page({ target }) });
    assert.equal(v.action, 'ask', mode);
  }
  assert.equal(judge({ tool: byName('fetch_url'), args: { url: 'https://example.com/' }, mode: 'bypassPermissions', rulesOk: false }).action, 'ask');
  assert.equal(judge({ tool: byName('get_current_page'), mode: 'default', rulesOk: false }).action, 'run');
  assert.equal(judge({ tool: click, args: { ref: '#1' }, mode: 'bypassPermissions', rulesOk: false, page: page({ target: el(['立即支付']) }) }).action, 'redline');
  // 「禁止」的规则读不出来：也按问一次，不擅自执行
  assert.equal(judge({ tool: click, args: { ref: '#1' }, siteState: 'block', rulesOk: false, page: page({ target }) }).action, 'ask');
});

test('认不出的工具与残缺的输入：按最保守的算，不抛错', () => {
  for (const tool of ['nope', { name: 'nope' }, { name: '' }, null, undefined, 42]) {
    assert.deepEqual(judge({ tool }), { action: 'ask', target: undefined });
    // 不按网站算：网站规则用不上；「自动接受编辑」只放行写文件，也放行不了
    assert.equal(judge({ tool, mode: 'acceptEdits', siteState: 'allow' }).action, 'ask');
  }
  assert.equal(judge({ tool: 'nope', conversationAllowed: true }).reason, 'conversation-allowed', '勾过「本对话不再询问」的有副作用的工具都放行');
  assert.equal(judge({ tool: 'nope', mode: 'bypassPermissions' }).reason, 'bypass-mode', '自动放行管所有有副作用的工具，认不出的也一样');
  assert.doesNotThrow(() => judge());
  assert.equal(judge().action, 'ask');
  assert.equal(judge(null).action, 'ask');
  assert.equal(judge({ tool: click, args: null, page: null }).action, 'ask');
  assert.equal(judge({ tool: click, page: { ok: true, url: null, signals: 'x', target: 'not-an-object' } }).action, 'ask');
  assert.equal(judge({ tool: byName('fetch_url'), args: { url: null }, mode: 'bypassPermissions' }).action, 'run');
  assert.equal(judge({ tool: click, args: { recipe: 'x' }, mode: 'bypassPermissions' }).action, 'ask');
});

// ---------- createPermGate ----------

test('createPermGate：事实从哪几处读、读的次序、结论怎么出', async () => {
  const calls = [];
  const hooks = (o = {}) => ({
    getMode: () => { calls.push('mode'); return 'default'; },
    isAllowed: (n) => { calls.push(`allowed:${n}`); return false; },
    getSiteState: async (u) => { calls.push(`site:${u}`); return 'none'; },
    ...o,
  });
  const target = el(['下一页']);
  const args = { ref: '#2' };
  const tool = { name: 'click_element', facts: async (a) => { calls.push(`facts:${a.ref}`); return page({ target }); } };
  const v = await createPermGate(hooks())({ tool, args });
  assert.deepEqual(v, { action: 'ask', target, site: 'shop.example.com' });
  assert.deepEqual(calls, ['facts:#2', `site:${SHOP}`, 'allowed:click_element', 'mode']);
  // 档位、本对话不再询问、网站规则各自起作用
  assert.deepEqual(await createPermGate(hooks({ getMode: () => 'bypassPermissions' }))({ tool, args }), { action: 'run', reason: 'bypass-mode', note: '自动放行已开启', site: 'shop.example.com' });
  assert.deepEqual(await createPermGate(hooks({ isAllowed: () => true }))({ tool, args }), { action: 'run', reason: 'conversation-allowed', note: '本对话已允许', site: 'shop.example.com' });
  assert.deepEqual(await createPermGate(hooks({ getSiteState: async () => 'allow' }))({ tool, args }), { action: 'run', reason: 'site-allowed', note: '已按网站规则自动允许', site: 'shop.example.com' });
  // 红线压过上面三样
  const risky = { ...tool, facts: async () => page({ target: el(['立即支付']) }) };
  const red = await createPermGate(hooks({ getMode: () => 'bypassPermissions', isAllowed: () => true, getSiteState: async () => 'allow' }))({ tool: risky, args });
  assert.equal(red.action, 'redline');
  assert.equal(red.card.title, '点击「立即支付」');
});

test('createPermGate：不按网页算的工具不查网站规则；联网读取按参数里的地址查', async () => {
  const seen = [];
  const hooks = {
    getMode: () => 'default',
    isAllowed: () => false,
    getSiteState: async (u) => { seen.push(u); return 'none'; },
  };
  const gate = createPermGate(hooks);
  await gate({ tool: byName('fetch_url'), args: { url: 'https://example.com/page', max_chars: 5 } });
  assert.deepEqual(seen, ['https://example.com/page'], '传给网站规则的是带协议头的完整地址');
  assert.equal(seen.length && (await gate({ tool: byName('open_tab'), args: { url: 'https://example.org/' } }), seen[1]), 'https://example.org/');
  seen.length = 0;
  for (const [tool, toolArgs] of [[byName('download_file'), WRITE_ARGS], [fsTools().find((t) => t.name === 'write_file'), FILE_ARGS], [fsTools().find((t) => t.name === 'list_files'), {}]]) {
    await gate({ tool, args: toolArgs });
  }
  assert.deepEqual(seen, []);
});

test('createPermGate：读事实的几处出错都不抛，按最保守的收口', async () => {
  const target = el(['下一页']);
  const BYPASS = () => 'bypassPermissions';
  // 页面事实读不出来：只按网址判，不自动执行
  assert.deepEqual(await createPermGate({ getMode: BYPASS, isAllowed: () => true, getSiteState: async () => 'none' })({ tool: { name: 'click_element', facts: async () => { throw new Error('注入超时'); } }, args: {} }), { action: 'ask', target: undefined });
  const lost = { name: 'click_element', facts: async () => ({ ok: false, url: CHECKOUT, signals: null, target: undefined }) };
  assert.equal((await createPermGate({ getMode: BYPASS, isAllowed: () => false, getSiteState: async () => 'none' })({ tool: lost, args: {} })).redLine.kind, 1);
  // 网站规则读不出来：有副作用的问，只读的执行
  const unreadable = { getMode: BYPASS, isAllowed: () => true, getSiteState: async () => { throw new Error('chrome.storage.local 不可用'); } };
  assert.equal((await createPermGate(unreadable)({ tool: { ...click, facts: async () => page({ target }) }, args: {} })).action, 'ask');
  assert.equal((await createPermGate(unreadable)({ tool: byName('get_current_page'), facts: async () => page({ target }) })).action, 'run');
  assert.equal((await createPermGate(unreadable)({ tool: byName('fetch_url'), args: { url: LOOPBACK } })).action, 'redline');
  // 四处全出错：仍然给得出结论
  const broken = { getMode: () => { throw new Error('x'); }, isAllowed: () => { throw new Error('x'); }, getSiteState: async () => { throw new Error('x'); } };
  assert.deepEqual(await createPermGate(broken)({ tool: { ...click, facts: async () => { throw new Error('x'); } }, args: {} }), { action: 'ask', target: undefined });
  // 闸门自己出了岔子（判定代码抛错）：不返回「没有结论」（那样只读工具会直接执行），按「问」收口
  const bomb = { name: 'click_element', facts: async () => ({ get target() { throw new Error('boom'); } }) };
  const hooks = { getMode: BYPASS, isAllowed: () => true, getSiteState: async () => 'allow' };
  assert.deepEqual(await createPermGate(hooks)({ tool: bomb, args: {} }), GATE_FAILED);
  // 只读工具的闸门出错也一样问（不因为只读就放行）
  assert.deepEqual(await createPermGate(hooks)({ tool: { ...byName('get_current_page'), facts: async () => ({ get url() { throw new Error('boom'); } }) }, args: {} }), GATE_FAILED);
  // 闸门出错不碰「最近使用」
  let touched = 0;
  assert.deepEqual(await createPermGate({ ...hooks, touchSiteRule: async () => { touched++; } })({ tool: bomb, args: {} }), GATE_FAILED);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(touched, 0);
  assert.deepEqual(GATE_FAILED, { action: 'ask', reason: 'gate-failed' });
  assert.equal(await createPermGate()({ tool: { name: 'nope' }, args: {} }) && true, true, '一个钩子都没给也不抛');
});

test('createPermGate：「最近使用」只在网站规则自动放行时记一次，写失败不影响执行', async () => {
  const target = el(['下一页']);
  const tool = { ...click, facts: async () => page({ target }) };
  const touched = [];
  const touch = (u) => { touched.push(u); return Promise.reject(new Error('存储写失败')); };
  const run = await createPermGate({ getMode: () => 'default', isAllowed: () => false, getSiteState: async () => 'allow', touchSiteRule: touch })({ tool, args: {} });
  assert.equal(run.reason, 'site-allowed');
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(touched, [SHOP]);
  for (const [hooks, tool2] of [
    [{ getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: async () => 'none' }, tool],
    [{ getMode: () => 'default', isAllowed: () => true, getSiteState: async () => 'none' }, tool],
    [{ getMode: () => 'default', isAllowed: () => false, getSiteState: async () => 'none' }, tool],
    [{ getMode: () => 'default', isAllowed: () => false, getSiteState: async () => 'allow' }, { ...tool, facts: async () => page({ target: el(['立即支付']) }) }],
    [{ getMode: () => 'default', isAllowed: () => false, getSiteState: async () => 'block' }, tool],
  ]) {
    await createPermGate({ ...hooks, touchSiteRule: touch })({ tool: tool2, args: {} });
  }
  assert.equal(touched.length, 1, '别的放行规则、要问的、红线、被禁止的都不记');
  // touchSiteRule 同步抛错也不影响这次执行
  const v = await createPermGate({ getMode: () => 'default', isAllowed: () => false, getSiteState: async () => 'allow', touchSiteRule: () => { throw new Error('boom'); } })({ tool, args: {} });
  assert.equal(v.reason, 'site-allowed');
});

test('createPermGate 接真实的网站规则：存储里预置的规则生效，存储没了按读不出来收口', async () => {
  const tool = { ...click, facts: async () => page({ target: el(['下一页']) }) };
  const had = globalThis.chrome;
  const store = (rules) => ({ local: { get: async (k) => ({ [k]: { v: 1, rules } }), set: async () => {}, remove: async () => {} } });
  const hooks = { getMode: () => 'bypassPermissions', isAllowed: () => false, getSiteState: siteRules.getSiteState };
  try {
    globalThis.chrome = { storage: store({ 'shop.example.com': { mode: 'block', updatedAt: 1 } }) };
    const v = await createPermGate(hooks)({ tool, args: { ref: '#1' } });
    assert.deepEqual(v, { action: 'block', reason: 'site-blocked', note: BLOCK_NOTE, message: BLOCK_MESSAGE, site: 'shop.example.com' });
    globalThis.chrome = { storage: store({ 'shop.example.com': { mode: 'allow', updatedAt: 1 } }) };
    // 自动放行排在网站规则前面：换回每步审批才看得出是网站规则放行的
    assert.equal((await createPermGate({ ...hooks, getMode: () => 'default' })({ tool, args: { ref: '#1' } })).reason, 'site-allowed');
  } finally {
    if (had === undefined) delete globalThis.chrome;
    else globalThis.chrome = had;
  }
  const gone = await createPermGate({ ...hooks, isAllowed: () => true })({ tool, args: { ref: '#1' } });
  assert.deepEqual(gone, { action: 'ask', target: el(['下一页']), site: 'shop.example.com' });
});

test('createPermGate 的 userSite：用户亲手发起的这一轮，只读工具可以读被禁止的那个网页本身；有副作用的照旧拦', async () => {
  const readTool = { ...byName('get_current_page'), facts: async () => page({ target: el(['下一页']) }) };
  const clickTool2 = { ...click, facts: async () => page({ target: el(['下一页']) }) };
  const hooks = (userSite) => ({
    getMode: () => 'default',
    isAllowed: () => false,
    getSiteState: async () => 'block',
    ...(userSite ? { userSite } : {}),
  });
  // 被禁止的网站上：只读工具读这个网页本身 → 直接执行（只读不带备注）
  const v = await createPermGate(hooks('shop.example.com'))({ tool: readTool, args: {} });
  assert.deepEqual(v, { action: 'run', reason: 'read-only', note: '', site: 'shop.example.com' });
  // 同一轮里，有副作用的操作照常拦（豁免只给「读」）
  const w = await createPermGate(hooks('shop.example.com'))({ tool: clickTool2, args: { ref: '#1' } });
  assert.deepEqual(w, { action: 'block', reason: 'site-blocked', note: BLOCK_NOTE, message: BLOCK_MESSAGE, site: 'shop.example.com' });
  // 联网读取是有副作用的：地址就算落在同一个网站也拦
  const f = await createPermGate(hooks('example.com'))({ tool: byName('fetch_url'), args: { url: 'https://example.com/page' } });
  assert.deepEqual(f, { action: 'block', reason: 'site-blocked', note: BLOCK_NOTE, message: BLOCK_MESSAGE, site: 'example.com' });
  // 别的禁止网站不放行（只豁免用户所在的那个网站）
  const x = await createPermGate(hooks('other.example'))({ tool: readTool, args: {} });
  assert.equal(x.action, 'block');
  // 豁免只对「禁止」这条规则：网站是「总是允许」时照常按网站规则放行（备注不变）
  const y = await createPermGate({ getMode: () => 'default', isAllowed: () => false, getSiteState: async () => 'allow', userSite: 'shop.example.com' })({ tool: clickTool2, args: { ref: '#1' } });
  assert.deepEqual(y, { action: 'run', reason: 'site-allowed', note: '已按网站规则自动允许', site: 'shop.example.com' });
  // 传进来的是完整网址也行（接线层归一一次，防手滑）
  const u = await createPermGate({ getMode: () => 'default', isAllowed: () => false, getSiteState: async () => 'block', userSite: 'https://shop.example.com/goods' })({ tool: readTool, args: {} });
  assert.equal(u.action, 'run');
  // 没带 userSite（普通轮次）：行为不变
  const n = await createPermGate(hooks())({ tool: readTool, args: {} });
  assert.equal(n.action, 'block');
});

// ---------- 工具循环 + 闸门 ----------

// 脚本化模型：按调用次序给出应答（最后一条一直沿用）
function scripted(steps) {
  let i = 0;
  const seen = [];
  const fn = async ({ messages }) => {
    seen.push(structuredClone(messages));
    return steps[Math.min(i++, steps.length - 1)];
  };
  fn.seen = seen;
  return fn;
}
const call = (id, name, args = { msg: 'x' }) => ({ id, name, arguments: args });

// 跑一轮，记下工具执行、事件和回填给模型的结果
async function loop({ tools, steps, gate, approve, signal }) {
  const events = [];
  const r = await runToolLoop({ messages: [{ role: 'user', content: 'q' }], tools, callModel: scripted(steps), approve, gate, signal, onEvent: (e) => events.push(e) });
  const results = r.messages.filter((m) => m.role === 'tool').map((m) => ({ content: m.content, isError: !!m.isError }));
  const updates = events.filter((e) => e.kind === 'tool_call_update').map((e) => [e.id, e.note, e.status]);
  return { ...r, events, results, updates };
}
function toolFactory() {
  const runs = [];
  const mk = (name, extra = {}) => ({
    name, description: '', parameters: { type: 'object', properties: { msg: { type: 'string' } }, required: ['msg'] },
    summarize: (a) => a.msg || '',
    run: async (a, ctx) => { runs.push({ name, a, ctx }); return `${name}-ran`; },
    ...extra,
  });
  return { runs, mk };
}
const DONE = (toolCalls) => [{ toolCalls }, { text: 'done' }];
const DENIED = '用户拒绝了这个操作。请不要重试同一操作，改用其他方式或直接回答。';

test('工具循环 + 闸门：run 直接执行，不问审批，放行备注先进步骤行', async () => {
  const { runs, mk } = toolFactory();
  const approved = [];
  const r = await loop({
    tools: [mk('t', { needsApproval: true })], steps: DONE([call('c1', 't')]),
    gate: async () => ({ action: 'run', note: '自动放行已开启' }),
    approve: async (req) => { approved.push(req.tool.name); return false; },
  });
  assert.equal(runs.length, 1, '审批被拒也不影响：闸门放行后根本不问');
  assert.deepEqual(approved, []);
  assert.deepEqual(r.results, [{ content: 't-ran', isError: false }]);
  assert.deepEqual(r.updates, [['c1', '自动放行已开启', undefined], ['c1', undefined, 'completed']]);
  // 不带备注的放行不多发事件
  const quiet = await loop({ tools: [mk('t')], steps: DONE([call('c1', 't')]), gate: async () => ({ action: 'run' }), approve: async () => false });
  assert.deepEqual(quiet.updates, [['c1', undefined, 'completed']]);
});

test('工具循环 + 闸门：ask 弹普通审批卡，没标 needsApproval 的工具也问', async () => {
  const { runs, mk } = toolFactory();
  const got = [];
  const target = { tag: 'a', cues: ['下一页'] };
  const args = { msg: 'x' };
  const r = await loop({
    tools: [mk('t')], steps: DONE([call('c1', 't')]),
    gate: async (req) => { got.push(req); return { action: 'ask', target }; },
    approve: async (req) => { got.push(req); return true; },
  });
  assert.equal(runs.length, 1);
  assert.equal(r.stopReason, 'end');
  // 闸门收到 { tool, args, title }
  assert.equal(got[0].tool.name, 't');
  assert.deepEqual(got[0].args, args, '校验过的参数（工具循环给的是一份拷贝）');
  assert.equal(got[0].title, 't: x');
  // 审批收到闸门的结论（点击目标带给审批卡复用）
  assert.equal(got[1].decision.target, target);
  assert.deepEqual(Object.keys(got[1]).sort(), ['args', 'decision', 'title', 'tool']);
  // 工具收到参数、停止信号，和闸门的结论（批量点击采集执行中途的复查要从里面拿基线）
  assert.deepEqual(Object.keys(runs[0].ctx).sort(), ['decision', 'maxSteps', 'signal', 'step'], 'step/maxSteps 是 r37 截图预算要用的只读位置参数');
  assert.equal(runs[0].ctx.decision, got[1].decision, '交给工具的就是交给审批的那一份结论');
  // 完全没接闸门（没传 gate）：工具只收到参数和停止信号，与接线以前一样
  const bare = toolFactory();
  await loop({ tools: [bare.mk('t')], steps: DONE([call('c1', 't')]), approve: async () => true });
  assert.deepEqual(Object.keys(bare.runs[0].ctx).sort(), ['maxSteps', 'signal', 'step']);
  // 审批拒绝：不执行
  const no = await loop({ tools: [mk('t')], steps: DONE([call('c1', 't')]), gate: async () => ({ action: 'ask' }), approve: async () => false });
  assert.equal(no.updates[0][2], 'failed');
  assert.deepEqual(no.results, [{ content: DENIED, isError: true }]);
});

test('工具循环 + 闸门：redline 把结论交给审批（界面据此弹红线卡），拒绝就不执行', async () => {
  const decision = {
    action: 'redline', reason: 'redline', redLine: { kind: 2, reason: '原因' },
    card: { title: '点击「立即支付」', site: '网站 shop.example.com', reason: '原因' }, target: { tag: 'button', cues: ['立即支付'] },
  };
  const yes = toolFactory();
  const seen = [];
  const ok = await loop({
    tools: [yes.mk('t', { needsApproval: true })], steps: DONE([call('c1', 't')]),
    gate: async () => decision,
    approve: async (req) => { seen.push(req.decision); return true; },
  });
  assert.equal(seen[0], decision, '结论原样交给审批');
  assert.equal(yes.runs.length, 1, '「允许一次」后执行');
  assert.deepEqual(ok.updates, [['c1', undefined, 'completed']], '红线卡上没有放行备注');
  const no = toolFactory();
  const denied = await loop({
    tools: [no.mk('t', { needsApproval: true })], steps: DONE([call('c1', 't')]),
    gate: async () => decision,
    approve: async () => false,
  });
  assert.equal(no.runs.length, 0, '「拒绝」后不执行');
  assert.deepEqual(denied.results, [{ content: DENIED, isError: true }]);
  // 没标 needsApproval 的工具判出红线也要问；审批回调出错按拒绝算
  const odd = toolFactory();
  const threw = await loop({ tools: [odd.mk('t')], steps: DONE([call('c1', 't')]), gate: async () => decision, approve: async () => { throw new Error('界面出错'); } });
  assert.equal(odd.runs.length, 0);
  assert.deepEqual(threw.results, [{ content: DENIED, isError: true }]);
});

test('工具循环 + 闸门：block 不执行，结果用闸门带的话，步骤行有备注，循环接着走', async () => {
  const { runs, mk } = toolFactory();
  const approved = [];
  const MESSAGE = '用户禁止在这个网站使用 Vela，请换用其他方式或直接告诉用户。';
  const r = await loop({
    tools: [mk('t', { needsApproval: true }), mk('u')],
    steps: DONE([call('b1', 't'), call('c1', 'u', { msg: 'y' })]),
    gate: async ({ tool }) => (tool.name === 't' ? { action: 'block', note: '已按网站规则跳过', message: MESSAGE } : { action: 'run' }),
    approve: async (req) => { approved.push(req.tool.name); return true; },
  });
  assert.deepEqual(runs.map((x) => x.name), ['u'], '被禁止的不执行，同一个应答里的下一个照常');
  assert.deepEqual(approved, [], '被禁止的不弹卡');
  assert.deepEqual(r.results, [{ content: MESSAGE, isError: true }, { content: 'u-ran', isError: false }]);
  assert.deepEqual(r.updates, [['b1', '已按网站规则跳过', undefined], ['b1', undefined, 'failed'], ['c1', undefined, 'completed']]);
  // 没带话时的默认结果
  const bare = await loop({ tools: [mk('t')], steps: DONE([call('c1', 't')]), gate: async () => ({ action: 'block' }), approve: async () => true });
  assert.deepEqual(bare.results, [{ content: '用户不允许执行这个操作。', isError: true }]);
});

test('工具循环 + 闸门：闸门出错或给出不认识的结论，按「问」收口——每个工具都问，只读工具也问', async () => {
  const gates = [
    async () => { throw new Error('boom'); },
    async () => null,
    async () => undefined,
    async () => ({}),
    async () => ({ action: 'yolo' }),
    async () => 'run',
    async () => 42,
    async () => ({ action: 'RUN', note: 'x' }),
    async () => ({ action: 'redline' }), // 红线结论没有卡：不认识
  ];
  const { runs, mk } = toolFactory();
  // t 每步审批都问；u 没标 needsApproval——接线以前不问，闸门出错时要问
  const tools = [mk('t', { needsApproval: true }), mk('u')];
  const steps = DONE([call('c1', 't'), call('c2', 'u', { msg: 'y' })]);
  // 对照：完全没接闸门（没传 gate）才是原来的 needsApproval 行为
  const baseline = await loop({ tools, steps, approve: async () => false });
  assert.deepEqual(baseline.results.map((x) => [x.content, x.isError]), [[DENIED, true], ['u-ran', false]]);
  runs.length = 0;
  for (const [i, gate] of gates.entries()) {
    const seen = [];
    const r = await loop({ tools, steps, gate, approve: async (req) => { seen.push([req.tool.name, req.decision]); return false; } });
    assert.deepEqual(r.results.map((x) => [x.content, x.isError]), [[DENIED, true], [DENIED, true]], `闸门 ${i}：两个都问了`);
    assert.deepEqual(seen.map((s) => s[0]), ['t', 'u'], `闸门 ${i}`);
    // 交给审批的 decision 写明是闸门出错：界面据此在卡上加一行说明
    for (const [, d] of seen) assert.deepEqual(d, { action: 'ask', reason: 'gate-failed' }, `闸门 ${i}`);
    assert.deepEqual(r.updates.map((u) => u[2]), ['failed', 'failed'], `闸门 ${i}：普通审批卡没有放行备注`);
  }
  assert.equal(runs.length, 0, '拒绝了就都不执行');
  // 允许了照常执行，工具拿到的 decision 就是那一份
  for (const [i, gate] of gates.entries()) {
    const seen = [];
    const r = await loop({ tools, steps, gate, approve: async (req) => { seen.push(req.decision); return true; } });
    assert.deepEqual(r.results, [{ content: 't-ran', isError: false }, { content: 'u-ran', isError: false }], `闸门 ${i}`);
    assert.deepEqual(r.updates, [['c1', undefined, 'completed'], ['c2', undefined, 'completed']], `闸门 ${i}`);
  }
  assert.deepEqual(runs.map((x) => x.name), Array.from({ length: gates.length * 2 }, (_, k) => (k % 2 ? 'u' : 't')));
});

test('真闸门出错也按「问」收口：自动放行下只读工具照样问，问到用户允许为止', async () => {
  // 闸门里读页面的代码好好的、判定那一步抛错（事实对象带着会抛错的属性）
  const bomb = { name: 'get_current_page', facts: async () => ({ get url() { throw new Error('boom'); } }) };
  const seen = [];
  const ran = [];
  const r = await loop({
    tools: [{ ...bomb, run: async () => { ran.push(1); return 'page-read'; } }],
    steps: DONE([call('c1', 'get_current_page')]),
    gate: createPermGate({ getMode: () => 'bypassPermissions', isAllowed: () => true, getSiteState: async () => 'allow' }),
    approve: async (req) => { seen.push(req.decision); return true; },
  });
  assert.deepEqual(seen, [GATE_FAILED]);
  assert.deepEqual(ran, [1]);
  assert.deepEqual(r.results, [{ content: 'page-read', isError: false }]);
});

test('工具循环 + 闸门：每个工具调用都过闸门（只读也算），排在参数校验之后', async () => {
  const asked = [];
  const { mk } = toolFactory();
  const r = await loop({
    tools: [mk('read', { parameters: { type: 'object', properties: {} }, required: undefined, summarize: () => '' }), mk('echo')],
    steps: DONE([call('r1', 'read', {}), call('x1', 'nope'), call('x2', 'echo', {}), call('e1', 'echo', { msg: 'q' })]),
    gate: async ({ tool, args }) => { asked.push(`${tool.name}:${JSON.stringify(args)}`); return { action: 'run' }; },
    approve: async () => { throw new Error('不该问审批'); },
  });
  // 未知工具、参数错误的调用不问闸门（没有可执行的东西）
  assert.deepEqual(asked, ['read:{}', 'echo:{"msg":"q"}']);
  assert.match(r.results[1].content, /没有名为 nope 的工具/);
  assert.match(r.results[2].content, /缺少必填参数 msg/);
  assert.equal(r.results[3].content, 'echo-ran');
});

test('工具循环 + 闸门：一次调用问一次，各自的参数各自的结论', async () => {
  const { mk } = toolFactory();
  const r = await loop({
    tools: [mk('t'), mk('u')],
    steps: DONE([call('a', 't', { msg: '1' }), call('b', 'u', { msg: '2' }), call('c', 't', { msg: '3' })]),
    gate: async ({ tool, args }) => ({ action: 'run', note: `${tool.name}#${args.msg}` }),
    approve: async () => { throw new Error('不该问审批'); },
  });
  assert.deepEqual(r.updates, [['a', 't#1', undefined], ['a', undefined, 'completed'], ['b', 'u#2', undefined], ['b', undefined, 'completed'], ['c', 't#3', undefined], ['c', undefined, 'completed']]);
});

test('工具循环 + 闸门：网站规则的结论随备注发 rowAction（步骤行「解除禁止 / 撤销」的数据）；结论没带 site 就没有', async () => {
  const { mk } = toolFactory();
  const rowActions = (r) => r.events.filter((e) => e.kind === 'tool_call_update').map((e) => e.rowAction);
  // block + site-blocked：rowAction { kind: 'site-blocked', site }，跟备注搭同一帧
  const blocked = await loop({
    tools: [mk('t')],
    steps: DONE([call('b', 't')]),
    gate: async () => ({ action: 'block', reason: 'site-blocked', note: BLOCK_NOTE, message: BLOCK_MESSAGE, site: 'shop.example.com' }),
  });
  assert.equal(blocked.results[0].isError, true);
  assert.deepEqual(rowActions(blocked), [{ kind: 'site-blocked', site: 'shop.example.com' }, undefined]);
  // run + site-allowed：rowAction { kind: 'site-allowed', site }（结论带 site 能过闸门结论检查，照常直接执行）
  const allowed = await loop({
    tools: [mk('t')],
    steps: DONE([call('a', 't')]),
    gate: async () => ({ action: 'run', reason: 'site-allowed', note: '已按网站规则自动允许', site: 'shop.example.com' }),
  });
  assert.deepEqual(allowed.updates, [['a', '已按网站规则自动允许', undefined], ['a', undefined, 'completed']]);
  assert.deepEqual(rowActions(allowed), [{ kind: 'site-allowed', site: 'shop.example.com' }, undefined]);
  // 结论没带 site：没有 rowAction。自动放行的 run 有备注帧 + 完成帧；ask 只有完成帧（没有备注帧）
  {
    const r = await loop({ tools: [mk('t')], steps: DONE([call('p', 't')]), gate: async () => ({ action: 'run', reason: 'bypass-mode', note: '自动放行已开启' }), approve: async () => true });
    assert.deepEqual(rowActions(r), [undefined, undefined]);
  }
  {
    const r = await loop({ tools: [mk('t')], steps: DONE([call('p', 't')]), gate: async () => ({ action: 'ask' }), approve: async () => true });
    assert.deepEqual(rowActions(r), [undefined]);
  }
});

// ---------- list_tabs：禁止网站上的标签页不列 ----------

test('list_tabs：禁止网站上的标签页连列表都不进，末尾注明几条；规则读不出来就不筛；100 条上限筛完才数', async () => {
  const tabs = [
    { id: 1, title: '商店', url: 'https://shop.example.com/goods', active: true },
    { id: 2, title: '文档', url: 'https://docs.example.com/x' },
    { id: 3, title: '商店2', url: 'https://shop.example.com/y' },
    { id: 4, title: '商店带端口', url: 'https://shop.example.com:8443/z' },
    { id: 5, title: '子域名不算同一个', url: 'https://shop.example.net/a' },
    { id: 6, title: '非网页', url: 'chrome://version' },
    { id: 7, title: null, url: null },
  ];
  const store = (rules, failGet = false) => ({
    storage: {
      local: {
        get: async () => { if (failGet) throw new Error('存储坏了'); return { siteRules: { v: 1, rules } }; },
        set: async () => {},
        remove: async () => {},
      },
    },
    tabs: { query: async () => tabs },
  });
  const had = globalThis.chrome;
  try {
    // 1. 禁止的网站按 siteKey 归一筛掉（带端口的算同一个），非网页标签不计入「另有 N 个」
    globalThis.chrome = store({ 'shop.example.com': { mode: 'block', updatedAt: 1 } });
    const out = String(await byName('list_tabs').run({}));
    assert.ok(out.includes('tab_id=2'), '没被禁止的照常列');
    assert.ok(out.includes('tab_id=5'), '子域名不是同一个网站');
    assert.ok(!out.includes('tab_id=1') && !out.includes('tab_id=3') && !out.includes('tab_id=4'), '禁止网站的不列');
    assert.ok(out.includes('（另有 3 个标签页在禁止的网站上，没有列出）'), '末尾注明');
    assert.ok(!out.includes('tab_id=6') && !out.includes('tab_id=7'), '非网页标签照旧不列，也不算进没列出的');
    // 2. 规则读不出来：不筛，照常列全，没有末尾注明
    globalThis.chrome = store({}, true);
    const out2 = String(await byName('list_tabs').run({}));
    assert.ok(out2.includes('tab_id=1') && out2.includes('tab_id=3'));
    assert.ok(!out2.includes('没有列出'), '读不出来不筛也不注明');
    // 3. 100 条上限在筛完以后才数：被禁止的不占模型能看到的额度
    const many = [
      ...Array.from({ length: 30 }, (_, i) => ({ id: i + 1, title: `b${i}`, url: 'https://blockme.example/a' })),
      ...Array.from({ length: 120 }, (_, i) => ({ id: 100 + i, title: `k${i}`, url: `https://site${i}.example/x` })),
    ];
    globalThis.chrome = { ...store({ 'blockme.example': { mode: 'block', updatedAt: 1 } }), tabs: { query: async () => many } };
    const out3 = String(await byName('list_tabs').run({}));
    assert.equal(out3.split('\n').filter((l) => l.startsWith('- tab_id=')).length, 100, '只列 100 条');
    assert.ok(out3.includes('（另有 30 个标签页在禁止的网站上，没有列出）'), '被禁止的 30 条不占额度，单独注明');
  } finally {
    if (had === undefined) delete globalThis.chrome;
    else globalThis.chrome = had;
  }
});

test('工具循环 + 闸门：等闸门的途中停止本轮 → 取消，工具不执行、不弹卡', async () => {
  const ac = new AbortController();
  const { runs, mk } = toolFactory();
  const approved = [];
  // 等闸门挂住之后再停
  setTimeout(() => ac.abort(), 20);
  const r = await loop({
    tools: [mk('t')], steps: DONE([call('c1', 't'), call('c2', 't', { msg: 'y' })]),
    gate: () => new Promise((res) => ac.signal.addEventListener('abort', () => res({ action: 'run' }), { once: true })),
    approve: async (req) => { approved.push(req.tool.name); return true; },
    signal: ac.signal,
  });
  assert.equal(r.stopReason, 'cancelled');
  assert.equal(runs.length, 0);
  assert.deepEqual(approved, []);
  assert.deepEqual(r.results, [{ content: '用户已停止', isError: false }, { content: '（本轮已停止，这个工具调用没有执行）', isError: false }]);
  assert.equal(r.updates[0][2], 'cancelled');
});

test('自动接受编辑下的写文件、改文件：经闸门直接执行（此前审批闸门拿工具对象和档位名比，永远比不中）', async () => {
  const ran = [];
  const approved = [];
  const tools = fsTools().map((t) => (t.needsApproval ? { ...t, run: async (a) => { ran.push(`${t.name}:${a.path}`); return 'ok'; } } : t));
  const calls = [call('w', 'write_file', { path: 'kb/a.md', content: 'x' }), call('e', 'edit_file', { path: 'kb/b.md', old_string: 'a', new_string: 'b' })];
  const approve = async (req) => { approved.push(req.tool.name); return false; };
  const gate = createPermGate({ getMode: () => 'acceptEdits', isAllowed: () => false, getSiteState: async () => 'none' });
  const auto = await loop({ tools, steps: DONE(calls), gate, approve });
  assert.deepEqual(ran, ['write_file:kb/a.md', 'edit_file:kb/b.md']);
  assert.deepEqual(approved, [], '自动接受编辑下不弹审批卡');
  assert.deepEqual(auto.updates, [['w', '已自动接受编辑', undefined], ['w', undefined, 'completed'], ['e', '已自动接受编辑', undefined], ['e', undefined, 'completed']]);
  // 每步审批：照旧弹卡；不接闸门（老路径）也是弹卡——修复在闸门里
  ran.length = 0;
  for (const g of [createPermGate({ getMode: () => 'default', isAllowed: () => false, getSiteState: async () => 'none' }), undefined]) {
    approved.length = 0;
    const r = await loop({ tools, steps: DONE(calls), gate: g, approve });
    assert.equal(ran.length, 0);
    assert.deepEqual(approved, ['write_file', 'edit_file']);
  }
  // 自动接受编辑不放行别的有副作用的操作
  approved.length = 0;
  const dl = { ...byName('download_file'), run: async () => { ran.push('download'); return 'ok'; } };
  const d = await loop({ tools: [dl], steps: DONE([call('d', 'download_file', WRITE_ARGS)]), gate, approve });
  assert.equal(d.updates[0][1], undefined, '没有放行备注');
  assert.equal(ran.length, 0);
  assert.deepEqual(approved, ['download_file']);
});

test('真闸门 + 工具循环：红线在自动放行、勾过「本对话不再询问」时照样停下来问', async () => {
  // 工具循环按工具名找工具，同名工具只能有一个：三类红线各跑一轮
  const classes = [
    ['第一类', { ...click, facts: async () => page({ signals: { ...NONE, password: true }, target: el(['登录']) }) }, { ref: '#1' }, 1, '登录'],
    ['第二类', { ...click, facts: async () => page({ target: el(['立即支付']) }) }, { ref: '#1' }, 2, '立即支付'],
    ['第三类', byName('fetch_url'), { url: LOOPBACK }, 3, LOOPBACK],
  ];
  const runs = [];
  for (const [label, tool, args, kind, text] of classes) {
    for (const mode of MODES) {
      for (const conversationAllowed of [false, true]) {
        for (const siteState of ['none', 'allow']) {
          const seen = [];
          const r = await loop({
            tools: [{ ...tool, run: async () => { runs.push(tool.name); return 'should-not-run'; } }],
            steps: DONE([call('c', tool.name, args)]),
            gate: createPermGate({ getMode: () => mode, isAllowed: () => conversationAllowed, getSiteState: async () => siteState }),
            approve: async (req) => { seen.push(req.decision); return false; },
          });
          const how = `${label} / ${mode} / 本对话不再询问=${conversationAllowed} / 网站=${siteState}`;
          assert.deepEqual(seen.map((d) => d.action), ['redline'], how);
          assert.equal(seen[0].redLine.kind, kind, how);
          const shown = kind === 3 ? seen[0].card.url : seen[0].card.title;
          assert.ok(shown.includes(text), `${how}：卡上写的是 ${shown}`);
          assert.deepEqual(r.updates, [['c', undefined, 'failed']], `${how}：红线卡被拒绝，没有放行备注`);
          assert.equal(r.results.length, 1, how);
          assert.equal(r.results[0].isError, true, how);
        }
      }
    }
  }
  assert.deepEqual(runs, [], '红线卡被拒绝，一个都没执行');
  // 「允许一次」：照常执行
  for (const [, tool, args] of classes) {
    const r = await loop({
      tools: [{ ...tool, run: async () => { runs.push(tool.name); return 'ok'; } }],
      steps: DONE([call('c', tool.name, args)]),
      gate: createPermGate({ getMode: () => 'default', isAllowed: () => false, getSiteState: async () => 'none' }),
      approve: async () => true,
    });
    assert.equal(r.results[0].isError, false);
  }
  assert.deepEqual(runs, ['click_element', 'click_element', 'fetch_url']);
  // 没有红线的点击：自动放行直接执行并写备注；勾过「本对话不再询问」同理；每步审批弹普通卡
  const plain = { ...click, facts: async () => page({ target: el(['下一页']) }), run: async () => { runs.push('plain'); return 'clicked'; } };
  const cases = [
    ['bypassPermissions', false, { action: 'run', reason: 'bypass-mode', note: '自动放行已开启' }],
    ['default', true, { action: 'run', reason: 'conversation-allowed', note: '本对话已允许' }],
    ['default', false, { action: 'ask', target: el(['下一页']), site: 'shop.example.com' }],
    ['acceptEdits', false, { action: 'ask', target: el(['下一页']), site: 'shop.example.com' }],
  ];
  for (const [mode, conversationAllowed, want] of cases) {
    const seen = [];
    const r = await loop({
      tools: [plain], steps: DONE([call('p', 'click_element', { ref: '#1' })]),
      gate: createPermGate({ getMode: () => mode, isAllowed: () => conversationAllowed, getSiteState: async () => 'none' }),
      approve: async (req) => { seen.push(req.decision); return true; },
    });
    if (want.action === 'run') {
      assert.deepEqual(seen, []);
      assert.deepEqual(r.updates, [['p', want.note, undefined], ['p', undefined, 'completed']]);
    } else {
      assert.deepEqual(seen, [want], `${mode}`);
    }
  }
  assert.deepEqual(runs, ['click_element', 'click_element', 'fetch_url', 'plain', 'plain', 'plain', 'plain']);
});

// ---------- 页面脚本里嵌的 isSensitiveInput ----------

test('pageFacts 里嵌的 isSensitiveInput 与 src/perm/sensitive-input.js 逐字相同，行为也相同', () => {
  const lines = injected.pageFacts.toString().split(/\r?\n/);
  const at = lines.findIndex((l) => /^[ \t]*function isSensitiveInput\(attrs\) \{/.test(l));
  assert.ok(at >= 0, 'pageFacts 里没有 isSensitiveInput');
  const lead = /^[ \t]*/.exec(lines[at])[0];
  const close = lines.findIndex((l, i) => i > at && l === `${lead}}`);
  assert.ok(close > at, 'isSensitiveInput 的函数体没有闭合');
  const embedded = lines.slice(at, close + 1).map((l) => l.trim());
  const file = readFileSync(fileURLToPath(new URL('../src/perm/sensitive-input.js', import.meta.url)), 'utf8').split(/\r?\n/);
  const from = file.findIndex((l) => l.startsWith('export function isSensitiveInput(attrs) {'));
  const to = file.findIndex((l, i) => i > from && l === '}');
  const original = file.slice(from, to + 1).map((l, i) => (i === 0 ? l.replace(/^export /, '') : l));
  assert.deepEqual(embedded, original.map((l) => l.trim()), '两边文字不一样了：规则只留一份，改了 src/perm/sensitive-input.js 就把新源码原样贴进 pageFacts');
  // 原文件除注释外只有这一个函数（嵌进去的才是全部规则）
  assert.ok(file.slice(0, from).every((l) => !l.trim() || l.trim().startsWith('//')), 'sensitive-input.js 在函数前面有别的代码');
  assert.ok(file.slice(to + 1).every((l) => !l.trim()), 'sensitive-input.js 在函数后面还有别的代码');
  assert.equal(lines.filter((l) => /function isSensitiveInput\(/.test(l)).length, 1, 'pageFacts 里只嵌一份');
  // 行为：取出来跑，样例和固定种子的随机输入上结论一致
  const fn = new Function(`return (${lines.slice(at, close + 1).join('\n')})`)();
  const samples = [
    undefined, null, 'x', {}, { type: 'password' }, { type: 'PASSWORD ' }, { autocomplete: 'section-cc shipping cc-number' },
    { name: 'user-password' }, { placeholder: '验证码' }, { label: 'Card Number' }, { value: '4111 1111 1111 1111' },
    { value: '123456', type: 'number', maxlength: 6 }, { value: '12345678', type: 'number', maxlength: 10 }, { value: '123456', type: 'tel' },
    { name: 'username' }, { type: 'text', value: 'hello' }, { id: 'otp_code' }, { ariaLabel: '有效期' }, { pattern: '\\d{6}', inputmode: 'numeric', maxlength: '6', value: '12 34' },
  ];
  for (const s of samples) assert.equal(fn(s), isSensitiveInput(s), JSON.stringify(s));
  let sensitive = 0;
  for (const a of randomInputAttrs(20261217, 4000)) {
    const got = fn(a);
    assert.equal(got, isSensitiveInput(a), JSON.stringify(a));
    if (got) sensitive++;
  }
  assert.ok(sensitive > 200 && sensitive < 3800, `随机输入里敏感的占 ${sensitive}/4000，两边都要有才比得出差别`);
});

test('pageFacts 里的粗筛 mayBeSensitiveInput：isSensitiveInput 判「敏感」的它一定放行；词表加了新词粗筛没跟上就红', () => {
  const lines = injected.pageFacts.toString().split(/\r?\n/);
  const at = lines.findIndex((l) => /^[ \t]*function mayBeSensitiveInput\(attrs\) \{/.test(l));
  assert.ok(at >= 0, 'pageFacts 里没有 mayBeSensitiveInput');
  const lead = /^[ \t]*/.exec(lines[at])[0];
  const close = lines.findIndex((l, i) => i > at && l === `${lead}}`);
  assert.ok(close > at, 'mayBeSensitiveInput 的函数体没有闭合');
  const may = new Function(`return (${lines.slice(at, close + 1).join('\n')})`)();

  // 结构守卫：isSensitiveInput 词表里的每个词（词组只看第一个词）、自动填充提示的每一段，
  // 放在任何一个字段里都算敏感——粗筛必须都放行。以后往词表里加词而粗筛没跟上，这里就红
  const file = readFileSync(fileURLToPath(new URL('../src/perm/sensitive-input.js', import.meta.url)), 'utf8');
  const block = (name) => {
    const m = new RegExp(`const ${name} = \\[([\\s\\S]*?)\\];`).exec(file);
    assert.ok(m, `sensitive-input.js 里找不到词表 ${name}`);
    return m[1];
  };
  const words = [...block('ZH_WORDS').matchAll(/'([^']+)'/g)].map((x) => x[1]);
  const groups = [...block('EN_WORDS').matchAll(/\[([^\]]*)\]/g)].map((g) => [...g[1].matchAll(/'([^']+)'/g)].map((x) => x[1]));
  const autos = [...block('AUTOCOMPLETE_WORDS').matchAll(/'([^']+)'/g)].map((x) => x[1]);
  assert.ok(words.length >= 10 && groups.length >= 9 && autos.length >= 8, `词表没读全：${[words.length, groups.length, autos.length]}`);
  const FIELDS = ['name', 'id', 'placeholder', 'ariaLabel', 'label'];
  // 词组的几种写法：空格、下划线、驼峰（全部小写连写不算——cardnumber 切不出 card number，规则本来就不认）
  const glue = (g) => [g.join(' '), g.join('_'), g[0] + g.slice(1).map((w) => w[0].toUpperCase() + w.slice(1)).join('')];
  for (const field of FIELDS) {
    for (const w of [...words, ...groups.flatMap((g) => (g.length === 1 ? g : glue(g)))]) {
      const a = { type: 'text', [field]: `前缀 ${w} 后缀` };
      assert.equal(isSensitiveInput(a), true, `样例本身该是敏感的：${JSON.stringify(a)}`);
      assert.equal(may(a), true, `粗筛把敏感的筛掉了：${JSON.stringify(a)}`);
    }
  }
  for (const token of autos) {
    for (const autocomplete of [token, `section-cc shipping ${token}`, token.toUpperCase()]) {
      const a = { type: 'tel', autocomplete };
      assert.equal(isSensitiveInput(a), true, JSON.stringify(a));
      assert.equal(may(a), true, `粗筛把敏感的筛掉了：${JSON.stringify(a)}`);
    }
  }
  for (const type of ['password', 'PASSWORD ', ' Password ']) {
    const a = { type, value: '' };
    assert.equal(isSensitiveInput(a), true, JSON.stringify(a));
    assert.equal(may(a), true, JSON.stringify(a));
  }

  // 行为：样例和固定种子的随机输入上，「敏感」绝不漏过粗筛；粗筛又确实筛掉了大多数普通输入框
  const samples = [
    undefined, null, 'x', {}, { type: 'password' }, { name: 'cardNumber' }, { id: 'card_number' }, { placeholder: 'card number' },
    { ariaLabel: 'Card Number' }, { label: 'verification code' }, { name: 'securityCode' }, { id: 'CVC2' }, { name: 'otp1' },
    { autocomplete: 'one-time-code' }, { autocomplete: 'section-cc shipping cc-number' }, { autocomplete: 'CC-Number' },
    { value: '4111-1111-1111-1111' }, { value: '4111 1111 1111 1111' }, { value: '123456', type: 'number', maxlength: 6 },
    { value: '12345678', inputmode: 'numeric', maxlength: '8' }, { value: '1234', pattern: '[0-9]*', maxlength: 4 },
    { type: 'number', value: '12.5' }, { name: 'qty-12', placeholder: '数量', value: '3' }, { type: 'text', value: 'hello' }, { name: 'username' },
  ];
  for (const s of samples) {
    if (isSensitiveInput(s)) assert.equal(may(s), true, `粗筛把敏感的筛掉了：${JSON.stringify(s)}`);
  }
  for (const a of randomInputAttrs(20261217, 4000)) {
    if (isSensitiveInput(a)) assert.equal(may(a), true, `粗筛把敏感的筛掉了：${JSON.stringify(a)}`);
  }
  // 粗筛又确实省事：真实页面上输入框多半是搜索框、数量框这类——名字普通、值是空的或短文字——全都不进真判。
  //（上面那组随机输入是特意往敏感上凑的，大部分过不了粗筛，不用来数比例）
  const ORDINARY = {
    type: ['text', 'search', 'email', 'tel', 'number', 'url', undefined],
    name: ['q', 'sku', 'title', 'email', 'phone', 'address', 'note', 'qty-12', 'start', undefined],
    placeholder: ['Search', '数量', '你的名字', '备注', undefined],
    value: ['', '', '', 'abc', 'hello', '3', '12', 'a@b.co', '12.5', '(555) 010-9999'],
    autocomplete: ['off', 'username', 'email', 'street-address', undefined],
  };
  let seed2 = 11;
  const one = (pool) => {
    seed2 = (seed2 * 48271) % 2147483647;
    return pool[Math.floor((seed2 / 2147483647) * pool.length)];
  };
  for (let i = 0; i < 2000; i++) {
    const a = { type: one(ORDINARY.type), name: one(ORDINARY.name), placeholder: one(ORDINARY.placeholder), value: one(ORDINARY.value), autocomplete: one(ORDINARY.autocomplete), id: `field-${i}` };
    assert.equal(isSensitiveInput(a), false, JSON.stringify(a));
    assert.equal(may(a), false, `普通输入框不该进真判：${JSON.stringify(a)}`);
  }
});

test('pageFacts 自包含：函数体里不引用模块里的其他东西', () => {
  const src = injected.pageFacts.toString();
  assert.doesNotMatch(src, /\bimport\b|=>\s*injected\.|\binjected\./);
  for (const name of Object.keys(injected)) assert.ok(!new RegExp(`\\b${name}\\(`).test(src.replace('function pageFacts(', '')), `pageFacts 引用了模块里的 ${name}`);
});

// ---------- 多框架事实合并 ----------

test('mergePageFacts：页面信号各框架并起来，地址和点击目标只取顶层框架的', () => {
  const frame = (top, url, extra = {}) => ({ frameId: top ? 0 : 1, result: { top, url, ...extra } });
  const topTarget = { kind: 'element', ok: true, tag: 'button', cues: ['立即支付'] };
  const merged = mergePageFacts('https://shop.example.com/', [
    frame(false, 'https://pay.frame.example/', { signals: { password: true, otpInputs: 0, oneCharInputs: 2, cardNumber: false }, target: { kind: 'element', ok: true, tag: 'button', cues: ['别的框架里的按钮'] } }),
    frame(true, 'https://shop.example.com/', { signals: { password: false, otpInputs: 1, oneCharInputs: 0, cardNumber: false }, target: topTarget }),
  ]);
  assert.deepEqual(merged, {
    ok: true, url: 'https://shop.example.com/',
    signals: { password: true, otpInputs: 1, oneCharInputs: 2, cardNumber: false },
    target: topTarget,
  });
  // 卡号框在跨域框架里：并进来之后判得出付款页
  const card = mergePageFacts('https://donate.example.org/', [
    frame(true, 'https://donate.example.org/', { signals: NONE }),
    frame(false, 'https://js.stripe.example/', { signals: { ...NONE, cardNumber: true } }),
  ]);
  assert.equal(judge({ tool: click, args: { ref: '#1' }, mode: 'bypassPermissions', page: card }).card.site, '网站 donate.example.org · 付款页面');
});

test('mergePageFacts：没有顶层那一行、出错的那一行、空结果', () => {
  assert.deepEqual(mergePageFacts('https://a.example/', []), { ok: false, url: '', signals: null, target: undefined });
  assert.deepEqual(mergePageFacts('https://a.example/', null), { ok: false, url: '', signals: null, target: undefined });
  assert.deepEqual(mergePageFacts('https://a.example/', ['x', 7, null, { error: '页面没有返回内容' }]), { ok: false, url: '', signals: null, target: undefined });
  // 出错的那一行不当结果，其余照常合并
  const top = { frameId: 0, result: { top: true, url: 'https://a.example/p', signals: NONE, target: null } };
  const merged = mergePageFacts('https://tab.example/', [{ frameId: 3, error: 'Frame with ID 3 could not be found' }, top]);
  assert.deepEqual(merged, { ok: true, url: 'https://a.example/p', signals: NONE, target: null });
  // 页内聊天卡（扩展自己的页面）嵌在网页里时的那一行：不带信号、不带目标，合并时等于没有
  const extRow = { frameId: 5, result: { top: false, url: '', signals: null, target: undefined } };
  assert.deepEqual(mergePageFacts('https://tab.example/', [extRow, top]), { ok: true, url: 'https://a.example/p', signals: NONE, target: null });
  assert.deepEqual(mergePageFacts('https://tab.example/', [extRow]), { ok: true, url: 'https://tab.example/', signals: null, target: null });
  // 没有顶层框架的那一行：目标按「没读到」算，地址退回标签页的
  const child = { top: false, url: 'https://b.example/', signals: NONE, target: { kind: 'element', ok: true, cues: ['x'] } };
  assert.deepEqual(mergePageFacts('https://tab.example/', [child]), { ok: true, url: 'https://tab.example/', signals: NONE, target: null });
  // 没有框架带回信号
  const noSig = mergePageFacts('https://tab.example/', [{ top: true, url: 'https://a.example/', signals: null, target: undefined }]);
  assert.equal(noSig.signals, null);
  assert.equal(noSig.target, undefined, 'undefined = 这个工具不点页面');
  // 信号不全的标记
  assert.equal(mergePageFacts('https://tab.example/', [child], true).partial, true);
  assert.equal('partial' in noSig, false);
});

// ---------- 批量点击采集执行中途的复查 ----------

// injected.pageFacts 带回的某一个点击目标（one）/ 目标带着的链接
const INTRANET = 'http://127.0.0.1:8080/admin';
const PUBLIC = 'https://shop.example.com/goods/2';
const one = (cues, link) => ({ kind: 'element', ok: true, tag: 'button', cues, ...(link ? { link } : {}) });
const L = (href, kind = 'same-tab') => ({ href, kind, inner: false, held: kind === 'same-tab' });
const recipePage = (o = {}, extra = {}) => page({
  target: { kind: 'recipe', count: 3, first: { tag: 'button', cues: ['详情'] }, next: { tag: 'a', cues: ['下一页'] }, others: [{ tag: 'button', cues: ['详情'] }, { tag: 'button', cues: ['更多'] }], ...o },
  ...extra,
});
// 审批时读到的那一版：普通页面，三项的点击目标都是普通按钮
const BASE = recipeBaseline(recipePage());
const RED2 = (text) => detectRedLine({ kind: 'click', url: '', signals: null, targetText: text });
const RED3 = detectRedLine({ kind: 'open', url: INTRANET });
const RED1 = detectRedLine({ kind: 'click', url: '', signals: { ...NONE, password: true }, targetText: '' });
const ck = (part, index, now, base = BASE, page = 1) => recheckRecipe({ page, part, index, now, base });

test('recipeBaseline：审批时的页面收成基线——是不是敏感页面、第一页每个点击目标的文字和地址', () => {
  assert.deepEqual(BASE, {
    sensitive: false,
    items: [
      { cues: ['详情'], link: '', linkKind: '' },
      { cues: ['详情'], link: '', linkKind: '' },
      { cues: ['更多'], link: '', linkKind: '' },
    ],
    next: { cues: ['下一页'], link: '', linkKind: '' },
  });
  // 目标带着链接地址：地址和点了会怎样都记下
  const linked = recipeBaseline(recipePage({ first: { tag: 'a', cues: ['后台'], link: L(INTRANET, 'new-tab') }, others: [null, { tag: 'a', cues: ['更多'], link: L(PUBLIC) }] }));
  assert.deepEqual(linked.items, [
    { cues: ['后台'], link: INTRANET, linkKind: 'new-tab' },
    null,
    { cues: ['更多'], link: PUBLIC, linkKind: 'same-tab' },
  ]);
  // 审批时就是敏感页面（用户在红线卡上点「允许一次」）、目标写着危险词：如实记，不替用户改主意
  const risky = recipeBaseline(recipePage({ first: { tag: 'button', cues: ['立即支付'] } }, { signals: { ...NONE, cardNumber: true } }));
  assert.equal(risky.sensitive, true);
  assert.deepEqual(risky.items[0], { cues: ['立即支付'], link: '', linkKind: '' });
  assert.equal(recipeBaseline(recipePage({}, { url: CHECKOUT })).sensitive, true, '网址上的关键词也算');
  // 读不到的种种：不是敏感页面、没有目标
  for (const p of [undefined, null, {}, 'x', page({ signals: null }), { ok: false, url: SHOP, signals: null, target: undefined }, page({ target: null }), page({ target: { kind: 'recipe', error: '容器选择器没匹配到元素：#none' } })]) {
    assert.deepEqual(recipeBaseline(p), { sensitive: false, items: [], next: null }, JSON.stringify(p) || String(p));
  }
  // 页面读得到但信号没要到：只按网址判
  assert.equal(recipeBaseline(page({ url: CHECKOUT, signals: null, target: {} })).sensitive, true);
  assert.equal(recipeBaseline(page({ signals: null, target: {} })).sensitive, false);
});

test('recheckRecipe：三条停的条件——页面变成敏感页面、目标写着危险操作、目标的链接是本机 / 内网', () => {
  // 页面级：现在是敏感页面而基线里不是 → 停（第 1 类），目标再普通也停；原因用 detectRedLine 的原句
  const popped = ck('item', 1, page({ signals: { ...NONE, password: true }, target: one(['详情']) }));
  assert.deepEqual(popped, RED1);
  assert.equal(popped.reason, '这个页面有密码输入框，像是登录或注册页面，建议你自己操作。');
  assert.deepEqual(ck('item', 0, page({ signals: { ...NONE, cardNumber: true }, target: one(['详情']) })).kind, 1);
  // 网址上的关键词同样算页面级（翻到第二页地址变成了 /checkout）
  assert.deepEqual(ck('item', 0, page({ url: CHECKOUT, target: one(['详情']) })), detectRedLine({ kind: 'click', url: CHECKOUT, signals: NONE, targetText: '' }));
  assert.deepEqual(ck('next', 0, page({ url: 'https://shop.example.com/login', target: one(['下一页']) })).kind, 1);
  // 基线里就是敏感页面（用户在红线卡上允许过）→ 不因为页面停
  const onLogin = recipeBaseline(recipePage({}, { signals: { ...NONE, password: true } }));
  assert.equal(ck('item', 1, page({ signals: { ...NONE, password: true }, target: one(['详情']) }), onLogin), null);
  // 页面的类型换了（密码框 → 卡号框）也算「基线里是敏感页面」：仍然只看目标级
  assert.equal(ck('item', 1, page({ signals: { ...NONE, cardNumber: true }, target: one(['详情']) }), onLogin), null);
  // 「在本机 / 内网的页面上点击」不是红线
  assert.equal(ck('item', 0, page({ url: INTRANET, target: one(['详情']) })), null);

  // 目标级（第 2 类）：文字像危险操作 → 停
  const changed = ck('item', 1, page({ target: one(['确认订单']) }));
  assert.deepEqual(changed, RED2('确认订单'));
  assert.deepEqual(ck('item', 2, page({ target: one(['更多', '立即支付']) })), RED2('立即支付'));
  // 目标级（第 3 类）：目标的链接地址是本机 / 内网 → 停
  const linked = ck('item', 1, page({ target: one(['详情'], L(INTRANET)) }));
  assert.deepEqual(linked, RED3);
  assert.deepEqual(ck('item', 0, page({ target: one(['详情'], L('http://192.168.1.1/', 'new-tab')) })), RED3);
  assert.deepEqual(ck('item', 0, page({ target: one(['详情'], L('http://nas:5000/', 'download')) })), RED3);
  // 文字的危险词排在链接地址前面
  assert.deepEqual(ck('item', 1, page({ target: one(['确认订单'], L(INTRANET)) })), RED2('确认订单'));
  // 没有这三样：照常点（公网地址、普通按钮）
  assert.equal(ck('item', 1, page({ target: one(['详情'], L(PUBLIC)) })), null);
  assert.equal(ck('item', 1, page({ target: one(['详情', '更多']) })), null);
});

test('recheckRecipe：S2 关浮层豁免——密码框页面上点「关浮层」形状的目标不停（与审批时同一条）', () => {
  // 密码框页面上点 × / 关闭 / 暂不 / 跳过：页面级不停，落目标级（线索不危险、无链接 → 照常点）
  for (const cue of ['×', '关闭浮层', '暂不', '跳过', 'Skip', 'Not now']) {
    assert.equal(ck('item', 1, page({ signals: { ...NONE, password: true }, target: one(['详情', cue]) })), null, cue);
  }
  // 同一页面点非关浮层目标：照旧页面级停（豁免只认关浮层形状）
  assert.deepEqual(ck('item', 1, page({ signals: { ...NONE, password: true }, target: one(['详情']) })), RED1);
  // 豁免放过之后目标写着危险语义：第 2 类照旧停（「关闭」词面盖不住「清空」）
  assert.deepEqual(ck('item', 1, page({ signals: { ...NONE, password: true }, target: one(['关闭并清空所有数据']) })), RED2('关闭并清空所有数据'));
  // 验证码 / 付款页面不豁免：点 × 照旧页面级停
  assert.deepEqual(ck('item', 1, page({ signals: { ...NONE, otpInputs: 1 }, target: one(['详情', '×']) })).kind, 1);
  assert.deepEqual(ck('item', 1, page({ signals: { ...NONE, cardNumber: true }, target: one(['详情', '×']) })).kind, 1);
  // 网址命中的敏感页（by='url'）不豁免
  assert.deepEqual(ck('item', 1, page({ url: CHECKOUT, target: one(['详情', '×']) })).kind, 1);
  // 「下一页」控件同理：密码页上点 × 形状的控件豁免，普通的「下一页」照停
  assert.equal(ck('next', 0, page({ signals: { ...NONE, password: true }, target: one(['×']) })), null);
  assert.deepEqual(ck('next', 0, page({ signals: { ...NONE, password: true }, target: one(['下一页']) })), RED1);
});

test('recheckRecipe：第一页上基线里有的目标不再查目标级；第二页起、变了的目标逐个查', () => {
  // 第一页上基线里有的目标：文字、地址和基线里一样 → 不停，哪怕它写着危险词、链接是内网地址
  //（用户审批时看到了；对红线点过「允许一次」的，开跑不能立刻又停）
  const paid = recipeBaseline(recipePage({ first: { tag: 'button', cues: ['立即支付'] }, others: [{ tag: 'button', cues: ['详情'] }, { tag: 'a', cues: ['更多'], link: L(INTRANET) }] }));
  assert.equal(ck('item', 0, page({ target: one(['立即支付']) }), paid), null);
  assert.equal(ck('item', 2, page({ target: one(['更多'], L(INTRANET)) }), paid), null);
  // 「下一页」控件在基线里：同理
  const paidNext = recipeBaseline(recipePage({ next: { tag: 'a', cues: ['下一页'], link: L(INTRANET) } }));
  assert.equal(ck('next', 0, page({ target: one(['下一页'], L(INTRANET)) }), paidNext), null);
  assert.equal(ck('next', 0, page({ target: one(['下一页'], L(INTRANET, 'download')) }), paidNext).kind, 3, '点了会怎样变了（地址没变）→ 不再是基线里那一个');
  // 文字变了、地址变了 → 不是基线里那一个，按目标级查：是危险词 / 内网地址才停，否则照常点
  assert.equal(ck('item', 0, page({ target: one(['立即支付']) })).kind, 2, '基线里第一项是「详情」，现在写着「立即支付」');
  assert.equal(ck('item', 1, page({ target: one(['详情', '确认订单']) })).kind, 2, '多了一条写着危险词的文字线索');
  assert.equal(ck('item', 1, page({ target: one(['详情', '更多']) })), null, '文字变了但不危险');
  assert.equal(ck('item', 1, page({ target: one(['详情'], L(PUBLIC)) })), null, '多了个公网地址');
  assert.equal(ck('item', 1, page({ target: one(['详情'], L(INTRANET)) })).kind, 3);
  // 第二页起：基线里只有第一页的目标，逐个查（下标再小也不豁免）
  assert.equal(ck('item', 0, page({ target: one(['立即支付']) }), BASE, 2).kind, 2);
  assert.equal(ck('item', 0, page({ target: one(['详情'], L(INTRANET)) }), BASE, 2).kind, 3);
  assert.equal(ck('item', 0, page({ target: one(['详情'], L(PUBLIC)) }), BASE, 2), null);
  // 基线里这一项没有点击目标（null）、没有基线：同样逐个查
  assert.equal(ck('item', 0, page({ target: one(['立即支付']) }), recipeBaseline(recipePage({ first: null }))).kind, 2);
  assert.equal(ck('item', 0, page({ target: one(['立即支付']) }), recipeBaseline({}), 1).kind, 2);
  assert.equal(recheckRecipe({ page: 1, part: 'item', index: 0, now: page({ target: one(['立即支付']) }) }).kind, 2, '没给基线');
});

test('recheckRecipe：第二页起的目标是同源链接的不停（和审批时同一条规则）；不同源的本机链接照旧停；现在的页面地址读不到时照旧查', () => {
  const ORDERS = 'http://localhost:3000/orders';
  const SAME = 'http://localhost:3000/admin';
  const CROSS = 'http://127.0.0.1:3000/admin';
  const P2 = `${ORDERS}?page=2`;
  // 同源的链接：列表项（同页的、开新标签页的）、「下一页」控件都不停
  assert.equal(ck('item', 1, page({ url: P2, target: one(['详情'], L(SAME)) }), BASE, 2), null);
  assert.equal(ck('item', 1, page({ url: P2, target: one(['详情'], L(SAME, 'new-tab')) }), BASE, 2), null);
  assert.equal(ck('next', 0, page({ url: ORDERS, target: one(['下一页'], L(`${ORDERS}?page=3`)) }), BASE), null);
  // 不同源的本机链接（换了个主机名，虽然都是本机）：停，原因句不变
  assert.deepEqual(ck('item', 1, page({ url: P2, target: one(['详情'], L(CROSS)) }), BASE, 2), detectRedLine({ kind: 'open', url: CROSS }));
  assert.deepEqual(ck('next', 0, page({ url: ORDERS, target: one(['下一页'], L(CROSS)) }), BASE), detectRedLine({ kind: 'open', url: CROSS }));
  assert.equal(ck('item', 1, page({ url: P2, target: one(['详情'], L(CROSS)) }), BASE, 2).reason, LOCAL_REASON);
  // 现在的页面地址读不到（空、解析不了）：判不了同源，照旧查
  for (const url of ['', 'not a url']) {
    assert.equal(ck('item', 1, page({ url, target: one(['详情'], L(SAME)) }), BASE, 2).kind, 3, String(url));
    assert.equal(ck('next', 0, page({ url, target: one(['下一页'], L(SAME)) }), BASE).kind, 3, String(url));
  }
  // 同源的链接上写着危险操作：照旧停（第 2 类）；「下一页」控件和审批时的基线里一样：不停
  assert.deepEqual(ck('item', 1, page({ url: ORDERS, target: one(['立即支付'], L(SAME)) }), BASE), RED2('立即支付'));
  const seen = recipeBaseline(recipePage({ next: { tag: 'a', cues: ['下一页'], link: L(SAME) } }));
  assert.equal(ck('next', 0, page({ url: ORDERS, target: one(['下一页'], L(SAME)) }), seen), null);
});

test('pageOnlyBaseline：闸门没带到审批时的基线时用的那一版——只留「是不是敏感页面」，第一页的目标和「下一页」都算没有', () => {
  const fresh = recipePage({ first: { tag: 'button', cues: ['立即支付'] }, next: { tag: 'a', cues: ['下一页'], link: L(INTRANET) }, others: [{ tag: 'button', cues: ['确认订单'] }] });
  assert.deepEqual(pageOnlyBaseline(fresh), { sensitive: false, items: [], next: null });
  assert.deepEqual(Object.keys(pageOnlyBaseline(fresh)), Object.keys(recipeBaseline(fresh)), '形状与 recipeBaseline 相同，只加字段不减字段');
  // 现读的这一版是敏感页面（网址上的关键词、看得见的输入框）：记下，开跑后页面还是这样就不因为页面停
  assert.equal(pageOnlyBaseline(recipePage({}, { url: CHECKOUT })).sensitive, true);
  assert.equal(pageOnlyBaseline(recipePage({}, { signals: { ...NONE, password: true } })).sensitive, true);
  assert.equal(pageOnlyBaseline(recipePage({}, { url: CHECKOUT, signals: null })).sensitive, true, '信号没要到：只按网址判');
  assert.equal(pageOnlyBaseline(recipePage({}, { signals: null })).sensitive, false);
  // 读不到的种种：不是敏感页面、没有目标
  for (const p of [undefined, null, {}, 'x', page({ signals: null }), { ok: false, url: SHOP, signals: null, target: undefined }]) {
    assert.deepEqual(pageOnlyBaseline(p), { sensitive: false, items: [], next: null }, JSON.stringify(p) || String(p));
  }
  // 拿它当基线：第一页上和开跑前一模一样的目标照样查目标级（对照审批时的基线：用户看过，不停）
  const only = pageOnlyBaseline(fresh);
  assert.deepEqual(ck('item', 0, page({ target: one(['立即支付']) }), only), RED2('立即支付'));
  assert.equal(ck('item', 0, page({ target: one(['立即支付']) }), recipeBaseline(fresh)), null);
  assert.deepEqual(ck('next', 0, page({ target: one(['下一页'], L(INTRANET)) }), only), RED3);
  assert.equal(ck('next', 0, page({ target: one(['下一页'], L(INTRANET)) }), recipeBaseline(fresh)), null);
  // 页面级照样比：开跑前就是敏感页面，之后还是 → 不因为页面停
  const onLogin = pageOnlyBaseline(recipePage({}, { signals: { ...NONE, password: true } }));
  assert.equal(ck('item', 1, page({ signals: { ...NONE, password: true }, target: one(['详情']) }), onLogin), null);
  assert.equal(ck('item', 1, page({ signals: { ...NONE, cardNumber: true }, target: one(['详情']) }), onLogin), null);
});

test('recheckRecipe / recheckStep：页面读不到只按网址判；读页面的代码抛错按停', async () => {
  const lost = (url) => ({ ok: false, url, signals: null, target: undefined }); // 注入超时、不可注入的页面
  // 页面读不到、网址干净：继续点（目标没读到，没有可查的）
  assert.equal(ck('item', 1, lost(SHOP)), null);
  assert.equal(ck('next', 0, lost(SHOP)), null);
  // 页面读不到、网址上有关键词：照停
  assert.equal(ck('item', 1, lost(CHECKOUT)).kind, 1);
  // 页面读得到但信号没要到：同样只按网址判
  assert.equal(ck('item', 1, page({ signals: null, target: one(['立即支付']) })).kind, 2, '目标读到了，目标级照查');
  assert.equal(ck('item', 0, page({ signals: null, target: one(['详情']) })), null);
  // 目标读不到（列表变短了、序号过期）：不算停——点击那一步自己会明确报找不到
  assert.equal(ck('item', 1, page({ target: { kind: 'element', ok: false } })), null);
  assert.equal(ck('item', 1, page({ target: null })), null);
  // 读页面的代码抛错：按停，不吞掉错误接着点；原因里写明是复查出的错
  const o = { page: 2, part: 'item', index: 0, base: BASE };
  for (const [read, msg] of [[async () => { throw new Error('注入超时'); }, '注入超时'], [() => { throw new Error('文档正在销毁'); }, '文档正在销毁'], [async () => Promise.reject(new Error('x')), 'x']]) {
    assert.deepEqual(await recheckStep(read, o), { kind: 0, error: true, reason: `执行前复查页面时出错（${msg}），没有继续点击` });
  }
  // 读到空值不算抛错：页面读不到，只按网址判（网址是空的 → 没有红线）
  assert.deepEqual(await recheckStep(async () => null, o), null);
  // 读到了就按读到的判
  assert.equal(await recheckStep(async () => page({ target: one(['详情']) }), { page: 1, part: 'item', index: 1, base: BASE }), null);
  assert.equal((await recheckStep(async () => page({ target: one(['确认订单']) }), { page: 2, part: 'item', index: 0, base: BASE })).kind, 2);
});

test('allowedLocalAddress：只有红线卡「目标」一栏给用户看过的链接地址，新标签页落在它上面才读正文', () => {
  const INTRANET = 'http://192.168.1.1:8080/admin';
  const PUBLIC = 'https://docs.example.com/a';
  const L = (kind, href = INTRANET) => ({ href, kind, inner: false, held: kind === 'same-tab' });
  const targetOf = (text, link) => ({ kind: 'element', ok: true, tag: 'a', text, cues: [text], href: link && !link.inner ? link.href : '', link });
  const args = { ref: '#2' };
  const red = (target, pageUrl = SHOP) => judge({ tool: click, args, page: page({ url: pageUrl, target }), mode: 'bypassPermissions' });
  // 第三类（链接地址是本机 / 内网）：红线卡就是为这个地址弹的
  for (const kind of ['same-tab', 'new-tab', 'download']) {
    assert.equal(allowedLocalAddress(red(targetOf('本机后台', L(kind)))), INTRANET, kind);
  }
  // 第一、二类的红线卡「目标」一栏同样带着这一行链接地址 → 也算给用户看过（与同页链接允许后读进结果一致）
  assert.equal(red(targetOf('立即支付', L('new-tab'))).redLine.kind, 2);
  assert.equal(allowedLocalAddress(red(targetOf('立即支付', L('new-tab')))), INTRANET);
  assert.equal(red(targetOf('进入账户', L('new-tab')), 'https://shop.example.com/login').redLine.kind, 1);
  assert.equal(allowedLocalAddress(red(targetOf('进入账户', L('new-tab')), 'https://shop.example.com/login')), INTRANET);
  // 公网地址不是本机 / 内网，护栏用不上：原样带回
  assert.equal(allowedLocalAddress(red(targetOf('立即支付', L('new-tab', PUBLIC)))), PUBLIC);
  // 不是红线卡的结论、目标不带链接地址的：空串
  assert.equal(allowedLocalAddress({ action: 'run' }), '');
  assert.equal(allowedLocalAddress({ action: 'ask' }), '');
  assert.equal(allowedLocalAddress({ action: 'block' }), '');
  assert.equal(allowedLocalAddress(red(targetOf('进入账户', ''))), '', '目标不带链接');
  assert.equal(allowedLocalAddress(red({ kind: 'element', ok: false })), '', '目标读不到');
  // 联网读取 / 打开标签页的红线卡：地址写在 card.url 里，目标一栏没有页面目标——护栏只交给点击类工具用，这里不认
  assert.equal(allowedLocalAddress({ action: 'redline', redLine: { kind: 3 }, card: {}, url: INTRANET }), '');
  // 批量点击采集：命中在第 2 项起的，地址在 target.hit 里
  const collect = byName('extract_click_collect');
  const rt = recipeTarget({ first: { tag: 'button', cues: ['详情'] }, others: [{ tag: 'a', cues: ['订单 2'], link: L('new-tab') }, { tag: 'button', cues: ['详情'] }] });
  const rv = judge({ tool: collect, args: { recipe: RECIPE }, page: page({ target: rt }), mode: 'bypassPermissions' });
  assert.equal(rv.redLine.kind, 3);
  assert.deepEqual(rv.target.hit, { part: 'item', index: 2, address: INTRANET });
  assert.equal(allowedLocalAddress(rv), INTRANET);
  // 残缺的输入都不抛
  for (const bad of [undefined, null, 'redline', 0, { action: 'redline', target: 'x' }, { action: 'redline', target: { hit: 'x' } }]) {
    assert.equal(allowedLocalAddress(bad), '', String(bad));
  }
});

// ---------- 跳转到内网的读取兜底 ----------

test('fetch_url：公网地址跟着跳转落到本机 / 内网的，正文不给模型', async () => {
  const tool = byName('fetch_url');
  const realFetch = globalThis.fetch;
  const requested = [];
  const cancelled = [];
  globalThis.fetch = async (href, init) => {
    requested.push([href, init.redirect, init.credentials]);
    return {
      ok: true, status: 200, url: LOOPBACK,
      headers: { get: () => 'text/html' },
      body: { cancel: async () => { cancelled.push(1); } },
      text: async () => { throw new Error('不该读正文'); },
    };
  };
  try {
    assert.equal(await tool.run({ url: 'https://public.example/redir' }, {}), `跳转到了本机或内网地址，已停止读取（${LOOPBACK}）`);
    assert.deepEqual(requested, [['https://public.example/redir', 'follow', 'omit']], '请求已经发出去了（不带凭据），拦得住的只有内容');
    assert.deepEqual(cancelled, [1], '正文流要取消');
  } finally {
    globalThis.fetch = realFetch;
  }
  // 用户在红线卡上允许了读本机地址：内容照常给
  globalThis.fetch = async () => ({ ok: true, status: 200, url: LOOPBACK, headers: { get: () => 'text/plain' }, body: null, text: async () => 'plain body' });
  try {
    assert.equal(await tool.run({ url: LOOPBACK }, {}), `网址：${LOOPBACK}\n\nplain body`);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------- 目标带着的链接地址（页面脚本里的 linkOf） ----------

test('pageFacts 里的 linkOf：目标自己或者外层链接的地址、点了会怎样；download 标记只在同源地址上生效', () => {
  const src = injected.pageFacts.toString();
  const at = src.indexOf('const linkOf = (el) => {');
  assert.ok(at >= 0, 'pageFacts 里找不到 linkOf');
  const end = src.indexOf('\n  };', at);
  assert.ok(end > at, 'linkOf 没有闭合');
  const ORIGIN = 'https://shop.example.com';
  const linkOf = linkOfOn(`${ORIGIN}/goods/1`);
  const el = fakeNode;
  const base = { inner: false, dlIgnored: false };
  const DL = 'https://docs.example.com/a.zip';
  const cases = [
    ['同页链接', el('A', { href: '/a' }), { href: `${ORIGIN}/a`, kind: 'same-tab', ...base, held: true, sameTab: true }],
    ['target=_blank（大小写不敏感）', el('A', { href: '/a', target: '_BLANK' }), { href: `${ORIGIN}/a`, kind: 'new-tab', ...base, held: false, sameTab: false }],
    ['target=_top（算同页）', el('A', { href: '/a', target: '_top' }), { href: `${ORIGIN}/a`, kind: 'same-tab', ...base, held: true, sameTab: true }],
    ['同源地址上的下载', el('A', { href: '/files/a.zip', download: '' }), { href: `${ORIGIN}/files/a.zip`, kind: 'download', ...base, held: false, sameTab: true }],
    ['不同源地址上的下载（另一个站）', el('A', { href: DL, download: '' }), { href: DL, kind: 'download', ...base, held: false, dlIgnored: true, sameTab: true }],
    ['不同源地址上的下载（同主机、端口不同）', el('A', { href: 'https://shop.example.com:8443/a.zip', download: '' }), { href: 'https://shop.example.com:8443/a.zip', kind: 'download', ...base, held: false, dlIgnored: true, sameTab: true }],
    ['不同源地址上的下载、target=_blank', el('A', { href: DL, download: '', target: '_blank' }), { href: DL, kind: 'download', ...base, held: false, dlIgnored: true, sameTab: false }],
    ['链接里的元素（外层是不同源的下载链接）', el('SPAN', {}, el('A', { href: DL, download: '' })), { href: DL, kind: 'download', ...base, held: false, inner: true, dlIgnored: true, sameTab: true }],
    ['<area>（拦不下）', el('AREA', { href: '/map' }), { href: `${ORIGIN}/map`, kind: 'same-tab', ...base, held: false, sameTab: true }],
  ];
  for (const [label, node, want] of cases) assert.deepEqual(linkOf(node), want, label);
  // 不是要去的页面 / 没有链接：空串（pageFacts 不带 link）
  for (const [label, node] of [
    ['javascript:', el('A', { href: 'javascript:void(0)' })],
    ['mailto:', el('A', { href: 'mailto:a@b.example' })],
    ['坏地址', el('A', { href: 'http://' })],
    ['没有 href 的 <a>', el('A', {})],
    ['不在链接里的按钮', el('BUTTON', {})],
  ]) assert.equal(linkOf(node), '', label);
});

// ---------- click_element 的新标签页护栏 ----------

const SRC_TAB = 7; // 源标签页（点击发生的那个）
const NEW_TAB = 8; // 点击开出的新标签页
// 在假浏览器里跑一段：护栏靠计时器等宽限（新标签页 700ms、同页导航 600ms），runIn 给每次注入挂 8 秒的竞速
// 计时器且落定后不清（扩展页里无妨，Node 里会让进程多等 8 秒才退出）。假浏览器里事件次序是确定的，计时一律缩短
const inFakeBrowser = async (fn) => {
  const had = globalThis.chrome;
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (f, ms, ...rest) => realSetTimeout(f, Math.max(5, Math.round(ms / 10)), ...rest);
  try {
    await fn();
  } finally {
    globalThis.setTimeout = realSetTimeout;
    if (had === undefined) delete globalThis.chrome; else globalThis.chrome = had;
  }
};
// 假浏览器：点击注入一返回，新标签页就创建出来并加载完，落点是 landed；源标签页的地址是 sourceUrl，
// 点过之后变成 after（没给就一直是 sourceUrl）
const fakeNewTab = (landed, sourceUrl = SHOP, after = '') => {
  const listeners = { created: [], updated: [] };
  const removed = [];
  const reads = [];
  let clicked = false;
  const source = { id: SRC_TAB, url: sourceUrl, windowId: 1 };
  globalThis.chrome = {
    tabs: {
      query: async () => [source],
      get: async (id) => (id === SRC_TAB ? { ...source, url: clicked && after ? after : sourceUrl } : { id: NEW_TAB, url: landed, title: '' }),
      remove: async (id) => { removed.push(id); },
      onCreated: { addListener: (f) => listeners.created.push(f), removeListener: (f) => { listeners.created = listeners.created.filter((x) => x !== f); } },
      onUpdated: { addListener: (f) => listeners.updated.push(f), removeListener: (f) => { listeners.updated = listeners.updated.filter((x) => x !== f); } },
    },
    scripting: {
      // 点击那一次注入带回「已点击」；之后注入的是读新标签页的正文
      executeScript: async ({ func }) => {
        if (func === injected.clickByRef) {
          clicked = true;
          setTimeout(() => {
            for (const f of [...listeners.created]) f({ id: NEW_TAB, openerTabId: SRC_TAB, url: '', title: '' });
            for (const f of [...listeners.updated]) f(NEW_TAB, { status: 'complete', url: landed });
          }, 0);
          return [{ result: { ok: true, clicked: '打开本机后台', url: sourceUrl, heldNav: null } }];
        }
        reads.push(1);
        return [{ result: { title: '后台', url: landed, text: 'ADMIN-MARKER 正文' } }];
      },
    },
  };
  return { listeners, removed, reads };
};

test('click_element：不带 on_new_tab 时护栏照样挂上（capture 是默认）——落点是本机 / 内网的关掉不读，红线卡上允许过的地址才读；allow 不挂', async () => {
  const DOC = 'https://docs.example.com/a';
  const fake = fakeNewTab;
  const CLICKED = '已点击 打开本机后台（页面：https://shop.example.com/goods/1）';
  await inFakeBrowser(async () => {
    // 用户在红线卡上看到并允许了的地址：闸门的结论原样交给工具（tool.run(args, { decision })）
    const target = { kind: 'element', ok: true, tag: 'a', text: '打开本机后台', cues: ['打开本机后台'], href: LOOPBACK, link: { href: LOOPBACK, kind: 'new-tab', inner: false, held: false, dlIgnored: false, sameTab: false } };
    const decision = judge({ tool: click, args: { ref: '#3' }, page: page({ target }), mode: 'bypassPermissions' });
    assert.equal(decision.action, 'redline');
    let b = fake(LOOPBACK);
    const out = await click.run({ ref: '#3' }, { decision });
    assert.equal(out, `${CLICKED}\n点开的新标签页已读取并关闭：\n标题：后台\n网址：${LOOPBACK}\n\nADMIN-MARKER 正文\n\n${SHOT_HINT_TEXT}`);
    assert.deepEqual(b.reads, [1]);
    assert.deepEqual(b.removed, [NEW_TAB]);
    assert.deepEqual(b.listeners, { created: [], updated: [] }, '收尾后监听要摘掉');
    // 这个地址没给用户看过（页面脚本 window.open、公网链接跟着跳转落到本机）：不读正文，直接关
    b = fake(LOOPBACK);
    assert.equal(await click.run({ ref: '#3' }, {}), `${CLICKED}\n点开的新标签页落到了本机 / 内网地址，没有读取，已关闭：${LOOPBACK}`);
    assert.deepEqual([b.reads, b.removed], [[], [NEW_TAB]], '正文不给模型，标签页关掉');
    assert.deepEqual(b.listeners, { created: [], updated: [] });
    // 公网地址：照常读进结果
    b = fake(DOC);
    assert.equal(await click.run({ ref: '#3' }, {}), `${CLICKED}\n点开的新标签页已读取并关闭：\n标题：后台\n网址：${DOC}\n\nADMIN-MARKER 正文\n\n${SHOT_HINT_TEXT}`);
    assert.deepEqual(b.reads, [1]);
    // 明确要保留新标签页（allow）：不挂护栏——不读、不关、不带说明
    b = fake(LOOPBACK);
    assert.equal(await click.run({ ref: '#3', on_new_tab: 'allow' }, {}), CLICKED);
    assert.deepEqual([b.reads, b.removed, b.listeners.created.length, b.listeners.updated.length], [[], [], 0, 0]);
    // 显式 capture 与不带参数一样
    b = fake(LOOPBACK);
    assert.equal(await click.run({ ref: '#3', on_new_tab: 'capture' }, {}), `${CLICKED}\n点开的新标签页落到了本机 / 内网地址，没有读取，已关闭：${LOOPBACK}`);
  });
});

test('click_element：capture 模式下新标签页落到和源网页同源的地址（哪怕那是本机 / 内网地址）——照常读正文、读完关闭；不同源的照旧不读', async () => {
  const DOC = 'http://127.0.0.1:3000/docs'; // 用户正开着的本机网站
  const SAME = 'http://127.0.0.1:3000/admin';
  const CLICKED = '已点击 打开本机后台（页面：http://127.0.0.1:3000/docs）';
  const READ = `点开的新标签页已读取并关闭：\n标题：后台\n网址：${SAME}\n\nADMIN-MARKER 正文\n\n${SHOT_HINT_TEXT}`;
  const SHUT = (href) => `点开的新标签页落到了本机 / 内网地址，没有读取，已关闭：${href}`;
  const CLEAN = { created: [], updated: [] };
  await inFakeBrowser(async () => {
    // 没弹红线卡（同源链接不弹）：普通审批卡上「允许」之后跑，结论是 ask；没接闸门时没有 decision
    for (const decision of [{}, { action: 'ask', target: null }]) {
      const b = fakeNewTab(SAME, DOC);
      assert.equal(await click.run({ ref: '#3' }, { decision }), `${CLICKED}\n${READ}`, JSON.stringify(decision));
      assert.deepEqual([b.reads, b.removed, b.listeners], [[1], [NEW_TAB], CLEAN], JSON.stringify(decision));
    }
    // 源网页的地址是点击之前取的：点击把源标签页带去了别的页面，新标签页落在原来的源的同源地址上照样读
    const moved = 'http://localhost:3000/other';
    const b = fakeNewTab(SAME, DOC, moved);
    assert.equal(
      await click.run({ ref: '#3' }, {}),
      `${CLICKED}\n注意：本次点击把当前页导航到了 ${moved}。若是整页跳转，旧快照序号已失效，要操作新页面先重新 snapshot_interactive\n${READ}`,
    );
    assert.deepEqual([b.reads, b.removed], [[1], [NEW_TAB]]);
    // 同样是本机地址、但和源网页不同源（换了主机名 / 端口）：这个地址没给用户看过，不读、直接关
    for (const other of ['http://localhost:3000/admin', 'http://127.0.0.1:8080/admin', 'http://192.168.1.5/admin']) {
      const c = fakeNewTab(other, DOC);
      assert.equal(await click.run({ ref: '#3' }, {}), `${CLICKED}\n${SHUT(other)}`, other);
      assert.deepEqual([c.reads, c.removed, c.listeners], [[], [NEW_TAB], CLEAN], other);
    }
    // 红线卡上允许过的地址那条例外照旧：源网页在别的站上，也读
    const paid = fakeNewTab(SAME, 'http://vela.test:3000/docs');
    assert.equal(await click.run({ ref: '#3' }, { decision: { action: 'redline', target: { hit: { address: SAME } } } }), `已点击 打开本机后台（页面：http://vela.test:3000/docs）\n${READ}`);
    assert.deepEqual(paid.reads, [1]);
  });
});

// ---------- 批量点击采集：闸门没带到审批时的基线 ----------

// 假站点：几页订单，每页若干项 + 「下一页」。一项 = { text: 点击目标的文字, href: 链接地址 }，带 href 的是 <a>。
// pageFacts 按开的规格回事：{ recipe } 给页面信号和配方会点到的目标，{ one } 给执行中途复查的那一个目标。
// 记下每一页点了哪些项（[第几页, 第几项]，翻页是 [第几页, 'next']）
const fakeSite = (pages) => {
  let cur = 0;
  const clicks = [];
  const page = () => pages[cur];
  const target = (t) => {
    if (!t) return { kind: 'element', ok: false };
    const link = t.href ? { href: t.href, kind: 'same-tab', inner: false, held: true, dlIgnored: false, sameTab: true } : '';
    return { kind: 'element', ok: true, tag: t.href ? 'a' : 'button', text: t.text, cues: [t.text], href: t.href || '', ...(link ? { link } : {}) };
  };
  const facts = (spec) => {
    const p = page();
    const base = { top: true, url: p.url, signals: { ...NONE } };
    if (spec.recipe) return { ...base, target: { kind: 'recipe', count: p.items.length, first: target(p.items[0]), next: p.next ? target(p.next) : null, others: p.items.slice(1).map(target) } };
    return { ...base, target: spec.one.next ? target(p.next) : target(p.items[spec.one.index]) };
  };
  // 闸门拿去判的那一份（ok = 页面读到了）
  const pageFacts = (spec) => ({ ok: true, ...facts(spec) });
  globalThis.chrome = {
    tabs: {
      query: async () => [{ id: SRC_TAB, url: pages[0].url, windowId: 1 }],
      get: async () => ({ id: SRC_TAB, url: page().url }),
      remove: async () => {},
      onCreated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
    scripting: {
      executeScript: async ({ func, args: a }) => {
        const p = page();
        if (func === injected.pageFacts) return [{ result: facts(a[0]) }];
        if (func === injected.listRecipeItems) return [{ result: { count: p.items.length, samples: p.items.slice(0, a[2]).map((it, i) => ({ i: i + 1, text: it.text })) } }];
        if (func === injected.clickRecipeItem) { clicks.push([cur + 1, a[3]]); return [{ result: { ok: true } }]; }
        if (func === injected.waitSignal) return [{ result: { ok: true, ms: 0 } }];
        if (func === injected.waitRecipeReady) return [{ result: { ok: true, how: 'item', ms: 0 } }];
        if (func === injected.extractRecipeFields) return [{ result: { 名称: p.items[a[5]].text } }];
        if (func === injected.clickRecipeNext) {
          if (!p.next) return [{ result: { ok: false, gone: true } }];
          clicks.push([cur + 1, 'next']);
          cur++;
          return [{ result: { ok: true } }];
        }
        throw new Error(`没料到的注入：${func.name}`);
      },
    },
  };
  return { clicks, facts: pageFacts };
};
const SITE_RECIPE = { items: '#list li', click: '.btn', fields: [{ name: '名称', selector: '.btn' }], next: { click: '#next', maxPages: 3 } };
// 复查停下时写给模型看的四行
const STOP_TEXT = (rows, pages, item, reason) => [
  `采集中途停下：${rows} 行 / ${pages} 页`,
  item ? `停在第 ${pages} 页第 ${item} 项的点击之前，这一下没有点。` : `停在第 ${pages} 页点「下一页」之前，这一下没有点（没有翻页）。`,
  `原因：${reason}`,
  `已采到 ${rows} 行，照常返回（不算失败）。`,
  '接下来：不要原样重试。先问用户要不要继续点这一项，或者请用户自己操作；用户明确同意后再继续。',
].join('\n');
const rowsText = (names) => names.map((name, i) => JSON.stringify({ _page: Math.floor(i / 3) + 1, _item: (i % 3) + 1, 名称: name })).join('\n');
// 两页都采完（末页上没有「下一页」，工具照例写一行备注）
const TWO_PAGES = (names) => `采集完成：${names.length} 行 / 2 页\n${rowsText(names)}\n\n备注：\n- 没点动「下一页」（#next），按末页处理`;
const ORDERS1 = { text: '订单 1' };
const ORDERS3 = { text: '订单 3' };
const PAGE2 = { url: 'http://localhost:3000/orders?page=2', items: [{ text: '订单 4' }, { text: '订单 5' }, { text: '订单 6' }], next: null };
const CLICKED_ALL = [[1, 0], [1, 1], [1, 2], [1, 'next'], [2, 0], [2, 1], [2, 2]];
const ORDER_NAMES = ['订单 1', '订单 2', '订单 3', '订单 4', '订单 5', '订单 6'];

test('extract_click_collect：闸门没带到审批时的基线（闸门出错、没接闸门）时，开跑前现读的那一版只比页面级——第一页上目标文字像危险操作的照样停下；有审批时的基线行为不变', async () => {
  const ORDERS = 'http://localhost:3000/orders';
  const PAY = RED2('支付').reason;
  const SUBMIT = RED2('提交订单').reason;
  await inFakeBrowser(async () => {
    // 第一页第 2 项写着危险操作：停在它之前，这一下没有点
    for (const ctx of [{ decision: GATE_FAILED }, {}]) {
      const site = fakeSite([{ url: ORDERS, items: [ORDERS1, { text: '立即支付' }, ORDERS3], next: { text: '下一页' } }, PAGE2]);
      assert.equal(await collect.run({ recipe: SITE_RECIPE }, ctx), `${STOP_TEXT(1, 1, 2, PAY)}\n${rowsText(['订单 1'])}`, JSON.stringify(ctx));
      assert.deepEqual(site.clicks, [[1, 0]], `${JSON.stringify(ctx)}：只点了第 1 项`);
    }
    // 「下一页」控件写着危险操作：同理
    for (const ctx of [{ decision: GATE_FAILED }, {}]) {
      const site = fakeSite([{ url: ORDERS, items: [ORDERS1, { text: '订单 2' }, ORDERS3], next: { text: '提交订单' } }, PAGE2]);
      assert.equal(await collect.run({ recipe: SITE_RECIPE }, ctx), `${STOP_TEXT(3, 1, 0, SUBMIT)}\n${rowsText(ORDER_NAMES.slice(0, 3))}`, JSON.stringify(ctx));
      assert.deepEqual(site.clicks, [[1, 0], [1, 1], [1, 2]], `${JSON.stringify(ctx)}：三项都点了，「下一页」没有点`);
    }
    // 有审批时的基线（红线卡上点过「允许一次」）：同样的目标，行为不变——第一页上和基线一样的不查目标级，两页照常采完
    for (const [first, names] of [
      [{ url: ORDERS, items: [ORDERS1, { text: '立即支付' }, ORDERS3], next: { text: '下一页' } }, ['订单 1', '立即支付', '订单 3', ...ORDER_NAMES.slice(3)]],
      [{ url: ORDERS, items: [ORDERS1, { text: '订单 2' }, ORDERS3], next: { text: '提交订单' } }, ORDER_NAMES],
    ]) {
      const site = fakeSite([first, PAGE2]);
      const approval = judge({ tool: collect, args: { recipe: SITE_RECIPE }, page: site.facts({ recipe: true }), mode: 'bypassPermissions' });
      assert.deepEqual([approval.action, approval.redLine.kind], ['redline', 2]);
      assert.equal(await collect.run({ recipe: SITE_RECIPE }, { decision: approval }), TWO_PAGES(names));
      assert.deepEqual(site.clicks, CLICKED_ALL);
    }
  });
});

test('extract_click_collect：在本机 / 内网的页面上，目标和「下一页」都是同源链接的两页照常采完；不同源的本机链接（第二页起、没有基线时的第一页）照旧停下', async () => {
  const ORDERS = 'http://localhost:3000/orders';
  const CROSS = 'http://127.0.0.1:3000/admin';
  const linked = (n) => [1, 2, 3].map((i) => ({ text: `订单 ${(n - 1) * 3 + i}`, href: `${ORDERS}/${(n - 1) * 3 + i}` }));
  await inFakeBrowser(async () => {
    // 两页的每一项和「下一页」都是同源链接（地址都是本机地址）：没有基线（闸门出错）也照常采完
    const site = fakeSite([
      { url: ORDERS, items: linked(1), next: { text: '下一页', href: `${ORDERS}?page=2` } },
      { ...PAGE2, items: linked(2) },
    ]);
    assert.equal(await collect.run({ recipe: SITE_RECIPE }, { decision: GATE_FAILED }), TWO_PAGES(ORDER_NAMES));
    assert.deepEqual(site.clicks, CLICKED_ALL);
    // 审批时在第一页上，看不到第二页：第二页第 2 项的链接是不同源的本机地址 → 停在那一下之前，已采到的 4 行照常返回
    const late = fakeSite([{ url: ORDERS, items: [ORDERS1, { text: '订单 2' }, ORDERS3], next: { text: '下一页' } }, { ...PAGE2, items: [{ text: '订单 4' }, { text: '订单 5', href: CROSS }, { text: '订单 6' }] }]);
    const approval = judge({ tool: collect, args: { recipe: SITE_RECIPE }, page: late.facts({ recipe: true }) });
    assert.equal(approval.action, 'ask');
    assert.equal(await collect.run({ recipe: SITE_RECIPE }, { decision: approval }), `${STOP_TEXT(4, 2, 2, LOCAL_REASON)}\n${rowsText(ORDER_NAMES.slice(0, 4))}`);
    assert.deepEqual(late.clicks, CLICKED_ALL.slice(0, 5));
    // 没有基线时第一页上的不同源本机链接：同样停（以前拿现读的那一版当基线，第一页上的目标不查）
    const early = fakeSite([{ url: ORDERS, items: [ORDERS1, { text: '订单 2', href: CROSS }, ORDERS3], next: { text: '下一页' } }, PAGE2]);
    assert.equal(await collect.run({ recipe: SITE_RECIPE }, { decision: GATE_FAILED }), `${STOP_TEXT(1, 1, 2, LOCAL_REASON)}\n${rowsText(['订单 1'])}`);
    assert.deepEqual(early.clicks, [[1, 0]]);
  });
});
