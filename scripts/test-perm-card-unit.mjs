// 审批卡按网站放开（第五轮）的单元测试（node:test，不开浏览器、不联网）。
//   src/ui/perm-card-logic.js  该不该画网站行、「在本网站总是允许」的三种提示与步骤行备注、设置页定位片段
//   工具定义的 approvalEffect  17 个工具（TOOL_POLICY 全集）都有、大白话、不出现工具英文名、不超 40 字
//   src/llm/tool-loop.js       approve 返回「总是允许」对象时各走哪条路（存上了才发 rowAction 帧）
// 用法：node scripts/test-perm-card-unit.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  shouldShowSite, shouldShowSiteAllow, settingsSiteHash, toastSiteStored, toastSiteFull, toastSiteSaveFailed, siteAllowNote,
} from '../src/ui/perm-card-logic.js';
import { BROWSER_TOOLS } from '../src/llm/browser-tools.js';
import { createFsTools } from '../src/llm/fs-tools.js';
import { runToolLoop } from '../src/llm/tool-loop.js';

// TOOL_POLICY（17 个工具）没有从 runtime.js 导出：从源码文本里取工具名清单，跟着源码走
const POLICY_NAMES = (() => {
  const src = readFileSync(new URL('../src/perm/runtime.js', import.meta.url), 'utf8');
  const m = /const TOOL_POLICY = Object\.freeze\(\{([\s\S]*?)\n\}\);/.exec(src);
  assert.ok(m, 'runtime.js 里找不到 TOOL_POLICY 块');
  return [...m[1].matchAll(/^  ([a-z_]+):/gm)].map((x) => x[1]);
})();

// ---------- 该不该画网站相关三样 ----------

test('shouldShowSite：结论带了网站（非空字符串）就画', () => {
  assert.equal(shouldShowSite({ action: 'ask', site: 'vela.test' }), true);
  assert.equal(shouldShowSite({ action: 'ask', site: 'vela.test', reason: 'ask' }), true);
});

test('shouldShowSite：不按网站算的工具（写文件 / 下载）不画', () => {
  assert.equal(shouldShowSite({ action: 'ask' }), false);
  assert.equal(shouldShowSite({ action: 'ask', site: undefined }), false);
});

test('shouldShowSite：site 是空串或不是字符串不画', () => {
  assert.equal(shouldShowSite({ action: 'ask', site: '' }), false);
  assert.equal(shouldShowSite({ action: 'ask', site: 123 }), false);
  assert.equal(shouldShowSite({ action: 'ask', site: null }), false);
});

test('shouldShowSite：闸门出错（gate-failed）时带网站也不画', () => {
  assert.equal(shouldShowSite({ action: 'ask', site: 'vela.test', reason: 'gate-failed' }), false);
});

test('shouldShowSite：结论不是对象不画', () => {
  assert.equal(shouldShowSite(null), false);
  assert.equal(shouldShowSite(undefined), false);
  assert.equal(shouldShowSite('ask'), false);
});

// ---------- 该不该画「在本网站总是允许」（第八轮 PS-4） ----------

test('shouldShowSiteAllow：本机 / 内网的网站（sitePrivate: true）不画，网站行照旧画', () => {
  // sitePrivate 是闸门按完整网址过 isPrivateAddress 判好放在 ask 结论上的
  assert.equal(shouldShowSiteAllow({ action: 'ask', site: '127.0.0.1', sitePrivate: true }), false);
  assert.equal(shouldShowSiteAllow({ action: 'ask', site: '192.168.1.5', sitePrivate: true }), false);
  assert.equal(shouldShowSiteAllow({ action: 'ask', site: 'wiki', sitePrivate: true }), false, '裸名内网 http://wiki/ 归一后是 wiki');
  // 三样里的另外两样跟 shouldShowSite 走：本机 / 内网的网站上网站行、「管理网站规则」照旧画
  // （用户还能进去加「禁止」、清理不再生效的存量 allow 规则）
  assert.equal(shouldShowSite({ action: 'ask', site: '127.0.0.1', sitePrivate: true }), true);
});

test('shouldShowSiteAllow：外部网站照旧画', () => {
  assert.equal(shouldShowSiteAllow({ action: 'ask', site: 'vela.test' }), true);
  assert.equal(shouldShowSiteAllow({ action: 'ask', site: 'vela.test', sitePrivate: false }), true);
});

