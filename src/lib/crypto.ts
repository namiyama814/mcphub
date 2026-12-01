import { AppError, type RuntimeEnv } from "./types";
const encoder = new TextEncoder();
export function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
export function decode64(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(
    atob(value.replaceAll("-", "+").replaceAll("_", "/")),
    (c) => c.charCodeAt(0),
  );
}
export function randomToken() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}
export async function digest(value: string) {
  return base64url(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", encoder.encode(value)),
    ),
  );
}
async function key(env: RuntimeEnv, id: string) {
  const keys = JSON.parse(env.ENCRYPTION_KEYS || "{}") as Record<
    string,
    string
  >;
  if (!keys[id] || decode64(keys[id]).length !== 32)
    throw new AppError(
      503,
      "encryption_unconfigured",
      "暗号化鍵を設定してください",
    );
  return crypto.subtle.importKey("raw", decode64(keys[id]), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}
export async function seal(env: RuntimeEnv, value: unknown, aad: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(aad) },
    await key(env, env.ENCRYPTION_KEY_ID),
    encoder.encode(JSON.stringify(value)),
  );
  return JSON.stringify({
    kid: env.ENCRYPTION_KEY_ID,
    iv: base64url(iv),
    data: base64url(new Uint8Array(ciphertext)),
  });
}
export async function unseal<T>(
  env: RuntimeEnv,
  value: string,
  aad: string,
): Promise<T> {
  const parsed = JSON.parse(value) as { kid: string; iv: string; data: string };
  const plain = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: decode64(parsed.iv),
      additionalData: encoder.encode(aad),
    },
    await key(env, parsed.kid),
    decode64(parsed.data),
  );
  return JSON.parse(new TextDecoder().decode(plain)) as T;
}
