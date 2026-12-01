import { Validator, type Schema } from "@cfworker/json-schema";
import {
  Server,
  createMcpHandler,
  ProtocolError,
  UriTemplate,
  type CallToolResult,
  type GetPromptResult,
  type ReadResourceResult,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { authenticate } from "../lib/auth";
import { seal, unseal, base64url, decode64 } from "../lib/crypto";
import { one, rows, run } from "../lib/db";
import {
  authorizedItem,
  publishedDefinition,
  resolveGroup,
  rewriteResources,
  visibleCatalog,
} from "../lib/registry";
import { rateLimit } from "../lib/security";
import {
  AppError,
  type CatalogRow,
  type GroupRow,
  type Principal,
  type RuntimeEnv,
  type ServerRow,
} from "../lib/types";
export interface Invocation {
  env: RuntimeEnv;
  principal: Principal;
  group: GroupRow;
  name: string;
  arguments?: Record<string, unknown>;
  requestId: string;
  context?: ServerContext;
}
export type InvocationMiddleware = (
  call: Invocation,
  next: () => Promise<CallToolResult>,
) => Promise<CallToolResult>;
const policy: InvocationMiddleware = async (call, next) => {
  await authorizedItem(
    call.env,
    call.principal,
    call.group.id,
    call.name,
    "tool",
  );
  return next();
};
const audit: InvocationMiddleware = async (call, next) => {
  const started = Date.now(),
    id = crypto.randomUUID();
  let status = "success",
    errorCode: string | null = null;
  const entry = await one<{ server_id: string; server_name: string }>(
    call.env.DB,
    "SELECT c.server_id,s.name AS server_name FROM catalog c JOIN servers s ON s.id=c.server_id WHERE c.public_name=? AND c.kind='tool'",
    call.name,
  );
  // Await start log: an execution is never dispatched if its audit entry cannot be written.
  await run(
    call.env.DB,
    "INSERT INTO execution_logs(id,owner_id,occurred_at,request_id,credential_id,group_id,group_name,server_id,server_name,tool_name,status,duration_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    id,
    call.principal.ownerId,
    started,
    call.requestId,
    call.principal.id,
    call.group.id,
    call.group.name,
    entry?.server_id ?? "",
    entry?.server_name ?? "",
    call.name,
    "running",
    0,
  );
  try {
    const result = await next();
    if (result.isError) {
      status = "error";
      errorCode = "tool_error";
    }
    return result;
  } catch (error) {
    status =
      error instanceof AppError && error.status === 403 ? "denied" : "error";
    errorCode = error instanceof AppError ? error.code : "execution_failed";
    throw error;
  } finally {
    await run(
      call.env.DB,
      "INSERT INTO tool_stats(tool_name,executions,errors,last_executed_at) VALUES (?,1,?,?) ON CONFLICT(tool_name) DO UPDATE SET executions=executions+1,errors=errors+excluded.errors,last_executed_at=excluded.last_executed_at",
      call.name,
      status === "success" ? 0 : 1,
      started,
    );
    await run(
      call.env.DB,
      "UPDATE execution_logs SET status=?,duration_ms=?,error_code=?,error_message=? WHERE id=?",
      status,
      Date.now() - started,
      errorCode,
      errorCode,
      id,
    );
  }
};
export const invocationMiddleware: InvocationMiddleware[] = [audit, policy];
async function execute(call: Invocation): Promise<CallToolResult> {
  const { item } = await authorizedItem(
    call.env,
    call.principal,
    call.group.id,
    call.name,
    "tool",
  );
  const definition = JSON.parse(item.definition) as { inputSchema: Schema };
  try {
    if (
      !new Validator(definition.inputSchema, "2020-12").validate(
        call.arguments ?? {},
      ).valid
    )
      throw new AppError(
        400,
        "invalid_arguments",
        "ツールの入力スキーマを確認してください",
      );
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      502,
      "invalid_schema",
      "接続先の入力スキーマを検証できません",
    );
  }
  const stub = call.env.UPSTREAM.getByName(item.server_id);
  let cancellation: Promise<void> | undefined;
  const abort = () => {
    cancellation = stub.cancel(call.requestId);
  };
  call.context?.mcpReq.signal.addEventListener("abort", abort, { once: true });
  if (call.context?.mcpReq.signal.aborted)
    throw new AppError(408, "cancelled", "実行がキャンセルされました");
  let result: Awaited<ReturnType<typeof stub.invoke>>;
  try {
    result = await stub.invoke({
      serverId: item.server_id,
      principal: call.principal,
      groupId: call.group.id,
      publicName: call.name,
      kind: "tool",
      params: { arguments: call.arguments },
      invocationId: call.requestId,
    });
  } finally {
    call.context?.mcpReq.signal.removeEventListener("abort", abort);
    await cancellation;
  }

  const server = await one<ServerRow>(
    call.env.DB,
    "SELECT * FROM servers WHERE id=?",
    item.server_id,
  );
  if (!server)
    throw new AppError(502, "server_deleted", "サーバーが削除されました");
  const known = await rows<CatalogRow>(
    call.env.DB,
    "SELECT * FROM catalog WHERE server_id=?",
    server.id,
  );
  return rewriteResources(result, server, known) as CallToolResult;
}
export async function invokeTool(call: Invocation) {
  let index = -1;
  const dispatch = async (i: number): Promise<CallToolResult> => {
    if (i <= index) throw new Error("middleware invoked twice");
    index = i;
    const middleware = invocationMiddleware[i];
    return middleware ? middleware(call, () => dispatch(i + 1)) : execute(call);
  };
  return dispatch(0);
}
function protocol(error: unknown): never {
  if (error instanceof ProtocolError) throw error;
  if (error instanceof AppError)
    throw new ProtocolError(
      error.status === 400 ? -32602 : -32603,
      error.message,
      { code: error.code },
    );
  throw new ProtocolError(-32603, "実行に失敗しました", {
    code: "internal_error",
  });
}
async function page(
  env: RuntimeEnv,
  principal: Principal,
  group: GroupRow,
  kind: CatalogRow["kind"],
  cursor?: string,
) {
  const revision =
    (
      await one<{ revision: number }>(
        env.DB,
        "SELECT revision FROM catalog_revision WHERE id=1",
      )
    )?.revision ?? 0;
  let after = "";
  if (cursor) {
    try {
      if (cursor.length > 2048) throw new Error("long");
      const decoded = new TextDecoder().decode(decode64(cursor));
      const saved = await unseal<{
        revision: number;
        groupId: string;
        principalId: string;
        kind: string;
        after: string;
      }>(env, decoded, "cursor");
      if (
        saved.revision !== revision ||
        saved.groupId !== group.id ||
        saved.principalId !== principal.id ||
        saved.kind !== kind
      )
        throw new Error("stale");
      after = saved.after;
    } catch {
      throw new AppError(
        400,
        "invalid_cursor",
        "一覧を最初から取得してください",
      );
    }
  }
  const visible = await visibleCatalog(env, group, kind, { after, limit: 101 });
  const slice = visible.slice(0, 100);
  const nextCursor =
    visible.length > 100
      ? base64url(
          new TextEncoder().encode(
            await seal(
              env,
              {
                revision,
                groupId: group.id,
                principalId: principal.id,
                kind,
                after: slice.at(-1)!.public_name,
              },
              "cursor",
            ),
          ),
        )
      : undefined;
  return { items: slice.map(publishedDefinition), nextCursor };
}
async function refreshStale(env: RuntimeEnv, group: GroupRow) {
  const stale = await rows<{ id: string }>(
    env.DB,
    "SELECT s.id FROM servers s JOIN group_servers gs ON gs.server_id=s.id WHERE gs.group_id=? AND s.enabled=1 AND (s.catalog_at IS NULL OR s.catalog_at<?) LIMIT 20",
    group.id,
    Date.now() - 300000,
  );
  // Bounded parallelism respects Workers' simultaneous outbound connection limit.
  for (let i = 0; i < stale.length; i += 2)
    await Promise.allSettled(
      stale
        .slice(i, i + 2)
        .map((s) => env.UPSTREAM.getByName(s.id).refresh(s.id)),
    );
}
export async function gateway(
  request: Request,
  env: RuntimeEnv,
  slug: string,
  requestId: string,
  executionContext: Pick<ExecutionContext, "waitUntil">,
) {
  const origin = request.headers.get("origin");
  if (origin && origin !== new URL(env.PUBLIC_URL).origin)
    throw new AppError(403, "invalid_origin", "Originが許可されていません");
  const principal = await authenticate(request, env),
    group = await resolveGroup(env, slug, principal);
  await rateLimit(env, `mcp:${principal.id}`, 120);
  // Every request gets current policy. No cross-request mutable principal/server instance.
  const handler = createMcpHandler(
    () => {
      const server = new Server(
        { name: "MCP Hub", version: "1.0.0" },
        { capabilities: { tools: {}, resources: {}, prompts: {} } },
      );
      server.setRequestHandler("tools/list", async (req) => {
        try {
          executionContext.waitUntil(refreshStale(env, group));
          const p = await page(
            env,
            principal,
            group,
            "tool",
            req.params?.cursor,
          );
          return {
            tools: p.items as import("@modelcontextprotocol/server").Tool[],
            nextCursor: p.nextCursor,
          };
        } catch (e) {
          return protocol(e);
        }
      });
      server.setRequestHandler("resources/list", async (req) => {
        try {
          executionContext.waitUntil(refreshStale(env, group));
          const p = await page(
            env,
            principal,
            group,
            "resource",
            req.params?.cursor,
          );
          return {
            resources:
              p.items as import("@modelcontextprotocol/server").Resource[],
            nextCursor: p.nextCursor,
          };
        } catch (e) {
          return protocol(e);
        }
      });
      server.setRequestHandler("resources/templates/list", async (req) => {
        try {
          executionContext.waitUntil(refreshStale(env, group));
          const p = await page(
            env,
            principal,
            group,
            "template",
            req.params?.cursor,
          );
          return {
            resourceTemplates:
              p.items as import("@modelcontextprotocol/server").ResourceTemplateType[],
            nextCursor: p.nextCursor,
          };
        } catch (e) {
          return protocol(e);
        }
      });
      server.setRequestHandler("prompts/list", async (req) => {
        try {
          executionContext.waitUntil(refreshStale(env, group));
          const p = await page(
            env,
            principal,
            group,
            "prompt",
            req.params?.cursor,
          );
          return {
            prompts: p.items as import("@modelcontextprotocol/server").Prompt[],
            nextCursor: p.nextCursor,
          };
        } catch (e) {
          return protocol(e);
        }
      });
      server.setRequestHandler("tools/call", async (req, ctx) => {
        try {
          return await invokeTool({
            env,
            principal,
            group,
            name: req.params.name,
            arguments: req.params.arguments,
            requestId,
            context: ctx,
          });
        } catch (e) {
          return protocol(e);
        }
      });
      server.setRequestHandler("prompts/get", async (req) => {
        try {
          const { item } = await authorizedItem(
            env,
            principal,
            group.id,
            req.params.name,
            "prompt",
          );
          const result = await env.UPSTREAM.getByName(item.server_id).invoke({
            serverId: item.server_id,
            principal,
            groupId: group.id,
            publicName: item.public_name,
            kind: "prompt",
            params: { arguments: req.params.arguments },
          });
          const s = await one<ServerRow>(
            env.DB,
            "SELECT * FROM servers WHERE id=?",
            item.server_id,
          );
          return rewriteResources(
            result,
            s!,
            await rows<CatalogRow>(
              env.DB,
              "SELECT * FROM catalog WHERE server_id=?",
              item.server_id,
            ),
          ) as GetPromptResult;
        } catch (e) {
          return protocol(e);
        }
      });
      server.setRequestHandler("resources/read", async (req) => {
        try {
          const uri = req.params.uri,
            resources = await visibleCatalog(env, group, "resource"),
            templates = await visibleCatalog(env, group, "template");
          let item = resources.find((r) => r.public_name === uri),
            resolvedUri: string | undefined;
          if (!item)
            for (const template of templates) {
              if (uri.startsWith(`${template.public_name}/`)) {
                const original = uri.slice(template.public_name.length + 1);
                if (new UriTemplate(template.original_name).match(original)) {
                  item = template;
                  resolvedUri = original;
                  break;
                }
              }
            }
          if (!item) {
            const parsed = new URL(uri);
            if (parsed.protocol === "mcphub:" && parsed.pathname === "/read") {
              const server = await one<ServerRow>(
                env.DB,
                "SELECT s.* FROM servers s JOIN group_servers gs ON gs.server_id=s.id WHERE s.namespace=? AND gs.group_id=? AND s.enabled=1",
                parsed.hostname,
                group.id,
              );
              if (server) {
                const target = parsed.searchParams.get("uri");
                if (target && target.length <= 16384) {
                  const result = await env.UPSTREAM.getByName(
                    server.id,
                  ).readLinkedResource({
                    serverId: server.id,
                    principal,
                    groupId: group.id,
                    uri: target,
                  });
                  return rewriteResources(
                    result,
                    server,
                    resources,
                  ) as ReadResourceResult;
                }
              }
            }
          }
          if (!item)
            throw new AppError(
              403,
              "resource_denied",
              "公開されていないリソースです",
            );
          const result = await env.UPSTREAM.getByName(item.server_id).invoke({
            serverId: item.server_id,
            principal,
            groupId: group.id,
            publicName: item.public_name,
            kind: item.kind === "template" ? "template" : "resource",
            params: { resolvedUri },
          });
          const server = await one<ServerRow>(
            env.DB,
            "SELECT * FROM servers WHERE id=?",
            item.server_id,
          );
          return rewriteResources(
            result,
            server!,
            resources,
          ) as ReadResourceResult;
        } catch (e) {
          return protocol(e);
        }
      });
      return server;
    },
    {
      legacy: "stateless",
      maxRequestBodySize: 1024 * 1024,
      maxSubscriptions: 0,
      onerror: () => {},
    },
  );
  return handler.fetch(request);
}
