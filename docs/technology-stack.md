# Obsidian Bridge の技術選定

一次資料の調査日：2026-12-06。本人との再検討を経て、初版の本体には TypeScript を採用し、本人用画面には React と Next.js のどちらも使わない。言語選定のための追加 PoC は作らず、機能を実装するたびに本体の動作を確認する。VPS への公開と実 Vault の接続は別の判断とする。

## 選定結果

本体は TypeScript と Node.js、HTTP は Express を使う。本人用画面は同じサーバーから HTML・CSS を返し、必要な操作だけブラウザー側の TypeScript で補う。SQLite は認証と未完了の変更を覚えておくために使い、ノートの正本は GitHub の指定ブランチに一つだけ置く。以下の表は初版を作る方針であり、全項目を実装済みという意味ではない。

| 担当 | 推奨する技術・方式 | 選定理由と条件 |
| --- | --- | --- |
| 言語・実行環境 | TypeScript の strict 設定＋Node.js 26 LTS、ES Modules | MCP・REST・認可サーバー・本人用画面を同じアプリで扱える。状態を型で区別し、外部入力は受け取り時にも検査する。tsc で検査し、JavaScript に変換して配備する |
| HTTP | Express 5 | MCP、REST、OAuth、本人用ページを一つの Bridge プロセスへまとめる。ルーティングと制限・エラー処理を整理し、認証や編集判断は別モジュールに置く |
| MCP・入力検査 | 公式 TypeScript SDK v2＋Zod 4 | Streamable HTTP を使う。@modelcontextprotocol/server、Node 用トランスポート、Express 用連携部品を採用する案。PoC の SDK v1 をそのまま使えるとは扱わない |
| AI 認証・本人確認 | oidc-provider 9＋GitHub OAuth | ChatGPT 向け認可サーバーは既存ライブラリを継続する。本人用 GitHub ログイン、Muse の Bearer キー、Git 送信用の資格情報を分離する |
| 状態保存 | SQLite＋better-sqlite3 13 | OAuth の登録・失効、編集バッチ、承認、進行状態をローカル DB で管理する。外部 DB サーバー、Redis、ORM は追加しない |
| ノート・履歴 | 通常の Git CLI＋ファイルシステム | ノートの正本は引き続き GitHub。本文と候補はファイルで保持し、SQLite をノートの第二の正本にしない。通常 push と反映照合を使う |
| 本人用ページ | HTML・CSS＋小さな TypeScript クライアント | API から状態と差分を取得し、確認・承認・取消し・再送を行う。React・Next.js・SPA フレームワークは採用しない。表示する本文は HTML として実行しない |
| Obsidian・添付 | 公式 Obsidian CLI＋Xvfb＋Poppler | 本文は直接保存し、名前変更・移動・関連リンク更新には使い捨ての Docker 環境で公式 CLI を使う。読み取りには Obsidian を起動しない。画像は許可済みの対象だけ取得し、PDF はページ単位の文字抽出・必要時の画像化を行う。全 PDF の事前索引は作らない |
| 配備・起動管理 | Linux x64、Docker、systemd、既存 HTTPS 公開経路 | KAGOYA を継続する。アプリの依存関係を固定し、状態は永続領域へ置く。Kubernetes や新しい公開サービスは追加しない。公開 URL と転送設定は既存経路から確認して設定する |
| 開発・検証 | npm のロックファイル、tsc、node:test、Playwright | 型検査、公開 API と実 Git の統合テスト、本人用画面の操作検査を使う。必要なケースだけ実 Obsidian を組み合わせる。文書用の検査環境とは別に本体の構成を作る |

## Rust との比較

