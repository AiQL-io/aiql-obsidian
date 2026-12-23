import { type App, Notice, PluginSettingTab, type Setting, type SettingDefinition, type SettingDefinitionItem } from "obsidian";

import type { Collector } from "./api";
import type AiqlPlugin from "./main";
import type { Options } from "./note";
import type { Status } from "./sync";

export type Settings = {
  address: string;
  /** Where the page to connect is */
  platform: string;
  key: string;
  /** The key's id, when it came from connecting in one click: disconnecting gives it up */
  keyId: string;
  workspace: string;
  connection: string;
  connectionName: string;
  typeProperty: string;
  include: string;
  exclude: string;
  folderTypes: string;
  tagTypes: string;
  structureOnly: boolean;
  /** Nothing is sent until the person starts it */
  on: boolean;
};

export const DEFAULTS: Settings = {
  address: "https://api.aiql.io/v2",
  platform: "https://platform.aiql.io",
  key: "",
  keyId: "",
  workspace: "",
  connection: "",
  connectionName: "",
  typeProperty: "type",
  include: "",
  exclude: "",
  folderTypes: "",
  tagTypes: "",
  structureOnly: false,
  on: false,
};

const lines = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

/** `Clients = Client`, a line each. */
export function pairs(text: string) {
  return Object.fromEntries(
    lines(text).flatMap((line) => {
      const at = line.lastIndexOf("=");
      const [from, to] = [line.slice(0, at).trim(), line.slice(at + 1).trim()];

      return at > 0 && from && to ? [[from, to]] : [];
    }),
  );
}

export function optionsOf(settings: Settings): Options {
  return {
    typeProperty: settings.typeProperty.trim() || "type",
    folderTypes: pairs(settings.folderTypes),
    tagTypes: pairs(settings.tagTypes),
    include: lines(settings.include),
    exclude: lines(settings.exclude),
    structureOnly: settings.structureOnly,
  };
}

const plural = (n: number) => `${n.toLocaleString()} ${n === 1 ? "note" : "notes"}`;

export function said(status: Status) {
  switch (status.state) {
    case "stopped":
      return "Not sending";
    case "comparing":
      return "Comparing with what AiQL has…";
    case "sending":
      return `Sending, ${plural(status.left)} left`;
    case "current":
      return `Up to date: ${plural(status.notes)}`;
    case "waiting":
      return `${status.message}. Trying again by itself`;
    case "failed":
      return `Stopped: ${status.message}`;
    case "confirm":
      return `This would remove ${plural(status.removes)} of ${status.notes.toLocaleString()} from AiQL. Is this the right vault, and are the folders right?`;
  }
}

type Key = keyof Settings;

const area = (name: string, desc: string, key: Key, placeholder: string): SettingDefinition<Key> => ({ name, desc, control: { type: "textarea", key, placeholder, rows: 3 } });

export class AiqlSettingTab extends PluginSettingTab {
  private collectors: Collector[] | null = null;
  private changed = false;
  private sending: Setting | null = null;
  private shown: Status["state"] | null = null;
  private notTaken: Setting | null = null;

  constructor(
    app: App,
    private readonly plugin: AiqlPlugin,
  ) {
    super(app, plugin);
  }

  /** What was changed applies once the settings are closed, not on every letter. */
  hide() {
    if (this.changed) void this.plugin.restart();
    this.changed = false;
  }

  async setControlValue(key: string, value: unknown) {
    const said = typeof value === "string" && ["workspace", "platform", "address"].includes(key) ? value.trim() : value;

    Object.assign(this.plugin.settings, { [key]: said === "" && (key === "platform" || key === "address") ? DEFAULTS[key] : said });
    this.changed = true;
    await this.plugin.save();
  }

  getSettingDefinitions(): SettingDefinitionItem<Key>[] {
    const { settings } = this.plugin;

    if (!settings.key || !settings.connection)
      return [
        {
          name: "Connect your vault",
          desc: "Opens your browser. Sign in, choose where your notes go and which folders to send, and come back here. Nothing is sent before that.",
          render: (setting) => {
            setting.addButton((button) =>
              button
                .setButtonText("Connect to AiQL")
                .setCta()
                .onClick(() => void this.plugin.connect()),
            );
          },
        },
        this.advanced(),
      ];

    return [
      {
        name: `Connected to ${settings.connectionName || settings.connection}`,
        desc: "Everyone in its workspace can see what is sent.",
        render: (setting) => {
          setting.addButton((button) =>
            button.setButtonText("Disconnect").onClick(async () => {
              this.changed = false;
              await this.plugin.disconnect();
              this.update();
            }),
          );
        },
      },
      { name: "Sending", render: (setting) => this.state(setting) },
      { name: "Not taken", visible: () => this.plugin.refused.size > 0, render: (setting) => this.refused(setting) },
      {
        type: "group",
        heading: "What is sent",
        items: [
          area("Only these folders", "One a line. Empty: the whole vault.", "include", "Work"),
          area("Never these folders", "One a line. A note with “aiql: false” in its properties is never sent either.", "exclude", "Journal\nTemplates"),
          { name: "Structure only", desc: "Send titles, folders, properties, tags and links, and none of the text.", control: { type: "toggle", key: "structureOnly" } },
        ],
      },
      {
        type: "group",
        heading: "What notes are",
        items: [
          { name: "Type property", desc: "The property that says what a note is, such as “type: client”.", control: { type: "text", key: "typeProperty", placeholder: "type" } },
          area("Types by folder", "For notes without that property. One a line.", "folderTypes", "Clients = Client"),
          area("Types by tag", "One a line.", "tagTypes", "#meeting = Meeting"),
        ],
      },
      this.advanced(),
    ];
  }

