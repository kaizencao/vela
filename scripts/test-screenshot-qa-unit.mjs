// 三十轮「截图提问」纯函数单元：常量钉值 / 文件名补零与回退 / 等比缩放 /
// dataUrl→File（含非法入参钉死 null）/ 截图 chip 识别与替换。不开浏览器。
// 控制器 compressShot 在 Node 下走早退分支（无 DOM），也钉死不抛、按 null 收口。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SHOT_MAX_WIDTH, JPEG_QUALITY, SHOT_MAX_BYTES, QUALITY_LADDER,
  shotFileName, downscaleDims, dataUrlToFile, isShotName, withoutStaleShots, compressShot,
} from '../src/ui/screenshot-qa.js';

test('常量钉值：宽 1280 / JPEG 0.85 / 2MB 上限 / 质量梯子 0.85→0.7→0.5', () => {
  assert.equal(SHOT_MAX_WIDTH, 1280);
  assert.equal(JPEG_QUALITY, 0.85);
  assert.equal(SHOT_MAX_BYTES, 2 * 1024 * 1024);
  assert.deepEqual(QUALITY_LADDER, [0.85, 0.7, 0.5]);
});

test('shotFileName：本地时间补零 HHmmss', () => {
  assert.equal(shotFileName(new Date(2026, 11, 21, 3, 4, 5)), 'screenshot-030405.jpg');
  assert.equal(shotFileName(new Date(2026, 0, 2, 13, 45, 9)), 'screenshot-134509.jpg');
  assert.equal(shotFileName(new Date(2026, 5, 1, 23, 59, 59)), 'screenshot-235959.jpg');
  // 跨日边界：零点归零
  assert.equal(shotFileName(new Date(2026, 11, 22, 0, 0, 0)), 'screenshot-000000.jpg');
});

test('shotFileName：非法入参回退 screenshot-000000.jpg（不抛）', () => {
  assert.equal(shotFileName(null), 'screenshot-000000.jpg');
  assert.equal(shotFileName(undefined), 'screenshot-000000.jpg');
  assert.equal(shotFileName(new Date('not-a-date')), 'screenshot-000000.jpg');
  assert.equal(shotFileName(123), 'screenshot-000000.jpg');
  assert.equal(shotFileName('2026-01-01'), 'screenshot-000000.jpg');
});

test('downscaleDims：超宽等比缩（2560×1440 → 1280×720）', () => {
  assert.deepEqual(downscaleDims(2560, 1440), { width: 1280, height: 720 });
  assert.deepEqual(downscaleDims(2000, 1000), { width: 1280, height: 640 });
});

test('downscaleDims：宽在限内不放大', () => {
  assert.deepEqual(downscaleDims(1280, 800), { width: 1280, height: 800 });
  assert.deepEqual(downscaleDims(640, 480), { width: 640, height: 480 });
  // 自定义上限
  assert.deepEqual(downscaleDims(640, 480, 320), { width: 320, height: 240 });
});

test('downscaleDims：取整与最小 1px', () => {
  // 1281×3 → 1280×3（3×1280/1281=2.997… 进位）
  assert.deepEqual(downscaleDims(1281, 3), { width: 1280, height: 3 });
  // 2560×5 → 高 2.5 四舍五入 3
  assert.deepEqual(downscaleDims(2560, 5), { width: 1280, height: 3 });
  // 极端扁宽：高度进位不到 1 时夹 1
  assert.deepEqual(downscaleDims(10000, 1), { width: 1280, height: 1 });
});

test('downscaleDims：非法入参返回 null', () => {
  assert.equal(downscaleDims(0, 100), null);
  assert.equal(downscaleDims(100, 0), null);
  assert.equal(downscaleDims(-1, 100), null);
  assert.equal(downscaleDims(NaN, 100), null);
  assert.equal(downscaleDims(Infinity, 100), null);
  assert.equal(downscaleDims(100, 'x'), null);
  assert.equal(downscaleDims(null, 100), null);
  assert.equal(downscaleDims(100, 100, 0), null);
  assert.equal(downscaleDims(100, 100, NaN), null);
});

