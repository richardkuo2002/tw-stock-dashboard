// 籌碼三維空間：每檔流動股放在「外資買超強度 × 投信買超強度 × 量比」的立方體裡。
// 世界座標：x＝外資、z＝投信（前後）、y＝量比（上下，1 倍在中間）。立方體是 −1～1。
// 資料來自全市場歷史衍生資料（docs/history-data.md 的 stocks）。
import { clamp, lerp, signed, TAU } from './util.js';
import { getHistory, historyError } from './history.js';

const LIQUID = 5e7;      // 流動股門檻：近 20 日平均成交值（元），同 lib/history.mjs 的 liquidValue
const VR_OCT = 2;        // 量比軸：log2 範圍 ±2，也就是 0.25 倍～4 倍
const STREAK = 5;        // 連買／連賣幾天以上加外圈
const Q = 0.96;          // 外資、投信軸的滿格＝流動股 |強度| 的 96 百分位
const ZONE = 0.2;        // 重點角落：兩個法人軸都超過 ±0.2（縮放後座標）
const scaleOf = (V) => (V.portrait ? 0.78 : 0.68); // 立方體縮小一點，透視才不會太誇張；直式畫面空間多，放大
const shiftOf = (V) => (V.portrait ? V.h * 0.1 : 0); // 直式畫面上方有排行榜，立方體往下移
const BUY = [255, 120, 110], SELL = [32, 214, 138];

// 帶正負號的平方根縮放：中間（大多數股票接近 0）拉開，尾端壓縮，超過 R 貼在邊界
const sq = (v, R) => { const k = v / R; return Math.sign(k) * Math.min(1, Math.sqrt(Math.abs(k))); };
const sqInv = (u, R) => Math.sign(u) * u * u * R; // 座標 → 原始強度（畫刻度用）
const yi = (v) => { const a = Math.abs(v) / 1e8; return (v / 1e8).toFixed(a >= 100 ? 0 : a >= 1 ? 1 : 2); }; // 元 → 億
const pctTxt = (v) => (v > 0 ? '+' : '') + (v * 100).toFixed(Math.abs(v) >= 0.1 ? 0 : 1) + '%';

export class ChipsMode {
  id = 'chips'; label = '籌碼'; title = '籌碼三維空間：外資 × 投信 × 量比，找土洋同買又放量的股票';
  hint = '右＝外資買超 · 前＝投信買超 · 上＝量增 · 拖曳旋轉 · 點擊看個股';
  legend = '大小＝成交值 · 外圈：金＝法人連買 ≥5 天、藍＝連賣 · 淡點＝成交值太小';
  rotate = true; pitch = 0.38; stockLabels = 6;

  // ctx.names：展示模式的產業篩選；有篩選時 pts 只有選定產業的股票，左上清單也只列這些
  setData(pts, industries, ctx) {
    this.pts = pts; this.filtered = !!ctx?.names;
    this.h = undefined; // 下一幀重新對應
    this.wp = new Float32Array(pts.length * 3); // 目前世界座標（平滑移動到目標）
    this.tp = new Float32Array(pts.length * 3); // 目標世界座標
    this.al = new Float32Array(pts.length);
    this.ta = new Float32Array(pts.length);
    this.info = new Array(pts.length).fill(null);
    this.clip = new Uint8Array(pts.length);
    this.waiting(pts);
    this.wp.set(this.tp); this.al.set(this.ta);
  }

  // 還沒有資料：全部排在立方體底下的外圈，淡淡的
  waiting(pts) {
    for (let i = 0; i < pts.length; i++) this.outer(i, pts[i], 0.25);
    this.Rx = this.Rz = 0.1; this.buys = []; this.sells = []; this.nBuy = this.nSell = 0;
  }

  outer(i, p, a) {
    const th = p.seed * TAU, r = 1.55 + p.phase / TAU * 0.25;
    this.tp[i * 3] = Math.cos(th) * r; this.tp[i * 3 + 1] = -1.08 - p.seed * 0.04; this.tp[i * 3 + 2] = Math.sin(th) * r;
    this.ta[i] = a; this.info[i] = this.info[i] ?? null; this.clip[i] = 0;
  }

