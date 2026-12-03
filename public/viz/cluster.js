// 連動分群（3D）：用近 60 日「扣掉大盤後」的報酬算相關性，越相關的股票靠得越近（MDS 座標），
// 再分成約 20 群。重點是「脫隊股」：今天和同群走反方向的股票，閃爍外圈並連線到所屬群中心。
// 資料來自 /api/history 的 corr（見 docs/history-data.md）；不是流動股的股票淡化放在外圍。
import { rng, hash, gauss, norm, clamp, lerp, signed, shortInd, TAU } from './util.js';
import { getHistory, historyError } from './history.js';

const HOT = '255,207,74'; // 脫隊股的醒目色（琥珀）
const LIST_MAX = 6;
// MDS 座標大多擠在中間（中位數半徑約 0.5），畫面上沿半徑稍微拉開：方向不變、遠近順序不變
const SPREAD = 1.3, GAMMA = 0.7;
const warp = (v) => { const r = Math.hypot(v[0], v[1], v[2]); const f = r > 1e-6 ? SPREAD * Math.pow(r, GAMMA - 1) : 0; return [v[0] * f, v[1] * f, v[2] * f]; };

export class ClusterMode {
  id = 'cluster'; label = '分群'; title = '連動分群：走勢越像靠越近，閃爍的是今天和同群反方向的脫隊股';
  hint = '越近＝走勢越像（已扣掉大盤） · 閃爍＝今天和同群反方向 · 拖曳旋轉';
  legend = '位置＝60 日連動 · 圈＝分群 · 淡點＝成交太少不分群'; rotate = true; pitch = 0.22; stockLabels = 5;
  groupNoun = '群組標籤'; focusRoot = '全部分群'; hits = [];

  // ctx.names：展示模式的產業篩選；有篩選時 pts 只有選定產業的股票，分群與脫隊股也只算這些
  setData(pts, industries, ctx) {
    this.pts = pts; this.filtered = !!ctx?.names;
    // 每顆粒子的「外圍」位置：資料還沒好時全部用這個，之後給不是流動股的股票用
    this.shell = pts.map((p) => {
      const r = rng(hash(p.id) ^ 0x2c1a);
      const d = norm([gauss(r), gauss(r) * 0.55, gauss(r)]);
      const rad = 1.75 + r() * 0.3;
      return [d[0] * rad, d[1] * rad, d[2] * rad];
    });
    this.idx = new Map(pts.map((p, i) => [p.id, i]));
    this.tgt = new Float32Array(pts.length * 4); // x, y, z, 是否流動股（1／0）
    this.pos = null; this.hk = undefined;
  }

  // 依歷史資料決定每顆粒子的目標位置與分群資訊
  build(h) {
    const pts = this.pts, n = pts.length, c = h?.corr;
    this.hk = h; this.node = new Array(n).fill(null); this.groups = []; this.outs = [];
    for (let i = 0; i < n; i++) { const s = this.shell[i], o = i * 4; this.tgt[o] = s[0]; this.tgt[o + 1] = s[1]; this.tgt[o + 2] = s[2]; this.tgt[o + 3] = 0; }
    if (c?.nodes?.length) {
      this.names = new Map((h.stocks ?? []).map((r) => [r[0], r[1]]));
      const cl = new Map(c.clusters.map((k) => [k.id, { ...k, c: warp(k.centroid), idx: [], tag: clusterTag(k) }]));
      for (const nd of c.nodes) {
        const i = this.idx.get(nd.id); if (i === undefined) continue;
        const o = i * 4, v = warp(nd.xyz); this.tgt[o] = v[0]; this.tgt[o + 1] = v[1]; this.tgt[o + 2] = v[2]; this.tgt[o + 3] = 1;
        this.node[i] = nd; cl.get(nd.cluster)?.idx.push(i);
      }
      // 群的範圍：成員到中心的均方根距離
      for (const g of cl.values()) {
        let s = 0; for (const i of g.idx) { const o = i * 4; s += (this.tgt[o] - g.c[0]) ** 2 + (this.tgt[o + 1] - g.c[1]) ** 2 + (this.tgt[o + 2] - g.c[2]) ** 2; }
        g.rad = clamp(Math.sqrt(s / Math.max(1, g.idx.length)) * 0.8, 0.06, 0.5);
      }
      // 有篩選時：只留還有成員的群，群的檔數改成篩選後的檔數；脫隊股只留畫面上有的
      this.groups = [...cl.values()].filter((g) => !this.filtered || g.idx.length);
      if (this.filtered) for (const g of this.groups) g.size = g.idx.length;
      this.byId = cl;
      this.nLiquid = this.filtered ? this.node.filter(Boolean).length : c.n;
      this.outs = (c.outliers ?? []).map((x) => ({ ...x, i: this.idx.get(x.id), g: cl.get(x.cluster) })).filter((x) => !this.filtered || x.i !== undefined);
      this.outSet = new Map(this.outs.map((x) => [x.id, x]));
    }
    if (!this.pos) this.pos = this.tgt.slice(); // 第一次直接就位，之後資料更新時平滑移動
  }

