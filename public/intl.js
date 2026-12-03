// 「國際連動」分頁：美股、債匯、亞股、台指期卡片，台積電 ADR 溢價，隔夜費半 → 隔天加權散佈圖。
// 資料來自 snapshot.intl（lib/intl.mjs）。
const C = { cyan: '#3ee8ff', violet: '#a68bff', amber: '#ffc857', up: '#ff4d5e', down: '#20d68a', dim: '#5f7590', line: '#18263a', text: '#c9d6e8' };
const fmt = (v, d = 2) => (Number.isFinite(v) ? v.toLocaleString('zh-TW', { minimumFractionDigits: d, maximumFractionDigits: d }) : '--');
const signed = (v, d = 2) => (Number.isFinite(v) ? (v > 0 ? '+' : '') + fmt(v, d) : '--');
const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'down' : 'dim');
const md = (iso) => (iso ? iso.slice(5).replace('-', '/') : '--');
const TZ = { 'America/New_York': '美東', 'Asia/Tokyo': '東京', 'Asia/Seoul': '首爾', 'Asia/Taipei': '台北' };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function ctxOf(canvas) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = canvas.clientWidth, h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
  ctx.font = '10px "SF Mono", Menlo, monospace';
  return { ctx, w, h };
}

function spark(canvas, arr, { zero = false } = {}) {
  const { ctx, w, h } = ctxOf(canvas);
  const d = (arr ?? []).filter(Number.isFinite);
  if (d.length < 2 || !w || !h) return;
  let lo = Math.min(...d), hi = Math.max(...d);
  if (zero) { lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
  const X = (i) => 1 + (i / (d.length - 1)) * (w - 4), Y = (v) => h - 2 - ((v - lo) / (hi - lo || 1)) * (h - 4);
  const up = d.at(-1) >= d[0], col = up ? C.up : C.down;
  if (zero) { ctx.strokeStyle = C.line; ctx.setLineDash([2, 3]); ctx.beginPath(); ctx.moveTo(0, Y(0)); ctx.lineTo(w, Y(0)); ctx.stroke(); ctx.setLineDash([]); }
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, up ? 'rgba(255,77,94,.28)' : 'rgba(32,214,138,.28)'); g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.beginPath(); d.forEach((v, i) => ctx.lineTo(X(i), Y(v))); ctx.lineTo(X(d.length - 1), h); ctx.lineTo(X(0), h); ctx.fillStyle = g; ctx.fill();
  ctx.beginPath(); d.forEach((v, i) => ctx.lineTo(X(i), Y(v))); ctx.strokeStyle = col; ctx.lineWidth = 1.2; ctx.stroke();
  ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(X(d.length - 1), Y(d.at(-1)), 1.8, 0, 7); ctx.fill();
}

export class IntlPanel {
  constructor(root) {
    this.root = root;
    this.cards = root.querySelector('#iCards');
    this.adrEl = root.querySelector('#iAdr');
    this.statEl = root.querySelector('#iStat');
    this.footEl = root.querySelector('#iFoot');
    this.cv = root.querySelector('#cOvernight');
    this.tip = root.querySelector('#oTip');
    this.win = 60;
    this.data = null;
    root.querySelectorAll('.i-win button').forEach((b) => b.addEventListener('click', () => {
      this.win = Number(b.dataset.win);
      root.querySelectorAll('.i-win button').forEach((x) => x.classList.toggle('on', x === b));
      this.drawScatter();
    }));
    this.cv.addEventListener('mousemove', (e) => this.hover(e.offsetX, e.offsetY));
    this.cv.addEventListener('mouseleave', () => { this.hoverIdx = -1; this.tip.style.display = 'none'; this.drawScatter(); });
  }

  // 標頭的小標籤：美股與台股各是哪一天
  tag() {
    const i = this.data;
    if (!i) return '無資料';
    const us = i.items.find((x) => x.key === 'sox')?.date;
    return `美股 ${md(us)}（美東） · 台股 ${md(i.twDate)}`;
  }

