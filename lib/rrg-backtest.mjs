// 輪動回測引擎（規格：docs/specs/rrg-backtest.md 第 3、6 節）。純計算：不連網、不讀寫檔案，node 測試直接餵假資料。
//
// 輸入是 lib/history-long.mjs 的每日精簡資料（舊到新）、除權息參考價、產業分類（id → 產業）。
// 流程：
//   1. 個股含息日報酬（dailyReturn）、累積成長指數 G（沒成交的日子當 0%，停止交易＝停在最後收盤）
//   2. 產業指數：權重用「前一個交易日的近 20 日平均成交值」（避免用到當天才知道的成交值）
//   3. JdK RS-Ratio／RS-Momentum：直接用 lib/history.mjs 的 jdkRrg（和畫面上的輪動圖同一套公式與參數），基準是加權報酬指數
//   4. 象限確認（連續 confirm 天、離中心至少 minDist）→ 換象限事件
//   5. 規則 R1～R3 決定「第 t 天收盤後想持有哪些產業」，第 t+1 天收盤成交；R4 是事件研究
//   6. 模擬：每個產業買進前一天成交值最大的 5 檔等權持有；扣手續費、證交稅、滑價；算交易統計與淨值曲線
//
// 回測結果只描述歷史統計，不是買賣建議。
import { jdkRrg, PARAMS as HISTORY_PARAMS } from './history.mjs';
import { dailyReturn } from './history-long.mjs';

export const BT_PARAMS = {
  start: '2021-12-01',   // 統計從這天開始（之前的資料只拿來暖機）
  split: '2024-12-01',   // 樣本內／樣本外分界（前 3 年、後 2 年）
  feeRate: 0.001425,     // 手續費（買、賣各一次）
  feeDiscount: 1,        // 手續費折扣（1＝不打折，0.6＝6 折）
  taxRate: 0.003,        // 證交稅（賣出）
  slippage: 0,           // 每邊滑價
  basketSize: 5,         // 每個產業買幾檔
  weightDays: 20,        // 產業指數權重、選籃子用的平均成交值天數
  rebalanceDays: 5,      // R3 多久調整一次（交易日）
  topK: 3,               // R3 持有幾個產業
  horizons: [5, 10, 20, 60], // R4 持有天數
  confirms: [1, 2, 3],   // 象限要連續幾天才算數
  minDists: [0, 0.5],    // 離 (100, 100) 至少多遠才算數
  industryMinCount: HISTORY_PARAMS.industryMinCount,
  sampleEvery: 5,        // 淨值曲線每幾個交易日取一點（輸出用）
};

// 產業名稱合併（FinMind 有新舊兩種寫法）、不當成產業的分類
export const INDUSTRY_ALIAS = { 電子通路類: '電子通路業', 金融業: '金融保險', 農業科技: '農業科技業' };
export const NOT_INDUSTRY = new Set(['其他', '電子工業', '存託憑證', '所有證券', '創新板股票', '創新版股票']);
export const normalizeIndustry = (name) => {
  const n = INDUSTRY_ALIAS[name] ?? name;
  return !n || NOT_INDUSTRY.has(n) ? null : n;
};

export const RULES = {
  R1: '改善→領先 進場、離開領先 出場',
  R2: '落後→改善 進場、進入轉弱或掉回落後 出場',
  R3: '每 5 個交易日持有領先象限 x+y 最大的 3 個產業',
  R4: '事件研究：換象限後固定持有 5／10／20／60 日',
};
export const EVENTS = ['improving>leading', 'leading>weakening', 'weakening>lagging', 'lagging>improving'];

export const quadOf = (x, y) => (x >= 100 ? (y >= 100 ? 'leading' : 'weakening') : (y >= 100 ? 'improving' : 'lagging'));
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);
const quantile = (sorted, q) => {
  if (!sorted.length) return NaN;
  const p = (sorted.length - 1) * q, lo = Math.floor(p), hi = Math.ceil(p);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (p - lo);
};
const r4 = (x) => (Number.isFinite(x) ? +x.toFixed(4) : null);
const r2 = (x) => (Number.isFinite(x) ? +x.toFixed(2) : null);

// ---------- 1～3：面板資料 ----------

