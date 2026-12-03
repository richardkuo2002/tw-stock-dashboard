// 星系球：股票依產業聚成星團，半徑隨漲跌幅外推／內縮，觸手連到產業核心。
import { rng, hash, gauss, norm, clamp, signed, shortInd, TAU } from './util.js';

export class SphereMode {
  id = 'sphere'; label = '星系'; title = '星系球：產業星團，越漲離核心越遠';
  hint = '拖曳旋轉 · 點擊看個股'; legend = '大小＝成交值 · 外推＝上漲'; rotate = true; pitch = 0.32;

  setData(pts, industries) {
    const top = industries.slice(0, 26).map((i) => i.name);
    const N = top.length, centers = {};
    // 大產業交錯分散到球面各處，避免全擠在同一側
    const order = Array.from({ length: N }, (_, i) => (i * (N % 11 ? 11 : 7)) % N);
    top.forEach((name, j) => {
      const i = order[j];
      const y = 1 - (i + 0.5) / N * 2, r = Math.sqrt(1 - y * y), th = i * 2.399963;
      centers[name] = [Math.cos(th) * r, y, Math.sin(th) * r];
    });
    this.clusters = industries.slice(0, 10).map((i) => ({ ...i, c: centers[i.name] })).filter((c) => c.c);
    this.geo = pts.map((p) => {
      const r = rng(hash(p.id) ^ 0x51ed);
      const c = centers[p.ind] ?? norm([gauss(r), gauss(r), gauss(r)]);
      const spread = centers[p.ind] ? 0.42 : 0.9;
      const dir = norm([c[0] + gauss(r) * spread, c[1] + gauss(r) * spread, c[2] + gauss(r) * spread]);
      const rad = 1 + clamp(p.pct, -10, 10) / 26 + gauss(r) * 0.04;
      return { pos: dir.map((v) => v * rad), core: c.map((v) => v * 0.22), ctrl: dir.map((v, j) => v * 0.55 + c[j] * 0.1) };
    });
  }

  update(sec, V, out, pts) {
    for (let i = 0; i < pts.length; i++) {
      const g = this.geo[i], b = 1 + Math.sin(sec / 1.4 + pts[i].phase) * 0.012;
      const q = V.P(g.pos[0] * b, g.pos[1] * b, g.pos[2] * b), o = i * 5;
      out[o] = q[0]; out[o + 1] = q[1]; out[o + 2] = clamp((1 - q[2]) / 2, 0, 1); out[o + 3] = q[3]; out[o + 4] = 1;
    }
  }

  back(ctx, V, a, sec, pts) {
    const { cx, cy, S, P } = V;
    ctx.save(); ctx.globalAlpha = a;
    const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, S * 0.6);
    glow.addColorStop(0, 'rgba(166,139,255,.28)'); glow.addColorStop(.4, 'rgba(62,232,255,.06)'); glow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow; ctx.beginPath(); ctx.arc(cx, cy, S * 0.6, 0, TAU); ctx.fill();
    ctx.lineWidth = 1;
    for (const [rr, tilt, al] of [[1.45, 0.25, 0.22], [1.7, -0.5, 0.12]]) {
      ctx.beginPath();
      for (let i = 0; i <= 96; i++) {
        const th = (i / 96) * TAU;
        const q = P(Math.cos(th) * rr, Math.sin(th) * rr * Math.sin(tilt), Math.sin(th) * rr * Math.cos(tilt));
        i ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]);
      }
      ctx.strokeStyle = `rgba(62,232,255,${al})`; ctx.setLineDash([2, 5]); ctx.stroke(); ctx.setLineDash([]);
    }
    // 觸手：粒子連到產業核心（依前後分兩批畫，省下大量 strokeStyle 切換）
    const out = this.out;
    for (const front of [false, true]) {
      for (const up of [true, false]) {
        ctx.strokeStyle = up ? `rgba(255,77,94,${front ? 0.16 : 0.05})` : `rgba(32,214,138,${front ? 0.16 : 0.05})`;
        ctx.beginPath();
        for (let i = 0; i < pts.length; i++) {
          if ((pts[i].pct >= 0) !== up) continue;
          const o = i * 5; if ((out[o + 2] > 0.5) !== front) continue;
          const g = this.geo[i];
          let q = P(g.core[0], g.core[1], g.core[2]); const c0 = q[0], c1 = q[1];
          q = P(g.ctrl[0], g.ctrl[1], g.ctrl[2]);
          ctx.moveTo(c0, c1); ctx.quadraticCurveTo(q[0], q[1], out[o], out[o + 1]);
        }
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  front(ctx, V, a, sec, free) {
    ctx.save(); ctx.globalAlpha = a;
    ctx.font = '600 10.5px "PingFang TC", sans-serif';
    for (const c of this.clusters) {
      const q = V.P(c.c[0] * 1.32, c.c[1] * 1.32, c.c[2] * 1.32); if (q[2] > 0.1) continue;
      const txt = `${shortInd(c.name)} ${signed(c.pct)}`;
      const w = ctx.measureText(txt).width + 10;
      if (!free(q[0] - w / 2, q[1], w)) continue;
      tagBox(ctx, q[0], q[1], txt, w, c.pct);
    }
    ctx.restore();
  }
}

// 產業標籤框（各模式共用的樣式）
export function tagBox(ctx, x, y, txt, w, pct) {
  ctx.fillStyle = 'rgba(4,6,11,.72)'; ctx.fillRect(x - w / 2, y - 8, w, 15);
  ctx.strokeStyle = pct >= 0 ? 'rgba(255,77,94,.6)' : 'rgba(32,214,138,.6)'; ctx.lineWidth = 1; ctx.strokeRect(x - w / 2 + .5, y - 7.5, w - 1, 14);
  ctx.fillStyle = '#dbe7f7'; ctx.textAlign = 'center'; ctx.fillText(txt, x, y + 3.5); ctx.textAlign = 'left';
}
