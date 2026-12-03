// 星系的縮放與平移（純計算，不碰畫布；測試在 test/galaxy-zoom.test.mjs）。
//
// 作法：放大 k 倍時，各模式把畫面當成 k 倍大的「虛擬畫布」來排版（V.w＝寬×k），
// 引擎再把畫布平移 (ox, oy)，只露出其中一塊。文字、線寬、粒子大小都維持原本的像素，
// 所以放大後股票之間的距離拉開，原本擠在一起放不下的名稱就有位置顯示。
// 狀態 z＝{ k: 倍率, ox, oy: 畫面左上角在虛擬畫布上的座標 }。
import { clamp } from './util.js';

export const ZMIN = 1, ZMAX = 8;
export const Z0 = Object.freeze({ k: 1, ox: 0, oy: 0 });

// 倍率限制在 ZMIN～ZMAX；平移不能把圖整個拖出畫面（放大後可多拖出一點邊，最多 15% 畫面）
export function clampView(z, W, H) {
  const k = clamp(Number.isFinite(z.k) ? z.k : 1, ZMIN, ZMAX);
  const m = 0.15 * Math.min(1, k - 1);
  return {
    k,
    ox: clamp(Number.isFinite(z.ox) ? z.ox : 0, -W * m, W * (k - 1) + W * m) + 0, // + 0：把 -0 變成 0
    oy: clamp(Number.isFinite(z.oy) ? z.oy : 0, -H * m, H * (k - 1) + H * m) + 0,
  };
}

// 以畫面上的 (sx, sy) 為中心縮放到倍率 k2：那個點底下的內容縮放前後留在原地
export function zoomAt(z, sx, sy, k2, W, H) {
  k2 = clamp(k2, ZMIN, ZMAX);
  const u = (z.ox + sx) / z.k, v = (z.oy + sy) / z.k; // 縮放前的位置換算回 1 倍時的座標
  return clampView({ k: k2, ox: u * k2 - sx, oy: v * k2 - sy }, W, H);
}

// 拖曳平移：手指往右拖，畫面內容跟著往右
export function panBy(z, dx, dy, W, H) { return clampView({ k: z.k, ox: z.ox - dx, oy: z.oy - dy }, W, H); }

// 雙指縮放：z0 是兩指剛放下時的狀態，m0／m1 是兩指中心的起點與目前位置，ratio＝目前兩指距離／起始距離。
// 兩指中心底下的內容跟著手指走（同時縮放＋平移）
export function pinchView(z0, m0, m1, ratio, W, H) {
  const k2 = clamp(z0.k * ratio, ZMIN, ZMAX);
  const u = (z0.ox + m0.x) / z0.k, v = (z0.oy + m0.y) / z0.k;
  return clampView({ k: k2, ox: u * k2 - m1.x, oy: v * k2 - m1.y }, W, H);
}

// 滾輪事件 → 縮放倍數（>1 放大）。觸控板雙指捏合在瀏覽器裡是 ctrlKey＋wheel，數值小、要放大一點
export function wheelFactor(e, H = 600) {
  let dy = e.deltaY || 0;
  if (e.deltaMode === 1) dy *= 16; else if (e.deltaMode === 2) dy *= H;
  dy = clamp(dy, -240, 240); // 一格滾輪最多約 1.5 倍，避免高解析度滑鼠一下跳太多
  return Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0018));
}

// 個股名稱最多標幾檔：沒放大時照模式原本的數量；放大後畫面上同一塊區域的股票變少，
// 可標的數量跟著面積（k²）增加，實際能不能放下仍由「不重疊」檢查決定
export function labelLimit(base, k) {
  if (k < 1.05) return base;
  return Math.min(80, Math.round(Math.max(base, 4) * k * k));
}

// 粒子跟著放大一點點（8 倍時約 1.9 倍），不然放大後點太小不好點
export const dotScale = (k) => Math.pow(clamp(k, ZMIN, ZMAX), 0.3);
