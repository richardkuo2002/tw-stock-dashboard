import { Galaxy } from './galaxy.js';
import { IntlPanel } from './intl.js';
import { Watchlist, ID_RE, WATCHLIST_MAX } from './watchlist.js';
import { onHistory } from './viz/history.js';
import { rotationAlerts, alertBadge } from './viz/rotation-alerts.js';

const $ = (id) => document.getElementById(id);
const C = { cyan: '#3ee8ff', violet: '#a68bff', amber: '#ffc857', up: '#ff4d5e', down: '#20d68a', dim: '#5f7590', line: '#18263a', text: '#c9d6e8' };
const yi = (v) => v / 1e8;
const fmt = (v, d = 2) => (Number.isFinite(v) ? v.toLocaleString('zh-TW', { minimumFractionDigits: d, maximumFractionDigits: d }) : '--');
const signed = (v, d = 2) => (Number.isFinite(v) ? (v > 0 ? '+' : '') + fmt(v, d) : '--');
const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : 'dim');
const colOf = (v) => (v > 0 ? C.up : v < 0 ? C.down : C.dim);

let snap = null;

// 輪動警示（持股與自選股共用）：歷史資料到了才算，同一份資料每檔只算一次
const rot = { h: null, cache: new Map() };
function alertOf(id) {
  if (!rot.h) return null;
  if (!rot.cache.has(id)) rot.cache.set(id, rotationAlerts(rot.h, [id]).get(id) ?? null);
  return rot.cache.get(id);
}
const rotationBadge = (id, compact) => alertBadge(alertOf(id), { compact });
let kState = { key: 'TAIEX', candles: [], inst: null, title: '加權指數', hover: -1 };

