// 靜態版（GitHub Pages）防護：scripts/build-static.mjs 不能直接或間接載入持股與券商同步模組；
// 設定檔與快取檔名都要被 .gitignore 涵蓋。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const ROOT = new URL('../', import.meta.url).pathname;
const PRIVATE_MODULES = ['lib/portfolio.mjs', 'lib/broker-sources.mjs', 'lib/portfolio-edit.mjs', 'lib/corporate-actions.mjs', 'lib/dividends.mjs', 'lib/review.mjs'].map((p) => resolve(ROOT, p));

// 收集一個模組（遞迴）用相對路徑 import 的所有本地檔案：靜態 import、export from、import('...')
function localImports(entry, seen = new Set()) {
  if (seen.has(entry) || !existsSync(entry)) return seen;
  seen.add(entry);
  const src = readFileSync(entry, 'utf8');
  const re = /(?:import|export)\s[^'"]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)|new URL\(\s*['"](\.{1,2}\/[^'"]+\.mjs)['"]/g;
  for (const m of src.matchAll(re)) localImports(resolve(dirname(entry), m[1] ?? m[2] ?? m[3]), seen);
  return seen;
}

test('scripts/build-static.mjs 不會載入 lib/portfolio.mjs、lib/broker-sources.mjs 或 lib/portfolio-edit.mjs', () => {
  const graph = localImports(resolve(ROOT, 'scripts/build-static.mjs'));
  assert.ok(graph.has(resolve(ROOT, 'lib/snapshot.mjs')), '應該找得到 build-static 的正常相依（確認掃描有效）');
  for (const p of PRIVATE_MODULES) assert.ok(!graph.has(p), `${p} 不能被靜態版建置載入`);
});

test('build-static 的防護規則會擋下券商同步的資料', () => {
  const src = readFileSync(resolve(ROOT, 'scripts/build-static.mjs'), 'utf8');
  const start = src.indexOf('const HOLDING_PATTERNS');
  const block = src.slice(start, src.indexOf('];', start) + 2);
  const HOLDING_PATTERNS = new Function(`${block}; return HOLDING_PATTERNS;`)();
  const state = readFileSync(new URL('./fixtures/state.ok.json', import.meta.url), 'utf8');
  assert.ok(HOLDING_PATTERNS.some((re) => re.test(state)), 'state.json 格式要被擋下');
  assert.ok(HOLDING_PATTERNS.some((re) => re.test(JSON.stringify({ fills: { '2026-12-02': [] } }))), '成交帳本要被擋下');
  for (const f of ['public/portfolio.js', 'public/corp-actions.js', 'public/dividends.js', 'public/checkup.js', 'public/whatif.js', 'public/review.js']) assert.ok(!HOLDING_PATTERNS.some((re) => re.test(readFileSync(resolve(ROOT, f), 'utf8'))), `${f} 不能被誤判`);
  assert.match(src, /broker-sources\.\*\\\.json/, '檔名 broker-sources*.json 也要擋');
});

test('.gitignore 涵蓋設定檔、快取、成本基準、成交帳本與暫存檔；範例檔不被忽略', () => {
  const ignored = (f) => {
    try { execFileSync('git', ['check-ignore', '-q', '--no-index', f], { cwd: ROOT }); return true; } catch { return false; }
  };
  for (const f of ['broker-sources.json', 'portfolio.json', 'portfolio.source-mybroker.json', 'portfolio.mybroker-cost.json', 'portfolio.mybroker-ledger.json', 'portfolio.source-mybroker.json.123.456.tmp', 'portfolio.json.bak', 'portfolio.mybroker-cost.json.bak']) {
    assert.ok(ignored(f), `${f} 應該被 .gitignore 忽略`);
  }
  assert.ok(!ignored('broker-sources.example.json'));
  assert.ok(!ignored('portfolio.example.json'));
});
