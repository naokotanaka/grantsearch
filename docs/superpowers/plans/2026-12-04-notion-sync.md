# 助成金の一覧を Notion で扱えるようにする Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** grantsearch の助成金を Notion のデータベースに写し、人の入力（判定・理由・確かめた値・メモ）を Notion で行い、その入力を SQLite にも写して一覧（HTML）に反映する。

**Architecture:** `src/notion/` に Notion の API の薄い層（`NotionApi`）・欄の対応（`schema.ts`・`mapping.ts`）・行き来（`sync.ts`）を置く。人の入力は SQLite の新しいテーブル `human_inputs` に写し、名古屋市限定など自動で外した行は `auto_exclusions` に記録する。検索の前に Notion → SQLite、検索の後に SQLite → Notion。毎日1回 Notion → SQLite とレポートの作り直し。

**Tech Stack:** TypeScript（strict）、Node、better-sqlite3、axios、node-cron、Vitest。Notion REST API（`Notion-Version: 2022-06-28`、SDK は入れない）。

**Spec:** `docs/2026-12-04-notion-sync-design.md`

## Global Constraints

- 利用者が見る文字（ログ・HTML・Notion の欄名・コミットメッセージ）は日本語。識別子は英語
- `NOTION_TOKEN` か `NOTION_DATABASE_ID` が無いときは Notion の処理を全部飛ばし、今までどおり動く
- Notion の処理が失敗しても検索とレポートは止めない。失敗は `logSearch(db, "notion:<処理名>", 0, message)` に残す
- Notion の API は平均 3 回/秒まで。呼び出しの間を 350ms 以上空け、429 は `Retry-After` 秒待って最大3回やり直す
- grantsearch は Notion の「人が書く欄」を書き換えない。例外は (1) ページ作成時の初期値 (2) まとめたときに残る側の**空の欄**へ移す値 の2つだけ
- `memo`・`human_judgment`・`manual_url` を書き換えるのは `updateMemo`・`updateHumanJudgment`・`updateManualUrl` だけ（CLAUDE.md の決まり）
- Notion の欄名は `src/notion/schema.ts` の定数だけに書く（ほかのファイルに欄名の文字列を書かない）
- 「今日」は日本時間で決める（本番の社内サーバーの時計は UTC）
- 依存は増やさない（axios で Notion の API を呼ぶ）

## Review Focus

- Notion のページを人が削除・アーカイブした行：SQLite の人の入力は残り、ページを作り直さず、その行には書き込まない（Task 6・7 にテスト）
- 年の無い確かめた締切（「1/31(金)」「1月末」）：区分には使わず表示だけ（Task 2 にテスト）
- 日本時間の 0:00〜9:00（UTC では前日）に締切当日の行を判定：当日はまだ🟢今募集中（Task 2 にテスト）
- まとめられた側にだけ確かめた値があり、残る側が空：残る側に移り、残る側にある値は上書きしない。「関係ない」と理由は移さない（Task 7 にテスト）
- Notion で判定やメモを空にした：SQLite も空になる（Task 6 にテスト）

---

### Task 0: 手元のテストを動く状態にする

手元の better-sqlite3 が Node のバージョンと合わず、DB を使うテスト3件が `NODE_MODULE_VERSION 127 / 137` で落ちている。以後の Task は DB のテストを書くので、先に直す。

- [ ] **Step 1:** `npm --prefix E:/nagaiku/systems/grantsearch rebuild better-sqlite3`
- [ ] **Step 2:** `npm --prefix E:/nagaiku/systems/grantsearch test` → 69件すべて PASS
- [ ] **Step 3:** コミットは無し（node_modules は git に入っていない）

---

### Task 1: 人の入力と自動除外を SQLite に持つ

**Files:**
- Create: `src/models/human-input.ts`
- Modify: `src/models/database.ts`（`initializeSchema` にテーブル2つ、関数を追加）
- Test: `tests/human-input-db.test.ts`