| 案 | 初版で得られるもの | 自分で保守する範囲 |
| --- | --- | --- |
| TypeScript／Node.js | MCP の公式 SDK とトークン発行・失効を担う oidc-provider を同じ HTTP サーバーに組み込める。承認待ちと送信済みは別の型で表せる | Node.js と npm 依存、SQLite のネイティブ部品を更新する。外部入力の検査、本人確認、永続化、Git 送信との照合はアプリ側に残る |
| 全 Rust | Tokio・axum・rmcp・rusqlite で本体を実行ファイルにまとめやすい。enum と網羅的な match で承認・取消し・再送などの分岐漏れに気づきやすい | 認可ライブラリを組み込むか、既製の認可サーバーを別に運用する。実行ファイルを更新する仕組み、外部入力の検査、Git 送信との照合も必要 |
| Rust＋Node.js | 認可は Node.js、編集処理は Rust と担当を分けられる | 二つのアプリの配備・更新、内部通信、片側だけ停止した場合の処理が増える。初版ではこの分割を必要とする要件がない |

比較では、過去にどの言語で何行書いたかは採点しなかった。どちらの言語でも Git・Obsidian CLI の呼び出しと SQLite を使え、GitHub への反映や復旧を型だけで保証することはできない。個人で長く運用する今回は、認可プロトコルを組み合わせる作業や別サービスの運用を増やさない点を、Bridge 単体の配布しやすさより重く見た。Rust で書きたいという理由を「学習だけの利点」とは扱わない。

公式 SDK 一覧では Rust と TypeScript はどちらも Tier 1 である。[S1] Rust を「MCP 非対応」「非公式 SDK しかない」として除外しない。rmcp は Tokio ベースで、Streamable HTTP サーバーを axum と組み合わせられる。[S2]

違いが大きいのは認証である。外部サービスにログインする OAuth クライアントと、ChatGPT にトークンを発行・失効する認可サーバーは別の役割を持つ。Rust の oauth2 と rmcp の OAuth クライアント支援は前者で、後者の代わりにはならない。[S2][S3]

Rust の認可サーバー候補には oxide-auth がある。保存先、HTTP との接続、本人確認、同意画面を組み合わせる必要がある。[S4] 外部の認可サーバーを使うなら、その運用・更新と Bridge の責任を分ける案は両言語で成立する。Node.js の oidc-provider も本人の判別やデータ保存までは引き受けないが、同じアプリの中で認可サーバーの役割を任せられる。[S5]

過去の実績は別に扱う。AI の認証・公開経路の試作は JavaScript で行い、GitSync の merge・rebase の検証には Rust も使った（`poc/gitsync-engine/Cargo.toml`、`docs/poc-10-gitsync-engine.md`）。いずれも完成した Bridge の受け入れ試験には代えない。

今回は Node.js が資源不足の原因だという実測根拠がない。Rust へ替えても Obsidian、Xvfb、Git、公開経路は残るため、VPS 全体の必要メモリや月額が下がるとは断定しない。メモリ安全性と、古い承認の失効・競合保全・Git 反映確認の正しさも別である。

## バージョンと既存コード

公式 Node.js の一覧では調査時点の Node 26 は LTS である。新規の本運用構成は 26 系を対象とする案で、PoC の Dockerfile にある Node 22 をそのまま本運用の指定にはしない。[S6]

MCP TypeScript SDK の公式 main は v2 の安定版系統である。v1 は v2 公開後少なくとも 6 か月の修正提供と説明されており、今から作る本運用を v1 前提に固定しない。[S7] パッケージ分割や認可・HTTP の変更を移行ガイドで確認し、ChatGPT の認可・ツール呼び出しと Muse REST の既存動作を再検証する。

現行 PoC の依存関係は MCP SDK 1.32.2、oidc-provider 9.15.1、Zod 4.6.7 である。これは `poc/connectivity/package.json` の記録であり、選定案の SDK v2 と混同しない。既存の入力例・期待結果・Git／CLI の検証を再利用し、実装は必要な部分を移す。

