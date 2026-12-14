#!/usr/bin/env node
// B28 boundary matrix: an incremental save may only skip a ref-bearing history
// slot it can still prove. Everything here runs the shipped bundle against a
// real, isolated SQLite index; no host, model or network is involved.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import { importBiliBindings, readBiliBuild } from "./read-bili-build.mjs";

const source = readBiliBuild(process.argv[2] ?? new URL("../vendor/billion-context/dist/index.js", import.meta.url));
const root = fs.mkdtempSync(join(tmpdir(), "bili-ref-integrity-"));
let cases = 0;
const ok = label => { cases++; console.log("  OK " + label); };

const text = (id, body) => ({ id, role: "assistant", contentType: "text", text: body ?? id });
const legacy = (id, items, refs, extras = {}) => ({
  id, createdAt: 1, lastSeen: 2, meta: {}, stats: {}, metadata: {}, blockContents: new Map(),
  state: {
    blocks: [],
    messageRefs: { byRaw: refs, byRef: Object.fromEntries(Object.entries(refs).map(([raw, ref]) => [ref, raw])) },
    nextBlockId: 1, nextRunId: 1, ...extras,
  },
  lastMessages: items,
});

const { UnifiedStore, planIngest, planIngestDelta } = await importBiliBindings(
  process.argv[2] ?? new URL("../vendor/billion-context/dist/index.js", import.meta.url), root,
  ["UnifiedStore", "planIngest", "planIngestDelta"]);
const index = join(root, "refs.db");
const store = UnifiedStore.open(index, "node:sqlite");

const read = (sql, ...args) => {
  const db = new DatabaseSync(index, { readOnly: true });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
};
const statuses = id => read("SELECT raw_id, ref, body_status FROM bili_ref_body_status WHERE session_id = ? ORDER BY ord", id)
  .map(row => row.raw_id + ":" + row.body_status);
const evidence = id => {
  const row = read("SELECT evidence FROM bili_ref_integrity_alert WHERE session_id = ?", id)[0];
  return row === undefined ? undefined : JSON.parse(row.evidence).map(entry => entry.raw_id);
};
const storedBody = (id, rawId) => {
  const row = read("SELECT c.bytes AS bytes FROM messages m JOIN content c ON c.hash = m.content_hash WHERE m.session_id = ? AND m.msg_id = ? AND m.retired_at IS NULL ORDER BY m.seq DESC LIMIT 1", id, rawId)[0];
  return row === undefined ? undefined : JSON.parse(Buffer.from(row.bytes).toString("utf8")).text;
};
const refRows = id => read("SELECT raw_id FROM refs WHERE session_id = ? ORDER BY ord", id).map(row => row.raw_id);
const save = session => store.ingestSession(planIngest(session), undefined, { completeLog: true });
/** Either the planner returned no plan at all, or the guard refused the plan. */
const notSkipped = (result, label) => assert.equal(result.delta === null ? "no-plan" : result.accepted, result.delta === null ? "no-plan" : false, label);
/** Run the guarded delta path exactly as the proxy does on an unchanged head. */
const deltaSave = session => {
  const mark = store.ingestWatermark(session.id);
  const end = store.probeIngestBoundary(session.id, mark.seq);
  const delta = planIngestDelta(session, mark.seq, mark.tailSeqs, end, true, { msgId: session.lastMessages[0].id });
  if (!delta) return { delta: null, accepted: null };
  const accepted = store.ingestSession(delta, {
    trustedSeq: mark.seq, boundaryMsgId: end.msgId, boundaryHash: end.contentHash, trustedTailSeqs: mark.tailSeqs,
  });
  return { delta, accepted };
};

