import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { ApiError, type Request } from "../src/api";
import { codeOf, excluded, giveUp, newTry, pageOf, swap } from "../src/link";

const HOUR = 60 * 60_000;
const base64 = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("base64");

test("the page is told the vault and its folders after the #, and only a digest of the secret", async () => {
  const one = newTry(0, base64);
  const page = new URL(await pageOf("https://platform.aiql.io/", one, "My vault & co", ["Work", "C++ notes"], base64));
  const asked = new URLSearchParams(page.hash.slice(1));

  assert.equal(page.origin + page.pathname + page.search, "https://platform.aiql.io/link/obsidian");
  assert.equal(asked.get("challenge"), createHash("sha256").update(one.verifier).digest("base64url"));
  assert.equal(asked.get("state"), one.state);
  assert.equal(asked.get("name"), "My vault & co");
  assert.deepEqual(asked.getAll("folder"), ["Work", "C++ notes"]);
  assert.ok(!page.href.includes(one.verifier));
  assert.ok(one.verifier.length >= 43 && one.verifier.length <= 128);
  assert.notEqual(newTry(0, base64).verifier, one.verifier);
});

test("only this try's answer is taken", () => {
  const one = newTry(0, base64);

  assert.deepEqual(codeOf({ state: one.state, code: "c" }, one, 1000), { code: "c" });
  for (const [params, kept, now] of [
    [{ state: "another", code: "c" }, one, 0],
    [{ code: "c" }, one, 0],
    [{ state: one.state, code: "c" }, null, 0],
    [{ state: one.state, error: "cancelled" }, one, 0],
    [{ state: one.state, code: "c" }, one, HOUR + 1],
    [{ state: one.state }, one, 0],
  ] as const)
    assert.ok("error" in codeOf(params as Record<string, string>, kept, now));
});

test("the code and the secret become a key, which is given up on disconnecting", async () => {
  const sent: Parameters<Request>[0][] = [];
  const answering =
    (status: number, body: unknown): Request =>
    async (request) => {
      sent.push(request);

      return { status, headers: {}, text: JSON.stringify(body) };
    };
  const one = newTry(0, base64);
  const linked = { secret: "aiql_sk_x", api_key: "key_1", workspace: "w", connection: "conn_1", name: "My vault", settings: { exclude: ["Journal", 3] } };

  assert.deepEqual(await swap(answering(201, linked), "https://api.aiql.io/v2/", "c", one), linked);
  assert.equal(sent[0]!.url, "https://api.aiql.io/v2/connect/token");
  assert.deepEqual(JSON.parse(sent[0]!.body!), { code: "c", verifier: one.verifier });
  assert.equal(sent[0]!.headers.Authorization, undefined);
  assert.deepEqual(excluded(linked.settings), ["Journal"]);
  await assert.rejects(swap(answering(400, { error: { message: "used" } }), "https://api.aiql.io/v2", "c", one), /used/);
  await assert.rejects(swap(answering(201, linked), "http://api.aiql.io/v2", "c", one), ApiError);

  await giveUp(answering(200, { deleted: true }), "https://api.aiql.io/v2", "aiql_sk_x", "key_1");
  assert.equal(`${sent.at(-1)!.method} ${sent.at(-1)!.url}`, "DELETE https://api.aiql.io/v2/api_keys/key_1");
  await giveUp(answering(401, { error: { message: "revoked" } }), "https://api.aiql.io/v2", "k", "key_1");
  await assert.rejects(giveUp(answering(500, {}), "https://api.aiql.io/v2", "k", "key_1"));
});
