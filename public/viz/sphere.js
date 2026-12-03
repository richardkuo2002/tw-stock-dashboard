// 星系球：股票依產業聚成星團，半徑隨漲跌幅外推／內縮，觸手連到產業核心。
import { rng, hash, gauss, norm, clamp, signed, shortInd, TAU } from './util.js';

export class SphereMode {
  id = 'sphere'; label = '星系'; title = '星系球：產業星團，越漲離核心越遠';
  hint = '拖曳旋轉 · 點擊看個股'; legend = '大小＝成交值 · 外推＝上漲'; rotate = true; pitch = 0.32;
  groupNoun = '產業標籤'; focusRoot = '全部產業';

  setData(pts, industries) {
    this.pts = pts; this.inds = industries; this.hits = [];
    const top = industries.slice(0, 26).map((i) => i.name);
    const N = top.length, centers = {};
    // 大產業交錯分散到球面各處，避免全擠在同一側
    const order = Array.from({ length: N }, (_, i) => (i * (N % 11 ? 11 : 7)) % N);
    top.forEach((name, j) => {
      const i = order[j];
      const y = 1 - (i + 0.5) / N * 2, r = Math.sqrt(1 - y * y), th = i * 2.399963;
      centers[name] = [Math.cos(th) * r, y, Math.sin(th) * r];
    });
    this.centers = centers;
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
    // 下鑽時不是這一組的觸手跟著淡出
    const out = this.out, F = V.focus, fd = F?.fd ?? 0;
    for (const mem of fd > 0 ? [false, true] : [null]) {
      if (mem === false && fd >= 0.99) continue;
      ctx.globalAlpha = a * (mem === false ? 1 - fd : 1);
      for (const front of [false, true]) for (const up of [true, false]) {
        ctx.strokeStyle = up ? `rgba(255,77,94,${front ? 0.16 : 0.05})` : `rgba(32,214,138,${front ? 0.16 : 0.05})`;
        ctx.beginPath();
        for (let i = 0; i < pts.length; i++) {
          if ((pts[i].pct >= 0) !== up) continue;
          if (mem !== null && (pts[i].ind === F.key) !== mem) continue;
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
    const F = V.focus, fd = F?.fd ?? 0;
    this.hits = [];
    // 下鑽中：只標下鑽的那個產業（不在前 10 大也標），其他產業的標籤淡出
    let list = this.clusters;
    if (F && !list.some((c) => c.name === F.key) && this.centers[F.key]) {
      const ind = this.inds.find((i) => i.name === F.key);
      list = [...list, { name: F.key, pct: ind?.pct ?? 0, c: this.centers[F.key] }];
    }
    for (const c of list) {
      const mine = F && c.name === F.key;
      if (F && !mine && fd > 0.95) continue;
      const q = V.P(c.c[0] * 1.32, c.c[1] * 1.32, c.c[2] * 1.32); if (q[2] > 0.1 && !mine) continue;
      const txt = `${shortInd(c.name)} ${signed(c.pct)}`;
      const w = ctx.measureText(txt).width + 10;
      if (!free(q[0] - w / 2, q[1], w) && !mine) continue;
      ctx.globalAlpha = a * (F && !mine ? 1 - fd : 1);
      tagBox(ctx, q[0], q[1], txt, w, c.pct);
      if (!F) this.hits.push({ x: q[0] - w / 2, y: q[1] - 8, w, h: 15, key: c.name });
    }
    ctx.restore();
  }

  // ---------- 下鑽：點產業標籤 ----------
  hitAt(m) { return m ? this.hits.find((b) => m.x >= b.x - 3 && m.x <= b.x + b.w + 3 && m.y >= b.y - 3 && m.y <= b.y + b.h + 3) : null; }
  pickGroup(m) { const b = this.hitAt(m); return b ? { key: b.key } : null; }
  pickExtra(m) {
    const b = this.hitAt(m); if (!b) return null;
    const ind = this.inds.find((i) => i.name === b.key);
    return { x: b.x + b.w / 2, y: b.y + b.h, r: 0, click: true,
      html: `<b>${b.key}</b>　<span style="color:${(ind?.pct ?? 0) >= 0 ? '#ff6b7a' : '#3fe0a0'}">${signed(ind?.pct ?? 0, 2)}</span>　<span class="dim">${ind?.count ?? ''} 檔</span><br><span class="dim">點一下放大，只看這個產業</span>` };
  }
  focusMember(i, key) { return this.pts[i]?.ind === key; }
  // 鏡頭對準這個產業成員的中心；半徑＝成員到中心的均方根距離
  focusTarget(key) {
    if (!this.centers?.[key]) return null;
    const idx = []; this.pts.forEach((p, i) => { if (p.ind === key) idx.push(i); });
    if (!idx.length) return null;
    const c = [0, 0, 0];
    for (const i of idx) for (let k = 0; k < 3; k++) c[k] += this.geo[i].pos[k] / idx.length;
    let s = 0; for (const i of idx) s += (this.geo[i].pos[0] - c[0]) ** 2 + (this.geo[i].pos[1] - c[1]) ** 2 + (this.geo[i].pos[2] - c[2]) ** 2;
    return { kind: 'camera', key, label: key, c, r: Math.sqrt(s / idx.length) * 1.1 };
  }
}

// 產業標籤框（各模式共用的樣式）
export function tagBox(ctx, x, y, txt, w, pct) {
  ctx.fillStyle = 'rgba(4,6,11,.72)'; ctx.fillRect(x - w / 2, y - 8, w, 15);
  ctx.strokeStyle = pct >= 0 ? 'rgba(255,77,94,.6)' : 'rgba(32,214,138,.6)'; ctx.lineWidth = 1; ctx.strokeRect(x - w / 2 + .5, y - 7.5, w - 1, 14);
  ctx.fillStyle = '#dbe7f7'; ctx.textAlign = 'center'; ctx.fillText(txt, x, y + 3.5); ctx.textAlign = 'left';
}
