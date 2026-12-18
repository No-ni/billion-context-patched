#!/usr/bin/env node
// Actual selected PI adapter, byte/count budget, Cordis error waterfall and
// native image/offload projection. Only attachment encoding, model transport
// and the session event store are doubles. No application/user/model access.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { installImageOffloadBatching } from "../lib/image-offload.js";

const at = process.argv.indexOf("--host-modules");
const supplied = at < 0 ? process.env.DSH_HOST_MODULES : process.argv[at + 1];
if (!supplied) throw new Error("host image-offload checks NOT RUN: supply --host-modules <actual DSH node_modules>");
const modules = resolve(supplied);
const manifest = JSON.parse(readFileSync(join(modules, "@deepseek-ai/dsh/package.json"), "utf8"));
assert.equal(manifest.name, "@deepseek-ai/dsh");
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith("@deepseek-ai/")) {
    const [scope, name, ...rest] = specifier.split("/");
    const root = join(modules, scope, name);
    const metadata = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const pick = value => typeof value === "string" ? value : value?.node ? pick(value.node)
      : value?.import ? pick(value.import) : value?.default ? pick(value.default) : undefined;
    const key = rest.length ? "./" + rest.join("/") : ".";
    const target = key === "./package.json" ? "package.json"
      : pick(typeof metadata.exports === "string" ? metadata.exports : metadata.exports?.[key]) ?? metadata.main;
    if (!target) throw new Error("missing host module export: " + specifier);
    return { url: pathToFileURL(join(root, target)).href, shortCircuit: true };
  }
  return next(specifier, context);
} });
const task = mkdtempSync(join(tmpdir(), "bili-image-offload-host-"));
const contexts = [];
const fetchBefore = globalThis.fetch;
let fetchCalls = 0, checks = 0;
globalThis.fetch = async () => { fetchCalls++; throw new Error("network is outside the image-offload host test"); };
const ok = label => { checks++; console.log("  OK " + label); };
try {
  const { Context } = await import("@deepseek-ai/cordis");
  const { PiAiAdapter } = await import("@deepseek-ai/dsh-llm-pi-ai");
  const { LlmError } = await import("@deepseek-ai/dsh-llm");
  const { requestImageBudgetFailure } = await import("@deepseek-ai/dsh-llm/message");
  const native = await import("@deepseek-ai/dsh-compaction-image-offload");
  assert.equal(typeof PiAiAdapter, "function");
  assert.equal(typeof PiAiAdapter.prototype.streamWithSnapshot, "function", "review a changed PI stream interface before validating a new host");
  const configPath = join(task, "bili.json");
  writeFileSync(configPath, JSON.stringify({ maxRequestImages: 20, imageOffloadCountQuantum: 15 }));
  const ctx = new Context(); contexts.push(ctx);
  let projection;
  ctx.reflect.provide("agents", {});
  ctx.reflect.provide("sessions", { registerMessageProjection(value) { projection = value; return () => {}; } });
  await ctx.plugin(native);
  assert.equal(projection?.type, "image/offload");
  assert.equal(typeof projection.project, "function");
  let terminal = 0;
  const dispatchAgent = (session, error, signal = new AbortController().signal) => ctx.waterfall("agent/request-error", {
    agent: { session }, provider: "fixture", turn: 1, step: 1, failure: error.failure, signal,
  }, async () => { terminal++; return undefined; });
  const dispatchSummary = (session, error, seqs = session.surface.nodes, signal) => ctx.waterfall("compaction/summary-error", {
    session, sourceEventSeqs: seqs, error, signal,
  }, () => { terminal++; return false; });
  const eventsOf = count => Array.from({ length: count }, (_, index) => ({ seq: index + 1, type: "user/message", data: {
    id: "message-" + (index + 1), role: "user", content: [{ type: "text", text: "input " + (index + 1) }, {
      type: "image", attachment: { attachmentId: "sha256:" + (index + 1).toString(16).padStart(64, "0"),
        mediaType: "image/png", bytes: 153600, width: 64, height: 64 },
    }],
  } }));
  function sessionOf(saved) {
    const events = [], messages = new Map(), nodes = [], records = [];
    const session = { surface: { nodes }, events, records,
      eventAt: seq => events[seq - 1],
      deriveEventMessage: event => messages.get(event.seq) ?? (event.type === "user/message" ? event.data : event.data.message),
      append(type, data) {
        const event = { seq: events.length + 1, type, data: structuredClone(data) };
        const projected = projection.project(event, { nodes, events, baseSeq: 1, messages });
        for (const [seq, message] of projected) messages.set(seq, message);
        events.push(event); records.push(event);
      },
      add(event) { assert.equal(event.seq, events.length + 1); events.push(structuredClone(event)); nodes.push(event.seq); },
    };
    for (const event of saved) {
      assert.equal(event.seq, events.length + 1);
      if (event.type === "image/offload") session.append(event.type, event.data);
      else session.add(event);
    }
    return session;
  }
  const history = session => session.surface.nodes.map(seq => session.deriveEventMessage(session.eventAt(seq)));
  const removed = session => session.records.reduce((sum, event) => sum + event.data.targets.reduce((n, target) => n + target.imageIndexes.length, 0), 0);
  const encoded = bytes => ({ bytes, data: Buffer.alloc(bytes, 17), mediaType: "image/png", width: 64, height: 64 });
  const versions = (messages, bytes) => new Map(messages.flatMap(message => message.content.filter(block => block.type === "image")
    .map(block => [block.attachment.attachmentId, encoded(bytes)])));
  const budgetError = (session, { bytes = 153600, maxBytes = 3670016, maxImages = 20, countQuantum = 15 } = {}) => {
    const messages = history(session);
    const failure = requestImageBudgetFailure(messages, versions(messages, bytes),
      { representation: "base64", maxBytes, maxImages, countQuantum }, "pi-ai request images exceed the route image budget");
    return failure === undefined ? undefined : LlmError.fromFailure(failure);
  };
  const original = sessionOf(eventsOf(18));
  const originalError = budgetError(original); assert.equal(originalError.failure.offloadImages, 1);
  assert.deepEqual(await dispatchAgent(original, originalError), { kind: "retry" });
  assert.equal(removed(original), 1);
  ok("actual native 3.5 MiB byte overflow reports N=1 and its unextended handler retires one image");
  const owner = await ctx.plugin({ name: "fixture-image-offload-batch", apply(scope) {
    installImageOffloadBatching(scope, { ready: Promise.resolve(true), configPath: () => configPath,
      readConfig: path => JSON.parse(readFileSync(path, "utf8")) });
  } });
  await Promise.resolve();
  const patched = sessionOf(eventsOf(18)), error = budgetError(patched), failureBefore = JSON.stringify(error.failure);
  assert.deepEqual(await dispatchAgent(patched, error), { kind: "retry" });
  assert.equal(removed(patched), 15); assert.equal(patched.records.length, 1);
  assert.equal(JSON.stringify(error.failure), failureBefore); assert.ok(Object.isFrozen(error.failure));
  assert.equal(budgetError(patched), undefined);
  ok("real Cordis prepend/retry commits exactly one 15-image decision through the native projection");

  // Exercise the actual PI serializer as well as the public shared budget API.
  // The catalog/transport boundary supplies deterministic model events.
  const wire = [], targets = [];
  const profile = { modelErrors: new Map(), maxRequestImageBytes: 3670016, maxRequestImages: 20,
    imageOffloadCountQuantum: 15, requestImageBudgetCount: 20, requestImagePixelBudget: 1440000,
    requestImageMaxBytes: 153600, streamIdleTimeoutMs: 5000 };
  const model = { id: "vision", provider: "fixture", api: "openai-completions", input: ["text", "image"],
    reasoning: false, contextWindow: 32768, maxTokens: 4096, baseUrl: "https://fixture.invalid/v1" };
  const adapter = new PiAiAdapter({ profiles: () => new Map([["fixture", profile]]),
    resolveApiKey: async () => "isolated-fixture", resolveAttachments: () => ({
      async readImageRequest(ref, target) { targets.push(target); return encoded(153600); },
    }) });
  const snapshot = { profiles: new Map([["fixture", profile]]), models: {
    getModel: () => model,
    streamSimple(_model, context) {
      wire.push(structuredClone(context.messages));
      return (async function* () { yield { type: "done", message: {
        role: "assistant", content: [{ type: "text", text: "ok" }], api: model.api, provider: model.provider, model: model.id,
        stopReason: "stop", timestamp: 0, usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } }; })();
    },
  } };
  const runPi = async session => {
    const chunks = [];
    for await (const chunk of adapter.streamWithSnapshot({ provider: "fixture", model: "vision", messages: history(session), tools: [],
      signal: new AbortController().signal }, snapshot)) chunks.push(chunk);
    return chunks;
  };
  const piSession = sessionOf(eventsOf(18));
  let piError;
  try { await runPi(piSession); } catch (caught) { piError = caught; }
  assert.equal(piError?.failure?.code, "IMAGE_OFFLOAD_REQUIRED");
  assert.equal(piError.failure.offloadImages, 1); assert.equal(wire.length, 0);
  assert.deepEqual(await dispatchAgent(piSession, piError), { kind: "retry" });
  assert.equal(removed(piSession), 15);
  assert.ok((await runPi(piSession)).some(chunk => chunk.type === "finish"));
  assert.equal(wire.length, 1);
  assert.equal(wire[0].flatMap(message => message.content).filter(block => block.type === "image").length, 3);
  assert.ok(targets.some(target => target.maxImageBytes === Math.floor(3670016 / 20 / 4) * 3));
  ok("actual PI pre-HTTP byte budget, frozen LlmError, 15-image recovery and retry serializer all execute");

  const countSession = sessionOf(eventsOf(21));
  // Small attachment versions isolate the count branch of the same PI path.
  const countError = budgetError(countSession, { bytes: 1024 });
  assert.equal(countError.failure.offloadImages, 15);
  await dispatchAgent(countSession, countError); assert.equal(removed(countSession), 15);
  const mixed = sessionOf(eventsOf(31)), mixedError = budgetError(mixed, { bytes: 750, maxBytes: 15000 });
  assert.equal(mixedError.failure.offloadImages, 16); await dispatchAgent(mixed, mixedError);
  assert.equal(removed(mixed), 30); assert.equal(mixed.records.length, 1);
  const short = sessionOf(eventsOf(6)), shortError = budgetError(short, { maxBytes: 5 * 204800 });
  await dispatchAgent(short, shortError); assert.equal(removed(short), 6);
  ok("actual shared budget and native projection cover count/mixed overflow, 30-image batches and short history");
  const summary = sessionOf(eventsOf(18)), summaryError = budgetError(summary);
  assert.equal(dispatchSummary(summary, summaryError, summary.surface.nodes.slice().reverse()), true);
  assert.equal(removed(summary), 15); assert.equal(summary.records.length, 1);
  assert.equal(summary.records[0].data.targets[0].seq, 18);
  ok("the actual compaction summary waterfall uses its supplied source order and one durable batch");

  const prefix = JSON.stringify(wire[0]);
  for (let index = 0; index < 8; index++) {
    const event = eventsOf(1)[0]; event.seq = piSession.events.length + 1;
    event.data.id = "append-" + index; event.data.content[0].text = "append " + index;
    event.data.content[1].attachment.attachmentId = "sha256:" + (100 + index).toString(16).padStart(64, "0");
    piSession.add(event); await runPi(piSession);
    assert.equal(JSON.stringify(wire.at(-1).slice(0, 18)), prefix);
    assert.equal(piSession.records.length, 1);
  }
  const cold = sessionOf(JSON.parse(JSON.stringify(piSession.events)));
  assert.deepEqual(history(cold), history(piSession)); await runPi(cold);
  assert.deepEqual(wire.at(-1), wire.at(-2));
  ok("eight real PI serializations preserve the repaired prefix; cold native projection replay produces identical output");
  const cancelled = new AbortController(); cancelled.abort();
  const idle = sessionOf(eventsOf(18)); await dispatchAgent(idle, budgetError(idle), cancelled.signal);
  assert.equal(idle.records.length, 0);
  writeFileSync(configPath, JSON.stringify({ maxRequestImages: 20, imageOffloadCountQuantum: 7 }));
  const changed = sessionOf(eventsOf(18)); await dispatchAgent(changed, budgetError(changed)); assert.equal(removed(changed), 7);
  await owner.dispose();
  const after = sessionOf(eventsOf(18)); await dispatchAgent(after, budgetError(after)); assert.equal(removed(after), 1);
  assert.equal(fetchCalls, 0); assert.equal(terminal, 1);
  ok("live config changes, cancellation and owner disposal preserve the native fallback without network access");
  console.log("image offload host: " + checks + " checks passed (actual DSH " + manifest.version + ")");
} finally {
  try { for (const ctx of contexts.reverse()) await ctx.fiber.dispose(); }
  finally { hooks.deregister(); globalThis.fetch = fetchBefore; rmSync(task, { recursive: true, force: true }); }
}