**Interfaces:**
- Produces:
  ```ts
  // src/models/human-input.ts
  export type ExcludeReason = "" | "団体の種類が違う" | "分野が違う" | "地域が違う";
  export const EXCLUDE_REASONS: ExcludeReason[]; // 空を除く3つ。画面とNotionの選択肢の正本
  export interface HumanInput {
    grantId: string;
    excludeReason: ExcludeReason;
    area: string;              // 地域（例: 名古屋市）
    confirmedDeadline: string; confirmedAmount: string; confirmedPeriod: string;
    confirmedPersonnel: string; confirmedHonorarium: string; confirmedRent: string;
    confirmedSource: string;   // URL
    confirmedAt: string;       // YYYY-MM-DD か空
    notionPageId: string;      // 空ならページ未作成
    notionArchived: boolean;   // 人がページを削除・アーカイブした
    notionInList: boolean;     // 最後に「今週の一覧」を ON で書いたか
  }
  export function emptyHumanInput(grantId: string): HumanInput;
  // src/models/database.ts
  export function getHumanInputs(db): Map<string, HumanInput>;
  export function saveHumanInput(db, input: HumanInput): void; // grant_id で INSERT OR REPLACE
  export interface AutoExclusion { grantId: string; reason: "地域が違う"; area: string; excludedAt: string }
  export function saveAutoExclusion(db, e: AutoExclusion): void; // grant_id で INSERT OR REPLACE
  export function getAutoExclusions(db): Map<string, AutoExclusion>;
  ```
- テーブル: `human_inputs`（`grant_id TEXT PRIMARY KEY` と上の各項目。真偽は INTEGER 0/1）、`auto_exclusions`（`grant_id TEXT PRIMARY KEY, reason, area, excluded_at`）

- [ ] **Step 1: 失敗するテストを書く**（`new Database(":memory:")` ＋ `initializeSchema`。`tests/supporter-trace.test.ts` の `memoryDb()` と同じ作り）
  - `saveHumanInput` した値が `getHumanInputs().get(id)` で同じ値で返る（`notionArchived: true`・`notionInList: true` を含む）
  - 同じ `grantId` で2回保存すると後の値になる（行は1つ）
  - `saveAutoExclusion({grantId:"x", reason:"地域が違う", area:"名古屋市", excludedAt:"2026-12-07"})` → `getAutoExclusions().get("x").area === "名古屋市"`
- [ ] **Step 2:** `npm test -- human-input-db` → FAIL（関数が無い）
- [ ] **Step 3:** 実装する
- [ ] **Step 4:** `npm test -- human-input-db` → PASS、`npm run build` が通る
- [ ] **Step 5:** コミット `feat: 人の入力（Notion から写す値）と自動除外を DB に持つ`

---

### Task 2: 確かめた締切で区分を決める

**Files:**
- Create: `src/reports/confirmed.ts`
- Test: `tests/confirmed.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export function todayJst(now?: Date): string;                     // "YYYY-MM-DD"（日本時間）
  export function parseConfirmedDeadline(text: string): string | null; // "YYYY-MM-DD"。年の無いものは null
  /** 確かめた締切が日付として読めて今日以降なら "募集中"。過ぎていたら null（AI の status を使う）。読めなければ null */
  export function confirmedStatus(input: HumanInput | undefined, today: string): "募集中" | null;
  /** 締切を過ぎた確かめた締切か（表示で「前回の締切」と書くため） */
  export function isPastConfirmedDeadline(input: HumanInput | undefined, today: string): boolean;
  ```
- 読める形: `2027/1/31`、`27/1/31(日)`（2桁の年は 2000 年代）、`2027年1月31日`、`令和9年1月31日`、`2027-01-31`。複数の日付があれば最後の日付

