// 旧紫收编守卫（第二十六轮）：三条断言钉住本轮成果，防止旧色回流——
//   断言 1  src/ 递归全部 .js/.html/.css 无「旧紫族」命中；
//           唯一豁免 src/content/selection-popup.js —— 该文件整文件冻结（第二十六轮规格）：
//           高亮功能色有运行时像素断言（verify-package-hl*.mjs / verify-hl-diag.mjs 钉
//           rgba(255,222,89,.6)），动它=事故，故守卫不碰它、也不要求它参与收编；
//           文件内不含旧紫族（本守卫维持现状即豁免生效），冻结原因以此注释为档案。
//   断言 2  options 三件 + 三个 A 档页面 + chat.css 零十六进制色字面量（色值唯一出处是
//           tokens.css；chat.css 允许 #fff——黑白不进令牌是既有约定）；
//           豁免清单在下方 HEX_EXEMPTS，出现合法 hex 时逐条写明理由，不许静默放宽。
//   断言 3  三个 A 档页面各自 link 了 styles/tokens.css。
// 旧紫族定义（与 r26 规格守卫正则同款）：#5A32E0 #6841EA #5A35D0 #5931D1
//   rgba(90,50,224,*) rgba(68,44,180,*) rgba(104,65,234,*) rgba(152,128,248,*)——
//   大小写不敏感，允许空格变体。tokens.css 是色板唯一出处，不在守卫范围。
// 用法：node scripts/test-old-purple-ban.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SRC = join(ROOT, 'src');

// 断言 1：旧紫族（守卫正则同款，大小写不敏感 + 空格变体）
const PURPLE_RE = new RegExp(
  [
    '#5a32e0', '#6841ea', '#5a35d0', '#5931d1',
    'rgba\\(\\s*90\\s*,\\s*50\\s*,\\s*224',
    'rgba\\(\\s*68\\s*,\\s*44\\s*,\\s*180',
    'rgba\\(\\s*104\\s*,\\s*65\\s*,\\s*234',
    'rgba\\(\\s*152\\s*,\\s*128\\s*,\\s*248',
  ].join('|'),
  'i',
);
// 唯一豁免：整文件冻结（原因见文件头注释）。维持豁免以便该文件未来的任何形态都不被本守卫误伤。
const PURPLE_EXEMPTS = new Set(['content/selection-popup.js']);

// 断言 2：十六进制色字面量禁入（色值唯一出处 = tokens.css）
const HEX_RE = /#(?:[0-9a-fA-F]{3,8})\b/;
const HEX_FILES = [
  'options/options.css',
  'options/options.html',
  'options/options.js',
  'page/sel-panel.html',
  'media/panel.html',
  'mindmap/mindmap.html',
  'ui/chat.css',
];
// 合法 hex 豁免清单：文件内允许保留的十六进制字面量，逐条给理由。
// 目前仅 chat.css 的 #fff（黑白不进令牌的既有约定：logo 白帆与消息头像白字）。
const HEX_EXEMPTS = { 'ui/chat.css': ['#fff'] };

// 断言 3：A 档页面必须 link tokens.css
const A_PAGES = ['page/sel-panel.html', 'media/panel.html', 'mindmap/mindmap.html'];

function walkSrc(dir, prefix = '') {
  const out = [];
  for (const name of readdirSync(dir)) {
    const rel = prefix ? `${prefix}/${name}` : name;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walkSrc(p, rel));
    else if (/\.(js|html|css)$/i.test(name)) out.push(rel);
  }
  return out.sort();
}

test('旧紫族全库禁入：src/ 递归无 #5A32E0/#6841EA/#5A35D0/#5931D1 及四族 rgba', () => {
  const hits = [];
  for (const rel of walkSrc(SRC)) {
    if (PURPLE_EXEMPTS.has(rel.replaceAll('\\', '/'))) continue;
    const text = readFileSync(join(SRC, rel), 'utf8');
    const lines = text.split('\n');
    lines.forEach((line, i) => {
      if (PURPLE_RE.test(line)) hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 160)}`);
    });
  }
  assert.deepEqual(hits, [], `发现旧紫族残留（收编映射见 r26 规格 / scripts/test-old-purple-ban.mjs 文件头）：\n${hits.join('\n')}`);
});

test('options 三件 + A 档三页 + chat.css 零十六进制色字面量（色值唯一出处 tokens.css）', () => {
  const hits = [];
  for (const rel of HEX_FILES) {
    // 路径一律 join(SRC, rel)：rel 用 /，join 在两侧平台都接受（别转 \\，Linux 上不是分隔符）
    const text = readFileSync(join(SRC, rel), 'utf8');
    const allow = new Set(HEX_EXEMPTS[rel] || []);
    text.split('\n').forEach((line, i) => {
      for (const m of line.matchAll(new RegExp(HEX_RE.source, 'g'))) {
        if (allow.has(m[0].toLowerCase())) continue;
        hits.push(`${rel}:${i +1}: ${m[0]}  ←  ${line.trim().slice(0, 160)}`);
      }
    });
  }
  assert.deepEqual(hits, [], `发现未收编的十六进制色（走 tokens.css 语义令牌；确属合法的逐条写进 HEX_EXEMPTS 并注明理由）：\n${hits.join('\n')}`);
});

test('A 档三页各自 link styles/tokens.css', () => {
  for (const rel of A_PAGES) {
    const text = readFileSync(join(SRC, rel), 'utf8');
    assert.ok(text.includes('styles/tokens.css'), `${rel} 缺少 <link rel="stylesheet" href="../styles/tokens.css">`);
  }
});
