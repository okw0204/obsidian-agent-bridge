# KAGOYA VPS で架空 Vault を読む

この手順をスマホにも保存する。操作には SSH または VPS コンソールを使う。全停止中は本人用ページも使えない。今回の読み取り専用構成では起動中も本人用ページを提供しない。

## 公開前の準備

既存の無料固定 URL と ngrok v3 を使う。公開許可を得るまではトンネルと `bridge-reader.target` を起動・有効化しない。実 Vault は接続しない。

この構成は Git から直接読み取り、Obsidian を起動しない。#26・#27 の公開読み取り経路を維持し、書き込み用の権限や設定を追加しない。

旧版から更新する場合は、先に旧版の手順で全停止する。`sudo systemctl stop bridge-desktop` で停止し、`systemctl is-active bridge-desktop` が `inactive` になったら、旧版で配置した `/etc/systemd/system/bridge-desktop.service` を取り除く。ユーザーとプロファイルは残す。

1. VPS に Git、Node.js 26、Poppler、ngrok を用意する。各コマンドは systemd の標準 PATH に置く。
2. `bridge-api`、`bridge-tunnel` を別々の非 root ユーザーとして作り、各ホームを永続領域に置く。例：`sudo useradd -m -s /usr/sbin/nologin bridge-api`。ホームは各本人だけが読めるようにする。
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

公開 URL は `reader.env` に重複させない。書き込みキーや本人用ページの設定は入れない。`public-reader` は `BRIDGE_ISOLATED_MOVE=1` が設定されていると起動しない。`bridge-api` の `NoNewPrivileges=yes` は変更せず、`sudo` や Docker の権限を追加しない。鍵の生成方法は [README](../README.md) を参照する。

初回または全損からの再構築時だけ、`reader.env` と同じ未使用のパスに OAuth データベースを作成する。既存環境の更新や通常の再起動では実行しない。

```sh
sudo -Hu bridge-api env BRIDGE_CHATGPT_DATABASE=/home/bridge-api/oauth.sqlite node /opt/obsidian-agent-bridge/bridge/dist/main.js init-chatgpt
```

リポジトリのルートで次を実行する。

```sh
sudo install -m 644 deploy/bridge-api.service deploy/bridge-api.socket deploy/bridge-tunnel.service deploy/bridge-reader.target /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start bridge-api
curl --max-time 15 -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8788/api/note
```

`bridge-api.socket` が `127.0.0.1:8788` を確保できない場合はトンネルも起動しない。API の再起動中も systemd がポートを保持する。タイムアウトするか未認証の応答が `401` 以外なら、公開せずに `sudo journalctl -b -u bridge-api` で原因を調べる。

## 公開許可後の起動と停止

```sh
sudo systemctl enable --now bridge-reader.target
systemctl show bridge-api bridge-tunnel -p Id -p ActiveState -p Result -p NRestarts
```

両サービスが `active` か確認する。target の状態だけでは接続成功と判断できない。通常の OS 再起動時も自動起動する。設定変更後は `sudo systemctl restart bridge-reader.target` で読み直す。

全停止して次回起動も止めるには `sudo systemctl disable --now bridge-reader.target` を実行する。準備中など target が未起動なら `sudo systemctl stop bridge-tunnel bridge-api.socket bridge-api.service` も実行する。各サービスが `inactive`、`Result=success` になり、`systemctl is-active bridge-api.socket` も `inactive` で、公開 URL から取得できなくなったことを確認する。再開には上記の `enable --now` を使う。

## 障害から復旧する

意図しない終了時は 10 秒後に再起動する。`NRestarts` の増加や `activating` の繰り返しは異常として調べる。`sudo journalctl -b -u bridge-api -u bridge-tunnel` で停止指示と異常終了を区別し、ログは外部に転載しない。トンネルの切断時はネットワークと固定 URL の重複、`503` なら Git の鍵と対象ブランチを確認する。

