// 自選股清單（本機版）：存在 repo 根目錄的 watchlist.local.json（已加進 .gitignore），格式 ["2330","0050"]。
// 檔案位置可以用環境變數 WATCHLIST_FILE 指定（測試用）。沒有檔案時清單是空的。
import { readFile, rename, writeFile } from 'node:fs/promises';

export const WATCHLIST_MAX = 50;
export const ID_RE = /^\d{4,6}[A-Z]?$/;

export const watchlistFile = () => process.env.WATCHLIST_FILE || new URL('../watchlist.local.json', import.meta.url).pathname;

export class WatchlistError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// 檢查並整理清單：去掉重複、驗證代號格式與檔數。不合法時丟 WatchlistError
export function normalizeWatchlist(ids) {
  if (!Array.isArray(ids)) throw new WatchlistError('自選股清單必須是陣列，例如 ["2330","0050"]');
  const out = [];
  for (const raw of ids) {
    const id = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
    if (!ID_RE.test(id)) throw new WatchlistError(`代號格式不正確：${String(raw).slice(0, 12)}（要 4～6 位數字，可加一個英文字母）`);
    if (!out.includes(id)) out.push(id);
  }
  if (out.length > WATCHLIST_MAX) throw new WatchlistError(`自選股最多 ${WATCHLIST_MAX} 檔`);
  return out;
}

// 讀檔：沒有檔案回傳空陣列；檔案壞掉時印警告並回傳空陣列（不讓整個儀表板掛掉）
export async function loadWatchlist(file = watchlistFile()) {
  let text;
  try { text = await readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  try {
    return normalizeWatchlist(JSON.parse(text));
  } catch (e) {
    console.warn(`[watchlist] ${file} 格式有誤，先當作空的：${e.message}`);
    return [];
  }
}

// 寫檔：先寫暫存檔再改名，寫到一半當掉也不會留下壞掉的檔案
export async function saveWatchlist(ids, file = watchlistFile()) {
  const list = normalizeWatchlist(ids);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(list) + '\n', { mode: 0o600 });
  await rename(tmp, file);
  return list;
}
