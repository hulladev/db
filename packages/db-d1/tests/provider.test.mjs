import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Miniflare } from "miniflare";

function events(response) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  return {
    async read() {
      while (!buffer.includes("\n\n")) {
        const { done, value } = await reader.read();
        if (done) throw new Error("Stream ended before the next event");
        buffer += value;
      }
      const end = buffer.indexOf("\n\n");
      const event = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      assert.ok(event.startsWith("data: "));
      return JSON.parse(event.slice(6));
    },
    cancel: () => reader.cancel(),
  };
}

test("D1 mutations commit atomically, deduplicate retries and refresh live queries across Worker requests", { timeout: 20000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "hulla-d1-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const scriptPath = join(directory, "worker.mjs");
  execFileSync("bun", ["build", "tests/worker.ts", "--conditions=hulladb-source", "--target=browser", "--outfile", scriptPath]);
  const mf = new Miniflare({ modules: true, modulesRoot: directory, scriptPath, compatibilityDate: "2025-11-18", d1Databases: ["DB"] });
  t.after(() => mf.dispose());
  const call = path => mf.dispatchFetch("http://worker" + path);
  assert.equal((await call("/init")).status, 200);
  assert.equal((await call("/init")).status, 200);
  assert.deepEqual((await Promise.all([call("/empty"), call("/empty")])).map(r => r.status), [200, 200]);
  assert.equal((await call("/empty-conflict")).status, 409);
  assert.deepEqual(await (await call("/live-budget")).json(), { code: "live_reconnect" });
  const receipt = await (await call("/receipt")).json();
  assert.ok(Math.abs(receipt.created_at - Date.now() / 1000) < 10);
  assert.deepEqual(await (await call("/list")).json(), { revision: "0", prices: [] });
  const responses = await Promise.all([call("/seed"), call("/seed")]);
  assert.deepEqual(responses.map(r => r.status), [200, 200]);
  assert.equal((await call("/conflict")).status, 409);
  assert.equal((await call("/rollback")).status, 409);
  assert.deepEqual(await (await call("/list")).json(), { revision: "1", prices: ["9223372036854775807"] });
  const reader = events(await call("/watch"));
  try {
    assert.deepEqual(await reader.read(), ["9223372036854775807"]);
    assert.equal((await call("/update")).status, 200);
    assert.deepEqual(await reader.read(), ["21", "31"]);
  } finally { await reader.cancel(); }
  assert.deepEqual(await (await call("/list")).json(), { revision: "2", prices: ["21", "31"] });
  assert.deepEqual(await (await call("/page")).json(), [{ price: "31" }]);
  const reconnected = events(await call("/watch"));
  try {
    assert.deepEqual(await reconnected.read(), ["21", "31"]);
  } finally { await reconnected.cancel(); }
  assert.equal((await call("/attach")).status, 200);
  const pair = events(await call("/watch-pair"));
  try {
    const initial = [await pair.read(), await pair.read()];
    assert.deepEqual(initial.map(event => event.labels), [["attached"], ["attached"]]);
    assert.equal((await call("/audit")).status, 200);
    assert.equal((await call("/change-price")).status, 200);
    await new Promise(resolve => setTimeout(resolve, 125));
    assert.equal((await call("/cascade")).status, 200);
    const changed = [await pair.read(), await pair.read()];
    assert.deepEqual(changed.map(event => event.labels), [[], []]);
    assert.equal(changed[0].polls, changed[1].polls);
    assert.equal(changed[1].snapshots, 4);
    const retired = [await pair.read(), await pair.read()];
    assert.deepEqual(retired.map(event => event.error), ["live_reconnect", "live_reconnect"]);
    assert.equal(retired[1].polls + retired[1].snapshots, 32);
  } finally { await pair.cancel(); }
});
