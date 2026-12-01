import fs from "node:fs/promises";
import { spawn } from "node:child_process";
const base = "http://localhost:8787";
const session = await fetch(`${base}/api/admin/session`);
const { csrf } = await session.json();
const cookie = session.headers.get("set-cookie").split(";")[0];
async function api(path, body) {
  const r = await fetch(`${base}/api/admin${path}`, {
    method: body ? "POST" : "GET",
    headers: {
      "content-type": "application/json",
      origin: base,
      cookie,
      "x-csrf-token": csrf,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(`Admin request failed (${r.status})`);
  return r.json();
}
const suffix = Date.now().toString(36),
  namespace = `inspect${suffix}`,
  slug = `inspect-${suffix}`;
const server = await api("/servers", {
  name: "Inspector verification",
  namespace,
  url: "http://localhost:8791/mcp/a",
});
await api(`/servers/${server.id}/refresh`, {});
const tools = await api("/tools");
const group = await api("/groups", {
  name: "Inspector verification",
  slug,
  serverIds: [server.id],
  toolIds: tools.filter((t) => t.server_id === server.id).map((t) => t.id),
});
const issued = await api("/tokens", {
  name: "Inspector verification",
  groupIds: [group.id],
  expiresAt: Date.now() + 600000,
});
const configPath = ".wrangler/inspector-verification.json";
await fs.writeFile(
  configPath,
  JSON.stringify({
    mcpServers: {
      verify: {
        type: "http",
        url: `${base}/mcp/${slug}`,
        headers: { Authorization: `Bearer ${issued.token}` },
      },
    },
  }),
  { mode: 0o600 },
);
async function inspector(args) {
  const child = spawn(
    "npx",
    [
      "--yes",
      "@modelcontextprotocol/inspector@2.17.0",
      "--cli",
      "--config",
      configPath,
      "--server",
      "verify",
      ...args,
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        MCP_CLIENT_CONFIG_PATH: ".wrangler/inspector-client.json",
        MCP_CATALOG_PATH: ".wrangler/inspector-catalog.json",
      },
    },
  );
  const code = await new Promise((resolve) => child.on("exit", resolve));
  if (code !== 0) throw new Error(`Inspector failed (${code})`);
}
try {
  await inspector(["--method", "tools/list"]);
  await inspector([
    "--method",
    "tools/call",
    "--tool-name",
    `${namespace}__echo`,
    "--tool-arg",
    "text=inspector-verification",
  ]);
} finally {
  await api(`/tokens/${issued.id}/revoke`, {});
  await fs.writeFile(configPath, JSON.stringify({ mcpServers: {} }), {
    mode: 0o600,
  });
}
