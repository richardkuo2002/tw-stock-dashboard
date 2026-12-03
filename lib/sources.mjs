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

async function getJson(url, { retries = 2, headers = {} } = {}) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(url, { headers: { ...UA, ...headers }, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) {
        const err = new Error(`HTTP ${res.status} ${url}`);
        err.status = res.status;
        throw err;
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      // 4xx（額度用完、沒有權限）重試也沒用，直接放棄
      if (err.status >= 400 && err.status < 500 && err.status !== 429) break;
      await new Promise((r) => setTimeout(r, 800 * (i + 1)));
    }
  }
  throw lastErr;
}

// FinMind 額度用完（402/403）後先暫停一段時間，期間直接用快取，不再一直打 API
const FINMIND_COOLDOWN = 10 * MIN;
let finmindPausedUntil = 0;

// 也給 lib/corporate-actions.mjs 用（除權息、減資資料），共用額度暫停與 token 設定
export async function finmind(dataset, params = {}) {
  if (Date.now() < finmindPausedUntil) {
    const t = new Date(finmindPausedUntil).toLocaleTimeString('zh-TW', { hour12: false, timeZone: 'Asia/Taipei' });
    throw new Error(`FinMind 額度用完，暫停到 ${t}（${dataset}）`);
  }
  const q = new URLSearchParams({ dataset, ...params });
  // token 放在 header，不放網址：錯誤訊息和 log 裡才不會出現 token
  const headers = process.env.FINMIND_TOKEN ? { Authorization: `Bearer ${process.env.FINMIND_TOKEN}` } : {};
  let j;
  try {
    j = await getJson(`${FINMIND}?${q}`, { headers });
  } catch (err) {
    if (err.status === 402 || err.status === 403) {
      finmindPausedUntil = Date.now() + FINMIND_COOLDOWN;
      throw new Error(`FinMind 額度用完（HTTP ${err.status}），${FINMIND_COOLDOWN / MIN} 分鐘內改用快取（${dataset}）`);
    }
    throw err;
  }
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

// ---------- 國際市場 ----------
// FinMind USStockPrice：美股指數、ETF、ADR（日期是美國當地交易日）
const US_SYMBOLS = ['^SOX', '^IXIC', '^GSPC', '^DJI', 'TSM', '^VIX'];
export const usDaily = (id) =>
  cached(`us_${id}`, 30 * MIN, async () =>
    (await finmind('USStockPrice', { data_id: id, start_date: isoDaysAgo(130) }))
      .filter((r) => r.Close > 0)
      .map((r) => ({ date: r.date, close: r.Close })),
  );
export const usDailyAll = () => Promise.all(US_SYMBOLS.map((id) => usDaily(id).catch((e) => { console.warn('[intl]', id, e.message); return null; })))
  .then((arr) => Object.fromEntries(US_SYMBOLS.map((id, i) => [id, arr[i]])));

// FinMind GovernmentBondsYield：美國 10 年期公債殖利率（%）
export const us10y = () =>
  cached('us10y', HOUR, async () =>
    (await finmind('GovernmentBondsYield', { data_id: 'United States 10-Year', start_date: isoDaysAgo(130) }))
      .filter((r) => r.value > 0)
      .map((r) => ({ date: r.date, close: r.value })),
  );

// FinMind TaiwanFuturesDaily：台指期近月（每天取成交量最大的單一月份合約）
// trading_session: position＝日盤（08:45–13:45），after_market＝夜盤；
// FinMind 把夜盤標在「結束那天」：日期 D 的夜盤是 D 前一個交易日 15:00 到 D 05:00。
export const taiexFutures = () =>
  cached('fut_tx', 15 * MIN, async () => {
    const rows = await finmind('TaiwanFuturesDaily', { data_id: 'TX', start_date: isoDaysAgo(100) });
    const pick = { position: new Map(), after_market: new Map() };
    for (const r of rows) {
      if (!/^\d{6}$/.test(r.contract_date) || !(r.close > 0) || !pick[r.trading_session]) continue;
      const m = pick[r.trading_session], cur = m.get(r.date);
      if (!cur || r.volume > cur.volume) m.set(r.date, r);
    }
    const out = (m) => [...m.values()].sort((a, b) => a.date.localeCompare(b.date))
      .map((r) => ({ date: r.date, contract: r.contract_date, close: r.close, change: r.spread, pct: r.spread_per, volume: r.volume }));
    return { day: out(pick.position), night: out(pick.after_market) };
  });

// Yahoo Finance 公開圖表 API（不需金鑰）：FinMind 沒有的美元指數、日經、韓國綜合
// 日期換算成該交易所的當地日期
export const yahooDaily = (sym) =>
  cached(`yahoo_${sym}`, 30 * MIN, async () => {
    const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=6mo&interval=1d`);
    const r = j?.chart?.result?.[0];
    if (!r?.timestamp) throw new Error(`Yahoo ${sym}: 沒有資料`);
    const off = (r.meta.gmtoffset ?? 0) * 1000, close = r.indicators.quote[0].close;
    const byDate = new Map();
    r.timestamp.forEach((t, i) => {
      if (!(close[i] > 0)) return;
      byDate.set(new Date(t * 1000 + off).toISOString().slice(0, 10), +close[i].toFixed(4));
    });
    const reg = r.meta.currentTradingPeriod?.regular;
    const now = Date.now() / 1000;
    return {
      rows: [...byDate].map(([date, c]) => ({ date, close: c })),
      tz: r.meta.exchangeTimezoneName,
      asOf: r.meta.regularMarketTime ? new Date(r.meta.regularMarketTime * 1000).toISOString() : null,
      live: !!(reg && now >= reg.start && now < reg.end), // 最後一根還在盤中
    };
  });
