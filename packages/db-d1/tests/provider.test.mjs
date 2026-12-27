import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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

async function setupWorker(t, worker) {
  const directory = await mkdtemp(join(tmpdir(), "hulla-d1-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const scriptPath = join(directory, "worker.mjs");
  execFileSync("bun", ["build", worker, "--conditions=hulladb-source", "--target=browser", "--outfile", scriptPath]);
  const mf = new Miniflare({ modules: true, modulesRoot: directory, scriptPath, compatibilityDate: "2025-11-18", d1Databases: ["DB"] });
  t.after(() => mf.dispose());
  return { mf, call: path => mf.dispatchFetch("http://worker" + path) };
}

test("D1 mutations commit atomically, deduplicate retries and refresh live queries across Worker requests", { timeout: 20000 }, async t => {
  const { mf, call } = await setupWorker(t, "tests/worker.ts");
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
  const binding = await mf.getD1Database("DB");
  await binding.exec("CREATE TABLE access_policy (scope TEXT)");
  assert.equal((await call("/authorized")).status, 403);
  await binding.exec("INSERT INTO access_policy VALUES ('alpha')");
  const authorized = await call("/authorized");
  const data = authorized.body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    assert.equal((await data.read()).value, 'data: [{"price":"21"}]\n\n');
    // A changed scope retires an idle stream before any data for the next scope can be sent.
    await binding.exec("UPDATE access_policy SET scope='beta'");
    assert.equal((await data.read()).value, "event: access-revoked\ndata: null\n\n");
    assert.equal((await data.read()).done, true);
  } finally { await data.cancel(); }
  // Exercise an EventSource implementation across actual HTTP requests and clean EOF.
  const url = new URL("/authorized-reconnect", await mf.ready);
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-eventsource", "--input-type=module", "-e", `
      const source = new EventSource(process.argv[1]);
      let snapshots = 0;
      const timer = setTimeout(() => { source.close(); process.exitCode = 1; }, 12000);
      source.onmessage = event => {
        if (JSON.parse(event.data)[0].price !== "31") process.exit(1);
        if (++snapshots === 2) { clearTimeout(timer); source.close(); }
      };
    `, url.href], { stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", code => code === 0 ? resolve() : reject(new Error("EventSource reconnect failed")));
  });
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

test("owner and version predicates admit one writer without invalidating missed writes", async t => {
  const { call } = await setupWorker(t, "tests/worker.ts");
  const json = async path => (await call(path)).json();
  await call("/init");
  const entry = await json("/entry");
  assert.deepEqual(Object.keys(entry), ["id"]);
  assert.equal(await json("/unsupported"), true);
  assert.deepEqual(await json("/foreign?id=" + entry.id), []);
  assert.equal((await json("/list")).revision, "1");
  const edit = () => json("/edit?id=" + entry.id);
  const responses = await Promise.all([edit(), edit()]);
  assert.deepEqual(responses.flat(), [{ title: "after", version: 2 }]);
  assert.equal((await json("/list")).revision, "2");
  assert.equal(await json("/remove"), 1);
  assert.equal(await json("/remove"), 0);
  assert.equal((await json("/list")).revision, "3");
});

test("Wrangler migration SQL preserves rows, keys, foreign keys, 64-bit defaults and retry receipts", async t => {
  const { mf, call } = await setupWorker(t, "tests/migrations.ts");
  const binding = await mf.getD1Database("DB");
  async function apply(path) {
    const sql = await (await call(path)).text();
    // Generated statements each occupy one line in this fixture. Wrangler submits the file atomically.
    await binding.batch(sql.trimEnd().split("\n").map(line => binding.prepare(line)));
  }
  await apply("/initial");
  const id = await (await call("/seed")).json();
  await apply("/upgrade");
  const response = await call("/read");
  const current = await response.json();
  const bookmark = response.headers.get("x-d1-bookmark");
  // A local D1 implementation may return null for a session bookmark.
  if (bookmark) {
    const resumed = await mf.dispatchFetch("http://worker/read", { headers: { "x-d1-bookmark": bookmark } });
    assert.deepEqual(await resumed.json(), current);
  }
  assert.equal(current.id, id);
  assert.equal(current.name, "Ada");
  assert.equal(current.description, "It's new");
  assert.equal(current.rank, "9223372036854775807");
  assert.equal(current.books[0].author, id);
  assert.equal(current.books[0].editor, null);
  const links = await binding.prepare("PRAGMA foreign_key_list('_hulla_t0')").all();
  assert.equal(links.results.length, 2);
  assert.ok(links.results.every(link => link.table === "_hulla_t1" && link.to === "c3"));
  assert.equal(current.revision, "2");
  assert.deepEqual(await (await call("/retry")).json(), current);
  assert.ok(await binding.prepare("SELECT digest FROM _hulla_d1_receipts WHERE request_id='seed'").first("digest"));
  await assert.rejects(apply("/upgrade"), /constraint/i);
  assert.deepEqual(await (await call("/read")).json(), current);
  assert.equal((await call("/destructive")).status, 409);
});

test("an in-flight Worker cannot read, write, or recover receipts through a reordered schema", { timeout: 10000 }, async t => {
  const { mf, call } = await setupWorker(t, "tests/schema-fence.ts");
  await call("/init");
  const db = await mf.getD1Database("DB");
  // Existing development databases already have application rows and durable receipts.
  await db.batch([db.prepare("DROP TRIGGER _hulla_d1_contract_changed"), db.prepare("DELETE FROM _hulla_d1_table_revisions WHERE name='$schema'")]);
  assert.equal((await call("/init")).status, 200);
  const stream = (await call("/watch")).body.pipeThrough(new TextDecoderStream()).getReader();
  try {
    assert.match((await stream.read()).value, /"title":"original"/);
    const results = await (await call("/migrate")).json();
    assert.deepEqual(results, Object.fromEntries(["open", "initialize", "coldRead", "readBatch", "coldWrite", "coldLive", "coldRevision", "write", "statement", "withReceipt", "replay", "emptyReceipt", "empty", "read", "live", "revision"].map(key => [key, "schema_mismatch"])));
    assert.equal((await stream.read()).value, "event: schema-mismatch\ndata: null\n\n");
    assert.equal((await stream.read()).done, true);
    assert.deepEqual(await (await call("/current")).json(), { rows: [{ sku: "a", title: "original", category: "game" }], revision: "2" });
    assert.deepEqual((await db.prepare("SELECT request_id FROM _hulla_d1_receipts").all()).results, [{ request_id: "seed" }]);
  } finally { await stream.cancel(); }
});

test("named statements preserve direct D1 call counts and reject unsafe handlers before writing", async t => {
  const { call } = await setupWorker(t, "tests/named.ts");
  const json = async path => (await call(path)).json();
  assert.deepEqual(await json("/init"), []);
  assert.deepEqual(await json("/first-use"), { calls: [2, 2], first: [], second: [] });
  assert.deepEqual(await json("/cold-live"), { calls: [2], rows: [] });
  assert.deepEqual(await json("/cold-revision"), { calls: [1], revision: "0" });
  assert.deepEqual(await json("/batch"), {
    calls: [4], foreign: true, duplicate: true,
    unsupported: "Pattern matching is unavailable in this engine. Use contains, startsWith or endsWith for literal text.",
    results: [[], { total: 0 }, null],
  });
  const direct = await json("/direct");
  const named = await json("/named");
  assert.deepEqual(named, direct);
  assert.deepEqual(named, {
    calls: [1, 4, 2, 4, 5], created: "before", titles: ["before"], updated: [{ title: "after" }], removed: 1,
  });
  assert.deepEqual(await json("/invalid"), {
    rejectedHandlers: ["asyncWrite", "twoWrites", "early", "foreign", "wrongSchema", "invalidOutput", "expectation", "chained", "bulk"],
    unauthorized: true, invalidInput: true, calls: [], rows: [], revision: "6",
  });
});

test("D1 matches the shared nullable selection and stale write contract", async t => {
  const { call } = await setupWorker(t, "tests/named.ts");
  assert.deepEqual(await (await call("/stock")).json(), {
    changed: 1, stale: 0, missing: { sku: "b" },
    available: [{ sku: "a", version: 2 }, { sku: "b", version: 1 }, { sku: "c", version: 1 }],
  });
});

test("named D1 batches use one call and preserve revisions on rollback and misses", async t => {
  const { call } = await setupWorker(t, "tests/named.ts");
  const { mixedCalls, ...result } = await (await call("/ordered")).json();
  assert.equal(mixedCalls.length, 1);
  assert.deepEqual(result, {
    received: [{ sku: "a" }, 1, [{ tag: "sold" }], { version: 2 }, 0],
    before: "1", advanced: "2", counts: [1, 0, 1, 0], failed: true, unchanged: true, missed: [0, []],
    inspected: [[{ sku: "a", tag: "sold" }], { total: 1 }], calls: [3],
  });
});

test("mapped inserts share one revision and unsafe arithmetic rolls back the entire batch", async t => {
  const { call } = await setupWorker(t, "tests/named.ts");
  const rows = [{ sku: "a" }, { sku: "b" }, { sku: "c" }];
  assert.deepEqual(await (await call("/inserts")).json(), {
    inserts: [6], inserted: rows, overflow: true, rows, revision: "1",
  });
});
