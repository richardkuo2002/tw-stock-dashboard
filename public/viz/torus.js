// 神經環面：環面依產業切成扇區（寬度＝檔數），股票在各扇區內由弱到強排列。
// 漲的股票把管壁往外頂、跌的往內凹；每檔拉出一根細絲，絲越長＝成交值越大。
import { groupByIndustry, clamp, signed, shortInd, smooth, TAU } from './util.js';
import { tagBox } from './sphere.js';

const R = 0.84, R0 = 0.3, HELIX = 96, HSEG = 150, HAIR = 7;

export class TorusMode {
  id = 'torus'; label = '環面'; title = '神經環面：產業扇區，凸起＝上漲、凹陷＝下跌';
  hint = '拖曳旋轉 · 點擊看個股'; legend = '凸＝漲 凹＝跌 · 絲長＝成交值'; rotate = true; pitch = 0.5;

  setData(pts, industries) {
    const groups = groupByIndustry(pts, industries, 15);
    const gap = 0.025, total = pts.length;
    let u = 0;
    this.u = new Float32Array(pts.length); this.rr = new Float32Array(pts.length); this.len = new Float32Array(pts.length);
    this.v0 = new Float32Array(pts.length); this.rank = new Array(pts.length);
    for (const g of groups) {
      const span = (TAU - gap * groups.length) * g.count / total;
      g.u0 = u; g.u1 = u + span; g.um = u + span / 2;
      const idx = [...g.idx].sort((a, b) => pts[a].pct - pts[b].pct);
      idx.forEach((i, k) => {
        const p = pts[i];
        this.u[i] = u + span * (k + 0.5) / idx.length;
        this.rr[i] = R0 * (1 + clamp(p.pct, -10, 10) / 18);
        this.len[i] = 0.04 + 0.26 * p.vk;
        this.v0[i] = p.seed * TAU;
        this.rank[i] = `${shortInd(g.name)}第 ${idx.length - k}/${idx.length} 強`;
      });
      u += span + gap;
    }
    this.groups = groups;
    // 管壁半徑隨各扇區的產業漲跌起伏（平滑過渡）
    this.wall = new Float32Array(HSEG + 1);
    for (let s = 0; s <= HSEG; s++) {
      const uu = (s / HSEG) * TAU;
      let acc = 0, w = 0;
      for (const g of groups) {
        const d = Math.min(Math.abs(uu - g.um), TAU - Math.abs(uu - g.um));
        const k = Math.exp(-((d / Math.max(0.12, (g.u1 - g.u0) * 0.6)) ** 2));
        acc += clamp(g.pct, -10, 10) * k; w += k;
      }
      this.wall[s] = R0 * (0.9 + (w ? acc / w : 0) / 40);
    }
  }

  pt(u, v, r, V) { const c = R + r * Math.cos(v); return V.P(c * Math.cos(u), r * Math.sin(v), c * Math.sin(u)); }

  update(sec, V, out, pts) {
    const flow = sec * 0.22;
    for (let i = 0; i < pts.length; i++) {
      const q = this.pt(this.u[i], this.v0[i] + flow, this.rr[i], V), o = i * 5;
      out[o] = q[0]; out[o + 1] = q[1]; out[o + 2] = clamp(0.5 - q[2] / 2.6, 0, 1); out[o + 3] = q[3] * 0.85; out[o + 4] = 1;
    }
  }

  back(ctx, V, a, sec, pts) {
    const { cx, cy, S } = V;
    ctx.save(); ctx.globalAlpha = a; ctx.lineWidth = 0.7;
    const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, S * 1.7);
    glow.addColorStop(0, 'rgba(62,232,255,.10)'); glow.addColorStop(.5, 'rgba(166,139,255,.06)'); glow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow; ctx.fillRect(0, 0, V.w, V.h);