// days：[{ date, taiex, taiexTR, rows: [[id, mkt, open, close, chg, val], ...] }]（舊到新）
// exRef：Map(`${date} ${id}` → 參考價)；ind：{ id: 產業 }（現行分類）
export function buildPanel(days, { exRef = new Map(), ind = {}, P = BT_PARAMS } = {}) {
  const T = days.length;
  const dates = days.map((d) => d.date);
  const stocks = new Map();
  days.forEach((day, t) => {
    for (const [id, , open, close, chg, val] of day.rows) {
      let s = stocks.get(id);
      if (!s) {
        s = { id, close: new Float64Array(T).fill(NaN), chg: new Array(T).fill(null), val: new Float64Array(T), open: new Float64Array(T).fill(NaN) };
        stocks.set(id, s);
      }
      s.close[t] = close; s.chg[t] = chg; s.val[t] = val || 0; s.open[t] = open ?? NaN;
    }
  });
  for (const s of stocks.values()) {
    s.ret = new Float64Array(T).fill(NaN);
    s.G = new Float64Array(T).fill(NaN);   // 含息累積成長（第一次成交那天＝1）
    s.avgVal = new Float64Array(T);         // 到第 t 天為止（含）近 weightDays 天平均成交值（沒成交算 0）
    let prev = NaN, g = NaN, sum = 0;
    for (let t = 0; t < T; t++) {
      if (Number.isFinite(s.close[t])) {
        s.ret[t] = Number.isFinite(prev) ? dailyReturn({ close: s.close[t], chg: s.chg[t], prevClose: prev, exRef: exRef.get(`${dates[t]} ${s.id}`) }) : NaN;
        prev = s.close[t];
        g = Number.isFinite(g) ? g * (1 + (Number.isFinite(s.ret[t]) ? s.ret[t] : 0) / 100) : 1;
      }
      s.G[t] = g;
      sum += s.val[t] - (t >= P.weightDays ? s.val[t - P.weightDays] : 0);
      s.avgVal[t] = sum / Math.min(t + 1, P.weightDays);
    }
    s.ind = normalizeIndustry(ind[s.id]);
  }

  // 基準：加權報酬指數（缺的日子沿用價格指數的漲跌）
  const bench = new Float64Array(T);
  for (let t = 0; t < T; t++) {
    if (t === 0) { bench[t] = 100; continue; }
    const a = days[t].taiexTR, b = days[t - 1].taiexTR, c = days[t].taiex, d = days[t - 1].taiex;
    const r = a > 0 && b > 0 ? a / b : c > 0 && d > 0 ? c / d : 1;
    bench[t] = bench[t - 1] * r;
  }

  // 產業指數（權重＝前一天的 avgVal）
  const groups = new Map();
  for (const s of stocks.values()) if (s.ind) (groups.get(s.ind) ?? groups.set(s.ind, []).get(s.ind)).push(s);
  const industries = [];
  for (const [name, members] of groups) {
    if (members.length < P.industryMinCount) continue;
    const idx = new Float64Array(T);
    idx[0] = 100;
    for (let t = 1; t < T; t++) {
      let w = 0, sum = 0;
      for (const s of members) {
        const wt = s.avgVal[t - 1];
        if (wt > 0 && Number.isFinite(s.ret[t])) { w += wt; sum += wt * s.ret[t]; }
      }
      idx[t] = idx[t - 1] * (1 + (w > 0 ? sum / w / 100 : 0));
    }
    const { ratio, mom } = jdkRrg(Array.from(idx), Array.from(bench), HISTORY_PARAMS);
    industries.push({ name, members, idx, x: ratio, y: mom });
  }
  industries.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'));

  // 沒有產業分類的成交值比例（存活者偏差、分類缺漏的規模），依年份
  const unclassified = {};
  for (let t = 0; t < T; t++) {
    const y = dates[t].slice(0, 4);
    const u = (unclassified[y] ??= { all: 0, none: 0 });
    for (const s of stocks.values()) { u.all += s.val[t]; if (!s.ind) u.none += s.val[t]; }
  }
  const unclassifiedShare = Object.fromEntries(Object.entries(unclassified).map(([y, u]) => [y, u.all ? r4(u.none / u.all) : null]));

  return { dates, T, stocks, bench, industries, unclassifiedShare };
}

// ---------- 4：象限確認與事件 ----------

