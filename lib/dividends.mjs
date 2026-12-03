// 股利與真實報酬：估算目前持股「持有期間已領的現金股利」，加上價差損益就是含息總報酬。
//
// 做法：
//   1. 依各批的日期與股數（手動持股的各批、券商來源成本基準檔的各批，加上之後成交帳本的買賣）
//      排出每檔的「持股時間線」。
//   2. 每次除息交易日，用「前一天收盤後的持股」（日期早於除息交易日的異動加總）× 每股現金股利。
//   3. 單次股利 ≥ 2 萬元時扣二代健保補充保費 2.11%。
// 沒有日期的批次無法判斷除息時是否已持有 → 那部分「股利無法估算」。配股、現增的股數變化以使用者填的各批為準。
//
// 資料來源：FinMind TaiwanStockDividend（股利政策；抓法和 lib/corporate-actions.mjs 共用），用 lib/cache.mjs 快取 12 小時。
// 只給本機 server.mjs 的 /api/dividends 使用；scripts/build-static.mjs 不會載入這個模組。
// 判斷邏輯都是純函式（parseCashDividends、holdingTimelines、estimateDividends），測試用假資料，不打網路。
import { fetchDividendPolicy, taipeiToday } from './corporate-actions.mjs';

// 二代健保補充保費：單次給付 ≥ 2 萬元時，就全額扣 2.11%
export const NHI_RATE = 0.0211;
export const NHI_THRESHOLD = 20000;

const CACHE_TTL = 12 * 3600_000;
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const round = (v, d = 0) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);

// ---------- 原始資料 → 現金股利事件 ----------

// 回傳 [{ exDate, perShare, payDate }]，依除息交易日排序；同一天的兩筆（例如盈餘與公積）合併
export function parseCashDividends(rows = []) {
  const map = new Map();
  for (const r of rows) {
    const ex = r.CashExDividendTradingDate;
    if (!isDate(ex)) continue;
    const per = n(r.CashEarningsDistribution) + n(r.CashStatutorySurplus);
    if (!(per > 0)) continue;
    const pay = isDate(r.CashDividendPaymentDate) ? r.CashDividendPaymentDate : null;
    const e = map.get(ex) ?? { exDate: ex, perShare: 0, payDate: pay };
    e.perShare += per;
    e.payDate ??= pay;
    map.set(ex, e);
  }
  return [...map.values()].map((e) => ({ ...e, perShare: round(e.perShare, 6) })).sort((a, b) => a.exDate.localeCompare(b.exDate));
}

// ---------- 持股 → 時間線 ----------

// lots：loadAllHoldings 的 lots；sync：同一個回傳的 sync；fills：同一個回傳的 fills（{ 來源 id: 成交帳本 }）
// 回傳每檔 { id, name, shares, events: [{ date, shares, amount }], undated }
//   events：有日期的股數異動（買進或撥入為正、賣出為負；amount 是買進金額，用來算平均持有期間）
//   undated：沒有日期、無法判斷何時持有的股數
export function holdingTimelines(lots = [], sync = null, fills = {}) {
  const map = new Map();
  const get = (id) => {
    if (!map.has(id)) map.set(id, { id, name: null, shares: 0, events: [], undated: 0 });
    return map.get(id);
  };
  for (const l of lots) {
    const h = get(l.id);
    h.shares += l.shares;
    if (l.name && !h.name) h.name = l.name;
    if ((l.source ?? 'manual') !== 'manual') continue; // 券商來源的股數異動從成本基準＋成交帳本重建
    if (isDate(l.date)) h.events.push({ date: l.date, shares: l.shares, amount: Number.isFinite(l.cost) ? l.shares * l.cost : null });
    else h.undated += l.shares;
  }
  for (const [src, s] of Object.entries(sync ?? {})) {
    const base = s.costBase ?? [];
    const globalBase = base.map((l) => l.date).filter(isDate).sort().at(-1) ?? null;
    const flat = Object.entries(fills?.[src] ?? {})
      .flatMap(([date, list]) => (Array.isArray(list) ? list : []).map((f) => ({ ...f, date })));
    for (const id of Object.keys(s.positions ?? {})) {
      if (!map.has(id)) continue;
      const h = map.get(id);
      const mine = base.filter((l) => l.id === id);
      for (const l of mine) {
        if (isDate(l.date)) h.events.push({ date: l.date, shares: l.shares, amount: l.shares * l.cost });
        else h.undated += l.shares;
      }
      // 和 lib/portfolio.mjs 的 brokerLots 相同：只算成本基準日之後的成交
      const baseDate = mine.map((l) => l.date).filter(isDate).sort().at(-1) ?? globalBase;
      for (const f of flat) {
        if (f.id !== id || !isDate(f.date) || (baseDate && f.date <= baseDate)) continue;
        const q = n(f.qty);
        if (f.side === 'buy') h.events.push({ date: f.date, shares: q, amount: n(f.amount) || null });
        else if (f.side === 'sell') h.events.push({ date: f.date, shares: -q, amount: null });
      }
    }
  }
  for (const h of map.values()) h.events.sort((a, b) => a.date.localeCompare(b.date) || b.shares - a.shares);
  return [...map.values()];
}

