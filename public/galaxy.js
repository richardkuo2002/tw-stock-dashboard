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
import { Z0, ZMIN, ZMAX, clampView, zoomAt, panBy, pinchView, wheelFactor, labelLimit, dotScale, cameraDepth, toDepth, fromDepth, faceAngles, parseFocus } from './viz/zoom.js';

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
    // 縮放與平移（見 viz/zoom.js）：z＝目前狀態；zAnim＝按鈕／重設的動畫目標；ptrs＝按在畫布上的手指（雙指縮放用）
    this.z = { ...Z0 }; this.zAnim = null; this.ptrs = new Map(); this.pinch = null;
    // 下鑽（點產業／群組放大，只看那一組）：focus＝{ mode, key, label, kind: 'camera'|'morph', kF, z1, ready }
    // 網址 &focus= 要等資料到了才能進去，先記在 pendingFocus
    this.focus = null; this.fdv = 0; this.fdAnim = null; this.camAnim = null; this.fmask = null;
    this.pendingFocus = parseFocus(q.get('focus')); this.pendingSince = performance.now();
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
    const w0 = this.w, h0 = this.h;
    this.w = this.cv.clientWidth; this.h = this.cv.clientHeight; this.dpr = dpr;
    // 畫面大小變了（例如進出全螢幕）：維持倍率，看的位置照比例換算
    if (w0 && h0 && this.w && this.h && this.z) this.z = clampView({ k: this.z.k, ox: this.z.ox * this.w / w0, oy: this.z.oy * this.h / h0 }, this.w, this.h, this.zmax);
    this.placeZoom?.();
    this.cv.width = Math.round(this.w * dpr); this.cv.height = Math.round(this.h * dpr);
  }

  // 看不到星系時（切到別的分頁）停止繪圖迴圈，節省效能
  setPaused(on) {
    on = !!on;
    if (on === this.paused) return;
    this.paused = on;
    if (on) { this.mouse = null; this.drag = null; this.pinch = null; this.ptrs.clear(); this.tip.style.display = 'none'; return; }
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
    if (this.focus) { // 篩選或資料變了：下鑽的那一組還在就重算成員，不在了就離開
      if (this.mode.focusTarget?.(this.focus.key)) this.fmask = this.focusMask(this.focus.key); else this.clearFocus();
    }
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
    this.byValue = this.pts.map((p, i) => [p.value, i]).sort((a, b) => b[0] - a[0]).map((x) => x[1]); // 成交值大到小
    this.labels = this.byValue.slice(0, 10);
    this.order = this.pts.map((_, i) => i);

    const snap = new Float32Array(this.pts.length * STRIDE);
    this.pts.forEach((p, i) => {
      const o = i * STRIDE, j = prev.get(p.id);
      if (j !== undefined && oldCur.length) { for (let k = 0; k < STRIDE; k++) snap[o + k] = oldCur[j * STRIDE + k]; }
      else { snap[o] = this.z.ox + this.w / 2; snap[o + 1] = this.z.oy + this.h / 2; snap[o + 2] = 0.5; snap[o + 3] = 0.2; snap[o + 4] = 0; }
    });
    this.cur = new Float32Array(this.pts.length * STRIDE);
    this.trans = { from: null, snap, t0: performance.now(), dur: prev.size ? 1600 : 2200 };
  }

  // 疊加層的資料：持股（本機 /api/portfolio 的 holdings，失敗時傳 null 和原因）與自選股（快照的 signals）
  // 「只看持股＋自選」時，名單變了要重新篩選
  setHoldings(list, err) { this.mine.setHoldings(list, err); if (this.filter.kind === 'mine') this.apply(); }
  setWatch(list) { this.mine.setWatch(list); if (this.filter.kind === 'mine') this.apply(); }
  // 輪動警示：id → { level, items }（public/viz/rotation-alerts.js），疊加層打開時在警示的那檔加橘色閃爍外框
  setAlerts(fn) { this.mine.setAlerts(fn); }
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
    if (this.focus) this.clearFocus(); // 下鑽是各模式自己的分組，換模式就離開
    this.pendingFocus = null;
    this.mi = i; store.set('galaxy.mode', this.mode.id);
    this.resetZoom(); // 換模式（含輪播）時回到 1 倍：各模式的版面不同，放大的位置沒有意義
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
    // 輪動模式才有的「回測」：打開側邊面板（public/viz/rrg-backtest.js，第一次按才載入）
    this.btBtn = document.createElement('button');
    this.btBtn.type = 'button'; this.btBtn.className = 'g-bt-btn'; this.btBtn.textContent = '回測';
    this.btBtn.title = '輪動回測：照輪動圖的訊號買賣產業，過去 5 年的歷史結果（不是投資建議）';
    this.btBtn.setAttribute('aria-haspopup', 'dialog');
    this.btBtn.addEventListener('click', () => this.toggleBacktest());
    h3.append(bar);
    // 產業按鈕放在按鈕列外面（緊接在後），工具列擠的時候模式按鈕列可以左右滑，這顆不會被擠掉
    h3.after(this.indBtn);
    this.indBtn.after(this.btBtn);
    this.bindIndPanel();
    this.mineEl = document.createElement('div');
    this.mineEl.className = 'g-mine';
    this.cv.parentElement.append(this.mineEl);
    this.bindZoomUI();
    window.addEventListener('keydown', (e) => {
      if (this.paused || e.target.closest?.('input,textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === '[' || e.key === ']') this.setMode(this.mi + (e.key === ']' ? 1 : -1), true);
      else if (e.key === '+' || e.key === '=') this.zoomBy(1.5);
      else if (e.key === '-' || e.key === '_') this.zoomBy(1 / 1.5);
      else if (e.key === '0') this.resetZoom();
    });
    // Esc：下鑽中先回到全景（攔在 app.js 的 Esc＝離開全螢幕之前；產業選單開著時讓選單先關）
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || this.paused || !this.focus || (this.indEl && !this.indEl.hidden) || this.bt?.open) return;
      e.stopPropagation(); this.exitFocus();
    }, true);
    this.bindCrumb();
    this.syncUI();
  }

  async toggleBacktest() {
    if (!this.bt) {
      const { BacktestPanel } = await import('./viz/rrg-backtest.js');
      this.bt ??= new BacktestPanel(this.cv.parentElement, {
        nameOf: (id) => this.pts.find((p) => p.id === id)?.name ?? '',
        onClose: () => this.syncUI(),
      });
    }
    if (!this.bt.open && this.auto) this.setAuto(false); // 看回測時不要被輪播換走
    this.bt.toggle();
    this.syncUI();
  }

  syncUI() {
    if (!this.btns) return;
    const rrg = this.mode.id === 'rrg';
    if (!rrg && this.bt?.open) this.bt.close();
    this.btBtn.hidden = !rrg;
    this.btBtn.classList.toggle('on', !!this.bt?.open);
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
    this.syncZoomUI();
  }

  // ---------- 縮放 ----------
  // 右下角：「－」「倍率（按了重設）」「＋」，左邊一行操作提示
  bindZoomUI() {
    const el = this.zoomEl = document.createElement('div');
    el.className = 'g-zoom';
    el.innerHTML = '<span class="gz-hint"></span><button type="button" data-z="out" title="縮小（-）" aria-label="縮小">－</button>'
      + '<button type="button" data-z="reset" class="gz-k" title="重設縮放（0 或雙擊空白處）" aria-label="重設縮放">1.0×</button>'
      + '<button type="button" data-z="in" title="放大（+）" aria-label="放大">＋</button>';
    el.addEventListener('click', (e) => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.z === 'in') this.zoomBy(1.5); else if (b.dataset.z === 'out') this.zoomBy(1 / 1.5); else this.resetZoom();
    });
    el.addEventListener('dblclick', (e) => e.stopPropagation());
    this.zoomK = el.querySelector('.gz-k'); this.zoomHint = el.querySelector('.gz-hint');
    this.zoomIn = el.querySelector('[data-z=in]'); this.zoomOut = el.querySelector('[data-z=out]');
    this.cv.parentElement.append(el);
  }

  // 倍率顯示、按鈕能不能按、提示文字、游標（每幀呼叫，沒變就不動 DOM）
  syncZoomUI() {
    const F = this.focus, k = this.z.k, zoomed = k > 1.001, rot = this.mode.rotate;
    // 顯示的倍率以「這一層」為準：下鑽完成時是 1.0×，往外縮回全景的途中小於 1
    const shown = !F ? k : F.kind === 'camera' ? k / F.kF : Math.exp(toDepth(this.fdv, k));
    const touch = window.matchMedia?.('(pointer: coarse)').matches;
    const key = `${shown.toFixed(1)}|${zoomed}|${rot}|${touch}|${F?.key}|${this.mode.id}`;
    if (key === this.zoomKey || !this.zoomEl) return;
    this.zoomKey = key;
    this.zoomK.textContent = shown.toFixed(1) + '×';
    this.zoomK.classList.toggle('on', zoomed || !!F);
    this.zoomOut.disabled = !F && k <= ZMIN + 1e-3; this.zoomIn.disabled = k >= this.zmax - 1e-3;
    const pan = rot ? (touch ? '單指旋轉 · 雙指平移' : 'Shift／右鍵拖曳平移') : (zoomed ? '拖曳平移' : '放大後可拖曳平移');
    const noun = this.mode.groupNoun;
    this.zoomHint.textContent = F ? `${touch ? '雙指' : '滾輪'}縮回全景 · ${pan} · Esc／雙擊空白處返回`
      : `${noun ? `點${noun}放大 · ` : ''}${touch ? '雙指縮放' : '滾輪／雙指縮放'} · ${pan} · 雙擊空白處重設`;
    this.baseCursor = rot ? '' : zoomed ? 'grab' : 'crosshair';
    this.cv.style.cursor = this.baseCursor;
    // 放大時整塊畫布都拿來拖曳，手機上不讓頁面跟著捲動；沒放大時保留上下捲動頁面
    this.cv.style.touchAction = zoomed ? 'none' : 'pan-y';
  }

  // 縮放按鈕放在右下角：寬畫面時疊加層的圖例也在右下角，疊在圖例上面；窄畫面放在左下色條那一行的上面
  placeZoom() {
    if (!this.zoomEl) return;
    this.narrow = !!window.matchMedia?.('(max-width: 640px)').matches;
    this.zoomEl.style.bottom = (this.narrow ? 28 : this.mineHtml ? this.mineEl.offsetHeight + 14 : 8) + 'px';
  }

  // 按鈕、鍵盤：以畫面中央為中心，平滑縮放
  zoomBy(f) {
    if (this.focus?.kind === 'morph') return this.depthBy(Math.log(f), this.w / 2, this.h / 2);
    if (this.focus) this.focus.ready = true;
    const k = (this.zAnim?.k ?? this.z.k) * f; this.zAnim = { k: Math.min(this.zmax, Math.max(ZMIN, k)), sx: this.w / 2, sy: this.h / 2 };
  }
  // 重設：下鑽中回到「這一層的 1 倍」，否則回到全景
  resetZoom() {
    const F = this.focus;
    if (F?.kind === 'camera') { this.zAnim = { to: F.z1 }; return; }
    if (F?.kind === 'morph') { this.fdAnim = { to: 1 }; }
    if (this.z.k > 1.0001 || this.z.ox || this.z.oy || this.zAnim) this.zAnim = { k: 1, sx: this.w / 2, sy: this.h / 2 };
  }
  // 依經過時間（不是幀數）趨近目標，電腦慢、幀數低時一樣約 0.4 秒到位
  stepZoom(t) {
    const a = this.zAnim; if (!a) return;
    const dt = Math.min(200, Math.max(0, t - (a.t ?? t - 16))); a.t = t;
    const step = 1 - Math.exp(-dt / (a.to ? 140 : 80));
    if (a.to) { // 直接移到指定的倍率與位置（下鑽、回到這一層的 1 倍）
      const T = a.to, lk = Math.log(this.z.k), lt = Math.log(T.k);
      const z = { k: Math.exp(lk + (lt - lk) * step), ox: lerp(this.z.ox, T.ox, step), oy: lerp(this.z.oy, T.oy, step) };
      const done = Math.abs(lt - Math.log(z.k)) < 0.004 && Math.abs(z.ox - T.ox) < 0.5 && Math.abs(z.oy - T.oy) < 0.5;
      this.z = done ? { ...T } : z;
      if (done) this.zAnim = null;
      return;
    }
    const lk = Math.log(this.z.k), lt = Math.log(a.k), next = Math.exp(lk + (lt - lk) * step);
    const done = Math.abs(lt - Math.log(next)) < 0.004;
    this.z = zoomAt(this.z, a.sx, a.sy, done ? a.k : next, this.w, this.h, this.zmax);
    if (done) { this.zAnim = null; if (a.k === 1) this.z = { ...Z0 }; }
  }

  // ---------- 下鑽（點產業／群組放大，只看那一組）----------
  // 模式要提供：groupNoun（提示用的名稱）、focusRoot（麵包屑第一層）、pickGroup(虛擬座標滑鼠, V) → { key }、
  // focusTarget(key) → { kind: 'camera', key, label, c: 世界座標中心, r: 半徑 } 或 { kind: 'morph', key, label }、focusMember(i, key)
  get zmax() { return this.focus?.kind === 'camera' ? Math.max(ZMAX, this.focus.kF * 4) : ZMAX; }
  get fd() { const F = this.focus; return !F ? 0 : F.kind === 'camera' ? cameraDepth(this.z.k, F.kF) : this.fdv; }
  focusMask(key) { const m = this.mode; return Uint8Array.from(this.pts, (_, i) => (m.focusMember(i, key) ? 1 : 0)); }

  enterFocus(key, { instant = false } = {}) {
    const m = this.mode, t = m.focusTarget?.(key);
    if (!t) return false;
    const F = this.focus = { mode: m.id, key: String(t.key ?? key), label: t.label ?? String(key), root: m.focusRoot ?? '全部', kind: t.kind, ready: false };
    this.fmask = this.focusMask(F.key);
    this.zAnim = null; this.fdAnim = null; this.camAnim = null;
    if (t.kind === 'camera') {
      // 鏡頭轉到這一組（正對畫面中央）並放大到 kF：kF 讓這一組大約佔畫面短邊的 72%
      const a = faceAngles(t.c), dist = Math.hypot(...t.c), f = 3.2 / Math.max(0.6, 3.2 - dist);
      F.kF = clamp(0.36 / (0.34 * Math.max(0.03, t.r) * f), 1.6, 6);
      F.z1 = clampView({ k: F.kF, ox: (this.w / 2) * (F.kF - 1), oy: (this.h / 2 + 4) * F.kF - this.h / 2 }, this.w, this.h, this.zmax);
      let yaw1 = a.yaw; while (yaw1 - this.yaw > Math.PI) yaw1 -= 2 * Math.PI; while (yaw1 - this.yaw < -Math.PI) yaw1 += 2 * Math.PI;
      if (instant) { this.yaw = yaw1; this.pitch = a.pitch; this.z = { ...F.z1 }; F.ready = true; }
      else { this.camAnim = { yaw0: this.yaw, pitch0: this.pitch, yaw1, pitch1: a.pitch, t0: performance.now(), dur: 900 }; this.zAnim = { to: F.z1 }; }
    } else {
      this.z = { ...Z0 };
      if (instant) { this.fdv = 1; F.ready = true; } else { this.fdv = 0; this.fdAnim = { to: 1 }; }
    }
    this.setUrl({ viz: m.id, focus: F.key });
    this.zoomKey = null;
    return true;
  }

  // 平滑回到全景；縮到底時 stepFocus 會呼叫 clearFocus
  exitFocus() {
    const F = this.focus; if (!F) return;
    F.ready = true; F.leaving = true; this.camAnim = null;
    if (F.kind === 'camera') this.zAnim = { to: { ...Z0 } };
    else { this.fdAnim = { to: 0 }; if (this.z.k > 1.0001) this.zAnim = { to: { ...Z0 } }; }
  }

  clearFocus() {
    this.focus = null; this.fmask = null; this.fdv = 0; this.fdAnim = null; this.camAnim = null;
    if (this.zAnim?.to) this.zAnim = null;
    if (this.z.k <= 1.03) this.z = { ...Z0 };
    this.setUrl({ focus: null });
    this.zoomKey = null;
  }

  // 輪動圖：滾輪／按鈕在「變形程度＋倍率」這條連續刻度上移動（見 zoom.js 的 toDepth）
  depthBy(dl, sx, sy) {
    const F = this.focus; if (!F) return;
    F.ready = true; this.fdAnim = null;
    const r = fromDepth(toDepth(this.fdv, this.z.k) + dl, this.zmax);
    this.fdv = r.fd;
    this.z = r.k > 1.0001 ? zoomAt(this.z, sx, sy, r.k, this.w, this.h, this.zmax) : { ...Z0 };
  }

  stepFocus(t) {
    // 網址帶的 &focus=：資料（含歷史資料）到了才進得去；20 秒還進不去就放棄
    if (this.pendingFocus && this.pts.length && !this.trans) {
      if (this.enterFocus(this.pendingFocus, { instant: true })) this.pendingFocus = null;
      else if (t - this.pendingSince > 20000) { this.pendingFocus = null; this.setUrl({ focus: null }); }
    }
    const F = this.focus; if (!F) return;
    if (this.fmask?.length !== this.pts.length) this.fmask = this.focusMask(F.key);
    const c = this.camAnim;
    if (c) {
      const e = easeInOut(clamp((t - c.t0) / c.dur, 0, 1));
      this.yaw = lerp(c.yaw0, c.yaw1, e); this.pitch = lerp(c.pitch0, c.pitch1, e);
      if (e >= 1) this.camAnim = null;
    }
    const a = this.fdAnim;
    if (a) {
      const dt = Math.min(200, Math.max(0, t - (a.t ?? t - 16))); a.t = t;
      this.fdv += (a.to - this.fdv) * (1 - Math.exp(-dt / 150));
      if (Math.abs(a.to - this.fdv) < 0.004) { this.fdv = a.to; this.fdAnim = null; }
    }
    if (!F.ready && !this.camAnim && !this.zAnim && !this.fdAnim) F.ready = true;
    // 縮回全景（倍率回到 1、或輪動圖倒著變形完）就離開下鑽
    if (F.ready && !this.zAnim && !this.fdAnim && this.fd <= 0.01) this.clearFocus();
  }

  // 網址參數同步（其他參數照舊）；value 是 null 就拿掉
  setUrl(obj) {
    try {
      const u = new URL(location.href);
      for (const [k, v] of Object.entries(obj)) if (v == null || v === '') u.searchParams.delete(k); else u.searchParams.set(k, v);
      history.replaceState(history.state, '', u);
    } catch {}
  }

  // 麵包屑：「全部類股 › 半導體業　← 返回」，放在畫面左上角
  bindCrumb() {
    const el = this.crumbEl = document.createElement('div');
    el.className = 'g-crumb'; el.hidden = true;
    el.innerHTML = '<button type="button" class="gc-root" title="回到全景（Esc）"></button><span class="gc-sep">›</span><b class="gc-cur"></b><button type="button" class="gc-back" title="回到全景（Esc 或雙擊空白處）">← 返回</button>';
    el.addEventListener('click', (e) => { if (e.target.closest('button')) this.exitFocus(); });
    el.addEventListener('dblclick', (e) => e.stopPropagation());
    this.cv.parentElement.append(el);
  }

  syncCrumb(fd) {
    const el = this.crumbEl; if (!el) return;
    const F = this.focus;
    if (!F) { if (!el.hidden) el.hidden = true; return; }
    const key = F.root + '|' + F.label;
    if (el.dataset.key !== key) {
      el.dataset.key = key;
      el.querySelector('.gc-root').textContent = F.root;
      el.querySelector('.gc-cur').textContent = F.label;
    }
    el.hidden = false;
    el.style.opacity = (0.3 + 0.7 * fd).toFixed(2);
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
    const at = (e) => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    const pinchStart = () => {
      const [a, b] = [...this.ptrs.values()];
      this.pinch = { z0: { ...this.z }, m0: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, d0: Math.max(10, Math.hypot(a.x - b.x, a.y - b.y)), depth0: toDepth(this.fdv, this.z.k) };
      if (this.focus) { this.focus.ready = true; this.camAnim = null; this.fdAnim = null; }
      if (this.drag) this.drag.moved = true; // 兩指放下就不算點擊
      this.zAnim = null;
    };
    cv.addEventListener('pointerdown', (e) => {
      const p = at(e);
      this.ptrs.set(e.pointerId, p);
      try { cv.setPointerCapture(e.pointerId); } catch {}
      if (this.ptrs.size === 2) return pinchStart();
      if (this.ptrs.size > 2) return;
      // 2D 模式拖曳＝平移；3D 模式拖曳＝旋轉，Shift／右鍵／中鍵拖曳＝平移
      const pan = !this.mode.rotate || e.shiftKey || e.button === 1 || e.button === 2;
      this.drag = { x: p.x, y: p.y, yaw: this.yaw, pitch: this.pitch, moved: false, pan, z0: { ...this.z }, btn: e.button };
      if (pan && this.z.k > 1.001) cv.style.cursor = 'grabbing';
    });
    cv.addEventListener('pointermove', (e) => {
      const p = at(e);
      if (this.ptrs.has(e.pointerId)) this.ptrs.set(e.pointerId, p);
      if (this.pinch && this.ptrs.size >= 2) {
        const [a, b] = [...this.ptrs.values()];
        const m1 = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, d = Math.max(10, Math.hypot(a.x - b.x, a.y - b.y));
        const P = this.pinch, ratio = d / P.d0;
        if (this.focus?.kind === 'morph') { // 輪動圖下鑽：先縮倍率，再倒著變形回全景（同滾輪）
          const r = fromDepth(P.depth0 + Math.log(ratio), this.zmax);
          this.fdv = r.fd;
          this.z = r.k > 1.0001 ? pinchView(P.z0.k > 1.0001 ? P.z0 : Z0, P.m0, m1, r.k / Math.max(1, P.z0.k), this.w, this.h, this.zmax) : { ...Z0 };
        } else this.z = pinchView(P.z0, P.m0, m1, ratio, this.w, this.h, this.zmax);
      } else if (this.drag) {
        const dx = p.x - this.drag.x, dy = p.y - this.drag.y;
        if (Math.abs(dx) + Math.abs(dy) > 3) this.drag.moved = true;
        if (this.drag.pan) {
          if (this.drag.moved) { this.z = panBy(this.drag.z0, dx, dy, this.w, this.h, this.zmax); this.zAnim = null; }
        } else if (this.mode.rotate) {
          this.yaw = this.drag.yaw + dx * 0.008;
          this.pitch = clamp(this.drag.pitch - dy * 0.006, -1.2, 1.2);
          if (this.trans) this.trans.userPitch = true;
        }
      }
      this.mouse = p;
    });
    const up = (e, cancel) => {
      const had = this.ptrs.delete(e.pointerId);
      if (this.pinch) {
        // 雙指放開一指：剩下那指不接著拖，避免畫面跳一下
        if (this.ptrs.size < 2) { this.pinch = null; this.drag = null; }
        return;
      }
      if (!cancel && had && this.drag && !this.drag.moved && this.drag.btn === 0) {
        // 點擊：產業／群組（模式的 pickGroup）就下鑽，否則點的是股票
        const p = at(e), vm = { x: p.x + this.z.ox, y: p.y + this.z.oy };
        const g = !this.focus && !this.trans && this.lastV ? this.mode.pickGroup?.(vm, this.lastV) : null;
        if (g) this.enterFocus(g.key);
        else if (this.hover) this.onPick(this.hover.id, this.hover.name);
      }
      this.drag = null; this.zoomKey = null; // 游標樣式還原
    };
    cv.addEventListener('pointerup', (e) => up(e, false));
    cv.addEventListener('pointercancel', (e) => up(e, true));
    cv.addEventListener('pointerleave', () => { this.mouse = null; this.tip.style.display = 'none'; });
    cv.addEventListener('contextmenu', (e) => e.preventDefault()); // 右鍵拖曳平移，不跳選單
    // 手機：兩指（或已放大時任何手勢）不讓瀏覽器捲動／縮放整個網頁，交給上面的縮放平移；沒放大時單指照常捲動頁面
    const block = (e) => { if (e.touches.length >= 2 || this.z.k > 1.001) e.preventDefault(); };
    cv.addEventListener('touchstart', (e) => { if (e.touches.length >= 2) e.preventDefault(); }, { passive: false });
    cv.addEventListener('touchmove', block, { passive: false });
    // 雙擊空白處重設（雙擊在股票上照常是點選）
    cv.addEventListener('dblclick', () => { if (this.hover) return; if (this.focus) this.exitFocus(); else this.resetZoom(); });
    // 滾輪／觸控板：以游標為中心縮放。已經是 1 倍還往外縮時不攔，讓頁面照常捲動
    cv.addEventListener('wheel', (e) => {
      if (this.paused || !this.pts.length) return;
      const f = wheelFactor(e, this.h);
      const F = this.focus;
      if (!F && f < 1 && this.z.k <= ZMIN + 1e-3 && !this.zAnim) return;
      e.preventDefault();
      const p = at(e);
      this.mouse = p;
      if (F?.kind === 'morph') return this.depthBy(Math.log(f), p.x, p.y);
      if (F) { F.ready = true; this.camAnim = null; } // 使用者接手：之後縮回 1 倍就離開下鑽
      const base = this.zAnim ? (this.zAnim.to ?? zoomAt(this.z, this.zAnim.sx, this.zAnim.sy, this.zAnim.k, this.w, this.h, this.zmax)) : this.z;
      this.zAnim = null;
      this.z = zoomAt(base, p.x, p.y, base.k * f, this.w, this.h, this.zmax);
      if (this.z.k <= 1.0001) this.z = { ...Z0 };
    }, { passive: false });
  }

  // ---------- 繪製 ----------
  view() {
    const cy = Math.cos(this.yaw), sy = Math.sin(this.yaw), cp = Math.cos(this.pitch), sp = Math.sin(this.pitch);
    // 放大 k 倍＝各模式在 k 倍大的虛擬畫布上排版；sx/sy/sw/sh＝目前看得到的那塊（虛擬座標），角落的清單、提示用它
    const { k, ox, oy } = this.z, w = this.w * k, h = this.h * k;
    const S = Math.min(w, h) * 0.34, cx = w / 2, cyy = h / 2 + 4;
    const q = [0, 0, 0, 1];
    // 3D → 畫面：回傳共用陣列 [x, y, z(正值＝遠), 透視倍率]，呼叫端要立刻取值
    const P = (x, y, z) => {
      const x1 = x * cy - z * sy, z1 = x * sy + z * cy;
      const y2 = y * cp - z1 * sp, z2 = y * sp + z1 * cp;
      const f = 3.2 / (3.2 + z2);
      q[0] = cx + x1 * S * f; q[1] = cyy - y2 * S * f; q[2] = z2; q[3] = f;
      return q;
    };
    return { w, h, cx, cy: cyy, S, yaw: this.yaw, pitch: this.pitch, P, portrait: this.h > this.w * 1.05,
      zoom: k, dot: dotScale(k), sx: ox, sy: oy, sw: this.w, sh: this.h,
      focus: this.focus ? { key: this.focus.key, fd: this.fd, kind: this.focus.kind } : null };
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
    this.stepZoom(t); this.stepFocus(t); this.syncZoomUI();
    const { ox, oy } = this.z;

    // 自動輪播（滑鼠在星系上或拖曳中時暫停）
    if (this.auto) {
      if (this.mouse || this.drag || this.pinch || this.focus || this.pendingFocus) this.autoAt = t; // 下鑽中暫停輪播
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
    if (!this.drag && this.z.k < 1.05) this.yaw += this.vyaw; // 放大看細節時不自動轉，不然看的東西會轉走
    const V = this.view();
    ctx.translate(-ox, -oy); // 之後都畫在虛擬畫布座標上
    const vx0 = ox - 24, vx1 = ox + this.w + 24, vy0 = oy - 24, vy1 = oy + this.h + 24; // 看得到的範圍（多留一點邊）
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
    // 下鑽：不是這一組的股票隨下鑽程度淡出（之後的提示、標籤、疊加層都看這個透明度）
    const fd = V.focus?.fd ?? 0, fm = this.fmask;
    if (fd > 0 && fm) for (let i = 0; i < n; i++) if (!fm[i]) cur[i * STRIDE + 4] *= 1 - fd;
    order.sort((a, b) => cur[a * STRIDE + 2] - cur[b * STRIDE + 2]); // 由遠到近

    // 粒子
    let near = null, nd = 14 * 14;
    const m = this.mouse ? { x: this.mouse.x + ox, y: this.mouse.y + oy } : null; // 滑鼠換成虛擬畫布座標
    const dot = V.dot;
    for (const i of order) {
      const o = i * STRIDE, p = this.pts[i];
      const x = cur[o], y = cur[o + 1], d = cur[o + 2], a = cur[o + 4];
      if (a <= 0.01 || x < vx0 || x > vx1 || y < vy0 || y > vy1) continue;
      const r = Math.max(0.6, p.size * cur[o + 3] * 0.55 * dot);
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
    const bottom = V.zoom >= 1.05 ? (this.narrow ? 62 : 30) : 9; // 放大時名稱很多，底部留給圖例和縮放按鈕
    const free = (x, y, w, h = 14) => { if (x < ox + 2 || x + w > ox + this.w - 2 || y < oy + 9 || y > oy + this.h - bottom || placed.some((b) => x < b[0] + b[2] && x + w > b[0] && Math.abs(y - b[1]) < Math.max(h, b[3]))) return false; placed.push([x, y, w, h]); return true; };
    // 模式自己固定的文字（例如輪動圖的軸名稱）先佔位，名稱標籤會避開
    if (mode.reserveLabels && !this.trans) mode.reserveLabels(ctx, V, (x, y, w, h) => placed.push([x, y, w, h]));
    if (!this.trans) {
      ctx.font = '10px "PingFang TC", sans-serif'; ctx.textAlign = 'left'; ctx.lineWidth = 1;
      // 放大後：可標的檔數跟著倍率增加，從成交值大的開始，只標看得到的（放不下的照樣略過）
      const lim = labelLimit(mode.stockLabels ?? 10, V.zoom), zoomed = V.zoom >= 1.05 || fd > 0.3;
      let shown = 0;
      for (const i of zoomed ? this.byValue : this.labels.slice(0, lim)) {
        if (shown >= lim) break;
        const o = i * STRIDE, p = this.pts[i];
        if (cur[o + 2] < (zoomed ? 0.45 : 0.55) || cur[o + 4] < 0.5) continue;
        const x = cur[o], y = cur[o + 1];
        if (x < ox || x > ox + this.w || y < oy || y > oy + this.h) continue;
        const pct = signed(p.pct, 2);
        if (!free(x + 18, y - 12, ctx.measureText(p.name + pct).width + 8)) continue;
        shown++;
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
      if (html !== this.mineHtml) { this.mineHtml = html; this.mineEl.innerHTML = html; this.mineEl.style.display = html ? '' : 'none'; this.placeZoom(); }
    }

    // 模式自己的提示（例如產業圓圈）：mode.pickExtra(滑鼠或 null, V) 回傳 { x, y, r, html }，有的話優先於個股提示
    const ex = mode.pickExtra ? mode.pickExtra(m && !this.drag && !this.trans ? m : null, V) : null;
    if (ex) {
      near = null;
      const tip = this.tip; tip.style.display = 'block';
      const exx = ex.x - ox, exy = ex.y - oy; // 換回畫面座標
      tip.style.left = Math.max(4, Math.min(exx + (ex.r ?? 0) + 12, this.w - 260)) + 'px';
      tip.style.top = (exy > this.h - 90 ? exy - 74 : exy + (ex.r ?? 0) + 10) + 'px';
      tip.innerHTML = ex.html;
    }
    const cursor = ex?.click ? 'pointer' : this.baseCursor ?? '';
    if (this.cv.style.cursor !== cursor && !this.drag) this.cv.style.cursor = cursor;
    this.lastV = V;
    this.syncCrumb(fd);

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
      const tx = x - ox, ty = y - oy; // 換回畫面座標
      tip.style.left = Math.max(4, Math.min(tx + 16, this.w - tw)) + 'px';
      tip.style.top = (ty > this.h - th - 20 ? ty - th : ty + 20) + 'px';
    } else if (near === null && !ex) this.tip.style.display = 'none';
  }
}
