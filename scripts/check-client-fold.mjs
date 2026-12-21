#!/usr/bin/env node
// B29: exercise the fallback shipped in the proxy build.
import assert from "node:assert/strict";
import { readBiliBuild } from "./read-bili-build.mjs";
import { runInNewContext } from "node:vm";

const dist = process.argv[2] ?? new URL("../vendor/billion-context/dist/index.js", import.meta.url);
const source = readBiliBuild(dist);
const from = source.indexOf("function legacyFor(");
const to = source.indexOf("function parseRow(", from);
assert(from >= 0 && to > from, "missing snapshot render helpers");
const api = runInNewContext(source.slice(from, to) + "\n({legacyFor,__biliClientFoldAfterReconcile})",
  { __biliStickyView: (_, __, deps) => deps.sticky, resolveStorageModeSafe: () => storageMode });

const refOf = n => "m" + String(n).padStart(5, "0");
const msg = id => ({ id, role: "user", contentType: "text", text: "text of " + id });
const carrier = (id, text = "") => ({ id: "acp_summary_" + id, role: "system", contentType: "text", text });
const history = Array.from({ length: 400 }, (_, i) => msg("raw" + (i + 1)));
const block = (id, from, to) => ({
  blockId: id, active: true, startRef: refOf(from), endRef: refOf(to), summary: "summary " + id,
  effectiveMessageIds: history.slice(from - 1, to).map(m => m.id),
});
function fixture(blocks = [block("b1", 1, 286), block("b2", 288, 395)]) {
  return {
    metadata: {},
    state: { blocks, messageRefs: {
      byRaw: Object.fromEntries(history.map((m, i) => [m.id, refOf(i + 1)])),
      byRef: Object.fromEntries(history.map((m, i) => [refOf(i + 1), m.id])),
    } },
  };
}
let storageMode = "sqlite";
let checks = 0;
const check = (name, fn) => { fn(); checks++; console.log("  OK " + name); };
function run(session, messages = history, { reason = "block-unanchored", sticky, outcome } = {}) {
  const logs = [];
  const log = (_, line) => logs.push(line);
  const render = api.legacyFor(session, { log, sticky }, messages, reason);
  return { view: api.__biliClientFoldAfterReconcile(session, render, messages, log, outcome), logs };
}
const summarize = view => JSON.parse(JSON.stringify(view));
function refuse(session, messages = history) {
  const { view, logs } = run(session, messages);
  assert.equal(view, messages);
  assert.equal(session.metadata.snapshotRenderDegradeReason, "block-unanchored");
  assert.equal(session.metadata.snapshotRenderTailStart, undefined);
  assert.deepEqual(logs, ["[snapshot-render] legacy fallback (block-unanchored)"]);
}