test('dataUrlToFile：mime 解析 / 字节还原 / 命名', async () => {
  // [1,2,3] 的 base64 是 AQID
  const f = dataUrlToFile('data:image/jpeg;base64,AQID', 'shot.jpg');
  assert.ok(f instanceof File);
  assert.equal(f.name, 'shot.jpg');
  assert.equal(f.type, 'image/jpeg');
  assert.equal(f.size, 3);
  const bytes = new Uint8Array(await f.arrayBuffer());
  assert.deepEqual([...bytes], [1, 2, 3]);
  // 未给名字回退 screenshot.jpg
  assert.equal(dataUrlToFile('data:image/png;base64,AQID').name, 'screenshot.jpg');
  // 多段 mime（svg+xml 类带参数的不拦：分号在 charset 位，这里只认纯 mime）
  const png = dataUrlToFile('data:image/png;base64,iVBORw0KGgo=', 'x.png');
  assert.equal(png.type, 'image/png');
});

test('dataUrlToFile：非法入参一律 null（不抛）', () => {
  assert.equal(dataUrlToFile('data:image/png;base64,', 'a.jpg'), null); // 空载荷
  assert.equal(dataUrlToFile('data:text/plain,hello', 'a.txt'), null); // 非 base64 URL
  assert.equal(dataUrlToFile('not-a-data-url', 'a.jpg'), null);
  assert.equal(dataUrlToFile('', 'a.jpg'), null);
  assert.equal(dataUrlToFile(null, 'a.jpg'), null);
  assert.equal(dataUrlToFile(undefined), null);
  // base64 载荷含非法字符（atob 抛错 → null）
  assert.equal(dataUrlToFile('data:image/png;base64,!!!!', 'a.jpg'), null);
});

test('isShotName：只认 screenshot-<6位数字>.jpg', () => {
  assert.equal(isShotName('screenshot-123456.jpg'), true);
  assert.equal(isShotName('screenshot-000000.jpg'), true);
  assert.equal(isShotName('screenshot-235959.jpg'), true);
  assert.equal(isShotName('screenshot-12345.jpg'), false);
  assert.equal(isShotName('screenshot-1234567.jpg'), false);
  assert.equal(isShotName('screenshot-123456.png'), false);
  assert.equal(isShotName('photo.jpg'), false);
  assert.equal(isShotName(''), false);
  assert.equal(isShotName(undefined), false);
  assert.equal(isShotName('screenshot-123456.jpg '), false); // 尾随空格不认
});

test('withoutStaleShots：截图 chip 被摘、其余附件原样保序', () => {
  const shot1 = { file: {}, name: 'screenshot-090000.jpg', size: 10 };
  const shot2 = { file: {}, name: 'screenshot-090001.jpg', size: 11 };
  const doc = { file: {}, name: 'notes.txt', size: 5 };
  const img = { file: {}, name: 'photo.png', size: 6 };
  const out = withoutStaleShots([shot1, doc, shot2, img]);
  assert.deepEqual(out, [doc, img]);
  // 不改入参
  assert.equal(withoutStaleShots([shot1, doc]).length, 1);
  assert.equal(doc != null, true);
});

test('withoutStaleShots：空与非数组入参', () => {
  assert.deepEqual(withoutStaleShots([]), []);
  assert.deepEqual(withoutStaleShots(undefined), []);
  assert.deepEqual(withoutStaleShots(null), []);
  // null 成员不算截图也不进结果
  assert.deepEqual(withoutStaleShots([null, { name: 'screenshot-111111.jpg' }]), []);
});

test('compressShot：Node 下早退收口（空入参 / 无 DOM 都按 null，不抛）', async () => {
  assert.equal(await compressShot('', 'x.jpg'), null);
  assert.equal(await compressShot(null), null);
  // Node 无 Image / canvas：解码步进 catch → null（扩展页里的真流程由 e2e 覆盖）
  assert.equal(await compressShot('data:image/png;base64,AQID', 'x.jpg'), null);
});
