// 黑洞吸積盤：全市場依漲跌幅排名繞著黑洞轉。最強的在外圈發亮，越弱越被吸向事件視界，
// 跌停的貼在光子環上；內圈轉得快（克卜勒速度），盤面後半被重力透鏡彎到黑洞上下方，形成「眼睛」。
import { rng, clamp, smooth, lerp, TAU } from './util.js';

const RH = 0.3, RIN = 0.43, ROUT = 1.62, DUST = 1100, RINGS = 28, RSEG = 96;

export class BlackHoleMode {
  id = 'hole'; label = '黑洞'; title = '黑洞吸積盤：外圈＝強勢、被吸進中心＝弱勢';
  hint = '外圈＝強 · 中心＝弱 · 點擊看個股'; legend = '半徑＝漲跌排名 · 內圈轉得快'; rotate = true; pitch = -0.2;

  constructor() {
    const r = rng(0xb1ac);
    this.dust = Array.from({ length: DUST }, () => {
      const rad = RIN * 0.86 + (ROUT * 1.15 - RIN * 0.86) * Math.pow(r(), 1.7);
      return { r: rad, th: r() * TAU, y: (r() - 0.5) * 0.035 * rad, w: omega(rad), s: 0.6 + r() * 1.3 };
    });
  }

  radiusFor(q) { return RIN + (ROUT - RIN) * q; }

