// 持股合併：成本推算（起始成本＋成交帳本）、成本待確認、和手動持股合併、沒有來源時行為不變
// 全部用假持股；不會讀使用者真正的 portfolio.json。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brokerLots, computePortfolio, loadAllHoldings, PortfolioError, FEES } from '../lib/portfolio.mjs';

const FIXTURE = new URL('./fixtures/state.ok.json', import.meta.url);
const NOW = Date.parse('2026-12-02T10:00:00+08:00');

// 假快照：[id, name, industry, pct, value, close]
const SNAP = {
  dates: { twse: '2026-12-02' },
  stocks: [['2330', '範例電子', '半導體業', 1, 0, 1000], ['2317', '範例代工', '其他電子業', 0, 0, 200], ['0050', '範例ETF', 'ETF', 0.5, 0, 75]],
};

test('brokerLots：起始成本＋買進＋賣出（移動平均），股數對得起來才採用', () => {
  const cost = [{ id: '2330', shares: 1000, cost: 900, date: '2026-11-01' }];
  const fills = {
    '2026-10-30': [{ id: '2330', side: 'buy', qty: 999, price: 1, amount: 999, fee: 1 }], // 基準日之前，不算
    '2026-11-10': [{ id: '2330', side: 'buy', qty: 1000, price: 1000, amount: 1_000_000, fee: 1000 }],
    '2026-11-20': [{ id: '2330', side: 'sell', qty: 500, price: 1100, amount: 550_000, fee: 700, tax: 1650 }],
  };
  const r = brokerLots('mybroker', [{ id: '2330', shares: 1500 }], cost, fills, { today: '2026-12-02' });
  assert.deepEqual(r.unknown, []);
  assert.equal(r.lots.length, 1);
  const l = r.lots[0];
  assert.equal(l.shares, 1500);
  // 買進後：2000 股，金額 900000 + 1000000；賣 500 股後剩 3/4
  assert.ok(Math.abs(l.cost * l.shares - 1_900_000 * 0.75) < 1e-6);
  assert.ok(Math.abs(l.fee - (900_000 * FEES.fee + 1000) * 0.75) < 1e-6, '起始成本用估算手續費、帳本用實際手續費');
  assert.equal(l.source, 'mybroker');
});

test('brokerLots：股數對不起來、沒填成本 → 成本待確認；成本基準有但庫存沒有 → 已賣光', () => {
  const cost = [{ id: '2330', shares: 1000, cost: 900, date: '2026-11-01' }, { id: '2603', shares: 1000, cost: 50, date: '2026-11-01' }];
  const r = brokerLots('mybroker', [{ id: '2330', shares: 1200 }, { id: '2317', shares: 2000 }], cost, {}, { today: '2026-12-02' });
  assert.deepEqual(r.unknown.sort(), ['2317', '2330']);
  assert.ok(r.lots.every((l) => l.cost === null));
  assert.deepEqual(r.soldOut, ['2603']);
});

test('brokerLots：沒有成本基準但全部是同步後才買的 → 用成交帳本算出成本；今天買的拆成獨立一筆', () => {
  const fills = {
    '2026-12-01': [{ id: '0050', side: 'buy', qty: 1000, price: 70, amount: 70_000, fee: 99 }],
    '2026-12-02': [{ id: '0050', side: 'buy', qty: 500, price: 72.35, amount: 36_175, fee: 51 }],
  };
  const r = brokerLots('mybroker', [{ id: '0050', shares: 1500 }], [], fills, { today: '2026-12-02' });
  assert.deepEqual(r.unknown, []);
  const today = r.lots.find((l) => l.date === '2026-12-02');
  const rest = r.lots.find((l) => l.date === null);
  assert.equal(today.shares, 500);
  assert.equal(today.cost, 72.35);
  assert.equal(today.fee, 51);
  assert.equal(rest.shares, 1000);
  assert.equal(rest.cost, 70);
  assert.equal(rest.fee, 99);
});

