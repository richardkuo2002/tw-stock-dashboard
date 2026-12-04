// 持股除權事件提醒：找出持有期間碰到的現金增資除權、股票股利（配股）、減資，
// 提醒使用者股數可能變了（例如現增股直接撥進集保，不在券商成交紀錄裡）。
//
// 資料來源（FinMind，沿用 lib/sources.mjs 的 token 與額度暫停，結果用 lib/cache.mjs 快取 12 小時）：
//   TaiwanStockDividend                         股利政策：配股率、現增認購率與認購價、除權交易日
//   TaiwanStockDividendResult                   除權息結果：實際有除「權」的日子（股利政策沒有細項時當備援）
//   TaiwanStockCapitalReductionReferencePrice   減資恢復買賣參考價：恢復買賣日、原因、減資前後價格
//
// 只給本機 server.mjs 的 /api/corp-actions 使用；scripts/build-static.mjs 不會載入這個模組。
// 判斷邏輯都是純函式（parseEvents、holdingsForCheck、analyzeHolding），測試用假資料，不打網路。

const DAY = 86400_000;
const UPCOMING_DAYS = 60; // 還沒除權、但 60 天內會除權的也提醒
const DEFAULT_LOOKBACK_DAYS = 365; // 各批都沒有日期時看最近一年
const CACHE_TTL = 12 * 3600_000;

export const taipeiToday = (ms = Date.now()) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
const addDays = (iso, d) => new Date(Date.parse(iso + 'T00:00:00Z') + d * DAY).toISOString().slice(0, 10);
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const fmt = (v) => {
  if (!Number.isFinite(v)) return '--';
  const r = Math.abs(v) >= 10 ? Math.round(v) : Math.round(v * 10) / 10;
  return r.toLocaleString('zh-TW');
};
// 比率（每千股幾股）保留到小數兩位，避免「2,000 股 × 30‰ ≈ 59 股」這種看起來算錯的四捨五入
const fmtRate = (v) => (Number.isFinite(v) ? (Math.round(v * 100) / 100).toLocaleString('zh-TW', { maximumFractionDigits: 2 }) : '--');

// ---------- 原始資料 → 事件 ----------

// 事件：{ type, exDate, perThousand, price, reason, note }
//   rights   現金增資除權：perThousand＝每千股可認股數，price＝認購價
//   stock    股票股利（配股）：perThousand＝每千股配股數
//   reduction 減資：exDate＝恢復買賣日，perThousand＝每千股約剩幾股（只有能估算時才有）
//   exright  除權但股利政策沒有細項（只知道那天除權）
export function parseEvents({ dividend = [], result = [], reduction = [] } = {}) {
  const events = [];
  const seen = new Set();
  const push = (e) => {
    const k = `${e.type}:${e.exDate}`;
    if (seen.has(k)) return;
    seen.add(k);
    events.push(e);
  };
  for (const r of dividend) {
    const ex = r.StockExDividendTradingDate;
    if (!isDate(ex)) continue;
    // FinMind 的配股欄位是「每股配幾元（面額 10 元）」：每千股配股數＝元 × 100
    const stockYuan = n(r.StockEarningsDistribution) + n(r.StockStatutorySurplus) + n(r.StockStatutorySurplusDistribution);
    if (stockYuan > 0) push({ type: 'stock', exDate: ex, perThousand: stockYuan * 100, price: null });
    // 現增認購率是百分比：每千股可認股數＝率 × 10
    const rate = n(r.CashIncreaseSubscriptionRate);
    if (rate > 0) push({ type: 'rights', exDate: ex, perThousand: rate * 10, price: n(r.CashIncreaseSubscriptionpRrice ?? r.CashIncreaseSubscriptionPrice) || null });
  }
  for (const r of reduction) {
    if (!isDate(r.date)) continue;
    const reason = String(r.ReasonforCapitalReduction ?? '');
    const refund = /refund|退還|現金/i.test(reason);
    const loss = /loss|deficit|虧損/i.test(reason);
    const close = n(r.ClosingPriceonTheLastTradingDay), ref = n(r.PostReductionReferencePrice);
    // 單純彌補虧損：股價 × 剩下股數不變 → 每千股約剩 1000 × 減資前收盤 ÷ 恢復買賣參考價
    const perThousand = !refund && close > 0 && ref > close ? (1000 * close) / ref : null;
    push({ type: 'reduction', exDate: r.date, perThousand, price: null, reason: refund ? '退還股款' : loss ? '彌補虧損' : reason || '原因未列' });
  }
  // 除權息結果有「權」、但前後 5 天內股利政策沒有對應的配股或現增 → 只知道有除權
  const stockLike = events.filter((e) => e.type === 'stock' || e.type === 'rights').map((e) => Date.parse(e.exDate));
  for (const r of result) {
    if (!isDate(r.date) || !String(r.stock_or_cache_dividend ?? '').includes('權')) continue;
    const t = Date.parse(r.date);
    if (stockLike.some((x) => Math.abs(x - t) <= 5 * DAY)) continue;
    push({ type: 'exright', exDate: r.date, perThousand: null, price: null });
  }
  return events.sort((a, b) => a.exDate.localeCompare(b.exDate));
}

