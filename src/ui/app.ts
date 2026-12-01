import {
  createIcons,
  Network,
  LayoutDashboard,
  Server,
  Wrench,
  Layers,
  KeyRound,
  ListFilter,
  Settings,
  LogOut,
  Menu,
  SunMoon,
  X,
  Copy,
  Plus,
  RefreshCw,
  Search,
  ChevronLeft,
  ChevronRight,
  Check,
  CircleAlert,
  ExternalLink,
  Plug,
  Pencil,
  Trash2,
  ShieldCheck,
} from "lucide";
import { ja, type Section } from "./messages";
const icons = {
  Network,
  LayoutDashboard,
  Server,
  Wrench,
  Layers,
  KeyRound,
  ListFilter,
  Settings,
  LogOut,
  Menu,
  SunMoon,
  X,
  Copy,
  Plus,
  RefreshCw,
  Search,
  ChevronLeft,
  ChevronRight,
  Check,
  CircleAlert,
  ExternalLink,
  Plug,
  Pencil,
  Trash2,
  ShieldCheck,
};
const $ = <T = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (v: unknown) =>
  String(v ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
const icon = (name: string) => `<i data-lucide="${name}"></i>`;
const button = (
  label: string,
  action: string,
  id = "",
  symbol = "",
  primary = false,
) =>
  `<button class="button ${primary ? "primary" : ""}" data-action="${action}" data-id="${esc(id)}">${symbol ? icon(symbol) : ""}${esc(label)}</button>`;
const badge = (status: string) =>
  `<span class="badge ${esc(status)}"><span class="dot"></span>${esc(status in ja ? ja[status as keyof typeof ja] : status)}</span>`;
const date = (value: unknown) =>
  value
    ? new Intl.DateTimeFormat("ja-JP", {
        dateStyle: "short",
        timeStyle: "short",
      }).format(new Date(Number(value)))
    : "—";
const section = document.body.dataset.section as Section;
let csrf = "",
  publicUrl = "",
  activeId = "",
  page = 1;
interface ServerData {
  id: string;
  name: string;
  namespace: string;
  description: string;
  url: string;
  transport: string;
  auth_type: string;
  enabled: number;
  status: string;
  last_error: string | null;
  checked_at: number | null;
  credentials_set: boolean;
}
interface ToolData {
  id: string;
  server_id: string;
  server_name: string;
  public_name: string;
  definition: Record<string, unknown>;
  enabled: number;
  present: number;
  groupIds: string[];
  executions: number;
  errors: number;
  last_executed_at: number | null;
}
interface GroupData {
  id: string;
  name: string;
  slug: string;
  description: string;
  enabled: number;
  serverIds: string[];
  toolIds: string[];
  url: string;
}
interface TokenData {
  id: string;
  name: string;
  prefix: string;
  kind: string;
  groupIds: string[];
  expires_at: number | null;
  revoked_at: number | null;
  created_at: number;
  last_used_at: number | null;
}
interface LogData {
  id: string;
  occurred_at: number;
  request_id: string;
  credential_id: string;
  group_name: string;
  server_name: string;
  tool_name: string;
  status: string;
  duration_ms: number;
  error_code: string | null;
}
let servers: ServerData[] = [],
  tools: ToolData[] = [],
  groups: GroupData[] = [],
  tokens: TokenData[] = [];
async function api<T>(
  path: string,
  body?: unknown,
  method?: string,
): Promise<T> {
  const response = await fetch(`/api/admin${path}`, {
    method: method ?? (body ? "POST" : "GET"),
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(csrf ? { "X-CSRF-Token": csrf } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new Error("ログイン状態を確認し、ページを再読み込みしてください");
  }
  if (!response.ok)
    throw new Error(
      (data as { message?: string }).message ?? "処理に失敗しました",
    );
  return data as T;
}
function notice(message: string, error = false) {
  $("notice").textContent = message;
  $("notice").className = error ? "error" : "";
}
function paint() {
  createIcons({ icons });
  $("content").setAttribute("aria-busy", "false");
}
function empty(action = "", name = "server") {
  return `<div class="empty">${icon(name)}${action}</div>`;
}
function table(headers: string[], body: string) {
  return `<div class="table-wrap"><table><thead><tr>${headers.map((h) => `<th scope="col">${h}</th>`).join("")}</tr></thead><tbody>${body || `<tr><td colspan="${headers.length}">${empty()}</td></tr>`}</tbody></table></div>`;
}
function editor(title: string, html: string) {
  $("editor").hidden = false;
  $("editor").className = "editor";
  $("editor").innerHTML =
    `<div class="editor-heading"><h2>${esc(title)}</h2><button class="icon-button" data-action="close-editor" aria-label="編集を閉じる">${icon("x")}</button></div>${html}`;
  paint();
  $("editor").scrollIntoView({ behavior: "smooth", block: "start" });
  $("editor").querySelector<HTMLInputElement>("input")?.focus();
}
function input(
  label: string,
  name: string,
  value = "",
  type = "text",
  extra = "",
) {
  return `<label>${esc(label)}<input name="${name}" type="${type}" value="${esc(value)}" ${extra}/></label>`;
}
function textarea(label: string, name: string, value = "") {
  return `<label class="full">${esc(label)}<textarea name="${name}">${esc(value)}</textarea></label>`;
}
function select(
  label: string,
  name: string,
  items: [string, string][],
  value: string,
) {
  return `<label>${esc(label)}<select name="${name}">${items.map(([v, t]) => `<option value="${esc(v)}" ${v === value ? "selected" : ""}>${esc(t)}</option>`).join("")}</select></label>`;
}
function enabled(value = true) {
  return `<label class="check full"><input name="enabled" type="checkbox" ${value ? "checked" : ""}/>有効</label>`;
}
function actions(label = "保存") {
  return `<div class="form-actions"><button class="button primary" type="submit">${esc(label)}</button><button class="button" type="button" data-action="close-editor">キャンセル</button></div>`;
}
function checks(
  name: string,
  items: { id: string; name: string; secondary?: string }[],
  chosen: string[],
) {
  return `<div class="checks">${items.map((item) => `<label class="check"><input type="checkbox" name="${name}" value="${esc(item.id)}" ${chosen.includes(item.id) ? "checked" : ""}/><span>${esc(item.name)}${item.secondary ? `<span class="secondary">${esc(item.secondary)}</span>` : ""}</span></label>`).join("")}</div>`;
}
async function loadData() {
  [servers, tools, groups] = await Promise.all([
    api<ServerData[]>("/servers"),
    api<ToolData[]>("/tools"),
    api<GroupData[]>("/groups"),
  ]);
}
function logTable(logs: LogData[]) {
  return table(
    [
      "実行日時",
      "ツール / サーバー",
      "グループ",
      "結果",
      "応答時間",
      "リクエストID",
    ],
    logs
      .map(
        (log) =>
          `<tr><td>${date(log.occurred_at)}</td><td class="wrap"><span class="name mono">${esc(log.tool_name)}</span><span class="secondary">${esc(log.server_name)}</span></td><td>${esc(log.group_name)}</td><td>${badge(log.status)}${log.error_code ? `<span class="secondary">${esc(log.error_code)}</span>` : ""}</td><td class="mono">${log.duration_ms.toLocaleString()} ms</td><td><details><summary class="mono">${esc(log.request_id.slice(0, 8))}</summary><span class="mono">${esc(log.request_id)}</span><br/><span class="secondary">認証ID ${esc(log.credential_id)}</span></details></td></tr>`,
      )
      .join(""),
  );
}
async function dashboard() {
  const data = await api<{
    counts: {
      servers: number;
      active_servers: number;
      tools: number;
      groups: number;
    };
    stats: {
      executions: number;
      successes: number | null;
      average_ms: number | null;
    };
    recent: LogData[];
    errors: ServerData[];
    periodDays: number;
  }>("/dashboard");
  $("page-actions").innerHTML = button("更新", "reload", "", "refresh-cw");
  const count = data.counts,
    stats = data.stats;
  $("content").innerHTML =
    `<dl class="summary-strip"><div><dt>MCPサーバー</dt><dd>${count.servers}<span class="hint"> / 有効 ${count.active_servers}</span></dd></div><div><dt>利用可能なツール</dt><dd>${count.tools}</dd></div><div><dt>Gatewayグループ</dt><dd>${count.groups}</dd></div><div><dt>実行回数 <span class="hint">直近${data.periodDays}日</span></dt><dd>${stats.executions}</dd></div></dl><div class="performance"><div>実行成功率<strong>${stats.executions ? `${(((stats.successes ?? 0) / stats.executions) * 100).toFixed(1)}%` : "—"}</strong></div><div>平均応答時間<strong>${stats.average_ms === null ? "—" : `${Math.round(stats.average_ms).toLocaleString()} ms`}</strong></div></div>${data.errors.length ? `<div class="section-heading"><h2>接続エラー</h2></div>${table(["サーバー", "状態", "最終確認", ""], data.errors.map((s) => `<tr><td>${esc(s.name)}</td><td>${badge(s.status)}</td><td>${date(s.checked_at)}</td><td><a class="button small" href="/admin/servers?id=${esc(s.id)}">接続を確認</a></td></tr>`).join(""))}` : ""}<div class="section-heading"><h2>最近の実行</h2><a href="/admin/logs">すべてのログ</a></div>${logTable(data.recent)}${!count.servers ? empty(`<a class="button primary" href="/admin/servers?new=1">${icon("plus")}サーバーを追加</a>`) : ""}`;
  paint();
}
async function serverPage() {
  servers = await api("/servers");
  $("page-actions").innerHTML = button(
    "サーバーを追加",
    "new-server",
    "",
    "plus",
    true,
  );
  $("content").innerHTML = table(
    ["サーバー", "接続先", "状態", "ツール", ""],
    servers
      .map(
        (s) =>
          `<tr><td class="wrap"><a class="name" href="#editor" data-action="edit-server" data-id="${esc(s.id)}">${esc(s.name)}</a><span class="secondary mono">${esc(s.namespace)}</span></td><td><span class="secondary">${esc(s.url)}</span><span class="hint">${esc(s.transport)} · ${esc(s.auth_type)}</span></td><td>${s.enabled ? badge(s.status) : badge("無効")}<span class="secondary">${date(s.checked_at)}</span></td><td><div class="actions">${button("接続テスト", "test-server", s.id, "plug")}${button("再取得", "refresh-server", s.id, "refresh-cw")}</div></td><td><div class="actions">${s.auth_type === "oauth" ? button("OAuth接続", "oauth-server", s.id, "shield-check") : ""}${button("編集", "edit-server", s.id, "pencil")}</div></td></tr>`,
      )
      .join(""),
  );
  paint();
}
function serverForm(id = "") {
  activeId = id;
  const s = servers.find((s) => s.id === id);
  editor(
    s ? "サーバーを編集" : "サーバーを追加",
    `<form id="server-form"><div class="form-grid">${input("サーバー名", "name", s?.name ?? "", "text", 'required maxlength="120"')}${input("名前空間", "namespace", s?.namespace ?? "", "text", `${s ? "readonly" : ""} required pattern="[a-z][a-z0-9_-]{0,31}" maxlength="32"`)}${textarea("説明", "description", s?.description ?? "")}<div class="full">${input("接続先URL", "url", s?.url ?? "", "url", 'required placeholder="https://example.com/mcp"')}</div>${select(
      "接続方式",
      "transport",
      [
        ["auto", "自動"],
        ["http", "Streamable HTTP"],
        ["sse", "HTTP + SSE"],
      ],
      s?.transport ?? "auto",
    )}${select(
      "認証方式",
      "authType",
      [
        ["none", "認証なし"],
        ["bearer", "Bearer Token"],
        ["api_key", "API Key"],
        ["headers", "カスタムHTTPヘッダー"],
        ["oauth", "OAuth 2.0"],
      ],
      s?.auth_type ?? "none",
    )}<div class="full" id="credential-fields"></div>${enabled(s ? !!s.enabled : true)}</div>${actions(s ? "変更を保存" : "サーバーを追加")}${s ? `<div class="form-actions"><a class="button" href="/admin/logs?serverId=${esc(s.id)}">実行履歴</a>${button("サーバーを削除", "delete-server", s.id, "trash-2")}</div>` : ""}</form>`,
  );
  credentialFields(s?.auth_type ?? "none");
}
function credentialFields(type: string) {
  const saved = activeId ? "変更する場合のみ入力" : "";
  let html = "";
  if (type === "bearer")
    html = input(
      "Bearer Token",
      "token",
      "",
      "password",
      `autocomplete="new-password" placeholder="${saved}"`,
    );
  if (type === "api_key")
    html = `<div class="form-grid">${input("ヘッダー名", "headerName", "", "text", 'placeholder="X-API-Key"')}${input("API Key", "apiKey", "", "password", `autocomplete="new-password" placeholder="${saved}"`)}</div>`;
  if (type === "headers")
    html = textarea("HTTPヘッダー（JSON）", "headers", "");
  if (type === "oauth")
    html = `<div class="form-grid">${input("Client ID（事前登録の場合）", "clientId")}${input("Client Secret", "clientSecret", "", "password", 'autocomplete="new-password"')}${input("スコープ", "scope")}${input("Resource Metadata URL（任意）", "resourceMetadataUrl", "", "url")}</div>`;
  $("credential-fields").innerHTML = html;
}
async function toolPage() {
  await loadData();
  $("page-actions").innerHTML = button("更新", "reload", "", "refresh-cw");
  $("content").innerHTML =
    `<div class="toolbar"><input id="tool-search" type="search" aria-label="ツールを検索" placeholder="ツールを検索"/><select id="tool-server" aria-label="サーバーで絞り込む"><option value="">すべてのサーバー</option>${servers.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("")}</select><span class="count">${tools.length} ツール</span></div><div id="tool-table"></div>`;
  filterTools();
}
function filterTools() {
  const query = ($<HTMLInputElement>("tool-search")?.value ?? "").toLowerCase(),
    server = $<HTMLSelectElement>("tool-server")?.value;
  const filtered = tools.filter(
    (t) =>
      (!server || t.server_id === server) &&
      `${t.public_name} ${t.definition.description ?? ""}`
        .toLowerCase()
        .includes(query),
  );
  $("tool-table").innerHTML = table(
    [
      "ツール / 説明",
      "サーバー",
      "公開先",
      "実行 / エラー",
      "最終実行",
      "状態",
    ],
    filtered
      .map(
        (t) =>
          `<tr><td class="wrap"><a class="name mono" href="#editor" data-action="edit-tool" data-id="${esc(t.id)}">${esc(t.public_name)}</a><span class="secondary">${esc(t.definition.description)}</span></td><td>${esc(t.server_name)}</td><td>${esc(t.groupIds.map((id) => groups.find((g) => g.id === id)?.name ?? "").join(", ")) || "—"}</td><td class="mono">${t.executions} / ${t.errors}</td><td>${date(t.last_executed_at)}</td><td>${badge(!t.present ? "削除済み" : t.enabled ? "有効" : "無効")}</td></tr>`,
      )
      .join(""),
  );
  paint();
}
function toolForm(id: string) {
  activeId = id;
  const t = tools.find((t) => t.id === id)!;
  editor(
    t.public_name,
    `<form id="tool-form">${t.definition.description ? `<p>${esc(t.definition.description)}</p>` : ""}${enabled(!!t.enabled)}<h3>公開先グループ</h3>${checks(
      "groupIds",
      groups.filter((g) => g.serverIds.includes(t.server_id)),
      t.groupIds,
    )}<details open><summary>入力スキーマ</summary><pre>${esc(JSON.stringify(t.definition.inputSchema, null, 2))}</pre></details><details><summary>出力スキーマ</summary><pre>${esc(JSON.stringify(t.definition.outputSchema ?? {}, null, 2))}</pre></details><details><summary>Annotations</summary><pre>${esc(JSON.stringify(t.definition.annotations ?? {}, null, 2))}</pre></details>${actions()}</form>`,
  );
}
async function groupPage() {
  await loadData();
  $("page-actions").innerHTML = button(
    "グループを追加",
    "new-group",
    "",
    "plus",
    true,
  );
  $("content").innerHTML = table(
    ["グループ", "エンドポイント", "サーバー / ツール", "状態", ""],
    groups
      .map(
        (g) =>
          `<tr><td class="wrap"><a class="name" href="#editor" data-action="edit-group" data-id="${esc(g.id)}">${esc(g.name)}</a><span class="secondary">${esc(g.description)}</span></td><td class="mono">/mcp${g.slug ? `/${esc(g.slug)}` : ""}</td><td class="mono">${g.serverIds.length} / ${g.toolIds.length}</td><td>${badge(g.enabled ? "有効" : "無効")}</td><td>${button("接続設定", "group-config", g.id, "plug")}</td></tr>`,
      )
      .join(""),
  );
  paint();
}
function groupForm(id = "") {
  activeId = id;
  const g = groups.find((g) => g.id === id);
  editor(
    g ? "グループを編集" : "グループを追加",
    `<form id="group-form"><div class="form-grid">${input("グループ名", "name", g?.name ?? "", "text", "required")}${input("URLスラッグ", "slug", g?.slug ?? "", "text", `${g?.id === "default" ? "readonly" : ""} pattern="[a-z0-9][a-z0-9-]{0,62}" ${g?.id === "default" ? "" : "required"}`)}${textarea("説明", "description", g?.description ?? "")}${enabled(g ? !!g.enabled : true)}<div class="full"><h3>所属サーバー</h3>${checks("serverIds", servers, g?.serverIds ?? [])}</div><div class="full"><h3>公開ツール</h3><div class="actions">${button("所属サーバーの全ツールを選択", "select-group-tools")}</div><div id="group-tools">${checks(
      "toolIds",
      tools.map((t) => ({
        id: t.id,
        name: t.public_name,
        secondary: t.server_name,
      })),
      g?.toolIds ?? [],
    )}</div></div></div>${actions(g ? "変更を保存" : "グループを追加")}${g && g.id !== "default" ? `<div class="form-actions">${button("グループを削除", "delete-group", g.id, "trash-2")}</div>` : ""}</form>`,
  );
  filterGroupTools();
}
function filterGroupTools() {
  const form = $<HTMLFormElement>("group-form"),
    members = new FormData(form).getAll("serverIds").map(String);
  form
    .querySelectorAll<HTMLInputElement>("input[name=toolIds]")
    .forEach((input) => {
      const tool = tools.find((t) => t.id === input.value);
      input.disabled = !tool || !members.includes(tool.server_id);
      input.closest("label")!.hidden = input.disabled;
      if (input.disabled) input.checked = false;
    });
}
function groupConfig(id: string) {
  const group = groups.find((g) => g.id === id)!;
  activeId = id;
  const url = group.url;
  const examples = {
    Codex: `[mcp_servers.mcphub]\nurl = "${url}"\nbearer_token_env_var = "MCPHUB_TOKEN"`,
    Claude: JSON.stringify(
      {
        mcpServers: {
          mcphub: {
            type: "http",
            url,
            headers: { Authorization: "Bearer <TOKEN>" },
          },
        },
      },
      null,
      2,
    ),
    ChatGPT: `コネクターURL\n${url}\n\n認証\nOAuth`,
  };
  editor(
    "接続設定",
    `<div class="actions"><code>${esc(url)}</code>${button("URLをコピー", "copy-url", id, "copy")}</div><h3>接続権限</h3><a class="button" href="/admin/tokens">アクセストークンを発行</a>${Object.entries(
      examples,
    )
      .map(([name, config]) => `<h3>${name}</h3><pre>${esc(config)}</pre>`)
      .join("")}`,
  );
}
async function tokenPage() {
  [tokens, groups] = await Promise.all([
    api<TokenData[]>("/tokens"),
    api<GroupData[]>("/groups"),
  ]);
  $("page-actions").innerHTML = button(
    "トークンを発行",
    "new-token",
    "",
    "plus",
    true,
  );
  $("content").innerHTML = table(
    ["トークン", "公開先グループ", "有効期限", "最終利用", "状態", ""],
    tokens
      .map(
        (t) =>
          `<tr><td><span class="name">${esc(t.name)}</span><span class="secondary mono">${esc(t.prefix)}… · ${esc(t.kind)}</span></td><td class="wrap">${esc(t.groupIds.map((id) => groups.find((g) => g.id === id)?.name ?? "削除済み").join(", "))}</td><td>${date(t.expires_at)}</td><td>${date(t.last_used_at)}</td><td>${badge(t.revoked_at ? "失効済み" : t.expires_at && t.expires_at <= Date.now() ? "期限切れ" : "有効")}</td><td>${!t.revoked_at ? `<div class="actions">${t.kind === "bearer" ? button("再発行", "rotate-token", t.id, "refresh-cw") : ""}${button("失効", "revoke-token", t.id)}</div>` : ""}</td></tr>`,
      )
      .join(""),
  );
  paint();
}
function tokenForm() {
  activeId = "";
  editor(
    "トークンを発行",
    `<form id="token-form"><div class="form-grid">${input("トークン名", "name", "", "text", "required")}${input("有効期限（任意）", "expiresAt", "", "datetime-local")}<div class="full"><h3>接続可能なグループ</h3>${checks(
      "groupIds",
      groups.filter((g) => g.enabled),
      [],
    )}</div></div>${actions("トークンを発行")}</form>`,
  );
}
function issued(value: string) {
  $("copy-token").innerHTML = `${icon("copy")}トークンをコピー`;
  $("issued-token").textContent = value;
  $<HTMLDialogElement>("secret-dialog").showModal();
  paint();
}
async function logsPage() {
  await loadData();
  const query = new URLSearchParams(location.search);
  $("page-actions").innerHTML = button("更新", "reload", "", "refresh-cw");
  $("content").innerHTML =
    `<form id="log-filter" class="toolbar"><input name="q" type="search" aria-label="実行ログを検索" placeholder="ツール・サーバー・リクエストID" value="${esc(query.get("q"))}"/><select name="serverId" aria-label="サーバー"><option value="">すべてのサーバー</option>${servers.map((s) => `<option value="${esc(s.id)}" ${s.id === query.get("serverId") ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select><select name="groupId" aria-label="グループ"><option value="">すべてのグループ</option>${groups.map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join("")}</select><select name="status" aria-label="結果"><option value="">すべての結果</option><option value="success">成功</option><option value="error">エラー</option><option value="denied">拒否</option><option value="running">実行中</option></select><button class="button">${icon("search")}検索</button></form><div id="logs-table"></div>`;
  await filterLogs();
}
async function filterLogs() {
  const form = $<HTMLFormElement>("log-filter");
  const query = new URLSearchParams();
  new FormData(form).forEach((v, k) => {
    if (String(v)) query.set(k, String(v));
  });
  query.set("page", String(page));
  const data = await api<{
    items: LogData[];
    total: number;
    page: number;
    pageSize: number;
  }>(`/logs?${query}`);
  $("logs-table").innerHTML =
    `${logTable(data.items)}<div class="pagination"><span>${data.total} 件 · ${page} / ${Math.max(1, Math.ceil(data.total / 50))}</span><button class="button small" data-action="prev-logs" ${page <= 1 ? "disabled" : ""} aria-label="前のページ">${icon("chevron-left")}</button><button class="button small" data-action="next-logs" ${page * 50 >= data.total ? "disabled" : ""} aria-label="次のページ">${icon("chevron-right")}</button></div>`;
  paint();
}
async function settingsPage() {
  const data = await api<{
    retention_days: number;
    outboundHosts: string[];
    keyId: string;
    accessDomain: string;
    publicUrl: string;
  }>("/settings");
  $("content").innerHTML =
    `<form id="settings-form"><div class="form-grid">${input("ログ保存期間（日）", "retentionDays", String(data.retention_days), "number", 'min="1" max="365" required')}${select(
      "テーマ",
      "theme",
      [
        ["system", "システム設定"],
        ["light", "ライト"],
        ["dark", "ダーク"],
      ],
      localStorage.getItem("mcphub-theme") ?? "system",
    )}</div>${actions("設定を保存")}</form><div class="section-heading"><h2>接続設定</h2></div><dl class="data-list"><dt>公開URL</dt><dd class="mono">${esc(data.publicUrl)}</dd><dt>Accessドメイン</dt><dd class="mono">${esc(data.accessDomain)}</dd><dt>暗号化鍵ID</dt><dd class="mono">${esc(data.keyId)}</dd><dt>許可ホスト</dt><dd class="mono">${data.outboundHosts.map(esc).join("<br/>") || "—"}</dd></dl>`;
  paint();
}
async function consentPage() {
  const id = new URLSearchParams(location.search).get("request");
  if (!id) throw new Error("接続元から認可をやり直してください");
  activeId = id;
  const data = await api<{
    clientName: string;
    groupName: string;
    resource: string;
    redirectUri: string;
  }>(`/consent/${encodeURIComponent(id)}`);
  $("content").innerHTML =
    `<dl class="data-list"><dt>クライアント</dt><dd>${esc(data.clientName)}</dd><dt>接続先グループ</dt><dd>${esc(data.groupName)}</dd><dt>エンドポイント</dt><dd class="mono">${esc(data.resource)}</dd><dt>認可後の移動先</dt><dd class="mono">${esc(data.redirectUri)}</dd></dl><p>このグループに公開されたツールを実行できます。</p><div class="actions">${button("接続を許可", "allow-consent", id, "shield-check", true)}${button("拒否", "deny-consent", id)}</div>`;
  paint();
}
async function render() {
  const renderers: Record<Section, () => Promise<void>> = {
    dashboard,
    servers: serverPage,
    tools: toolPage,
    groups: groupPage,
    tokens: tokenPage,
    logs: logsPage,
    settings: settingsPage,
    consent: consentPage,
  };
  await renderers[section]();
}
async function act(action: string, id: string) {
  switch (action) {
    case "reload":
      await render();
      break;
    case "close-editor":
      $("editor").hidden = true;
      break;
    case "new-server":
      serverForm();
      break;
    case "edit-server":
      serverForm(id);
      break;
    case "test-server":
      await api(`/servers/${id}/test`, {});
      notice("接続できました");
      await serverPage();
      break;
    case "refresh-server":
      await api(`/servers/${id}/refresh`, {});
      notice("ツール一覧を更新しました");
      await serverPage();
      break;
    case "oauth-server": {
      const result = await api<{ url: string }>(`/servers/${id}/oauth`, {});
      location.assign(result.url);
      break;
    }
    case "delete-server":
      if (confirm("このサーバーと公開設定を削除しますか？")) {
        await api(`/servers/${id}`, undefined, "DELETE");
        $("editor").hidden = true;
        await serverPage();
      }
      break;
    case "edit-tool":
      toolForm(id);
      break;
    case "new-group":
      groupForm();
      break;
    case "edit-group":
      groupForm(id);
      break;
    case "delete-group":
      if (confirm("このグループを削除しますか？")) {
        await api(`/groups/${id}`, undefined, "DELETE");
        $("editor").hidden = true;
        await groupPage();
      }
      break;
    case "group-config":
      groupConfig(id);
      break;
    case "select-group-tools":
      $<HTMLFormElement>("group-form")
        .querySelectorAll<HTMLInputElement>(
          "input[name=toolIds]:not(:disabled)",
        )
        .forEach((input) => (input.checked = true));
      break;
    case "copy-url":
      await navigator.clipboard.writeText(groups.find((g) => g.id === id)!.url);
      notice("URLをコピーしました");
      break;
    case "new-token":
      tokenForm();
      break;
    case "revoke-token":
      if (confirm("この接続を失効させますか？")) {
        await api(`/tokens/${id}/revoke`, {});
        await tokenPage();
      }
      break;
    case "rotate-token":
      if (confirm("旧トークンを失効し、再発行しますか？")) {
        const result = await api<{ token: string }>(`/tokens/${id}/rotate`, {});
        await tokenPage();
        issued(result.token);
      }
      break;
    case "prev-logs":
      page--;
      await filterLogs();
      break;
    case "next-logs":
      page++;
      await filterLogs();
      break;
    case "allow-consent":
    case "deny-consent": {
      const result = await api<{ redirect: string }>(`/consent/${id}`, {
        allow: action === "allow-consent",
      });
      location.assign(result.redirect);
      break;
    }
  }
}
document.addEventListener("click", async (event) => {
  const element = (event.target as Element).closest<HTMLElement>(
    "[data-action]",
  );
  if (!element) return;
  event.preventDefault();
  const button = element as HTMLButtonElement;
  button.disabled = true;
  try {
    await act(element.dataset.action!, element.dataset.id ?? "");
  } catch (error) {
    notice((error as Error).message, true);
  } finally {
    button.disabled = false;
  }
});
document.addEventListener("change", (event) => {
  const input = event.target as HTMLInputElement;
  if (input.name === "authType") credentialFields(input.value);
  if (input.name === "serverIds") filterGroupTools();
  if (input.id === "tool-server") filterTools();
  if (input.name === "theme") setTheme(input.value);
});
document.addEventListener("input", (event) => {
  if ((event.target as HTMLElement).id === "tool-search") filterTools();
});
document.addEventListener("submit", async (event) => {
  const form = event.target as HTMLFormElement;
  event.preventDefault();
  const data = new FormData(form),
    value = (key: string) => String(data.get(key) ?? ""),
    all = (key: string) => data.getAll(key).map(String),
    submit = form.querySelector<HTMLButtonElement>("[type=submit]");
  if (submit) submit.disabled = true;
  try {
    if (form.id === "server-form") {
      const credentials: Record<string, unknown> = {};
      for (const key of [
        "token",
        "headerName",
        "apiKey",
        "scope",
        "resourceMetadataUrl",
      ])
        if (value(key)) credentials[key] = value(key);
      if (value("headers")) credentials.headers = JSON.parse(value("headers"));
      if (value("clientId"))
        credentials.client = {
          client_id: value("clientId"),
          ...(value("clientSecret")
            ? { client_secret: value("clientSecret") }
            : {}),
        };
      await api(
        `/servers${activeId ? `/${activeId}` : ""}`,
        {
          name: value("name"),
          namespace: value("namespace"),
          description: value("description"),
          url: value("url"),
          transport: value("transport"),
          authType: value("authType"),
          enabled: data.has("enabled"),
          ...(Object.keys(credentials).length ? { credentials } : {}),
        },
        activeId ? "PUT" : "POST",
      );
      $("editor").hidden = true;
      await serverPage();
      notice("サーバーを保存しました");
    } else if (form.id === "tool-form") {
      await api(
        `/tools/${activeId}`,
        { enabled: data.has("enabled"), groupIds: all("groupIds") },
        "PATCH",
      );
      $("editor").hidden = true;
      await toolPage();
      notice("ツールを保存しました");
    } else if (form.id === "group-form") {
      await api(
        `/groups${activeId ? `/${activeId}` : ""}`,
        {
          name: value("name"),
          description: value("description"),
          slug: value("slug"),
          enabled: data.has("enabled"),
          serverIds: all("serverIds"),
          toolIds: all("toolIds"),
        },
        activeId ? "PUT" : "POST",
      );
      $("editor").hidden = true;
      await groupPage();
      notice("グループを保存しました");
    } else if (form.id === "token-form") {
      const result = await api<{ token: string }>("/tokens", {
        name: value("name"),
        groupIds: all("groupIds"),
        ...(value("expiresAt")
          ? { expiresAt: new Date(value("expiresAt")).getTime() }
          : {}),
      });
      form.reset();
      $("editor").hidden = true;
      await tokenPage();
      issued(result.token);
    } else if (form.id === "settings-form") {
      await api(
        "/settings",
        { retentionDays: Number(value("retentionDays")) },
        "PUT",
      );
      notice("設定を保存しました");
    } else if (form.id === "log-filter") {
      page = 1;
      await filterLogs();
    }
  } catch (error) {
    notice((error as Error).message, true);
  } finally {
    if (submit) submit.disabled = false;
  }
});
function setTheme(theme: string) {
  localStorage.setItem("mcphub-theme", theme);
  document.documentElement.dataset.theme =
    theme === "system"
      ? matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : theme;
}
setTheme(localStorage.getItem("mcphub-theme") ?? "system");
$("theme-toggle").addEventListener("click", () =>
  setTheme(
    document.documentElement.dataset.theme === "dark" ? "light" : "dark",
  ),
);
$("menu-toggle").addEventListener("click", () =>
  document.body.classList.toggle("menu-open"),
);
$("secret-close").addEventListener("click", () => {
  $<HTMLDialogElement>("secret-dialog").close();
  $("issued-token").textContent = "";
});
$<HTMLDialogElement>("secret-dialog").addEventListener("close", () => {
  $("issued-token").textContent = "";
});
$("copy-token").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("issued-token").textContent ?? "");
    $("copy-token").textContent = "コピーしました";
  } catch {
    notice("トークンを選択してコピーしてください", true);
  }
});
async function start() {
  try {
    const session = await api<{
      csrf: string;
      email: string;
      publicUrl: string;
      local: boolean;
    }>("/session");
    csrf = session.csrf;
    publicUrl = session.publicUrl;
    $("identity").textContent = session.email;
    $("environment").textContent = session.local
      ? "ローカル開発"
      : new URL(publicUrl).hostname;
    await render();
    const query = new URLSearchParams(location.search);
    if (section === "servers" && query.has("new")) serverForm();
    if (section === "servers" && query.get("id")) serverForm(query.get("id")!);
    if (section === "servers" && query.get("oauth") === "connected")
      notice("OAuth接続が完了しました");
  } catch (error) {
    notice((error as Error).message, true);
    $("content").innerHTML = `<a class="button" href="/login">ログイン</a>`;
  }
  paint();
}
void start();