test('brokerLots：今天才第一次買進整筆持股也能拆成「今日成交」', () => {
  const fills = { '2026-12-02': [{ id: '2317', side: 'buy', qty: 1000, price: 200, amount: 200_000, fee: 285 }] };
  const r = brokerLots('mybroker', [{ id: '2317', shares: 1000 }], [], fills, { today: '2026-12-02' });
  assert.equal(r.lots.length, 1);
  assert.equal(r.lots[0].date, '2026-12-02');
});

test('computePortfolio：實際手續費取代估算；成本待確認只算市值、不算進總成本與損益', () => {
  const lots = [
    { id: '2330', shares: 1000, cost: 900, fee: 100, date: null, source: 'mybroker' },
    { id: '2317', shares: 2000, cost: null, date: null, source: 'mybroker' },
    { id: '2317', shares: 1000, cost: 180, date: null, source: 'manual' },
  ];
  const p = computePortfolio(lots, SNAP);
  const a = p.holdings.find((h) => h.id === '2330');
  const b = p.holdings.find((h) => h.id === '2317');
  assert.equal(a.costBasis, 900_100);
  assert.equal(a.costStatus, 'ok');
  assert.deepEqual(a.sources, ['mybroker']);
  assert.equal(b.costStatus, 'unknown');
  assert.equal(b.pnl, null);
  assert.equal(b.avgCost, null);
  assert.equal(b.marketValue, 600_000, '市值照算');
  assert.deepEqual(b.sources.sort(), ['manual', 'mybroker']);
  assert.equal(p.totals.marketValue, 1_600_000);
  assert.equal(p.totals.costBasis, 900_100);
  assert.deepEqual(p.totals.unknownCost, ['2317']);
});

test('computePortfolio：只有手動持股時，數字和以前一樣（手續費用公定費率估算）', () => {
  const p = computePortfolio([{ id: '2330', shares: 1000, cost: 900, date: '2026-01-01', note: '' }], SNAP);
  const h = p.holdings[0];
  assert.equal(h.costBasis, Math.round(900_000 * (1 + FEES.fee)));
  assert.equal(h.costStatus, 'ok');
  assert.deepEqual(h.sources, ['manual']);
});

// ---------- loadAllHoldings（用暫存資料夾，不碰真正的 portfolio.json） ----------

async function setup({ manual, config, state, cost } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'pf-test-'));
  const f = (n) => join(dir, n);
  if (manual) await writeFile(f('portfolio.json'), JSON.stringify(manual));
  if (state) await writeFile(f('state.json'), typeof state === 'string' ? state : JSON.stringify(state));
  if (cost) await writeFile(f('portfolio.mybroker-cost.json'), typeof cost === 'string' ? cost : JSON.stringify(cost));
  if (config) await writeFile(f('broker-sources.json'), JSON.stringify(config));
  const opts = { configFile: f('broker-sources.json'), dir, manualFile: f('portfolio.json'), now: () => NOW, waitMs: 3000 };
  return { dir, f, opts, done: () => rm(dir, { recursive: true, force: true }) };
}
const fileConfig = (dir, extra = {}) => ({ sources: [{ id: 'mybroker', label: '主要券商', fetch: { type: 'file', path: join(dir, 'state.json') }, ...extra }] });

test('沒有 broker-sources.json：只回傳 lots，手動檔不存在時照樣丟 missing（行為和以前一樣）', async () => {
  const t = await setup({ manual: [{ id: '2330', shares: 1000, cost: 900 }] });
  try {
    const r = await loadAllHoldings(t.opts);
    assert.deepEqual(Object.keys(r), ['lots']);
    assert.equal(r.lots.length, 1);
    await rm(t.f('portfolio.json'));
    await assert.rejects(loadAllHoldings(t.opts), (e) => e instanceof PortfolioError && e.code === 'missing');
  } finally { await t.done(); }
});

