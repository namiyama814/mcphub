# 検証

## 自動テスト

`npm test`はCloudflareのVitestプラグインを使い、Workersランタイムからローカルの実HTTP／SSEサーバーに接続します。D1には毎回テスト用マイグレーションを適用します。上流のトークンや返却データはテスト専用です。

`npm run test:e2e`はローカル用の別設定・D1ストレージでWranglerを起動し、Playwrightから画面を操作します。スクリーンショットと失敗時のtraceは`test-results/`へ保存します。UIにテストデータを常設・注入する実装はありません。

## MCP Inspector

`npm run build && npm run dev:test`で検証環境を起動し、画面でサーバー、公開グループ、トークンを作成します。

```sh
npx @modelcontextprotocol/inspector --cli \
  http://localhost:8787/mcp/personal --transport http \
  --header "Authorization: Bearer $MCPHUB_TOKEN" --method tools/list

npx @modelcontextprotocol/inspector --cli \
  http://localhost:8787/mcp/personal --transport http \
  --header "Authorization: Bearer $MCPHUB_TOKEN" \
  --method tools/call --tool-name alpha__echo --tool-arg text=hello
```

実際に設定したグループスラッグと名前空間に置き換えてください。共有端末ではシェルの履歴やプロセス引数に資格情報を残さない運用にしてください。OAuthの対話確認にはInspectorのWeb UIからGateway URLへ接続し、Accessのログインとグループ認可を完了します。

## 公開後の受け入れ確認

今回の作業では実デプロイを行わないため、次の項目は公開後に実施します。

- 許可した管理者だけが管理画面・管理API・認可画面へアクセスできる。
- AccessのポリシーがMCP、OAuth探索・登録・token endpointを対話ログインへリダイレクトしない。
- 認証なしと認証付きの外部MCPを登録し、複数サーバーのツールを取得・実行できる。
- ChatGPT、Claude、Codexで各クライアントの対応方式を確認し、BearerまたはOAuthで接続できる。
- リダイレクト、私用IP、メタデータIP、IPv4-mapped IPv6、公開DNSから私用IPへの変更が送信時にも拒否される。
- 接続先の資格情報がCloudflareのログ・トレース・レスポンスに含まれない。
- OAuthの更新、失効、再認可と同意拒否が動作する。
- 1つのサーバー停止で他のサーバーを実行でき、無効なツールと権限外グループは拒否される。
- Cronの保持期間削除、D1の復旧、鍵ローテーション後の復号が動作する。
- WorkersプランのCPU、同時接続、D1クエリ・容量制限とDurable Objectsの費用を実測する。

## 参照した公式資料

- [MCP仕様](https://modelcontextprotocol.io/specification/latest)
- [TypeScript SDK v2](https://ts.sdk.modelcontextprotocol.io/v2/)
- [Cloudflare MCP transport](https://developers.cloudflare.com/agents/model-context-protocol/protocol/transport/)
- [Cloudflare MCP authorization](https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/)
- [Workers Request](https://developers.cloudflare.com/workers/runtime-apis/request/)
- [Workers Fetch](https://developers.cloudflare.com/workers/runtime-apis/fetch/)
- [Access JWT検証](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
- [Workers Vitest](https://developers.cloudflare.com/workers/testing/vitest-integration/write-your-first-test/)

公式ドキュメントとインストール済みランタイムで差がある場合、型生成・ビルド・実行テストが通るAPIを採用しています。具体的には未対応の`fetch_redirect_error`フラグは使わず、`redirect: manual`で拒否します。

ローカルで実施した確認では、Inspector 2.17.0のCLIから`tools/list`と`tools/call`を実行し、集約された名前、テキスト、画像、構造化結果を確認しました。再実行用の`node scripts/verify-inspector.mjs`は、起動中の`npm run dev:test`にテスト用サーバー・グループ・短期トークンを作り、終了時にトークンを失効します。