設定不良や状態破損時は全停止し、[保存状態の復旧](../README.md#保存状態の復旧)に従う。通常復旧で OAuth データベースや鍵を再作成しない。VPS 全損時は同じ手順の「VPS 全損時の再構築」を使う。上の公開前の準備と重なる Git の取得と OAuth の初期化はそれぞれ 1 回だけ実行する。

## スマホでの受け入れ確認

公開と再起動の許可を得て、架空ノート 1 件の内容を既定ブランチと対象ブランチで変えておく。初回登録と再登録は Web 版の ChatGPT で固定 URL の `/mcp` を指定し、接続用キーを入力して OAuth の読み取り権限を承認する。Muse には同じ URL の REST API と専用 Bearer キーを設定する。

スマホの ChatGPT と Muse から対象ノートの本文と commit を取得し、対象ブランチと照合する。未認証では `401`、編集は拒否されることも確認する。

トンネルを `sudo systemctl kill -s SIGKILL bridge-tunnel` で異常終了させ、自動復旧と再取得を確認する。OS を再起動する前に `sudo journalctl -b -u bridge-tunnel` で終了シグナルと再起動の時刻を控える。

通常の OS 再起動を行い、再登録せず両 AI から読み取れることを確認する。小さな架空ノート 1 件を起動直後と 2 時間 10 分後に読み、途中の再起動回数も照合する。最後に全停止し、正常停止の記録と再起動前の控えを比較する。

## 移動と改名の隔離環境

この手順は #12 の B 案に基づく書き込み用 Bridge の準備であり、上の読み取り専用構成では実行しない。架空データだけで確認する。新たな公開や実 Vault の接続には別途許可が必要で、隔離環境を準備しても公開経路は変えない。

1. Linux x64 のホストに Docker Engine、`sudo`、`curl`、`jq`、`sha256sum` を用意する。対応する Docker サーバーは `28.1.1` と `29.1.3` に限る。`sudo docker info --format '{{.ServerVersion}} {{json .SecurityOptions}}'` でバージョンと AppArmor・seccomp が有効なことを確認する。
2. 書き込み用 Bridge 専用の非 root ユーザー `bridge-editor` を用意する。`docker` グループや Docker ソケットへのアクセスを与えない。配置するファイルと親ディレクトリは `bridge-editor` に書き込ませない。
3. 配備する版のリポジトリのルートで、イメージをビルドし、実際の Docker サーバーのバージョンに対応する seccomp プロファイルとラッパーを配置する。

   ```sh
   (
     set -eu
     tmp=$(mktemp -d)
     trap 'rm -rf "$tmp"' EXIT
     profile="$tmp/profile"
     sudo docker build -f deploy/isolated-worker.Dockerfile -t bridge-isolated-worker:1 .
     sudo docker image inspect --format '{{.Id}}' bridge-isolated-worker:1 > "$tmp/image"
     docker_version=$(sudo docker version --format '{{.Server.Version}}')
     sh deploy/isolated-worker-seccomp "$docker_version" > "$profile"
     sudo install -d -o root -g root -m 0700 /etc/bridge
     sudo install -o root -g root -m 0644 "$profile" /etc/bridge/isolated-worker-seccomp.json
     sudo install -o root -g root -m 0644 "$tmp/image" /etc/bridge/isolated-worker.id
     sudo install -d -o root -g root -m 0755 /usr/local/libexec
     sudo install -o root -g root -m 0755 deploy/bridge-isolated-move-root /usr/local/libexec/bridge-isolated-move
     sudo install -o root -g root -m 0755 deploy/bridge-isolated-move /usr/local/bin/bridge-isolated-move
     sudo visudo -cf deploy/bridge-isolated-move.sudoers
     sudo install -o root -g root -m 0440 deploy/bridge-isolated-move.sudoers /etc/sudoers.d/bridge-isolated-move
   )
   ```

   ランチャーはタグではなく `/etc/bridge/isolated-worker.id` に記録したイメージ ID を使う。配備記録にはこの ID、Docker のバージョン、`sudo docker run --rm --network none --entrypoint dpkg-query "$(sudo cat /etc/bridge/isolated-worker.id)" -W` で取得したパッケージの版を残す。OS パッケージはビルド時点のものなので、再ビルドで同一のイメージになるとは限らない。更新時は書き込み用 Bridge を停止し、旧イメージと ID を保管してから新しい ID で受け入れをやり直す。

4. `bridge-editor` として、引数なしでラッパーが動くことを確認する。`Moved.md` に元の本文があり、`A.md` のリンクが移動先を指し、`Target.md` が含まれないことを確認する。

   ```sh
   printf '%s\n' '{"notes":[["A.md","[[Target]]"],["Target.md","# Target"]],"attachments":[],"move":{"path":"Target.md","to":"Moved.md"}}' |
     sudo -u bridge-editor /usr/local/bin/bridge-isolated-move
   ```

5. 書き込み用 Bridge の実行環境の `PATH` に `/usr/local/bin` を入れ、`BRIDGE_ISOLATED_MOVE=1` を設定して起動する。`BRIDGE_MOVE_VAULT` は設定しない。書き込み用の systemd サービスには、`sudo` が動かなくなるため読み取り用の `NoNewPrivileges=yes` を引き継がない。`sudo` の許可は root 所有の `/usr/local/libexec/bridge-isolated-move` を引数なしで実行する場合に限る。Docker やシェルの実行許可は与えない。

コンテナ内では非 root で公式 CLI と Xvfb を実行する。ネットワークを遮断し、読み取り専用のルートファイルシステムと資源・実行時間の上限を使う。Git 保管領域・資格情報・承認情報・ホストの管理用ソケットは渡さない。アプリ全体に `--no-sandbox` を指定せず、特権コンテナも使わない。OS 側の隔離は Electron の renderer sandbox と同等ではなく、隔離内の作業用コピーを読み書きできるリスクは残る。

ラッパー単体の確認に加え、配備対象の Bridge と分離した架空データ用の Git リモートで受け入れを確認する。正常な移動・改名とリンク更新が予定した差分だけを反映し、必要な場合は承認前にリモートが変わらないことを確認する。改ざんされた差分や異常終了では送信せず、コンテナと作業用コピーが残らないことも確かめる。読み取り経路に変更がないことは、上の読み取り専用構成で確認する。過去のローカル試験と KAGOYA の非公開試験、ラッパー単体の確認は本運用の受け入れの代わりにしない。

## 移動と改名の復旧

1. 書き込み用 Bridge を停止する。記録した ID のイメージ、seccomp プロファイル、AppArmor、`sudo` の許可を確認する。Docker を対応版に更新した場合はその版のプロファイルを作り直す。未対応版では移動を無効にし、生成器とランチャーの両方に対応版と検証用のハッシュを追加して受け入れが済むまで再開しない。権限を広げたり、公開読み取りの設定を変えたりしない。
2. 強制終了などで後始末が完了しなかった場合は、管理者として `sudo docker ps -a --filter label=bridge.isolated-worker=1` を実行する。停止した書き込み用 Bridge の処理に属し、動作中の別の処理が使っていないことを確認してから `sudo docker rm -f <コンテナID>` でそのコンテナだけを削除する。残った作業用コピーを再利用したり、内容をログに出したりしない。`/run/bridge-isolated-move.lock` は処理が終わっていても残るため、復旧時に削除しない。
3. 移動の隔離を復旧できない場合は、書き込み用 Bridge から `BRIDGE_ISOLATED_MOVE` を外すか `0` にして起動する。復旧した場合も再起動で自動送信はしない。[中断した編集の復旧](../README.md#中断した編集の復旧)に従い、GitHub の履歴と未完了の変更案を照合して、本人の指示があった未反映の変更だけを扱う。