  update(intl) {
    this.data = intl;
    if (!intl) {
      this.cards.innerHTML = '<div class="i-empty">國際資料暫時抓不到，稍後會自動重試</div>';
      this.adrEl.innerHTML = ''; this.statEl.innerHTML = ''; this.footEl.textContent = '';
      return;
    }
    const list = intl.items.map((x) => this.cardFor(x));
    const f = intl.futures;
    if (f?.day) list.push({
      key: 'txd', name: '台指期 日盤', sym: `${f.day.contract.slice(4)}月`, group: 'fut', value: f.day.close, change: f.day.change, pct: f.day.pct, digits: 0, spark: f.day.spark,
      dt: `台北 ${md(f.day.date)} 收盤`, title: `台指期近月（${f.day.contract}）日盤 08:45–13:45\n成交量 ${fmt(f.day.volume, 0)} 口\n來源：${f.source}`,
      x: Number.isFinite(f.day.basis) ? `基差 <b class="${cls(f.day.basis)}">${signed(f.day.basis, 0)}</b> 點` : '',
    });
    if (f?.night) list.push({
      key: 'txn', name: '台指期 夜盤', sym: `${f.night.contract.slice(4)}月`, group: 'fut', value: f.night.close, change: f.night.change, pct: f.night.pct, digits: 0, spark: f.night.spark,
      dt: `台北 ${md(f.night.start)}晚～${md(f.night.date)}晨`, title: `台指期近月（${f.night.contract}）夜盤，涵蓋前一晚美股交易時段\n${f.night.start ?? '前一交易日'} 15:00 到 ${f.night.date} 05:00（台北時間）\n成交量 ${fmt(f.night.volume, 0)} 口\n來源：${f.source}`,
      x: `量 <b>${fmt(f.night.volume, 0)}</b> 口`,
    });
    this.list = list;
    this.cards.innerHTML = list.map((c) => `
      <div class="i-card ${c.group}" title="${esc(c.title)}">
        <div class="nm">${c.name}<span>${c.sym ?? ''}</span></div>
        <div class="val">${fmt(c.value, c.digits ?? 2)}${c.unit === '%' ? '<span class="dim" style="font-size:10px">%</span>' : ''}</div>
        <div class="chg ${cls(c.change)}">${c.bp ? `${signed(c.change * 100, 1)} bp` : `${signed(c.change, c.digits ?? 2)}　${signed(c.pct)}%`}</div>
        <canvas data-k="${c.key}"></canvas>
        ${c.x ? `<div class="x">${c.x}</div>` : ''}
        <div class="dt">${c.dt}</div>
      </div>`).join('');
    this.renderAdr();
    this.draw();
  }

  cardFor(x) {
    const tz = TZ[x.tz] ?? x.tz;
    const dt = x.live ? `${tz} ${md(x.date)} <em>盤中</em>` : `${tz} ${md(x.date)} 收盤`;
    const title = [
      `${x.name}（${x.sym}）`,
      `資料日：${x.date}（${tz}當地日期${x.group === 'us' || x.group === 'risk' ? '，台北時間是隔天清晨收盤' : ''}）`,
      x.prevDate ? `漲跌比較：${x.prevDate} → ${x.date}` : '',
      x.live ? `盤中最新：${x.asOf ? new Date(x.asOf).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false }) + '（台北時間）' : ''}` : '',
      `來源：${x.source}`,
    ].filter(Boolean).join('\n');
    let extra = '';
    if (x.key === 'tsm' && this.data?.adr) extra = `溢價 <b class="${cls(this.data.adr.premium)}">${signed(this.data.adr.premium)}%</b>`;
    return { ...x, dt, title, x: extra };
  }