- [ ] **Step 1: 失敗するテストを書く**
  - `todayJst(new Date("2026-12-06T16:30:00Z")) === "2026-12-07"`（UTC では前日）
  - `parseConfirmedDeadline("27/1/31(日)") === "2027-01-31"`、`("2027年1月31日")`・`("令和9年1月31日")`・`("2027/1/31")` も同じ
  - `parseConfirmedDeadline("1/31(金)") === null`、`("1月末")` も null、`("")` も null
  - `parseConfirmedDeadline("2026/12/1〜2027/1/31") === "2027-01-31"`
  - `confirmedStatus({...confirmedDeadline:"2026/12/7"}, "2026-12-07") === "募集中"`（当日は募集中）
  - `confirmedStatus({...confirmedDeadline:"2026/12/6"}, "2026-12-07") === null`、`isPastConfirmedDeadline(同) === true`
  - `confirmedStatus({...confirmedDeadline:"1/31(金)"}, "2026-12-07") === null`、`isPastConfirmedDeadline(同) === false`
- [ ] **Step 2:** `npm test -- confirmed` → FAIL
- [ ] **Step 3:** 実装する
- [ ] **Step 4:** `npm test -- confirmed` → PASS
- [ ] **Step 5:** コミット `feat: 確かめた締切を日付として読み、区分を決める`

---

### Task 3: 自動で外した行を保存し、まとめた行の id を記録する

**Files:**
- Modify: `src/scrapers/scope-rules.ts`（`municipalityName` を追加）
- Modify: `src/scrapers/index.ts:251-270`（inScope の filter）と `:384-405`（保存）
- Modify: `src/enrich/ai-matcher.ts`（`MergeRecord` に `foldedId` を追加し、`merges.push` で入れる）
- Test: `tests/scope-rules.test.ts`、`tests/ai-matcher.test.ts`

**Interfaces:**
- Consumes: `saveAutoExclusion`（Task 1）
- Produces:
  ```ts
  export function municipalityName(organization: string): string; // "名古屋市社協" → "名古屋市"、"東郷町役場" → "東郷町"。取れなければ ""
  // MergeRecord に foldedId: string を追加（keptId と同じく Grant.id）
  // searchAllSources は、isOtherMunicipality で外した行を hidden=1 で upsert し、
  //   saveAutoExclusion({grantId, reason:"地域が違う", area: municipalityName(org), excludedAt: todayJst()}) する
  // searchAllSources の戻り値に { regionExcludedIds: string[]; merges: MergeRecord[] } を足す
  //   （戻り値を Grant[] から SearchOutcome = { grants: Grant[]; regionExcludedIds: string[]; merges: MergeRecord[] } に変え、呼び出し側を直す）
  ```
- `merge_log` テーブルは変えない（`foldedId` は検索の実行中だけ使う）

- [ ] **Step 1: 失敗するテストを書く**
  - `municipalityName("名古屋市社協") === "名古屋市"`、`("日進市 社会福祉協議会") === "日進市"`、`("東郷町役場") === "東郷町"`、`("瀬戸市子ども政策課") === "瀬戸市"`、`("愛知県") === ""`
  - ai-matcher の既存テストに、まとめた結果の `merges[0].foldedId` がまとめられた側の id であることを足す
- [ ] **Step 2:** `npm test -- scope-rules ai-matcher` → FAIL
- [ ] **Step 3:** 実装する。hidden=1 で保存するには、upsert（hidden=0 にする）のあとで `UPDATE grants SET hidden=1 WHERE id=?`。`hideGrantsNotIn` は result の id だけを残すので、順番は upsert(result) → upsert(regionExcluded) → hideGrantsNotIn(result の id) でよい
- [ ] **Step 4:** `npm test` → 全部 PASS、`npm run build` が通る
- [ ] **Step 5:** コミット `feat: ほかの市区町村の助成を「地域が違う」として DB に残す`

---

### Task 4: Notion の欄の定義と、値の変換

