// 自动放行（第六轮）的单元测试（node:test，不开浏览器、不联网）。
//   src/perm/perm-mode.js  生效档位唯一算法（effectivePermMode）、session 键名、
//                          确认框 / 提示 / 标记文案（逐字钉住）、设置默认档位归一
//   src/llm/store.js       loadSettings 读时归一（往 globalThis.chrome 装假存储）
// 用法：node scripts/test-perm-mode-unit.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BYPASS_PREFIX, bypassKey, isBypassKey, effectivePermMode, normalizeConvMode, normalizeDefaultMode,
  bypassConfirmLines, bypassEnabledToast, bypassOffToast,
  BYPASS_CONFIRM_TITLE, BYPASS_BANNER_TEXT, BYPASS_ERROR_TOAST,
} from '../src/perm/perm-mode.js';
import { loadSettings } from '../src/llm/store.js';

// ---------- 生效档位：唯一算法 ----------

test('effectivePermMode：自动放行开着就是 bypassPermissions，其余字段再乱也不看', () => {
  assert.equal(effectivePermMode({ bypassOn: true, convMode: 'default', defaultMode: 'default' }), 'bypassPermissions');
  assert.equal(effectivePermMode({ bypassOn: true, convMode: 'acceptEdits', defaultMode: 'acceptEdits' }), 'bypassPermissions');
  assert.equal(effectivePermMode({ bypassOn: true, convMode: 'bypassPermissions', defaultMode: '' }), 'bypassPermissions');
  assert.equal(effectivePermMode({ bypassOn: true, convMode: 'junk', defaultMode: undefined }), 'bypassPermissions');
  assert.equal(effectivePermMode({ bypassOn: true }), 'bypassPermissions');
});

test('effectivePermMode：没开时对话档位优先（只认两种）', () => {
  assert.equal(effectivePermMode({ bypassOn: false, convMode: 'default', defaultMode: 'acceptEdits' }), 'default');
  assert.equal(effectivePermMode({ bypassOn: false, convMode: 'acceptEdits', defaultMode: 'default' }), 'acceptEdits');
  // 旧对话记录里存过的 bypassPermissions 与乱值 / 缺失：按不存在处理
  assert.equal(effectivePermMode({ bypassOn: false, convMode: 'bypassPermissions', defaultMode: 'acceptEdits' }), 'acceptEdits');
  assert.equal(effectivePermMode({ bypassOn: false, convMode: 'junk', defaultMode: 'default' }), 'default');
  assert.equal(effectivePermMode({ bypassOn: false, convMode: '', defaultMode: 'default' }), 'default');
  assert.equal(effectivePermMode({ bypassOn: false, convMode: undefined, defaultMode: 'default' }), 'default');
});

test('effectivePermMode：对话没存档位时落设置默认（同样只认两种），再不行 default', () => {
  assert.equal(effectivePermMode({ bypassOn: false, convMode: '', defaultMode: 'default' }), 'default');
  assert.equal(effectivePermMode({ bypassOn: false, convMode: '', defaultMode: 'acceptEdits' }), 'acceptEdits');
  // 设置里存过的 bypassPermissions 归一成每步审批
  assert.equal(effectivePermMode({ bypassOn: false, convMode: '', defaultMode: 'bypassPermissions' }), 'default');
  assert.equal(effectivePermMode({ bypassOn: false, convMode: '', defaultMode: 'junk' }), 'default');
  assert.equal(effectivePermMode({ bypassOn: false, convMode: '', defaultMode: undefined }), 'default');
  assert.equal(effectivePermMode({}), 'default');
});

test('normalizeConvMode / normalizeDefaultMode：只认两种，其余当不存在 / 回每步审批', () => {
  assert.equal(normalizeConvMode('default'), 'default');
  assert.equal(normalizeConvMode('acceptEdits'), 'acceptEdits');
  assert.equal(normalizeConvMode('bypassPermissions'), '');
  assert.equal(normalizeConvMode(''), '');
  assert.equal(normalizeConvMode(undefined), '');
  assert.equal(normalizeDefaultMode('default'), 'default');
  assert.equal(normalizeDefaultMode('acceptEdits'), 'acceptEdits');
  assert.equal(normalizeDefaultMode('bypassPermissions'), 'default');
  assert.equal(normalizeDefaultMode('junk'), 'default');
  assert.equal(normalizeDefaultMode(undefined), 'default');
});

// ---------- 键名 ----------

test('bypassKey / isBypassKey：omBypass:<对话 id>，别的键不认', () => {
  assert.equal(BYPASS_PREFIX, 'omBypass:');
  assert.equal(bypassKey('conv:abc123'), 'omBypass:conv:abc123');
  assert.ok(isBypassKey('omBypass:conv:abc123'));
  // 已在用的 session 键（pendingTask / pendingPrompt / omChatTab:* / omPdfJob:*）不能认成自动放行
  assert.equal(isBypassKey('pendingTask'), false);
  assert.equal(isBypassKey('pendingPrompt'), false);
  assert.equal(isBypassKey('omChatTab:123'), false);
  assert.equal(isBypassKey('omPdfJob:abc'), false);
  // 前缀相似但不是：omBypassX:... 不以 omBypass: 开头
  assert.equal(isBypassKey('omBypassX:conv:1'), false);
  assert.equal(isBypassKey('omBypass:'), true); // 空对话 id 也是这个前缀的键（界面不会产出，判定按前缀算）
  assert.equal(isBypassKey(''), false);
  assert.equal(isBypassKey(undefined), false);
  assert.equal(isBypassKey(null), false);
  assert.equal(isBypassKey(123), false);
});

