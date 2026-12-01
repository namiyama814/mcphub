import { spawn } from "node:child_process";
export default async function setup() {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "fixtures/servers.ts"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors += String(chunk);
  });
  let ready = false;
  child.stdout.on("data", (chunk) => {
    if (String(chunk).includes("MCP fixtures listening")) ready = true;
  });
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) break;
    try {
      const r = await fetch("http://localhost:8791/health");
      if (r.ok && ready) break;
    } catch {
      /* wait for fixture */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!ready) {
    child.kill();
    throw new Error(`Fixture failed to start: ${errors}`);
  }
  return () => {
    child.kill("SIGTERM");
  };
}
