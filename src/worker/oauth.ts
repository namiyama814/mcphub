import { Hono } from "hono";
import { z } from "zod";
import { adminAuth, csrfGuard, mintToken, type AppBindings } from "../lib/auth";
import { digest, randomToken } from "../lib/crypto";
import { one, rows, run } from "../lib/db";
import {
  boundedJson,
  localDevelopment,
  permittedUrl,
  rateLimit,
  safeFetch,
} from "../lib/security";
import { AppError, OWNER, type GroupRow } from "../lib/types";
const clientSchema = z.object({
  client_name: z.string().min(1).max(120).optional(),
  redirect_uris: z.array(z.url().max(2048)).min(1).max(10),
  token_endpoint_auth_method: z.literal("none").default("none"),
  grant_types: z
    .array(z.enum(["authorization_code", "refresh_token"]))
    .default(["authorization_code", "refresh_token"]),
  response_types: z.array(z.literal("code")).default(["code"]),
});
type ClientMetadata = z.infer<typeof clientSchema>;
interface Grant {
  id: string;
  client_id: string;
  group_ids: string;
  resource: string;
  refresh_hash: string | null;
  expires_at: number;
  revoked_at: number | null;
}
function redirectUri(value: string) {
  const url = new URL(value);
  return (
    !url.hash &&
    !url.username &&
    !url.password &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))
  );
}
function resourcePath(env: AppBindings["Bindings"], resource: string) {
  const url = new URL(resource);
  if (
    url.origin !== new URL(env.PUBLIC_URL).origin ||
    !/^\/mcp(?:\/[a-z0-9][a-z0-9-]{0,62})?$/.test(url.pathname) ||
    url.search ||
    url.hash
  )
    throw new AppError(
      400,
      "invalid_target",
      "MCPエンドポイントを指定してください",
    );
  return url.pathname === "/mcp" ? "" : url.pathname.slice(5);
}
async function getClient(
  env: AppBindings["Bindings"],
  id: string,
): Promise<ClientMetadata> {
  const saved = await one<{ metadata: string }>(
    env.DB,
    "SELECT metadata FROM oauth_clients WHERE id=?",
    id,
  );
  if (saved) return clientSchema.parse(JSON.parse(saved.metadata));
  // Client ID Metadata Documents are subject to the same operator-owned allowlist.
  const url = permittedUrl(env, id);
  if (url.pathname === "/")
    throw new AppError(400, "invalid_client", "クライアントIDが無効です");
  const response = await safeFetch(env)(url, {
    headers: { accept: "application/json" },
  });
  if (!response.ok)
    throw new AppError(
      400,
      "invalid_client",
      "クライアント情報を取得できません",
    );
  const value = (await response.json()) as Record<string, unknown>;
  if (value.client_id !== id)
    throw new AppError(400, "invalid_client", "クライアントIDが一致しません");
  return clientSchema.parse(value);
}
export const oauth = new Hono<AppBindings>();
oauth.use("*", async (c, next) => {
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  await next();
});
oauth.get("/.well-known/oauth-authorization-server", (c) =>
  c.json({
    issuer: c.env.PUBLIC_URL,
    authorization_endpoint: `${c.env.PUBLIC_URL}/oauth/authorize`,
    token_endpoint: `${c.env.PUBLIC_URL}/oauth/token`,
    registration_endpoint: `${c.env.PUBLIC_URL}/oauth/register`,
    revocation_endpoint: `${c.env.PUBLIC_URL}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    client_id_metadata_document_supported: true,
    scopes_supported: ["mcp:access"],
  }),
);
async function metadata(c: Parameters<typeof csrfGuard>[0]) {
  const path = new URL(c.req.url).pathname.replace(
    "/.well-known/oauth-protected-resource",
    "",
  );
  const resource = `${c.env.PUBLIC_URL}${path || "/mcp"}`;
  resourcePath(c.env, resource);
  return c.json({
    resource,
    authorization_servers: [c.env.PUBLIC_URL],
    scopes_supported: ["mcp:access"],
    bearer_methods_supported: ["header"],
  });
}
oauth.get("/.well-known/oauth-protected-resource", metadata);
oauth.get("/.well-known/oauth-protected-resource/*", metadata);
oauth.post("/oauth/register", async (c) => {
  await rateLimit(
    c.env,
    `register:${c.req.header("cf-connecting-ip") ?? "local"}`,
    10,
  );
  const value = clientSchema.parse(await boundedJson(c.req.raw, 16384));
  if (value.redirect_uris.some((v) => !redirectUri(v)))
    throw new AppError(
      400,
      "invalid_redirect_uri",
      "リダイレクトURIが無効です",
    );
  const id = randomToken();
  await run(
    c.env.DB,
    "INSERT INTO oauth_clients VALUES (?,?,?)",
    id,
    JSON.stringify(value),
    Date.now(),
  );
  return c.json(
    {
      ...value,
      client_id: id,
      client_id_issued_at: Math.floor(Date.now() / 1000),
    },
    201,
  );
});
// Access redirects can preserve GET query parameters. No authorization is granted here.
oauth.get("/oauth/authorize", adminAuth, async (c) => {
  const query = z
    .object({
      response_type: z.literal("code"),
      client_id: z.string().max(2048),
      redirect_uri: z.url(),
      code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
      code_challenge_method: z.literal("S256"),
      resource: z.url(),
      state: z.string().max(1024).optional(),
      scope: z.string().max(1024).optional(),
    })
    .parse(c.req.query());
  const client = await getClient(c.env, query.client_id);
  if (
    !client.redirect_uris.includes(query.redirect_uri) ||
    !redirectUri(query.redirect_uri)
  )
    throw new AppError(
      400,
      "invalid_redirect_uri",
      "リダイレクトURIが一致しません",
    );
  if (query.scope && query.scope.split(" ").some((s) => s !== "mcp:access"))
    throw new AppError(400, "invalid_scope", "要求スコープが無効です");
  const slug = resourcePath(c.env, query.resource),
    group = await one<GroupRow>(
      c.env.DB,
      "SELECT * FROM gateway_groups WHERE slug=? AND enabled=1",
      slug,
    );
  if (!group) throw new AppError(400, "invalid_target", "グループが無効です");
  const id = randomToken();
  await run(
    c.env.DB,
    "INSERT INTO consent_requests VALUES (?,?,?)",
    id,
    JSON.stringify({
      ...query,
      groupId: group.id,
      groupName: group.name,
      clientName: client.client_name ?? query.client_id,
    }),
    Date.now() + 600000,
  );
  return c.redirect(`/admin/consent?request=${id}`, 302);
});
oauth.get("/api/admin/consent/:id", adminAuth, async (c) => {
  const row = await one<{ body: string }>(
    c.env.DB,
    "SELECT body FROM consent_requests WHERE id=? AND expires_at>?",
    c.req.param("id"),
    Date.now(),
  );
  if (!row)
    throw new AppError(
      400,
      "consent_expired",
      "接続元から認可をやり直してください",
    );
  const body = JSON.parse(row.body);
  return c.json({
    clientName: body.clientName,
    groupName: body.groupName,
    resource: body.resource,
    redirectUri: body.redirect_uri,
  });
});
oauth.post("/api/admin/consent/:id", adminAuth, csrfGuard, async (c) => {
  const decision = z
    .object({ allow: z.boolean() })
    .parse(await boundedJson(c.req.raw, 1024));
  const row = await one<{ body: string }>(
    c.env.DB,
    "DELETE FROM consent_requests WHERE id=? AND expires_at>? RETURNING body",
    c.req.param("id"),
    Date.now(),
  );
  if (!row)
    throw new AppError(400, "consent_expired", "認可をやり直してください");
  const q = JSON.parse(row.body) as {
    client_id: string;
    redirect_uri: string;
    resource: string;
    groupId: string;
    state?: string;
    code_challenge: string;
  };
  const redirect = new URL(q.redirect_uri);
  if (q.state) redirect.searchParams.set("state", q.state);
  redirect.searchParams.set("iss", c.env.PUBLIC_URL);
  if (!decision.allow) {
    redirect.searchParams.set("error", "access_denied");
    return c.json({ redirect: redirect.href });
  }
  const group = await one<GroupRow>(
    c.env.DB,
    "SELECT * FROM gateway_groups WHERE id=? AND enabled=1",
    q.groupId,
  );
  if (!group) throw new AppError(403, "group_denied", "グループが無効です");
  const grantId = crypto.randomUUID(),
    code = randomToken();
  await c.env.DB.batch([
    c.env.DB.prepare(
      "INSERT INTO oauth_grants(id,owner_id,client_id,group_ids,resource,expires_at,created_at) VALUES (?,?,?,?,?,?,?)",
    ).bind(
      grantId,
      OWNER,
      q.client_id,
      JSON.stringify([q.groupId]),
      q.resource,
      Date.now() + 30 * 86400000,
      Date.now(),
    ),
    c.env.DB.prepare("INSERT INTO oauth_codes VALUES (?,?,?,?,?)").bind(
      await digest(code),
      grantId,
      q.redirect_uri,
      q.code_challenge,
      Date.now() + 60000,
    ),
  ]);
  redirect.searchParams.set("code", code);
  return c.json({ redirect: redirect.href });
});
async function form(request: Request) {
  if (
    !request.headers
      .get("content-type")
      ?.startsWith("application/x-www-form-urlencoded")
  )
    throw new AppError(415, "invalid_request", "フォーム形式が必要です");
  // boundedJson shares the streaming bound; wrap form bytes as a JSON string is avoided.
  const reader = request.body?.getReader();
  let size = 0,
    text = "";
  const decoder = new TextDecoder();
  if (reader)
    while (true) {
      const v = await reader.read();
      if (v.done) break;
      size += v.value.length;
      if (size > 16384) {
        await reader.cancel();
        throw new AppError(413, "invalid_request", "入力が長すぎます");
      }
      text += decoder.decode(v.value, { stream: true });
    }
  text += decoder.decode();
  const params = new URLSearchParams(text);
  for (const key of new Set(params.keys()))
    if (params.getAll(key).length !== 1)
      throw new AppError(400, "invalid_request", "重複したパラメーターです");
  return params;
}
async function exchange(env: AppBindings["Bindings"], grant: Grant) {
  const token = await mintToken(env, "OAuth接続", JSON.parse(grant.group_ids), {
    kind: "oauth",
    clientId: grant.client_id,
    grantId: grant.id,
    resource: grant.resource,
    expiresAt: Date.now() + 3600000,
  });
  return {
    access_token: token.token,
    token_type: "Bearer",
    expires_in: 3600,
    scope: "mcp:access",
  };
}
oauth.post("/oauth/token", async (c) => {
  await rateLimit(
    c.env,
    `oauth-token:${c.req.header("cf-connecting-ip") ?? "local"}`,
    30,
  );
  const params = await form(c.req.raw),
    clientId = params.get("client_id");
  if (!clientId)
    throw new AppError(400, "invalid_client", "client_idが必要です");
  await getClient(c.env, clientId);
  const resource = params.get("resource");
  let grant: Grant | null;
  if (params.get("grant_type") === "authorization_code") {
    const verifier = params.get("code_verifier") ?? "";
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier))
      throw new AppError(400, "invalid_grant", "PKCEが無効です");
    const code = await one<{
      grant_id: string;
      redirect_uri: string;
      challenge: string;
      expires_at: number;
    }>(
      c.env.DB,
      "SELECT * FROM oauth_codes WHERE hash=?",
      await digest(params.get("code") ?? ""),
    );
    if (
      !code ||
      code.expires_at <= Date.now() ||
      code.redirect_uri !== params.get("redirect_uri") ||
      code.challenge !== (await digest(verifier))
    )
      throw new AppError(400, "invalid_grant", "認可コードが無効です");
    grant = await one<Grant>(
      c.env.DB,
      "SELECT * FROM oauth_grants WHERE id=?",
      code.grant_id,
    );
    if (
      !grant ||
      grant.client_id !== clientId ||
      (resource && resource !== grant.resource)
    )
      throw new AppError(400, "invalid_grant", "認可コードが無効です");
    const consumed = await one<{ hash: string }>(
      c.env.DB,
      "DELETE FROM oauth_codes WHERE hash=? RETURNING hash",
      await digest(params.get("code") ?? ""),
    );
    if (!consumed)
      throw new AppError(400, "invalid_grant", "認可コードは使用済みです");
  } else if (params.get("grant_type") === "refresh_token") {
    const hash = await digest(params.get("refresh_token") ?? "");
    grant = await one<Grant>(
      c.env.DB,
      "SELECT * FROM oauth_grants WHERE refresh_hash=?",
      hash,
    );
    if (!grant) {
      const old = await one<{ grant_id: string }>(
        c.env.DB,
        "SELECT grant_id FROM refresh_history WHERE hash=?",
        hash,
      );
      if (old)
        await run(
          c.env.DB,
          "UPDATE oauth_grants SET revoked_at=? WHERE id=?",
          Date.now(),
          old.grant_id,
        );
      throw new AppError(400, "invalid_grant", "更新トークンが無効です");
    }
    if (
      grant.client_id !== clientId ||
      (resource && resource !== grant.resource)
    )
      throw new AppError(400, "invalid_grant", "更新トークンが無効です");
  } else
    throw new AppError(
      400,
      "unsupported_grant_type",
      "このgrant_typeには対応していません",
    );
  if (grant.revoked_at || grant.expires_at <= Date.now())
    throw new AppError(400, "invalid_grant", "認可が失効しています");
  const refresh = randomToken(),
    refreshHash = await digest(refresh);
  const rotated = await one<Grant>(
    c.env.DB,
    "UPDATE oauth_grants SET refresh_hash=? WHERE id=? AND refresh_hash IS ? AND revoked_at IS NULL RETURNING *",
    refreshHash,
    grant.id,
    grant.refresh_hash,
  );
  if (!rotated)
    throw new AppError(400, "invalid_grant", "更新トークンは使用済みです");
  if (grant.refresh_hash)
    await run(
      c.env.DB,
      "INSERT INTO refresh_history VALUES (?,?)",
      grant.refresh_hash,
      grant.id,
    );
  return c.json({
    ...(await exchange(c.env, rotated)),
    refresh_token: refresh,
  });
});
oauth.post("/oauth/revoke", async (c) => {
  await rateLimit(
    c.env,
    `revoke:${c.req.header("cf-connecting-ip") ?? "local"}`,
    30,
  );
  const p = await form(c.req.raw),
    hash = await digest(p.get("token") ?? ""),
    client = p.get("client_id") ?? "";
  await c.env.DB.batch([
    c.env.DB.prepare(
      "UPDATE access_tokens SET revoked_at=? WHERE hash=? AND client_id=?",
    ).bind(Date.now(), hash, client),
    c.env.DB.prepare(
      "UPDATE oauth_grants SET revoked_at=? WHERE refresh_hash=? AND client_id=?",
    ).bind(Date.now(), hash, client),
  ]);
  return c.body(null, 200);
});
oauth.post("/api/admin/servers/:id/oauth", adminAuth, csrfGuard, async (c) => {
  const id = c.req.param("id"),
    state = randomToken(),
    browser = randomToken();
  const server = await one<{ id: string }>(
    c.env.DB,
    "SELECT id FROM servers WHERE id=? AND owner_id=? AND enabled=1",
    id,
    OWNER,
  );
  if (!server) throw new AppError(404, "not_found", "サーバーが見つかりません");
  await run(c.env.DB, "DELETE FROM oauth_pending WHERE server_id=?", id);
  await run(
    c.env.DB,
    "INSERT INTO oauth_pending VALUES (?,?,?,?,?,?)",
    crypto.randomUUID(),
    OWNER,
    id,
    await digest(state),
    await digest(browser),
    Date.now() + 600000,
  );
  const result = await c.env.UPSTREAM.getByName(id).oauth(id, state);
  if (!result.authorizationUrl)
    throw new AppError(
      400,
      "oauth_not_redirected",
      "OAuth認可を開始できません",
    );
  c.header(
    "Set-Cookie",
    `mcphub_oauth=${browser}; HttpOnly; SameSite=Lax; Path=/oauth/upstream/callback${localDevelopment(c.env, c.req.url) ? "" : "; Secure"}; Max-Age=600`,
  );
  return c.json({ url: result.authorizationUrl });
});
oauth.get("/oauth/upstream/callback", adminAuth, async (c) => {
  const state = c.req.query("state"),
    code = c.req.query("code"),
    browser = c.req
      .header("cookie")
      ?.match(/(?:^|;\s*)mcphub_oauth=([^;]+)/)?.[1];
  if (!state || !browser)
    throw new AppError(400, "invalid_state", "OAuth認可をやり直してください");
  const row = await one<{ server_id: string }>(
    c.env.DB,
    "DELETE FROM oauth_pending WHERE state_hash=? AND browser_hash=? AND expires_at>? RETURNING server_id",
    await digest(state),
    await digest(browser),
    Date.now(),
  );
  if (!row || !code || c.req.query("error"))
    throw new AppError(400, "oauth_failed", "OAuth認可をやり直してください");
  await c.env.UPSTREAM.getByName(row.server_id).oauth(
    row.server_id,
    undefined,
    code,
    c.req.query("iss"),
  );
  c.header(
    "Set-Cookie",
    "mcphub_oauth=; Path=/oauth/upstream/callback; Max-Age=0; HttpOnly; SameSite=Lax",
  );
  return c.redirect("/admin/servers?oauth=connected");
});
export async function revokeGrant(env: AppBindings["Bindings"], id: string) {
  const token = await one<{ grant_id: string | null }>(
    env.DB,
    "SELECT grant_id FROM access_tokens WHERE id=?",
    id,
  );
  await run(
    env.DB,
    "UPDATE access_tokens SET revoked_at=? WHERE id=?",
    Date.now(),
    id,
  );
  if (token?.grant_id)
    await run(
      env.DB,
      "UPDATE oauth_grants SET revoked_at=? WHERE id=?",
      Date.now(),
      token.grant_id,
    );
}
export async function listGrants(env: AppBindings["Bindings"]) {
  return rows(
    env.DB,
    "SELECT id,client_id,group_ids,resource,expires_at,revoked_at,created_at FROM oauth_grants WHERE owner_id=?",
    OWNER,
  );
}
