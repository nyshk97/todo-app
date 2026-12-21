# 開発メモ

このリポジトリは 3 プロダクトのモノレポ。

- **todo** — 今日やるタスク管理（API / iOS / macOS）
- **shelf** — 「今すぐやらないけど忘れたくないこと」の置き場（API / iOS / Web）。todo の補完
- **capture** — 声で言った一言をtodo・shelf・shoplist（別リポジトリ`~/shoplist`）に振り分けるWorker（API）

todoとshelfはAPI経由で連携する（shelf → todo へのタスク移動）。captureは3つのAPIを呼ぶだけで、どれのDBにも直接触らない。**API 契約を変える変更は両側を 1 コミットで直せる**のがモノレポ化の狙いなので、片側だけ直して終わりにしない（todoの`POST /todos`・shelfの`POST /tasks`を変えたら、captureの`apps/capture/api/src/destinations.ts`も同じコミットで直す）。

## セッション開始時の注意

- **作業を始める前に `git fetch origin` して origin/main との差分を確認する**。このリポジトリは複数の環境から push されるため、ローカルが古いまま作業すると「リモートにだけ存在する修正」を知らずに再実装したり、古いコードで実機を上書きして修正済みバグを再発させる事故が起きる（2026-07-14 に実例あり: スクロール修正 `TaskDragRecognizer` がリモートのみに存在し、古い HEAD からの実機ビルドで再発した）

## プロジェクト構成

```
apps/
  todo/
    api/      Hono + Cloudflare Workers + D1 (SQLite)
    ios/      SwiftUI iOS アプリ + WidgetKit
    macos/    SwiftUI macOS メニューバーアプリ
  shelf/
    api/      Hono + Cloudflare Workers + D1 (SQLite) + R2
    ios/      SwiftUI iOS アプリ
    web/      React + Vite (SPA)、Cloudflare Pages にデプロイ
  capture/
    api/      Hono + Cloudflare Workers + D1 + Claude API（振り分け）
    shortcut/ ショートカット「マイリスト」を作るスクリプト
packages/
  todo-shared/    todo の共有型定義 (@todo-app/shared)
  shelf-shared/   shelf の共有型定義 (@todo-shelf/shared)
scripts/          ビルド・リリース・プロジェクト生成スクリプト
docs/
  plans/          今後の plan 置き場（todo / shelf 共通）
  shelf/          旧 todo-shelf リポジトリ由来の docs
```

- npm workspaces は `["apps/*/*", "packages/*"]`
- shelf は 2026-08-01 に別リポジトリ（nyshk97/todo-shelf）から履歴ごと統合した。統合時に SHA を振り直しているため、旧 SHA ↔ 新 SHA の対応は `docs/shelf/migration-commit-map.txt` を引く

## よく使うコマンド

`.mise.toml` にタスク定義あり。`mise tasks` で一覧表示。タスク名は `todo:` / `shelf:` / `capture:` プレフィックスで製品別に分かれている（両製品にまたがる `generate` だけプレフィックスなし）。

新しい環境で clone したときや「動かない」ときは `bash scripts/check-setup.sh` を先に実行する。git 管理外の `.env` / `.dev.vars` の過不足を一覧し、不足分の用意方法を表示する（値そのものは表示しない）。

統合前から clone を持っていた環境では `bash scripts/migrate-local-secrets.sh [<旧 todo-shelf clone のパス>]` を1回実行する。**git は gitignore 対象のファイルを移動しないので、pull 後も `apps/api/.dev.vars` などが旧パスに残っている**。これを新パスへ移し、shelf 側は旧 clone からコピーする（`apps/shelf/ios/.env` は旧 clone の `Secrets.swift` と todo の `DEVELOPMENT_TEAM` から組み立てる）。既存ファイルは上書きしないので何度実行してもよい。

---

# todo（`apps/todo/`）

## API

- 本番: `https://todo-app-api.d0ne1s-todo.workers.dev`
- 認証: `Authorization: Bearer <API_SECRET>`（値は `.env` で管理）
- DB マイグレーション: `apps/todo/api/migrations/` に SQL ファイルを追加し `mise run todo:deploy:migrate`（= `npx wrangler d1 migrations apply todo-app-db --remote`）で適用
- テストの DB スキーマ: `apps/todo/api/src/__tests__/api.test.ts` 内に直書き。マイグレーション追加時はここも更新すること
- 日付は JST (UTC+9) で計算。`apps/todo/api/src/date.ts` の `toJST()` ヘルパーを使用
- D1 の prepared statement で `null` をバインドしても値がクリアされない。`column = NULL` と raw SQL で書くこと
- 自動繰り越し済みかどうかは `carry_overs` テーブルのマーカー行で判定する。「その日の todos が 0 件か」で代用すると、その日のタスクを全部削除したときに再繰り越しが走り、削除したタスクが新しい id で復活する（2026-08-26 の本番バグ）。切り分け手順は VERIFY.md「削除したタスクが復活する」

## iOS アプリ

