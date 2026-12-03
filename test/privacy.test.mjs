// 隱私檢查：repo 追蹤的檔案（含還沒 commit 的新檔案）不能出現禁用字樣，
// 例如自己實際使用的券商名稱、代號、網域、API 名稱、家裡主機名稱、姓名、帳號。
//
// 禁用字樣清單本身也是隱私，所以不放進 repo：從 gitignore 的本機檔案讀，一行一個（# 開頭是註解，不分大小寫）。
// 找檔案的順序：環境變數 FORBIDDEN_WORDS_FILE → <這個 checkout>/docs/private/forbidden-words.txt
//              → <主 checkout>/docs/private/forbidden-words.txt（在 git worktree 裡執行時）。
// 都找不到就跳過這個測試並提示。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const ROOT = new URL('../', import.meta.url).pathname;
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

function wordsFile() {
  const cands = [];
  if (process.env.FORBIDDEN_WORDS_FILE) cands.push(process.env.FORBIDDEN_WORDS_FILE);
  cands.push(join(ROOT, 'docs/private/forbidden-words.txt'));
  try {
    const common = git('rev-parse', '--path-format=absolute', '--git-common-dir').trim();
    cands.push(join(dirname(common), 'docs/private/forbidden-words.txt'));
  } catch {}
  return cands.find((f) => existsSync(f)) ?? null;
}
const readWords = (file) => readFileSync(file, 'utf8').split('\n').map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith('#'));

test('repo 追蹤的檔案沒有禁用字樣（券商名稱、主機名稱、個人資訊）', (t) => {
  const file = wordsFile();
  if (!file) {
    t.skip('找不到 docs/private/forbidden-words.txt（gitignore 的本機檔案），略過。要啟用請建立這個檔案，一行一個禁用字樣。');
    return;
  }
  const words = readWords(file);
  assert.ok(words.length > 0, '禁用字樣清單是空的');

  const files = git('ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0').filter(Boolean);
  const hits = [];
  for (const rel of files) {
    const p = join(ROOT, rel);
    if (!existsSync(p)) continue; // 已刪除但還沒 commit
    const buf = readFileSync(p);
    if (buf.includes(0)) continue; // 二進位檔
    const text = (rel + '\n' + buf.toString('utf8')).toLowerCase();
    words.forEach((w, i) => {
      if (text.includes(w)) hits.push(`${rel}：第 ${i + 1} 個禁用字樣`); // 不印出字樣本身，避免測試輸出外流
    });
  }
  assert.deepEqual(hits, [], `發現禁用字樣（清單在 ${file}）：\n  ${hits.join('\n  ')}`);
});

test('這個分支相對 main 的新 commit 訊息沒有禁用字樣', (t) => {
  const file = wordsFile();
  if (!file) { t.skip('找不到禁用字樣清單，略過'); return; }
  let log = '';
  try { log = git('log', '--format=%B', 'main..HEAD').toLowerCase(); } catch { t.skip('沒有 main 分支可比較'); return; }
  const bad = readWords(file).map((w, i) => (log.includes(w) ? i + 1 : 0)).filter(Boolean);
  assert.deepEqual(bad, [], `commit 訊息含有第 ${bad.join('、')} 個禁用字樣`);
});