// 除息交易日前一天收盤後持有的股數（只算有日期的異動）
export function sharesBefore(t, exDate) {
  const s = t.events.filter((e) => e.date < exDate).reduce((sum, e) => sum + e.shares, 0);
  return Math.max(0, s);
}

// 單次股利的二代健保補充保費
export const nhiOf = (gross) => (gross >= NHI_THRESHOLD ? Math.round(gross * NHI_RATE) : 0);

// 買進金額加權的平均買進日（年化報酬用）；沒有日期的批次存在時回傳 null
function avgBuyDate(t) {
  if (t.undated > 0) return null;
  const buys = t.events.filter((e) => e.shares > 0);
  if (!buys.length) return null;
  let w = 0, sum = 0;
  for (const e of buys) {
    const weight = e.amount > 0 ? e.amount : e.shares;
    w += weight;
    sum += weight * Date.parse(e.date + 'T00:00:00Z');
  }
  return new Date(sum / w).toISOString().slice(0, 10);
}

// t：holdingTimelines 的一檔；cash：parseCashDividends 的結果
// 回傳 { id, name, status, note, payments, gross, nhi, net, pending, firstDate, avgDate }
//   status：'ok'（都能估算）| 'partial'（部分股數沒有日期或股數對不上）| 'unknown'（全部沒有日期）
//   payments：每次除息 { exDate, payDate, paid, shares, perShare, gross, nhi, net }
export function estimateDividends(t, cash = [], today = taipeiToday()) {
  const dated = t.events.length > 0;
  const datedShares = t.events.reduce((s, e) => s + e.shares, 0);
  const firstDate = t.events.find((e) => e.shares > 0)?.date ?? null;
  const payments = [];
  if (dated) {
    for (const c of cash) {
      if (c.exDate > today) continue; // 還沒除息
      const shares = sharesBefore(t, c.exDate);
      if (shares <= 0) continue;
      const gross = Math.round(shares * c.perShare);
      const nhi = nhiOf(gross);
      payments.push({ exDate: c.exDate, payDate: c.payDate, paid: c.payDate ? c.payDate <= today : null, shares, perShare: c.perShare, gross, nhi, net: gross - nhi });
    }
  }
  let status = 'ok';
  let note = '';
  if (!dated) {
    status = 'unknown';
    note = '各批都沒有日期，無法判斷除息時持有幾股，股利無法估算';
  } else if (t.undated > 0) {
    status = 'partial';
    note = `有 ${t.undated.toLocaleString('zh-TW')} 股沒有日期，這部分的股利無法估算（只算有日期的批次）`;
  } else if (datedShares !== t.shares) {
    status = 'partial';
    note = `各批與成交合計 ${datedShares.toLocaleString('zh-TW')} 股，和目前持股 ${t.shares.toLocaleString('zh-TW')} 股對不上，股利可能不準`;
  }
  const sum = (k) => payments.reduce((s, p) => s + p[k], 0);
  return {
    id: t.id, name: t.name, shares: t.shares, status, note, payments,
    gross: sum('gross'), nhi: sum('nhi'), net: sum('net'),
    pending: payments.filter((p) => p.paid === false).reduce((s, p) => s + p.net, 0),
    firstDate, avgDate: avgBuyDate(t),
  };
}

// ---------- 抓資料（有網路的部分） ----------

// 回傳某檔可能在 startDate 之後除息的股利政策（只留現金股利欄位）。
// 股利政策的 date 是公告日，可能比除息日早好幾個月，所以從前一年 7 月 1 日抓起。
export async function fetchCashDividends(id, startDate, { finmind, cached }) {
  const year = Number(startDate.slice(0, 4));
  const from = `${year - 1}-07-01`;
  return cached(`dividend-cash-${id}-${year}`, CACHE_TTL, async () => {
    const rows = await fetchDividendPolicy(id, from, { finmind });
    return rows.map((r) => ({
      CashExDividendTradingDate: r.CashExDividendTradingDate, CashDividendPaymentDate: r.CashDividendPaymentDate,
      CashEarningsDistribution: r.CashEarningsDistribution, CashStatutorySurplus: r.CashStatutorySurplus,
    }));
  });
}

// 全部持股：回傳 { asOf, items, failed, nhi: { rate, threshold } }
//   fetchRaw(id, startDate) → TaiwanStockDividend 的原始資料（測試時換成假資料）
export async function dividendIncome(lots, sync, fills, { today = taipeiToday(), fetchRaw, concurrency = 3 } = {}) {
  const list = holdingTimelines(lots, sync, fills);
  const items = [];
  const failed = [];
  let i = 0;
  const worker = async () => {
    while (i < list.length) {
      const t = list[i++];
      const first = t.events[0]?.date;
      let cash = [];
      if (first) {
        try {
          cash = parseCashDividends(await fetchRaw(t.id, first));
        } catch {
          failed.push(t.id);
          items.push({ ...estimateDividends({ ...t, events: [] }, [], today), status: 'failed', note: '股利資料暫時抓不到' });
          continue;
        }
      }
      items.push(estimateDividends(t, cash, today));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
  items.sort((a, b) => a.id.localeCompare(b.id));
  return { asOf: today, items, failed: failed.sort(), nhi: { rate: NHI_RATE, threshold: NHI_THRESHOLD } };
}