check("live m-prefixed endpoints fold the incident shape and mark the rendered tail", () => {
  const session = fixture();
  const { view, logs } = run(session);
  assert.equal(view.length, 8);
  assert.deepEqual(summarize(view), [carrier("b1"), history[286], carrier("b2"), ...history.slice(395)]);
  assert.equal(view[1], history[286]);
  assert.deepEqual(logs, ["[snapshot-render] client-fold fallback: carried=2 dropped=394 of 400"]);
  assert.deepEqual(session.metadata, { snapshotRenderTailStart: 3 });
});
check("nested spans and stored summaries leave exactly one snapshot placeholder per block", () => {
  const session = fixture([block("outer", 1, 100), block("inner", 20, 60)]);
  const input = [...history.slice(0, 3), carrier("outer", "stale"), ...history.slice(3), carrier("inner", "stale")];
  assert.deepEqual(summarize(run(session, input).view), [carrier("inner"), carrier("outer"), ...history.slice(100)]);
});
check("numeric boundaries and older byRaw-only indexes remain usable", () => {
  const session = fixture([{ ...block("b1", 1, 286), startRef: 1, endRef: 286 }]);
  delete session.state.messageRefs.byRef;
  assert.equal(run(session).view.length, 115);
});
check("reassigned endpoint refs do not authorize deleting the messages now at those refs", () => {
  const session = fixture([block("b1", 1, 4)]);
  const refs = session.state.messageRefs;
  refs.byRaw.raw1 = refOf(401);
  refs.byRaw.raw4 = refOf(402);
  refs.byRaw.other1 = refOf(1);
  refs.byRaw.other4 = refOf(4);
  refs.byRef = Object.fromEntries(Object.entries(refs.byRaw).map(([id, ref]) => [ref, id]));
  const other = [msg("other1"), msg("other4")];
  const input = [other[0], ...history.slice(0, 2), other[1], ...history.slice(2)];
  assert.deepEqual(summarize(run(session, input).view), [...other, carrier("b1"), ...history.slice(4)]);
});
check("a complete reconciliation proves replacement IDs before ingest assigns their refs", () => {
  const session = fixture([block("b1", 1, 4)]);
  session.state.blocks[0].effectiveMessageIds = ["new1", "raw2", "raw3", "new4"];
  const messages = [msg("new1"), history[1], history[2], msg("new4"), ...history.slice(4)];
  assert.equal(run(session, messages, { outcome: { kind: "reanchored", unmatched: 1 } }).view, messages);
  assert.deepEqual(summarize(run(session, messages, { outcome: { kind: "reanchored", unmatched: 0 } }).view),
    [carrier("b1"), ...history.slice(4)]);
});
check("only exact covered IDs are dropped, including when a numbered message was excluded from the summary", () => {
  const session = fixture([block("b1", 1, 286)]);
  session.state.blocks[0].effectiveMessageIds.splice(149, 1);
  const { view } = run(session);
  assert.equal(view[0], history[149]);
  assert.deepEqual(summarize(view), [history[149], carrier("b1"), ...history.slice(286)]);
});
check("a missing client endpoint is distinguished from a missing map entry", () => {
  refuse(fixture(), history.filter(m => m.id !== "raw286"));
  const session = fixture();
  delete session.state.messageRefs.byRaw.raw286;
  delete session.state.messageRefs.byRef[refOf(286)];
  refuse(session);
});
check("missing, inconsistent and duplicate reference evidence is refused", () => {
  const absent = fixture();
  delete absent.state.messageRefs;
  refuse(absent);
  const conflict = fixture();
  conflict.state.messageRefs.byRaw.raw150 = refOf(151);
  refuse(conflict);
  refuse(fixture(), [...history.slice(0, 149), msg("raw150"), ...history.slice(149)]);
});
check("foreign or unnumbered messages inside an unchanged range are refused", () => {
  refuse(fixture(), [...history.slice(0, 149), msg("unmapped"), ...history.slice(149)]);
  refuse(fixture(), [...history.slice(0, 149), history[399], ...history.slice(149, 399)]);
});
check("retired blocks, empty summaries, and invalid endpoints cannot replace raw history", () => {
  for (const overrides of [{ retired: true }, { summary: " " }, { endRef: 1e20 }, { endRef: 2.5 }]) {
    refuse(fixture([{ ...block("b1", 1, 286), ...overrides }]));
  }
});
check("sticky, explicit legacy mode and non-anchor failures keep their previous paths", () => {
  const sticky = [carrier("b1"), ...history.slice(286)];
  assert.equal(run(fixture(), history, { sticky }).view, sticky);
  const other = run(fixture(), history, { reason: "seam-too-short" });
  assert.equal(other.view, history);
  assert.deepEqual(other.logs, ["[snapshot-render] legacy fallback (seam-too-short)"]);
  storageMode = "legacy";
  try { refuse(fixture()); } finally { storageMode = "sqlite"; }
});

check("all four HTTP lanes project after reconciliation and before estimation", () => {
  const lanes = [...source.matchAll(/maybeSnapshotView\(session,msgs,\{sessionId,pluginMode,log:log2(?:,hostImageRetirement:__biliRetirement)?\}\)[\s\S]*?(?=const foldCoveredBefore=)/g)];
  assert.equal(lanes.length, 4);
  for (const [lane] of lanes) {
    const reconcile = lane.indexOf("reconcileFoldCoverage(session,msgs,");
    const project = lane.indexOf("renderMsgs=__biliClientFoldAfterReconcile(session,renderMsgs,msgs,log2,reconcileOutcome);");
    const count = lane.indexOf("effectiveTokenCount(session,renderMsgs,");
    assert(reconcile >= 0 && reconcile < project && project < count);
  }
});
console.log("client-fold: " + checks + " checks passed");
