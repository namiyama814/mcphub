import { createRemoteJWKSet, jwtVerify } from "jose";
import type { Context, MiddlewareHandler } from "hono";
import { digest, randomToken } from "./crypto";
import { one, rows, run } from "./db";
import {
  AppError,
  OWNER,
  type Principal,
  type RuntimeEnv,
  type TokenRow,
} from "./types";
import { localDevelopment, requireSameOrigin } from "./security";
export type AppBindings = {
  Bindings: RuntimeEnv;
  Variables: {
    admin: string;
    csrf: string;
    principal: Principal;
    requestId: string;
  };
};
// Cache only public verification keys, never identities or request credentials.
const accessKeys = new Map<string, ReturnType<typeof createRemoteJWKSet>>();
function accessKeySet(domain: string) {
  let keys = accessKeys.get(domain);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(`${domain}/cdn-cgi/access/certs`));
    accessKeys.set(domain, keys);
  }
  return keys;
}
export async function adminIdentity(request: Request, env: RuntimeEnv) {
  if (env.DEV_ADMIN === "true" && localDevelopment(env, request.url))
    return env.ADMIN_EMAIL;
  if (
    !env.ACCESS_TEAM_DOMAIN?.match(
      /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/,
    ) ||
    !env.ACCESS_AUD ||
    !env.ADMIN_EMAIL
  )
    throw new AppError(
      503,
      "access_unconfigured",
      "Cloudflare Accessを設定してください",
    );
  const assertion = request.headers.get("cf-access-jwt-assertion");
  if (!assertion)
    throw new AppError(401, "admin_required", "ログインしてください");
  try {
    const { payload } = await jwtVerify(
      assertion,
      accessKeySet(env.ACCESS_TEAM_DOMAIN),
      {
        issuer: env.ACCESS_TEAM_DOMAIN,
        audience: env.ACCESS_AUD,
        algorithms: ["RS256"],
      },
    );
    if (
      typeof payload.email !== "string" ||
      payload.email.toLowerCase() !== env.ADMIN_EMAIL.toLowerCase()
    )
      throw new Error("not_admin");
    return payload.email;
  } catch {
    throw new AppError(403, "admin_denied", "管理者権限が必要です");
  }
}
export const adminAuth: MiddlewareHandler<AppBindings> = async (c, next) => {
  c.set("admin", await adminIdentity(c.req.raw, c.env));
  await next();
};
export const csrfGuard: MiddlewareHandler<AppBindings> = async (c, next) => {
  if (!["GET", "HEAD", "OPTIONS"].includes(c.req.method)) {
    requireSameOrigin(c.req.raw, c.env);
    const cookie = c.req
      .header("cookie")
      ?.match(/(?:^|;\s*)mcphub_csrf=([^;]+)/)?.[1];
    const token = c.req.header("x-csrf-token");
    if (
      !cookie ||
      !token ||
      cookie.length < 32 ||
      (await digest(cookie)) !== (await digest(token))
    )
      throw new AppError(403, "csrf_failed", "ページを再読み込みしてください");
  }
  await next();
};
export function csrfSession(c: Context<AppBindings>) {
  const existing = c.req
    .header("cookie")
    ?.match(/(?:^|;\s*)mcphub_csrf=([A-Za-z0-9_-]{43})(?:;|$)/)?.[1];
  const token = existing ?? randomToken();
  c.header(
    "Set-Cookie",
    `mcphub_csrf=${token}; Path=/; SameSite=Strict; HttpOnly${localDevelopment(c.env, c.req.url) ? "" : "; Secure"}`,
  );
  return {
    email: c.get("admin"),
    csrf: token,
    publicUrl: c.env.PUBLIC_URL,
    local: localDevelopment(c.env, c.req.url),
  };
}
export async function authenticate(
  request: Request,
  env: RuntimeEnv,
): Promise<Principal> {
  const bearer = request.headers
    .get("authorization")
    ?.match(/^Bearer ([A-Za-z0-9_.~-]+)$/i)?.[1];
  if (!bearer || bearer.length > 512)
    throw new AppError(
      401,
      "invalid_token",
      "有効なアクセストークンが必要です",
    );
  const token = await one<TokenRow>(
    env.DB,
    "SELECT * FROM access_tokens WHERE hash=?",
    await digest(bearer),
  );
  if (
    !token ||
    token.revoked_at ||
    (token.expires_at && token.expires_at <= Date.now())
  )
    throw new AppError(401, "invalid_token", "アクセストークンが無効です");
  if (token.grant_id) {
    const grant = await one<{ revoked_at: number | null; expires_at: number }>(
      env.DB,
      "SELECT revoked_at,expires_at FROM oauth_grants WHERE id=?",
      token.grant_id,
    );
    if (!grant || grant.revoked_at || grant.expires_at <= Date.now())
      throw new AppError(401, "invalid_token", "認可が失効しています");
  }
  const groups = await rows<{ group_id: string }>(
    env.DB,
    "SELECT group_id FROM token_groups WHERE token_id=?",
    token.id,
  );
  await run(
    env.DB,
    "UPDATE access_tokens SET last_used_at=? WHERE id=?",
    Date.now(),
    token.id,
  );
  return {
    id: token.id,
    ownerId: token.owner_id,
    groupIds: groups.map((g) => g.group_id),
    resource: token.resource,
  };
}
export async function mintToken(
  env: RuntimeEnv,
  name: string,
  groupIds: string[],
  options: {
    kind?: string;
    clientId?: string;
    grantId?: string;
    resource?: string;
    expiresAt?: number;
    replaceTokenId?: string;
  } = {},
) {
  const value = `mcp_${randomToken()}`,
    id = crypto.randomUUID();
  const valid = await rows<{ id: string }>(
    env.DB,
    "SELECT id FROM gateway_groups WHERE owner_id=?",
    OWNER,
  );
  if (!groupIds.length || groupIds.some((g) => !valid.some((v) => v.id === g)))
    throw new AppError(400, "invalid_groups", "グループを選択してください");
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO access_tokens(id,owner_id,name,hash,prefix,kind,client_id,grant_id,resource,expires_at,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    ).bind(
      id,
      OWNER,
      name,
      await digest(value),
      value.slice(0, 12),
      options.kind ?? "bearer",
      options.clientId ?? null,
      options.grantId ?? null,
      options.resource ?? null,
      options.expiresAt ?? null,
      Date.now(),
    ),
    ...[...new Set(groupIds)].map((g) =>
      env.DB.prepare("INSERT INTO token_groups VALUES (?,?)").bind(id, g),
    ),
    ...(options.replaceTokenId
      ? [
          env.DB.prepare(
            "UPDATE access_tokens SET revoked_at=? WHERE id=? AND owner_id=? AND kind='bearer'",
          ).bind(Date.now(), options.replaceTokenId, OWNER),
        ]
      : []),
  ]);
  return { id, token: value };
}
