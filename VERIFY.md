# 動作確認手順

このリポジトリは todo（今日やるタスク）と shelf（あとでやるタスク）と capture（声の一言の振り分け）の 3 プロダクトを含む。
変更したプロダクトの手順だけを選んで実行する。

> **次回デプロイ時の申し送り（2026-08-01 のモノレポ統合）**
> package-lock.json をフル再生成したため、todo 7件 / shelf 21件の依存が semver 範囲内で上がっている
> （wrangler 4.79→4.118、react 19.2.5→19.2.8、vite 8.0.8→8.2.0 等）。
> ローカルのテスト・ビルド・dry-run は全て通っているが、**本番デプロイ後に下記の smoke を必ず実行**すること。
> 一度実施したらこの申し送りは削除してよい。

---

# iOS 実機での確認（todo / shelf 共通）

「ビルド → インストール → 起動 → プロセス生存」までは CLI で完結できる。
Xcode を開いて Cmd+R する必要はない。画面の目視が要る部分だけ人に依頼する。

```bash
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
# Model 列にスペースが入るので列番号では取れない。UDID の形で抜く
DEV=$(xcrun devicectl list devices | grep "available (paired)" \
  | grep -oE '[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}' | head -1)

cd apps/todo/ios          # shelf は apps/shelf/ios
PROJ=TodoApp; BUNDLE=com.d0ne1s.todoapp    # shelf は PROJ=Shelf; BUNDLE=com.d0ne1s.shelf

# 1. 実機向けビルド（署名・プロビジョニングの解決までここで確認できる）
xcodebuild -project "$PROJ.xcodeproj" -scheme "$PROJ" -destination "id=$DEV" -configuration Debug build

# 2. install → launch
APP=$(xcodebuild -project "$PROJ.xcodeproj" -scheme "$PROJ" -destination "id=$DEV" -configuration Debug \
  -showBuildSettings 2>/dev/null | awk -F' = ' '/ BUILT_PRODUCTS_DIR /{print $2}' | head -1)/$PROJ.app
xcrun devicectl device install app --device "$DEV" "$APP"
xcrun devicectl device process launch --device "$DEV" --terminate-existing "$BUNDLE"

# 3. 10秒ほど置いて同じ pid で生きているか（クラッシュ再起動の検出）
sleep 10 && xcrun devicectl device info processes --device "$DEV" | grep "$PROJ"
```

- `BUILD SUCCEEDED` ＋ install 成功 ＋ 10秒後も同じ pid → 起動まわりは pass
- TodoApp では `TodoWidgetExtension` のプロセスも出ればウィジェットが読み込まれている
- **端末がロックされていると失敗するが、症状が段階によって違う**（どれも実機側の異常ではないので、まず解除してリトライする）
  - ビルド: `Timed out waiting for all destinations ... may need to be unlocked`
  - install: **ロック中でも成功する**
  - launch: `FBSOpenApplicationServiceErrorDomain error 1` / `CoreDeviceError error 10002`
  - 作業中に再ロックされることがあるので、install が通ったのに launch だけ落ちたらまずロックを疑う
- 実機ビルドはシミュレータビルドと違って**署名・プロビジョニングまで解決する**ので、`.xcodeproj` の再生成やパス変更の後はこれを通しておくと Xcode で詰まらない
- 以下は画面を見ないと判定できないのでユーザーに依頼する: 一覧の表示内容、タスクの追加・完了、ウィジェットの表示更新、shelf の「今日へ移動」が todo 側に反映されるか

## ウィジェットへの push（todo）

書き込みのたびに API が APNs へ送った結果を Workers のログに `{"widgetPush":"sent"|"failed",...}` で出している。中身を変えない PATCH を1件送って、ログで APNs の応答を見る。

```bash
cd apps/todo/api && (npx wrangler tail todo-app-api --format json > /tmp/tail.log 2>&1 &); sleep 8
set -a; . ../ios/.env; set +a; B=https://todo-app-api.d0ne1s-todo.workers.dev
T=$(curl -s -H "Authorization: Bearer $API_SECRET" $B/todos | jq -c '[.todos[] | select(.completed|not)][0] | {id, title}')
curl -s -X PATCH -H "Authorization: Bearer $API_SECRET" -H "Content-Type: application/json" \
  -d "$(echo $T | jq -c '{title}')" $B/todos/$(echo $T | jq -r .id)
sleep 6; pkill -f "wrangler tail todo-app-api"; grep -oE '\\"widgetPush[^}]*}' /tmp/tail.log
```

- `sent` → APNs が受け付けた（鍵・topic・トークンは正しい）。`failed` の `reason` が `DeviceTokenNotForTopic` なら topic、`InvalidProviderToken` なら鍵・キー ID・Team ID を疑う。登録済みのトークンは `npx wrangler d1 execute todo-app-db --remote --command "SELECT substr(token,1,8), updated_at FROM widget_push_tokens"`
- 受け付けた後にウィジェットが読み直したかは、ウィジェットの読み直し（**日付なしの** `GET /todos`。アプリは `?date=` を付ける）がログに来るかと、ウィジェット右上の「HH:mm 更新」で見る。iOS が予算次第で遅らせる・捨てるので、届かないこと自体は失敗と限らない
- Python の `urllib` は Cloudflare に 403 で弾かれる。API を叩くのは curl で

## 共有シート（Today / Shelf）

各アプリの `ShareExtension/` が共有シートの「Today」（todo）・「Shelf」（shelf）になる。アプリに埋め込まれているかと、Info.plist の中身はビルド成果物で見られる。

```bash
DD=<derivedDataPath>/Build/Products/Debug-iphonesimulator
ls $DD/TodoApp.app/PlugIns $DD/Shelf.app/PlugIns   # TodoShareExtension.appex / ShelfShareExtension.appex
plutil -p $DD/Shelf.app/PlugIns/ShelfShareExtension.appex/Info.plist | grep -E "DisplayName|Principal|Supports"
```

