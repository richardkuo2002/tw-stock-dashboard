// 持股除權事件提醒：全部用假持股、假的 FinMind 資料，不打網路、不讀使用者的持股檔。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeHolding, corporateActions, fetchRawEvents, holdingsForCheck, parseEvents } from '../lib/corporate-actions.mjs';

const TODAY = '2026-12-03';
const div = (ex, o = {}) => ({ date: ex, StockExDividendTradingDate: ex, StockEarningsDistribution: 0, StockStatutorySurplus: 0, CashIncreaseSubscriptionRate: 0, CashIncreaseSubscriptionpRrice: 0, ...o });

test('parseEvents：現增認購率是百分比、配股是每股元數、減資用參考價估算', () => {
  const ev = parseEvents({
    dividend: [
      div('2026-06-01', { CashIncreaseSubscriptionRate: 15.9, CashIncreaseSubscriptionpRrice: 71 }),
      div('2026-08-10', { StockEarningsDistribution: 0.4, StockStatutorySurplus: 0.1 }),
      div('', { CashIncreaseSubscriptionRate: 5 }), // 還沒定除權日：略過
      { date: '2026-03-01', StockExDividendTradingDate: '', CashEarningsDistribution: 3 }, // 只有現金股利：不算
    ],
    result: [
      { date: '2026-06-01', stock_or_cache_dividend: '權' }, // 和現增同一天：不重複
      { date: '2026-09-20', stock_or_cache_dividend: '權' }, // 沒有細項
      { date: '2026-10-01', stock_or_cache_dividend: '息' },
    ],
    reduction: [
      { date: '2026-04-15', ReasonforCapitalReduction: 'Make up loss', ClosingPriceonTheLastTradingDay: 10, PostReductionReferencePrice: 20 },
      { date: '2026-11-02', ReasonforCapitalReduction: 'Cash refund', ClosingPriceonTheLastTradingDay: 30, PostReductionReferencePrice: 33 },
    ],
  });
  assert.deepEqual(ev.map((e) => [e.type, e.exDate]), [
    ['reduction', '2026-04-15'], ['rights', '2026-06-01'], ['stock', '2026-08-10'], ['exright', '2026-09-20'], ['reduction', '2026-11-02'],
  ]);
  const rights = ev.find((e) => e.type === 'rights');
  assert.equal(rights.perThousand, 159);
  assert.equal(rights.price, 71);
  assert.ok(Math.abs(ev.find((e) => e.type === 'stock').perThousand - 50) < 1e-9, '0.5 元 → 每千股 50 股');
  assert.equal(ev[0].perThousand, 500);
  assert.equal(ev[0].reason, '彌補虧損');
  assert.equal(ev.at(-1).perThousand, null, '退還股款無法只靠參考價估算');
  assert.equal(ev.at(-1).reason, '退還股款');
});

test('holdingsForCheck：持有期間從最早一批的日期起算，沒有日期就看最近一年', () => {
  const lots = [
    { id: '1101', shares: 1000, cost: 50, date: '2026-02-01', source: 'manual' },
    { id: '1101', shares: 500, cost: 55, date: '2026-05-01', source: 'manual' },
    { id: '1102', shares: 2000, cost: 30, date: null, source: 'manual' },
    { id: '1103', shares: 1127, cost: null, date: null, source: 'demo' },
  ];
  const sync = { demo: { label: '範例來源', positions: { 1103: 1127 }, costBase: [{ id: '1103', shares: 1000, cost: 60, date: '2026-01-10' }] } };
  const hs = Object.fromEntries(holdingsForCheck(lots, sync, TODAY).map((h) => [h.id, h]));
  assert.equal(hs['1101'].start, '2026-02-01');
  assert.equal(hs['1101'].startFrom, 'lots');
  assert.equal(hs['1102'].start, '2025-12-03');
  assert.equal(hs['1102'].startFrom, 'default');
  assert.equal(hs['1103'].start, '2026-01-10', '券商來源的日期取自成本基準各批');
  assert.equal(hs['1103'].costUnknown, true);
  assert.deepEqual(hs['1103'].broker, [{ source: 'demo', label: '範例來源', reported: 1127, lotSum: 1000 }]);
});

