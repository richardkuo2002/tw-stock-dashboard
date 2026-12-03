// 簡單的磁碟快取：每個 key 存成 data/cache/<key>.json，過期才重抓；重抓失敗時退回舊資料。
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const DIR = new URL('../data/cache/', import.meta.url).pathname;
const inflight = new Map();

export async function cached(key, ttlMs, fn) {
  const file = join(DIR, key.replace(/[^\w.-]/g, '_') + '.json');
  let old = null;
  try {
    old = JSON.parse(await readFile(file, 'utf8'));
    if (Date.now() - old.at < ttlMs) return old.value;
  } catch {}
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    try {
      const value = await fn();
      await mkdir(DIR, { recursive: true });
      await writeFile(file, JSON.stringify({ at: Date.now(), value }));
      return value;
    } catch (err) {
      if (old) {
        console.warn(`[cache] ${key} 更新失敗，使用舊資料：${err.message}`);
        return old.value;
      }
      throw err;
    } finally {
      inflight.delete(key);
    }
  })();
  inflight.set(key, p);
  return p;
}