- XcodeGen で `project.yml` からプロジェクト生成。`.xcodeproj` は gitignore 対象
- `apps/todo/ios/.env` に `DEVELOPMENT_TEAM=<Team ID>` を設定（git 管理外）
- Apple Developer Program（個人）で署名。Xcode の自動署名を使用
- ウィジェットのバンドル ID: `com.d0ne1s.todoapp.widget`
- WidgetKit 更新: ViewModel 内で `WidgetCenter.shared.reloadAllTimelines()` を呼ぶ
- **Mac・shelf など iPhone の外で変えた分は WidgetKit push でウィジェットに知らせる**（2026-11 から）。ウィジェットが自分で読み直す間隔は iOS の予算次第で 1 時間以上空くため。ウィジェット（`Widget/TodoWidgetPush.swift`、iOS 26 以上）がトークンを `PUT /widget-push-tokens/:token` で登録し、API は GET 以外の書き込みが成功するたびに APNs へ `content-changed` を送る（`apps/todo/api/src/widgetPush.ts`）。iOS アプリ自身の書き込みは `X-Skip-Widget-Push` を付けて省く（アプリがその場で読み直すので、push の予算を外からの変更に取っておく）。push も iOS の予算の内で、即時の保証は無い。ウィジェット右上の「HH:mm 更新」でいつの中身かを見る
  - APNs の鍵は Worker の secret（`APNS_KEY` = .p8 の中身・`APNS_KEY_ID`・`APNS_TEAM_ID`）。鍵は Sandbox 専用（実機は todo:device・todo:ota とも Development 署名なので sandbox に送る）。Ad Hoc / App Store 署名で配るようにしたら、Production の鍵を作って `APNS_HOST=api.push.apple.com` にする
  - topic はアプリ本体の bundle ID + `.push-type.widgets`（`com.d0ne1s.todoapp.push-type.widgets`。2026-11-08 に APNs が 200 を返すことを確認）
