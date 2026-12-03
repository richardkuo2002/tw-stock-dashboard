// 我的持股：讀本機的 portfolio.json，搭配快照收盤價算出市值與損益。
//
// 隱私：portfolio.json 只存在使用者的電腦上（已列入 .gitignore），
// 只有 server.mjs 的 /api/portfolio 會讀它；scripts/build-static.mjs 不會載入這個模組。
//
// 檔案格式（同一檔可以有多筆，代表分批買進；date、note 選填）：
//   [{ "id": "2330", "shares": 1000, "cost": 1850, "date": "2026-05-12", "note": "" }]
// 另外可以加選填的 "name"（快照裡沒有的 ETF 名稱）。
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';

const ROOT = new URL('../', import.meta.url).pathname;

// 交易成本（以公定費率計算，不含券商折扣與最低手續費）
export const FEES = {
  fee: 0.001425, // 手續費，買進、賣出各收一次
  tax: 0.003, // 證交稅（股票），只在賣出時收
  etfTax: 0.001, // 證交稅（ETF，代號 00 開頭）
};

export class PortfolioError extends Error {
  constructor(code, message, details = []) {
    super(message);
    this.code = code; // 'missing' | 'invalid'
    this.details = details;
  }
}

export function portfolioPath() {
  const f = process.env.PORTFOLIO_FILE;
  if (!f) return join(ROOT, 'portfolio.json');
  return isAbsolute(f) ? f : join(ROOT, f);
}
// 給畫面顯示用：專案內的檔案只顯示相對路徑，不暴露使用者家目錄
export const displayPath = (p = portfolioPath()) => {
  const r = relative(ROOT, p);
  return r && !r.startsWith('..') ? r : p.split('/').pop();
};

const ID_RE = /^\d{4,6}[A-Z]?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const KEYS = new Set(['id', 'shares', 'cost', 'date', 'note', 'name']);

export function validatePortfolio(data) {
  const errors = [];
  const list = Array.isArray(data) ? data : data && Array.isArray(data.holdings) ? data.holdings : null;
  if (!list) {
    throw new PortfolioError('invalid', '格式錯誤：最外層要是陣列，例如 [{ "id": "2330", "shares": 1000, "cost": 1850 }]');
  }
  const lots = [];
  list.forEach((r, i) => {
    const at = `第 ${i + 1} 筆`;
    const err = (field, msg) => errors.push(`${at}${field ? `的「${field}」` : ''}：${msg}`);
    if (!r || typeof r !== 'object' || Array.isArray(r)) return err('', '要是物件，例如 { "id": "2330", "shares": 1000, "cost": 1850 }');
    const before = errors.length;
    for (const k of Object.keys(r)) if (!KEYS.has(k)) err(k, `不認得這個欄位，只能用 id、shares、cost、date、note、name`);

    let id = r.id;
    if (typeof id === 'number') err('id', `股票代號要加引號寫成字串，例如 "${String(id).padStart(4, '0')}"（不然 0050 這類代號開頭的 0 會不見）`);
    else if (typeof id !== 'string' || !id.trim()) err('id', '缺少股票代號，例如 "2330"');
    else if (!ID_RE.test((id = id.trim().toUpperCase()))) err('id', `「${r.id}」不是有效的股票代號（4～6 位數字，可以有一個英文字尾，例如 2330、0050、00632R）`);

    if (r.shares === undefined) err('shares', '缺少股數（單位是「股」，1 張 = 1000 股）');
    else if (!Number.isInteger(r.shares) || r.shares <= 0) err('shares', `要是正整數（單位是「股」，1 張 = 1000 股），目前是 ${JSON.stringify(r.shares)}`);

    if (r.cost === undefined) err('cost', '缺少每股買進價格');
    else if (typeof r.cost !== 'number' || !Number.isFinite(r.cost) || r.cost <= 0) err('cost', `要是大於 0 的數字（每股買進價格，不要加引號），目前是 ${JSON.stringify(r.cost)}`);

    if (r.date !== undefined && r.date !== '' && r.date !== null) {
      const ok = typeof r.date === 'string' && DATE_RE.test(r.date) && !Number.isNaN(Date.parse(r.date + 'T00:00:00Z'))
        && new Date(r.date + 'T00:00:00Z').toISOString().slice(0, 10) === r.date;
      if (!ok) err('date', `日期要寫成 "YYYY-MM-DD"，例如 "2026-05-12"，目前是 ${JSON.stringify(r.date)}`);
    }
    if (r.note !== undefined && r.note !== null && typeof r.note !== 'string') err('note', '備註要是文字');
    if (r.name !== undefined && r.name !== null && typeof r.name !== 'string') err('name', '名稱要是文字');

    if (errors.length === before) lots.push({ id, shares: r.shares, cost: r.cost, date: r.date || null, note: r.note || '', ...(r.name ? { name: r.name.trim() } : {}) });
  });
  if (errors.length) throw new PortfolioError('invalid', `${displayPath()} 有 ${errors.length} 個地方要修正`, errors);
  return lots;
}