  setData(pts) {
    const n = pts.length;
    this.r = new Float32Array(n); this.th = new Float32Array(n); this.w = new Float32Array(n); this.y = new Float32Array(n);
    pts.forEach((p, i) => {
      const r = p.pct <= -9.5 ? RH * 1.2 + p.seed * 0.03 : this.radiusFor(p.q);
      this.r[i] = r; this.th[i] = p.seed * TAU * 7.31 % TAU; this.w[i] = omega(r);
      this.y[i] = (p.phase / TAU - 0.5) * 0.04 * r;
    });
    // 刻度環：+5%、0%、-5% 各落在哪個半徑（依排名換算）
    const sorted = pts.map((p) => p.pct).sort((a, b) => a - b);
    const below = (v) => { let lo = 0, hi = sorted.length; while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] < v) lo = m + 1; else hi = m; } return lo; };
    this.marks = [[5, '+5%'], [0, '平盤'], [-5, '-5%']].map(([v, txt]) => {
      const k = below(v), q = n > 1 ? k / (n - 1) : 0.5;
      return { v, txt, k, r: this.radiusFor(clamp(q, 0, 1)), n };
    }).filter((m) => m.k > 0 && m.k < n);
    this.down = pts.filter((p) => p.pct < 0).length;
  }

  // 投影＋重力透鏡：在黑洞後方的點，往外推到愛因斯坦環之外
  lens(V, x, y, z, out, second) {
    const q = V.P(x, y, z);
    const dx = q[0] - V.cx, dy = q[1] - V.cy, d = Math.hypot(dx, dy) + 1e-6;
    const E = this.E, w = smooth(-0.12, 0.3, q[2]);
    // 第二個像：出現在黑洞另一側、緊貼光子環外緣
    const dl = second ? -(E * 1.03 + (E - Math.abs((d - Math.sqrt(d * d + 4 * E * E)) / 2)) * 0.14) : (d + Math.sqrt(d * d + 4 * E * E)) / 2;
    const k = (d + w * (dl - d)) / d;
    out[0] = V.cx + dx * k; out[1] = V.cy + dy * k; out[2] = q[2]; out[3] = q[3]; out[4] = w;
    return out;
  }

  update(sec, V, out, pts) {
    this.E = RH * V.S * 1.1;
    const L = this.tmp ??= new Float32Array(5);
    for (let i = 0; i < pts.length; i++) {
      const r = this.r[i], th = this.th[i] + this.w[i] * sec;
      this.lens(V, Math.cos(th) * r, this.y[i], Math.sin(th) * r, L);
      const o = i * 5, q = pts[i].q;
      out[o] = L[0]; out[o + 1] = L[1]; out[o + 2] = clamp(0.62 - L[2] * 0.25, 0, 1);
      out[o + 3] = L[3] * (0.65 + 0.55 * q); out[o + 4] = 0.55 + 0.45 * q;
    }
  }

  back(ctx, V, a, sec) {
    const { cx, cy, S } = V;
    this.E = RH * V.S * 1.1;
    const E = this.E;
    ctx.save(); ctx.globalAlpha = a;
    const glow = ctx.createRadialGradient(cx, cy, E * 0.8, cx, cy, S * 2);
    glow.addColorStop(0, 'rgba(255,170,80,.20)'); glow.addColorStop(.25, 'rgba(255,120,50,.07)'); glow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow; ctx.fillRect(0, 0, V.w, V.h);

    const L = new Float32Array(5);
    const rings = [new Path2D(), new Path2D()], ringsHot = [new Path2D(), new Path2D()];
    for (let j = 0; j < RINGS; j++) {
      const r = lerp(RIN * 0.88, ROUT * 1.12, Math.pow(j / (RINGS - 1), 1.35));
      const spin = omega(r) * sec, set = j < RINGS * 0.35 ? ringsHot : rings;
      let px = 0, py = 0, pz = 0;
      for (let s = 0; s <= RSEG; s++) {
        const th = (s / RSEG) * TAU + spin;
        this.lens(V, Math.cos(th) * r, 0, Math.sin(th) * r, L);
        if (s && Math.abs(L[0] - px) + Math.abs(L[1] - py) < V.S) { const p = set[pz + L[2] > 0 ? 0 : 1]; p.moveTo(px, py); p.lineTo(L[0], L[1]); }
        px = L[0]; py = L[1]; pz = L[2];
      }
    }
    const dustBack = [], dustFront = [];
    for (const d of this.dust) {
      const th = d.th + d.w * sec;
      this.lens(V, Math.cos(th) * d.r, d.y, Math.sin(th) * d.r, L);
      const beam = 1 - 0.45 * clamp((L[0] - cx) / (ROUT * S), -1, 1); // 都卜勒增亮：朝向我們的一側較亮
      const heat = clamp(1 - (d.r - RIN) / (ROUT - RIN), 0, 1);
      const rec = [L[0], L[1], d.s * L[3], beam, heat];
      (L[2] > 0 ? dustBack : dustFront).push(rec);
      if (L[4] > 0.6) { // 透鏡的第二個像：盤面後方也出現在黑洞下緣
        this.lens(V, Math.cos(th) * d.r, d.y, Math.sin(th) * d.r, L, true);
        dustBack.push([L[0], L[1], d.s * 0.7, beam * 0.45, heat]);
      }
    }
    const drawDust = (list) => {
      for (const [x, y, s, b, h] of list) {
        ctx.fillStyle = `rgba(255,${(150 + 95 * h) | 0},${(70 + 150 * h * h) | 0},${(0.18 + 0.5 * h) * b})`;
        ctx.fillRect(x - s / 2, y - s / 2, s, s);
      }
    };

    ctx.globalCompositeOperation = 'lighter'; ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255,140,60,.10)'; ctx.stroke(rings[0]);
    ctx.strokeStyle = 'rgba(255,210,140,.22)'; ctx.stroke(ringsHot[0]);
    drawDust(dustBack);
    // 事件視界（黑影）＋光子環
    ctx.globalCompositeOperation = 'source-over';
    const sh = ctx.createRadialGradient(cx, cy, E * 0.6, cx, cy, E * 1.05);
    sh.addColorStop(0, '#000'); sh.addColorStop(0.85, 'rgba(0,0,0,.96)'); sh.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = sh; ctx.beginPath(); ctx.arc(cx, cy, E * 1.05, 0, TAU); ctx.fill();
    ctx.globalCompositeOperation = 'lighter';
    for (const [w, al] of [[7, 0.06], [3.5, 0.14], [1.4, 0.55]]) {
      ctx.lineWidth = w; ctx.strokeStyle = `rgba(255,214,160,${al})`;
      ctx.beginPath(); ctx.arc(cx, cy, E * 1.0, 0, TAU); ctx.stroke();
    }
    ctx.lineWidth = 1;
    ctx.strokeStyle = 'rgba(255,140,60,.12)'; ctx.stroke(rings[1]);
    ctx.strokeStyle = 'rgba(255,220,160,.26)'; ctx.stroke(ringsHot[1]);
    drawDust(dustFront);
    ctx.globalCompositeOperation = 'source-over';

    // 刻度環（虛線）
    ctx.setLineDash([3, 5]); ctx.lineWidth = 1;
    for (const m of this.marks ?? []) {
      ctx.strokeStyle = m.v > 0 ? 'rgba(255,77,94,.35)' : m.v < 0 ? 'rgba(32,214,138,.35)' : 'rgba(62,232,255,.45)';
      ctx.beginPath();
      for (let s = 0; s <= RSEG; s++) {
        const th = (s / RSEG) * TAU;
        this.lens(V, Math.cos(th) * m.r, 0, Math.sin(th) * m.r, L);
        s ? ctx.lineTo(L[0], L[1]) : ctx.moveTo(L[0], L[1]);
      }
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.restore();
  }

  front(ctx, V, a, sec, free) {
    ctx.save(); ctx.globalAlpha = a; ctx.font = '10px "PingFang TC", sans-serif';
    const L = new Float32Array(5);
    for (const m of this.marks ?? []) {
      // 標在環的最右端（三個環在同一條水平線上，不會互相擋住）
      let best = null;
      for (let s = 0; s < 64; s++) {
        const th = (s / 64) * TAU;
        this.lens(V, Math.cos(th) * m.r, 0, Math.sin(th) * m.r, L);
        if (L[2] < 0.05 && (!best || L[0] > best[0])) best = [L[0], L[1]];
      }
      if (!best) continue;
      const txt = m.v === 0 ? `平盤｜內側 ${this.down} 檔下跌` : m.txt;
      const w = ctx.measureText(txt).width + 8, x = best[0] - 2, y = best[1] + 14 + (m.v > 0 ? 0 : m.v < 0 ? 30 : 15);
      if (!free(x - 4, y - 4, w)) continue;
      ctx.fillStyle = m.v > 0 ? '#ff8a96' : m.v < 0 ? '#5fe6ad' : '#9ff3ff';
      ctx.fillText(txt, x, y);
    }
    ctx.restore();
  }

  describe(p) { return `強度 PR ${Math.round(p.q * 100)}`; }
}

function omega(r) { return 0.42 * Math.pow(r / 0.6, -1.5); }