  status() {
    const h = this.hk;
    if (h?.corr?.nodes?.length) return null;
    const err = historyError();
    if (err && !h) return `歷史資料載入失敗：${err}（30 秒後重試）`;
    if (!h || (h.status && !h.status.ready)) return `歷史資料準備中${h?.status ? `（已有 ${h.status.days}／${h.status.target} 天）` : '…'}`;
    return '沒有分群資料（流動股不足）';
  }

  update(sec, V, out, pts) {
    const h = getHistory();
    if (h !== this.hk || !this.pos) this.build(h);
    const P = this.pos, T = this.tgt;
    for (let i = 0; i < pts.length; i++) {
      const o = i * 4;
      for (let k = 0; k < 4; k++) P[o + k] = lerp(P[o + k], T[o + k], 0.07);
      const liq = P[o + 3], b = 1 + Math.sin(sec / 1.6 + pts[i].phase) * 0.01 * (1 - liq * 0.5);
      const q = V.P(P[o] * b, P[o + 1] * b, P[o + 2] * b), w = i * 5;
      out[w] = q[0]; out[w + 1] = q[1]; out[w + 2] = clamp((1 - q[2]) / 2, 0, 1);
      // 流動股至少畫成半徑約 2.5px 的點（引擎半徑＝size × 倍率 × 0.55），其他股票縮小淡化
      const grow = Math.max(1, 5 / pts[i].size);
      out[w + 3] = q[3] * lerp(0.42, grow, liq); out[w + 4] = 0.25 + 0.75 * liq;
    }
  }

