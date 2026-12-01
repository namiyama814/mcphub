import { DurableObject } from "cloudflare:workers";
import {
  Client,
  StreamableHTTPClientTransport,
  SSEClientTransport,
  auth,
  UnauthorizedError,
  type OAuthClientProvider,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens,
  type OAuthDiscoveryState,
  type Transport,
} from "@modelcontextprotocol/client";
import { seal, unseal } from "../lib/crypto";
import { one, run } from "../lib/db";
import { permittedUrl, safeFetch } from "../lib/security";
import {
  AppError,
  type RuntimeEnv,
  type ServerRow,
  type Principal,
} from "../lib/types";
import {
  authorizedItem,
  authorizedGroup,
  saveSnapshot,
  type CatalogSnapshot,
} from "../lib/registry";
export interface ServerSecret {
  token?: string;
  headerName?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  client?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  verifier?: string;
  tokensSavedAt?: number;
  discovery?: OAuthDiscoveryState;
  scope?: string;
  resourceMetadataUrl?: string;
}
class Provider implements OAuthClientProvider {
  constructor(
    private env: RuntimeEnv,
    private server: ServerRow,
    public data: ServerSecret,
    private stateValue?: string,
  ) {}
  authorizationUrl?: string;
  get redirectUrl() {
    return `${this.env.PUBLIC_URL}/oauth/upstream/callback`;
  }
  get clientMetadata() {
    return {
      client_name: "MCP Hub",
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: this.data.client?.client_secret
        ? "client_secret_basic"
        : "none",
    };
  }
  state() {
    return this.stateValue ?? crypto.randomUUID();
  }
  clientInformation() {
    return this.data.client;
  }
  async saveClientInformation(value: StoredOAuthClientInformation) {
    this.data.client = value;
    await this.persist();
  }
  tokens() {
    return this.data.tokens;
  }
  async saveTokens(value: StoredOAuthTokens) {
    this.data.tokensSavedAt = Date.now();
    this.data.tokens = {
      ...value,
      refresh_token: value.refresh_token ?? this.data.tokens?.refresh_token,
    };
    await this.persist();
  }
  async redirectToAuthorization(url: URL) {
    permittedUrl(this.env, url, true);
    if (!this.stateValue)
      throw new AppError(
        401,
        "reconnect_required",
        "OAuthで再接続してください",
      );
    this.authorizationUrl = url.href;
  }
  async saveCodeVerifier(value: string) {
    this.data.verifier = value;
    await this.persist();
  }
  codeVerifier() {
    if (!this.data.verifier)
      throw new AppError(400, "oauth_expired", "OAuthをやり直してください");
    return this.data.verifier;
  }
  discoveryState() {
    return this.data.discovery;
  }
  async saveDiscoveryState(value: OAuthDiscoveryState) {
    this.data.discovery = value;
    await this.persist();
  }
  async invalidateCredentials(
    scope: "all" | "client" | "tokens" | "verifier" | "discovery",
  ) {
    if (scope === "all" || scope === "tokens") delete this.data.tokens;
    if (scope === "all" || scope === "client") delete this.data.client;
    if (scope === "all" || scope === "verifier") delete this.data.verifier;
    if (scope === "all" || scope === "discovery") delete this.data.discovery;
    await this.persist();
  }
  private async persist() {
    await run(
      this.env.DB,
      "UPDATE servers SET secret=? WHERE id=? AND revision=?",
      await seal(this.env, this.data, `server:${this.server.id}`),
      this.server.id,
      this.server.revision,
    );
  }
}
export class UpstreamConnection extends DurableObject<RuntimeEnv> {
  private client?: Client;
  private revision = 0;
  private connecting?: Promise<Client>;
  private busy = 0;
  private lastUse = 0;
  private refreshPromise?: Promise<void>;
  private pending = new Map<string, AbortController>();
  private refreshingAuth?: Promise<void>;
  private oauthQueue: Promise<unknown> = Promise.resolve();
  private async server(id: string) {
    const row = await one<ServerRow>(
      this.env.DB,
      "SELECT * FROM servers WHERE id=?",
      id,
    );
    if (!row || !row.enabled)
      throw new AppError(403, "server_disabled", "サーバーが無効です");
    return row;
  }
  private async credentials(server: ServerRow): Promise<ServerSecret> {
    return server.secret
      ? unseal<ServerSecret>(this.env, server.secret, `server:${server.id}`)
      : {};
  }
  private async refreshTokens(server: ServerRow) {
    if (this.refreshingAuth) return this.refreshingAuth;
    this.refreshingAuth = this.oauthQueue
      .then(async () => {
        const data = await this.credentials(server);
        if (!data.tokens)
          throw new AppError(
            401,
            "reconnect_required",
            "OAuthで接続してください",
          );
        if (
          data.tokens.expires_in &&
          (data.tokensSavedAt ?? 0) + data.tokens.expires_in * 1000 <
            Date.now() + 30000
        ) {
          if (!data.tokens.refresh_token)
            throw new AppError(
              401,
              "reconnect_required",
              "OAuthで再接続してください",
            );
          const result = await auth(new Provider(this.env, server, data), {
            serverUrl: server.url,
            scope: data.scope,
            fetchFn: safeFetch(this.env, true),
          });
          if (result !== "AUTHORIZED")
            throw new AppError(
              401,
              "reconnect_required",
              "OAuthで再接続してください",
            );
        }
      })
      .finally(() => {
        this.refreshingAuth = undefined;
      });
    this.oauthQueue = this.refreshingAuth.catch(() => {});
    return this.refreshingAuth;
  }
  async cancel(id: string) {
    this.pending.get(id)?.abort();
  }
  async disconnect() {
    this.revision = 0;
    const client = this.client;
    this.client = undefined;
    await client?.close();
  }
  private async ensureClient(server: ServerRow): Promise<Client> {
    if (server.auth_type === "oauth") await this.refreshTokens(server);

    if (this.client && this.revision === server.revision) {
      this.lastUse = Date.now();
      return this.client;
    }
    if (this.connecting) return this.connecting;
    this.connecting = this.open(server).finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }
  private async open(server: ServerRow): Promise<Client> {
    await this.disconnect();
    const data = await this.credentials(server);
    const headers: Record<string, string> = {};
    if (server.auth_type === "bearer")
      headers.Authorization = `Bearer ${data.token ?? ""}`;
    if (server.auth_type === "api_key" && data.headerName)
      headers[data.headerName] = data.apiKey ?? "";
    if (server.auth_type === "headers") Object.assign(headers, data.headers);
    const provider =
      server.auth_type === "oauth"
        ? new Provider(this.env, server, data)
        : undefined;
    const url = permittedUrl(this.env, server.url, true);
    const guarded = safeFetch(this.env, true);
    const make = () =>
      new Client(
        { name: "mcphub-upstream", version: "1.0.0" },
        {
          capabilities: {},
          versionNegotiation: {
            mode: server.transport === "sse" ? "legacy" : "auto",
            probe: { timeoutMs: 10000, maxRetries: 0 },
          },
        },
      );
    let client = make();
    let transport: Transport;
    const options = {
      requestInit: { headers },
      fetch: guarded,
      authProvider: provider
        ? {
            token: async () => {
              const value = await this.credentials(
                await this.server(server.id),
              );
              return value.tokens?.access_token;
            },
          }
        : undefined,
    };
    if (server.transport === "sse")
      transport = new SSEClientTransport(url, options);
    else
      transport = new StreamableHTTPClientTransport(url, {
        ...options,
        reconnectionOptions: {
          maxRetries: 0,
          maxReconnectionDelay: 0,
          initialReconnectionDelay: 0,
          reconnectionDelayGrowFactor: 1,
        },
      });
    try {
      try {
        await client.connect(transport, { timeout: 15000 });
      } catch (error) {
        await client.close().catch(() => {});
        // Only explicit unsupported HTTP endpoints qualify. Never fallback on auth/network/timeouts.
        const code =
          error && typeof error === "object" && "code" in error
            ? error.code
            : undefined;
        if (server.transport !== "auto" || (code !== 404 && code !== 405))
          throw error;
        client = make();
        await client.connect(new SSEClientTransport(url, options), {
          timeout: 15000,
        });
      }
      this.client = client;
      this.revision = server.revision;
      this.lastUse = Date.now();
      client.onclose = () => {
        if (this.client === client) this.client = undefined;
      };
      client.onerror = () => {};
      for (const method of [
        "notifications/tools/list_changed",
        "notifications/resources/list_changed",
        "notifications/prompts/list_changed",
      ] as const)
        client.setNotificationHandler(method, () => {
          this.ctx.waitUntil(this.refresh(server.id).catch(() => {}));
        });
      await this.ctx.storage.setAlarm(Date.now() + 60000);
      return client;
    } catch (error) {
      await client.close().catch(() => {});
      await this.failure(server, error);
      throw new AppError(
        error instanceof UnauthorizedError ? 401 : 502,
        error instanceof UnauthorizedError
          ? "reconnect_required"
          : "upstream_unavailable",
        error instanceof UnauthorizedError
          ? "OAuthで再接続してください"
          : "接続先に接続できません",
      );
    }
  }
  private async failure(server: ServerRow, error: unknown) {
    const code =
      error instanceof AppError
        ? error.code
        : error instanceof UnauthorizedError
          ? "reconnect_required"
          : "upstream_unavailable";
    await run(
      this.env.DB,
      "UPDATE servers SET status=?,last_error=?,checked_at=? WHERE id=?",
      code === "reconnect_required" ? "auth_required" : "error",
      code,
      Date.now(),
      server.id,
    );
  }
  async refresh(id: string) {
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.refreshInner(id).finally(() => {
      this.refreshPromise = undefined;
    });
    return this.refreshPromise;
  }
  private async refreshInner(id: string) {
    const server = await this.server(id);
    try {
      const client = await this.ensureClient(server),
        caps = client.getServerCapabilities();
      const snapshot: CatalogSnapshot = {
        tools: [],
        resources: [],
        templates: [],
        prompts: [],
      };
      const paged = async <T>(
        load: (cursor?: string) => Promise<{ items: T[]; nextCursor?: string }>,
      ) => {
        const result: T[] = [];
        let cursor: string | undefined;
        const seen = new Set<string>();
        for (let page = 0; page < 100; page++) {
          const value = await load(cursor);
          result.push(...value.items);
          if (result.length > 10000)
            throw new AppError(
              502,
              "catalog_limit",
              "カタログの上限を超えました",
            );
          if (!value.nextCursor) return result;
          if (seen.has(value.nextCursor))
            throw new AppError(
              502,
              "invalid_cursor",
              "ページの取得に失敗しました",
            );
          seen.add(value.nextCursor);
          cursor = value.nextCursor;
        }
        throw new AppError(502, "catalog_limit", "カタログの上限を超えました");
      };
      if (caps?.tools)
        snapshot.tools = await paged(async (cursor) => {
          const r = await client.request(
            { method: "tools/list", params: cursor ? { cursor } : {} },
            { timeout: 15000 },
          );
          return { items: r.tools, nextCursor: r.nextCursor };
        });
      if (caps?.resources) {
        snapshot.resources = await paged(async (cursor) => {
          const r = await client.request(
            { method: "resources/list", params: cursor ? { cursor } : {} },
            { timeout: 15000 },
          );
          return { items: r.resources, nextCursor: r.nextCursor };
        });
        snapshot.templates = await paged(async (cursor) => {
          const r = await client.request(
            {
              method: "resources/templates/list",
              params: cursor ? { cursor } : {},
            },
            { timeout: 15000 },
          );
          return { items: r.resourceTemplates, nextCursor: r.nextCursor };
        });
      }
      if (caps?.prompts)
        snapshot.prompts = await paged(async (cursor) => {
          const r = await client.request(
            { method: "prompts/list", params: cursor ? { cursor } : {} },
            { timeout: 15000 },
          );
          return { items: r.prompts, nextCursor: r.nextCursor };
        });
      const current = await this.server(id);
      if (current.revision !== server.revision)
        throw new AppError(
          409,
          "server_changed",
          "設定変更後に再取得してください",
        );
      await saveSnapshot(this.env, server, snapshot);
    } catch (error) {
      await this.failure(server, error);
      throw error;
    }
  }
  async checkConnection(id: string) {
    const server = await this.server(id);
    await this.ensureClient(server);
    await run(
      this.env.DB,
      "UPDATE servers SET status='connected',last_error=NULL,checked_at=? WHERE id=?",
      Date.now(),
      id,
    );
    return { connected: true };
  }
  async readLinkedResource(args: {
    serverId: string;
    principal: Principal;
    groupId: string;
    uri: string;
  }) {
    if (this.busy >= 4)
      throw new AppError(429, "upstream_busy", "接続先が混雑しています");
    this.busy++;
    try {
      const verify = async () => {
        await authorizedGroup(this.env, args.principal, args.groupId);
        const membership = await one(
          this.env.DB,
          "SELECT server_id FROM group_servers WHERE server_id=? AND group_id=?",
          args.serverId,
          args.groupId,
        );
        if (!membership)
          throw new AppError(
            403,
            "resource_denied",
            "公開されていないリソースです",
          );
      };
      await verify();
      const server = await this.server(args.serverId),
        client = await this.ensureClient(server);
      await verify();
      if (!client.getServerCapabilities()?.resources)
        throw new AppError(
          400,
          "unsupported_resource",
          "接続先がresourcesに対応していません",
        );
      return await client.readResource({ uri: args.uri }, { timeout: 60000 });
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        502,
        "resource_read_failed",
        "リソースを取得できません",
      );
    } finally {
      this.busy--;
      this.lastUse = Date.now();
    }
  }
  async invoke(args: {
    serverId: string;
    principal: Principal;
    groupId: string;
    publicName: string;
    kind: "tool" | "resource" | "prompt" | "template";
    params: Record<string, unknown>;
    invocationId?: string;
  }) {
    if (this.busy >= 4)
      throw new AppError(429, "upstream_busy", "接続先が混雑しています");
    this.busy++;
    const controller = new AbortController();
    if (args.invocationId) this.pending.set(args.invocationId, controller);
    try {
      const { item } = await authorizedItem(
        this.env,
        args.principal,
        args.groupId,
        args.publicName,
        args.kind,
      );
      if (item.server_id !== args.serverId)
        throw new AppError(403, "route_denied", "実行先が一致しません");
      const server = await this.server(item.server_id),
        client = await this.ensureClient(server);
      // Recheck policy after initialization/auth refresh and immediately before dispatch.
      await authorizedItem(
        this.env,
        args.principal,
        args.groupId,
        args.publicName,
        args.kind,
      );
      controller.signal.throwIfAborted();
      if (args.kind === "tool")
        return await client.callTool(
          {
            name: item.original_name,
            arguments: args.params.arguments as
              Record<string, unknown> | undefined,
          },
          { timeout: 60000, signal: controller.signal },
        );
      if (args.kind === "prompt")
        return await client.getPrompt(
          {
            name: item.original_name,
            arguments: args.params.arguments as
              Record<string, string> | undefined,
          },
          { timeout: 60000, signal: controller.signal },
        );
      return await client.readResource(
        {
          uri:
            typeof args.params.resolvedUri === "string"
              ? args.params.resolvedUri
              : item.original_name,
        },
        { timeout: 60000, signal: controller.signal },
      );
    } catch (error) {
      if (error instanceof AppError) throw error;
      if (error instanceof UnauthorizedError) {
        await run(
          this.env.DB,
          "UPDATE servers SET status='auth_required',last_error='reconnect_required' WHERE id=?",
          args.serverId,
        );
        throw new AppError(
          401,
          "reconnect_required",
          "OAuthで再接続してください",
        );
      }
      throw new AppError(
        502,
        "upstream_execution_failed",
        "接続先での実行に失敗しました",
      );
    } finally {
      this.busy--;
      this.lastUse = Date.now();
      if (args.invocationId) this.pending.delete(args.invocationId);
    }
  }
  async oauth(
    id: string,
    state: string | undefined,
    code?: string,
    issuer?: string,
  ) {
    const task = this.oauthQueue.then(async () => {
      const server = await this.server(id);
      if (server.auth_type !== "oauth")
        throw new AppError(400, "not_oauth", "OAuthサーバーではありません");
      await this.disconnect();
      const provider = new Provider(
        this.env,
        server,
        await this.credentials(server),
        state,
      );
      const result = await auth(provider, {
        serverUrl: server.url,
        authorizationCode: code,
        forceReauthorization: !!state,
        iss: issuer,
        scope: provider.data.scope,
        resourceMetadataUrl: provider.data.resourceMetadataUrl
          ? new URL(provider.data.resourceMetadataUrl)
          : undefined,
        fetchFn: safeFetch(this.env, true),
      });
      if (result === "AUTHORIZED") {
        delete provider.data.verifier;
        await run(
          this.env.DB,
          "UPDATE servers SET secret=?,status=?,last_error=NULL WHERE id=?",
          await seal(this.env, provider.data, `server:${id}`),
          "connected",
          id,
        );
      }
      return { result, authorizationUrl: provider.authorizationUrl };
    });
    this.oauthQueue = task.catch(() => {});
    return task;
  }
  async alarm() {
    if (this.busy === 0 && Date.now() - this.lastUse > 60000) {
      await this.disconnect();
    } else if (this.client) {
      await this.ctx.storage.setAlarm(Date.now() + 60000);
    }
  }
}
