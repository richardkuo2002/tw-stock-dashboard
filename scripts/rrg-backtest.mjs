// 跑輪動回測，輸出 public/data/rrg-backtest.json（本機版、靜態版都直接讀這個檔案）。規格：docs/specs/rrg-backtest.md
//
//   node scripts/rrg-backtest.mjs                                  # 用 data/history-long/，輸出到 public/data/rrg-backtest.json
//   node scripts/rrg-backtest.mjs --data-dir <資料夾> --out <檔案>  # 指定長期歷史資料夾與輸出位置（只讀資料夾，不會寫入）
//   node scripts/rrg-backtest.mjs --industries <檔案>               # 產業分類：data/cache/industries.json 格式，或 { id: 產業 }
//   node scripts/rrg-backtest.mjs --fee-discount 0.6 --slippage 0.001
//
// 產業分類預設讀 data/cache/industries.json，沒有才向 FinMind 要一次（TaiwanStockInfo，1 次請求）。
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { loadLongDays, loadExRights, LONG_DIR } from '../lib/history-long.mjs';
import { runBacktest, BT_PARAMS } from '../lib/rrg-backtest.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const dataDir = resolve(opt('--data-dir', LONG_DIR));
const out = resolve(opt('--out', join(ROOT, 'public/data/rrg-backtest.json')));
const indFile = resolve(opt('--industries', join(ROOT, 'data/cache/industries.json')));
const P = {
  ...BT_PARAMS,
  start: opt('--from', BT_PARAMS.start),
  split: opt('--split', BT_PARAMS.split),
  feeDiscount: Number(opt('--fee-discount', BT_PARAMS.feeDiscount)),
  slippage: Number(opt('--slippage', BT_PARAMS.slippage)),
};
if (!(P.feeDiscount > 0 && P.feeDiscount <= 1) || !(P.slippage >= 0 && P.slippage < 0.05)) {
  console.error('參數錯誤：--fee-discount 介於 0～1，--slippage 介於 0～0.05');
  process.exit(1);
}

const readJson = async (f) => JSON.parse(await readFile(f, 'utf8'));
async function loadIndustries() {
  try {
    const j = await readJson(indFile);
    return j.value ?? j;
  } catch {
    console.log(`找不到 ${indFile}，向 FinMind 要產業分類（1 次請求）`);
    const { industries } = await import('../lib/sources.mjs');
    return industries();
  }
}

const t0 = Date.now();
const days = await loadLongDays({ dir: dataDir });
if (days.length < 60) {
  console.error(`長期歷史資料只有 ${days.length} 天（${dataDir}），至少要 60 天。先執行 node scripts/fetch-history-long.mjs`);
  process.exit(1);
}
const [exRef, ind, names] = await Promise.all([loadExRights(dataDir), loadIndustries(), readJson(join(dataDir, 'names.json')).catch(() => ({}))]);
console.log(`讀入 ${days.length} 天（${days[0].date} ～ ${days.at(-1).date}）、除權息 ${exRef.size} 筆、產業分類 ${Object.keys(ind).length} 檔`);

const result = runBacktest(days, { exRef, ind, names, P });
await mkdir(dirname(out), { recursive: true });
const json = JSON.stringify(result);
await writeFile(out, json);

const pct = (x) => (x == null ? '—' : `${(x * 100).toFixed(1)}%`);
console.log(`回測期間 ${result.range.from} ～ ${result.range.to}（${result.range.days} 天），${result.industries.length} 個產業，耗時 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`);
console.log(`基準（加權報酬指數）年化 ${pct(result.benchmark.stats.cagr)}、最大回撤 ${pct(result.benchmark.stats.maxDD)}；所有產業等權 年化 ${pct(result.equalWeight.stats.cagr)}`);
console.log('規則 確認 距離 | 交易 勝率 平均 超額 | 年化 回撤 曝險');
for (const v of result.variants) {
  const s = v.summary;
  console.log(`${v.rule}   ${v.confirm}    ${v.minDist.toFixed(1)}  | ${String(s.trades).padStart(4)} ${pct(s.winRate).padStart(6)} ${pct(s.meanRet).padStart(6)} ${pct(s.meanExcess).padStart(6)} | ${pct(s.cagr).padStart(6)} ${pct(s.maxDD).padStart(7)} ${pct(s.exposure).padStart(6)}`);
}
const ev = result.events[0].rows.filter((r) => r.h === 20);
console.log('R4（確認 1 天）換象限後 20 日超額：' + ev.map((r) => `${r.event} ${pct(r.mean)}（${r.n} 次）`).join('、'));
console.log(`輸出 ${out}（${(json.length / 1024).toFixed(0)} KB）`);