- 共有シートからの動作は人に頼む（mini の Xcode には Simulator.app が無く、シミュレータの画面を操作できない）: X のポストと Safari のページをそれぞれ共有 → 「Today」「Shelf」が並ぶ → タイトルの初期値（X は URL しか渡さないのでページから取ったタイトル）→ 「追加」で todo は今日のタスク（末尾に URL）、shelf は Shelf のセクションなしにタスク＋URL のコメント
- 共有シートに出ないときは、一度アプリ本体を起動する・共有シートの「その他」で有効にする

## 外出先の iPhone に入れる（OTA）

`mise run shelf:ota` / `todo:ota`（mini で。nyshk97/ios-ota の `ios-ota publish` を呼ぶ。`ios-ota list` で配っている版、ビルドのログは `~/Library/Logs/ios-ota/<製品>.log`）。iPhone が同じ Wi-Fi に無く `*:device` が「ペアリング済みの実機が見つからない」（`devicectl list devices` で `unavailable`）のときに使う。

```bash
H=https://tsubasamac-mini.tail9fb38b.ts.net
curl -s $H/ota/ | grep -o '<a href="[^"]*">[^<]*'           # アプリの一覧（shelf/・station/・todo/）
curl -s $H/ota/shelf/ | grep -oE '(最新を入れる|1 つ前に戻す)'   # 2 回目からは「1 つ前に戻す」も出る
# manifest が指す ipa が 200 か・ipa のプロファイルに iPhone が入っているか
D=$(ls ~/Library/Application\ Support/ios-ota/shelf | grep '^20' | tail -1)
T=$(mktemp -d); unzip -q ~/Library/Application\ Support/ios-ota/shelf/$D/Shelf.ipa -d $T
security cms -D -i $T/Payload/Shelf.app/embedded.mobileprovision | grep -A3 ProvisionedDevices
```

- 入るかどうかの最後は iPhone の Safari で `https://tsubasamac-mini.tail9fb38b.ts.net/ota/shelf/` を開いて「最新を入れる」を押す（人の操作）
- 配るサーバー（LaunchAgent `local.nyshk97.ios-ota`・127.0.0.1:7381）と置き場（`~/Library/Application Support/ios-ota/<アプリ>/`）は station など他の iOS アプリと共有（しくみは nyshk97/ios-ota の README）

---

# todo（`apps/todo/`）

## API

- テスト実行: `cd apps/todo/api && npm test`

### API deploy 後の本番 smoke

`apps/todo/ios/.env` の `API_SECRET` を使う（`.dev.vars` は production secret と一致しないことがある）。
**読み取り（正常系＋D1）と認可の両方**を確認する。認可だけでは Worker 起動しか分からず、D1 の疎通を見逃す。

```bash
API=https://todo-app-api.d0ne1s-todo.workers.dev
SECRET=$(grep '^API_SECRET=' apps/todo/ios/.env | cut -d= -f2-)

# 1. 正常系＋D1 読み取り: 200 で配列が返る
#    日付は未来日にする。今日を指定すると carry-over の INSERT が走り読み取り専用でなくなる
#    （todos.ts の GET は date === today のとき未完了タスクを自動繰り越しする）
curl -s -o /tmp/todo.json -w '%{http_code}\n' -H "Authorization: Bearer $SECRET" "$API/todos?date=2099-01-01"
jq -e '.todos | type == "array"' /tmp/todo.json   # 配列が返れば D1 まで到達している（空配列でよい）

# 2. 認可: secret なしは 401
curl -s -o /dev/null -w '%{http_code}\n' "$API/todos?date=2099-01-01"

# 3. 未来日への POST は 403（DB に作成されないので副作用なし）
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H "Authorization: Bearer $SECRET" \
  -H 'Content-Type: application/json' -d '{"title":"smoke","date":"2099-01-01"}' "$API/todos"
```

- 1 が `200` かつ `.todos` が配列 → Worker・認証・D1 すべて OK
- 2 が `401`、3 が `403` → 認可 OK
- **注意**: Claude Code の Bash から `curl` だけ DNS を引けないことがある。その場合は
  `agent-browser` で開くか `! curl ...` でユーザーのターミナルに逃がす（グローバル CLAUDE.md 参照）

### 「削除したタスクが復活する」の切り分け

自動繰り越し（`carryOverIfNeeded`）が再発動していないかを見る。復活したタスクは**新しい id** を持つのが特徴。

```bash
cd apps/todo/api

# 1. 今日の分が繰り越し済みとして記録されているか（1 行あれば再繰り越しは起きない）
npx wrangler d1 execute todo-app-db --remote \
  --command "SELECT * FROM carry_overs ORDER BY date DESC LIMIT 3"

# 2. その日の繰り越し行が「いつ」作られたか
npx wrangler d1 execute todo-app-db --remote \
  --command "SELECT date, created_at, COUNT(*) AS n FROM todos WHERE carried_over = 1 GROUP BY date, created_at ORDER BY date DESC LIMIT 10"
```

- 2 の `created_at` は正常なら**前日 15:0x UTC**（= JST 0:00 ちょうど、その日最初の GET）に揃う。
  日中の時刻が出ている／同じ date に created_at のグループが 2 つ以上ある → **再繰り越しが起きている**
- 1 に今日の行が無いのに todos には今日の行がある → マーカーの取りこぼし。次の GET で繰り越しが走る

回帰テストは `api.test.ts` の「繰り越したタスクを全部削除しても、次の GET で復活しない」。
修正前のコードに戻すと `expected [ … ] to have a length of +0 but got 2` で落ちる。

## iOS アプリ

