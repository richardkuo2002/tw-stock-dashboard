// 每月回顧：全部用假持股、自造的成交帳本與假收盤價，不打網路、不讀使用者的持股檔。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  annotateRealized, availableMonths, computeReview, fetchMonthCloses, monthRange, monthlyReview, shareTimeline,
} from '../lib/review.mjs';

const TODAY = '2026-12-04';
const px = (pairs) => pairs.map(([date, close]) => ({ date, close }));
// 假來源 demo：現在持有 1101 1000 股、1216 3000 股；11 月賣 1101 2000 股、買 1216 1000 股
const sync = {
  demo: {
    positions: { 1101: 1000, 1216: 3000 },
    costBase: [
      { id: '1101', shares: 3000, cost: 40, date: '2026-09-30' },
      { id: '1216', shares: 2000, cost: 70, date: '2026-09-30' },
    ],
  },
};
const fills = {
  demo: {
    '2026-10-15': [{ id: '1101', side: 'buy', qty: 0, price: 1, amount: 0 }], // 不合法的成交：略過
    '2026-11-10': [{ id: '1101', side: 'sell', qty: 2000, price: 45, amount: 90000, fee: 128, tax: 270, time: '10:01:02' }],
    '2026-11-20': [{ id: '1216', side: 'buy', qty: 1000, price: 75, amount: 75000, time: '09:30:00' }], // 沒有 fee：用公定費率估算
  },
};
const lots = [
  { id: '1101', shares: 1000, cost: 40, date: null, source: 'demo' },
  { id: '1216', shares: 3000, cost: 71.7, date: null, source: 'demo' },
  { id: '2330', shares: 100, cost: 1000, date: '2026-11-05', source: 'manual', name: '台積電' },
  { id: '0050', shares: 500, cost: 60, date: null, source: 'manual' },
];
const prices = {
  1101: px([['2026-10-30', 42], ['2026-11-28', 46]]),
  1216: px([['2026-10-30', 72], ['2026-11-28', 76]]),
  2330: px([['2026-10-30', 990], ['2026-11-28', 1050]]),
  '0050': px([['2026-10-30', 60], ['2026-11-28', 63]]),
  TAIEX: px([['2026-10-30', 20000], ['2026-11-28', 20400]]),
};

test('monthRange：月底日期（含閏年二月）', () => {
  assert.deepEqual(monthRange('2026-11'), { start: '2026-11-01', end: '2026-11-30' });
  assert.deepEqual(monthRange('2028-02'), { start: '2028-02-01', end: '2028-02-29' });
});

test('已實現損益：移動平均成本（含買進手續費），成本基準日之前的成交不重算', () => {
  const flat = annotateRealized([
    { src: 'demo', date: '2026-09-01', id: '1101', side: 'sell', qty: 500, amount: 20000, fee: 28, tax: 60, time: '' }, // 基準日之前
    { src: 'demo', date: '2026-11-10', id: '1101', side: 'sell', qty: 2000, amount: 90000, fee: 128, tax: 270, time: '' },
  ], sync);
  assert.equal(flat[0].realized, null);
  assert.equal(flat[0].beforeBase, true);
  const cost = 2000 * 40 * 1.001425;
  assert.ok(Math.abs(flat[1].realized - (90000 - 128 - 270 - cost)) < 1e-6);
});

test('已實現損益：沒有成本基準又先賣 → 無法計算', () => {
  const flat = annotateRealized([{ src: 'x', date: '2026-11-03', id: '2603', side: 'sell', qty: 1000, amount: 200000, fee: 285, tax: 600, time: '' }], {});
  assert.equal(flat[0].realized, null);
});

