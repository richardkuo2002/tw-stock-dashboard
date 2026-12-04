// 輪動回測面板：輪動模式右上角「回測」按鈕打開，讀 data/rrg-backtest.json（node scripts/rrg-backtest.mjs 產生，本機版、靜態版同一個檔案）。
// 只顯示歷史統計，不給買賣建議。結論文字由資料算出來（重跑回測後跟著變），不寫死數字。
// 格式見 docs/specs/rrg-backtest.md 5.2；畫面見 5.3。
//
// 純計算的部分（conclusion、variantOf、fmt）不碰 DOM，node 測試直接 import。

export const RULE_LABEL = { R1: 'R1 改善→領先', R2: 'R2 提早進場', R3: 'R3 每週前 3 名', R4: 'R4 事件研究' };
export const EVENT_LABEL = { 'improving>leading': '改善→領先', 'leading>weakening': '領先→轉弱', 'weakening>lagging': '轉弱→落後', 'lagging>improving': '落後→改善' };
const EVENT_COLOR = { 'improving>leading': '#ff4d5e', 'leading>weakening': '#ffc857', 'weakening>lagging': '#20d68a', 'lagging>improving': '#5caaff' };
// 證交所近年新增的類別：用現行分類回推到成立前（規格 6.3），分產業表標註
const NEW_CATEGORIES = new Set(['數位雲端', '綠能環保', '運動休閒', '居家生活']);

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
export const pct = (v, d = 1) => (finite(v) ? `${(v * 100).toFixed(d)}%` : '—');
export const spct = (v, d = 1) => (finite(v) ? `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v * 100).toFixed(d)}%` : '—');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const span = (a, b, f) => (f(a) === f(b) ? f(a) : `${f(a)} ～ ${f(b)}`);

export function variantOf(r, rule, confirm, minDist) {
  return r.variants.find((v) => v.rule === rule && v.confirm === confirm && v.minDist === minDist) ?? null;
}

// 結論：所有規則 × 參數一起看，回傳 { tone, lines: [文字] }。tone：'bad'＝扣成本後沒有一組贏過基準
export function conclusion(r) {
  const vs = r.variants;
  const n = vs.length;
  const cagr = vs.map((v) => v.summary.cagr).filter(finite);
  const gross = vs.map((v) => v.summary.gross?.cagr).filter(finite);
  const days = vs.map((v) => v.summary.avgDays).filter(finite);
  const loss = cagr.filter((c) => c < 0).length;
  const bench = r.benchmark.stats.cagr, ew = r.equalWeight.stats.cagr;
  const beatBench = cagr.filter((c) => c > bench).length, beatEw = cagr.filter((c) => c > ew).length;
  const lo = Math.min(...cagr), hi = Math.max(...cagr);
  const lines = [];
  const head = loss === n
    ? `扣掉交易成本後，R1～R3 的 ${n} 組參數全部虧損（年化 ${span(lo, hi, spct)}）`
    : `扣掉交易成本後，R1～R3 的 ${n} 組參數有 ${loss} 組虧損（年化 ${span(lo, hi, spct)}）`;
  lines.push(`${head}，${beatBench || beatEw ? `${beatBench} 組贏過加權報酬指數、${beatEw} 組贏過產業等權` : '沒有一組贏過加權報酬指數'}（年化 ${spct(bench)}）${beatBench || beatEw ? '' : `或所有產業等權（年化 ${spct(ew)}）`}。`);
  if (days.length) {
    lines.push(`主要原因是交易成本：訊號換得太快，平均每筆只持有 ${span(Math.min(...days), Math.max(...days), (d) => d.toFixed(0))} 個交易日，每次一買一賣要付約 ${pct(r.params.roundTripCost, 2)} 的手續費與證交稅，持有期太短，報酬不夠付成本。`);
  }
  if (gross.length) {
    const gl = Math.min(...gross), gh = Math.max(...gross);
    lines.push(`同樣的訊號如果完全不算成本，年化 ${span(gl, gh, spct)}${Math.max(Math.abs(gl), Math.abs(gh)) < 0.1 ? '，大致打平' : ''}${gh < ew ? `，也還是低於產業等權（${spct(ew)}）與加權報酬指數（${spct(bench)}）` : ''}。`);
  }
  const ev = (r.events[0]?.rows ?? []).filter((x) => x.h === 20 && finite(x.ewMean));
  if (ev.length) {
    const m = ev.map((x) => x.ewMean);
    lines.push(`R4 事件研究：換象限後 20 個交易日，產業相對所有產業等權的平均超額報酬 ${span(Math.min(...m), Math.max(...m), (v) => spct(v, 1))}，看不出預測力。`);
  }
  return { tone: loss === n && !beatBench && !beatEw ? 'bad' : 'mixed', lines };
}