  renderAdr() {
    const a = this.data?.adr;
    if (!a) { this.adrEl.innerHTML = '<div class="i-bhead"><b>台積電 ADR 溢價</b></div><div class="i-empty">資料不足</div>'; return; }
    const avg = a.spark.reduce((s, v) => s + v, 0) / a.spark.length;
    this.adrEl.dataset.id = '2330'; this.adrEl.dataset.name = '台積電';
    this.adrEl.title = `溢價 =（ADR 收盤 × USD/TWD ÷ 5）÷ 台股 2330 收盤 − 1\n點一下看 2330 K 線\n來源：${a.source}`;
    this.adrEl.style.cursor = 'pointer';
    this.adrEl.innerHTML = `
      <div class="i-bhead"><b>台積電 ADR 溢價</b><span class="tag">1 ADR = 5 股</span></div>
      <div class="big2"><b class="${cls(a.premium)}">${signed(a.premium)}%</b><span class="dim">近 ${a.spark.length} 日平均 ${signed(avg, 1)}%</span></div>
      <div class="rows">
        <span>TSM 收盤（美東 ${md(a.date)}）</span><b>${fmt(a.adr)} USD</b>
        <span>USD/TWD（${md(a.fxDate)}）</span><b>${fmt(a.rate, 3)}</b>
        <span>折合每股</span><b>${fmt(a.adrTwd, 1)} 元</b>
        <span>2330 收盤（台北 ${md(a.twDate)}）</span><b>${fmt(a.tw, a.tw >= 1000 ? 0 : 1)} 元</b>
      </div>
      <canvas id="cAdr"></canvas>`;
  }

  draw() {
    if (!this.data || !this.root.offsetWidth) return; // 分頁沒顯示時不畫
    for (const c of this.list ?? []) { const cv = this.cards.querySelector(`canvas[data-k="${c.key}"]`); if (cv) spark(cv, c.spark); }
    const ca = this.adrEl.querySelector('#cAdr'); if (ca) spark(ca, this.data.adr?.spark, { zero: true });
    this.drawScatter();
  }