test('shouldShowSiteAllow：sitePrivate 缺省当外部网站（老结论照旧画按钮）', () => {
  assert.equal(shouldShowSiteAllow({ action: 'ask', site: 'vela.test', reason: 'ask' }), true);
});

test('shouldShowSiteAllow：跟着 shouldShowSite 的前提走——没网站、gate-failed、不是对象都不画', () => {
  assert.equal(shouldShowSiteAllow({ action: 'ask', sitePrivate: true }), false, '没有网站行就没有按钮');
  assert.equal(shouldShowSiteAllow({ action: 'ask', site: '' }), false);
  assert.equal(shouldShowSiteAllow({ action: 'ask', site: 'vela.test', reason: 'gate-failed' }), false);
  assert.equal(shouldShowSiteAllow(null), false);
  assert.equal(shouldShowSiteAllow(undefined), false);
  assert.equal(shouldShowSiteAllow('ask'), false);
});

test('shouldShowSiteAllow：sitePrivate 不是 true 的写法（字符串、数字）都当外部网站——判定层只认 true', () => {
  assert.equal(shouldShowSiteAllow({ action: 'ask', site: '127.0.0.1', sitePrivate: 'yes' }), true);
  assert.equal(shouldShowSiteAllow({ action: 'ask', site: '127.0.0.1', sitePrivate: 1 }), true);
});

// ---------- 三种提示与步骤行备注（逐字钉住） ----------

test('提示：存上了', () => {
  assert.equal(toastSiteStored('vela.test'), '已记住：在 vela.test 上总是允许。付款、登录、删除类操作仍会问你。');
});

test('提示：规则满了', () => {
  assert.equal(toastSiteFull(), '网站规则已满（200 条），这次只放行这一次。到设置页删掉几条再加。');
});

test('提示：没存上（存储失败 / 超时）', () => {
  assert.equal(toastSiteSaveFailed(), '规则没存上，这次只放行这一次。');
});

test('步骤行备注', () => {
  assert.equal(siteAllowNote('shop.vela.test'), '已允许，并把 shop.vela.test 设为总是允许');
});

test('设置页定位片段：网站名做 encodeURIComponent', () => {
  assert.equal(settingsSiteHash('vela.test'), '#site=vela.test');
  assert.equal(settingsSiteHash('example.com'), '#site=example.com');
  // 带保留字符的值也要转义（正常 siteKey 出不来，函数不许拼出第二个 # 或空格）
  assert.equal(settingsSiteHash('a b'), '#site=a%20b');
  assert.equal(settingsSiteHash('a#b'), '#site=a%23b');
});

// ---------- 「做了会怎样」：20 个工具都要有（r42 起 type_text / manual_step_required 入表） ----------

// 知识库工具在 roots 为空时一个都不建：给一个假根 + 假技能把 6 个（含 load_skill）都造出来
const FAKE_ROOT = { name: 'demo', kind: 'dir', handle: {} };
const ALL_TOOLS = [...BROWSER_TOOLS, ...createFsTools([FAKE_ROOT], [{ name: 'demo-skill', dir: 'skills/demo-skill' }])];

test('TOOL_POLICY 里的每个工具都有 approvalEffect：非空、不超 40 字、AI 开头、不含工具英文名', () => {
  const names = POLICY_NAMES;
  assert.equal(names.length, 20, `TOOL_POLICY 应该是 20 个工具（现在是 ${names.length}）`);
  for (const name of names) {
    const tool = ALL_TOOLS.find((t) => t.name === name);
    assert.ok(tool, `TOOL_POLICY 里的 ${name} 找不到工具定义（browser-tools / fs-tools 都没有）`);
    assert.ok(tool.approvalEffect !== undefined, `${name} 没有 approvalEffect`);
    const text = typeof tool.approvalEffect === 'function' ? tool.approvalEffect({ url: 'https://x.test/a', ref: '#1' }) : tool.approvalEffect;
    assert.equal(typeof text, 'string', `${name} 的 approvalEffect 求值后不是字符串`);
    assert.ok(text.length > 0, `${name} 的 approvalEffect 是空串`);
    assert.ok(text.length <= 40, `${name} 的 approvalEffect 超过 40 个字（${text.length}）：${text}`);
    assert.ok(text.startsWith('AI '), `${name} 的 approvalEffect 不是「AI 会…」开头：${text}`);
    assert.ok(!text.includes(name), `${name} 的 approvalEffect 出现了工具英文名：${text}`);
  }
});