  back(ctx, V, a, sec) {
    const { cx, cy, S, P } = V;
    ctx.save(); ctx.globalAlpha = a;
    const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, S * 1.2);
    glow.addColorStop(0, 'rgba(62,232,255,.07)'); glow.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = glow; ctx.beginPath(); ctx.arc(cx, cy, S * 1.2, 0, TAU); ctx.fill();
    // 分群範圍：淡淡的光暈＋虛線外框（顏色＝群今天平均漲跌）；下鑽時其他群淡出
    const F = V.focus, fd = F?.fd ?? 0;
    for (const g of this.groups) {
      const other = F && String(g.id) !== F.key;
      if (other && fd > 0.99) continue;
      ctx.globalAlpha = a * (other ? 1 - fd : 1);
      const q = P(g.c[0], g.c[1], g.c[2]);
      const x = q[0], y = q[1], r = g.rad * S * q[3], near = clamp((1 - q[2]) / 2, 0, 1);
      const col = g.todayMean >= 0 ? '255,77,94' : '32,214,138';
      const k = Math.min(1, Math.abs(g.todayMean) / 6);
      const gr = ctx.createRadialGradient(x, y, 0, x, y, r * 1.3);
      gr.addColorStop(0, `rgba(${col},${(0.09 + 0.12 * k) * (0.4 + near * 0.6)})`); gr.addColorStop(1, `rgba(${col},0)`);
      ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(x, y, r * 1.3, 0, TAU); ctx.fill();
      ctx.strokeStyle = `rgba(${col},${0.16 + 0.3 * near})`; ctx.setLineDash([2, 4]); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.stroke(); ctx.setLineDash([]);
    }
    ctx.restore();
  }

  // 脫隊股：連線到群中心＋閃爍外圈（畫在粒子上面）
  overlay(ctx, V, a, sec) {
    if (!this.outs.length) return;
    const out = this.out;
    ctx.save(); ctx.globalAlpha = a;
    const F = V.focus, fd = F?.fd ?? 0;
    for (const x of this.outs) {
      if (x.i === undefined || !x.g) continue;
      const other = F && String(x.cluster) !== F.key;
      if (other && fd > 0.99) continue;
      ctx.globalAlpha = a * (other ? 1 - fd : 1);
      const o = x.i * 5, sx = out[o], sy = out[o + 1];
      const q = V.P(x.g.c[0], x.g.c[1], x.g.c[2]);
      const blink = 0.5 + 0.5 * Math.sin(sec * 5 + x.i);
      ctx.strokeStyle = `rgba(${HOT},${0.35 + 0.35 * blink})`; ctx.lineWidth = 1.2; ctx.setLineDash([4, 3]);
      ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(q[0], q[1]); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = `rgba(${HOT},.8)`; ctx.beginPath(); ctx.arc(q[0], q[1], 2.5, 0, TAU); ctx.fill();
      const r0 = 6 + 3 * blink;
      ctx.strokeStyle = `rgba(${HOT},${0.55 + 0.45 * blink})`; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(sx, sy, r0, 0, TAU); ctx.stroke();
      ctx.strokeStyle = `rgba(${HOT},${0.35 * (1 - blink)})`; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(sx, sy, r0 + 4 + 8 * (1 - blink), 0, TAU); ctx.stroke();
    }
    ctx.restore();
  }

  front(ctx, V, a, sec, free) {
    ctx.save(); ctx.globalAlpha = a;
    const msg = this.status();
    if (msg) {
      const mx = V.sx + V.sw / 2, my = V.sy + V.sh / 2; // 畫面中央（放大時也一樣）
      ctx.font = '600 13px "PingFang TC", sans-serif'; ctx.textAlign = 'center';
      ctx.fillStyle = 'rgba(4,6,11,.7)'; const w = ctx.measureText(msg).width + 24; ctx.fillRect(mx - w / 2, my - 14, w, 26);
      ctx.fillStyle = '#dbe7f7'; ctx.fillText(msg, mx, my + 4); ctx.textAlign = 'left';
      ctx.restore(); return;
    }
    const small = V.sw < 560;
    const F = V.focus, fd = F?.fd ?? 0, inF = (cid) => !F || fd < 0.5 || String(cid) === F.key;
    this.hits = [];
    // 脫隊股標籤（最優先）；下鑽時只標這一群的
    ctx.font = `600 ${small ? 10 : 11}px "PingFang TC", sans-serif`;
    for (const x of this.outs) {
      if (x.i === undefined || !inF(x.cluster)) continue;
      const o = x.i * 5, sx = this.out[o], sy = this.out[o + 1];
      const l1 = `${x.id} ${x.name}`, l2 = `群 ${signed(x.clusterMean)} 它 ${signed(x.pct)}`;
      const w = Math.max(ctx.measureText(l1).width, ctx.measureText(l2).width) + 10;
      // 依序試右上、右下、左上、左下、更上、更下，找不和其他標籤重疊的位置；都不行就用第一個
      let lx, ly, first;
      for (const [dx, dy] of [[14, -32], [14, 4], [-14, -32], [-14, 4], [14, -66], [14, 38]]) {
        const tx = clamp(dx > 0 ? sx + dx : sx + dx - w, V.sx + 4, V.sx + V.sw - w - 4), ty = clamp(sy + dy, V.sy + 4, V.sy + V.sh - 34);
        first ??= [tx, ty];
        if (free(tx, ty + 15, w, 32)) { lx = tx; ly = ty; break; }
      }
      if (lx === undefined) [lx, ly] = first;
      ctx.fillStyle = 'rgba(4,6,11,.82)'; ctx.fillRect(lx, ly, w, 30);
      ctx.strokeStyle = `rgba(${HOT},.8)`; ctx.lineWidth = 1; ctx.strokeRect(lx + .5, ly + .5, w - 1, 29);
      ctx.fillStyle = `rgb(${HOT})`; ctx.fillText(l1, lx + 5, ly + 12);
      ctx.fillStyle = '#dbe7f7'; ctx.fillText(l2, lx + 5, ly + 25);
    }
    // 分群名稱（大群優先，背面的不標）
    ctx.font = `600 ${small ? 9.5 : 10.5}px "PingFang TC", sans-serif`;
    const maxTags = Math.round((small ? 8 : 14) * Math.min(3, V.zoom)); // 放大後可以多標幾群
    let shown = 0;
    for (const g of this.groups) {
      if (shown >= maxTags) break;
      const mine = F && String(g.id) === F.key;
      if (F && !mine && fd > 0.95) continue;
      const q = V.P(g.c[0], g.c[1], g.c[2]); if (q[2] > 0.35 && !mine) continue;
      const txt = `${g.tag} ${g.size}檔 ${signed(g.todayMean)}`;
      const w = ctx.measureText(txt).width + 10;
      const y = q[1] - g.rad * V.S * q[3] - 4;
      if (!free(q[0] - w / 2, y, w) && !mine) continue;
      shown++;
      ctx.globalAlpha = a * (F && !mine ? 1 - fd : 1);
      if (!F) this.hits.push({ x: q[0] - w / 2, y: y - 8, w, h: 15, key: String(g.id), g });
      ctx.fillStyle = 'rgba(4,6,11,.72)'; ctx.fillRect(q[0] - w / 2, y - 8, w, 15);
      ctx.strokeStyle = g.todayMean >= 0 ? 'rgba(255,77,94,.55)' : 'rgba(32,214,138,.55)'; ctx.strokeRect(q[0] - w / 2 + .5, y - 7.5, w - 1, 14);
      ctx.fillStyle = '#dbe7f7'; ctx.textAlign = 'center'; ctx.fillText(txt, q[0], y + 3.5); ctx.textAlign = 'left';
    }
    ctx.globalAlpha = a;
    this.drawList(ctx, V, small, F && fd >= 0.5 ? this.byId.get(+F.key) : null);
    ctx.restore();
  }

  // ---------- 下鑽：點群組標籤 ----------
  hitAt(m) { return m ? this.hits.find((b) => m.x >= b.x - 3 && m.x <= b.x + b.w + 3 && m.y >= b.y - 3 && m.y <= b.y + b.h + 3) : null; }
  pickGroup(m) { const b = this.hitAt(m); return b ? { key: b.key } : null; }
  pickExtra(m) {
    const b = this.hitAt(m); if (!b) return null;
    const g = b.g, inds = (g.industries ?? []).slice(0, 3).map(([n, c]) => `${shortInd(n)} ${c}`).join('、');
    return { x: b.x + b.w / 2, y: b.y + b.h, r: 0, click: true,
      html: `<b>${g.tag}群</b>　${g.size} 檔 · 今天平均 <span style="color:${g.todayMean >= 0 ? '#ff6b7a' : '#3fe0a0'}">${signed(g.todayMean)}</span><br><span class="dim">${inds}${inds ? ' · ' : ''}點一下放大，只看這一群</span>` };
  }
  focusMember(i, key) { return this.node?.[i]?.cluster === +key; }
  focusTarget(key) {
    const g = this.byId?.get(+key);
    if (!g || !this.groups.includes(g) || !g.idx.length) return null;
    return { kind: 'camera', key: String(g.id), label: `${g.tag}群`, c: g.c, r: g.rad * 1.25 };
  }

  // 右上角：脫隊股清單
  drawList(ctx, V, small, fg) {
    // fg：下鑽中的那一群（只列這一群的脫隊股）
    const rows = (fg ? this.outs.filter((x) => x.g === fg) : this.outs).slice(0, small ? 4 : LIST_MAX);
    const h = this.hk, fs = small ? 10 : 11, lh = fs + 6;
    ctx.font = `600 ${fs}px "PingFang TC", sans-serif`;
    const head = fg ? `脫隊股（${fg.tag}群）` : '脫隊股：今天和同群反方向';
    const lines = rows.map((x) => [`${x.id} ${x.name}`, `群 ${signed(x.clusterMean)}`, `它 ${signed(x.pct)}`, x]);
    const sub = `${h.asOf} · ${this.filtered ? '選定產業的' : ''}流動股 ${this.nLiquid ?? h.corr.n} 檔 · ${this.groups.length} 群`;
    let w = Math.max(ctx.measureText(head).width, ctx.measureText(sub).width * 0.92);
    for (const l of lines) w = Math.max(w, ctx.measureText(`${l[0]}  ${l[1]}  ${l[2]}`).width);
    w += 16;
    const H = 8 + lh * (2 + Math.max(1, lines.length)) + 2, x0 = V.sx + V.sw - w - 8, y0 = V.sy + 8; // 固定在畫面右上角
    ctx.fillStyle = 'rgba(4,6,11,.78)'; ctx.fillRect(x0, y0, w, H);
    ctx.strokeStyle = `rgba(${HOT},.45)`; ctx.lineWidth = 1; ctx.strokeRect(x0 + .5, y0 + .5, w - 1, H - 1);
    let y = y0 + 4 + fs;
    ctx.fillStyle = `rgb(${HOT})`; ctx.fillText(head, x0 + 8, y); y += lh;
    ctx.font = `${fs - 1}px "PingFang TC", sans-serif`; ctx.fillStyle = '#8fa3bd'; ctx.fillText(sub, x0 + 8, y); y += lh;
    ctx.font = `${fs}px "PingFang TC", sans-serif`;
    if (!lines.length) { ctx.fillStyle = '#dbe7f7'; ctx.fillText(fg ? '這一群今天沒有脫隊股' : this.filtered ? '選定產業今天沒有脫隊股' : '今天沒有脫隊股', x0 + 8, y); return; }
    for (const [a, b, c, x] of lines) {
      ctx.fillStyle = '#eaf3ff'; ctx.fillText(a, x0 + 8, y);
      const cw = ctx.measureText(c).width, bw = ctx.measureText(b).width;
      ctx.fillStyle = x.clusterMean >= 0 ? 'rgb(255,77,94)' : 'rgb(32,214,138)'; ctx.fillText(b, x0 + w - 8 - cw - 8 - bw, y);
      ctx.fillStyle = x.pct >= 0 ? 'rgb(255,77,94)' : 'rgb(32,214,138)'; ctx.fillText(c, x0 + w - 8 - cw, y);
      y += lh;
    }
  }

  // 疊加層（我的持股）：持股所屬分群的中心；脫隊的話註明
  overlayHint = '洋紅圈＝持股所屬的分群（走勢相近的一群股票）';
  overlayAnchor(i, V) {
    const nd = this.node?.[i], g = nd && this.byId?.get(nd.cluster);
    if (!g) return null;
    const q = V.P(g.c[0], g.c[1], g.c[2]), ox = this.outSet?.get(this.pts[i].id);
    return { x: q[0], y: q[1], r: g.rad * V.S * q[3], key: g.id,
      note: `${g.tag}群 ${g.size} 檔 · 群今天 ${signed(g.todayMean)}${ox ? ' · 脫隊' : ''}` };
  }
  missReason() { return this.hk?.corr ? '成交太少，不列入分群' : '歷史資料準備中'; }

  describe(p, i) {
    const nd = this.node?.[i];
    // 引擎會接在「收盤 · 成交值 · 」後面，所以第一段放同一行，其餘換行
    if (!nd) return this.hk?.corr ? '成交太少，不列入分群' : '';
    const g = this.byId.get(nd.cluster);
    const top = (nd.top ?? []).slice(0, 3).map(([id, r]) => `${this.names.get(id) ?? id} ${r.toFixed(2)}`).join('、');
    const ox = this.outSet.get(p.id);
    let s = `β ${nd.beta}<br>分群：${g ? `${g.tag}（${g.size} 檔，今天平均 ${signed(g.todayMean)}）` : nd.cluster}`;
    if (top) s += `<br>最相關：${top}`;
    if (ox) s += `<br><span style="color:rgb(${HOT})">脫隊：群 ${signed(ox.clusterMean)}，它 ${signed(ox.pct)}（z ${ox.z.toFixed(1)}）</span>`;
    return s;
  }
}

// 群的名稱：最大產業佔比夠高就只寫它，不然寫前兩大（例如以金融為主的非電子防禦群）
function clusterTag(k) {
  const inds = (k.industries ?? []).filter(([n]) => n && n !== '其他');
  if (!inds.length) return shortInd(k.label || '其他');
  if ((k.labelShare ?? 1) >= 0.45 || inds.length < 2) return shortInd(inds[0][0]);
  return `${shortInd(inds[0][0])}·${shortInd(inds[1][0])}`;
}
