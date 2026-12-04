# 券商持股同步說明

> 這份文件說明通用接口，不屬於任何一家券商。範例裡的 `mybroker`、主機名稱和股數都是虛構的。

## 1. 這是什麼

台股戰情室的「我的持股」支援從你自己的券商 API 自動同步股數，取代手動維護 `portfolio.json`。

這個專案是執行在本機的 Node.js 儀表板（`node server.mjs` 只監聽 `127.0.0.1`），**不內建任何券商的串接程式**。儀表板只定義一種通用的 JSON 格式（以下稱 `state.json`）；怎麼登入券商 API、怎麼把庫存和成交資料轉成 `state.json`，由你自己寫的「來源程式」負責。

如果你沒有建立 `broker-sources.json`，或是裡面沒有任何 `enabled` 為 `true` 的來源，儀表板的行為會和只使用 `portfolio.json` 時完全一樣。

## 2. 架構

```text
+-----------------------------------+
| 你的券商 API 程式（來源程式）      |
| （可跑在另一台電腦）               |
+-----------------------------------+
                  |
                  v  輸出
             state.json
                  |
                  v  儀表板依 broker-sources.json
                     以 ssh 或本機讀檔取得
+-----------------------------------+
| 台股戰情室（node server.mjs）      |
| 1. 驗證格式與欄位                  |
| 2. 快取到 portfolio.source-<id>.json |
| 3. 依成本基準與成交帳本推算成本     |
| 4. 與 portfolio.json 合併顯示      |
+-----------------------------------+
```

## 3. 通用格式（schema 1）

完整格式定義見專案內的 JSON Schema 檔案：`docs/broker-sync.schema.json`。

### 必要欄位

| 欄位 | 型別 | 說明 |
| --- | --- | --- |
| `schema` | integer | 固定為 `1`。不認得的版本會被拒絕，畫面會顯示格式版本不支援。 |
| `source` | string | 來源代號，只允許小寫英數字與 `-`，必須與 `broker-sources.json` 中的 `id` 完全一致。 |
| `status` | string | 狀態值，必須為 `ok`、`error`、`disabled`、`blocked` 之一。 |
| `attemptAt` | string | 最近一次執行嘗試的時間，ISO 8601 格式且必須含時區（例如 `2026-04-15T13:40:00+08:00`）。 |
| `lastSuccessAt` | string \| null | 最近一次成功的時間，ISO 8601 格式含時區；如果從未成功過則填 `null`。 |
| `positions` | array | 庫存陣列，每筆物件包含 `id` 與 `shares`（必要），以及選填欄位 `name`、`sharesYesterday`、`refPrice`。`id` 為台股代號（4～6 位數字，後面可接一個英文字母）；`shares` 單位為股，必須是正整數。 |

`positions` 只放現股。融資與融券不要放進 `positions`，請改放進 `warnings`。

### 選填欄位

| 欄位 | 型別 | 說明 |
| --- | --- | --- |
| `fills` | object | 依日期分組的成交紀錄，格式為 `{"YYYY-MM-DD": [{id, side, qty, price, amount, fee, tax, time, session}]}`，其中 `side` 為 `"buy"` 或 `"sell"`。建議保留最近 30 個交易日。 |
| `error` | object | 錯誤資訊 `{code, kind, message}`。`kind` 為 `network`、`auth`、`config`、`permission`、`internal` 之一。 |
| `warnings` | array | 提醒項目 `[{id, kind, message}]`（最多 20 筆），例如 `kind` 為 `margin`（融資）或 `short`（融券）。畫面會顯示這些項目，但不會計入持股與市值。 |
| `disclaimer` | string | 來源程式附帶的免責說明。儀表板接受但不儲存、不顯示（畫面一律顯示自己的固定說明）。 |
| `tradeDate` | string | 資料對應的交易日（`YYYY-MM-DD`）。 |
| `vendorVersion` | string | 來源程式所使用的券商套件版本。儀表板接受但不儲存。 |
| `program` | object | 來源程式自身資訊 `{version, hash}`。 |

