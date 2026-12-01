export interface RuntimeEnv extends GeneratedEnv {
  ENCRYPTION_KEYS: string;
  DEV_ADMIN?: string;
  DEV_UPSTREAM?: string;
}
export interface ServerRow {
  id: string;
  owner_id: string;
  namespace: string;
  name: string;
  description: string;
  url: string;
  transport: "auto" | "http" | "sse";
  auth_type: "none" | "bearer" | "api_key" | "headers" | "oauth";
  secret: string | null;
  enabled: number;
  status: string;
  last_error: string | null;
  checked_at: number | null;
  catalog_at: number | null;
  revision: number;
  created_at: number;
}
export interface GroupRow {
  id: string;
  owner_id: string;
  name: string;
  description: string;
  slug: string;
  enabled: number;
  revision: number;
}
export interface CatalogRow {
  id: string;
  server_id: string;
  owner_id: string;
  kind: "tool" | "resource" | "template" | "prompt";
  original_name: string;
  public_name: string;
  definition: string;
  enabled: number;
  present: number;
}
export interface Principal {
  id: string;
  ownerId: string;
  groupIds: string[];
  resource: string | null;
}
export interface TokenRow {
  id: string;
  owner_id: string;
  name: string;
  hash: string;
  prefix: string;
  kind: string;
  client_id: string | null;
  grant_id: string | null;
  resource: string | null;
  expires_at: number | null;
  revoked_at: number | null;
  created_at: number;
}
export type JsonObject = Record<string, unknown>;
export class AppError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}
export const OWNER = "admin";
export const now = () => Date.now();
export const uuid = () => crypto.randomUUID();
