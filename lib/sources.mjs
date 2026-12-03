// 資料來源：FinMind（個股、大盤、法人、融資、匯率、產業分類）
// 證交所 / 櫃買中心 OpenAPI（全市場當日行情、上市個股三大法人）
import { cached } from './cache.mjs';

const MIN = 60_000;
const HOUR = 60 * MIN;
const FINMIND = 'https://api.finmindtrade.com/api/v4/data';
const UA = { 'User-Agent': 'tw-stock-dashboard/0.1' };

const num = (s) => {
  if (s == null) return NaN;
  const n = parseFloat(String(s).replace(/,/g, '').replace(/<[^>]*>/g, '').trim());
  return Number.isFinite(n) ? n : NaN;
};
const isoDaysAgo = (d) => new Date(Date.now() - d * 86400_000).toISOString().slice(0, 10);
const rocToIso = (s) => {
  // 1151202 -> 2026-12-02
  const y = Number(s.slice(0, s.length - 4)) + 1911;
  return `${y}-${s.slice(-4, -2)}-${s.slice(-2)}`;
};

async function getJson(url, { retries = 2 } = {}) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
      return await res.json();
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
  throw lastErr;
}

async function finmind(dataset, params = {}) {
  const q = new URLSearchParams({ dataset, ...params });
  if (process.env.FINMIND_TOKEN) q.set('token', process.env.FINMIND_TOKEN);
  const j = await getJson(`${FINMIND}?${q}`);
  if (j.status !== 200) throw new Error(`FinMind ${dataset}: ${j.msg}`);
  return j.data;
}

// ---------- 大盤 ----------
export const indexHistory = (id) =>
  cached(`index_${id}`, 15 * MIN, async () =>
    (await finmind('TaiwanStockPrice', { data_id: id, start_date: isoDaysAgo(200) })).map((r) => ({
      date: r.date, open: r.open, high: r.max, low: r.min, close: r.close,
      change: r.spread, value: r.Trading_money,
    })),
  );

export const usdTwd = () =>
  cached('usdtwd', HOUR, async () =>
    (await finmind('TaiwanExchangeRate', { data_id: 'USD', start_date: isoDaysAgo(60) }))
      .filter((r) => r.spot_buy > 0)
      .map((r) => ({ date: r.date, rate: +((r.spot_buy + r.spot_sell) / 2).toFixed(3) })),
  );

// 三大法人（全市場，金額）：外資 / 投信 / 自營商 每日淨買超
export const marketInstitutional = () =>
  cached('market_inst', 30 * MIN, async () => {
    const rows = await finmind('TaiwanStockTotalInstitutionalInvestors', { start_date: isoDaysAgo(60) });
    const group = { Foreign_Investor: 'foreign', Foreign_Dealer_Self: 'foreign', Investment_Trust: 'trust', Dealer_self: 'dealer', Dealer_Hedging: 'dealer' };
    const byDate = new Map();
    for (const r of rows) {
      const g = group[r.name];
      if (!g) continue;
      const d = byDate.get(r.date) ?? { date: r.date, foreign: 0, trust: 0, dealer: 0 };
      d[g] += r.buy - r.sell;
      byDate.set(r.date, d);
    }
    return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  });

// 融資融券（全市場）
export const marketMargin = () =>
  cached('market_margin', 30 * MIN, async () => {
    const rows = await finmind('TaiwanStockTotalMarginPurchaseShortSale', { start_date: isoDaysAgo(90) });
    const byDate = new Map();
    for (const r of rows) {
      const d = byDate.get(r.date) ?? { date: r.date };
      if (r.name === 'MarginPurchaseMoney') d.marginMoney = r.TodayBalance;
      if (r.name === 'MarginPurchase') d.margin = r.TodayBalance;
      if (r.name === 'ShortSale') d.short = r.TodayBalance;
      byDate.set(r.date, d);
    }
    return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  });

// ---------- 產業分類 ----------
const GENERIC = new Set(['電子工業', '所有證券', '化學生技醫療', '其他', '創新板股票', '創新版股票', 'Index', '大盤']);
const ALIAS = { 數位雲端類: '數位雲端', 其他電子類: '其他電子業', 綠能環保類: '綠能環保', 居家生活類: '居家生活', 運動休閒類: '運動休閒', 觀光事業: '觀光餐旅', 電子商務業: '電子通路業' };
export const industries = () =>
  cached('industries', 24 * HOUR, async () => {
    const rows = await finmind('TaiwanStockInfo');
    const pick = {};
    for (const r of rows) {
      if (!/^[1-9]\d{3}$/.test(r.stock_id)) continue;
      const cat = ALIAS[r.industry_category] ?? r.industry_category;
      const cur = pick[r.stock_id];
      if (!cur || (GENERIC.has(cur) && !GENERIC.has(cat))) pick[r.stock_id] = cat;
    }
    return pick;
  });