### 格式規則

- 同步失敗時，`positions` 與 `fills` 必須保留上一次成功的內容，只更新 `status`、`attemptAt` 與 `error`。
- 檔案內不可以包含帳號、姓名、身分證字號或任何登入資訊。儀表板解析時會直接丟掉不認得的欄位，不會顯示也不會儲存。
- `state.json` 不包含成本欄位，成本由儀表板另行推算（見第 6 節）。

### 完整範例

```json
{
  "schema": 1,
  "source": "mybroker",
  "status": "ok",
  "tradeDate": "2026-04-15",
  "attemptAt": "2026-04-15T13:40:00+08:00",
  "lastSuccessAt": "2026-04-15T13:40:00+08:00",
  "positions": [
    {
      "id": "0050",
      "name": "台灣50",
      "shares": 1500,
      "sharesYesterday": 1500,
      "refPrice": 188.5
    },
    {
      "id": "2330",
      "name": "台積電",
      "shares": 2000,
      "sharesYesterday": 1000,
      "refPrice": 920
    }
  ],
  "fills": {
    "2026-04-15": [
      {
        "id": "2330",
        "side": "buy",
        "qty": 1000,
        "price": 920,
        "amount": 920000,
        "fee": 1311,
        "tax": 0,
        "time": "09:15:22",
        "session": "regular"
      }
    ]
  },
  "warnings": [],
  "program": {
    "version": "1.0.0",
    "hash": "sha256:0123456789abcdef"
  }
}
```

## 4. 設定來源

在專案根目錄建立 `broker-sources.json`（已被 `.gitignore` 忽略），完整結構可參考同目錄下的 `broker-sources.example.json`。

### 來源欄位說明

| 欄位 | 必要 | 說明 |
| --- | --- | --- |
| `id` | 是 | 來源代號，必須和 `state.json` 的 `source` 一致。 |
| `label` | 否 | 畫面上顯示的來源名稱（最多 20 字，沒填時顯示「券商」）。畫面只會顯示 `label`，不會顯示 `id`，建議填「主要券商」這類名稱，避免截圖時透露實際使用的券商。 |
| `enabled` | 否 | 是否啟用這個來源，預設 `true`。 |
| `fetch` | 是 | 取得 `state.json` 的方式，只支援 `ssh` 與 `file`。 |
| `trigger` | 否 | 立即同步按鈕的設定。沒填時畫面不顯示按鈕。 |
| `minIntervalSec` | 否 | 預設 `60`。打開持股頁時，距離上次拉取超過這個秒數才會再次拉取；拉取在背景進行，畫面會先顯示快取內容。 |
| `staleAfterMin` | 否 | 預設 `{ "market": 30, "offHours": 1440 }`。盤中（9:00–13:35）超過 `market` 分鐘沒成功，或盤後超過 `offHours` 分鐘（週末不計）沒成功，畫面就會標示資料偏舊。 |

以下為單一來源設定的欄位範例：

```json
{
  "id": "mybroker",
  "label": "主要券商",
  "enabled": true,
  "minIntervalSec": 60,
  "staleAfterMin": {
    "market": 30,
    "offHours": 1440
  },
  "fetch": {
    "type": "ssh",
    "hosts": ["sync-pc.local", "192.168.1.50"],
    "user": "syncuser",
    "port": 22,
    "identityFile": "~/.ssh/mybroker_pull",
    "timeoutSec": 10
  },
  "trigger": {
    "type": "ssh",
    "identityFile": "~/.ssh/mybroker_trigger",
    "cooldownSec": 120,
    "waitSec": 90
  }
}
```

### fetch 模式

為了縮小攻擊面，儀表板刻意不支援執行任意本機指令，也不支援抓取任意網址，`fetch` 只提供以下兩種方式：

