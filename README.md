# obsidian-agent-bridge

Muse と ChatGPT から、GitHub の指定ブランチにある許可済みの Markdown ノートと添付ファイルを読み取る。PC から push した変更も次の読み取りに反映する。編集は提供しない。

## ローカルで起動する

Node.js 26 と Git が必要。`bridge/` で `npm ci` と `npm run build` を実行する。Bridge 専用の bare リポジトリを用意し、`origin` から指定ブランチを取得できるように設定する。

| 環境変数 | 値 |
| --- | --- |
| `BRIDGE_GIT_DIR` | Bridge 専用の bare リポジトリの絶対パス |
| `BRIDGE_BRANCH` | 読み取るブランチ名。`refs/heads/` は含めない |
| `BRIDGE_ALLOWED_NOTES` | 許可するノートのリポジトリ相対パスを並べた JSON 配列。例: `["Notes/Example.md"]` |
| `BRIDGE_ALLOWED_ATTACHMENTS` | 許可する添付ファイルのリポジトリ相対パスを並べた JSON 配列。省略すると添付は取得できない |
| `BRIDGE_MUSE_TOKEN` | Muse 専用の Bearer キー。`openssl rand -hex 32` などで生成する |
| `PORT` | 待ち受けポート。省略すると `8788` |

環境変数を設定して `npm start` を実行する。待ち受け先は `127.0.0.1`。Muse のキーをリポジトリへ保存しない。専用の bare リポジトリには Git の取得に伴い許可リスト外のデータも入り得るため、Muse や Obsidian の作業用コピーとして使わない。

## ノートを読む

`GET /api/note?path=Notes%2FExample.md` に `Authorization: Bearer <Muse のキー>` を指定する。成功すると `path`、読み取ったブランチの `commit`、元のバイト数 `totalBytes`、Properties を含む `text` が返る。未認証または無効なキーには `401`、許可外・存在しないパス・シンボリックリンクには `404` を返す。共有先から最新の commit を取得できないときは `503` を返し、以前の本文で代用しない。

256 KiB を超えるノートを範囲指定なしで読むと、`413` と `totalBytes`・`maxBytes` が返る。分割して読むには次の手順で取得する。

1. `offset=0` と `limit`（1〜262144 バイト）を指定する。範囲の応答には `text` の代わりに Base64 形式の `data` が入る。
2. 2 回目以降は最初の `commit` を指定し、復号したバイト数だけ `offset` を進める。`409 revision_changed` が返ったら途中までのデータを破棄し、最初から読み直す。
3. `totalBytes` に達したらバイト列を連結し、UTF-8 として読み取る。文字の途中で分割されることがあるため、範囲ごとに文字列へ変換しない。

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

ChatGPT を使う場合は、次の環境変数をすべて設定する。設定しなければ Muse の読み取り API のみ有効になる。

| 環境変数 | 値 |
| --- | --- |
| `BRIDGE_CHATGPT_ORIGIN` | 公開 HTTPS URL のオリジン。末尾の `/` は含めない |
| `BRIDGE_CHATGPT_DATABASE` | OAuth 専用 SQLite ファイルの絶対パス。サービス利用者だけがアクセスできる永続ディレクトリに置く |
| `BRIDGE_CHATGPT_CONNECTION_KEY` | 接続確認画面に入力する秘密値。`openssl rand -hex 32` で Muse のキーとは別に生成する |
| `BRIDGE_CHATGPT_REDIRECT_URI` | ChatGPT が表示する OAuth コールバック URL。完全一致で許可する |

リバースプロキシは公開オリジンのホストと HTTPS プロトコルを Bridge に渡し、外部から指定された転送ヘッダーは上書きする。ChatGPT には公開 URL の `/mcp` を登録し、接続確認画面で接続用キーを入力する。このキーは編集の承認用ログインや Git の資格情報とは別に管理する。

MCP ツール `read_note` は REST API と同じ本文・commit・許可範囲を使う。範囲指定には `offset`、`limit`、`commit` を使い、エラーはツール結果に入る。

接続を失効するには、接続確認画面の接続 ID を控え、サーバーで同じ `BRIDGE_CHATGPT_DATABASE` を設定して `npm start -- revoke-chatgpt <接続ID>` を実行する。失効は Bridge の再起動後も有効で、同じ登録を再利用できない。通常の再起動ではデータベースを残す。