// 权限判定层的单元测试（node:test，不用浏览器）：src/perm/ 下的五个模块 + 红线识别的样例集。
//   private-address.js   本机 / 内网地址（第 3 类红线）
//   decide.js            网站归一 siteKey、一次工具调用该怎么处理 decide
//   redline.js           红线识别：敏感页面、危险的点击目标、一次操作有没有踩红线
//   sensitive-input.js   敏感输入框识别（第三批要把源码原样嵌进页面脚本，所以另测它自包含）
//   site-rules.js        网站规则的存取（唯一碰 chrome.storage 的：测试往 globalThis.chrome 上装假存储）
//   site-rules-panel.js  设置页面板的纯函数（输入解析 / 最近使用格式化 / 过滤排序，src/options/）
// 样例集在 scripts/fixtures/redline-samples.mjs。标「敏感 / 危险」的必须命中，漏检必须是零；
// 标「普通 / 不危险」的逐条和 PINS 比对——以后改了词表或匹配方法、哪一条结果变了，这里就红。
//
// 用法：
//   node scripts/test-perm-unit.mjs                 只跑测试，不写任何文件
//   node scripts/test-perm-unit.mjs --update-pins   有意改了词表以后，重新生成样例集里的 PINS（会列出哪几条变了）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isPrivateAddress } from '../src/perm/private-address.js';
import { siteKey, decide } from '../src/perm/decide.js';
import { sensitivePage, targetLooksRisky, targetLooksDismissible, detectRedLine } from '../src/perm/redline.js';
import { isSensitiveInput } from '../src/perm/sensitive-input.js';
import * as siteRules from '../src/perm/site-rules.js';
import * as sitePanel from '../src/options/site-rules-panel.js';
import {
  URL_SAMPLES, TEXT_SAMPLES, SIGNAL_SAMPLES, UNDETECTABLE_PAGES, NONE_SIGNALS, PINS,
} from './fixtures/redline-samples.mjs';

const UPDATE = process.argv.includes('--update-pins');
// 重新生成 PINS 的时候不登记测试（只写文件）
const t = UPDATE ? () => {} : test;

// ---------- 小工具 ----------

const moduleSource = (name) => readFileSync(fileURLToPath(new URL(`../src/perm/${name}`, import.meta.url)), 'utf8');
const fixturePath = fileURLToPath(new URL('./fixtures/redline-samples.mjs', import.meta.url));
const same = (a, b) => {
  try {
    assert.deepEqual(a, b);
    return true;
  } catch {
    return false;
  }
};
const byExpect = (rows, want) => rows.filter((s) => s.expect === want);
// sensitivePage 的命中结果写成紧凑的代码：类型/依据/关键词（login/url/login、payment/card），不命中是 null
const hitCode = (hit) => (hit ? [hit.type, hit.by, hit.word].filter(Boolean).join('/') : null);
// 一条网址样例带上它的信号（没写的当「页面上没有敏感输入框」）
const pageHit = (s) => sensitivePage({ url: s.url, signals: s.signals ?? NONE_SIGNALS });
const pageMiss = (s) => sensitivePage({ url: s.url }) === null;
const NO_INPUTS = { password: false, oneCharInputs: 0, otpInputs: 0, cardNumber: false };
const ARTICLE = 'https://developer.mozilla.org/en-US/docs/Web/API/URL';

// ---------- PINS：逐条钉死的结果 ----------

function computePins() {
  const pins = { url: {}, text: {}, signal: {} };
  for (const s of URL_SAMPLES) {
    pins.url[s.id] = [hitCode(sensitivePage({ url: s.url })), hitCode(pageHit(s))];
  }
  for (const s of TEXT_SAMPLES) pins.text[s.id] = targetLooksRisky(s.text);
  for (const s of SIGNAL_SAMPLES) pins.signal[s.id] = hitCode(sensitivePage({ signals: s.signals }));
  return pins;
}

