import { Hono } from "hono";
import { z } from "zod";
import { adminIdentity, type AppBindings } from "../lib/auth";
import { cleanup, rateLimit } from "../lib/security";
import { AppError, type RuntimeEnv } from "../lib/types";
import { admin } from "./admin";
import { oauth } from "./oauth";
import { gateway } from "./gateway";
export { UpstreamConnection } from "./upstream";
const app = new Hono<AppBindings>();
app.use("*", async (c, next) => {
  c.set("requestId", crypto.randomUUID());
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Frame-Options", "DENY");
  c.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  c.header(
    "Content-Security-Policy",
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  c.header("X-Request-ID", c.get("requestId"));
  const origin = c.req.header("origin");
  if (origin && origin === new URL(c.env.PUBLIC_URL).origin) {
    c.header("Access-Control-Allow-Origin", origin);
    c.header("Vary", "Origin");
    c.header(
      "Access-Control-Allow-Headers",
      "Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id",
    );
    c.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    c.header(
      "Access-Control-Expose-Headers",
      "MCP-Session-Id, X-Request-ID, WWW-Authenticate",
    );
  }
  await next();
});
app.onError((error, c) => {
  const known = error instanceof AppError,
    validation = error instanceof z.ZodError;
  const conflict =
    error instanceof Error &&
    /UNIQUE constraint failed|FOREIGN KEY constraint failed/.test(
      error.message,
    );
  const status = known ? error.status : validation ? 400 : conflict ? 409 : 500;
  const code = known
    ? error.code
    : validation
      ? "invalid_input"
      : conflict
        ? "conflict"
        : "internal_error";
  if (status === 401 && c.req.path.startsWith("/mcp"))
    c.header(
      "WWW-Authenticate",
      `Bearer resource_metadata="${c.env.PUBLIC_URL}/.well-known/oauth-protected-resource${c.req.path}", error="invalid_token"`,
    );
  // Never print exception messages/stacks: SDK errors can contain credentials and tool payloads.
  if (status >= 500)
    console.error(
      JSON.stringify({
        event: "request_failed",
        requestId: c.get("requestId"),
        code,
      }),
    );
  return new Response(
    JSON.stringify({
      error: code,
      message: known
        ? error.message
        : validation
          ? "入力内容を確認してください"
          : conflict
            ? "名前空間・スラッグの重複や関連設定を確認してください"
            : "処理に失敗しました",
      requestId: c.get("requestId"),
    }),
    {
      status,
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        ...(status === 401 && c.req.path.startsWith("/mcp")
          ? {
              "WWW-Authenticate": `Bearer resource_metadata="${c.env.PUBLIC_URL}/.well-known/oauth-protected-resource${c.req.path}"`,
            }
          : {}),
      },
    },
  );
});
app.get("/health", (c) => c.json({ ok: true }));
app.get("/", (c) => c.redirect("/admin/dashboard"));
app.route("/", oauth);
app.route("/api/admin", admin);
app.all("/mcp", async (c) => {
  await rateLimit(
    c.env,
    `ip:${c.req.header("cf-connecting-ip") ?? "local"}`,
    240,
  );
  return gateway(c.req.raw, c.env, "", c.get("requestId"), c.executionCtx);
});
app.all("/mcp/:slug", async (c) => {
  await rateLimit(
    c.env,
    `ip:${c.req.header("cf-connecting-ip") ?? "local"}`,
    240,
  );
  return gateway(
    c.req.raw,
    c.env,
    c.req.param("slug"),
    c.get("requestId"),
    c.executionCtx,
  );
});
app.get("/login", (c) => c.env.ASSETS.fetch(c.req.raw));
app.get("/admin", (c) => c.redirect("/admin/dashboard"));
app.get("/admin/*", async (c) => {
  try {
    await adminIdentity(c.req.raw, c.env);
  } catch (error) {
    if (error instanceof AppError && error.status === 401)
      return c.redirect("/login");
    throw error;
  }
  return c.env.ASSETS.fetch(c.req.raw);
});
app.get("/_astro/*", (c) => c.env.ASSETS.fetch(c.req.raw));
app.notFound((c) => c.json({ error: "not_found" }, 404));
export default {
  fetch: app.fetch,
  async scheduled(
    _event: ScheduledController,
    env: RuntimeEnv,
    ctx: ExecutionContext,
  ) {
    ctx.waitUntil(cleanup(env));
  },
};
