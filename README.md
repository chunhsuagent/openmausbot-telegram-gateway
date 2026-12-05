# Unofficial Telegram gateway for OpenMausBot 0.1.184

Adapted from closed PR https://github.com/milind-soni/OpenMausBot/pull/110 (never merged).
Each process is locked to one Telegram account, one bot token, and one harness bot.
The gateway talks to OpenMaus on loopback (`OMB_SERVER_URL`, default `http://127.0.0.1:8799`). Nothing in this repository is published for you.

## 設定

```bash
cp .env.example .env
cp bots.example.csv bots.csv
```

`.env` 與 `bots.csv` 都不進 git。`.env` 放這台機器的路徑、服務帳號、OpenMaus 位址，以及選擇性的圖床。Token 只放在 `bots.csv`。`node refresh.js` 會把每一列寫進 `$OMB_DATA_DIR/telegram-bots/<instance>.env`（mode 600），並安裝 systemd template。

| 變數 | 用途 |
|---|---|
| `OMB_SERVICE_USER` / `OMB_SERVICE_HOME` | systemd 的使用者和家目錄。空白則用執行 `refresh.js` 的帳號 |
| `OMB_GATEWAY_DIR` / `OMB_NODE_BIN` | 這個專案的路徑，以及要用的 `node` |
| `OMB_DATA_DIR` | OpenMaus 資料目錄。空白則是 `~/.openmausbot` |
| `OMB_SERVER_URL` | harness API。空白則是 `http://127.0.0.1:8799` |
| `OMB_IMAGE_PUBLISH_DIR` / `OMB_IMAGE_PUBLIC_BASE` | 兩者都有才把本機圖嵌成 https。缺一則改走 `sendPhoto` |
| `OMB_IMAGE_COMPOSE_DEST` / `OMB_IMAGE_TRAEFIK_DEST` | 有填才把 `deploy/image-host/*.in` 渲染到那兩個路徑 |

`bots.csv` 欄位：`instance`、`harness_bot`（名稱或 id）、`allow_username`（必填）、`state_path`、`replaces`、`token`。同一 token 或同一個 harness bot 不能出現兩次，否則 `getUpdates` 會互搶。`replaces` 用來關掉舊的單 bot unit。

改完執行：

```bash
node refresh.js
```

沒有改過的列不會重啟。`.env` 若改變已安裝的 unit，正在跑的 instance 會重啟。

## 行為

