# デプロイと運用

今回の作業ではデプロイしていません。以下は運用者が公開環境を作る際の手順です。

## Workers・D1

1. CloudflareアカウントでWranglerを認証します。CI検証には認証情報は不要です。
2. `npx wrangler d1 create mcphub`でD1を作成し、返されたIDを`wrangler.jsonc`の`database_id`に設定します。
3. `PUBLIC_URL`に末尾スラッシュなしの公開HTTPSオリジンを設定します。custom domainまたはWorkersのドメインを利用します。
4. `ADMIN_EMAIL`、`ACCESS_TEAM_DOMAIN`、`ACCESS_AUD`を設定します。
5. `OUTBOUND_HOSTS`へ信頼する完全なホスト名と必要なポートを設定します。ワイルドカード、利用者所有の任意ドメイン、信頼できないDNSを管理するホストは許可しないでください。
6. `openssl rand -base64 32`で鍵を生成し、`npx wrangler secret put ENCRYPTION_KEYS`へ`{"v1":"生成した鍵"}`を入力します。`ENCRYPTION_KEY_ID=v1`を設定します。鍵をGitやWranglerのvarsへ保存しないでください。
7. `npx wrangler d1 migrations apply DB --remote`を実行します。
8. `npm run check`を実行後、`npx wrangler deploy`で公開します。

`APP_ENV`は`production`を維持し、`DEV_ADMIN`と`DEV_UPSTREAM`を本番に設定しないでください。設定不足時には管理認証・暗号化・外部通信を拒否します。

Workers LogsとTracesを有効にしています。アプリはリクエストIDとエラー分類だけを出力し、例外全文・Authorization・ツールの引数や結果を出力しません。追加のLogpushやトレース設定でもHTTPヘッダー・bodyの収集を有効にしないでください。

## Cloudflare Access

AccessのSelf-hosted applicationを作り、単一管理者のメールアドレスだけを許可します。WorkerでもAccessのJWTを検証します。

保護対象は次のパスです。パスごとに別アプリケーションを作る場合、同じAUDを使う設計に合わせ、一つのAccessアプリケーションに複数の公開ホスト／パスを設定してください。

- `/admin`および`/admin/*`
- `/api/admin/*`
- `/oauth/authorize`
- `/oauth/upstream/callback`

`/mcp`、`/mcp/*`、`/.well-known/*`、`/oauth/token`、`/oauth/register`、`/oauth/revoke`はAccessの対話ログインで保護しません。これらはGatewayのBearer／OAuth検証、同意、レート制限で保護されます。サイト全体へのAccess適用でMCPやメタデータ探索を遮断しないようにしてください。

`/login`と`/_astro/*`は秘密情報のない静的コンテンツです。静的アセットも一度Workerを通す設定です。Accessのログイン状態があっても`ADMIN_EMAIL`と一致しないユーザーには管理権限を与えません。

## OAuth

接続先が動的登録に対応していれば、GatewayがClient IDを登録します。事前登録が必要な場合は管理画面にClient ID／Secretを入力し、次のredirect URIを発行元へ登録します。

```
https://YOUR_GATEWAY/oauth/upstream/callback
```

接続先の探索先・認可先・トークン更新先も`OUTBOUND_HOSTS`へ追加します。接続先URLを変更すると既存の資格情報を破棄します。別の相手へ資格情報を転送しないため、再入力または再認可してください。

Gateway自身のOAuthは公開クライアント向け認可コードフローを提供します。PKCE S256を必須とし、クライアントIDメタデータまたは動的登録に対応します。認可画面で管理者が同意するまで接続は許可されません。クライアントIDメタデータURLも許可ホストに含めます。トークンはグループのresource URLに固定されます。

アクセストークンの期限は1時間、更新可能な認可の期限は30日です。更新トークンは毎回ローテーションし、使用済み更新トークンの再利用で認可全体を失効します。管理画面でOAuthトークンを失効させた場合も認可全体を失効します。

## 鍵のローテーション

1. 旧鍵を残して`ENCRYPTION_KEYS`へ新しい鍵IDを追加します。
2. `ENCRYPTION_KEY_ID`を新しいIDへ変更してデプロイします。
3. 接続先資格情報の保存・OAuth更新時には新鍵で再暗号化されます。通常のBearer資格情報は各サーバーで再入力・保存してください。
4. D1の`servers.secret`に旧`kid`が残っていないことを確認後に旧鍵を削除します。カーソルは旧鍵削除後に無効になるため、クライアントから一覧を再取得します。

鍵を先に削除すると既存資格情報は復号できません。鍵のバックアップはD1のバックアップと別に、アクセスを制限して保管してください。

## 保持期間・障害・復旧

ログは既定30日、設定可能範囲は1〜365日です。毎時17分のCronで古いログを最大5000件ずつ削除します。大量のバックログがある場合は複数回の実行で削除します。ツールの累計カウンターはログ削除後も残ります。処理中にWorkerが終了したログは、Cronで`execution_interrupted`として表示します。

D1の復旧はCloudflareのTime Travel／エクスポートを利用します。DB復旧時には復元時点以降の失効情報も巻き戻るため、既存トークンとOAuth認可を失効し、再発行してください。WorkerだけのロールバックとDBの復元を同一視しないでください。

Durable Objectは一時的な接続だけを保持し、永続的な設定・資格情報はD1に保持します。オブジェクトが再起動すると接続を再初期化します。結果が不明な書き込みツールは再実行せず、接続先で結果を確認してください。
