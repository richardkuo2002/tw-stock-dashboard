// 國際連動：把美股、債市、匯率、亞股、台指期整理成前端「國際連動」面板要用的資料。
// 每一項都附上資料日期與時區，美股日期是美國當地交易日，不是台灣日期。
import * as src from './sources.mjs';

const settled = async (p) => { try { return await p; } catch (e) { console.warn('[intl]', e.message); return null; } };
const r2 = (v, d = 2) => (Number.isFinite(v) ? +v.toFixed(d) : null);

// 依日期排序的 [{date, close}] → 卡片資料
function card(meta, rows, extra = {}) {
  if (!rows?.length) return null;
  const last = rows.at(-1), prev = rows.at(-2);
  const change = prev ? last.close - prev.close : null;
  return {
    ...meta,
    date: last.date,
    prevDate: prev?.date ?? null,
    value: last.close,
    change: r2(change, 4),
    pct: prev ? r2((change / prev.close) * 100) : null,
    spark: rows.slice(-40).map((r) => r.close),
    ...extra,
  };
}

// 小於等於某日期的最後一筆
function lastOnOrBefore(rows, date) {
  let lo = 0, hi = rows.length - 1, ans = null;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (rows[m].date <= date) { ans = rows[m]; lo = m + 1; } else hi = m - 1; }
  return ans;
}

