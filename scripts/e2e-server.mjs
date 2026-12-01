import fs from "node:fs/promises";
import { parse } from "jsonc-parser";
import path from "node:path";
import { spawn } from "node:child_process";
const root = process.cwd();
await fs.mkdir(".wrangler", { recursive: true });
const config = parse(await fs.readFile("wrangler.jsonc", "utf8"));
config.name = "mcphub-local-test";
config.main = path.join(root, "src/worker/index.ts");
config.assets.directory = path.join(root, "dist");
config.d1_databases[0].migrations_dir = path.join(root, "migrations");
config.vars = {
  ...config.vars,
  APP_ENV: "development",
  PUBLIC_URL: "http://localhost:8787",
  DEV_ADMIN: "true",
  DEV_UPSTREAM: "true",
  ENCRYPTION_KEY_ID: "test",
  ENCRYPTION_KEYS: JSON.stringify({
    test: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
  }),
  OUTBOUND_HOSTS: "",
};
await fs.writeFile(".wrangler/e2e.json", JSON.stringify(config));
const fixture = spawn(
  process.execPath,
  ["--import", "tsx", "fixtures/servers.ts"],
  { stdio: "inherit" },
);
const migrate = spawn(
  "npx",
  [
    "wrangler",
    "d1",
    "migrations",
    "apply",
    "DB",
    "--local",
    "--config",
    ".wrangler/e2e.json",
    "--persist-to",
    ".wrangler/e2e-state-v1",
  ],
  { stdio: "inherit" },
);
const exit = await new Promise((resolve) => migrate.on("exit", resolve));
if (exit !== 0) {
  fixture.kill();
  process.exit(1);
}
const dev = spawn(
  "npx",
  [
    "wrangler",
    "dev",
    "--config",
    ".wrangler/e2e.json",
    "--persist-to",
    ".wrangler/e2e-state-v1",
    "--port",
    "8787",
  ],
  { stdio: "inherit" },
);
function stop() {
  fixture.kill("SIGTERM");
  dev.kill("SIGTERM");
}
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
dev.on("exit", () => {
  fixture.kill("SIGTERM");
});
