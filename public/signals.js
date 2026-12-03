// 自選股訊號：本機 server（lib/snapshot.mjs）和瀏覽器（公開版，用 data/stock/<代號>.json）共用同一份計算，結果才會一致。
// 這個檔案會被瀏覽器直接載入，不能 import 任何 Node 模組。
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

// 排序：分數高的在前，同分看漲跌幅
export const sortSignals = (list) => list.sort((a, b) => b.score - a.score || b.pct - a.pct);
