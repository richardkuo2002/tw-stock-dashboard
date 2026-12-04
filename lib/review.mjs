// 每月回顧：選一個月份，整理當月的買賣明細、已實現損益、月初到月底的持股變化，
// 以及持股組合當月報酬和加權指數（TAIEX）當月漲跌的比較。
//
// 資料：
//   - 券商同步的成交帳本（loadAllHoldings 回傳的 fills）：買賣明細、手續費、證交稅；
//     已實現損益用「成本基準＋成交帳本」的移動平均成本（和 lib/portfolio.mjs 的 brokerLots 同一套算法）。
//   - 手動持股 portfolio.json：有日期的各批視為那天買進；沒有賣出紀錄。
//   - 收盤價：FinMind TaiwanStockPrice（個股與 TAIEX），每檔每月快取一次（已過完的月份快取 7 天）。
// 月初／月底股數：券商來源用「現在的股數往回扣掉之後的成交」，手動持股用各批日期累加。
// 組合當月報酬用 Modified Dietz（月中買賣的金流依剩餘天數加權），不含股利；TAIEX 是價格指數（不含息）。
//
// 只給本機 server.mjs 的 /api/review 使用；scripts/build-static.mjs 不會載入這個模組。
// 回應裡不放來源代號、來源名稱或成交帳本原始內容，只放算好的結果。
import { FEES } from './portfolio.mjs';

const DAY = 86400_000;
export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
export const MAX_MONTHS = 12;
const PRICE_TTL_OPEN = 30 * 60_000;
const PRICE_TTL_DONE = 7 * DAY;

const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const round = (v, d = 0) => (Number.isFinite(v) ? Math.round(v * 10 ** d) / 10 ** d : null);
const isEtf = (id) => id.startsWith('00');
export const taipeiToday = (ms = Date.now()) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
const addDays = (iso, d) => new Date(Date.parse(iso + 'T00:00:00Z') + d * DAY).toISOString().slice(0, 10);
const dayNum = (iso) => Date.parse(iso + 'T00:00:00Z') / DAY;

// 'YYYY-MM' → { start: 'YYYY-MM-01', end: 該月最後一天 }
export function monthRange(month) {
  const [y, m] = month.split('-').map(Number);
  const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return { start: `${month}-01`, end };
}
const prevMonth = (month) => {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
};

// ---------- 成交帳本整理 ----------

// fills：{ 來源 id: { 'YYYY-MM-DD': [fill] } } → 每筆補上日期、來源、實際或估算的手續費與證交稅
function flattenFills(fills = {}) {
  const out = [];
  for (const [src, byDate] of Object.entries(fills ?? {})) {
    for (const [date, list] of Object.entries(byDate ?? {})) {
      if (!isDate(date) || !Array.isArray(list)) continue;
      list.forEach((f, i) => {
        if (!f || (f.side !== 'buy' && f.side !== 'sell') || typeof f.id !== 'string') return;
        const qty = num(f.qty);
        if (!(qty > 0)) return;
        const price = num(f.price);
        const amount = num(f.amount) ?? (price != null ? qty * price : null);
        if (!(amount > 0)) return;
        const feeEst = num(f.fee) == null;
        const fee = feeEst ? amount * FEES.fee : num(f.fee);
        let tax = 0, taxEst = false;
        if (f.side === 'sell') {
          taxEst = num(f.tax) == null;
          tax = taxEst ? amount * (isEtf(f.id) ? FEES.etfTax : FEES.tax) : num(f.tax);
        }
        out.push({
          src, date, i, time: typeof f.time === 'string' ? f.time : '', id: f.id, side: f.side, qty,
          price: price ?? amount / qty, amount, fee, tax, feeEst, taxEst,
        });
      });
    }
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.i - b.i);
}

