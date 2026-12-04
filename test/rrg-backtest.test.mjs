// lib/rrg-backtest.mjs：象限確認、產業指數權重、交易成本、R3、防前視、整體輸出（全部假資料）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPanel, confirmQuadrants, ruleTargets, simulate, equityStats, runBacktest, costs, normalizeIndustry, BT_PARAMS, EVENTS,
} from '../lib/rrg-backtest.mjs';

// 可重現的亂數
function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}
const IND = { 1101: '甲業', 1102: '甲業', 1103: '甲業', 2201: '乙業', 2202: '乙業', 2203: '乙業', 3301: '丙業', 3302: '丙業', 3303: '丙業', 9999: '其他' };
const IDS = Object.keys(IND);

// n 個平日；每個產業的相對強弱照不同週期的正弦波輪動，讓象限會轉來轉去
function makeDays(n = 220, seed = 7, from = '2021-10-01') {
  const rand = rng(seed);
  const out = [];
  const price = Object.fromEntries(IDS.map((id) => [id, 100]));
  let tr = 10000, px = 10000;
  let d = new Date(from + 'T00:00:00Z');
  for (let t = 0; t < n; ) {
    const iso = d.toISOString().slice(0, 10);
    d = new Date(d.getTime() + 86400_000);
    if ([0, 6].includes(new Date(iso + 'T00:00:00Z').getUTCDay())) continue;
    const mkt = (rand() - 0.48) * 0.02;
    if (t) { tr *= 1 + mkt; px *= 1 + mkt; }
    const rows = IDS.map((id, k) => {
      const prev = price[id];
      if (t) {
        const g = Math.floor(k / 3);
        const tilt = 0.004 * Math.sin((t / (18 + 7 * g)) * 2 * Math.PI + g);
        price[id] = +(prev * (1 + mkt + tilt + (rand() - 0.5) * 0.01)).toFixed(2);
      }
      const close = price[id];
      return [id, 0, close, close, t ? +(close - prev).toFixed(2) : 0, 1e8 * (1 + (k % 3))];
    });
    out.push({ date: iso, taiex: px, taiexTR: tr, rows });
    t++;
  }
  return out;
}

test('產業名稱：別名合併、「其他」「電子工業」不當產業', () => {
  assert.equal(normalizeIndustry('電子通路類'), '電子通路業');
  assert.equal(normalizeIndustry('金融業'), '金融保險');
  assert.equal(normalizeIndustry('其他'), null);
  assert.equal(normalizeIndustry('電子工業'), null);
  assert.equal(normalizeIndustry('半導體業'), '半導體業');
});

test('象限確認：confirm 天數擋掉一天的來回、minDist 擋掉太靠近中心的點', () => {
  const x = [101, 101, 99, 101, 101, 99, 99];
  const y = [101, 101, 101, 101, 101, 101, 101];
  const a = confirmQuadrants(x, y, { confirm: 1 });
  assert.deepEqual(a.events.map((e) => `${e.t}:${e.from}>${e.to}`), ['2:leading>improving', '3:improving>leading', '5:leading>improving']);
  const b = confirmQuadrants(x, y, { confirm: 2 });
  assert.deepEqual(b.events.map((e) => `${e.t}:${e.from}>${e.to}`), ['6:leading>improving']);
  assert.equal(b.state[2], 'leading', '只出現一天的改善不算');
  const c = confirmQuadrants([100.1, 102, 98], [100.1, 102, 102], { minDist: 0.5 });
  assert.deepEqual(c.state, [null, 'leading', 'improving']);
});

