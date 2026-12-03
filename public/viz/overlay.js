// 「我的」疊加層：在任何一種主視覺上標出自己的持股（實線外圈）和自選股（虛線外圈）。
// 不是一種模式，是引擎在各模式畫完之後再畫的一層：
//   - 引擎給每顆粒子目前在畫面上的位置（cur 陣列，STRIDE＝5：x, y, depth, scale, alpha）。
//   - 模式可選擇提供 overlayAnchor(i, V) → { x?, y?, r?, key?, text?, note? }：
//       x/y/r/key：持股所屬的「群」在畫面上的位置（例如輪動圖的產業圈、分群的群中心），畫虛線連過去並加金圈；
//       note：接在持股標籤第二行的說明（例如「半導體 · 領先象限」）。
//     沒有這個方法的模式只標粒子。
// 持股資料只放在記憶體，不寫進 localStorage、不送到任何地方。
import { clamp, signed, TAU } from './util.js';

const STRIDE = 5;
const UP = '255,77,94', DOWN = '32,214,138', FLAT = '170,184,204', WATCH = '159,216,255';
const ALERT = '255,184,76'; // 輪動警示（產業轉弱、脫隊、個股轉弱）：和輪動圖「轉弱」象限同色
const ANC = '255,95,210'; // 持股所屬的群：洋紅（金色在籌碼模式是「法人連買」，避免撞色）
const SEEN = 0.4; // 粒子透明度低於這個值，代表模式把它收在邊緣或淡化（沒有真的畫在圖上）

