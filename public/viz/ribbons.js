// 軌道緞帶：成交值前 8 大產業（加上「其他產業」）各是一條 3D 利薩茹軌道。
// 緞帶粗細＝產業成交值，顏色＝產業漲跌；成分股依產業內強弱排在軌道上，
// 光頭繞行的速度＝產業上漲家數比例，掃過時把成分股點亮。
import { groupByIndustry, pctColor, rgba, clamp, signed, shortInd, smooth, hash, TAU } from './util.js';
import { tagBox } from './sphere.js';

const FREQ = [[1, 2, 3], [3, 2, 1], [2, 3, 1], [1, 3, 2], [3, 1, 2], [2, 1, 3], [1, 2, 1], [3, 4, 2], [2, 3, 3]];
const SEG = 200, TRAIL = 0.62;

export class RibbonMode {
  id = 'ribbon'; label = '緞帶'; title = '軌道緞帶：每條是一個產業，粗細＝成交值';
  hint = '拖曳旋轉 · 點擊看個股'; legend = '粗細＝產業成交值 · 光頭轉速＝上漲比'; rotate = true; pitch = 0.38;

  setData(pts, industries) {
    const groups = groupByIndustry(pts, industries, 8);
    const maxV = Math.max(...groups.map((g) => g.value), 1);
    this.groups = groups.map((g, k) => {
      const h = hash(g.name), [a, b, c] = FREQ[k % FREQ.length];
      return { ...g, a, b, c, ph: [(h % 628) / 100, ((h >> 8) % 628) / 100, ((h >> 16) % 628) / 100],
        scale: 1.02 + (k % 3) * 0.12, width: 0.018 + 0.085 * Math.sqrt(g.value / maxV),
        rgb: g.rest ? [255, 200, 87] : pctColor(g.pct), speed: 0.12 + 0.3 * (g.upRatio ?? 0.5), head0: (h % 1000) / 1000 * TAU };
    });
    this.gi = new Int16Array(pts.length); this.s = new Float32Array(pts.length); this.off = new Float32Array(pts.length * 2);
    this.rank = new Array(pts.length);
    this.groups.forEach((g, k) => {
      const idx = [...g.idx].sort((x, y) => pts[x].pct - pts[y].pct);
      idx.forEach((i, j) => {
        this.gi[i] = k; this.s[i] = ((j + 0.5) / idx.length) * TAU;
        const p = pts[i];
        this.off[i * 2] = (p.seed - 0.5) * 2; this.off[i * 2 + 1] = (p.phase / TAU - 0.5) * 2;
        this.rank[i] = `${shortInd(g.name)}第 ${idx.length - j}/${idx.length} 強`;
      });
    });
  }

  curve(g, s, out) {
    out[0] = Math.sin(g.a * s + g.ph[0]) * g.scale;
    out[1] = Math.sin(g.b * s + g.ph[1]) * g.scale * 0.78;
    out[2] = Math.sin(g.c * s + g.ph[2]) * g.scale;
    return out;
  }

  update(sec, V, out, pts) {
    const c = [0, 0, 0], c2 = [0, 0, 0];
    for (let i = 0; i < pts.length; i++) {
      const g = this.groups[this.gi[i]], s = this.s[i];
      this.curve(g, s, c); this.curve(g, s + 0.01, c2);
      // 在緞帶寬度內稍微散開（沿法線方向），再加一點上下抖動
      const tx = c2[0] - c[0], ty = c2[1] - c[1], tz = c2[2] - c[2];
      let nx = -tz, nz = tx; const l = Math.hypot(nx, nz) || 1; nx /= l; nz /= l;
      const w = g.width * 1.2 * this.off[i * 2], wy = g.width * 0.7 * this.off[i * 2 + 1];
      const q = V.P(c[0] + nx * w, c[1] + wy + ty * 0, c[2] + nz * w), o = i * 5;
      // 光頭掃過時點亮
      const head = (g.head0 + sec * g.speed) % TAU;
      const behind = ((head - s) % TAU + TAU) % TAU / TAU;
      const lit = behind < TRAIL ? 1 - behind / TRAIL : 0;
      out[o] = q[0]; out[o + 1] = q[1]; out[o + 2] = clamp(0.5 - q[2] / 2.6, 0, 1);
      out[o + 3] = q[3] * (0.7 + 0.6 * lit * lit); out[o + 4] = 0.45 + 0.55 * lit;
    }
  }

