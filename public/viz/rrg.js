// 類股輪動圖（RRG，2D）：橫軸 RS-Ratio（相對大盤的強度）、縱軸 RS-Momentum（強度的變化速度），100 是和大盤一樣。
// 每個產業畫最近 10 天的軌跡，終點圓圈大小＝今天成交值；個股粒子聚在所屬產業的終點旁邊。
// 資料來自 history.js（/api/history 或靜態版 data/history.json），還沒好時顯示「歷史資料準備中」。
import { getHistory, historyError } from './history.js';
import { labelLimit } from './zoom.js';
import { clamp, lerp, signed, shortInd, rgba, TAU } from './util.js';

// 象限：底色、文字、說明（台股習慣紅強綠弱）
const QUAD = {
  leading: { name: '領先', rgb: [255, 77, 94], note: '比大盤強，而且還在加速' },
  weakening: { name: '轉弱', rgb: [255, 184, 76], note: '比大盤強，但動能在減弱' },
  lagging: { name: '落後', rgb: [32, 214, 138], note: '比大盤弱，而且還在轉弱' },
  improving: { name: '改善', rgb: [92, 170, 255], note: '比大盤弱，但動能在回升' },
};
const quadOf = (x, y) => (x >= 100 ? (y >= 100 ? 'leading' : 'weakening') : (y >= 100 ? 'improving' : 'lagging'));
const MONO = '"JetBrains Mono", "SF Mono", Menlo, monospace';
const AXIS_FONT = '10.5px "PingFang TC", sans-serif';
const STOCK_TRAILS = 12; // 下鑽時只有成交值前幾大的成分股畫軌跡（放大後跟著變多），其他只留圓點，不然一百多條線糊成一團
const TRAILS = 12; // 成交值前幾大產業畫完整軌跡，其餘只畫最後幾天的淡線（滑鼠移上去才畫完整）

export class RrgMode {
  id = 'rrg'; label = '輪動'; title = '類股輪動圖（RRG）：產業相對大盤的強度與動能，軌跡為最近 10 天';
  hint = '右上＝比大盤強且還在加速 · 軌跡由淡到亮＝舊到新 · 滑鼠移到圓圈看數值';
  legend = '圈大小＝成交值 · 常見輪動：順時針（改善→領先→轉弱→落後）';
  rotate = false; pitch = 0.32;
  groupNoun = '類股圈'; focusRoot = '全部類股';
  fd = 0; fkey = null; hot = -1;
  // 平常不標個股名稱；點進某個類股（下鑽）後標成交值大的成分股
  get stockLabels() { return this.fd > 0.6 ? 14 : 0; }

  // ctx.names：展示模式的產業篩選（Set，只畫這些產業的軌跡）；null＝全部產業
  setData(pts, industries, ctx) { this.pts = pts; this.names = ctx?.names ?? null; this.src = null; }

  // 資料（歷史衍生資料或個股）換了才重算粒子歸屬
  sync() {
    const h = getHistory();
    if (h === this.src && this.pts === this.srcPts) return h;
    this.src = h; this.srcPts = this.pts; this.fext = null;
    this.srr = h?.stockRrg?.data ?? {}; // 個股 RRG：id → [x, y, x, y, …]（舊到新）
    const inds = (h?.industries ?? []).filter((d) => d.trail?.length && (!this.names || this.names.has(d.name)));
    const maxV = Math.max(1, ...inds.map((d) => d.value));
    let ex = 1, ey = 1;
    for (const d of inds) for (const t of d.trail) { ex = Math.max(ex, Math.abs(t.x - 100)); ey = Math.max(ey, Math.abs(t.y - 100)); }
    this.ext = [ex * 1.12, ey * 1.15];
    this.inds = inds.map((d, k) => ({ ...d, k, r: 4 + Math.sqrt(d.value / maxV) * 15, main: k < TRAILS, q: d.quadrant ?? quadOf(d.rsRatio, d.rsMomentum) }));
    const byName = new Map(this.inds.map((d) => [d.name, d]));
    // 個股的產業：先用快照的分類，對不上再用歷史資料的分類
    const indOf = new Map();
    if (h?.stocks && h.stockFields) {
      const fi = h.stockFields.indexOf('id'), fn = h.stockFields.indexOf('ind');
      if (fi >= 0 && fn >= 0) for (const r of h.stocks) indOf.set(r[fi], r[fn]);
    }
    const pts = this.pts ?? [];
    this.home = pts.map((p) => byName.get(p.ind) ?? byName.get(indOf.get(p.id)) ?? null);
    return h;
  }