- 実機にインストール: `mise run todo:build:ios` → Xcode で iPhone を選択して Cmd+R
- シミュレータ向けビルド検証 (CLI): `bash scripts/generate-projects.sh && xcodebuild -project apps/todo/ios/TodoApp.xcodeproj -scheme TodoApp -sdk iphonesimulator -configuration Debug -destination 'generic/platform=iOS Simulator' CODE_SIGN_IDENTITY="" CODE_SIGNING_REQUIRED=NO CODE_SIGNING_ALLOWED=NO build`

## macOS アプリ

- 開発用のビルド＆起動: `mise run todo:build:mac`（未署名。配布物ではない）

### 昼/夜テーマの切り替わり直後の描画（22 時を待たずに確認する）

Debug ビルド限定の環境変数で時刻とパネルの開閉を駆動する（`Theme.swift` / `TodoApp.swift` の `#if DEBUG`）。常用版（`/Applications`）は止めずに、別の derivedData から**バイナリを直接起動**して並走させる。

```bash
cd apps/todo/macos
xcodebuild build -project TodoMac.xcodeproj -scheme TodoMac -configuration Debug -destination 'platform=macOS' \
  -derivedDataPath /tmp/todomac-dbg CODE_SIGN_IDENTITY="-" CODE_SIGNING_REQUIRED=NO -quiet
BIN=/tmp/todomac-dbg/Build/Products/Debug/TodoMac.app/Contents/MacOS/TodoMac

# 20 秒で時刻上は夜になるが、画面への反映は ThemeClock の 30 秒タイマー待ち（= 起動約 30 秒。指定値から最大 30 秒遅れる）。
# 下の sleep はこの前提で決めてあるので、NIGHT_AFTER を変えたら撮影時刻も「次の 30 秒刻み + 余裕」に直す。
# TODOMAC_DEBUG_REOPEN=8,45 を足すと 8 秒で隠して 45 秒で開き直す（開く瞬間に反映されるのでタイマー待ちは無い）
# （ステータスアイテムの AXPress は NSApp.currentEvent が nil で素通りするので開閉もフックで行う）
TODOMAC_DEBUG_NIGHT_AFTER=20 "$BIN" & PID=$!
sleep 10
WID=$(osascript -l JavaScript -e 'ObjC.import("CoreGraphics"); const ws = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(16, 0))); const w = ws.find(w => w.kCGWindowOwnerPID == '"$PID"' && w.kCGWindowBounds.Height > 300); w ? String(w.kCGWindowNumber) : ""')
screencapture -x -o -l "$WID" /tmp/theme-day.png
sleep 30   # 起動 40 秒 = ThemeClock の 30 秒 tick より後、todo 再取得の 60 秒タイマーより前。テーマ変化だけで全体が切り替わること
screencapture -x -o -l "$WID" /tmp/theme-night.png
kill $PID
```

- 判定は目視でなくピクセルで行う。**`ForEach` の行**（未完了のチェックボックス＝昼 `255,255,255` / 夜 `56,56,58`、完了のチェック fill＝昼 `237,199,76` / 夜 `217,184,72`）が、ヘッダー・背景と同じ側の色になっていること。完了行は昼と夜が似た色なので目視だと取り残しを見落とす
- 2026-09-20 に報告された「行だけ昼色のまま残り、クリックで直る」は、この手順でも修正前コードで再現できなかった（可視のまま／隠して開く／Release 構成 のいずれも正常に切り替わった）。再発したら、再現条件の手がかり（直前にした操作・パネルを開いた時刻）を控える

### shelfのパネル（右Optionの2回押し）

Debugビルド限定の環境変数で、パネルの開閉・表示するページ・ページの中で実行するJSを指定する（`ShelfPanel.swift`・`TodoApp.swift`の`#if DEBUG`）。ビルドは上の「昼/夜テーマ」と同じ。

| 環境変数 | 動き |
|---|---|
| `TODOMAC_DEBUG_SHELF=<開く秒>[,<隠す秒>]` | 起動からの秒数でshelfのパネルを開く・隠す |
| `TODOMAC_DEBUG_SHELF_URL=<URL>` | 本番のWeb版の代わりに表示するページ（`file://`も可） |
| `TODOMAC_DEBUG_SHELF_JS=<JSのファイル>` | ページを読み込み終えた2秒後に実行する。指定している間は、普段のブラウザを開かずにログだけ残す |
| `TODOMAC_DEBUG_LOG=<ファイル>` | `didFinish`・`show`・`hide`・`openExternally`・`runOpenPanel`・JSの結果を追記する |

```bash
BIN=/tmp/todomac-dbg/Build/Products/Debug/TodoMac.app/Contents/MacOS/TodoMac
# 本番のWeb版を読み込めるか（データは読むだけにする）
echo "(() => JSON.stringify({ w: innerWidth, title: document.querySelector('header')?.innerText, overflowX: document.documentElement.scrollWidth > innerWidth }))()" > /tmp/probe.js
TODOMAC_DEBUG_SHELF=5 TODOMAC_DEBUG_LOG=/tmp/shelf.log TODOMAC_DEBUG_SHELF_JS=/tmp/probe.js "$BIN" & PID=$!
sleep 12; cat /tmp/shelf.log; kill $PID
```

