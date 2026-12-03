// 把各來源組成前端一次要用的資料
import * as src from './sources.mjs';
import { buildIntl } from './intl.mjs';

const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
const ma = (arr, n, i = arr.length - 1) => (i + 1 >= n ? avg(arr.slice(i + 1 - n, i + 1)) : NaN);

// 連續幾天淨買超（>0 為連買天數，<0 為連賣天數）
function streak(series) {
  let n = 0;
  for (let i = series.length - 1; i >= 0; i--) {
    const v = series[i];
    if (v === 0) break;
    if (n === 0) n = v > 0 ? 1 : -1;
    else if ((v > 0) === (n > 0)) n += n > 0 ? 1 : -1;
    else break;
  }
  return n;
}

export function signalsFor(hist, name) {
  const c = hist.candles;
  if (c.length < 25) return null;
  const closes = c.map((x) => x.close);
  const vols = c.map((x) => x.volume);
  const last = c[c.length - 1];
  const prev = c[c.length - 2];
  const ma5 = ma(closes, 5), ma20 = ma(closes, 20), ma60 = ma(closes, 60);
  const vol5 = avg(vols.slice(-6, -1));
  const high20 = Math.max(...closes.slice(-21, -1));
  const fStreak = streak(hist.inst.map((d) => d.foreign));
  const tStreak = streak(hist.inst.map((d) => d.trust));
  const checks = {
    aboveMa20: last.close > ma20,
    maBull: ma5 > ma20 && ma20 > ma60,
    volSurge: last.volume > vol5 * 1.5,
    breakout20: last.close > high20,
    foreignBuy3: fStreak >= 3,
    trustBuy3: tStreak >= 3,
  };
  const score = Object.values(checks).filter(Boolean).length;
  return {
    id: hist.id, name, date: last.date, close: last.close,
    pct: prev ? +(((last.close - prev.close) / prev.close) * 100).toFixed(2) : 0,
    ma5: +ma5.toFixed(2), ma20: +ma20.toFixed(2), ma60: +ma60.toFixed(2),
    volRatio: +(last.volume / vol5).toFixed(2),
    foreignStreak: fStreak, trustStreak: tStreak,
    foreignToday: hist.inst.at(-1)?.foreign ?? 0,
    checks, score,
    spark: closes.slice(-40),
  };
}

export async function buildSnapshot(watchlist) {
  const settled = async (p) => { try { return await p; } catch (e) { console.warn('[snapshot]', e.message); return null; } };
  const [taiex, tpex, usd, inst, margin, quotes, inds] = await Promise.all([
    settled(src.indexHistory('TAIEX')),
    settled(src.indexHistory('TPEx')),
    settled(src.usdTwd()),
    settled(src.marketInstitutional()),
    settled(src.marketMargin()),
    settled(src.marketQuotes()),
    settled(src.industries()),
  ]);

  const stocks = quotes?.stocks ?? [];
  // 國際連動和下面的個股資料一起抓，不互相等待
  const intlP = settled(buildIntl({ taiex, usd, quotes }));
  const t86 = quotes?.twseDate ? await settled(src.twseInstitutional(quotes.twseDate)) : null;
  const ind = inds ?? {};
  const nameOf = Object.fromEntries(stocks.map((s) => [s.id, s.name]));

  // 漲跌家數與分佈
  const traded = stocks.filter((s) => s.volume > 0);
  const breadth = {
    up: traded.filter((s) => s.change > 0).length,
    down: traded.filter((s) => s.change < 0).length,
    flat: traded.filter((s) => s.change === 0).length,
    limitUp: traded.filter((s) => s.pct >= 9.5).length,
    limitDown: traded.filter((s) => s.pct <= -9.5).length,
  };
  const bins = Array.from({ length: 21 }, (_, i) => ({ from: -10 + i, count: 0 }));
  for (const s of traded) bins[Math.max(0, Math.min(20, Math.floor(s.pct) + 10))].count++;

  // 產業：成交值加權漲跌幅
  const indAgg = new Map();
  for (const s of traded) {
    const name = ind[s.id] ?? '其他';
    const a = indAgg.get(name) ?? { name, value: 0, w: 0, count: 0, up: 0 };
    a.value += s.value; a.w += s.pct * s.value; a.count++; if (s.change > 0) a.up++;
    indAgg.set(name, a);
  }
  const industries = [...indAgg.values()]
    .filter((a) => a.count >= 3)
    .map((a) => ({ name: a.name, value: a.value, pct: +(a.w / a.value || 0).toFixed(2), count: a.count, upRatio: +(a.up / a.count).toFixed(2) }))
    .sort((a, b) => b.value - a.value);

  // 外資買賣超排行（上市，換算金額）
  const closeOf = Object.fromEntries(stocks.map((s) => [s.id, s.close]));
  const foreignRank = t86
    ? Object.entries(t86).map(([id, v]) => ({ id, name: nameOf[id] ?? id, shares: v.foreign, amount: v.foreign * (closeOf[id] ?? 0), trust: v.trust }))
    : [];
  foreignRank.sort((a, b) => b.amount - a.amount);

  // 自選股訊號
  const hists = await Promise.all(watchlist.map((id) => settled(src.stockHistory(id))));
  const signals = hists.filter(Boolean).map((h) => signalsFor(h, nameOf[h.id] ?? h.id)).filter(Boolean)
    .sort((a, b) => b.score - a.score || b.pct - a.pct);

  // 異常量價：成交值 > 3 億且漲跌幅絕對值最大
  const movers = traded.filter((s) => s.value > 3e8).sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct)).slice(0, 12)
    .map(({ id, name, pct, close, value }) => ({ id, name, pct, close, value, industry: ind[id] ?? '其他' }));

  return {
    generatedAt: new Date().toISOString(),
    dates: { twse: quotes?.twseDate ?? null, tpex: quotes?.tpexDate ?? null, index: taiex?.at(-1)?.date ?? null },
    taiex: taiex?.slice(-120) ?? [],
    tpex: tpex?.slice(-120) ?? [],
    usd: usd ?? [],
    inst: inst?.slice(-20) ?? [],
    margin: margin?.slice(-40) ?? [],
    breadth, bins, industries,
    totalValue: traded.reduce((s, x) => s + x.value, 0),
    stocks: traded.map((s) => [s.id, s.name, ind[s.id] ?? '其他', s.pct, s.value, s.close]),
    foreignTop: foreignRank.slice(0, 10),
    foreignBottom: foreignRank.slice(-10).reverse(),
    movers,
    signals,
    intl: await intlP,
  };
}