  // 下鑽的那個類股：成分股（有個股 RRG 的）與它們加上類股軌跡的範圍
  focusInfo() {
    if (!this.fkey || !this.inds?.length) return null;
    if (this.fext?.key === this.fkey) return this.fext;
    const d = this.inds.find((x) => x.name === this.fkey);
    if (!d) return null;
    let ex = 0.5, ey = 0.5;
    for (const t of d.trail) { ex = Math.max(ex, Math.abs(t.x - 100)); ey = Math.max(ey, Math.abs(t.y - 100)); }
    const mem = [];
    (this.pts ?? []).forEach((p, i) => {
      if (this.home[i] !== d) return;
      const xy = this.srr[p.id];
      if (xy) { mem.push(i); for (let k = 0; k < xy.length; k += 2) if (xy[k] != null && xy[k + 1] != null) { ex = Math.max(ex, Math.abs(xy[k] - 100)); ey = Math.max(ey, Math.abs(xy[k + 1] - 100)); } }
    });
    return (this.fext = { key: this.fkey, d, mem, ext: [ex * 1.1, ey * 1.12] });
  }

  layout(V) {
    const narrow = V.w < 640;
    const x0 = narrow ? 34 : 40, x1 = V.w - (narrow ? 10 : 16), y0 = 26, y1 = V.h - (narrow ? 40 : 68); // 底部留兩行給圖例、縮放按鈕和操作提示，刻度才不會被壓到
    let [ex, ey] = this.ext ?? [2, 2];
    const fi = this.fd > 0 ? this.focusInfo() : null;
    if (fi) { const e = this.ease(); ex = lerp(ex, fi.ext[0], e); ey = lerp(ey, fi.ext[1], e); } // 座標範圍跟著下鑽程度換成成分股的範圍
    return {
      x0, x1, y0, y1, narrow,
      X: (v) => lerp(x0, x1, clamp((v - 100) / ex, -1, 1) * 0.5 + 0.5),
      Y: (v) => lerp(y1, y0, clamp((v - 100) / ey, -1, 1) * 0.5 + 0.5),
    };
  }

  ease() { const k = this.fd; return k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2; }

