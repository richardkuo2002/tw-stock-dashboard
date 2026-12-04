// 我的持股：讀本機的 portfolio.json，搭配快照收盤價算出市值與損益。
//
// 隱私：portfolio.json 只存在使用者的電腦上（已列入 .gitignore），
// 只有 server.mjs 的 /api/portfolio 會讀它；scripts/build-static.mjs 不會載入這個模組。
//
// 券商同步（選填，見 docs/broker-sync.md）：broker-sources.json 設定的來源由 lib/broker-sources.mjs 取得，
// 股數以來源為準，成本來自成本基準檔 portfolio.<id>-cost.json ＋ 成交帳本 portfolio.<id>-ledger.json。
// 沒有 broker-sources.json（或沒有啟用的來源）時，行為和只有 portfolio.json 時完全一樣。
//
// 檔案格式（同一檔可以有多筆，代表分批買進；date、note 選填）：
//   [{ "id": "2330", "shares": 1000, "cost": 1850, "date": "2026-05-12", "note": "" }]
// 另外可以加選填的 "name"（快照裡沒有的 ETF 名稱）。
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import {
  costFile, dataDir, ledgerFile, loadSourcesConfig, pullSource, readCache, sourceHealth, sourcesConfigPath,
} from './broker-sources.mjs';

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

export function validatePortfolio(data, label = displayPath()) {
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
  if (errors.length) throw new PortfolioError('invalid', `${label} 有 ${errors.length} 個地方要修正`, errors);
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
  return validatePortfolio(data, displayPath(file));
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
    // 有任何一筆成本不明（券商同步的股數對不起來或還沒填成本）→ 整檔不算損益，市值照算
    const costKnown = ls.every((l) => Number.isFinite(l.cost));
    const known = costKnown ? ls : [];
    const buyAmount = costKnown ? known.reduce((s, l) => s + l.shares * l.cost, 0) : null;
    // 有實際手續費（券商成交帳本）就用實際的，否則用公定費率估算
    const buyFee = costKnown ? known.reduce((s, l) => s + (Number.isFinite(l.fee) ? l.fee : l.shares * l.cost * FEES.fee), 0) : null;
    const costBasis = costKnown ? buyAmount + buyFee : null;
    const sources = [...new Set(ls.map((l) => l.source ?? 'manual'))];

    let marketValue = null, sellFee = null, sellTax = null, netValue = null, pnl = null, ret = null, dayPnl = null, dayPct = null;
    if (close != null) {
      marketValue = shares * close;
      sellFee = marketValue * FEES.fee;
      sellTax = marketValue * taxRate;
      netValue = marketValue - sellFee - sellTax;
      if (costKnown) {
        pnl = netValue - costBasis;
        ret = pnl / costBasis;
      }
      if (prevClose != null) {
        dayPct = (close / prevClose - 1) * 100;
        // 資料日當天（或之後）才買的那幾筆，今日損益從買進價算起
        dayPnl = ls.reduce((s, l) => s + l.shares * (close - (l.date && priceDate && l.date >= priceDate && Number.isFinite(l.cost) ? l.cost : prevClose)), 0);
      }
    }

    holdings.push({
      id, name, industry: q?.industry ?? (isEtf(id) ? 'ETF' : '其他'), etf: isEtf(id),
      shares, lots: ls.map((l) => ({ ...l })),
      avgCost: costKnown ? round(buyAmount / shares, 4) : null,
      sources, costStatus: costKnown ? 'ok' : 'unknown',
      close, prevClose: round(prevClose, 4), priceDate, priceSource,
      buyAmount: round(buyAmount), costBasis: round(costBasis),
      marketValue: round(marketValue), sellFee: round(sellFee), sellTax: round(sellTax), netValue: round(netValue),
      pnl: round(pnl), ret: round(ret, 6), dayPnl: round(dayPnl), dayPct: round(dayPct, 2),
      taxRate,
      signal: sig ? { score: sig.score, checks: sig.checks, foreignStreak: sig.foreignStreak, trustStreak: sig.trustStreak } : null,
    });
  }

  const priced = holdings.filter((h) => h.marketValue != null);
  const pricedKnown = priced.filter((h) => h.costStatus === 'ok');
  const sum = (arr, k) => arr.reduce((s, h) => s + (h[k] ?? 0), 0);
  const marketValue = sum(priced, 'marketValue');
  // 成本待確認的持股只算市值，不算進總成本與總損益
  const costBasis = sum(pricedKnown, 'costBasis');
  const pnl = sum(pricedKnown, 'pnl');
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
      buyAmount: round(sum(pricedKnown, 'buyAmount')),
      netValue: round(sum(pricedKnown, 'netValue')),
      unknownCost: holdings.filter((h) => h.costStatus === 'unknown').map((h) => h.id),
      pnl: round(pnl),
      ret: costBasis ? round(pnl / costBasis, 6) : null,
      dayPnl: round(dayPnl),
      dayPct: prevValue > 0 ? round((dayPnl / prevValue) * 100, 2) : null,
    },
  };
}