- `js result=`の行に`key=true firstResponder=WKWebView`と、`editMenuShortcuts=`に`xcv`（⌘X・⌘C・⌘Vのメニュー）が出ること。スクショは「昼/夜テーマ」と同じく`screencapture -x -o -l <ウィンドウ番号>`で撮る
- リンクの振り分け・ファイル選択は、テスト用のHTML（`target="_blank"`のリンク・ほかのサイトへのリンク・同じフォルダへのリンク・`<input type="file">`）を`TODOMAC_DEBUG_SHELF_URL=file://…`で表示し、JSで`click()`する。前の2つは`openExternally <URL>`、同じフォルダへのリンクは2回目の`didFinish`、ファイル選択は`runOpenPanel`がログに出る。ファイル選択は`runModal`で止まるので、確認したら`kill`する
- **2回押しの判定は、`CGEvent`を`postToPid`でDebug版にだけ送って確認する**（アクセシビリティの許可がないDebug版でも、ローカルのモニターには届く）。`flagsChanged`のイベントに、右Optionなら`keyCode 61`・`flags 0x100 | 0x80000 | 0x40`（離すときは`0x100`）を入れ、`timestamp`に`DispatchTime.now().uptimeNanoseconds`を入れる。見るのは次の5つで、パネルが出たかはログの`show`と`CGWindowListCopyWindowInfo`で判定する
  - 1回だけ → 出ない
  - 間を500ms空けて2回 → 出ない
  - 間にCキーを押す → 出ない
  - 右Commandを押したまま2回 → 出ない
  - 続けて2回 → 出る
- **表示中に2回押すと、ほかのアプリが前面でも閉じること**（todo・shelfとも）。同じ方法で「2回押しで開く → `osascript -e 'tell application "Finder" to activate'` → もう一度2回押す」と送り、`CGWindowListCopyWindowInfo`でパネルが消えたかを見る。Finderを前面にしないと、前面のときだけ閉じる不具合があっても閉じるので気づけない。todoは起動直後に出ているパネルで試さず、一度閉じて2回押しで開き直してから試す（2026-12-26）
- 読み込みの途中の⌘Rで前の読み込みがキャンセル（`NSURLErrorDomain error -999`）されても、失敗に数えないこと。同じ方法で⌘R（`keyCode 15`・`flags 0x100 | 0x100000 | 0x8`のkeyDown）を3ms間隔で3〜4回送ると、ログに`-999`が出る。そのあと右Optionの2回押しで隠して開き直し、`didFinish`の数が増えていなければよい（失敗に数えていた修正前は、開き直したときにページごと読み直して1つ増えた）
- 会話のBashから起動したDebug版は、`NSApp.activate`しても前面のアプリにならないことがある（Finderが前面のまま。2026-12-26は前面になった。System Eventsの`set frontmost`でも変わらない）。そのため、キー入力・貼り付け・日本語入力は、人の手で確認する
- miniで`xcodebuild`がパッケージの取得（`waitForRemoteSourcePackagesToFinishLoading`）で止まったまま進まないときは、miniの画面に「xcodebuildがキーチェーン内の"github.com"に保存されている機密情報を使用しようとしています」のダイアログが出ていないかを見る（2026-12-20。CPUは0%、出力もない）。SwiftPMのキャッシュ（`~/Library/Caches/org.swift.swiftpm/artifacts/`）にSparkleのその版のzipがないと、GitHubから取得しようとしてこの許可を待つ。zipを`curl`で取得し、`Package.swift`の`checksum`と`shasum -a 256`が一致するのを見てから、キャッシュのファイル名（`https___github_com_sparkle_project_Sparkle_releases_download_<版>_Sparkle_for_Swift_Package_Manager_zip`）で置くと止まらなくなる。止まったxcodebuildの分のダイアログは、終了させても画面に残るので「拒否」で閉じる
- miniで初めてリリースするときは、`sign_update`がSparkleの鍵を使う許可のダイアログを出して止まる。miniのログインのパスワードを入れて「常に許可」を押す（2026-12-20に済み）

### 署名まわりだけ確認する（notarize を飛ばす・1 分程度）

```bash
mise run todo:build:sign-only
```

- `==> 署名 OK（adhoc でない / Team VYDUR99LAM / timestamp あり / runtime / get-task-allow なし）` が出ること
- **`build/TodoMac.zip` が作られていないこと**（`ls build/`）。このモードは配布 ZIP を作らない。
  作ってしまうと未検証の成果物が後段（release）に拾われる

署名属性を自分の目で見るなら:

```bash
APP=build/derived/Build/Products/Release/TodoMac.app
codesign -dvv "$APP" 2>&1 | grep -E "Signature|TeamIdentifier|Timestamp|flags"
codesign -d --entitlements - "$APP"   # get-task-allow が出ないこと
```

### 成果物が中途半端に残らないことの確認

notarize は途中で落ちる工程が多いので、失敗しても `build/TodoMac.zip` を残さない作りになっている。
存在しないプロファイルを渡すと安全に再現できる:

```bash
NOTARY_PROFILE=nonexistent-profile-for-test bash scripts/build.sh; echo "exit=$?"
ls build/*.zip
```

`exit=1` で終わり、ZIP が 1 つも無いこと（提出用の `TodoMac-notarize.zip` も `trap` で消える）。

### Gatekeeper の確認（配布経路の模擬）

`brew` 経由で入るアプリには quarantine 属性が付く。属性を付けた状態で起動できるかが staple の効き目そのもの。
**常駐アプリなので、旧プロセスを終了して消えるのを待ってから差し替える**
（残っていると `open` しても既存プロセスが前面化されるだけで「起動できた」と誤認する）。

```bash
STAGE=$(mktemp -d) && ditto -x -k build/TodoMac.zip "$STAGE"
osascript -e 'tell application "TodoMac" to quit'
until ! pgrep -x TodoMac >/dev/null; do sleep 1; done
rm -rf /Applications/TodoMac.app && ditto "$STAGE/TodoMac.app" /Applications/TodoMac.app
xattr -w com.apple.quarantine "0081;$(printf %x $(date +%s));Safari;$(uuidgen)" /Applications/TodoMac.app
open /Applications/TodoMac.app && pgrep -x TodoMac
spctl --assess --type execute -vv /Applications/TodoMac.app   # source=Notarized Developer ID
```

