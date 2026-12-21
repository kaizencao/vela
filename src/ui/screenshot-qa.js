// 三十轮「网页截图问答」：截当前可视区 → 压缩 → 复用附件管线（pendingAttachments chip →
// 发送时图片附件随消息走）。风格对齐 r29 selection-ref.js：纯函数零依赖（不碰 DOM /
// chrome，Node 可直接 import 单测），控制器薄（compressShot / fileToBase64Data 只在扩展页跑，
// 浏览器 API 全部收在函数体内，Node import 安全）。

// 压缩参数（规格书钉值）：等比缩到宽 ≤1280，JPEG 质量 0.85 起，超 2MB 沿梯子降质重压
export const SHOT_MAX_WIDTH = 1280;
export const JPEG_QUALITY = 0.85;
export const SHOT_MAX_BYTES = 2 * 1024 * 1024;
export const QUALITY_LADDER = [JPEG_QUALITY, 0.7, 0.5];

// 截图文件名：screenshot-<本地 HHmmss>.jpg（补零）。非法入参（非 Date / Invalid Date）回退
// screenshot-000000.jpg，不抛
export function shotFileName(date) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return 'screenshot-000000.jpg';
  const p = (n) => String(n).padStart(2, '0');
  return `screenshot-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}.jpg`;
}

// 等比缩放尺寸：宽超过 maxW 才缩（只缩不放），返回新 {width, height}；
// 入参不是正有限数（含 maxW）返回 null，调用方按失败处理
export function downscaleDims(w, h, maxW = SHOT_MAX_WIDTH) {
  const width = Number(w);
  const height = Number(h);
  const cap = Number(maxW);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  if (!Number.isFinite(cap) || cap <= 0) return null;
  if (width <= cap) return { width, height };
  const scale = cap / width;
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

// data URL → File：mime 从头部解析，base64 载荷解成字节。非 data URL / 非 base64 /
// 载荷为空 / base64 不合法 → null（不抛，调用方按失败处理）
export function dataUrlToFile(dataUrl, name) {
  const m = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(String(dataUrl || ''));
  if (!m || !m[2] || !m[3]) return null;
  try {
    const bin = atob(m[3]);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], String(name || 'screenshot.jpg'), { type: m[1] });
  } catch {
    return null;
  }
}

// 截图芯片名（覆盖替换的识别口径）：screenshot-<6 位数字>.jpg
export function isShotName(name) {
  return /^screenshot-\d{6}\.jpg$/.test(String(name || ''));
}

// 摘掉列表里已有的截图 chip（新截图顶掉旧截图），非截图附件原样保留、顺序不变；
// 不改入参数组，非数组入参返回空数组
export function withoutStaleShots(pending) {
  return (Array.isArray(pending) ? pending : []).filter((p) => p && !isShotName(p.name));
}

// File/Blob → base64 载荷（读成 data URL 后去掉 data:…, 头）。读取失败 / 无头返回 null
// （发送侧整体拦下提示重试）。浏览器 API（FileReader）在函数体内，Node import 安全
export function fileToBase64Data(file) {
  return new Promise((resolve) => {
    try {
      const fr = new FileReader();
      fr.onerror = () => resolve(null);
      fr.onload = () => {
        const s = String(fr.result || '');
        const i = s.indexOf(',');
        resolve(i >= 0 ? s.slice(i + 1) : null);
      };
      fr.readAsDataURL(file);
    } catch {
      resolve(null);
    }
  });
}

// 控制器：png dataUrl → Image 解码 → 等比缩到 ≤1280 宽 → canvas 按 JPEG 质量梯子
//（0.85 → 0.7 → 0.5）压到 ≤2MB → File。任一步失败 / 梯子走完仍超限返回 null
//（调用方 toast「截图太大，请重试」）。返回 {file, name, size} 与附件 chip 同形
export async function compressShot(dataUrl, name) {
  const url = String(dataUrl || '');
  if (!url) return null;
  let img;
  try {
    img = new Image();
    img.src = url;
    await img.decode();
  } catch {
    return null;
  }
  const dims = downscaleDims(img.naturalWidth, img.naturalHeight);
  if (!dims) return null;
  const canvas = document.createElement('canvas');
  canvas.width = dims.width;
  canvas.height = dims.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, dims.width, dims.height);
  const fileName = String(name || shotFileName(new Date()));
  for (const q of QUALITY_LADDER) {
    let file = null;
    try {
      file = dataUrlToFile(canvas.toDataURL('image/jpeg', q), fileName);
    } catch {
      return null;
    }
    if (file && file.size <= SHOT_MAX_BYTES) return { file, name: file.name, size: file.size };
  }
  return null;
}
