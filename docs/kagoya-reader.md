# KAGOYA VPS で架空 Vault を読む

この手順をスマホにも保存する。操作には SSH または VPS コンソールを使う。全停止中は本人用ページも使えない。今回の読み取り専用構成では起動中も本人用ページを提供しない。

## 公開前の準備

既存の無料固定 URL と ngrok v3 を使う。公開許可を得るまではトンネルと `bridge-reader.target` を起動・有効化しない。実 Vault は接続しない。

1. VPS に Git、Node.js 26、Poppler、Xvfb、xauth、dbus-run-session、公式 Obsidian の deb 版、ngrok を用意する。各コマンドは systemd の標準 PATH に置く。`/opt/Obsidian/obsidian` は公式パッケージの実行ファイルを使う。sandbox が使えない場合はパッケージの権限と OS のユーザー名前空間の設定を確認し、sandbox を無効にしない。
2. `bridge-api`、`bridge-desktop`、`bridge-tunnel` を別々の非 root ユーザーとして作り、各ホームを永続領域に置く。例：`sudo useradd -m -s /usr/sbin/nologin bridge-api`。ホームは各本人だけが読めるようにする。Obsidian のプロファイルには架空データ以外を入れない。読み取りは Git から行うため、Obsidian に Git の鍵や作業用コピーは不要。
3. `/opt/obsidian-agent-bridge` に対象版を配置し、`bridge/` で `npm ci && npm run build` を実行する。配備後のコードはサービスユーザーに書き込ませない。
4. `bridge-api` のホームに架空 Vault 専用の bare リポジトリを作り、`origin` に GitHub の SSH URL を登録する。読み取り専用のデプロイ鍵を使い、ホスト鍵を照合して登録する。`sudo -Hu bridge-api git -C /home/bridge-api/vault.git fetch origin <対象ブランチ>` が対話なしで成功することを確認する。
5. `bridge-tunnel` のホームに既存の ngrok 認証設定を本人だけが読める状態で置く。`sudo -Hu bridge-tunnel ngrok config check` で確認する。旧トンネルや検証用の停止タイマーが残っていないこと、対象ポートが空いていることを確認する。

`/etc/bridge/` は root 所有の `0700`、以下の 2 ファイルは root 所有の `0600` にする。シェルで読み込まず、systemd の EnvironmentFile 形式で保存する。例の URL、ブランチ、パス、山括弧の値は配備先に合わせる。秘密値はコマンド引数やリポジトリに残さない。

`public.env`（トンネルと API で共有）：

```ini
BRIDGE_CHATGPT_ORIGIN=https://reader.example
```

`reader.env`（API 専用）：

```ini
BRIDGE_GIT_DIR=/home/bridge-api/vault.git
BRIDGE_BRANCH=example-branch
BRIDGE_ALLOWED_NOTES='["Notes/Example.md"]'
BRIDGE_MUSE_TOKEN=<ランダムな64桁の16進数>
BRIDGE_CHATGPT_DATABASE=/home/bridge-api/oauth.sqlite
BRIDGE_CHATGPT_CONNECTION_KEY=<Museとは別のランダムな64桁の16進数>
BRIDGE_CHATGPT_REDIRECT_URI=<ChatGPTが指定するHTTPSコールバックURL>
```

公開 URL は `reader.env` に重複させない。書き込みキー、本人用ページの設定は入れない。鍵の生成方法は [README](../README.md) を参照する。

リポジトリのルートで次を実行する。

```sh
sudo install -m 644 deploy/bridge-* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start bridge-api bridge-desktop
curl --max-time 15 -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8788/api/note
```

`bridge-api.socket` が `127.0.0.1:8788` を確保できない場合はトンネルも起動しない。API の再起動中も systemd がポートを保持する。タイムアウトするか未認証の応答が `401` 以外なら、公開せずに `sudo journalctl -b -u bridge-api` で原因を調べる。Obsidian の renderer が非 root で起動し、`/proc/<rendererのPID>/status` で `Seccomp: 2` を確認できるまで公開しない。

## 公開許可後の起動と停止

```sh
sudo systemctl enable --now bridge-reader.target
systemctl show bridge-api bridge-desktop bridge-tunnel -p Id -p ActiveState -p Result -p NRestarts
```

3 件とも `active` か確認する。target の状態だけでは接続成功と判断できない。通常の OS 再起動時も自動起動する。設定変更後は `sudo systemctl restart bridge-reader.target` で読み直す。

全停止して次回起動も止めるには `sudo systemctl disable --now bridge-reader.target` を実行する。準備中など target が未起動なら `sudo systemctl stop bridge-tunnel bridge-api.socket bridge-api.service bridge-desktop` も実行する。各サービスが `inactive`、`Result=success` になり、`systemctl is-active bridge-api.socket` も `inactive` で、公開 URL から取得できなくなったことを確認する。再開には上記の `enable --now` を使う。

## 障害から復旧する

意図しない終了時は 10 秒後に再起動する。`NRestarts` の増加や `activating` の繰り返しは異常として調べる。`sudo journalctl -b -u bridge-api -u bridge-desktop -u bridge-tunnel` で停止指示と異常終了を区別し、ログは外部に転載しない。トンネルの切断時はネットワークと固定 URL の重複、`503` なら Git の鍵と対象ブランチを確認する。設定不良や状態破損時は全停止し、原因を直してから再開する。通常復旧で OAuth データベースや鍵を再作成しない。VPS 全損時は GitHub から再取得し、失った鍵を失効・再発行して両 AI を再登録する。

## スマホでの受け入れ確認

公開と再起動の許可を得て、架空ノート 1 件の内容を既定ブランチと対象ブランチで変えておく。初回登録と再登録は Web 版の ChatGPT で固定 URL の `/mcp` を指定し、接続用キーを入力して OAuth の読み取り権限を承認する。Muse には同じ URL の REST API と専用 Bearer キーを設定する。

スマホの ChatGPT と Muse から対象ノートの本文と commit を取得し、対象ブランチと照合する。未認証では `401`、編集は拒否されることも確認する。

トンネルを `sudo systemctl kill -s SIGKILL bridge-tunnel` で異常終了させ、自動復旧と再取得を確認する。OS を再起動する前に `sudo journalctl -b -u bridge-tunnel` で終了シグナルと再起動の時刻を控える。

通常の OS 再起動を行い、再登録せず両 AI から読み取れることを確認する。小さな架空ノート 1 件を起動直後と 2 時間 10 分後に読み、途中の再起動回数も照合する。最後に全停止し、正常停止の記録と再起動前の控えを比較する。
