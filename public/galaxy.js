// 市場星系：每一檔股票是一顆粒子，依產業聚成星團，
// 半徑隨漲跌幅外推/內縮，顏色＝漲跌（紅漲綠跌），大小＝成交值，觸手連到核心。
const UP = [255, 77, 94], DOWN = [32, 214, 138], FLAT = [110, 128, 150];

function rng(seed) { let s = seed >>> 0 || 1; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
function hash(str) { let h = 2166136261; for (const c of str) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; }
function gauss(r) { return Math.sqrt(-2 * Math.log(r() + 1e-9)) * Math.cos(2 * Math.PI * r()); }
const norm = (v) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };

export class Galaxy {
  constructor(canvas, tip, onPick) {
    this.cv = canvas; this.tip = tip; this.onPick = onPick;
    this.yaw = 0.4; this.pitch = 0.32; this.vyaw = 0.0018; this.drag = null; this.hover = null;
    this.pts = []; this.clusters = []; this.t0 = performance.now(); this.intro = 0;
    this.resize();
    canvas.addEventListener('pointerdown', (e) => { this.drag = { x: e.clientX, y: e.clientY, yaw: this.yaw, pitch: this.pitch, moved: false }; canvas.setPointerCapture(e.pointerId); });
    canvas.addEventListener('pointermove', (e) => {
      if (this.drag) {
        const dx = e.clientX - this.drag.x, dy = e.clientY - this.drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) this.drag.moved = true;
        this.yaw = this.drag.yaw + dx * 0.008; this.pitch = Math.max(-1.2, Math.min(1.2, this.drag.pitch + dy * 0.006));
      }
      this.mouse = { x: e.offsetX, y: e.offsetY };
    });
    canvas.addEventListener('pointerup', () => {
      if (this.drag && !this.drag.moved && this.hover) this.onPick(this.hover.id, this.hover.name);
      this.drag = null;
    });
    canvas.addEventListener('pointerleave', () => { this.mouse = null; this.tip.style.display = 'none'; });
    requestAnimationFrame((t) => this.frame(t));
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.w = this.cv.clientWidth; this.h = this.cv.clientHeight; this.dpr = dpr;
    this.cv.width = Math.round(this.w * dpr); this.cv.height = Math.round(this.h * dpr);
  }

  setData(stocks, industries) {
    const top = industries.slice(0, 26).map((i) => i.name);
    const N = top.length;
    // 產業中心：費波那契球面均勻分佈，成交值大的產業排前面
    const centers = {};
    // 大產業交錯分散到球面各處，避免全擠在同一側
    const order = Array.from({ length: N }, (_, i) => (i * (N % 11 ? 11 : 7)) % N);
    top.forEach((name, j) => {
      const i = order[j];
      const y = 1 - (i + 0.5) / N * 2, r = Math.sqrt(1 - y * y), th = i * 2.399963;
      centers[name] = [Math.cos(th) * r, y, Math.sin(th) * r];
    });
    this.clusters = industries.slice(0, 10).map((i) => ({ ...i, c: centers[i.name] }));
    const maxV = Math.max(...stocks.map((s) => s[4]));
    const old = new Map(this.pts.map((p) => [p.id, p]));
    this.pts = stocks.map(([id, name, ind, pct, value, close]) => {
      const r = rng(hash(id));
      const c = centers[ind] ?? norm([gauss(r), gauss(r), gauss(r)]);
      const spread = centers[ind] ? 0.42 : 0.9;
      const dir = norm([c[0] + gauss(r) * spread, c[1] + gauss(r) * spread, c[2] + gauss(r) * spread]);
      const rad = 1 + Math.max(-10, Math.min(10, pct)) / 26 + gauss(r) * 0.04;
      const k = Math.min(1, Math.abs(pct) / 7);
      const base = pct > 0 ? UP : pct < 0 ? DOWN : FLAT;
      const rgb = base.map((v, j) => Math.round(FLAT[j] + (v - FLAT[j]) * (0.35 + 0.65 * k)));
      const p = { id, name, ind, pct, value, close, pos: dir.map((v) => v * rad), core: c.map((v) => v * 0.22),
        ctrl: dir.map((v, j) => v * 0.55 + c[j] * 0.1), size: 0.7 + Math.sqrt(value / maxV) * 9, rgb, phase: r() * 6.28, hot: Math.abs(pct) >= 9.5 };
      const o = old.get(id); p.from = o ? o.pos : p.core.slice();
      return p;
    });
    this.labels = [...this.pts].sort((a, b) => b.value - a.value).slice(0, 10).map((p) => p.id);
    this.intro = performance.now();
  }

  project(v, cy, sy, cp, sp, S, cx, cyy) {
    const x = v[0] * cy - v[2] * sy, z1 = v[0] * sy + v[2] * cy;
    const y = v[1] * cp - z1 * sp, z = v[1] * sp + z1 * cp;
    const f = 3.2 / (3.2 + z);
    return [cx + x * S * f, cyy - y * S * f, z, f];
  }

  frame(t) {
    requestAnimationFrame((tt) => this.frame(tt));
    if (!this.w) return;
    const ctx = this.cv.getContext('2d');
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    if (!this.drag) this.yaw += this.vyaw;
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw), cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    const S = Math.min(this.w, this.h) * 0.34, cx = this.w / 2, cyy = this.h / 2 + 4;
    const intro = Math.min(1, (t - this.intro) / 1800), ease = 1 - Math.pow(1 - intro, 3);
    const P = (v) => this.project(v, cy, sy, cp, sp, S, cx, cyy);

    // 軌道環與核心光暈
    const glow = ctx.createRadialGradient(cx, cyy, 0, cx, cyy, S * 0.6);
    glow.addColorStop(0, 'rgba(166,139,255,.28)'); glow.addColorStop(.4, 'rgba(62,232,255,.06)'); glow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow; ctx.beginPath(); ctx.arc(cx, cyy, S * 0.6, 0, 7); ctx.fill();
    ctx.lineWidth = 1;
    for (const [rr, tilt, a] of [[1.45, 0.25, 0.22], [1.7, -0.5, 0.12]]) {
      ctx.beginPath();
      for (let i = 0; i <= 96; i++) {
        const th = (i / 96) * Math.PI * 2;
        const q = P([Math.cos(th) * rr, Math.sin(th) * rr * Math.sin(tilt), Math.sin(th) * rr * Math.cos(tilt)]);
        i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]);
      }
      ctx.strokeStyle = `rgba(62,232,255,${a})`; ctx.setLineDash([2, 5]); ctx.stroke(); ctx.setLineDash([]);
    }

    // 粒子位置（含進場動畫與微幅呼吸）
    const proj = [];
    const wob = t / 1400;
    for (const p of this.pts) {
      const b = 1 + Math.sin(wob + p.phase) * 0.012;
      const pos = p.pos.map((v, j) => (p.from[j] + (v - p.from[j]) * ease) * b);
      const q = P(pos);
      proj.push([p, q, P(p.core), P(p.ctrl.map((v) => v * (0.6 + 0.4 * ease)))]);
    }
    proj.sort((a, b) => b[1][2] - a[1][2]); // 由遠到近

    // 觸手：粒子連到產業核心
    for (const [p, q, c, k] of proj) {
      const depth = (1 - q[2]) / 2; // 0 遠 → 1 近
      ctx.strokeStyle = `rgba(${p.rgb[0]},${p.rgb[1]},${p.rgb[2]},${0.04 + depth * 0.14})`;
      ctx.beginPath(); ctx.moveTo(c[0], c[1]); ctx.quadraticCurveTo(k[0], k[1], q[0], q[1]); ctx.stroke();
    }
    // 粒子
    let near = null, nd = 14 * 14;
    for (const [p, q] of proj) {
      const depth = (1 - q[2]) / 2, r = Math.max(0.6, p.size * q[3] * 0.55);
      ctx.fillStyle = `rgba(${p.rgb[0]},${p.rgb[1]},${p.rgb[2]},${0.35 + depth * 0.65})`;
      ctx.beginPath(); ctx.arc(q[0], q[1], r, 0, 7); ctx.fill();
      if (p.hot) {
        ctx.strokeStyle = `rgba(${p.rgb[0]},${p.rgb[1]},${p.rgb[2]},${0.5 * (0.5 + 0.5 * Math.sin(t / 250 + p.phase))})`;
        ctx.beginPath(); ctx.arc(q[0], q[1], r + 3, 0, 7); ctx.stroke();
      }
      if (this.mouse) { const dx = q[0] - this.mouse.x, dy = q[1] - this.mouse.y, d = dx * dx + dy * dy; if (d < nd && depth > 0.3) { nd = d; near = [p, q]; } }
    }

    // 大型股標籤
    ctx.font = '10px "PingFang TC", sans-serif'; ctx.textAlign = 'left';
    const byId = new Map(proj.map((x) => [x[0].id, x]));
    const placed = [];
    const free = (x, y, w) => { if (placed.some((b) => x < b[0] + b[2] && x + w > b[0] && Math.abs(y - b[1]) < 14)) return false; placed.push([x, y, w]); return true; };
    for (const id of this.labels ?? []) {
      const e = byId.get(id); if (!e) continue;
      const [p, q] = e; if (q[2] > -0.1) continue;
      if (!free(q[0] + 18, q[1] - 12, ctx.measureText(p.name).width + 50)) continue;
      ctx.strokeStyle = 'rgba(201,214,232,.35)'; ctx.beginPath(); ctx.moveTo(q[0], q[1]); ctx.lineTo(q[0] + 12, q[1] - 12); ctx.lineTo(q[0] + 18, q[1] - 12); ctx.stroke();
      ctx.fillStyle = '#eaf3ff'; ctx.fillText(p.name, q[0] + 20, q[1] - 9);
      ctx.fillStyle = `rgb(${p.rgb})`; ctx.fillText((p.pct > 0 ? '+' : '') + p.pct.toFixed(2) + '%', q[0] + 20 + ctx.measureText(p.name).width + 4, q[1] - 9);
    }
    // 產業標籤
    ctx.font = '600 10.5px "PingFang TC", sans-serif';
    for (const c of this.clusters) {
      if (!c.c) continue;
      const q = P(c.c.map((v) => v * 1.32)); if (q[2] > 0.1) continue;
      const txt = `${c.name.replace(/業$/, '')} ${c.pct > 0 ? '+' : ''}${c.pct.toFixed(1)}%`;
      const w = ctx.measureText(txt).width + 10;
      if (!free(q[0] - w / 2, q[1], w)) continue;
      ctx.fillStyle = 'rgba(4,6,11,.7)'; ctx.fillRect(q[0] - w / 2, q[1] - 8, w, 15);
      ctx.strokeStyle = c.pct >= 0 ? 'rgba(255,77,94,.6)' : 'rgba(32,214,138,.6)'; ctx.strokeRect(q[0] - w / 2 + .5, q[1] - 7.5, w - 1, 14);
      ctx.fillStyle = '#dbe7f7'; ctx.textAlign = 'center'; ctx.fillText(txt, q[0], q[1] + 3.5); ctx.textAlign = 'left';
    }

    // 滑鼠提示
    this.hover = near ? near[0] : null;
    if (near && !this.drag) {
      const [p, q] = near;
      ctx.strokeStyle = '#3ee8ff'; ctx.beginPath(); ctx.arc(q[0], q[1], 8, 0, 7); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(q[0] - 14, q[1]); ctx.lineTo(q[0] - 9, q[1]); ctx.moveTo(q[0] + 9, q[1]); ctx.lineTo(q[0] + 14, q[1]); ctx.stroke();
      const tip = this.tip; tip.style.display = 'block';
      tip.style.left = Math.min(q[0] + 16, this.w - 190) + 'px'; tip.style.top = q[1] + 20 + 'px';
      tip.innerHTML = `<b>${p.id} ${p.name}</b>　<span style="color:rgb(${p.rgb})">${p.pct > 0 ? '+' : ''}${p.pct.toFixed(2)}%</span><br><span class="dim">${p.ind} · 收 ${p.close} · ${(p.value / 1e8).toFixed(1)} 億</span>`;
    } else if (!near) this.tip.style.display = 'none';
  }
}