  update(sec, V, out, pts) {
    this.sync();
    this.fd = V.focus?.fd ?? 0; this.fkey = V.focus?.key ?? null;
    this.hotShown = this.hot; this.hot = -1; // 上一幀滑鼠所指的個股（describe 會在畫完背景之後才設定）
    const L = this.layout(V), ready = this.inds.length > 0;
    const fi = this.fd > 0 ? this.focusInfo() : null, e = this.ease();
    const cx = (L.x0 + L.x1) / 2, cy = (L.y0 + L.y1) / 2;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i], d = ready ? this.home[i] : null, o = i * 5;
      if (d) {
        // 繞著產業終點小範圍散開，慢慢公轉
        const ang = p.phase + sec * 0.12 * p.swirl, rad = d.r + 3 + p.seed * (6 + d.r * 0.9);
        out[o] = L.X(d.rsRatio) + Math.cos(ang) * rad;
        out[o + 1] = L.Y(d.rsMomentum) + Math.sin(ang) * rad * 0.85;
        out[o + 2] = 0.7; out[o + 3] = 0.55; out[o + 4] = d.main ? 0.85 : 0.5;
        if (fi && d === fi.d) { // 下鑽：成分股從產業圈旁移到自己的 RRG 位置（沒有個股資料的留在圈旁、淡一點）
          const xy = this.srr[p.id], n = xy?.length ?? 0;
          if (n && xy[n - 2] != null && xy[n - 1] != null) {
            out[o] = lerp(out[o], L.X(xy[n - 2]), e); out[o + 1] = lerp(out[o + 1], L.Y(xy[n - 1]), e);
            out[o + 3] = lerp(0.55, 0.8, e); out[o + 4] = lerp(out[o + 4], 0.95, e);
          } else out[o + 4] = lerp(out[o + 4], 0.3, e);
        }
      } else if (ready) {
        // 不在產業清單裡的股票：收在底部邊緣一條淡淡的帶子，不擋主圖
        out[o] = lerp(L.x0, L.x1, (i * 0.618034) % 1);
        out[o + 1] = V.h - 7 - p.seed * 5;
        out[o + 2] = 0.1; out[o + 3] = 0.3; out[o + 4] = 0.35;
      } else {
        // 資料還沒好：在中心十字附近緩緩漂浮
        const ang = p.phase + sec * 0.05 * p.swirl, rad = 20 + p.seed * Math.min(L.x1 - L.x0, L.y1 - L.y0) * 0.38;
        out[o] = cx + Math.cos(ang) * rad; out[o + 1] = cy + Math.sin(ang) * rad * 0.7;
        out[o + 2] = 0.2; out[o + 3] = 0.35; out[o + 4] = 0.35;
      }
    }
  }

  back(ctx, V, a) {
    const L = this.layout(V), cx = L.X(100), cy = L.Y(100);
    ctx.save(); ctx.globalAlpha = a;
    // 四個象限底色
    for (const [q, x, y, w, h] of [['improving', L.x0, L.y0, cx - L.x0, cy - L.y0], ['leading', cx, L.y0, L.x1 - cx, cy - L.y0],
      ['lagging', L.x0, cy, cx - L.x0, L.y1 - cy], ['weakening', cx, cy, L.x1 - cx, L.y1 - cy]]) {
      ctx.fillStyle = rgba(QUAD[q].rgb, 0.055); ctx.fillRect(x, y, w, h);
    }
    // 格線與刻度
    const [ex, ey] = this.ext ?? [2, 2];
    const step = (e) => (e > 2.5 ? 1 : 0.5);
    ctx.lineWidth = 1; ctx.font = `10px ${MONO}`; ctx.fillStyle = '#6f86a3';
    ctx.strokeStyle = 'rgba(95,117,144,.14)'; ctx.setLineDash([2, 4]);
    ctx.textAlign = 'center';
    for (let v = 100 - Math.floor(ex / step(ex)) * step(ex); v <= 100 + ex; v += step(ex)) {
      const x = L.X(v); if (Math.abs(v - 100) < 1e-6) continue;
      ctx.beginPath(); ctx.moveTo(x, L.y0); ctx.lineTo(x, L.y1); ctx.stroke();
      ctx.fillText(v.toFixed(v % 1 ? 1 : 0), x, L.y1 + 13);
    }
    ctx.textAlign = 'right';
    for (let v = 100 - Math.floor(ey / step(ey)) * step(ey); v <= 100 + ey; v += step(ey)) {
      const y = L.Y(v); if (Math.abs(v - 100) < 1e-6) continue;
      ctx.beginPath(); ctx.moveTo(L.x0, y); ctx.lineTo(L.x1, y); ctx.stroke();
      ctx.fillText(v.toFixed(v % 1 ? 1 : 0), L.x0 - 5, y + 3);
    }
    ctx.setLineDash([]);
    // 100 的十字線（＝和大盤一樣）
    ctx.strokeStyle = 'rgba(62,232,255,.35)';
    ctx.beginPath(); ctx.moveTo(cx, L.y0); ctx.lineTo(cx, L.y1); ctx.moveTo(L.x0, cy); ctx.lineTo(L.x1, cy); ctx.stroke();
    ctx.fillStyle = '#9ff3ff'; ctx.textAlign = 'center'; ctx.fillText('100', cx, L.y1 + 13);
    ctx.textAlign = 'right'; ctx.fillText('100', L.x0 - 5, cy + 3);
    // 軸名稱：沿著 100 的十字線標，底部留給圖例（位置在 axisLabels，個股／產業名稱會避開）
    ctx.font = AXIS_FONT; ctx.fillStyle = '#8aa0bb'; ctx.textAlign = 'left';
    for (const b of this.axisLabels(ctx, V)) ctx.fillText(b.text, b.x, b.base);
    // 象限名稱（角落）
    const big = L.narrow ? 15 : 20;
    for (const [q, x, y, al] of [['improving', L.x0 + 10, L.y0 + 6, 'left'], ['leading', L.x1 - 10, L.y0 + 6, 'right'],
      ['lagging', L.x0 + 10, L.y1 - big - 22, 'left'], ['weakening', L.x1 - 10, L.y1 - big - 22, 'right']]) {
      const Q = QUAD[q];
      ctx.textAlign = al;
      ctx.font = `700 ${big}px "PingFang TC", sans-serif`; ctx.fillStyle = rgba(Q.rgb, 0.5); ctx.fillText(Q.name, x, y + big);
      ctx.font = '10.5px "PingFang TC", sans-serif'; ctx.fillStyle = rgba(Q.rgb, 0.55); ctx.fillText(Q.note, x, y + big + 15);
    }
    // 軌跡：由淡到亮（舊→新），用中點二次曲線畫得平滑一點，每天一個小點
    const focus = this.hoverName, fd = this.fd, fi = fd > 0 ? this.focusInfo() : null;
    for (const d of this.inds ?? []) {
      const Q = QUAD[d.q], hot = focus === d.name, mine = fi?.d === d;
      if (fi && !mine && fd > 0.99) continue;
      const tr = hot || d.main || mine ? d.trail : d.trail.slice(-4), n = tr.length;
      // 下鑽：其他類股淡出；這個類股本身保留成淡淡的參考軌跡
      const base = (hot ? 1 : (d.main ? 0.8 : 0.3) * (focus ? 0.35 : 1)) * (!fi ? 1 : mine ? lerp(1, 0.4, fd) : 1 - fd);
      const px = tr.map((t) => L.X(t.x)), py = tr.map((t) => L.Y(t.y));
      ctx.lineWidth = hot ? 2.4 : d.main ? 1.5 : 1;
      for (let j = 1; j < n; j++) {
        const k = j / (n - 1);
        const ax = j === 1 ? px[0] : (px[j - 2] + px[j - 1]) / 2, ay = j === 1 ? py[0] : (py[j - 2] + py[j - 1]) / 2;
        const bx = j === n - 1 ? px[j] : (px[j - 1] + px[j]) / 2, by = j === n - 1 ? py[j] : (py[j - 1] + py[j]) / 2;
        ctx.strokeStyle = rgba(Q.rgb, (base * (0.1 + 0.9 * k)).toFixed(3));
        ctx.beginPath(); ctx.moveTo(ax, ay);
        if (j === 1) ctx.lineTo(bx, by); else ctx.quadraticCurveTo(px[j - 1], py[j - 1], bx, by);
        ctx.stroke();
      }
      if (!d.main && !hot && !mine) continue;
      for (let j = 0; j < n - 1; j++) {
        ctx.fillStyle = rgba(Q.rgb, (base * (0.2 + 0.7 * j / (n - 1))).toFixed(3));
        ctx.beginPath(); ctx.arc(px[j], py[j], hot ? 2.4 : 1.6, 0, TAU); ctx.fill();
      }
      if (hot) { // 滑鼠所在的產業：標出起點日期
        ctx.font = `10px ${MONO}`; ctx.fillStyle = '#9ff3ff'; ctx.textAlign = 'center';
        ctx.fillText(tr[0].date.slice(5), px[0], py[0] - 6);
      }
    }
    if (fi) this.drawStockTrails(ctx, L, fi, V);
    ctx.restore();
  }

  // 兩條軸名稱的位置（左緣 x、基線 base、寬 w）；back() 照這個畫，reserveLabels() 拿來佔位
  axisLabels(ctx, V) {
    const L = this.layout(V), cx = L.X(100), cy = L.Y(100);
    ctx.save(); ctx.font = AXIS_FONT;
    const out = [['RS-Ratio 相對大盤強度 →', null, cy + 14], ['↑ RS-Momentum 動能', cx + 6, L.y0 + 58]].map(([text, x, base]) => {
      const w = ctx.measureText(text).width;
      return { text, x: x ?? L.x1 - 4 - w, base, w };
    });
    ctx.restore();
    return out;
  }
  // 引擎畫名稱之前先呼叫：把軸名稱的範圍交給 place(x, 中心 y, 寬, 高)，名稱標籤就不會壓在上面
  reserveLabels(ctx, V, place) {
    if (!this.inds?.length) return;
    for (const b of this.axisLabels(ctx, V)) place(b.x - 3, b.base - 4, b.w + 6, 14);
  }

  // 下鑽：成交值前幾大的成分股畫最近 10 天的軌跡（由淡到亮＝舊到新），滑鼠所指的那檔一定畫、加粗
  drawStockTrails(ctx, L, fi, V) {
    const fd = this.fd, pts = this.pts;
    const H = this.hotShown;
    const lim = labelLimit(STOCK_TRAILS, V?.zoom ?? 1);
    const show = fi.mem.slice().sort((a, b) => (pts[b].value || 0) - (pts[a].value || 0)).slice(0, lim);
    if (H >= 0 && fi.mem.includes(H) && !show.includes(H)) show.push(H);
    for (const i of [...show.filter((i) => i !== H), ...show.filter((i) => i === H)]) {
      const xy = this.srr[pts[i].id], hot = i === H;
      const P = [];
      for (let k = 0; k < xy.length; k += 2) if (xy[k] != null && xy[k + 1] != null) P.push([L.X(xy[k]), L.Y(xy[k + 1]), k / 2]);
      if (P.length < 2) continue;
      const Q = QUAD[quadOf(xy[xy.length - 2], xy[xy.length - 1])];
      ctx.lineWidth = hot ? 2.2 : 1;
      for (let j = 1; j < P.length; j++) {
        const k = j / (P.length - 1);
        ctx.strokeStyle = rgba(hot ? [62, 232, 255] : Q.rgb, ((hot ? 1 : H >= 0 ? 0.22 : 0.5) * fd * (0.08 + 0.92 * k)).toFixed(3)); // 指著某檔時其他軌跡更淡
        ctx.beginPath(); ctx.moveTo(P[j - 1][0], P[j - 1][1]); ctx.lineTo(P[j][0], P[j][1]); ctx.stroke();
      }
      if (hot) { // 起點日期
        ctx.font = `10px ${MONO}`; ctx.fillStyle = '#9ff3ff'; ctx.textAlign = 'center';
        ctx.fillText(xyDate(this.src, P[0][2]), P[0][0], P[0][1] - 6); ctx.textAlign = 'left';
      }
    }
  }

  front(ctx, V, a, sec, free) {
    const L = this.layout(V);
    ctx.save(); ctx.globalAlpha = a;
    const h = this.src, err = historyError();
    if (!this.inds?.length) {
      const msg = err && !h ? `歷史資料載入失敗：${err}（30 秒後重試）`
        : h && h.status && !h.status.ready ? `歷史資料準備中…（已有 ${h.status.days ?? 0}／${h.status.target ?? 70} 天，產業輪動約需 30 天）`
        : h && this.names && h.industries?.some((d) => d.trail?.length) ? '選定的產業沒有輪動資料（換個產業或按「全選」）'
        : h ? '沒有產業分類資料，暫時無法畫輪動圖' : '歷史資料準備中…';
      ctx.font = '600 13px "PingFang TC", sans-serif'; ctx.textAlign = 'center';
      // 太寬就在括號前斷成兩行
      const lines = ctx.measureText(msg).width + 28 > L.x1 - L.x0 && msg.includes('（') ? [msg.slice(0, msg.indexOf('（')), msg.slice(msg.indexOf('（'))] : [msg];
      const w = Math.min(L.x1 - L.x0, Math.max(...lines.map((s) => ctx.measureText(s).width)) + 28), bh = 12 + lines.length * 18;
      const x = (L.x0 + L.x1) / 2, y = (L.y0 + L.y1) / 2 - bh / 2;
      ctx.fillStyle = 'rgba(4,6,11,.8)'; ctx.fillRect(x - w / 2, y, w, bh);
      ctx.strokeStyle = err && !h ? 'rgba(255,77,94,.6)' : 'rgba(62,232,255,.45)'; ctx.strokeRect(x - w / 2 + .5, y + .5, w - 1, bh - 1);
      ctx.fillStyle = err && !h ? '#ff8a96' : '#cfe9ff';
      lines.forEach((s, k) => ctx.fillText(s, x, y + 20 + k * 18, L.x1 - L.x0 - 12));
      ctx.restore(); return;
    }
    // 終點的箭頭與圓圈（小的先畫，大的蓋在上面）
    const list = [...this.inds].reverse();
    const fd = this.fd, fi = fd > 0 ? this.focusInfo() : null;
    for (const d of list) {
      const Q = QUAD[d.q], tr = d.trail, n = tr.length, hot = this.hoverName === d.name, mine = fi?.d === d;
      if (fi && !mine && fd > 0.99) continue;
      ctx.globalAlpha = a * (!fi ? 1 : mine ? lerp(1, 0.45, fd) : 1 - fd); // 下鑽：其他類股淡出，這個類股的圈淡淡留著
      const x = L.X(d.rsRatio), y = L.Y(d.rsMomentum);
      if (n >= 2 && (d.main || hot)) { // 箭頭：從前一天指向今天，停在圓圈邊上
        const px = L.X(tr[n - 2].x), py = L.Y(tr[n - 2].y), ang = Math.atan2(y - py, x - px);
        if (Math.hypot(x - px, y - py) > d.r + 2) {
          const tx = x - Math.cos(ang) * d.r, ty = y - Math.sin(ang) * d.r;
          ctx.fillStyle = rgba(Q.rgb, 0.95);
          ctx.beginPath(); ctx.moveTo(tx, ty);
          ctx.lineTo(tx - Math.cos(ang - 0.45) * 8, ty - Math.sin(ang - 0.45) * 8);
          ctx.lineTo(tx - Math.cos(ang + 0.45) * 8, ty - Math.sin(ang + 0.45) * 8); ctx.closePath(); ctx.fill();
        }
      }
      ctx.fillStyle = rgba(Q.rgb, d.main || hot ? 0.28 : 0.12);
      ctx.strokeStyle = hot ? '#3ee8ff' : rgba(Q.rgb, d.main ? 0.95 : 0.45); ctx.lineWidth = hot ? 2 : 1.3;
      ctx.beginPath(); ctx.arc(x, y, d.r, 0, TAU); ctx.fill(); ctx.stroke();
    }
    // 產業名稱（滑鼠所在的產業最優先，其次大的；放不下就略過）
    ctx.font = '600 10.5px "PingFang TC", sans-serif'; ctx.textAlign = 'left';
    const hotInd = this.inds.find((d) => d.name === this.hoverName);
    for (const d of hotInd ? [hotInd, ...this.inds.filter((x) => x !== hotInd)] : this.inds) {
      const hot = d === hotInd, mine = fi?.d === d;
      if (fi && !mine && fd > 0.5) continue;
      ctx.globalAlpha = a * (!fi ? 1 : mine ? lerp(1, 0.6, fd) : 1 - fd * 2);
      if (!d.main && !hot && !mine && L.narrow) continue;
      const x = L.X(d.rsRatio), y = L.Y(d.rsMomentum), name = shortInd(d.name);
      const w = ctx.measureText(name).width + 6, lx = x + d.r + 3;
      if (!free(lx, y, w) && !hot) continue;
      ctx.fillStyle = 'rgba(4,6,11,.6)'; ctx.fillRect(lx - 2, y - 7, w, 14);
      ctx.fillStyle = hot ? '#3ee8ff' : d.main ? '#eaf3ff' : '#9fb1c8'; ctx.fillText(name, lx + 1, y + 4);
    }
    // 資料日期
    // 軌跡期間（放在上方中間，底部留給圖例）
    ctx.globalAlpha = a;
    ctx.font = `10px ${MONO}`; ctx.fillStyle = '#6f86a3'; ctx.textAlign = 'center';
    const tr0 = this.inds[0].trail;
    const sub = !(fi && fd > 0.5) ? '' : L.narrow ? ` · ${fi.mem.length} 檔` : ` · ${fi.d.name} 成分股 ${fi.mem.length} 檔（軌跡只畫成交值前 ${Math.min(fi.mem.length, labelLimit(STOCK_TRAILS, V.zoom ?? 1))} 大，放大會變多、滑鼠指到的一定畫；淡色圈＝類股本身）`;
    ctx.fillText(`軌跡 ${tr0[0].date} → ${h.asOf ?? tr0[tr0.length - 1].date}${sub}`, (L.x0 + L.x1) / 2, L.y0 - 10);
    ctx.restore();
  }

  // 疊加層（我的持股）：持股所屬的產業圈位置與象限
  overlayHint = '洋紅圈＝持股所屬的產業（圈的位置＝產業目前的輪動象限）';
  overlayAnchor(i, V) {
    const d = this.inds?.length ? this.home?.[i] : null;
    if (!d) return null;
    const L = this.layout(V), Q = QUAD[d.q];
    return { x: L.X(d.rsRatio), y: L.Y(d.rsMomentum), r: d.r, key: d.name, note: `${shortInd(d.name)} · ${Q.name}象限` };
  }
  missReason(i) { return this.inds?.length ? '產業不在輪動圖裡' : '歷史資料準備中'; }

  // 滑鼠在產業圓圈上：回傳提示（引擎會優先顯示這個，不顯示個股）。m 是 null 代表滑鼠不在畫面上或正在過場
  // 滑鼠所在的類股圈（下鑽中不算，讓滑鼠可以指到成分股）
  circleAt(m, V) {
    if (!m || !this.inds?.length || this.fd > 0.05) return null;
    const L = this.layout(V);
    let best = null, bd = Infinity;
    for (const d of this.inds) {
      const x = L.X(d.rsRatio), y = L.Y(d.rsMomentum), dd = Math.hypot(m.x - x, m.y - y);
      if (dd <= Math.max(d.r + 2, 8) && dd - d.r < bd) { bd = dd - d.r; best = { d, x, y }; }
    }
    return best;
  }
  pickGroup(m, V) { const b = this.circleAt(m, V); return b ? { key: b.d.name } : null; }
  focusMember(i, key) { return this.home?.[i]?.name === key; }
  focusTarget(key) {
    this.sync();
    const d = this.inds?.find((x) => x.name === key);
    return d ? { kind: 'morph', key: d.name, label: d.name } : null;
  }

  pickExtra(m, V) {
    this.hoverName = null;
    if (!m || !this.inds?.length || this.fd > 0.05) return null;
    const mx = m.x, my = m.y;
    const L = this.layout(V);
    let best = null, bd = Infinity;
    for (const d of this.inds) {
      const x = L.X(d.rsRatio), y = L.Y(d.rsMomentum), dd = Math.hypot(mx - x, my - y);
      if (dd <= Math.max(d.r + 2, 8) && dd - d.r < bd) { bd = dd - d.r; best = { d, x, y }; }
    }
    if (!best) return null;
    const { d } = best, Q = QUAD[d.q];
    this.hoverName = d.name;
    const pc = (v) => `<span style="color:${v > 0 ? '#ff6b7a' : v < 0 ? '#3fe0a0' : '#8aa0bb'}">${signed(v ?? 0, 2)}</span>`;
    return {
      x: best.x, y: best.y, r: d.r, click: true,
      html: `<b>${d.name}</b>　<span style="color:rgb(${Q.rgb})">${Q.name}</span>　<span class="dim">${Q.note}</span><br>`
        + `<span class="dim">RS-Ratio</span> ${d.rsRatio.toFixed(2)}　<span class="dim">RS-Momentum</span> ${d.rsMomentum.toFixed(2)}<br>`
        + `<span class="dim">近 20 日</span> ${pc(d.pct20)}　<span class="dim">今日</span> ${pc(d.pct)}　<span class="dim">${d.count} 檔 · ${(d.value / 1e8).toFixed(0)} 億</span><br>`
        + `<span class="dim">點一下放大，看成分股各自的位置與軌跡</span>`,
    };
  }

  // 個股提示：所在象限與近 10 天的軌跡方向（引擎接在「收盤 · 成交值 · 」後面）
  describe(p, i) {
    this.hot = i;
    const xy = this.srr?.[p.id];
    if (!xy) return this.src ? '成交太少，沒有個股輪動資料' : '';
    const n = xy.length, x = xy[n - 2], y = xy[n - 1];
    let k0 = 0; while (k0 < n - 2 && (xy[k0] == null || xy[k0 + 1] == null)) k0 += 2;
    const Q = QUAD[quadOf(x, y)], Q0 = QUAD[quadOf(xy[k0], xy[k0 + 1])];
    const days = (n - k0) / 2;
    const d = trend(x - xy[k0], y - xy[k0 + 1]);
    return `<span style="color:rgb(${Q.rgb})">${Q.name}象限</span>（RS-Ratio ${x.toFixed(2)}、RS-Momentum ${y.toFixed(2)}）`
      + `<br>近 ${days} 天往 ${d}${Q0 !== Q ? `，由${Q0.name}進入${Q.name}` : `，一直在${Q.name}`}`;
  }
}

// 軌跡方向：右＝相對大盤變強、上＝動能加速
function trend(dx, dy) {
  const h = Math.abs(dx) < 0.15 ? '' : dx > 0 ? '右' : '左', v = Math.abs(dy) < 0.15 ? '' : dy > 0 ? '上' : '下';
  const arrow = { 右上: '↗', 右下: '↘', 左上: '↖', 左下: '↙', 右: '→', 左: '←', 上: '↑', 下: '↓', '': '·' }[h + v];
  const words = [h === '右' ? '強度轉強' : h === '左' ? '強度轉弱' : '', v === '上' ? '動能加速' : v === '下' ? '動能減弱' : ''].filter(Boolean).join('、') || '幾乎沒動';
  return `${h + v || '原地'} ${arrow}（${words}）`;
}
// 個股軌跡第 k 天的日期（history.stockRrg.dates，月-日）
function xyDate(h, k) { return (h?.stockRrg?.dates?.[k] ?? '').slice(5); }
