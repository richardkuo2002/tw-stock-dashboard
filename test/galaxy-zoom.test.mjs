// 星系縮放與平移的計算（public/viz/zoom.js）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Z0, ZMIN, ZMAX, clampView, zoomAt, panBy, pinchView, wheelFactor, labelLimit, dotScale } from '../public/viz/zoom.js';

const W = 800, H = 500;
// 1 倍時的座標 (u, v) 在縮放狀態 z 下出現在畫面上的位置（各模式的版面大致跟畫布大小成正比）
const screenOf = (z, u, v) => [u * z.k - z.ox, v * z.k - z.oy];
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-6, `${msg}: ${a} ≠ ${b}`);

test('以游標為中心縮放：游標底下的點縮放前後留在原地', () => {
  let z = { ...Z0 };
  for (const [sx, sy, k] of [[200, 100, 2], [650, 420, 3.5], [400, 250, 1.6], [10, 490, 5]]) {
    const u = (z.ox + sx) / z.k, v = (z.oy + sy) / z.k;
    z = zoomAt(z, sx, sy, k, W, H);
    const [x, y] = screenOf(z, u, v);
    close(x, sx, 'x'); close(y, sy, 'y');
  }
});

test('倍率有上下限：不能縮到比 1 倍小、也不能超過上限', () => {
  assert.equal(zoomAt(Z0, 400, 250, 0.2, W, H).k, ZMIN);
  assert.equal(zoomAt(Z0, 400, 250, 999, W, H).k, ZMAX);
  assert.deepEqual(clampView({ k: NaN, ox: NaN, oy: 5 }, W, H), { k: 1, ox: 0, oy: 0 });
});

test('1 倍時不能平移；放大後可以拖，但不能把圖整個拖出畫面', () => {
  assert.deepEqual(panBy(Z0, 300, -200, W, H), { k: 1, ox: 0, oy: 0 });
  const z = zoomAt(Z0, 400, 250, 2, W, H);
  const far = panBy(z, -1e6, -1e6, W, H); // 往左上拖到底
  assert.ok(far.ox <= W * (2 - 1) + W * 0.15 + 1e-9 && far.oy <= H + H * 0.15 + 1e-9);
  const near = panBy(z, 1e6, 1e6, W, H);
  assert.ok(near.ox >= -W * 0.15 - 1e-9 && near.oy >= -H * 0.15 - 1e-9);
  // 平移量照實反映
  const p = panBy(z, 30, -20, W, H);
  close(p.ox, z.ox - 30, 'ox'); close(p.oy, z.oy + 20, 'oy');
});

test('雙指縮放：兩指中心底下的點跟著手指走', () => {
  const z0 = zoomAt(Z0, 300, 200, 1.5, W, H);
  const m0 = { x: 350, y: 260 }, m1 = { x: 380, y: 240 };
  const u = (z0.ox + m0.x) / z0.k, v = (z0.oy + m0.y) / z0.k;
  const z = pinchView(z0, m0, m1, 2, W, H);
  close(z.k, 3, 'k');
  const [x, y] = screenOf(z, u, v);
  close(x, m1.x, 'x'); close(y, m1.y, 'y');
});

test('滾輪：往上滾放大、往下縮小；觸控板捏合（ctrlKey）比較靈敏；一次不會跳太多', () => {
  assert.ok(wheelFactor({ deltaY: -100 }) > 1);
  assert.ok(wheelFactor({ deltaY: 100 }) < 1);
  assert.ok(wheelFactor({ deltaY: -10, ctrlKey: true }) > wheelFactor({ deltaY: -10 }));
  assert.ok(wheelFactor({ deltaY: -1e5 }) < 1.6);
  assert.ok(Math.abs(wheelFactor({ deltaY: -3, deltaMode: 1 }) - wheelFactor({ deltaY: -48 })) < 1e-12, '以行為單位的滾輪換算成像素');
});

test('名稱門檻：沒放大照模式原本的數量，放大後跟著面積增加、有上限', () => {
  assert.equal(labelLimit(10, 1), 10);
  assert.equal(labelLimit(0, 1), 0, '輪動圖平常不標個股');
  assert.ok(labelLimit(0, 2) > 0, '輪動圖放大後也標個股');
  assert.ok(labelLimit(6, 3) > labelLimit(6, 2));
  assert.equal(labelLimit(10, 8), 80);
  assert.equal(dotScale(1), 1);
  assert.ok(dotScale(8) > 1.5 && dotScale(8) < 2.2);
});