- `LazyVStack` で同じ ID を複数の `ForEach` で使うとキャッシュバグが起きる。完了済みタスクには `.id("done-\(todo.id)")` で回避
- `contextMenu` は dimming バグがあるので使わない。タスク名タップで編集、ゴミ箱アイコンで即削除
- `onTapGesture` と `onDrag` は共存可能だが、`onLongPressGesture` と `onDrag` は競合する
- iOS の `PendingOperation` 同期では、同期開始時に fetch した配列 snapshot を最後まで回さない。同期中に ViewModel 側で op が削除・相殺される race があるため、各 iteration で次の pending op を SwiftData から取り直す。HTTP 400/403/409 など再試行で解消しない op は先頭で詰まらせず、ユーザーに見える同期エラーを残して drop する
- 実機インストール: 基本は `mise run todo:device`（`scripts/install-ios-device.sh`。Release でビルド → devicectl で転送 → 起動）。一度 USB でペアリングした端末なら同じ Wi-Fi で USB 不要、ただし端末のロック解除が要る（ロック中は「The developer disk image could not be mounted」で落ちる）。届かない端末（`tunnelState` が `unavailable`）は自動で外し、複数届くときは `mise run todo:device iPhone` のように指定する。**外出中（同じ Wi-Fi に無い）なら `mise run todo:ota`**（mini で。自作のコマンド [nyshk97/ios-ota](https://github.com/nyshk97/ios-ota) を呼ぶ。返した URL `https://tsubasamac-mini.tail9fb38b.ts.net/ota/todo/` を iPhone の Safari で開いて「最新を入れる」。「1 つ前に戻す」も同じページ。Tailscale 越しに iPhone が取りに来るので回線を問わない。配るサーバーと置き場は station など他の iOS アプリと共有）。Xcode で実機を選んで Cmd+R でもよい。有料 Apple Developer Program の Development profile は1年有効（2026-08 に embedded.mobileprovision の ExpirationDate で実測確認済み）。「約1週間で期限切れ」は無料 Apple ID（Personal Team）時代の制限で、現在は該当しない。長期運用向けに Ad Hoc export する場合: `mise run todo:build:ios` で Xcode を開き、Product > Archive → Distribute App > Release Testing (Ad Hoc) で .ipa を export → Devices and Simulators に .ipa をドラッグ
- 共有シートの「Today」は `apps/todo/ios/ShareExtension/`（`TodoShareExtension`）。タイトルの末尾に URL を付けて今日のタスクとして API に直接 POST する（オフライン同期には乗せない）。`APIClient.swift`・`Models/Todo.swift`・`Secrets.swift` はアプリ本体のファイルをそのままビルドに入れている。共有の中身の取り出し（`SharedContent.swift`）は shelf の ShareExtension もこのファイルをビルドに入れている
- `GENERATE_INFOPLIST_FILE: true` と `info:` (path なし) は XcodeGen で併用不可。カスタム値は `Secrets.swift` の自動生成で対応
- XcodeGen で新規ファイルを追加すると SourceKit が一時的に偽陽性エラー（`Cannot find type X in scope` 等）を出すが、これは `.xcodeproj` 未再生成によるもの。`bash scripts/generate-projects.sh` 後に解消する。多数表示されてもひるまず、最後に `xcodebuild ... -sdk iphonesimulator build` で実ビルドして確認する

## macOS アプリ

- メニューバー常駐 + フローティングパネル形式（`NSPanel`）
- `KeyablePanel` サブクラスで `canBecomeKey` を有効にしないとテキスト入力ができない
- `styleMask` に `.titled` や `.hudWindow` を含めるとダークなタイトルバーが出る。ボーダーレスにして角丸背景 + カスタム×ボタンで対応
- パネル表示時に `NotificationCenter` 経由でデータを再読み込み
- 署名なしでビルド: `CODE_SIGN_IDENTITY="-" CODE_SIGNING_REQUIRED=NO`
- `isMovableByWindowBackground = true` だと `onDrag` が奪われる。ヘッダーのみに `WindowDragView`（NSViewRepresentable）を配置して対応
- 「コードにあるはずの機能が見えない」場合はまず起動中バイナリが最新か疑う: `ps aux | grep TodoMac` で実行パスを確認し、DerivedData の mtime と比較する。古いキャッシュビルドを起動していることが原因の場合がある
- Accessibility 権限はバンドルパスと署名に紐づく。未署名ビルド (`CODE_SIGN_IDENTITY="-"`) を `scripts/build.sh` で作り直したり brew で `/Applications/` 側に移ったりすると別アプリ扱いになり、System Settings → Privacy & Security → Accessibility で再付与が必要になる。グローバルホットキーが効かなくなったらまずここを疑う
- **右Optionの2回押しで、shelfのパネルを出す**（2026-12-20から。`Sources/ShelfPanel.swift`）。中身はshelfのWeb版（`https://todo-shelf-web.pages.dev`）を`WKWebView`でそのまま表示している。Swiftでshelfの画面を作り直してはいないので、shelfの機能を変えるときに直すのはWeb版とiOSだけでよい
  - パネルを隠しても`WKWebView`は読み込んだまま残す。開くたびに`focus`イベントを送って、Web版にデータを取り直させる。取り直すのは、取得から30秒（Web版の`staleTime`）を過ぎた一覧のデータだけで、開いたままのタスクの詳細とコメントは取り直さない（Web版をブラウザのタブで使うときと同じ）。読み込んでから12時間たっていたら、開くときにページごと読み直す（Web版をデプロイし直した分を拾うため）。⌘Rでも読み直せる
  - 新しいタブで開くリンク（コメントのURL・画像以外の添付）と、ほかのサイトへの移動は、普段のブラウザに渡す。パネルの中に出すのはWeb版のページだけ
  - `<input type="file">`・`confirm()`・`alert()`は`WKUIDelegate`を実装しないと何も起きない（`confirm()`は常に`false`になる）。ファイル選択は`runModal`で出す（パネルが`.floating`なので、普通に出すとパネルの後ろに回る）
  - 表示するときは、`makeFirstResponder(webView)`を`makeKeyAndOrderFront`より先に呼ぶ。逆にすると、ウィンドウがTabの順で最初の要素を選び、ページの最初のボタンにフォーカスの枠が付く
  - 2回押しの判定は`Sources/ModifierDoubleTap.swift`。右Shift（todo）と右Optionで同じものを使う。間にほかのキー・ほかの修飾キーが入ったら取り消す（⌥Cを続けて2回押したときに開かないようにするため）

## ビルド・リリース

- `bash scripts/generate-projects.sh` - **3つの Xcode プロジェクト（todo iOS / todo macOS / shelf iOS）をまとめて生成**（各アプリの `.env` の Team ID をプレースホルダーに置換、`Secrets.swift` を自動生成）
- `apps/todo/{ios,macos}/.env` と `apps/shelf/ios/.env` に `DEVELOPMENT_TEAM=<Team ID>` と `API_SECRET=<token>` を設定。`.env` も `Secrets.swift` も gitignore 対象なので、新しい環境では手で用意する（`.env` さえ置けば `Secrets.swift` は生成される）
- `bash scripts/build.sh` - macOS アプリを Release ビルドして zip 化
- `mise run release:todo [patch|minor|major|x.y.z]` - `apps/todo/macos/CHANGELOG.md` の `[Unreleased]` を確認 → `MARKETING_VERSION` bump + CHANGELOG 切り出しを commit → Release ビルド → notarize → Sparkle の EdDSA 署名 + appcast → GitHub Release（ノートは CHANGELOG）→ homebrew-tap の Cask 更新 → ローカル tap 同期まで自動実行。Claude Code のセッションから叩いてよい（画面ロック中・未 push の commit があるときは事前チェックで止まる。push 前に失敗したら bump commit は trap で巻き戻る）
- バージョンの上げ方: バグ修正・リファクタだけのリリースは `patch`、機能追加があるときだけ `minor`（不要にバージョンを大きくしない）
- リリース前に Claude Code のセッションが `git log <前回タグ>..HEAD -- apps/todo/macos packages/todo-shared` を読んで `[Unreleased]` を埋めて commit し、**push してから**叩く（書き方は CHANGELOG 冒頭）。空のまま叩くと止まる。HEAD が origin/main と一致しない（push 前の commit がある）ときも事前チェックで止まる
- 既存インストール環境は Sparkle が自動更新する（起動時 + 24h ごと。メニューバー右クリック →「アップデートを確認…」で手動も可）。Sparkle 未搭載の 1.17.1 以前からは `brew upgrade todo-mac` で 1 回だけ手で入れる

## Brewfile

`~/Library/CloudStorage/Dropbox/Brewfile` に `cask 'nyshk97/tap/todo-mac'` を記載済み

---

# shelf（`apps/shelf/`）

## コンセプト

- Todoist 代替。「今すぐやらないけど忘れたくないこと」を管理する場所
- todo（今日やるタスク管理）の補完アプリ
- タスクに「完了」の概念はない。アクションは「移動」か「削除」
- todo へのタスク移動機能あり（API 経由で POST → shelf から削除）
  - 送った直後のトーストの「元に戻す」（6 秒）で取り消せる。shelf を `POST /tasks/:id/restore` の `in_place: true` で元のセクション・元の並び順に戻してから、todo を `DELETE /todos/:id` する（この順なら途中で失敗しても両方から消えることはない）。todo の id は (タスク, 日付) から決まる冪等キーで、Web（`App.tsx` の `moveIdempotencyId`）と iOS（`APIClient.moveIdempotencyId`）は同じ作り方。片方を変えたらもう片方も直す
  - Backlog のタスクの詳細には「Shelfへ」（1 回で Shelf のセクションなしへ）を出し、「今日のTODOへ」は移動のボタンから離して右端に置く。iOS の確認ダイアログは外した。Backlog から Shelf へ戻すつもりで今日へ送ってしまう押し間違いがあったため（2026-11-15）
- ナビゲーションの起点は右下の FAB メニューだけ（タブバーは廃止済み）。メイン画面「Shelf」が全画面で、Backlog / Recurring / Archive は FAB から遷移する。Backlog / Archive の使用頻度が Shelf の数 % しかなかったための構成なので、画面や導線を足すときもタブバーを戻さず FAB に載せる

## Recurring（繰り返しタスク）

- iOS のリマインダーの置き換え（2026-11 から）。**繰り返しは Recurring プロジェクトのタスクだけが持つ**（`tasks.repeat_unit` / `repeat_interval` / `repeat_anchor_day`）。ほかのプロジェクトのタスクに付けようとすると API が 400、Recurring から移動すると API が繰り返しを外す
- **毎朝 JST 5:00 の cron**（`wrangler.toml` の `[triggers]`、処理は `apps/shelf/api/src/lib/recurrence.ts` の `materializeRecurring`）が、期日が今日以前のものを **Shelf のセクションなしの先頭に、今日の期日で複製**し（コメント・添付も写す。添付は R2 の実体もコピー）、元の期日を次の回へ進める。todo には送らない（todo へは複製から手で「今日へ移動」する）
- 次の回は**期日から**数える。月・年ごとは元の「何日」を `repeat_anchor_day` に覚えておき、1/31 の毎月は 2/28 → 3/31 と戻る。何回分か取りこぼしていても複製は1件で、次回は今日より後まで進める。前の回の複製が残っていても回ごとに別の行を入れる
- 複製・コメント・添付の id は (元のタスク, 回の日付) から決まるので、cron が2回走っても増えない
- Recurring の元のタスクは「今日へ移動」できない（API が 400、両クライアントともボタンを出さない）。`/tasks/upcoming` からも外してある（Backlog のバッジに混ざらない）

## Backlog の期日

- **同じ毎朝 JST 5:00 の cron が、Recurring の複製のあとに、期日が今日以前の Backlog のタスクを Shelf のセクションなしの先頭へ移す**（2026-11-29 から。`apps/shelf/api/src/lib/dueBacklog.ts` の `moveDueBacklog`）。複製ではなく行そのものを移すので、id・期日・コメント・添付はそのまま。期日の古い順に先頭へ並べる。Backlog のセクションに入っていたものも Shelf ではセクションなし。todo には送らない
- 期日が過ぎたものも移すので、Backlog に期日切れは翌朝までしか残らない。日中に期日を今日にしたものは翌朝に移る。FAB のバッジ（Backlog の期日が3日以内の件数）は、実質「1〜3日後に来るもの」の数になる
- 2つの処理はどちらも Shelf の先頭の位置を読んでから書くので、`index.ts` の `runDaily` で並べずに順に走らせる。片方が落ちても、もう片方は走る

## デプロイ・ビルド

- API: `mise run shelf:deploy`（Cloudflare Workers）
- Web: `mise run shelf:deploy:web`（Cloudflare Pages、Git連携なし・手動デプロイ）
- DB マイグレーション: `mise run shelf:deploy:migrate`（`apps/shelf/api/migrations/` に SQL 追加後に実行）
- iOS: `mise run shelf:device`（実機に Release で入れて起動。USB 不要・端末のロック解除が要る。詳細は todo の「実機インストール」）。外出中は `mise run shelf:ota`（`/ota/shelf/` を iPhone の Safari で開く）。Xcode で開くなら `mise run shelf:build:ios`（xcodegen でプロジェクト生成 → Xcode で開く → Cmd+R で実機ビルド）
- `mise run shelf:test`（`apps/shelf/api` の vitest）は 2026-11-01 から全件通る（Tasks 系 9 件の失敗はテスト用スキーマに `archived_at` が無かったのが原因で、`src/test/helpers.ts` の `SCHEMA` に寄せて解消）。マイグレーションで列を足したら `SCHEMA` も直す

## API

- 本番: https://todo-shelf-api.d0ne1s-todo.workers.dev
- Web: https://todo-shelf-web.pages.dev
  - **Web版は、TodoMacのshelfのパネル（幅440pxが初期値、最小340px）にもそのまま表示される**。レイアウトを変えたら、ブラウザの広い幅のほかに、この幅でも崩れないかを見る。`confirm()`・新しいタブで開くリンク・ファイル選択はパネル側の実装を通る（todoの「macOS アプリ」の節）
  - **入力欄のEnter・Escapeの処理は、先頭で`isImeKey(e)`（`apps/shelf/web/src/lib/keyboard.ts`）を見て、trueなら何もしない**。`e.nativeEvent.isComposing`だけだと、パネル（WKWebView）とSafariでは日本語の確定のEnterで登録される。WebKitは確定のEnterのkeydownより先に`compositionend`を送るので、そのkeydownでは`isComposing`が`false`になる（`keyCode`は229）。Chromeでは起きないので、ブラウザで試しても気づけない（2026-12-21）
- 認証: `Authorization: Bearer <API_SECRET>`
- **スクリプトから叩くときは`User-Agent`を付ける**。Pythonの`urllib`の既定のままだと、Workerに届く前にCloudflareが`403`（本文`error code: 1010`、`Server: cloudflare`）を返す。APIのコードはUser-Agentを見ていないので、コードでは直せない（iOS・Webは普通のUser-Agentを送るので影響なし）。2026-11-09確認
- Hono の `app.use("/xxx/*", auth)` は `/xxx`（ワイルドカードなしのベアパス）にマッチしない可能性がある。`GET /sections` のようなコレクション直下ルートを追加するときは `app.use("/xxx", auth)` も併記して認証漏れを防ぐ（index.ts の `/sections` 参照）
- D1 の prepared statement で `null` をバインドしても値がクリアされない。`column = NULL` と raw SQL で書くこと
- 日付は JST (UTC+9) で計算

## 通信遅延の調査手順

「時々 API 通信が数秒かかる」報告あり（2026-07 時点で原因未特定。正常時は shelf API・todo API とも 40〜180ms）。計測ログ仕込み済み:

- **クライアント側の記録**: 1秒超 or 失敗したリクエストを localStorage `slow-requests`（直近50件）と console `[slow-request]` に記録している（`apps/shelf/web/src/lib/api.ts`。todo への移動 POST も App.tsx で記録対象）。devtools console で `JSON.parse(localStorage.getItem("slow-requests"))` で確認
- **サーバー側の記録**: 全リクエストの所要時間を `{"method","path","status","ms"}` の JSON で console.log している（`apps/shelf/api/src/index.ts` のミドルウェア）。Workers Logs 有効化済み（wrangler.toml の `[observability]`）なので Cloudflare ダッシュボード → Workers & Pages → todo-shelf-api → Logs で過去分（無料プランで3日保持）を検索できる。リアルタイム監視は `npx wrangler tail todo-shelf-api`
- **切り分け**: localStorage に記録あり＋サーバーログの ms が小さい → ネットワーク経路。両方大きい → サーバー側（D1 レイテンシスパイク等）。localStorage に記録がないのに遅く感じた → フロント実装起因（下記）
- **フロントの既知の「遅く見える」要因**:
  - ~~「今日へ移動」は todo POST → shelf POST を直列 await し、完了までモーダルが開いたまま。エラーハンドリングもないため失敗するとモーダルが閉じず固まって見える（`App.tsx` handleMoveToToday）~~ → 2026-08-01 修正: 失敗時はリトライ付きトーストを表示。さらに (タスクID, 日付) から決定的に導出した UUID を todo POST の冪等キー `id` として送るため、連打・リトライ・数時間後の再操作でも同日移動は todo 側に1件しか登録されない（todo API 側の `INSERT OR IGNORE` 対応とセット）
  - ~~refreshKey 変更のたびに ProjectView が key ごと再マウントされ「読み込み中...」からフル再取得になる~~ → TanStack Query 導入（旧 cd97f92）で解消。起動時もキャッシュから即描画されるため、「開いたとき遅い」体感は今後ネットワーク/サーバー起因に絞られる
  - 詳細モーダルからの削除が DELETE 送信前に refreshKey を上げて再取得とレースする問題は旧 175cb45 で修正済み（現在は invalidateQueries ベース）

## シークレット・バインディング

### API（Cloudflare Workers）
- シークレット（`wrangler secret put` で管理）:
  - `API_SECRET` - API 認証トークン
  - `TODO_APP_API_SECRET` - todo API 連携用トークン
- バインディング:
  - D1: `DB` → `todo-shelf-db`
  - R2: `ATTACHMENTS` → `todo-shelf-attachments`
- vars（wrangler.toml で管理）:
  - `TODO_APP_API_URL`

### Web（Cloudflare Pages）
- 必要な変数は `apps/shelf/web/.env.example`（追跡対象）を参照。ローカル用は `.env`、本番用は `.env.production`（どちらも gitignore 対象）
- **本番の値は手元の `vite build` で bundle に焼き込まれる**。Pages は Git 連携なしの手動デプロイ（`mise run shelf:deploy:web`）なので、**Pages ダッシュボードの環境変数は手元のビルドには注入されない**。`.env.production` を移し忘れると localhost 向けの本番サイトを publish してしまうため、`vite.config.ts` が production ビルド時に必須変数の未設定・localhost を検出して落とす
- そのため `npm run build`（production モード）は `.env.production` が無い環境では意図的に失敗する。ビルドが通るかだけ確認したいときは `.env.example` をコピーしてダミー値を入れる

### iOS
- xcodegen で `apps/shelf/ios/project.yml` からプロジェクト生成
- API URL は `APIClient.swift` にハードコード。シークレットは `apps/shelf/ios/.env` の `API_SECRET` から `scripts/generate-projects.sh` が `Sources/Secrets.swift` を生成する（todo と同じ仕組み。`Secrets.swift` は gitignore 対象）
- `DEVELOPMENT_TEAM` も `.env` から project.yml のプレースホルダーに差し込まれる

## プロジェクト名のハードコード

- コード内で `p.name === "Shelf"`, `"Backlog"`, `"Archive"`, `"Recurring"` などプロジェクト名の完全一致で表示制御している箇所がある（Web: App.tsx, Fab.tsx, TaskDetail.tsx, lib/recurrence.ts / iOS: ShelfViewModel.swift の `shelfProject`・`backlogProject`, ContentView.swift, RecurringView.swift の `Recurrence.projectName`）。**`"Shelf"`・`"Recurring"`・`"Backlog"` は API の cron（`apps/shelf/api/src/lib/recurrence.ts`・`dueBacklog.ts`）とテストも名前で引く**
- プロジェクト名を変更する場合、コード変更 → デプロイ → DB リネームの順で行うか、同時に反映すること

## Web のキャッシュ層（TanStack Query）

- **放置後の最新化は focus イベント監視＋60秒ポーリングの2段構え**（main.tsx）。v5 の focusManager は `visibilitychange` しか監視せず「ウィンドウが見えたまま別アプリから戻る」「スリープ復帰」を拾えないため、`focusManager.setEventListener` で `focus` イベントも追加登録している。**`handleFocus` は必ず引数なしで呼ぶ**（`handleFocus(true)` だと `setFocused` 経由になり値が変化した初回しか発火しない）。`refetchInterval: 60_000` は visible なタブでのみ動き、フォーカスイベントが発火しないケースのセーフティネット
- 取得・キャッシュは useQuery（localStorage persister で永続化、キー: `["projects"]` `["sections"]` `["upcoming"]` `["tasks", projectId]` `["archived"]`）、D&D・楽観的更新は ProjectView の local state、というハイブリッド構成。書き込みは **API 成功を await した後に** `invalidateQueries` で収束させる（先に invalidate すると書き込み前の値で refetch されるレースになる）
- ProjectView は query data → local state を useEffect で同期している。ドラッグ中（`dragTypeRef` 非 null）は同期をスキップして楽観的状態の上書きを防ぐ
- ESLint の `react-hooks/set-state-in-effect` が「effect 内の同期 setState」を error にする。新しい view では local state を持たず query data 直参照 ＋ `setQueryData` を優先する（ArchiveView 方式）。local state が必要な場合は `useState(() => queryData ?? [])` で初期値をキャッシュから席込み＋親で `key={id}` remount にするとフラッシュも防げる

## dnd-kit

- 複数コンテナ間 D&D では `closestCenter` ではなくカスタム collision detection を使い、タスク要素を droppable ゾーンより優先する
- 同一コンテナ内の並べ替えは `arrayMove` を使う（手動 splice はドラッグ方向でズレる）
- コンテナ跨ぎ D&D で `onDragOver` が section_id を楽観的に書き換える構成では、ドロップ時の `over` が**自分自身**になり得る（空き領域に落とすと移動済みの自分の行がポインタ直下に来る）。`onDragEnd` で `active.id === over.id` を早期 return するとコンテナ跨ぎ移動が永続化されず「見た目は成功・リロードで戻る」になる。早期 return はセクション並べ替え側だけに限定し、タスク側はドラッグ開始時 snapshot と比較して no-op 判定する（2026-08-18 の本番バグの原因）。あわせて永続化 API には `.catch`（snapshot への巻き戻し＋トースト）と `onDragCancel` を必ず付ける

## iOS

- SwiftUI 標準の `.onDrag`/`.onDrop` はセクション間 D&D に不向き（アニメーション制御の限界、スクロールとの競合）。また SwiftUI の `LongPressGesture.sequenced(before: DragGesture)` を行に付ける方式は、行上で始まったタッチをジェスチャーが主張して ScrollView のスクロールをブロックする（タスクが画面を埋めるとスクロール不能になる）。現行実装は **UIScrollView に `UILongPressGestureRecognizer` を1本付けて D&D を駆動**（`TaskDragRecognizer.swift`）+ `PreferenceKey` で frame 収集 + オートスクロール（`DragController.swift`）という構成。UIKit の長押しはスクロールのパンと failure requirement で自然に調停される（指が動けばスクロール、止まればドラッグ）。タッチ座標は "project" named coordinate space の view の background に置いた anchor UIView 経由で変換し、`shouldReceive` でタスク行の上のタッチだけ受ける（セクションヘッダーの contextMenu と競合させないため）
- カスタムジェスチャーを付ける View は `Button` を避けて `HStack + .onTapGesture` にする。`Button` + 外側 gesture は `.simultaneousGesture`（両発火）/ `.gesture`（Button 常勝）/ `.highPriorityGesture`（外側常勝）のどれも破綻する
- ジェスチャーに紐づく一時状態は `@GestureState` を使うとキャンセル時も自動リセットされる。手動管理の `@State` フラグは `.onEnded` が呼ばれない経路で汚染されるリスクあり
- 新規 Swift ファイルを追加したら `xcodegen generate` を再実行してからビルドする（自動では Xcode プロジェクトに含まれない）
- `xcodegen generate` 直後はハーネス側 SourceKit のキャッシュが古いまま「Cannot find type 'XX'」「Cannot find 'Theme' in scope」等を大量に出すことがあるが、実際の `xcodebuild` は通る。診断ノイズに振り回されて書き換えに走らず、`mise run shelf:build:ios` か `xcodebuild` で実ビルドを確認する
- 共有シートの「Shelf」は `apps/shelf/ios/ShareExtension/`（`ShelfShareExtension`）。Shelf プロジェクトのセクションなしにタスクを作り、URL はコメントに入れる（2 リクエスト。コメントだけ失敗したら作ったタスクの id を覚えて、押し直しでコメントだけ送る）
- `struct Section`（Models.swift）が SwiftUI の `Section` を shadow する。`Models.swift` を読み込む View で `Form` の中に `Section { }` を書くと「trailing closure passed to parameter of type 'FormStyleConfiguration'」になるので `SwiftUI.Section` と書く
- プロジェクト内の `struct Task: Codable`（Models.swift）が Swift 標準の並行処理 `Task` を shadow する。非同期ブロックを起動する時は `Swift.Task { ... }` と修飾すること（素の `Task { ... }` は `Task(from: Decoder)` に解決されて "trailing closure passed to parameter of type 'any Decoder'" エラーになる）

---

# capture（`apps/capture/`）

声で言った一言を、todo（今日やること）・shelf（あとでやること）・shoplist（買う物）のどれかに入れるWorker。入口（Apple Watchのショートカット「マイリスト」と、Pebble Index 01（指輪）の「長押しで話す」。のちにAlexa）とは切り離してあり、どの入口から来ても同じ振り分け（`src/run.ts`の`captureAndRecord`）を通る。計画と経緯は`docs/plans/2026-11-19-1130-capture.md`

## API

- 本番: `https://capture-api.d0ne1s-todo.workers.dev`
- `POST /capture` `{ text, source? }` → `{ id, message, method, destination, items }`。`message`（「買い物リストに「牛乳」「卵」を入れました」）を入口がそのまま表示・読み上げる。行き先が全部失敗したら502（`message`は返る）
- 認証: `Authorization: Bearer <CAPTURE_SECRET>`。todo・shelf・shoplistの秘密とは別
- `POST /pebble`: Pebble Index 01の「長押しで話す」（`X-Index-Trigger: single-click-hold`）のWebhook（Version 1・Transcription only）。下の「Pebble Index 01」
- 行き先の3つのAPIはService Bindings（`TODO_API` / `SHELF_API` / `SHOP_API`）で呼ぶ。同じCloudflareのアカウントなので公開URLを通らない。各APIのBearerはそのまま要る

## 振り分けの決まり

- **型**: 文の先頭の「今日」→ todo、「シェルフ」→ shelf、「買い物リスト」「ショップリスト」→ shoplist。直後に「、」「。」・空白（全角・半角）・カンマ・ピリオドがあるときだけ型にする（「今日中に〜」「今日の夕飯」は型にしない）。`src/keyword.ts`
- 型があれば行き先は型で決まり、AIは題・期日・分割だけ整える。型が無ければAIが行き先も決める。迷ったらshelf
- 型でなくても、文のどこかで行き先を名前で言ったら（「今日のタスクに」「シェルフに」「買い物リストに」など）中身より優先する、とAIに渡している（`src/classify.ts`の`SYSTEM`）。「今日〜」と言ったら買う物でもtodo。2026-11-19に「今日のタスクに飲み物を買う」が買い物リストに入ったのを受けて足した
- **プロンプト・モデルを変えたら`mise run capture:eval`**（例文23個を本物のClaudeに通して期待どおりかを見る。共有の`sandbox`のキーで、行き先には何も入れない）。直した言い方は`scripts/eval-routing.ts`の例文に足す
- AIの返事の後始末はコードで決まりどおりに直す（`src/capture.ts`の`normalize`）: 過去・不正な日付は捨てる／todoに今日より後の日付が付いたらshelfに期日付きで入れる（todoのAPIは今日・昨日しか受けない）／型「今日」なら日付を言ってもtodoの今日／分けるのはshoplistだけで、todo・shelfに2件以上返ったら言った文1件にまとめ直す
- shelfはShelfプロジェクト（`SHELF_PROJECT_ID`）のセクションなしに入れる
- **AIが落ちたら**（キーなし・5秒の時間切れ・refusal・JSONが読めない・APIのエラー）、型の行き先（型が無ければshelf）に原文で入れ、返事に「（AIを使わず、言ったまま入れました）」を付ける
- AIは`claude-haiku-5-5`（`wrangler.toml`の`CLAUDE_MODEL`。考える処理は切る）。2026-11-19にOpus 5.5と10例で比べて結果が同じで、AIの時間は中央値1.3秒 vs 2.3秒。相対的な日付は、今日から21日分の日付の表（今週／来週・曜日）を渡して選ばせる（`src/date.ts`の`calendarTable`）
- AIのキーは専用のワークスペース`capture`（月5ドル・2ドル／4ドルで通知）のキー`capture-worker`。開発中（`.dev.vars`）は共有の`sandbox`のキー

## 記録

1回ごとにD1`capture-db`の`captures`に残す（言った文・入口・型・決め方`keyword`/`ai`/`fallback`/`empty`・行き先・作った項目のJSON（題・期日・ID・成否）・AIのモデル・理由・時間・落ちた理由。Pebbleから来た分は`delivery_id`と録った時刻`recorded_at`も）。声での取り消しは作っていない（各アプリで手で消す）。

```bash
cd apps/capture/api && npx wrangler d1 execute capture-db --remote --command \
  "SELECT created_at, source, text, method, destination, items, ai_ms, ai_error FROM captures ORDER BY created_at DESC LIMIT 20"
```

## 秘密

- Workerのsecret: `CAPTURE_SECRET`・`PEBBLE_WEBHOOK_SECRET`・`TODO_API_SECRET`・`SHELF_API_SECRET`（本番はtodoと同じ値）・`SHOPLIST_API_SECRET`・`ANTHROPIC_API_KEY`。値は会話・ログ・コマンド引数に出さず、`.env`から`wrangler secret bulk` / `secret put`へ標準入力で渡す
- 本番の`CAPTURE_SECRET`と`PEBBLE_WEBHOOK_SECRET`は`apps/capture/api/.env`（git管理外）にも置く。ショートカット・Pebbleのアプリの設定と、本番smokeに使う
- todo・shelf・shoplistのAPIの秘密は変えない（変えるとiOS・macOS・shelfのWeb・Alexaを全部入れ直すことになる）

## ショートカット「マイリスト」

- 中身: 音声入力（日本語）→ デバイスの機種を取得 → `POST /capture`（`text`・`source`）→ `message`を表示。「Apple Watchに表示」はオン。SiriとApple Watchから呼ぶ
- 作り直すときは**miniで**`mise run capture:shortcut` → miniのショートカットのアプリに出た取り込みの画面で「ショートカットを追加」。**miniとiPhoneはiCloudでショートカットが同期される**ので、iPhoneは触らなくてよい（2026-11-19、iPhoneで取り込んだものが数分でminiに出た）。同じ名前があると置き換えるか聞かれる
- 署名は`shortcuts sign --mode anyone`（mac）。署名なしのplistは取り込めない
- **初めて走らせると「“マイリスト”が1個のテキスト項目を“capture-api.d0ne1s-todo.workers.dev”へ送信することを許可しますか?」で止まる**。iPhoneで1回走らせて「常に許可」にしておく（Siri・ウォッチから呼ぶ前に）
- 会話のBashから`shortcuts run`すると、この確認が画面に出ないまま止まる（captureには届かない）。miniのショートカットのアプリから走らせる

## Pebble Index 01（`POST /pebble`）

- 指輪の「長押しで話す」を、iPhoneのPebble Coreアプリ（公式。forkしない）が文字にして、Webhookで送ってくる。**文字起こしはSpeech Engine「iOS Speech Recognition」・Spoken Language「日本語」**（2026-12-01 17:43から）。Cloud only（Wispr Flow）は17:01ごろから全部「Transcription error」になり（Watchに「Unable to transcribe Index recording」）、Transcription onlyでは文字にできなかった録音は送られないので、captureには何も来なかった。言語をAutomaticにすると、日本語が英語の聞き間違い（「So, please, donate, stop, please.」）になった。設定はIndex 01の設定 →「Ring Button」の「Hold & Talk」: 行き先「Webhook only」、URL`https://capture-api.d0ne1s-todo.workers.dev/pebble`、Sign requestsに`PEBBLE_WEBHOOK_SECRET`、Transcription only。「ダブルクリックして長押し」はStationの新しい会話に向けてあり、captureは受けない（400）
- 仕様の正本は[coredevices/mobileapp](https://github.com/coredevices/mobileapp)の`experimental/src/commonMain/kotlin/coredevices/ring/external/indexwebhook/INDEX_WEBHOOK_API.md`（送る側は同じフォルダの`IndexWebhookApi.kt`・`IndexWebhookSigning.kt`）。署名の確認と本文の読み取りは`src/pebble.ts`、受け口は`src/index.ts`
- 署名（HMAC-SHA256）は必須で、秘密はこの入口専用。版`1`以外・timestampの形の崩れは400、署名なし・違う・前後5分の外は401
- **Pebbleが再送するのは408・429・5xx・ネットワークエラーだけ**（1分おきに10回まで。アプリの「Recent runs」のRetryでまた10回）。ほかの4xxは再送しない。失敗のときに返した本文の先頭200文字が「Recent runs」に出るので、本文は`{ error, message }`の短い日本語にしてある
- テストイベント（`X-Index-Test: true`・`X-Index-Trigger: test-event`）は署名を確かめて200を返し、どこにも入れず記録もしない。長押し以外のジェスチャー・文字起こしの無い本文（Recording only）は400
- **再送の扱い**: `X-Index-Delivery`（同じ録音なら毎回同じ値）を`captures.delivery_id`（UNIQUE）に残す。同じ値が来て、前の回で全部入っていれば処理せずに200（`duplicate: true`）。**行き先が一部でも失敗したら502を返して再送させ、再送では前の回で入れられなかった項目だけを入れ直す**（AIは呼び直さず、行き先・題・期日は前の回のまま）。入った分が二重にならず、行き先が戻れば落ちた分も入る。記録を引けないとき（D1のエラー）は入れずに503
- 届くまでの遅れは`created_at`と`recorded_at`の差（`SELECT text, recorded_at, created_at, (julianday(created_at)-julianday(recorded_at))*86400 AS delay_sec FROM captures WHERE source='pebble' ORDER BY created_at DESC LIMIT 20`）。2026-12-01に公式のShopping listで試したときは、録ってから届くまで約2分だった（公式はふだん10〜15秒）
- 「Send as JSON」（新しい版のアプリの切り替え）にしても受ける
- iOSの音声認識は「、」を入れない（「買い物リストテスト用の牛乳。」）ので、型は拾えずAIが行き先を決める（文のどこかで行き先を名前で言えば優先する決まりなので、行き先は合う）。AIが落ちたときは型が無い扱いでshelfに入る
- 本番の確かめ方は`mise run capture:smoke:pebble`（VERIFY.md）
- **Pebbleのアプリの設定の欄に、miniからDevice Hub越しに文字を入れるときの罠**（2026-12-01、Pebble 2.0.0・iOS 27.2.1。秘密を入れ直すときに読む）
  - **⌘V（外付けのキーボードの貼り付け）でアプリが落ちる**（Composeの`TextFieldSelectionManager.paste()`が例外。クラッシュの記録は`xcrun devicectl device info files --domain-type systemCrashLogs`）。落ちる前にも、貼った文字がヘッダーの「Value」の欄に入った。URLは、欄を2回押して出る「Paste」の吹き出しから貼れた
  - **秘密はクリップボードに載せない**。miniのクリップボードは、ユニバーサルクリップボードで、いま使っているほかのMac（会社のMacを含む）とつながっている。そちらで次に貼ったとき（Slackなど）に秘密が出るおそれがある。代わりに、`osascript`の中で`.env`から読み、System Eventsの`keystroke`で1文字ずつ（0.3秒おき）打つ。値はコマンド・ログ・スクショに出ない
  - **空の欄に1文字目を打つと、欄が描き直されてカーソルが先頭に戻り、2文字目以降が1文字目の前に入る**（結果は「1文字左に回った」並び）。最後の1文字を先に打ち、1.5秒待ってから残りを頭から打つと、狙った並びになる。伏せ字の欄では右矢印でカーソルが動かないので、あとから末尾へ送る直し方は効かない。欄を空にするのは、`key code 51`（後ろへ削除）と`key code 117`（前へ削除）を80回ずつ
  - **入った秘密が合っているかは、テストイベントの署名で確かめる**（伏せ字なので目では見られない）。`wrangler tail capture-api --format json`でヘッダーを取ると、本文は決まった形（`transcription`が`Index webhook test event`・`test`・`recordedAt`（署名した時刻の直前のミリ秒）・`client`）なので、手元でHMACを計算し直して比べられる。秘密ではないテスト用の文字列を同じ手順で打って一致を見てから、本物を打つ
  - Device Hubを映している間は、iPhoneのマイクが無音になり、画面のキーボードも出ない。終わったら`osascript -e 'tell application id "com.apple.dt.Devices" to quit'`