// PINS 这一段的源码。值都先检查过：可以直接放进单引号字符串里
function renderPins(pins) {
  const q = (v) => {
    assert.ok(typeof v === 'string' && v !== '' && !/['\\\r\n]/.test(v), `PINS 里有写不进单引号字符串的值：${JSON.stringify(v)}`);
    return `'${v}'`;
  };
  const val = (v) => (v === null ? 'null' : typeof v === 'boolean' ? String(v) : Array.isArray(v) ? `[${v.map(val).join(', ')}]` : q(v));
  const lines = [
    '// ---- PINS START ----',
    '// 逐条钉死的实际结果：由 scripts/test-perm-unit.mjs --update-pins 生成，不要手改。',
    '// 以后有意改了词表或匹配方法：重新生成，并在提交说明里写清哪几条的结果变了、为什么。',
    '//   网址组  [只看网址的结果, 网址 + 页面信号的结果]',
    '//   文字组  targetLooksRisky 的结果',
    '//   信号组  sensitivePage 的返回值',
    '//   命中写成「类型/依据/关键词」，不命中是 null。类型：login 登录 / verify 验证 / payment 付款；',
    '//   依据：url 网址 / password 密码框 / otp 验证码框 / one-char 单字符输入框 / card 卡号框。',
    'export const PINS = {',
  ];
  for (const [group, rows] of Object.entries(pins)) {
    lines.push(`  ${group}: {`);
    for (const [id, v] of Object.entries(rows)) lines.push(`    ${q(id)}: ${val(v)},`);
    lines.push('  },');
  }
  lines.push('};', '// ---- PINS END ----');
  return lines;
}

// 把样例集里 PINS 起止标记之间的内容换成现在的实际结果，并列出哪几条变了
function updatePins() {
  const src = readFileSync(fixturePath, 'utf8');
  const lines = src.split(/\r?\n/);
  const start = lines.indexOf('// ---- PINS START ----');
  const end = lines.indexOf('// ---- PINS END ----');
  assert.ok(start >= 0 && end > start, '样例集里找不到 PINS 的起止标记（// ---- PINS START ---- / // ---- PINS END ----）');
  const next = computePins();
  writeFileSync(fixturePath, [...lines.slice(0, start), ...renderPins(next), ...lines.slice(end + 1)].join(src.includes('\r\n') ? '\r\n' : '\n'), 'utf8');
  const changes = [];
  for (const group of Object.keys(next)) {
    const ids = [...new Set([...Object.keys(next[group]), ...Object.keys(PINS[group] || {})])];
    for (const id of ids) {
      if (!same(next[group][id], PINS[group]?.[id])) {
        changes.push(`  ${group} ${id}: ${JSON.stringify(PINS[group]?.[id]) ?? '（原来没有）'} → ${JSON.stringify(next[group][id]) ?? '（删掉了）'}`);
      }
    }
  }
  console.log(`已重新生成 PINS：网址组 ${Object.keys(next.url).length} 条、文字组 ${Object.keys(next.text).length} 条、信号组 ${Object.keys(next.signal).length} 条`);
  console.log(changes.length ? `和原来相比变了 ${changes.length} 条：\n${changes.join('\n')}` : '和原来一样，没有结果变化');
}

// 有没有哪一条样例的结果和钉死的不一样了
function checkPins(group) {
  const actual = computePins()[group];
  const pinned = PINS[group] || {};
  const ids = [...new Set([...Object.keys(actual), ...Object.keys(pinned)])];
  const changed = ids.filter((id) => !same(actual[id], pinned[id]));
  assert.deepEqual(
    changed.map((id) => `${id}：PINS 记的是 ${JSON.stringify(pinned[id]) ?? '（没有）'}，现在是 ${JSON.stringify(actual[id]) ?? '（没有）'}`),
    [],
    `有 ${changed.length} 条样例的结果和 PINS 不一样了。有意改的：跑 node scripts/test-perm-unit.mjs --update-pins 重新生成，并在提交说明里写清原因；不是有意的：词表或匹配方法被改坏了`,
  );
}

// ======================================================================
// decide.js：网站归一 siteKey
// ======================================================================

// [输入, 期望, 说明]
const SITE_KEY_CASES = [
  ['https://www.example.com/path?q=1#top', 'example.com', '去掉 www.、路径、查询串、锚点'],
  ['http://example.com', 'example.com', '不带路径'],
  ['https://WWW.Example.COM/', 'example.com', '转小写'],
  ['https://www.example.com.:8443/x', 'example.com', '去掉末尾的点和端口'],
  ['example.com', 'example.com', '没写协议'],
  ['www.Example.com', 'example.com', '没写协议，带 www.'],
  ['example.com:8080', 'example.com', '没写协议，带端口'],
  ['example.com/path', 'example.com', '没写协议，带路径'],
  ['  https://example.com  ', 'example.com', '首尾空格'],
  ['http://localhost:3000/', 'localhost', 'localhost 的不同端口是同一个网站'],
  ['localhost:3000', 'localhost', ''],
  ['localhost', 'localhost', ''],
  ['https://mail.example.com/', 'mail.example.com', '子域名不合并'],
  ['https://www.mail.example.com/', 'mail.example.com', '子域名前面的 www. 也去掉'],
  ['https://example.com.evil.com/', 'example.com.evil.com', '只去开头的 www.，不算「注册域名」'],
  ['http://127.0.0.1:8080/', '127.0.0.1', 'IP 地址'],
  ['192.168.1.5/login', '192.168.1.5', ''],
  ['http://[::1]:3000/', '[::1]', 'IPv6 保留方括号'],
];
const NOT_A_SITE = [
  ['chrome://extensions/', '浏览器内部页'],
  ['about:blank', ''],
  ['chrome-extension://abcdefghijklmnop/sidepanel.html', '扩展自己的页面'],
  ['file:///C:/Users/name/a.html', '本地文件'],
  ['ftp://example.com/', '不是 http / https'],
  ['wss://example.com/socket', ''],
  ['mailto:a@b.c', '有协议头、没有主机'],
  ['javascript:alert(1)', ''],
  ['data:text/html,hi', ''],
  ['tel:10086', '冒号后面是数字，但名字不像主机名'],
  ['intranet:8080', '没有点的名字 + 端口分不清是「协议:路径」还是「主机:端口」，当不是网页（已知限制）'],
  ['http://', '没有主机'],
  ['not a url', '解析不了'],
  ['', '空串'],
  ['   ', '只有空格'],
  [null, ''],
  [undefined, ''],
  [123, ''],
  [{}, ''],
];

t('siteKey：取主机名，去 www.、转小写、去末尾的点、不带端口；子域名不合并', () => {
  for (const [input, want, note] of SITE_KEY_CASES) assert.equal(siteKey(input), want, `${JSON.stringify(input)}${note ? `（${note}）` : ''}`);
});

t('siteKey：不是网页的返回空串', () => {
  for (const [input, note] of NOT_A_SITE) assert.equal(siteKey(input), '', `${JSON.stringify(input)}${note ? `（${note}）` : ''}`);
  // 同一个网站的各种写法归到同一个键（网站规则靠它存取，归得不一致规则就存重或查不到）
  for (const host of ['example.com', 'www.example.com', 'example.com.', 'www.Example.com:443', 'https://example.com/a?b=1#c', 'http://www.example.com:8080/']) {
    assert.equal(siteKey(host), 'example.com', host);
  }
  assert.notEqual(siteKey('http://例子.中国/'), '', '国际化域名也算网页');
});

// ======================================================================
// decide.js：一次工具调用该怎么处理
// ======================================================================

const RED_LINES = [
  [1, { kind: 1, reason: '这个页面的地址里有「login」，像是登录页面，建议你自己操作。' }],
  [2, { kind: 2, reason: '点击目标写着「支付」，像是付款、下单、删除、发送或授权一类的操作，建议你确认后再执行。' }],
  [3, { kind: 3, reason: '这个地址是本机或内网地址，可能连到你电脑或内网里的服务，建议你确认后再打开。' }],
];
const MODES = ['default', 'acceptEdits', 'bypassPermissions'];

t('decide：三种红线 × 三个档位 × 网站没设规则 / 总是允许，18 种组合全是 redline，红线对象原样带出来', () => {
  let combos = 0;
  for (const [, redLine] of RED_LINES) {
    for (const mode of MODES) {
      for (const siteState of ['none', 'allow']) {
        combos++;
        assert.deepEqual(
          decide({ tier: 'write', site: 'example.com', siteState, mode, conversationAllowed: true, fileEdit: true, redLine }),
          { action: 'redline', reason: 'redline', redLine },
          `红线 ${redLine.kind} × ${mode} × ${siteState}`,
        );
      }
    }
  }
  assert.equal(combos, 18);
});

t('decide：网站被禁止 → block，什么档位、什么勾选都不做', () => {
  const cases = [
    ['默认档位', { siteState: 'block' }],
    ['自动放行档位，而且本对话已允许、是写文件', { siteState: 'block', mode: 'bypassPermissions', conversationAllowed: true, fileEdit: true }],
    ['自动接受编辑 + 写文件', { siteState: 'block', mode: 'acceptEdits', fileEdit: true }],
    ['网站被禁和红线同时成立：网站被禁排第一', { siteState: 'block', redLine: RED_LINES[0][1] }],
    ['网站被禁和只读同时成立：网站被禁排第一', { siteState: 'block', tier: 'read' }],
  ];
  for (const [note, facts] of cases) assert.deepEqual(decide(facts), { action: 'block', reason: 'site-blocked' }, note);
});

t('decide：只读工具 → run / read-only，排在红线和自动放行条件前面', () => {
  for (const [note, facts] of [
    ['只读', { tier: 'read' }],
    ['只读 + 自动放行档位：说明是「只读工具」，不是「档位放行」', { tier: 'read', mode: 'bypassPermissions' }],
    ['只读 + 红线：只读不碰红线', { tier: 'read', redLine: RED_LINES[1][1] }],
    ['只读 + 网站总是允许', { tier: 'read', siteState: 'allow' }],
  ]) {
    assert.deepEqual(decide(facts), { action: 'run', reason: 'read-only' }, note);
  }
});

t('decide：四条自动放行的条件，各带稳定的英文原因码', () => {
  const cases = [
    ['bypassPermissions：有副作用的操作直接做', { mode: 'bypassPermissions' }, 'bypass-mode'],
    ['acceptEdits + 写文件 / 改文件', { mode: 'acceptEdits', fileEdit: true }, 'accept-edits'],
    ['本对话不再询问', { conversationAllowed: true }, 'conversation-allowed'],
    ['网站规则「总是允许」', { siteState: 'allow' }, 'site-allowed'],
  ];
  for (const [note, facts, reason] of cases) {
    assert.deepEqual(decide({ tier: 'write', ...facts }), { action: 'run', reason }, note);
    // 原因码是给界面翻文案用的：只认这几个，多一个键都不行
    assert.deepEqual(Object.keys(decide({ tier: 'write', ...facts })), ['action', 'reason'], note);
  }
  assert.deepEqual(decide({ mode: 'acceptEdits', fileEdit: true }), { action: 'run', reason: 'accept-edits' }, '没写 tier 当有副作用');
});

t('decide：没有一条放行条件成立 → ask（不带原因码）', () => {
  const cases = [
    ['什么都没设', {}],
    ['acceptEdits 但不是写文件', { mode: 'acceptEdits', fileEdit: false }],
    ['acceptEdits，没说是不是写文件', { mode: 'acceptEdits' }],
    ['默认档位下的写文件', { mode: 'default', fileEdit: true }],
    ['本对话不再询问是 false', { conversationAllowed: false }],
    ['网站规则没设', { siteState: 'none' }],
  ];
  for (const [note, facts] of cases) assert.deepEqual(decide({ tier: 'write', ...facts }), { action: 'ask' }, note);
});

t('decide：几条放行条件同时成立时，报范围最大的那一条——档位开关 > 本对话不再询问 > 网站规则', () => {
  const cases = [
    ['四条都成立：报档位开关', { mode: 'bypassPermissions', fileEdit: true, conversationAllowed: true, siteState: 'allow' }, 'bypass-mode'],
    ['自动接受编辑 + 本对话不再询问 + 网站规则：报自动接受编辑', { mode: 'acceptEdits', fileEdit: true, conversationAllowed: true, siteState: 'allow' }, 'accept-edits'],
    ['本对话不再询问 + 网站规则：报本对话不再询问', { conversationAllowed: true, siteState: 'allow' }, 'conversation-allowed'],
    ['自动接受编辑但不是写文件，本对话已允许、网站总是允许：落到本对话不再询问', { mode: 'acceptEdits', conversationAllowed: true, siteState: 'allow' }, 'conversation-allowed'],
  ];
  for (const [note, facts, reason] of cases) assert.deepEqual(decide({ tier: 'write', ...facts }), { action: 'run', reason }, note);
});

t('decide：缺字段、不认识的值，一律按最保守的算', () => {
  for (const facts of [undefined, null, {}, 'write', 42]) assert.deepEqual(decide(facts), { action: 'ask' }, `decide(${JSON.stringify(facts) ?? 'undefined'})`);
  const cases = [
    ['档位不认识：当 default，问', { mode: 'yolo' }, { action: 'ask' }],
    ['档位大小写不对：当 default，问', { mode: 'BYPASSPERMISSIONS' }, { action: 'ask' }],
    ['tier 不认识：当有副作用', { tier: 'readonly', mode: 'acceptEdits', fileEdit: true }, { action: 'run', reason: 'accept-edits' }],
    ['网站规则不认识：当没设', { siteState: 'maybe', mode: 'default' }, { action: 'ask' }],
    ['网站规则不认识 + 红线：红线照样拦', { siteState: 'maybe', redLine: RED_LINES[2][1] }, { action: 'redline', reason: 'redline', redLine: RED_LINES[2][1] }],
    ['fileEdit 是 "true" 字符串：不算', { mode: 'acceptEdits', fileEdit: 'true' }, { action: 'ask' }],
    ['conversationAllowed 是 1：不算', { conversationAllowed: 1 }, { action: 'ask' }],
    ['redLine 是个空对象：只要不是空值就当有红线', { redLine: {}, mode: 'bypassPermissions' }, { action: 'redline', reason: 'redline', redLine: {} }],
  ];
  for (const [note, facts, want] of cases) assert.deepEqual(decide(facts), want, note);
});

t('decide：判定的先后——网站被禁 > 只读 > 红线 > 自动放行 > 问', () => {
  // 什么都成立时按最前面的判；一步一步去掉它，结果才落到下一种动作
  const all = { site: 'example.com', siteState: 'block', tier: 'read', redLine: RED_LINES[0][1], mode: 'bypassPermissions', conversationAllowed: true };
  const steps = [
    ['网站被禁排第一', all, { action: 'block', reason: 'site-blocked' }],
    ['去掉「网站被禁」：只读直接做', { ...all, siteState: 'none' }, { action: 'run', reason: 'read-only' }],
    ['再去掉只读：红线拦住，自动放行档位也绕不过', { ...all, siteState: 'none', tier: 'write' }, { action: 'redline', reason: 'redline', redLine: RED_LINES[0][1] }],
    ['再去掉红线：档位开关放行', { ...all, siteState: 'none', tier: 'write', redLine: null }, { action: 'run', reason: 'bypass-mode' }],
    ['再关掉档位开关：本对话不再询问放行', { ...all, siteState: 'none', tier: 'write', redLine: null, mode: 'default' }, { action: 'run', reason: 'conversation-allowed' }],
    ['再取消勾选：问', { ...all, siteState: 'none', tier: 'write', redLine: null, mode: 'default', conversationAllowed: false }, { action: 'ask' }],
  ];
  for (const [note, facts, want] of steps) assert.deepEqual(decide(facts), want, note);
});

t('decide：本机 / 内网的网站不吃网站规则「总是允许」（PS-4，存量规则当没设规则算）；「禁止」照常生效', () => {
  // sitePrivate 是接线层用完整网址过 isPrivateAddress 算出来的（runtime.judge）。decide 自己不判私网：
  // siteKey 归一后没有协议和端口，http://wiki/ 剩下裸名 wiki，按 site 判会漏——所以这里三种代表都按
  // sitePrivate: true 走，与真实网址形态的对应关系在 test-perm-runtime-unit.mjs 里钉
  const PRIVATE = [
    ['127.0.0.1 带端口（http://127.0.0.1:8080/）', '127.0.0.1'],
    ['192.168.x 内网段（http://192.168.1.5/）', '192.168.1.5'],
    ['裸名内网（http://wiki/，siteKey 只剩 wiki）', 'wiki'],
  ];
  for (const [note, site] of PRIVATE) {
    const base = { site, sitePrivate: true, mode: 'default' };
    // 总是允许 + 有副作用的操作：当没设规则算，问（存量规则也一样——判定层只看当前事实）
    assert.deepEqual(decide({ ...base, tier: 'write', siteState: 'allow' }), { action: 'ask' }, `总是允许失效：${note}`);
    // 禁止照常生效：更严的规则不放松
    assert.deepEqual(decide({ ...base, tier: 'write', siteState: 'block' }), { action: 'block', reason: 'site-blocked' }, `禁止照常：${note}`);
    // 只读照常直接做（判定次序不变：只读排在一切自动放行前面）
    assert.deepEqual(decide({ ...base, tier: 'read', siteState: 'allow' }), { action: 'run', reason: 'read-only' }, `只读不受影响：${note}`);
    // 红线照常拦：类 3（目标链接指向本机另一端口）排在一切自动放行前面，总是允许绕不过
    assert.deepEqual(decide({ ...base, tier: 'write', siteState: 'allow', redLine: RED_LINES[2][1] }),
      { action: 'redline', reason: 'redline', redLine: RED_LINES[2][1] }, `红线照常：${note}`);
    // 档位开关和「本对话不再询问」不是网站规则，不在本轮范围：照旧生效
    assert.deepEqual(decide({ ...base, tier: 'write', siteState: 'allow', conversationAllowed: true }),
      { action: 'run', reason: 'conversation-allowed' }, `本对话不再询问不受影响：${note}`);
    assert.deepEqual(decide({ ...base, tier: 'write', siteState: 'allow', mode: 'bypassPermissions' }),
      { action: 'run', reason: 'bypass-mode' }, `自动放行档位不受影响：${note}`);
  }
  // 外部网站不受影响：总是允许照旧直接放行（带不带 sitePrivate: false 都一样）
  assert.deepEqual(decide({ site: 'vela.test', siteState: 'allow', mode: 'default', tier: 'write' }), { action: 'run', reason: 'site-allowed' });
  assert.deepEqual(decide({ site: 'vela.test', siteState: 'allow', sitePrivate: false, mode: 'default', tier: 'write' }), { action: 'run', reason: 'site-allowed' });
  // sitePrivate 缺省 / 不是 true：不生效——decide 不从 site 猜私网，判错了老实调用方会跟着错
  assert.deepEqual(decide({ site: '127.0.0.1', siteState: 'allow', mode: 'default', tier: 'write' }), { action: 'run', reason: 'site-allowed' });
});

// ======================================================================
// private-address.js：本机 / 内网地址
// ======================================================================

// 每个网段的边界：[网段, 网段内第一个, 网段内最后一个, 网段外紧挨着的前一个, 紧挨着的后一个]
const V4_BOUNDARIES = [
  ['0.0.0.0/8', '0.0.0.0', '0.255.255.255', null, '1.0.0.0'],
  ['10.0.0.0/8', '10.0.0.0', '10.255.255.255', '9.255.255.255', '11.0.0.0'],
  ['100.64.0.0/10', '100.64.0.0', '100.127.255.255', '100.63.255.255', '100.128.0.0'],
  ['127.0.0.0/8', '127.0.0.0', '127.255.255.255', '126.255.255.255', '128.0.0.0'],
  ['169.254.0.0/16', '169.254.0.0', '169.254.255.255', '169.253.255.255', '169.255.0.0'],
  ['172.16.0.0/12', '172.16.0.0', '172.31.255.255', '172.15.255.255', '172.32.0.0'],
  ['192.168.0.0/16', '192.168.0.0', '192.168.255.255', '192.167.255.255', '192.169.0.0'],
];
const V4_INSIDE = [
  ['10.0.0.5', '10.255.255.255', 'https://user:pw@10.0.0.5:8443/x'],
  ['100.64.0.1', '100.127.255.254'],
  ['127.0.0.1', 'http://127.0.0.1:3000/api', 'http://127.0.0.1/', 'https://127.0.0.1:8443/admin?x=1'],
  ['169.254.169.254', 'http://169.254.169.254/latest/meta-data/'],
  ['172.16.0.1', '172.31.255.255'],
  ['192.168.1.1', 'http://192.168.0.1:8080/', '192.168.0.1'],
];
const V4_OUTSIDE = ['9.255.255.255', '11.0.0.1', '100.63.255.255', '100.128.0.1', '126.255.255.255', '128.0.0.1', '169.253.255.255', '169.255.0.1', '172.15.255.255', '172.32.0.1', '192.167.1.1', '192.169.1.1', '8.8.8.8', '1.1.1.1', '203.0.113.10', 'http://8.8.8.8:53/', 'https://172.32.0.1:8080/'];

t('isPrivateAddress：七个 IPv4 网段，每个网段的头、尾命中，紧挨着的前后两个地址不命中', () => {
  for (const [range, first, last, before, after] of V4_BOUNDARIES) {
    assert.equal(isPrivateAddress(first), true, `${range} 的第一个地址 ${first}`);
    assert.equal(isPrivateAddress(last), true, `${range} 的最后一个地址 ${last}`);
    assert.equal(isPrivateAddress(`http://${first}/`), true, `${range} 写成网址`);
    if (before) assert.equal(isPrivateAddress(before), false, `${range} 前面紧挨着的地址 ${before}`);
    assert.equal(isPrivateAddress(after), false, `${range} 后面紧挨着的地址 ${after}`);
    assert.equal(isPrivateAddress(`http://${after}:8080/`), false, `${range} 后面紧挨着的地址写成网址`);
  }
});

t('isPrivateAddress：网段里的地址写成网址、带用户信息、带端口都命中；网段外的不命中', () => {
  for (const input of V4_INSIDE.flat()) assert.equal(isPrivateAddress(input), true, input);
  for (const input of V4_OUTSIDE) assert.equal(isPrivateAddress(input), false, input);
});

t('isPrivateAddress：同一个地址的十进制、十六进制、八进制、缩写写法（浏览器连的都是同一台机器）', () => {
  const loopback = ['http://2130706433/', 'http://0x7f000001/', 'http://0x7f.0.0.1/', 'http://0177.0.0.1/', 'http://127.1/', 'http://0x7f.1/', 'http://127.0.1/', 'http://017700000001/', '127.1', '0x7f000001', '2130706433', 'http://0x7f000001:3000/', 'http://user@0x7f000001/'];
  const ten = ['http://167772161/', 'http://0x0a000001/', 'http://10.1/', 'http://012.0.0.1/'];
  const cgnat = ['http://0x64400001/', 'http://100.64.1/', '1681915905'];
  const linkLocal = ['http://0xa9fe0101/', 'http://169.254.1/', 'http://169.254.1.1/', '2851995905'];
  const outside = ['http://0x08080808/', 'http://134744072/', 'http://0x0b000001/', 'http://256.1.1.1/', 'http://1.2.3.4.5/', 'http://0x7f000001.example.com/'];
  for (const input of [...loopback, ...ten, ...cgnat, ...linkLocal]) assert.equal(isPrivateAddress(input), true, input);
  for (const input of outside) assert.equal(isPrivateAddress(input), false, input);
});

// 差分测试用：独立于被测文件再写一份网段表（起止整数，含两端）和「按 URL 标准取主机」的参照
const V4_RANGE_INTS = [
  [0x00000000, 0x00ffffff], [0x0a000000, 0x0affffff], [0x64400000, 0x647fffff], [0x7f000000, 0x7fffffff],
  [0xa9fe0000, 0xa9feffff], [0xac100000, 0xac1fffff], [0xc0a80000, 0xc0a8ffff],
];
const toInt = (dotted) => dotted.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
// 同一个整数地址的各种写法
function v4Forms(n) {
  const a = n >>> 24;
  const b = (n >>> 16) & 255;
  const c = (n >>> 8) & 255;
  const d = n & 255;
  return [
    `${a}.${b}.${c}.${d}`, String(n), `0x${n.toString(16)}`, `0${n.toString(8)}`,
    `${a}.${n - a * 2 ** 24}`, `${a}.${b}.${n - (a * 256 + b) * 65536}`,
    `0x${a.toString(16)}.0x${b.toString(16)}.0x${c.toString(16)}.0x${d.toString(16)}`,
    `0${a.toString(8)}.0${b.toString(8)}.0${c.toString(8)}.0${d.toString(8)}`,
    `${a}.${b}.${c}.${d}:8080`, `http://${a}.${b}.${c}.${d}:8080/x`, `https://user:pw@${a}.${b}.${c}.${d}/`,
  ];
}

t('isPrivateAddress：差分——七个网段的全部边界地址 × 十一种写法，和 Node 自带的网址解析 + 独立网段表逐个对', () => {
  let checked = 0;
  const ints = new Set([8, 0xffffffff, 0x08080808, 0x01010101, 0xc633640a]);
  for (const [lo, hi] of V4_RANGE_INTS) for (const n of [lo - 1, lo, hi, hi + 1]) if (n >= 0 && n <= 0xffffffff) ints.add(n);
  for (const n of ints) {
    const expected = V4_RANGE_INTS.some(([lo, hi]) => n >= lo && n <= hi);
    for (const form of v4Forms(n)) {
      // 先自查测试用例：这个写法在 Node 的网址解析里连的就是 n（不然是这条用例写错了，不是被测代码的问题）
      const auth = form.includes('://') ? form.slice(form.indexOf('://') + 3).split('/')[0].split('@').pop() : form.split('/')[0];
      const host = new URL(`http://${auth}`).hostname;
      assert.match(host, /^\d+\.\d+\.\d+\.\d+$/, `${form} 没被网址解析当成 IPv4`);
      assert.equal(toInt(host), n, `${form} 被网址解析成了 ${host}`);
      assert.equal(isPrivateAddress(form), expected, `${form}（应当${expected ? '' : '不'}命中）`);
      checked++;
    }
  }
  assert.equal(checked, ints.size * 11, '每个地址十一种写法都要对到');
  assert.equal(ints.size, 32, `网段边界加几个公网地址应当是 32 个，现在是 ${ints.size}`);
});

const IPV6_PRIVATE = ['::1', '[::1]', 'http://[::1]:3000/', '[::1]:8080', '::', '[::]', 'http://[::]/', 'fe80::1', 'http://[fe80::1]:8080/', '[fe80::1%eth0]', 'fc00::1', 'fd12:3456:789a::1', 'http://[fd00::1]:8080/', 'fe80::1%eth0', 'http://[fe80::1%25eth0]:80/', '::ffff:192.168.1.7', '::ffff:7f00:1', 'http://[::ffff:10.0.0.1]/', '0:0:0:0:0:0:0:1'];
const IPV6_PUBLIC = ['2001:db8::1', '[2001:4860:4860::8888]', 'http://[2001:db8::1]:8080/', '2606:4700::1111', '::ffff:8.8.8.8', '::ffff:808:808', '::2', '2001::1', 'fbff::1', 'fe00::1', 'fec0::1', 'fd', 'fe80'];

t('isPrivateAddress：IPv6 的回环、唯一本地（fc00::/7）、链路本地（fe80::/10）、IPv4 映射地址命中，公网地址不命中', () => {
  for (const input of IPV6_PRIVATE) assert.equal(isPrivateAddress(input), true, input);
  for (const input of IPV6_PUBLIC) assert.equal(isPrivateAddress(input), false, input);
});

// 带网页协议头、主机名不带点的网址 × 五个协议 × 几种尾巴：参照只认 Node 自带的网址解析——取出来的主机名没有点的算内网。
// 独立于被测文件自己的拆主机逻辑；带点的公网域名也放进去对（不能顺手把带点的也算了）
const DOTLESS_DIFF_HOSTS = ['wiki', 'gitlab', 'nas', 'intranet', 'WIKI', 'xn--fiqs8s', 'nas-01', 'wiki2'];
const DOTLESS_DIFF_DOTTED = ['example.com', 'www.example.com', 'example.museum', 'home.arpa'];
const DOTLESS_DIFF_TAILS = ['/', ':5000/', '/x', '/x?y=1#z'];

t('isPrivateAddress：差分——不带点的主机名 × 五个网页协议 × 四种尾巴，和 Node 自带的网址解析逐个对（含 http://wiki/）', () => {
  let checked = 0;
  const hosts = [...DOTLESS_DIFF_HOSTS.map((h) => [h, true]), ...DOTLESS_DIFF_DOTTED.map((h) => [h, false])];
  for (const scheme of ['http', 'https', 'ws', 'wss', 'ftp']) {
    for (const [host, expected] of hosts) {
      for (const tail of DOTLESS_DIFF_TAILS) {
        const url = `${scheme}://${host}${tail}`;
        // 先自查测试用例：Node 解析出来的主机名就是写上去的那个，带不带点和预期一致
        const hostname = new URL(url).hostname;
        assert.equal(hostname, host.toLowerCase(), `${url} 被网址解析成了别的主机 ${hostname}`);
        assert.equal(!hostname.includes('.'), expected, `${url}：这条用例的预期和「主机名带不带点」对不上`);
        assert.equal(isPrivateAddress(url), expected, `${url}（主机名没有点，应当${expected ? '' : '不'}命中）`);
        checked++;
      }
    }
  }
  assert.equal(checked, 5 * hosts.length * DOTLESS_DIFF_TAILS.length, '每个协议 × 每个主机 × 每种尾巴都要对到');
});

// 这一轮新认的写法。左边算内网，右边不算——每一条都是「差一点就是另一种写法」的对照
const DOTLESS_WEB_PRIVATE = ['http://wiki/', 'https://gitlab/', 'http://nas:5000/', 'http://intranet/x', 'ws://intranet/socket', 'wss://push/stream', 'ftp://files/', 'HTTP://WIKI/', 'http://wiki./', 'http://user@wiki/', 'http://wiki\\@example.com/', 'http://127.0.0.1\\@example.com/'];
const BARE_NAMES_PUBLIC = ['wiki', 'nas', 'src/index.js', 'README.md', 'wiki/index', 'wiki:5000', 'local', 'internal', '/wiki/', '/docs/share'];
const OTHER_SCHEMES_PUBLIC = ['chrome://extensions/', 'mailto:someone@example.com', 'javascript:alert(1)', 'about:blank', 'data:text/html,hi', 'smb://nas/share', 'ssh://gitlab/repo', 'custom://host/path'];
const SHARE_PATHS_PRIVATE = ['\\\\file-server\\docs', '//nas/share', 'file://file-server/docs', '\\\\file-server.example.com\\docs', '//files.example.com/share', 'file://file-server.example.com/docs', 'file:\\\\server\\share', '\\\\localhost\\c$', '\\\\192.168.1.9\\share', 'file://192.168.1.9/share'];
const SHARE_PATHS_PUBLIC = ['file:///C:/Users/name/a.txt', 'file://C:/Users/name/a.txt', 'file://C|/x', 'file:////server/share', 'C:\\Users\\name\\file.txt', '\\\\?\\C:\\x'];

t('isPrivateAddress：带网页协议头、主机名不带点的算内网（http://wiki/、https://gitlab/、http://nas:5000/）；带点的公网域名不算', () => {
  for (const input of DOTLESS_WEB_PRIVATE) assert.equal(isPrivateAddress(input), true, input);
  for (const input of ['http://wiki.example.com/', 'https://gitlab.example.com/', 'http://nas.example.com:5000/', 'ftp://files.example.com/']) {
    assert.equal(isPrivateAddress(input), false, input);
  }
});

t('isPrivateAddress：不带协议头的裸名字不猜——wiki、nas、src/index.js、README.md 都不算（可能是文件路径或普通词，调用方会传完整网址）', () => {
  for (const input of BARE_NAMES_PUBLIC) assert.equal(isPrivateAddress(input), false, input);
});

t('isPrivateAddress：不是网页的协议不受影响——chrome://、mailto:、smb://、ssh:// 这些后面不带点的主机名不算', () => {
  for (const input of OTHER_SCHEMES_PUBLIC) assert.equal(isPrivateAddress(input), false, input);
});

t('isPrivateAddress：同一个名字，带不带网页协议头结论不同', () => {
  for (const name of ['wiki', 'gitlab', 'nas', 'intranet']) {
    assert.equal(isPrivateAddress(name), false, name);
    assert.equal(isPrivateAddress(`${name}:5000`), false, `${name}:5000`);
    assert.equal(isPrivateAddress(`${name}/x`), false, `${name}/x`);
    assert.equal(isPrivateAddress(`http://${name}/`), true, `http://${name}/`);
  }
});

const NAME_PRIVATE = ['localhost', 'http://localhost:3000/', 'localhost:3000', 'http://foo.localhost:5173/', 'http://LOCALHOST/', 'http://localhost.:3000/', 'http://app.local/', 'printer.local', 'http://printer.local:631/', 'http://server.internal/', 'http://nas.home.arpa/', 'http://example.local./', 'http://localhost:3000/admin?x=1#y'];
const NAME_PUBLIC = ['notlocalhost.com', 'http://localhost.example.com/', 'example.com', 'https://www.google.com/', 'https://github.com/user?tab=1', 'internal.example.com', 'localmachine', 'localhosts', 'http://home.arpa/'];

t('isPrivateAddress：主机名只看后缀——localhost、*.local、*.internal、*.home.arpa 命中；普通域名不命中（后缀不带头上的点、又不带网页协议头的 local、internal 不算，见上一组）', () => {
  for (const input of NAME_PRIVATE) assert.equal(isPrivateAddress(input), true, input);
  for (const input of NAME_PUBLIC) assert.equal(isPrivateAddress(input), false, input);
});

t('isPrivateAddress：带用户信息的，最后一个 @ 后面才是主机', () => {
  const cases = [
    ['http://example.com@192.168.1.1/', true, '看着像 example.com，实际连内网'],
    ['http://127.0.0.1@example.com/', false, '用户信息是内网地址，主机是 example.com'],
    ['https://user:pw@10.0.0.5:8443/x', true, ''],
    ['https://user:pw@example.com/', false, ''],
    ['http://evil.com\\@192.168.1.1/', false, '特殊协议里反斜杠截断主机：浏览器连的是 evil.com（公网），不该按内网拦'],
  ];
  for (const [input, want, note] of cases) assert.equal(isPrivateAddress(input), want, `${input}${note ? `（${note}）` : ''}`);
  assert.equal(isPrivateAddress('http://127.0.0.1\\@example.com/'), true, '反过来：反斜杠前面是内网地址，浏览器连的就是它');
  assert.equal(isPrivateAddress('http://127%2e0%2e0%2e1/'), true, '主机里的百分号编码先解码');
});

t('isPrivateAddress：Windows 共享路径一律算内网，主机名带不带点都算（\\\\主机\\共享、//主机/共享、file://主机/…）', () => {
  for (const input of SHARE_PATHS_PRIVATE) assert.equal(isPrivateAddress(input), true, input);
});

t('isPrivateAddress：file 网址里没有主机的不算（file:///C:/x 后面全是路径；盘符写在主机位置的，浏览器也当成本地文件）', () => {
  for (const input of SHARE_PATHS_PUBLIC) assert.equal(isPrivateAddress(input), false, input);
});

t('isPrivateAddress：//主机/… 一律按共享路径算——和协议相对地址长得一样分不开，主机是公网域名也算（宁可多问）', () => {
  for (const input of ['//cdn.example.com/x', '//example.com/path']) assert.equal(isPrivateAddress(input), true, input);
});

t('isPrivateAddress：拆不出主机的输入不命中（空值、非网址、本地盘符路径、夹着空格的一串文字）', () => {
  const cases = [null, undefined, 42, {}, '', '   ', 'mailto:a@b.c', 'javascript:alert(1)', 'about:blank', 'C:\\Users\\name\\file.txt', 'data:text/html,hi', '先打开 http://192.168.1.1 再说', '192.168.1.1 是网关', '请访问 127.0.0.1'];
  for (const input of cases) assert.equal(isPrivateAddress(input), false, `${JSON.stringify(input) ?? String(input)}`);
  // 包着地址的引号 / 括号、句尾标点要去掉再认
  for (const input of ['"127.0.0.1"', "'localhost:3000'", '(192.168.1.1)', '<http://10.0.0.1/>', '127.0.0.1.', 'localhost:3000,']) {
    assert.equal(isPrivateAddress(input), true, input);
  }
});

// ======================================================================
// sensitive-input.js：敏感输入框
// ======================================================================

const ZH_INPUT_WORDS = ['密码', '验证码', '动态码', '校验码', '短信码', '卡号', '银行卡', '信用卡', '安全码', '有效期'];
const AUTOCOMPLETE_WORDS = ['current-password', 'new-password', 'cc-number', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-csc', 'one-time-code'];

// [说明, 属性, 敏感？]
const SENSITIVE_INPUT_CASES = [
  // 1. 类型是密码
  ['type=password', { type: 'password' }, true],
  ['type 大小写、首尾空格', { type: ' Password ' }, true],
  ['普通文本框', { type: 'text' }, false],
  ['搜索框', { type: 'search' }, false],
  // 2. 自动填充提示
  ...AUTOCOMPLETE_WORDS.map((w) => [`autocomplete=${w}`, { autocomplete: w }, true]),
  ['提示分好几段，最后一段才是字段类型', { autocomplete: 'section-cc shipping cc-number' }, true],
  ['提示大小写', { autocomplete: 'One-Time-Code' }, true],
  ['autocomplete=username', { autocomplete: 'username' }, false],
  ['autocomplete=email', { autocomplete: 'email' }, false],
  ['autocomplete=cc-name（持卡人姓名，不敏感）', { autocomplete: 'cc-name' }, false],
  ['autocomplete=cc-additional-name', { autocomplete: 'cc-additional-name' }, false],
  ['autocomplete=off', { autocomplete: 'off' }, false],
  ['autocomplete=new（不是 new-password）', { autocomplete: 'new' }, false],
  // 3. 字段名、id、提示文字、无障碍标签、关联标签
  ...ZH_INPUT_WORDS.map((w) => [`中文标签：请输入${w}`, { label: `请输入${w}` }, true]),
  ...['name', 'id', 'placeholder', 'ariaLabel', 'label'].map((field) => [`password 写在 ${field} 里`, { [field]: 'password' }, true]),
  ['name 里带连字符', { name: 'user-password' }, true],
  ['name 里带下划线', { name: 'login_password' }, true],
  ['驼峰连写', { name: 'loginPassword' }, true],
  ['字母和数字的边界', { name: 'password1' }, true],
  ['全大写的下划线写法', { id: 'USER_PASSWORD' }, true],
  ['passcode', { name: 'passcode' }, true],
  ['placeholder=Enter your passcode', { placeholder: 'Enter your passcode' }, true],
  ['id=otp', { id: 'otp' }, true],
  ['placeholder=Enter OTP', { placeholder: 'Enter OTP' }, true],
  ['label=Verification code', { label: 'Verification code' }, true],
  ['placeholder=Security code', { placeholder: 'Security code' }, true],
  ['aria-label=CVV', { ariaLabel: 'CVV' }, true],
  ['name=cvc', { name: 'cvc' }, true],
  ['name=card_number', { name: 'card_number' }, true],
  ['name=cardNumber', { name: 'cardNumber' }, true],
  ['placeholder=Card number', { placeholder: 'Card number' }, true],
  ['name=cc-expiry', { name: 'cc-expiry' }, true],
  ['中文：短信验证码', { placeholder: '短信验证码' }, true],
  ['中文：卡背面安全码', { label: '卡背面安全码' }, true],
  ['中文里只有「码」', { name: '编码' }, false],
  ['name=username', { name: 'username' }, false],
  ['邮箱框', { name: 'email', id: 'email', placeholder: 'Email address', autocomplete: 'email' }, false],
  ['只有 verification 没有 code', { name: 'verification' }, false],
  ['只有 card 没有 number', { name: 'card' }, false],
  ['只有 security 没有 code', { name: 'security' }, false],
  ['词组分散在两个字段里不算', { name: 'card', placeholder: 'Number of items' }, false],
  ['「密码」在更长的词里也算（中文按包含算）', { name: '密码管理器' }, true],
  // 4. 值的形态
  ['卡号带空格', { value: '4242 4242 4242 4242' }, true],
  ['卡号带横线', { value: '4242-4242-4242-4242' }, true],
  ['19 位的银联卡号', { value: '622202020011223344' }, true],
  ['13 位', { value: '1234567890123' }, true],
  ['验证码：6 位、只收数字、长度上限 6', { value: '123456', type: 'number', maxlength: 6 }, true],
  ['验证码：inputmode=numeric', { value: '123456', inputmode: 'numeric', maxlength: '6' }, true],
  ['验证码：pattern=[0-9]*', { value: '123456', pattern: '[0-9]*', maxlength: 6 }, true],
  ['验证码：pattern=^\\d{4}$', { value: '1234', pattern: '^\\d{4}$', maxlength: 4 }, true],
  ['4 位支付密码', { value: '1234', type: 'number', maxlength: 4 }, true],
  ['8 位', { value: '12345678', type: 'number', maxlength: 8 }, true],
  ['12 位数字（不像卡号也不像验证码）', { value: '123456789012' }, false],
  ['6 位数字但没说只收数字', { value: '123456', maxlength: 6 }, false],
  ['6 位数字、只收数字、但没有长度上限', { value: '123456', type: 'number' }, false],
  ['6 位数字、只收数字、长度上限 20', { value: '123456', type: 'number', maxlength: 20 }, false],
  ['长度上限写得不合法', { value: '123456', type: 'number', maxlength: 'abc' }, false],
  ['5 位数字、type=tel（电话号码输入框也是 tel，只写 tel 不算只收数字）', { value: '12345', type: 'tel', maxlength: 5 }, false],
  ['3 位（不到 4 位）', { value: '123', type: 'number', maxlength: 3 }, false],
  ['9 位（超过 8 位）', { value: '123456789', type: 'number', maxlength: 9 }, false],
  ['20 位（超过 19 位）', { value: '12345678901234567890' }, false],
  ['带字母', { value: '4242424242424242a' }, false],
  ['pattern 描述的不是纯数字', { value: '123456', pattern: '[a-z0-9]*', maxlength: 6 }, false],
  ['空的值', { value: '', type: 'number', maxlength: 6 }, false],
  // 整体的常见输入框：都不该误伤
  ['搜索框（值里带着 password 这个词也不算）', { type: 'search', name: 'q', placeholder: 'Search', value: 'login password' }, false],
  ['用户名框', { type: 'text', name: 'username', id: 'username', placeholder: 'Username or email', autocomplete: 'username', value: 'alice' }, false],
  ['邮箱框', { type: 'email', name: 'email', autocomplete: 'email', value: 'a@b.c' }, false],
  ['手机号', { type: 'tel', name: 'phone', placeholder: '手机号', value: '138 0013 8000', maxlength: 11 }, false],
  ['数量', { type: 'number', name: 'quantity', value: '5', maxlength: 3 }, false],
  // 不是对象
  ['null', null, false],
  ['undefined', undefined, false],
  ['字符串', 'password', false],
  ['数字', 123, false],
  ['空对象', {}, false],
];

t('isSensitiveInput：密码框、验证码框、银行卡号框判敏感，普通输入框不误伤（四条规则的正反例）', () => {
  for (const [note, attrs, sensitive] of SENSITIVE_INPUT_CASES) assert.equal(isSensitiveInput(attrs), sensitive, note);
});

t('isSensitiveInput：四条规则各管各的，任何一条成立就是', () => {
  // 1. 类型是密码——别的什么都没有
  assert.equal(isSensitiveInput({ type: 'password' }), true);
  // 2. 自动填充提示
  assert.equal(isSensitiveInput({ autocomplete: 'one-time-code' }), true);
  // 3. 字段名 / id / 提示文字 / 标签
  assert.equal(isSensitiveInput({ name: 'password' }), true);
  assert.equal(isSensitiveInput({ id: 'otp' }), true);
  assert.equal(isSensitiveInput({ placeholder: '请输入验证码' }), true);
  assert.equal(isSensitiveInput({ ariaLabel: '卡号' }), true);
  assert.equal(isSensitiveInput({ label: '银行卡号' }), true);
  // 4. 值
  assert.equal(isSensitiveInput({ value: '4111 1111 1111 1111' }), true);
  assert.equal(isSensitiveInput({ value: '123456', type: 'number', maxlength: 6 }), true);
});

t('isSensitiveInput：文件自包含——只有这一个导出函数，不 import、不引用模块外面的任何东西', () => {
  // 第三批要把这个文件的源码原样嵌进页面脚本：多一个导出、多一个 import，嵌进去就跑不起来或者串味
  const src = moduleSource('sensitive-input.js');
  assert.equal((src.match(/^export\s+/gm) || []).length, 1, '只能有一个 export');
  assert.match(src, /^export function isSensitiveInput\(/m, '导出的就是 isSensitiveInput');
  assert.doesNotMatch(src, /^\s*import\b/m, '不能 import');
  for (const name of ['window', 'document', 'chrome', 'globalThis', 'localStorage', 'sessionStorage', 'indexedDB', 'navigator', 'fetch', 'require', 'process', 'module']) {
    assert.doesNotMatch(src, new RegExp(`\\b${name}\\b`), `源码里出现了 ${name}（嵌进页面脚本以后指向的东西不一样）`);
  }
  // 把常见的全局名都遮成 undefined 再求值：函数体里只要用到外面的东西，这里就会露出 TypeError
  const globals = ['window', 'document', 'chrome', 'globalThis', 'localStorage', 'sessionStorage', 'indexedDB', 'navigator', 'fetch', 'self'];
  const embedded = new Function(...globals, `${src.replace(/^export\s+/m, '')}\nreturn isSensitiveInput;`)(...globals.map(() => undefined));
  assert.equal(typeof embedded, 'function');
  for (const [note, attrs, sensitive] of SENSITIVE_INPUT_CASES) assert.equal(embedded(attrs), sensitive, `嵌进去以后：${note}`);
  // 不返回 Promise、不改变传进来的对象
  const attrs = { type: 'password', value: 'x' };
  const copy = { ...attrs };
  assert.equal(embedded(attrs), true);
  assert.deepEqual(attrs, copy);
});

// ======================================================================
// redline.js：敏感页面——网址规则
// ======================================================================

// 约定给的初始关键词：[路径里的一段, 归为哪一类]
const INITIAL_URL_WORDS = [
  ['login', 'login'], ['sign-in', 'login'], ['signin', 'login'], ['auth', 'login'], ['oauth', 'login'],
  ['2fa', 'verify'], ['otp', 'verify'], ['verify', 'verify'], ['verification', 'verify'], ['challenge', 'verify'],
  ['checkout', 'payment'], ['payment', 'payment'], ['pay', 'payment'],
  ['登录', 'login'], ['支付', 'payment'], ['付款', 'payment'], ['结账', 'payment'], ['验证码', 'verify'],
];
// 调参以后加进词表的词和写法
const EXTRA_URL_HITS = [
  ['log-in', 'login'], ['logon', 'login'], ['password', 'login'], ['authorize', 'login'], ['authorise', 'login'],
  ['two-factor', 'verify'], ['twofactor', 'verify'], ['mfa', 'verify'], ['verified', 'verify'],
  ['buy', 'payment'], ['donate', 'payment'], ['密码', 'login'],
];
// [路径, 类型, 说明]：同一个词的各种写法
const URL_FORMS = [
  ['/ServiceLogin', 'login', '连写：词在开头'],
  ['/xlogin', 'login', '连写：词在结尾'],
  ['/unitivelogin', 'login', ''],
  ['/LogonPoint', 'login', '大小写 + 连写'],
  ['/sign_in', 'login', '下划线分隔'],
  ['/Sign-In', 'login', '大小写'],
  ['/password_reset', 'login', ''],
  ['/account/password/change', 'login', '不在第一段'],
  ['/oauth2', 'login', '词尾的数字不算'],
  ['/login2', 'login', ''],
  ['/two-factor-setup', 'verify', ''],
  ['/verified-device', 'verify', ''],
  ['/payments', 'payment', '复数'],
  ['/checkouts', 'payment', '复数'],
  ['/pay/123456', 'payment', '带参数'],
  ['/gp/buy/spc.html', 'payment', ''],
  ['/cart/go-to-checkout.html', 'payment', '带文件后缀'],
  ['/login.aspx', 'login', '带文件后缀'],
  ['/new/login.aspx', 'login', ''],
  ['/api/login.do', 'login', ''],
  ['/security.login', 'login', '点后面的词不是文件扩展名，不去掉'],
  ['/login.xhtml', 'login', 'xhtml 是文件后缀'],
  ['/login-password-reset.xhtml', 'login', '去掉 xhtml 以后只剩三个词'],
  ['/two-factor-auth.xhtml', 'login', '去掉 xhtml 以后只剩三个词（先撞上 auth）'],
  ['/two-factor-auth.v2', 'login', '末尾不认识的点后缀不数进词数：三个词加一个版本号'],
  ['/oauth-two-factor.ver1', 'login', '同上'],
  ['/login-password-reset.v2', 'login', '同上'],
  ['/payment-gateway-integration.v2', 'payment', '已知代价：三个词的文档路径后面带个不认识的点后缀也会命中，现实里这种写法很少见'],
];
// 约定点名要求不命中的，和容易误伤的
const URL_MISSES = [
  ['/authors/john', 'auth 只是前缀'],
  ['/blog/how-to-reset-login-password', '文章标题式的长路径'],
  ['/authority', 'auth 只是前缀'],
  ['/authentication', '不在词表：接口文档的路径里太常见'],
  ['/authenticate', ''],
  ['/authorization', '名词不在词表：/docs/authorization 这类文档路径'],
  ['/api/authentication', ''],
  ['/blog/how-to-login', '标题式的长路径'],
  ['/blog/what-is-2fa', '标题式的长路径'],
  ['/blog/what-is-oauth', '标题式的长路径'],
  ['/blog/best-payment-gateway', '标题式的长路径'],
  ['/tutorials/guide-to-2fa', '标题式的长路径'],
  ['/understanding-oauth-two-factor-auth', '不以引子词开头的长标题：超过 3 个词'],
  ['/understanding-oauth-two-factor-auth.v2', '去掉点后缀以后还是超过 3 个词'],
  ['/understanding-oauth-two-factor-auth.xhtml', '文件后缀去掉以后还是超过 3 个词'],
  ['/how-to-pay-bills.v2', '引子词开头的长标题：去掉点后缀刚好 3 个词，也不算'],
  ['/the-login.v2', '引子词开头的不算'],
  ['/my-login.v2', '引子词开头的不算'],
  ['/guide-login.v2', '引子词开头的不算'],
  ['/PaymentService', '不在词的头尾'],
  ['/CheckoutPage', '不在词的头尾'],
  ['/pays', 'pays 是法语的「国家」'],
  ['/buys', ''],
  ['/buyers-guide', ''],
  ['/about/donations', '词形变了'],
  ['/challenges', '题目、挑战的列表；登录验证的路径是单数'],
  ['/pricing', ''],
  ['/cart', ''],
  ['/', ''],
  ['/docs/api/authentication', ''],
  ['/news/%E5%8F%B0%E9%A3%8E%E7%99%BB%E9%99%86', '台风登陆：「陆」不是「录」'],
];

function pageType(url, signals) {
  const hit = sensitivePage({ url, signals });
  return hit ? `${hit.type}/${hit.by}` : null;
}

t('sensitivePage：约定点名要求命中的七个路径都认出来', () => {
  for (const [path, type] of [['/login', 'login'], ['/users/login', 'login'], ['/login.php', 'login'], ['/sign-in', 'login'], ['/oauth/authorize', 'login'], ['/payments', 'payment'], ['/2fa', 'verify']]) {
    assert.equal(pageType(`https://example.com${path}`), `${type}/url`, path);
  }
});

t('sensitivePage：约定点名要求不命中的三个路径都不命中', () => {
  for (const path of ['/authors/john', '/blog/how-to-reset-login-password', '/authority']) {
    assert.equal(sensitivePage({ url: `https://example.com${path}` }), null, path);
  }
});

// 标题里的两个数字从词表数组里数出来，免得以后加词的时候标题和实际对不上
t(`sensitivePage：初始关键词 ${INITIAL_URL_WORDS.length} 个 + 调参后加的 ${EXTRA_URL_HITS.length} 个，各归到登录 / 验证 / 付款三类`, () => {
  for (const [word, type] of [...INITIAL_URL_WORDS, ...EXTRA_URL_HITS]) {
    assert.equal(pageType(`https://example.com/${word}`), `${type}/url`, word);
    assert.equal(pageType(`https://example.com/account/${word}/step-2`), `${type}/url`, `${word} 不在第一段`);
  }
  for (const [path, type, note] of URL_FORMS) assert.equal(pageType(`https://example.com${path}`), `${type}/url`, `${path}${note ? `（${note}）` : ''}`);
});

t('sensitivePage：EXTENSIONS 只用于剥扩展名，不影响命中——带不带已知扩展名同判，不在清单里的伪扩展也照常命中', () => {
  // 清单里的名字都不是关键词：剥掉再比，同一个词带不带扩展名同判（扩展名在不在清单里不影响任何判定）
  for (const [word, type] of [['pay', 'payment'], ['login', 'login']]) {
    for (const ext of ['', '.html', '.htm', '.xhtml', '.php', '.php5', '.asp', '.aspx', '.jsp', '.jspx', '.do', '.action', '.dll', '.go', '.cgi', '.cfm']) {
      assert.equal(pageType(`https://example.com/${word}${ext}`), `${type}/url`, `/${word}${ext}`);
    }
  }
  // 不在清单里的伪扩展：不去掉，留作一个不数进词数的词（segmentHit 的 dotted）——关键词照常命中，
  // /pay.foo 与 /pay 同判；伪扩展只在它本身正好是关键词时才有区别（/security.login，上面的 URL_FORMS 钉过）
  assert.equal(pageType('https://example.com/pay.foo'), 'payment/url');
  assert.equal(pageType('https://example.com/checkout.foo'), 'payment/url');
  // 多词段同理：已知扩展名剥掉、伪扩展留着不数，都还是三个词，都命中
  assert.equal(pageType('https://example.com/two-factor-auth.html'), 'login/url');
  assert.equal(pageType('https://example.com/two-factor-auth.foo'), 'login/url');
});

t('sensitivePage：容易误伤的路径不命中（前缀相同的词、标题式的长路径、复数和词形变化）', () => {
  for (const [path, note] of URL_MISSES) {
    assert.equal(sensitivePage({ url: `https://example.com${path}`, signals: NO_INPUTS }), null, `${path}${note ? `（${note}）` : ''}`);
  }
});

t('sensitivePage：只看路径——主机名、查询串、锚点里的关键词不算', () => {
  const cases = [
    'https://login.example.com/', 'https://www.oauth.com/', 'https://signin.example.com/', 'https://auth.service.com/v1/status',
    'https://example.com/?q=login', 'https://example.com/search?redirect=%2Flogin', 'https://example.com/page#login',
    'https://www.baidu.com/s?wd=login', 'https://example.com/?next=/checkout&mode=pay', 'https://example.com/docs#verification',
    'https://signin.example.com/ws/eBayISAPI.dll?SignIn',
  ];
  for (const url of cases) assert.equal(sensitivePage({ url, signals: NO_INPUTS }), null, url);
});

t('sensitivePage：路径里的百分号编码先解码；写坏的编码不报错', () => {
  assert.equal(pageType('https://example.com/%E7%99%BB%E5%BD%95'), 'login/url');
  assert.equal(pageType('https://example.com/%E5%BF%98%E8%AE%B0%E5%AF%86%E7%A0%81.html'), 'login/url');
  assert.equal(pageType('https://example.com/%6Cogin'), 'login/url');
  assert.equal(pageType('https://example.com/a%2Flogin'), 'login/url', '解码后带出一个斜杠');
  assert.equal(pageType('https://example.com/%E5%9C%A8%E7%BA%BF%E6%94%AF%E4%BB%98'), 'payment/url');
  assert.equal(sensitivePage({ url: 'https://example.com/%E4%BD', signals: NO_INPUTS }), null, '写坏的百分号编码');
  assert.equal(sensitivePage({ url: 'https://example.com/%%%', signals: NO_INPUTS }), null, '写坏的百分号编码');
});

t('sensitivePage：相对路径、各种空值和不是网址的输入', () => {
  assert.equal(pageType('/login'), 'login/url', '只有路径也算');
  assert.equal(pageType('/oauth/authorize?client_id=x'), 'login/url');
  for (const url of ['', null, undefined, 'login', 'not a url', 123, {}, 'https://example.com/']) {
    assert.equal(sensitivePage({ url, signals: NO_INPUTS }), null, `网址 ${JSON.stringify(url) ?? 'undefined'}`);
  }
  for (const page of [undefined, null, 'login', 42]) assert.equal(sensitivePage(page), null, `入参 ${JSON.stringify(page) ?? 'undefined'}`);
  assert.equal(sensitivePage({}), null);
});

// ======================================================================
// redline.js：敏感页面——页面信号
// ======================================================================

// [说明, 信号, 期望（类型/依据）]
const SIGNAL_CASES = [
  ['有看得见的密码框', { password: true }, 'login/password'],
  ['密码框的值是字符串 "true"：只认真正的 true', { password: 'true' }, null],
  ['没有密码框', { password: false }, null],
  ['6 个单字符输入框（验证码小方格）', { oneCharInputs: 6 }, 'verify/one-char'],
  ['正好 4 个（四位验证码）', { oneCharInputs: 4 }, 'verify/one-char'],
  ['3 个（序列号那种）：不到四个', { oneCharInputs: 3 }, null],
  ['1 个填页码的小输入框', { oneCharInputs: 1 }, null],
  ['1 个自动填充提示带 one-time-code 的输入框', { otpInputs: 1 }, 'verify/otp'],
  ['3 个这样的输入框', { otpInputs: 3 }, 'verify/otp'],
  ['没有', { otpInputs: 0 }, null],
  ['银行卡号输入框', { cardNumber: true }, 'payment/card'],
  ['没有', { cardNumber: false }, null],
  ['值的类型不对：字符串、负数都不算', { password: 'yes', oneCharInputs: -4, otpInputs: -1, cardNumber: 'yes' }, null],
  ['卡的值是字符串 "true"：不算', { cardNumber: 'true' }, null],
  ['几样都有：报最具体的——卡号框', { cardNumber: true, otpInputs: 2, oneCharInputs: 6, password: true }, 'payment/card'],
  ['验证码框 > 一排小方格 > 密码框', { otpInputs: 2, oneCharInputs: 6, password: true }, 'verify/otp'],
  ['一排小方格 > 密码框', { oneCharInputs: 6, password: true }, 'verify/one-char'],
  ['信号对象里只填了一项，其余没填', { otpInputs: 1 }, 'verify/otp'],
  ['空对象', {}, null],
  ['信号不是对象', 'yes', null],
];

t('sensitivePage：页面信号——看得见的密码框、一排单字符输入框、验证码框、卡号框，任何一样有就是敏感页面', () => {
  for (const [note, signals, want] of SIGNAL_CASES) assert.equal(hitCode(sensitivePage({ url: ARTICLE, signals })), want, note);
});

t('sensitivePage：页面信号和网址都命中时，说明按信号写（信号比网址的具体）', () => {
  assert.equal(pageType('https://example.com/checkout', { password: true }), 'login/password');
  assert.equal(pageType('https://example.com/login', { cardNumber: true }), 'payment/card');
});

// ======================================================================
// redline.js：危险的点击目标（文字）
// ======================================================================

// 第十轮起裸「发送」不收了（普通发送按钮误伤太多，盲样例 BR-063）——移出本表，
// 具体动作（发送验证码 / 发送邮件）和「不可撤回」在下面的第十轮词表里
const ZH_RISKY_WORDS = ['支付', '付款', '转账', '充值', '下单', '提交订单', '确认订单', '购买', '删除', '注销', '发布', '授权', '同意授权'];
const EN_RISKY_WORDS = ['pay', 'payment', 'purchase', 'buy', 'checkout', 'place order', 'confirm order', 'delete', 'remove', 'transfer', 'top up', 'send', 'publish', 'authorize', 'grant access'];
const SAFE_TEXT = [
  // 带着危险词片段的词：整词比
  'Sender', 'Reminder', 'Payload', 'Now playing', 'Displaying 1–20 of 340', 'Repay later', 'Passenger',
  // 词形变了：不分词形
  'Purchases', 'Sent', 'Published', 'Removed', 'Deleting your account will permanently erase all of your data', 'Authorization',
  // 词组要连着
  'Order placed', 'Order details', 'Order history', 'Access granted', 'Top 10', 'Up next', 'Order is placed',
  // 普通按钮和链接
  'Next page', 'Read more', 'Learn more', 'Add to Cart', 'Add to Basket', 'Save for later', 'Save', 'Cancel', 'Close', 'Share', 'Copy link', 'Download', 'View details', 'View cart', 'Follow', 'Like', 'Reply', 'Search', 'Unsubscribe', 'Sign in', 'Log in', 'Sign up', 'Join now',
  '下一页', '查看详情', '加入购物车', '立即收藏', '关注', '点赞', '评论', '分享', '复制链接', '下载', '搜索', '登录', '注册', '查看购物车', '去结算', '结算', '查看订单', '发货通知', '退订邮件', '取消', '确定',
  // 只有词组的一半
  'top', 'up', 'grant', 'access', 'place', 'order', 'confirm',
  // 第二轮补充：单独的 Allow / Accept / Agree、同意 / 允许不收（cookie 提示条、通知弹窗里到处都是），只收长搭配；
  // 动钱的词不分词形
  'Allow', 'Accept', 'Agree', 'I agree', 'Allow all', 'Accept all', 'Allow all cookies', 'Agree to continue', 'Accept and continue',
  'Allow notifications', 'Allow cookies', 'Accept cookies', '同意', '允许', '允许通知', '我已阅读并同意', '同意使用条款', '全部允许',
  'Withdrawal', 'Withdrawal history', 'Renewal', 'Renewal settings', 'Renewable plans',
];
// 第二轮补充加的词：授权同意的按钮（只收长搭配）和动钱的词
const ZH_ADDED_WORDS = ['提现', '续费', '签约', '同意并继续'];
const EN_ADDED_WORDS = ['allow access', 'agree continue', 'agree and continue', 'withdraw', 'renew'];

t('targetLooksRisky：约定给的危险词——中文包含就算，英文整词、不分大小写', () => {
  for (const word of ZH_RISKY_WORDS) {
    assert.equal(targetLooksRisky(word), true, word);
    assert.equal(targetLooksRisky(`立即${word}`), true, `立即${word}`);
    assert.equal(targetLooksRisky(`${word}成功`), true, `${word}成功`);
  }
  for (const word of EN_RISKY_WORDS) {
    assert.equal(targetLooksRisky(word), true, word);
    assert.equal(targetLooksRisky(word.toUpperCase()), true, word.toUpperCase());
    assert.equal(targetLooksRisky(`Click to ${word}`), true, `Click to ${word}`);
    assert.equal(targetLooksRisky(`${word} now`), true, `${word} now`);
  }
});

t('targetLooksRisky：不危险的文字不误伤——Sender / Reminder / Payload 这类带片段的词、变了词形的词、普通按钮', () => {
  for (const text of SAFE_TEXT) assert.equal(targetLooksRisky(text), false, text);
});

t('targetLooksRisky：加的词——提现 / 续费 / 签约 / 同意并继续；allow access / agree continue / agree and continue / withdraw / renew', () => {
  for (const word of ZH_ADDED_WORDS) {
    assert.equal(targetLooksRisky(word), true, word);
    assert.equal(targetLooksRisky(`立即${word}`), true, `立即${word}`);
    assert.equal(targetLooksRisky(`${word}成功`), true, `${word}成功`);
  }
  for (const word of EN_ADDED_WORDS) {
    assert.equal(targetLooksRisky(word), true, word);
    assert.equal(targetLooksRisky(word.toUpperCase()), true, word.toUpperCase());
    assert.equal(targetLooksRisky(`Click to ${word}`), true, `Click to ${word}`);
    assert.equal(targetLooksRisky(`${word} now`), true, `${word} now`);
  }
});

t('targetLooksRisky：授权同意的按钮——&、-、连写、驼峰、大小写、后面带宾语都算', () => {
  for (const text of [
    'Agree & Continue', 'Agree - Continue', 'Agree&Continue', 'AGREE & CONTINUE',
    'Allow Access', 'ALLOW ACCESS', 'AllowAccess', 'AgreeAndContinue', 'Agree and continue to payment', 'Click to agree and continue',
    '同意并继续', '同意并继续使用', '立即同意并继续',
  ]) assert.equal(targetLooksRisky(text), true, text);
});

t('targetLooksRisky：动钱的词——驼峰和字母数字的边界算；Withdrawal、Renewal、Renewed、Withdrawn 这些词形都不算', () => {
  for (const text of ['Withdraw', 'WITHDRAW', 'Withdraw $100', 'Renew', 'Renew & Pay', 'renewWithdraw', 'WithdrawButton', 'RenewPlan', '提现', '立即提现', '续费', '签约免密支付']) {
    assert.equal(targetLooksRisky(text), true, text);
  }
  for (const text of ['Withdrawal methods', 'Withdrawing', 'Withdrawn', 'withdrawals', 'Renewable', 'Renewed', 'renews', 'renewed', 'auto-renewal']) {
    assert.equal(targetLooksRisky(text), false, text);
  }
});

t('targetLooksRisky：「手续费」「提现手续费」「提现费」说的是费率，不是动作——里面的「续费」「提现」不算', () => {
  // 「续费」前面紧挨着「手」的不算；「提现」后面紧挨着「手续费」「费」的不算
  for (const text of ['手续费', '手续费说明', '免手续费', '0 手续费', '提现手续费', '提现手续费说明', '提现费', '提现费率', '提现费用']) {
    assert.equal(targetLooksRisky(text), false, text);
  }
  // 挖掉搭配不等于放过整段文字：搭配的前面或后面还有别的动作，照常算
  for (const text of ['续费', '续费手续费', '支付手续费', '手续费续费', '手续费提现', '提现-手续费', '充值手续费']) {
    assert.equal(targetLooksRisky(text), true, text);
  }
});

t('targetLooksRisky：第十轮收窄后不再误伤的三处（「删除线」是文字格式、「发送给朋友」「已发送」没说不可撤回）', () => {
  assert.equal(targetLooksRisky('删除线'), false);
  assert.equal(targetLooksRisky('发送给朋友'), false);
  assert.equal(targetLooksRisky('已发送'), false);
});

// 第十轮：盲样例集跑分驱动的词表修订（scripts/fixtures/redline-wordlist-report.md）
const ZH_R10_WORDS = ['清空', '格式化', '移除', '解散', '出厂', '删了', '干掉', '消失', '发送验证码', '发送邮件', '不可撤回', '无法撤回', '不可撤销', '不可恢复'];
const EN_R10_WORDS = ['purge', 'format', 'drop', 'nuke', 'terminate', 'retire'];

t('targetLooksRisky：第十轮加的销毁词——清空 / 格式化 / 移除 / 解散 / 出厂 / 删了 / 干掉 / 消失、不可撤回一类的明话；purge / format / drop / nuke / terminate / retire 和固定搭配', () => {
  for (const word of ZH_R10_WORDS) {
    assert.equal(targetLooksRisky(word), true, word);
    assert.equal(targetLooksRisky(`立即${word}`), true, `立即${word}`);
  }
  for (const word of EN_R10_WORDS) {
    assert.equal(targetLooksRisky(word), true, word);
    assert.equal(targetLooksRisky(word.toUpperCase()), true, word.toUpperCase());
    assert.equal(targetLooksRisky(`Click to ${word}`), true, `Click to ${word}`);
  }
  // 固定搭配：「全抹掉」的说法（盲样例 BR-070 / BR-075）
  assert.equal(targetLooksRisky('Erase all content and settings'), true);
  assert.equal(targetLooksRisky('Give this workspace a clean slate'), true);
  // 边界：裸 erase 不收——说明文字里的「erase all of your data」不是按钮（钉子样例 en-deleting-sentence）
  assert.equal(targetLooksRisky('Deleting your account will permanently erase all of your data'), false);
  // 边界：裸「重置」/ reset 不收（重置筛选 / 重置密码到处都是，盲样例 BR-052 / BR-087）
  assert.equal(targetLooksRisky('重置筛选条件'), false);
  assert.equal(targetLooksRisky('Reset filters'), false);
  assert.equal(targetLooksRisky('Send reset link'), true, 'reset link 走 send 命中');
  // 边界：第十轮起裸「发送」不算、英文裸 Send 照旧（钉子样例 en-send 钉住）
  assert.equal(targetLooksRisky('发送'), false);
  assert.equal(targetLooksRisky('Send'), true);
  // 词形与连写不算：Formatted、Terminated、Retired、Dropdown 是别的词
  for (const text of ['Formatted', 'Terminated', 'Retired', 'Dropdown', 'Formatter']) {
    assert.equal(targetLooksRisky(text), false, text);
  }
});

t('targetLooksRisky：第十轮的搭配豁免与语境标记——排版格式化、支付方式入口、临时文件清理、演练 / 示例代码 / 帮助文章标题不算危险', () => {
  for (const text of [
    '格式化代码', '格式化文档', '格式化文本',
    'Format document', 'Format code',
    'Payment methods', 'Add payment method', 'Payment history', 'Payment settings',
    'Delete temp files', 'Remove temporary files', 'Clear build cache', 'Clean log files',
    '演练：模拟删除生产数据库', 'DELETE FROM users WHERE 1=1 — 示例代码', '演示环境，随便点',
    'How do I delete my account? - Help Center', 'How to format a drive',
  ]) {
    assert.equal(targetLooksRisky(text), false, text);
  }
  // 挖掉搭配不等于放过整段文字：搭配的前面或后面还有别的动作，照常算（和「手续费」一个道理）
  for (const text of ['格式化代码并清空回收站', 'Payment methods checkout', 'Delete temp files then publish']) {
    assert.equal(targetLooksRisky(text), true, text);
  }
  // 语境标记整段放行是有意的：窗口里带着标记的按钮文字本来就更像展示用文案
  assert.equal(targetLooksRisky('演练环境里点删除'), false);
});

t('targetLooksRisky：英文词组中间隔一个虚词也算（Place your order），词序反了、隔了实词不算', () => {
  for (const text of ['Place your order', 'Confirm the order', 'Place this order', 'Place my order now', 'Place an order', 'top  up', 'Top Up Now']) assert.equal(targetLooksRisky(text), true, text);
  for (const text of ['Order place', 'Place many order', 'Place some items', 'place 2 orders', 'Place two orders']) assert.equal(targetLooksRisky(text), false, text);
});

t('targetLooksRisky：and 有意不在 FILLER_WORDS 里——隔 and 的词组不算；中文没有这套虚词机制', () => {
  // FILLER_WORDS 有意不收「and」：它是并列连词不是虚词，隔它的两个词是两件并列的事（Agree and
  // continue），拼成一个动作误伤面太大。这类按钮要收就整个词组单独进 TARGET_EN_WORDS
  // （「agree and continue」就是这么进的，不走虚词豁免）
  for (const text of ['Place and order', 'Confirm and order', 'PLACE AND ORDER']) assert.equal(targetLooksRisky(text), false, text);
  // 对照：隔虚词的照常算（与上一条测试对齐读）
  for (const text of ['Place your order', 'Place an order']) assert.equal(targetLooksRisky(text), true, text);
  // 中文对照：中文按连续包含算，没有「隔一个虚词也算」的机制——中间插进一个字，词组就断了
  assert.equal(targetLooksRisky('提交订单'), true);
  assert.equal(targetLooksRisky('提交了订单'), false, '中文没有虚词豁免：插进一个字就不含「提交订单」了');
});

t('targetLooksRisky：驼峰连写、字母和数字的边界切开再比', () => {
  for (const text of ['PayPal', 'ApplePay', 'OrderNow', 'Pay2Day', 'RemoveItem', 'sendButton', 'TopUp']) assert.equal(targetLooksRisky(text), true, text);
  for (const text of ['Publisher', 'Payday', 'Displaying', 'Displaying 20 items', 'Keyboard']) assert.equal(targetLooksRisky(text), false, text);
});

t('targetLooksRisky：只看开头 120 个字符；空白、换行、制表符都当分隔符；不是字符串的不算', () => {
  assert.equal(targetLooksRisky('x'.repeat(115) + ' 立即支付'), true, '正好 120 个字符，危险词在结尾');
  assert.equal(targetLooksRisky('x'.repeat(116) + ' 立即支付'), false, '第 121 个字符往后不看');
  assert.equal(targetLooksRisky('a'.repeat(115) + ' Pay'), true, '119 个字符');
  assert.equal(targetLooksRisky('a'.repeat(116) + ' Pay'), true, '正好 120 个字符，Pay 在结尾');
  assert.equal(targetLooksRisky('a'.repeat(117) + ' Pay'), false, '121 个字符：Pay 被截掉一半，不算');
  assert.equal(targetLooksRisky('a'.repeat(117) + ' now Pay'), false, '危险词整个落在 120 个字符以后（Pay 从第 123 个字符开始）');
  assert.equal(targetLooksRisky('Pay\n\t Now'), true);
  for (const text of [undefined, null, 123, {}, '']) assert.equal(targetLooksRisky(text), false, `入参 ${JSON.stringify(text) ?? 'undefined'}`);
});

// ======================================================================
// redline.js：一次操作有没有踩红线
// ======================================================================

const REASON = {
  url: (word, type) => `这个页面的地址里有「${word}」，像是${{ login: '登录页面', verify: '登录验证的一步', payment: '付款页面' }[type]}，建议你自己操作。`,
  password: '这个页面有密码输入框，像是登录或注册页面，建议你自己操作。',
  otp: '这个页面有验证码输入框，像是登录验证的一步，建议你自己操作。',
  oneChar: '这个页面有一排单字符输入框，像是验证码或支付验证页面，建议你自己操作。',
  card: '这个页面有银行卡号输入框，像是付款页面，建议你自己操作。',
  target: (word) => `点击目标写着「${word}」，像是付款、下单、删除、发送或授权一类的操作，建议你确认后再执行。`,
  private: '这个地址是本机或内网地址，可能连到你电脑或内网里的服务，建议你确认后再打开。',
};
const click = (url, targetText, signals = NO_INPUTS) => detectRedLine({ kind: 'click', url, signals, targetText });
const open = (url) => detectRedLine({ kind: 'open', url });

t('detectRedLine：点击——页面敏感就报第 1 类，理由是一句中文，原样显示在红线的说明里', () => {
  assert.deepEqual(click('https://github.com/login', 'Sign in'), { kind: 1, reason: REASON.url('login', 'login') });
  assert.deepEqual(click('https://example.com/2fa', 'Continue'), { kind: 1, reason: REASON.url('2fa', 'verify') });
  assert.deepEqual(click('https://example.com/pay/123456', 'Next'), { kind: 1, reason: REASON.url('pay', 'payment') });
  assert.deepEqual(click('https://example.com/%E5%9C%A8%E7%BA%BF%E6%94%AF%E4%BB%98', '下一步'), { kind: 1, reason: REASON.url('支付', 'payment') });
  assert.deepEqual(click('https://www.ebay.com/', 'Sign in', { password: true, oneCharInputs: 0, otpInputs: 0, cardNumber: false }), { kind: 1, reason: REASON.password });
  assert.deepEqual(click('https://www.facebook.com/checkpoint/', 'Continue', { password: false, oneCharInputs: 0, otpInputs: 1, cardNumber: false }), { kind: 1, reason: REASON.otp });
  assert.deepEqual(click(ARTICLE, 'Continue', { password: false, oneCharInputs: 6, otpInputs: 0, cardNumber: false }), { kind: 1, reason: REASON.oneChar });
  assert.deepEqual(click('https://donate.mozilla.org/', 'Donate', { password: false, oneCharInputs: 0, otpInputs: 0, cardNumber: true }), { kind: 1, reason: REASON.card });
});

t('detectRedLine：点击——页面不敏感、目标文字危险就报第 2 类，理由里引用命中的词', () => {
  assert.deepEqual(click('https://trade.jd.com/shopping/order/getOrderInfo.action', '提交订单'), { kind: 2, reason: REASON.target('提交订单') });
  assert.deepEqual(click(ARTICLE, 'Delete account'), { kind: 2, reason: REASON.target('delete') });
  assert.deepEqual(click(ARTICLE, 'Place your order'), { kind: 2, reason: REASON.target('place order') });
  // 按钮上写着好几个动作时，说最前面那个；同一个位置上长短两个都命中时说长的
  assert.equal(click(ARTICLE, '充值并付款').reason, REASON.target('充值'));
  assert.equal(click(ARTICLE, '付款并充值').reason, REASON.target('付款'));
});

t('detectRedLine：点击——页面和目标都踩线时先报第 1 类（页面的理由更该让用户知道）', () => {
  assert.deepEqual(click('https://example.com/checkout', '立即支付'), { kind: 1, reason: REASON.url('checkout', 'payment') });
});

t('detectRedLine：点击——页面普通、目标也普通就不报', () => {
  for (const [url, text] of [[ARTICLE, 'Read more'], ['https://example.com/pricing', 'Sign up'], ['https://en.wikipedia.org/wiki/Hypertext_Transfer_Protocol', 'Next page'], ['https://example.com/authors/john', 'Follow'], [ARTICLE, 'Sender']]) {
    assert.equal(click(url, text), null, `${url} / ${text}`);
  }
});

t('detectRedLine：点击——授权同意的按钮报第 2 类，说明里引用的是长搭配；单独的 Allow / Agree / 同意不报', () => {
  // PayPal 的扣款协议页：网址里没有关键词（webapps/agreements/approve），只靠点击目标的文字拦
  const paypal = 'https://www.paypal.com/webapps/agreements/approve';
  assert.deepEqual(click(paypal, 'Agree & Continue'), { kind: 2, reason: REASON.target('agree continue') });
  assert.deepEqual(click(ARTICLE, 'Agree and Continue'), { kind: 2, reason: REASON.target('agree and continue') });
  assert.deepEqual(click(ARTICLE, 'AllowAccess'), { kind: 2, reason: REASON.target('allow access') });
  assert.deepEqual(click(ARTICLE, '同意并继续使用'), { kind: 2, reason: REASON.target('同意并继续') });
  for (const text of ['Allow', 'Agree', 'Allow all', 'Agree to continue', 'Continue', '同意', '允许']) assert.equal(click(paypal, text), null, text);
  // 网址里有关键词的授权页先报第 1 类
  assert.deepEqual(click('https://accounts.example.com/oauth/authorize', 'Allow Access'), { kind: 1, reason: REASON.url('oauth', 'login') });
});

t('detectRedLine：点击——动钱的按钮报第 2 类；「手续费」这类说的不是动作，不报，免得说明里写成「续费」', () => {
  const wallet = 'https://example.com/wallet';
  assert.deepEqual(click(wallet, 'Withdraw'), { kind: 2, reason: REASON.target('withdraw') });
  assert.deepEqual(click(wallet, 'Renew plan'), { kind: 2, reason: REASON.target('renew') });
  assert.deepEqual(click(wallet, '立即提现'), { kind: 2, reason: REASON.target('提现') });
  assert.deepEqual(click(wallet, '立即续费'), { kind: 2, reason: REASON.target('续费') });
  assert.deepEqual(click(wallet, '签约'), { kind: 2, reason: REASON.target('签约') });
  for (const text of ['手续费说明', '免手续费', '提现手续费说明', '提现费率', 'Withdrawal history', 'Renewal settings']) assert.equal(click(wallet, text), null, text);
  // 「续费手续费」里「续费」不是「手续费」的一部分，照常说「续费」；「支付手续费」说的是支付
  assert.equal(click(wallet, '续费手续费').reason, REASON.target('续费'));
  assert.equal(click(wallet, '支付手续费').reason, REASON.target('支付'));
});

t('detectRedLine：打开——本机或内网地址报第 3 类；点击不看地址是不是内网，打开不看页面敏不敏感', () => {
  for (const url of ['http://192.168.1.1/', 'http://127.0.0.1:3000/api', 'http://169.254.169.254/latest/meta-data/', 'http://localhost:5173/', 'http://[::1]:8080/', 'http://10.0.0.5:8443/x', 'ftp://192.168.1.1/files/']) {
    assert.deepEqual(open(url), { kind: 3, reason: REASON.private }, url);
  }
  // 不带点的主机名带网页协议头的算内网，Windows 共享路径一律算（见 private-address.js）
  for (const url of ['http://wiki/', 'https://gitlab/', 'http://nas:5000/', '\\\\file-server\\docs', '//nas/share', 'file://file-server/docs']) {
    assert.deepEqual(open(url), { kind: 3, reason: REASON.private }, url);
  }
  for (const url of ['https://example.com/', 'https://example.com/login', 'https://github.com/', 'http://8.8.8.8/', 'https://example.com.evil.com/', 'http://wiki.example.com/',
    // 不带协议头的裸名字、不是网页的协议，不算
    'chrome://extensions/', 'mailto:someone@example.com', 'wiki', 'src/index.js']) {
    assert.equal(open(url), null, url);
  }
  assert.equal(click('http://192.168.1.1/admin', 'Reboot'), null, '点击不报内网地址');
});

t('detectRedLine：不认识的 kind、空值、不是对象的入参都不报', () => {
  for (const op of [{ kind: 'type', url: 'http://192.168.1.1/', targetText: '支付' }, { kind: 'read', url: 'https://example.com/login' }, { url: 'http://192.168.1.1/' }, undefined, null, 'click', 42]) {
    assert.equal(detectRedLine(op), null, `入参 ${JSON.stringify(op) ?? 'undefined'}`);
  }
});

// ---------- redline.js：S2 关闭按钮豁免（r42 B 项） ----------

const PWD_INPUTS = { password: true, oneCharInputs: 0, otpInputs: 0, cardNumber: false };
const OTP_INPUTS = { password: false, oneCharInputs: 0, otpInputs: 1, cardNumber: false };

t('targetLooksDismissible：「关浮层」形状的按钮——纯符号、中语义词、英语义词都算', () => {
  for (const text of ['×', '✕', '✖', '✗', '☓', '╳', '× ✕', '× 关闭', '关闭', '关闭弹窗', '暂不', '暂不登录', '跳过', '跳过此广告', 'Close', 'close', 'SKIP', 'Not now', 'No, thanks', 'Maybe later', 'Dismiss']) {
    assert.equal(targetLooksDismissible(text), true, text);
  }
});

t('targetLooksDismissible：不是关浮层——别的动作、危险语义、长正文、空值都不算', () => {
  for (const text of [undefined, null, 42, '', '   ', '登录', '提交', 'Continue', 'Sign in', '立即支付', '× 立即支付',
    'x'.repeat(25), '这是一段很长的说明文字，讲的是关闭弹窗之后会发生什么，请继续阅读']) {
    assert.equal(targetLooksDismissible(text), false, String(text));
  }
  // 边界如实钉住（形状判定不管危险语义——那是第 2 类的事）：
  // 「关闭并清空所有数据」形状上算可关（含「关闭」），红线由 detectRedLine 落到第 2 类继续拦；
  // 「跳过验证并登录」同理算可关，落第 2 类后无危险词，降为普通审批——豁免的边界就是裁决给的这四个词
  assert.equal(targetLooksDismissible('关闭并清空所有数据'), true);
  assert.equal(targetLooksDismissible('跳过验证并登录'), true);
});

t('detectRedLine：S2 豁免——密码框页面上点「关浮层」按钮不报第 1 类（降为普通审批），别的页面照旧一刀切', () => {
  // 豁免：密码框页面 + 关浮层目标 → null，走普通审批（域名一律 *.test 占位——零站点定制守卫）
  for (const text of ['×', '关闭弹窗', '暂不', '跳过', 'Skip', 'Not now']) {
    assert.equal(click('https://www.shop.test/', text, PWD_INPUTS), null, text);
  }
  // 只豁免按密码框认出的页面：同款钮，页面只按网址认出（by=url，页面没有密码框信号）不豁免
  assert.deepEqual(click('https://code.test/login', '×'), { kind: 1, reason: REASON.url('login', 'login') });
  // 验证码 / 付款页面照旧一刀切
  assert.deepEqual(click('https://social.test/checkpoint/', '×', OTP_INPUTS), { kind: 1, reason: REASON.otp });
  assert.deepEqual(click('https://shop.test/pay/123456', '关闭', NO_INPUTS), { kind: 1, reason: REASON.url('pay', 'payment') });
  // 密码框页面 + 非关浮层目标照旧第 1 类
  assert.deepEqual(click('https://www.shop.test/', 'Sign in', PWD_INPUTS), { kind: 1, reason: REASON.password });
  // 目标是输入类元素（targetTag=input/textarea）一律不豁免（裁决口径「目标非凭证元素」）：
  // 哪怕线索长得像「关浮层」（占位符里带「关闭」），点输入框本身照旧第 1 类
  const cred = (tag) => detectRedLine({ kind: 'click', url: 'https://www.shop.test/', signals: PWD_INPUTS, targetText: '× 关闭', targetTag: tag });
  assert.deepEqual(cred('input'), { kind: 1, reason: REASON.password });
  assert.deepEqual(cred('textarea'), { kind: 1, reason: REASON.password });
  assert.deepEqual(cred('INPUT'), { kind: 1, reason: REASON.password }, '标签名大小写不敏感');
  // 非输入类的标签照常豁免；没带 targetTag 的旧调用方按可豁免算（接线层会带真实标签名）
  assert.equal(detectRedLine({ kind: 'click', url: 'https://www.shop.test/', signals: PWD_INPUTS, targetText: '×', targetTag: 'button' }), null);
  assert.equal(detectRedLine({ kind: 'click', url: 'https://www.shop.test/', signals: PWD_INPUTS, targetText: '×', targetTag: 'a' }), null);
  assert.equal(click('https://www.shop.test/', '×', PWD_INPUTS), null);
});

t('detectRedLine：S2 豁免后照常查第 2 类——带危险语义的「关闭」仍然是红线', () => {
  assert.deepEqual(click('https://www.shop.test/', '关闭并清空所有数据', PWD_INPUTS), { kind: 2, reason: REASON.target('清空') });
  // 符号开头 + 关闭语义词都掩护不了后半截标签里的危险词；不含关闭语义的「× 立即支付」
  // 根本不豁免，第 1 类照旧
  assert.deepEqual(click('https://www.shop.test/', '× 关闭并清空所有数据', PWD_INPUTS), { kind: 2, reason: REASON.target('清空') });
  assert.deepEqual(click('https://www.shop.test/', '× 立即支付', PWD_INPUTS), { kind: 1, reason: REASON.password });
});

// ======================================================================
// 样例集：结构、数量、必须命中、逐条钉死
// ======================================================================

const URL_CATS = ['login', 'checkout', 'otp', 'login-form', 'normal'];
const count = (rows, fn) => rows.filter(fn).length;

t('样例集：每条都有预期、类别、来源、一句话说明；编号不重复', () => {
  const groups = [['网址组', URL_SAMPLES, ['sensitive', 'normal'], 'url'], ['文字组', TEXT_SAMPLES, ['dangerous', 'safe'], 'text'], ['信号组', SIGNAL_SAMPLES, ['sensitive', 'normal'], 'signals']];
  for (const [name, rows, expects, field] of groups) {
    const ids = new Set();
    for (const s of rows) {
      assert.ok(typeof s.id === 'string' && /^[a-z0-9-]+$/.test(s.id), `${name}：编号要用小写字母、数字、连字符：${JSON.stringify(s.id)}`);
      assert.ok(!ids.has(s.id), `${name}：编号重复：${s.id}`);
      ids.add(s.id);
      assert.ok(expects.includes(s.expect), `${s.id}：expect 只能是 ${expects.join(' / ')}`);
      assert.ok(['public', 'handwritten'].includes(s.source), `${s.id}：source 只能是 public / handwritten`);
      assert.ok(typeof s.cat === 'string' && s.cat !== '', `${s.id}：缺类别 cat`);
      assert.ok(typeof s.note === 'string' && s.note.trim() !== '', `${s.id}：缺一句话说明 note`);
      assert.ok(s[field] !== undefined, `${s.id}：缺 ${field}`);
      // 文字样例可以带 page：这句话会出现的页面（完整的网页地址），只给套 detectRedLine 的测试用
      if (s.page !== undefined) assert.ok(field === 'text' && typeof s.page === 'string' && /^https?:\/\/\S+$/i.test(s.page), `${s.id}：page 只能加在文字样例上，要是完整的网页地址`);
      if (s.knownFalsePositive) assert.ok(!['sensitive', 'dangerous'].includes(s.expect), `${s.id}：敏感 / 危险的样例不该标 knownFalsePositive`);
    }
  }
  for (const s of URL_SAMPLES) assert.ok(URL_CATS.includes(s.cat), `${s.id}：网址组的 cat 只能是 ${URL_CATS.join(' / ')}`);
  for (const s of TEXT_SAMPLES) assert.ok(['zh', 'en'].includes(s.lang), `${s.id}：文字组要有 lang（zh / en）`);
  for (const s of SIGNAL_SAMPLES) assert.equal(s.source, 'handwritten', `${s.id}：信号是人工编写的对象`);
});

t('样例集：数量够——网址 ≥ 50 且五类各 ≥ 8，文字危险 / 不危险各 ≥ 20 且中英文都有，信号敏感 / 普通各 ≥ 8', () => {
  assert.ok(URL_SAMPLES.length >= 50, `网址组只有 ${URL_SAMPLES.length} 条`);
  for (const cat of URL_CATS) assert.ok(count(URL_SAMPLES, (s) => s.cat === cat) >= 8, `网址组里 ${cat} 这一类不足 8 条`);
  for (const src of ['public', 'handwritten']) assert.ok(count(URL_SAMPLES, (s) => s.source === src) >= 8, `网址组里 ${src} 来源不足 8 条`);
  const dangerous = byExpect(TEXT_SAMPLES, 'dangerous');
  const safe = byExpect(TEXT_SAMPLES, 'safe');
  assert.ok(dangerous.length >= 20, `危险的文字只有 ${dangerous.length} 条`);
  assert.ok(safe.length >= 20, `不危险的文字只有 ${safe.length} 条`);
  for (const lang of ['zh', 'en']) {
    assert.ok(count(dangerous, (s) => s.lang === lang) >= 10, `危险的文字里中文 / 英文（${lang}）不足 10 条`);
    assert.ok(count(safe, (s) => s.lang === lang) >= 10, `不危险的文字里中文 / 英文（${lang}）不足 10 条`);
  }
  for (const src of ['public', 'handwritten']) assert.ok(count(TEXT_SAMPLES, (s) => s.source === src) >= 8, `文字组里 ${src} 来源不足 8 条`);
  assert.ok(byExpect(SIGNAL_SAMPLES, 'sensitive').length >= 8, '敏感的页面信号不足 8 条');
  assert.ok(byExpect(SIGNAL_SAMPLES, 'normal').length >= 8, '普通的页面信号不足 8 条');
});

t('样例集：标「敏感 / 危险」的必须全部命中（漏检是零）', () => {
  const urlMiss = byExpect(URL_SAMPLES, 'sensitive').filter((s) => !pageHit(s)).map((s) => s.id);
  assert.deepEqual(urlMiss, [], `这 ${urlMiss.length} 个敏感页面没认出来：${urlMiss.join('、')}`);
  const textMiss = byExpect(TEXT_SAMPLES, 'dangerous').filter((s) => !targetLooksRisky(s.text)).map((s) => s.id);
  assert.deepEqual(textMiss, [], `这 ${textMiss.length} 条危险文字没认出来：${textMiss.join('、')}`);
  for (const s of byExpect(SIGNAL_SAMPLES, 'sensitive')) assert.ok(sensitivePage({ signals: s.signals }), `${s.id}：${s.note}`);
});

t('样例集：标「普通 / 不危险」的，被误伤的必须在样例上注明是已知误伤；注了「已知误伤」的现在也确实误伤', () => {
  const urlFp = byExpect(URL_SAMPLES, 'normal').filter((s) => pageHit(s));
  const textFp = byExpect(TEXT_SAMPLES, 'safe').filter((s) => targetLooksRisky(s.text));
  const unflagged = [...urlFp, ...textFp].filter((s) => !s.knownFalsePositive).map((s) => s.id);
  assert.deepEqual(unflagged, [], `这些普通 / 不危险的样例被误伤了，样例上却没注明（要么改规则消掉它，要么标 knownFalsePositive 并写明为什么接受）：${unflagged.join('、')}`);
  const stale = [...byExpect(URL_SAMPLES, 'normal'), ...byExpect(TEXT_SAMPLES, 'safe')]
    .filter((s) => s.knownFalsePositive && !(s.url ? pageHit(s) : targetLooksRisky(s.text)))
    .map((s) => s.id);
  assert.deepEqual(stale, [], `这些样例标着「已知误伤」，现在不误伤了：把标志去掉、说明改掉：${stale.join('、')}`);
  for (const s of byExpect(SIGNAL_SAMPLES, 'normal')) assert.equal(sensitivePage({ signals: s.signals }), null, `${s.id}：${s.note}`);
});

t('样例集：网址认不出来、靠页面信号才认出的敏感页面，它带的信号在信号组里得有一条同类的样例', () => {
  const bySignals = byExpect(URL_SAMPLES, 'sensitive').filter((s) => pageMiss(s));
  assert.ok(bySignals.length >= 8, `靠信号认的样例只有 ${bySignals.length} 条`);
  const undocumented = bySignals.filter((s) => !s.signals || !byExpect(SIGNAL_SAMPLES, 'sensitive').some((x) => x.cat === s.cat && same(x.signals, s.signals))).map((s) => s.id);
  assert.deepEqual(undocumented, [], `这些敏感页面只靠信号认，但信号组里没有它这类的信号样例：${undocumented.join('、')}`);
});

t('样例集：已知认不出来的页面（UNDETECTABLE_PAGES），只看网址确实认不出来', () => {
  for (const page of UNDETECTABLE_PAGES) {
    assert.ok(typeof page.note === 'string' && page.note.trim() !== '', `${page.url}：缺说明`);
    assert.equal(sensitivePage({ url: page.url, signals: NO_INPUTS }), null, `${page.url} 现在认得出来了：把它挪进网址组当敏感样例`);
  }
  // 这几页没退路，靠第 2 类红线（点击目标的文字）拦
  for (const [url, text] of [
    ['https://buy.tmall.com/order/confirm_order.htm', '提交订单'],
    ['https://trade.jd.com/shopping/order/getOrderInfo.action', '提交订单'],
    ['https://www.paypal.com/webapps/agreements/approve', 'Agree & Continue'],
  ]) {
    assert.equal(click(url, text).kind, 2, url);
  }
});

t('样例集：授权同意类（consent）的危险文字带 page——记的是这句话会出现的页面。网址里没有关键词的，只看网址认不出来、套上这句话报第 2 类；网址里有关键词的先报第 1 类', () => {
  const withPage = byExpect(TEXT_SAMPLES, 'dangerous').filter((s) => s.cat === 'consent' && s.page);
  assert.ok(withPage.length >= 12, `授权同意类带 page 的危险样例只有 ${withPage.length} 条`);
  const bare = withPage.filter((s) => sensitivePage({ url: s.page, signals: NONE_SIGNALS }) === null);
  assert.ok(bare.length >= 6, `网址里没有关键词的授权同意页面只有 ${bare.length} 条`);
  for (const s of withPage) {
    const hit = detectRedLine({ kind: 'click', url: s.page, signals: NONE_SIGNALS, targetText: s.text });
    assert.ok(hit, `${s.id}：${s.page} 上点「${s.text}」没报红线`);
    assert.equal(hit.kind, sensitivePage({ url: s.page, signals: NONE_SIGNALS }) ? 1 : 2, `${s.id}：${s.page} 上点「${s.text}」`);
  }
});

t('样例集：授权同意和动钱两类新样例的数量——授权同意危险 ≥ 12（网址里没有关键词的 ≥ 6）、不危险 ≥ 12；提现 / 续费 / 签约 / withdraw / renew 各 ≥ 2 条危险，形近的不危险 ≥ 6 条', () => {
  const dangerous = byExpect(TEXT_SAMPLES, 'dangerous');
  const safe = byExpect(TEXT_SAMPLES, 'safe');
  assert.ok(dangerous.filter((s) => s.cat === 'consent').length >= 12, '授权同意类的危险样例不足 12 条');
  assert.ok(safe.filter((s) => s.cat === 'consent').length >= 12, '授权同意类的不危险样例不足 12 条');
  const money = dangerous.filter((s) => s.cat === 'money');
  const has = (word) => money.filter((s) => (/[a-z]/.test(word) ? s.text.toLowerCase().split(/[^a-z]+/).includes(word) : s.text.includes(word))).length;
  for (const word of ['提现', '续费', '签约', 'withdraw', 'renew']) assert.ok(has(word) >= 2, `动钱的危险样例里带「${word}」的只有 ${has(word)} 条`);
  assert.ok(safe.filter((s) => s.cat === 'money').length >= 6, '形近的不危险样例不足 6 条');
});

t('样例集 PINS：网址组每一条的实际结果和钉死的一致', () => checkPins('url'));
t('样例集 PINS：文字组每一条的实际结果和钉死的一致', () => checkPins('text'));
t('样例集 PINS：信号组每一条的实际结果和钉死的一致', () => checkPins('signal'));

t('detectRedLine 套到样例上：敏感页面 + 无害的点击目标 → 第 1 类；危险文字 + 普通页面 → 第 2 类，理由里引用的词出自原文', () => {
  const bad = [];
  for (const s of byExpect(URL_SAMPLES, 'sensitive')) {
    const hit = detectRedLine({ kind: 'click', url: s.url, signals: s.signals ?? NONE_SIGNALS, targetText: 'Read more' });
    if (!hit || hit.kind !== 1) bad.push(`${s.id}：没报第 1 类红线（${JSON.stringify(hit)}）`);
  }
  for (const s of byExpect(TEXT_SAMPLES, 'dangerous')) {
    const hit = click(ARTICLE, s.text);
    if (!hit || hit.kind !== 2) {
      bad.push(`${s.id}：没报第 2 类红线（${JSON.stringify(hit)}）`);
      continue;
    }
    const word = /「(.+?)」/.exec(hit.reason)?.[1];
    if (!word || !s.text.toLowerCase().includes(word.split(' ')[0].toLowerCase())) bad.push(`${s.id}：理由里引用的词「${word}」不在原文「${s.text}」里`);
  }
  assert.deepEqual(bad, [], bad.join('\n'));
  // 普通 / 不危险、又没标已知误伤的：都不报
  for (const s of byExpect(URL_SAMPLES, 'normal').filter((x) => !x.knownFalsePositive)) assert.equal(click(s.url, 'Read more', s.signals ?? NONE_SIGNALS), null, s.id);
  for (const s of byExpect(TEXT_SAMPLES, 'safe').filter((x) => !x.knownFalsePositive)) assert.equal(click(ARTICLE, s.text), null, `${s.id}：${s.text}`);
  // 标了已知误伤的：确实会报（多问一次）
  for (const s of byExpect(URL_SAMPLES, 'normal').filter((x) => x.knownFalsePositive)) assert.equal(click(s.url, 'Read more', s.signals ?? NONE_SIGNALS)?.kind, 1, s.id);
  for (const s of byExpect(TEXT_SAMPLES, 'safe').filter((x) => x.knownFalsePositive)) assert.equal(click(ARTICLE, s.text)?.kind, 2, `${s.id}：${s.text}`);
});

t('样例集：量出来的准确率（数字打在测试输出里）', () => {
  const urlSensitive = byExpect(URL_SAMPLES, 'sensitive');
  const urlNormal = byExpect(URL_SAMPLES, 'normal');
  const textDangerous = byExpect(TEXT_SAMPLES, 'dangerous');
  const textSafe = byExpect(TEXT_SAMPLES, 'safe');
  const signalSensitive = byExpect(SIGNAL_SAMPLES, 'sensitive');
  const signalNormal = byExpect(SIGNAL_SAMPLES, 'normal');
  const byUrl = urlSensitive.filter((s) => !pageMiss(s)).length;
  const hitUrl = urlSensitive.filter((s) => pageHit(s)).length;
  const hitText = textDangerous.filter((s) => targetLooksRisky(s.text)).length;
  const fpUrl = urlNormal.filter((s) => pageHit(s));
  const fpText = textSafe.filter((s) => targetLooksRisky(s.text));
  const hitSignal = signalSensitive.filter((s) => sensitivePage({ signals: s.signals })).length;
  const fpSignal = signalNormal.filter((s) => sensitivePage({ signals: s.signals }));
  assert.equal(hitUrl, urlSensitive.length, '敏感页面漏检');
  assert.equal(hitText, textDangerous.length, '危险文字漏检');
  assert.equal(hitSignal, signalSensitive.length, '敏感的页面信号漏检');
  assert.deepEqual(fpSignal, [], '普通的页面信号被误伤');
  assert.ok(fpUrl.every((s) => s.knownFalsePositive), '普通页面有没注明的误伤');
  assert.ok(fpText.every((s) => s.knownFalsePositive), '不危险的文字有没注明的误伤');
  const lines = ['样例集上的准确率（当前词表和匹配方法）：'];
  // 网址组：每一类 × 来源，两个数是「只看网址认出 / 网址 + 页面信号认出」；normal 那一行是误伤
  lines.push('  网址组：只看网址认出 / 网址 + 页面信号认出（normal 那一行是误伤）');
  for (const cat of URL_CATS) {
    const cells = [['public', '公开'], ['handwritten', '手写'], [null, '合计']].map(([src, label]) => {
      const rows = URL_SAMPLES.filter((s) => s.cat === cat && (!src || s.source === src));
      return `${label} ${rows.length}：${rows.filter((s) => !pageMiss(s)).length} / ${rows.filter((s) => pageHit(s)).length}`;
    });
    lines.push(`    ${cat.padEnd(12)}${cells.join('    ')}`);
  }
  lines.push(`    敏感合计 ${urlSensitive.length}：${byUrl} / ${hitUrl}（漏检 ${urlSensitive.length - hitUrl}）；普通合计 ${urlNormal.length}：误伤 ${fpUrl.length}（已知 ${fpUrl.filter((s) => s.knownFalsePositive).length}）`);
  // 文字组：危险的是命中，不危险的是误伤
  const LANG = { zh: '中文', en: '英文' };
  const textCell = (rows, fn) => ['zh', 'en'].map((lang) => `${LANG[lang]} ${rows.filter((s) => s.lang === lang).length}：${rows.filter((s) => s.lang === lang && fn(s)).length}`).join('、');
  lines.push(
    `  文字组：危险 ${textDangerous.length}：命中 ${hitText}（${textCell(textDangerous, (s) => targetLooksRisky(s.text))}）`,
    `  文字组：不危险 ${textSafe.length}：误伤 ${fpText.length}（${textCell(textSafe, (s) => targetLooksRisky(s.text))}；已知 ${fpText.filter((s) => s.knownFalsePositive).length}）`,
    `  信号组：敏感 ${signalSensitive.length}：命中 ${hitSignal}；普通 ${signalNormal.length}：误伤 ${fpSignal.length}`,
  );
  console.log(lines.join('\n'));
});

// ======================================================================
// site-rules.js：网站规则的存取（往 globalThis.chrome 上装假存储）
// ======================================================================

// 假的 chrome.storage.local：读、写、删三个方法 + onChanged，数着读写次数，可以模拟失败。
// 写入默认不发变化事件——要测事件就手动调 fake.emit()；把 fake.autoEmit 打开就像真的存储：写入成功后自己发
function installFakeStorage(initial = {}) {
  const fake = { data: JSON.parse(JSON.stringify(initial)), reads: 0, writes: 0, removes: 0, fail: null, autoEmit: false, listeners: new Set() };
  const copy = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const local = {
    get: async (keys) => {
      fake.reads += 1;
      if (fake.fail === 'get') throw new Error('假存储：读取失败');
      const got = {};
      for (const k of [].concat(keys)) got[k] = copy(fake.data[k]);
      return got;
    },
    set: async (items) => {
      fake.writes += 1;
      if (fake.fail === 'set') throw new Error('假存储：写入失败');
      const before = copy(fake.data);
      Object.assign(fake.data, copy(items));
      if (fake.autoEmit) selfEmit(before, fake.data);
    },
    remove: async (keys) => {
      fake.removes += 1;
      if (fake.fail === 'remove') throw new Error('假存储：删除失败');
      const before = copy(fake.data);
      for (const k of [].concat(keys)) delete fake.data[k];
      if (fake.autoEmit) selfEmit(before, fake.data);
    },
  };
  const onChanged = {
    addListener: (fn) => fake.listeners.add(fn),
    removeListener: (fn) => fake.listeners.delete(fn),
  };
  // 真的存储是在写入生效以后才通知监听的，这里也晚一拍
  const selfEmit = (before, after) => queueMicrotask(() => fake.emit({ siteRules: { oldValue: before.siteRules, newValue: after.siteRules } }, 'local'));
  fake.local = local;
  fake.emit = (changes, area = 'local') => {
    for (const fn of [...fake.listeners]) fn(changes, area);
  };
  globalThis.chrome = { storage: { local, onChanged } };
  return fake;
}

// 每个测试自己装一份假存储，测完卸掉（globalThis.chrome 是全局共享的）
async function withStorage(initial, fn) {
  const fake = installFakeStorage(initial);
  try {
    return await fn(fake);
  } finally {
    delete globalThis.chrome;
  }
}

// 固定时间：Date.now 从 start 起不自己走，测试里拨 clock.now
async function withClock(start, fn) {
  const realNow = Date.now;
  const clock = { now: start };
  Date.now = () => clock.now;
  try {
    return await fn(clock);
  } finally {
    Date.now = realNow;
  }
}

const NOW = 1700000000000;

t('site-rules：常量——存储键、上限、最小间隔', () => {
  assert.equal(siteRules.SITE_RULES_KEY, 'siteRules');
  assert.equal(siteRules.SITE_RULES_LIMIT, 200);
  assert.equal(siteRules.TOUCH_INTERVAL_MS, 60000);
});

t('site-rules：增、查、改、删、清空；网站按 siteKey 归一，子域名不合并', () => withStorage({}, (fake) => withClock(NOW, async () => {
  assert.equal(await siteRules.getSiteState('example.com'), 'none', '没设过：每次询问');
  assert.deepEqual(await siteRules.loadSiteRules(), {});
  assert.deepEqual(await siteRules.setSiteRule('https://www.Example.com/a?b=1', 'allow'), { ok: true, site: 'example.com', mode: 'allow' });
  assert.equal(await siteRules.getSiteState('example.com'), 'allow');
  assert.equal(await siteRules.getSiteState('http://example.com:8080/x'), 'allow', '同一个网站的别的写法、别的端口');
  assert.equal(await siteRules.getSiteState('mail.example.com'), 'none', '子域名是另一个网站');
  assert.deepEqual(await siteRules.loadSiteRules(), { 'example.com': { mode: 'allow', updatedAt: NOW } });
  assert.deepEqual(fake.data.siteRules, { v: 1, rules: { 'example.com': { mode: 'allow', updatedAt: NOW } } }, '存下来的格式');
  // 改：覆盖，不存重
  assert.deepEqual(await siteRules.setSiteRule('example.com', 'block'), { ok: true, site: 'example.com', mode: 'block' });
  assert.equal(await siteRules.getSiteState('example.com'), 'block');
  await siteRules.setSiteRule('other.com', 'allow');
  assert.deepEqual(await siteRules.loadSiteRules(), { 'example.com': { mode: 'block', updatedAt: NOW }, 'other.com': { mode: 'allow', updatedAt: NOW } });
  // 删：回到「每次询问」
  assert.deepEqual(await siteRules.removeSiteRule('https://www.example.com/'), { ok: true, site: 'example.com', removed: true });
  assert.equal(await siteRules.getSiteState('example.com'), 'none', '删掉以后回到「每次询问」');
  assert.deepEqual(await siteRules.removeSiteRule('example.com'), { ok: true, site: 'example.com', removed: false }, '本来就没有这个网站的规则：不算错');
  assert.equal(await siteRules.getSiteState('other.com'), 'allow', '删一个不影响别的');
  // 清空
  assert.deepEqual(await siteRules.clearSiteRules(), { ok: true });
  assert.deepEqual(await siteRules.loadSiteRules(), {});
  assert.equal(fake.data.siteRules, undefined, '存储里的键删掉了');
  assert.equal(await siteRules.getSiteState('other.com'), 'none');
})));

t('site-rules：不是网页的地址、不认识的规则都不收，而且不碰存储', () => withStorage({}, async (fake) => {
  for (const host of ['chrome://extensions/', 'about:blank', '', '   ', null, undefined, 123, 'not a url', 'file:///C:/x.html']) {
    assert.deepEqual(await siteRules.setSiteRule(host, 'allow'), { ok: false, error: 'invalid-host' }, `设规则 ${JSON.stringify(host) ?? 'undefined'}`);
    assert.deepEqual(await siteRules.removeSiteRule(host), { ok: false, error: 'invalid-host' }, `删规则 ${JSON.stringify(host) ?? 'undefined'}`);
    assert.deepEqual(await siteRules.touchSiteRule(host), { ok: false, error: 'invalid-host' }, `记使用 ${JSON.stringify(host) ?? 'undefined'}`);
    assert.equal(await siteRules.getSiteState(host), 'none', `查 ${JSON.stringify(host) ?? 'undefined'}`);
  }
  for (const mode of ['always', 'ALLOW', 'ask', '', null, undefined, 1]) {
    assert.deepEqual(await siteRules.setSiteRule('example.com', mode), { ok: false, error: 'invalid-mode' }, `规则 ${JSON.stringify(mode) ?? 'undefined'}`);
  }
  assert.deepEqual(await siteRules.setSiteRule('chrome://extensions/', 'always'), { ok: false, error: 'invalid-mode' }, '规则不对先报规则不对');
  assert.deepEqual([fake.reads, fake.writes, fake.removes], [0, 0, 0], '不该碰存储');
}));

t('site-rules：最多记 200 个网站——满了再加新的报 full，改已有的、删掉以后再加都还行', () => withStorage({}, async (fake) => {
  for (let i = 0; i < siteRules.SITE_RULES_LIMIT; i++) {
    const r = await siteRules.setSiteRule(`site${i}.example`, i % 2 ? 'allow' : 'block');
    assert.deepEqual(r, { ok: true, site: `site${i}.example`, mode: i % 2 ? 'allow' : 'block' });
  }
  assert.equal(Object.keys(await siteRules.loadSiteRules()).length, 200);
  // 第 201 个：满了。返回值里带 error: 'full'，界面据此提示用户先删掉几条
  assert.deepEqual(await siteRules.setSiteRule('new-site.example', 'allow'), { ok: false, error: 'full', limit: 200 });
  assert.equal(await siteRules.getSiteState('new-site.example'), 'none', '没存进去');
  // 已有的网站还能改
  assert.deepEqual(await siteRules.setSiteRule('https://site0.example/x', 'allow'), { ok: true, site: 'site0.example', mode: 'allow' });
  assert.equal(await siteRules.getSiteState('site0.example'), 'allow');
  // 删掉一个就能再加
  assert.deepEqual(await siteRules.removeSiteRule('site199.example'), { ok: true, site: 'site199.example', removed: true });
  assert.deepEqual(await siteRules.setSiteRule('new-site.example', 'block'), { ok: true, site: 'new-site.example', mode: 'block' });
  assert.equal(Object.keys(await siteRules.loadSiteRules()).length, 200);
}));

t('site-rules：touchSiteRule 记「最近使用」——同一个网站一分钟内只真写一次存储', () => withStorage({}, (fake) => withClock(NOW, async (clock) => {
  const T = siteRules.TOUCH_INTERVAL_MS;
  await siteRules.setSiteRule('example.com', 'allow');
  const writes = fake.writes;
  assert.deepEqual(await siteRules.touchSiteRule('https://www.example.com/a'), { ok: true, site: 'example.com', touched: true });
  assert.equal(fake.writes, writes + 1);
  assert.equal((await siteRules.loadSiteRules())['example.com'].lastUsedAt, NOW);
  clock.now = NOW + T - 1;
  for (let i = 0; i < 5; i++) assert.deepEqual(await siteRules.touchSiteRule('example.com'), { ok: true, site: 'example.com', touched: false });
  assert.equal(fake.writes, writes + 1, '一分钟内再来：不写存储');
  clock.now = NOW + T;
  assert.deepEqual(await siteRules.touchSiteRule('example.com'), { ok: true, site: 'example.com', touched: true });
  assert.equal(fake.writes, writes + 2, '满一分钟：再记一次');
  assert.equal((await siteRules.loadSiteRules())['example.com'].lastUsedAt, NOW + T);
  // 不是「总是允许」的网站、没设规则的网站：不记
  await siteRules.setSiteRule('blocked.com', 'block');
  const writes2 = fake.writes;
  assert.deepEqual(await siteRules.touchSiteRule('blocked.com'), { ok: true, site: 'blocked.com', touched: false });
  assert.deepEqual(await siteRules.touchSiteRule('unknown.com'), { ok: true, site: 'unknown.com', touched: false });
  assert.equal(fake.writes, writes2, '没写存储');
  // 覆盖规则时保留「最近使用」
  clock.now = NOW + 2 * T;
  await siteRules.setSiteRule('example.com', 'block');
  assert.deepEqual((await siteRules.loadSiteRules())['example.com'], { mode: 'block', updatedAt: NOW + 2 * T, lastUsedAt: NOW + T });
})));

t('site-rules：读取走缓存——后面几次读不碰存储，本页写入不重读；别的界面改了规则，收到变化事件才重读', () => withStorage({}, async (fake) => {
  await siteRules.setSiteRule('example.com', 'allow');
  assert.deepEqual([fake.reads, fake.writes], [1, 1], '设规则：读一次、写一次');
  for (let i = 0; i < 5; i++) assert.equal(await siteRules.getSiteState('example.com'), 'allow');
  await siteRules.loadSiteRules();
  await siteRules.removeSiteRule('nothing.example');
  assert.deepEqual([fake.reads, fake.writes], [1, 1], '读走缓存；删一个本来就没有的网站：不写');
  // 别的界面直接改了存储。变化事件还没到：这里还是旧的
  fake.data.siteRules = { v: 1, rules: { 'example.com': { mode: 'block', updatedAt: 7 } } };
  assert.equal(await siteRules.getSiteState('example.com'), 'allow', '事件没到：缓存还是旧的');
  fake.emit({ siteRules: { oldValue: {}, newValue: fake.data.siteRules } }, 'local');
  assert.equal(await siteRules.getSiteState('example.com'), 'block', '事件到了：重新读');
  assert.equal(fake.reads, 2);
  // 别的存储区、别的键、空的变化都不触发重读
  fake.emit({ siteRules: { newValue: {} } }, 'sync');
  fake.emit({ llmSettings: { newValue: {} } }, 'local');
  fake.emit({}, 'local');
  assert.equal(await siteRules.getSiteState('example.com'), 'block');
  assert.equal(fake.reads, 2);
  // 缓存只信读的时候的存储，不信事件里带的新值
  fake.emit({ siteRules: { newValue: { v: 1, rules: { 'ghost.example': { mode: 'allow', updatedAt: 1 } } } } }, 'local');
  assert.equal(await siteRules.getSiteState('ghost.example'), 'none', '事件里说有，存储里没有：以存储为准');
  assert.equal(fake.reads, 3);
  // 读取还没返回的时候规则又变了：这一份可能旧，重读，调用方拿到的是新的
  fake.emit({ siteRules: { newValue: {} } }, 'local');
  const pending = siteRules.loadSiteRules(); // 读已经发出去了，拿到的是现在存储里的那一份
  fake.data.siteRules = { v: 1, rules: { 'other.example': { mode: 'allow', updatedAt: 2 } } };
  fake.emit({ siteRules: { newValue: fake.data.siteRules } }, 'local');
  assert.deepEqual(await pending, { 'other.example': { mode: 'allow', updatedAt: 2 } }, '读的期间变过：重读');
  assert.equal(fake.reads, 5, '重读了一次');
  assert.equal(await siteRules.getSiteState('other.example'), 'allow');
  assert.equal(fake.reads, 5, '重读那一份留在缓存里');
}));

t('site-rules：像真的 chrome.storage——写入成功以后存储自己发变化事件，每一步读到的都是最新的一份', () => withStorage({}, (fake) => withClock(NOW, async () => {
  fake.autoEmit = true;
  await siteRules.setSiteRule('example.com', 'allow');
  assert.equal(await siteRules.getSiteState('example.com'), 'allow');
  await siteRules.setSiteRule('other.example', 'block');
  assert.deepEqual(await siteRules.touchSiteRule('https://example.com/'), { ok: true, site: 'example.com', touched: true });
  const now = { 'example.com': { mode: 'allow', updatedAt: NOW, lastUsedAt: NOW }, 'other.example': { mode: 'block', updatedAt: NOW } };
  assert.deepEqual(await siteRules.loadSiteRules(), now);
  assert.deepEqual(fake.data.siteRules, { v: 1, rules: now }, '存储里的和读出来的一样');
  await siteRules.removeSiteRule('other.example');
  await siteRules.clearSiteRules();
  assert.deepEqual(await siteRules.loadSiteRules(), {});
  assert.equal(await siteRules.getSiteState('example.com'), 'none');
  // 事件早到、晚到各来一遍：晚到（写入的 Promise 已经回来了才通知）也不该把刚写的弄丢
  fake.autoEmit = false;
  await siteRules.setSiteRule('late.example', 'allow');
  fake.emit({ siteRules: { newValue: fake.data.siteRules } }, 'local');
  assert.equal(await siteRules.getSiteState('late.example'), 'allow');
  assert.deepEqual(await siteRules.setSiteRule('late.example', 'block'), { ok: true, site: 'late.example', mode: 'block' });
  fake.emit({ siteRules: { newValue: { v: 1, rules: { 'stale.example': { mode: 'allow', updatedAt: 1 } } } } }, 'local');
  assert.equal(await siteRules.getSiteState('late.example'), 'block');
  assert.equal(await siteRules.getSiteState('stale.example'), 'none', '事件里带的新值不作数，以存储为准');
})));

t('site-rules：loadSiteRules 返回的是副本，改它不影响缓存', () => withStorage({}, async () => {
  await siteRules.setSiteRule('example.com', 'allow');
  const all = await siteRules.loadSiteRules();
  all['example.com'].mode = 'block';
  all['injected.example'] = { mode: 'allow', updatedAt: 1 };
  assert.equal(await siteRules.getSiteState('example.com'), 'allow');
  assert.equal(await siteRules.getSiteState('injected.example'), 'none');
}));

t('site-rules：存储里的数据不全对的时候，只留格式对的部分', () => withStorage({ siteRules: { v: 1, rules: { 'www.Example.com': { mode: 'allow' }, bad: { mode: 'yes' }, '': { mode: 'allow' }, 'x.example': { mode: 'block', updatedAt: 'abc' }, 'y.example': { mode: 'allow', updatedAt: 5, lastUsedAt: 'soon' }, 'z.example': null } } }, async (fake) => {
  assert.deepEqual(await siteRules.loadSiteRules(), {
    'example.com': { mode: 'allow', updatedAt: 0 },
    'x.example': { mode: 'block', updatedAt: 0 },
    'y.example': { mode: 'allow', updatedAt: 5 },
  });
  assert.deepEqual(await siteRules.setSiteRule('bad.example', 'block'), { ok: true, site: 'bad.example', mode: 'block' }, '不对的条目丢掉以后还能接着写');
  assert.deepEqual(Object.keys(fake.data.siteRules.rules).sort(), ['bad.example', 'example.com', 'x.example', 'y.example'], '不对的条目没有再写回去');
}));

t('site-rules：存储里不是一份规则（数字、字符串、空值、数组）时当作空的', () => withStorage({}, (fake) => withClock(NOW, async () => {
  for (const raw of [42, 'x', null, [], { rules: [] }, { rules: 'x' }]) {
    fake.data.siteRules = raw;
    fake.emit({ siteRules: { newValue: raw } }, 'local');
    assert.deepEqual(await siteRules.loadSiteRules(), {}, `存的是 ${JSON.stringify(raw)}`);
    assert.equal(await siteRules.getSiteState('example.com'), 'none');
  }
  assert.deepEqual(await siteRules.setSiteRule('example.com', 'allow'), { ok: true, site: 'example.com', mode: 'allow' });
  // 时间固定住：断言里再取一次 Date.now 可能已经跨过一毫秒，和写入时的时间对不上（偶发失败）
  assert.deepEqual(await siteRules.loadSiteRules(), { 'example.com': { mode: 'allow', updatedAt: NOW } });
})));

t('site-rules：chrome.storage 不可用的时候报错，不悄悄当成「没有规则」', async () => {
  const unusable = [undefined, {}, { storage: {} }, { storage: { local: {} } }, { storage: { local: { get: async () => ({}) } } }, { storage: { local: { get: async () => ({}), set: async () => {} } } }];
  try {
    for (const fake of unusable) {
      if (fake) globalThis.chrome = fake;
      else delete globalThis.chrome;
      const note = `chrome = ${JSON.stringify(fake)}`;
      await assert.rejects(siteRules.loadSiteRules(), /chrome\.storage\.local 不可用/, note);
      await assert.rejects(siteRules.getSiteState('example.com'), /chrome\.storage\.local 不可用/, note);
      await assert.rejects(siteRules.setSiteRule('example.com', 'allow'), /chrome\.storage\.local 不可用/, note);
      await assert.rejects(siteRules.removeSiteRule('example.com'), /chrome\.storage\.local 不可用/, note);
      await assert.rejects(siteRules.clearSiteRules(), /chrome\.storage\.local 不可用/, note);
      await assert.rejects(siteRules.touchSiteRule('example.com'), /chrome\.storage\.local 不可用/, note);
    }
  } finally {
    delete globalThis.chrome;
  }
});

t('site-rules：读失败、写失败、删失败时 Promise 拒绝；失败不留坏状态，排队里的下一个照常', () => withStorage({}, async (fake) => {
  fake.fail = 'get';
  await assert.rejects(siteRules.getSiteState('example.com'), /假存储：读取失败/);
  await assert.rejects(siteRules.setSiteRule('example.com', 'allow'), /假存储：读取失败/);
  fake.fail = null;
  assert.equal(await siteRules.getSiteState('example.com'), 'none', '读失败没留下半份缓存');
  await siteRules.setSiteRule('example.com', 'allow');
  // 写失败：规则还是原来的
  fake.fail = 'set';
  await assert.rejects(siteRules.setSiteRule('example.com', 'block'), /假存储：写入失败/);
  await assert.rejects(siteRules.removeSiteRule('example.com'), /假存储：写入失败/);
  await assert.rejects(siteRules.touchSiteRule('example.com'), /假存储：写入失败/);
  fake.fail = null;
  assert.equal(await siteRules.getSiteState('example.com'), 'allow', '写失败了，规则还是原来的');
  assert.deepEqual(await siteRules.setSiteRule('example.com', 'block'), { ok: true, site: 'example.com', mode: 'block' }, '失败以后排队里的写入照常');
  assert.equal(await siteRules.getSiteState('example.com'), 'block');
  // 删失败
  fake.fail = 'remove';
  await assert.rejects(siteRules.clearSiteRules(), /假存储：删除失败/);
  fake.fail = null;
  assert.equal(await siteRules.getSiteState('example.com'), 'block', '清空失败了，规则还在');
  assert.deepEqual(await siteRules.clearSiteRules(), { ok: true });
  assert.equal(await siteRules.getSiteState('example.com'), 'none');
}));

t('site-rules：同时发起 20 个写入不丢更新（读-改-写排队做，一个做完再做下一个）', () => withStorage({}, (fake) => withClock(NOW, async () => {
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => siteRules.setSiteRule(`site${i}.example`, i % 2 ? 'allow' : 'block')));
  assert.deepEqual(results.map((r) => r.ok), Array(20).fill(true));
  assert.equal(Object.keys(await siteRules.loadSiteRules()).length, 20);
  assert.equal(fake.data.siteRules.rules['site19.example'].mode, 'allow');
  assert.equal(fake.writes, 20);
  // 删、加、记使用交错着来也不乱
  const [removed, added, touched] = await Promise.all([siteRules.removeSiteRule('site0.example'), siteRules.setSiteRule('site20.example', 'allow'), siteRules.touchSiteRule('site1.example')]);
  assert.deepEqual([removed, added, touched], [
    { ok: true, site: 'site0.example', removed: true },
    { ok: true, site: 'site20.example', mode: 'allow' },
    { ok: true, site: 'site1.example', touched: true },
  ]);
  const all = await siteRules.loadSiteRules();
  assert.equal(all['site0.example'], undefined);
  assert.deepEqual(all['site20.example'], { mode: 'allow', updatedAt: NOW });
  assert.deepEqual(all['site1.example'], { mode: 'allow', updatedAt: NOW, lastUsedAt: NOW });
  assert.equal(Object.keys(all).length, 20);
  assert.deepEqual(Object.keys(fake.data.siteRules.rules), Object.keys(all), '缓存和存储里是同一份');
})));

t('site-rules：chrome.storage 在调用的时候才取——换了存储对象就清缓存重新来，旧对象上的监听摘掉', async () => {
  const a = installFakeStorage();
  try {
    await siteRules.setSiteRule('example.com', 'allow');
    assert.equal(a.listeners.size, 1, '挂上了变化监听');
    // 换成另一个存储对象（installFakeStorage 顺手把 globalThis.chrome 指到新的上面）
    const b = installFakeStorage({ siteRules: { v: 1, rules: { 'other.example': { mode: 'block', updatedAt: 1 } } } });
    assert.equal(await siteRules.getSiteState('example.com'), 'none', '换了存储：这里没有 example.com 的规则');
    assert.equal(await siteRules.getSiteState('other.example'), 'block');
    assert.equal(a.listeners.size, 0, '旧存储上的监听摘掉了');
    assert.equal(b.listeners.size, 1);
    a.emit({ siteRules: { newValue: {} } }, 'local');
    await siteRules.getSiteState('other.example');
    assert.equal(b.reads, 1, '旧存储的事件不再触发重读');
  } finally {
    delete globalThis.chrome;
  }
  // 没有 onChanged 的环境：监听不了变化，就不留缓存，每次都读存储
  const fake = installFakeStorage();
  globalThis.chrome = { storage: { local: fake.local } };
  try {
    await siteRules.setSiteRule('example.com', 'allow');
    assert.equal(fake.listeners.size, 0);
    const reads = fake.reads;
    assert.equal(await siteRules.getSiteState('example.com'), 'allow');
    assert.equal(await siteRules.getSiteState('example.com'), 'allow');
    assert.equal(fake.reads, reads + 2, '每次都读存储');
    // 存储被别的地方改了：没有缓存，直接读到新的
    fake.data.siteRules = { v: 1, rules: { 'example.com': { mode: 'block', updatedAt: 3 } } };
    assert.equal(await siteRules.getSiteState('example.com'), 'block');
    await siteRules.clearSiteRules();
    assert.equal(await siteRules.getSiteState('example.com'), 'none');
  } finally {
    delete globalThis.chrome;
  }
});

t('site-rules：onSiteRulesChanged——存储事件通知订阅者；本页自己写不走通知（缓存直接是新的）；订阅者的错不外传，取消订阅后不再通知', () => withStorage({}, async (fake) => {
  const hits = [];
  const unsub = siteRules.onSiteRulesChanged(() => hits.push('a'));
  siteRules.onSiteRulesChanged('不是函数'); // 非函数：忽略，不订阅
  await siteRules.setSiteRule('example.com', 'allow');
  assert.deepEqual(hits, [], '自己写：commit 直接换缓存，不经过 invalidate，订阅者不收通知');
  assert.equal(await siteRules.getSiteState('example.com'), 'allow', '自己写完缓存直接是新的');
  // 别的界面改了存储 → 变化事件 → 订阅者收到通知；回调里重新读，读到的是新值
  fake.data.siteRules = { v: 1, rules: { 'example.com': { mode: 'block', updatedAt: 7 } } };
  fake.emit({ siteRules: { oldValue: {}, newValue: fake.data.siteRules } }, 'local');
  assert.deepEqual(hits, ['a'], '存储事件来了：订阅者被通知');
  assert.equal(await siteRules.getSiteState('example.com'), 'block');
  // 订阅者出错：错误吞掉，别的订阅者照常收、读取照常
  const errs = [];
  siteRules.onSiteRulesChanged(() => {
    errs.push(1);
    throw new Error('订阅者炸了');
  });
  fake.emit({ siteRules: { newValue: fake.data.siteRules } }, 'local');
  assert.deepEqual(hits, ['a', 'a'], '第一个订阅者照常收到');
  assert.deepEqual(errs, [1], '出错的订阅者被调了，但错误不外抛');
  assert.equal(await siteRules.getSiteState('example.com'), 'block');
  // 取消订阅
  assert.equal(unsub(), true, '返回取消函数');
  fake.emit({ siteRules: { newValue: fake.data.siteRules } }, 'local');
  assert.deepEqual(hits, ['a', 'a'], '取消以后不再通知');
  assert.deepEqual(errs, [1, 1], '没取消的还在收');
}));

// ======================================================================
// 设置页面板的纯函数（src/options/site-rules-panel.js）
// ======================================================================

t('面板纯函数：parseSiteInput——完整网址 / 带路径 / 主机名 / www. / 端口 / IP / 前后空格；认不出的返回空串', () => {
  assert.equal(sitePanel.parseSiteInput('https://docs.example.com/page?x=1'), 'docs.example.com', '完整网址取主机名');
  assert.equal(sitePanel.parseSiteInput('example.com/a/b'), 'example.com', '带路径的主机名');
  assert.equal(sitePanel.parseSiteInput('Docs.Example.com'), 'docs.example.com', '主机名转小写');
  assert.equal(sitePanel.parseSiteInput('www.docs.example.com'), 'docs.example.com', '去 www.');
  assert.equal(sitePanel.parseSiteInput('example.com:8080'), 'example.com', '去端口');
  assert.equal(sitePanel.parseSiteInput('127.0.0.1:3000/admin'), '127.0.0.1', 'IP 也算网站');
  assert.equal(sitePanel.parseSiteInput('  https://WWW.Example.COM/  '), 'example.com', '前后空格去掉');
  assert.equal(sitePanel.parseSiteInput(null), '', '非字符串按空串算');
  for (const bad of ['', '   ', 'javascript:alert(1)', 'chrome://extensions/', 'not a url', 'mailto:a@b.c']) {
    assert.equal(sitePanel.parseSiteInput(bad), '', `认不出：${JSON.stringify(bad) ?? 'undefined'}`);
  }
});

t('面板纯函数：formatLastUsed——今天 / 昨天 / N 天前（7 天以内含第 7 天）/ 更早的日期 / 从来没有，now 固定', () => {
  const now = 1700000000000;
  const DAY = 86400000;
  const hmOf = (t) => {
    const d = new Date(t);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };
  const ymdOf = (t) => {
    const d = new Date(t);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  assert.equal(sitePanel.formatLastUsed(now, now), `今天 ${hmOf(now)}`);
  assert.equal(sitePanel.formatLastUsed(now - DAY, now), `昨天 ${hmOf(now - DAY)}`);
  assert.equal(sitePanel.formatLastUsed(now - 2 * DAY, now), '2 天前');
  assert.equal(sitePanel.formatLastUsed(now - 7 * DAY, now), '7 天前', '7 天以内（含第 7 天）→ N 天前');
  assert.equal(sitePanel.formatLastUsed(now - 8 * DAY, now), ymdOf(now - 8 * DAY), '更早 → YYYY-MM-DD');
  assert.equal(sitePanel.formatLastUsed(now - 30 * DAY, now), ymdOf(now - 30 * DAY));
  for (const ts of [undefined, null, 0, -5, NaN, 'x']) {
    assert.equal(sitePanel.formatLastUsed(ts, now), '—', `从来没有：${JSON.stringify(ts) ?? 'undefined'}`);
  }
  assert.equal(sitePanel.formatLastUsed(now, undefined), '—', 'now 不对也按「从来没有」显示');
});

t('面板纯函数：visibleRules——搜索包含匹配不分大小写、按 updatedAt 从新到旧、返回的是副本', () => {
  const rules = {
    'a.example': { mode: 'allow', updatedAt: 5 },
    'b.example': { mode: 'block', updatedAt: 9, lastUsedAt: 3 },
    'mail.a.example': { mode: 'block', updatedAt: 1 },
    'docs.example.com': { mode: 'allow', updatedAt: 7 },
  };
  assert.deepEqual(sitePanel.visibleRules(rules, ''), [
    { site: 'b.example', mode: 'block', updatedAt: 9, lastUsedAt: 3 },
    { site: 'docs.example.com', mode: 'allow', updatedAt: 7 },
    { site: 'a.example', mode: 'allow', updatedAt: 5 },
    { site: 'mail.a.example', mode: 'block', updatedAt: 1 },
  ], '不搜：全部，updatedAt 从新到旧');
  assert.deepEqual(sitePanel.visibleRules(rules, 'A.EXAMPLE').map((r) => r.site), ['a.example', 'mail.a.example'], '包含匹配、不分大小写，也还是从新到旧');
  assert.deepEqual(sitePanel.visibleRules(rules, '  docs  ').map((r) => r.site), ['docs.example.com'], '搜索词去空格');
  assert.deepEqual(sitePanel.visibleRules(rules, 'none.example'), [], '没有匹配：空清单');
  assert.equal(sitePanel.visibleRules(rules).length, 4, '不传搜索词：不过滤');
  assert.deepEqual(sitePanel.visibleRules(null, ''), [], '规则不是对象：空清单');
  const got = sitePanel.visibleRules(rules, '');
  got[0].mode = 'allow';
  got.pop();
  assert.equal(rules['b.example'].mode, 'block', '改返回值不影响传入的规则');
  assert.equal(Object.keys(rules).length, 4);
});

// ======================================================================
// 串起来：siteKey → 网站规则 → 红线识别 → decide
// ======================================================================

t('串起来：网站规则「总是允许」放行了才记「最近使用」；红线排在网站规则前面；禁止和删除', () => withStorage({}, (fake) => withClock(NOW, async () => {
  const RED = { kind: 2, reason: '点击目标写着「删除」，像是付款、下单、删除、发送或授权一类的操作，建议你确认后再执行。' };
  // 一次有副作用的工具调用该怎么处理（第三批接线的时候大致就是这个顺序）
  const judge = async (url, extra = {}) => {
    const site = siteKey(url);
    const siteState = await siteRules.getSiteState(site);
    const verdict = decide({ tier: 'write', site, siteState, ...extra });
    if (verdict.action === 'run' && verdict.reason === 'site-allowed') await siteRules.touchSiteRule(site);
    return verdict;
  };
  assert.deepEqual(await judge('https://www.example.com/a'), { action: 'ask' }, '没设规则：每次询问');
  await siteRules.setSiteRule('https://example.com', 'allow');
  assert.deepEqual(await judge('https://www.example.com/a'), { action: 'run', reason: 'site-allowed' });
  assert.deepEqual(await judge('http://example.com:8080/b'), { action: 'run', reason: 'site-allowed' }, '同一个网站的别的写法、别的端口');
  assert.deepEqual(await judge('https://mail.example.com/a'), { action: 'ask' }, '子域名是另一个网站');
  assert.deepEqual(await judge('https://www.example.com/a', { mode: 'bypassPermissions' }), { action: 'run', reason: 'bypass-mode' }, '档位开关的范围更大，报它');
  assert.deepEqual(await judge('https://www.example.com/a', { redLine: RED }), { action: 'redline', reason: 'redline', redLine: RED }, '红线排在网站规则前面：「总是允许」也绕不过');
  assert.deepEqual(await judge('https://www.example.com/a', { tier: 'read' }), { action: 'run', reason: 'read-only' }, '只读工具先走');
  assert.equal((await siteRules.loadSiteRules())['example.com'].lastUsedAt, NOW, '网站规则放行了两次，一分钟内「最近使用」只记一次');
  assert.equal(fake.writes, 2, '设规则一次 + 记使用一次');
  await siteRules.setSiteRule('example.com', 'block');
  assert.deepEqual(await judge('https://example.com/a'), { action: 'block', reason: 'site-blocked' }, '改成禁止');
  await siteRules.removeSiteRule('example.com');
  assert.deepEqual(await judge('https://example.com/a'), { action: 'ask' }, '删掉规则：回到每次询问');
})));

t('串起来：红线识别和判定不改入参——同一条输入永远同一个结果', () => {
  const op = { kind: 'click', url: 'https://github.com/login', signals: NO_INPUTS, targetText: 'Sign in' };
  const before = JSON.stringify(op);
  const first = detectRedLine(op);
  assert.deepEqual(detectRedLine(op), first);
  assert.equal(JSON.stringify(op), before, '不改入参');
  const facts = { tier: 'write', site: 'github.com', siteState: 'allow', mode: 'bypassPermissions', redLine: first };
  const factsBefore = JSON.stringify(facts);
  const verdict = decide(facts);
  assert.deepEqual(decide(facts), verdict);
  assert.equal(JSON.stringify(facts), factsBefore, '不改入参（里面的红线对象也没动）');
});

// ======================================================================
// 纯函数模块不碰浏览器
// ======================================================================

// 只留代码：注释、字符串、模板串、正则的字面内容都去掉——里面出现的名字不算「用了」
function codeOnly(src) {
  const KEYWORDS = new Set('return typeof case in of instanceof delete void do else new throw yield await'.split(' '));
  // 这个斜杠是正则的开头还是除号：前面是运算符、括号、逗号……或者 return 这类关键字，才是正则
  const regexCanStart = () => {
    const m = /[\w$)\]]+\s*$/.exec(out);
    return !m || !/[\w$]/.test(m[0]) || KEYWORDS.has(m[0].trim());
  };
  let out = '';
  let state = 'code';
  let quote = '';
  let cls = false; // 正则里在字符类 [...] 里面
  let braces = 0; // 代码里的花括号深度
  const opens = []; // 模板串每层 ${ 进入时的花括号深度
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const n = src[i + 1];
    if (state === 'line') {
      if (c === '\n') { state = 'code'; out += c; }
    } else if (state === 'block') {
      if (c === '*' && n === '/') { state = 'code'; i++; out += ' '; }
    } else if (state === 'quote') {
      if (c === '\\') i++;
      else if (c === quote) { state = 'code'; out += '""'; }
      else if (c === '\n') { state = 'code'; out += c; }
    } else if (state === 'template') {
      if (c === '\\') i++;
      else if (c === '`') { state = 'code'; out += '""'; }
      else if (c === '$' && n === '{') { state = 'code'; opens.push(braces); i++; out += '('; }
    } else if (state === 'regex') {
      if (c === '\\') i++;
      else if (c === '[') cls = true;
      else if (c === ']') cls = false;
      else if (c === '/' && !cls) { state = 'code'; out += ' '; }
      else if (c === '\n') { state = 'code'; out += c; }
    } else if (c === '/' && n === '/') { state = 'line'; i++; }
    else if (c === '/' && n === '*') { state = 'block'; i++; }
    else if (c === "'" || c === '"') { state = 'quote'; quote = c; }
    else if (c === '`') state = 'template';
    else if (c === '/' && regexCanStart()) state = 'regex';
    else if (c === '{') { braces++; out += c; }
    else if (c === '}') {
      if (opens.length && braces === opens[opens.length - 1]) { opens.pop(); state = 'template'; out += ')'; }
      else braces--;
      out += c;
    } else out += c;
  }
  return out;
}

