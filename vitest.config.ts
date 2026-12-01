import { defineConfig } from "vitest/config";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      main: "./src/worker/index.ts",
      miniflare: {
        compatibilityDate: "2026-12-01",
        compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
        d1Databases: ["DB"],
        durableObjects: {
          UPSTREAM: { className: "UpstreamConnection", useSQLite: true },
        },
        bindings: {
          APP_ENV: "development",
          PUBLIC_URL: "http://localhost:8787",
          DEV_ADMIN: "true",
          DEV_UPSTREAM: "true",
          ADMIN_EMAIL: "admin@example.com",
          ACCESS_TEAM_DOMAIN: "https://test.cloudflareaccess.com",
          ACCESS_AUD: "test-aud",
          OUTBOUND_HOSTS: "example.com,auth.example.com",
          ENCRYPTION_KEY_ID: "test",
          ENCRYPTION_KEYS: JSON.stringify({
            test: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
          }),
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    })),
  ],
  test: {
    include: ["tests/**/*.test.ts"],
    setupFiles: ["./tests/setup.ts"],
    globalSetup: ["./tests/global.ts"],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