export async function loadPortfolio(file = portfolioPath()) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') {
      throw new PortfolioError('missing',
        `找不到持股檔 ${displayPath(file)}。請把 portfolio.example.json 複製成專案根目錄的 portfolio.json，再改成自己的持股（這個檔案只留在這台電腦，不會上傳）。`);
    }
    throw new PortfolioError('invalid', `讀不到持股檔 ${displayPath(file)}：${e.message}`);
  }
  let data;
  try {
    data = JSON.parse(text.replace(/^﻿/, ''));
  } catch (e) {
    // 把 JSON.parse 的位置換算成第幾行
    const pos = Number(/position (\d+)/.exec(e.message)?.[1]);
    const line = Number.isFinite(pos) ? text.slice(0, pos).split('\n').length : null;
    throw new PortfolioError('invalid', `${displayPath(file)} 不是正確的 JSON${line ? `（第 ${line} 行附近）` : ''}`,
      ['常見原因：最後一筆後面多了逗號、少了逗號、字串沒有用雙引號、加了註解。', `原始錯誤：${e.message}`]);
  }
  return validatePortfolio(data);
}

const isEtf = (id) => id.startsWith('00');
const round = (v, d = 0) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);

// 純計算：lots 來自 loadPortfolio，snap 是 /api/snapshot 的內容，hist 是 { id: stockHistory 結果 }
export function computePortfolio(lots, snap, hist = {}, signalOf = () => null) {
  const quote = new Map((snap?.stocks ?? []).map(([id, name, industry, pct, value, close]) => [id, { name, industry, pct, close }]));
  const dataDate = snap?.dates?.twse ?? snap?.dates?.tpex ?? snap?.dates?.index ?? null;

  const groups = new Map();
  for (const l of lots) {
    if (!groups.has(l.id)) groups.set(l.id, []);
    groups.get(l.id).push(l);
  }

  const holdings = [];
  for (const [id, ls] of groups) {
    const q = quote.get(id);
    const h = hist[id];
    const candles = h?.candles ?? [];
    let close = q?.close ?? null;
    let prevClose = null;
    let priceDate = dataDate;
    let priceSource = 'snapshot';
    if (close != null) {
      // 優先用 K 線取得精確的前一日收盤，否則用快照的漲跌幅反推
      const i = candles.findIndex((c) => c.date === dataDate);
      if (i > 0) prevClose = candles[i - 1].close;
      else if (Number.isFinite(q.pct)) prevClose = close / (1 + q.pct / 100);
    } else if (candles.length) {
      // 快照裡沒有（例如當天暫停交易）：退回個股 K 線最後一筆
      close = candles.at(-1).close;
      prevClose = candles.at(-2)?.close ?? null;
      priceDate = candles.at(-1).date;
      priceSource = 'history';
    }
    // 快照只有一般股票（ETF 不在裡面），名稱可以用 portfolio.json 的 name 欄位補上
    const name = q?.name ?? ls.find((l) => l.name)?.name ?? id;
    const sig = h ? signalOf(h, name) : null;
    const taxRate = isEtf(id) ? FEES.etfTax : FEES.tax;

    const shares = ls.reduce((s, l) => s + l.shares, 0);
    const buyAmount = ls.reduce((s, l) => s + l.shares * l.cost, 0);
    const buyFee = ls.reduce((s, l) => s + l.shares * l.cost * FEES.fee, 0);
    const costBasis = buyAmount + buyFee;

    let marketValue = null, sellFee = null, sellTax = null, netValue = null, pnl = null, ret = null, dayPnl = null, dayPct = null;
    if (close != null) {
      marketValue = shares * close;
      sellFee = marketValue * FEES.fee;
      sellTax = marketValue * taxRate;
      netValue = marketValue - sellFee - sellTax;
      pnl = netValue - costBasis;
      ret = pnl / costBasis;
      if (prevClose != null) {
        dayPct = (close / prevClose - 1) * 100;
        // 資料日當天（或之後）才買的那幾筆，今日損益從買進價算起
        dayPnl = ls.reduce((s, l) => s + l.shares * (close - (l.date && priceDate && l.date >= priceDate ? l.cost : prevClose)), 0);
      }
    }

    holdings.push({
      id, name, industry: q?.industry ?? (isEtf(id) ? 'ETF' : '其他'), etf: isEtf(id),
      shares, lots: ls.map((l) => ({ ...l })),
      avgCost: round(buyAmount / shares, 4),
      close, prevClose: round(prevClose, 4), priceDate, priceSource,
      buyAmount: round(buyAmount), costBasis: round(costBasis),
      marketValue: round(marketValue), sellFee: round(sellFee), sellTax: round(sellTax), netValue: round(netValue),
      pnl: round(pnl), ret: round(ret, 6), dayPnl: round(dayPnl), dayPct: round(dayPct, 2),
      taxRate,
      signal: sig ? { score: sig.score, checks: sig.checks, foreignStreak: sig.foreignStreak, trustStreak: sig.trustStreak } : null,
    });
  }

  const priced = holdings.filter((h) => h.marketValue != null);
  const sum = (arr, k) => arr.reduce((s, h) => s + (h[k] ?? 0), 0);
  const marketValue = sum(priced, 'marketValue');
  const costBasis = sum(priced, 'costBasis');
  const pnl = sum(priced, 'pnl');
  const dayPnl = sum(priced, 'dayPnl');
  for (const h of holdings) h.weight = marketValue && h.marketValue != null ? round(h.marketValue / marketValue, 6) : 0;
  holdings.sort((a, b) => (b.marketValue ?? -1) - (a.marketValue ?? -1));

  const ind = new Map();
  for (const h of priced) ind.set(h.industry, (ind.get(h.industry) ?? 0) + h.marketValue);
  const industries = [...ind].map(([name, value]) => ({ name, value: round(value), weight: round(value / marketValue, 6) }))
    .sort((a, b) => b.value - a.value);

  const prevValue = marketValue - dayPnl;
  return {
    dataDate,
    fees: FEES,
    holdings,
    industries,
    unpriced: holdings.filter((h) => h.marketValue == null).map((h) => h.id),
    totals: {
      count: holdings.length,
      lots: lots.length,
      marketValue: round(marketValue),
      costBasis: round(costBasis),
      buyAmount: round(sum(priced, 'buyAmount')),
      netValue: round(sum(priced, 'netValue')),
      pnl: round(pnl),
      ret: costBasis ? round(pnl / costBasis, 6) : null,
      dayPnl: round(dayPnl),
      dayPct: prevValue > 0 ? round((dayPnl / prevValue) * 100, 2) : null,
    },
  };
}