// ---------- canvas 工具 ----------
function ctxOf(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  ctx.font = '10px "SF Mono", Menlo, monospace';
  return { ctx, w, h };
}
function gridLines(ctx, x0, x1, ys) {
  ctx.strokeStyle = C.line; ctx.lineWidth = 1; ctx.setLineDash([2, 3]);
  for (const y of ys) { ctx.beginPath(); ctx.moveTo(x0, Math.round(y) + .5); ctx.lineTo(x1, Math.round(y) + .5); ctx.stroke(); }
  ctx.setLineDash([]);
}
function tween(el, to, render, ms = 1200) {
  const from = Number(el.dataset.v ?? 0);
  el.dataset.v = to;
  const t0 = performance.now();
  const step = (t) => {
    const k = Math.min(1, (t - t0) / ms), e = 1 - Math.pow(1 - k, 3);
    el.textContent = render(from + (to - from) * e);
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ---------- 各面板 ----------
function drawSpark() {
  const { ctx, w, h } = ctxOf($('cSpark'));
  const d = snap.taiex.slice(-60);
  if (d.length < 2) return;
  const lo = Math.min(...d.map((x) => x.low)), hi = Math.max(...d.map((x) => x.high));
  const X = (i) => (i / (d.length - 1)) * (w - 2) + 1, Y = (v) => h - 4 - ((v - lo) / (hi - lo)) * (h - 10);
  const up = d.at(-1).close >= d[0].close;
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, up ? 'rgba(255,77,94,.35)' : 'rgba(32,214,138,.35)'); g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.beginPath(); d.forEach((x, i) => ctx.lineTo(X(i), Y(x.close))); ctx.lineTo(X(d.length - 1), h); ctx.lineTo(X(0), h); ctx.fillStyle = g; ctx.fill();
  ctx.beginPath(); d.forEach((x, i) => ctx.lineTo(X(i), Y(x.close))); ctx.strokeStyle = up ? C.up : C.down; ctx.lineWidth = 1.5; ctx.stroke();
  const lx = X(d.length - 1), ly = Y(d.at(-1).close);
  ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(lx, ly, 2.5, 0, 7); ctx.fill();
  ctx.strokeStyle = up ? C.up : C.down; ctx.beginPath(); ctx.arc(lx, ly, 6 + 2 * Math.sin(performance.now() / 300), 0, 7); ctx.stroke();
  ctx.fillStyle = C.dim; ctx.fillText(d[0].date.slice(5), 2, 10); ctx.textAlign = 'right'; ctx.fillText('60D', w - 2, 10);
}

function drawInst() {
  const { ctx, w, h } = ctxOf($('cInst'));
  const d = snap.inst;
  if (!d.length) return;
  const keys = [['foreign', C.cyan], ['trust', C.amber], ['dealer', C.violet]];
  const m = Math.max(...d.flatMap((x) => keys.map(([k]) => Math.abs(yi(x[k]))))) || 1;
  const L = 34, top = 6, bot = h - 14, mid = (top + bot) / 2;
  const Y = (v) => mid - (v / m) * (bot - top) / 2;
  gridLines(ctx, L, w, [top, mid, bot]);
  ctx.fillStyle = C.dim; ctx.textAlign = 'right';
  ctx.fillText(fmt(m, 0), L - 4, top + 4); ctx.fillText('0', L - 4, mid + 3); ctx.fillText('-' + fmt(m, 0), L - 4, bot + 3);
  const bw = (w - L) / d.length, sw = Math.max(1, (bw - 3) / 3);
  d.forEach((x, i) => keys.forEach(([k, c], j) => {
    const v = yi(x[k]), y = Y(v);
    ctx.fillStyle = c; ctx.globalAlpha = i === d.length - 1 ? 1 : .75;
    ctx.fillRect(L + i * bw + 1 + j * sw, Math.min(y, mid), sw - .5, Math.abs(y - mid) || 1);
  }));
  ctx.globalAlpha = 1; ctx.textAlign = 'center';
  [0, Math.floor(d.length / 2), d.length - 1].forEach((i) => ctx.fillText(d[i].date.slice(5), L + i * bw + bw / 2, h - 2));
}

function drawMargin() {
  const { ctx, w, h } = ctxOf($('cMargin'));
  const d = snap.margin.filter((x) => x.marginMoney);
  if (d.length < 2) return;
  const v = d.map((x) => yi(x.marginMoney));
  const lo = Math.min(...v), hi = Math.max(...v), L = 44;
  const X = (i) => L + (i / (v.length - 1)) * (w - L - 4), Y = (x) => h - 14 - ((x - lo) / (hi - lo || 1)) * (h - 24);
  gridLines(ctx, L, w, [Y(hi), Y((hi + lo) / 2), Y(lo)]);
  ctx.fillStyle = C.dim; ctx.textAlign = 'right';
  ctx.fillText(fmt(hi, 0), L - 4, Y(hi) + 3); ctx.fillText(fmt(lo, 0), L - 4, Y(lo) + 3);
  const g = ctx.createLinearGradient(0, 0, 0, h); g.addColorStop(0, 'rgba(166,139,255,.35)'); g.addColorStop(1, 'rgba(166,139,255,0)');
  ctx.beginPath(); v.forEach((x, i) => ctx.lineTo(X(i), Y(x))); ctx.lineTo(X(v.length - 1), h - 14); ctx.lineTo(X(0), h - 14); ctx.fillStyle = g; ctx.fill();
  ctx.beginPath(); v.forEach((x, i) => ctx.lineTo(X(i), Y(x))); ctx.strokeStyle = C.violet; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.textAlign = 'left'; ctx.fillText(d[0].date.slice(5), L, h - 2); ctx.textAlign = 'right'; ctx.fillText(d.at(-1).date.slice(5), w - 4, h - 2);
}

function drawDist() {
  const { ctx, w, h } = ctxOf($('cDist'));
  const b = snap.bins, m = Math.max(...b.map((x) => x.count)) || 1;
  const bw = w / b.length, bot = h - 14;
  gridLines(ctx, 0, w, [bot]);
  b.forEach((x, i) => {
    const bh = (x.count / m) * (bot - 12);
    const c = x.from < 0 ? C.down : x.from > 0 || (x.from === 0) ? C.up : C.dim;
    const g = ctx.createLinearGradient(0, bot - bh, 0, bot); g.addColorStop(0, c); g.addColorStop(1, c + '22');
    ctx.fillStyle = g;
    ctx.fillRect(i * bw + 1, bot - bh, bw - 2, bh);
    if (x.count && bh > 0) { ctx.fillStyle = C.text; ctx.textAlign = 'center'; if (x.count / m > .08) ctx.fillText(x.count, i * bw + bw / 2, bot - bh - 2); }
  });
  ctx.fillStyle = C.dim; ctx.textAlign = 'center';
  [-10, -5, 0, 5, 10].forEach((p) => ctx.fillText((p > 0 ? '+' : '') + p + '%', ((p + 10) / 21) * w + bw / 2, h - 2));
}

// K 線（指數或個股）
function sma(arr, n) { return arr.map((_, i) => (i + 1 < n ? NaN : arr.slice(i + 1 - n, i + 1).reduce((s, x) => s + x, 0) / n)); }
function drawKline() {
  const cv = $('cKline');
  const { ctx, w, h } = ctxOf(cv);
  const all = kState.candles;
  if (!all.length) return;
  const n = Math.min(all.length, Math.max(40, Math.floor(w / 7)));
  const closesAll = all.map((x) => x.close);
  const mas = [5, 20, 60].map((p) => sma(closesAll, p).slice(-n));
  const d = all.slice(-n);
  const instMap = kState.inst ? Object.fromEntries(kState.inst.map((x) => [x.date, x.foreign])) : null;
  const R = 56, priceH = instMap ? h * 0.62 : h * 0.74, volTop = priceH + 8, volBot = instMap ? h * 0.8 : h - 12;
  const lo = Math.min(...d.map((x) => x.low), ...mas.flat().filter(Number.isFinite));
  const hi = Math.max(...d.map((x) => x.high), ...mas.flat().filter(Number.isFinite));
  const cw = (w - R) / n;
  const X = (i) => i * cw + cw / 2, Y = (v) => 6 + (1 - (v - lo) / (hi - lo || 1)) * (priceH - 12);
  const ticks = [0, .25, .5, .75, 1].map((k) => lo + (hi - lo) * k);
  gridLines(ctx, 0, w - R, ticks.map(Y));
  ctx.fillStyle = C.dim; ctx.textAlign = 'left';
  ticks.forEach((t) => ctx.fillText(fmt(t, t > 1000 ? 0 : 1), w - R + 4, Y(t) + 3));
  // 蠟燭
  const vm = Math.max(...d.map((x) => x.volume ?? x.value ?? 0)) || 1;
  d.forEach((x, i) => {
    const c = x.close >= x.open ? C.up : C.down;
    ctx.strokeStyle = c; ctx.fillStyle = c;
    ctx.beginPath(); ctx.moveTo(Math.round(X(i)) + .5, Y(x.high)); ctx.lineTo(Math.round(X(i)) + .5, Y(x.low)); ctx.stroke();
    const top = Y(Math.max(x.open, x.close)), bh = Math.max(1, Math.abs(Y(x.open) - Y(x.close)));
    if (x.close >= x.open) { ctx.globalAlpha = .9; ctx.fillRect(X(i) - cw * .35, top, cw * .7, bh); } else ctx.fillRect(X(i) - cw * .35, top, cw * .7, bh);
    ctx.globalAlpha = .45;
    const vv = (x.volume ?? x.value ?? 0) / vm * (volBot - volTop);
    ctx.fillRect(X(i) - cw * .35, volBot - vv, cw * .7, vv);
    ctx.globalAlpha = 1;
  });
  // 均線
  [[mas[0], C.amber], [mas[1], C.cyan], [mas[2], C.violet]].forEach(([m, c]) => {
    ctx.beginPath(); let started = false;
    m.forEach((v, i) => { if (!Number.isFinite(v)) return; started ? ctx.lineTo(X(i), Y(v)) : ctx.moveTo(X(i), Y(v)); started = true; });
    ctx.strokeStyle = c; ctx.lineWidth = 1.2; ctx.stroke();
  });
  ctx.lineWidth = 1;
  // 外資買賣超（個股）
  if (instMap) {
    const fv = d.map((x) => instMap[x.date] ?? 0);
    const fm = Math.max(...fv.map(Math.abs)) || 1, mid = (volBot + 8 + h - 12) / 2, half = (h - 12 - volBot - 8) / 2;
    gridLines(ctx, 0, w - R, [mid]);
    fv.forEach((v, i) => { ctx.fillStyle = v >= 0 ? C.up : C.down; const bh = (v / fm) * half; ctx.fillRect(X(i) - cw * .35, Math.min(mid, mid - bh), cw * .7, Math.abs(bh) || .5); });
    ctx.fillStyle = C.dim; ctx.textAlign = 'left'; ctx.fillText('外資(張)', w - R + 4, mid + 3);
  }
  ctx.fillStyle = C.dim; ctx.textAlign = 'left'; ctx.fillText(instMap ? '量(股)' : '成交值', w - R + 4, volBot - 2);
  ctx.textAlign = 'center';
  [0, Math.floor(n / 3), Math.floor(2 * n / 3), n - 1].forEach((i) => ctx.fillText(d[i].date.slice(2), X(i), h - 1));
  // 最新價標籤
  const last = d.at(-1), ly = Y(last.close);
  ctx.setLineDash([3, 3]); ctx.strokeStyle = colOf(last.change); ctx.beginPath(); ctx.moveTo(0, ly); ctx.lineTo(w - R, ly); ctx.stroke(); ctx.setLineDash([]);
  ctx.fillStyle = colOf(last.change); ctx.fillRect(w - R, ly - 7, R, 14);
  ctx.fillStyle = '#04060b'; ctx.textAlign = 'left'; ctx.fillText(fmt(last.close, last.close > 1000 ? 0 : 2), w - R + 4, ly + 3.5);
  // 十字線
  const hi_ = kState.hover;
  const idx = hi_ >= 0 && hi_ < n ? hi_ : n - 1;
  if (hi_ >= 0 && hi_ < n) {
    ctx.strokeStyle = 'rgba(62,232,255,.5)'; ctx.beginPath(); ctx.moveTo(X(idx), 0); ctx.lineTo(X(idx), h - 10); ctx.stroke();
  }
  const x = d[idx], prev = d[idx - 1] ?? all[all.length - n - 1];
  const chg = prev ? x.close - prev.close : x.change;
  const pct = prev ? (chg / prev.close) * 100 : 0;
  $('kInfo').innerHTML = `<span class="dim">${x.date}</span>　開 <b>${fmt(x.open)}</b>高 <b>${fmt(x.high)}</b>低 <b>${fmt(x.low)}</b>收 <b class="${cls(chg)}">${fmt(x.close)}</b><span class="${cls(chg)}">${signed(chg)} (${signed(pct)}%)</span>　<span style="color:${C.amber}">MA5 ${fmt(mas[0][idx])}</span>　<span style="color:${C.cyan}">MA20 ${fmt(mas[1][idx])}</span>　<span style="color:${C.violet}">MA60 ${fmt(mas[2][idx])}</span>`;
  kState.layout = { cw, n, R, w };
}

// 產業熱力圖（squarified treemap）
let heatRects = [];
function squarify(items, x, y, w, h) {
  const out = [];
  const total = items.reduce((s, i) => s + i.value, 0);
  const scale = (w * h) / total;
  let rest = items.map((i) => ({ ...i, area: i.value * scale }));
  while (rest.length) {
    const short = Math.min(w, h);
    let row = [rest[0]], best = Infinity;
    for (let k = 1; k <= rest.length; k++) {
      const r = rest.slice(0, k), s = r.reduce((a, b) => a + b.area, 0);
      const worst = Math.max(...r.map((i) => Math.max((short * short * i.area) / (s * s), (s * s) / (short * short * i.area))));
      if (worst > best) break;
      best = worst; row = r;
    }
    const s = row.reduce((a, b) => a + b.area, 0), thick = s / short;
    let off = 0;
    for (const i of row) {
      const len = i.area / thick;
      out.push(w >= h ? { ...i, x, y: y + off, w: thick, h: len } : { ...i, x: x + off, y, w: len, h: thick });
      off += len;
    }
    if (w >= h) { x += thick; w -= thick; } else { y += thick; h -= thick; }
    rest = rest.slice(row.length);
  }
  return out;
}
function heatColor(p) {
  const k = Math.min(1, Math.abs(p) / 6);
  const [r, g, b] = p >= 0 ? [255, 77, 94] : [32, 214, 138];
  return `rgba(${r},${g},${b},${0.12 + k * 0.7})`;
}
function drawHeat() {
  const { ctx, w, h } = ctxOf($('cHeat'));
  const items = snap.industries.slice(0, 18);
  heatRects = squarify(items, 0, 0, w, h);
  for (const r of heatRects) {
    ctx.fillStyle = heatColor(r.pct); ctx.fillRect(r.x + 1, r.y + 1, r.w - 2, r.h - 2);
    if (r.w > 44 && r.h > 22) {
      ctx.fillStyle = '#eaf3ff'; ctx.textAlign = 'left'; ctx.font = '11px "PingFang TC", sans-serif';
      ctx.fillText(r.name.replace(/業$/, ''), r.x + 5, r.y + 14);
      ctx.font = '10px "SF Mono", Menlo, monospace'; ctx.fillStyle = 'rgba(255,255,255,.8)';
      if (r.h > 32) ctx.fillText(signed(r.pct) + '%', r.x + 5, r.y + 27);
    }
  }
}

// ---------- 列表 ----------
const CHIPS = [['aboveMa20', '站上月線'], ['maBull', '多頭排列'], ['volSurge', '量增', 1], ['breakout20', '突破20高', 1], ['foreignBuy3', '外資連買'], ['trustBuy3', '投信連買']];
const rmBtn = (id) => `<button class="sig-rm" data-rm="${id}" title="從自選股移除" aria-label="移除 ${id}">×</button>`;
function renderSignals() {
  $('wNote').textContent = `${watch.ids.length}/${WATCHLIST_MAX} 檔 · ${watch.where}`;
  if (!watch.ids.length) {
    $('signals').innerHTML = `<div class="sig-empty">還沒有自選股。按右上角「＋ 新增」輸入股票代號（例如 ${STATIC ? '2330、2454' : '2330、0050'}），
      這裡會列出站上月線、多頭排列、量增、突破、外資／投信連買等訊號。<br><span class="dim">清單${watch.where}${STATIC ? `；公開版只能加成交值前 ${watch.topN} 大的個股` : ''}。</span></div>`;
    return;
  }
  const rows = snap.signals.map((s, i) => `
    <div class="sig-row ${kState.key === s.id ? 'on' : ''}" data-id="${s.id}" data-name="${s.name}" style="animation-delay:${i * 60}ms">
      <div class="nm"><b>${s.id}</b>${rotationBadge(s.id, true)}<span>${s.name === s.id ? '' : s.name}</span></div>
      <div class="num">${fmt(s.close, s.close >= 1000 ? 0 : 2)}</div>
      <div class="num ${cls(s.pct)}">${signed(s.pct)}%</div>
      <div class="chips">${CHIPS.map(([k, t, hot]) => `<span class="chip ${s.checks[k] ? 'on' : ''} ${hot ? 'hot' : ''}" title="${t}">${t}</span>`).join('')}</div>
      <div class="score">${Array.from({ length: 6 }, (_, j) => `<i class="${j < s.score ? 'on' : ''}"></i>`).join('')}</div>
      ${rmBtn(s.id)}
    </div>`);
  // 清單裡有、但算不出訊號的（公開版沒資料、資料太短或抓取失敗）也列出來，才能移除
  const has = new Set(snap.signals.map((s) => s.id));
  for (const id of watch.ids.filter((x) => !has.has(x))) {
    const why = !watch.hasData(id) ? `公開版沒有這檔資料（只有成交值前 ${watch.topN} 大）` : '暫時算不出訊號（資料不足或抓取失敗）';
    rows.push(`<div class="sig-row miss"><div class="nm"><b>${id}</b><span>${nameOf(id)}</span></div><div class="sig-why dim">${why}</div>${rmBtn(id)}</div>`);
  }
  $('signals').innerHTML = rows.join('');
}
function rankRow(r, v, max, color, extra = '') {
  return `<div class="r" data-id="${r.id}" data-name="${r.name}"><div class="barbg" style="width:${(Math.abs(v) / max) * 100}%;background:${color}"></div>
    <div class="nm"><span>${r.id}</span>${r.name}${extra}</div><div class="v" style="color:${color}">${signed(v, 1)}</div></div>`;
}
function renderRanks() {
  const ft = snap.foreignTop, fb = snap.foreignBottom;
  const m = Math.max(...[...ft, ...fb].map((x) => Math.abs(yi(x.amount)))) || 1;
  $('fTop').innerHTML = ft.map((r) => rankRow(r, yi(r.amount), m, C.up)).join('');
  $('fBot').innerHTML = fb.map((r) => rankRow(r, yi(r.amount), m, C.down)).join('');
  $('movers').innerHTML = snap.movers.map((r) => `<div class="r" data-id="${r.id}" data-name="${r.name}">
    <div class="barbg" style="width:${Math.abs(r.pct) * 10}%;background:${colOf(r.pct)}"></div>
    <div class="nm"><span>${r.id}</span>${r.name}<span class="ind">${r.industry}</span></div>
    <div class="v"><span class="dim">${fmt(yi(r.value), 1)}億 </span><span class="${cls(r.pct)}">${signed(r.pct)}%</span></div></div>`).join('');
}
function renderTapes() {
  const sig = snap.signals.filter((s) => s.score >= 2).map((s) => {
    const why = CHIPS.filter(([k]) => s.checks[k]).map(([, t]) => t).join('·');
    return `<span><b>${s.name}</b>${s.id} <span class="${cls(s.pct)}">${signed(s.pct)}%</span> <span class="dim">[${why}]</span></span>`;
  });
  const mv = snap.movers.map((m) => `<span><b>${m.name}</b><span class="${cls(m.pct)}">${m.pct > 0 ? '▲' : '▼'} ${signed(m.pct)}%</span> <span class="dim">${fmt(yi(m.value), 1)}億</span></span>`);
  $('tapeTop').innerHTML = [...sig, ...mv].join('');
  $('tapeBottom').innerHTML = snap.industries.slice(0, 30).map((i) => `<span><b>${i.name}</b><span class="${cls(i.pct)}">${signed(i.pct)}%</span> <span class="dim">${i.count}檔 · 上漲比 ${Math.round(i.upRatio * 100)}%</span></span>`).join('');
}

function renderHeader() {
  const t = snap.taiex.at(-1), tp = snap.tpex.at(-1);
  const pct = (x) => (x ? (x.change / (x.close - x.change)) * 100 : NaN);
  if (t) {
    tween($('hTaiex'), t.close, (v) => fmt(v, 2));
    $('hTaiexChg').innerHTML = `<span class="${cls(t.change)}">${signed(t.change)} ${signed(pct(t))}%</span>`;
    tween($('mTaiex'), t.close, (v) => fmt(v, 2), 1600);
    $('mTaiexChg').innerHTML = `<span class="${cls(t.change)}">${t.change > 0 ? '▲' : '▼'} ${signed(t.change)}　${signed(pct(t))}%</span>`;
  }
  if (tp) { tween($('hTpex'), tp.close, (v) => fmt(v, 2)); $('hTpexChg').innerHTML = `<span class="${cls(tp.change)}">${signed(pct(tp))}%</span>`; }
  tween($('hValue'), yi(snap.totalValue), (v) => fmt(v, 0));
  const fi = snap.inst.at(-1);
  if (fi) { tween($('hForeign'), yi(fi.foreign), (v) => signed(v, 1)); $('hForeign').className = cls(fi.foreign); }
  const u = snap.usd.at(-1), u0 = snap.usd.at(-2);
  if (u) { $('hUsd').textContent = u.rate.toFixed(3); if (u0) $('hUsdChg').innerHTML = `<span class="${cls(u.rate - u0.rate)}">${signed(u.rate - u0.rate, 3)}</span>`; }
  const b = snap.breadth, tot = b.up + b.down + b.flat;
  tween($('hUp'), b.up, (v) => Math.round(v)); tween($('hDown'), b.down, (v) => Math.round(v));
  $('hLimit').innerHTML = `漲停 <span class="up">${b.limitUp}</span> 跌停 <span class="down">${b.limitDown}</span>`;
  $('bUp').style.width = (b.up / tot) * 100 + '%'; $('bFlat').style.width = (b.flat / tot) * 100 + '%'; $('bDown').style.width = (b.down / tot) * 100 + '%';
  $('bUpN').textContent = `上漲 ${b.up}`; $('bFlatN').textContent = `平盤 ${b.flat}`; $('bDownN').textContent = `下跌 ${b.down}`;
  const dd = snap.dates;
  $('dataDate').textContent = `資料日 ${dd.index ?? dd.twse}` + (dd.twse && dd.index && dd.twse !== dd.index ? `（上市個股 ${dd.twse}）` : '');
  const m = snap.margin.filter((x) => x.marginMoney), ml = m.at(-1), mp = m.at(-2);
  if (ml) { $('mMargin').textContent = fmt(yi(ml.marginMoney), 0); if (mp) { const dv = yi(ml.marginMoney - mp.marginMoney); $('mMarginChg').innerHTML = `<span class="${cls(dv)}">${signed(dv, 1)}</span>`; } }
  $('gTag').textContent = `${snap.stocks.length} 檔 · ${snap.industries.length} 產業`;
}

// ---------- K 線切換 ----------
function setKline(key, candles, inst, title, tag) {
  kState = { ...kState, key, candles, inst, title, hover: -1 };
  $('kTitle').textContent = title; $('kTag').textContent = tag;
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.k === key));
  document.querySelectorAll('.sig-row').forEach((r) => r.classList.toggle('on', r.dataset.id === key));
  drawKline();
  $('cKline').closest('.panel').classList.remove('flash'); void $('cKline').offsetWidth; $('cKline').closest('.panel').classList.add('flash');
}
function showIndex(key) {
  const d = key === 'TPEx' ? snap.tpex : snap.taiex;
  setKline(key, d.map((x) => ({ ...x, volume: x.value })), null, key === 'TPEx' ? '櫃買指數' : '加權指數', '日K · MA5/20/60');
}
// 靜態版（GitHub Pages）：build-static.mjs 會在 index.html 注入這個標記，資料改讀相對路徑的 data/…
const STATIC = document.querySelector('meta[name="tw-deck-mode"]')?.content === 'static';
let staticMeta = null;
async function showStock(id, name) {
  $('kTitle').textContent = `${id} ${name} · 載入中…`;
  try {
    let r;
    if (STATIC) {
      staticMeta ??= await fetch('data/meta.json', { cache: 'no-cache' }).then((x) => (x.ok ? x.json() : null)).catch(() => null);
      const missing = `${id} ${name} · 公開版只有成交值前 ${staticMeta?.topN ?? '幾'} 大的個股資料，這檔請用本機版`;
      if (staticMeta && !staticMeta.stocks.includes(id)) { $('kTitle').textContent = missing; return; }
      const x = await fetch(`data/stock/${id}.json`, { cache: 'no-cache' });
      if (x.status === 404) { $('kTitle').textContent = missing; return; }
      if (!x.ok) throw new Error('HTTP ' + x.status);
      r = await x.json();
    } else {
      r = await fetch(`/api/stock/${id}?name=${encodeURIComponent(name)}`).then((x) => x.json());
    }
    if (!r.candles?.length) throw new Error('沒有資料');
    let tab = document.querySelector('.tabs button.stock');
    if (!tab) { tab = document.createElement('button'); tab.className = 'stock'; document.querySelector('.tabs').append(tab); }
    tab.dataset.k = id; tab.textContent = name;
    setKline(id, r.candles, r.inst, `${id} ${name}`, '日K · MA5/20/60 · 外資');
  } catch (e) {
    $('kTitle').textContent = `${id} ${name} · 載入失敗（${e.message}）`;
  }
}

