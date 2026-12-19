// 计算扩展固定 ID：从 manifest.json 的公钥 key（RSA 公钥 DER SPKI）按 Chrome 算法
// 算出——SHA256 前 16 字节，每字节拆两个 nibble，0-9a-f 映射为 a-p，共 32 字符。
// bridge 只认这个 ID 的来源（bridge/known-extensions.js 的 VELA_EXTENSION_ID 与
// 这里同源同算法，bridge/server.test.js 断言两者一致）。算法与 scripts/gen-key.mjs 相同。
// 用法：node scripts/compute-extension-id.mjs [--check]
//   无参数：打印当前 manifest 算出的 ID
//   --check：与 bridge 已知 ID 清单比对，一致退出 0，不一致退出 1（并打印两边值）
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extensionIdFromKey, VELA_EXTENSION_ID } from '../bridge/known-extensions.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));

if (!manifest.key) {
  console.log('manifest.json 没有 key 字段：ID 由安装目录路径决定，全机器一致的前提不成立。');
  process.exitCode = 1;
} else {
  const id = extensionIdFromKey(manifest.key);
  if (process.argv.includes('--check')) {
    if (id === VELA_EXTENSION_ID) {
      console.log(`PASS manifest 算出的 ID 与 bridge 已知 ID 一致：${id}`);
    } else {
      console.log(`FAIL manifest 算出 ${id}，bridge 写的是 ${VELA_EXTENSION_ID}`);
      process.exitCode = 1;
    }
  } else {
    console.log(id);
  }
}