// 回傳每天確認後的象限（null＝還沒確定）與換象限事件 [{ t, from, to }]
export function confirmQuadrants(x, y, { confirm = 1, minDist = 0 } = {}) {
  const T = x.length;
  const raw = new Array(T).fill(null);
  for (let t = 0; t < T; t++) {
    if (Number.isFinite(x[t]) && Number.isFinite(y[t]) && Math.hypot(x[t] - 100, y[t] - 100) >= minDist) raw[t] = quadOf(x[t], y[t]);
  }
  const state = new Array(T).fill(null);
  const events = [];
  let cur = null;
  for (let t = 0; t < T; t++) {
    const q = raw[t];
    if (q && q !== cur && t + 1 >= confirm) {
      let ok = true;
      for (let k = t - confirm + 1; k <= t; k++) if (raw[k] !== q) { ok = false; break; }
      if (ok) {
        if (cur) events.push({ t, from: cur, to: q });
        cur = q;
      }
    }
    state[t] = cur;
  }
  return { state, events };
}

// ---------- 5：規則 → 每天收盤後想持有的產業 ----------

// 回傳 targets[t]：Set（產業索引），第 t 天收盤後決定、第 t+1 天收盤成交。startIdx 以前一律空手。
export function ruleTargets(rule, panel, sig, { startIdx = 0, P = BT_PARAMS } = {}) {
  const { T, industries } = panel;
  const targets = Array.from({ length: T }, () => new Set());
  if (rule === 'R1' || rule === 'R2') {
    const enter = rule === 'R1' ? (e) => e.from === 'improving' && e.to === 'leading' : (e) => e.from === 'lagging' && e.to === 'improving';
    const exit = rule === 'R1' ? (e) => e.from === 'leading' : (e) => e.to === 'weakening' || e.to === 'lagging';
    industries.forEach((_, i) => {
      const evAt = new Map(sig[i].events.map((e) => [e.t, e]));
      let holding = false;
      for (let t = 0; t < T; t++) {
        const e = evAt.get(t);
        if (e && t >= startIdx) {
          if (!holding && enter(e)) holding = true;
          else if (holding && exit(e)) holding = false;
        }
        if (holding) targets[t].add(i);
      }
    });
  } else if (rule === 'R3') {
    let cur = new Set();
    for (let t = startIdx; t < T; t++) {
      if ((t - startIdx) % P.rebalanceDays === 0) {
        const lead = industries.map((ind, i) => ({ i, s: ind.x[t] + ind.y[t] })).filter(({ i, s }) => sig[i].state[t] === 'leading' && Number.isFinite(s));
        lead.sort((a, b) => b.s - a.s);
        cur = new Set(lead.slice(0, P.topK).map((d) => d.i));
      }
      targets[t] = new Set(cur);
    }
  } else throw new Error(`未知規則 ${rule}`);
  return targets;
}

// ---------- 6：模擬 ----------

export const costs = (P = BT_PARAMS) => ({
  buy: P.feeRate * P.feeDiscount + P.slippage,
  sell: P.feeRate * P.feeDiscount + P.taxRate + P.slippage,
});

// 第 t 天（訊號日）收盤後選籃子：近 weightDays 天平均成交值最大、而且第 e 天（成交日）有成交的 basketSize 檔
export function pickBasket(ind, t, e, P = BT_PARAMS) {
  return ind.members
    .filter((s) => s.avgVal[t] > 0 && Number.isFinite(s.close[e]))
    .sort((a, b) => b.avgVal[t] - a.avgVal[t])
    .slice(0, P.basketSize);
}
const basketGrowth = (basket, e, t) => mean(basket.map((s) => s.G[t] / s.G[e]));

