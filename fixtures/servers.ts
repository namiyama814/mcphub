import { createServer } from "node:http";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { Server, createMcpHandler } from "@modelcontextprotocol/server";
import { Server as LegacyServer } from "mcp-v1/server/index.js";
import { SSEServerTransport } from "mcp-v1/server/sse.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "mcp-v1/types.js";
const app = new Hono();
const origin = "http://localhost:8791";
let calls = 0;
const echo = {
  name: "echo",
  description: "入力を返すテストツール",
  inputSchema: {
    type: "object" as const,
    properties: { text: { type: "string" } },
    required: ["text"],
  },
  annotations: { readOnlyHint: true },
};
function handler(label: string) {
  return createMcpHandler(() => {
    const server = new Server(
      { name: `fixture-${label}`, version: "1.0.0" },
      { capabilities: { tools: {}, resources: {}, prompts: {} } },
    );
    server.setRequestHandler("tools/list", async (req) => ({
      tools: req.params?.cursor ? [{ ...echo, name: "second" }] : [echo],
      nextCursor: req.params?.cursor ? undefined : "page-2",
    }));
    server.setRequestHandler("tools/call", async (req) => {
      calls++;
      if (req.params.name === "second")
        return {
          isError: true,
          content: [{ type: "text", text: "fixture-secret do not log this" }],
        };
      return {
        content: [
          { type: "text", text: `${label}:${req.params.arguments?.text}` },
          { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
        ],
        structuredContent: { origin: label, text: req.params.arguments?.text },
      };
    });
    server.setRequestHandler("resources/list", async () => ({
      resources: [
        { uri: "fixture://status", name: "status", mimeType: "text/plain" },
      ],
    }));
    server.setRequestHandler("resources/templates/list", async () => ({
      resourceTemplates: [
        { uriTemplate: "fixture://items/{id}", name: "items" },
      ],
    }));
    server.setRequestHandler("resources/read", async (req) => ({
      contents: [{ uri: req.params.uri, text: `${label}:${req.params.uri}` }],
    }));
    server.setRequestHandler("prompts/list", async () => ({
      prompts: [
        {
          name: "greet",
          description: "Greeting",
          arguments: [{ name: "name", required: true }],
        },
      ],
    }));
    server.setRequestHandler("prompts/get", async (req) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Hello ${req.params.arguments?.name}`,
          },
        },
      ],
    }));
    return server;
  });
}
const handlers = { a: handler("a"), b: handler("b"), oauth: handler("oauth") };
app.get("/health", (c) => c.json({ ok: true, calls }));
app.all("/mcp/fail", (c) => c.text("unavailable", 503));
app.all("/mcp/:name", async (c) => {
  const name = c.req.param("name");
  if (name === "b" && c.req.header("authorization") !== "Bearer fixture-secret")
    return c.text("Unauthorized", 401);
  if (
    name === "oauth" &&
    c.req.header("authorization") !== "Bearer oauth-access"
  )
    return new Response("Unauthorized", {
      status: 401,
      headers: {
        "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp/oauth"`,
      },
    });
  const h = handlers[name as keyof typeof handlers];
  return h ? h.fetch(c.req.raw) : c.notFound();
});
app.get("/.well-known/oauth-protected-resource/mcp/oauth", (c) =>
  c.json({
    resource: `${origin}/mcp/oauth`,
    authorization_servers: [origin],
    scopes_supported: ["tools"],
  }),
);
app.get("/.well-known/oauth-authorization-server", (c) =>
  c.json({
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    registration_endpoint: `${origin}/register`,
    response_types_supported: ["code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
  }),
);
app.post("/register", async (c) =>
  c.json({ ...(await c.req.json()), client_id: "fixture-client" }, 201),
);
app.get("/authorize", (c) => {
  const redirect = new URL(c.req.query("redirect_uri")!);
  redirect.searchParams.set("code", "fixture-code");
  redirect.searchParams.set("state", c.req.query("state")!);
  redirect.searchParams.set("iss", origin);
  return c.redirect(redirect.href);
});
app.post("/token", async (c) => {
  const body = await c.req.parseBody();
  if (body.code !== "fixture-code" && body.refresh_token !== "fixture-refresh")
    return c.json({ error: "invalid_grant" }, 400);
  return c.json({
    access_token: "oauth-access",
    token_type: "Bearer",
    expires_in: 3600,
    refresh_token: "fixture-refresh",
    scope: "tools",
  });
});
const sessions = new Map<string, SSEServerTransport>();
const listener = getRequestListener(app.fetch);
const nodeServer = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", origin);
  if (url.pathname === "/sse" && req.method === "GET") {
    const transport = new SSEServerTransport("/messages", res),
      server = new LegacyServer(
        { name: "legacy-fixture", version: "1.0.0" },
        { capabilities: { tools: {} } },
      );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [echo],
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => ({
      content: [
        { type: "text", text: `sse:${request.params.arguments?.text}` },
      ],
    }));
    sessions.set(transport.sessionId, transport);
    res.on("close", () => sessions.delete(transport.sessionId));
    await server.connect(transport);
    return;
  }
  if (url.pathname === "/messages") {
    const transport = sessions.get(url.searchParams.get("sessionId") ?? "");
    if (!transport) {
      res.writeHead(404).end();
      return;
    }
    await transport.handlePostMessage(req, res);
    return;
  }
  if (url.pathname === "/sse") {
    res.writeHead(405).end();
    return;
  }
  await listener(req, res);
});
nodeServer.listen(8791, "127.0.0.1", () =>
  console.log("MCP fixtures listening on 8791"),
);
process.on("SIGTERM", () => {
  nodeServer.closeAllConnections();
  nodeServer.close();
  process.exit(0);
});
