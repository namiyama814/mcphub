import { Hono } from "hono";
import { z } from "zod";
import {
  adminAuth,
  csrfGuard,
  csrfSession,
  mintToken,
  type AppBindings,
} from "../lib/auth";
import { seal, unseal } from "../lib/crypto";
import { bump, one, rows, run, type D1Value } from "../lib/db";
import { boundedJson, permittedUrl, rateLimit } from "../lib/security";
import {
  AppError,
  OWNER,
  type GroupRow,
  type ServerRow,
  type TokenRow,
} from "../lib/types";
import { revokeGrant } from "./oauth";
import type { ServerSecret } from "./upstream";
const flag = z.boolean();
const namespace = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{0,31}$/)
  .refine(
    (value) => !value.includes("__") && !value.endsWith("_"),
    "名前空間の末尾や連続したアンダースコアは使用できません",
  );
const headerName = z
  .string()
  .regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/)
  .refine(
    (v) =>
      ![
        "host",
        "cookie",
        "connection",
        "content-length",
        "transfer-encoding",
        "origin",
        "cf-access-jwt-assertion",
      ].includes(v.toLowerCase()),
    "予約済みヘッダーです",
  );
const secretSchema = z.object({
  token: z.string().min(1).max(8192).optional(),
  headerName: headerName.optional(),
  apiKey: z.string().min(1).max(8192).optional(),
  headers: z
    .record(
      headerName,
      z
        .string()
        .max(8192)
        .refine((v) => !/[\r\n]/.test(v)),
    )
    .optional(),
  client: z
    .object({
      client_id: z.string().min(1).max(2048),
      client_secret: z.string().max(8192).optional(),
    })
    .optional(),
  scope: z.string().max(2048).optional(),
  resourceMetadataUrl: z.url().optional(),
});
const serverInput = z.object({
  name: z.string().min(1).max(120),
  namespace: namespace.optional(),
  description: z.string().max(4000).default(""),
  url: z.url().max(2048),
  transport: z.enum(["auto", "http", "sse"]).default("auto"),
  authType: z
    .enum(["none", "bearer", "api_key", "headers", "oauth"])
    .default("none"),
  enabled: flag.default(true),
  credentials: secretSchema.optional(),
});
const groupInput = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(4000).default(""),
  slug: z.string().regex(/^(?:[a-z0-9][a-z0-9-]{0,62})?$/),
  enabled: flag.default(true),
  serverIds: z.array(z.string()).max(200),
  toolIds: z.array(z.string()).max(10000),
});
const tokenInput = z.object({
  name: z.string().min(1).max(120),
  groupIds: z.array(z.string()).min(1).max(200),
  expiresAt: z
    .number()
    .int()
    .refine((v) => v > Date.now())
    .optional(),
});
export const admin = new Hono<AppBindings>();
admin.use("*", adminAuth, csrfGuard, async (c, next) => {
  c.header("Cache-Control", "no-store");
  await rateLimit(c.env, `admin:${c.get("admin")}`, 300);
  await next();
});
admin.get("/session", (c) => c.json(csrfSession(c)));
admin.get("/servers", async (c) =>
  c.json(
    await rows(
      c.env.DB,
      "SELECT id,namespace,name,description,url,transport,auth_type,enabled,status,last_error,checked_at,catalog_at,created_at,(secret IS NOT NULL) AS credentials_set FROM servers WHERE owner_id=? ORDER BY created_at",
      OWNER,
    ),
  ),
);
admin.get("/servers/:id", async (c) => {
  const server = await one<ServerRow>(
    c.env.DB,
    "SELECT * FROM servers WHERE id=? AND owner_id=?",
    c.req.param("id"),
    OWNER,
  );
  if (!server) throw new AppError(404, "not_found", "サーバーが見つかりません");
  const { secret, ...safe } = server;
  return c.json({ ...safe, credentials_set: !!secret });
});
async function saveServer(c: Parameters<typeof csrfGuard>[0], id?: string) {
  const input = serverInput.parse(await boundedJson(c.req.raw)),
    old = id
      ? await one<ServerRow>(
          c.env.DB,
          "SELECT * FROM servers WHERE id=? AND owner_id=?",
          id,
          OWNER,
        )
      : null;
  if (id && !old)
    throw new AppError(404, "not_found", "サーバーが見つかりません");
  permittedUrl(c.env, input.url, true);
  if (input.credentials?.resourceMetadataUrl)
    permittedUrl(c.env, input.credentials.resourceMetadataUrl, true);
  if (input.credentials?.token && /[\r\n]/.test(input.credentials.token))
    throw new AppError(
      400,
      "invalid_secret",
      "トークンに改行を含めることはできません",
    );
  if (input.credentials?.apiKey && /[\r\n]/.test(input.credentials.apiKey))
    throw new AppError(
      400,
      "invalid_secret",
      "API Keyに改行を含めることはできません",
    );
  const serverId = id ?? crypto.randomUUID();
  if (!old && !input.namespace)
    throw new AppError(400, "namespace_required", "名前空間を入力してください");
  if (old && input.namespace && old.namespace !== input.namespace)
    throw new AppError(400, "immutable_namespace", "名前空間は変更できません");
  let secret = old?.secret ?? null;
  // Changing auth type or URL must never forward old credentials to a new recipient.
  if (old && (old.auth_type !== input.authType || old.url !== input.url))
    secret = null;
  if (input.credentials) {
    const existing = secret
      ? await unseal<ServerSecret>(c.env, secret, `server:${serverId}`)
      : {};
    const merged = { ...existing, ...input.credentials };
    if (input.credentials.client) {
      merged.client = { ...existing.client, ...input.credentials.client };
      delete merged.tokens;
      delete merged.discovery;
      delete merged.verifier;
    }
    secret = await seal(c.env, merged, `server:${serverId}`);
  }
  if (input.authType === "none") secret = null;
  if (input.authType !== "none" && input.authType !== "oauth" && !secret)
    throw new AppError(
      400,
      "credentials_required",
      "認証情報を入力してください",
    );
  if (secret) {
    const values = await unseal<ServerSecret>(
      c.env,
      secret,
      `server:${serverId}`,
    );
    if (
      (input.authType === "bearer" && !values.token) ||
      (input.authType === "api_key" &&
        (!values.apiKey || !values.headerName)) ||
      (input.authType === "headers" &&
        !Object.keys(values.headers ?? {}).length)
    )
      throw new AppError(
        400,
        "credentials_required",
        "認証情報を入力してください",
      );
  }
  if (old)
    await run(
      c.env.DB,
      "UPDATE servers SET name=?,description=?,url=?,transport=?,auth_type=?,secret=?,enabled=?,revision=revision+1,status=?,catalog_at=NULL WHERE id=?",
      input.name,
      input.description,
      input.url,
      input.transport,
      input.authType,
      secret,
      +input.enabled,
      "unknown",
      serverId,
    );
  else
    await run(
      c.env.DB,
      "INSERT INTO servers(id,owner_id,namespace,name,description,url,transport,auth_type,secret,enabled,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      serverId,
      OWNER,
      input.namespace!,
      input.name,
      input.description,
      input.url,
      input.transport,
      input.authType,
      secret,
      +input.enabled,
      Date.now(),
    );
  if (old && old.url !== input.url)
    await run(
      c.env.DB,
      "UPDATE catalog SET present=0 WHERE server_id=?",
      serverId,
    );
  if (old) await c.env.UPSTREAM.getByName(serverId).disconnect();
  await bump(c.env);
  return c.json({ id: serverId }, old ? 200 : 201);
}
admin.post("/servers", (c) => saveServer(c));
admin.put("/servers/:id", (c) => saveServer(c, c.req.param("id")));
admin.delete("/servers/:id", async (c) => {
  await run(
    c.env.DB,
    "DELETE FROM servers WHERE id=? AND owner_id=?",
    c.req.param("id"),
    OWNER,
  );
  await c.env.UPSTREAM.getByName(c.req.param("id")).disconnect();
  await bump(c.env);
  return c.json({ deleted: true });
});
admin.post("/servers/:id/test", async (c) =>
  c.json(
    await c.env.UPSTREAM.getByName(c.req.param("id")).checkConnection(
      c.req.param("id"),
    ),
  ),
);
admin.post("/servers/:id/refresh", async (c) => {
  await c.env.UPSTREAM.getByName(c.req.param("id")).refresh(c.req.param("id"));
  return c.json({ refreshed: true });
});
admin.get("/tools", async (c) => {
  const tools = await rows<Record<string, unknown>>(
    c.env.DB,
    `SELECT c.*,s.name AS server_name,COALESCE(x.executions,0) AS executions,COALESCE(x.errors,0) AS errors,x.last_executed_at FROM catalog c JOIN servers s ON s.id=c.server_id LEFT JOIN tool_stats x ON x.tool_name=c.public_name WHERE c.owner_id=? AND c.kind='tool' ORDER BY c.public_name`,
    OWNER,
  );
  const groups = await rows<{ tool_id: string; group_id: string }>(
    c.env.DB,
    "SELECT gt.* FROM group_tools gt JOIN gateway_groups g ON g.id=gt.group_id WHERE g.owner_id=?",
    OWNER,
  );
  return c.json(
    tools.map((t) => ({
      ...t,
      definition: JSON.parse(String(t.definition)),
      groupIds: groups.filter((g) => g.tool_id === t.id).map((g) => g.group_id),
    })),
  );
});
admin.patch("/tools/:id", async (c) => {
  const input = z
    .object({ enabled: flag, groupIds: z.array(z.string()).max(200) })
    .parse(await boundedJson(c.req.raw));
  const tool = await one<{ id: string; server_id: string }>(
    c.env.DB,
    "SELECT id,server_id FROM catalog WHERE id=? AND owner_id=? AND kind='tool'",
    c.req.param("id"),
    OWNER,
  );
  if (!tool) throw new AppError(404, "not_found", "ツールが見つかりません");
  const eligible = await rows<{ group_id: string }>(
    c.env.DB,
    "SELECT gs.group_id FROM group_servers gs JOIN gateway_groups g ON g.id=gs.group_id WHERE gs.server_id=? AND g.owner_id=?",
    tool.server_id,
    OWNER,
  );
  if (input.groupIds.some((id) => !eligible.some((g) => g.group_id === id)))
    throw new AppError(
      400,
      "invalid_groups",
      "所属サーバーをグループに追加してください",
    );
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE catalog SET enabled=? WHERE id=?").bind(
      +input.enabled,
      tool.id,
    ),
    c.env.DB.prepare("DELETE FROM group_tools WHERE tool_id=?").bind(tool.id),
    ...[...new Set(input.groupIds)].map((id) =>
      c.env.DB.prepare("INSERT INTO group_tools VALUES (?,?)").bind(
        id,
        tool.id,
      ),
    ),
  ]);
  await bump(c.env);
  return c.json({ updated: true });
});
admin.get("/groups", async (c) => {
  const groups = await rows<GroupRow>(
      c.env.DB,
      "SELECT * FROM gateway_groups WHERE owner_id=? ORDER BY slug",
      OWNER,
    ),
    servers = await rows<{ group_id: string; server_id: string }>(
      c.env.DB,
      "SELECT * FROM group_servers",
    ),
    tools = await rows<{ group_id: string; tool_id: string }>(
      c.env.DB,
      "SELECT * FROM group_tools",
    );
  return c.json(
    groups.map((g) => ({
      ...g,
      serverIds: servers
        .filter((s) => s.group_id === g.id)
        .map((s) => s.server_id),
      toolIds: tools.filter((t) => t.group_id === g.id).map((t) => t.tool_id),
      url: `${c.env.PUBLIC_URL}/mcp${g.slug ? `/${g.slug}` : ""}`,
    })),
  );
});
async function saveGroup(c: Parameters<typeof csrfGuard>[0], id?: string) {
  const input = groupInput.parse(await boundedJson(c.req.raw));
  if (id === "default" && input.slug !== "")
    throw new AppError(
      400,
      "default_slug",
      "既定エンドポイントは変更できません",
    );
  if (
    id &&
    !(await one(
      c.env.DB,
      "SELECT id FROM gateway_groups WHERE id=? AND owner_id=?",
      id,
      OWNER,
    ))
  )
    throw new AppError(404, "not_found", "グループが見つかりません");
  const servers = await rows<{ id: string }>(
    c.env.DB,
    "SELECT id FROM servers WHERE owner_id=?",
    OWNER,
  );
  if (input.serverIds.some((s) => !servers.some((v) => v.id === s)))
    throw new AppError(400, "invalid_servers", "サーバーを確認してください");
  const tools = await rows<{ id: string; server_id: string }>(
    c.env.DB,
    "SELECT id,server_id FROM catalog WHERE kind='tool' AND owner_id=?",
    OWNER,
  );
  if (
    input.toolIds.some(
      (t) =>
        !tools.some((v) => v.id === t && input.serverIds.includes(v.server_id)),
    )
  )
    throw new AppError(
      400,
      "invalid_tools",
      "公開ツールと所属サーバーを確認してください",
    );
  const gid = id ?? crypto.randomUUID();
  await c.env.DB.batch([
    id
      ? c.env.DB.prepare(
          "UPDATE gateway_groups SET name=?,description=?,slug=?,enabled=?,revision=revision+1 WHERE id=?",
        ).bind(input.name, input.description, input.slug, +input.enabled, gid)
      : c.env.DB.prepare(
          "INSERT INTO gateway_groups VALUES (?,?,?,?,?,?,1)",
        ).bind(
          gid,
          OWNER,
          input.name,
          input.description,
          input.slug,
          +input.enabled,
        ),
    c.env.DB.prepare("DELETE FROM group_tools WHERE group_id=?").bind(gid),
    c.env.DB.prepare("DELETE FROM group_servers WHERE group_id=?").bind(gid),
    ...[...new Set(input.serverIds)].map((s) =>
      c.env.DB.prepare("INSERT INTO group_servers VALUES (?,?)").bind(gid, s),
    ),
    ...[...new Set(input.toolIds)].map((t) =>
      c.env.DB.prepare("INSERT INTO group_tools VALUES (?,?)").bind(gid, t),
    ),
  ]);
  await bump(c.env);
  return c.json({ id: gid }, id ? 200 : 201);
}
admin.post("/groups", (c) => saveGroup(c));
admin.put("/groups/:id", (c) => saveGroup(c, c.req.param("id")));
admin.delete("/groups/:id", async (c) => {
  if (c.req.param("id") === "default")
    throw new AppError(400, "default_group", "既定グループは削除できません");
  await run(
    c.env.DB,
    "DELETE FROM gateway_groups WHERE id=? AND owner_id=?",
    c.req.param("id"),
    OWNER,
  );
  await bump(c.env);
  return c.json({ deleted: true });
});
admin.get("/tokens", async (c) => {
  const tokens = await rows<Record<string, unknown>>(
    c.env.DB,
    "SELECT id,name,prefix,kind,client_id,grant_id,expires_at,revoked_at,created_at,last_used_at FROM access_tokens WHERE owner_id=? ORDER BY created_at DESC",
    OWNER,
  );
  const permissions = await rows<{ token_id: string; group_id: string }>(
    c.env.DB,
    "SELECT * FROM token_groups",
  );
  return c.json(
    tokens.map((t) => ({
      ...t,
      groupIds: permissions
        .filter((p) => p.token_id === (t as { id: string }).id)
        .map((p) => p.group_id),
    })),
  );
});
admin.post("/tokens", async (c) => {
  const input = tokenInput.parse(await boundedJson(c.req.raw));
  return c.json(
    await mintToken(c.env, input.name, input.groupIds, {
      expiresAt: input.expiresAt,
    }),
    201,
  );
});
admin.post("/tokens/:id/revoke", async (c) => {
  await revokeGrant(c.env, c.req.param("id"));
  return c.json({ revoked: true });
});
admin.post("/tokens/:id/rotate", async (c) => {
  const old = await one<TokenRow>(
    c.env.DB,
    "SELECT * FROM access_tokens WHERE id=? AND owner_id=? AND kind='bearer'",
    c.req.param("id"),
    OWNER,
  );
  if (!old)
    throw new AppError(
      400,
      "not_rotatable",
      "Bearerトークンを選択してください",
    );
  const groups = await rows<{ group_id: string }>(
    c.env.DB,
    "SELECT group_id FROM token_groups WHERE token_id=?",
    old.id,
  );
  const issued = await mintToken(
    c.env,
    old.name,
    groups.map((g) => g.group_id),
    {
      expiresAt: old.expires_at
        ? old.expires_at > Date.now()
          ? old.expires_at
          : Date.now() + Math.max(3600000, old.expires_at - old.created_at)
        : undefined,
      replaceTokenId: old.id,
    },
  );
  return c.json(issued);
});
admin.get("/logs", async (c) => {
  const q = z
    .object({
      q: z.string().max(200).optional(),
      serverId: z.string().optional(),
      groupId: z.string().optional(),
      status: z.enum(["success", "error", "denied", "running"]).optional(),
      page: z.coerce.number().int().min(1).max(100000).default(1),
      from: z.coerce.number().optional(),
      to: z.coerce.number().optional(),
    })
    .parse(c.req.query());
  const conditions = ["owner_id=?"],
    args: D1Value[] = [OWNER];
  for (const [key, value] of [
    ["server_id", q.serverId],
    ["group_id", q.groupId],
    ["status", q.status],
  ] as const)
    if (value) {
      conditions.push(`${key}=?`);
      args.push(value);
    }
  if (q.from) {
    conditions.push("occurred_at>=?");
    args.push(q.from);
  }
  if (q.to) {
    conditions.push("occurred_at<=?");
    args.push(q.to);
  }
  if (q.q) {
    conditions.push(
      "(tool_name LIKE ? ESCAPE '\\' OR request_id LIKE ? ESCAPE '\\' OR server_name LIKE ? ESCAPE '\\')",
    );
    const search = `%${q.q.replace(/[\\%_]/g, "\\$&")}%`;
    args.push(search, search, search);
  }
  const where = conditions.join(" AND "),
    count = await one<{ count: number }>(
      c.env.DB,
      `SELECT COUNT(*) AS count FROM execution_logs WHERE ${where}`,
      ...args,
    );
  const items = await rows(
    c.env.DB,
    `SELECT * FROM execution_logs WHERE ${where} ORDER BY occurred_at DESC,id DESC LIMIT 50 OFFSET ?`,
    ...args,
    (q.page - 1) * 50,
  );
  return c.json({
    items,
    total: count?.count ?? 0,
    page: q.page,
    pageSize: 50,
  });
});
admin.get("/dashboard", async (c) => {
  const [counts, stats, recent, errors] = await Promise.all([
    one(
      c.env.DB,
      "SELECT (SELECT COUNT(*) FROM servers) AS servers,(SELECT COUNT(*) FROM servers WHERE enabled=1) AS active_servers,(SELECT COUNT(*) FROM catalog c JOIN servers s ON s.id=c.server_id WHERE c.kind='tool' AND c.enabled=1 AND c.present=1 AND s.enabled=1) AS tools,(SELECT COUNT(*) FROM gateway_groups) AS groups",
    ),
    one(
      c.env.DB,
      "SELECT COUNT(*) AS executions,SUM(CASE WHEN status='success' THEN 1 ELSE 0 END) AS successes,AVG(duration_ms) AS average_ms FROM execution_logs WHERE owner_id=? AND occurred_at>=? AND status!='running'",
      OWNER,
      Date.now() - 30 * 86400000,
    ),
    rows(
      c.env.DB,
      "SELECT * FROM execution_logs WHERE owner_id=? ORDER BY occurred_at DESC LIMIT 10",
      OWNER,
    ),
    rows(
      c.env.DB,
      "SELECT id,name,status,last_error,checked_at FROM servers WHERE owner_id=? AND enabled=1 AND status IN ('error','auth_required')",
      OWNER,
    ),
  ]);
  return c.json({ counts, stats, recent, errors, periodDays: 30 });
});
admin.get("/settings", async (c) =>
  c.json({
    ...(await one<Record<string, unknown>>(
      c.env.DB,
      "SELECT retention_days FROM settings WHERE owner_id=?",
      OWNER,
    )),
    outboundHosts: c.env.OUTBOUND_HOSTS.split(",").filter(Boolean),
    keyId: c.env.ENCRYPTION_KEY_ID,
    accessDomain: c.env.ACCESS_TEAM_DOMAIN,
    publicUrl: c.env.PUBLIC_URL,
  }),
);
admin.put("/settings", async (c) => {
  const input = z
    .object({ retentionDays: z.number().int().min(1).max(365) })
    .parse(await boundedJson(c.req.raw));
  await run(
    c.env.DB,
    "UPDATE settings SET retention_days=? WHERE owner_id=?",
    input.retentionDays,
    OWNER,
  );
  return c.json({ updated: true });
});
