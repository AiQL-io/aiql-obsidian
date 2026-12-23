// Keeping a collector the same as the vault. What AiQL holds is asked for at the start and kept in memory: there is no
// state of our own to go stale, or to differ between devices.

import { ApiError, type Api, type Held } from "./api";
import { contentHash, contentOf, toItem, wanted, type Item, type Options, type Resolve, type Source } from "./note";

export type Vault = {
  /** Every note's path */
  paths(): string[];
  /** A note as Obsidian has read it; null when it isn't there, "unread" while Obsidian hasn't indexed it */
  read(path: string): Promise<Source | "unread" | null>;
  /** Its properties alone, without reading the file */
  properties(path: string): Record<string, unknown> | undefined;
  resolve(from: string): Resolve;
};

export type Status =
  | { state: "stopped" | "comparing" }
  | { state: "sending"; left: number }
  | { state: "current"; notes: number; at: number }
  | { state: "waiting"; message: string; until: number }
  /** Needs the person: settings to change, or a yes */
  | { state: "failed"; message: string }
  | { state: "confirm"; removes: number; notes: number };

export type Clock = { now(): number; after(ms: number, run: () => void): () => void };

const QUIET = 10_000;
const BATCH_ITEMS = 200;
const BATCH_BYTES = 3_000_000;
const RETRY = [5_000, 15_000, 60_000, 300_000];
/** Removing more than this, and more than half of what is held, is asked about first */
const MANY = 20;

type Change = Item | { "@id": string; deleted: true };

export class Sync {
  status: Status = { state: "stopped" };
  /** Notes AiQL refused, and why */
  refused = new Map<string, string>();

  private held = new Map<string, Held>();
  private ids = new Map<string, string>();
  /** Paths touched, and when last */
  private touched = new Map<string, number>();
  private failures = 0;
  private running = false;
  private stopped = true;
  private ready = false;
  private mayRemove = false;
  private cancel: (() => void) | null = null;

  constructor(
    private readonly vault: Vault,
    private readonly api: Api,
    private readonly options: Options,
    private readonly clock: Clock,
    private readonly onStatus: (status: Status) => void = () => {},
  ) {}

  /** Compares everything with what AiQL holds, sends the difference, and follows changes from then on. */
  async start() {
    this.stopped = false;
    this.ready = false;
    await this.run();
  }

  stop() {
    this.stopped = true;
    this.cancel?.();
    this.cancel = null;
    this.tell({ state: "stopped" });
  }

  /** The person's yes to removing many notes. */
  async confirm() {
    this.mayRemove = true;
    await this.start();
  }

  touch(path: string) {
    this.touched.set(path, this.clock.now());
    this.plan(QUIET);
  }

  /** The note is the same one: it keeps its id. */
  rename(from: string, to: string) {
    const id = this.ids.get(from);

    if (id !== undefined) {
      this.ids.delete(from);
      this.ids.set(to, id);
    }
    this.touched.delete(from);
    this.touch(to);
  }

  /** A folder was moved or removed: every note known under it. */
  under(folder: string) {
    return [...this.ids.keys()].filter((path) => path.startsWith(`${folder}/`));
  }

  private tell(status: Status) {
    this.status = status;
    this.onStatus(status);
  }

  private plan(ms: number) {
    if (this.stopped || this.status.state === "confirm" || this.status.state === "failed") return;
    // A wait for AiQL isn't cut short by typing
    if (this.status.state === "waiting" && this.status.until > this.clock.now() + ms) return;
    this.cancel?.();
    this.cancel = this.clock.after(ms, () => {
      this.cancel = null;
      void this.run();
    });
  }

  private async run() {
    if (this.running || this.stopped) return;
    this.running = true;

    try {
      if (!this.ready) await this.compare();
      else await this.follow();
      this.failures = 0;
      if (!this.stopped && this.status.state !== "confirm") this.tell({ state: "current", notes: this.held.size, at: this.clock.now() });
    } catch (error) {
      if (this.stopped) return;

      const failure = error instanceof ApiError ? error : new ApiError(error instanceof Error ? error.message : String(error), 0);

      if (failure.retry) {
        const wait = Math.max(failure.retryAfter * 1000, RETRY[Math.min(this.failures, RETRY.length - 1)]!);

        this.failures += 1;
        this.tell({ state: "waiting", message: failure.message, until: this.clock.now() + wait });
        this.plan(wait);
      } else {
        this.tell({ state: "failed", message: failure.message });
      }
    } finally {
      this.running = false;
    }

    // Touched while it ran
    if (this.ready && this.touched.size) this.plan(QUIET);
  }