// ---------- 持股 → 要檢查的範圍 ----------

// lots：loadAllHoldings 回傳的 lots；sync：同一個回傳的 sync（有券商來源時才有）
// 回傳每檔 { id, name, shares, datedLots, start, startFrom, costUnknown, broker }
//   broker：{ source, label, reported, lotSum }（成本基準各批合計和券商回報的股數，用來說明對不上的原因）
export function holdingsForCheck(lots = [], sync = null, today = taipeiToday()) {
  const map = new Map();
  const get = (id) => {
    if (!map.has(id)) map.set(id, { id, name: null, shares: 0, datedLots: [], costUnknown: false, broker: [] });
    return map.get(id);
  };
  for (const l of lots) {
    const h = get(l.id);
    h.shares += l.shares;
    if (l.name && !h.name) h.name = l.name;
    if (!Number.isFinite(l.cost)) h.costUnknown = true;
    if (isDate(l.date) && (l.source ?? 'manual') === 'manual') h.datedLots.push({ date: l.date, shares: l.shares });
  }
  for (const [src, s] of Object.entries(sync ?? {})) {
    const reported = s.positions ?? {};
    const base = s.costBase ?? [];
    for (const id of Object.keys(reported)) {
      if (!map.has(id)) continue;
      const h = map.get(id);
      const mine = base.filter((l) => l.id === id);
      for (const l of mine) if (isDate(l.date)) h.datedLots.push({ date: l.date, shares: l.shares });
      h.broker.push({ source: src, label: s.label ?? src, reported: reported[id], lotSum: mine.length ? mine.reduce((t, l) => t + l.shares, 0) : null });
    }
  }
  const out = [];
  for (const h of map.values()) {
    const first = h.datedLots.map((l) => l.date).sort()[0];
    out.push({ ...h, start: first ?? addDays(today, -DEFAULT_LOOKBACK_DAYS), startFrom: first ? 'lots' : 'default' });
  }
  return out;
}

// ---------- 單一持股的判斷與文字 ----------

const TYPE_LABEL = { rights: '現增', stock: '配股', reduction: '減資', exright: '除權' };

// 除權前一天收盤時持有的股數：有日期的各批加總（日期早於除權日）；都沒有日期就用目前股數
function sharesBefore(h, exDate) {
  if (!h.datedLots.length) return h.shares;
  return h.datedLots.filter((l) => l.date < exDate).reduce((t, l) => t + l.shares, 0);
}

