// 敏感输入框脱敏（PRD PS-3）的单元测试（node:test，不开浏览器、不联网）。
//   src/perm/sensitive-input.js   isSensitiveInput：识别规则（四条规则任何一条成立就是敏感），
//                                 行为样例的权威钉死在 scripts/test-perm-unit.mjs，这里只做
//                                 四类规则的自查表 + 误伤对照，两边不重复维护
//   src/perm/sensitive-view.js    sensitiveFieldView：取值出口的遮罩视图（值 →「（已隐藏）」，
//                                 行内标注「这是敏感输入框」，元素照常列出）
//   src/content/injected.js       五个取值出口（getSelectionText 选中内容 / snapInteractive
//                                 交互快照 / clickByRef 点击返回文本 / pageFacts 点击目标描述 /
//                                 typeByRef 输入框写入，r41 起）
//                                 原样嵌入上面两个函数，这里逐字比对 + 取出来跑行为
// 用法：node scripts/test-sensitive-input.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isSensitiveInput } from '../src/perm/sensitive-input.js';
import { sensitiveFieldView } from '../src/perm/sensitive-view.js';
import * as injected from '../src/content/injected.js';

// ---------- 识别规则自查表（技术方案 3.4，偏严：误伤代价小，多遮一个 AI 只是看不到它的值） ----------