// 依「成本基準＋成交帳本」的移動平均成本，算每筆賣出的已實現損益（直接寫進 fill.realized）。
// 成本基準日之前（含當天）的成交已經算在基準裡，不重算；那幾筆賣出的已實現損益標成 null。
// 成本不明（沒有成本基準又先賣、賣超過持有）時，之後這檔的賣出也都是 null。
export function annotateRealized(flat, sync = {}) {
  const groups = new Map();
  for (const f of flat) {
    const k = `${f.src}\u0000${f.id}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  }
  for (const [k, list] of groups) {
    const [src, id] = k.split('\u0000');
    const base = sync?.[src]?.costBase ?? [];
    const globalBase = base.map((l) => l.date).filter(isDate).sort().at(-1) ?? null;
    const mine = base.filter((l) => l.id === id);
    const baseDate = mine.map((l) => l.date).filter(isDate).sort().at(-1) ?? globalBase;
    let S = 0, C = 0, ok = true;
    for (const l of mine) { S += l.shares; C += l.shares * l.cost * (1 + FEES.fee); }
    for (const f of list) {
      f.realized = null;
      f.costOut = null;
      if (baseDate && f.date <= baseDate) { f.beforeBase = true; continue; }
      if (f.side === 'buy') { S += f.qty; C += f.amount + f.fee; continue; }
      if (!ok || f.qty > S || S <= 0) { ok = false; continue; }
      const costOut = (C / S) * f.qty;
      f.costOut = costOut;
      f.realized = f.amount - f.fee - f.tax - costOut;
      C -= costOut; S -= f.qty;
    }
  }
  return flat;
}

// ---------- 持股股數時間線 ----------

// 回傳 sharesAt(id, date)：date 當天收盤後持有幾股；以及 ids（出現過的所有代號）
export function shareTimeline(lots = [], sync = null, flat = []) {
  const manual = lots.filter((l) => (l.source ?? 'manual') === 'manual');
  const ids = new Set([...manual.map((l) => l.id), ...flat.map((f) => f.id)]);
  const pos = {}; // 來源 → { id: 現在股數 }
  for (const [src, s] of Object.entries(sync ?? {})) {
    pos[src] = s.positions ?? {};
    for (const id of Object.keys(pos[src])) ids.add(id);
  }
  const srcs = new Set([...Object.keys(pos), ...flat.map((f) => f.src)]);
  const sharesAt = (id, date) => {
    let total = 0;
    let negative = false;
    for (const l of manual) if (l.id === id && (!isDate(l.date) || l.date <= date)) total += l.shares;
    for (const src of srcs) {
      let s = num(pos[src]?.[id]) ?? 0;
      for (const f of flat) if (f.src === src && f.id === id && f.date > date) s -= f.side === 'buy' ? f.qty : -f.qty;
      if (s < 0) { negative = true; s = 0; }
      total += s;
    }
    return { shares: total, negative };
  };
  return { ids: [...ids].sort(), sharesAt };
}

// ---------- 月份清單 ----------

// 從最早的有日期紀錄（手動持股各批、成交帳本）到這個月，最多 MAX_MONTHS 個月，新的在前
export function availableMonths(lots = [], flat = [], today = taipeiToday()) {
  const cur = today.slice(0, 7);
  const dates = [...lots.filter((l) => (l.source ?? 'manual') === 'manual').map((l) => l.date), ...flat.map((f) => f.date)].filter(isDate);
  const first = dates.sort()[0]?.slice(0, 7) ?? cur;
  const out = [];
  for (let m = cur; out.length < MAX_MONTHS; m = prevMonth(m)) {
    out.push(m);
    if (m <= first) break;
  }
  return out;
}

// ---------- 收盤價 ----------

// closes：[{ date, close }] 依日期排序
export const closeBefore = (closes, date) => closes.filter((c) => c.date < date).at(-1) ?? null;
export const closeOnOrBefore = (closes, date) => closes.filter((c) => c.date <= date).at(-1) ?? null;

// 抓某檔（或 TAIEX）某月前後的收盤價；從月初往前 20 天抓起，才拿得到上個月最後一個交易日
export async function fetchMonthCloses(id, month, { finmind, cached, today = taipeiToday() }) {
  const { start, end } = monthRange(month);
  const done = end < today;
  return cached(`review-px-${id}-${month}`, done ? PRICE_TTL_DONE : PRICE_TTL_OPEN, async () => {
    const rows = await finmind('TaiwanStockPrice', { data_id: id, start_date: addDays(start, -20), end_date: end });
    return (rows ?? []).filter((r) => r.close > 0 && isDate(r.date)).map((r) => ({ date: r.date, close: r.close }))
      .sort((a, b) => a.date.localeCompare(b.date));
  });
}

// ---------- 主計算（純函式） ----------

// month：'YYYY-MM'；lots／sync／fills：loadAllHoldings 的回傳；names：{ id: 名稱 }（快照補名稱用）
// prices：{ id: closes, TAIEX: closes }（缺的代號就是抓不到）
export function computeReview(month, { lots = [], sync = null, fills = null, names = {}, prices = {}, today = taipeiToday() } = {}) {
  const hasBroker = Boolean(sync && Object.keys(sync).length);
  const flat = annotateRealized(flattenFills(fills ?? {}), sync ?? {});
  const { start, end: monthEnd } = monthRange(month);
  const end = monthEnd < today ? monthEnd : today;
  const before = addDays(start, -1);
  const { ids, sharesAt } = shareTimeline(lots, sync, flat);
  const manual = lots.filter((l) => (l.source ?? 'manual') === 'manual');
  const nameOf = (id) => names[id] ?? lots.find((l) => l.id === id && l.name)?.name ?? id;
  const notes = [];

  // 當月成交：券商帳本 + 手動持股有日期的各批（視為買進）
  const trades = [];
  for (const f of flat) {
    if (f.date < start || f.date > end) continue;
    trades.push({
      date: f.date, time: f.time, id: f.id, name: nameOf(f.id), side: f.side, qty: f.qty, price: round(f.price, 4),
      amount: round(f.amount), fee: round(f.fee), tax: round(f.tax), estimated: f.feeEst || f.taxEst,
      net: round(f.side === 'buy' ? -(f.amount + f.fee) : f.amount - f.fee - f.tax),
      realized: f.side === 'sell' ? round(f.realized) : null,
      costOut: f.side === 'sell' ? round(f.costOut) : null,
      realizedNote: f.side !== 'sell' || f.realized != null ? '' : f.beforeBase ? '在成本基準日之前（含當天），已含在成本基準裡' : '成本不明（沒有成本基準或帳本缺漏）',
      origin: 'broker',
    });
  }
  for (const l of manual) {
    if (!isDate(l.date) || l.date < start || l.date > end) continue;
    const amount = l.shares * l.cost;
    const fee = amount * FEES.fee;
    trades.push({
      date: l.date, time: '', id: l.id, name: nameOf(l.id), side: 'buy', qty: l.shares, price: l.cost,
      amount: round(amount), fee: round(fee), tax: 0, estimated: true, net: round(-(amount + fee)),
      realized: null, costOut: null, realizedNote: '', origin: 'manual',
    });
  }
  trades.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.id.localeCompare(b.id));

  // 每檔：月初、月底股數與市值，當月買賣金流，已實現損益
  const stocks = [];
  const unpriced = [];
  let negative = false;
  for (const id of ids) {
    const s0 = sharesAt(id, before);
    const s1 = sharesAt(id, end);
    negative ||= s0.negative || s1.negative;
    const mine = trades.filter((t) => t.id === id);
    if (!s0.shares && !s1.shares && !mine.length) continue;
    const closes = prices[id] ?? null;
    const c0 = s0.shares ? (closes ? closeBefore(closes, start) : null) : null;
    const c1 = s1.shares ? (closes ? closeOnOrBefore(closes, end) : null) : null;
    const priced = (!s0.shares || c0) && (!s1.shares || c1);
    if (!priced) unpriced.push(id);
    const v0 = s0.shares ? (c0 ? s0.shares * c0.close : null) : 0;
    const v1 = s1.shares ? (c1 ? s1.shares * c1.close : null) : 0;
    const buys = mine.filter((t) => t.side === 'buy');
    const sells = mine.filter((t) => t.side === 'sell');
    const buyCost = buys.reduce((s, t) => s - t.net, 0);
    const sellNet = sells.reduce((s, t) => s + t.net, 0);
    const bought = buys.reduce((s, t) => s + t.qty, 0);
    const sold = sells.reduce((s, t) => s + t.qty, 0);
    const realizedKnown = sells.every((t) => t.realized != null);
    stocks.push({
      id, name: nameOf(id), etf: isEtf(id),
      startShares: s0.shares, endShares: s1.shares, change: s1.shares - s0.shares, bought, sold,
      // 月初 + 買 − 賣 ≠ 月底：可能有配股、減資、轉入，或帳本缺漏
      mismatch: s0.shares + bought - sold !== s1.shares,
      startClose: c0?.close ?? null, startDate: c0?.date ?? null, endClose: c1?.close ?? null, endDate: c1?.date ?? null,
      startValue: round(v0), endValue: round(v1), buyCost: round(buyCost), sellNet: round(sellNet),
      // 當月損益 = 月底市值 − 月初市值 − 買進支出 + 賣出淨收入（含未實現與已實現，已扣手續費與證交稅）
      pnl: priced ? round(v1 - v0 - buyCost + sellNet) : null,
      realized: sells.length ? (realizedKnown ? round(sells.reduce((s, t) => s + t.realized, 0)) : null) : 0,
      fee: round(mine.reduce((s, t) => s + t.fee, 0)), tax: round(mine.reduce((s, t) => s + t.tax, 0)),
    });
  }
  stocks.sort((a, b) => (b.endValue ?? 0) - (a.endValue ?? 0) || (b.startValue ?? 0) - (a.startValue ?? 0) || a.id.localeCompare(b.id));

  // 組合當月報酬（Modified Dietz）：只算有價格的持股
  const D0 = dayNum(before), D1 = dayNum(end), span = D1 - D0;
  let V0 = 0, V1 = 0, flow = 0, wflow = 0;
  for (const s of stocks) {
    if (s.pnl == null) continue;
    V0 += s.startValue; V1 += s.endValue;
    for (const t of trades) {
      if (t.id !== s.id) continue;
      const cf = -t.net; // 買進是投入（正），賣出是取回（負）
      flow += cf;
      wflow += cf * (span > 0 ? (D1 - dayNum(t.date)) / span : 0);
    }
  }
  const gain = V1 - V0 - flow;
  const denom = V0 + wflow;
  const sells = trades.filter((t) => t.side === 'sell');
  const realizedUnknown = [...new Set(sells.filter((t) => t.realized == null).map((t) => t.id))];

  const taiexCloses = prices.TAIEX ?? null;
  const t0 = taiexCloses ? closeBefore(taiexCloses, start) : null;
  const t1 = taiexCloses ? closeOnOrBefore(taiexCloses, end) : null;
  const taiex = t0 && t1 && t1.date >= start
    ? { start: t0.close, startDate: t0.date, end: t1.close, endDate: t1.date, ret: round(t1.close / t0.close - 1, 6) }
    : null;
  const ret = denom > 0 && stocks.some((s) => s.pnl != null) ? round(gain / denom, 6) : null;

  if (!hasBroker) notes.push('沒有券商同步資料：當月買進只從 portfolio.json 各批的日期與成本推出（手續費用公定費率估算），沒有賣出紀錄，所以沒有已實現損益。');
  const undated = [...new Set(manual.filter((l) => !isDate(l.date)).map((l) => l.id))];
  if (undated.length) notes.push(`${undated.join('、')} 有沒填日期的批次，視為整個月都持有。`);
  if (hasBroker) {
    const first = flat[0]?.date ?? null;
    if (!first) notes.push('成交帳本是空的：券商來源的月初股數以現在的股數計，當月買賣不在明細裡。');
    else if (first > start) notes.push(`成交帳本最早一筆是 ${first}，這之前的買賣不在帳本裡；月初股數用現在的股數往回推，帳本以前的部分可能不準。`);
  }
  if (negative) notes.push('有幾檔用現在的股數往回扣成交後變成負數（帳本和券商股數對不上），已當成 0 股。');
  const mism = stocks.filter((s) => s.mismatch).map((s) => s.id);
  if (mism.length) notes.push(`${mism.join('、')} 的「月初 + 買 − 賣」和月底股數對不上，可能有配股、減資、轉入或帳本缺漏。`);
  if (realizedUnknown.length) notes.push(`${realizedUnknown.join('、')} 有賣出算不出已實現損益（成本不明或在成本基準日之前），合計不含這幾筆。`);
  if (unpriced.length) notes.push(`${unpriced.join('、')} 抓不到收盤價，沒有算進組合報酬。`);
  if (!taiex) notes.push('加權指數這個月的資料暫時抓不到。');

  return {
    month, range: { start, end }, partial: end < monthEnd, hasBroker,
    trades,
    stocks,
    realized: {
      total: round(sells.filter((t) => t.realized != null).reduce((s, t) => s + t.realized, 0)),
      count: sells.length, unknown: realizedUnknown,
      fee: round(trades.reduce((s, t) => s + t.fee, 0)), tax: round(trades.reduce((s, t) => s + t.tax, 0)),
    },
    portfolio: {
      startValue: round(V0), endValue: round(V1), netFlow: round(flow), gain: round(gain), ret,
      buy: round(trades.filter((t) => t.side === 'buy').reduce((s, t) => s - t.net, 0)),
      sell: round(sells.reduce((s, t) => s + t.net, 0)),
      unpriced,
    },
    taiex,
    diff: ret != null && taiex ? round(ret - taiex.ret, 6) : null,
    notes,
  };
}

// ---------- 有網路的部分 ----------

// 需要哪些代號的收盤價：月初或月底有持股的
export function idsNeedingPrices(month, { lots = [], sync = null, fills = null, today = taipeiToday() } = {}) {
  const flat = flattenFills(fills ?? {});
  const { start, end: monthEnd } = monthRange(month);
  const end = monthEnd < today ? monthEnd : today;
  const { ids, sharesAt } = shareTimeline(lots, sync, flat);
  return ids.filter((id) => sharesAt(id, addDays(start, -1)).shares > 0 || sharesAt(id, end).shares > 0);
}

// 回傳 { asOf, month, months, ...computeReview }；month 不在可選清單裡時丟 RangeError
//   fetchCloses(id, month) → [{ date, close }]（測試時換成假資料）
export async function monthlyReview(month, { lots, sync, fills, names = {}, today = taipeiToday(), fetchCloses, concurrency = 3 } = {}) {
  const months = availableMonths(lots, flattenFills(fills ?? {}), today);
  const m = month ?? months[0];
  if (!MONTH_RE.test(m) || !months.includes(m)) throw new RangeError(`月份要是最近 ${MAX_MONTHS} 個月內、有紀錄的月份（YYYY-MM）`);
  const want = ['TAIEX', ...idsNeedingPrices(m, { lots, sync, fills, today })];
  const prices = {};
  let i = 0;
  const worker = async () => {
    while (i < want.length) {
      const id = want[i++];
      try { prices[id] = await fetchCloses(id, m); } catch {}
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, want.length) }, worker));
  return { asOf: today, months, ...computeReview(m, { lots, sync, fills, names, prices, today }) };
}
