// 全量自动化测试入口：单元测试 → 打包 → 浏览器 e2e，逐个串行跑（多数 e2e 用固定调试端口）。
// 登记项在 scripts/lib/suites.mjs，只有这一份；新写测试必须在那里登记（scripts/test-registration.mjs 防漏）。
// 判定：退出码非 0，或输出里出现以 FAIL / ✖ 开头的行，都算失败（个别旧诊断脚本出错仍 exit 0）。
// 每脚本有超时上限（缺省 300 秒，登记项可用 opts.timeoutSec 单独放宽，见 scripts/lib/suites.mjs）：
// 到点杀进程树、显式记「超时截断，未完成」——截断前的 PASS 读数只是部分读数，不算通过。
// 需要 bridge 的 e2e 运行前确认 127.0.0.1:39217 在线，不在就拉起本仓库 bridge（结束时停掉自己拉起的）。
// 用法：
//   node scripts/test-all.mjs              # 默认：离线 + 浏览器全部（mock LLM，不产生真实调用）
//   node scripts/test-all.mjs --offline    # 只跑离线部分：bridge 单测 / 冒烟、语法、单元、登记检查、打包
//   node scripts/test-all.mjs --e2e        # 只跑浏览器测试（含需要 bridge 的那几项）
//   node scripts/test-all.mjs --list       # 只列登记项和分组，不跑；可叠加 --offline / --e2e / --only= 看会跑哪些
//   node scripts/test-all.mjs --network    # 追加真实网页车道（访问 nightlies.apache.org）
//   node scripts/test-all.mjs --real-llm   # 追加真实供应商/agent 调用（需本机已配置，产生费用）
//   node scripts/test-all.mjs --only=llm   # 只跑名字含 llm 的项
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUITES, BRIDGE, groupOf, GROUP_LABELS } from './lib/suites.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const only = args.find((a) => a.startsWith('--only='))?.slice(7);

// 某次调用会不会跑这一项（flags = 那次调用的命令行参数）：
//   诊断用：任何模式都不跑；
//   分组模式（--offline / --e2e，可同时给）：只取对应分组，两个合起来正好是默认全集；
//   默认：离线 + 浏览器全跑，网络 / 真实模型车道按各自开关追加。
function selected(opts = {}, flags = args) {
  const g = groupOf(opts);
  if (g === 'diag') return false;
  if (flags.includes('--offline') || flags.includes('--e2e')) {
    if (g === 'offline') return flags.includes('--offline');
    return (g === 'e2e' || g === 'bridge') && flags.includes('--e2e');
  }
  if (opts.network && !flags.includes('--network')) return false;
  if (opts.realLlm && !flags.includes('--real-llm')) return false;
  return true;
}
// --only= 过滤：名字（不分大小写）或命令行含该子串
function matchesOnly(name, cmd) {
  return !only || name.toLowerCase().includes(only.toLowerCase()) || cmd.join(' ').includes(only);
}

// ---- --list：只列登记项 ----
if (flag('--list')) {
  const filtered = ['--offline', '--e2e', '--network', '--real-llm'].some(flag) || !!only;
  const count = (pred) => SUITES.filter(([name, cmd, opts]) => pred(opts || {})).length;
  const nOffline = count((o) => groupOf(o) === 'offline');
  const nBrowser = count((o) => ['e2e', 'bridge'].includes(groupOf(o)));
  const nDefault = count((o) => selected(o, []));
  const byGroup = {};
  for (const [, , opts] of SUITES) byGroup[groupOf(opts)] = (byGroup[groupOf(opts)] || 0) + 1;
  // 终端列宽：非 ASCII（中文、全角标点）按 2 格算
  const pad = (s, n) => s + ' '.repeat(Math.max(0, n - [...s].reduce((w, c) => w + (c.codePointAt(0) > 0x7f ? 2 : 1), 0)));
  console.log(`登记项共 ${SUITES.length} 个：${Object.keys(GROUP_LABELS).map((g) => `${GROUP_LABELS[g]} ${byGroup[g] || 0}`).join(' · ')}`);
  console.log(`默认跑 ${nDefault} 项 = --offline ${nOffline} 项 + --e2e ${nBrowser} 项；需要网络 / 真实模型的车道要显式开关，诊断用不跑\n`);
  SUITES.forEach(([name, cmd, opts], i) => {
    const marks = [`默认${selected(opts, []) ? '跑' : '不跑'}`];
    if (opts?.timeoutSec) marks.push(`超时上限 ${opts.timeoutSec} 秒`);
    if (filtered) marks.push(`本次${selected(opts) && matchesOnly(name, cmd) ? '跑' : '不跑'}`);
    console.log(`${String(i + 1).padStart(3)}. [${pad(`${GROUP_LABELS[groupOf(opts)]}`, 26)}] ${name}  (${cmd.join(' ')})  ${marks.join('，')}`);
  });
  process.exit(0);
}

function portOpen(port) {
  return new Promise((res) => {
    const s = createConnection({ port, host: '127.0.0.1' }, () => { s.destroy(); res(true); });
    s.on('error', () => res(false));
    s.setTimeout(1500, () => { s.destroy(); res(false); });
  });
}