調査時点で公式リリースとして確認できたものには MCP SDK v2.4.0 と better-sqlite3 v13.2.0 がある。[S8][S9] これらを組み合わせて動作確認したわけではない。実装開始時に、その時点の修正済みパッチ版とコンテナの digest を固定し、ロックファイルと配備記録に残す。ライブラリの種類・主要バージョンの選定と、組合せ試験後の正確な固定値を区別する。

Express 5 は Node.js 18 以上を要求し、公式 MCP SDK に Express 用連携部品があり、oidc-provider も Express に組み込める。[S5][S7][S10] ただし SDK 用の本文処理と OAuth の本文処理を重複させず、Host・Origin・転送ヘッダーの信頼範囲を設定する。Express を入れただけで CSRF や認可が完成するわけではない。

## 保存・復旧の設計

SQLite を選ぶ理由は高速化ではなく、複数の状態更新を一つのトランザクションにまとめ、独自の整合性管理を減らすことにある。JSON＋atomic rename＋fsync でも成立するが、OAuth の検索・消費・失効とバッチ進行を増やすにつれて独自実装が増える。外部 PostgreSQL は今回の単一 VPS・小規模利用には運用対象を増やすため採用しない。

SQLite はローカルの永続ディスク上に 1 個置き、1 接続で短い更新を行う案とする。初期設定は `journal_mode=DELETE`、`synchronous=EXTRA`、`foreign_keys=ON`。承認を待つ間や Git・CLI・通信を実行する間は DB トランザクションを保持しない。読み書きの並行性が必要と判明するまで WAL や接続プールは加えない。[S11]

Node.js 26 の版別 SQLite 文書にも release candidate の履歴があり、フラグ不要化と Stable は同じではない。今回は安定した外部 binding を使う方針で better-sqlite3 を選ぶ。[S12][S13] 同期処理はイベントループを止めるので、保存対象をメタデータに絞り、実際の応答性を検証する。必要なら DB 接続を専用 worker へ移すが、最初から追加しない。

DB はノート本文の正本ではない。OAuth の登録・期限・失効、バッチの revision、基準 commit、候補識別子、承認、送信の進行状態を扱う。ノートと添付、候補ファイル、Git オブジェクトはファイル側に保持する。秘密値はノート用リポジトリや AI に公開せず、署名鍵・cookie 用鍵・送信用資格情報も通常再起動で生成し直さない。

SQLite のトランザクションは Git push や Obsidian の更新まで一括確定できない。[S11] 操作予定を記録し、候補を永続化してから候補準備完了を記録し、push の予定 commit と実際の遠隔状態を照合する。応答喪失後は先端一致だけでなく祖先関係も確認する。サービス再起動だけでは未完了案を送信せず、本人の再送指示でも遠隔照会を先に行う。

同じ作業領域の二重起動は Linux の flock、編集・承認・取消しの順序はアプリ内の直列化、DB 内の更新は SQLite が担当する。これらを一つの「ロック」として扱わず、PC の編集はロックしない。

破損時は空の DB で正常起動しない。スキーマ更新は停止・排他・番号付き SQL 移行で扱い、失敗した更新を稼働させない。古い保存状態から復元するときは失効や取消しを巻き戻さず、認証の再発行・承認無効化・GitHub との照合を行う。VPS 全損時の未反映作業の消失を受容する既存方針は変えない。詳しい一次資料との照合は `docs/stack-state-research.md` に記録している。

## 本人用画面と配備

本人用画面は差分を読んで承認・取消し・再送を指示するために使う。初版は Express が HTML・CSS を返す。React のような画面ライブラリも、Next.js のような Web フレームワークも追加しない。差分や本文はテキストとして表示し、Markdown 内の HTML は実行しない。大きな差分を分けて表示しても承認対象そのものは切り詰めない。承認の可否はサーバーで判定する。

Bridge は MCP・REST・本人用 HTTP を一つのアプリプロセスにまとめる案とする。#12 で採用した B 案では、移動・改名のときだけ Bridge が `PATH` 上の `bridge-isolated-move` を引数なしで呼ぶ。root 所有のラッパーは、`sudo` で移動専用の起動処理だけを実行する。Bridge や AI には任意コマンドの実行や Docker の管理を許可しない。

