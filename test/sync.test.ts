import assert from "node:assert/strict";
import { test } from "node:test";

import { api, ApiError } from "../src/api";
import { Sync } from "../src/sync";
import { MemoryCollector, MemoryVault, OPTIONS, TestClock } from "./vault";

const files = { "a.md": "One [[b]]", "b.md": "Two", "c.md": "---\naiql: false\n---\nNo" };

function setup(of: Record<string, string> = files, collector = new MemoryCollector(), options = OPTIONS) {
  const vault = new MemoryVault(of);
  const clock = new TestClock();
  const sync = new Sync(vault, collector, options, clock);

  clock.busy = () => sync["running"];

  return { vault, collector, clock, sync };
}

const until = (sync: Sync) => (sync.status.state === "waiting" ? sync.status.until : null);
const paths = (collector: MemoryCollector) => [...collector.items.values()].map((item) => item.path).sort();

test("the first start sends the vault, and the next one nothing", async () => {
  const { collector, sync } = setup();

  await sync.start();
  assert.deepEqual(paths(collector), ["a.md", "b.md"]);
  assert.equal(sync.status.state, "current");

  await setup(files, collector).sync.start();
  assert.equal(collector.pushes.length, 1);
});

test("changes wait until a note is quiet, then go together", async () => {
  const { vault, collector, clock, sync } = setup();

  await sync.start();
  for (const text of ["Tw", "Two!", "Two!!"]) {
    vault.files.set("b.md", text);
    sync.touch("b.md");
    await clock.pass(6_000);
  }
  assert.equal(collector.pushes.length, 1, "still being written");
  await clock.pass(10_000);
  assert.equal(collector.pushes.length, 2);
  assert.deepEqual(
    collector.pushes[1]!.map((one) => "text" in one && one.text),
    ["Two!!"],
  );
});

test("a rename keeps the id, a note kept out or deleted is removed", async () => {
  const { vault, collector, clock, sync } = setup();

  await sync.start();
  const id = [...collector.items.values()].find((item) => item.path === "b.md")!.id;

  vault.move("b.md", "Sub/z.md");
  sync.rename("b.md", "Sub/z.md");
  // A new note where it was is another note
  vault.files.set("b.md", "New");
  sync.touch("b.md");
  vault.files.set("a.md", "---\naiql: false\n---\n");
  sync.touch("a.md");
  await clock.pass(11_000);
  assert.deepEqual(paths(collector), ["Sub/z.md", "b.md"]);
  assert.equal(collector.items.get(id)!.path, "Sub/z.md");

  vault.files.delete("b.md");
  sync.touch("b.md");
  await clock.pass(11_000);
  assert.deepEqual(paths(collector), ["Sub/z.md"]);
});

test("what happened while it was closed is caught up with, moves included", async () => {
  const { collector, sync } = setup({ "a.md": "One", "b.md": "Two", "same1.md": "Same", "same2.md": "Same", "gone.md": "Gone" });

  await sync.start();
  const id = [...collector.items.values()].find((item) => item.path === "b.md")!.id;

  await setup({ "a.md": "One, edited", "Sub/b2.md": "Two", "x1.md": "Same", "x2.md": "Same" }, collector).sync.start();
  assert.deepEqual(paths(collector), ["Sub/b2.md", "a.md", "x1.md", "x2.md"]);
  assert.equal(collector.items.get(id)!.path, "Sub/b2.md");
});

test("emptying a collector is asked about first", async () => {
  const many = Object.fromEntries(Array.from({ length: 60 }, (_, n) => [`${n}.md`, `Note ${n}`]));
  const { collector, sync } = setup(many);

  await sync.start();
  const other = setup({ "other.md": "Another vault" }, collector);

  await other.sync.start();
  assert.deepEqual(other.sync.status, { state: "confirm", removes: 60, notes: 60 });
  other.sync.touch("other.md");
  await other.clock.pass(60_000);
  assert.equal(collector.items.size, 60, "nothing goes until the person says so");
  await other.sync.confirm();
  assert.deepEqual(paths(collector), ["other.md"]);
});