const SENSITIVE = [
  // 规则 1：type 是 password
  [{ type: 'password' }, '规则1：type=password'],
  [{ type: 'PASSWORD ', value: 'hello' }, '规则1：type 不挑大小写和首尾空格'],
  [{ type: 'PassWord', value: '' }, '规则1：驼峰也认'],
  // 规则 2：autocomplete 的整段提示
  [{ type: 'text', autocomplete: 'current-password' }, '规则2：current-password'],
  [{ type: 'text', autocomplete: 'new-password' }, '规则2：new-password'],
  [{ type: 'text', autocomplete: 'cc-number' }, '规则2：cc-number'],
  [{ type: 'text', autocomplete: 'section-cc shipping cc-number' }, '规则2：多段提示的末段才算'],
  [{ type: 'text', autocomplete: 'CC-EXP-MONTH' }, '规则2：不挑大小写'],
  [{ type: 'text', autocomplete: 'cc-exp-year' }, '规则2：cc-exp-year'],
  [{ type: 'tel', autocomplete: 'one-time-code' }, '规则2：one-time-code'],
  // 规则 3（中文词）：字段名 / id / 提示 / 无障碍标签 / label，包含就算
  [{ type: 'text', placeholder: '请输入密码' }, '规则3中文：placeholder'],
  [{ type: 'text', name: 'user_password' }, '规则3中文：name'],
  [{ type: 'text', id: 'smsCode', placeholder: '短信验证码' }, '规则3中文：placeholder'],
  [{ type: 'text', ariaLabel: '动态码' }, '规则3中文：ariaLabel'],
  [{ type: 'text', label: '校验码' }, '规则3中文：label'],
  [{ type: 'text', id: 'user_卡号' }, '规则3中文：id'],
  [{ type: 'text', label: '银行卡' }, '规则3中文：label'],
  [{ type: 'text', ariaLabel: '信用卡有效期' }, '规则3中文：ariaLabel'],
  [{ type: 'text', placeholder: '安全码' }, '规则3中文：placeholder'],
  [{ type: 'text', name: '有效期' }, '规则3中文：name'],
  // 规则 3（英文词组）：整词、连字符 / 下划线 / 驼峰 / 数字边界都切开再比
  [{ type: 'text', name: 'user-password' }, '规则3英文：连字符切开'],
  [{ type: 'text', id: 'cardNumber' }, '规则3英文：驼峰切开'],
  [{ type: 'text', name: 'password1' }, '规则3英文：字母与数字边界切开'],
  [{ type: 'text', placeholder: 'Verification Code' }, '规则3英文：词组要连着'],
  [{ type: 'text', ariaLabel: 'verification_code' }, '规则3英文：下划线切开'],
  [{ type: 'text', name: 'CVV' }, '规则3英文：CVV'],
  [{ type: 'text', id: 'cvc_field' }, '规则3英文：cvc'],
  [{ type: 'text', label: 'Card Number' }, '规则3英文：Card Number'],
  [{ type: 'text', placeholder: 'Card Expiry Date' }, '规则3英文：expiry'],
  [{ type: 'text', ariaLabel: 'PASSCODE' }, '规则3英文：passcode'],
  // 规则 4：值的形态（像卡号：去空格横线后 13~19 位纯数字）
  [{ type: 'text', value: '4111 1111 1111 1111' }, '规则4：卡号带空格'],
  [{ type: 'text', value: '4111-1111-1111-1111' }, '规则4：卡号带横线'],
  [{ type: 'text', value: '4111111111111' }, '规则4：13 位下限'],
  [{ type: 'text', value: '4111111111111111111' }, '规则4：19 位上限'],
  // 规则 4：像验证码（4~8 位纯数字 + 只收数字 + 长度上限 ≤ 8）
  [{ value: '123456', type: 'number', maxlength: 6 }, '规则4：验证码形态'],
  [{ value: '1234', inputmode: 'numeric', maxlength: '4' }, '规则4：inputmode 数字'],
  [{ value: '12345678', pattern: '[0-9]*', maxlength: 8 }, '规则4：pattern 只描述数字'],
  [{ value: '12 34', inputmode: 'numeric', maxlength: 4 }, '规则4：值里的空格先剥掉'],
];
const ORDINARY = [
  // 规则 1 的对照
  [{ type: 'text', value: 'hello' }, '普通文本框'],
  [{ type: 'search', value: '' }, '搜索框'],
  // 规则 2 的对照：整段相等才算
  [{ type: 'text', autocomplete: 'off' }, 'autocomplete=off'],
  [{ type: 'text', autocomplete: 'current-password-extra' }, 'autocomplete 整段不等'],
  [{ type: 'text', autocomplete: 'name' }, 'autocomplete=name'],
  // 规则 3 的对照：包含即命中是故意的（偏严），这里钉的是英文整词边界与无关词
  [{ type: 'text', name: 'username' }, 'username 不切出 password'],
  [{ type: 'text', name: 'myotp' }, 'myotp 不是整词 otp'],
  [{ type: 'text', id: 'cardholder' }, 'cardholder 不切出 card number'],
  [{ type: 'text', name: 'pass' }, 'pass 不是 password'],
  [{ type: 'text', name: 'expired-at' }, 'expired 不是 expiry'],
  [{ type: 'text', placeholder: '用户名 / 邮箱' }, '无关中文'],
  [{ type: 'text', label: '备注' }, '无关中文'],
  // 规则 4 的对照
  [{ type: 'text', value: '411111111111' }, '12 位，不像卡号'],
  [{ type: 'text', value: '411111111111111111111' }, '21 位，不像卡号'],
  [{ type: 'tel', value: '123456' }, 'tel 不算只收数字'],
  [{ type: 'number', value: '123456' }, '没有长度上限不算'],
  [{ type: 'text', value: '123456', maxlength: 6 }, '不收数字的话 6 位也不算'],
  [{ type: 'number', value: '123456789', maxlength: 8 }, '9 位超出 4~8'],
  [{ type: 'number', value: '12345', maxlength: 9 }, '上限超过 8 不算'],
  [{ type: 'number', value: '12.5', maxlength: 6 }, '不是纯数字'],
  [{ type: 'text', value: '(555) 010-9999' }, '电话号码形态'],
  [{ type: 'text', value: 'hello world' }, '普通文字'],
];
const FIELDS = ['name', 'id', 'placeholder', 'ariaLabel', 'label'];
const AUTO_WORDS = [
  'current-password', 'new-password', 'cc-number', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-csc', 'one-time-code',
];
const ZH_WORDS = ['密码', '验证码', '动态码', '校验码', '短信码', '卡号', '银行卡', '信用卡', '安全码', '有效期'];
const EN_WORDS = [
  ['password'], ['passcode'], ['otp'], ['verification', 'code'], ['security', 'code'], ['cvv'], ['cvc'],
  ['card', 'number'], ['expiry'],
];

test('isSensitiveInput：四类规则自查表逐条钉死（敏感命中、普通不误伤）', () => {
  assert.ok(SENSITIVE.length >= 35 && ORDINARY.length >= 20, '自查表没写全');
  for (const [a, why] of SENSITIVE) assert.equal(isSensitiveInput(a), true, `该敏感（${why}）：${JSON.stringify(a)}`);
  for (const [a, why] of ORDINARY) assert.equal(isSensitiveInput(a), false, `不该敏感（${why}）：${JSON.stringify(a)}`);
  // 规则 2 的全部自动填充提示词，单独当提示就命中
  for (const w of AUTO_WORDS) {
    assert.equal(isSensitiveInput({ type: 'text', autocomplete: w }), true, `autocomplete ${w}`);
  }
  // 规则 3：中文词 / 英文词组放进任何一个字段都命中
  for (const f of FIELDS) {
    for (const w of ZH_WORDS) assert.equal(isSensitiveInput({ type: 'text', [f]: `前缀${w}后缀` }), true, `${f}=${w}`);
    const glue = (g) => (g.length === 1 ? g[0] : `${g[0]}_${g.slice(1).join('_')}`);
    for (const g of EN_WORDS) assert.equal(isSensitiveInput({ type: 'text', [f]: glue(g) }), true, `${f}=${g.join(' ')}`);
  }
  // 缺 attrs / 空对象都不当敏感（缺字段按最保守是「没有线索」，不是「没有值」）
  for (const a of [undefined, null, 'x', 0, {}, []]) assert.equal(isSensitiveInput(a), false, JSON.stringify(a));
});

