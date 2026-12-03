// 把各來源組成前端一次要用的資料
import * as src from './sources.mjs';
import { buildIntl } from './intl.mjs';
// 訊號計算和前端（公開版在瀏覽器算自選股訊號）共用同一份程式
import { signalsFor, sortSignals } from '../public/signals.js';

export { signalsFor };

// 自選股訊號：抓每檔個股日線算訊號，抓不到或資料太短的略過
export async function buildSignals(watchlist, nameOf = {}) {
  const hists = await Promise.all(watchlist.map(async (id) => { try { return await src.stockHistory(id); } catch (e) { console.warn('[snapshot]', e.message); return null; } }));
  return sortSignals(hists.filter(Boolean).map((h) => signalsFor(h, nameOf[h.id] ?? h.id)).filter(Boolean));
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
  const signals = await buildSignals(watchlist ?? [], nameOf);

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
