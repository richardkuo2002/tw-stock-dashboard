// public/checkup.js：持股體檢（假資料，不打網路）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeCheckup, checkupHtml, headline, portfolioBeta, marketWeights, fracText,
  INDUSTRY_LIMIT, STOCK_LIMIT,
} from '../public/checkup.js';

const H = (id, name, industry, marketValue, etf = false) => ({ id, name, industry, marketValue, etf, weight: 0 });

// 大盤：近 20 日平均成交值，半導體 30%、金融 20%、航運 10%、其他電子 40%
const STOCK_FIELDS = ['id', 'name', 'mkt', 'ind', 'close', 'pct', 'val', 'avgVal20'];
const mkStocks = () => [
  ['9001', 'A', 0, '半導體業', 1, 0, 1, 30],
  ['9002', 'B', 0, '金融保險業', 1, 0, 1, 20],
  ['9003', 'C', 0, '航運業', 1, 0, 1, 10],
  ['9004', 'D', 0, '電子零組件業', 1, 0, 1, 40],
];

// 60 天：大盤日報酬交替 +1%／−1% 之類，持股 2330 是大盤的 1.5 倍、2881 是 0.5 倍
function mkHistory({ days = 60, ready = true } = {}) {
  const dates = Array.from({ length: days + 1 }, (_, i) => `2026-0${1 + Math.floor(i / 28)}-${String(1 + (i % 28)).padStart(2, '0')}`);
  const close = [10000];
  const mret = [];
  for (let i = 1; i <= days; i++) {
    const r = ((i * 37) % 7 - 3) / 100; // −3%～+3%，有變化
    mret.push(r);
    close.push(close[i - 1] * (1 + r));
  }
  const series = {
    2330: mret.map((r) => Math.round(r * 1.5 * 10000)),
    2881: mret.map((r) => Math.round(r * 0.5 * 10000)),
  };
  return {
    status: { ready },
    dates, benchmark: { name: '加權', close },
    stockFields: STOCK_FIELDS, stocks: mkStocks(),
    returns: { dates: dates.slice(1), unit: '0.01%', series },
    industries: [
      { name: '半導體業', quadrant: 'weakening', rsRatio: 101, rsMomentum: 99 },
      { name: '金融保險業', quadrant: 'leading', rsRatio: 101, rsMomentum: 101 },
      { name: '航運業', rsRatio: 98, rsMomentum: 99 }, // 沒有 quadrant 欄位：用 RS 算
    ],
  };
}

const PF = {
  holdings: [
    H('2330', '台積電', '半導體業', 600_000),
    H('2881', '富邦金', '金融保險業', 200_000),
    H('0050', '元大台灣50', '其他', 200_000, true),
  ],
};

test('fracText：比例轉「幾成」', () => {
  assert.equal(fracText(0.62), '六成');
  assert.equal(fracText(0.4), '四成');
  assert.equal(fracText(0.97), '幾乎全部');
  assert.equal(fracText(1), '全部');
  assert.equal(fracText(0.03), '不到一成');
});

test('marketWeights：優先用歷史資料的 avgVal20，沒有就用快照的產業成交值', () => {
  const m = marketWeights(mkHistory(), null);
  assert.equal(m.basis, '近 20 日平均成交值');
  assert.equal(m.weights.get('半導體業'), 0.3);
  const s = marketWeights(null, { industries: [{ name: '半導體業', value: 3 }, { name: '航運業', value: 1 }] });
  assert.equal(s.basis, '今天成交值');
  assert.equal(s.weights.get('航運業'), 0.25);
  assert.equal(marketWeights(null, null), null);
});

test('產業配置：超配、低配、單一產業與單一個股超過門檻', () => {
  const c = computeCheckup(PF, mkHistory(), null);
  const p = c.industry;
  // 個股部位 80 萬：半導體 75%（大盤 30%）→ 超配；金融 25%（大盤 20%）→ 不算
  const semi = p.rows.find((r) => r.name === '半導體業');
  assert.equal(semi.weight, 0.6);
  assert.equal(semi.stockWeight, 0.75);
  assert.equal(semi.tilt, 'over');
  assert.deepEqual(p.over.map((r) => r.name), ['半導體業']);
  // 大盤佔 40% 的電子零組件、10% 的航運手上沒有：電子零組件低配（≥ 8%）、航運也是
  assert.deepEqual(p.under.map((r) => r.name).sort(), ['航運業', '電子零組件業'].sort());
  // 半導體 60% > 40%、台積電 60% > 25%；ETF 0050 20% 不算個股集中
  assert.ok(0.6 > INDUSTRY_LIMIT && 0.6 > STOCK_LIMIT);
  assert.equal(p.alerts.length, 2);
  assert.match(p.alerts[0], /半導體業.*60%.*超過四成/);
  assert.match(p.alerts[1], /台積電（2330）.*60%/);
  assert.ok(!p.alerts.some((a) => a.includes('0050')));
  assert.equal(p.etfShare, 0.2);
  assert.match(p.text, /比大盤多押：半導體業（手上 75%／大盤 30%）/);
  // 不給買賣建議
  for (const s of [p.text, ...p.alerts]) assert.doesNotMatch(s, /應該|建議|賣掉|買進|減碼|加碼/);
});

test('產業配置：分散又接近大盤時不提醒', () => {
  const d = { holdings: [H('9001', 'A', '半導體業', 30), H('9002', 'B', '金融保險業', 20), H('9003', 'C', '航運業', 10), H('9004', 'D', '電子零組件業', 40)] };
  const c = computeCheckup(d, mkHistory(), null);
  assert.equal(c.industry.over.length, 0);
  assert.equal(c.industry.under.length, 0);
  assert.equal(c.industry.alerts.length, 2); // 產業都在四成以下，但 A 30%、D 40% 單檔超過 25%
  assert.ok(c.industry.alerts.every((a) => /一檔就佔/.test(a)));
  assert.match(c.industry.text, /和大盤差不多/);
});