**Files:**
- Create: `src/notion/schema.ts`、`src/notion/mapping.ts`
- Test: `tests/notion-mapping.test.ts`

**Interfaces:**
- Consumes: `HumanInput`・`EXCLUDE_REASONS`（Task 1）、`AutoExclusion`（Task 1）
- Produces:
  ```ts
  // schema.ts — 欄名の正本。設計書の表と同じ名前
  export const PROP = {
    name: "名前", grantId: "grantsearch ID", organization: "助成元", region: "地域区分", status: "状態",
    deadlineAi: "締切（AI）", amountAi: "助成額（AI）", benefitType: "種別", periodAi: "助成期間（AI）",
    personnelAi: "人件費（AI）", honorariumAi: "謝金（AI）", rentAi: "家賃（AI）",
    targetProjects: "対象事業", expectedPeriod: "例年の募集時期", url: "公式ページ", source: "見つけた場所",
    autoExclude: "自動で外した理由", area: "地域", inList: "今週の一覧", lastUpdated: "最終更新",
    judgment: "判定", excludeReason: "関係ない理由",
    confirmedDeadline: "確かめた締切", confirmedAmount: "確かめた助成額", confirmedPeriod: "確かめた助成期間",
    confirmedPersonnel: "確かめた人件費", confirmedHonorarium: "確かめた謝金", confirmedRent: "確かめた家賃",
    confirmedSource: "確かめた出典", confirmedAt: "確かめた日", memo: "メモ",
    showDeadline: "締切", showAmount: "助成額", showPeriod: "助成期間",
    showPersonnel: "人件費", showHonorarium: "謝金", showRent: "家賃",
  } as const;
  /** データベース作成時の properties（種類・選択肢・数式）。Task 8 の notion-setup が使う */
  export function databaseProperties(): Record<string, unknown>;
  // mapping.ts
  export function systemProps(g: Grant, auto: AutoExclusion | undefined, area: string, inList: boolean): Record<string, unknown>;
  export function initialHumanProps(g: Grant): Record<string, unknown>; // 判定・メモ・確かめた出典(=manualUrl)
  export function humanPropsForEmpty(target: HumanInput, from: HumanInput, targetGrant: Grant, fromGrant: Grant): Record<string, unknown>; // Task 7 で使う
  export function pageToHumanInput(page: NotionPage): { grantId: string; judgment: HumanJudgment; memo: string; input: Omit<HumanInput, "notionArchived" | "notionInList"> };
  export interface NotionPage { id: string; archived?: boolean; in_trash?: boolean; properties: Record<string, any> }
  ```
- 数式（表示用の6欄）は「確かめた値が空なら AI の値、あれば `"✔ " + 確かめた値`」。セレクトの AI 欄は `format(prop(...))` で文字にする
- `地域` 欄は grantsearch が空のときだけ書く（`systemProps` には `area` が空でないときだけ入れ、Task 7 で「ページ側が空のときだけ」渡す）
- テキストは Notion の上限 2000 字で切る

- [ ] **Step 1: 失敗するテストを書く**
  - `systemProps(grant({...name:"A財団助成"}), undefined, "", true)` の `[PROP.name].title[0].text.content === "A財団助成"`、`[PROP.inList].checkbox === true`、人の欄（`PROP.judgment` など）のキーを含まない
  - `systemProps(g, {reason:"地域が違う", area:"名古屋市",...}, "名古屋市", false)` の `[PROP.autoExclude].select.name === "地域が違う"`
  - `initialHumanProps(grant({humanJudgment:"関係あり", memo:"m", manualUrl:"https://x/y.pdf"}))` が判定・メモ・確かめた出典を持つ
  - 固定の Notion ページ（JSON をテストに書く）を `pageToHumanInput` に通すと、各欄が `HumanInput` の各項目になる。判定が空のセレクト（`select: null`）は `""`、メモが空（`rich_text: []`）は `""`
  - 2001 字のメモは 2000 字で切られる