Gatekeeper のダイアログが出ずに起動すれば pass。**確認後は属性を消して起動し直す**
（付いたままだと App Translocation で `/private/var/folders/.../AppTranslocation/` から実行され続ける）:

```bash
osascript -e 'tell application "TodoMac" to quit'
until ! pgrep -x TodoMac >/dev/null; do sleep 1; done
xattr -d com.apple.quarantine /Applications/TodoMac.app
open /Applications/TodoMac.app
ps -o pid,comm -p "$(pgrep -x TodoMac | head -1)"   # /Applications/... から動いていること
```

最後にメニューバーから開いてタスクが取得できる（サーバー同期が通る）ことを目視で確認する。

## リリース

- 配布用ビルド: `mise run todo:build`（署名 + notarize + staple + 配布 ZIP の検証。数分かかる）
  - `status: Accepted` / `The staple and validate action worked!` /
    配布 ZIP を展開しての `spctl --assess` → `source=Notarized Developer ID` が全部出ること
- リリース作成: `mise run release:todo [patch|minor|major|x.y.z]`（**実行すると即公開される**。Claude Code のセッションから叩いてよい）
  - notarize を push より前に通す。push 前に失敗したら bump commit は trap で巻き戻り、remote も作業ツリーも元に戻る
  - **リリースノートは `apps/todo/macos/CHANGELOG.md` の `[Unreleased]` から作る**（GitHub Release の本文と Sparkle の更新ダイアログの両方）。
    叩く前にセッションが `git log <前回タグ>..HEAD -- apps/todo/macos packages/todo-shared` を読んで埋めて commit する。
    空のまま叩くと事前チェックで止まる（`python3 scripts/changelog.py check` で単体確認できる）
  - 事前チェックは他に: origin/main と一致・画面ロック・Developer ID 証明書・notary プロファイル・Sparkle 鍵（keychain account `todo-mac`）
- Sparkle はローカルビルド（Debug）では動かない（コードの `#if !DEBUG` と、plist の feed が Release 構成限定の二重防御）:
  ```bash
  /usr/libexec/PlistBuddy -c 'Print :SUFeedURL' /tmp/todomac-dbg/Build/Products/Debug/TodoMac.app/Contents/Info.plist   # → 空文字
  /usr/libexec/PlistBuddy -c 'Print :SUFeedURL' build/derived/Build/Products/Release/TodoMac.app/Contents/Info.plist      # → feed URL
  ```
  `mise run todo:build:sign-only` は Sparkle.framework 内部（Downloader.xpc / Installer.xpc / Updater.app / Autoupdate）の adhoc 残存と secure timestamp、
  成果物 plist の `SUFeedURL` = 配信先、`SUPublicEDKey` の有無も見る
- リリース後: `gh release view v<ver> --repo nyshk97/todo-app --json body` が CHANGELOG の該当セクション、
  `curl -sL https://github.com/nyshk97/todo-app/releases/latest/download/appcast.xml` の `<description>` に同じ内容

**`xcrun notarytool history --keychain-profile nyshk97-notary` が通らないときは画面ロックを疑う**
（資格情報は data-protection keychain にあり、ロック中は「プロファイルが無い」ように見える）。
判定は `ioreg -n Root -d1 -a | plutil -extract IOConsoleLocked xml1 -o - -` が `<true/>` かどうか。

---

# shelf（`apps/shelf/`）

## API

- テスト実行: `cd apps/shelf/api && npm test`（2026-11-01 から全件通る。テスト用スキーマは `src/test/helpers.ts` の `SCHEMA` で、マイグレーションを足したらここも直す）
- 繰り返し（Recurring）の複製は `src/test/recurring.test.ts`。`materializeRecurring(env, "YYYY-MM-DD")` に日付を渡して呼ぶので、日付を待たずに確かめられる

### Recurring の cron をローカルで起こす

本番の DB に触らず、0002 までの状態に既存データを置いてから 0003 を当てる → cron を起こす、まで通せる。

```bash
cd apps/shelf/api
P=<scratchpad>/wrangler-state   # 使い捨ての置き場
npx wrangler d1 migrations apply todo-shelf-db --local --persist-to $P
npx wrangler dev --test-scheduled --port 8799 --persist-to $P &
# Recurring にタスクを作って PATCH で repeat_unit / repeat_interval を付けてから
curl -s "http://localhost:8799/__scheduled?cron=0+20+*+*+*"   # → "Ran scheduled event"
# Shelf のセクションなしの先頭（position が最小）に複製が入り、元の期日が次の回へ進む
```

- ログに `{"recurring":"done","today":...,"created":N}` が出る。本番では Workers Logs で同じ行を探す
- Web をこの API に向けるときは `VITE_API_URL=http://localhost:8799 VITE_API_SECRET=<.dev.vars の値> npx vite`

### API deploy 後の本番 smoke

`apps/shelf/web/.env.production` の `VITE_API_SECRET` を使う。読み取り専用なので副作用がない。

```bash
API=https://todo-shelf-api.d0ne1s-todo.workers.dev
SECRET=$(grep '^VITE_API_SECRET=' apps/shelf/web/.env.production | cut -d= -f2-)

# 1. 正常系＋D1 読み取り
curl -s -o /tmp/shelf-p.json -w '%{http_code}\n' -H "Authorization: Bearer $SECRET" "$API/projects"
jq -e 'length > 0' /tmp/shelf-p.json          # プロジェクトが1件以上returnされれば D1 まで到達
curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $SECRET" "$API/sections"

# 2. 認可: secret なしは両方とも 401
curl -s -o /dev/null -w '%{http_code}\n' "$API/projects"
curl -s -o /dev/null -w '%{http_code}\n' "$API/sections"
```