    // 環面本體：大量螺旋細絲纏繞（前後兩層不同亮度）
    const flow = sec * 0.22;
    const paths = [new Path2D(), new Path2D()];
    for (let j = 0; j < HELIX; j++) {
      const v0 = (j / HELIX) * TAU, turns = j % 2 ? 9 : -7;
      let px = 0, py = 0;
      for (let s = 0; s <= HSEG; s++) {
        const u = (s / HSEG) * TAU;
        const r = this.wall[s] * (1 + 0.04 * Math.sin(u * 23 + j));
        const q = this.pt(u, v0 + turns * u + flow * (j % 2 ? 1 : -1) * 0.6, r, V);
        if (s) { const path = paths[q[2] < 0 ? 1 : 0]; path.moveTo(px, py); path.lineTo(q[0], q[1]); }
        px = q[0]; py = q[1];
      }
    }
    ctx.strokeStyle = 'rgba(120,170,255,.05)'; ctx.stroke(paths[0]);
    ctx.strokeStyle = 'rgba(150,200,255,.12)'; ctx.stroke(paths[1]);

    // 每檔股票的細絲：從管壁拉到股票所在的凸起／凹陷
    const hair = { u: [new Path2D(), new Path2D()], d: [new Path2D(), new Path2D()] };
    for (let i = 0; i < pts.length; i++) {
      const u = this.u[i], v = this.v0[i] + flow, rr = this.rr[i], L = this.len[i];
      const du = L / (R * (HAIR - 1)), dv = du * 2.4;
      const set = pts[i].pct >= 0 ? hair.u : hair.d;
      let px = 0, py = 0;
      for (let k = 0; k < HAIR; k++) {
        const kk = k - (HAIR - 1) / 2, f = 1 - (Math.abs(kk) / ((HAIR - 1) / 2)) ** 2;
        const q = this.pt(u + kk * du, v + kk * dv, R0 * 0.92 + (rr - R0 * 0.92) * f, V);
        if (k) { const path = set[q[2] < 0 ? 1 : 0]; path.moveTo(px, py); path.lineTo(q[0], q[1]); }
        px = q[0]; py = q[1];
      }
    }
    ctx.lineWidth = 0.8;
    ctx.strokeStyle = 'rgba(255,77,94,.10)'; ctx.stroke(hair.u[0]);
    ctx.strokeStyle = 'rgba(32,214,138,.10)'; ctx.stroke(hair.d[0]);
    ctx.strokeStyle = 'rgba(255,110,120,.32)'; ctx.stroke(hair.u[1]);
    ctx.strokeStyle = 'rgba(60,230,160,.32)'; ctx.stroke(hair.d[1]);

    // 扇區分界：在管壁外側畫短刻度
    ctx.strokeStyle = 'rgba(62,232,255,.35)'; ctx.lineWidth = 1; ctx.beginPath();
    for (const g of this.groups) {
      const r = R0 * 1.75;
      let q = this.pt(g.u0 - 0.012, 0, R0 * 1.25, V); const x0 = q[0], y0 = q[1];
      q = this.pt(g.u0 - 0.012, 0, r, V); ctx.moveTo(x0, y0); ctx.lineTo(q[0], q[1]);
    }
    ctx.stroke();
    ctx.restore();
  }

  front(ctx, V, a, sec, free) {
    ctx.save(); ctx.font = '600 10.5px "PingFang TC", sans-serif';
    for (const g of this.groups.slice(0, 12)) {
      const q = this.pt(g.um, 0, R0 * 2.05, V);
      const vis = smooth(0.9, -0.2, q[2]);
      if (vis < 0.15) continue;
      const txt = `${shortInd(g.name)} ${signed(g.pct)}`;
      const w = ctx.measureText(txt).width + 10;
      if (!free(q[0] - w / 2, q[1], w)) continue;
      ctx.globalAlpha = a * vis;
      tagBox(ctx, q[0], q[1], txt, w, g.pct);
    }
    ctx.restore();
  }

  describe(p, i) { return this.rank[i]; }
}