test('analyzeHolding：現增撥入讓股數對不上 → 明顯提示，並指出差額就是現增股', () => {
  const h = { id: '1103', name: '範例股', shares: 1127, datedLots: [{ date: '2026-01-10', shares: 1000 }], start: '2026-01-10', startFrom: 'lots', costUnknown: true,
    broker: [{ source: 'demo', label: '範例來源', reported: 1127, lotSum: 1000 }] };
  const ev = parseEvents({ dividend: [div('2026-06-01', { CashIncreaseSubscriptionRate: 12.7, CashIncreaseSubscriptionpRrice: 71 })] });
  const r = analyzeHolding(h, ev, TODAY);
  assert.equal(r.level, 'warn');
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].expected, 127);
  assert.match(r.events[0].text, /2026-06-01 有現增除權（每千股約可認 127 股、認購價 71 元）/);
  assert.match(r.events[0].hint, /日期填撥入日/);
  assert.equal(r.mismatch.diffs[0].diff, 127);
  assert.equal(r.mismatch.diffs[0].likely.type, 'rights');
  assert.match(r.summary, /多 127 股/);
  assert.match(r.summary, /現增/);
});

test('analyzeHolding：配股算出應配股數；買進日之前的事件不算；即將除權也提醒', () => {
  const h = { id: '1101', name: null, shares: 3000, datedLots: [{ date: '2026-02-01', shares: 2000 }, { date: '2026-09-01', shares: 1000 }],
    start: '2026-02-01', startFrom: 'lots', costUnknown: false, broker: [] };
  const ev = parseEvents({ dividend: [
    div('2026-01-15', { StockEarningsDistribution: 1 }), // 買進前：不算
    div('2026-02-01', { StockEarningsDistribution: 1 }), // 除權當天才買：沒有配股權利
    div('2026-08-10', { StockEarningsDistribution: 0.5 }),
    div('2027-01-20', { CashIncreaseSubscriptionRate: 10, CashIncreaseSubscriptionpRrice: 20 }), // 60 天內
    div('2027-06-01', { StockEarningsDistribution: 1 }), // 太遠
  ] });
  const r = analyzeHolding(h, ev, TODAY);
  assert.equal(r.level, 'info');
  assert.deepEqual(r.events.map((e) => [e.type, e.exDate, e.upcoming]), [['stock', '2026-08-10', false], ['rights', '2027-01-20', true]]);
  assert.equal(r.events[0].heldShares, 2000, '只算除權前已持有的那批');
  assert.equal(r.events[0].expected, 100);
  assert.match(r.events[0].estimate, /2,000 股 × 50‰ ≈ 100 股/);
  assert.match(r.events[1].text, /將有現增除權/);
  assert.equal(r.mismatch, null);
});

test('analyzeHolding：減資估算剩下股數；沒有事件也沒有對不上就不提醒', () => {
  const h = { id: '1104', name: null, shares: 1000, datedLots: [], start: '2025-12-03', startFrom: 'default', costUnknown: false, broker: [] };
  const red = parseEvents({ reduction: [{ date: '2026-04-15', ReasonforCapitalReduction: 'Make up loss', ClosingPriceonTheLastTradingDay: 10, PostReductionReferencePrice: 25 }] });
  const r = analyzeHolding(h, red, TODAY);
  assert.equal(r.events[0].type, 'reduction');
  assert.equal(r.events[0].expected, -600);
  assert.match(r.events[0].estimate, /約剩 400 股/);
  assert.equal(analyzeHolding(h, [], TODAY), null);
  // 只有「成本待確認」、沒有任何除權事件、也沒有成本基準可比對：交給原本的提示
  assert.equal(analyzeHolding({ ...h, costUnknown: true }, [], TODAY), null);
});

