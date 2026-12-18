#!/usr/bin/env node
// Portable request/error/offload/retry replay. No host, user data or I/O.
// The old budget/selector fixture is an exact 0.3.0-rc.1 excerpt; the host
// companion executes the real selected PI adapter, waterfall and projection.
import assert from "node:assert/strict";
import { installImageOffloadBatching } from "../lib/image-offload.js";
import { offloadedImagePrefixCount, offloadOldestImages } from "./fixtures/dsh-image-offload-030.mjs";

let checks = 0;
const check = async (label, run) => { await run(); checks++; console.log("  OK " + label); };
const failure = (count, extra = {}) => Object.freeze({ code: "IMAGE_OFFLOAD_REQUIRED",
  message: "pi-ai request images exceed the route image budget; " + count + " more oldest occurrence(s) must be offloaded.",
  offloadImages: count, ...extra });
const image = id => ({ type: "image", attachment: { attachmentId: id } });
const eventsOf = count => Array.from({ length: count }, (_, index) => ({ seq: index + 1, type: "tool/result",
  message: { role: "tool", content: [{ type: "text", text: "result " + (index + 1) }, image("image-" + (index + 1))] } }));
const freeze = value => { if (value && typeof value === "object") { for (const child of Object.values(value)) freeze(child); Object.freeze(value); } return value; };
function sessionOf(events, records = []) {
  const source = new Map(events.map(event => [event.seq, freeze(structuredClone(event))]));
  const omitted = new Map();
  const apply = record => { for (const target of record.targets) {
    const indexes = omitted.get(target.seq) ?? new Set();
    for (const index of target.imageIndexes) indexes.add(index);
    omitted.set(target.seq, indexes);
  } };
  records.forEach(apply);
  const session = {
    surface: { nodes: events.map(event => event.seq) }, records: structuredClone(records), source,
    eventAt: seq => source.get(seq),
    deriveEventMessage(event) {
      const message = structuredClone(event.message);
      let index = 0;
      for (const block of message.content) if (block.type === "image") {
        if (omitted.get(event.seq)?.has(index)) block.offloaded = true;
        index++;
      }
      return message;
    },
    append(type, data) {
      assert.equal(type, "image/offload");
      assert.ok(data.targets.length > 0);
      const record = structuredClone(data); session.records.push(record); apply(record);
    },
    add(event) { source.set(event.seq, freeze(structuredClone(event))); session.surface.nodes.push(event.seq); },
  };
  return session;
}
const removed = session => session.records.reduce((sum, record) => sum + record.targets.reduce((n, target) => n + target.imageIndexes.length, 0), 0);
const retained = session => session.surface.nodes.flatMap(seq => {
  const event = session.eventAt(seq);
  return event.type === "user/message" || event.type === "tool/result"
    ? session.deriveEventMessage(event).content.filter(block => block.type === "image" && block.offloaded !== true) : [];
});
async function harness({ config = { maxRequestImages: 20, imageOffloadCountQuantum: 15 },
  ready = Promise.resolve(true), read = () => config, install = true } = {}) {
  const listeners = new Map(), disposers = [], logs = [];
  let nativeCalls = 0, terminalCalls = 0;
  const ctx = {
    logger: { info: message => logs.push(message), warn: message => logs.push(message) },
    on(event, listener, options = {}) {
      const list = listeners.get(event) ?? []; listeners.set(event, list);
      if (options.prepend) list.unshift(listener); else list.push(listener);
      const dispose = () => { const index = list.indexOf(listener); if (index >= 0) list.splice(index, 1); };
      disposers.push(dispose); return dispose;
    },
    effect(effect) { const dispose = effect(); disposers.push(dispose); return dispose; },
  };
  ctx.on("agent/request-error", ({ agent, failure, signal }, next) => {
    if (failure.code !== "IMAGE_OFFLOAD_REQUIRED" || failure.offloadImages === undefined || signal?.aborted) return next();
    nativeCalls++;
    return offloadOldestImages(agent.session, agent.session.surface.nodes, failure.offloadImages)
      ? Promise.resolve({ kind: "retry" }) : next();
  });
  ctx.on("compaction/summary-error", ({ session, sourceEventSeqs, error, signal }, next) => {
    if (error.failure?.code !== "IMAGE_OFFLOAD_REQUIRED" || error.failure.offloadImages === undefined || signal?.aborted) return next();
    nativeCalls++;
    return offloadOldestImages(session, sourceEventSeqs, error.failure.offloadImages) || next();
  });
  if (install) installImageOffloadBatching(ctx, { ready, configPath: () => "/unused/bili.json", readConfig: read });
  const dispatch = (event, payload) => {
    const list = [...listeners.get(event) ?? []]; let index = 0;
    const next = () => { const listener = list[index++]; if (listener) return listener(payload, next); terminalCalls++; return undefined; };
    return next();
  };
  await Promise.resolve();
  return { ctx, config, logs, listeners, dispatch,
    agent: (session, error, signal = new AbortController().signal) => dispatch("agent/request-error", { agent: { session }, failure: error, signal }),
    summary: (session, error, sourceEventSeqs = session.surface.nodes, signal) => dispatch("compaction/summary-error", { session, sourceEventSeqs, error: { failure: error }, signal }),
    nativeCalls: () => nativeCalls, terminalCalls: () => terminalCalls,
    dispose: () => { for (const dispose of disposers.reverse()) dispose(); },
  };
}

