// 权限闸门接线（LLM 任务引擎）的单元测试（node:test，不开浏览器、不联网）。
// 第三轮把 src/perm/ 的判定模块接进了工具循环，这里测的是接线本身；判定规则自己的测试在
// scripts/test-perm-unit.mjs，两边不重复。
//   src/perm/runtime.js       judge：页面信号 / 点击目标 / 地址 → 红线卡文字和四种结论；createPermGate
//   src/llm/tool-loop.js      闸门的四种结论各走哪条路
//   src/llm/browser-tools.js  工具类别与工具定义对得上、多框架事实合并、跳转到内网的读取兜底
//   src/content/injected.js   pageFacts 里嵌的 isSensitiveInput 与 src/perm/sensitive-input.js 逐字相同；粗筛不漏筛
// 用法：node scripts/test-perm-runtime-unit.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { NOTE_TEXT, BLOCK_NOTE, BLOCK_MESSAGE, classify, judge, createPermGate } from '../src/perm/runtime.js';
import { detectRedLine } from '../src/perm/redline.js';
import { isSensitiveInput } from '../src/perm/sensitive-input.js';
import * as siteRules from '../src/perm/site-rules.js';
import { runToolLoop } from '../src/llm/tool-loop.js';
import { BROWSER_TOOLS, mergePageFacts } from '../src/llm/browser-tools.js';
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

// ---------- 工具类别 ----------