// ---------- 文案（逐字钉住）----------

test('确认框标题 / 标记 / 失败提示', () => {
  assert.equal(BYPASS_CONFIRM_TITLE, '开启「自动放行」？');
  assert.equal(BYPASS_BANNER_TEXT, '自动放行已开启 · 点这里切回');
  assert.ok(BYPASS_BANNER_TEXT.startsWith('自动放行已开启')); // 与步骤行备注 bypass-mode 开头一致
  assert.equal(BYPASS_ERROR_TOAST, '没能开启自动放行，请重试');
});

test('确认框：LLM 任务版四句逐字', () => {
  assert.deepEqual(bypassConfirmLines({ engine: 'llm' }), [
    '开启后，AI 可以不经确认直接操作网页、下载和写文件，不再询问。',
    '付款、登录、删除类操作仍然会问你。',
    '在本机或内网的网页上，AI 的点击也不再询问。',
    '建议只在可信环境、只对当前对话开启。',
  ]);
});

test('确认框：Agent 版三句逐字；Claude Code 与 Codex 完全相同', () => {
  const claude = bypassConfirmLines({ engine: 'agent', agentId: 'claude-code' });
  assert.deepEqual(claude, [
    '开启后，Agent 可以不经确认直接在你电脑上执行命令，网页操作也不再询问。',
    '这个模式下 Agent 的操作不会再来问你，付款、登录、删除也拦不住。',
    '建议只在可信环境、只对当前对话开启。',
  ]);
  assert.deepEqual(bypassConfirmLines({ engine: 'agent', agentId: 'codex' }), claude);
  // 这一句（读写本机和内网地址时例外……）是以后 bridge 批次的，这轮不许出现
  const all = claude.join('');
  for (const banned of ['本机', '内网', '仍然会问你', '例外']) {
    assert.ok(!all.includes(banned), `Agent 版不该出现「${banned}」`);
  }
});

test('确认框：LLM 任务版里有「仍然会问你」；engine 缺省按 LLM 任务算', () => {
  assert.ok(bypassConfirmLines({ engine: 'llm' }).join('').includes('仍然会问你'));
  assert.deepEqual(bypassConfirmLines({}), bypassConfirmLines({ engine: 'llm' }));
});

test('开启后的提示：两种引擎逐字，都说只对当前对话有效', () => {
  assert.equal(bypassEnabledToast({ engine: 'llm' }), '已开启自动放行：只对当前对话有效。付款、登录、删除类操作仍然会问你。');
  assert.equal(bypassEnabledToast({ engine: 'agent', agentId: 'claude-code' }), '已开启自动放行：只对当前对话有效。Agent 的操作不再来问你，付款、登录、删除也拦不住。');
  assert.equal(bypassEnabledToast({ engine: 'agent', agentId: 'codex' }), bypassEnabledToast({ engine: 'agent', agentId: 'claude-code' }));
});

test('切回后的提示：带档位名；停了轮带「正在运行的本轮已停止」', () => {
  assert.equal(bypassOffToast('每步审批', true), '已切回「每步审批」，正在运行的本轮已停止');
  assert.equal(bypassOffToast('自动接受编辑', true), '已切回「自动接受编辑」，正在运行的本轮已停止');
  assert.equal(bypassOffToast('每步审批', false), '已切回「每步审批」');
});

// ---------- 设置归一（loadSettings 读时归一，不回写） ----------

function withFakeStorage(saved) {
  globalThis.chrome = { storage: { local: { get: async () => ({ llmSettings: saved }) } } };
}

test('loadSettings：存过 bypassPermissions 的默认档位读作每步审批', async () => {
  withFakeStorage({ agentBridge: { permissionMode: 'bypassPermissions', url: 'ws://127.0.0.1:39217' } });
  const s = await loadSettings();
  assert.equal(s.agentBridge.permissionMode, 'default');
  assert.equal(s.agentBridge.url, 'ws://127.0.0.1:39217'); // 其余字段不动
});

test('loadSettings：acceptEdits 保留；乱值 / 缺失回每步审批', async () => {
  withFakeStorage({ agentBridge: { permissionMode: 'acceptEdits' } });
  assert.equal((await loadSettings()).agentBridge.permissionMode, 'acceptEdits');
  withFakeStorage({ agentBridge: { permissionMode: 'junk' } });
  assert.equal((await loadSettings()).agentBridge.permissionMode, 'default');
  withFakeStorage({});
  assert.equal((await loadSettings()).agentBridge.permissionMode, 'default');
});