test('shareTimeline：券商股數從現在往回扣成交，手動持股依各批日期', () => {
  const flat = annotateRealized([
    { src: 'demo', date: '2026-11-10', id: '1101', side: 'sell', qty: 2000, amount: 90000, fee: 128, tax: 270, time: '' },
  ], sync);
  const { sharesAt } = shareTimeline(lots, sync, flat);
  assert.equal(sharesAt('1101', '2026-10-31').shares, 3000);
  assert.equal(sharesAt('1101', '2026-11-30').shares, 1000);
  assert.equal(sharesAt('2330', '2026-10-31').shares, 0);
  assert.equal(sharesAt('2330', '2026-11-05').shares, 100);
  assert.equal(sharesAt('0050', '2020-01-01').shares, 500); // 沒有日期：視為一直持有
});

test('computeReview：當月買賣明細、已實現損益、持股變化、組合報酬與加權指數', () => {
  const r = computeReview('2026-11', { lots, sync, fills, prices, today: TODAY, names: { 1101: '台泥', 1216: '統一' } });
  assert.equal(r.hasBroker, true);
  assert.equal(r.partial, false);
  assert.deepEqual(r.trades.map((t) => [t.date, t.id, t.side, t.qty, t.origin]), [
    ['2026-11-05', '2330', 'buy', 100, 'manual'],
    ['2026-11-10', '1101', 'sell', 2000, 'broker'],
    ['2026-11-20', '1216', 'buy', 1000, 'broker'],
  ]);
  const sell = r.trades[1];
  assert.equal(sell.name, '台泥');
  assert.equal(sell.net, 90000 - 128 - 270);
  assert.equal(sell.realized, Math.round(90000 - 128 - 270 - 2000 * 40 * 1.001425));
  const buy = r.trades[2];
  assert.equal(buy.fee, Math.round(75000 * 0.001425));
  assert.equal(buy.estimated, true);
  assert.equal(r.realized.total, sell.realized);
  assert.equal(r.realized.tax, 270);

  const byId = Object.fromEntries(r.stocks.map((s) => [s.id, s]));
  assert.deepEqual([byId['1101'].startShares, byId['1101'].endShares, byId['1101'].change], [3000, 1000, -2000]);
  assert.deepEqual([byId['1216'].startShares, byId['1216'].endShares], [2000, 3000]);
  assert.deepEqual([byId['2330'].startShares, byId['2330'].endShares], [0, 100]);
  assert.equal(byId['1101'].mismatch, false);
  // 1101：月底 1000×46 − 月初 3000×42 + 賣出淨收
  assert.equal(byId['1101'].pnl, Math.round(46000 - 126000 + (90000 - 128 - 270)));
  assert.equal(byId['0050'].pnl, 500 * 3);

  // 組合：V0、V1 與 Modified Dietz
  const V0 = 3000 * 42 + 2000 * 72 + 500 * 60;
  const V1 = 1000 * 46 + 3000 * 76 + 100 * 1050 + 500 * 63;
  assert.equal(r.portfolio.startValue, V0);
  assert.equal(r.portfolio.endValue, V1);
  const f2330 = 100 * 1000 * 1.001425, f1216 = 75000 * 1.001425, f1101 = -(90000 - 128 - 270);
  const flow = f2330 + f1216 + f1101;
  assert.equal(r.portfolio.gain, Math.round(V1 - V0 - flow));
  const w = (d) => (30 - d) / 30; // 期間 10/31 ～ 11/30
  const expected = (V1 - V0 - flow) / (V0 + f2330 * w(5) + f1101 * w(10) + f1216 * w(20));
  assert.ok(Math.abs(r.portfolio.ret - expected) < 1e-5, `${r.portfolio.ret} vs ${expected}`); // 金流以元為單位四捨五入

  assert.equal(r.taiex.ret, 0.02);
  assert.equal(r.taiex.startDate, '2026-10-30');
  assert.ok(Math.abs(r.diff - (r.portfolio.ret - 0.02)) < 1e-6);
  assert.ok(r.notes.some((n) => n.includes('0050') && n.includes('沒填日期')));
  // 回應裡不放來源代號
  assert.ok(!JSON.stringify(r).includes('demo'));
});