test('產業指數權重用前一天的平均成交值：當天爆量不會放大當天的權重', () => {
  const days = makeDays(40);
  // 第 30 天：1101 大漲 9% 而且成交值暴增 1000 倍；1102、1103 持平
  const t = 30;
  const prevClose = (id) => days[t - 1].rows.find((r) => r[0] === id)[3];
  days[t].rows = days[t].rows.map((r) => {
    if (r[0] === '1101') { const c = +(prevClose('1101') * 1.09).toFixed(2); return [r[0], 0, c, c, +(c - prevClose('1101')).toFixed(2), 1e11]; }
    if (r[0] === '1102' || r[0] === '1103') { const c = prevClose(r[0]); return [r[0], 0, c, c, 0, r[5]]; }
    return r;
  });
  const panel = buildPanel(days, { ind: IND });
  const a = panel.industries.find((i) => i.name === '甲業');
  const r = (a.idx[t] / a.idx[t - 1] - 1) * 100;
  const s = [...panel.stocks.values()].filter((x) => IND[x.id] === '甲業');
  const w = s.map((x) => x.avgVal[t - 1]);
  const expect = (w[0] * s[0].ret[t]) / (w[0] + w[1] + w[2]);
  assert.ok(Math.abs(r - expect) < 1e-9, `${r} vs ${expect}`);
  assert.ok(r < 5, '用當天成交值加權的話會接近 9%');
});

test('除權息日用參考價算含息報酬；超過漲跌幅限制的跳動不計入', () => {
  const days = makeDays(10);
  const t = 5, id = '2201';
  const prev = days[t - 1].rows.find((r) => r[0] === id)[3];
  days[t].rows = days[t].rows.map((r) => (r[0] === id ? [id, 0, prev - 2, prev - 2, null, r[5]] : r)); // 除息 2 元、收在參考價
  const exRef = new Map([[`${days[t].date} ${id}`, prev - 2]]);
  const withRef = buildPanel(days, { ind: IND, exRef });
  assert.equal(withRef.stocks.get(id).ret[t], 0, '收在參考價＝含息報酬 0%');
  const noRef = buildPanel(days, { ind: IND });
  assert.ok(noRef.stocks.get(id).ret[t] < 0, '沒有參考價時退回用前一天收盤（不含息）');
});

test('交易：第 t 天訊號、第 t+1 天收盤成交；報酬扣掉買賣手續費與證交稅', () => {
  const days = makeDays(80);
  const panel = buildPanel(days, { ind: IND });
  const i = panel.industries.findIndex((x) => x.name === '甲業');
  const targets = Array.from({ length: panel.T }, (_, t) => new Set(t >= 40 && t < 50 ? [i] : []));
  const sim = simulate(panel, targets, { startIdx: 35 });
  assert.equal(sim.trades.length, 1);
  const tr = sim.trades[0];
  assert.equal(tr.sig, panel.dates[40]);
  assert.equal(tr.in, panel.dates[41]);
  assert.equal(tr.out, panel.dates[51], '第 50 天收盤後不再想持有 → 第 51 天收盤賣');
  const members = [...panel.stocks.values()].filter((s) => IND[s.id] === '甲業');
  const gross = members.reduce((a, s) => a + s.close[51] / s.close[41], 0) / 3 - 1;
  const c = costs();
  assert.ok(Math.abs(c.buy + c.sell - 0.00585) < 1e-12, '一買一賣 0.585%');
  assert.ok(Math.abs(tr.ret - (((1 + gross) * (1 - c.sell)) / (1 + c.buy) - 1)) < 1e-9);
  assert.ok(Math.abs(tr.excess - (tr.ret - (panel.bench[51] / panel.bench[41] - 1))) < 1e-12);
  // 淨值：沒有部位的日子不動
  assert.equal(sim.eq[38], 1);
  assert.equal(sim.eq[41] < 1, true, '買進當天扣了手續費');
});

test('R3：每 5 天在領先象限裡選 x+y 最大的前 3 名，之間不換', () => {
  const panel = buildPanel(makeDays(160), { ind: IND });
  const sig = panel.industries.map((ind) => confirmQuadrants(ind.x, ind.y));
  const targets = ruleTargets('R3', panel, sig, { startIdx: 60 });
  for (let t = 60; t < panel.T; t++) {
    const base = 60 + Math.floor((t - 60) / 5) * 5;
    assert.deepEqual([...targets[t]].sort(), [...targets[base]].sort());
    for (const i of targets[t]) assert.equal(sig[i].state[base], 'leading');
  }
  assert.ok(targets.slice(60).some((s) => s.size > 0), '假資料裡至少有一段時間有產業在領先');
});