  // 有新的歷史資料（或新的快照）時重新計算每顆的目標位置
  build(h) {
    this.h = h;
    const pts = this.pts, F = h.stockFields, ix = Object.fromEntries(F.map((f, k) => [f, k]));
    const byId = new Map(h.stocks.map((r) => [r[ix.id], r]));
    const rows = pts.map((p) => byId.get(p.id));
    const fx = (r) => r[ix.foreign20] / (r[ix.avgVal20] * 20), tx = (r) => r[ix.trust20] / (r[ix.avgVal20] * 20);
    const liquid = (r) => r && r[ix.avgVal20] >= LIQUID && Number.isFinite(fx(r)) && Number.isFinite(tx(r));
    const qa = (arr) => { const a = arr.map(Math.abs).filter(Number.isFinite).sort((x, y) => x - y); return a.length ? Math.max(a[Math.floor(Q * (a.length - 1))], 0.005) : 0.1; };
    // 軸的刻度一律用全市場流動股算，篩選前後同一檔股票的位置不變，比較得起來
    const L = (this.filtered ? h.stocks : rows).filter(liquid);
    this.Rx = qa(L.map(fx)); this.Rz = qa(L.map(tx));
    const buys = [], sells = [];
    rows.forEach((r, i) => {
      const p = pts[i];
      if (!r) { this.outer(i, p, 0.12); this.info[i] = null; return; }
      const d = { f5: r[ix.foreign5], f20: r[ix.foreign20], t5: r[ix.trust5], t20: r[ix.trust20], fs: r[ix.foreignStreak], ts: r[ix.trustStreak], vr: r[ix.volRatio], fx: fx(r), tx: tx(r) };
      this.info[i] = d;
      if (!liquid(r)) { this.outer(i, p, 0.16); d.thin = true; return; }
      const lv = d.vr > 0 ? Math.log2(d.vr) : -VR_OCT * 2;
      const X = sq(d.fx, this.Rx), Z = sq(d.tx, this.Rz), Y = clamp(lv / VR_OCT, -1, 1);
      this.tp[i * 3] = X; this.tp[i * 3 + 1] = Y; this.tp[i * 3 + 2] = Z; this.ta[i] = 1;
      this.clip[i] = Math.abs(d.fx) > this.Rx || Math.abs(d.tx) > this.Rz || Math.abs(lv) > VR_OCT ? 1 : 0;
      d.zone = X > ZONE && Z > ZONE && Y > 0 ? 1 : X < -ZONE && Z < -ZONE ? -1 : 0;
      if (d.zone === 1) buys.push(i); else if (d.zone === -1) sells.push(i);
    });
    const score = (i) => this.info[i].fx + this.info[i].tx;
    this.nBuy = buys.length; this.nSell = sells.length;
    this.buys = buys.sort((a, b) => score(b) - score(a)).slice(0, 5);
    this.sells = sells.sort((a, b) => score(a) - score(b)).slice(0, 3);
  }

  update(sec, V, out, pts) {
    const h = getHistory();
    if (h && h !== this.h && h.stocks?.length) this.build(h);
    const wp = this.wp, tp = this.tp, K = scaleOf(V), dy = shiftOf(V);
    for (let i = 0; i < pts.length; i++) {
      const j = i * 3;
      for (let k = 0; k < 3; k++) wp[j + k] = lerp(wp[j + k], tp[j + k], 0.08);
      this.al[i] = lerp(this.al[i], this.ta[i], 0.08);
      const b = Math.sin(sec / 1.7 + pts[i].phase) * 0.006;
      const q = V.P((wp[j] + b) * K, wp[j + 1] * K, (wp[j + 2] - b) * K), o = i * 5;
      out[o] = q[0]; out[o + 1] = q[1] + dy; out[o + 2] = clamp((1 - q[2]) / 2, 0, 1); out[o + 3] = q[3] * 0.85; out[o + 4] = this.al[i];
    }
  }