// ---------- 券商同步來源 ----------

const taipeiDate = (ms) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readJsonFile(file) {
  try {
    return JSON.parse((await readFile(file, 'utf8')).replace(/^﻿/, ''));
  } catch {
    return null;
  }
}

// 讀成本基準檔：不存在 → []；格式錯 → 丟 PortfolioError
export async function loadCostBase(file) {
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw new PortfolioError('invalid', `讀不到成本基準檔 ${displayPath(file)}：${e.message}`);
  }
  let data;
  try {
    data = JSON.parse(text.replace(/^﻿/, ''));
  } catch (e) {
    throw new PortfolioError('invalid', `${displayPath(file)} 不是正確的 JSON`, [`原始錯誤：${e.message}`]);
  }
  return validatePortfolio(data, displayPath(file));
}

// 依「起始成本 + 成交累積（移動平均）」推算某個來源每檔的 lots。
//   positions：來源的即時庫存（股數以此為準）
//   costLots ：成本基準檔（股數只拿來對帳）
//   fills    ：成交帳本 { 'YYYY-MM-DD': [ { id, side, qty, price, amount, fee, tax, time } ] }
// 對不起來的那檔給一筆 cost: null 的 lot（成本待確認），只算市值不算損益。
export function brokerLots(sourceId, positions, costLots = [], fills = {}, { today, forceUnknown = false } = {}) {
  const lots = [];
  const unknown = [];
  const posIds = new Set(positions.map((p) => p.id));
  const allDates = costLots.map((l) => l.date).filter(Boolean).sort();
  const globalBaseDate = allDates.at(-1) ?? null;
  const flat = Object.entries(fills)
    .flatMap(([date, list]) => (Array.isArray(list) ? list : []).map((f) => ({ ...f, date })))
    .sort((a, b) => a.date.localeCompare(b.date) || String(a.time ?? '').localeCompare(String(b.time ?? '')));

  for (const p of positions) {
    const base = costLots.filter((l) => l.id === p.id);
    const unknownLot = () => {
      unknown.push(p.id);
      lots.push({ id: p.id, shares: p.shares, cost: null, date: null, note: '成本待確認', source: sourceId, ...(p.name ? { name: p.name } : {}) });
    };
    if (forceUnknown) { unknownLot(); continue; }
    const baseDate = base.map((l) => l.date).filter(Boolean).sort().at(-1) ?? globalBaseDate;
    let S = 0, A = 0, F = 0, bad = false;
    for (const l of base) { S += l.shares; A += l.shares * l.cost; F += l.shares * l.cost * FEES.fee; }
    const mine = flat.filter((f) => f.id === p.id && (!baseDate || f.date > baseDate));
    for (const f of mine) {
      if (f.side === 'buy') {
        S += f.qty; A += f.amount; F += Number.isFinite(f.fee) ? f.fee : f.amount * FEES.fee;
      } else {
        if (f.qty > S) { bad = true; break; }
        const keep = (S - f.qty) / S; // 賣出依當時均價扣掉成本（移動平均）
        A *= keep; F *= keep; S -= f.qty;
      }
    }
    if (bad || S !== p.shares || S <= 0 || !(A > 0)) { unknownLot(); continue; }

    // 今天買進的拆成獨立的 lot，讓今日損益從買進價算起
    const name = p.name ? { name: p.name } : {};
    let left = S, restA = A, restF = F;
    for (const f of mine.filter((x) => x.side === 'buy' && x.date === today)) {
      const q = Math.min(f.qty, left);
      if (q <= 0) break;
      const fee = (Number.isFinite(f.fee) ? f.fee : f.amount * FEES.fee) * (q / f.qty);
      const amt = f.amount * (q / f.qty);
      if (amt > restA + 0.01) break; // 數字不合理（例如同一天又賣又買）就不拆了
      lots.push({ id: p.id, shares: q, cost: amt / q, fee, date: today, note: '今日成交', source: sourceId, ...name });
      left -= q; restA -= amt; restF -= fee;
    }
    if (left > 0) lots.push({ id: p.id, shares: left, cost: restA / left, fee: restF, date: null, note: mine.length ? '成本基準＋成交帳本' : '成本基準', source: sourceId, ...name });
  }
  const soldOut = [...new Set(costLots.map((l) => l.id).filter((id) => !posIds.has(id)))];
  return { lots, unknown, soldOut };
}