- 1 がどちらも `200` かつ `/projects` が非空 → Worker・認証・D1 すべて OK
- 2 がどちらも `401` → 認可 OK。**`/sections` を省略しない**こと（ベアパスなので
  `app.use("/sections", auth)` の付け忘れは `/projects` だけ見ても検知できない）

## Web

### コード変更後のビルド検証

Web UI 変更後に TypeScript と Vite の本番ビルドが通ることを確認する。

```bash
cd apps/shelf/web
npm run build
```

- 末尾に `✓ built in` が出れば pass
- 型エラーや Vite build error が出たら fail
- **`.env.production` が無い / 雛形のままだと意図的に fail する**（`vite.config.ts` のガード）。
  ビルドが通るかだけ見たいときは `.env.example` をコピーして `VITE_API_SECRET` にダミー値を入れる

### Web deploy 後の本番 smoke

`mise run shelf:deploy:web` は**手元でビルドした bundle をそのまま publish する**（Pages ダッシュボードの
環境変数は注入されない）。デプロイ後は「本番 API を向いているか」を必ず確認する。

```bash
# 1. bundle にアプリ固有の localhost が焼き込まれていないこと（0 であること）
grep -o "localhost:8787\|localhost:8788" apps/shelf/web/dist/assets/*.js | wc -l
# 2. 本番 API のホスト名が入っていること
grep -o "todo-shelf-api\.[a-z0-9.-]*workers\.dev" apps/shelf/web/dist/assets/*.js | head -1

# 3. 公開サイトが本番 API に接続して一覧を描画すること
agent-browser --session verify open https://todo-shelf-web.pages.dev
agent-browser --session verify wait --load networkidle
# networkidle だけでは早すぎる。描画完了（「読み込み中...」の消滅）まで待つ
agent-browser --session verify wait --fn '!document.body.innerText.includes("読み込み中")'
agent-browser --session verify network requests --type xhr,fetch --status 2xx
agent-browser --session verify screenshot
```

- 1 が `0`、2 が本番ホスト → 焼き込み OK
- 3 で `todo-shelf-api...workers.dev` への fetch が `2xx` で、スクリーンショットにタスク一覧が出れば pass
  （エラー表示や localhost への失敗リクエストがあれば fail）
- **`wait --load networkidle` の直後に撮ると必ず「読み込み中...」になる**（fetch は飛んでいるが
  レスポンス反映前に networkidle が成立し、`network requests` に status もまだ出ない）。
  正常なデプロイを fail と誤判定するので、`wait --fn` を必ず挟む
- **React Router 由来の汎用文字列 `http://localhost` は bundle に1件残る**ので、
  「localhost がゼロ」ではなく**アプリ固有の `localhost:8787` / `localhost:8788` がゼロか**で判定する

### UI 変更後のローカル表示確認

ローカルの Vite サーバーで対象画面を開き、変更した UI が意図した状態で表示されることを確認する。

```bash
cd apps/shelf/web
VITE_API_URL=https://todo-shelf-api.d0ne1s-todo.workers.dev npm run dev -- --host 127.0.0.1 --port 5173
```

- `http://127.0.0.1:5173/` をブラウザで開き、対象 UI を目視確認できれば pass
- API データが必要な確認では、データ作成や削除を伴わない操作に留める

### 書き込む操作を手元の API で通しで確かめる（今日へ移動・その取り消しなど）

shelf と todo の両方を書き換える操作は、本番に触らないよう手元に両方の API を立てて確かめる。
todo API の CORS は本番の Web のオリジンしか通さないので、`start.sh` が todo の前に中継を挟む。

```bash
bash scripts/shelf/local-stack/start.sh <scratchpad>/stack &   # shelf API :8799 / todo API :8798 / 中継 :8797 / Web :5174
python3 -I scripts/shelf/local-stack/seed.py                   # Shelf・Backlog とタスク。何度流してもよい。Backlog の id を出す
agent-browser --session e2e open "http://127.0.0.1:5174/projects/<Backlog の id>"
curl -s "http://localhost:8797/todos?date=$(TZ=Asia/Tokyo date +%F)"   # todo 側の今日の中身（中継が認証を足す）
```

- **「元に戻す」のトーストは 6 秒で消える**。押す・トーストを確かめる・元に戻す、を CLI で 1 手ずつ打つと間に合わない（撮影と確認で消えた実例）。`eval --stdin` の async 関数の中で、ボタンの出現を待ってはすぐ押す形で通す
- 取り消しの途中の失敗は、同じ eval の中で `window.fetch` を差し替え、最初の `DELETE /todos/:id` だけ reject させて試す。「元に戻せませんでした」→ shelf には戻り todo には残る → 「再試行」で todo が 0 件、になれば pass（2 回目の restore の 400 を「済み」として先へ進めている）

### D&D（dnd-kit）の回帰確認

D&D まわり（ProjectView のドラッグハンドラ、collision detection）を変更したときに確認する。
**「UI 上動いて見えるか」ではなく「永続化リクエストが飛んだか」を判定基準にする**（onDragOver の楽観的更新だけで見た目は成功するため）。