- [ ] **Step 2:** `npm test -- notion-mapping` → FAIL
- [ ] **Step 3:** 実装する
- [ ] **Step 4:** `npm test -- notion-mapping` → PASS
- [ ] **Step 5:** コミット `feat: Notion の欄の定義と、助成金との値の変換`

---

### Task 5: Notion の API の層

**Files:**
- Create: `src/notion/client.ts`
- Test: `tests/notion-client.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export interface NotionApi {
    queryAll(databaseId: string): Promise<NotionPage[]>;             // 100件ずつ next_cursor で全部。アーカイブ済みは返らない
    createPage(databaseId: string, properties: Record<string, unknown>): Promise<string>; // page id
    updatePage(pageId: string, properties: Record<string, unknown>): Promise<void>;
    archivePage(pageId: string): Promise<void>;
    appendParagraph(pageId: string, text: string, linkUrl?: string): Promise<void>;
    retrievePage(pageId: string): Promise<NotionPage>;
    createDatabase(parentPageId: string, title: string, properties: Record<string, unknown>): Promise<string>;
  }
  export function createNotionApi(token: string, http?: AxiosInstance, sleep?: (ms: number) => Promise<void>): NotionApi;
  export function notionConfig(): { token: string; databaseId: string } | null; // 環境変数が欠ければ null
  ```
- ヘッダ: `Authorization: Bearer <token>`、`Notion-Version: 2022-06-28`。呼び出しの間を 350ms 空ける。429 は `Retry-After`（秒）待って最大3回

- [ ] **Step 1: 失敗するテストを書く**（axios の代わりに、呼ばれた URL・body を記録する偽の `http` と、待った ms を記録する `sleep` を渡す）
  - `queryAll` が `next_cursor` をたどり、2ページ分（100件＋1件）を全部返す
  - 1回目 429（`Retry-After: 2`）→ 2回目 200 のとき、`sleep` に 2000 が渡り、結果が返る
  - 429 が4回続くとエラーになる
  - `notionConfig()` は `NOTION_TOKEN` が空なら null
- [ ] **Step 2:** `npm test -- notion-client` → FAIL
- [ ] **Step 3:** 実装する
- [ ] **Step 4:** `npm test -- notion-client` → PASS
- [ ] **Step 5:** コミット `feat: Notion の API を呼ぶ層（間隔・やり直し付き）`

---

### Task 6: Notion → SQLite（読み込み）

**Files:**
- Create: `src/notion/sync.ts`（`pullFromNotion`）
- Test: `tests/notion-sync.test.ts`

**Interfaces:**
- Consumes: `NotionApi`（Task 5）、`pageToHumanInput`（Task 4）、`getHumanInputs`・`saveHumanInput`（Task 1）、`updateMemo`・`updateHumanJudgment`・`updateManualUrl`
- Produces:
  ```ts
  export interface PullResult { read: number; changed: number; archived: number }
  export async function pullFromNotion(db: Database, api: NotionApi, databaseId: string): Promise<PullResult>;
  ```
- 動き:
  - `queryAll` の各ページの `grantsearch ID` で SQLite の行を探す。行が無いページは飛ばす（ログに名前を出す）
  - 人の欄を全部写す（空も写す）。判定 → `updateHumanJudgment`、メモ → `updateMemo`、確かめた出典 → `updateManualUrl`、それ以外 → `saveHumanInput`。`notionPageId` もここで入れる
  - SQLite で `notionPageId` があるのに `queryAll` に出てこない行は `notionArchived = true` にする。人の入力の値はそのまま残す
  - 値が変わらない行は書かない（`changed` に数えない）

