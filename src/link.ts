// Connecting in one click: the plugin opens Platform's page (platform.aiql.io/link/obsidian) in the browser, the person
// signs in and chooses there, and the browser opens `obsidian://aiql-connect` with a one-time code. The code is swapped
// for a key with a secret that never left this device, so the code alone is of no use to anyone who sees it.

import { ApiError, reach, type Request } from "./api";

export const PROTOCOL = "aiql-connect";

/** One try to connect, kept until the browser comes back. */
export type Try = { verifier: string; state: string; at: number };

export type Linked = { secret: string; api_key: string; workspace: string; connection: string; name: string; settings: { exclude?: unknown } };

/** The page and its code are good for ten minutes; signing up on the way may take longer. */
const TRY_MS = 60 * 60_000;

/** Obsidian's `arrayBufferToBase64`, given so that this file runs without Obsidian. */
export type Base64 = (bytes: ArrayBuffer) => string;

const urlSafe = (base64: string) => base64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = (bytes: number, base64: Base64) => urlSafe(base64(crypto.getRandomValues(new Uint8Array(bytes)).buffer));

export function newTry(now: number, base64: Base64): Try {
  return { verifier: random(48, base64), state: random(24, base64), at: now };
}

/** The page's address. What it is told is after the `#`, which a browser sends to no server. */
export async function pageOf(platform: string, one: Try, vault: string, folders: string[], base64: Base64) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(one.verifier));
  const asked = [["challenge", urlSafe(base64(digest))], ["state", one.state], ["name", vault], ...folders.map((folder) => ["folder", folder])];

  return `${platform.trim().replace(/\/+$/, "")}/link/obsidian#${asked.map(([key, value]) => `${key}=${encodeURIComponent(value!)}`).join("&")}`;
}

/** What the browser came back with: the code of this very try, or why there is none. */
export function codeOf(params: Record<string, string>, one: Try | null, now: number): { code: string } | { error: string } {
  if (!one || params.state !== one.state) return { error: "That didn’t come from this vault’s last try to connect. Press Connect to AiQL again." };
  if (params.error) return { error: "Not connected: you cancelled" };
  if (!params.code || now - one.at > TRY_MS) return { error: "This took too long. Press Connect to AiQL again." };

  return { code: params.code };
}

export async function swap(request: Request, address: string, code: string, one: Try): Promise<Linked> {
  const linked = await reach<Linked>(request, address, "POST", "/connect/token", {}, { code, verifier: one.verifier });

  if (!linked.secret || !linked.connection || !linked.workspace) throw new ApiError("AiQL’s answer could not be read", 502);

  return linked;
}

/** Gives the key up. One that is gone already is as good. */
export async function giveUp(request: Request, address: string, key: string, id: string) {
  try {
    await reach(request, address, "DELETE", `/api_keys/${encodeURIComponent(id)}`, { Authorization: `Bearer ${key}` });
  } catch (error) {
    if (!(error instanceof ApiError) || (error.status !== 401 && error.status !== 404)) throw error;
  }
}

export function excluded(settings: Linked["settings"]) {
  return Array.isArray(settings?.exclude) ? settings.exclude.filter((folder): folder is string => typeof folder === "string") : [];
}