// ---------- 畫面 ----------

const DEFAULT = { rule: 'R1', confirm: 1, minDist: 0, rel: 'ew', sort: 'trades' };

export class BacktestPanel {
  constructor(host, { nameOf = () => '', onClose = () => {} } = {}) {
    this.host = host; this.nameOf = nameOf; this.onClose = onClose;
    this.s = { ...DEFAULT };
    const el = this.el = document.createElement('aside');
    el.className = 'bt-panel'; el.hidden = true;
    el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', '輪動回測');
    host.append(el);
    el.addEventListener('click', (e) => this.onClick(e));
    this.onKey = (e) => { if (e.key === 'Escape' && !el.hidden) { e.stopPropagation(); this.close(); } };
    window.addEventListener('keydown', this.onKey, true);
    this.ro = new ResizeObserver(() => this.drawCharts());
    this.ro.observe(el);
  }

  get open() { return !this.el.hidden; }
  toggle() { if (this.open) this.close(); else this.show(); }
  close() { this.el.hidden = true; this.onClose(); }

  async show() {
    this.el.hidden = false;
    if (this.r) return this.render();
    this.el.innerHTML = '<div class="bt-head"><b>輪動回測</b><button type="button" class="bt-x" data-act="close" aria-label="關閉">✕</button></div><p class="bt-msg">讀取回測結果中…</p>';
    try {
      const res = await fetch('data/rrg-backtest.json', { cache: 'no-cache' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this.r = await res.json();
      this.render();
    } catch (err) {
      this.el.querySelector('.bt-msg').textContent = `讀不到回測結果（data/rrg-backtest.json：${err.message}）。本機請先執行 node scripts/rrg-backtest.mjs。`;
    }
  }

  onClick(e) {
    const b = e.target.closest('[data-act]'); if (!b) return;
    const { act, v } = b.dataset;
    if (act === 'close') return this.close();
    if (act === 'rule') this.s.rule = v;
    else if (act === 'confirm') this.s.confirm = Number(v);
    else if (act === 'dist') this.s.minDist = Number(v);
    else if (act === 'rel') this.s.rel = v;
    else if (act === 'sort') this.s.sort = v;
    else return;
    this.render();
  }

  seg(act, opts, cur) {
    return `<span class="bt-seg">${opts.map(([v, label]) => `<button type="button" data-act="${act}" data-v="${v}" class="${String(v) === String(cur) ? 'on' : ''}">${label}</button>`).join('')}</span>`;
  }

  render() {
    const r = this.r, s = this.s;
    const c = conclusion(r);
    const isR4 = s.rule === 'R4';
    const top = `
      <div class="bt-head"><b>輪動回測</b><span class="dim">${esc(r.range.from)} ～ ${esc(r.range.to)} · ${r.range.days} 個交易日 · ${r.industries.length} 個產業</span>
        <button type="button" class="bt-x" data-act="close" aria-label="關閉" title="關閉（Esc）">✕</button></div>
      <div class="bt-verdict ${c.tone}"><b>${c.tone === 'bad' ? '結論：照這些規則買賣產業，歷史上是虧錢的。' : '結論'}</b>${c.lines.map((l) => `<p>${esc(l)}</p>`).join('')}
        <p class="dim">這是對輪動圖訊號的歷史檢驗，不是可以照做的策略，也不是買賣建議。</p></div>
      <div class="bt-ctl">
        <div>規則 ${this.seg('rule', Object.entries(RULE_LABEL), s.rule)}</div>
        <div>確認天數 ${this.seg('confirm', r.params.confirms.map((x) => [x, `${x} 天`]), s.confirm)}
          最短距離 ${this.seg('dist', r.params.minDists.map((x) => [x, x.toFixed(1)]), s.minDist)}</div>
        <p class="dim">確認天數＝連續幾天待在新象限才算換象限；最短距離＝離中心（100, 100）至少多遠才算數。全部組合都列出來，沒有只挑最好的。</p>
      </div>`;
    this.el.innerHTML = top + (isR4 ? this.renderR4() : this.renderRule()) + this.renderNotes();
    this.drawCharts();
  }

  renderRule() {
    const r = this.r, s = this.s;
    const v = variantOf(r, s.rule, s.confirm, s.minDist);
    if (!v) return '<p class="bt-msg">沒有這組參數的結果。</p>';
    const m = v.summary, g = m.gross ?? {};
    const kpi = (label, val, cls = '') => `<div><label>${label}</label><b class="${cls}">${val}</b></div>`;
    const tone = (x) => (finite(x) ? (x > 0 ? 'up' : x < 0 ? 'down' : '') : '');
    const yearRows = v.byYear.map((y) => `<tr><td>${y.year}</td><td>${y.trades}</td><td>${pct(y.winRate, 0)}</td><td class="${tone(y.meanExcess)}">${spct(y.meanExcess)}</td><td class="${tone(y.stratRet)}">${spct(y.stratRet)}</td><td class="${tone(y.benchRet)}">${spct(y.benchRet)}</td></tr>`).join('');
    const key = { trades: (x) => -x.trades, win: (x) => -(x.winRate ?? -1), ret: (x) => -(x.meanRet ?? -9), excess: (x) => -(x.meanExcess ?? -9) }[s.sort];
    const inds = [...v.byIndustry].sort((a, b) => key(a) - key(b) || a.name.localeCompare(b.name, 'zh-Hant'));
    const th = (k, label) => `<th><button type="button" data-act="sort" data-v="${k}" class="${s.sort === k ? 'on' : ''}">${label}${s.sort === k ? ' ▾' : ''}</button></th>`;
    const indRows = inds.map((x) => `<tr><td>${esc(x.name)}${NEW_CATEGORIES.has(x.name) ? '<sup>*</sup>' : ''}</td><td>${x.trades}</td><td>${pct(x.winRate, 0)}</td><td class="${tone(x.meanRet)}">${spct(x.meanRet)}</td><td class="${tone(x.meanExcess)}">${spct(x.meanExcess)}</td></tr>`).join('');
    const io = (t) => `${t.trades} 筆、平均每筆 ${spct(t.meanRet)}、勝率 ${pct(t.winRate, 0)}`;
    return `
      <p class="bt-rule">${esc(r.rules[s.rule] ?? '')}</p>
      <div class="bt-kpi">
        ${kpi('交易次數', m.trades)}${kpi('勝率', pct(m.winRate, 0))}${kpi('平均每筆（扣成本）', spct(m.meanRet, 2), tone(m.meanRet))}
        ${kpi('平均持有', `${finite(m.avgDays) ? m.avgDays.toFixed(1) : '—'} 天`)}${kpi('年化報酬', spct(m.cagr), tone(m.cagr))}${kpi('最大回撤', spct(m.maxDD), 'down')}
        ${kpi('不算成本 年化', spct(g.cagr), tone(g.cagr))}${kpi('加權報酬指數 年化', spct(r.benchmark.stats.cagr), tone(r.benchmark.stats.cagr))}${kpi('產業等權 年化', spct(r.equalWeight.stats.cagr), tone(r.equalWeight.stats.cagr))}
      </div>
      <p class="dim bt-small">平均超額（每筆相對加權報酬指數）${spct(m.meanExcess, 2)} · 有持股的日子 ${pct(m.exposure, 0)} · 前段（${esc(r.range.split)} 以前）${io(v.inSample)}；後段 ${io(v.outSample)}</p>
      <div class="bt-legend"><span><i style="background:var(--cyan)"></i>規則（扣成本）</span><span><i class="dash" style="border-color:var(--violet)"></i>同訊號不算成本</span><span><i style="background:var(--amber)"></i>加權報酬指數</span><span><i class="dot"></i>產業等權</span><span class="dim">對數刻度，起點＝1</span></div>
      <canvas class="bt-eq" height="200"></canvas>
      <canvas class="bt-dd" height="64"></canvas>
      <div class="bt-tables">
        <div><h4>分年度</h4><table><thead><tr><th>年</th><th>次數</th><th>勝率</th><th>平均超額</th><th>規則</th><th>報酬指數</th></tr></thead><tbody>${yearRows}</tbody></table>
          <p class="dim bt-small">次數、勝率、超額依訊號日的年份；「規則」「報酬指數」是那一年淨值的漲跌。</p></div>
        <div><h4>分產業 <span class="dim">（點標題排序）</span></h4><table class="bt-sortable"><thead><tr><th>產業</th>${th('trades', '次數')}${th('win', '勝率')}${th('ret', '平均')}${th('excess', '超額')}</tr></thead><tbody>${indRows}</tbody></table>
          <p class="dim bt-small">* 證交所近年新增的類別，成立前的日子是用現行分類回推的。</p></div>
      </div>
      ${this.renderTrades(v)}`;
  }

  renderTrades(v) {
    if (!v.trades) return '<p class="dim bt-small">交易明細只附預設參數（確認 1 天、距離 0.0）。</p>';
    const last = v.trades.slice(-12).reverse();
    const name = (id) => { const n = this.nameOf(id); return n ? `${esc(n)}` : esc(id); };
    const rows = last.map((t) => `<tr><td>${esc(t.in)}</td><td>${t.open ? '持有中' : esc(t.out)}</td><td>${esc(t.ind)}</td><td class="bt-stocks">${t.stocks.map(name).join('、')}</td><td class="${t.ret > 0 ? 'up' : t.ret < 0 ? 'down' : ''}">${spct(t.ret)}</td></tr>`).join('');
    return `<div class="bt-trades"><h4>最近的交易 <span class="dim">（共 ${v.trades.length} 筆；每個產業買前一天近 20 日成交值最大的 5 檔、等權）</span></h4>
      <table><thead><tr><th>進場</th><th>出場</th><th>產業</th><th>買的股票</th><th>報酬（扣成本）</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }

  renderR4() {
    const r = this.r, s = this.s;
    const ev = r.events.find((e) => e.confirm === s.confirm && e.minDist === s.minDist);
    if (!ev) return '<p class="bt-msg">沒有這組參數的結果。</p>';
    this.ev = ev;
    const ew = s.rel === 'ew';
    const rows = ev.rows.map((x) => `<tr><td><i class="sw" style="background:${EVENT_COLOR[x.event]}"></i>${EVENT_LABEL[x.event] ?? esc(x.event)}</td><td>${x.h} 天</td><td>${x.n}</td>
      <td class="${(ew ? x.ewMean : x.mean) > 0 ? 'up' : 'down'}">${spct(ew ? x.ewMean : x.mean, 2)}</td><td>${pct(ew ? x.ewWinRate : x.winRate, 0)}</td>${ew ? '' : `<td>${spct(x.p25, 1)} ～ ${spct(x.p75, 1)}</td>`}</tr>`).join('');
    return `
      <p class="bt-rule">${esc(r.rules.R4 ?? '')}</p>
      <div class="bt-ctl"><div>超額相對 ${this.seg('rel', [['ew', '所有產業等權'], ['bench', '加權報酬指數']], s.rel)}</div>
        <p class="dim">加權報酬指數被少數大型股帶著走（這段期間年化 ${spct(r.benchmark.stats.cagr)}，產業等權只有 ${spct(r.equalWeight.stats.cagr)}），所以幾乎每種事件相對它都是負的；相對產業等權比較能看出換象限本身有沒有意義。</p></div>
      <div class="bt-legend">${Object.entries(EVENT_LABEL).map(([k, l]) => `<span><i style="background:${EVENT_COLOR[k]}"></i>${l}</span>`).join('')}${ew ? '' : '<span class="dim">色帶＝25%～75% 區間</span>'}</div>
      <canvas class="bt-ev" height="220"></canvas>
      <table class="bt-evt"><thead><tr><th>換象限</th><th>之後</th><th>次數</th><th>平均超額</th><th>贏的比例</th>${ew ? '' : '<th>25%～75%</th>'}</tr></thead><tbody>${rows}</tbody></table>`;
  }

  renderNotes() {
    const r = this.r;
    const u = Object.entries(r.bias?.unclassifiedShare ?? {}).map(([y, v]) => `${y} ${pct(v, 1)}`).join('、');
    return `<div class="bt-notes"><h4>假設與限制</h4><ul>${r.notes.map((n) => `<li>${esc(n)}</li>`).join('')}
      ${u ? `<li>沒有產業分類（多半是已下市）的股票佔全市場成交值：${esc(u)}。</li>` : ''}
      <li>一買一賣成本 ${pct(r.params.roundTripCost, 3)}（手續費 ${pct(r.params.feeRate, 4)} × ${r.params.feeDiscount} 折 ×2、證交稅 ${pct(r.params.taxRate, 1)}）；結果產生時間 ${esc(String(r.generatedAt).slice(0, 10))}。</li></ul>
      <p class="bt-disclaimer">以上為歷史資料的統計結果，不代表未來表現，也不是投資建議。</p></div>`;
  }

  // ---------- 圖 ----------

  drawCharts() {
    if (!this.open || !this.r) return;
    const eq = this.el.querySelector('.bt-eq');
    if (eq) this.drawEquity(eq, this.el.querySelector('.bt-dd'));
    const evc = this.el.querySelector('.bt-ev');
    if (evc) this.drawEvents(evc);
  }

  prep(cv) {
    const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = Number(cv.getAttribute('height'));
    if (!w) return null;
    cv.style.height = `${h}px`;
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    const ctx = cv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.font = '10px "JetBrains Mono", Menlo, monospace'; ctx.textBaseline = 'middle';
    return { ctx, w, h };
  }

  drawEquity(cv, ddCv) {
    const r = this.r, s = this.s, v = variantOf(r, s.rule, s.confirm, s.minDist);
    const P = this.prep(cv); if (!P || !v) return;
    const { ctx, w, h } = P, L = 42, R = 8, T = 8, B = 18;
    const series = [
      { d: r.equalWeight.equity, c: '#8aa0b8', dash: [2, 3] },
      { d: r.benchmark.equity, c: '#ffc857' },
      { d: v.equityGross, c: '#a68bff', dash: [5, 4] },
      { d: v.equity, c: '#3ee8ff', wide: true },
    ].filter((x) => x.d);
    const all = series.flatMap((x) => x.d).filter((y) => y > 0);
    let lo = Math.log(Math.min(...all)), hi = Math.log(Math.max(...all));
    const pad = (hi - lo) * 0.06 || 0.1; lo -= pad; hi += pad;
    const n = r.dates.length;
    const X = (i) => L + ((w - L - R) * i) / Math.max(1, n - 1);
    const Y = (y) => T + (h - T - B) * (1 - (Math.log(y) - lo) / (hi - lo));
    // 刻度：1 的倍數（0.1、0.2、0.5、1、2、3…）
    ctx.strokeStyle = '#18263a'; ctx.fillStyle = '#5f7590'; ctx.lineWidth = 1; ctx.textAlign = 'right';
    for (const t of [0.05, 0.1, 0.2, 0.3, 0.5, 0.7, 1, 1.5, 2, 3, 4, 5]) {
      const lt = Math.log(t); if (lt < lo || lt > hi) continue;
      const y = Y(t); ctx.beginPath(); ctx.moveTo(L, y); ctx.lineTo(w - R, y); ctx.stroke(); ctx.fillText(t.toFixed(t < 0.1 ? 2 : 1), L - 4, y);
    }
    this.yearTicks(ctx, X, h - 8, T, h - B);
    ctx.strokeStyle = '#5f7590'; ctx.setLineDash([]); ctx.beginPath(); ctx.moveTo(L, Y(1)); ctx.lineTo(w - R, Y(1)); ctx.stroke();
    for (const sr of series) {
      ctx.strokeStyle = sr.c; ctx.lineWidth = sr.wide ? 1.8 : 1.2; ctx.setLineDash(sr.dash ?? []);
      ctx.beginPath(); sr.d.forEach((y, i) => (i ? ctx.lineTo(X(i), Y(y)) : ctx.moveTo(X(i), Y(y)))); ctx.stroke();
    }
    ctx.setLineDash([]); ctx.textAlign = 'left';
    const end = (y, c) => { ctx.fillStyle = c; ctx.fillText(y.toFixed(2), Math.min(w - 34, X(n - 1) - 30), Y(y) - 7); };
    end(v.equity.at(-1), '#3ee8ff');
    // 回撤（規則扣成本）
    const D = ddCv && this.prep(ddCv); if (!D) return;
    const dd = []; let peak = 0; for (const y of v.equity) { peak = Math.max(peak, y); dd.push(y / peak - 1); }
    const mn = Math.min(-0.05, ...dd), dh = D.h - 14;
    const YD = (x) => 2 + (dh - 2) * (x / mn);
    D.ctx.fillStyle = 'rgba(32,214,138,.25)'; D.ctx.strokeStyle = '#20d68a';
    D.ctx.beginPath(); D.ctx.moveTo(X(0), YD(0)); dd.forEach((x, i) => D.ctx.lineTo(X(i), YD(x))); D.ctx.lineTo(X(n - 1), YD(0)); D.ctx.closePath(); D.ctx.fill();
    D.ctx.fillStyle = '#5f7590'; D.ctx.textAlign = 'right'; D.ctx.fillText('回撤', L - 4, 8); D.ctx.fillText(spct(mn, 0), L - 4, YD(mn));
    D.ctx.strokeStyle = '#18263a'; D.ctx.beginPath(); D.ctx.moveTo(L, YD(0)); D.ctx.lineTo(w - R, YD(0)); D.ctx.stroke();
  }

  yearTicks(ctx, X, ty, y0, y1) {
    const d = this.r.dates; ctx.textAlign = 'center'; ctx.fillStyle = '#5f7590'; ctx.strokeStyle = '#132033';
    d.forEach((s, i) => {
      if (i && s.slice(0, 4) !== d[i - 1].slice(0, 4)) { const x = X(i); ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y1); ctx.stroke(); ctx.fillText(s.slice(0, 4), x, ty); }
    });
  }

  drawEvents(cv) {
    const P = this.prep(cv); if (!P || !this.ev) return;
    const { ctx, w, h } = P, L = 46, R = 30, T = 10, B = 22, ew = this.s.rel === 'ew';
    const hs = this.r.params.horizons;
    const X = (k) => L + ((w - L - R) * k) / Math.max(1, hs.length - 1);
    const val = (x) => (ew ? x.ewMean : x.mean);
    const ys = this.ev.rows.flatMap((x) => (ew ? [val(x)] : [x.p25, x.p75])).filter(finite);
    let lo = Math.min(0, ...ys), hi = Math.max(0, ...ys); const pad = (hi - lo) * 0.08 || 0.01; lo -= pad; hi += pad;
    const Y = (y) => T + (h - T - B) * (1 - (y - lo) / (hi - lo));
    ctx.strokeStyle = '#18263a'; ctx.fillStyle = '#5f7590'; ctx.textAlign = 'right';
    const step = (hi - lo) > 0.15 ? 0.05 : (hi - lo) > 0.06 ? 0.02 : 0.01;
    for (let t = Math.ceil(lo / step) * step; t <= hi; t += step) { const y = Y(t); ctx.beginPath(); ctx.moveTo(L, y); ctx.lineTo(w - R, y); ctx.stroke(); ctx.fillText(spct(t, 0), L - 4, y); }
    ctx.strokeStyle = '#5f7590'; ctx.beginPath(); ctx.moveTo(L, Y(0)); ctx.lineTo(w - R, Y(0)); ctx.stroke();
    ctx.textAlign = 'center'; hs.forEach((d, k) => ctx.fillText(`${d} 天後`, X(k), h - 8));
    for (const e of Object.keys(EVENT_LABEL)) {
      const rows = hs.map((d) => this.ev.rows.find((x) => x.event === e && x.h === d));
      const c = EVENT_COLOR[e];
      if (!ew) {
        ctx.fillStyle = c + '22'; ctx.beginPath();
        rows.forEach((x, k) => (k ? ctx.lineTo(X(k), Y(x.p75)) : ctx.moveTo(X(k), Y(x.p75))));
        [...rows].reverse().forEach((x, j) => ctx.lineTo(X(rows.length - 1 - j), Y(x.p25)));
        ctx.closePath(); ctx.fill();
      }
      ctx.strokeStyle = c; ctx.lineWidth = 1.6; ctx.beginPath();
      rows.forEach((x, k) => (k ? ctx.lineTo(X(k), Y(val(x))) : ctx.moveTo(X(k), Y(val(x))))); ctx.stroke();
      ctx.fillStyle = c; rows.forEach((x, k) => { ctx.beginPath(); ctx.arc(X(k), Y(val(x)), 2.5, 0, Math.PI * 2); ctx.fill(); });
    }
  }
}