- [ ] **Step 1: 失敗するテストを書く**（偽の `NotionApi` は固定のページ配列を返すだけ）
  - Notion で判定「関係あり」・確かめた締切「2027/1/31」 → SQLite の `human_judgment === "関係あり"`、`getHumanInputs().get(id).confirmedDeadline === "2027/1/31"`
  - SQLite のメモ「古い」、Notion のメモ空 → SQLite のメモも空
  - 確かめた出典 `https://a/b.pdf` → `manual_url === "https://a/b.pdf"`
  - SQLite に `notionPageId: "p1"`・判定「関係あり」があり、`queryAll` に p1 が無い → `notionArchived === true`、判定は「関係あり」のまま
  - `grantsearch ID` が SQLite に無いページ → エラーにならず `read` には数える
- [ ] **Step 2:** `npm test -- notion-sync` → FAIL
- [ ] **Step 3:** 実装する
- [ ] **Step 4:** `npm test -- notion-sync` → PASS
- [ ] **Step 5:** コミット `feat: Notion の人の入力を DB に写す`

---

### Task 7: SQLite → Notion（書き込み）と、まとめたときの移し替え

**Files:**
- Modify: `src/notion/sync.ts`（`pushToNotion` を追加）
- Create: `src/notion/merge.ts`（`mergeHumanInput`）
- Test: `tests/notion-sync.test.ts`、`tests/notion-merge.test.ts`

**Interfaces:**
- Consumes: Task 1・3・4・5 の関数、`MergeRecord.foldedId`（Task 3）
- Produces:
  ```ts
  /** folded の値を kept の空の欄にだけ移した HumanInput と、移した欄の名前。excludeReason は移さない */
  export function mergeHumanInput(kept: HumanInput, folded: HumanInput): { merged: HumanInput; filled: (keyof HumanInput)[] };
  export interface PushResult { created: number; updated: number; archived: number }
  export async function pushToNotion(db: Database, api: NotionApi, databaseId: string,
    run: { inListIds: string[]; regionExcludedIds: string[]; merges: MergeRecord[] }): Promise<PushResult>;
  ```
- 動き（この順）:
  1. まとめた組（`merges`）ごとに: SQLite で `mergeHumanInput(kept, folded)` を保存。まとめられた側のメモ・判定（「関係あり」のときだけ）は今の `adoptNewerRound` が SQLite に移しているので、ここでは `human_inputs` だけを扱う。まとめられた側にページがあれば、残る側のページの空の欄にだけ値を書き（`humanPropsForEmpty`）、残る側の本文に「まとめた行: <名前>」とまとめられた側のページへのリンクを1行足し、まとめられた側のページをアーカイブする
  2. 書く対象 = `inListIds` ∪ `regionExcludedIds` ∪ 判定が付いている行。`notionArchived` の行は飛ばす
  3. ページが無ければ `systemProps` ＋ `initialHumanProps` で作り、`notionPageId` を保存。あれば `systemProps` だけで更新（`地域` は SQLite の `area` が空でなく、ページの地域が空のときだけ）
  4. 対象外で `notionInList` が true の行は `今週の一覧` を OFF にする
  5. `notionInList` を保存する
- 1件の失敗で止めない。失敗した行の名前をログに出し、最後に件数を `logSearch(db, "notion:push", ...)` に残す

- [ ] **Step 1: 失敗するテストを書く**
  - `mergeHumanInput`：kept の確かめた締切が空・folded が「2027/1/31」→ merged は「2027/1/31」、`filled` に `confirmedDeadline`
  - `mergeHumanInput`：kept に「2027/2/28」、folded に「2027/1/31」→ merged は「2027/2/28」
  - `mergeHumanInput`：folded の `excludeReason` が「地域が違う」→ merged の `excludeReason` は kept のまま
  - `pushToNotion`：ページが無い inList の行 → `createPage` が1回、`notionPageId` が保存される、`initialHumanProps` の判定が入る
  - `pushToNotion`：ページがある行 → `updatePage` の properties に人の欄のキーが無い
  - `pushToNotion`：`notionArchived` の行 → `createPage`・`updatePage` とも呼ばれない
  - `pushToNotion`：前回 `notionInList` true で今回対象外 → `updatePage(…, {今週の一覧: false})`
  - `pushToNotion`：merges に1組（両方ページあり）→ folded のページが `archivePage` され、kept のページに `appendParagraph` が1回
  - `createPage` が1件エラーでも、ほかの行は書かれる