// ---------- 自選股：新增／移除 ----------
const watch = new Watchlist({ isStatic: STATIC });
const nameOf = (id) => snap?.stocks.find((s) => s[0] === id)?.[1] ?? '';
let pending = null; // 等待確認新增的代號
function watchMsg(html, kind = '') { const m = $('wMsg'); m.innerHTML = html; m.className = 'w-msg ' + kind; }
function openAdd(open) {
  $('wAdd').hidden = !open; pending = null; $('wOk').hidden = true; watchMsg('');
  if (open) { $('wInput').value = ''; $('wInput').focus(); }
}
function checkAdd() {
  pending = null; $('wOk').hidden = true;
  const id = $('wInput').value.trim().toUpperCase();
  if (!id) return watchMsg('');
  if (!ID_RE.test(id)) return watchMsg('代號是 4～6 位數字，可以加一個英文字母，例如 2330、00878、2881A', 'err');
  if (watch.ids.includes(id)) return watchMsg(`${id} ${nameOf(id)} 已經在自選股裡`, 'err');
  if (watch.ids.length >= WATCHLIST_MAX) return watchMsg(`自選股最多 ${WATCHLIST_MAX} 檔，請先移除幾檔`, 'err');
  if (!watch.hasData(id)) return watchMsg(`公開版只有成交值前 ${watch.topN} 大的個股資料，${id}${nameOf(id) ? ' ' + nameOf(id) : ''} 請用本機版（node server.mjs）`, 'err');
  const name = nameOf(id);
  pending = id; $('wOk').hidden = false;
  const noName = id.startsWith('0') ? `${id} 是 ETF 或特殊代號，全市場行情裡沒有名稱可以對照` : `找不到 ${id} 今天的行情（可能是代號打錯或停牌）`;
  watchMsg(name ? `<b>${id}</b> ${name}　確認要加入嗎？` : `${noName}，確定代號正確再按確認`, name ? '' : 'warn');
}
async function saveWatch(ids, okMsg) {
  try {
    const signals = await watch.save(ids);
    snap.signals = signals ?? (await watch.signals(nameOf));
    renderSignals(); renderTapes(); syncGalaxyWatch();
    if (okMsg) watchMsg(okMsg, 'ok');
  } catch (e) {
    watchMsg(`存檔失敗：${e.message}`, 'err');
  }
}
function syncGalaxyWatch() { galaxy?.setWatch(watch.ids.map((id) => ({ id, name: nameOf(id) || id }))); }
$('wToggle').addEventListener('click', () => openAdd($('wAdd').hidden));
$('wInput').addEventListener('input', checkAdd);
$('wInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); if (pending) $('wOk').click(); else checkAdd(); }
  if (e.key === 'Escape') { e.stopPropagation(); openAdd(false); }
});
$('wOk').addEventListener('click', async () => {
  const id = pending; if (!id) return;
  $('wOk').hidden = true; pending = null;
  await saveWatch([...watch.ids, id], `已加入 ${id} ${nameOf(id)}`);
  $('wInput').value = ''; $('wInput').focus();
});
$('wCancel').addEventListener('click', () => openAdd(false));
$('signals').addEventListener('click', (e) => {
  const b = e.target.closest('[data-rm]'); if (!b) return;
  e.stopPropagation(); // 不要觸發下面「點列看 K 線」
  const id = b.dataset.rm;
  saveWatch(watch.ids.filter((x) => x !== id), `已移除 ${id} ${nameOf(id)}`);
});