```bash
# ドラッグは eval で PointerEvent を合成する（dnd-kit の PointerSensor は合成イベントでも動く）。
# ⠿ ハンドルに pointerdown → 5px 超の pointermove を数回（各 80〜100ms 空ける）→ pointerup
agent-browser --session verify eval --stdin <<'EVALEOF'
(async () => {
  const spans = () => Array.from(document.querySelectorAll("span"));
  const titleSpan = spans().find((s) => s.textContent === "<ドラッグするタスク名>");
  const handle = Array.from(titleSpan.parentElement.children).find((c) => c.textContent === "⠿");
  const r = handle.getBoundingClientRect();
  const sx = r.x + r.width / 2, sy = r.y + r.height / 2;
  const tx = <ドロップ先x>, ty = <ドロップ先y>;  // 移動先セクションの「タスクを追加」ボタンの getBoundingClientRect() 等から取る
  const fire = (type, tgt, x, y) => tgt.dispatchEvent(new PointerEvent(type, {
    bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse",
    isPrimary: true, button: type === "pointermove" ? -1 : 0, buttons: 1, clientX: x, clientY: y }));
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  fire("pointerdown", handle, sx, sy);
  await sleep(50);
  for (let i = 1; i <= 6; i++) { fire("pointermove", document, sx + (tx-sx)*i/6, sy + (ty-sy)*i/6); await sleep(100); }
  fire("pointerup", document, tx, ty);
  await sleep(500);
  return "done";
})()
EVALEOF
# 永続化の裏取り: PATCH が飛んで 2xx か
agent-browser --session verify network requests --method PATCH
```

- 確認パターン: ①別タスクの真上へのドロップ ②**移動先セクション末尾の空き領域へのドロップ**（over が自分自身になる経路。2026-08-18 のバグはここだけ PATCH が飛ばなかった）③その場に置き直し（PATCH が飛ばないこと）
- ドロップ後にリロードして配置が維持されていれば pass。UI 上移動して見えても PATCH が無ければ fail
- 失敗パスは `network route "**/tasks/reorder" --abort` で遮断してからドラッグし、トースト表示＋元の位置への巻き戻しを確認する
- ローカル DB が空なら `npx wrangler d1 migrations apply todo-shelf-db --local` 後にプロジェクト・セクション・タスクを INSERT して使う

### キャッシュ層（TanStack Query）の回帰確認

キャッシュまわり（クエリキー、invalidate、persister 設定）を変更したときに確認する。agent-browser で:

```bash
agent-browser --session verify open http://localhost:5174 && agent-browser --session verify wait --load networkidle
# 1. localStorage にキャッシュが永続化されているか
agent-browser --session verify eval 'JSON.parse(localStorage.getItem("todo-shelf-query-cache")).clientState.queries.map(q => q.queryKey)'
# 2. API を遮断してリロードしてもキャッシュから描画されるか
agent-browser --session verify network route "http://localhost:8787/**" --abort
agent-browser --session verify open http://localhost:5174 && agent-browser --session verify wait 1500 && agent-browser --session verify screenshot
```

- 1 で `["projects"], ["sections"], ["upcoming"], ["tasks", <projectId>]` が出れば pass
- 2 のスクリーンショットでタスク一覧が表示されていれば pass（「読み込み中...」やエラー表示なら fail）
- 変更操作（追加・削除・更新）の後は `network requests --type xhr,fetch` で該当クエリの refetch（invalidate）が飛んでいることを確認する

### フォーカス復帰時・定期の再取得（focusManager / refetchInterval）

フォーカス再取得やポーリング設定（main.tsx）を変更したときに確認する。API リクエストの発生時刻は Performance API で取る:

```bash
# focus イベントを合成して再取得が飛ぶか（staleTime 30秒を超えてから実行すること）
agent-browser --session verify eval 'window.dispatchEvent(new Event("focus")); "dispatched at " + Math.round(performance.now())'
agent-browser --session verify wait 2000
agent-browser --session verify eval 'JSON.stringify(performance.getEntriesByType("resource").filter(e => e.name.includes("localhost:8787")).map(e => Math.round(e.startTime)))'
```

- dispatch 時刻と同時刻の API リクエスト群が増えていれば pass
- **1回目だけでなく、2回目の focus 合成でも再取得されることを必ず確認する**（`handleFocus(true)` と boolean を渡す実装ミスだと初回しか効かず、1回の確認ではすり抜ける）
- 前回取得から 30 秒以内の focus では再取得されないこと（staleTime 尊重）も正常挙動
- refetchInterval のポーリングは resource entries が約 60 秒間隔で増えることで確認できる。interval タイマーは focus 再取得のたびにリセットされるので、focus 検証は「直前の取得時刻 + 30秒 〜 + 60秒」の窓を狙う

## iOS

### コード変更後のビルド検証

Xcode を開かずに署名なしでシミュレータ向けビルドが通ることを確認する。新ファイル追加時は事前にプロジェクト生成を実行すること。

```bash
bash scripts/generate-projects.sh   # 3プロジェクトまとめて生成（Secrets.swift も生成される）
cd apps/shelf/ios
xcodebuild -project Shelf.xcodeproj -scheme Shelf \
  -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
  -configuration Debug build CODE_SIGNING_ALLOWED=NO
```

- 末尾が `** BUILD SUCCEEDED **` なら pass
- 警告抽出: `... 2>&1 | grep -E "(warning:|error:)" | grep -v AppIntents.framework`
- `AppIntents.framework` 関連 warning は AppIntents 未使用のため無視
- `xcode-select` が CommandLineTools を向いていて `requires Xcode` エラーが出る場合は `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer` を付ける

### シミュレータでの起動・UI 確認

UI 変更後、実機ビルドを依頼する前にシミュレータで起動と画面表示を確認する。

```bash
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
UDID=$(xcrun simctl list devices available | grep "iPhone Duo (" | grep -oE '[0-9A-F-]{36}')
xcrun simctl boot $UDID; xcrun simctl bootstatus $UDID -b
xcrun simctl install $UDID ~/Library/Developer/Xcode/DerivedData/Shelf-*/Build/Products/Debug-iphonesimulator/Shelf.app
xcrun simctl launch $UDID com.d0ne1s.shelf
sleep 4 && xcrun simctl io $UDID screenshot --display=primary /tmp/shelf.png  # 起動画面を目視
```