await check("pure byte overflow: the same native N=1 becomes one 15-image repair", async () => {
  const budget = { maxImages: 20, countQuantum: 15, maxBytes: 3670016 };
  const minimum = offloadedImagePrefixCount(Array(18).fill(200 * 1024), budget);
  assert.equal(minimum, 1);
  const original = sessionOf(eventsOf(18)), patched = sessionOf(eventsOf(18));
  const old = await harness({ install: false }), current = await harness();
  const error = failure(minimum), before = JSON.stringify(error);
  try {
    assert.deepEqual(await old.agent(original, error), { kind: "retry" });
    assert.deepEqual(await current.agent(patched, error), { kind: "retry" });
    assert.equal(removed(original), 1); assert.equal(removed(patched), 15);
    assert.equal(patched.records.length, 1); assert.equal(current.nativeCalls(), 0);
    assert.equal(JSON.stringify(error), before); assert.ok(Object.isFrozen(error));
    assert.equal(retained(patched).length, 3);
    assert.ok(current.logs.some(log => log.includes("minimum=1 quantum=15 offloaded=15")));
  } finally { old.dispose(); current.dispose(); }
});
await check("count/mixed overflow, multiple batches and fewer than 15 eligible images", async () => {
  const current = await harness();
  try {
    for (const [count, maxBytes, expectedMinimum, expected] of [
      [21, 1000000, 15, 15], [31, 15000, 16, 30], [6, 5000, 1, 6], [45, 1000000, 30, 30],
    ]) {
      const minimum = offloadedImagePrefixCount(Array(count).fill(1000), { maxImages: 20, countQuantum: 15, maxBytes });
      assert.equal(minimum, expectedMinimum);
      const session = sessionOf(eventsOf(count));
      assert.deepEqual(await current.agent(session, failure(minimum)), { kind: "retry" });
      assert.equal(removed(session), expected); assert.equal(session.records.length, 1);
    }
    const session = sessionOf(eventsOf(6));
    await current.agent(session, failure(Number.MAX_SAFE_INTEGER));
    assert.equal(removed(session), 6);
  } finally { current.dispose(); }
});
await check("source order, repeated attachments, original image indexes and assistant exclusion", async () => {
  const events = [
    { seq: 10, type: "tool/result", message: { role: "tool", content: [{ ...image("same"), offloaded: true }, image("same"), { type: "text", text: "keep" }, image("same")] } },
    { seq: 2, type: "assistant/message", message: { role: "assistant", content: [image("assistant")] } },
    { seq: 8, type: "user/message", message: { role: "user", content: [image("same"), image("same")] } },
  ];
  const session = sessionOf(events), original = JSON.stringify([...session.source.values()]);
  const current = await harness({ config: { maxRequestImages: 20, imageOffloadCountQuantum: 3 } });
  try {
    await current.agent(session, failure(1));
    assert.deepEqual(session.records, [{ targets: [{ seq: 10, imageIndexes: [1, 2] }, { seq: 8, imageIndexes: [0] }] }]);
    assert.equal(JSON.stringify([...session.source.values()]), original);
    assert.equal(session.deriveEventMessage(session.eventAt(2)).content[0].offloaded, undefined);
  } finally { current.dispose(); }
});
await check("compaction summary uses its own failed source list and skips default recovery", async () => {
  const session = sessionOf(eventsOf(18)), current = await harness();
  try {
    const seqs = session.surface.nodes.slice().reverse();
    assert.equal(current.summary(session, failure(1), seqs), true);
    assert.equal(removed(session), 15); assert.equal(current.nativeCalls(), 0);
    assert.deepEqual(session.records[0].targets.map(target => target.seq), seqs.slice(0, 15));
  } finally { current.dispose(); }
});
await check("one batch leaves stable history across eight appends; old minimum policy rewrites eight more times", async () => {
  const original = sessionOf(eventsOf(18)), patched = sessionOf(eventsOf(18));
  const old = await harness({ install: false }), current = await harness();
  const budget = { maxImages: 20, countQuantum: 15, maxBytes: 3670016 };
  const minimum = session => offloadedImagePrefixCount(Array(retained(session).length).fill(200 * 1024), budget);
  const history = session => session.surface.nodes.map(seq => JSON.stringify(session.deriveEventMessage(session.eventAt(seq))));
  try {
    await old.agent(original, failure(minimum(original))); await current.agent(patched, failure(minimum(patched)));
    const prefix = history(patched);
    for (let index = 0; index < 8; index++) {
      const event = eventsOf(26)[18 + index]; original.add(event); patched.add(event);
      const needed = minimum(original); assert.equal(needed, 1); await old.agent(original, failure(needed));
      assert.equal(minimum(patched), 0);
      assert.deepEqual(history(patched).slice(0, prefix.length), prefix);
    }
    assert.equal(original.records.length, 9); assert.equal(patched.records.length, 1);
    const replay = sessionOf([...patched.source.values()], JSON.parse(JSON.stringify(patched.records)));
    assert.deepEqual(history(replay), history(patched)); assert.equal(minimum(replay), 0);
  } finally { old.dispose(); current.dispose(); }
});
await check("bad/unrelated failures and invalid config delegate to the native handler", async () => {
  for (const [config, error] of [
    [{ maxRequestImages: 20, imageOffloadCountQuantum: 21 }, failure(1)],
    [{ maxRequestImages: 0 }, failure(1)], [{ imageOffloadCountQuantum: 2.5 }, failure(1)],
    [{ maxRequestImages: null }, failure(1)], [{ imageOffloadCountQuantum: null }, failure(1)],
    [{ maxRequestImages: undefined }, failure(1)], [{ imageOffloadCountQuantum: undefined }, failure(1)],
    [{ __jsExpr: "config" }, failure(1)],
    [{}, failure(1, { message: "another route's image budget" })],
  ]) {
    const current = await harness({ config }), session = sessionOf(eventsOf(18));
    try { await current.agent(session, error); assert.equal(current.nativeCalls(), 1); assert.equal(removed(session), 1); }
    finally { current.dispose(); }
  }
  const current = await harness();
  try {
    for (const error of [failure(1, { code: "TIMEOUT" }), failure(0), failure(-1), failure(1.5), failure(NaN)]) {
      // No native listener: inspect the extension's own decision in isolation.
      const session = sessionOf(eventsOf(18)), listener = current.listeners.get("agent/request-error")[0];
      let next = 0; await listener({ agent: { session }, failure: error }, () => { next++; });
      assert.equal(next, 1); assert.equal(session.records.length, 0);
    }
  } finally { current.dispose(); }
});
await check("cancelled/empty/unprovable requests never commit an extension repair", async () => {
  const current = await harness();
  try {
    const cancelled = new AbortController(); cancelled.abort();
    const session = sessionOf(eventsOf(18)); await current.agent(session, failure(1), cancelled.signal);
    assert.equal(session.records.length, 0); assert.equal(current.nativeCalls(), 0);
    const listener = current.listeners.get("agent/request-error")[0];
    for (const invalid of [sessionOf([]), { surface: { nodes: [1] } },
      { ...sessionOf(eventsOf(18)), surface: { nodes: [1, 1] } },
      { ...sessionOf(eventsOf(18)), surface: { nodes: [999] } }]) {
      let next = 0; await listener({ agent: { session: invalid }, failure: failure(1) }, () => { next++; });
      assert.equal(next, 1); assert.equal(invalid.records?.length ?? 0, 0);
    }
  } finally { current.dispose(); }
  const cancelled = new AbortController();
  const late = await harness({ read: () => { cancelled.abort(); return { imageOffloadCountQuantum: 15 }; } });
  try { const session = sessionOf(eventsOf(18)); await late.agent(session, failure(1), cancelled.signal); assert.equal(session.records.length, 0); }
  finally { late.dispose(); }
});
await check("current file values, readiness, unload and append failures preserve recovery ownership", async () => {
  const current = await harness();
  try {
    const first = sessionOf(eventsOf(18)); await current.agent(first, failure(1)); assert.equal(removed(first), 15);
    current.config.imageOffloadCountQuantum = 7;
    const next = sessionOf(eventsOf(18)); await current.agent(next, failure(1)); assert.equal(removed(next), 7);
    const listener = current.listeners.get("agent/request-error")[0]; current.dispose();
    assert.ok([...current.listeners.values()].every(list => list.length === 0));
    let delegated = 0; await listener({ agent: { session: sessionOf(eventsOf(18)) }, failure: failure(1) }, () => { delegated++; });
    assert.equal(delegated, 1);
  } finally { current.dispose(); }
  for (const ready of [Promise.resolve(false), new Promise(() => {})]) {
    const inactive = await harness({ ready });
    try { const session = sessionOf(eventsOf(18)); await inactive.agent(session, failure(1)); assert.equal(removed(session), 1); assert.equal(inactive.nativeCalls(), 1); }
    finally { inactive.dispose(); }
  }
  const broken = await harness({ read: () => { throw new Error("invalid JSON"); } });
  try { await broken.agent(sessionOf(eventsOf(18)), failure(1)); await broken.agent(sessionOf(eventsOf(18)), failure(1));
    assert.equal(broken.logs.filter(log => log.includes("invalid JSON")).length, 1); assert.equal(broken.nativeCalls(), 2); }
  finally { broken.dispose(); }
  const append = await harness();
  try {
    const session = sessionOf(eventsOf(18)); session.append = () => { throw new Error("append failed"); };
    await assert.rejects(async () => append.agent(session, failure(1)), /append failed/);
    assert.equal(append.nativeCalls(), 0); assert.equal(session.records.length, 0);
  } finally { append.dispose(); }
  const logging = await harness();
  try {
    logging.ctx.logger.info = () => { throw new Error("logger failed"); };
    const session = sessionOf(eventsOf(18));
    assert.deepEqual(await logging.agent(session, failure(1)), { kind: "retry" });
    assert.equal(removed(session), 15); assert.equal(session.records.length, 1); assert.equal(logging.nativeCalls(), 0);
  } finally { logging.dispose(); }
});
console.log("\nimage offload checks passed (" + checks + " groups); real host/model integration is separate.");