test('防前視：把第 k 天以後的資料換成亂數，第 k 天（含）以前的指標、訊號、已結束的交易都不變', () => {
  const k = 150;
  const a = makeDays(220, 7);
  const b = makeDays(220, 7).map((day, t) => (t <= k ? day : { ...makeDays(220, 99)[t], date: day.date }));
  const pa = buildPanel(a, { ind: IND }), pb = buildPanel(b, { ind: IND });
  for (let i = 0; i < pa.industries.length; i++) {
    const A = pa.industries[i], B = pb.industries[i];
    for (let t = 0; t <= k; t++) {
      assert.equal(A.idx[t], B.idx[t]);
      assert.ok(Object.is(A.x[t], B.x[t]) && Object.is(A.y[t], B.y[t]), `${A.name} 第 ${t} 天 RRG 不同`);
    }
  }
  for (const confirm of [1, 2, 3]) {
    const sa = pa.industries.map((ind) => confirmQuadrants(ind.x, ind.y, { confirm }));
    const sb = pb.industries.map((ind) => confirmQuadrants(ind.x, ind.y, { confirm }));
    for (const rule of ['R1', 'R2', 'R3']) {
      const ta = ruleTargets(rule, pa, sa, { startIdx: 40 }), tb = ruleTargets(rule, pb, sb, { startIdx: 40 });
      for (let t = 0; t <= k; t++) assert.deepEqual([...ta[t]], [...tb[t]], `${rule} 第 ${t} 天想持有的產業不同`);
      const done = (sim) => sim.trades.filter((tr) => tr.out <= pa.dates[k] && !tr.open).map((tr) => JSON.stringify(tr));
      const ra = simulate(pa, ta, { startIdx: 40 }), rb = simulate(pb, tb, { startIdx: 40 });
      assert.deepEqual(done(ra), done(rb), `${rule} 第 ${k} 天以前結束的交易不同`);
      for (let t = 40; t <= k; t++) assert.equal(ra.eq[t], rb.eq[t]);
    }
  }
});

test('淨值統計：總報酬、最大回撤', () => {
  const s = equityStats(Float64Array.from([1, 1.2, 0.9, 1.1, 1.3]));
  assert.equal(s.totalRet, 0.3);
  assert.equal(s.maxDD, -0.25);
  assert.equal(s.maxDDDays, 2);
});

test('整體輸出：6 組參數 × R1～R3、事件研究、免責說明、偏誤資訊', () => {
  const r = runBacktest(makeDays(260), { ind: IND, generatedAt: 'x', P: { ...BT_PARAMS, start: '2021-10-01', split: '2022-06-01' } });
  assert.equal(r.variants.length, 18);
  assert.equal(r.events.length, 6);
  assert.equal(r.events[0].rows.length, EVENTS.length * BT_PARAMS.horizons.length);
  assert.ok(r.notes[0].includes('不是投資建議'));
  assert.deepEqual(r.industries, ['乙業', '丙業', '甲業'].sort((a, b) => a.localeCompare(b, 'zh-Hant')));
  assert.equal(r.dates.length, r.benchmark.equity.length);
  for (const v of r.variants) assert.equal(v.equity.length, r.dates.length);
  assert.ok(r.variants.filter((v) => v.trades).length === 3, '只有預設參數附交易明細');
  assert.ok(r.range.from >= '2021-10-01' && r.range.days > 100);
  assert.ok(r.bias.unclassifiedShare['2021'] > 0, '「其他」那檔的成交值算進未分類');
  assert.equal(r.params.roundTripCost, 0.0059);
  assert.equal(r.names, undefined, '不附股名（檔案進 git）');
  for (const v of r.variants) {
    assert.equal(v.equityGross.length, r.dates.length);
    assert.ok(v.summary.gross.totalRet >= v.summary.totalRet, '不算成本的淨值不會比較差');
  }
  assert.ok(Number.isFinite(r.events[0].rows[0].ewMean), 'R4 有相對產業等權的超額');
});