const money = (v) => Math.round(v).toLocaleString('zh-TW');
const num = (v, d = 2) => (v == null ? '-' : Number(v).toLocaleString('zh-TW', { maximumFractionDigits: d }));
const pnlRgb = (h) => (h.ret == null ? FLAT : h.ret > 0 ? UP : h.ret < 0 ? DOWN : FLAT);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export class MineOverlay {
  // canHold：本機版才有持股；靜態版（GitHub Pages）只有自選股
  constructor(canHold) {
    this.canHold = canHold;
    this.states = canHold ? ['off', 'hold', 'all'] : ['off', 'watch'];
    this.holdings = null; this.holdErr = null; this.watch = [];
    this.idx = new Map();
  }

  // 網址參數或 localStorage 的值 → 這個版本能用的狀態
  normalize(v) {
    if (!v) return null;
    if (!this.canHold) return v === 'off' ? 'off' : ['watch', 'hold', 'all', 'on'].includes(v) ? 'watch' : null;
    if (v === 'watch' || v === 'on') return 'all';
    return this.states.includes(v) ? v : null;
  }

  label(s) {
    if (!this.canHold) return s === 'off' ? '自選 OFF' : '自選 ON';
    return s === 'off' ? '持股 OFF' : s === 'hold' ? '持股' : '持股+自選';
  }

  title() {
    return this.canHold ? '在星系上標出我的持股（實線圈）與自選股（虛線圈）：關 → 持股 → 持股＋自選' : '在星系上標出自選股（虛線圈）；靜態版沒有持股資料';
  }

  // allIds：有產業篩選時傳全市場的代號，用來分辨「被篩掉」和「不在快照」
  setPoints(pts, allIds) { this.idx = new Map(pts.map((p, i) => [p.id, i])); this.allIds = allIds ?? null; }

  // 只取需要的欄位；其他欄位（例如券商同步資訊）一律不碰
  setHoldings(list, err) {
    if (!this.canHold) return;
    this.holdErr = err ?? null;
    this.holdings = Array.isArray(list) ? list.filter((h) => h && h.id).map((h) => ({
      id: String(h.id), name: h.name ?? h.id, shares: h.shares, avgCost: h.avgCost, close: h.close,
      pnl: h.pnl, ret: h.ret, weight: h.weight ?? 0, etf: !!h.etf,
    })) : null;
    this.hmap = new Map((this.holdings ?? []).map((h) => [h.id, h]));
  }

  setWatch(list) { this.watch = (list ?? []).map((s) => ({ id: String(s.id), name: s.name ?? s.id })); }
  // 輪動警示查詢：id → { level: 'warn'|'good', items: [{ text }] } 或 null
  setAlerts(fn) { this.alertOf = typeof fn === 'function' ? fn : null; }
  warnOf(id) { const a = this.alertOf?.(id); return a?.level === 'warn' ? a : null; }

  holdingOf(state, id) { return state === 'hold' || state === 'all' ? this.hmap?.get(id) ?? null : null; }
  watchOf(state, id) { return state === 'all' || state === 'watch' ? this.watch.find((w) => w.id === id) ?? null : null; }

  // 滑鼠提示多加的一行
  tipLine(state, p) {
    const base = this.tipBase(state, p);
    if (!base) return '';
    const a = this.alertOf?.(p.id);
    return a ? base + a.items.map((x) => `<br><span style="color:${x.level === 'warn' ? `rgb(${ALERT})` : '#8fc4ff'}">${x.level === 'warn' ? '⚠' : '↗'} ${esc(x.text)}</span>`).join('') : base;
  }

  tipBase(state, p) {
    const h = this.holdingOf(state, p.id);
    if (h) {
      const c = pnlRgb(h);
      const pnl = h.pnl == null ? '尚無報價' : `<span style="color:rgb(${c})">${h.pnl > 0 ? '+' : ''}${money(h.pnl)}（${signed((h.ret ?? 0) * 100, 1)}）</span>`;
      return `<br><span class="mine-tip">★ 我的持股</span>　${num(h.shares, 0)} 股 · 均價 ${num(h.avgCost)} · 損益 ${pnl} · 比重 ${(h.weight * 100).toFixed(1)}%`;
    }
    return this.watchOf(state, p.id) ? `<br><span class="mine-tip w">☆ 自選股</span>` : '';
  }

  // 畫在各模式的 front 之後。a＝過場淡入程度，moving＝過場中（標籤先藏起來）
  draw(ctx, V, state, cur, pts, mode, a, moving, sec, free) {
    const res = { hold: [], watch: [], miss: [] };
    if (state === 'off' || !pts.length) return res;
    const showHold = state === 'hold' || state === 'all', showWatch = state === 'all' || state === 'watch';
    const visible = (i) => {
      const o = i * STRIDE;
      return cur[o + 4] >= SEEN && cur[o] >= -4 && cur[o] <= V.w + 4 && cur[o + 1] >= -4 && cur[o + 1] <= V.h + 4;
    };
    const radius = (i) => Math.max(0.6, pts[i].size * cur[i * STRIDE + 3] * 0.55 * (V.dot ?? 1));
    // 放大時畫布比畫面大：標籤要擠在「看得到的那塊」裡（sx/sy/sw/sh，沒有就是整個畫布）
    const vx = V.sx ?? 0, vy = V.sy ?? 0, vw = V.sw ?? V.w, vh = V.sh ?? V.h;

    // 先決定哪些在畫面上
    const holds = showHold ? this.holdings ?? [] : [];
    for (const h of holds) {
      const i = this.idx.get(h.id);
      if (i === undefined) res.miss.push({ h, why: this.allIds?.has(h.id) ? '不在選定產業' : h.etf ? 'ETF 不在全市場快照' : '不在快照' });
      else if (!visible(i)) res.miss.push({ h, why: mode.missReason?.(i) ?? '這個模式沒畫出' });
      else res.hold.push({ h, i });
    }
    if (showWatch) for (const w of this.watch) {
      if (this.hmap?.has(w.id) && showHold) continue; // 持股已經標了
      const i = this.idx.get(w.id);
      if (i !== undefined && visible(i)) res.watch.push({ w, i });
    }

    ctx.save(); ctx.globalAlpha = a;
    // 自選股：較淡的虛線外圈＋代號
    ctx.setLineDash([3, 3]); ctx.lineWidth = 1.2;
    for (const { i } of res.watch) {
      const o = i * STRIDE;
      ctx.strokeStyle = `rgba(${WATCH},.75)`;
      ctx.beginPath(); ctx.arc(cur[o], cur[o + 1], radius(i) + 5, 0, TAU); ctx.stroke();
    }
    ctx.setLineDash([]);

    // 持股所屬的「群」：連線＋標記（同一個群只標一次）
    const anchors = new Map();
    if (mode.overlayAnchor && !moving) for (const it of res.hold) {
      const an = mode.overlayAnchor(it.i, V); if (!an) continue;
      it.an = an;
      if (an.x == null) continue;
      const o = it.i * STRIDE, c = pnlRgb(it.h);
      ctx.strokeStyle = `rgba(${ANC},.6)`; ctx.lineWidth = 1.2; ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.moveTo(cur[o], cur[o + 1]); ctx.lineTo(an.x, an.y); ctx.stroke(); ctx.setLineDash([]);
      const k = an.key ?? `${Math.round(an.x)},${Math.round(an.y)}`;
      if (!anchors.has(k)) anchors.set(k, an);
    }
    for (const g of anchors.values()) {
      const r = Math.min(g.r ?? 6, 16) + 4; // 群很大時（例如分群的範圍）只在中心畫小金圈，不蓋住整片
      ctx.strokeStyle = `rgba(${ANC},.95)`; ctx.lineWidth = 1.8;
      ctx.beginPath(); ctx.arc(g.x, g.y, r, 0, TAU); ctx.stroke();
    }

    // 持股：醒目外圈，大小依比重，顏色依未實現損益（紅賺綠賠）
    for (const { h, i } of res.hold) {
      const o = i * STRIDE, x = cur[o], y = cur[o + 1], c = pnlRgb(h);
      const r = radius(i) + 5 + Math.sqrt(Math.max(0, h.weight)) * 16;
      const pulse = 0.5 + 0.5 * Math.sin(sec * 2.4 + i);
      ctx.strokeStyle = `rgba(${c},${(0.25 * pulse).toFixed(3)})`; ctx.lineWidth = 5;
      ctx.beginPath(); ctx.arc(x, y, r + 1.5, 0, TAU); ctx.stroke();
      ctx.strokeStyle = `rgba(${c},.95)`; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(x + r * 0.71, y - r * 0.71, 2.2, 0, TAU); ctx.fill();
    }

    // 輪動警示：持股或自選股碰到產業轉弱、脫隊、個股轉弱時，最外面再加一圈橘色閃爍虛線
    res.warn = 0;
    ctx.setLineDash([5, 3]);
    for (const { id, i, hold } of [...res.hold.map((x) => ({ id: x.h.id, i: x.i, hold: x.h })), ...res.watch.map((x) => ({ id: x.w.id, i: x.i }))]) {
      if (!this.warnOf(id)) continue;
      res.warn++;
      const o = i * STRIDE, blink = 0.55 + 0.45 * Math.sin(sec * 4 + i);
      const r = radius(i) + 5 + (hold ? Math.sqrt(Math.max(0, hold.weight)) * 16 : 0) + 6;
      ctx.strokeStyle = `rgba(${ALERT},${blink.toFixed(3)})`; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(cur[o], cur[o + 1], r, 0, TAU); ctx.stroke();
    }
    ctx.setLineDash([]);

    // 標籤（過場中先藏起來）：代號名稱＋損益 %，模式有說明時多一行
    if (!moving) {
      const small = vw < 560;
      ctx.font = `600 ${small ? 10 : 11}px "PingFang TC", sans-serif`; ctx.textAlign = 'left';
      // force：放不下時還是畫（只給比重最大的那檔；窄畫面其他放不下就略過，避免疊成一團）
      const tag = (x, y, r, l1, l2, col, l1b, stroke, force) => {
        const w = Math.max(ctx.measureText(l1 + (l1b ?? '')).width + (l1b ? 4 : 0), l2 ? ctx.measureText(l2).width : 0) + 10;
        const bh = l2 ? 30 : 16;
        let pos = null;
        for (const [dx, dy] of [[r + 6, -bh - 2], [r + 6, 2], [-r - 6 - w, -bh - 2], [-r - 6 - w, 2], [-w / 2, -r - bh - 6], [-w / 2, r + 6]]) {
          const tx = clamp(x + dx, vx + 4, vx + vw - w - 4), ty = clamp(y + dy, vy + 4, vy + vh - bh - 4);
          pos ??= [tx, ty];
          if (free(tx, ty + bh / 2, w, bh)) { pos = [tx, ty, 1]; break; }
        }
        if (!pos[2] && !force) return;
        const [tx, ty] = pos;
        ctx.fillStyle = 'rgba(4,6,11,.84)'; ctx.fillRect(tx, ty, w, bh);
        ctx.strokeStyle = stroke; ctx.lineWidth = 1; ctx.strokeRect(tx + .5, ty + .5, w - 1, bh - 1);
        ctx.fillStyle = '#f2f7ff'; ctx.fillText(l1, tx + 5, ty + 12);
        if (l1b) { ctx.fillStyle = `rgb(${col})`; ctx.fillText(l1b, tx + 9 + ctx.measureText(l1).width, ty + 12); }
        if (l2) { ctx.fillStyle = '#c7d4e6'; ctx.font = `${small ? 9.5 : 10}px "PingFang TC", sans-serif`; ctx.fillText(l2, tx + 5, ty + 25); ctx.font = `600 ${small ? 10 : 11}px "PingFang TC", sans-serif`; }
      };
      // 比重大的先放，放不下時至少位置合理
      let rank = 0;
      for (const it of [...res.hold].sort((p, q) => q.h.weight - p.h.weight)) {
        const { h, i } = it, o = i * STRIDE, c = pnlRgb(h);
        const r = radius(i) + 5 + Math.sqrt(Math.max(0, h.weight)) * 16;
        const ret = h.ret == null ? '' : '損益 ' + signed(h.ret * 100, 1);
        tag(cur[o], cur[o + 1], r, `★ ${h.id} ${h.name}`, small ? '' : it.an?.note ?? '', c, ret, `rgba(${c},.8)`, !small || rank++ === 0);
      }
      ctx.font = `${small ? 9.5 : 10}px "PingFang TC", sans-serif`;
      for (const { w, i } of res.watch) {
        const o = i * STRIDE, x = cur[o], y = cur[o + 1], r = radius(i) + 5;
        const t = w.id, tw = ctx.measureText(t).width + 6;
        if (!free(x + r + 2, y, tw, 12)) continue;
        ctx.fillStyle = 'rgba(4,6,11,.6)'; ctx.fillRect(x + r + 1, y - 6, tw, 12);
        ctx.fillStyle = `rgb(${WATCH})`; ctx.fillText(t, x + r + 4, y + 4);
      }
    }
    ctx.restore();
    return res;
  }

  // 角落圖例（HTML）：說明符號，並列出沒畫在畫面上的持股
  legendHtml(state, res, mode) {
    if (state === 'off') return '';
    const showHold = state === 'hold' || state === 'all', showWatch = state === 'all' || state === 'watch';
    const rows = [];
    if (showHold) {
      if (!this.holdings) {
        rows.push(`<div class="mh">我的持股</div><div class="dim">${this.holdErr ? esc(this.holdErr) : '讀取中…'}</div>`);
      } else if (!this.holdings.length) {
        rows.push('<div class="mh">我的持股</div><div class="dim">持股檔是空的</div>');
      } else {
        rows.push(`<div class="mh">我的持股 ${this.holdings.length} 檔中有 ${res.hold.length} 檔在畫面上</div>`);
        rows.push('<div class="ml"><i class="ring up"></i><i class="ring dn"></i>實線圈＝持股（紅賺綠賠）· 越大＝比重越高</div>');
        if (mode.overlayAnchor) rows.push(`<div class="ml"><i class="ring anc"></i>${esc(mode.overlayHint ?? '洋紅圈＝持股所屬的群')}</div>`);
        if (res.miss.length) {
          const list = res.miss.map(({ h, why }) => `${esc(h.id)}<span class="nm"> ${esc(h.name)}<span class="dim">（${esc(why)}）</span></span>`).join('、');
          rows.push(`<div class="mm">沒畫到：${list}</div>`);
        }
      }
    }
    if (showWatch) {
      const n = this.watch.filter((w) => !(showHold && this.hmap?.has(w.id))).length;
      rows.push(`<div class="ml"><i class="ring w"></i>虛線圈＝自選股${n ? `（畫面上 ${res.watch.length}／${n} 檔）` : ''}</div>`);
    }
    if (res.warn) rows.push(`<div class="ml"><i class="ring alert"></i>橘色閃圈＝輪動警示 ${res.warn} 檔（產業轉弱、脫隊或個股轉弱，滑鼠移上去看說明）</div>`);
    return rows.join('');
  }
}