- スクリーンショットにタスク一覧が表示されていれば pass（クラッシュ・空画面なら fail）
- ログを見たい場合は `launch` を `xcrun simctl launch --console-pty $UDID com.d0ne1s.shelf > app.log 2>&1 &` に置き換える
- **注意**: シミュレータのアプリも本番 API に接続する。検証操作はデータ変更を伴わないものに留める（タップで詳細を開く、同位置ドロップ等）
- タッチ合成が必要なジェスチャー検証はグローバル CLAUDE.md の「iOS Simulator へのタッチ合成」を参照

### オフライン回帰確認

一度オンラインで読み込んで cache を作った後、機内モードで一覧が表示されること、タスク追加・削除・タイトル更新が即時反映され未同期表示になること、オンライン復帰後に同期されることを確認する。コメント/添付/due date/移動/並び替え/プロジェクト・セクション操作はオフライン中に操作できないことを確認する。

---

# capture（`apps/capture/`）

## API

- テスト実行: `mise run capture:test`（`apps/capture/api`のvitest）。2段になっている
  - 純粋な関数（`keyword.test.ts`・`capture.test.ts`）: 型の判定・日付の表・振り分けの決まり（型の上書き、日付のshelfへの回し、shoplistだけ分割、一部失敗の返事）
  - 通し（`api.test.ts`）: `wrangler deploy --dry-run`のバンドルをMiniflare（workerd）で動かし、AI（`outboundService`）と3つのAPI（`serviceBindings`に関数）を差し替える。認証・AIへのリクエストの形（`effort`・`format`・Haikuなら`thinking: disabled`）・D1の記録・AIの500／時間切れ／refusal／キーなし・行き先の全部失敗（502）を見る。`POST /pebble`は公式アプリと同じ形の本文と署名を作って送り、署名（なし・違う秘密・本文の書き換え・前後5分）・版・ジェスチャー・テストイベント・JSONの本文・同じdeliveryの再送・一部失敗のときの入れ直しを見る。マイグレーションは全部を順に当て、0001の記録が入ったDBに0002を当てる移行も見る。本番と同じバンドルなので、SDKがworkerdで動くかもここでわかる
- 型の変更（`tsc --noEmit`）: `cd apps/capture/api && npx tsc --noEmit`
- プロンプト・モデルを変えたら: `mise run capture:eval`（`scripts/eval-routing.ts`の例文を本物のClaudeに2回ずつ通す。`mise run capture:eval -- 3 claude-opus-5-5`で回数とモデルを変えられる）。最後の行が`NG 0/…`ならpass。NGの行にAIの理由が出る

### deploy 後の本番 smoke

```bash
mise run capture:smoke                                   # 代表の6例（型・AI・日付・分割）
mise run capture:smoke -- "買い物リスト、テスト用の牛乳"   # 文を指定
```

- 秘密は`apps/capture/api/.env`（`CAPTURE_SECRET`）・`apps/todo/ios/.env`・`~/shoplist/apps/ios/.env`から読む（値は出さない）
- 最初に秘密違いで`401`、そのあと各文の`message`・`method`・`destination`・`items`を出し、**入った項目をIDで消す**。本物のリストに一瞬入る（iPhoneのウィジェットにも届く）
- pass: 全部`[200]`で、行き先・題・期日が期待どおり（「明日歯医者に電話」→ Shelfに明日の期日、「牛乳と卵とバナナ」→ 買い物リストに3件）。`method=fallback`が出たらAIが落ちている → 記録の`ai_error`を見る
- 記録を見る: `cd apps/capture/api && npx wrangler d1 execute capture-db --remote --command "SELECT created_at, text, method, destination, ai_ms, ai_error FROM captures ORDER BY created_at DESC LIMIT 10"`

### Pebbleの受け口（`POST /pebble`）の本番 smoke

```bash
mise run capture:smoke:pebble                                  # 既定の文「シェルフ、captureのPebbleのテスト」
mise run capture:smoke:pebble -- "買い物リスト、テスト用の牛乳"   # 文を指定
```

- `apps/capture/api/.env`の`PEBBLE_WEBHOOK_SECRET`で、公式アプリと同じ形（multipart・署名）に作って送る（値は出さない）
- 送るもの: テストイベント → 署名なし → 違う秘密 → 文 → 同じdeliveryの再送。pass: 5行とも`OK`（200 `test`／401／401／200／200 `duplicate`）。入った項目はIDで消す
- 記録の`source`が`pebble`で、`delivery_id`・`recorded_at`が入っていること
- 指輪からの確かめ: Pebbleのアプリの設定の「Send test event」が通る → 指輪の長押しで話す → 上の記録を見る（ボタンはユーザー）。届かないときは、アプリの「Recent runs」に出た状態と本文（返した`message`の先頭）を見る

## ショートカット「マイリスト」

- 作り直し（miniで）: `mise run capture:shortcut` → miniのショートカットのアプリの取り込みの画面で「ショートカットを追加」（Stationの`desktop_ax`で`desc:ショートカットを追加`を押せる）。iCloudでiPhoneに同期される。取り込んだら表示された`rm -P`で署名済みファイルを消す
- 組み立ての確認は、音声入力の代わりに決まった文を送るテスト版で、miniでやる: `python3 apps/capture/shortcut/build-shortcut.py --out <scratchpad>/マイリストのテスト.shortcut --test-text "シェルフ、captureのショートカットのテスト"` → `/usr/bin/open -a Shortcuts <そのファイル>` → 追加 → アプリから実行（初回は送信の確認が`ShortcutsViewService`のダイアログで出る。`desktop_ax`の`app: ShortcutsViewService`で「1度だけ許可」）→「Shelfに「captureのショートカットのテスト」を入れました」が出ればpass。入ったタスクと、テスト版のショートカット（iCloudで全部の端末から消える）を消す
- 会話のBashからの`shortcuts run`は、送信の確認が出ないまま止まる。使わない