test('analyzeHolding：股數對不上但找不到事件 → 列出可能原因', () => {
  const h = { id: '1105', name: null, shares: 1050, datedLots: [{ date: '2026-03-01', shares: 1000 }], start: '2026-03-01', startFrom: 'lots', costUnknown: true,
    broker: [{ source: 'demo', label: '範例來源', reported: 1050, lotSum: 1000 }] };
  const r = analyzeHolding(h, [], TODAY);
  assert.equal(r.level, 'warn');
  assert.deepEqual(r.reasons, ['現增', '配股', '減資']);
  assert.match(r.summary, /可能原因：現增股撥入、配股、減資/);
});

test('analyzeHolding：成本算得出來（成交帳本對上了）就不說股數對不上', () => {
  const h = { id: '1106', name: null, shares: 1061, datedLots: [{ date: '2026-03-01', shares: 1000 }], start: '2026-03-01', startFrom: 'lots', costUnknown: false,
    broker: [{ source: 'demo', label: '範例來源', reported: 1061, lotSum: 1000 }] };
  assert.equal(analyzeHolding(h, [], TODAY), null);
  const r = analyzeHolding(h, parseEvents({ dividend: [div('2026-06-01', { CashIncreaseSubscriptionRate: 6.1 })] }), TODAY);
  assert.equal(r.level, 'info');
  assert.equal(r.mismatch, null);
});

test('corporateActions：逐檔抓資料，抓不到的列在 failed，警示排前面', async () => {
  const lots = [
    { id: '1101', shares: 1000, cost: 50, date: '2026-02-01', source: 'manual' },
    { id: '1103', shares: 1127, cost: null, date: null, source: 'demo' },
    { id: '1109', shares: 1000, cost: 10, date: '2026-02-01', source: 'manual' },
  ];
  const sync = { demo: { label: '範例來源', positions: { 1103: 1127 }, costBase: [{ id: '1103', shares: 1000, cost: 60, date: '2026-01-10' }] } };
  const calls = [];
  const fetchRaw = async (id, start) => {
    calls.push([id, start]);
    if (id === '1109') throw new Error('額度用完');
    if (id === '1103') return { dividend: [div('2026-06-01', { CashIncreaseSubscriptionRate: 12.7, CashIncreaseSubscriptionpRrice: 71 })] };
    return { dividend: [div('2026-08-10', { StockEarningsDistribution: 0.5 })] };
  };
  const r = await corporateActions(lots, sync, { today: TODAY, fetchRaw });
  assert.deepEqual(r.items.map((x) => [x.id, x.level]), [['1103', 'warn'], ['1101', 'info']]);
  assert.deepEqual(r.failed, ['1109']);
  assert.deepEqual(calls.sort(), [['1101', '2026-02-01'], ['1103', '2026-01-10'], ['1109', '2026-02-01']]);
});

test('fetchRawEvents：用 data_id 和那年 1 月 1 日查三個資料集，只留需要的欄位', async () => {
  const asked = [];
  const finmind = async (ds, params) => {
    asked.push([ds, params]);
    if (ds === 'TaiwanStockCapitalReductionReferencePrice') throw new Error('沒有權限');
    return ds === 'TaiwanStockDividend' ? [{ ...div('2026-06-01', { CashIncreaseSubscriptionRate: 12.7 }), ParticipateDistributionOfTotalShares: 1 }] : [];
  };
  const cached = async (key, ttl, fn) => { assert.equal(key, 'corp-1103-2026'); return fn(); };
  const raw = await fetchRawEvents('1103', '2026-01-10', { finmind, cached });
  assert.deepEqual(asked.map((a) => a[1]), Array(3).fill({ data_id: '1103', start_date: '2026-01-01' }));
  assert.equal(raw.partial, true);
  assert.deepEqual(raw.reduction, []);
  assert.ok(!('ParticipateDistributionOfTotalShares' in raw.dividend[0]));
  await assert.rejects(fetchRawEvents('1103', '2026-01-10', { finmind: async () => { throw new Error('x'); }, cached }));
});
