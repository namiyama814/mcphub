# MCP Hub

複数のリモートMCPサーバーを、グループ別のMCPエンドポイントに集約するGatewayです。TypeScript / Hono / Astro / Cloudflare Workers / D1 / Durable Objectsを使用します。Cloudflare Pagesは使用しません。

## 起動

Node.js 24以上が必要です。

```sh
npm ci
cp .dev.vars.example .dev.vars
openssl rand -base64 32
```

生成した32バイトの鍵を`.dev.vars`の`ENCRYPTION_KEYS`へ設定します。`OUTBOUND_HOSTS`には信頼する接続先の完全な`host[:port]`をカンマ区切りで設定します。OAuthを使う場合は認可サーバー、登録先、メタデータ配信先も許可してください。

```sh
npm run db:migrate
npm run build
npm run dev
```

`http://localhost:8787/admin/dashboard`を開きます。`DEV_ADMIN=true`による認証代替は、開発モードかつ設定URLと実際のリクエストが同一のループバックHTTPオリジンの場合に限ります。

ローカルのHTTP・旧SSE・OAuthサーバーを含む、使い捨て検証環境も起動できます。ここでは公開用とは別のD1ストレージとテスト専用鍵を使用します。

```sh
npm run build
npm run dev:test
```

テストサーバーの接続先は`http://localhost:8791/mcp/a`、Bearer認証付きの`/mcp/b`（テスト専用値`fixture-secret`）、`/sse`、OAuth付きの`/mcp/oauth`です。本番設定へコピーしないでください。

## 使い方

1. 「MCPサーバー」で名前、固定の名前空間、URL、認証を設定します。
2. OAuthの場合は「OAuth接続」で認可を完了します。
3. 「接続テスト」「再取得」で接続とカタログを確認します。
4. 「Gatewayグループ」で所属サーバーと公開するツールを明示的に選びます。新しいツールは自動公開しません。
5. 「アクセストークン」で接続可能なグループを選んでトークンを発行します。値は一度だけ表示されます。
6. グループの「接続設定」からURLとクライアント設定例を取得します。

`/mcp`も既定グループとして独立した公開設定・権限を持ちます。トークンに付与されていないグループへ接続することはできません。表示名の変更では公開ツール名は変わりません。名前空間は変更できません。

## 対応範囲

| 機能                       | 対応                                                                           |
| -------------------------- | ------------------------------------------------------------------------------ |
| GatewayのMCPトランスポート | Streamable HTTP、現行2026-07-28とSDKの2025系互換処理                           |
| 接続先トランスポート       | Streamable HTTP優先、旧HTTP＋SSE、明示指定または404/405時のみ互換切替          |
| 集約・転送                 | tools、resources、resource templates、prompts、ページネーション                |
| 接続先認証                 | なし、Bearer、API Keyヘッダー、カスタムヘッダー、OAuth                         |
| Gateway認証                | グループ制限付きBearer、OAuth認可コード＋PKCE、更新・失効                      |
| 管理者認証                 | Cloudflare Access、単一の許可メールアドレス                                    |
| カタログ変更               | 手動更新、接続中の変更通知、一覧取得時に期限切れカタログをバックグラウンド更新 |
| ログ                       | 入出力を保存しない監査ログ、検索・絞り込み・ページング、保持期限による削除     |

Gatewayはresourcesの購読、クライアントへのsampling / elicitationの中継、tasks、roots、補完を宣言しません。下流への一覧変更通知も宣言せず、次回の一覧取得で更新内容を返します。旧HTTP＋SSEは接続先用の互換機能で、Gateway自身は旧`/sse`エンドポイントを提供しません。

## 検証

```sh
npm run typecheck
npm run lint
npm test
npm run deploy:check
npx playwright install chromium
npm run test:e2e
```

- Workersランタイムで実HTTP、旧SSE、OAuthサーバーとの統合テストを実行します。
- Playwrightで画面からサーバー登録、取得、グループ公開、発行、実行ログ、無効化を検証します。
- `deploy:check`はビルドとローカルのデプロイdry-runです。公開・リソース作成は行いません。
- MCP Inspectorでの検証方法は[検証手順](docs/verification.md)を参照してください。

実Cloudflare上の動作、Accessポリシー、プロバイダー固有のOAuth設定、実クライアントアプリでの接続は、デプロイ後の受け入れ確認が必要です。ローカル検証を実環境での検証済みとは扱いません。

## 運用資料

- [デプロイ・Access設定・鍵管理](docs/deployment.md)
- [構成・制約・セキュリティ境界](docs/architecture.md)
- [検証と受け入れ確認](docs/verification.md)

MIT License。