  // 立方體、地板格線、零線、重點角落
  back(ctx, V, a, sec) {
    const K = scaleOf(V), dy = shiftOf(V), P = (x, y, z) => { const q = V.P(x * K, y * K, z * K); q[1] += dy; return q; };
    ctx.save(); ctx.globalAlpha = a; ctx.lineWidth = 1;
    const line = (pts3, style, dash) => {
      ctx.strokeStyle = style; ctx.setLineDash(dash ?? []); ctx.beginPath();
      pts3.forEach(([x, y, z], k) => { const q = P(x, y, z); k ? ctx.lineTo(q[0], q[1]) : ctx.moveTo(q[0], q[1]); });
      ctx.stroke(); ctx.setLineDash([]);
    };
    // 地板格線
    for (let k = -1; k <= 1.001; k += 0.5) {
      line([[k, -1, -1], [k, -1, 1]], k === 0 ? 'rgba(62,232,255,.38)' : 'rgba(120,150,190,.12)');
      line([[-1, -1, k], [1, -1, k]], k === 0 ? 'rgba(166,139,255,.42)' : 'rgba(120,150,190,.12)');
    }
    // 立方體邊框
    for (const y of [-1, 1]) line([[-1, y, -1], [1, y, -1], [1, y, 1], [-1, y, 1], [-1, y, -1]], 'rgba(120,150,190,.18)');
    for (const x of [-1, 1]) for (const z of [-1, 1]) line([[x, -1, z], [x, 1, z]], 'rgba(120,150,190,.18)');
    // 量比 1 倍的水平面（虛線）
    line([[-1, 0, -1], [1, 0, -1], [1, 0, 1], [-1, 0, 1], [-1, 0, -1]], 'rgba(255,209,102,.22)', [3, 5]);
    // 量比軸（立方體中央的直線）
    line([[0, -1, 0], [0, 1, 0]], 'rgba(255,209,102,.4)');
    // 重點角落
    zoneBox(ctx, P, [ZONE, 0, ZONE], [1, 1, 1], BUY, 0.07 + 0.025 * Math.sin(sec * 2));
    zoneBox(ctx, P, [-1, -1, -1], [-ZONE, 1, -ZONE], SELL, 0.05);
    ctx.restore();
  }

  // 連買連賣外圈、超出範圍標記
  overlay(ctx, V, a) {
    if (!this.h || a < 0.85) return; // 過場中粒子還在飛，外圈等快到位再出現
    const out = this.out;
    ctx.save(); ctx.globalAlpha = (a - 0.85) / 0.15; ctx.lineWidth = 1;
    for (let i = 0; i < this.pts.length; i++) {
      const d = this.info[i]; if (!d || d.thin) continue;
      const o = i * 5; if (out[o + 4] < 0.5) continue;
      const r = Math.max(0.6, this.pts[i].size * out[o + 3] * 0.55 * V.dot);
      const s = Math.abs(d.fs) >= Math.abs(d.ts) ? d.fs : d.ts;
      if (Math.abs(s) >= STREAK) {
        ctx.strokeStyle = s > 0 ? 'rgba(255,209,102,.7)' : 'rgba(110,170,255,.7)';
        ctx.beginPath(); ctx.arc(out[o], out[o + 1], r + 2.5, 0, TAU); ctx.stroke();
      }
      if (this.clip[i]) { // 超出範圍：貼在邊界，加一個白色小方框
        ctx.strokeStyle = 'rgba(234,243,255,.4)';
        ctx.strokeRect(out[o] - r - 1, out[o + 1] - r - 1, r * 2 + 2, r * 2 + 2);
      }
    }
    ctx.restore();
  }

