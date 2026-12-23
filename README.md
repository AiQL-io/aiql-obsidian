# AiQL for Obsidian

Sends your notes to an [AiQL](https://aiql.tech) workspace as you write, so you can ask questions across them, together
with the other sources connected there. It reads your notes and never changes them.

What you wrote explicitly is understood as you wrote it:

| In your vault | In AiQL |
|---|---|
| `type: client` in a note's properties, or a folder or tag you map to a type | The note is a client |
| Other properties | Its fields |
| `client: "[[Acme]]"` in the properties | A relationship named `client` |
| `[[Acme]]` in the text | A link, with the sentence around it |
| Tags and aliases | Its tags and other names |

## Connect

1. Turn the plugin on, open its settings and press **Connect to AiQL**. Your browser opens.
2. Sign in, choose a workspace and the folders to send, and press **Connect**.
3. Obsidian opens again and starts sending. After that, changes go a few seconds after you stop typing.

Nothing is sent before you connect.

## What you should know first

- **An [AiQL](https://aiql.tech) account is required.** AiQL is a commercial service, and using it may need a paid plan. Learn more at [aiql.tech](https://aiql.tech).
- **Network use.** The plugin talks to two AiQL addresses and no others, unless you change them under **Advanced**:
  - `https://api.aiql.io` receives your notes, and lists what it already has so that only changes are sent.
  - `https://platform.aiql.io` is the page your browser opens to connect.
- **What is sent.** For each note: its name, path, time of change, properties, aliases, tags, links and text. Attachments
  and canvases are not sent.
- **Who can see it.** Everyone in the AiQL workspace you choose. Give a personal vault a workspace of its own.
- **No telemetry** is collected by the plugin. How AiQL handles what it receives: [privacy policy](https://aiql.tech/privacy).

## Choosing what is sent

In the plugin's settings:

- **Only these folders** and **Never these folders**.
- **Structure only** sends titles, folders, properties, tags and links, and none of the text.
- A note with `aiql: false` in its properties is never sent, and is removed from AiQL if it was. Another note's link to it
  still carries its name.

## Disconnecting

**Disconnect** in the settings stops sending and ends the plugin's key. Notes already sent stay in AiQL until you
disconnect the vault there too, under Connect.

The key can only be used for that one connection. It is kept in the plugin's `data.json` inside your vault, so syncing
the vault copies it.

## Development

`npm ci`, then `npm test` and `npm run build`, which writes `main.js`. To try it, copy `main.js` and `manifest.json` to
`<vault>/.obsidian/plugins/aiql/`.

To release: set the same version in `manifest.json`, `package.json` and `versions.json`, and push a tag of that version
(`1.0.1`, without a `v`). GitHub Actions tests it, builds it and publishes the release.

[MIT licence](LICENSE)