function describe(e, held, upcoming) {
  const when = upcoming ? `${e.exDate} 將` : `${e.exDate} `;
  const x = { ...e, label: TYPE_LABEL[e.type], upcoming, heldShares: held, expected: null };
  if (e.type === 'rights') {
    x.expected = held > 0 ? Math.floor((held * e.perThousand) / 1000) : null;
    x.text = `${when}有現增除權（每千股約可認 ${fmtRate(e.perThousand)} 股${e.price ? `、認購價 ${fmt(e.price)} 元` : ''}）`;
    x.estimate = x.expected ? `以當時 ${fmt(held)} 股估算，約可認 ${fmt(x.expected)} 股` : '';
    x.hint = upcoming
      ? '除權前一天收盤還持有就能認購；認購股票撥入後，請另外加一批成本，日期填撥入日、成本填認購價'
      : `如果多出了股數，請另外加一批成本，日期填撥入日${e.price ? `、每股成本填認購價 ${fmt(e.price)} 元` : '、每股成本填認購價'}`;
  } else if (e.type === 'stock') {
    x.expected = held > 0 ? Math.floor((held * e.perThousand) / 1000) : null;
    x.text = `${when}除權配股（每千股配 ${fmtRate(e.perThousand)} 股）`;
    x.estimate = x.expected ? `應配股數 ＝ 持股 ${fmt(held)} 股 × ${fmtRate(e.perThousand)}‰ ≈ ${fmt(x.expected)} 股` : '';
    x.hint = '配股沒有買進成本：可以把配股前那幾批的股數加上配到的股數、每股成本按比例調低（總成本不變）';
  } else if (e.type === 'reduction') {
    const left = e.perThousand && held > 0 ? Math.round((held * e.perThousand) / 1000) : null;
    x.expected = left != null ? left - held : null; // 股數變化（負數）
    x.text = `${when}減資後恢復買賣（${e.reason}${e.perThousand ? `，每千股約剩 ${fmt(e.perThousand)} 股` : ''}）`;
    x.estimate = left != null ? `以當時 ${fmt(held)} 股估算，減資後約剩 ${fmt(left)} 股（依參考價推算，以公告為準）` : '';
    x.hint = '減資後股數變少：請把各批股數依比例調低、每股成本相對調高（總成本不變）';
  } else {
    x.text = `${when}有除權（資料沒有細項，可能是配股或現增，請查公司公告）`;
    x.estimate = '';
    x.hint = '如果股數有變，請依公告調整各批成本';
  }
  return x;
}

// h：holdingsForCheck 的一檔；events：parseEvents 的結果
// 回傳 null（沒有相關事件，且股數對得上）或 { id, name, level, events, mismatch, reasons, summary }
export function analyzeHolding(h, events, today = taipeiToday()) {
  const horizon = addDays(today, UPCOMING_DAYS);
  const relevant = events.filter((e) => e.exDate > h.start && e.exDate <= horizon)
    .map((e) => describe(e, sharesBefore(h, e.exDate), e.exDate > today))
    .filter((e) => e.upcoming || e.heldShares > 0);

  // 成本算得出來時，成本基準和券商股數的差額是之後的成交（帳本已經對上），不算對不上
  const off = h.costUnknown ? h.broker.filter((b) => b.lotSum != null && b.lotSum !== b.reported) : [];
  const mismatch = h.costUnknown
    ? {
        costUnknown: h.costUnknown,
        diffs: off.map((b) => ({ source: b.source, label: b.label, reported: b.reported, lotSum: b.lotSum, diff: b.reported - b.lotSum })),
      }
    : null;
  if (!relevant.length && !mismatch) return null;
  if (!relevant.length && mismatch && !off.length) return null; // 只是成本待確認、又沒有任何除權事件：交給原本的提示

  // 股數差額和某個事件估算的股數相近 → 指出最可能的原因
  for (const d of mismatch?.diffs ?? []) {
    const hit = relevant.find((e) => !e.upcoming && e.expected != null && Math.abs(d.diff - e.expected) <= Math.max(1, Math.abs(e.expected) * 0.03));
    if (hit) d.likely = { type: hit.type, exDate: hit.exDate, label: hit.label };
  }
  const reasons = mismatch ? ['現增', '配股', '減資'] : [];
  let summary;
  if (mismatch) {
    const d = mismatch.diffs[0];
    const head = d
      ? `各批合計 ${fmt(d.lotSum)} 股，${d.label}回報 ${fmt(d.reported)} 股（${d.diff > 0 ? '多' : '少'} ${fmt(Math.abs(d.diff))} 股）`
      : '這檔標「成本待確認」';
    const why = d?.likely
      ? `差額和 ${d.likely.exDate} ${d.likely.label}估算的股數相近，很可能就是這個原因`
      : '可能原因：現增股撥入、配股、減資（集保直接撥入的股數不會出現在成交紀錄）';
    summary = `${head}。${why}`;
  } else {
    summary = relevant.some((e) => !e.upcoming) ? '持有期間碰到除權事件，股數可能有變' : '即將除權，股數可能會變';
  }
  return {
    id: h.id, name: h.name, level: mismatch ? 'warn' : 'info',
    start: h.start, startFrom: h.startFrom, mismatch, reasons, summary, events: relevant,
  };
}

