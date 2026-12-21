// ⌘K 命令面板纯函数单元（第二十八轮）：匹配口径 / 会话排序与上限 / 循环取档 / 分节结果。
// 模块零 import、零 DOM 依赖，Node 直接 import（import 成功本身就是「不碰浏览器全局」的断言）。
// 用法：node scripts/test-command-palette-unit.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RECENT_LIMIT, lastActiveOf, matchesQuery, pickActions, pickConvs,
  nextOptionValue, buildSections, createCommandPalette,
} from '../src/ui/command-palette.js';

const ACTIONS = [
  { label: '新对话', icon: 'plus', run: () => 1 },
  { label: '切换引擎', icon: 'bot', run: () => 2 },
  { label: '切换权限档', icon: 'warn', run: () => 3 },
  { label: '导出当前对话', icon: 'download', run: () => 4 },
  { label: '打开设置', icon: 'gear', run: () => 5 },
  { label: '打开网站规则页', icon: 'globe', run: () => 6 },
  { label: '打开独立聊天页', icon: 'message', run: () => 7 },
  { label: '跳到最新', icon: 'arrowDown', run: () => 8 },
];

// lastActive 递增，顺序故意乱排：排序口径只认 lastActive
const conv = (id, title, at, items = [{ createdAt: at }]) => ({ id, title, createdAt: at - 10, items });
const CONVS = [
  conv('c1', '翻译项目讨论', 1000),
  conv('c2', '周末计划', 9000),
  conv('c3', 'API 设计评审', 5000),
  conv('c4', '翻译术语表', 7000),
];

test('lastActiveOf：最后一条消息时间，回退会话创建时间，再回退 0', () => {
  assert.equal(lastActiveOf({ createdAt: 5, items: [{ createdAt: 1 }, { createdAt: 7 }] }), 7);
  assert.equal(lastActiveOf({ createdAt: 5, items: [] }), 5);
  assert.equal(lastActiveOf({ items: [{ createdAt: 3 }] }), 3);
  assert.equal(lastActiveOf({}), 0);
  assert.equal(lastActiveOf(null), 0);
});

test('matchesQuery：大小写不敏感子串，空查询全过', () => {
  assert.equal(matchesQuery('导出当前对话', ''), true);
  assert.equal(matchesQuery('导出当前对话', '导出'), true);
  assert.equal(matchesQuery('Export Conversation', 'CONV'), true);
  assert.equal(matchesQuery('导出当前对话', '导入'), false);
  assert.equal(matchesQuery('', 'x'), false);
  assert.equal(matchesQuery(undefined, ''), true);
});

test('pickActions：子串过滤，保持注册表顺序，run 原样透传', () => {
  const hit = pickActions(ACTIONS, '切换');
  assert.deepEqual(hit.map((a) => a.label), ['切换引擎', '切换权限档']);
  assert.equal(hit[0].run, ACTIONS[1].run);
  assert.equal(pickActions(ACTIONS, '').length, 8);
  assert.equal(pickActions(ACTIONS, '设置')[0].label, '打开设置');
  assert.deepEqual(pickActions(undefined, ''), []);
});

test('pickConvs：title 子串过滤 + lastActive 从新到旧 + 上限 10', () => {
  const hit = pickConvs(CONVS, '翻译');
  assert.deepEqual(hit.map((c) => c.id), ['c4', 'c1']); // 7000 > 1000
  const all = pickConvs(CONVS, '');
  assert.deepEqual(all.map((c) => c.id), ['c2', 'c4', 'c3', 'c1']);
  // 上限：11 条取最近 10 条，最新的在首
  const many = Array.from({ length: 11 }, (_, i) => conv(`m${i}`, `会话${i}`, i + 1));
  const top = pickConvs(many, '');
  assert.equal(top.length, RECENT_LIMIT);
  assert.equal(top[0].id, 'm10');
  assert.equal(top[9].id, 'm1');
  assert.deepEqual(pickConvs(CONVS, '没有'), []);
});

test('nextOptionValue：循环下一档，当前值不在列表落到第一档', () => {
  const opts = ['default', 'acceptEdits', 'bypassPermissions'];
  assert.equal(nextOptionValue(opts, 'default'), 'acceptEdits');
  assert.equal(nextOptionValue(opts, 'acceptEdits'), 'bypassPermissions');
  assert.equal(nextOptionValue(opts, 'bypassPermissions'), 'default'); // 循环回绕
  assert.equal(nextOptionValue(opts, ''), 'default');
  assert.equal(nextOptionValue(opts, '垃圾值'), 'default');
  assert.equal(nextOptionValue(['only'], 'only'), 'only');
});

test('buildSections：无输入 = 动作全量 + 最近会话（上限内），动作节在前', () => {
  const { sections, flat } = buildSections({ actions: ACTIONS, convs: CONVS, q: '', currentId: 'c3' });
  assert.deepEqual(sections.map((s) => s.title), ['动作', '最近会话']);
  assert.equal(sections[0].items.length, 8);
  assert.equal(sections[1].items.length, 4);
  assert.deepEqual(flat.map((i) => i.type), ['action', 'action', 'action', 'action', 'action', 'action', 'action', 'action', 'conv', 'conv', 'conv', 'conv']);
  assert.deepEqual(flat.slice(8).map((i) => i.convId), ['c2', 'c4', 'c3', 'c1']);
  // 动作项带 badge「动作」，run 从注册表透传
  assert.equal(flat[0].badge, '动作');
  assert.equal(flat[0].run, ACTIONS[0].run);
  // 当前会话 badge「当前」，其余「会话」
  assert.deepEqual(flat.slice(8).map((i) => i.badge), ['会话', '会话', '当前', '会话']);
});

test('buildSections：有输入 = 分节过滤（动作节 + 会话节）', () => {
  const { sections, flat } = buildSections({ actions: ACTIONS, convs: CONVS, q: '切', currentId: '' });
  assert.deepEqual(sections.map((s) => s.title), ['动作']); // 「切」不匹配任何会话标题——会话节为空不画
  assert.deepEqual(flat.map((i) => i.label), ['切换引擎', '切换权限档']);

  const both = buildSections({ actions: ACTIONS, convs: CONVS, q: '设置', currentId: '' });
  assert.deepEqual(both.flat.map((i) => i.label), ['打开设置']); // 会话无匹配

  const convOnly = buildSections({ actions: ACTIONS, convs: CONVS, q: '周末', currentId: '' });
  assert.deepEqual(convOnly.sections.map((s) => s.title), ['会话']);
  assert.deepEqual(convOnly.flat.map((i) => i.convId), ['c2']);
});

test('buildSections：全无匹配 = 空分节（UI 画「没有匹配的命令或对话」）', () => {
  const { sections, flat } = buildSections({ actions: ACTIONS, convs: CONVS, q: '不存在的命令', currentId: '' });
  assert.deepEqual(sections, []);
  assert.deepEqual(flat, []);
});

test('createCommandPalette：Node 里调用不碰 DOM（DOM 到首次 open 才建）', () => {
  const ctl = createCommandPalette({
    getActions: () => ACTIONS,
    getConvs: () => CONVS,
    currentId: () => 'c1',
    isBlocked: () => false,
    switchConv: () => {},
    icon: () => null,
    onFocusComposer: () => {},
  });
  assert.equal(typeof ctl.open, 'function');
  assert.equal(typeof ctl.close, 'function');
  assert.equal(typeof ctl.toggle, 'function');
  assert.equal(ctl.isOpen(), false); // 未建 DOM：恒为关
});