test("a note Obsidian hasn't read yet is neither sent nor removed", async () => {
  const { collector, sync } = setup();

  await sync.start();
  const later = setup({ ...files, "a.md": "Changed" }, collector);

  later.vault.unread.add("a.md");
  await later.sync.start();
  assert.deepEqual(paths(collector), ["a.md", "b.md"]);
  later.vault.unread.delete("a.md");
  later.sync.touch("a.md");
  await later.clock.pass(11_000);
  assert.ok([...collector.items.values()].some((item) => "text" in item.sent && item.sent.text === "Changed"));
});

test("a failure that may pass is tried again, longer each time; one that won't stops", async () => {
  const { vault, collector, clock, sync } = setup();

  collector.fail = new ApiError("AiQL could not be reached", 0);
  await sync.start();
  assert.equal(sync.status.state, "waiting");
  await clock.pass(5_000);
  assert.equal(until(sync), clock.now() + 15_000);
  collector.fail = null;
  await clock.pass(15_000);
  assert.equal(sync.status.state, "current");

  // Kept, and sent once it works again
  collector.fail = new ApiError("Slow down", 429, 90);
  vault.files.set("a.md", "Edited");
  sync.touch("a.md");
  await clock.pass(10_000);
  assert.equal(until(sync), clock.now() + 90_000);
  collector.fail = null;
  await clock.pass(90_000);
  assert.equal(collector.pushes.at(-1)!.length, 1);

  collector.fail = new ApiError("This key was revoked", 401);
  sync.touch("a.md");
  vault.files.set("a.md", "Again");
  await clock.pass(10_000);
  assert.deepEqual(sync.status, { state: "failed", message: "This key was revoked" });
});

test("one refused note doesn't hold the others back", async () => {
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, n) => [`${n}.md`, `Note ${n}`]));
  const { collector, sync } = setup(many);

  collector.refuse = (one) => "path" in one && one.path === "17.md";
  await sync.start();
  assert.equal(collector.items.size, 29);
  assert.deepEqual([...sync.refused.keys()], ["17.md"]);
});

test("a push stays within what AiQL takes", async () => {
  const big = Object.fromEntries(Array.from({ length: 450 }, (_, n) => [`${n}.md`, n < 5 ? "x".repeat(900_000) + n : `Note ${n}`]));
  const { collector, sync } = setup(big);

  await sync.start();
  assert.equal(collector.items.size, 450);
  for (const push of collector.pushes) assert.ok(push.length <= 200 && JSON.stringify({ items: push }).length < 4_000_000);
});

test("requests carry the key and the workspace, and pages are followed", async () => {
  const asked: { url: string; headers: Record<string, string> }[] = [];
  const client = api(
    async (request) => {
      asked.push(request);

      return request.url.includes("cursor=")
        ? { status: 200, headers: {}, text: '{"data":[{"id":"conn_2","name":"Vault","provider":"collector"}],"next_cursor":null}' }
        : { status: 200, headers: {}, text: '{"data":[{"id":"conn_1","name":"DB","provider":"postgresql"}],"next_cursor":"n x"}' };
    },
    { address: "https://api.example.com/v2/", key: " k ", workspace: "w1", connection: "conn_2" },
  );

  assert.deepEqual(await client.collectors(), [{ id: "conn_2", name: "Vault" }]);
  assert.equal(asked[1]!.url, "https://api.example.com/v2/connections?limit=100&cursor=n%20x");
  assert.deepEqual(asked[0]!.headers, { Authorization: "Bearer k", "AiQL-Workspace": "w1" });

  const failing = api(async () => ({ status: 403, headers: {}, text: '{"error":{"message":"Your key can\'t write"}}' }), { address: "https://a.example", key: "k", workspace: "", connection: "c" });

  await assert.rejects(failing.push([]), (error: ApiError) => error.message === "Your key can't write" && !error.retry && !error.bad);

  const plain = api(async () => assert.fail("the key would go unencrypted"), { address: "http://api.example.com", key: "k", workspace: "", connection: "c" });

  await assert.rejects(plain.held(), /https/);
});