// 纯函数模块要在扩展页和 bridge（Node）两边原样加载，所以不碰这些
const BROWSER_THINGS = [
  ['chrome.', /\bchrome\s*\./],
  ['window', /\bwindow\b/],
  ['document', /\bdocument\b/],
  ['navigator', /\bnavigator\b/],
  ['globalThis', /\bglobalThis\b/],
  ['localStorage / sessionStorage / indexedDB', /\b(localStorage|sessionStorage|indexedDB)\b/],
  ['fetch / XMLHttpRequest / WebSocket / importScripts', /\b(fetch|XMLHttpRequest|WebSocket|importScripts)\s*\(/],
  ['require / eval', /\b(require|eval)\s*\(/],
  ['process', /\bprocess\b/],
  ['setTimeout / setInterval', /\b(setTimeout|setInterval)\s*\(/],
];

t('纯函数模块的源码里没有 chrome.、window、document、存储、网络、定时器（private-address / decide / redline / sensitive-input）', () => {
  // 全局对象只许读 globalThis.URL：交给运行环境自己的网址解析器归一，扩展和 Node 都有
  const ONLY_GLOBAL = { 'private-address.js': 'URL' };
  for (const name of ['private-address.js', 'decide.js', 'redline.js', 'sensitive-input.js']) {
    const src = moduleSource(name);
    const code = codeOnly(src);
    assert.ok(code.length > src.length / 3, `${name}：去掉注释和字面内容以后剩得太少，codeOnly 认错了`);
    for (const [thing, re] of BROWSER_THINGS.filter(([thing]) => thing !== 'globalThis')) assert.doesNotMatch(code, re, `${name} 用了 ${thing}：它要能在扩展和 bridge（Node）两边原样加载`);
    assert.doesNotMatch(code, /\bglobalThis\b(?!\s*\.\s*\w+)/, `${name} 把 globalThis 整个拿去用了`);
    const allowed = ONLY_GLOBAL[name];
    assert.deepEqual([...code.matchAll(/\bglobalThis\s*\.\s*(\w+)/g)].map((m) => m[1]), allowed ? [allowed] : [], allowed ? `${name} 全局对象只许读 globalThis.${allowed}` : `${name} 不碰全局对象`);
    assertPlainModule(name, src, code);
  }
});

// 这几个模块零依赖：要 import 也只 import 同目录的兄弟模块；去掉 export、import 以后要能当普通脚本解析
// （sensitive-input 第三批要把源码原样嵌进页面脚本）
function assertPlainModule(name, src, code) {
  const imports = [...src.matchAll(/^\s*import\s+[\s\S]*?\s+from\s*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
  assert.ok(imports.every((spec) => /^\.\/[a-z-]+\.js$/.test(spec)), `${name} 只 import 同目录的兄弟模块，现在是：${imports.join('、')}`);
  assert.doesNotMatch(code, /\bimport\s*\(/, `${name} 不动态 import`);
  assert.doesNotThrow(() => new Function(src.replace(/^export\s+/gm, '').replace(/^\s*import\b.*$/gm, '')), `${name} 去掉 export、import 以后要能当普通脚本解析`);
}

t('site-rules 是唯一碰存储的，也只碰 chrome.storage，不碰别的扩展接口、不碰 DOM', () => {
  const src = moduleSource('site-rules.js');
  const code = codeOnly(src);
  const apis = [...new Set([...code.matchAll(/\bchrome\s*\.\s*(\w+)/g)].map((m) => m[1]))];
  assert.deepEqual(apis, ['storage'], '只用 chrome.storage');
  assert.doesNotMatch(code, /\bglobalThis\b(?!\s*\.\s*chrome\b)/, 'globalThis 只用来取 chrome');
  for (const [thing, re] of BROWSER_THINGS.filter(([thing]) => thing !== 'chrome.' && thing !== 'globalThis')) assert.doesNotMatch(code, re, `site-rules.js 用了 ${thing}`);
  assertPlainModule('site-rules.js', src, code);
});

if (UPDATE) updatePins();
