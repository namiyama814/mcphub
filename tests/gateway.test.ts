import { env, exports } from "cloudflare:workers";
const worker = exports.default;
import { beforeAll, describe, expect, it } from "vitest";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { digest, seal, unseal } from "../src/lib/crypto";
import {
  permittedUrl,
  publicIp,
  localDevelopment,
  cleanup,
} from "../src/lib/security";
import { one, rows, run } from "../src/lib/db";
import { publicName } from "../src/lib/registry";
let csrf = "",
  cookie = "",
  a = "",
  b = "",
  legacy = "",
  group = "",
  token = "";
async function admin<T = Record<string, unknown>>(
  path: string,
  body?: unknown,
  method?: string,
) {
  const r = await worker.fetch(`http://localhost:8787/api/admin${path}`, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      origin: "http://localhost:8787",
      cookie,
      "x-csrf-token": csrf,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = (await r.json()) as T;
  if (!r.ok) throw new Error(JSON.stringify(data));
  return data;
}
async function client(value = token, slug = "personal", modern = true) {
  const c = new Client(
    { name: "test", version: "1.0.0" },
    { versionNegotiation: { mode: modern ? "auto" : "legacy" } },
  );
  await c.connect(
    new StreamableHTTPClientTransport(
      new URL(`http://localhost:8787/mcp/${slug}`),
      {
        fetch: (input, init) =>
          worker.fetch(
            input instanceof Request ? input : new Request(String(input), init),
            input instanceof Request ? init : undefined,
          ),
        requestInit: { headers: { authorization: `Bearer ${value}` } },
      },
    ),
  );
  return c;
}
beforeAll(async () => {
  const session = await worker.fetch("http://localhost:8787/api/admin/session");
  const body = (await session.json()) as { csrf: string };
  csrf = body.csrf;
  cookie = session.headers.get("set-cookie")!.split(";")[0];
  a = (
    await admin<{ id: string }>("/servers", {
      name: "Alpha",
      namespace: "alpha",
      url: "http://localhost:8791/mcp/a",
    })
  ).id;
  b = (
    await admin<{ id: string }>("/servers", {
      name: "Beta",
      namespace: "beta",
      url: "http://localhost:8791/mcp/b",
      authType: "bearer",
      credentials: { token: "fixture-secret" },
    })
  ).id;
  legacy = (
    await admin<{ id: string }>("/servers", {
      name: "Legacy",
      namespace: "legacy",
      url: "http://localhost:8791/sse",
      transport: "sse",
    })
  ).id;
  await admin(`/servers/${a}/refresh`, {});
  await admin(`/servers/${b}/refresh`, {});
  await admin(`/servers/${legacy}/refresh`, {});
  const tools = await admin<{ id: string; server_id: string }[]>("/tools");
  group = (
    await admin<{ id: string }>("/groups", {
      name: "Personal",
      slug: "personal",
      serverIds: [a, b, legacy],
      toolIds: tools.map((t) => t.id),
    })
  ).id;
  token = (
    await admin<{ token: string }>("/tokens", {
      name: "Test",
      groupIds: [group],
    })
  ).token;
});
describe("security", () => {
  it("encrypts authenticated secrets with entity-bound AAD", async () => {
    const sealed = await seal(env, { token: "secret-value" }, "entity:a");
    expect(sealed).not.toContain("secret-value");
    expect(await unseal(env, sealed, "entity:a")).toEqual({
      token: "secret-value",
    });
    await expect(unseal(env, sealed, "entity:b")).rejects.toThrow();
  });
  it("rejects private IP variants, unapproved hosts, credentials and local bypass in production", () => {
    for (const ip of [
      "127.0.0.1",
      "10.0.0.1",
      "169.254.169.254",
      "::1",
      "::ffff:127.0.0.1",
      "fc00::1",
      "100.64.0.1",
    ])
      expect(publicIp(ip)).toBe(false);
    expect(publicIp("1.1.1.1")).toBe(true);
    for (const url of [
      "https://evil.example",
      "https://example.com.evil.test",
      "http://example.com",
      "https://user:pass@example.com",
      "https://127.1",
      "https://[::ffff:127.0.0.1]",
    ])
      expect(() => permittedUrl(env, url)).toThrow();
    expect(localDevelopment({ ...env, APP_ENV: "production" })).toBe(false);
    expect(() =>
      permittedUrl(
        { ...env, APP_ENV: "production" },
        "http://localhost:8791",
        true,
      ),
    ).toThrow();
  });
  it("requires CSRF and Origin for admin mutation", async () => {
    const r = await worker.fetch("http://localhost:8787/api/admin/tokens", {
      method: "POST",
      body: "{}",
      headers: { "content-type": "application/json" },
    });
    expect(r.status).toBe(403);
  });
  it("does not accept forged Access assertions in production", async () => {
    const { adminIdentity } = await import("../src/lib/auth");
    await expect(
      adminIdentity(
        new Request("https://gateway.example.com", {
          headers: { "cf-access-jwt-assertion": "forged" },
        }),
        { ...env, APP_ENV: "production" },
      ),
    ).rejects.toThrow();
  });
  it("keeps credentials out of API responses and encrypted in D1", async () => {
    const response = JSON.stringify(await admin("/servers"));
    expect(response).not.toContain("fixture-secret");
    const stored = await one<{ secret: string }>(
      env.DB,
      "SELECT secret FROM servers WHERE id=?",
      b,
    );
    expect(stored!.secret).not.toContain("fixture-secret");
  });
});
describe("MCP gateway", () => {
  it("aggregates paged tools with stable collision-free names", async () => {
    const c = await client();
    const list = await c.listTools();
    expect(list.tools.map((t) => t.name).sort()).toEqual([
      "alpha__echo",
      "alpha__second",
      "beta__echo",
      "beta__second",
      "legacy__echo",
    ]);
    expect(list.tools[0].annotations?.readOnlyHint).toBe(true);
    await c.close();
  });
  it("relays results, structured data and legacy SSE", async () => {
    const c = await client();
    const a = await c.callTool({
      name: "alpha__echo",
      arguments: { text: "private-input" },
    });
    expect(a.structuredContent).toMatchObject({
      origin: "a",
      text: "private-input",
    });
    expect(a.content?.some((c) => c.type === "image")).toBe(true);
    const b = await c.callTool({
      name: "beta__echo",
      arguments: { text: "hello" },
    });
    expect(b.structuredContent).toMatchObject({ origin: "b" });
    const old = await c.callTool({
      name: "legacy__echo",
      arguments: { text: "hello" },
    });
    expect(old.content).toEqual([{ type: "text", text: "sse:hello" }]);
    await c.close();
  });
  it("serves legacy Streamable HTTP clients", async () => {
    const c = await client(token, "personal", false);
    expect((await c.listTools()).tools.length).toBe(5);
    await c.close();
  });
  it("relays namespaced resources, templates and prompts", async () => {
    const c = await client();
    const r = await c.listResources();
    expect(r.resources.length).toBe(2);
    const read = await c.readResource({ uri: r.resources[0].uri });
    expect(read.contents[0].uri).toBe(r.resources[0].uri);
    const linked = await c.readResource({
      uri: `mcphub://alpha/read?uri=${encodeURIComponent("fixture://unlisted")}`,
    });
    expect(linked.contents[0]).toMatchObject({ text: "a:fixture://unlisted" });
    const templates = await c.listResourceTemplates();
    expect(templates.resourceTemplates[0].uriTemplate).toContain("{id}");
    const uri = templates.resourceTemplates[0].uriTemplate.replace(
      "{id}",
      "42",
    );
    const dynamic = await c.readResource({ uri });
    expect(dynamic.contents[0]).toMatchObject({
      text: expect.stringContaining("42"),
    });
    const prompts = await c.listPrompts();
    expect(prompts.prompts.map((p) => p.name)).toContain("alpha__greet");
    const prompt = await c.getPrompt({
      name: "alpha__greet",
      arguments: { name: "Alice" },
    });
    expect(prompt.messages[0].content).toMatchObject({ text: "Hello Alice" });
    await c.close();
  });
  it("logs real executions without inputs, outputs or secrets", async () => {
    const logs = await admin<{ items: Record<string, unknown>[] }>(
      "/logs?q=alpha__echo",
    );
    expect(logs.items.length).toBeGreaterThan(0);
    expect(logs.items[0].status).toBe("success");
    expect(logs.items[0].credential_id).toBeTruthy();
    const dump = JSON.stringify(await admin("/logs"));
    expect(dump).not.toContain("private-input");
    expect(dump).not.toContain("fixture-secret");
  });
  it("refuses disabled tools even when called directly", async () => {
    const tools = await admin<{ id: string; public_name: string }[]>("/tools");
    const tool = tools.find((t) => t.public_name === "beta__echo")!;
    await admin(
      `/tools/${tool.id}`,
      { enabled: false, groupIds: [group] },
      "PATCH",
    );
    const c = await client();
    expect(
      (await c.listTools()).tools.some((t) => t.name === "beta__echo"),
    ).toBe(false);
    await expect(
      c.callTool({ name: "beta__echo", arguments: { text: "blocked" } }),
    ).rejects.toThrow();
    await c.close();
    await admin(
      `/tools/${tool.id}`,
      { enabled: true, groupIds: [group] },
      "PATCH",
    );
  });
  it("rejects missing tokens, foreign origins and group permissions", async () => {
    expect(
      (await worker.fetch("http://localhost:8787/mcp/personal")).status,
    ).toBe(401);
    expect(
      (
        await worker.fetch("http://localhost:8787/mcp/personal", {
          headers: {
            origin: "https://evil.example",
            authorization: `Bearer ${token}`,
          },
        })
      ).status,
    ).toBe(403);
    const other = await admin<{ token: string }>("/tokens", {
      name: "Other",
      groupIds: ["default"],
    });
    await expect(client(other.token)).rejects.toThrow();
  });
  it("keeps names stable when display name changes", async () => {
    await admin(
      `/servers/${a}`,
      {
        name: "Renamed",
        namespace: "alpha",
        url: "http://localhost:8791/mcp/a",
      },
      "PUT",
    );
    await admin(`/servers/${a}/refresh`, {});
    const c = await client();
    expect(
      (await c.listTools()).tools.some((t) => t.name === "alpha__echo"),
    ).toBe(true);
    await c.close();
  });
  it("isolates unavailable upstreams", async () => {
    const broken = (
      await admin<{ id: string }>("/servers", {
        name: "Broken",
        namespace: "broken",
        url: "http://localhost:8791/mcp/fail",
      })
    ).id;
    const tools = await admin<{ id: string }[]>("/tools");
    await admin(
      `/groups/${group}`,
      {
        name: "Personal",
        slug: "personal",
        serverIds: [a, b, legacy, broken],
        toolIds: tools.map((t) => t.id),
      },
      "PUT",
    );
    const c = await client();
    expect((await c.listTools()).tools.length).toBe(5);
    expect(
      (await c.callTool({ name: "alpha__echo", arguments: { text: "works" } }))
        .isError,
    ).not.toBe(true);
    await c.close();
  });
  it("uses a safe deterministic fallback name", async () => {
    expect(await publicName("alpha", "a/b")).toBe(
      await publicName("alpha", "a/b"),
    );
    expect(await publicName("alpha", "a/b")).not.toBe(
      await publicName("alpha", "a?b"),
    );
    expect(
      (await publicName("alpha", "a".repeat(200))).length,
    ).toBeLessThanOrEqual(128);
  });
});
describe("OAuth and retention", () => {
  it("completes upstream automatic OAuth registration and callback", async () => {
    const id = (
      await admin<{ id: string }>("/servers", {
        name: "OAuth",
        namespace: "oauth",
        url: "http://localhost:8791/mcp/oauth",
        authType: "oauth",
      })
    ).id;
    const start = await worker.fetch(
      `http://localhost:8787/api/admin/servers/${id}/oauth`,
      {
        method: "POST",
        headers: {
          origin: "http://localhost:8787",
          cookie,
          "x-csrf-token": csrf,
        },
      },
    );
    expect(start.status).toBe(200);
    const body = (await start.json()) as { url: string };
    const authUrl = new URL(body.url);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    const state = authUrl.searchParams.get("state")!;
    const callback = await worker.fetch(
      `http://localhost:8787/oauth/upstream/callback?code=fixture-code&state=${state}&iss=${encodeURIComponent("http://localhost:8791")}`,
      {
        headers: { cookie: start.headers.get("set-cookie")!.split(";")[0] },
        redirect: "manual",
      },
    );
    expect(callback.status).toBe(302);
    await admin(`/servers/${id}/refresh`, {});
    const stored = await one<{ secret: string }>(
      env.DB,
      "SELECT secret FROM servers WHERE id=?",
      id,
    );
    expect(stored!.secret).not.toContain("oauth-access");
  });
  it("issues scoped OAuth tokens with one-time PKCE codes and rotating refresh tokens", async () => {
    const register = await worker.fetch(
      "http://localhost:8787/oauth/register",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Test Client",
          redirect_uris: ["http://localhost:9999/callback"],
        }),
      },
    );
    const clientInfo = (await register.json()) as { client_id: string };
    const verifier = "a".repeat(43);
    const q = new URLSearchParams({
      response_type: "code",
      client_id: clientInfo.client_id,
      redirect_uri: "http://localhost:9999/callback",
      code_challenge: await digest(verifier),
      code_challenge_method: "S256",
      resource: "http://localhost:8787/mcp/personal",
      state: "browser-state",
    });
    const auth = await worker.fetch(
      `http://localhost:8787/oauth/authorize?${q}`,
      { redirect: "manual" },
    );
    expect(auth.status).toBe(302);
    const request = new URL(
      auth.headers.get("location")!,
      "http://localhost:8787",
    ).searchParams.get("request");
    const decision = await admin<{ redirect: string }>(`/consent/${request}`, {
      allow: true,
    });
    const redirect = new URL(decision.redirect);
    expect(redirect.searchParams.get("state")).toBe("browser-state");
    const code = redirect.searchParams.get("code")!;
    const exchange = (params: Record<string, string>) =>
      worker.fetch("http://localhost:8787/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(params).toString(),
      });
    const params = {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      client_id: clientInfo.client_id,
      redirect_uri: "http://localhost:9999/callback",
      resource: "http://localhost:8787/mcp/personal",
    };
    expect(
      (await exchange({ ...params, code_verifier: "b".repeat(43) })).status,
    ).toBe(400);
    const tokens = await exchange(params);
    expect(tokens.status).toBe(200);
    const issued = (await tokens.json()) as {
      access_token: string;
      refresh_token: string;
    };
    expect((await exchange(params)).status).toBe(400);
    const c = await client(issued.access_token);
    expect((await c.listTools()).tools.length).toBeGreaterThan(0);
    await c.close();
    const refreshParams = {
      grant_type: "refresh_token",
      refresh_token: issued.refresh_token,
      client_id: clientInfo.client_id,
    };
    const refreshed = await exchange(refreshParams);
    expect(refreshed.status).toBe(200);
    expect(
      ((await refreshed.json()) as { refresh_token: string }).refresh_token,
    ).not.toBe(issued.refresh_token);
    expect((await exchange(refreshParams)).status).toBe(400);
    await expect(client(issued.access_token)).rejects.toThrow();
  });
  it("removes expired logs and preserves aggregate counters", async () => {
    await run(
      env.DB,
      "UPDATE execution_logs SET occurred_at=? WHERE tool_name=?",
      Date.now() - 31 * 86400000,
      "alpha__echo",
    );
    await cleanup(env);
    expect(
      (
        await rows(
          env.DB,
          "SELECT id FROM execution_logs WHERE tool_name='alpha__echo'",
        )
      ).length,
    ).toBe(0);
    expect(
      (await one<{ executions: number }>(
        env.DB,
        "SELECT executions FROM tool_stats WHERE tool_name='alpha__echo'",
      ))!.executions,
    ).toBeGreaterThan(0);
  });
});