公式 Obsidian CLI と Xvfb は非 root の使い捨てコンテナで動かす。コンテナは外部通信を遮断し、実行時間と資源を制限し、終了時に破棄する。許可リストにあるノートと添付ファイルの作業用コピーだけを渡し、Git 保管領域、鍵、承認情報、ホストの管理用ソケットは渡さない。Bridge は隔離環境の外で移動と関連リンクの差分を独立に検査する。異常終了や検証できない変更は送信せず、必要な事前承認も省かない。

Electron の renderer sandbox の強制は必須とせず、OS 側の隔離を必須とする。両者は同等ではなく、Obsidian が隔離環境内の作業用コピーを読み書きできるリスクは残る。アプリ全体への `--no-sandbox` 指定や特権コンテナは使わない。公開読み取りにはこの環境を追加せず、既存の Git と systemd による構成を維持する。

公開経路は、検証で使った固定 HTTPS URL・既存トンネルを再利用する方針とする。記録には SSH トンネルの停止も含まれるため、「VPS 内の単一プロセスだけで公開できる」とは断定しない。実際の中継先、TLS 終端、契約上限、転送設定を確認してから配備を固定する。新しい有料サービスや独自ドメインの購入は選定案に含めない。

## 本実装で確かめること

最初の機能は Muse 用のノート読み取りである。`bridge/` の本体に `GET /api/note` を実装し、合成ノートを入れたローカルの Git リモートを使って、認証、除外、先行更新の取得、大きな本文の範囲取得を HTTP 経由で確かめる。このテストは本体と一緒に残す。今の段階では MCP、SQLite、承認画面はまだ使わない。次の各項目も、その機能の実装と受け入れ条件を対にして進める。

ローカルで動かすには `bridge/` で Node.js 26 を使い、`npm ci`、`npm test` の順に実行する。テストは一時リポジトリを自分で用意する。サービスを起動するときは次の環境変数を設定して `npm start` を実行する。`npm test` でも `npm run build` でも起動用ファイルを生成できる。

- `BRIDGE_GIT_DIR`：所有者だけが管理する専用 bare リポジトリの絶対パス。`origin` に共有先を登録しておく。AI にこのリポジトリや Git の資格情報を直接渡さない。
- `BRIDGE_BRANCH`：共有先のブランチ名。ノートを返す際にその先端を取得し、取得できなければ保存済みの古い本文を返さない。
- `BRIDGE_ALLOWED_NOTES`：公開する Markdown パスの JSON 配列。例は `["Notes/Live.md"]`。列挙していないノートは読めない。`BRIDGE_MUSE_TOKEN` には専用の十分長い乱数キーを使い、ファイルやログにその値を残さない。
- `PORT`：待受ポート。省略時は `8788`。この段階の待受先は `127.0.0.1` のみで、外部公開はしない。

Muse 側は Bearer 認証付きで `GET /api/note?path=Notes%2FLive.md` を呼ぶ。応答には本文 `text`、`commit`、バイト数 `totalBytes` が入る。256 KiB を超える本文を丸ごと要求すると `413` を返し、黙って切り詰めない。`offset` と `limit` をバイト単位で両方指定すると、該当部分を Base64 の `data` で返す。複数回に分ける場合は同じ `commit` のバイト列だけをつないでから UTF-8 として読む。途中で `commit` が変われば最初から取得し直す。