  back(ctx, V, a, sec) {
    const { cx, cy, S } = V;
    ctx.save(); ctx.globalAlpha = a;
    const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, S * 1.6);
    glow.addColorStop(0, 'rgba(255,200,87,.10)'); glow.addColorStop(.6, 'rgba(255,140,60,.03)'); glow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow; ctx.fillRect(0, 0, V.w, V.h);
    const c = [0, 0, 0], segs = [];
    for (const g of this.groups) {
      const head = (g.head0 + sec * g.speed) % TAU;
      // 先投影整條曲線
      const P = new Float32Array((SEG + 1) * 4);
      for (let k = 0; k <= SEG; k++) {
        const s = (k / SEG) * TAU;
        this.curve(g, s, c); const q = V.P(c[0], c[1], c[2]);
        P[k * 4] = q[0]; P[k * 4 + 1] = q[1]; P[k * 4 + 2] = q[2]; P[k * 4 + 3] = q[3];
      }
      // 整圈淡淡的軌跡
      ctx.strokeStyle = rgba(g.rgb, 0.10); ctx.lineWidth = 1; ctx.beginPath();
      for (let k = 0; k <= SEG; k++) k ? ctx.lineTo(P[k * 4], P[k * 4 + 1]) : ctx.moveTo(P[0], P[1]);
      ctx.stroke();
      // 拖尾緞帶：先算每個頂點的寬度與法線（相鄰兩段共用），再一段段填成四邊形，接縫才不會鋸齒
      const E = new Float32Array((SEG + 1) * 3); // 每個頂點的法線偏移 nx, ny 與尾巴淡出值
      for (let k = 0; k <= SEG; k++) {
        const a0 = Math.max(0, k - 1), a1 = Math.min(SEG, k + 1);
        const dx = P[a1 * 4] - P[a0 * 4], dy = P[a1 * 4 + 1] - P[a0 * 4 + 1], l = Math.hypot(dx, dy) || 1;
        const s = (k / SEG) * TAU;
        const behind = ((head - s) % TAU + TAU) % TAU / TAU;
        const fade = behind <= TRAIL ? 1 - behind / TRAIL : -1;
        const twist = 0.25 + 0.75 * Math.abs(Math.cos(s * 3 + sec * 0.8));
        const hw = g.width * S * P[k * 4 + 3] * twist * (0.35 + 0.65 * Math.max(0, fade));
        E[k * 3] = -dy / l * hw; E[k * 3 + 1] = dx / l * hw; E[k * 3 + 2] = fade;
      }
      for (let k = 0; k < SEG; k++) {
        const f = E[k * 3 + 2]; if (f < 0 || E[k * 3 + 5] < 0) continue;
        const o = k * 4, o2 = o + 4, e = k * 3, e2 = e + 3;
        segs.push([P[o + 2], g.rgb, f, P[o] + E[e], P[o + 1] + E[e + 1], P[o2] + E[e2], P[o2 + 1] + E[e2 + 1], P[o2] - E[e2], P[o2 + 1] - E[e2 + 1], P[o] - E[e], P[o + 1] - E[e + 1]]);
      }
      g.headPos = [P[Math.round(head / TAU * SEG) * 4], P[Math.round(head / TAU * SEG) * 4 + 1], P[Math.round(head / TAU * SEG) * 4 + 2]];
    }
    segs.sort((x, y) => y[0] - x[0]); // 遠的先畫
    ctx.globalCompositeOperation = 'lighter';
    for (const [z, rgb, f, ...q] of segs) {
      const depth = clamp(0.5 - z / 2.6, 0, 1);
      ctx.fillStyle = rgba(rgb, (0.08 + 0.5 * f * f) * (0.45 + 0.55 * depth));
      ctx.beginPath(); ctx.moveTo(q[0], q[1]); ctx.lineTo(q[2], q[3]); ctx.lineTo(q[4], q[5]); ctx.lineTo(q[6], q[7]); ctx.closePath(); ctx.fill();
    }
    // 光頭
    for (const g of this.groups) {
      const [x, y] = g.headPos;
      const hg = ctx.createRadialGradient(x, y, 0, x, y, 14);
      hg.addColorStop(0, rgba([255, 240, 210], 0.9)); hg.addColorStop(0.3, rgba(g.rgb, 0.5)); hg.addColorStop(1, rgba(g.rgb, 0));
      ctx.fillStyle = hg; ctx.beginPath(); ctx.arc(x, y, 14, 0, TAU); ctx.fill();
    }
    ctx.restore();
  }

  front(ctx, V, a, sec, free) {
    ctx.save(); ctx.font = '600 10.5px "PingFang TC", sans-serif';
    for (const g of this.groups) {
      if (!g.headPos) continue;
      const [x, y, z] = g.headPos, vis = smooth(1.2, 0, z);
      if (vis < 0.2) continue;
      const txt = `${shortInd(g.name)} ${signed(g.pct)}`;
      const w = ctx.measureText(txt).width + 10;
      if (!free(x + 12, y - 14, w)) continue;
      ctx.globalAlpha = a * vis;
      tagBox(ctx, x + 12 + w / 2, y - 14, txt, w, g.pct);
    }
    ctx.restore();
  }

  describe(p, i) { return this.rank[i]; }
}