- [ ] **Step 2:** `npm test -- notion-sync notion-merge` → FAIL
- [ ] **Step 3:** 実装する
- [ ] **Step 4:** `npm test` → 全部 PASS
- [ ] **Step 5:** コミット `feat: 助成金を Notion に書き込み、まとめた行の人の入力を移す`

---

### Task 8: 実行の流れにつなぐ（検索の前後・毎日・コマンド）

**Files:**
- Modify: `src/search-runner.ts`、`src/scheduler.ts`、`src/index.ts`
- Create: `src/notion/run.ts`
- Test: `tests/notion-run.test.ts`

**Interfaces:**
- Consumes: `notionConfig`・`createNotionApi`（Task 5）、`pullFromNotion`・`pushToNotion`（Task 6・7）、`SearchOutcome`（Task 3）
- Produces:
  ```ts
  export async function notionPull(trigger: string, api?: NotionApi): Promise<void>;   // 設定が無ければ何もしない。失敗は logSearch に残し、投げない
  export async function notionPush(outcome: SearchOutcome, api?: NotionApi): Promise<void>; // 同上
  export async function setupNotionDatabase(parentPageId: string, api?: NotionApi): Promise<string>; // databaseProperties() で作り、id を返す
  ```
- 流れ:
  - 検索（`startSearch` の中）: `notionPull` → `searchAllSources` → `notionPush` → `generateAllReports`
  - 毎日 7:00（日本時間、`"0 7 * * *"`）: 実行中フラグが空いていれば `notionPull` → `generateAllReports`。検索中ならスキップ（`startJob` を使う。仕事の名前は「Notion の読み込み」）
  - CLI: `npm start -- notion-setup <親ページID>`（DB を作り、ID を表示）、`npm start -- notion-sync`（読み込み → 今の DB の内容を書き込み → レポート作り直し。最初の移行にも使う。`inListIds` は `getVisibleGrants` の id、`regionExcludedIds` は `getAutoExclusions` のキー、`merges` は空）
  - `help` の表示に2つのコマンドを足す

- [ ] **Step 1: 失敗するテストを書く**
  - `NOTION_TOKEN` が空のとき、`notionPull("テスト")` は API を呼ばずに終わる
  - 偽の API の `queryAll` が投げても、`notionPull` は投げず、`search_log` に `notion:pull` の行がエラー付きで入る
- [ ] **Step 2:** `npm test -- notion-run` → FAIL
- [ ] **Step 3:** 実装する
- [ ] **Step 4:** `npm test` → 全部 PASS、`npm run build` が通る
- [ ] **Step 5:** コミット `feat: 検索の前後と毎朝 7:00 に Notion と行き来する`

---

### Task 9: 一覧（HTML・Markdown）を Notion に合わせる

**Files:**
- Modify: `src/reports/report-generator.ts`、`src/server.ts`
- Test: `tests/report-sections.test.ts`

**Interfaces:**
- Consumes: `getHumanInputs`（Task 1）、`confirmedStatus`・`isPastConfirmedDeadline`・`todayJst`（Task 2）
- Produces:
  ```ts
  export function categorize(grants: Grant[], dismissed: Grant[], inputs: Map<string, HumanInput>, today: string): Sections; // export して テストする
  ```
