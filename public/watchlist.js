// 自選股清單的唯一來源：面板、跑馬燈、星系疊加層都從這裡拿清單。
// - 本機版（node server.mjs）：GET／POST /api/watchlist，存在 repo 根目錄的 watchlist.local.json。
// - 公開版（GitHub Pages，沒有後端）：存在這個瀏覽器的 localStorage（不用 cookie，免得每個請求都送去 github.io），
//   訊號在瀏覽器裡用 data/stock/<代號>.json 計算，和本機用同一份 signals.js。
import { signalsFor, sortSignals } from './signals.js';

export const WATCHLIST_MAX = 50;
export const ID_RE = /^\d{4,6}[A-Z]?$/;
const KEY = 'tw-deck.watchlist';

function readLocal() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(v) ? [...new Set(v.map(String).filter((x) => ID_RE.test(x)))].slice(0, WATCHLIST_MAX) : [];
  } catch { return []; }
}

export class Watchlist {
  constructor({ isStatic }) {
    this.isStatic = isStatic;
    this.ids = [];
    this.meta = null; // 公開版：data/meta.json（哪些個股有預先產生資料）
  }

  get where() { return this.isStatic ? '只存在這個瀏覽器' : '存在本機 watchlist.local.json'; }

  async load() {
    if (this.isStatic) {
      this.ids = readLocal();
      this.meta ??= await fetch('data/meta.json', { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    } else {
      const r = await fetch('/api/watchlist', { cache: 'no-store' });
      if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? `HTTP ${r.status}`);
      this.ids = (await r.json()).ids ?? [];
    }
    return this.ids;
  }

  // 公開版有沒有這檔的資料（成交值前 N 大才有）；本機版一律 true
  hasData(id) { return !this.isStatic || !this.meta || this.meta.stocks.includes(id); }
  get topN() { return this.meta?.topN ?? 'N'; }

  // 存整份清單。本機版回傳伺服器重新算好的訊號；公開版回傳 null，由 signals() 在瀏覽器計算
  async save(ids) {
    if (this.isStatic) {
      localStorage.setItem(KEY, JSON.stringify(ids));
      this.ids = [...ids];
      return null;
    }
    const r = await fetch('/api/watchlist', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-TW-Deck': '1' },
      body: JSON.stringify({ ids }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
    this.ids = j.ids;
    return j.signals;
  }

  // 公開版：用預先產生的個股資料算訊號（沒資料的略過）
  async signals(nameOf) {
    const list = await Promise.all(this.ids.filter((id) => this.hasData(id)).map(async (id) => {
      try {
        const r = await fetch(`data/stock/${id}.json`, { cache: 'no-cache' });
        if (!r.ok) return null;
        return signalsFor(await r.json(), nameOf(id));
      } catch { return null; }
    }));
    return sortSignals(list.filter(Boolean));
  }
}