// ---------- 事件 ----------
document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-id]');
  if (t && !t.closest('.tabs')) return showStock(t.dataset.id, t.dataset.name);
  const b = e.target.closest('.tabs button');
  if (b) return b.classList.contains('stock') ? showStock(b.dataset.k, b.textContent) : showIndex(b.dataset.k);
});
$('cKline').addEventListener('mousemove', (e) => {
  const L = kState.layout; if (!L) return;
  const x = e.offsetX; kState.hover = x > L.w - L.R ? -1 : Math.floor(x / L.cw); drawKline();
});
$('cKline').addEventListener('mouseleave', () => { kState.hover = -1; drawKline(); });
$('cHeat').addEventListener('mousemove', (e) => {
  const r = heatRects.find((r) => e.offsetX >= r.x && e.offsetX < r.x + r.w && e.offsetY >= r.y && e.offsetY < r.y + r.h);
  const tip = $('hTip');
  if (!r) { tip.style.display = 'none'; return; }
  tip.style.display = 'block'; tip.style.left = Math.min(e.offsetX + 10, $('cHeat').clientWidth - 160) + 'px'; tip.style.top = e.offsetY + 30 + 'px';
  tip.innerHTML = `<b>${r.name}</b>　<span class="${cls(r.pct)}">${signed(r.pct)}%</span><br><span class="dim">${r.count} 檔 · 成交值 ${fmt(yi(r.value), 0)} 億 · 上漲比 ${Math.round(r.upRatio * 100)}%</span>`;
});
$('cHeat').addEventListener('mouseleave', () => ($('hTip').style.display = 'none'));