- 変更:
  - `categorize`：`confirmedStatus(...) === "募集中"` の行は 🟢今募集中 に入れる（AI の status が何でも）。並べ替えの締切も確かめた締切を優先
  - 締切・助成額・助成期間・人件費・謝金・家賃のセル：確かめた値があれば `✔ 値`、その下に小さく `AI: 値`。確かめた締切が過ぎていれば `前回の締切: 値` と書き、セルは AI の値
  - 名前のセルに Notion のページへのリンク（`notionPageId` から `https://www.notion.so/<id のハイフン抜き>`）。ページが無ければ付けない
  - `memoCell` のボタン（✏📎👍👎）と、それを動かす `<script>` の部分を消す。メモの文字は表示を残す
  - 「関係ない」の折りたたみを理由ごとの見出しに分ける（理由が空のものは「理由なし」）。「戻す」ボタンを消し、「Notion で判定を変えると戻ります」と書く
  - `server.ts`：`/api/memo`・`/api/judgment`・`/api/manual-url` を消す。`/api/add-grant`・巡回サイトは残す
- `src/server.ts` のダッシュボードに👍👎・メモの説明があれば、Notion で行う旨に直す（`grep -n "👍\|👎\|メモ" src/server.ts` で探す）

- [ ] **Step 1: 失敗するテストを書く**
  - AI の status「不明」・確かめた締切「2027/1/31」・today「2026-12-07」→ `open` に入り `unknown` に入らない
  - 確かめた締切「2026/12/1」（過去）・AI の status「募集前」→ `upcoming` に入る
  - 確かめた締切「1/31(金)」・AI の status「不明」→ `unknown` に入る
  - `dismissed` が理由ごとに分けられる（`Sections.dismissedByReason: Map<string, Grant[]>` を足す）
- [ ] **Step 2:** `npm test -- report-sections` → FAIL
- [ ] **Step 3:** 実装する
- [ ] **Step 4:** `npm test` → 全部 PASS、`npm run build` が通る。`npm run report` で作った HTML をブラウザで開き、PC 幅（1280px）とスマホ幅（375px）で、✔の表示・Notion へのリンク・ボタンが消えていること・理由ごとの折りたたみを見る
- [ ] **Step 5:** コミット `feat: 一覧に確かめた値を表示し、入力のボタンを Notion に移す`

---

### Task 10: 文書を直し、本番で動かす

**Files:**
- Modify: `CLAUDE.md`（Grant モデルの節の人の入力、主要ファイルに `src/notion/`、server.ts の API 一覧、デプロイの `.env` に `NOTION_TOKEN`・`NOTION_DATABASE_ID`）

- [ ] **Step 1:** CLAUDE.md を直してコミット `docs: Notion との行き来を CLAUDE.md に書く`
- [ ] **Step 2（なおこさんの作業）:** Notion で連携（インテグレーション）を作ってトークンを用意し、データベースを置くページをその連携に共有する。ページの URL を受け取る
- [ ] **Step 3:** 本番に反映（push → サーバーで `git pull` → `npm run build`）。`.env` に `NOTION_TOKEN` を足す（なおこさんに値を入れてもらう）
- [ ] **Step 4:** サーバーで `node --env-file=.env dist/index.js notion-setup <親ページID>` → 表示された ID を `.env` の `NOTION_DATABASE_ID` に入れる
- [ ] **Step 5:** Notion の MCP（`notion-create-view`）で設計書の4つのビューを作る（一覧・関係あり・関係ない（理由ごと）・地域が違う（地域ごと））
- [ ] **Step 6:** サーバーで `node --env-file=.env dist/index.js notion-sync` → Notion のページ数が、`getVisibleGrants` ＋判定付き＋自動除外の件数と合うことを確かめる。今の👍👎・メモ・📎が Notion に入っていることを3件たどって確かめる
- [ ] **Step 7:** `pm2 restart grantsearch`。ログに毎朝 7:00 の予定が出ることと、エラーが無いことを確かめる
- [ ] **Step 8:** 1件、Notion で確かめた締切を入れ、`notion-sync` → 一覧の HTML で ✔ と🟢今募集中を確かめる。確かめたら元に戻す