1. **`ssh`**：
   - 欄位：`hosts`（1～4 個主機位址，會依序嘗試）、`user`、`port`、`identityFile`、`timeoutSec`（預設 `10`，為整體逾時秒數）。
   - 儀表板連線時不會傳送任何遠端指令，只讀取標準輸出（stdout）。
   - 執行 SSH 時會固定加上 `-F /dev/null`（不讀取你的 SSH 設定檔）、`BatchMode`、`IdentitiesOnly`、`StrictHostKeyChecking=yes`，並關閉所有轉送功能。
   - 因為啟用了 `StrictHostKeyChecking=yes`，遠端主機金鑰必須先存在本機 `known_hosts` 中（可先手動 `ssh` 連線一次完成記錄）。
2. **`file`**：
   - 欄位：`path`（本機檔案路徑，支援 `~` 展開）。
   - 適合來源程式與儀表板跑在同一台電腦的情境。

### 遠端受限金鑰設定

建議為拉取資料建立一把專用金鑰，不要與其他用途共用：

```bash
ssh-keygen -t ed25519 -f ~/.ssh/mybroker_pull -N ""
```

在來源程式所在電腦的 `authorized_keys` 中，使用 `restrict,command="..."` 把這把金鑰限制成只能輸出 `state.json`：

- Linux / macOS：

```text
restrict,command="cat /home/syncuser/broker-sync/out/state.json" ssh-ed25519 AAAA...
```

- Windows OpenSSH：

```text
restrict,command="type C:\broker-sync\out\state.json" ssh-ed25519 AAAA...
```

> 注意：在 Windows 上，如果登入帳號屬於系統管理員群組，OpenSSH 會讀取 `C:\ProgramData\ssh\administrators_authorized_keys`，而不是使用者目錄下的 `authorized_keys`。該檔案的存取權限只能保留給 `Administrators` 與 `SYSTEM`。

### trigger（立即同步按鈕）

設定 `trigger` 後，持股頁會顯示該來源的立即同步按鈕；沒有設定 `trigger` 的來源不會顯示按鈕。

- 只支援 `type: "ssh"`，使用另一把獨立的受限金鑰（`identityFile`）連線到 `fetch` 的同一組 `hosts`。
- 儀表板連線時不傳遞任何參數，遠端在 `authorized_keys` 固定成觸發來源程式再跑一次：
  - Linux：

```text
restrict,command="systemctl --user start mybroker-sync.service" ssh-ed25519 AAAA...
```

  - Windows：

```text
restrict,command="schtasks /run /tn MyBroker-Sync" ssh-ed25519 AAAA...
```

- `cooldownSec`（預設 `120`）：按下按鈕後，在這段秒數內不能再次觸發。
- `waitSec`（預設 `90`）：觸發後會在這段時間內每 10 秒重新拉取一次，直到 `state.json` 的 `attemptAt` 比按下的時間新為止。
- 來源程式本身仍應自行實作最短執行間隔與每日呼叫次數上限；按鈕只是請求來源程式照原本的規則再跑一次。
- 對應的本機 API 為 `POST /api/broker-sources/<id>/sync`，只接受本機 `Host`、只接受 `POST` 方法，且請求必須帶有 `X-TW-Deck: 1` 標頭。

## 5. 寫一個來源程式

### 實作原則

- **只做查詢，不做下單**：來源程式只呼叫券商的庫存與成交查詢功能，不要在同一支程式裡放入任何下單能力。建議做成沒有輸入通道、只負責定時輸出檔案的小程式。
- **機密留在來源端**：帳號、密碼、憑證與 API 金鑰只放在執行來源程式的那台電腦，不要寫進 `broker-sources.json`、不要輸出到 `state.json`，也不要提交進 git。
- **失敗時保留舊資料**：查詢失敗時保留上一份成功的 `positions` 與 `fills`，只更新 `status`、`attemptAt` 與 `error`。
- **認證錯誤停止重試**：遇到密碼錯誤、憑證失效或 API 權限被停用這類錯誤，建議將 `status` 設為 `disabled` 並停止自動重試，避免連續失敗導致帳號被鎖定，待使用者處理完後再手動解除。
- **錯誤訊息給人看**：`error.message` 應寫成清楚的中文說明，直接告訴使用者要去哪裡檢查或處理，不要直接貼券商 API 回傳的原始錯誤字串。
- **原子寫入**：先將完整 JSON 寫入暫存檔，再用 rename 覆蓋正式的 `state.json`，避免儀表板剛好讀到寫一半的檔案。