| 確認 | 合格条件 | 不合格なら |
| --- | --- | --- |
| Node 26・SDK v2・oidc-provider 9 | 認可・失効・Streamable HTTP と既存 REST の最小接続が成立する | 互換性のある修正版を調べ、必要なら主要バージョン選定を見直す。v1 に黙って戻さない |
| better-sqlite3 と実行イメージ | 固定する版・Linux x64・libc の組合せで導入・トランザクション・再起動後の読み出しが成立する | ビルド方法または binding の選定を見直す。無言でメモリ保存へ退避しない |
| 永続化と認証 | 一回限りの認可コードの並行消費、失効、候補参照、破損時停止を検証できる | adapter や保存順序を修正し、安全と確認できるまで実装を広げない |
| 移動・改名の隔離 | 配備対象の構成と架空データで公式 CLI による移動、差分の検査、改ざん・異常終了時の送信拒否、後始末が成立する | 移動を有効にせず、隔離や検査の原因を直す。権限の拡大や通常の Vault への切り替えはしない |
| 公開経路 | 既存経路の中継先・固定 URL・上限が分かり、PC 非依存を維持できる | 代案の費用・契約条件を提示して利用者が判断する |

正確なパッチ版・image digest・秘密値・配置パスは構築時に固定する。過去のローカル試験と KAGOYA の非公開試験は、配備対象の Bridge を使った受け入れ試験の代わりにしない。実 Vault 相当の性能と長時間稼働も別に確認する。過去の PC 停止試験は、PC へ依存する構成に変えない限り引き継ぐ。

## 判断の境界

両言語の性能を比較する実装やベンチマークは作らない。メモリ削減量や費用差は未測定である。依存ライブラリは実装する機能に必要な時点で固定し、ライセンスと更新情報を確認する。

仕様 #1 の 37 件のユーザーストーリーと承認・復旧の要件は変えていない。ローカルで本体を実装することと、外部に公開すること、実 Vault に接続することを区別する。

## 一次資料

- [S1 MCP 公式 SDK の対応階層](https://modelcontextprotocol.io/docs/sdk)
- [S2 公式 Rust SDK](https://github.com/modelcontextprotocol/rust-sdk)、[OAuth 支援の範囲](https://github.com/modelcontextprotocol/rust-sdk/blob/main/docs/OAUTH_SUPPORT.md)
- [S3 Rust oauth2 の役割](https://docs.rs/oauth2/latest/oauth2/)
- [S4 oxide-auth の構成](https://docs.rs/oxide-auth/latest/oxide_auth/)
- [S5 oidc-provider の機能・保守対象・組み込み方](https://github.com/panva/node-oidc-provider)
- [S6 Node.js のリリース方針と LTS](https://nodejs.org/en/about/previous-releases)
- [S7 MCP TypeScript SDK の v2・v1 方針と連携パッケージ](https://github.com/modelcontextprotocol/typescript-sdk)
- [S8 MCP SDK v2.4.0 のリリース](https://github.com/modelcontextprotocol/typescript-sdk/releases/tag/v2.4.0)
- [S9 better-sqlite3 v13.2.0 のリリース](https://github.com/WiseLibs/better-sqlite3/releases/tag/v13.2.0)
- [S10 Express 5 の API と実行条件](https://expressjs.com/en/5x/api.html)
- [S11 SQLite の原子的な commit](https://www.sqlite.org/atomiccommit.html)、[同期設定](https://www.sqlite.org/pragma.html#pragma_synchronous)
- [S12 Node.js v26.14.0 の SQLite API と Stability 1.2 の記載](https://github.com/nodejs/node/blob/v26.14.0/doc/api/sqlite.md)
- [S13 better-sqlite3 の API と実行条件](https://github.com/WiseLibs/better-sqlite3)
- [S14 TypeScript の strict 設定](https://www.typescriptlang.org/tsconfig/#strict)

ローカルの根拠は `poc/connectivity/package.json`、`poc/connectivity/oauth-state.mjs`、`poc/live-integration/backend.mjs`、`poc/live-preparation/owner-auth.mjs`、`poc/linux-cli/Dockerfile`、`docs/vps-validation.md`、`docs/adr/0001-isolate-edit-batches.md`、`docs/adr/0002-git-authority-and-approved-candidate.md`。Web の情報は調査日時点の内容で、将来のバージョンや契約条件を保証しない。