// ---------- 遮罩视图（取值出口用） ----------

const MASKED = { value: '（已隐藏）', note: '这是敏感输入框' };
// 假元素：只给 sensitiveFieldView 会读的成员（type / value / maxLength / labels 直读，其余走 getAttribute）
const field = (props = {}, attrs = {}) => ({
  type: props.type != null ? props.type : 'text',
  value: props.value != null ? props.value : '',
  maxLength: props.maxLength,
  labels: props.labels,
  getAttribute: (n) => (Object.prototype.hasOwnProperty.call(attrs, n) ? attrs[n] : null),
});
// [元素, 期望结果]，遮罩视图与各处嵌入的行为检查共用
const FAKE_VIEWS = [
  [field({ type: 'password', value: 'PW-SECRET-777' }), MASKED],
  [field({ value: '993344' }, { placeholder: '短信验证码' }), MASKED],
  [field({ value: '4111 1111 1111 1111' }, { name: 'card_number' }), MASKED],
  [field({ value: 'VC-SECRET-888' }, { 'aria-label': '信用卡安全码' }), MASKED],
  [field({ value: 'hello', labels: [{ textContent: 'Card Number' }] }), MASKED],
  [field({ value: 'hello' }, { id: 'otp_field' }), MASKED],
  [field({ type: 'textarea', value: 'NOTE-PLAIN-333', maxLength: 200 }), null],
  [field({ value: 'SEARCH-PLAIN-222' }, { name: 'q' }), null],
  [field({ value: '3' }, { name: 'qty' }), null],
  [field({ value: 'hello world' }, { placeholder: '说点什么' }), null],
  [field(), null],
  [{}, null],
  [null, null],
  ['x', null],
];

test('sensitiveFieldView：敏感的遮值加标注，普通的原样放行（返回 null）', () => {
  for (const [el, want] of FAKE_VIEWS) {
    assert.deepEqual(sensitiveFieldView(el), want, `${JSON.stringify(el && el.type)} ${JSON.stringify(el && el.value)}`);
  }
  // labelText 参数：调用方已经拿到的关联 label 文字
  assert.deepEqual(sensitiveFieldView(field({ value: 'EXP-SECRET-999' }), '有效期'), MASKED);
  assert.deepEqual(sensitiveFieldView(field({ value: 'hello' }), '备注'), null);
  // 密码框：值不参与形态判断（类型已经认出它），值本身也不带出页面
  assert.deepEqual(sensitiveFieldView(field({ type: 'password', value: 'a'.repeat(40) })), MASKED);
  assert.deepEqual(sensitiveFieldView(field({ type: 'password', value: 'PW-SECRET-777' }), '用户名'), MASKED);
  // 20 位纯数字：超出卡号上限，普通
  assert.equal(sensitiveFieldView(field({ value: '4'.repeat(20) })), null);
  // aria-labelledby：指到的文字算无障碍标签（Node 下临时装个假 document）
  const byId = { 'lbl-1': { textContent: '银行卡号' }, 'lbl-empty': { textContent: '' } };
  globalThis.document = { getElementById: (id) => byId[id] || null };
  try {
    assert.deepEqual(sensitiveFieldView(field({ value: 'VC-SECRET-888' }, { 'aria-labelledby': 'lbl-1' })), MASKED);
    // 指到的元素没文字：退回 aria-label
    assert.deepEqual(
      sensitiveFieldView(field({ value: 'VC-SECRET-888' }, { 'aria-labelledby': 'lbl-empty', 'aria-label': '验证码' })),
      MASKED,
    );
    // 指不到 / 没有文字可依：普通
    assert.equal(sensitiveFieldView(field({ value: 'hello' }, { 'aria-labelledby': 'nope' })), null);
  } finally {
    delete globalThis.document;
  }
});

// ---------- 五个取值出口的嵌入一致性（规则只留一份） ----------