  private async compare() {
    this.tell({ state: "comparing" });
    this.refused.clear();
    this.held = new Map((await this.api.held()).map((item) => [item.id, item]));
    this.ids = new Map();

    const paths = this.vault.paths().filter((path) => wanted(path, this.vault.properties(path), this.options));
    const local = new Set(paths);
    const lost = new Map<string, Held[]>();

    for (const item of this.held.values()) {
      if (local.has(item.path) && !this.ids.has(item.path)) this.ids.set(item.path, item.id);
      else {
        const content = contentOf(item.version);

        lost.set(content, [...(lost.get(content) ?? []), item]);
      }
    }

    // Moved while this wasn't running: a note that is new here and one that is gone, with the same content and no other
    const fresh = new Map<string, string[]>();

    for (const path of paths) {
      if (this.ids.has(path) || !lost.size) continue;

      const source = await this.vault.read(path);

      if (source && source !== "unread" && source.text.trim()) {
        const content = await contentHash(source);

        fresh.set(content, [...(fresh.get(content) ?? []), path]);
      }
    }
    for (const [content, found] of fresh) {
      const gone = lost.get(content);

      if (found.length === 1 && gone?.length === 1) this.ids.set(found[0]!, gone[0]!.id);
    }
    for (const path of paths) this.idOf(path);

    const kept = new Set(this.ids.values());
    const removes = [...this.held.keys()].filter((id) => !kept.has(id));

    // The wrong vault, or a folder left out by mistake, would empty the collector
    if (!this.mayRemove && removes.length > MANY && removes.length > this.held.size / 2) {
      this.tell({ state: "confirm", removes: removes.length, notes: this.held.size });

      return;
    }
    this.mayRemove = false;

    const before = new Map(this.touched);

    await this.send(paths, removes);
    for (const [path, at] of before) if (this.touched.get(path) === at) this.touched.delete(path);
    this.ready = true;
  }

  private async follow() {
    const now = this.clock.now();
    const due = [...this.touched].filter(([, at]) => now - at >= QUIET);

    if (!due.length) return;

    const present = new Set(this.vault.paths());
    const send: string[] = [];
    const removes: string[] = [];

    for (const [path] of due) {
      if (present.has(path) && wanted(path, this.vault.properties(path), this.options)) {
        this.idOf(path);
        send.push(path);
      } else {
        const id = this.ids.get(path);

        if (id !== undefined && this.held.has(id)) removes.push(id);
      }
    }
    await this.send(send, removes);
    // Only what went, and wasn't touched again on the way
    for (const [path, at] of due) if (this.touched.get(path) === at) this.touched.delete(path);
  }

  /** The note's id: made from the path it is first seen at, and kept when it moves. */
  private idOf(path: string) {
    const known = this.ids.get(path);

    if (known !== undefined) return known;

    const taken = new Set([...this.ids.values(), ...this.held.keys()]);
    let id = `note:${path.length > 400 ? path.slice(-400) : path}`;

    // A new note where one that moved away used to be
    for (let n = 2; taken.has(id); n += 1) id = `note:${path.slice(-400)}#${n}`;
    this.ids.set(path, id);

    return id;
  }

  private async send(paths: string[], removes: string[]) {
    let batch: Change[] = removes.map((id) => ({ "@id": id, deleted: true as const }));
    let bytes = 0;
    let left = paths.length + removes.length;

    while (batch.length > BATCH_ITEMS) {
      await this.push(batch.splice(0, BATCH_ITEMS));
      left -= BATCH_ITEMS;
    }
    for (const path of paths) {
      if (this.stopped) return;

      const id = this.idOf(path);
      const source = await this.vault.read(path);

      left -= 1;
      if (source === "unread") {
        // Obsidian says when it has read it
        continue;
      }
      if (source === null) continue;

      const item = await toItem(source, id, this.vault.resolve(path), (to) => (wanted(to, this.vault.properties(to), this.options) ? (this.ids.get(to) ?? null) : null), this.options);

      if (this.held.get(id)?.version === item.version) continue;

      const size = new TextEncoder().encode(JSON.stringify(item)).length;

      if (batch.length >= BATCH_ITEMS || (batch.length && bytes + size > BATCH_BYTES)) {
        this.tell({ state: "sending", left: left + batch.length });
        await this.push(batch);
        batch = [];
        bytes = 0;
      }
      batch.push(item);
      bytes += size;
    }
    if (batch.length && !this.stopped) {
      this.tell({ state: "sending", left: batch.length });
      await this.push(batch);
    }
  }

  /** Sends a batch. One bad note doesn't hold the others back: a refused batch is halved until it is alone. */
  private async push(batch: Change[]): Promise<void> {
    if (!batch.length) return;

    try {
      await this.api.push(batch);
    } catch (error) {
      if (!(error instanceof ApiError) || !error.bad) throw error;
      if (batch.length === 1) {
        const [one] = batch;

        this.refused.set(one && "path" in one ? one.path : (one?.["@id"] ?? ""), error.message);

        return;
      }

      const half = Math.ceil(batch.length / 2);

      await this.push(batch.slice(0, half));

      return this.push(batch.slice(half));
    }
    for (const one of batch) {
      if ("deleted" in one) {
        this.held.delete(one["@id"]);
        for (const [path, id] of this.ids) if (id === one["@id"]) this.ids.delete(path);
      } else {
        this.held.set(one["@id"], { id: one["@id"], path: one.path, version: one.version });
        this.refused.delete(one.path);
      }
    }
  }
}
