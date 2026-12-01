export {};
declare global {
  namespace Cloudflare {
    interface Env {
      ENCRYPTION_KEYS: string;
      DEV_ADMIN?: string;
      DEV_UPSTREAM?: string;
      TEST_MIGRATIONS: import("@cloudflare/vitest-plugin").D1Migration[];
    }
  }
}