  // 軸名、刻度、角落名稱、排行榜、資料狀態
  front(ctx, V, a, sec, free) {
    const K = scaleOf(V), dy = shiftOf(V), P = (x, y, z) => { const q = V.P(x * K, y * K, z * K); q[1] += dy; return q; };
    ctx.save(); ctx.globalAlpha = a;
    const h = getHistory(), err = historyError();
    ctx.font = '10px "PingFang TC", sans-serif'; ctx.textAlign = 'center';
    const at = (x, y, z, txt, color) => { const q = P(x, y, z); ctx.fillStyle = color; ctx.fillText(txt, q[0], q[1] + 3); };
    if (this.h) {
      // 刻度：外資（x）、投信（z）在地板外緣；量比在中央直線旁
      for (const u of [-1, -0.5, 0.5, 1]) {
        at(u, -1, -1.14, pctTxt(sqInv(u, this.Rx)), 'rgba(62,232,255,.75)');
        at(-1.14, -1, u, pctTxt(sqInv(u, this.Rz)), 'rgba(166,139,255,.8)');
      }
      for (const u of [-1, -0.5, 0, 0.5, 1]) {
        const m = Math.pow(2, u * VR_OCT);
        at(0.09, u, 0.09, (m < 1 ? m.toFixed(2) : m.toFixed(0)) + '×', 'rgba(255,209,102,.8)');
      }
      ctx.font = '600 10.5px "PingFang TC", sans-serif';
      at(1.32, -1, 0, '外資買超 →', '#3ee8ff');
      at(0, -1, 1.32, '投信買超 →', '#a68bff');
      at(-1.32, -1, 0, '← 外資賣超', 'rgba(62,232,255,.6)');
      at(0, -1, -1.32, '← 投信賣超', 'rgba(166,139,255,.6)');
      at(0, 1.16, 0, '量增（20 日量比）', '#ffd166');
      at(0, -1.16, 0, '量縮', 'rgba(255,209,102,.6)');
      // 角落名稱
      const tag = (x, y, z, txt, rgb) => {
        const q = P(x, y, z), w = ctx.measureText(txt).width + 10;
        if (!free(q[0] - w / 2, q[1], w)) return;
        ctx.fillStyle = 'rgba(4,6,11,.75)'; ctx.fillRect(q[0] - w / 2, q[1] - 8, w, 15);
        ctx.strokeStyle = `rgba(${rgb},.7)`; ctx.lineWidth = 1; ctx.strokeRect(q[0] - w / 2 + 0.5, q[1] - 7.5, w - 1, 14);
        ctx.fillStyle = `rgb(${rgb})`; ctx.fillText(txt, q[0], q[1] + 3.5);
      };
      tag(0.6, 1.12, 0.6, `土洋同買＋量增 ${this.nBuy}`, BUY.join(','));
      tag(-0.6, 1.12, -0.6, `土洋同賣 ${this.nSell}`, SELL.join(','));
      this.board(ctx, V);
    }
    // 資料狀態
    const ready = h && (!h.status || h.status.ready);
    const msg = err && !h ? `歷史資料載入失敗：${err}（30 秒後重試）`
      : !h ? '歷史資料準備中…'
      : !ready ? `歷史資料準備中（${h.status.days ?? '?'}／${h.status.target ?? 70} 天），先用已有的部分` : '';
    if (msg) {
      ctx.font = '600 12px "PingFang TC", sans-serif'; ctx.textAlign = 'center';
      const mx = V.sx + V.sw / 2, w = ctx.measureText(msg).width + 20, y = V.sy + (this.h ? 40 : V.sh / 2); // 畫面上方／中央（放大時也一樣）
      ctx.fillStyle = 'rgba(4,6,11,.8)'; ctx.fillRect(mx - w / 2, y - 12, w, 22);
      ctx.strokeStyle = err && !h ? 'rgba(255,77,94,.7)' : 'rgba(62,232,255,.5)'; ctx.strokeRect(mx - w / 2 + 0.5, y - 11.5, w - 1, 21);
      ctx.fillStyle = '#dbe7f7'; ctx.fillText(msg, mx, y + 4);
    }
    ctx.restore();
  }

  // 左上角：兩個角落的前幾名
  board(ctx, V) {
    const rows = [];
    const fmt = (i) => { const d = this.info[i], p = this.pts[i]; return [p.name, `外 ${pctTxt(d.fx)} 投 ${pctTxt(d.tx)}`, p.pct]; };
    rows.push(['h', `土洋同買＋量增（${this.nBuy} 檔）`, BUY]);
    for (const i of this.buys) rows.push(['r', ...fmt(i)]);
    if (!this.buys.length) rows.push(['n', '目前沒有']);
    rows.push(['h', `土洋同賣（${this.nSell} 檔）`, SELL]);
    for (const i of this.sells) rows.push(['r', ...fmt(i)]);
    if (!this.sells.length) rows.push(['n', '目前沒有']);
    const small = V.sw < 560;
    const x = V.sx + 10, lh = small ? 12 : 13.5; // 固定在畫面左上角（放大平移時不跟著跑）
    let y = V.sy + 22;
    ctx.textAlign = 'left';
    const w = small ? 214 : 240;
    ctx.fillStyle = 'rgba(4,6,11,.62)'; ctx.fillRect(x - 6, y - 12, w, rows.length * lh + 8);
    for (const r of rows) {
      if (r[0] === 'h') { ctx.font = `600 ${small ? 10 : 10.5}px "PingFang TC", sans-serif`; ctx.fillStyle = `rgb(${r[2].join(',')})`; ctx.fillText(r[1], x, y); }
      else if (r[0] === 'n') { ctx.font = '10px "PingFang TC", sans-serif'; ctx.fillStyle = 'rgba(201,214,232,.5)'; ctx.fillText('　' + r[1], x, y); }
      else {
        ctx.font = `${small ? 9.5 : 10}px "PingFang TC", sans-serif`;
        ctx.fillStyle = '#eaf3ff'; ctx.fillText('　' + r[1], x, y);
        ctx.fillStyle = 'rgba(201,214,232,.65)'; ctx.fillText(r[2], x + (small ? 62 : 70), y);
        ctx.fillStyle = r[3] > 0 ? '#ff4d5e' : r[3] < 0 ? '#20d68a' : '#8a9bb0'; ctx.textAlign = 'right'; ctx.fillText(signed(r[3]), x + w - 12, y); ctx.textAlign = 'left';
      }
      y += lh;
    }
  }