// ---------- 全市場當日行情 ----------
// 上市：證交所 MI_INDEX（收盤後約 14:00 就有當日資料，比 OpenAPI 快），往回找最近一個交易日
async function twseDaily() {
  for (let back = 0; back < 10; back++) {
    const d = new Date(Date.now() + 8 * 3600_000 - back * 86400_000); // 以台灣時間算日期
    const ymd = d.toISOString().slice(0, 10).replace(/-/g, '');
    const j = await getJson(`https://www.twse.com.tw/rwd/zh/afterTrading/MI_INDEX?date=${ymd}&type=ALLBUT0999&response=json`).catch(() => null);
    const table = j?.stat === 'OK' && j.tables?.find((t) => t.fields?.[0] === '證券代號' && t.data?.length > 500);
    if (!table) continue;
    const rows = [];
    for (const r of table.data) {
      if (!/^[1-9]\d{3}$/.test(r[0])) continue;
      const close = num(r[8]);
      if (!Number.isFinite(close)) continue;
      const sign = r[9].replace(/<[^>]*>/g, '').trim() === '-' ? -1 : 1;
      const diff = num(r[10]);
      rows.push({ id: r[0], name: r[1].trim(), market: '上市', close, change: Number.isFinite(diff) ? sign * diff : 0, value: num(r[4]), volume: num(r[2]) });
    }
    return { date: `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6)}`, rows };
  }
  throw new Error('找不到最近 10 天的上市行情');
}

export const marketQuotes = () =>
  cached('market_quotes', 10 * MIN, async () => {
    const [twse, tpex] = await Promise.all([
      twseDaily(),
      getJson('https://www.tpex.org.tw/openapi/v1/tpex_mainboard_daily_close_quotes').catch(() => []),
    ]);
    const out = [...twse.rows];
    const twseDate = twse.date;
    let tpexDate = null;
    for (const r of tpex) {
      if (!/^[1-9]\d{3}$/.test(r.SecuritiesCompanyCode)) continue;
      const close = num(r.Close);
      const change = num(r.Change);
      if (!Number.isFinite(close)) continue;
      tpexDate ??= rocToIso(r.Date);
      out.push({ id: r.SecuritiesCompanyCode, name: r.CompanyName.trim(), market: '上櫃', close, change: Number.isFinite(change) ? change : 0, value: num(r.TransactionAmount), volume: num(r.TradingShares) });
    }
    for (const s of out) {
      const prev = s.close - s.change;
      s.pct = prev > 0 ? +((s.change / prev) * 100).toFixed(2) : 0;
    }
    return { twseDate, tpexDate, stocks: out };
  });

// 上市個股三大法人（證交所 T86，單位：股）
export const twseInstitutional = (isoDate) =>
  cached(`t86_${isoDate}`, 6 * HOUR, async () => {
    const j = await getJson(`https://www.twse.com.tw/rwd/zh/fund/T86?date=${isoDate.replace(/-/g, '')}&selectType=ALLBUT0999&response=json`);
    if (j.stat !== 'OK') throw new Error(`T86 ${isoDate}: ${j.stat}`);
    const map = {};
    for (const r of j.data) {
      const id = r[0].trim();
      if (!/^[1-9]\d{3}$/.test(id)) continue;
      map[id] = { foreign: num(r[4]) + num(r[7]), trust: num(r[10]), dealer: num(r[11]), total: num(r[r.length - 1]) };
    }
    return map;
  });

// ---------- 個股 ----------
export const stockHistory = (id) =>
  cached(`stock_${id}`, 30 * MIN, async () => {
    const [px, inst] = await Promise.all([
      finmind('TaiwanStockPrice', { data_id: id, start_date: isoDaysAgo(200) }),
      finmind('TaiwanStockInstitutionalInvestorsBuySell', { data_id: id, start_date: isoDaysAgo(45) }),
    ]);
    const candles = px.filter((r) => r.close > 0).map((r) => ({
      date: r.date, open: r.open, high: r.max, low: r.min, close: r.close, volume: r.Trading_Volume, change: r.spread,
    }));
    const byDate = new Map();
    for (const r of inst) {
      const g = r.name.startsWith('Foreign') ? 'foreign' : r.name === 'Investment_Trust' ? 'trust' : r.name.startsWith('Dealer') ? 'dealer' : null;
      if (!g) continue;
      const d = byDate.get(r.date) ?? { date: r.date, foreign: 0, trust: 0, dealer: 0 };
      d[g] += r.buy - r.sell;
      byDate.set(r.date, d);
    }
    return { id, candles, inst: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)) };
  });