// 讀手動持股 + 各券商來源，回傳要交給 computePortfolio 的 lots 和畫面用的 sync／notices。
// fills：各來源的成交帳本（給 lib/dividends.mjs 推算除息時的持股；server.mjs 不會把它送給前端）。
// 沒有設定任何啟用的來源時，回傳 { lots }（和以前完全一樣；手動檔不存在時照樣丟 missing）。
export async function loadAllHoldings({
  configFile = sourcesConfigPath(), dir = dataDir(), now = () => Date.now(), runner, waitMs = 1500, manualFile = portfolioPath(),
} = {}) {
  const cfg = await loadSourcesConfig(configFile);
  const active = cfg?.sources.filter((s) => s.enabled) ?? [];
  const configured = active.length > 0 || Boolean(cfg?.errors.length);

  let manual = [];
  let manualMissing = false;
  try {
    manual = await loadPortfolio(manualFile);
  } catch (e) {
    if (!(e instanceof PortfolioError) || e.code !== 'missing' || !configured) throw e;
    manualMissing = true;
  }
  if (!configured) return { lots: manual };

  const lots = manual.map((l) => ({ ...l, source: 'manual' }));
  const manualIds = new Set(manual.map((l) => l.id));
  const sync = {};
  const fillsBySource = {}; // 各來源的成交帳本：lib/dividends.mjs 用來推算除息時的持股（不放進 /api/portfolio 的回應）
  const notices = { configErrors: cfg.errors, warnings: [], duplicates: [], soldOut: [], costErrors: [], manualMissing, manualFile: displayPath(manualFile) };
  const nowMs = now();
  const today = taipeiDate(nowMs);

  await Promise.all(active.map(async (src) => {
    let cache = await readCache(src.id, dir);
    const lastAt = cache?.lastPull?.at ? Date.parse(cache.lastPull.at) : 0;
    if (nowMs - lastAt >= src.minIntervalSec * 1000) {
      // 拉取在背景進行；短時間內拉得到就用新的，不然先用快取
      const p = pullSource(src, { runner, dir }).catch(() => null);
      const r = await Promise.race([p, sleep(waitMs).then(() => undefined)]);
      if (r) cache = r;
    }
    const h = sourceHealth(src, cache, nowMs);
    h.costFile = displayPath(costFile(src.id, dir));
    sync[src.id] = h;
    const state = cache?.state;
    if (!state?.positions?.length) return;

    let costLots = [];
    let forceUnknown = false;
    try {
      costLots = await loadCostBase(costFile(src.id, dir));
    } catch (e) {
      forceUnknown = true;
      notices.costErrors.push({ source: src.id, label: src.label, file: displayPath(costFile(src.id, dir)), message: e.message, details: e.details ?? [] });
    }
    const ledger = await readJsonFile(ledgerFile(src.id, dir));
    const fills = ledger && typeof ledger.fills === 'object' && ledger.fills ? ledger.fills : state.fills ?? {};
    // 面板上編輯成本用：成本基準檔原本的各批（只給本機 /api/portfolio）
    h.costBase = costLots.map(({ id, shares, cost, date }) => ({ id, shares, cost, date }));
    h.positions = Object.fromEntries(state.positions.map((p) => [p.id, p.shares]));
    fillsBySource[src.id] = fills;
    const r = brokerLots(src.id, state.positions, costLots, fills, { today, forceUnknown });
    lots.push(...r.lots);
    for (const w of state.warnings ?? []) notices.warnings.push({ source: src.id, label: src.label, ...w });
    const dup = state.positions.map((p) => p.id).filter((id) => manualIds.has(id));
    if (dup.length) notices.duplicates.push({ source: src.id, label: src.label, ids: dup });
    if (r.soldOut.length) notices.soldOut.push({ source: src.id, label: src.label, ids: r.soldOut, file: displayPath(costFile(src.id, dir)) });
  }));

  // 依設定檔的順序排好（Promise.all 完成順序不固定）
  const ordered = Object.fromEntries(active.filter((s) => sync[s.id]).map((s) => [s.id, sync[s.id]]));
  return { lots, sync: ordered, notices, fills: fillsBySource };
}