// bridge 依赖（ws 等）没装就先装：有锁文件走 npm ci，只落在本仓库 bridge/node_modules 里。
// 离线组和默认运行的第一项就是 bridge 单测，所以等于「第一项之前先确认依赖装好」；只查一次。
let depsReady = null;
function ensureBridgeDeps() {
  if (depsReady !== null) return depsReady;
  const pkg = join(BRIDGE, 'package.json');
  const deps = Object.keys(JSON.parse(readFileSync(pkg, 'utf8')).dependencies || {});
  const installed = () => deps.every((d) => existsSync(join(BRIDGE, 'node_modules', d, 'package.json')));
  if (installed()) return (depsReady = true);
  const ci = existsSync(join(BRIDGE, 'package-lock.json'));
  console.log(`  bridge 依赖未安装，执行 npm ${ci ? 'ci' : 'install'} …`);
  // Windows 上 npm 是 npm.cmd：不带 shell 直接拉会报 EINVAL，带 shell 就把命令拼成一整串传
  // （参数数组配 shell 会触发 Node 的 DEP0190 弃用警告）
  const r = process.platform === 'win32'
    ? spawnSync(`npm ${ci ? 'ci' : 'install'} --no-audit --no-fund`, { cwd: BRIDGE, stdio: 'inherit', shell: true })
    : spawnSync('npm', [ci ? 'ci' : 'install', '--no-audit', '--no-fund'], { cwd: BRIDGE, stdio: 'inherit' });
  depsReady = r.status === 0 && installed();
  if (!depsReady) console.log('  bridge 依赖安装失败');
  return depsReady;
}

let bridgeChild = null;
async function ensureBridge() {
  if (await portOpen(39217)) return true;
  if (!ensureBridgeDeps()) return false;
  // 测试拉起的 bridge 一律不写协议注册表：否则 vela-bridge:// 会被改指到跑测试的这份 bridge
  bridgeChild = spawn(process.execPath, ['index.js'], { cwd: BRIDGE, stdio: 'ignore', env: { ...process.env, VELA_NO_PROTOCOL_REGISTER: '1' } });
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 300));
    if (await portOpen(39217)) return true;
  }
  return false;
}

// 每脚本超时上限：登记项可用 opts.timeoutSec 单独放宽（秒），缺省 300（登记表见 scripts/lib/suites.mjs）。
// 到点杀进程树（脚本自己拉起的浏览器一起带走，不留孤儿）并记「超时截断，未完成」：
// 截断读到的 PASS 只是跑到一半的部分读数，不许当全过——ok 判定把它算失败，逐组行与最终汇总都点名（见下）。
function run(name, cmd, opts = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const limitSec = opts.timeoutSec || 300;
    const child = spawn(process.execPath, cmd, { cwd: opts.cwd || ROOT, env: process.env });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      out += `\nFAIL 超时（${limitSec} 秒上限）：脚本被截断，没有跑完——上面的 PASS 只是截断前的部分读数，不算通过`;
      if (process.platform === 'win32') spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else child.kill();
    }, limitSec * 1000);
    child.on('close', (code) => {
      clearTimeout(timer);
      const fails = out.split(/\r?\n/).filter((l) => /^\s*(FAIL\b|✖)/.test(l));
      const passes = out.split(/\r?\n/).filter((l) => /^\s*(PASS\b|✔)/.test(l)).length;
      const ok = code === 0 && fails.length === 0;
      resolve({ name, ok, code, passes, fails, out, secs: ((Date.now() - t0) / 1000).toFixed(1), timedOut, limitSec });
    });
  });
}

const results = [];
for (const [name, cmd, opts = {}] of SUITES) {
  if (!selected(opts)) continue;
  if (!matchesOnly(name, cmd)) continue;
  if (opts.cwd === BRIDGE && !ensureBridgeDeps()) {
    results.push({ name, ok: false, passes: 0, fails: ['FAIL bridge 依赖没装上'], secs: '0' });
    console.log(`✗ ${name} — bridge 依赖没装上`);
    continue;
  }
  if (opts.bridge && !(await ensureBridge())) {
    results.push({ name, ok: false, passes: 0, fails: ['FAIL bridge 无法启动'], secs: '0' });
    console.log(`✗ ${name} — bridge 无法启动`);
    continue;
  }
  process.stdout.write(`… ${name}`);
  const r = await run(name, cmd, opts);
  results.push(r);
  const passNote = r.timedOut ? `截断前 ${r.passes} 项通过（未跑完）` : `${r.passes} 项通过`;
  process.stdout.write(`\r${r.ok ? '✓' : '✗'} ${name}（${passNote}，${r.secs}s${r.timedOut ? `，超时截断未完成（上限 ${r.limitSec}s）` : ''}）\n`);
  if (!r.ok) {
    for (const f of r.fails.slice(0, 10)) console.log(`    ${f.trim().slice(0, 300)}`);
    if (!r.fails.length) console.log(r.out.split(/\r?\n/).slice(-15).map((l) => `    ${l}`).join('\n'));
  }
}
if (bridgeChild) bridgeChild.kill();

if (!results.length) console.log('没有选中任何一项：检查 --only= 和开关组合（node scripts/test-all.mjs --list 看登记表）');
const failed = results.filter((r) => !r.ok);
const total = results.reduce((a, r) => a + r.passes, 0);
console.log(`\n共 ${results.length} 组，${results.length - failed.length} 组通过，断言通过 ${total} 项${failed.length ? `；失败：${failed.map((r) => r.name + (r.timedOut ? '（超时截断，未完成）' : '')).join('、')}` : '；全部通过'}`);
process.exit(failed.length ? 1 : 0);