  // 疊加層（我的持股）：垂直投影到地板的位置（＝外資、投信座標），標籤第二行寫籌碼概況
  overlayHint = '洋紅圈＝持股在地板的投影（左右＝外資、前後＝投信）';
  overlayAnchor(i, V) {
    const d = this.info?.[i];
    if (!d || d.thin) return null;
    const K = scaleOf(V), j = i * 3, q = V.P(this.wp[j] * K, -K, this.wp[j + 2] * K);
    const bs = (v) => (v > 0 ? '買超' : v < 0 ? '賣超' : '持平');
    const zone = d.zone === 1 ? ' · 土洋同買放量' : d.zone === -1 ? ' · 土洋同賣' : '';
    return { x: q[0], y: q[1] + shiftOf(V), r: 2, key: 'chips:' + i,
      note: `外資${bs(d.fx)} · 投信${bs(d.tx)} · 量比 ${d.vr?.toFixed(2) ?? '-'}×${zone}` };
  }
  missReason(i) { return !this.h ? '歷史資料準備中' : this.info?.[i] ? '成交值太小，未入圖' : '沒有籌碼資料'; }

  // 滑鼠提示多一行籌碼資料
  describe(p, i) {
    const d = this.info?.[i];
    if (!d) return this.h ? '<br>沒有籌碼資料' : '';
    const st = (n) => (n > 0 ? `連買 ${n} 天` : n < 0 ? `連賣 ${-n} 天` : '無連續');
    const sg = (v) => (v > 0 ? '+' : '') + yi(v);
    return `量比 ${d.vr?.toFixed(2) ?? '-'}×${d.thin ? '（成交值太小，未入圖）' : ''}`
      + `<br>外資 5 日 ${sg(d.f5)} 億 · 20 日 ${sg(d.f20)} 億（${pctTxt(d.fx)}）· ${st(d.fs)}`
      + `<br>投信 5 日 ${sg(d.t5)} 億 · 20 日 ${sg(d.t20)} 億（${pctTxt(d.tx)}）· ${st(d.ts)}`;
  }
}

// 半透明的角落框：12 條邊＋淡淡的頂面
function zoneBox(ctx, P, a, b, rgb, fill) {
  const c = [];
  for (const x of [a[0], b[0]]) for (const y of [a[1], b[1]]) for (const z of [a[2], b[2]]) { const q = P(x, y, z); c.push([q[0], q[1]]); }
  // c 索引：x(0/4) + y(0/2) + z(0/1)
  const E = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
  ctx.fillStyle = `rgba(${rgb},${fill})`;
  ctx.beginPath(); ctx.moveTo(...c[2]); ctx.lineTo(...c[3]); ctx.lineTo(...c[7]); ctx.lineTo(...c[6]); ctx.closePath(); ctx.fill();
  ctx.beginPath(); ctx.moveTo(...c[0]); ctx.lineTo(...c[1]); ctx.lineTo(...c[5]); ctx.lineTo(...c[4]); ctx.closePath(); ctx.fill();
  ctx.strokeStyle = `rgba(${rgb},.45)`; ctx.setLineDash([4, 4]); ctx.beginPath();
  for (const [m, n] of E) { ctx.moveTo(...c[m]); ctx.lineTo(...c[n]); }
  ctx.stroke(); ctx.setLineDash([]);
}
