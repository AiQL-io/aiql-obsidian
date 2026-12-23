// AiQL's API (https://api.aiql.io/v2), over whatever sends requests: Obsidian's `requestUrl`, or a test.

import type { Item } from "./note";

export type Request = (request: { url: string; method: string; headers: Record<string, string>; body?: string }) => Promise<{ status: number; headers: Record<string, string>; text: string }>;

export type Held = { id: string; path: string; version: string };
export type Collector = { id: string; name: string };
export type Pushed = { received: number; changed: number; unchanged: number; deleted: number };

/** Why a call failed. `retry`: it may work later as it is. `bad`: what was sent is refused. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter = 0,
  ) {
    super(message);
  }

  get retry() {
    return this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500;
  }

  get bad() {
    return this.status === 400 || this.status === 413 || this.status === 422;
  }
}

export type Api = {
  collectors(): Promise<Collector[]>;
  held(): Promise<Held[]>;
  push(items: (Item | { "@id": string; deleted: true })[]): Promise<Pushed>;
};

/** One call. An answer that isn't a good one is an `ApiError`. */
export async function reach<T>(request: Request, address: string, method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<T> {
  const base = address.trim().replace(/\/+$/, "");
  let answer: Awaited<ReturnType<Request>>;

  // The key goes nowhere unencrypted
  if (!/^https:\/\//.test(base) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(base)) throw new ApiError("The API address must begin with https://", 400);

  try {
    answer = await request({
      url: `${base}${path}`,
      method,
      headers: { ...headers, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiError("AiQL could not be reached", 0);
  }

  let read: unknown = null;

  try {
    read = JSON.parse(answer.text);
  } catch {
    // Not an answer of the API's: the status says what there is to say
  }
  if (answer.status < 200 || answer.status >= 300 || read === null) {
    const error = (read as { error?: string | { message?: string } } | null)?.error;
    const said = typeof error === "string" ? error : error?.message;
    const wait = Object.entries(answer.headers).find(([name]) => name.toLowerCase() === "retry-after")?.[1];

    throw new ApiError(said || `AiQL answered ${answer.status}`, read === null && answer.status < 300 ? 502 : answer.status, Number(wait) || 0);
  }

  return read as T;
}

export function api(request: Request, settings: { address: string; key: string; workspace: string; connection: string }): Api {
  const call = <T>(method: string, path: string, body?: unknown) =>
    reach<T>(request, settings.address, method, path, { Authorization: `Bearer ${settings.key.trim()}`, ...(settings.workspace.trim() ? { "AiQL-Workspace": settings.workspace.trim() } : {}) }, body);

  const items = () => `/connections/${encodeURIComponent(settings.connection)}/items`;

  return {
    async collectors() {
      const found: Collector[] = [];
      let cursor = "";

      do {
        const page = await call<{ data: (Collector & { provider: string })[]; next_cursor?: string | null }>("GET", `/connections?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);

        found.push(...page.data.filter((one) => one.provider === "collector").map(({ id, name }) => ({ id, name })));
        cursor = page.next_cursor ?? "";
      } while (cursor);

      return found;
    },
    async held() {
      const all: Held[] = [];
      let cursor = "";

      do {
        const page = await call<{ data: Held[]; next_cursor?: string | null }>("GET", items() + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""));

        all.push(...page.data);
        cursor = page.next_cursor ?? "";
      } while (cursor);

      return all;
    },
    push: (sent) => call<Pushed>("POST", items(), { items: sent }),
  };
}