export function simulate(panel, targets, { startIdx = 0, P = BT_PARAMS } = {}) {
  const { T, industries, bench, dates } = panel;
  const c = costs(P);
  const open = new Map(); // 產業索引 → { e, sigT, basket }
  const trades = [];
  const eq = new Float64Array(T).fill(NaN), eqIdx = new Float64Array(T).fill(NaN);
  eq[startIdx] = 1; eqIdx[startIdx] = 1;
  let exposed = 0;
  for (let t = startIdx + 1; t < T; t++) {
    // 1) 第 t 天的報酬：持有中（e < t）的部位
    let r = 0, ri = 0, n = 0;
    for (const [i, pos] of open) {
      if (pos.e >= t) continue;
      r += basketGrowth(pos.basket, pos.e, t) / basketGrowth(pos.basket, pos.e, t - 1) - 1;
      ri += industries[i].idx[t] / industries[i].idx[t - 1] - 1;
      n++;
    }
    const held = n;
    if (n) { r /= n; ri /= n; exposed++; }
    // 2) 第 t 天收盤成交：依第 t−1 天的訊號調整
    const want = targets[t - 1];
    let cost = 0;
    const exits = [...open.keys()].filter((i) => !want.has(i));
    for (const i of exits) {
      const pos = open.get(i);
      cost += c.sell / Math.max(1, held);
      trades.push(closeTrade(panel, i, pos, t, c));
      open.delete(i);
    }
    const entries = [...want].filter((i) => !open.has(i));
    for (const i of entries) {
      const basket = pickBasket(industries[i], t - 1, t, P);
      if (!basket.length) continue;
      open.set(i, { e: t, sigT: t - 1, basket });
    }
    const after = open.size;
    if (entries.length && after) cost += (c.buy * entries.filter((i) => open.has(i)).length) / after;
    eq[t] = eq[t - 1] * (1 + r) * (1 - cost);
    eqIdx[t] = eqIdx[t - 1] * (1 + ri) * (1 - cost);
  }
  for (const [i, pos] of open) trades.push({ ...closeTrade(panel, i, pos, T - 1, c), open: true });
  trades.sort((a, b) => a.in.localeCompare(b.in) || a.ind.localeCompare(b.ind));
  const days = T - 1 - startIdx;
  return { trades, eq, eqIdx, exposure: days > 0 ? exposed / days : 0, benchRef: bench, dates };
}

function closeTrade(panel, i, pos, out, c) {
  const { industries, bench, dates } = panel;
  const ind = industries[i];
  const gross = basketGrowth(pos.basket, pos.e, out) - 1;
  const net = ((1 + gross) * (1 - c.sell)) / (1 + c.buy) - 1;
  const idxRet = ind.idx[out] / ind.idx[pos.e] - 1;
  const benchRet = bench[out] / bench[pos.e] - 1;
  return {
    ind: ind.name, sig: dates[pos.sigT], in: dates[pos.e], out: dates[out], days: out - pos.e,
    ret: net, idxRet, bench: benchRet, excess: net - benchRet, idxExcess: idxRet - benchRet,
    stocks: pos.basket.map((s) => s.id),
  };
}

// ---------- 統計 ----------

export function tradeStats(trades) {
  const closed = trades.filter((tr) => !tr.open);
  const rets = closed.map((tr) => tr.ret).sort((a, b) => a - b);
  return {
    trades: closed.length,
    open: trades.length - closed.length,
    avgDays: r2(mean(closed.map((tr) => tr.days))),
    winRate: r4(closed.length ? closed.filter((tr) => tr.ret > 0).length / closed.length : NaN),
    excessWinRate: r4(closed.length ? closed.filter((tr) => tr.excess > 0).length / closed.length : NaN),
    meanRet: r4(mean(rets)),
    medianRet: r4(quantile(rets, 0.5)),
    meanExcess: r4(mean(closed.map((tr) => tr.excess))),
    idxMeanRet: r4(mean(closed.map((tr) => tr.idxRet))),
    idxMeanExcess: r4(mean(closed.map((tr) => tr.idxExcess))),
  };
}

// 淨值序列（從 startIdx 起有值）→ 總報酬、年化、波動、最大回撤
export function equityStats(eq, from = 0, to = eq.length - 1) {
  const v = Array.from(eq.slice(from, to + 1)).filter(Number.isFinite);
  if (v.length < 2) return { totalRet: null, cagr: null, vol: null, maxDD: null, maxDDDays: null };
  const rets = v.slice(1).map((x, i) => x / v[i] - 1);
  const m = mean(rets);
  const sd = Math.sqrt(rets.reduce((s, x) => s + (x - m) ** 2, 0) / Math.max(1, rets.length - 1));
  let peak = v[0], maxDD = 0, ddStart = 0, longest = 0;
  v.forEach((x, i) => {
    if (x >= peak) { peak = x; ddStart = i; }
    maxDD = Math.min(maxDD, x / peak - 1);
    longest = Math.max(longest, i - ddStart);
  });
  const years = rets.length / 252;
  return {
    totalRet: r4(v.at(-1) / v[0] - 1),
    cagr: r4((v.at(-1) / v[0]) ** (1 / years) - 1),
    vol: r4(sd * Math.sqrt(252)),
    maxDD: r4(maxDD),
    maxDDDays: longest,
  };
}