test('没有 approvalEffect 的工具求值不出文案（卡上不画这一行）', () => {
  const tool = { name: 'future_tool', run: async () => 'ok' };
  const text = typeof tool.approvalEffect === 'function' ? tool.approvalEffect({}) : String(tool.approvalEffect || '');
  assert.equal(text, '');
});

// ---------- 工具循环：approve 返回「总是允许」对象时各走哪条路 ----------

// 一次带审批的循环：第一轮模型调一次 download_file，拿到工具结果后收尾
function approvalLoop(approve, events = []) {
  const ran = { count: 0 };
  const tool = {
    name: 'download_file',
    description: '下载文件',
    parameters: { type: 'object', properties: { filename: { type: 'string' }, content: { type: 'string' } }, required: ['filename', 'content'] },
    needsApproval: true,
    summarize: () => '报告',
    run: async () => { ran.count += 1; return '已开始下载'; },
  };
  const p = runToolLoop({
    messages: [{ role: 'user', content: '导出' }],
    tools: [tool],
    callModel: async ({ messages }) => (messages.some((m) => m.role === 'tool')
      ? {}
      : { toolCalls: [{ id: 'a', name: 'download_file', arguments: { filename: 'x.md', content: 'hi' } }] }),
    approve,
    onEvent: (e) => events.push(e),
    maxSteps: 4,
  });
  return { p, ran, events };
}

test('approve 返回存上了的对象：执行工具，执行前发备注 + rowAction 帧', async () => {
  const events = [];
  const { p, ran } = approvalLoop(
    () => Promise.resolve({ ok: true, site: 'vela.test', stored: true, note: '已允许，并把 vela.test 设为总是允许' }),
    events,
  );
  const r = await p;
  assert.equal(r.stopReason, 'end');
  assert.equal(ran.count, 1, '工具应该执行了一次');
  const updates = events.filter((e) => e.kind === 'tool_call_update');
  const raIndex = updates.findIndex((u) => u.rowAction);
  assert.ok(raIndex >= 0, '没有带 rowAction 的 tool_call_update 帧');
  const doneIndex = updates.findIndex((u) => u.status === 'completed');
  assert.ok(doneIndex > raIndex, 'rowAction 帧应该发在执行（completed）之前');
  assert.deepEqual(updates[raIndex], {
    kind: 'tool_call_update', id: 'a',
    note: '已允许，并把 vela.test 设为总是允许',
    rowAction: { kind: 'site-allowed', site: 'vela.test' },
  });
});

test('approve 返回没存上的对象：照常执行，不发 rowAction 帧（步骤行没有「撤销」）', async () => {
  for (const ret of [
    { ok: true, site: 'vela.test', stored: false },
    { ok: true, site: 'vela.test' },
    { ok: false, error: 'full' },
  ]) {
    const events = [];
    const { p, ran } = approvalLoop(() => Promise.resolve(ret), events);
    const r = await p;
    if (ret.ok === true) {
      assert.equal(r.stopReason, 'end');
      assert.equal(ran.count, 1, 'ok=true 应该执行工具');
      assert.equal(events.filter((e) => e.kind === 'tool_call_update' && e.rowAction).length, 0, '没存上不应该有 rowAction 帧');
    } else {
      assert.equal(ran.count, 0, 'ok=false 不应该执行工具');
      const last = events.filter((e) => e.kind === 'tool_call_update').at(-1);
      assert.equal(last?.status, 'failed');
    }
  }
});

test('approve 返回布尔：和接线以前完全一样（true 执行、false 拒绝）', async () => {
  {
    const events = [];
    const { p, ran } = approvalLoop(() => true, events);
    const r = await p;
    assert.equal(r.stopReason, 'end');
    assert.equal(ran.count, 1);
    assert.equal(events.filter((e) => e.kind === 'tool_call_update' && e.rowAction).length, 0);
  }
  {
    const events = [];
    const { p, ran } = approvalLoop(() => false, events);
    await p;
    assert.equal(ran.count, 0, 'false 是拒绝，不执行');
  }
  {
    // approve 抛错 = 拒绝（老行为）
    const { p, ran } = approvalLoop(() => Promise.reject(new Error('x')));
    await p;
    assert.equal(ran.count, 0);
  }
});
