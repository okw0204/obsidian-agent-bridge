# obsidian-agent-bridge

Muse と ChatGPT から、GitHub の指定ブランチにある許可済みの Markdown ノートと添付ファイルを読み取る。PC から push した変更も次の読み取りに反映する。書き込みを許可した接続では、ノートの新規作成・追記・範囲置換をまとめて送信できる。

KAGOYA VPS で架空 Vault を読み取る場合は、[起動・停止・復旧手順](docs/kagoya-reader.md)を参照する。

## ローカルで起動する

Node.js 26 と Git が必要。`bridge/` で `npm ci` と `npm run build` を実行する。Bridge 専用の bare リポジトリを用意し、`origin` から指定ブランチを取得できるように設定する。

| 環境変数 | 値 |
| --- | --- |
| `BRIDGE_GIT_DIR` | Bridge 専用の bare リポジトリの絶対パス |
| `BRIDGE_BRANCH` | 共有先のブランチ名。`refs/heads/` は含めない |
| `BRIDGE_ALLOWED_NOTES` | 許可するノートのリポジトリ相対パスを並べた JSON 配列。例: `["Notes/Example.md"]` |
| `BRIDGE_ALLOWED_ATTACHMENTS` | 許可する添付ファイルのリポジトリ相対パスを並べた JSON 配列。省略すると添付は取得できない |
| `BRIDGE_MUSE_TOKEN` | Muse の読み取り専用 Bearer キー。`openssl rand -hex 32` などで生成する |
| `BRIDGE_MUSE_WRITE_TOKEN` | Muse の読み書き用 Bearer キー。別の値を生成する。省略すると Muse は読み取り専用 |
| `PORT` | 待ち受けポート。省略すると `8788` |

環境変数を設定して `npm start` を実行する。待ち受け先は `127.0.0.1`。Muse のキーをリポジトリへ保存しない。専用の bare リポジトリには Git の取得に伴い許可リスト外のデータも入り得るため、Muse や Obsidian の作業用コピーとして使わない。

## ノートを読む

`GET /api/note?path=Notes%2FExample.md` に `Authorization: Bearer <Muse のキー>` を指定する。成功すると `path`、読み取ったブランチの `commit`、元のバイト数 `totalBytes`、Properties を含む `text` が返る。未認証または無効なキーには `401`、許可外・存在しないパス・シンボリックリンクには `404` を返す。共有先から最新の commit を取得できないときは `503` を返し、以前の本文で代用しない。

256 KiB を超えるノートを範囲指定なしで読むと、`413` と `totalBytes`・`maxBytes` が返る。分割して読むには次の手順で取得する。

1. `offset=0` と `limit`（1〜262144 バイト）を指定する。範囲の応答には `text` の代わりに Base64 形式の `data` が入る。
2. 2 回目以降は最初の `commit` を指定し、復号したバイト数だけ `offset` を進める。`409 revision_changed` が返ったら途中までのデータを破棄し、最初から読み直す。
3. `totalBytes` に達したらバイト列を連結し、UTF-8 として読み取る。文字の途中で分割されることがあるため、範囲ごとに文字列へ変換しない。

## ノートを編集する

Muse は読み書き用キーで `POST /api/notes/edit` に JSON を送る。ChatGPT は `edit_notes` に同じ引数を渡す。`origin` には指定ブランチへの通常の push を許可した Git 資格情報を設定する。AI 接続にはこの資格情報を渡さない。

- `commit`: 編集前に本文取得か一覧で得た共有先の commit。
- `requestId`: 同じ編集依頼を複数のバッチに分けるときは、最初のバッチの応答にある `requestId` を次のバッチにも指定する。省略すると自動で発行され、承認待ち（`409 approval_required`）でも最初の応答で受け取れる。自分で指定する場合は半角英数字と `-`、`_` の 1〜64 文字を使う。共有先の commit に残るので、依頼本文や秘密情報を入れない。
- `operations`: `path`（許可リスト内のパス）と `op` を含む操作の配列。`create`（新規作成）、`append`（末尾に追記）、`replace`（範囲を置換）には挿入する本文を `text` に指定する。
- `delete` は `path` のノートを削除する。`merge` は既存の `path` を `text` の全文で置き換え、統合元の `from` を削除する。両方とも許可リスト内の別々のノートを指定する。削除・統合の対象には同じバッチでほかの操作を指定しない。
- `replace` には `start` と `end` が必要。操作時点の本文の UTF-8 バイト位置を指定する。開始位置を含み、終了位置は含まない。`start` と `end` が等しければ挿入になる。マルチバイト文字の途中は指定できない。範囲外の Properties・改行・本文は変更しない。
- `move` は 1 回のリクエストで 1 件だけ指定する。例：`{"op":"move","path":"Notes/旧名.md","to":"Archive/新名.md"}`。移動元と移動先をどちらも許可リストに登録する。既存の移動先は上書きしない。