// ---------- 抓資料（有網路的部分） ----------

// 股利政策（TaiwanStockDividend）的原始資料：除權事件提醒和 lib/dividends.mjs（已領現金股利）共用這支抓法。
// 不另外快取，由呼叫端各自用 cached() 包起來（快取內容的欄位不同）。
export async function fetchDividendPolicy(id, from, { finmind }) {
  return (await finmind('TaiwanStockDividend', { data_id: id, start_date: from })) ?? [];
}

// 回傳某檔從 startDate 那年 1 月 1 日起的三份原始資料；三份都失敗才丟錯
export async function fetchRawEvents(id, startDate, { finmind, cached }) {
  const year = startDate.slice(0, 4);
  const from = `${year}-01-01`;
  return cached(`corp-${id}-${year}`, CACHE_TTL, async () => {
    const pick = async (ds) => (await finmind(ds, { data_id: id, start_date: from })) ?? [];
    const [dividend, result, reduction] = await Promise.allSettled([
      fetchDividendPolicy(id, from, { finmind }), pick('TaiwanStockDividendResult'), pick('TaiwanStockCapitalReductionReferencePrice'),
    ]);
    const all = [dividend, result, reduction];
    if (all.every((r) => r.status === 'rejected')) throw dividend.reason;
    const val = (r) => (r.status === 'fulfilled' ? r.value : []);
    return {
      // 只留判斷要用的欄位，快取小一點
      dividend: val(dividend).map((r) => ({
        date: r.date, StockExDividendTradingDate: r.StockExDividendTradingDate,
        StockEarningsDistribution: r.StockEarningsDistribution, StockStatutorySurplus: r.StockStatutorySurplus,
        CashIncreaseSubscriptionRate: r.CashIncreaseSubscriptionRate, CashIncreaseSubscriptionpRrice: r.CashIncreaseSubscriptionpRrice,
      })),
      result: val(result).map((r) => ({ date: r.date, stock_or_cache_dividend: r.stock_or_cache_dividend })),
      reduction: val(reduction).map((r) => ({
        date: r.date, ReasonforCapitalReduction: r.ReasonforCapitalReduction,
        ClosingPriceonTheLastTradingDay: r.ClosingPriceonTheLastTradingDay, PostReductionReferencePrice: r.PostReductionReferencePrice,
      })),
      partial: all.some((r) => r.status === 'rejected'),
    };
  });
}

// 全部持股：回傳 { asOf, items, failed }
//   fetchRaw(id, startDate) → { dividend, result, reduction }（測試時換成假資料）
export async function corporateActions(lots, sync, { today = taipeiToday(), fetchRaw, concurrency = 3 } = {}) {
  const list = holdingsForCheck(lots, sync, today);
  const items = [];
  const failed = [];
  let i = 0;
  const worker = async () => {
    while (i < list.length) {
      const h = list[i++];
      let events = [];
      try {
        events = parseEvents(await fetchRaw(h.id, h.start));
      } catch {
        failed.push(h.id);
        continue;
      }
      const r = analyzeHolding(h, events, today);
      if (r) items.push(r);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
  items.sort((a, b) => (a.level === b.level ? a.id.localeCompare(b.id) : a.level === 'warn' ? -1 : 1));
  return { asOf: today, items, failed: failed.sort() };
}
