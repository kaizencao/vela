// 已知扩展 ID 白名单（PS-6 来源收紧）：origin 必须 chrome-extension://<已知 ID>。
// VELA_EXTENSION_ID 由仓库根 manifest.json 的固定 key（RSA 公钥 DER SPKI）按 Chrome
// 算法算出：SHA256 前 16 字节，每字节拆两个 nibble，0-9a-f 映射为 a-p，共 32 字符。
// manifest 带 key 后 ID 全机器一致（scripts/gen-key.mjs 的算法，scripts/compute-extension-id.mjs
// 可复核），server.test.js 断言「算出来的 == 这里写死的」。
// fork / 自装副本经环境变量 VELA_EXTRA_EXTENSION_IDS 追加（逗号分隔），缺省无附加。

import { createHash } from 'node:crypto';

export const VELA_EXTENSION_ID = 'mfhbgaiaknalkoiohcnfbchdeghhoppe';

// 纯函数：公钥 key（base64 DER SPKI，即 manifest.json 的 key 字段）→ 扩展 ID。
// 不碰浏览器全局，server.test.js 直跑比对。
export function extensionIdFromKey(key) {
  let der;
  try {
    der = Buffer.from(String(key || ''), 'base64');
  } catch {
    return '';
  }
  if (!der.length) return '';
  const digest = createHash('sha256').update(der).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    id += String.fromCharCode(97 + (digest[i] >> 4)) + String.fromCharCode(97 + (digest[i] & 0xf));
  }
  return id;
}

// 已知 ID 清单：写死的 VELA_EXTENSION_ID + 环境变量追加项。每次调用现读环境变量
//（测试可动态注入）；追加项同样只收 32 字符 a-p 形状，其余忽略。
export function knownExtensionIds() {
  const ids = [VELA_EXTENSION_ID];
  const extra = String(process.env.VELA_EXTRA_EXTENSION_IDS || '');
  for (const part of extra.split(',')) {
    const id = part.trim().toLowerCase();
    if (/^[a-p]{32}$/.test(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}