  drawScatter() {
    const o = this.data?.overnight;
    if (!o?.pairs?.length || !this.root.offsetWidth) { if (o === null) this.statEl.textContent = '資料不足'; return; }
    const st = this.win === 20 ? o.s20 : o.s60;
    const pts = o.pairs.slice(-this.win);
    this.pts = pts;
    if (st) {
      this.statEl.innerHTML = `<span>相關係數 r <b>${fmt(st.r, 2)}</b></span><span>同方向 <b>${Math.round(st.sameDir * 100)}%</b></span><span>斜率 <b>${fmt(st.slope, 2)}</b></span><span>${st.n} 組</span>`;
      this.footEl.textContent = `美股 ${st.usFrom}～${st.usTo}（美東）→ 台股 ${st.from}～${st.to}`;
      this.footEl.title = '每一點＝美股一個交易日（美東日期）的費半漲跌，配上之後第一個台股交易日的加權指數漲跌；美股休市時不重複配對';
    }
    const { ctx, w, h } = ctxOf(this.cv);
    if (!w || !h) return;
    // X、Y 各自對稱縮放（費半波動通常比加權大）
    const mx = Math.max(1, ...pts.map((p) => Math.abs(p.x))) * 1.1, my = Math.max(1, ...pts.map((p) => Math.abs(p.y))) * 1.15;
    const L = 30, B = 14, T = 4, R = 6;
    const X = (v) => L + ((v + mx) / (2 * mx)) * (w - L - R), Y = (v) => T + ((my - v) / (2 * my)) * (h - T - B);
    this.map = { X, Y };
    // 象限底色：同方向（右上、左下）
    ctx.fillStyle = 'rgba(62,232,255,.035)';
    ctx.fillRect(X(0), Y(my), X(mx) - X(0), Y(0) - Y(my)); ctx.fillRect(X(-mx), Y(0), X(0) - X(-mx), Y(-my) - Y(0));
    ctx.strokeStyle = C.line; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(L, Y(0)); ctx.lineTo(w - R, Y(0)); ctx.moveTo(X(0), T); ctx.lineTo(X(0), h - B); ctx.stroke();
    ctx.fillStyle = C.dim; ctx.textAlign = 'right';
    const step = (m) => (m > 8 ? 4 : m > 4 ? 2 : 1);
    const ty = step(my), tx = step(mx);
    for (let v = -Math.floor(my / ty) * ty; v <= my; v += ty) if (v) ctx.fillText((v > 0 ? '+' : '') + v + '%', L - 3, Y(v) + 3);
    ctx.textAlign = 'center';
    for (let v = -Math.floor(mx / tx) * tx; v <= mx; v += tx) if (v) ctx.fillText((v > 0 ? '+' : '') + v, X(v), h - 3);
    ctx.textAlign = 'left'; ctx.fillText('費半 %（美東）→', X(0) + 4, h - B - 3);
    ctx.save(); ctx.translate(L + 10, T + 2); ctx.fillText('↑ 隔天加權 %', 0, 8); ctx.restore();
    // 迴歸線
    if (st && Number.isFinite(st.slope)) {
      ctx.strokeStyle = 'rgba(166,139,255,.7)'; ctx.setLineDash([4, 3]); ctx.beginPath();
      ctx.save(); ctx.beginPath(); ctx.rect(L, T, w - L - R, h - T - B); ctx.clip();
      ctx.beginPath(); ctx.moveTo(X(-mx), Y(st.icpt - st.slope * mx)); ctx.lineTo(X(mx), Y(st.icpt + st.slope * mx)); ctx.stroke(); ctx.setLineDash([]); ctx.restore();
    }
    // 點：越新越亮
    pts.forEach((p, i) => {
      const k = (i + 1) / pts.length;
      ctx.fillStyle = (p.y >= 0 ? 'rgba(255,77,94,' : 'rgba(32,214,138,') + (0.25 + 0.6 * k).toFixed(2) + ')';
      ctx.beginPath(); ctx.arc(X(p.x), Y(p.y), i === this.hoverIdx ? 5 : 3, 0, 7); ctx.fill();
    });
    const last = pts.at(-1);
    ctx.strokeStyle = C.amber; ctx.lineWidth = 1.3; ctx.beginPath(); ctx.arc(X(last.x), Y(last.y), 7, 0, 7); ctx.stroke();
    ctx.fillStyle = C.amber; ctx.textAlign = X(last.x) > w * 0.7 ? 'right' : 'left';
    ctx.fillText(`最新 ${md(last.us)}→${md(last.tw)}`, X(last.x) + (ctx.textAlign === 'right' ? -10 : 10), Y(last.y) - 8);
    if (this.hoverIdx >= 0 && pts[this.hoverIdx]) {
      const p = pts[this.hoverIdx];
      ctx.strokeStyle = C.cyan; ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(X(p.x), Y(p.y), 7, 0, 7); ctx.stroke();
    }
  }

  hover(x, y) {
    if (!this.pts || !this.map) return;
    let best = -1, bd = 12 * 12;
    this.pts.forEach((p, i) => { const dx = this.map.X(p.x) - x, dy = this.map.Y(p.y) - y, d = dx * dx + dy * dy; if (d < bd) { bd = d; best = i; } });
    if (best !== this.hoverIdx) { this.hoverIdx = best; this.drawScatter(); }
    if (best < 0) { this.tip.style.display = 'none'; return; }
    const p = this.pts[best];
    this.tip.style.display = 'block';
    this.tip.style.left = Math.min(this.cv.offsetLeft + x + 12, this.cv.offsetLeft + this.cv.clientWidth - 220) + 'px';
    this.tip.style.top = this.cv.offsetTop + y + 14 + 'px';
    this.tip.innerHTML = `美東 <b>${p.us}</b> 費半 <span class="${cls(p.x)}">${signed(p.x)}%</span><br>台北 <b>${p.tw}</b> 加權 <span class="${cls(p.y)}">${signed(p.y)}%</span>`;
  }
}
