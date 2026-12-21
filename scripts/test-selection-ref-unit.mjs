// 选中即上下文 纯函数单元（第二十九轮）：发送拼接 / chip 截断。
// 模块零 import、零 DOM 依赖，Node 直接 import（import 成功本身就是「不碰浏览器全局」的断言）。
// 用法：node scripts/test-selection-ref-unit.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QUOTE_MAX_CHARS, CHIP_MAX_CHARS, buildQuoteBlock, clipChipText } from '../src/ui/selection-ref.js';

test('常量钉值：引用块截 2000（qa 菜单同口径）、chip 截 40', () => {
  assert.equal(QUOTE_MAX_CHARS, 2000);
  assert.equal(CHIP_MAX_CHARS, 40);
});

test('buildQuoteBlock：空引用回原样（不产生空引用前缀）', () => {
  assert.equal(buildQuoteBlock('', '这段为什么报错'), '这段为什么报错');
  assert.equal(buildQuoteBlock('   \n\t ', '输入'), '输入');
  assert.equal(buildQuoteBlock(null, '输入'), '输入');
  assert.equal(buildQuoteBlock(undefined, '输入'), '输入');
  // 输入也空：原样回空串，发送管线照旧被「输入为空」守卫拦下
  assert.equal(buildQuoteBlock('', ''), '');
  assert.equal(buildQuoteBlock(null, undefined), '');
});

test('buildQuoteBlock：有引用时按固定格式拼接（引用块在前、空行分隔、输入在后）', () => {
  assert.equal(buildQuoteBlock('TypeError: undefined is not a function', '这段为什么报错'),
    '【引用选中内容】\nTypeError: undefined is not a function\n\n这段为什么报错');
  // 输入为空仍按格式拼（引用必配输入的拦截在 send() 的空输入守卫，不在这层）
  assert.equal(buildQuoteBlock('日志片段', ''), '【引用选中内容】\n日志片段\n\n');
});

test('buildQuoteBlock：引用先去首尾空白，内部换行 / 缩进原样保留', () => {
  assert.equal(buildQuoteBlock('  第一行\n第二行  ', '问'),
    '【引用选中内容】\n第一行\n第二行\n\n问');
  assert.equal(buildQuoteBlock('a\n\n\nb', '问'), '【引用选中内容】\na\n\n\nb\n\n问');
});

test('buildQuoteBlock：超长截 2000 字（边界第 2000 / 2001 字符）', () => {
  const exactly = 'x'.repeat(2000);
  assert.equal(buildQuoteBlock(exactly, '问'), `【引用选中内容】\n${exactly}\n\n问`);
  const over = 'y'.repeat(2001);
  const out = buildQuoteBlock(over, '问');
  const quoted = out.split('\n')[1];
  assert.equal(quoted.length, 2000);
  assert.equal(quoted, 'y'.repeat(2000));
  // 非 ASCII 同口径按字符数截
  const cjk = '中'.repeat(2001);
  assert.equal(buildQuoteBlock(cjk, '问').split('\n')[1], '中'.repeat(2000));
});

test('clipChipText：不超 40 原样，40 字边界不动，41 字截 39 + …', () => {
  assert.equal(clipChipText('短文本'), '短文本');
  assert.equal(clipChipText('a'.repeat(40)), 'a'.repeat(40));
  const over = clipChipText('b'.repeat(41));
  assert.equal(over, 'b'.repeat(39) + '…');
  assert.equal(over.length, 40);
  const cjk = '选'.repeat(41);
  assert.equal(clipChipText(cjk), '选'.repeat(39) + '…');
});

test('clipChipText：折叠空白为单空格（chip 单行胶囊）', () => {
  assert.equal(clipChipText('第一行\n第二行'), '第一行 第二行');
  assert.equal(clipChipText('  前后空白  '), '前后空白');
  assert.equal(clipChipText('a\t\tb   c'), 'a b c');
});

test('clipChipText：非字符串与自定义上限', () => {
  assert.equal(clipChipText(null), '');
  assert.equal(clipChipText(undefined), '');
  assert.equal(clipChipText(12345), '12345');
  assert.equal(clipChipText('x'.repeat(11), 10), 'x'.repeat(9) + '…');
  assert.equal(clipChipText('x'.repeat(11), 0), 'x'.repeat(11)); // 11 ≤ 回落的默认 40：原样
  assert.equal(clipChipText('x'.repeat(50), 0), 'x'.repeat(39) + '…'); // 非法上限落回默认 40
});
