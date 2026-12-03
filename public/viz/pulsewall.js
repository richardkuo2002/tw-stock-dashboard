// 脈波牆（2D）：每列是一個產業，橫軸是漲跌幅（-10%～+10%），波形高度＝該漲跌幅附近有幾檔股票。
// 波形會隨時間脈動，脈動速度＝產業成交值；成分股就是落在波形裡的光點。
import { groupByIndustry, clamp, signed, shortInd, TAU } from './util.js';

const BINS = 120, LIM = 10.5;

export class PulseWallMode {
  id = 'wall'; label = '脈波'; title = '脈波牆：每列一個產業的漲跌幅分佈';
  hint = '橫軸＝漲跌幅 · 點擊看個股'; legend = '波高＝檔數 · 脈動快慢＝成交值'; rotate = false; pitch = 0.32; stockLabels = 4;

  setData(pts, industries) {
    const groups = groupByIndustry(pts, industries, 15);
    const maxV = Math.max(...groups.map((g) => g.value), 1);
    this.rowOf = new Int16Array(pts.length); this.h = new Float32Array(pts.length); this.jx = new Float32Array(pts.length);
    this.groups = groups.map((g, r) => {
      const dens = new Float32Array(BINS + 1);
      for (const i of g.idx) {
        const x = clamp(pts[i].pct, -LIM, LIM);
        for (let b = 0; b <= BINS; b++) { const bx = -LIM + (b / BINS) * 2 * LIM, d = (bx - x) / 0.55; dens[b] += Math.exp(-d * d); }
        this.rowOf[i] = r; this.h[i] = 0.08 + 0.85 * pts[i].seed; this.jx[i] = (pts[i].phase / TAU - 0.5) * 0.18;
      }
      const mx = Math.max(...dens) || 1;
      for (let b = 0; b <= BINS; b++) dens[b] /= mx;
      return { ...g, dens, speed: 1.2 + 4 * Math.sqrt(g.value / maxV), ph: r * 1.7 };
    });
  }

  layout(V) {
    const right = 14, top = 30, bottom = 40;
    const n = this.groups.length, rowH = (V.h - top - bottom) / n;
    const left = rowH >= 27 ? 92 : 116;
    return { x0: left, x1: V.w - right, top, rowH, amp: rowH * 1.9, base: (r) => top + (r + 1) * rowH };
  }
  xOf(L, pct) { return L.x0 + ((clamp(pct, -LIM, LIM) + LIM) / (2 * LIM)) * (L.x1 - L.x0); }

  // 波形在 x（0～1）處、時間 sec 的高度（0～1）
  wave(g, b, sec) {
    const e = g.dens[b], x = b / BINS;
    return e * (0.82 + 0.18 * Math.sin(x * 26 - sec * g.speed + g.ph)) + 0.035 * Math.sin(x * 90 - sec * g.speed * 2.2 + g.ph) * (0.25 + e);
  }

  update(sec, V, out, pts) {
    const L = this.layout(V);
    for (let i = 0; i < pts.length; i++) {
      const g = this.groups[this.rowOf[i]], p = pts[i];
      const pct = clamp(p.pct + this.jx[i], -LIM, LIM);
      const b = Math.round(((pct + LIM) / (2 * LIM)) * BINS);
      const o = i * 5;
      out[o] = this.xOf(L, pct);
      out[o + 1] = L.base(this.rowOf[i]) - this.wave(g, b, sec) * L.amp * this.h[i] - 1.5;
      out[o + 2] = 1; out[o + 3] = 0.5; out[o + 4] = 0.9;
    }
  }

  back(ctx, V, a, sec) {
    const L = this.layout(V);
    ctx.save(); ctx.globalAlpha = a;
    // 漲跌幅刻度
    ctx.lineWidth = 1; ctx.font = '10px "JetBrains Mono", "SF Mono", Menlo, monospace'; ctx.textAlign = 'center';
    for (const v of [-10, -5, 0, 5, 10]) {
      const x = this.xOf(L, v);
      ctx.strokeStyle = v === 0 ? 'rgba(62,232,255,.30)' : 'rgba(95,117,144,.18)';
      ctx.setLineDash(v === 0 ? [] : [2, 4]);
      ctx.beginPath(); ctx.moveTo(x, L.top - 8); ctx.lineTo(x, L.base(this.groups.length - 1) + 6); ctx.stroke();
      ctx.fillStyle = v > 0 ? '#ff8a96' : v < 0 ? '#5fe6ad' : '#9ff3ff';
      ctx.fillText(v === 10 ? '漲停' : v === -10 ? '跌停' : (v > 0 ? '+' : '') + v + '%', x, L.top - 12);
    }
    ctx.setLineDash([]); ctx.textAlign = 'left';
    // 由上而下畫每一列：先用底色蓋住上一列，再描波形（山脊圖）
    const grad = ctx.createLinearGradient(L.x0, 0, L.x1, 0);
    grad.addColorStop(0, 'rgb(32,214,138)'); grad.addColorStop(0.5, 'rgb(110,128,150)'); grad.addColorStop(1, 'rgb(255,77,94)');
    this.groups.forEach((g, r) => {
      const y0 = L.base(r);
      ctx.beginPath(); ctx.moveTo(L.x0, y0);
      for (let b = 0; b <= BINS; b++) ctx.lineTo(L.x0 + (b / BINS) * (L.x1 - L.x0), y0 - this.wave(g, b, sec) * L.amp);
      ctx.lineTo(L.x1, y0);
      const fill = ctx.createLinearGradient(0, y0 - L.amp, 0, y0);
      fill.addColorStop(0, 'rgba(14,20,34,.55)'); fill.addColorStop(1, 'rgba(7,11,20,.96)');
      ctx.fillStyle = fill; ctx.fill();
      ctx.strokeStyle = grad; ctx.lineWidth = 1.3; ctx.stroke();
      ctx.strokeStyle = 'rgba(95,117,144,.25)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(L.x0, y0 + 0.5); ctx.lineTo(L.x1, y0 + 0.5); ctx.stroke();
    });
    ctx.restore();
  }

  front(ctx, V, a) {
    const L = this.layout(V);
    ctx.save(); ctx.globalAlpha = a;
    const two = L.rowH >= 27; // 列高夠才分兩行（名稱／漲跌與檔數）
    this.groups.forEach((g, r) => {
      const y = L.base(r) - 3, name = shortInd(g.name);
      const col = g.pct > 0 ? '#ff6b7a' : g.pct < 0 ? '#3fe0a0' : '#8aa0bb';
      ctx.textAlign = 'right';
      if (two) {
        ctx.font = '600 10.5px "PingFang TC", sans-serif'; ctx.fillStyle = '#dbe7f7'; ctx.fillText(name, L.x0 - 8, y - 11);
        ctx.font = '10px "JetBrains Mono", "SF Mono", Menlo, monospace'; ctx.fillStyle = col; ctx.fillText(`${signed(g.pct)} · ${g.count}`, L.x0 - 8, y + 1);
      } else {
        ctx.font = '10px "JetBrains Mono", "SF Mono", Menlo, monospace'; ctx.fillStyle = col;
        const pct = signed(g.pct), pw = ctx.measureText(pct).width; ctx.fillText(pct, L.x0 - 8, y);
        ctx.font = '600 10px "PingFang TC", sans-serif'; ctx.fillStyle = '#dbe7f7';
        ctx.fillText(name.length > 5 ? name.slice(0, 5) : name, L.x0 - 13 - pw, y);
      }
    });
    ctx.restore();
  }

}