function pearson(xs, ys) {
  const n = xs.length; if (n < 3) return null;
  const mx = xs.reduce((s, x) => s + x, 0) / n, my = ys.reduce((s, y) => s + y, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return sxx && syy ? { r: r2(sxy / Math.sqrt(sxx * syy), 3), slope: r2(sxy / sxx, 3), icpt: r2(my - (sxy / sxx) * mx, 3) } : null;
}

// 隔夜美股 → 隔天台股：每個台股交易日 T 配上「T 之前最後一個美股交易日」的漲跌；
// 若那個美股交易日已經配過前一個台股日（例如美股休市），就跳過，確保一對一。
function overnight(us, taiex, n = 60) {
  if (!us?.length || !taiex?.length) return null;
  const usPct = us.slice(1).map((r, i) => ({ date: r.date, pct: ((r.close - us[i].close) / us[i].close) * 100 }));
  const twPct = taiex.slice(1).map((r, i) => ({ date: r.date, pct: ((r.close - taiex[i].close) / taiex[i].close) * 100 }));
  const pairs = [];
  let used = null;
  for (const t of twPct) {
    let u = null;
    for (let i = usPct.length - 1; i >= 0; i--) if (usPct[i].date < t.date) { u = usPct[i]; break; }
    if (!u || u.date === used) continue;
    // 美股那天跟台股那天之間不能隔太久（避免資料缺口配錯）
    if ((Date.parse(t.date) - Date.parse(u.date)) / 86400_000 > 5) continue;
    used = u.date;
    pairs.push({ us: u.date, tw: t.date, x: r2(u.pct), y: r2(t.pct) });
  }
  const p = pairs.slice(-n);
  const stat = (arr) => {
    if (arr.length < 5) return null;
    const fit = pearson(arr.map((d) => d.x), arr.map((d) => d.y));
    const same = arr.filter((d) => Math.sign(d.x) === Math.sign(d.y) && d.x !== 0).length;
    return { n: arr.length, from: arr[0].tw, to: arr.at(-1).tw, usFrom: arr[0].us, usTo: arr.at(-1).us, ...fit, sameDir: r2(same / arr.length, 3) };
  };
  return { pairs: p, s20: stat(p.slice(-20)), s60: stat(p) };
}

export async function buildIntl({ taiex, usd, quotes }) {
  const [us, y10, fut, dxy, n225, ks11, h2330] = await Promise.all([
    settled(src.usDailyAll()),
    settled(src.us10y()),
    settled(src.taiexFutures()),
    settled(src.yahooDaily('DX-Y.NYB')),
    settled(src.yahooDaily('^N225')),
    settled(src.yahooDaily('^KS11')),
    settled(src.stockHistory('2330')),
  ]);
  const U = us ?? {};
  const FM = 'FinMind USStockPrice', YH = 'Yahoo Finance';
  const ET = 'America/New_York';

  const items = [
    card({ key: 'sox', name: '費城半導體', sym: 'SOX', group: 'us', tz: ET, source: FM, digits: 2 }, U['^SOX']),
    card({ key: 'nasdaq', name: '那斯達克', sym: 'IXIC', group: 'us', tz: ET, source: FM, digits: 2 }, U['^IXIC']),
    card({ key: 'spx', name: 'S&P 500', sym: 'SPX', group: 'us', tz: ET, source: FM, digits: 2 }, U['^GSPC']),
    card({ key: 'dji', name: '道瓊工業', sym: 'DJI', group: 'us', tz: ET, source: FM, digits: 2 }, U['^DJI']),
    card({ key: 'tsm', name: '台積電 ADR', sym: 'TSM', group: 'us', tz: ET, source: FM, digits: 2, unit: 'USD' }, U.TSM),
    card({ key: 'vix', name: 'VIX 恐慌指數', sym: 'VIX', group: 'risk', tz: ET, source: FM, digits: 2 }, U['^VIX']),
    card({ key: 'us10y', name: '美債 10 年', sym: 'US10Y', group: 'risk', tz: ET, source: 'FinMind GovernmentBondsYield', digits: 3, unit: '%', bp: true }, y10),
    card({ key: 'dxy', name: '美元指數', sym: 'DXY', group: 'risk', tz: dxy?.tz ?? ET, source: YH, digits: 2, live: dxy?.live, asOf: dxy?.asOf }, dxy?.rows),
    card({ key: 'n225', name: '日經 225', sym: 'N225', group: 'asia', tz: n225?.tz ?? 'Asia/Tokyo', source: YH, digits: 2, live: n225?.live, asOf: n225?.asOf }, n225?.rows),
    card({ key: 'kospi', name: '韓國綜合', sym: 'KOSPI', group: 'asia', tz: ks11?.tz ?? 'Asia/Seoul', source: YH, digits: 2, live: ks11?.live, asOf: ks11?.asOf }, ks11?.rows),
  ].filter(Boolean);

  // 台指期：日盤、夜盤（近月）
  let futures = null;
  if (fut?.day?.length) {
    const d = fut.day.at(-1);
    const tx = taiex?.find((r) => r.date === d.date);
    const n = fut.night.at(-1);
    // 夜盤 D 的開始時間＝D 之前最後一個日盤交易日 15:00
    const nightStart = n ? [...fut.day].reverse().find((r) => r.date < n.date)?.date ?? null : null;
    futures = {
      source: 'FinMind TaiwanFuturesDaily',
      day: { ...d, basis: tx ? r2(d.close - tx.close, 2) : null, spark: fut.day.slice(-40).map((r) => r.close) },
      night: n ? { ...n, start: nightStart, spark: fut.night.slice(-40).map((r) => r.close) } : null,
    };
  }

  // 台積電 ADR 溢價：ADR 收盤 × USD/TWD ÷ 5 股，對照同一天（或之前最近一天）的台股 2330 收盤
  let adr = null;
  const tsm = U.TSM, tw = h2330?.candles, fx = usd;
  if (tsm?.length && tw?.length && fx?.length) {
    const hist = tsm.slice(-40).map((a) => {
      const t = lastOnOrBefore(tw, a.date), f = lastOnOrBefore(fx, a.date);
      if (!t || !f) return null;
      const twd = (a.close * f.rate) / 5;
      return { date: a.date, twDate: t.date, fxDate: f.date, adr: a.close, rate: f.rate, adrTwd: r2(twd), tw: t.close, premium: r2((twd / t.close - 1) * 100) };
    }).filter(Boolean);
    if (hist.length) adr = { ...hist.at(-1), ratio: 5, spark: hist.map((h) => h.premium), source: 'FinMind USStockPrice / TaiwanStockPrice / TaiwanExchangeRate' };
  }

  return {
    items,
    futures,
    adr,
    overnight: overnight(U['^SOX'], taiex),
    twDate: quotes?.twseDate ?? taiex?.at(-1)?.date ?? null,
  };
}
