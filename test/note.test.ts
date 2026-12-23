import assert from "node:assert/strict";
import { test } from "node:test";

import { contentOf, toItem, wanted } from "../src/note";
import { MemoryVault, OPTIONS, parse } from "./vault";

const vault = new MemoryVault({
  "Clients/Acme.md": "---\ntype: client\n---\nAnvils.",
  "People/Sara.md": "",
  "Journal/Private.md": "---\naiql: false\n---\n",
  "Meetings/Kickoff.md": `---
type: "[[Meeting]]"
client: "[[Acme|the client]]"
attendees: ["[[Sara]]", "[[Omar]]", "a guest"]
date: 2026-12-22
size: 4
tags: ["project/alpha"]
aliases: ["First call"]
cssclasses: wide
---
# Kickoff
Follow up on [[Pricing#Tiers]] with [[Acme]] #urgent
![[photo.png]] and [[#Kickoff]] and [[Private]]`,
});
const item = (path: string, options = OPTIONS) =>
  toItem(parse(path, vault.files.get(path)!), `note:${path}`, vault.resolve(), (to) => (wanted(to, vault.properties(to), options) ? `note:${to}` : null), options);

test("what was written explicitly is mapped as it is", async () => {
  const kickoff = await item("Meetings/Kickoff.md");

  assert.equal(kickoff["@type"], "Meeting");
  assert.equal(kickoff.name, "Kickoff");
  assert.deepEqual(kickoff.properties, { attendees: ["a guest"], date: "2026-12-22", size: 4 });
  assert.deepEqual(kickoff.tags, ["project/alpha", "urgent"]);
  assert.deepEqual(kickoff.aliases, ["First call"]);
  assert.deepEqual(kickoff.links, [
    { rel: "client", to: "note:Clients/Acme.md" },
    { rel: "attendees", to: "note:People/Sara.md" },
    { rel: "attendees", toName: "Omar" },
    { rel: "linksTo", toName: "Pricing", context: "Follow up on [[Pricing#Tiers]] with [[Acme]] #urgent" },
    { rel: "linksTo", to: "note:Clients/Acme.md", context: "Follow up on [[Pricing#Tiers]] with [[Acme]] #urgent" },
    // Kept out itself: only the name the link has
    { rel: "linksTo", toName: "Private", context: "![[photo.png]] and [[#Kickoff]] and [[Private]]" },
  ]);
  assert.ok(kickoff.text!.startsWith("# Kickoff"));
});

test("a note without a type takes its folder's, the deepest, or its tag's", async () => {
  const typed = { ...OPTIONS, folderTypes: { People: "Person", "/People/": "Contact" }, tagTypes: { "#urgent": "Task" } };

  assert.equal((await item("People/Sara.md"))["@type"], undefined);
  assert.equal((await item("People/Sara.md", typed))["@type"], "Person");
  assert.equal((await item("Meetings/Kickoff.md", typed))["@type"], "Meeting");
});

test("structure only sends no text at all", async () => {
  const kickoff = await item("Meetings/Kickoff.md", { ...OPTIONS, structureOnly: true });

  assert.equal(kickoff.text, null);
  assert.ok(!JSON.stringify(kickoff).includes("Follow up"));
});

test("the version changes with anything sent, its content part only with the note", async () => {
  const one = await item("Clients/Acme.md");
  const source = parse("Clients/Acme.md", vault.files.get("Clients/Acme.md")!, 99);
  const touched = await toItem(source, "note:Clients/Acme.md", vault.resolve(), () => null, OPTIONS);
  const moved = await toItem({ ...source, path: "Old/Acme.md" }, "note:Clients/Acme.md", vault.resolve(), () => null, OPTIONS);

  assert.equal(touched.version, one.version, "touched, not changed");
  assert.notEqual(moved.version, one.version);
  assert.equal(contentOf(moved.version), contentOf(one.version));
});

test("folders and aiql: false keep a note out", () => {
  assert.ok(wanted("Work/a.md", {}, { ...OPTIONS, include: ["/Work/"] }));
  assert.ok(!wanted("Workshop/a.md", {}, { ...OPTIONS, include: ["Work"] }));
  assert.ok(!wanted("Work/Old/a.md", {}, { ...OPTIONS, include: ["Work"], exclude: ["Work/Old"] }));
  assert.ok(!wanted("a.md", { aiql: false }, OPTIONS));
});