test('象限配置：用所屬產業的象限，ETF 不算；過半時一句話總結', () => {
  const c = computeCheckup(PF, mkHistory(), null);
  const q = c.quadrant;
  assert.equal(q.covered, 800_000);
  assert.equal(q.cover, 0.8);
  assert.equal(q.shares.weakening, 0.75);
  assert.equal(q.shares.leading, 0.25);
  assert.equal(q.top, 'weakening');
  assert.equal(q.text, '八成資金在「轉弱」象限的產業，整體還比大盤強，但動能正在降溫');
  assert.deepEqual(q.members.weakening, ['半導體業']);
});

test('象限配置：分散時不說整體、沒有輪動資料時略過', () => {
  const d = { holdings: [H('1', 'a', '半導體業', 40), H('2', 'b', '金融保險業', 35), H('3', 'c', '航運業', 25)] };
  const q = computeCheckup(d, mkHistory(), null).quadrant;
  assert.equal(q.shares.lagging, 0.25); // 航運業用 RS 算出落後
  assert.match(q.text, /分散在幾個象限，最多的是「轉弱」（40%）/);
  assert.equal(computeCheckup(d, null, null).quadrant, null);
  const onlyEtf = computeCheckup({ holdings: [H('0050', 'x', '其他', 100, true)] }, mkHistory(), null).quadrant;
  assert.equal(onlyEtf.shares, null);
});

test('beta：依市值加權的持股日報酬對大盤迴歸', () => {
  const priced = PF.holdings;
  const b = portfolioBeta(priced, 1_000_000, mkHistory());
  // 2330（1.5 倍）佔 75%、2881（0.5 倍）佔 25% → 1.25
  assert.ok(Math.abs(b.beta - 1.25) < 0.01, `beta ${b.beta}`);
  assert.equal(b.n, 60);
  assert.equal(b.cover, 0.8);
  const c = computeCheckup(PF, mkHistory(), null);
  const beta = c.style.find((x) => x.key === 'beta');
  assert.equal(beta.tone, '偏積極');
  assert.match(beta.text, /大盤每漲跌 1%，這些持股平均約漲跌 1\.2[45]%/);
  assert.match(beta.note, /佔持股市值 80%/);
});

test('beta：資料不夠就略過，不硬算', () => {
  // 有日報酬的只佔 30%
  const d = [H('2881', 'x', '金融保險業', 30), H('0050', 'e', '其他', 70, true)];
  assert.equal(portfolioBeta(d, 100, mkHistory()).beta, null);
  assert.match(portfolioBeta(d, 100, mkHistory()).why, /只佔持股市值 30%/);
  // 天數不夠
  const short = portfolioBeta(PF.holdings, 1_000_000, mkHistory({ days: 20 }));
  assert.equal(short.beta, null);
  assert.match(short.why, /只有 20 天/);
  // 沒有歷史資料
  assert.equal(portfolioBeta(PF.holdings, 1_000_000, null).beta, null);
  const c = computeCheckup(PF, null, null);
  assert.equal(c.style.find((x) => x.key === 'beta').value, null);
});

test('ETF／個股、電子／非電子比例', () => {
  const c = computeCheckup(PF, mkHistory(), null);
  const etf = c.style.find((x) => x.key === 'etf');
  assert.equal(etf.share, 0.2);
  assert.equal(etf.tone, '兩者都有');
  const el = c.style.find((x) => x.key === 'elec');
  assert.equal(el.share, 0.75); // 個股部位裡半導體 60 萬／80 萬
  // 大盤電子 = 半導體 30% + 電子零組件 40% = 70%
  assert.match(el.text, /電子股佔 75%（大盤近 20 日平均成交值裡電子約佔 70%），ETF 不算在內/);
  assert.equal(el.tone, '和大盤接近');
  // 全部 ETF：沒有電子比例這項，產業配置也不比較
  const e = computeCheckup({ holdings: [H('0050', 'x', '其他', 100, true)] }, mkHistory(), null);
  assert.ok(!e.style.some((x) => x.key === 'elec'));
  assert.match(e.industry.text, /都是 ETF/);
});

test('沒有市值的持股不算；全部沒有市值回傳 null', () => {
  assert.equal(computeCheckup({ holdings: [{ id: '1', marketValue: null }] }, null, null), null);
  assert.equal(computeCheckup(null, null, null), null);
  const c = computeCheckup({ holdings: [...PF.holdings, { id: '9999', marketValue: null, industry: '航運業' }] }, mkHistory(), null);
  assert.equal(c.total, 1_000_000);
});

test('畫面字串：可收合、記得開關、跳脫 HTML、標註不是買賣建議', () => {
  const c = computeCheckup({ holdings: [...PF.holdings, H('8888', '<x>', '<b>怪</b>', 1)] }, mkHistory({ ready: false }), null);
  const closed = checkupHtml(c);
  assert.match(closed, /^<details class="ck">/);
  assert.match(checkupHtml(c, { open: true }), /^<details class="ck" open>/);
  assert.match(closed, /持股體檢/);
  assert.match(closed, /不是買賣建議/);
  assert.match(closed, /還在準備中/);
  assert.ok(!closed.includes('<b>怪</b>'));
  assert.ok(closed.includes('&lt;b&gt;怪&lt;/b&gt;'));
  const hl = headline(c);
  assert.match(hl, /最大產業 半導體業 60%/);
  assert.match(hl, /Beta 1\.2/);
  assert.match(hl, /2 項集中度提醒/);
  assert.equal(checkupHtml(null), '');
});
