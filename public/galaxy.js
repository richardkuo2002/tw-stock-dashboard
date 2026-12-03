// 市場星系面板：負責畫布、輸入、模式切換與過場、滑鼠提示、點擊個股。
// 每種主視覺放在 viz/ 底下，只負責「每顆粒子在畫面上的位置」和自己的背景／標籤。
import { pctColor, rgba, signed, rng, hash, clamp, lerp, easeInOut, TAU } from './viz/util.js';
import { SphereMode } from './viz/sphere.js';
import { PulseWallMode } from './viz/pulsewall.js';
import { RrgMode } from './viz/rrg.js';
import { ClusterMode } from './viz/cluster.js';
import { ChipsMode } from './viz/chips.js';
import { MineOverlay } from './viz/overlay.js';
import { parseFilter, serializeFilter, validFilter, applyFilter, filterLabel, filterTitle } from './viz/filter.js';

const STRIDE = 5; // 每顆粒子輸出：x, y, depth(0 遠～1 近), scale, alpha
const TRANS_MS = 2000, STAGGER = 0.38;
const AUTO_MS = 18000;
const store = { get: (k) => { try { return localStorage.getItem(k); } catch { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };

export class Galaxy {
  // opts.holdings：這個版本有沒有持股資料（本機 server 版才有；靜態版只能疊加自選股）
  constructor(canvas, tip, onPick, opts = {}) {
    this.cv = canvas; this.tip = tip; this.onPick = onPick;
    this.mine = new MineOverlay(!!opts.holdings);
    this.loadHoldings = opts.holdings ? opts.loadHoldings ?? null : null;
    this.modes = [new SphereMode(), new PulseWallMode(), new RrgMode(), new ClusterMode(), new ChipsMode()];
    const q = new URLSearchParams(location.search);
    const want = q.get('viz') ?? store.get('galaxy.mode');
    this.mi = Math.max(0, this.modes.findIndex((m) => m.id === want));
    this.auto = (q.get('auto') ?? store.get('galaxy.auto') ?? '1') !== '0';
    // 疊加層：網址 &overlay= 優先（不寫回記憶），其次 localStorage，預設關
    this.overlay = this.mine.normalize(q.get('overlay')) ?? this.mine.normalize(store.get('galaxy.overlay')) ?? 'off';
    // 產業篩選：網址 &ind= 優先，其次 localStorage；改了會同時寫回兩邊（重新整理、全螢幕錄影都保留）
    this.filter = parseFilter(q.get('ind') ?? store.get('galaxy.ind'));
    this.raw = null;
    this.autoAt = performance.now();
    this.yaw = 0.4; this.pitch = this.mode.pitch; this.vyaw = 0.0018;
    this.drag = null; this.hover = null; this.mouse = null;
    this.pts = []; this.cur = new Float32Array(0); this.trans = null; this.order = [];
    this.cv.galaxy = this; // 方便在 console 除錯
    this.resize();
    this.bindPointer();
    this.bindUI();
    this.paused = false; this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  get mode() { return this.modes[this.mi]; }

  // ---------- 對外介面 ----------
  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.w = this.cv.clientWidth; this.h = this.cv.clientHeight; this.dpr = dpr;
    this.cv.width = Math.round(this.w * dpr); this.cv.height = Math.round(this.h * dpr);
  }

  // 看不到星系時（切到別的分頁）停止繪圖迴圈，節省效能
  setPaused(on) {
    on = !!on;
    if (on === this.paused) return;
    this.paused = on;
    if (on) { this.mouse = null; this.drag = null; this.tip.style.display = 'none'; return; }
    this.resize();
    this.autoAt = performance.now();
    if (this.trans) this.trans.t0 = performance.now(); // 暫停期間沒播完的過場（例如第一次載入的噴發）重新播放
    if (!this.raf) this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  // 新快照：先記下全市場的資料，再依產業篩選取出要畫的股票
  setData(stocks, industries) {
    this.raw = { stocks, industries };
    this.allIds = new Set(stocks.map((s) => String(s[0])));
    this.holdStale = true; this.needHoldings();
    this.apply();
  }

  // 目前實際生效的篩選（網址打錯的產業名稱會被忽略）
  get activeFilter() { return this.raw ? validFilter(this.filter, this.raw.industries) : this.filter; }

  // 持股＋自選股的代號（「只看持股＋自選」用）
  mineIds() {
    const ids = new Set(this.mine.watch.map((w) => w.id));
    if (this.mine.canHold) for (const h of this.mine.holdings ?? []) ids.add(h.id);
    return ids;
  }

  apply() {
    if (!this.raw) return;
    const f = this.activeFilter;
    const r = applyFilter(this.raw.stocks, this.raw.industries, f, this.mineIds());
    this.fnames = r.names;
    this.build(r.stocks, r.industries, { names: r.names, kind: f.kind });
    this.syncUI(); this.renderIndPanel();
  }

  setFilter(f) {
    this.filter = f;
    const s = serializeFilter(f);
    store.set('galaxy.ind', s);
    try { // 網址同步：其他參數（view、viz、auto…）照舊
      const u = new URL(location.href);
      if (s) u.searchParams.set('ind', s); else u.searchParams.delete('ind');
      history.replaceState(history.state, '', u);
    } catch {}
    this.needHoldings();
    this.apply();
  }

  build(stocks, industries, ctx) {
    // 舊畫面上每顆粒子的位置，用來讓更新資料時也平滑流過去（第一次載入則從中心噴出）
    const prev = new Map(this.pts.map((p, i) => [p.id, i]));
    const oldCur = this.cur;
    const maxV = Math.max(1, ...stocks.map((s) => s[4]));
    const byPct = stocks.map((s, i) => [s[3], i]).sort((a, b) => a[0] - b[0]);
    const rank = new Float32Array(stocks.length);
    for (let j = 0; j < byPct.length;) { // 同分取平均名次
      let k = j; while (k + 1 < byPct.length && byPct[k + 1][0] === byPct[j][0]) k++;
      const q = byPct.length > 1 ? ((j + k) / 2) / (byPct.length - 1) : 0.5;
      for (let m = j; m <= k; m++) rank[byPct[m][1]] = q;
      j = k + 1;
    }
    this.pts = stocks.map(([id, name, ind, pct, value, close], i) => {
      const r = rng(hash(id));
      return { id, name, ind, pct, value, close, rgb: pctColor(pct), size: 0.7 + Math.sqrt(value / maxV) * 9,
        vk: Math.sqrt(value / maxV), q: rank[i], seed: r(), phase: r() * TAU, delay: r() * STAGGER, swirl: r() < 0.5 ? -1 : 1, hot: Math.abs(pct) >= 9.5 };
    });
    this.industries = industries;
    this.mine.setPoints(this.pts, ctx.names || ctx.kind !== 'all' ? this.allIds : null);
    for (const m of this.modes) { m.setData(this.pts, industries, ctx); m.out = new Float32Array(this.pts.length * STRIDE); }
    this.labels = [...this.pts].map((p, i) => [p.value, i]).sort((a, b) => b[0] - a[0]).slice(0, 10).map((x) => x[1]);
    this.order = this.pts.map((_, i) => i);

    const snap = new Float32Array(this.pts.length * STRIDE);
    this.pts.forEach((p, i) => {
      const o = i * STRIDE, j = prev.get(p.id);
      if (j !== undefined && oldCur.length) { for (let k = 0; k < STRIDE; k++) snap[o + k] = oldCur[j * STRIDE + k]; }
      else { snap[o] = this.w / 2; snap[o + 1] = this.h / 2; snap[o + 2] = 0.5; snap[o + 3] = 0.2; snap[o + 4] = 0; }
    });
    this.cur = new Float32Array(this.pts.length * STRIDE);
    this.trans = { from: null, snap, t0: performance.now(), dur: prev.size ? 1600 : 2200 };
  }

  // 疊加層的資料：持股（本機 /api/portfolio 的 holdings，失敗時傳 null 和原因）與自選股（快照的 signals）
  // 「只看持股＋自選」時，名單變了要重新篩選
  setHoldings(list, err) { this.mine.setHoldings(list, err); if (this.filter.kind === 'mine') this.apply(); }
  setWatch(list) { this.mine.setWatch(list); if (this.filter.kind === 'mine') this.apply(); }
  // 疊加層要顯示持股、而且資料過期（新快照）時才去讀
  needHoldings() {
    if (!this.loadHoldings || !this.holdStale || this.holdBusy || !(['hold', 'all'].includes(this.overlay) || this.filter.kind === 'mine')) return;
    this.holdStale = false; this.holdBusy = true;
    Promise.resolve(this.loadHoldings()).catch(() => {}).finally(() => { this.holdBusy = false; });
  }

  setOverlay(s) {
    s = this.mine.normalize(s) ?? 'off';
    this.overlay = s; store.set('galaxy.overlay', s);
    this.needHoldings();
    this.syncUI();
  }

  // ---------- 模式切換 ----------
  setMode(i, manual) {
    i = ((i % this.modes.length) + this.modes.length) % this.modes.length;
    if (manual && this.auto) this.setAuto(false);
    this.autoAt = performance.now();
    if (i === this.mi) return;
    const from = this.mode;
    this.mi = i; store.set('galaxy.mode', this.mode.id);
    if (this.pts.length) {
      // 若上一個過場還沒走完，從目前畫面位置接著流，不會跳
      const snap = this.trans ? this.cur.slice() : null;
      this.trans = { from: snap ? null : from, snap, t0: performance.now(), dur: TRANS_MS, pitch0: this.pitch, yaw0: this.yaw };
    }
    this.syncUI();
  }

  setAuto(on) {
    this.auto = on; this.autoAt = performance.now();
    store.set('galaxy.auto', on ? '1' : '0');
    this.syncUI();
  }

  bindUI() {
    const panel = this.cv.closest('[data-galaxy-ui]') ?? this.cv.closest('.panel'); if (!panel) return;
    const h3 = panel.querySelector('[data-galaxy-bar]') ?? panel.querySelector('h3');
    this.hintEl = panel.querySelector('.hint');
    this.legendEl = panel.querySelector('.g-legend');
    this.legendNote = this.legendEl?.querySelector('.dim');
    // 不能用 .tabs：app.js 會把所有 .tabs 按鈕當成 K 線切換
    const bar = document.createElement('span');
    bar.className = 'vtabs';
    this.btns = this.modes.map((m, i) => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = m.label; b.title = m.title; b.dataset.mode = m.id;
      b.addEventListener('click', () => this.setMode(i, true));
      bar.append(b); return b;
    });
    this.autoBtn = document.createElement('button');
    this.autoBtn.type = 'button'; this.autoBtn.className = 'auto';
    this.autoBtn.title = `每 ${AUTO_MS / 1000} 秒自動換一種主視覺（滑鼠停在星系上時暫停）`;
    this.autoBtn.addEventListener('click', () => this.setAuto(!this.auto));
    bar.append(this.autoBtn);
    this.mineBtn = document.createElement('button');
    this.mineBtn.type = 'button'; this.mineBtn.className = 'mine'; this.mineBtn.title = this.mine.title();
    this.mineBtn.addEventListener('click', () => { const S = this.mine.states; this.setOverlay(S[(S.indexOf(this.overlay) + 1) % S.length]); });
    bar.append(this.mineBtn);
    this.indBtn = document.createElement('button');
    this.indBtn.type = 'button'; this.indBtn.className = 'g-ind-btn';
    this.indBtn.setAttribute('aria-haspopup', 'true');
    this.indBtn.addEventListener('click', () => this.toggleIndPanel());
    h3.append(bar);
    // 產業按鈕放在按鈕列外面（緊接在後），工具列擠的時候模式按鈕列可以左右滑，這顆不會被擠掉
    h3.after(this.indBtn);
    this.bindIndPanel();
    this.mineEl = document.createElement('div');
    this.mineEl.className = 'g-mine';
    this.cv.parentElement.append(this.mineEl);
    window.addEventListener('keydown', (e) => {
      if (this.paused || e.target.closest?.('input,textarea')) return;
      if (e.key === '[' || e.key === ']') this.setMode(this.mi + (e.key === ']' ? 1 : -1), true);
    });
    this.syncUI();
  }

  syncUI() {
    if (!this.btns) return;
    this.btns.forEach((b, i) => b.classList.toggle('on', i === this.mi));
    this.autoBtn.classList.toggle('on', this.auto);
    this.autoBtn.textContent = this.auto ? '輪播 ON' : '輪播 OFF';
    this.mineBtn.classList.toggle('on', this.overlay !== 'off');
    this.mineBtn.textContent = this.mine.label(this.overlay);
    const f = this.activeFilter;
    this.indBtn.classList.toggle('on', f.kind !== 'all');
    this.indBtn.textContent = filterLabel(f, this.mine.canHold) + ' ▾';
    this.indBtn.title = filterTitle(f, this.mine.canHold, this.pts.length);
    if (this.hintEl) this.hintEl.textContent = this.mode.hint;
    if (this.legendNote) this.legendNote.textContent = this.mode.legend;
    this.cv.style.cursor = this.mode.rotate ? '' : 'crosshair';
  }

  // ---------- 產業選擇器 ----------
  bindIndPanel() {
    const el = this.indEl = document.createElement('div');
    el.className = 'g-ind'; el.hidden = true;
    el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', '選擇要看的產業');
    this.cv.parentElement.append(el);
    el.addEventListener('change', (e) => {
      if (!e.target.matches('input[type=checkbox]')) return;
      const boxes = [...el.querySelectorAll('.gi-list input')];
      const names = new Set(boxes.filter((b) => b.checked).map((b) => b.value));
      this.setFilter(names.size === boxes.length ? { kind: 'all', names: new Set() } : { kind: 'ind', names });
    });
    el.addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      const act = b.dataset.act;
      if (act === 'close') return this.toggleIndPanel(false);
      if (act === 'all') return this.setFilter({ kind: 'all', names: new Set() });
      if (act === 'none') return this.setFilter({ kind: 'ind', names: new Set() });
      if (act === 'mine') return this.setFilter(this.filter.kind === 'mine' ? { kind: 'all', names: new Set() } : { kind: 'mine', names: new Set() });
      if (b.dataset.only) return this.setFilter({ kind: 'ind', names: new Set([b.dataset.only]) });
    });
    // 點面板外面或按 Esc 關掉
    document.addEventListener('pointerdown', (e) => { if (!el.hidden && !el.contains(e.target) && !this.indBtn.contains(e.target)) this.toggleIndPanel(false); });
    window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !el.hidden) this.toggleIndPanel(false); });
  }

  toggleIndPanel(open = this.indEl.hidden) {
    this.indEl.hidden = !open;
    this.indBtn.setAttribute('aria-expanded', String(open));
    if (open) { this.indBuilt = null; this.renderIndPanel(); }
  }

  renderIndPanel() {
    const el = this.indEl;
    if (!el || el.hidden) return;
    const raw = this.raw, f = this.activeFilter;
    if (this.indBuilt !== raw) {
      this.indBuilt = raw;
      const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
      const rows = (raw?.industries ?? []).map((i) => `<div class="gi-row"><label><input type="checkbox" value="${esc(i.name)}"><span class="nm">${esc(i.name)}</span><span class="ct">${i.count} 檔</span><span class="pc ${i.pct > 0 ? 'up' : i.pct < 0 ? 'dn' : ''}">${signed(i.pct ?? 0, 2)}</span></label><button type="button" data-only="${esc(i.name)}" title="只看這個產業">只看</button></div>`).join('');
      el.innerHTML = `<div class="gi-head"><b>只看選定的產業</b><span class="gi-n dim"></span><button type="button" data-act="close" title="關閉（Esc）">✕</button></div>
        <div class="gi-acts"><button type="button" data-act="all">全選</button><button type="button" data-act="none">清除</button><button type="button" data-act="mine" class="gi-mine">${this.mine.canHold ? '只看持股＋自選' : '只看自選股'}</button></div>
        <div class="gi-list">${rows || '<div class="dim">資料載入中…</div>'}</div>
        <div class="gi-foot dim">可多選 · 依成交值排序 · 篩選會記在網址（&amp;ind=）與這台瀏覽器，輪播時維持不變</div>`;
    }
    for (const b of el.querySelectorAll('.gi-list input')) b.checked = f.kind === 'all' || (f.kind === 'ind' && f.names.has(b.value));
    el.querySelector('.gi-mine')?.classList.toggle('on', f.kind === 'mine');
    const n = el.querySelector('.gi-n');
    if (n) n.textContent = f.kind === 'all' ? `全部 ${this.pts.length} 檔` : f.kind === 'mine' ? `${this.pts.length} 檔（${this.fnames?.size ?? 0} 個產業）` : `已選 ${f.names.size} 個產業 · ${this.pts.length} 檔`;
  }

  bindPointer() {
    const cv = this.cv;
    cv.addEventListener('pointerdown', (e) => { this.drag = { x: e.clientX, y: e.clientY, yaw: this.yaw, pitch: this.pitch, moved: false }; cv.setPointerCapture(e.pointerId); });
    cv.addEventListener('pointermove', (e) => {
      if (this.drag) {
        const dx = e.clientX - this.drag.x, dy = e.clientY - this.drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) this.drag.moved = true;
        if (this.mode.rotate) {
          this.yaw = this.drag.yaw + dx * 0.008;
          this.pitch = clamp(this.drag.pitch - dy * 0.006, -1.2, 1.2);
          if (this.trans) this.trans.userPitch = true;
        }
      }
      this.mouse = { x: e.offsetX, y: e.offsetY };
    });
    cv.addEventListener('pointerup', () => {
      if (this.drag && !this.drag.moved && this.hover) this.onPick(this.hover.id, this.hover.name);
      this.drag = null;
    });
    cv.addEventListener('pointerleave', () => { this.mouse = null; this.tip.style.display = 'none'; });
  }

  // ---------- 繪製 ----------
  view() {
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw), cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    const S = Math.min(this.w, this.h) * 0.34, cx = this.w / 2, cyy = this.h / 2 + 4;
    const q = [0, 0, 0, 1];
    // 3D → 畫面：回傳共用陣列 [x, y, z(正值＝遠), 透視倍率]，呼叫端要立刻取值
    const P = (x, y, z) => {
      const x1 = x * cy - z * sy, z1 = x * sy + z * cy;
      const y2 = y * cp - z1 * sp, z2 = y * sp + z1 * cp;
      const f = 3.2 / (3.2 + z2);
      q[0] = cx + x1 * S * f; q[1] = cyy - y2 * S * f; q[2] = z2; q[3] = f;
      return q;
    };
    return { w: this.w, h: this.h, cx, cy: cyy, S, yaw: this.yaw, pitch: this.pitch, P, portrait: this.h > this.w * 1.05 };
  }

  // 篩選後一檔都沒有：在中間說明原因
  drawEmpty(ctx) {
    const f = this.activeFilter;
    const msg = f.kind === 'mine'
      ? (this.mine.canHold && this.holdBusy ? '讀取持股中…' : this.mine.canHold ? '持股和自選股都不在今天的快照裡' : '今天沒有自選股')
      : '還沒選產業：在上方「產業」選單勾選要看的產業，或按「全選」';
    ctx.font = '600 13px "PingFang TC", sans-serif'; ctx.textAlign = 'center';
    const w = Math.min(this.w - 16, ctx.measureText(msg).width + 28);
    ctx.fillStyle = 'rgba(4,6,11,.8)'; ctx.fillRect(this.w / 2 - w / 2, this.h / 2 - 16, w, 30);
    ctx.strokeStyle = 'rgba(62,232,255,.45)'; ctx.strokeRect(this.w / 2 - w / 2 + .5, this.h / 2 - 15.5, w - 1, 29);
    ctx.fillStyle = '#cfe9ff'; ctx.fillText(msg, this.w / 2, this.h / 2 + 4, this.w - 28); ctx.textAlign = 'left';
  }

  frame(t) {
    if (this.paused) { this.raf = null; return; }
    this.raf = requestAnimationFrame((tt) => this.frame(tt));
    if (!this.w) return;
    const t0 = performance.now();
    this.draw(t);
    this.ms = (this.ms ?? 0) * 0.95 + (performance.now() - t0) * 0.05; // 每幀繪製耗時（平滑）
  }

  draw(t) {
    const ctx = this.cv.getContext('2d');
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    if (!this.pts.length) {
      this.tip.style.display = 'none'; this.hover = null;
      if (this.raw?.stocks.length) this.drawEmpty(ctx);
      return;
    }
    const sec = t / 1000;

    // 自動輪播（滑鼠在星系上或拖曳中時暫停）
    if (this.auto) {
      if (this.mouse || this.drag) this.autoAt = t;
      const p = clamp((t - this.autoAt) / AUTO_MS, 0, 1);
      this.autoBtn?.style.setProperty('--p', (p * 100).toFixed(1) + '%');
      if (p >= 1) this.setMode(this.mi + 1, false);
    }

    // 過場進度；過場中把俯仰角帶到新模式的預設角度
    const tr = this.trans;
    let T = 1;
    if (tr) {
      T = clamp((t - tr.t0) / tr.dur, 0, 1);
      if (tr.pitch0 !== undefined && !tr.userPitch && !this.drag) this.pitch = lerp(tr.pitch0, this.mode.pitch, easeInOut(clamp(T / 0.8, 0, 1)));
      if (T >= 1) this.trans = null;
    }
    if (!this.drag) this.yaw += this.vyaw;
    const V = this.view();
    const n = this.pts.length;
    const mode = this.mode, from = this.trans?.from;
    const fade = this.trans ? easeInOut(clamp(T * 1.4 - 0.25, 0, 1)) : 1; // 背景淡入淡出

    mode.update(sec, V, mode.out, this.pts);
    if (from) from.update(sec, V, from.out, this.pts);

    // 背景（舊模式淡出、新模式淡入）
    if (from && fade < 1) from.back(ctx, V, 1 - fade, sec, this.pts);
    mode.back(ctx, V, this.trans ? fade : 1, sec, this.pts);

    // 粒子目前位置：過場中沿弧線從舊位置流到新位置，每顆延遲不同
    const cur = this.cur, A = mode.out, B = from ? from.out : this.trans?.snap;
    for (let i = 0; i < n; i++) {
      const o = i * STRIDE;
      if (!this.trans) { for (let k = 0; k < STRIDE; k++) cur[o + k] = A[o + k]; continue; }
      const p = this.pts[i];
      const e = easeInOut(clamp((T - p.delay) / (1 - STAGGER), 0, 1));
      const x0 = B[o], y0 = B[o + 1], x1 = A[o], y1 = A[o + 1];
      const arc = Math.sin(Math.PI * e) * 0.28 * p.swirl;
      cur[o] = lerp(x0, x1, e) - (y1 - y0) * arc;
      cur[o + 1] = lerp(y0, y1, e) + (x1 - x0) * arc;
      for (let k = 2; k < STRIDE; k++) cur[o + k] = lerp(B[o + k], A[o + k], e);
      cur[o + 3] *= 1 + Math.sin(Math.PI * e) * 0.35; // 飛行途中稍微放大，像流星
    }
    const order = this.order;
    order.sort((a, b) => cur[a * STRIDE + 2] - cur[b * STRIDE + 2]); // 由遠到近

    // 粒子
    let near = null, nd = 14 * 14;
    const m = this.mouse;
    for (const i of order) {
      const o = i * STRIDE, p = this.pts[i];
      const x = cur[o], y = cur[o + 1], d = cur[o + 2], a = cur[o + 4];
      if (a <= 0.01) continue;
      const r = Math.max(0.6, p.size * cur[o + 3] * 0.55);
      ctx.fillStyle = rgba(p.rgb, ((0.35 + d * 0.65) * a).toFixed(3));
      ctx.beginPath(); ctx.arc(x, y, r, 0, TAU); ctx.fill();
      if (p.hot && a > 0.3) {
        ctx.strokeStyle = rgba(p.rgb, (0.5 * a * (0.5 + 0.5 * Math.sin(t / 250 + p.phase))).toFixed(3));
        ctx.beginPath(); ctx.arc(x, y, r + 3, 0, TAU); ctx.stroke();
      }
      if (m && d > 0.3 && a > 0.2) { const dx = x - m.x, dy = y - m.y, dd = dx * dx + dy * dy; if (dd <= nd) { nd = dd; near = i; } }
    }
    if (mode.overlay) mode.overlay(ctx, V, this.trans ? fade : 1, sec, this.pts);

    // 大型股標籤（過場中先藏起來）
    const placed = [];
    const free = (x, y, w, h = 14) => { if (x < 2 || x + w > V.w - 2 || y < 9 || y > V.h - 9 || placed.some((b) => x < b[0] + b[2] && x + w > b[0] && Math.abs(y - b[1]) < Math.max(h, b[3]))) return false; placed.push([x, y, w, h]); return true; };
    if (!this.trans) {
      ctx.font = '10px "PingFang TC", sans-serif'; ctx.textAlign = 'left'; ctx.lineWidth = 1;
      for (const i of this.labels.slice(0, mode.stockLabels ?? 10)) {
        const o = i * STRIDE, p = this.pts[i];
        if (cur[o + 2] < 0.55 || cur[o + 4] < 0.5) continue;
        const x = cur[o], y = cur[o + 1];
        const pct = signed(p.pct, 2);
        if (!free(x + 18, y - 12, ctx.measureText(p.name + pct).width + 8)) continue;
        ctx.strokeStyle = 'rgba(201,214,232,.35)'; ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + 12, y - 12); ctx.lineTo(x + 18, y - 12); ctx.stroke();
        ctx.fillStyle = '#eaf3ff'; ctx.fillText(p.name, x + 20, y - 9);
        ctx.fillStyle = `rgb(${p.rgb})`; ctx.fillText(pct, x + 20 + ctx.measureText(p.name).width + 4, y - 9);
      }
    }
    // 各模式自己的產業標籤／刻度
    if (from && fade < 1) from.front(ctx, V, 1 - fade, sec, free);
    mode.front(ctx, V, this.trans ? fade : 1, sec, free);

    // 我的持股／自選股疊加層（在所有模式之上）
    const mres = this.mine.draw(ctx, V, this.overlay, cur, this.pts, mode, this.trans ? Math.max(0.35, fade) : 1, !!this.trans, sec, free);
    if (this.mineEl) {
      const html = this.mine.legendHtml(this.overlay, mres, mode);
      if (html !== this.mineHtml) { this.mineHtml = html; this.mineEl.innerHTML = html; this.mineEl.style.display = html ? '' : 'none'; }
    }

    // 模式自己的提示（例如產業圓圈）：mode.pickExtra(滑鼠或 null, V) 回傳 { x, y, r, html }，有的話優先於個股提示
    const ex = mode.pickExtra ? mode.pickExtra(m && !this.drag && !this.trans ? m : null, V) : null;
    if (ex) {
      near = null;
      const tip = this.tip; tip.style.display = 'block';
      tip.style.left = Math.max(4, Math.min(ex.x + (ex.r ?? 0) + 12, this.w - 260)) + 'px';
      tip.style.top = (ex.y > this.h - 90 ? ex.y - 74 : ex.y + (ex.r ?? 0) + 10) + 'px';
      tip.innerHTML = ex.html;
    }

    // 滑鼠提示
    this.hover = near !== null ? this.pts[near] : null;
    if (near !== null && !this.drag) {
      const p = this.pts[near], x = cur[near * STRIDE], y = cur[near * STRIDE + 1];
      ctx.strokeStyle = '#3ee8ff'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.arc(x, y, 8, 0, TAU); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x - 14, y); ctx.lineTo(x - 9, y); ctx.moveTo(x + 9, y); ctx.lineTo(x + 14, y); ctx.stroke();
      const tip = this.tip; tip.style.display = 'block';
      const extra = mode.describe ? mode.describe(p, near) : '';
      tip.innerHTML = `<b>${p.id} ${p.name}</b>　<span style="color:rgb(${p.rgb})">${signed(p.pct, 2)}</span><br><span class="dim">${p.ind} · 收 ${p.close} · ${(p.value / 1e8).toFixed(1)} 億${extra ? ' · ' + extra : ''}</span>${this.mine.tipLine(this.overlay, p)}`;
      // 依提示框實際大小擺放（模式的 describe 可能多加幾行）
      const tw = Math.max(200, tip.offsetWidth + 4), th = Math.max(50, tip.offsetHeight + 4);
      tip.style.left = Math.max(4, Math.min(x + 16, this.w - tw)) + 'px';
      tip.style.top = (y > this.h - th - 20 ? y - th : y + 20) + 'px';
    } else if (near === null && !ex) this.tip.style.display = 'none';
  }
}
