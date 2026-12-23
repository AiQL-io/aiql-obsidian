// A vault in memory, read the way Obsidian reads one, and a collector that keeps what it is sent.

import { ApiError, type Api, type Held } from "../src/api";
import type { Options, Source } from "../src/note";
import type { Clock, Vault } from "../src/sync";

export const OPTIONS: Options = { typeProperty: "type", folderTypes: {}, tagTypes: {}, include: [], exclude: [], structureOnly: false };

function value(text: string): unknown {
  const said = text.trim();

  if (said.startsWith("[") && !said.startsWith("[[")) return JSON.parse(said);
  if (said === "true" || said === "false") return said === "true";
  if (/^-?\d+(\.\d+)?$/.test(said)) return Number(said);

  return said.replace(/^"(.*)"$/, "$1");
}

/** Properties as `key: value` lines, wikilinks and tags: enough of Obsidian's reading for these notes. */
export function parse(path: string, text: string, modified = 0): Source {
  const head = /^---\n([\s\S]*?)\n---/.exec(text);
  const bodyAt = head?.[0].length ?? 0;
  const properties: Record<string, unknown> = {};

  for (const line of head?.[1]!.split("\n") ?? []) properties[line.slice(0, line.indexOf(":"))] = value(line.slice(line.indexOf(":") + 1));

  const target = (link: string) => link.split("|")[0]!;
  const propertyLinks = Object.entries(properties).flatMap(([key, held]) =>
    (Array.isArray(held) ? held : [held]).flatMap((one, n) => {
      const link = typeof one === "string" ? /^\[\[(.+)\]\]$/.exec(one) : null;

      return link ? [{ key: Array.isArray(held) ? `${key}.${n}` : key, link: target(link[1]!) }] : [];
    }),
  );
  const body = " ".repeat(bodyAt) + text.slice(bodyAt);

  return {
    path,
    modified,
    text,
    bodyAt,
    properties,
    propertyLinks,
    links: [...body.matchAll(/\[\[([^\]]+)\]\]/g)].map((found) => ({ link: target(found[1]!), at: found.index })),
    tags: [...body.matchAll(/(?<=\s)#[\p{L}\d/_-]+/gu)].map((found) => found[0]),
  };
}

export class MemoryVault implements Vault {
  files = new Map<string, string>();
  unread = new Set<string>();

  constructor(files: Record<string, string>) {
    this.files = new Map(Object.entries(files));
  }

  paths() {
    return [...this.files.keys()];
  }

  async read(path: string) {
    const text = this.files.get(path);

    return text === undefined ? null : this.unread.has(path) ? "unread" : parse(path, text);
  }

  properties(path: string) {
    return this.unread.has(path) ? undefined : parse(path, this.files.get(path) ?? "").properties;
  }

  resolve() {
    return (link: string) => {
      const name = link.split("#")[0]!.toLowerCase();

      return this.paths().find((path) => path.toLowerCase() === `${name}.md` || path.toLowerCase().endsWith(`/${name}.md`)) ?? null;
    };
  }

  move(from: string, to: string) {
    this.files.set(to, this.files.get(from)!);
    this.files.delete(from);
  }
}

type Sent = Parameters<Api["push"]>[0];

export class MemoryCollector implements Api {
  items = new Map<string, Held & { sent: Sent[number] }>();
  pushes: Sent[] = [];
  fail: ApiError | null = null;
  refuse: (sent: Sent[number]) => boolean = () => false;

  async collectors() {
    return [];
  }

  async held() {
    if (this.fail) throw this.fail;

    return [...this.items.values()].map(({ id, path, version }) => ({ id, path, version }));
  }

  async push(sent: Sent) {
    if (this.fail) throw this.fail;
    if (sent.some(this.refuse)) throw new ApiError("items[0]: refused", 400);
    this.pushes.push(sent);
    for (const one of sent) {
      if ("deleted" in one) this.items.delete(one["@id"]);
      else this.items.set(one["@id"], { id: one["@id"], path: one.path, version: one.version, sent: one });
    }

    return { received: sent.length, changed: sent.length, unchanged: 0, deleted: 0 };
  }
}

/** Time that passes only when told to. */
export class TestClock implements Clock {
  /** Whether what a timer started is still going on */
  busy: () => boolean = () => false;
  private time = 0;
  private timers: { at: number; run: () => void }[] = [];

  now() {
    return this.time;
  }

  after(ms: number, run: () => void) {
    const timer = { at: this.time + ms, run };

    this.timers.push(timer);

    return () => {
      this.timers = this.timers.filter((one) => one !== timer);
    };
  }

  async pass(ms: number) {
    const until = this.time + ms;

    for (;;) {
      const [next] = this.timers.filter((one) => one.at <= until).sort((a, b) => a.at - b.at);

      if (!next) break;
      this.timers = this.timers.filter((one) => one !== next);
      this.time = next.at;
      next.run();
      // What it started runs to its end
      do await new Promise((done) => setImmediate(done));
      while (this.busy());
    }
    this.time = until;
  }
}
