import type {
  Tool,
  Resource,
  ResourceTemplateType,
  Prompt,
} from "@modelcontextprotocol/client";
import { digest } from "./crypto";
import { bump, one, rows } from "./db";
import {
  AppError,
  type RuntimeEnv,
  type CatalogRow,
  type GroupRow,
  type Principal,
  type ServerRow,
} from "./types";
export interface CatalogSnapshot {
  tools: Tool[];
  resources: Resource[];
  templates: ResourceTemplateType[];
  prompts: Prompt[];
}
export async function publicName(namespace: string, original: string) {
  const full = `${namespace}__${original}`;
  if (
    /^[a-zA-Z0-9_-]{1,128}$/.test(full) &&
    !original.includes("__") &&
    !original.startsWith("_")
  )
    return full;
  const prefix = full.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 95);
  return `${prefix}__${(await digest(`${namespace}\0${original}`)).slice(0, 24)}`;
}
export async function saveSnapshot(
  env: RuntimeEnv,
  server: ServerRow,
  snapshot: CatalogSnapshot,
) {
  const existing = await rows<CatalogRow>(
    env.DB,
    "SELECT * FROM catalog WHERE server_id=?",
    server.id,
  );
  const statements = [
    env.DB.prepare(
      "UPDATE catalog SET present=0 WHERE server_id=? AND EXISTS (SELECT 1 FROM servers WHERE id=? AND revision=?)",
    ).bind(server.id, server.id, server.revision),
  ];
  for (const [kind, items] of [
    ["tool", snapshot.tools],
    ["resource", snapshot.resources],
    ["template", snapshot.templates],
    ["prompt", snapshot.prompts],
  ] as const) {
    for (const item of items) {
      const original =
        kind === "resource"
          ? (item as Resource).uri
          : kind === "template"
            ? (item as ResourceTemplateType).uriTemplate
            : (item as Tool | Prompt).name;
      const old = existing.find(
        (x) => x.kind === kind && x.original_name === original,
      );
      let name =
        old?.public_name ?? (await publicName(server.namespace, original));
      if (kind === "resource" || kind === "template")
        name =
          old?.public_name ??
          `mcphub://${server.namespace}/${kind}/${await digest(original)}`;
      statements.push(
        env.DB.prepare(
          "INSERT INTO catalog(id,owner_id,server_id,kind,original_name,public_name,definition,present) SELECT ?,?,?,?,?,?,?,1 WHERE EXISTS (SELECT 1 FROM servers WHERE id=? AND revision=?) ON CONFLICT(server_id,kind,original_name) DO UPDATE SET definition=excluded.definition,present=1",
        ).bind(
          old?.id ?? crypto.randomUUID(),
          server.owner_id,
          server.id,
          kind,
          original,
          name,
          JSON.stringify(item),
          server.id,
          server.revision,
        ),
      );
    }
  }
  // Preserve selection for known tools, default to explicit publication only.
  statements.push(
    env.DB.prepare(
      "UPDATE servers SET status='connected',last_error=NULL,checked_at=?,catalog_at=? WHERE id=? AND revision=?",
    ).bind(Date.now(), Date.now(), server.id, server.revision),
  );
  // D1 batch is atomic. A per-server DO serializes refreshes and configuration edits invalidate its revision.
  await env.DB.batch(statements);
  await bump(env);
}
export async function resolveGroup(
  env: RuntimeEnv,
  slug: string,
  principal: Principal,
) {
  const group = await one<GroupRow>(
    env.DB,
    "SELECT * FROM gateway_groups WHERE slug=? AND owner_id=?",
    slug,
    principal.ownerId,
  );
  if (!group || !group.enabled || !principal.groupIds.includes(group.id))
    throw new AppError(
      403,
      "group_denied",
      "グループへのアクセス権限がありません",
    );
  const url = `${env.PUBLIC_URL}/mcp${slug ? `/${slug}` : ""}`;
  if (principal.resource && principal.resource !== url)
    throw new AppError(
      403,
      "resource_denied",
      "このエンドポイントには接続できません",
    );
  return group;
}
export async function visibleCatalog(
  env: RuntimeEnv,
  group: GroupRow,
  kind: CatalogRow["kind"],
  filter: { after?: string; name?: string; limit?: number } = {},
) {
  return rows<CatalogRow>(
    env.DB,
    `SELECT c.* FROM catalog c JOIN servers s ON c.server_id=s.id JOIN group_servers gs ON gs.server_id=s.id WHERE gs.group_id=? AND s.owner_id=? AND s.enabled=1 AND c.enabled=1 AND c.present=1 AND c.kind=? AND (c.kind!='tool' OR EXISTS (SELECT 1 FROM group_tools gt WHERE gt.group_id=gs.group_id AND gt.tool_id=c.id)) AND c.public_name>? ${filter.name ? "AND c.public_name=?" : ""} ORDER BY c.public_name LIMIT ?`,
    group.id,
    group.owner_id,
    kind,
    filter.after ?? "",
    ...(filter.name ? [filter.name] : []),
    filter.limit ?? 100000,
  );
}
export async function authorizedGroup(
  env: RuntimeEnv,
  principal: Principal,
  groupId: string,
) {
  const valid = await one<{ id: string }>(
    env.DB,
    `SELECT t.id FROM access_tokens t JOIN token_groups tg ON tg.token_id=t.id WHERE t.id=? AND t.owner_id=? AND tg.group_id=? AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at>?) AND (t.grant_id IS NULL OR EXISTS (SELECT 1 FROM oauth_grants g WHERE g.id=t.grant_id AND g.revoked_at IS NULL AND g.expires_at>?))`,
    principal.id,
    principal.ownerId,
    groupId,
    Date.now(),
    Date.now(),
  );
  if (!valid)
    throw new AppError(403, "credential_revoked", "接続権限が失効しています");
  const group = await one<GroupRow>(
    env.DB,
    "SELECT * FROM gateway_groups WHERE id=?",
    groupId,
  );
  if (!group)
    throw new AppError(403, "group_denied", "アクセス権限がありません");
  await resolveGroup(env, group.slug, principal);
  return group;
}
export async function authorizedItem(
  env: RuntimeEnv,
  principal: Principal,
  groupId: string,
  name: string,
  kind: CatalogRow["kind"],
) {
  const group = await authorizedGroup(env, principal, groupId);
  const items = await visibleCatalog(env, group, kind, { name, limit: 1 });
  const item = items.find((i) => i.public_name === name);
  if (!item)
    throw new AppError(
      403,
      "item_denied",
      "公開されていない項目は実行できません",
    );
  return { item, group };
}
export function publishedDefinition(row: CatalogRow) {
  const definition = JSON.parse(row.definition) as
    Tool | Resource | ResourceTemplateType | Prompt;
  if (row.kind === "resource") return { ...definition, uri: row.public_name };
  if (row.kind === "template")
    return {
      ...definition,
      uriTemplate: `${row.public_name}/${row.original_name}`,
    };
  return { ...definition, name: row.public_name };
}
export function rewriteResources(
  value: unknown,
  server: ServerRow,
  known: CatalogRow[],
): unknown {
  if (Array.isArray(value))
    return value.map((v) => rewriteResources(v, server, known));
  if (value && typeof value === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === "uri" && typeof item === "string") {
        const resource = known.find(
          (k) => k.kind === "resource" && k.original_name === item,
        );
        result[key] =
          resource?.public_name ??
          `mcphub://${server.namespace}/read?uri=${encodeURIComponent(item)}`;
      } else
        result[key] =
          key === "structuredContent" || key === "_meta"
            ? item
            : rewriteResources(item, server, known);
    }
    return result;
  }
  return value;
}
