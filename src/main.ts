import { getLinkpath, Notice, Plugin, requestUrl, TFile, TFolder } from "obsidian";

import { api, type Api, type Request } from "./api";
import { codeOf, excluded, giveUp, newTry, pageOf, PROTOCOL, swap, type Try } from "./link";
import type { Source } from "./note";
import { AiqlSettingTab, DEFAULTS, optionsOf, said, type Settings } from "./settings";
import { Sync, type Status } from "./sync";

// Not `fetch`: Obsidian's own request isn't held to a web page's rules about other sites
const request: Request = async ({ url, method, headers, body }) => {
  const answer = await requestUrl({ url, method, headers, ...(body === undefined ? {} : { body }), throw: false });

  return { status: answer.status, headers: answer.headers, text: answer.text };
};

const problem = (error: unknown) => (error instanceof Error ? error.message : String(error));

export default class AiqlPlugin extends Plugin {
  settings: Settings = { ...DEFAULTS };

  private sync: Sync | null = null;
  private bar: HTMLElement | null = null;
  private tab: AiqlSettingTab | null = null;

  get status(): Status {
    return this.sync?.status ?? { state: "stopped" };
  }

  get refused() {
    return this.sync?.refused ?? new Map<string, string>();
  }

  async onload() {
    await this.load_();
    this.bar = this.addStatusBarItem();
    this.tab = new AiqlSettingTab(this.app, this);
    this.addSettingTab(this.tab);
    this.addCommand({ id: "connect", name: "Connect to AiQL", checkCallback: (checking) => (this.settings.key ? false : checking || (void this.connect(), true)) });
    this.registerObsidianProtocolHandler(PROTOCOL, (params) => void this.connected(params));
    this.addCommand({ id: "compare", name: "Compare with AiQL now", callback: () => void this.restart() });
    // Before this Obsidian is still finding the notes, and each would look new
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(this.app.metadataCache.on("changed", (file) => this.sync?.touch(file.path)));
      this.registerEvent(
        this.app.vault.on("delete", (file) => {
          if (file instanceof TFolder) for (const path of this.sync?.under(file.path) ?? []) this.sync?.touch(path);
          else if (this.isNote(file.path)) this.sync?.touch(file.path);
        }),
      );
      // Obsidian doesn't index a file again when it is only moved
      this.registerEvent(
        this.app.vault.on("rename", (file, from) => {
          if (file instanceof TFolder) for (const path of this.sync?.under(from) ?? []) this.sync?.rename(path, file.path + path.slice(from.length));
          else if (this.isNote(file.path) || this.isNote(from)) this.sync?.rename(from, file.path);
        }),
      );
      void this.restart();
    });
  }

  onunload() {
    this.sync?.stop();
  }

  /** The settings came from another device. */
  async onExternalSettingsChange() {
    await this.load_();
    await this.restart();
  }

  async save() {
    await this.saveData(this.settings);
  }

  async turn(on: boolean) {
    this.settings.on = on;
    await this.save();
    await this.restart();
  }

  /** Opens the page in the browser, which comes back to `connected`. */
  async connect() {
    const one = newTry(Date.now());
    const folders = this.app.vault
      .getRoot()
      .children.filter((child): child is TFolder => child instanceof TFolder)
      .map((folder) => folder.name)
      .sort((a, b) => a.localeCompare(b));

    this.keepTry(one);
    window.open(await pageOf(this.settings.platform, one, this.app.vault.getName(), folders));
  }

  /** Back from the browser, or opened from AiQL to connect. */
  private async connected(params: Record<string, string>) {
    if (!params.state) return this.showSettings();

    const one = this.keptTry();
    const back = codeOf(params, one, Date.now());

    if ("error" in back) {
      // Another try's answer leaves this one waiting for its own
      if (one && params.state === one.state) this.keepTry(null);
      new Notice(back.error);

      return;
    }
    this.keepTry(null);

    try {
      const linked = await swap(request, this.settings.address, back.code, one!);
      const exclude = [...new Set([...this.settings.exclude.split("\n").map((line) => line.trim()), ...excluded(linked.settings)])].filter(Boolean).join("\n");

      Object.assign(this.settings, { key: linked.secret, keyId: linked.api_key, workspace: linked.workspace, connection: linked.connection, connectionName: linked.name, exclude, on: true });
      await this.save();
      new Notice(`Connected to ${linked.name}`);
      this.showSettings();
      await this.restart();
    } catch (error) {
      new Notice(problem(error));
    }
  }

  /** Stops sending and gives the key up. What was sent stays in AiQL until the connection is disconnected there. */
  async disconnect() {
    const { address, key, keyId } = this.settings;

    Object.assign(this.settings, { key: "", keyId: "", workspace: "", connection: "", connectionName: "", on: false });
    await this.save();
    await this.restart();
    if (!keyId) return;

    try {
      await giveUp(request, address, key, keyId);
    } catch (error) {
      new Notice(`Disconnected here, but AiQL could not be told: ${problem(error)}. Disconnect it in AiQL too, under Connect.`);
    }
  }

  private showSettings() {
    // Not in Obsidian's own types, and there since its first versions
    const { setting } = this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } };

    setting?.open();
    setting?.openTabById(this.manifest.id);
    this.tab?.display();
  }

  // On this device only, never in the vault: a synced vault would carry the secret along
  private get tryKey() {
    return `aiql-connect:${(this.app as unknown as { appId?: string }).appId ?? this.app.vault.getName()}`;
  }

  private keepTry(one: Try | null) {
    if (one) window.localStorage.setItem(this.tryKey, JSON.stringify(one));
    else window.localStorage.removeItem(this.tryKey);
  }

  private keptTry(): Try | null {
    try {
      return JSON.parse(window.localStorage.getItem(this.tryKey) ?? "null") as Try | null;
    } catch {
      return null;
    }
  }

  async confirm() {
    await this.sync?.confirm();
  }

  async restart() {
    this.sync?.stop();
    this.sync = null;
    this.show({ state: "stopped" });

    const { on, key, connection } = this.settings;

    if (!on || !key || !connection) return;
    this.sync = new Sync(
      {
        paths: () => this.app.vault.getMarkdownFiles().map((file) => file.path),
        read: (path) => this.read(path),
        properties: (path) => this.app.metadataCache.getCache(path)?.frontmatter,
        resolve: (from) => (link) => this.app.metadataCache.getFirstLinkpathDest(getLinkpath(link), from)?.path ?? null,
      },
      this.api(),
      optionsOf(this.settings),
      {
        now: () => Date.now(),
        after: (ms, run) => {
          const timer = window.setTimeout(run, ms);

          return () => window.clearTimeout(timer);
        },
      },
      (status) => this.show(status),
    );
    await this.sync.start();
  }

  api(): Api {
    return api(request, this.settings);
  }

  private async load_() {
    this.settings = { ...DEFAULTS, ...((await this.loadData()) as Partial<Settings> | null) };
  }

  private show(status: Status) {
    this.bar?.setText(this.settings.on ? `AiQL: ${status.state === "confirm" ? "needs your answer, in its settings" : said(status)}` : "");
    this.tab?.follow();
  }

  private isNote(path: string) {
    return /\.md$/i.test(path);
  }

  private async read(path: string): Promise<Source | "unread" | null> {
    const file = this.app.vault.getAbstractFileByPath(path);

    if (!(file instanceof TFile)) return null;

    const cache = this.app.metadataCache.getFileCache(file);

    if (!cache && file.stat.size) return "unread";

    return {
      path,
      modified: file.stat.mtime,
      text: await this.app.vault.cachedRead(file),
      bodyAt: cache?.frontmatterPosition?.end.offset ?? 0,
      properties: { ...cache?.frontmatter },
      propertyLinks: (cache?.frontmatterLinks ?? []).map(({ key, link }) => ({ key, link })),
      links: [...(cache?.links ?? []), ...(cache?.embeds ?? [])].map(({ link, position }) => ({ link, at: position.start.offset })).sort((a, b) => a.at - b.at),
      tags: (cache?.tags ?? []).map(({ tag }) => tag),
    };
  }
}