test('所有來源都關閉：行為和沒有設定檔一樣', async () => {
  const t = await setup({ manual: [{ id: '2330', shares: 1000, cost: 900 }] });
  try {
    await writeFile(t.f('broker-sources.json'), JSON.stringify(fileConfig(t.dir, { enabled: false })));
    const r = await loadAllHoldings(t.opts);
    assert.deepEqual(Object.keys(r), ['lots']);
  } finally { await t.done(); }
});

test('手動檔不存在、但有券商資料：正常回傳，不是 missing', async () => {
  const t = await setup({ state: await readFile(FIXTURE, 'utf8') });
  try {
    await writeFile(t.f('broker-sources.json'), JSON.stringify(fileConfig(t.dir)));
    const r = await loadAllHoldings(t.opts);
    assert.equal(r.notices.manualMissing, true);
    assert.equal(r.sync.mybroker.health, 'ok');
    assert.equal(r.sync.mybroker.label, '主要券商');
    assert.deepEqual(r.lots.map((l) => l.id).sort(), ['0050', '2330']);
    assert.ok(r.lots.every((l) => l.source === 'mybroker'));
    assert.equal(r.notices.warnings[0].kind, 'margin', '融資融券只警告');
    // 0050 沒有成本基準，但帳本只有今天 500 股 → 對不起來 → 待確認
    assert.ok(r.lots.find((l) => l.id === '0050').cost === null);
  } finally { await t.done(); }
});

test('和手動持股合併：重複代號提示、成本基準檔格式錯時整個來源成本待確認', async () => {
  const t = await setup({
    manual: [{ id: '2330', shares: 100, cost: 800 }, { id: '2881', shares: 1000, cost: 60 }],
    state: await readFile(FIXTURE, 'utf8'),
    cost: [{ id: '2330', shares: 'x', cost: 900 }],
  });
  try {
    await writeFile(t.f('broker-sources.json'), JSON.stringify(fileConfig(t.dir)));
    const r = await loadAllHoldings(t.opts);
    assert.deepEqual(r.notices.duplicates[0].ids, ['2330']);
    assert.equal(r.notices.costErrors.length, 1);
    assert.match(r.notices.costErrors[0].message, /portfolio\.mybroker-cost\.json/);
    assert.ok(r.lots.filter((l) => l.source === 'mybroker').every((l) => l.cost === null));
    const p = computePortfolio(r.lots, SNAP);
    const h = p.holdings.find((x) => x.id === '2330');
    assert.equal(h.shares, 2100);
    assert.deepEqual(h.sources.sort(), ['manual', 'mybroker']);
  } finally { await t.done(); }
});

test('從沒同步成功過（來源檔不存在）：只有手動持股，狀態是連不到', async () => {
  const t = await setup({ manual: [{ id: '2881', shares: 1000, cost: 60 }] });
  try {
    await writeFile(t.f('broker-sources.json'), JSON.stringify(fileConfig(t.dir)));
    const r = await loadAllHoldings(t.opts);
    assert.equal(r.sync.mybroker.health, 'unreachable');
    assert.equal(r.sync.mybroker.hasData, false);
    assert.deepEqual(r.lots.map((l) => l.id), ['2881']);
  } finally { await t.done(); }
});

test('成本基準＋帳本對得起來時採用推算成本', async () => {
  const state = JSON.parse(await readFile(FIXTURE, 'utf8'));
  const t = await setup({
    state,
    cost: [{ id: '0050', shares: 1000, cost: 70, date: '2026-12-01' }, { id: '2330', shares: 2000, cost: 950, date: '2026-12-01' }],
  });
  try {
    await writeFile(t.f('broker-sources.json'), JSON.stringify(fileConfig(t.dir)));
    const r = await loadAllHoldings(t.opts);
    const p = computePortfolio(r.lots, SNAP);
    assert.deepEqual(p.totals.unknownCost, []);
    const etf = p.holdings.find((h) => h.id === '0050');
    assert.equal(etf.shares, 1500);
    assert.equal(etf.costBasis, Math.round(70_000 * (1 + FEES.fee) + 36_175 + 51));
  } finally { await t.done(); }
});
