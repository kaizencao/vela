// 敏感输入框识别：一个输入框的值该不该给 AI 看（密码、验证码、银行卡号这一类不该）。
//
// 约束（要把这个函数的源码原样嵌进页面脚本的五个取值出口，并断言各处文字完全相同）：
// 这个文件只有这一个导出函数和它自己的常量——常量写在函数体里，不 import 任何东西，不引用模块外面的变量。
// 函数只收一个纯对象、只返回布尔，不碰 DOM，Node 里可以直接单测（scripts/test-perm-unit.mjs）。
//
// attrs 是元素的属性，都可有可无，缺的当没有：
//   type         input 的 type
//   autocomplete 自动填充提示（autocomplete 属性原文，可以带多段：section-cc shipping cc-number）
//   name  id     字段名、id
//   placeholder  提示文字
//   ariaLabel    无障碍标签（aria-label，或 aria-labelledby 指到的文字）
//   label        关联 <label> 的文字（页内函数取得到就传）
//   maxlength    长度上限（没写这个属性传 -1 或不传）
//   value        当前值
//   inputmode  pattern   只用来判断「这个输入框是不是只收数字」
//
// 四条规则任何一条成立就是敏感：
//   1. type 是 password
//   2. 自动填充提示带 current-password / new-password / cc-number / cc-exp / cc-exp-month / cc-exp-year /
//      cc-csc / one-time-code
//   3. 字段名、id、提示文字、标签里有 密码 / 验证码 / 卡号 …（中文包含就算），或 password / otp / cvv …
//      （英文按整词；连字符、下划线、驼峰、字母与数字的边界都切开再比，所以 user-password、cardNumber 命中，
//      username 不命中）
//   4. 值像卡号（去掉空格和横线后是 13 到 19 位纯数字），或像验证码（4 到 8 位纯数字，并且这个输入框只收数字、
//      长度上限不超过 8）
// 误伤的代价小——多遮一个普通输入框，AI 只是看不到它的值——所以规则偏严。
export function isSensitiveInput(attrs) {
  const ZH_WORDS = ['密码', '验证码', '动态码', '校验码', '短信码', '卡号', '银行卡', '信用卡', '安全码', '有效期'];
  // 英文词，按词组匹配（verification code 是两个词连在一起才算）
  const EN_WORDS = [
    ['password'],
    ['passcode'],
    ['otp'],
    ['verification', 'code'],
    ['security', 'code'],
    ['cvv'],
    ['cvc'],
    ['card', 'number'],
    ['expiry'],
  ];
  const AUTOCOMPLETE_WORDS = [
    'current-password',
    'new-password',
    'cc-number',
    'cc-exp',
    'cc-exp-month',
    'cc-exp-year',
    'cc-csc',
    'one-time-code',
  ];

  if (!attrs || typeof attrs !== 'object') return false;
  const text = (v) => (v == null ? '' : String(v));

  // 1. 类型是密码
  if (text(attrs.type).trim().toLowerCase() === 'password') return true;

  // 2. 自动填充提示。它按空格分成几段，最后一段才是字段类型，所以整段相等才算
  const hints = text(attrs.autocomplete).toLowerCase().split(/\s+/);
  if (hints.some((h) => AUTOCOMPLETE_WORDS.includes(h))) return true;

  // 3. 字段名、id、提示文字、标签
  const fields = [attrs.name, attrs.id, attrs.placeholder, attrs.ariaLabel, attrs.label].map(text);
  if (fields.some((f) => ZH_WORDS.some((w) => f.includes(w)))) return true;
  // 把一段文字切成英文词：小写；驼峰边界（cardNumber）、字母与数字的边界（password1）切开；其余符号都当分隔符
  const tokenize = (s) =>
    s
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .replace(/([a-zA-Z])(\d)/g, '$1 $2')
      .replace(/(\d)([a-zA-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
  // 每个字段单独切词来比：词组要在同一个字段里连着出现（name="card" 配上 placeholder="Number of items" 的不算）
  const hasWords = (tokens, words) => tokens.some((_, i) => words.every((w, j) => tokens[i + j] === w));
  if (fields.some((f) => EN_WORDS.some((words) => hasWords(tokenize(f), words)))) return true;

  // 4. 值的形态
  const digits = text(attrs.value).replace(/[\s-]/g, '');
  if (/^\d{13,19}$/.test(digits)) return true; // 像卡号
  if (/^\d{4,8}$/.test(digits)) {
    const type = text(attrs.type).trim().toLowerCase();
    // 「只收数字」：type 是 number、inputmode 是 numeric，或者 pattern 只描述数字（[0-9]*、\d{6}、[0-9]{4,8}）。
    // 只写 type="tel" 不算——电话号码输入框也是它
    const pattern = text(attrs.pattern).trim().replace(/^\^|\$$/g, '');
    const digitsOnly =
      type === 'number' ||
      text(attrs.inputmode).trim().toLowerCase() === 'numeric' ||
      /^(?:\[0-9\]|\\d)(?:\{\d+(?:,\d*)?\}|[*+?])?$/.test(pattern);
    const limit = /^\d+$/.test(text(attrs.maxlength).trim()) ? Number(text(attrs.maxlength).trim()) : NaN;
    if (digitsOnly && limit >= 1 && limit <= 8) return true; // 像验证码
  }
  return false;
}