describe("pagination and immediate policy changes", () => {
  it("paginates more than 100 tools, rejects tampered cursors and permits tool/prompt name overlap", async () => {
    const { saveSnapshot } = await import("../src/lib/registry");
    const id = (
      await admin<{ id: string }>("/servers", {
        name: "Paged",
        namespace: "paged",
        url: "http://localhost:8791/mcp/a",
      })
    ).id;
    const server = await one<import("../src/lib/types").ServerRow>(
      env.DB,
      "SELECT * FROM servers WHERE id=?",
      id,
    );
    await saveSnapshot(env, server!, {
      tools: Array.from({ length: 105 }, (_, i) => ({
        name: `tool${String(i).padStart(3, "0")}`,
        inputSchema: { type: "object" },
      })),
      resources: [],
      templates: [],
      prompts: [{ name: "tool000" }],
    });
    const all = await admin<{ id: string; server_id: string }[]>("/tools");
    const gid = (
      await admin<{ id: string }>("/groups", {
        name: "Paged",
        slug: "paged",
        serverIds: [id],
        toolIds: all.filter((t) => t.server_id === id).map((t) => t.id),
      })
    ).id;
    const issued = await admin<{ token: string }>("/tokens", {
      name: "Paged",
      groupIds: [gid],
    });
    const c = await client(issued.token, "paged");
    const first = await c.request({ method: "tools/list" });
    expect(first.tools.length).toBe(100);
    expect(first.nextCursor).toBeTruthy();
    const second = await c.listTools({ cursor: first.nextCursor });
    expect(second.tools.length).toBe(5);
    expect(second.nextCursor).toBeUndefined();
    await expect(
      c.listTools({ cursor: first.nextCursor!.slice(0, -8) + "tampered" }),
    ).rejects.toThrow();
    expect((await c.listPrompts()).prompts[0].name).toBe("paged__tool000");
    await c.close();
  });
  it("rejects invalid tool arguments before forwarding and counts tool errors", async () => {
    const c = await client();
    await expect(
      c.callTool({ name: "alpha__echo", arguments: { text: 42 } }),
    ).rejects.toThrow();
    expect(
      (
        await c.callTool({
          name: "alpha__second",
          arguments: { text: "hello" },
        })
      ).isError,
    ).toBe(true);
    const logs = await admin<{ items: { error_code: string }[] }>(
      "/logs?q=alpha__second",
    );
    expect(logs.items[0].error_code).toBe("tool_error");
    await c.close();
  });
  it("atomically rotates bearer credentials and rejects revoked clients", async () => {
    const issued = await admin<{ id: string; token: string }>("/tokens", {
      name: "Rotate",
      groupIds: [group],
    });
    const replacement = await admin<{ id: string; token: string }>(
      `/tokens/${issued.id}/rotate`,
      {},
    );
    await expect(client(issued.token)).rejects.toThrow();
    const c = await client(replacement.token);
    await c.close();
    await admin(`/tokens/${replacement.id}/revoke`, {});
    await expect(client(replacement.token)).rejects.toThrow();
  });
  it("rejects a disabled group on an already connected client", async () => {
    const g = await admin<{ id: string }>("/groups", {
      name: "Temporary",
      slug: "temporary",
      serverIds: [a],
      toolIds: [],
    });
    const t = await admin<{ token: string }>("/tokens", {
      name: "Temporary",
      groupIds: [g.id],
    });
    const c = await client(t.token, "temporary");
    await admin(
      `/groups/${g.id}`,
      {
        name: "Temporary",
        slug: "temporary",
        enabled: false,
        serverIds: [a],
        toolIds: [],
      },
      "PUT",
    );
    await expect(c.listTools()).rejects.toThrow();
    await c.close();
  });
});

