# dsh-stream-cards

[DeepSeek Harness (dsh)](https://github.com/deepseek-ai/deepseek-harness) 外掛：讓日常閒聊變成「卡片串流」。

每一則新訊息都當成一張**獨立卡片**來回答，前面的卡片不會塞進 context，不浪費 token，也不會讓模型被前面無關的話題帶偏。真正的長期專案 Session 照舊用預設模式，完整保留歷史。

想留的卡片用 `/keep` 存成 Markdown 筆記。其他的卡片沒有被刪掉，還在 Session log 裡，只是模型看不到。

```
卡片 1：「為什麼硬碟不是 256？」      ──┐
卡片 2：「遊隼俯衝多快？」             ──┤ 模型看到的只有：
卡片 3：「幫我加日曆」                 ──┘ [邊界提示] + 卡片 3
                                         （畫面上三張都還在）
```

## 怎麼運作

- Session 開了 stream mode 之後，每個由人類訊息開啟的 turn，在**第一個 step** 開始前，外掛會把 system prompt 之後的所有舊內容，在 model-visible surface 上替換成一則簡短的邊界提示（`surfaceOp: replace`）。這跟 DSH 自己的 compaction 用的是同一個機制，只是不呼叫 LLM 做摘要，所以不花錢。
- **什麼都沒刪。** 人類看到的 transcript 和 Session log 保留每一張卡片；被取代的只有模型看到的那一層。
- 同一張卡片裡的 tool 呼叫（多個 step）會保留完整 context，只有「新卡片」才會切斷。
- runtime context（工作目錄、時間等資訊）會在新卡片自動重新送出，不會遺失。
- 模式選擇和 `/keep` 的紀錄都寫進 Session log（ignorable plugin record），所以重開程式、resume、fork 都會記得。

## 指令

| 指令 | 作用 |
|---|---|
| `/stream on` | 這個 Session 開啟卡片模式，從下一則訊息開始生效 |
| `/stream off` | 關閉。**最新那張卡片會留在 context**，可以直接接著聊，變成一般的對話串 |
| `/stream` | 顯示目前的模式 |
| `/cards` | 列出這個 Session 最近的卡片（1 = 最新），已保存的標 ★ |
| `/keep` | 把最新一張已回答的卡片存成 Markdown |
| `/keep 3` | 存第 3 新的卡片 |

建議用法：開一個固定的「日常」Session 打 `/stream on`，所有零碎問題都丟這裡；專案照常各自開 Session。

## 安裝

需要 dsh `0.2.3-alpha.2` 以上（`0.2.x`）。

從 GitHub 安裝（`lib/` 已經 build 好放在 repo 裡，不需要 build 權限）：

```sh
dsh plugin --profile web add github:poopro/-2233344
```

或從打包好的 tarball：

```sh
dsh plugin --profile web add ./dsh-stream-cards-0.1.0.tgz
```

`--profile` 換成你平常用的 profile。安裝時 pnpm 會警告 `missing peer @deepseek-ai/...`，這是正常的：這些套件由 dsh 本身提供。

確認有載入：

```sh
dsh --profile web --dump-config   # 最後應該有一段 "# == dsh-stream-cards"
```

## 設定

在 `$DSH_HOME/profiles/<profile>/cordis.patch.yml`（沒設定 `DSH_HOME` 的話是 `~/.dsh`）覆寫這一列。

**注意：** 這個檔案預設內容是 `[]`，要把 `[]` 那行**換掉**，不要接在它後面，不然 YAML 會解析失敗。

```yaml
- id: dsh-stream-cards
  config:
    # 沒有用 /stream 指定過的 Session 是否預設開啟卡片模式
    defaultOn: false
    # /keep 存檔的資料夾，~ 代表家目錄
    vaultDir: '~/dsh-stream-vault'
```

patch 會整個取代 `config`，所以要寫出所有你想改的欄位。

| 欄位 | 預設 | 說明 |
|---|---|---|
| `defaultOn` | `false` | 新 Session 預設是否為卡片模式 |
| `vaultDir` | `~/dsh-stream-vault` | `/keep` 的存檔位置，例如 `C:\vault of mods\stream` |
| `boundaryText` | （英文提示） | 取代舊卡片的那則模型提示 |
| `maxCards` | `200` | 每個 Session 記住幾張卡片給 `/cards`、`/keep` 用 |
| `listLimit` | `10` | `/cards` 列出幾張 |

設定錯誤（打錯欄位名、型別不對）會在載入時直接報錯，不會默默忽略。

## 存檔格式

`/keep` 產生的檔名像 `2026-11-28_1705_為什麼我的硬碟不是-256.md`：

```markdown
---
source: dsh-stream-cards
session: "session-…"
time: "2026-11-28T17:05:00+08:00"
---

# 為什麼我的硬碟不是 256?

## Q

為什麼我的硬碟不是 256?

## A

…
```

同一張卡片存兩次會產生 `-2` 結尾的新檔案，不會覆蓋舊的。

## 已知限制

- dsh 還在 developer preview，API 隨時可能改。這版是在 `0.2.3-alpha.2` 上測試的。
- 目前畫面上不會特別標示哪些卡片已經被隱藏，所有卡片看起來都像普通對話。卡片式的 UI 是下一步。
- 還沒有自動過期清理。日常 Session 會一直長大，但因為模型只看得到最新一張卡片，token 不會跟著變多。
- `/stream on` 是以 Session 為單位，不會自動依照工作目錄切換。

## 開發

測試需要放在 dsh 的原始碼 checkout 裡跑，才能用到真正的 agent loop、Session 和指令系統（只有模型是 mock）：

```sh
git clone https://github.com/deepseek-ai/deepseek-harness.git
cd deepseek-harness && pnpm install
git clone https://github.com/poopro/-2233344.git local/dsh-stream-cards

npx vitest run --config local/dsh-stream-cards/vitest.config.ts       # 測試
node_modules/.bin/tsc -p local/dsh-stream-cards/tsconfig.dev.json     # 型別檢查（忽略 vendor/ 的錯誤）
node local/dsh-stream-cards/scripts/build.mjs                         # 產生 lib/
```

`src/cards.ts` 是純邏輯（fold、存檔格式），不依賴 dsh 的 runtime，之後要做 OpenCode 或 Hermes 的版本可以直接重用。

## License

MIT