function drawAll() { drawSpark(); drawInst(); drawMargin(); drawDist(); drawKline(); drawHeat(); intl.draw(); }
let rt; window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { drawAll(); galaxy?.resize(); }, 120); });

// ---------- 中間主面板：國際連動／我的持股／展示模式 ----------
const intl = new IntlPanel(document.querySelector('.v-intl'));
const mainPanel = $('mainPanel');
const VIEWS = ['intl', 'portfolio', 'showcase'];
const tabBtn = (v) => mainPanel.querySelector(`.mtabs button[data-view="${v}"]`);
let view = null;

// 我的持股：只在本機 server 版、而且 public/portfolio.js 存在時才顯示分頁；
// 切過去時才動態載入，mount() 回傳 false（沒有持股檔）就把分頁藏起來。
const portfolio = { mod: null, state: STATIC ? 'off' : 'unknown', loading: null };
function hidePortfolio(why) {
  portfolio.state = 'off';
  tabBtn('portfolio').hidden = true;
  if (why) console.info('[portfolio]', why);
  if (view === 'portfolio') setView('intl');
}
async function probePortfolio() {
  if (portfolio.state !== 'unknown') return;
  try {
    const r = await fetch('portfolio.js', { method: 'HEAD', cache: 'no-cache' });
    if (!r.ok) return hidePortfolio();
    portfolio.state = 'available';
    tabBtn('portfolio').hidden = false;
  } catch { hidePortfolio(); }
}
function loadPortfolio() {
  portfolio.loading ??= (async () => {
    try {
      const mod = await import('./portfolio.js');
      const ok = await mod.mount($('portfolioView'), { snap, showStock, rotationBadge });
      if (ok === false) return hidePortfolio('沒有持股資料，隱藏分頁');
      portfolio.mod = mod; portfolio.state = 'mounted';
    } catch (e) { hidePortfolio('載入失敗：' + e.message); }
  })();
  return portfolio.loading;
}

