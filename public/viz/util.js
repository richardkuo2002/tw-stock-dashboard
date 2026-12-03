// 各種主視覺共用的小工具
export const UP = [255, 77, 94], DOWN = [32, 214, 138], FLAT = [110, 128, 150];
export const TAU = Math.PI * 2;

export function rng(seed) { let s = seed >>> 0 || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
export function hash(str) { let h = 2166136261; for (const c of str) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; }
export function gauss(r) { return Math.sqrt(-2 * Math.log(r() + 1e-9)) * Math.cos(TAU * r()); }
export const norm = (v) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const lerp = (a, b, k) => a + (b - a) * k;
export const smooth = (a, b, x) => { const k = clamp((x - a) / (b - a), 0, 1); return k * k * (3 - 2 * k); };
export const easeInOut = (k) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);

// 漲跌幅 → 顏色（紅漲綠跌，越接近漲跌停越飽和）
export function pctColor(pct) {
  const k = Math.min(1, Math.abs(pct) / 7);
  const base = pct > 0 ? UP : pct < 0 ? DOWN : FLAT;
  return base.map((v, j) => Math.round(FLAT[j] + (v - FLAT[j]) * (0.35 + 0.65 * k)));
}
export const rgba = (c, a) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
export const signed = (v, d = 1) => (v > 0 ? '+' : '') + v.toFixed(d) + '%';
export const shortInd = (n) => n.replace(/(?<!產)(工業|業)$/, '');

// 把股票依產業分組：取成交值前 n 大產業，其餘歸到「其他」。回傳 [{name, pct, value, count, idx:[粒子索引]}]
export function groupByIndustry(pts, industries, n) {
  const top = industries.slice(0, n);
  const map = new Map(top.map((ind) => [ind.name, { name: ind.name, pct: ind.pct, value: ind.value, upRatio: ind.upRatio, idx: [] }]));
  const rest = { name: '其他產業', pct: 0, value: 0, upRatio: 0, idx: [], rest: true };
  pts.forEach((p, i) => (map.get(p.ind) ?? rest).idx.push(i));
  const groups = [...map.values()].filter((g) => g.idx.length);
  if (rest.idx.length) {
    let w = 0, up = 0;
    for (const i of rest.idx) { const p = pts[i]; rest.value += p.value; w += p.value; rest.pct += p.pct * p.value; if (p.pct > 0) up++; }
    rest.pct = w ? rest.pct / w : 0; rest.upRatio = up / rest.idx.length;
    groups.push(rest);
  }
  for (const g of groups) g.count = g.idx.length;
  return groups;
}