const SITES = ['getSelectionText', 'snapInteractive', 'clickByRef', 'pageFacts', 'typeByRef'];
// 从函数源码里抠出内嵌的函数：找到 `function <名>(<参>) {`，取到同缩进的收尾 `}`
const extractFn = (ownerText, name, params) => {
  const lines = ownerText.split(/\r?\n/);
  const head = new RegExp(`^[ \\t]*function ${name}\\(${params}\\) \\{$`);
  const at = lines.findIndex((l) => head.test(l));
  if (at < 0) return null;
  const lead = /^[ \t]*/.exec(lines[at])[0];
  const close = lines.findIndex((l, i) => i > at && l === `${lead}}`);
  if (close < 0) return null;
  return lines.slice(at, close + 1).map((l) => l.trim());
};
// 金源：模块文件里的 `export function <名>(<参>) {` 到同缩进的收尾 `}`，去掉 export
const golden = (file, signature) => {
  const lines = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8').split(/\r?\n/);
  const from = lines.findIndex((l) => l.startsWith(`export function ${signature}`));
  assert.ok(from >= 0, `${file} 里找不到 export function ${signature}`);
  const to = lines.findIndex((l, i) => i > from && l === '}');
  assert.ok(to > from, `${file} 里 ${signature} 的函数体没有闭合`);
  return lines.slice(from, to + 1).map((l, i) => (i === 0 ? l.replace(/^export /, '') : l)).map((l) => l.trim());
};

test('五个取值出口嵌的 isSensitiveInput / sensitiveFieldView 与 src/perm/ 的源码逐字相同，行为也相同', () => {
  const isGolden = golden('../src/perm/sensitive-input.js', 'isSensitiveInput(attrs)');
  const viewGolden = golden('../src/perm/sensitive-view.js', 'sensitiveFieldView(el, labelText)');
  assert.ok(isGolden.some((l) => l.includes('验证码')), '金源词表没读到');
  assert.ok(viewGolden.some((l) => l.includes('（已隐藏）')) && viewGolden.some((l) => l.includes('这是敏感输入框')), '金源固定文案没读到');
  for (const site of SITES) {
    const src = injected[site].toString();
    // 文字一致
    const isEmb = extractFn(src, 'isSensitiveInput', 'attrs');
    assert.ok(isEmb, `${site} 里没有嵌 isSensitiveInput`);
    assert.deepEqual(isEmb, isGolden, `${site} 里嵌的 isSensitiveInput 文字与 src/perm/sensitive-input.js 不一样：规则只留一份，改了那边就把新源码原样贴进 ${site}`);
    const viewEmb = extractFn(src, 'sensitiveFieldView', 'el, labelText');
    assert.ok(viewEmb, `${site} 里没有嵌 sensitiveFieldView`);
    assert.deepEqual(viewEmb, viewGolden, `${site} 里嵌的 sensitiveFieldView 文字与 src/perm/sensitive-view.js 不一样：改了那边就把新源码原样贴进 ${site}`);
    assert.ok(viewEmb.some((l) => l.includes('（已隐藏）')), `${site} 的遮罩视图没有「（已隐藏）」`);
    assert.ok(viewEmb.some((l) => l.includes('这是敏感输入框')), `${site} 的遮罩视图没有「这是敏感输入框」`);
    assert.equal((src.match(/function isSensitiveInput\(/g) || []).length, 1, `${site} 里 isSensitiveInput 只嵌一份`);
    assert.equal((src.match(/function sensitiveFieldView\(/g) || []).length, 1, `${site} 里 sensitiveFieldView 只嵌一份`);
    // 行为一致：取出来跑，识别表和遮罩视图的假元素样例两边结论全同
    const fnIs = new Function(`return (${isEmb.join('\n')})`)();
    const fnView = new Function('isSensitiveInput', `return (${viewEmb.join('\n')})`)(fnIs);
    assert.equal(typeof fnIs, 'function', `${site}：嵌的 isSensitiveInput 取不出来`);
    assert.equal(typeof fnView, 'function', `${site}：嵌的 sensitiveFieldView 取不出来`);
    for (const [a, why] of SENSITIVE) assert.equal(fnIs(a), true, `${site}：${why}`);
    for (const [a, why] of ORDINARY) assert.equal(fnIs(a), false, `${site}：${why}`);
    for (const [el, want] of FAKE_VIEWS) assert.deepEqual(fnView(el), want, `${site}：${JSON.stringify(el && el.value)}`);
    assert.deepEqual(fnView(field({ type: 'password', value: 'PW-SECRET-777' })), MASKED, `${site}：密码框要遮`);
  }
});

// 遮罩视图文件的结构守卫：只这一个导出函数（它引用 isSensitiveInput，页内嵌入时两个函数成对走）
test('sensitive-view.js 结构：只这一个导出函数，两处固定文案都在', () => {
  const file = readFileSync(fileURLToPath(new URL('../src/perm/sensitive-view.js', import.meta.url)), 'utf8');
  assert.equal((file.match(/^export function /gm) || []).length, 1, 'sensitive-view.js 只该有一个导出函数');
  assert.ok(file.includes('（已隐藏）') && file.includes('这是敏感输入框'), '固定文案没读到');
  assert.ok(file.includes("from './sensitive-input.js'"), 'sensitive-view.js 要引用 isSensitiveInput');
});
