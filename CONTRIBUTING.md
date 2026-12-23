# Contributing

Found a bug or missing something? [Open an issue](https://github.com/AiQL-io/aiql-obsidian/issues). Say which version of
the plugin and of Obsidian you use, and what you expected. Leave out your key and the text of private notes.

## Changing the code

You need Node.js 24.

1. `npm ci`
2. `npm test` runs the tests, on a vault in memory.
3. `npm run build` checks the types and writes `main.js`.
4. To try it, copy `main.js` and `manifest.json` to `<vault>/.obsidian/plugins/aiql/`. Use a vault made for testing.

Then open a pull request that says what changes for the person using the plugin. A few things to keep:

- The plugin reads notes and never changes them.
- Nothing is sent before the person connects, and only to the two addresses in the README.
- No telemetry, and no packages in `main.js`.

## Releasing

Set the same version in `manifest.json` and `package.json`, add it to `versions.json` with the oldest Obsidian it runs on,
and push a tag of that version (such as `1.0.1`, without a `v`). GitHub Actions tests it, builds it and publishes the release.