function byYear(trades, eq, bench, dates, startIdx) {
  const years = [...new Set(dates.slice(startIdx).map((d) => d.slice(0, 4)))];
  return years.map((year) => {
    const ts = trades.filter((tr) => tr.sig.startsWith(year));
    const idx = dates.map((d, t) => (t >= startIdx && d.startsWith(year) ? t : -1)).filter((t) => t >= 0);
    const a = Math.max(startIdx, idx[0] - 1), b = idx.at(-1);
    const s = tradeStats(ts);
    return { year, trades: s.trades, winRate: s.winRate, meanExcess: s.meanExcess, stratRet: r4(eq[b] / eq[a] - 1), benchRet: r4(bench[b] / bench[a] - 1) };
  });
}

function byIndustry(trades) {
  const g = new Map();
  for (const tr of trades) (g.get(tr.ind) ?? g.set(tr.ind, []).get(tr.ind)).push(tr);
  return [...g].map(([name, ts]) => {
    const s = tradeStats(ts);
    return { name, trades: s.trades, winRate: s.winRate, meanRet: s.meanRet, meanExcess: s.meanExcess };
  }).sort((a, b) => b.trades - a.trades || a.name.localeCompare(b.name, 'zh-Hant'));
}

// R4：每種換象限事件 × 每種持有天數，看產業指數相對基準的超額報酬（第 t+1 天收盤進、再過 h 天收盤出）
// ew（選填）：所有產業等權的淨值，有的話另外算相對等權的超額（ewMean、ewWinRate），扣掉「大盤被少數大型股帶著走」的影響
export function eventStudy(panel, sig, { startIdx = 0, P = BT_PARAMS, ew = null } = {}) {
  const { T, industries, bench } = panel;
  const rows = [];
  for (const ev of EVENTS) {
    const [from, to] = ev.split('>');
    for (const h of P.horizons) {
      const ex = [], exEw = [];
      industries.forEach((ind, i) => {
        for (const e of sig[i].events) {
          if (e.t < startIdx || e.from !== from || e.to !== to) continue;
          const a = e.t + 1, b = a + h;
          if (b >= T) continue;
          ex.push(ind.idx[b] / ind.idx[a] - bench[b] / bench[a]);
          if (ew) exEw.push(ind.idx[b] / ind.idx[a] - ew[b] / ew[a]);
        }
      });
      ex.sort((x, y) => x - y);
      const win = (a) => r4(a.length ? a.filter((x) => x > 0).length / a.length : NaN);
      rows.push({
        event: ev, h, n: ex.length, mean: r4(mean(ex)), median: r4(quantile(ex, 0.5)),
        p25: r4(quantile(ex, 0.25)), p75: r4(quantile(ex, 0.75)), winRate: win(ex),
        ...(ew ? { ewMean: r4(mean(exEw)), ewWinRate: win(exEw) } : {}),
      });
    }
  }
  return rows;
}

// ---------- 全部跑一遍 ----------