### 最小範例腳本（Node.js 18+，無相依套件）

以下範例不依賴任何券商套件，讀取同目錄的 `positions.csv`（欄位為 `id,shares,name`）並輸出 `state.json`。若讀不到 CSV，會保留既有 `state.json` 的 `positions` 並回報 `config` 錯誤：

```js
import { readFileSync, writeFileSync, renameSync } from 'node:fs';

const CSV_PATH = 'positions.csv';
const OUT_PATH = 'state.json';

const taipeiNow = () =>
  new Date(Date.now() + 8 * 3600_000).toISOString().replace(/\.\d{3}Z$/, '+08:00');

function readPrev() {
  try { return JSON.parse(readFileSync(OUT_PATH, 'utf8')); } catch { return null; }
}

function parseCsv(text) {
  return text.trim().split(/\r?\n/).slice(1).filter(Boolean).map((line) => {
    const [id, shares, name] = line.split(',').map((s) => s.trim());
    return name ? { id, shares: Number(shares), name } : { id, shares: Number(shares) };
  });
}

const attemptAt = taipeiNow();
const prev = readPrev();
let state;

try {
  const positions = parseCsv(readFileSync(CSV_PATH, 'utf8'));
  state = {
    schema: 1,
    source: 'mybroker',
    status: 'ok',
    attemptAt,
    lastSuccessAt: attemptAt,
    positions,
  };
} catch {
  state = {
    schema: 1,
    source: 'mybroker',
    status: 'error',
    attemptAt,
    lastSuccessAt: prev?.lastSuccessAt ?? null,
    positions: Array.isArray(prev?.positions) ? prev.positions : [],
    ...(prev?.fills ? { fills: prev.fills } : {}),
    error: { code: 'CSV_NOT_FOUND', kind: 'config', message: '讀不到 positions.csv，請到來源電腦檢查檔案路徑與權限。' },
  };
}

writeFileSync(`${OUT_PATH}.tmp`, JSON.stringify(state, null, 2) + '\n', 'utf8');
renameSync(`${OUT_PATH}.tmp`, OUT_PATH);
```

## 6. 成本怎麼算

多數券商 API 的庫存查詢只回傳股數（不含原始成本），因此成本由儀表板在本機推算：

1. **建立成本基準檔 `portfolio.<id>-cost.json`**：
   - 格式與 `portfolio.json` 相同，每筆包含 `id`、`shares`、`cost`、`date`。
   - 每檔股票填一次起始成本，`date` 填這個成本基準對應的日期。
   - 成本基準檔裡的 `shares` 不會用來計算市值，只用來對帳驗證。
2. **累積本機成交帳本 `portfolio.<id>-ledger.json`**：
   - 每次拉到新的 `state.json`，儀表板會將裡面的 `fills` 依日期併入 `portfolio.<id>-ledger.json`；同一日期以最新拿到的資料為準。
3. **移動平均推算**：
   - 從成本基準檔出發，依時間順序套用該檔在基準日期**之後**的成交紀錄（基準日期是成本基準檔裡這檔最晚的 `date`；這檔每一筆都沒填 `date` 時，用整個檔案裡最晚的 `date`；整個檔案都沒有 `date` 時，帳本裡的成交全部都算）：
     - **買進**：總成本加上 `amount + fee`。如果該筆成交沒有 `fee`，會用公定費率 `0.1425%` 估算。
     - **賣出**：依賣出當時的平均成本扣掉對應股數的成本。
   - 推算到最後的股數如果和來源回報的 `shares` 一致，儀表板才會採用推算出的成本。
   - 如果股數對不上（例如漏了成交紀錄、發生配股或減資，或是還沒填成本基準），該檔會標示為「成本待確認」：股數和市值照常計算，但不會計入總成本與總損益。