describe("credentials and OAuth renewal", () => {
  it("connects with API Key and custom header credentials", async () => {
    for (const [namespace, authType, credentials] of [
      [
        "apikey",
        "api_key",
        { headerName: "Authorization", apiKey: "Bearer fixture-secret" },
      ],
      [
        "customheaders",
        "headers",
        { headers: { Authorization: "Bearer fixture-secret" } },
      ],
    ] as const) {
      const server = await admin<{ id: string }>("/servers", {
        name: namespace,
        namespace,
        url: "http://localhost:8791/mcp/b",
        authType,
        credentials,
      });
      await admin(`/servers/${server.id}/refresh`, {});
    }
  });
  it("refreshes expired upstream OAuth credentials and serializes concurrent renewal", async () => {
    const server = await one<import("../src/lib/types").ServerRow>(
      env.DB,
      "SELECT * FROM servers WHERE namespace='oauth'",
    );
    const data = await unseal<import("../src/worker/upstream").ServerSecret>(
      env,
      server!.secret!,
      `server:${server!.id}`,
    );
    data.tokensSavedAt = 0;
    data.tokens!.expires_in = 1;
    await run(
      env.DB,
      "UPDATE servers SET secret=? WHERE id=?",
      await seal(env, data, `server:${server!.id}`),
      server!.id,
    );
    await Promise.all([
      env.UPSTREAM.getByName(server!.id).checkConnection(server!.id),
      env.UPSTREAM.getByName(server!.id).checkConnection(server!.id),
    ]);
    const current = await one<{ secret: string }>(
      env.DB,
      "SELECT secret FROM servers WHERE id=?",
      server!.id,
    );
    const refreshed = await unseal<
      import("../src/worker/upstream").ServerSecret
    >(env, current!.secret, `server:${server!.id}`);
    expect(refreshed.tokensSavedAt).toBeGreaterThan(Date.now() - 10000);
    expect(refreshed.tokens?.access_token).toBe("oauth-access");
  });
  it("rejects repeated namespaces and preserves session CSRF across browser tabs", async () => {
    const duplicate = await worker.fetch(
      "http://localhost:8787/api/admin/servers",
      {
        method: "POST",
        headers: {
          origin: "http://localhost:8787",
          cookie,
          "x-csrf-token": csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: "Duplicate",
          namespace: "alpha",
          url: "http://localhost:8791/mcp/a",
        }),
      },
    );
    expect(duplicate.status).toBe(409);
    const session = await worker.fetch(
      "http://localhost:8787/api/admin/session",
      { headers: { cookie } },
    );
    expect(((await session.json()) as { csrf: string }).csrf).toBe(csrf);
  });
});