export function runBacktest(days, { exRef, ind, P = BT_PARAMS, generatedAt = new Date().toISOString() } = {}) {
  const panel = buildPanel(days, { exRef, ind, P });
  const { dates, T, industries, bench } = panel;
  // 統計起點：start 以後、而且至少一個產業的 RRG 已經算得出來
  const firstValid = Math.min(...industries.map((ind) => ind.x.findIndex((v, t) => Number.isFinite(v) && Number.isFinite(ind.y[t]))).filter((t) => t >= 0));
  let startIdx = dates.findIndex((d) => d >= P.start);
  if (startIdx < 0 || !Number.isFinite(firstValid)) throw new Error('資料不足：沒有可以回測的日期');
  startIdx = Math.max(startIdx, firstValid);
  const splitIdx = dates.findIndex((d) => d >= P.split);
  const sample = (t) => (t - startIdx) % P.sampleEvery === 0 || t === T - 1;
  const sampleIdx = dates.map((_, t) => t).filter((t) => t >= startIdx && sample(t));
  const pick = (arr) => sampleIdx.map((t) => r4(arr[t]));

  // 對照組：所有產業等權（產業指數，每天再平衡，不扣成本）
  const ew = new Float64Array(T).fill(NaN);
  ew[startIdx] = 1;
  for (let t = startIdx + 1; t < T; t++) ew[t] = ew[t - 1] * (1 + mean(industries.map((ind) => ind.idx[t] / ind.idx[t - 1] - 1)));
  const benchEq = Float64Array.from(bench, (v) => v / bench[startIdx]);

  const variants = [];
  const events = [];
  for (const confirm of P.confirms) {
    for (const minDist of P.minDists) {
      const sig = industries.map((ind) => confirmQuadrants(ind.x, ind.y, { confirm, minDist }));
      events.push({ confirm, minDist, rows: eventStudy(panel, sig, { startIdx, P, ew }) });
      for (const rule of ['R1', 'R2', 'R3']) {
        const targets = ruleTargets(rule, panel, sig, { startIdx, P });
        const sim = simulate(panel, targets, { startIdx, P });
        // 同一組訊號、完全不算交易成本：用來看「規則本身」有沒有東西，還是被成本吃掉
        const free = simulate(panel, targets, { startIdx, P: { ...P, feeRate: 0, taxRate: 0, slippage: 0 } });
        const fs = equityStats(free.eq, startIdx);
        const isDefault = confirm === P.confirms[0] && minDist === P.minDists[0];
        const inS = sim.trades.filter((tr) => splitIdx < 0 || tr.sig < P.split);
        const outS = sim.trades.filter((tr) => splitIdx >= 0 && tr.sig >= P.split);
        variants.push({
          rule, confirm, minDist,
          summary: { ...tradeStats(sim.trades), exposure: r4(sim.exposure), ...equityStats(sim.eq, startIdx), idx: equityStats(sim.eqIdx, startIdx),
            gross: { meanRet: tradeStats(free.trades).meanRet, totalRet: fs.totalRet, cagr: fs.cagr, maxDD: fs.maxDD } },
          inSample: tradeStats(inS), outSample: tradeStats(outS),
          byYear: byYear(sim.trades, sim.eq, bench, dates, startIdx),
          byIndustry: byIndustry(sim.trades),
          equity: pick(sim.eq), equityIdx: pick(sim.eqIdx), equityGross: pick(free.eq),
          ...(isDefault ? { trades: sim.trades.map((tr) => ({ ...tr, ret: r4(tr.ret), idxRet: r4(tr.idxRet), bench: r4(tr.bench), excess: r4(tr.excess), idxExcess: r4(tr.idxExcess) })) } : {}),
        });
      }
    }
  }

  const c = costs(P);
  return {
    v: 1, generatedAt,
    range: { from: dates[startIdx], to: dates[T - 1], days: T - startIdx, warmupFrom: dates[0], split: P.split },
    params: { ...P, rrg: { rsWindow: HISTORY_PARAMS.rsWindow, rsMomLag: HISTORY_PARAMS.rsMomLag, rsSmooth: HISTORY_PARAMS.rsSmooth }, roundTripCost: r4(c.buy + c.sell) },
    rules: RULES,
    notes: [
      '以上為歷史資料的統計結果，不代表未來表現，也不是投資建議。',
      '訊號用第 t 天收盤後的 RS-Ratio／RS-Momentum，第 t+1 天收盤價成交；持有每個產業前一天近 20 日平均成交值最大的 5 檔，等權。',
      '報酬含息（除權息日用官方參考價），基準是發行量加權股價報酬指數。',
      '產業分類採 2026 年現行分類（FinMind），已下市或沒有分類的股票不計入；近年新增的類別（例如數位雲端、綠能環保、運動休閒、居家生活）在成立前也用現行分類回推。',
      '沒有考慮漲停買不到、跌停賣不掉；持有中停止交易的股票以最後收盤價計算。',
      '淨值曲線的交易成本以部位權重近似（持有中的產業之間不再平衡）。',
    ],
    dates: sampleIdx.map((t) => dates[t]),
    benchmark: { name: '發行量加權股價報酬指數', equity: pick(benchEq), stats: equityStats(benchEq, startIdx) },
    equalWeight: { name: '所有產業等權', equity: pick(ew), stats: equityStats(ew, startIdx) },
    industries: industries.map((ind) => ind.name),
    variants, events,
    bias: { unclassifiedShare: panel.unclassifiedShare },
    // 不附股名：這個檔案進 git，股名由畫面從儀表板現有的資料對照（避免公司名稱觸發隱私檢查的禁用字樣）
  };
}