其他計算規則：

- **同步之後才買的股票不用填成本**：成本基準檔沒有這檔、但帳本裡有完整的買進紀錄時，一樣能推算出成本。
- **成本基準檔格式錯誤**：這個來源的所有持股先標「成本待確認」，畫面會列出要修正的地方。
- **股數一律以來源為準**。
- **今日買進拆開顯示**：當天的買進成交會拆成獨立一筆，今日損益從買進價開始算。
- **已賣光標的**：成本基準檔裡有、但來源庫存已沒有的股票，會視為已賣光而不計入，畫面會提示可以從成本基準檔刪除。
- **與手動檔重疊的代號**：如果 `portfolio.json` 與同步來源同時有同一檔股票，儀表板會合併計算，並在畫面提示 `portfolio.json` 只需放其他券商的手動持股。提示旁有「改用券商資料」按鈕，見下面的〈在面板上填成本〉。
- **不會自動修改你的檔案**：儀表板不會自己改寫 `portfolio.json` 或 `portfolio.<id>-cost.json`。唯一的例外是你在「我的持股」面板上按下「儲存」或在確認框按「確定」的時候，而且寫入前一定會先把原檔備份成同名的 `.bak`。

### 在面板上填成本（只在本機）

不想手動改 JSON 時，可以直接在「我的持股」面板上處理：

- **填寫成本基準**：標成「成本待確認」的券商持股會列在面板上方。同一檔分幾次買就填幾批，每批有「日期」「股數」「每股成本」三個欄位，可以按「＋ 再加一批」或「刪除這批」。第一次填的時候，會預設一批，股數帶入來源回報的股數，日期是今天。按「儲存」後，成本基準檔裡這檔原有的紀錄會換成你填的各批（逐筆保留，不會合併）。已經有成本的股票按「✎ 編輯成本基準」也能修改，會帶出原本的各批。
- **日期一定要填**：儀表板只會套用「這檔最晚那一批日期之後」的成交帳本紀錄，所以每批都要填實際買進日。各批股數加總，就是最晚那天收盤後的持股。
- **股數比對**：輸入時會即時把各批股數加總，和來源回報的股數比對。對得上時顯示平均成本；對不上時會直接提示「差 N 股」，仍然可以儲存，但這檔會繼續標「成本待確認」。
- **不是在券商買的股票（現金增資認購、從別的帳戶轉入、贈與等）**：這些股票是直接撥進集保帳戶的，不會出現在券商的成交紀錄裡。券商 App 常把它們當成 0 元成本，所以平均成本會被拉低、未實現損益看起來偏高。來源也看不到這些股票的成本，所以要自己另外加一批：
  - 日期填股票撥入帳戶那天（看集保 e 存摺的異動明細，會寫「現增」「增資撥入」「轉入」等）。不要填得比之後真的有買賣的日子還晚，不然那幾筆成交會被略過。
  - 股數填撥入的股數。
  - 每股成本填實際付出的金額 ÷ 股數。現增就是繳款金額 ÷ 認購股數，通常等於現增發行價；贈與或轉入，則依你自己的取得成本判斷。
  - 例如原本在券商買了 2,000 股、每股 50 元，之後現增認購 300 股、每股 45 元，就填兩批：「買進日、2000、50」和「撥入日、300、45」。
  - 儀表板會對每一批都加上 0.1425% 的買進手續費。現增是直接繳給公司，其實沒有手續費，所以這批會多算一點（每 1 萬元約 14 元）。介意的話，可以把每股成本填成「發行價 ÷ 1.001425」。
