// 测试登记完整性检查（离线，零依赖）：scripts/ 顶层的测试脚本（verify-* / diag-* / test-* / *-test.mjs，
// 总入口 test-all.mjs 自己除外）必须登记在 scripts/lib/suites.mjs。没登记的脚本总入口永远跑不到——
// 新写的测试忘了登记，就等于没有测试。查四件事：
//   1. scripts/ 顶层有脚本没登记（不看 scripts/lib/，那是共用的库；其余 .mjs 是打包 / 图标一类的工具，不强制）
//   2. 登记了但文件已不存在（改名 / 删除后忘了同步登记表）
//   3. 同一个脚本登记了多次（会重复跑）
//   4. 登记表只能有一份：总入口必须从 scripts/lib/suites.mjs 读，不许自带一份
// 用法：node scripts/test-registration.mjs
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUITES, groupOf, GROUP_LABELS } from './lib/suites.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SCRIPTS = join(ROOT, 'scripts');
const ENTRY = 'test-all.mjs'; // 总入口自己：不是测试，不登记
const REGISTRY = 'scripts/lib/suites.mjs';
// 要登记的脚本名。*-test 也算：smoke-test.mjs 是扩展冒烟测试，名字不带 test- 前缀，同样不能漏登记
const PATTERN = /^(verify-.*|diag-.*|test-.*|.*-test)\.mjs$/;

const fails = [];
const found = readdirSync(SCRIPTS, { withFileTypes: true })
  .filter((d) => d.isFile() && d.name !== ENTRY && PATTERN.test(d.name))
  .map((d) => `scripts/${d.name}`)
  .sort();

// 登记表里指向 scripts/ 顶层脚本的命令参数 → 登记它的那些项（区分大小写：Linux 上文件名大小写必须对得上）
const registered = new Map();
for (const [name, cmd] of SUITES) {
  const rel = cmd.find((a) => /^scripts\/[^/]+\.mjs$/.test(a));
  if (!rel) continue;
  if (!registered.has(rel)) registered.set(rel, []);
  registered.get(rel).push(name);
}

for (const f of found) {
  if (!registered.has(f)) fails.push(`${f} 没有登记：在 ${REGISTRY} 的 SUITES 里加一行`);
}
for (const [f, names] of registered) {
  if (!existsSync(join(ROOT, f))) fails.push(`${f} 已登记（${names.join('、')}）但文件不存在：从登记表删掉或改成新文件名`);
  else if (names.length > 1) fails.push(`${f} 登记了 ${names.length} 次（${names.join('、')}）：会重复跑，只留一行`);
}

const entrySrc = readFileSync(join(SCRIPTS, ENTRY), 'utf8');
if (!/from\s+['"]\.\/lib\/suites\.mjs['"]/.test(entrySrc)) fails.push(`${ENTRY} 没有从 ${REGISTRY} 读登记表`);
if (/^\s*const\s+SUITES\b/m.test(entrySrc)) fails.push(`${ENTRY} 自带了一份 SUITES：登记表只能有一份（${REGISTRY}）`);

for (const f of fails) console.log(`FAIL ${f}`);
const byGroup = {};
for (const [, , opts] of SUITES) byGroup[groupOf(opts)] = (byGroup[groupOf(opts)] || 0) + 1;
const summary = `登记 ${SUITES.length} 项（${Object.keys(GROUP_LABELS).map((g) => `${GROUP_LABELS[g]} ${byGroup[g] || 0}`).join(' · ')}），scripts/ 顶层 ${found.length} 个测试脚本`;
console.log(fails.length ? `FAIL 测试登记有问题（${fails.length} 处），登记表：${REGISTRY}` : `PASS ${summary}，全部已登记`);
process.exit(fails.length ? 1 : 0);
