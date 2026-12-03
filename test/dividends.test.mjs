// 股利與真實報酬：全部用假持股、假的 FinMind 資料，不打網路、不讀使用者的持股檔。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  NHI_RATE, NHI_THRESHOLD, dividendIncome, estimateDividends, fetchCashDividends, holdingTimelines, nhiOf, parseCashDividends,
} from '../lib/dividends.mjs';
import { combineReturns } from '../public/dividends.js';

const TODAY = '2026-12-03';
const cash = (ex, per, pay = null, o = {}) => ({ CashExDividendTradingDate: ex, CashDividendPaymentDate: pay, CashEarningsDistribution: per, CashStatutorySurplus: 0, ...o });
const one = (lots, sync, fills) => holdingTimelines(lots, sync, fills)[0];

test('parseCashDividends：盈餘＋公積合併、沒有除息日或沒有現金股利的略過', () => {
  const ev = parseCashDividends([
    cash('2026-07-10', 2.5, '2026-08-05', { CashStatutorySurplus: 0.5 }),
    cash('2026-03-15', 1, '2026-04-10'),
    cash('', 3), // 還沒定除息日
    cash('2026-09-01', 0), // 只有配股
  ]);
  assert.deepEqual(ev, [
    { exDate: '2026-03-15', perShare: 1, payDate: '2026-04-10' },
    { exDate: '2026-07-10', perShare: 3, payDate: '2026-08-05' },
  ]);
});

test('分批買進後才除息：只算除息交易日前一天已持有的股數', () => {
  const lots = [
    { id: '1101', shares: 1000, cost: 50, date: '2026-01-05', source: 'manual' },
    { id: '1101', shares: 500, cost: 52, date: '2026-07-09', source: 'manual' }, // 除息前一天買進：有股利
    { id: '1101', shares: 300, cost: 49, date: '2026-07-10', source: 'manual' }, // 除息當天買進：沒有
  ];
  const r = estimateDividends(one(lots), parseCashDividends([cash('2026-03-20', 1), cash('2026-07-10', 2, '2026-08-01')]), TODAY);
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.payments.map((p) => [p.exDate, p.shares, p.gross, p.nhi, p.net]), [
    ['2026-03-20', 1000, 1000, 0, 1000],
    ['2026-07-10', 1500, 3000, 0, 3000],
  ]);
  assert.equal(r.net, 4000);
  assert.equal(r.firstDate, '2026-01-05');
  // 買進金額加權的平均買進日介於第一批和最後一批之間
  assert.ok(r.avgDate > '2026-01-05' && r.avgDate < '2026-07-10');
});

test('還沒除息的不算；已除息、還沒發放的算進去並標成待發放', () => {
  const lots = [{ id: '1101', shares: 1000, cost: 50, date: '2026-01-05' }];
  const r = estimateDividends(one(lots), parseCashDividends([cash('2026-11-20', 1, '2026-12-20'), cash('2026-12-15', 1)]), TODAY);
  assert.equal(r.payments.length, 1);
  assert.equal(r.payments[0].paid, false);
  assert.equal(r.pending, 1000);
});

test('除息前賣出（券商成本基準＋成交帳本）：賣掉的股數不領股利', () => {
  const lots = [{ id: '1102', shares: 1000, cost: 40, date: null, source: 'demo' }];
  const sync = { demo: { positions: { 1102: 1000 }, costBase: [{ id: '1102', shares: 3000, cost: 40, date: '2026-01-10' }] } };
  const fills = { demo: {
    '2026-06-01': [{ id: '1102', side: 'sell', qty: 2000, price: 45, amount: 90000 }],
    '2026-01-05': [{ id: '1102', side: 'buy', qty: 999, price: 1, amount: 999 }], // 成本基準日之前：已含在基準裡，不重複算
  } };
  const t = one(lots, sync, fills);
  assert.deepEqual(t.events.map((e) => [e.date, e.shares]), [['2026-01-10', 3000], ['2026-06-01', -2000]]);
  const r = estimateDividends(t, parseCashDividends([cash('2026-04-01', 1), cash('2026-08-01', 1)]), TODAY);
  assert.deepEqual(r.payments.map((p) => [p.exDate, p.shares]), [['2026-04-01', 3000], ['2026-08-01', 1000]]);
  assert.equal(r.status, 'ok');
});

test('無日期批次：全部沒有日期 → 股利無法估算；部分沒有日期 → 只算有日期的並標示', () => {
  const ev = parseCashDividends([cash('2026-07-10', 2)]);
  const none = estimateDividends(one([{ id: '1103', shares: 2000, cost: 30, date: null }]), ev, TODAY);
  assert.equal(none.status, 'unknown');
  assert.equal(none.net, 0);
  assert.equal(none.payments.length, 0);
  assert.match(none.note, /無法估算/);
  assert.equal(none.avgDate, null);

  const part = estimateDividends(one([
    { id: '1103', shares: 1000, cost: 30, date: '2026-01-02' },
    { id: '1103', shares: 500, cost: 31 },
  ]), ev, TODAY);
  assert.equal(part.status, 'partial');
  assert.equal(part.net, 2000);
  assert.match(part.note, /500 股沒有日期/);
  assert.equal(part.avgDate, null, '有沒日期的批次就不算持有期間');
});