- **除權事件提醒**：除了上面那種直接撥入的現增股，配股也會撥進集保帳戶、減資會讓股數變少。面板會用 FinMind 公開的股利政策、除權息結果與減資資料，找出持有期間（成本基準各批最早的日期起算，沒填日期看最近一年）碰到的現增除權、配股、減資，在那檔旁邊標出來並提示怎麼補：現增照上面的方式另外加一批；配股會算出「應配股數＝持股 × 配股率」供參考。股數對不上（成本待確認）的那檔會用醒目的樣式列出可能原因，差額和某個事件估算的股數相近時會直接指出來。資料來自本機的 `GET /api/corp-actions`（防護同 `/api/portfolio`），結果快取 12 小時；僅供參考，以公司公告和集保存摺為準。
- **改用券商資料**：處理和 `portfolio.json` 重複的那檔。按下後會先跳出確認框，列出會改的兩個檔案和每一批的內容。確定後會從 `portfolio.json` 刪掉這檔的所有紀錄，並把各批照原本的日期、股數、成本逐筆寫進成本基準檔，不會合併成一筆平均；原本沒填日期的那批用當天日期。
- **寫入方式**：先把原檔複製成 `.bak`（例如 `portfolio.json.bak`，只保留最近一次），再寫到暫存檔後改名，不會寫到一半。原檔格式有錯時不會寫入，會請你先手動修正。`.bak` 也在 `.gitignore` 裡。
- **防護**：寫入 API 是 `POST /api/broker-sources/<id>/cost` 和 `POST /api/broker-sources/<id>/adopt`，和「立即同步」一樣只接受本機 `Host`、要帶 `X-TW-Deck: 1` 標頭、`Origin` 有帶時必須是本機，另外要求 `Content-Type: application/json`、內容不超過 8 KB，並逐一驗證欄位（代號格式；每批股數為正整數、成本為正數、日期必填、格式正確且不晚於今天；一檔最多 50 批）。`<id>` 必須是 `broker-sources.json` 裡啟用的來源，股票代號也必須在那個來源目前的庫存裡。
- GitHub Pages 靜態版沒有「我的持股」面板，也沒有這些 API。
- 這些本機檔案（`portfolio.source-<id>.json`、`portfolio.<id>-cost.json`、`portfolio.<id>-ledger.json` 等）都已涵蓋在 `.gitignore` 的 `portfolio*.json` 規則中。

### 已領股利怎麼估算（只在本機）

「我的持股」的〈股利與真實報酬〉會估算持有期間已領的現金股利，加上價差損益算出含息總報酬：

- 每檔的持股時間線：成本基準檔各批的日期與股數，加上成本基準日之後成交帳本的買進（加）與賣出（減），規則和上面推算成本相同。手動持股（`portfolio.json`）則用各批的日期與股數。
- 每次除息（FinMind 股利政策的現金股利除息交易日），用除息交易日**前一天收盤後**的持股 × 每股現金股利（盈餘＋公積）。除息當天才買的不算，除息前就賣掉的也不算。
- 單次股利 ≥ 2 萬元時扣二代健保補充保費 2.11%（`lib/dividends.mjs` 的 `NHI_RATE`、`NHI_THRESHOLD`），未扣匯費。已除息、還沒發放的也算進去，提示裡會標「待發放」。
- 沒有日期的批次無法判斷除息時是否已持有：整檔都沒有日期標「股利無法估算」；部分沒有日期時只算有日期的部分並標 `*`。想讓股利估得準，各批都要填日期（現增、轉入的那批填撥入日）。
- 配股、現增不另外推算股數：以你填的各批為準。各批與成交合計的股數和券商回報對不上時，那檔也會標 `*`。
- 資料來自本機的 `GET /api/dividends`（防護同 `/api/portfolio`），成交帳本不會送到前端。

## 7. 畫面上的狀態