test('工具类别：11 个浏览器工具 + 6 个文件工具逐个登记，与设计一致', () => {
  assert.equal(BROWSER_TOOLS.length, 11);
  const fs = fsTools();
  assert.deepEqual(fs.map((t) => t.name), ['list_files', 'search_files', 'read_file', 'write_file', 'edit_file', 'load_skill']);
  const table = {
    get_current_page: { tier: 'read', site: 'page' },
    get_selection: { tier: 'read', site: 'page' },
    read_tab: { tier: 'read', site: 'page' },
    snapshot_interactive: { tier: 'read', site: 'page' },
    wait_for: { tier: 'read', site: 'page' },
    list_tabs: { tier: 'read' },
    list_files: { tier: 'read' },
    search_files: { tier: 'read' },
    read_file: { tier: 'read' },
    load_skill: { tier: 'read' },
    click_element: { tier: 'write', site: 'page', red: 'click' },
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
  // 有副作用的工具都标了 needsApproval：闸门没有结论时退回它，问的范围才不变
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
  assert.equal(v.card.reason, detectRedLine({ kind: 'click', url: CHECKOUT, signals: NONE }).reason + TAIL);
  assert.equal(v.card.reason, '这个页面的地址里有「checkout」，像是付款页面，建议你自己操作。' + TAIL);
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
    assert.equal(v.card.reason, reason + TAIL, JSON.stringify(sig));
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

test('第三类红线：联网读取 / 打开标签页的地址是本机或内网', () => {
  const privateUrls = [
    'http://127.0.0.1:8080/admin', 'http://192.168.1.1/', 'http://localhost:3000/api', 'http://10.0.0.5:8443/x',
    'http://169.254.169.254/latest/meta-data', 'http://nas:5000/', 'http://[::1]:8080/x', 'https://user:pw@10.0.0.5:8443/x', 'http://2130706433/',
  ];
  for (const name of ['fetch_url', 'open_tab']) {
    const tool = byName(name);
    const v = judge({ tool, args: { url: LOOPBACK }, mode: 'bypassPermissions' });
    assert.equal(v.action, 'redline', name);
    assert.equal(v.redLine.kind, 3);
    assert.equal(v.card.title, tool.approvalText({ url: LOOPBACK }), name, '没有页面目标，标题用工具自己的说法');
    assert.equal(v.card.site, '网站 127.0.0.1:8080', name);
    assert.equal(v.card.url, LOOPBACK, name, '卡上「目标」一栏显示的是这个地址');
    assert.equal(v.target, undefined, name);
    assert.equal(v.card.reason, '这个地址是本机或内网地址，可能连到你电脑或内网里的服务，建议你确认后再打开。' + TAIL);
    for (const url of privateUrls) assert.equal(judge({ tool, args: { url }, mode: 'bypassPermissions' }).action, 'redline', `${name} ${url}`);
    // 公网地址不是红线
    for (const url of ['https://example.com/page', 'https://www.example.com:8443/x', 'http://wiki.example.com/']) {
      assert.equal(judge({ tool, args: { url }, mode: 'default' }).action, 'ask', `${name} ${url}`);
    }
  }
  assert.equal(judge({ tool: byName('open_tab'), args: { url: 'http://[::1]:8080/x' } }).card.site, '网站 [::1]:8080');
  // 下载的是模型生成的文本，没有地址可判：不出红线（页面在内网也一样），自动放行照常放行
  const dl = byName('download_file');
  for (const mode of ['default', 'acceptEdits']) assert.equal(judge({ tool: dl, args: WRITE_ARGS, mode, page: page({ url: LOOPBACK }) }).action, 'ask', mode);
  assert.equal(judge({ tool: dl, args: WRITE_ARGS, mode: 'bypassPermissions', page: page({ url: LOOPBACK }) }).reason, 'bypass-mode');
});

test('点击同页链接：默认 fetch 模式先判链接地址，显式 navigate 不判', () => {
  const INTRANET = 'http://192.168.1.1/admin';
  const link = el(['本机后台'], { tag: 'a', href: INTRANET, sameTabLink: INTRANET });
  const v = judge({ tool: click, args: { ref: '#2' }, page: page({ target: link }) });
  assert.equal(v.action, 'redline');
  assert.equal(v.redLine.kind, 3);
  assert.equal(v.card.title, '点击「本机后台」', '标题说的是这次点击');
  assert.equal(v.card.site, '网站 192.168.1.1', '网站一行写的是链接指向的地址');
  assert.equal(v.card.url, '', '地址不出在「目标」一栏：审批详情里有「链接指向」那一行');
  assert.equal(v.target, link);
  // navigate 是真跳转（跳到哪判不了），不查；新标签页链接、下载链接不在这里读，也不查
  assert.equal(judge({ tool: click, args: { ref: '#2', on_same_tab: 'navigate' }, page: page({ target: link }) }).action, 'ask');
  assert.equal(judge({ tool: click, args: { ref: '#2', on_same_tab: 'navigate' }, mode: 'bypassPermissions', page: page({ target: link }) }).action, 'run');
  const blank = el(['新标签页打开'], { tag: 'a', href: INTRANET, sameTabLink: '' });
  assert.equal(judge({ tool: click, args: { ref: '#2' }, page: page({ target: blank }) }).action, 'ask');
  // 页面本身的红线、点击目标的红线都排在链接地址前面
  assert.equal(judge({ tool: click, args: { ref: '#2' }, page: page({ url: CHECKOUT, target: link }) }).redLine.kind, 1);
  const pay = el(['立即支付'], { tag: 'a', href: INTRANET, sameTabLink: INTRANET });
  assert.equal(judge({ tool: click, args: { ref: '#2' }, page: page({ target: pay }) }).redLine.kind, 2);
});

test('批量点击采集：配方会点到的每一个目标都查一遍', () => {
  const collect = byName('extract_click_collect');
  const run = (o = {}, extra = {}) => judge({ tool: collect, args: { recipe: RECIPE }, page: page({ target: recipeTarget(o) }), ...extra });
  assert.equal(run().action, 'ask');
  assert.equal(run({}, { mode: 'bypassPermissions' }).reason, 'bypass-mode');
  const cases = [
    [{ first: { tag: 'button', cues: ['立即支付'] } }, '立即支付'],
    [{ others: [{ tag: 'button', cues: ['详情'] }, { tag: 'button', cues: ['确认订单'] }] }, '确认订单'],
    [{ next: { tag: 'a', cues: ['下一页', '提交订单'] } }, '提交订单'],
  ];
  for (const [o, word] of cases) {
    const v = run(o, { mode: 'bypassPermissions' });
    assert.equal(v.action, 'redline', word);
    assert.equal(v.redLine.kind, 2, word);
    assert.equal(v.card.title, `批量点击采集，会点到「${word}」`, word);
  }
  // 在敏感页面上采集：点的第一个目标写进标题
  const onPage = run({}, { mode: 'bypassPermissions', page: page({ url: CHECKOUT, target: recipeTarget() }) });
  assert.equal(onPage.redLine.kind, 1);
  assert.equal(onPage.card.title, '批量点击采集，会点到「详情」');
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
    assert.deepEqual(judge({ tool: click, args: { ref: '#9' }, mode, page: page({ target }) }), { action: 'ask', target }, mode);
  }
  const auto = [
    ['bypassPermissions', false, 'none', 'bypass-mode'],
    ['default', true, 'none', 'conversation-allowed'],
    ['default', false, 'allow', 'site-allowed'],
    ['acceptEdits', true, 'allow', 'conversation-allowed'],
  ];
  for (const [mode, conversationAllowed, siteState, reason] of auto) {
    const v = judge({ tool: click, args: { ref: '#9' }, mode, conversationAllowed, siteState, page: page({ target }) });
    assert.deepEqual(v, { action: 'run', reason, note: NOTE_TEXT[reason] }, `${mode} ${conversationAllowed} ${siteState}`);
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
  assert.deepEqual(judge({ tool: fetch, args: { url: 'https://example.com/' } }), { action: 'ask', target: undefined });
  assert.equal(judge({ tool: fetch, args: { url: 'https://example.com/' }, mode: 'acceptEdits' }).action, 'ask');
  assert.equal(judge({ tool: fetch, args: { url: 'https://example.com/' }, conversationAllowed: true }).reason, 'conversation-allowed');
});

test('只读工具：直接执行、不带备注；页面敏感、地址是内网、档位是每步审批都不影响', () => {
  for (const name of ['get_current_page', 'get_selection', 'read_tab', 'snapshot_interactive', 'wait_for', 'list_tabs']) {
    for (const mode of MODES) {
      const v = judge({ tool: byName(name), args: { tab_id: 3 }, mode, page: page({ url: LOOPBACK, signals: { ...NONE, password: true } }) });
      assert.deepEqual(v, { action: 'run', reason: 'read-only', note: '' }, `${name} ${mode}`);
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
    assert.deepEqual(v, { action: 'block', reason: 'site-blocked', note: BLOCK_NOTE, message: BLOCK_MESSAGE }, mode);
  }
  // 按参数里的地址算的工具：地址那个网站被禁止
  assert.equal(judge({ tool: byName('open_tab'), args: { url: 'https://blocked.example/x' }, mode: 'bypassPermissions', siteState: 'block' }).action, 'block');
  // 只读工具在禁止的网站上也不执行
  const v = judge({ tool: byName('read_tab'), args: { tab_id: 3 }, siteState: 'block', page: page({ url: 'https://blocked.example/x' }) });
  assert.deepEqual(v, { action: 'block', reason: 'site-blocked', note: BLOCK_NOTE, message: BLOCK_MESSAGE });
  // 写文件、下载不按网站算：传进来网站规则也不算
  for (const [tool, args] of [[byName('download_file'), WRITE_ARGS], [fsTools().find((t) => t.name === 'write_file'), FILE_ARGS]]) {
    assert.equal(judge({ tool, args, siteState: 'block' }).action, 'ask', tool.name);
    assert.equal(judge({ tool, args, siteState: 'allow', mode: 'bypassPermissions' }).reason, 'bypass-mode', tool.name);
  }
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
  assert.deepEqual(v, { action: 'ask', target });
  assert.deepEqual(calls, ['facts:#2', `site:${SHOP}`, 'allowed:click_element', 'mode']);
  // 档位、本对话不再询问、网站规则各自起作用
  assert.deepEqual(await createPermGate(hooks({ getMode: () => 'bypassPermissions' }))({ tool, args }), { action: 'run', reason: 'bypass-mode', note: '自动放行已开启' });
  assert.deepEqual(await createPermGate(hooks({ isAllowed: () => true }))({ tool, args }), { action: 'run', reason: 'conversation-allowed', note: '本对话已允许' });
  assert.deepEqual(await createPermGate(hooks({ getSiteState: async () => 'allow' }))({ tool, args }), { action: 'run', reason: 'site-allowed', note: '已按网站规则自动允许' });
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
  // 闸门自己出了岔子：返回 null，工具循环按「没有结论」走原来的审批
  const bomb = { name: 'click_element', facts: async () => ({ get target() { throw new Error('boom'); } }) };
  assert.equal(await createPermGate({ getMode: BYPASS, isAllowed: () => false, getSiteState: async () => 'none' })({ tool: bomb, args: {} }), null);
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
    assert.deepEqual(v, { action: 'block', reason: 'site-blocked', note: BLOCK_NOTE, message: BLOCK_MESSAGE });
    globalThis.chrome = { storage: store({ 'shop.example.com': { mode: 'allow', updatedAt: 1 } }) };
    // 自动放行排在网站规则前面：换回每步审批才看得出是网站规则放行的
    assert.equal((await createPermGate({ ...hooks, getMode: () => 'default' })({ tool, args: { ref: '#1' } })).reason, 'site-allowed');
  } finally {
    if (had === undefined) delete globalThis.chrome;
    else globalThis.chrome = had;
  }
  const gone = await createPermGate({ ...hooks, isAllowed: () => true })({ tool, args: { ref: '#1' } });
  assert.deepEqual(gone, { action: 'ask', target: el(['下一页']) });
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
  // 工具只收到参数和停止信号，不收到闸门的结论
  assert.deepEqual(Object.keys(runs[0].ctx), ['signal']);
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

test('工具循环 + 闸门：闸门出错或给出不认识的结论，按没有结论算，回到 needsApproval', async () => {
  const gates = [
    async () => { throw new Error('boom'); },
    async () => null,
    async () => undefined,
    async () => ({}),
    async () => ({ action: 'yolo' }),
    async () => 'run',
    async () => 42,
    async () => ({ action: 'RUN', note: 'x' }),
  ];
  const { runs, mk } = toolFactory();
  const tools = [mk('t', { needsApproval: true }), mk('u')];
  const steps = DONE([call('c1', 't'), call('c2', 'u', { msg: 'y' })]);
  const baseline = await loop({ tools, steps, approve: async () => false });
  assert.deepEqual(baseline.results.map((x) => [x.content, x.isError]), [[DENIED, true], ['u-ran', false]]);
  for (const [i, gate] of gates.entries()) {
    const r = await loop({ tools, steps, gate, approve: async () => false });
    assert.deepEqual(r.results.map((x) => [x.content, x.isError]), [[DENIED, true], ['u-ran', false]], `闸门 ${i}`);
  }
});

test('工具循环 + 闸门：每个工具调用都过闸门（只读也算），排在参数校验之后', async () => {
  const asked = [];
  const { mk } = toolFactory();
  const r = await loop({
    tools: [mk('read', { parameters: { type: 'object', properties: {} }, required: undefined, summarize: () => '' }), mk('echo')],
    steps: DONE([call('r1', 'read', {}), call('x1', 'nope'), call('x2', 'echo', {}), call('e1', 'echo', { msg: 'q' })]),
    gate: async ({ tool, args }) => { asked.push(`${tool.name}:${JSON.stringify(args)}`); return null; },
    approve: async () => false,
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
    ['default', false, { action: 'ask', target: el(['下一页']) }],
    ['acceptEdits', false, { action: 'ask', target: el(['下一页']) }],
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