function setView(v) {
  if (!VIEWS.includes(v) || (v === 'portfolio' && portfolio.state === 'off')) v = 'intl';
  if (v === view) return;
  if (view === 'showcase') exitFullscreen();
  view = v;
  for (const x of VIEWS) { mainPanel.classList.toggle('on-' + x, x === v); tabBtn(x).classList.toggle('on', x === v); tabBtn(x).setAttribute('aria-selected', x === v); }
  galaxy?.setPaused(v !== 'showcase'); // 看不到星系時停止繪圖
  if (v === 'intl') intl.draw();
  if (v === 'portfolio' && snap && portfolio.state !== 'mounted') loadPortfolio();
}
mainPanel.querySelector('.mtabs').addEventListener('click', (e) => { const b = e.target.closest('button[data-view]'); if (b) setView(b.dataset.view); });

// 展示模式全螢幕：星系放大到整個畫面方便錄影；Esc 或再按一次回來
let realFs = false;
function enterFullscreen() {
  document.body.classList.add('fs-showcase'); $('fsBtn').textContent = '✕ 離開全螢幕';
  realFs = false;
  mainPanel.requestFullscreen?.().then(() => { realFs = true; }).catch(() => {});
  requestAnimationFrame(() => galaxy?.resize());
}
function exitFullscreen() {
  if (!document.body.classList.contains('fs-showcase')) return;
  document.body.classList.remove('fs-showcase'); $('fsBtn').textContent = '⛶ 全螢幕';
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  realFs = false;
  requestAnimationFrame(() => { galaxy?.resize(); drawAll(); });
}
$('fsBtn').addEventListener('click', () => (document.body.classList.contains('fs-showcase') ? exitFullscreen() : enterFullscreen()));
window.addEventListener('keydown', (e) => { if (e.key === 'Escape') exitFullscreen(); });
document.addEventListener('fullscreenchange', () => {
  if (document.fullscreenElement) { galaxy?.resize(); return; }
  if (realFs) exitFullscreen(); // 瀏覽器自己用 Esc 離開全螢幕時，版面一起還原
});