本運用で移動・改名を使う場合は、[隔離環境の準備](docs/kagoya-reader.md#移動と改名の隔離環境)を済ませ、書き込み用 Bridge にだけ `BRIDGE_ISOLATED_MOVE=1` を設定する。旧設定の `BRIDGE_MOVE_VAULT` が残っていると書き込み用 Bridge は起動しない。読み取り専用の Bridge は旧設定を無視する。Bridge は `PATH` 上の root 所有の `bridge-isolated-move` を引数なしで呼び、公式 Obsidian CLI は許可済みの作業用コピーだけを使い捨てコンテナで開く。読み取りのために Obsidian は起動しない。移動を有効にしなくても本文の編集は使える。

移動元と移動先は合わせて 1 ノートと数える。許可リスト内でリンクを書き換えたノートも承認判定に含める。`link_confirmation_required` が返ったら未送信なので、`question` を本人に確認し、参照先を明記してから移動をやり直す。除外ノート内のリンクは更新しない。

隔離環境を使う実機テストは、ラッパーを実行できるユーザーで `bridge/` に移動し、`BRIDGE_TEST_ISOLATED_MOVE=1 npm test` を実行する。テストには架空データを使う。`BRIDGE_TEST_MOVE_VAULT` は専用の空 Vault を直接開く開発用テストの設定であり、本運用の隔離を確認するものではない。過去のローカル・VPS での試験も本運用の受け入れには代えない。

同じノートへの複数操作は配列順に適用する。REST のリクエストは 1 MiB まで、1 バッチは 100 操作まで。大きなノートは範囲を読み、置換する部分だけ送る。新規ノートのパスも先に許可リストへ追加する。

成功時は共有先で確認した編集の `commit`、変更した `paths`、認証で決まる `source` が返る。編集が履歴に残っていても、確認時に後続の更新で対象ノートが変わっていれば `superseded: true` も返る。この場合は再送せず、共有先を読み直す。`revision_changed` の場合は読み直して編集し直す。

削除・統合・本文の空欄化（Properties だけ残る場合を含む）、または実際の変更が 10 ノート以上のときは `409 approval_required` を返す。変更案は未公開のまま保持する。同じノートは 1 件と数え、最終的に差分のないノートは数えない。元ノートを残す引用や要約は統合に含めない。

## 編集履歴を確認する

本人用ページで「編集履歴」を開く。編集依頼 ID ごとに、共有先の指定ブランチに反映したバッチが並ぶ。ID は履歴をまとめるためだけに使い、承認の要否はバッチごとに判定する。案を作り直すときは元の依頼 ID を引き継ぐ。依頼 ID のない旧バッチは 1 件ずつ表示する。

バッチの commit を選ぶと、実際に変わったノートの変更前と反映時の内容を確認できる。統合先の本文が変わらなかった場合は、変更なしと明記して反映時の本文を表示する。

後続変更があれば、最後に変更した commit と現在の内容を統合先も含めて表示する。Bridge の `move` で移動や改名をした場合は、記録した移動先をたどる。PC での改名など移動記録がない場合は、同じパスの履歴だけを確認できる。現在の許可リスト外のノートや移動先を含むバッチは内容を表示しない。

取り消しを検討するときは、残したい編集がないか見比べる。このページから変更を取り消すことはできない。

## 承認待ちの変更案を確認する

承認待ちの間は新しい編集に `409 approval_pending` を返す。通常のノート取得や検索では引き続き共有状態を確認できる。未公開の案は次の手順で読む。

1. Muse は `GET /api/proposal`、ChatGPT は引数なしの `read_proposal` で状態を確認する。承認待ちなら `status: pending` と基準の `base`、変更案の `candidate`、変更した `paths`、変更元の `source`、承認が必要な理由の `reasons`、統合元と統合先の組 `merges` が返る。待機中の案がなければ `none`、送信結果が不明だった案の反映を今回の照会で確認できた場合は `published` が返る。
2. 同じ操作に `candidate` と `path` を指定して変更後の内容を読む。削除なら `deleted: true` が返る。大きなノートでは同じ `candidate` に `offset` と `limit` を付けて分割取得する。`proposal_changed` が返ったら一覧を取り直す。

許可リストの変更で対象が許可外になった場合は `status: restricted` だけが返る。本人用ページでは内容を表示せず、却下・取消しだけを受け付ける。

## スマホで承認・却下・取消しをする

本人用ページを使うには GitHub OAuth App を用意し、コールバック URL を公開オリジンの `/owner/callback` に設定する。リポジトリへの書き込み権限は不要。次の 4 項目を設定して起動する。未設定でも承認待ちの変更案は残るが、承認・破棄には設定と再起動が必要になる。

| 環境変数 | 値 |
| --- | --- |
| `BRIDGE_OWNER_ORIGIN` | 本人用ページの公開 HTTPS オリジン。末尾の `/` は含めない |
| `BRIDGE_OWNER_GITHUB_ID` | 本人の GitHub ユーザー ID。ログイン名ではなく `gh api user --jq .id` で取得できる数値 |
| `BRIDGE_GITHUB_CLIENT_ID` | 本人用 OAuth App の Client ID |
| `BRIDGE_GITHUB_CLIENT_SECRET` | 同じアプリの Client secret。AI 接続用のキーや Git の資格情報とは別に管理する |

`/owner` から GitHub にログインし、ノート名を選んで変更前後を確認する。「承認して送信」を選ぶと、表示した変更案だけを送信し、共有先で確認した commit を表示する。直近の承認で送信した commit はページを開き直しても確認できる。却下・取消しはどちらも共有先を変えずに変更案を破棄する。

操作の有効期限は表示から 10 分間。期限切れの場合はページを開き直す。ログインは 8 時間有効で、Bridge を再起動したときもログインし直す。承認待ちの案は専用の bare リポジトリに保存される。1 つのリポジトリで複数の Bridge を同時に動かさない。

## 中断した編集の復旧

応答が届かなかったときは、新たに追記する前に変更案の状態を照会する。`published` なら反映済みの `candidate` と `requestId` が返る。`none` でも `lastPublished` があれば、直近に送信を確認した commit を共有先の履歴と照らし合わせる。承認後に送信が中断した場合は、本人用ページで改めて承認する。

`recovery_required` は依頼の記録が壊れていることを示す。Bridge を停止して専用の bare リポジトリを非公開の場所に保全する。`bridge-edit.json` には本文が含まれるため、ログに出さない。共有先の履歴と未送信の候補を確認し、完全な記録を復元できる場合は元に戻す。復元できない場合は、本人が失われる内容を確認してから記録を退避し、再起動後に未送信の候補を照会する。未反映の分だけを改めて依頼する。

移動中に強制終了した場合は、[隔離環境の復旧](docs/kagoya-reader.md#移動と改名の復旧)に従って残ったコンテナを確認する。作業用コピーは再利用しない。共有先と未完了の変更案を照合し、未反映の変更案だけを本人の指示で再送する。

## PC の編集が先に届いたとき

別のノートだけが更新された場合も、以前の承認では送信できない。`revision_changed` が返ったら、まず未公開の変更案があるか確認する。編集開始時点で基準が古ければ案は作られない。送信中に共有先が進んだ場合や通信が切れた場合は、通常編集の案も残る。通信が戻ったら、重複して編集する前に送信結果を確認する。

案の `base` が古ければ、AI に共有先の最新版と未公開案を比較してもらう。Muse の `POST /api/notes/edit` または ChatGPT の `edit_notes` で、`resolve` に未公開案の `candidate`、`commit` に最新の共有版、`operations` に競合していない分も含めたバッチ全体を指定する。`proposal_changed` なら案を読み直す。

保存や候補作成が中断すると `status: interrupted` と `reason: preparation_interrupted` が返る。通常編集の送信を確認できなければ `reason: publication_unconfirmed` が返る。どちらの場合も新しい編集は受け付けない。再起動や再接続だけでは再送しない。

本人用ページで「再送」を選ぶか、チャットで再送を依頼する。本人の指示を受けた AI は、状態確認で返った `candidate` を `{"retry":"候補の ID"}` の形で Muse の `POST /api/notes/edit` または ChatGPT の `retry_proposal` に渡す。編集内容は送り直さない。

候補がなければ保存した依頼から作り直す。承認が必要な案は本人用ページで確認する。候補が共有先の履歴にあれば再送しない。未反映で共有版が変わっていれば、上記の手順で案を作り直す。

Bridge は新しい差分と操作から承認の要否を判定し直す。同じノートで競合した場合や元の変更対象を一部取り下げた場合は、本人の承認が必要になる。対象がまったく重ならない別の案には差し替えられない。本人用ページで「最初の AI 案」と最新版、解消案を見比べ、承認して送信するか、取り消して次の編集に進む。判断するまでは、変更案の一覧にある `original.candidate` と `original.paths` からも最初の案を読める。

PC での入力や同期は止めない。端末側で起きた Git の競合はこれまでどおり手動で解消する。

## ノートを探す

REST API には本文の取得と同じ Bearer キーを使う。各操作は参照可能なノートのパス `paths` と `commit` を返す。返されたパスを本文取得の `path` に指定できる。

| 操作 | REST API | MCP ツール |
| --- | --- | --- |
| 一覧 | `GET /api/notes` | `list_notes` |
| パス・本文の検索 | `GET /api/notes/search?q=検索語` | `search_notes` (`q`) |
| 関連ノートの確認 | `GET /api/note/links?path=Notes%2FExample.md` | `list_note_links` (`path`) |

リンク確認では、フォルダーを指定したリンクを別の場所にある同名ノートへ置き換えない。リンク元が 16 MiB を超える場合は `link_source_too_large` を返す。本文の範囲取得は引き続き使える。

ローカルの受け入れテストは `bridge/` で `npm test` を実行する。架空のノートと隔離した Git リポジトリを使用し、実 Vault や GitHub の資格情報は不要。

## 添付ファイルを読む

Muse はノートと同じ Bearer キーで `GET /api/attachment` を呼ぶ。ChatGPT は `read_attachment` を使う。どちらも Vault ルートからの `path` を指定する。ノートにリンクがあっても、許可リストにない添付やシンボリックリンクは `not_found` になる。

PNG、JPEG、GIF、WebP は元の画像を返す。PDF には `page`（1 始まり）を指定する。PDF の描画には Poppler の `pdftoppm`（Debian・Ubuntu では `poppler-utils`）が必要。指定したページだけを長辺 1,200 ピクセルの PNG に変換し、PDF 全体は返さない。ページが存在しない場合や PDF を描画できない場合は `pdf_page_unavailable` を返す。

成功時には `path`、`commit`、`mimeType` と、PDF の場合は `page` を返す。Muse は Base64 の `data` を受け取り、ChatGPT は MCP の画像コンテンツを受け取る。画像は 5 MiB、PDF の元ファイルは 100 MiB まで。上限を超えると `attachment_too_large` を返す。PDF を検証する受け入れテストにも `pdftoppm` が必要。

## ChatGPT を接続する

ChatGPT を使う場合は、次の環境変数のうち任意としたものを除き、すべて設定する。設定しなければ Muse の API のみ有効になる。

| 環境変数 | 値 |
| --- | --- |
| `BRIDGE_CHATGPT_ORIGIN` | 公開 HTTPS URL のオリジン。末尾の `/` は含めない |
| `BRIDGE_CHATGPT_DATABASE` | OAuth 専用 SQLite ファイルの絶対パス。サービス利用者だけがアクセスできる永続ディレクトリに置く |
| `BRIDGE_CHATGPT_CONNECTION_KEY` | 接続確認画面に入力する秘密値。`openssl rand -hex 32` で Muse のキーとは別に生成する |
| `BRIDGE_CHATGPT_REDIRECT_URI` | ChatGPT が表示する OAuth コールバック URL。完全一致で許可する |
| `BRIDGE_CHATGPT_WRITE` | 任意。`1` で書き込み用の OAuth スコープを有効にする。既定は読み取り専用 |

リバースプロキシは公開オリジンのホストと HTTPS プロトコルを Bridge に渡し、外部から指定された転送ヘッダーは上書きする。ChatGPT には公開 URL の `/mcp` を登録し、接続確認画面で接続用キーを入力する。このキーは編集の承認用ログインや Git の資格情報とは別に管理する。

MCP ツール `read_note` は REST API と同じ本文・commit・許可範囲を使う。範囲指定には `offset`、`limit`、`commit` を使い、エラーはツール結果に入る。

編集には `notes:read notes:write` を要求して接続確認画面で許可する。既存の読み取り専用接続は自動で昇格しない。

接続を失効するには、接続確認画面の接続 ID を控え、サーバーで同じ `BRIDGE_CHATGPT_DATABASE` を設定して `npm start -- revoke-chatgpt <接続ID>` を実行する。失効は Bridge の再起動後も有効で、同じ登録を再利用できない。通常の再起動ではデータベースを残す。