try {
  // 1. The incident shape: head and tail unchanged, interior bodies re-identified.
  const before = [text("head"), text("old-reasoning"), text("old-call"), text("end")];
  const after = [text("head"), text("new-reasoning"), text("new-call"), text("end")];
  const refs = { head: "m00001", "new-reasoning": "m00002", "new-call": "m00003", ghost: "m00004", historical: "m00005" };
  assert.equal(save(legacy("rewrite", before, { head: "m00001" })), true);
  const rewrite = legacy("rewrite", after, refs, { deadRefs: ["m00005"] });
  const first = deltaSave(rewrite);
  assert.equal(first.delta.messages.length, 0, "the delta planner itself omits the rewritten interior bodies");
  assert.equal(first.accepted, false, "the guard must refuse a trusted prefix whose bodies cannot be proven");
  assert.deepEqual(refRows("rewrite"), ["head"], "a refused save must not insert refs ahead of its transaction");
  assert.equal(evidence("rewrite"), undefined, "a refused save must not raise an integrity alert");
  assert.equal(save(rewrite), true);
  assert.equal(storedBody("rewrite", "new-reasoning").includes("new-reasoning"), true, "the full save stores the rewritten body");
  assert.deepEqual(statuses("rewrite"), ["head:stored", "new-reasoning:stored", "new-call:stored", "ghost:missing", "historical:client_history_removed"]);
  assert.deepEqual(evidence("rewrite"), ["ghost"]);
  ok("interior rewrite: delta refused, refs wait for the full save, gap reported once");

  // 2. Interior insertion, deletion and reordering are the same class of change.
  const insertBefore = [text("h"), text("a"), text("d")];
  assert.equal(save(legacy("insert", insertBefore, { h: "m00001", a: "m00002", d: "m00003" })), true);
  const inserted = deltaSave(legacy("insert", [text("h"), text("a"), text("b"), text("d")], { h: "m00001", a: "m00002", b: "m00004", d: "m00003" }));
  notSkipped(inserted, "an inserted interior body must not be skipped");
  assert.equal(save(legacy("insert", [text("h"), text("a"), text("b"), text("d")], { h: "m00001", a: "m00002", b: "m00004", d: "m00003" })), true);
  assert.deepEqual(statuses("insert"), ["h:stored", "a:stored", "b:stored", "d:stored"]);

  const delBefore = [text("h2"), text("x"), text("y"), text("d2")];
  assert.equal(save(legacy("delete", delBefore, { h2: "m00001", x: "m00002", y: "m00003", d2: "m00004" })), true);
  const deleted = deltaSave(legacy("delete", [text("h2"), text("y"), text("d2")], { h2: "m00001", y: "m00003", d2: "m00004" }));
  notSkipped(deleted, "a removed interior body must not be skipped");
  assert.equal(save(legacy("delete", [text("h2"), text("y"), text("d2")], { h2: "m00001", y: "m00003", d2: "m00004" })), true);

  const orderBefore = [text("h3"), text("p"), text("q"), text("d3")];
  assert.equal(save(legacy("reorder", orderBefore, { h3: "m00001", p: "m00002", q: "m00003", d3: "m00004" })), true);
  const reordered = deltaSave(legacy("reorder", [text("h3"), text("q"), text("p"), text("d3")], { h3: "m00001", q: "m00003", p: "m00002", d3: "m00004" }));
  notSkipped(reordered, "a reordered interior body must not be skipped");
  assert.equal(save(legacy("reorder", [text("h3"), text("q"), text("p"), text("d3")], { h3: "m00001", q: "m00003", p: "m00002", d3: "m00004" })), true);
  ok("interior insert, delete and reorder: each change refuses the trusted prefix");

  // 3. An untrimmed, append-only save keeps the fast path and raises nothing.
  const appendBase = [text("a-head"), text("a-body"), text("a-end")];
  assert.equal(save(legacy("append", appendBase, { "a-head": "m00001", "a-body": "m00002", "a-end": "m00003" })), true);
  const appended = [text("a-head"), text("a-body"), text("a-end"), text("a-new")];
  const fast = deltaSave(legacy("append", appended, { "a-head": "m00001", "a-body": "m00002", "a-end": "m00003", "a-new": "m00004" }));
  assert.notEqual(fast.delta, null, "a proven head must still produce a delta plan");
  assert.equal(fast.accepted, true, "an unchanged interior must not be refused");
  assert.deepEqual(statuses("append"), ["a-head:stored", "a-body:stored", "a-end:stored", "a-new:stored"]);
  assert.equal(evidence("append"), undefined);
  ok("append-only save keeps the delta fast path and stays silent");

  // 4. A same-id rewrite is caught as well: the guard carries the expected body
  //    hash, so a delta claiming an unchanged interior cannot keep stale text.
  const sameIdRefs = { "s-head": "m00001", s1: "m00002", "s-end": "m00003" };
  const sameIdMessages = body => [text("s-head"), text("s1", body), text("s-end")];
  assert.equal(save(legacy("sameid", sameIdMessages("version A"), sameIdRefs)), true);
  notSkipped(deltaSave(legacy("sameid", sameIdMessages("version B changed"), sameIdRefs)), "a same-id body rewrite must not be skipped");
  assert.equal(storedBody("sameid", "s1").includes("version A"), true, "the refused save leaves the previous body untouched");
  assert.equal(save(legacy("sameid", sameIdMessages("version B changed"), sameIdRefs)), true);
  assert.equal(storedBody("sameid", "s1").includes("version B changed"), true, "the full save stores the new body");
  assert.deepEqual(statuses("sameid"), ["s-head:stored", "s1:stored", "s-end:stored"]);
  ok("same-id body rewrite: refused by the body hash, replaced by the full save");

  // 5. Explicit removal and blocked refs are states, not gaps.
  assert.equal(save(legacy("states", [text("b-head"), text("b-end")], { "b-head": "m00001", "b-unref": "BLOCKED", gone: "m00003" }, { deadRefs: ["m00003"] })), true);
  assert.deepEqual(statuses("states"), ["b-head:stored", "b-unref:blocked", "gone:client_history_removed"]);
  assert.equal(evidence("states"), undefined);
  ok("blocked and history-removed refs stay out of the integrity alert");

  // 6. Gaps accumulate, shrink and clear; repeated identical saves stay quiet.
  const gapRefs = { "g-head": "m00001", g1: "m00002", g2: "m00003", "g-end": "m00004" };
  const gapMessages = [text("g-head"), text("g-end")];
  assert.equal(save(legacy("gaps", gapMessages, gapRefs)), true);
  assert.deepEqual(evidence("gaps"), ["g1", "g2"]);
  assert.equal(save(legacy("gaps", gapMessages, gapRefs)), true);
  assert.deepEqual(evidence("gaps"), ["g1", "g2"], "an unchanged gap must not duplicate or reorder its evidence");
  assert.equal(read("SELECT COUNT(*) AS n FROM bili_ref_integrity_alert WHERE session_id = 'gaps'")[0].n, 1);
  assert.equal(save(legacy("gaps", [text("g-head"), text("g1"), text("g-end")], gapRefs)), true);
  assert.deepEqual(evidence("gaps"), ["g2"], "a body received later leaves only the remaining gap");
  assert.equal(save(legacy("gaps", [text("g-head"), text("g1"), text("g2"), text("g-end")], gapRefs)), true);
  assert.equal(evidence("gaps"), undefined, "the alert clears once every ref has a body");
  assert.deepEqual(statuses("gaps"), ["g-head:stored", "g1:stored", "g2:stored", "g-end:stored"]);
  ok("gaps: accumulate, deduplicate, shrink on partial recovery and clear on full recovery");

  // 7. A failed write must roll back refs, bodies and alerts together.
  let poison = { leaf: true };
  for (let i = 0; i < 6000; i++) poison = { wrap: poison };
  const poisoned = legacy("rollback", [text("r-head"), { id: "r-deep", role: "assistant", contentType: "text", text: "deep", payload: poison }, text("r-end")], { "r-head": "m00001", "r-deep": "m00002", "r-end": "m00003" });
  assert.throws(() => save(poisoned), /nesting too deep/);
  assert.deepEqual(refRows("rollback"), [], "a failed save must not leave refs behind");
  assert.equal(evidence("rollback"), undefined, "a failed save must not publish an alert");
  assert.equal(save(legacy("rollback", [text("r-head"), text("r-end")], { "r-head": "m00001", "r-end": "m00003" })), true);
  assert.deepEqual(statuses("rollback"), ["r-head:stored", "r-end:stored"], "a retried save after a failed one is still checked");
  ok("failed write rolls refs and alerts back; the retried save is checked again");

  // 8. Sessions do not leak evidence across each other.
  assert.equal(evidence("gaps"), undefined, "a session whose gap closed keeps no row");
  assert.deepEqual(evidence("rewrite"), ["ghost"], "an open gap of another session is unaffected");
  assert.equal(evidence("insert"), undefined);
  assert.equal(evidence("append"), undefined);
  ok("integrity evidence stays scoped to its own session");

  // 9. A long trusted prefix is checked item by item, not sampled.
  const wideRefs = {}, wideItems = [text("w-head")], wideNext = [text("w-head")];
  wideRefs["w-head"] = "m00001";
  for (let i = 0; i < 120; i++) {
    wideItems.push(text("w" + i, "body " + i));
    wideNext.push(text("w" + i, "body " + i));
    wideRefs["w" + i] = "m" + String(i + 2).padStart(5, "0");
  }
  wideItems.push(text("w-end")); wideNext.push(text("w-end"));
  wideRefs["w-end"] = "m00123";
  assert.equal(save(legacy("wide", wideItems, wideRefs)), true);
  const wide = deltaSave(legacy("wide", wideNext, wideRefs));
  assert.equal(wide.accepted, true, "an unchanged 120-entry prefix keeps the delta fast path");
  const changedMid = wideNext.map(item => item.id === "w61" ? text("w61", "body 61 rewritten") : item);
  notSkipped(deltaSave(legacy("wide", changedMid, wideRefs)), "a rewritten body in the middle of a long prefix must not be skipped");
  ok("120-entry trusted prefix is checked item by item and stays accepted when every body exists");

  // 9b. The scan must reach both ends of a long prefix: re-identified bodies at
  //     the first and the last interior slot are refused in turn.
  assert.equal(save(legacy("wide-ends", wideItems, wideRefs)), true);
  const tailItems = wideItems.map(item => item.id === "w119" ? text("w119-next") : item);
  const tailRefs = { ...wideRefs };
  delete tailRefs.w119; tailRefs["w119-next"] = "m00122";
  notSkipped(deltaSave(legacy("wide-ends", tailItems, tailRefs)), "a re-identified body at the last interior slot must not be skipped");
  const headItems = wideItems.map(item => item.id === "w0" ? text("w0-next") : item);
  const headRefs = { ...wideRefs };
  delete headRefs.w0; headRefs["w0-next"] = "m00002";
  notSkipped(deltaSave(legacy("wide-ends", headItems, headRefs)), "a re-identified body at the first interior slot must not be skipped");
  assert.equal(save(legacy("wide-ends", tailItems, tailRefs)), true);
  assert.equal(statuses("wide-ends").filter(entry => entry.endsWith(":missing")).length, 0, "the full rebuild leaves no gap");
  ok("long prefix: changes at the first and last interior slots are both caught");

  // 10. A trimmed tail (folded snapshot) must not invent gaps for bodies already stored.
  assert.equal(save(legacy("trim", [text("t-head"), text("t1"), text("t2")], { "t-head": "m00001", t1: "m00002", t2: "m00003" })), true);
  assert.equal(store.ingestSession(planIngest(legacy("trim", [text("t2"), text("t-new")], { "t-head": "m00001", t1: "m00002", t2: "m00003", "t-new": "m00004" })), undefined, { completeLog: false }), true);
  assert.equal(evidence("trim"), undefined, "a folded tail must not raise an alert for refs stored earlier");
  ok("trimmed tail save keeps stored bodies and raises no false gap");
} finally {
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
}
console.log("ref integrity: " + cases + " cases passed (B28 trusted prefix, gap lifecycle, rollback, isolation, wide prefix)");