# obsidian-agent-bridge

Muse から、GitHub の指定ブランチにある許可済みの Markdown ノートを読み取る。PC から push した変更も次の読み取りに反映する。この段階では編集や ChatGPT 接続は提供しない。

## ローカルで起動する

Node.js 26 と Git が必要。`bridge/` で `npm ci` と `npm run build` を実行する。Bridge 専用の bare リポジトリを用意し、`origin` から指定ブランチを取得できるように設定する。

| 環境変数 | 値 |
| --- | --- |
| `BRIDGE_GIT_DIR` | Bridge 専用の bare リポジトリの絶対パス |
| `BRIDGE_BRANCH` | 読み取るブランチ名。`refs/heads/` は含めない |
| `BRIDGE_ALLOWED_NOTES` | 許可するノートのリポジトリ相対パスを並べた JSON 配列。例: `["Notes/Example.md"]` |
| `BRIDGE_MUSE_TOKEN` | Muse 専用の Bearer キー。`openssl rand -hex 32` などで生成する |
| `PORT` | 待ち受けポート。省略すると `8788` |

環境変数を設定して `npm start` を実行する。待ち受け先は `127.0.0.1`。Muse のキーをリポジトリへ保存しない。専用の bare リポジトリには Git の取得に伴い許可リスト外のデータも入り得るため、Muse や Obsidian の作業用コピーとして使わない。

## ノートを読む

`GET /api/note?path=Notes%2FExample.md` に `Authorization: Bearer <Muse のキー>` を指定する。成功すると `path`、読み取ったブランチの `commit`、元のバイト数 `totalBytes`、Properties を含む `text` が返る。未認証または無効なキーには `401`、許可外・存在しないパス・シンボリックリンクには `404` を返す。共有先から最新の commit を取得できないときは `503` を返し、以前の本文で代用しない。

256 KiB を超えるノートを範囲指定なしで読むと、`413` と `totalBytes`・`maxBytes` が返る。分割して読むには次の手順で取得する。

1. `offset=0` と `limit`（1〜262144 バイト）を指定する。範囲の応答には `text` の代わりに Base64 形式の `data` が入る。
2. 2 回目以降は最初の `commit` を指定し、復号したバイト数だけ `offset` を進める。`409 revision_changed` が返ったら途中までのデータを破棄し、最初から読み直す。
3. `totalBytes` に達したらバイト列を連結し、UTF-8 として読み取る。文字の途中で分割されることがあるため、範囲ごとに文字列へ変換しない。

ローカルの受け入れテストは `bridge/` で `npm test` を実行する。架空のノートと隔離した Git リポジトリを使用し、実 Vault や GitHub の資格情報は不要。