test('computeReview：沒有券商同步資料時只從 portfolio.json 推買進，標示沒有賣出紀錄', () => {
  const manual = [
    { id: '2330', shares: 1000, cost: 1020, date: '2025-11-04' },
    { id: '2330', shares: 350, cost: 1180, date: '2026-03-18' },
  ];
  const r = computeReview('2026-03', { lots: manual, prices: { 2330: px([['2026-02-26', 1100], ['2026-03-31', 1200]]), TAIEX: px([['2026-02-26', 20000], ['2026-03-31', 21000]]) }, today: TODAY });
  assert.equal(r.hasBroker, false);
  assert.deepEqual(r.trades.map((t) => [t.date, t.side, t.qty, t.origin]), [['2026-03-18', 'buy', 350, 'manual']]);
  assert.equal(r.realized.count, 0);
  assert.ok(r.notes[0].includes('沒有賣出紀錄'));
  assert.deepEqual([r.stocks[0].startShares, r.stocks[0].endShares], [1000, 1350]);
});

test('computeReview：這個月還沒過完算到今天；抓不到收盤價的不算進組合報酬', () => {
  const r = computeReview('2026-12', { lots, sync, fills, prices: { ...prices, 1101: undefined, TAIEX: px([['2026-11-28', 20400], ['2026-12-03', 20604]]) }, today: TODAY });
  assert.equal(r.partial, true);
  assert.equal(r.range.end, TODAY);
  assert.equal(r.trades.length, 0);
  assert.deepEqual(r.portfolio.unpriced, ['1101']);
  assert.equal(r.stocks.find((s) => s.id === '1101').pnl, null);
  assert.equal(r.taiex.ret, 0.01);
});

test('availableMonths：從最早的紀錄到這個月，最多 12 個月，新的在前', () => {
  assert.deepEqual(availableMonths([{ id: '1', date: '2026-10-05' }], [], TODAY), ['2026-12', '2026-11', '2026-10']);
  assert.equal(availableMonths([{ id: '1', date: '2020-01-01' }], [], TODAY).length, 12);
  assert.deepEqual(availableMonths([{ id: '1', date: null }], [], TODAY), ['2026-12']);
});

test('monthlyReview：只抓需要的收盤價；月份不在清單裡丟 RangeError', async () => {
  const asked = [];
  const fetchCloses = async (id) => { asked.push(id); if (id === '2330') throw new Error('quota'); return prices[id] ?? []; };
  const r = await monthlyReview('2026-11', { lots, sync, fills, today: TODAY, fetchCloses });
  assert.deepEqual(asked.sort(), ['0050', '1101', '1216', '2330', 'TAIEX']);
  assert.deepEqual(r.portfolio.unpriced, ['2330']);
  assert.equal(r.months[0], '2026-12');
  const def = await monthlyReview(undefined, { lots, sync, fills, today: TODAY, fetchCloses: async () => [] });
  assert.equal(def.month, '2026-12');
  await assert.rejects(monthlyReview('2025-01', { lots, sync, fills, today: TODAY, fetchCloses }), RangeError);
  await assert.rejects(monthlyReview('2026-13', { lots, sync, fills, today: TODAY, fetchCloses }), RangeError);
});

test('fetchMonthCloses：從月初往前 20 天抓到月底，已過完的月份快取比較久', async () => {
  let call = null;
  const finmind = async (dataset, params) => { call = { dataset, ...params }; return [{ date: '2026-11-02', close: 10 }, { date: '2026-10-30', close: 9 }, { date: '2026-11-03', close: 0 }]; };
  let ttl = null;
  const cached = async (key, t, fn) => { ttl = t; assert.equal(key, 'review-px-2330-2026-11'); return fn(); };
  const rows = await fetchMonthCloses('2330', '2026-11', { finmind, cached, today: TODAY });
  assert.deepEqual(call, { dataset: 'TaiwanStockPrice', data_id: '2330', start_date: '2026-10-12', end_date: '2026-11-30' });
  assert.deepEqual(rows, [{ date: '2026-10-30', close: 9 }, { date: '2026-11-02', close: 10 }]);
  assert.equal(ttl, 7 * 86400_000);
});