test('二代健保補充保費：單次 ≥ 2 萬元才扣 2.11%', () => {
  assert.equal(NHI_RATE, 0.0211);
  assert.equal(NHI_THRESHOLD, 20000);
  assert.equal(nhiOf(19999), 0);
  assert.equal(nhiOf(20000), 422);
  const lots = [{ id: '2330', shares: 10000, cost: 500, date: '2025-01-02' }];
  const r = estimateDividends(one(lots), parseCashDividends([cash('2026-03-10', 1.9999), cash('2026-06-10', 3)]), TODAY);
  assert.deepEqual(r.payments.map((p) => [p.gross, p.nhi, p.net]), [[19999, 0, 19999], [30000, 633, 29367]]);
  assert.equal(r.nhi, 633);
});

test('dividendIncome：用假的抓取函式；抓不到的那檔標示失敗，其他照算', async () => {
  const lots = [
    { id: '1101', shares: 1000, cost: 50, date: '2026-01-05' },
    { id: '1104', shares: 1000, cost: 20, date: '2026-01-05' },
    { id: '1105', shares: 1000, cost: 20 },
  ];
  const calls = [];
  const fetchRaw = async (id, start) => {
    calls.push([id, start]);
    if (id === '1104') throw new Error('HTTP 402');
    return [cash('2026-07-10', 2)];
  };
  const r = await dividendIncome(lots, null, {}, { today: TODAY, fetchRaw });
  assert.deepEqual(calls.sort(), [['1101', '2026-01-05'], ['1104', '2026-01-05']], '沒有日期的那檔不用抓');
  assert.deepEqual(r.failed, ['1104']);
  const by = Object.fromEntries(r.items.map((x) => [x.id, x]));
  assert.equal(by['1101'].net, 2000);
  assert.equal(by['1104'].status, 'failed');
  assert.equal(by['1105'].status, 'unknown');
  assert.deepEqual(r.nhi, { rate: NHI_RATE, threshold: NHI_THRESHOLD });
});

test('fetchCashDividends：從前一年 7 月抓起，快取只留現金股利欄位', async () => {
  const asked = [];
  const finmind = async (ds, p) => { asked.push([ds, p]); return [{ ...cash('2026-07-10', 2, '2026-08-01'), StockEarningsDistribution: 1, extra: 'x' }]; };
  const cached = async (key, ttl, fn) => { asked.push(key); return fn(); };
  const rows = await fetchCashDividends('1101', '2026-03-01', { finmind, cached });
  assert.deepEqual(asked, ['dividend-cash-1101-2026', ['TaiwanStockDividend', { data_id: '1101', start_date: '2025-07-01' }]]);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['CashDividendPaymentDate', 'CashEarningsDistribution', 'CashExDividendTradingDate', 'CashStatutorySurplus']);
});

test('combineReturns：含息總報酬、報酬率，滿一年才年化', () => {
  const holdings = [
    { id: '1101', name: '甲', pnl: 10000, costBasis: 100000 },
    { id: '1102', name: '乙', pnl: -5000, costBasis: 50000 },
    { id: '1103', name: '丙', pnl: 1000, costBasis: 10000 },
    { id: '1106', name: '丁', pnl: null, costBasis: null }, // 成本待確認：不列入
  ];
  const items = [
    { id: '1101', status: 'ok', net: 6000, avgDate: '2024-12-03', payments: [] },
    { id: '1102', status: 'ok', net: 1000, avgDate: '2026-06-03', payments: [] },
    { id: '1103', status: 'unknown', net: 0, avgDate: null, payments: [] },
  ];
  const { rows, total } = combineReturns(holdings, items, TODAY);
  assert.deepEqual(rows.map((r) => r.id), ['1101', '1102', '1103']);
  const [a, b, c] = rows;
  assert.equal(a.total, 16000);
  assert.ok(Math.abs(a.ret - 0.16) < 1e-12);
  assert.equal(a.held, 730);
  assert.ok(Math.abs(a.annual - (Math.sqrt(1.16) - 1)) < 1e-9, '持有兩年：(1+16%)^(1/2)-1');
  assert.equal(b.total, -4000);
  assert.equal(b.annual, null, '不滿一年不年化');
  assert.equal(b.held, 183);
  assert.equal(c.dividend, null, '股利無法估算');
  assert.equal(c.total, 1000);
  assert.equal(c.annual, null);
  assert.equal(total.pnl, 6000);
  assert.equal(total.dividend, 7000);
  assert.equal(total.total, 13000);
  assert.ok(Math.abs(total.ret - 13000 / 160000) < 1e-12);
  assert.equal(total.annual, null, '有一檔沒有日期就不年化');
  assert.deepEqual(total.incomplete, ['1103']);
});
