// public/whatif.js：假設試算（假資料，不打網路）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simulateTrades, compareCheckups, whatifResult, whatifHtml, whatifHead, quoteOf, taxRateOf, DEFAULT_FEES } from '../public/whatif.js';
import { computeCheckup } from '../public/checkup.js';

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≠ ${b}`);
const FEES = { fee: 0.001425, tax: 0.003, etfTax: 0.001 };

// 持股：9001 半導體 1000 股（現價 600、成本 500,712.5）、9002 金融 2000 股（現價 100、成本待確認）、0050 ETF 1000 股（現價 200）
const D = {
  fees: FEES,
  holdings: [
    { id: '9001', name: '甲電', industry: '半導體業', etf: false, shares: 1000, close: 600, marketValue: 600_000, costBasis: 500_712.5 },
    { id: '9002', name: '乙金', industry: '金融保險業', etf: false, shares: 2000, close: 100, marketValue: 200_000, costBasis: null },
    { id: '0050', name: '元大台灣50', industry: 'ETF', etf: true, shares: 1000, close: 200, marketValue: 200_000, costBasis: 150_000 },
  ],
};
// 快照：[id, name, industry, pct, value, close]
const SNAP = { stocks: [['9003', '丙航', '航運業', 1.2, 1e9, 50], ['9001', '甲電', '半導體業', 0, 1e9, 600], ['00878', '國泰永續高股息', 'ETF', 0, 1e9, 20]] };

function mkHistory(days = 60) {
  const dates = Array.from({ length: days + 1 }, (_, i) => `2026-${String(1 + Math.floor(i / 28)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`);
  const close = [10000], mret = [];
  for (let i = 1; i <= days; i++) { const r = ((i * 37) % 7 - 3) / 100; mret.push(r); close.push(close[i - 1] * (1 + r)); }
  const ser = (k) => mret.map((r) => Math.round(r * k * 10000));
  return {
    status: { ready: true }, dates, benchmark: { close },
    stockFields: ['id', 'name', 'mkt', 'ind', 'close', 'pct', 'val', 'avgVal20'],
    stocks: [['9001', 'A', 0, '半導體業', 1, 0, 1, 50], ['9002', 'B', 0, '金融保險業', 1, 0, 1, 30], ['9003', 'C', 0, '航運業', 1, 0, 1, 20]],
    returns: { dates: dates.slice(1), series: { 9001: ser(1.5), 9002: ser(0.5), 9003: ser(1) } },
    industries: [
      { name: '半導體業', quadrant: 'weakening' },
      { name: '金融保險業', quadrant: 'leading' },
      { name: '航運業', quadrant: 'improving' },
    ],
  };
}

test('taxRateOf：股票 0.3%、00 開頭 ETF 0.1%', () => {
  assert.equal(taxRateOf('2330'), 0.003);
  assert.equal(taxRateOf('0050'), 0.001);
  assert.equal(taxRateOf('00878', DEFAULT_FEES), 0.001);
});

test('quoteOf：持股優先，再查快照；都沒有回 null', () => {
  assert.equal(quoteOf('9001', D, SNAP).close, 600);
  assert.deepEqual(quoteOf('9003', D, SNAP), { id: '9003', name: '丙航', industry: '航運業', close: 50, etf: false });
  assert.equal(quoteOf('00878', D, SNAP).etf, true);
  assert.equal(quoteOf('9999', D, SNAP), null);
});

test('賣出：已實現損益、手續費、證交稅都照比例算；價格空白用現價', () => {
  const r = simulateTrades(D, [{ side: 'sell', id: '9001', shares: 400, price: '' }], { snap: SNAP });
  assert.equal(r.errors.length, 0);
  const x = r.rows[0];
  assert.equal(x.price, 600);
  assert.equal(x.amount, 240_000);
  near(x.fee, 342);
  near(x.tax, 720);
  near(x.cash, 240_000 - 342 - 720);
  near(x.cost, 500_712.5 * 0.4);
  near(x.realized, 238_938 - 200_285);
  // 剩下 600 股，市值與成本跟著減少
  const h = r.holdings.find((y) => y.id === '9001');
  assert.equal(h.shares, 600);
  assert.equal(h.marketValue, 360_000);
  near(h.costBasis, 500_712.5 * 0.6);
  near(r.totals.realized, x.realized);
  near(r.totals.cash, x.cash);
});

test('賣 ETF 用 0.1% 證交稅；自己填的價格優先；全部賣掉就從持股移除', () => {
  const r = simulateTrades(D, [{ side: 'sell', id: '0050', shares: '1000', price: '210' }]);
  const x = r.rows[0];
  assert.equal(x.amount, 210_000);
  near(x.tax, 210);
  near(x.realized, 210_000 - 210_000 * 0.001425 - 210 - 150_000);
  assert.ok(!r.holdings.some((h) => h.id === '0050'));
});

test('買進：手續費、現金支出；新股票從快照帶入產業，舊持股加碼', () => {
  const r = simulateTrades(D, [
    { side: 'buy', id: '9003', shares: 2000, price: '' },
    { side: 'buy', id: '9001', shares: 100, price: 590 },
  ], { snap: SNAP });
  assert.equal(r.errors.length, 0);
  const [a, b] = r.rows;
  near(a.fee, 100_000 * 0.001425);
  assert.equal(a.tax, 0);
  near(a.cash, -(100_000 + 142.5));
  near(b.cash, -(59_000 + 59_000 * 0.001425));
  const n = r.holdings.find((h) => h.id === '9003');
  assert.equal(n.industry, '航運業');
  assert.equal(n.marketValue, 100_000);
  assert.equal(r.holdings.find((h) => h.id === '9001').marketValue, 1100 * 600); // 市值一律用現價
  assert.equal(r.totals.realized, null); // 沒有賣出就沒有已實現損益
  near(r.totals.cash, a.cash + b.cash);
  near(r.totals.buyCost, -(a.cash + b.cash));
});

test('換股：賣 A 買 B 的現金差額＝賣出淨得−買進支出', () => {
  const r = simulateTrades(D, [
    { side: 'sell', id: '9001', shares: 500, price: '' },
    { side: 'buy', id: '00878', shares: 10_000, price: '' },
  ], { snap: SNAP });
  near(r.totals.sellNet, 300_000 * (1 - 0.001425 - 0.003));
  near(r.totals.buyCost, 200_000 * 1.001425);
  near(r.totals.cash, r.totals.sellNet - r.totals.buyCost);
  near(r.totals.fee, 300_000 * 0.001425 + 200_000 * 0.001425);
  near(r.totals.tax, 900);
});

test('成本待確認的持股：賣出照算現金，但已實現損益標成 null', () => {
  const r = simulateTrades(D, [{ side: 'sell', id: '9002', shares: 1000, price: '' }]);
  assert.equal(r.rows[0].realized, null);
  assert.equal(r.totals.realized, null);
  assert.deepEqual(r.totals.unknownCost, ['9002']);
  near(r.totals.cash, 100_000 * (1 - 0.001425 - 0.003));
});

test('輸入錯誤：賣超過持有、賣沒有的股票、股數不是正整數、找不到價格；空白列略過', () => {
  const r = simulateTrades(D, [
    { side: 'sell', id: '9001', shares: 1001, price: '' },
    { side: 'sell', id: '9003', shares: 10, price: '' },
    { side: 'buy', id: '9003', shares: 1.5, price: '' },
    { side: 'buy', id: '9999', shares: 10, price: '' },
    { side: 'buy', id: '', shares: '', price: '' },
    { side: 'buy', id: '9999', shares: 10, price: '12.5' }, // 找不到代號但自己填了價格：照算
  ], { snap: SNAP });
  assert.equal(r.errors.length, 4);
  assert.match(r.errors[0].text, /只有 1000 股/);
  assert.match(r.errors[1].text, /手上沒有 9003/);
  assert.match(r.errors[2].text, /正整數/);
  assert.match(r.errors[3].text, /找不到這個代號/);
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].id, '9999');
  // 同一檔分兩列賣，加起來超過持有也會擋
  const r2 = simulateTrades(D, [{ side: 'sell', id: '9001', shares: 600 }, { side: 'sell', id: '9001', shares: 600 }]);
  assert.equal(r2.rows.length, 1);
  assert.match(r2.errors[0].text, /只有 400 股/);
});

test('不改到原本的持股物件', () => {
  const snap = JSON.stringify(D);
  simulateTrades(D, [{ side: 'sell', id: '9001', shares: 1000 }, { side: 'buy', id: '9001', shares: 10 }]);
  assert.equal(JSON.stringify(D), snap);
});

test('配置對照：直接用 computeCheckup 算試算前後的產業、象限、Beta、ETF 比例', () => {
  const hist = mkHistory();
  // 賣掉一半半導體（30 萬），買 30 萬航運
  const r = whatifResult(D, [
    { side: 'sell', id: '9001', shares: 500, price: '' },
    { side: 'buy', id: '9003', shares: 6000, price: '' },
  ], hist, SNAP);
  assert.deepEqual(r.before, computeCheckup(D, hist, SNAP));
  const c = r.cmp;
  assert.equal(c.total.before, 1_000_000);
  assert.equal(c.total.after, 1_000_000);
  assert.deepEqual(c.count, { before: 3, after: 4 });
  near(c.etf.before, 0.2);
  near(c.etf.after, 0.2);
  const semi = c.industries.find((x) => x.name === '半導體業');
  near(semi.before, 0.6); near(semi.after, 0.3); near(semi.diff, -0.3);
  const ship = c.industries.find((x) => x.name === '航運業');
  near(ship.before, 0); near(ship.after, 0.3);
  // 象限：前＝半導體 75%（轉弱）、金融 25%（領先）；後＝半導體、航運各 37.5%，金融 25%
  near(c.quadrant.weakening.before, 0.75); near(c.quadrant.weakening.after, 0.375);
  near(c.quadrant.improving.after, 0.375);
  // Beta：前 (1.5×0.75 + 0.5×0.25) = 1.25；後 (1.5×.375 + 1×.375 + .5×.25) = 1.0625
  near(c.beta.before, 1.25, 0.01);
  near(c.beta.after, 1.06, 0.011);
  // 集中度提醒：前＝半導體 60% 超過四成、甲電一檔 60%；後＝產業都在四成以下，但甲電、丙航各一檔 30% 超過 25%
  assert.ok(c.alerts.before.some((a) => /「半導體業」/.test(a)));
  assert.ok(!c.alerts.after.some((a) => /「半導體業」/.test(a)));
  assert.ok(c.alerts.after.some((a) => /丙航（9003）/.test(a)));
  // 百分比改變但對象相同（甲電 60% → 30%）不算新增；半導體業解除、丙航新增
  assert.deepEqual(c.alerts.cleared, ['「半導體業」']);
  assert.equal(c.alerts.added.length, 1);
  assert.match(c.alerts.added[0], /丙航（9003） 一檔就佔 30%/);
  const html = whatifHtml(D, [], r, { snap: SNAP });
  assert.match(html, /試算後新增：丙航（9003） 一檔就佔 30%/);
  assert.match(html, /試算後解除：「半導體業」 的集中度提醒/);
});

test('compareCheckups：沒有歷史資料時象限是 null、Beta 是 null', () => {
  const before = computeCheckup(D, null, null);
  const c = compareCheckups(before, before);
  assert.equal(c.quadrant, null);
  assert.equal(c.beta.before, null);
  assert.ok(c.industries.every((x) => x.diff === 0));
});

test('畫面字串：摘要、表格、錯誤訊息；不給買賣建議', () => {
  const trades = [
    { side: 'sell', id: '9001', shares: 400, price: '' },
    { side: 'buy', id: '9003', shares: 2000, price: '' },
    { side: 'buy', id: '9001', shares: 0, price: '' },
  ];
  const r = whatifResult(D, trades, mkHistory(), SNAP);
  const html = whatifHtml(D, trades, r, { open: true, snap: SNAP });
  assert.match(html, /<details class="wi" open>/);
  assert.match(html, /假設試算/);
  assert.match(html, /現金差額/);
  assert.match(html, /已實現損益/);
  assert.match(html, /第 3 列（9001）：股數要是正整數/);
  assert.match(html, /產業配置/);
  assert.match(html, /象限配置/);
  assert.match(html, /不會寫回 portfolio\.json/);
  assert.match(html, /<option value="9003">丙航<\/option>/); // 買進代號的提示清單
  assert.match(whatifHead(r), /2 筆 · 現金差額/);
  assert.doesNotMatch(html.replace(/不是買賣建議/g, ''), /應該|建議|減碼|加碼/);
  // 沒有持股就不畫
  assert.equal(whatifHtml({ holdings: [] }, [], r), '');
  // 還沒填：提示怎麼用
  const empty = whatifResult(D, [{ side: 'sell', id: '', shares: '', price: '' }], null, null);
  assert.equal(empty.rows.length, 0);
  assert.match(whatifHtml(D, [], empty), /填好代號和股數就會即時試算/);
});
