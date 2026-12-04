// public/viz/rrg-backtest.js 的純計算部分：結論文字跟著資料變、不寫死，也不出現買賣建議的字眼
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { conclusion, variantOf, spct } from '../public/viz/rrg-backtest.js';

const make = (cagrs, gross) => ({
  params: { roundTripCost: 0.0059 },
  benchmark: { stats: { cagr: 0.2 } },
  equalWeight: { stats: { cagr: 0.08 } },
  variants: cagrs.map((c, i) => ({ rule: `R${(i % 3) + 1}`, confirm: 1 + Math.floor(i / 3), minDist: 0, summary: { cagr: c, avgDays: 2 + i, gross: { cagr: gross[i] } } })),
  events: [{ rows: [{ h: 20, ewMean: -0.001 }, { h: 20, ewMean: 0.003 }, { h: 5, ewMean: 0.5 }] }],
});

test('全部虧損：直接寫出結論、原因（成本、持有期太短）與不算成本的結果', () => {
  const c = conclusion(make([-0.4, -0.2, -0.1], [-0.01, 0.03, 0.06]));
  assert.equal(c.tone, 'bad');
  const text = c.lines.join('\n');
  assert.match(text, /3 組參數全部虧損（年化 −40\.0% ～ −10\.0%）/);
  assert.match(text, /沒有一組贏過加權報酬指數/);
  assert.match(text, /交易成本/);
  assert.match(text, /持有期太短/);
  assert.match(text, /平均每筆只持有 2 ～ 4 個交易日/);
  assert.match(text, /不算成本，年化 −1\.0% ～ \+6\.0%，大致打平/);
  assert.match(text, /−0\.1% ～ \+0\.3%/, 'R4 只看 20 天');
  assert.doesNotMatch(text, /建議|買進|賣出|推薦/);
});

test('有贏過基準的組合時不說「全部虧損」', () => {
  const c = conclusion(make([0.3, -0.2, 0.1], [0.3, 0.1, 0.2]));
  assert.equal(c.tone, 'mixed');
  assert.match(c.lines[0], /有 1 組虧損/);
  assert.match(c.lines[0], /1 組贏過加權報酬指數、2 組贏過產業等權/);
  assert.doesNotMatch(c.lines.join(''), /大致打平/);
});

test('找參數組合、百分比格式', () => {
  const r = make([-0.4, -0.2, -0.1], [0, 0, 0]);
  assert.equal(variantOf(r, 'R2', 1, 0).summary.cagr, -0.2);
  assert.equal(variantOf(r, 'R2', 3, 0), null);
  assert.equal(spct(-0.0123, 2), '−1.23%');
  assert.equal(spct(null), '—');
});

test('repo 裡的回測結果有畫面要用的欄位（不算成本淨值、相對等權超額），而且沒有股名', () => {
  const f = new URL('../public/data/rrg-backtest.json', import.meta.url);
  if (!existsSync(f)) return;
  const r = JSON.parse(readFileSync(f, 'utf8'));
  assert.equal(r.names, undefined);
  for (const v of r.variants) {
    assert.equal(v.equityGross?.length, r.dates.length);
    assert.ok(Number.isFinite(v.summary.gross?.cagr));
  }
  assert.ok(r.events.every((e) => e.rows.every((x) => 'ewMean' in x)));
  assert.ok(conclusion(r).lines.length >= 3);
});
