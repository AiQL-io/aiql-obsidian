import { type App, Notice, PluginSettingTab, Setting } from "obsidian";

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

export class AiqlSettingTab extends PluginSettingTab {
  private collectors: Collector[] | null = null;
  private changed = false;
  private byHand = false;
  private sending: Setting | null = null;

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

  display() {
    const { containerEl: el, plugin } = this;
    const { settings } = plugin;
    const set = async <K extends keyof Settings>(key: K, value: Settings[K]) => {
      settings[key] = value;
      this.changed = true;
      await plugin.save();
    };

    el.empty();
    this.sending = null;

    const connected = Boolean(settings.key && settings.connection);

    if (!connected) {
      new Setting(el)
        .setName("Connect to AiQL")
        .setDesc("Opens your browser. Sign in, choose where your notes go and which folders to send, and come back here. Nothing is sent before that.")
        .addButton((button) =>
          button
            .setButtonText("Connect to AiQL")
            .setCta()
            .onClick(() => void plugin.connect()),
        );
      this.advanced(el, set);

      return;
    }

    new Setting(el)
      .setName(`Connected to ${settings.connectionName || settings.connection}`)
      .setDesc("Everyone in its workspace can see what is sent.")
      .addButton((button) =>
        button.setButtonText("Disconnect").onClick(async () => {
          this.changed = false;
          await plugin.disconnect();
          this.display();
        }),
      );

    const state = (this.sending = new Setting(el)).setName("Sending").setDesc(said(plugin.status));

    if (plugin.status.state === "confirm") {
      state.addButton((button) =>
        button
          .setButtonText("Remove them")
          .setWarning()
          .onClick(() => void plugin.confirm()),
      );
    }
    state.addButton((button) =>
      button
        .setButtonText(settings.on ? "Stop" : "Start")
        .setCta()
        .onClick(async () => {
          this.changed = false;
          await plugin.turn(!settings.on);
          this.display();
        }),
    );
    if (settings.on && plugin.status.state === "failed") state.addButton((button) => button.setButtonText("Try again").onClick(() => void plugin.restart()));

    const refused = [...plugin.refused];

    if (refused.length) {
      const list = new Setting(el).setName(`Not taken: ${plural(refused.length)}`).descEl;

      for (const [path, why] of refused.slice(0, 10)) list.createDiv({ text: `${path}: ${why}` });
    }

    const area = (name: string, desc: string, key: "include" | "exclude" | "folderTypes" | "tagTypes", placeholder: string) =>
      new Setting(el)
        .setName(name)
        .setDesc(desc)
        .addTextArea((text) => text.setPlaceholder(placeholder).setValue(settings[key]).onChange((value) => void set(key, value)));

    new Setting(el).setName("What is sent").setHeading();
    area("Only these folders", "One a line. Empty: the whole vault.", "include", "Work");
    area("Never these folders", "One a line. A note with “aiql: false” in its properties is never sent either.", "exclude", "Journal\nTemplates");
    new Setting(el)
      .setName("Structure only")
      .setDesc("Send titles, folders, properties, tags and links, and none of the text.")
      .addToggle((toggle) => toggle.setValue(settings.structureOnly).onChange((value) => void set("structureOnly", value)));

    new Setting(el).setName("What notes are").setHeading();
    new Setting(el)
      .setName("Type property")
      .setDesc("The property that says what a note is, such as “type: client”.")
      .addText((text) => text.setPlaceholder("type").setValue(settings.typeProperty).onChange((value) => void set("typeProperty", value)));
    area("Types by folder", "For notes without that property. One a line.", "folderTypes", "Clients = Client");
    area("Types by tag", "One a line.", "tagTypes", "#meeting = Meeting");
    this.advanced(el, set);
  }

  /** The status as it changes, while the page is open. */
  follow() {
    this.sending?.setDesc(said(this.plugin.status));
  }

  /** A key and a connection put in by hand, and other addresses. */
  private advanced(el: HTMLElement, set: <K extends keyof Settings>(key: K, value: Settings[K]) => Promise<void>) {
    const { plugin } = this;
    const { settings } = plugin;

    new Setting(el)
      .setName("Advanced")
      .setHeading()
      .addToggle((toggle) =>
        toggle.setValue(this.byHand).onChange((value) => {
          this.byHand = value;
          this.display();
        }),
      );
    if (!this.byHand) return;
    new Setting(el)
      .setName("API key")
      .setDesc("From AiQL: your account menu, API keys. Use one that only works for this workspace. It is kept in this plugin’s data.json inside your vault, so syncing the vault copies it.")
      .addText((text) => {
        text.inputEl.type = "password";
        text.setPlaceholder("aiql_sk_…").setValue(settings.key).onChange((value) => {
          // Another key than the one connecting gave: disconnecting has nothing to give up
          settings.keyId = "";
          void set("key", value.trim());
        });
      });
    new Setting(el)
      .setName("Workspace")
      .setDesc("Its id. Not needed when the key is for one workspace.")
      .addText((text) => text.setPlaceholder("k3f9x2ab").setValue(settings.workspace).onChange((value) => void set("workspace", value.trim())));
    new Setting(el)
      .setName("Send to")
      .setDesc("The Obsidian connection you made in AiQL, under Connect. Everyone in its workspace can see what is sent.")
      .addDropdown((dropdown) => {
        const known = this.collectors ?? (settings.connection ? [{ id: settings.connection, name: settings.connectionName || settings.connection }] : []);

        dropdown.addOption("", known.length ? "Choose…" : "Load the list first");
        for (const one of known) dropdown.addOption(one.id, one.name);
        dropdown.setValue(settings.connection).onChange(async (id) => {
          settings.connectionName = known.find((one) => one.id === id)?.name ?? "";
          await set("connection", id);
          this.display();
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
          this.display();
        }),
      );
    new Setting(el).setName("Platform address").addText((text) => text.setValue(settings.platform).onChange((value) => void set("platform", value.trim() || DEFAULTS.platform)));
    new Setting(el).setName("API address").addText((text) => text.setValue(settings.address).onChange((value) => void set("address", value.trim() || DEFAULTS.address)));
  }
}
