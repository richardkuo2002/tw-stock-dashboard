// lib/history.mjs 的個股 RRG（輪動圖下鑽用）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeDerived, jdkRrg, PARAMS } from '../lib/history.mjs';

// 造 40 天的假資料：大盤每天 +0.1%；A 每天 +0.6%（越來越強）、B 每天 −0.4%（越來越弱）、C 成交太少
function days(n = 40) {
  const out = [];
  let tx = 20000, a = 100, b = 100, c = 50;
  for (let t = 0; t < n; t++) {
    const wob = Math.sin(t * 1.7) * 0.3; // 加一點波動，標準差才不會是 0
    if (t) { tx *= 1.001 + wob / 1000; a *= 1.006 + wob / 100; b *= 0.996 - wob / 100; c *= 1.001; }
    const date = new Date(Date.UTC(2026, 0, 1 + t)).toISOString().slice(0, 10);
    out.push({ date, taiex: tx, rows: [
      ['1111', '強', 0, a, null, 1e6, 3e8, 0, 0, 0],
      ['2222', '弱', 0, b, null, 1e6, 3e8, 0, 0, 0],
      ['3333', '冷', 0, c, null, 1e3, 1e5, 0, 0, 0],
    ] });
  }
  return out;
}

test('個股 RRG：成交值夠的股票都有，對齊最近 trailDays 天，格式是 x, y 交錯', () => {
  const h = computeDerived(days(), { 1111: '測試業', 2222: '測試業', 3333: '測試業' });
  assert.equal(h.stockRrg.dates.length, PARAMS.trailDays);
  assert.deepEqual(Object.keys(h.stockRrg.data).sort(), ['1111', '2222'], '成交太少的 3333 不算');
  const xy = h.stockRrg.data['1111'];
  assert.equal(xy.length, PARAMS.trailDays * 2);
  assert.ok(xy.every((v) => v == null || (v > 90 && v < 110)), '數值落在 100 附近');
});

test('個股 RRG：一直比大盤強的在右邊（RS-Ratio > 100），一直比大盤弱的在左邊', () => {
  const h = computeDerived(days(), {});
  const last = (id) => h.stockRrg.data[id].slice(-2);
  assert.ok(last('1111')[0] > 100, `強勢股 RS-Ratio ${last('1111')[0]}`);
  assert.ok(last('2222')[0] < 100, `弱勢股 RS-Ratio ${last('2222')[0]}`);
});

test('產業 RRG 改用共用的 jdkRrg 後結果不變：只有一檔的產業＝那一檔的個股 RRG', () => {
  const d = days();
  // 產業至少 3 檔才算：三檔都放同一個走勢，產業指數就等於那個走勢
  for (const day of d) day.rows = [0, 1, 2].map((k) => [String(4000 + k), 'x', 0, day.rows[0][3], null, 1e6, 3e8, 0, 0, 0]);
  const h = computeDerived(d, { 4000: '甲業', 4001: '甲業', 4002: '甲業' });
  const ind = h.industries.find((x) => x.name === '甲業');
  const xy = h.stockRrg.data['4000'];
  assert.ok(Math.abs(ind.rsRatio - xy[xy.length - 2]) < 0.01 && Math.abs(ind.rsMomentum - xy[xy.length - 1]) < 0.01);
  const bench = d.map((x) => (x.taiex / d[0].taiex) * 100);
  const r = jdkRrg(bench.map(() => 100), bench);
  assert.equal(r.ratio.length, d.length);
});