| 樣式 | 顯示文字 | 代表意義 |
| --- | --- | --- |
| 綠點 | `<label>同步 13:40` | 同步正常。 |
| 黃點 | `<label>資料是 12/02 15:00 的` | 資料超過 `staleAfterMin` 門檻，偏舊。 |
| 黃框 | `同步暫時失敗（網路），會自動重試，最後成功 …` | `status` 為 `error`。 |
| 紅框 | `同步失敗：<錯誤類型>（code）` ＋ `error.message` | `status` 為 `disabled`。錯誤類型依 `error.kind` 對應：`config` 顯示「連線設定錯誤」、`auth` 顯示「登入被拒」、`permission` 顯示「API 權限無法使用」。 |
| 紅框 | `同步程式已停止` | `status` 為 `blocked`。 |
| 紅框 | `資料格式不對，這次的資料沒有採用` | `schema` 不符、`source` 不一致或欄位驗證失敗，會沿用上一份有效資料。 |
| 灰框 | `無法連到<label>的來源，顯示的是上次取得的資料（時間）` | `ssh` 無法連線，或指定的本機檔案不存在。 |
| 灰點 | `尚未取得<label>持股` | 從未成功同步過，目前只顯示手動持股。 |

畫面規則補充：

- 頁面上永遠會顯示「僅供參考，以證交所和櫃買中心的資料為準」。
- 拿不到新資料時，畫面會保留並顯示最後一次成功的資料與時間，不會清空列表，也不會改用手動檔頂替。
- `disabled` 與 `blocked` 狀態的解除方式由來源程式自行決定（例如提供 `--reset` 參數，在來源程式所在電腦上手動執行）。
- 持股表格每一列都會顯示來源小標籤（「手動」或該來源的 `label`）；無法確認成本的標的，成本欄位會顯示「待確認」。

## 8. 安全與隱私

- **只在自己的電腦間傳輸**：持股資料只透過 `ssh` 在你自己的電腦之間傳遞（建議走區網，或透過 Tailscale 這類私有 VPN），不要透過雲端硬碟、第三方服務或 GitHub 傳送持股檔案。
- **本機防護**：儀表板伺服器只監聽 `127.0.0.1`，`/api/portfolio` 會檢查 `Host` 標頭以防範 DNS rebinding 攻擊。
- **靜態建置隔離**：發布到 GitHub Pages 的靜態版本不會載入同步模組；建置流程會掃描輸出目錄，只要發現持股或同步資料，建置就會直接失敗。
- **快取權限**：本機快取檔（`portfolio.source-<id>.json`）與成交帳本會以 `600` 權限儲存。
- **不信任來源的內容**：儀表板只保留這份文件列出的欄位，字串有長度上限，畫面上一律跳脫 HTML。

## 9. 券商合約提醒

許多券商的 API 使用同意書會規定「串接 API 的程式若有異動，必須事先通知或重新審核」。請務必自行確認你所屬券商的合約條款。

將來源程式與儀表板拆成兩個獨立元件，讓台股戰情室本身的更新與修改不會動到券商端串接程式，較容易符合券商對程式異動的管理要求。

## 10. 疑難排解

- **格式版本不支援**：檢查 `state.json` 的 `schema` 是否為整數 `1`（不能是字串 `"1"` 或其他版本號）。
- **`source` 不一致**：確認 `state.json` 的 `source` 與 `broker-sources.json` 對應項目的 `id` 完全相同（且只含小寫英數字與 `-`）。
- **SSH 連不上**：先在本機終端機用同一把金鑰手動測試連線：
  ```bash
  ssh -i ~/.ssh/mybroker_pull -o IdentitiesOnly=yes syncuser@sync-pc.local
  ```
  設定正確時應該會直接印出 `state.json` 的內容後結束連線。如果出現 `Host key verification failed`，代表遠端主機金鑰還沒寫進本機的 `known_hosts`，請先完成主機金鑰驗證再重試。
- **資料偏舊**：到執行來源程式的那台電腦檢查排程（如 systemd timer、cron 或 Windows 工作排程器）是否正常運作，並確認 `state.json` 的 `attemptAt` 與 `lastSuccessAt` 有沒有更新。
- **成本一直待確認**：檢查 `portfolio.<id>-cost.json` 的 `date`、`shares` 是否正確，以及 `portfolio.<id>-ledger.json` 是否缺少某幾天的成交紀錄，或是近期有配股、減資尚未調整基準。
- **立即同步跑完沒更新**：多半是來源程式因距離上次執行時間太短，或已達到每日執行次數上限而主動跳過；請查看來源程式的執行紀錄。