- 只接受 `allow_username` 的私人聊天。
- 同一個聊天要送給 OpenMaus 的文字和附件會先等 0.3 秒。這 0.3 秒內接著來的訊息併成同一則再送，所以轉發時另外打的附註不會變成兩次提問。指令（`/stop`、`/start`、`/bots`）不等這 0.3 秒。編輯還在等待的那則會換成新內容並立刻送出。已經送出之後才編輯，會立刻再送一則，開頭是「（編輯過的訊息）」。OpenMaus 沒有改寫舊的使用者訊息，所以那則修正是新的一則。
- 同一則 OpenMausBot `assistant_text` 在 Telegram 只佔一則，串流用 `editMessageText` 原地更新。
- 內文走 Bot API 10.1 **`sendRichMessage` / `editMessageText.rich_message`**（[Rich Message Formatting](https://core.telegram.org/bots/api#rich-message-formatting-options)）。`sendRichMessage` 失敗才退回 `parse_mode=HTML`。
- 有設定圖床時，回覆裡的本機圖片會複製到 `OMB_IMAGE_PUBLISH_DIR`，檔名是內容雜湊，再嵌成 `OMB_IMAGE_PUBLIC_BASE/<雜湊>.jpg`。來源必須在 `OMB_DATA_DIR` 裡，且是 10MB 以內的 jpg／png／gif／webp。progressive JPEG 會先轉成 baseline。圖床寫不進去，或沒有設定圖床時，改用 `sendPhoto`。`![說明](/絕對路徑)` 以及單獨包成反引號的本機圖片路徑都會嵌在原位。程式碼區塊裡的路徑維持文字。
- 已經收完的 mermaid 程式碼區塊會在本機畫成 PNG，再嵌回原本那段文字的位置。還沒寫完的區塊維持原始碼，下一則編輯才替換。畫失敗就留下原始碼。第一次使用前執行 `sh mermaid/setup.sh`（`@mermaid-js/mermaid-cli` 與 Chromium 放在 `$OMB_DATA_DIR/mermaid`）。這台機器的 AppArmor 不允許無特權 user namespace，所以 `mermaid/puppeteer.json` 會帶 `--no-sandbox`。
- thinking／工具期間送 `sendChatAction typing`。
- 圖片、語音、音訊，以及 PDF／Office／純文字會下載。語音和音訊不論長短都用本機 Whisper 轉成文字再送出，因為 OpenMaus 的模型讀不了音檔；轉文字失敗時可按「直接送出音檔」。第一次使用前執行 `sh stt/setup.sh`（權重放在 `$OMB_DATA_DIR/stt`，預設模型 `large-v3-turbo`，約 1.6 GB 記憶體，可用 `OMB_STT_MODEL` 改）。執行緒數是 `OMB_STT_CPU_THREADS`，空白則為機器核心數減 2。
- 位置與即時位置只寫進 `telegram-context/<bot id>.json`。模型用 MCP `telegram` 的 `get_location` 讀。
- 有對到的 OpenMaus 訊息會帶 `replyToId`。助理回覆會 `reply` 回該則 Telegram 訊息。
- 照片若還留著 EXIF GPS，座標記在同一個脈絡檔。
- 助理回覆裡的 `<attached-file>`，或指向本機一般檔案的 Markdown 連結，會用 `sendDocument` 送回。目錄與其他非一般檔案只留在內文，不當成附件，也不發「沒送到」警告。允許的根目錄是 `OMB_FILE_ROOTS`（冒號分隔）。空白則是資料目錄與家目錄。

有些網路沒有到 `api.telegram.org` 的 IPv6 路由。`gateway.js` 會關掉 Node Happy Eyeballs 並優先 IPv4，避免 long poll 停在 `ETIMEDOUT`。

## 多對話（OpenMausBot 0.1.184）

一個 Telegram bot 仍只連一個 OpenMausBot 助理，但可以同時使用該助理的多個對話（thread）。

| 指令／動作 | 行為 |
|---|---|
| `/new [名稱]` | `POST /api/bots/:id/tasks {title, select:false}` 開一個獨立對話並設為目前對話。不會改變 OpenMausBot 介面裡選的對話 |
| `/sessions` | 按鈕列出最近 8 個自己的對話（不含封存、隊友交辦的對話）。✅ 目前、🏠 主對話、⏳ 執行中。選擇存在 state 檔，重啟後保留 |
| 直接打字 | 送進目前對話（`threadId` 一律明確帶上） |
| 回覆某則訊息 | 送回那則訊息所屬的對話，不論目前選哪個 |
| `/stop` | 回覆的對話 → 目前對話（若在執行）→ 唯一在執行的對話；多個在執行時出按鈕選。`interrupt` 帶 `threadId` |

- 每個對話有自己的串流泡泡與鎖，兩個對話同時回覆不會互相覆寫。非目前對話的回覆開頭會標 `〔對話名稱〕`。
- 每次送出前都用最新的 bot 清單確認對話仍屬於這個助理；不屬於的改送主對話並提示。
- 助理訊息附帶的圖片／檔案（`message.attachments`）用 OpenMausBot 的 `/api/threads/:t/messages/:m/file` 取出，圖片以 `sendPhoto` 顯示，其他用 `sendDocument`。
- 本機語音轉文字失敗時不會默默丟掉：出現「🔁 重試轉文字／📎 直接把音檔交給助理／✖️ 取消」。同一則一次只處理一個動作、最多重試 3 次、30 分鐘過期，送出後即刪除，連點不會重送。
- 核准卡片：一般工具權限與提問可在 Telegram 回答（帶 `threadId`）。會改設定的卡片（團隊設定、MCP、模型、技能、自動化、記憶、信任等 `*Request`）只顯示「拒絕」與選填的 `OMB_TELEGRAM_APP_URL` 連結，請回 OpenMausBot 核准；偽造的允許 callback 也會被擋。伺服器回 403 時提示回原介面處理。Gateway 不會偽造 `Origin` 或其他身分來繞過 OpenMausBot 的權限檢查。只有 OpenMausBot 真的存下、還沒回答的卡片才會送到 Telegram：完全存取（Full access）或連線範圍已自動核准的請求不會留下卡片，gateway 只記一行 `skipped …` 日誌，不再傳「🔐 … 想使用 …」。提問一律轉送；查卡片失敗時也照常轉送，避免漏掉要人處理的核准。

### 身分與網路

- `OMB_TELEGRAM_ALLOW_USER_ID`（建議）和／或 `OMB_TELEGRAM_ALLOW_USERNAME`，至少一個；兩者都設時都要符合。只接私人聊天，callback 也檢查身分。
- `OMB_SERVER_URL` 必須是 loopback。Gateway 自己不開任何連接埠，只往外連 Telegram 與本機 OpenMausBot。

### 免 root 安裝

```bash
sh deploy/install-user.sh --bot-id <OpenMausBot bot id> [--cron]
$EDITOR ~/.openmausbot/telegram-gateway/gateway.env   # token 與允許的帳號，mode 600
~/.openmausbot/telegram-gateway/run.sh check          # 唯讀檢查：設定、health、bot、對話、事件串流、getMe
~/.openmausbot/telegram-gateway/run.sh start
```

`run.sh` 用 `flock` 確保同一份設定只有一個 poller；沒有 token 不會啟動。`--cron` 加一筆 `@reboot`。

若改由 systemd 等外部程式執行 `run.sh foreground`（建議，主服務重啟或程序異常結束都會自動拉起），`status` 依 lock 判斷，會顯示 `running under another supervisor`；`start` 不會再啟動第二份，`stop` 會拒絕並提示改用該 supervisor 停止。`node gateway.js --check [--no-telegram]` 不送出任何訊息。

## Telegram 脈絡 MCP

在 OpenMaus 的 Plugins → MCP servers 貼上並啟用（名稱 `telegram`）。把下面兩個路徑換成 `.env` 裡的 `OMB_NODE_BIN` 與 `OMB_GATEWAY_DIR`：

```json
{
  "command": "/path/to/node",
  "args": ["/path/to/openmausbot-telegram-gateway/telegram-mcp.js"]
}
```

stdio，一行一個 JSON。環境變數不要用 `OMB_` 開頭，那是 OpenMaus 的保留字；資料目錄不是預設位置時才設 `TELEGRAM_CONTEXT_DIR`。貼上的伺服器預設是關的，Test 看到 `get_location`、`list_photo_locations`、`read_photo_exif` 後再打開。

## 目錄

- `gateway.js`、`refresh.js`、`telegram-mcp.js`：三個進入點。
- `src/`：訊息、媒體、圖床、語音的程式與測試。
- `stt/`：本機 Whisper worker。權重不在這裡。
- `mermaid/`：本機 Mermaid 的設定與安裝腳本。Chromium 不在這裡。
- `deploy/`：systemd template，以及選擇性的圖床。

## 圖床

`deploy/image-host/nginx.conf` 只回應 32 位雜湊檔名，目錄不列出檔案。`compose.yml.in` 與 `omb-img.yml.in` 是模板。`refresh.js` 在目的路徑有填、且圖床變數齊全時才寫出檔案。compose 內容有變才會 `docker compose up -d`。把 `nginx.conf` 放在 compose 檔旁邊。

## 測試

`gateway.e2e.test.js` 會用本機假的 Telegram API（`OMB_TELEGRAM_API_BASE`，只接受 https 或 loopback）與假的 OpenMausBot 跑完整 gateway。

```bash
npm test
```
