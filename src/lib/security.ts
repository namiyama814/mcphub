import ipaddr from "ipaddr.js";
import { AppError, type RuntimeEnv } from "./types";
import { one, run } from "./db";
const localHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
export function localDevelopment(env: RuntimeEnv, requestUrl?: string) {
  const configured = new URL(env.PUBLIC_URL);
  return (
    env.APP_ENV === "development" &&
    localHosts.has(configured.hostname) &&
    configured.protocol === "http:" &&
    (!requestUrl || new URL(requestUrl).origin === configured.origin)
  );
}
export function publicIp(value: string) {
  try {
    const address = ipaddr.process(value.replace(/^\[|\]$/g, ""));
    return address.range() === "unicast";
  } catch {
    return false;
  }
}
export function permittedUrl(
  env: RuntimeEnv,
  value: string | URL,
  allowLocal = false,
): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AppError(400, "invalid_url", "接続先URLを確認してください");
  }
  const local =
    allowLocal &&
    localDevelopment(env) &&
    env.DEV_UPSTREAM === "true" &&
    localHosts.has(url.hostname);
  const hosts = env.OUTBOUND_HOSTS.split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean);
  if (
    url.username ||
    url.password ||
    url.hash ||
    (!local &&
      (url.protocol !== "https:" || !hosts.includes(url.host.toLowerCase())))
  )
    throw new AppError(400, "egress_denied", "接続先が許可されていません");
  const bare = url.hostname.replace(/^\[|\]$/g, "");
  if (
    !local &&
    (url.hostname.endsWith(".") ||
      !url.hostname.includes(".") ||
      url.hostname.endsWith(".local") ||
      url.hostname.endsWith(".internal") ||
      (ipaddr.isValid(bare) && !publicIp(bare)))
  )
    throw new AppError(400, "egress_denied", "公開ホストを指定してください");
  return url;
}
// All DNS answers are checked. Runtime public-network-only fetch additionally closes the
// DNS-check/fetch race; no private/service bindings are used for outbound traffic.
async function checkDns(hostname: string) {
  if (ipaddr.isValid(hostname)) {
    if (!publicIp(hostname))
      throw new AppError(400, "egress_denied", "接続先を拒否しました");
    return;
  }
  const answers = await Promise.all(
    ["A", "AAAA"].map(async (type) => {
      const response = await fetch(
        `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${type}`,
        {
          headers: { accept: "application/dns-json" },
          redirect: "manual",
          signal: AbortSignal.timeout(5000),
        },
      );
      if (!response.ok)
        throw new AppError(502, "dns_failed", "DNSの確認に失敗しました");
      const data = (await response.json()) as {
        Status: number;
        Answer?: { type: number; data: string }[];
      };
      if (data.Status !== 0)
        throw new AppError(502, "dns_failed", "DNSの確認に失敗しました");
      return (data.Answer ?? [])
        .filter((a) => a.type === 1 || a.type === 28)
        .map((a) => a.data);
    }),
  );
  const ips = answers.flat();
  if (!ips.length || ips.some((ip) => !publicIp(ip)))
    throw new AppError(
      400,
      "egress_denied",
      "公開IPへの接続だけが許可されています",
    );
}
export function safeFetch(env: RuntimeEnv, allowLocal = false): typeof fetch {
  return async (input, init) => {
    const source = input instanceof Request ? input : undefined;
    const url = permittedUrl(env, source?.url ?? String(input), allowLocal);
    if (!(
      allowLocal &&
      localDevelopment(env) &&
      env.DEV_UPSTREAM === "true" &&
      localHosts.has(url.hostname)
    ))
      await checkDns(url.hostname);
    const request = new Request(source ?? url, {
      ...init,
      redirect: "manual",
      signal: AbortSignal.any([
        init?.signal ?? source?.signal ?? new AbortController().signal,
        AbortSignal.timeout(65000),
      ]),
    });
    const response = await fetch(request);
    if (
      response.status >= 300 &&
      response.status < 400 &&
      response.status !== 304
    ) {
      await response.body?.cancel();
      throw new AppError(
        502,
        "redirect_denied",
        "接続先のリダイレクトを拒否しました",
      );
    }
    const length = Number(response.headers.get("content-length"));
    if (length > 16 * 1024 * 1024) {
      await response.body?.cancel();
      throw new AppError(
        502,
        "response_too_large",
        "応答サイズが上限を超えました",
      );
    }
    if (!response.body) return response;
    // Bound each SSE frame (not total lifetime), or the complete non-stream response.
    const isSse = response.headers
      .get("content-type")
      ?.includes("text/event-stream");
    let size = 0,
      previous = 0;
    const limited = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          for (const byte of chunk) {
            size++;
            if (isSse && byte === 10 && previous === 10) size = 0;
            previous = byte === 13 ? previous : byte;
            if (size > 16 * 1024 * 1024) throw new Error("response_too_large");
          }
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(limited, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
export async function rateLimit(
  env: RuntimeEnv,
  key: string,
  max = 120,
  windowMs = 60000,
) {
  const bucket = Math.floor(Date.now() / windowMs);
  const result = await one<{ count: number }>(
    env.DB,
    "INSERT INTO rate_limits(key,count,expires_at) VALUES (?,1,?) ON CONFLICT(key) DO UPDATE SET count=count+1 RETURNING count",
    `${key}:${bucket}`,
    Date.now() + windowMs,
  );
  if (!result || result.count > max)
    throw new AppError(429, "rate_limited", "しばらく待って再試行してください");
}
export async function cleanup(env: RuntimeEnv) {
  const setting = await one<{ retention_days: number }>(
    env.DB,
    "SELECT retention_days FROM settings WHERE owner_id=?",
    "admin",
  );
  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM execution_logs WHERE id IN (SELECT id FROM execution_logs WHERE occurred_at<? LIMIT 5000)",
    ).bind(Date.now() - (setting?.retention_days ?? 30) * 86400000),
    env.DB.prepare("DELETE FROM rate_limits WHERE expires_at<?").bind(
      Date.now(),
    ),
    env.DB.prepare("DELETE FROM oauth_codes WHERE expires_at<?").bind(
      Date.now(),
    ),
    env.DB.prepare("DELETE FROM oauth_pending WHERE expires_at<?").bind(
      Date.now(),
    ),
    env.DB.prepare("DELETE FROM consent_requests WHERE expires_at<?").bind(
      Date.now(),
    ),
    env.DB.prepare(
      "UPDATE execution_logs SET status='error',error_code='execution_interrupted',error_message='execution_interrupted' WHERE status='running' AND occurred_at<?",
    ).bind(Date.now() - 300000),
  ]);
}
export function requireSameOrigin(request: Request, env: RuntimeEnv) {
  if (request.headers.get("origin") !== new URL(env.PUBLIC_URL).origin)
    throw new AppError(403, "invalid_origin", "ページを再読み込みしてください");
}
export async function boundedJson(
  request: Request,
  max = 1024 * 1024,
): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader)
    throw new AppError(400, "invalid_json", "入力を確認してください");
  let size = 0;
  const chunks: Uint8Array[] = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      throw new AppError(413, "body_too_large", "入力サイズが上限を超えました");
    }
    chunks.push(value);
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.length;
  }
  try {
    return JSON.parse(new TextDecoder().decode(data));
  } catch {
    throw new AppError(400, "invalid_json", "JSONを確認してください");
  }
}
export async function markRevision(env: RuntimeEnv) {
  await run(env.DB, "UPDATE catalog_revision SET revision=revision+1");
}
