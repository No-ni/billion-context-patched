#!/usr/bin/env node
// Execute the shipped storage selection and WAL probe on isolated files.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { runInNewContext } from "node:vm";
import { pathToFileURL } from "node:url";
import { uniqueBlockSpan } from "./patch-bili-client.mjs";

import { importBiliBindings, readBiliBuild } from "./read-bili-build.mjs";
import { checkStorageTimestamps } from "./fixtures/storage-timestamps.mjs";

const source = readBiliBuild(process.argv[2] ?? new URL("../vendor/billion-context/dist/index.js", import.meta.url));
const fn = name => uniqueBlockSpan(source, name, "function " + name + "(", { expression: true }).block;
const names = ["resolveStorageMode", "resolveJsonWriterChoice", "unifiedSelectionIsSqlite", "effectiveJsonWriterOff"];
const config = runInNewContext(names.map(fn).join("\n") + "\n({resolveStorageMode,effectiveJsonWriterOff});");
let cases = 0;
for (const [env, file, writer, mode, off] of [
  [{}, undefined, undefined, "full", true],
  [{}, "sqlite", undefined, "full", true],
  [{}, "full", undefined, "full", false],
  [{}, "shadow", undefined, "shadow", false],
  [{}, "legacy", undefined, "legacy", false],
  [{}, undefined, "on", "full", false],
  [{}, "full", "off", "full", true],
  [{ BILI_STORAGE_UNIFIED: "full" }, "sqlite", undefined, "full", false],
  [{ BILI_STORAGE_UNIFIED: "sqlite" }, "full", undefined, "full", true],
  [{ BILI_STORAGE_UNIFIED: "legacy" }, "sqlite", undefined, "legacy", false],
  [{ BILI_STORAGE_JSON_WRITER: "on" }, "sqlite", "off", "full", false],
  [{ BILI_STORAGE_JSON_WRITER: "off" }, "full", "on", "full", true],
]) {
  assert.equal(config.resolveStorageMode(env, file), mode);
  assert.equal(config.effectiveJsonWriterOff(env, writer, file), off);
  cases++;
}
const storageJson = runInNewContext(
  fn("__biliJsonNestingTooDeep") + "\n" + fn("stringifyForStore") + "\n({stringifyForStore});",
).stringifyForStore;
let nested = { leaf: true };
for (let i = 0; i < 6000; i++) nested = { wrap: nested };
assert.throws(() => storageJson({ id: "h_deep", payload: nested }), /message h_deep: nesting too deep for JSON serialization/);
assert.equal(JSON.parse(storageJson({ id: "h_ok", text: "literal { and [ are data" })).text, "literal { and [ are data");
cases++;
const root = fs.mkdtempSync(join(tmpdir(), "bili-storage-check-"));
const require = createRequire(import.meta.url);
let db;
try {
  const wal = join(root, "wal.db"), rollback = join(root, "rollback.db");
  db = new DatabaseSync(wal);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE sample(value); INSERT INTO sample VALUES (1); BEGIN IMMEDIATE;");
  const walHead = fs.readFileSync(wal).subarray(0, 100);
  assert.deepEqual([...walHead.subarray(18, 20)], [2, 2]);
  const probe = (file, expected, failRead = false) => {
    const opened = new Set(); let reads = 0, closes = 0;
    const bounded = { ...fs,
      readFileSync() { assert.fail("WAL inspection must not read the whole file"); },
      openSync(...args) { const fd = fs.openSync(...args); opened.add(fd); return fd; },
      readSync(fd, bytes, offset, length, position) {
        reads++; assert(opened.has(fd)); assert.equal(bytes.length, 100);
        assert.equal(offset, 0); assert.equal(length, 100); assert.equal(position, 0);
        if (failRead) throw new Error("synthetic read failure");
        return fs.readSync(fd, bytes, offset, length, position);
      },
      closeSync(fd) { assert(opened.delete(fd)); closes++; fs.closeSync(fd); },
    };
    const actual = runInNewContext(fn("dbFileIsAlreadyWal") + "\ndbFileIsAlreadyWal(file);", {
      file, Buffer, require: name => name === "node:fs" ? bounded : require(name),
    });
    assert.equal(actual, expected, file);
    assert.equal(opened.size, 0, "file handles must close after success or failure");
    assert.equal(reads, closes); assert(reads <= 1); cases++;
  };
  probe(wal, true); // An active writer must not require a database lock.
  db.exec("ROLLBACK"); db.close(); db = undefined;
  db = new DatabaseSync(rollback); db.exec("CREATE TABLE sample(value)"); db.close(); db = undefined;
  probe(rollback, false);
  const sparse = join(root, "large.db");
  fs.writeFileSync(sparse, walHead); fs.truncateSync(sparse, 64 * 1024 * 1024);
  probe(sparse, true);
  const short = join(root, "short.db"); fs.writeFileSync(short, walHead.subarray(0, 99));
  probe(short, false); probe(wal, false, true); probe(join(root, "absent.db"), false);

  const runtime = await importBiliBindings(
    process.argv[2] ?? new URL("../vendor/billion-context/dist/index.js", import.meta.url), root,
    ["UnifiedStore", "planIngest", "planIngestDelta", "loadLegacyView", "BatchedViewVerification", "UnifiedShadow", "createStampTimestampsNode"]);
  const { UnifiedStore, planIngest, planIngestDelta } = runtime;
  const index = join(root, "refs.db");
  const store = UnifiedStore.open(index, "node:sqlite");
  try {
    const text = (id, contentType = "text") => ({ id, role: "assistant", contentType, text: id });
    const before = [text("head"), text("old-reasoning", "reasoning"), text("old-call", "tool-call"), text("end")];
    const after = [text("head"), text("new-reasoning", "reasoning"), text("new-call", "tool-call"), text("end")];
    const id = "ref-body-test";
    const legacy = (items, refs, extras = {}) => ({
      id, createdAt: 1, lastSeen: 2, meta: {}, stats: {}, metadata: {}, blockContents: new Map(),
      state: { blocks: [], messageRefs: { byRaw: refs, byRef: Object.fromEntries(Object.entries(refs).map(([raw, ref]) => [ref, raw])) }, nextBlockId: 1, nextRunId: 1, ...extras },
      lastMessages: items,
    });
    assert(store.ingestSession(planIngest(legacy(before, { head: "m00001" })), undefined, { completeLog: true }));
    const mark = store.ingestWatermark(id);
    const end = store.probeIngestBoundary(id, mark.seq);
    const next = legacy(after, { head: "m00001", "new-reasoning": "m00002", "new-call": "m00003", ghost: "m00004", historical: "m00005" }, { deadRefs: ["m00005"] });
    const delta = planIngestDelta(next, mark.seq, mark.tailSeqs, end, true, { msgId: "head" });
    assert(delta, "fixture must pass the upstream head and boundary tests");
    assert.equal(delta.messages.length, 0, "the upstream delta omits both rewritten interior bodies");
    assert.equal(store.ingestSession(delta, { trustedSeq: mark.seq, boundaryMsgId: end.msgId, boundaryHash: end.contentHash, trustedTailSeqs: mark.tailSeqs }), false);
    assert.deepEqual(store.getRefs(id).map(row => row.rawId), ["head"], "ref insertion must wait for the full transaction");
    assert(store.ingestSession(planIngest(next), undefined, { completeLog: true }));
    assert(store.getMessages(id).some(row => row.msgId === "new-reasoning"));
    assert(store.getMessages(id).some(row => row.msgId === "new-call"));
    const connection = new DatabaseSync(index, { readOnly: true });
    try {
      const status = connection.prepare("SELECT raw_id, body_status FROM bili_ref_body_status WHERE session_id = ? ORDER BY ord");
      assert.deepEqual(status.all(id).map(row => [row.raw_id, row.body_status]), [
        ["head", "stored"], ["new-reasoning", "stored"], ["new-call", "stored"], ["ghost", "missing"], ["historical", "client_history_removed"],
      ]);
      const alert = connection.prepare("SELECT evidence FROM bili_ref_integrity_alert WHERE session_id = ?");
      assert.deepEqual(JSON.parse(alert.get(id).evidence), [{ raw_id: "ghost", ref: "m00004" }]);
      assert(store.ingestSession(planIngest({ ...next, lastMessages: [...after, text("ghost")] }), undefined, { completeLog: true }));
      assert.equal(alert.get(id), undefined, "a body received later clears the gap");
    } finally {
      connection.close();
    }
    cases++;

    // Periodic WAL checkpoint (upstream #7678): every 20 ingests ticks a PASSIVE
    // checkpoint, a busy checkpoint must not fail the save, and the WAL stays
    // bounded without losing the rows the checkpoint had to leave behind.
    const walStore = UnifiedStore.open(join(root, "wal-ingest.db"), "node:sqlite");
    try {
      const walSession = (id, count) => ({
        id, createdAt: 1, lastSeen: 2, meta: {}, stats: {}, metadata: {}, blockContents: new Map(),
        state: { blocks: [], messageRefs: { byRaw: {}, byRef: {} }, nextBlockId: 1, nextRunId: 1 },
        lastMessages: Array.from({ length: count }, (_value, index) => ({ id: id + "-" + index, role: "assistant", contentType: "text", text: "w".repeat(2048) })),
      });
      let n = 0;
      for (; n < 19; n++) assert.equal(walStore.ingestSession(planIngest(walSession("wal-tick", 4 + n)), undefined, { completeLog: true }), true);
      assert.equal(walStore.lastWalTick, null, "no checkpoint before the 20th ingest");
      assert.equal(walStore.ingestSession(planIngest(walSession("wal-tick", 4 + n)), undefined, { completeLog: true }), true);
      assert.equal(walStore.lastWalTick?.busy, 0, "the 20th ingest checks the WAL and finds it idle");
      assert(walStore.walDiagnosticsSuffix()?.includes("lastCheckpoint=("), "the diagnostics suffix reports the tick");
      assert(walStore.getMessages("wal-tick").length >= 23);

      const reader = new DatabaseSync(join(root, "wal-ingest.db"), { readOnly: true });
      reader.exec("BEGIN");
      reader.prepare("SELECT COUNT(*) FROM messages").get();
      let blockedTick;
      for (let i = 0; i < 20; i++) {
        const accepted = walStore.ingestSession(planIngest(walSession("wal-busy", 5 + i)), undefined, { completeLog: true });
        assert.equal(accepted, true, "a checkpoint that cannot make progress must not fail the save");
      }
      blockedTick = walStore.lastWalTick;
      assert.equal(blockedTick.busy, 0, "PASSIVE reports a blocked backfill as not-busy");
      assert(blockedTick.checkpointed < blockedTick.log, "an open reader keeps the tail of the WAL unchecked");
      reader.exec("COMMIT");
      reader.close();
      assert(walStore.getMessages("wal-busy").length >= 5, "rows survive a partially blocked checkpoint");
      let recovered;
      for (let i = 0; i < 20; i++) {
        assert.equal(walStore.ingestSession(planIngest(walSession("wal-busy", 40 + i)), undefined, { completeLog: true }), true);
        recovered = walStore.lastWalTick;
      }
      assert.equal(recovered.checkpointed, recovered.log, "the next tick after the reader leaves backfills the whole WAL");
      cases += 3;
    } finally {
      walStore.close();
    }
  } finally {
    store.close();
  }
  const timestampCases = checkStorageTimestamps(runtime, root, source);
  cases += timestampCases;
  console.log(`storage: ${cases} cases passed (${timestampCases} timestamp round-trip, continuation and migration cases; ref body integrity, depth-aware serialization, real WAL/rollback, bounded reads, error cleanup and config precedence)`);
} finally {
  db?.close();
  fs.rmSync(root, { recursive: true, force: true });
}