  /** The status as it changes, while the page is open. */
  follow() {
    const { state } = this.plugin.status;
    const asks = (one: Status["state"] | null) => one === "confirm" || one === "failed";

    if (!this.sending) return;
    // Those two come with a button of their own
    if (asks(state) !== asks(this.shown) || (asks(state) && state !== this.shown)) this.update();
    else {
      this.sending.setDesc(said(this.plugin.status));
      this.fillRefused();
    }
    this.refreshDomState();
  }

  private state(setting: Setting) {
    const { plugin } = this;
    const { state } = plugin.status;

    this.sending = setting.setDesc(said(plugin.status));
    this.shown = state;
    if (state === "confirm")
      setting.addButton((button) =>
        button
          .setButtonText("Remove them")
          .setDestructive()
          .onClick(() => void plugin.confirm()),
      );
    if (plugin.settings.on && state === "failed") setting.addButton((button) => button.setButtonText("Try again").onClick(() => void plugin.restart()));
    setting.addButton((button) =>
      button
        .setButtonText(plugin.settings.on ? "Stop" : "Start")
        .setCta()
        .onClick(async () => {
          this.changed = false;
          await plugin.turn(!plugin.settings.on);
          this.update();
        }),
    );

    return () => {
      if (this.sending === setting) this.sending = null;
    };
  }

  private refused(setting: Setting) {
    this.notTaken = setting;
    this.fillRefused();

    return () => {
      if (this.notTaken === setting) this.notTaken = null;
    };
  }

  private fillRefused() {
    const refused = [...this.plugin.refused];
    const setting = this.notTaken;

    if (!setting) return;
    setting.descEl.empty();
    setting.setName(`Not taken: ${plural(refused.length)}`);
    for (const [path, why] of refused.slice(0, 10)) setting.descEl.createDiv({ text: `${path}: ${why}` });
  }

  /** A key and a connection put in by hand, and other addresses. */
  private advanced(): SettingDefinitionItem<Key> {
    const { plugin } = this;
    const { settings } = plugin;

    return {
      type: "page",
      name: "Advanced",
      desc: "Connect with an API key, or to other addresses.",
      items: [
        {
          name: "API key",
          desc: "From AiQL: your account menu, API keys. Use one that only works for this workspace. It is kept in this plugin’s data.json inside your vault, so syncing the vault copies it.",
          render: (setting) => {
            setting.addText((text) => {
              text.inputEl.type = "password";
              text
                .setPlaceholder("aiql_sk_…")
                .setValue(settings.key)
                .onChange((value) => {
                  // Another key than the one connecting gave: disconnecting has nothing to give up
                  settings.keyId = "";
                  void this.setControlValue("key", value.trim());
                });
            });
          },
        },
        { name: "Workspace", desc: "Its id. Not needed when the key is for one workspace.", control: { type: "text", key: "workspace", placeholder: "k3f9x2ab" } },
        { name: "Send to", desc: "The Obsidian connection you made in AiQL, under Connect. Everyone in its workspace can see what is sent.", render: (setting) => this.connections(setting) },
        { name: "Platform address", control: { type: "text", key: "platform" } },
        { name: "API address", control: { type: "text", key: "address" } },
      ],
    };
  }

  private connections(setting: Setting) {
    const { plugin } = this;
    const { settings } = plugin;
    const known = this.collectors ?? (settings.connection ? [{ id: settings.connection, name: settings.connectionName || settings.connection }] : []);

    setting
      .addDropdown((dropdown) => {
        dropdown.addOption("", known.length ? "Choose…" : "Load the list first");
        for (const one of known) dropdown.addOption(one.id, one.name);
        dropdown.setValue(settings.connection).onChange(async (id) => {
          settings.connectionName = known.find((one) => one.id === id)?.name ?? "";
          await this.setControlValue("connection", id);
          this.update();
        });
      })
      .addButton((button) =>
        button.setButtonText("Load").onClick(async () => {
          try {
            this.collectors = await plugin.api().collectors();
            if (!this.collectors.length) new Notice("This workspace has no Obsidian connection yet. Make one in AiQL, under Connect.");
          } catch (error) {
            new Notice(error instanceof Error ? error.message : String(error));
          }
          this.update();
        }),
      );
  }
}