setInterval(() => {
  $('clock').textContent = new Date().toLocaleTimeString('zh-TW', { hour12: false, timeZone: 'Asia/Taipei' });
}, 250);
// 讓走勢圖最後一點的光圈持續呼吸
(function pulse() { if (snap) drawSpark(); setTimeout(() => requestAnimationFrame(pulse), 60); })();

// ---------- 載入 ----------
let galaxy = null;
// 星系疊加層的持股：只在本機 server 版讀 /api/portfolio，資料只留在記憶體；
// 星系只在疊加層要顯示持股時才呼叫（打開開關、或開著時快照更新）。
// 沒有持股檔（404）、格式錯誤（422）或失敗時，星系只疊加自選股，不報錯。靜態版不會呼叫這裡。
async function loadGalaxyHoldings() {
  try {
    const r = await fetch('/api/portfolio', { cache: 'no-store' });
    if (r.status === 404) return galaxy.setHoldings(null, '沒有持股檔（portfolio.json），只顯示自選股');
    if (!r.ok) return galaxy.setHoldings(null, r.status === 422 ? '持股檔格式有誤，請到「我的持股」分頁查看' : `持股資料讀取失敗（HTTP ${r.status}）`);
    const j = await r.json();
    galaxy.setHoldings(Array.isArray(j?.holdings) ? j.holdings : [], null);
  } catch {
    galaxy?.setHoldings(null, '持股資料讀取失敗');
  }
}
async function load(first) {
  const st = $('status');
  try {
    const r = await fetch(STATIC ? 'data/snapshot.json' : '/api/snapshot', STATIC ? { cache: 'no-cache' } : undefined);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    snap = await r.json();
    // 自選股：本機版的訊號由伺服器算好放在快照裡；公開版快照沒有自選股，在瀏覽器用 data/stock/ 計算
    try { await watch.load(); } catch (e) { console.warn('[watchlist]', e.message); }
    if (STATIC) snap.signals = await watch.signals(nameOf);
    st.textContent = 'DATA OK'; st.className = 'pill ok';
    renderHeader(); renderSignals(); renderRanks(); renderTapes();
    intl.update(snap.intl ?? null); $('iTag').textContent = intl.tag();
    if (first) showIndex('TAIEX'); else if (kState.key === 'TAIEX' || kState.key === 'TPEx') showIndex(kState.key);
    drawAll();
    if (!galaxy) { galaxy = new Galaxy($('cGalaxy'), $('gTip'), (id, name) => showStock(id, name), { holdings: !STATIC, loadHoldings: STATIC ? null : loadGalaxyHoldings }); galaxy.setPaused(view !== 'showcase'); }
    galaxy.setData(snap.stocks, snap.industries);
    galaxy.setAlerts(alertOf);
    syncGalaxyWatch();
    if (first) {
      await probePortfolio();
      if (view === 'portfolio') loadPortfolio();
    } else if (portfolio.mod?.update) {
      try { portfolio.mod.update(snap); } catch (e) { console.warn('[portfolio] update', e); }
    }
    if (!first) document.querySelectorAll('.panel').forEach((p) => { p.classList.remove('flash'); void p.offsetWidth; p.classList.add('flash'); });
  } catch (e) {
    st.textContent = 'ERROR'; st.className = 'pill err'; st.title = e.message;
    console.error(e);
  }
}
// 歷史資料（輪動圖、分群）到了：重算警示，更新自選股列、持股面板與星系疊加層
onHistory((h) => {
  rot.h = h; rot.cache.clear();
  if (snap) renderSignals();
  portfolio.mod?.refreshBadges?.();
  galaxy?.setAlerts(alertOf);
});

setView(new URLSearchParams(location.search).get('view') ?? 'intl');
load(true);
setInterval(() => load(false), 5 * 60_000);
