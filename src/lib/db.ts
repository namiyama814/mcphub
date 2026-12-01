import type { RuntimeEnv } from "./types";
export async function rows<T>(
  db: D1Database,
  sql: string,
  ...args: D1Value[]
): Promise<T[]> {
  const result = await db
    .prepare(sql)
    .bind(...args)
    .all<T>();
  return result.results;
}
export async function one<T>(
  db: D1Database,
  sql: string,
  ...args: D1Value[]
): Promise<T | null> {
  return db
    .prepare(sql)
    .bind(...args)
    .first<T>();
}
export async function run(db: D1Database, sql: string, ...args: D1Value[]) {
  return db
    .prepare(sql)
    .bind(...args)
    .run();
}
export async function bump(env: RuntimeEnv) {
  await run(
    env.DB,
    "UPDATE catalog_revision SET revision=revision+1 WHERE id=1",
  );
}
export type D1Value = string | number | null | ArrayBuffer;
