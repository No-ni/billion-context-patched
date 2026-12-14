#!/usr/bin/env node
// Actual shipped helpers; no user sessions, network or candidate writes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { uniqueBlockSpan } from "./patch-bili-client.mjs";
import { patchForkWire } from "./patch-fork-wire.mjs";

const args = process.argv.slice(2);
const regressed = args.includes("--expect-regressed");
const paths = args.filter(arg => arg !== "--expect-regressed");
assert(paths.length <= 2, "usage: check-fork-wire.mjs [proxy] [native] [--expect-regressed]");
if (!paths.length) paths.push(fileURLToPath(new URL("../vendor/billion-context/dist/index.js", import.meta.url)),
  fileURLToPath(new URL("../vendor/billion-context/dist/agent/dsh-native.js", import.meta.url)));
let checks = 0;
for (const path of paths) {
  const sourceFiles = [path];
  for (const chunkDir of [join(dirname(path), "chunks"), join(dirname(dirname(path)), "chunks")]) {
    try {
      sourceFiles.push(...readdirSync(chunkDir).filter(name => name.endsWith(".js")).sort().map(name => join(chunkDir, name)));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const functionFile = sourceFiles.find(file => readFileSync(file, "utf8").includes("function preparePluginWireMetadata("));
  if (!functionFile) {
    console.log("fork wire: official build keeps the helper in a shared chunk; no standalone helper in " + path);
    continue;
  }
  const source = readFileSync(functionFile, "utf8");
  const fn = name => uniqueBlockSpan(source, name, "function " + name + "(", { expression: true }).block;
  const prepare = fn("preparePluginWireMetadata"), hashAlias = prepare.match(/(createHash\d*)\("sha256"\)/)[1];
  const patched = source.includes("// <bili-fork-wire-comparability>");
  const helper = patched ? source.slice(source.indexOf("// <bili-fork-wire-comparability>"),
    source.indexOf("// </bili-fork-wire-comparability>") + "// </bili-fork-wire-comparability>".length) : "";
  const session = { id: "isolated-fork-wire", metadata: { pluginAgent: "dsh" }, state: { messageRefs: { byRaw: {} } } };
  const stamps = new WeakMap(); let dirty = 0;
  const functions = runInNewContext([helper, ...["comparableHistory", "scanMessagesSpans", "synthesizeTopLevel", "preparePluginWireMetadata", "stableJson", "sameSnapshotView", "rememberPluginMessages"].map(fn),
    ";({comparableHistory,synthesizeTopLevel,preparePluginWireMetadata,rememberPluginMessages})"].join("\n"), {
    [hashAlias]: createHash, DEPTH_CAP: 1024, Buffer, structuredClone,
    peekSession: () => session, publicSnapshotCapBytes: () => 16 * 1024 * 1024,
    snapshotRefsEvaluatedStore: stamps, markDirty: () => { dirty++; }, forkToolIsError: m => m.toolIsError === true,
  });
  const history = [
    { role: "system", content: "Fork fixture system" },
    { role: "user", content: "LARGE_HISTORY \"\\\n中🙂 ".repeat(70000) },
    { role: "assistant", content: null, reasoning_content: "Verified the earlier work", tool_calls: [
      { id: "call-fixture", type: "function", function: { name: "run_code", arguments: '{"code":"return 1"}' } },
    ] },
    { role: "tool", tool_call_id: "call-fixture", content: "TEXT_ONLY_TOOL_RESULT" },
    { role: "assistant", content: "Completed" },
  ];
  const raw = Buffer.from(JSON.stringify({ model: "mock-model", messages: history }));
  assert(raw.length > 1048576);
  const deferred = functions.synthesizeTopLevel(raw.toString(), {});
  assert.equal(deferred.messages, null);
  const complete = functions.preparePluginWireMetadata(raw, JSON.parse(raw));
  const delayed = functions.preparePluginWireMetadata(raw, deferred);
  assert.equal(complete.textComparable, true);
  assert.equal(complete.wireHash, delayed.wireHash);
  if (regressed) {
    assert.equal(delayed.textComparable, false, "old build must reproduce the actual deferred-history rejection");
    console.log("fork wire old-build control: deferred pure-text history refused: " + path);
    continue;
  }
  assert(patched, "candidate must contain the fork wire patch");
  assert.equal(delayed.textComparable, true, "deferred history must have the same proof as complete history"); checks++;
  assert.equal(patchForkWire(source).text, source, "the final shipped patch must be byte-idempotent"); checks++;
  const cases = [
    ["empty history", []],
    ["empty content and multi-tool calls", [{ role: "assistant", content: "", tool_calls: history[2].tool_calls }]],
    ["nullable content", [{ role: "assistant", content: null, reasoning_content: "reasoning" }]],
    ["text arrays", [{ role: "user", content: [{ type: "text", text: "escaped \\" + "🙂" }] }]],
    ["late image", [...history, { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }] }]],
    ["early image", [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.invalid/image" } }] }, ...history]],
    ["audio", [...history, { role: "assistant", content: "text", audio: { id: "audio" } }]],
    ["unknown part", [...history, { role: "user", content: [{ type: "unknown", value: "opaque" }] }]],
  ];
  for (const [name, messages] of cases) {
    const bytes = Buffer.from(JSON.stringify({ model: "mock-model", messages }));
    const full = functions.preparePluginWireMetadata(bytes, { messages });
    const lazy = functions.preparePluginWireMetadata(bytes, functions.synthesizeTopLevel(bytes.toString(), {}));
    assert.equal(lazy.textComparable, full.textComparable, name + " must be independent of parsing strategy");
    if (/image|audio|unknown/.test(name)) assert.equal(lazy.textComparable, false, name + " remains refused");
    checks++;
  }
  for (const bytes of [Buffer.from('{"messages":[{"content":"unterminated}]}'), Buffer.from('{"messages":42}'), Buffer.from('{"messages":[]} garbage')]) {
    assert.equal(functions.preparePluginWireMetadata(bytes, { messages: null }).textComparable, false, "malformed/unread histories cannot pass"); checks++;
  }
  for (const wire of [{ input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "Responses text" }] }] },
    { messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "reason", signature: "sig" }, { type: "tool_use", id: "tool", name: "read", input: {} }] }] },
    { contents: [{ role: "user", parts: [{ text: "Google text" }] }] }]) {
    assert.equal(functions.preparePluginWireMetadata(Buffer.from(JSON.stringify(wire)), wire).textComparable, true); checks++;
  }
  const original = [{ id: "core-1", role: "user", contentType: "text", text: "persisted original" }];
  session.pluginSnapshot = structuredClone(original);
  session.metadata.publicSnapshotBytes = JSON.stringify(original).length;
  session.metadata.publicSnapshotWireHash = delayed.wireHash;
  session.metadata.publicSnapshotTextComparable = false;
  stamps.set(session, session.contentStore);
  functions.rememberPluginMessages(session.id, original, original, undefined, delayed);
  assert.equal(session.metadata.publicSnapshotTextComparable, true, "same-hash old false verdict must be refreshed");
  assert.equal(session.metadata.publicSnapshotComparabilityVersion, delayed.comparabilityVersion);
  assert(dirty > 0, "updated proof/version must be persisted even when history is unchanged"); checks++;
  session.metadata.publicSnapshotComparabilityVersion = 0; session.metadata.publicSnapshotTextComparable = false;
  dirty = 0;
  functions.rememberPluginMessages(session.id, original, original, undefined, raw);
  assert.equal(session.metadata.publicSnapshotTextComparable, true, "raw-buffer metadata uses the same migration");
  assert(dirty > 0); checks++;
  const imageRaw = Buffer.from(JSON.stringify({ messages: cases.find(([name]) => name === "late image")[1] }));
  const imageMetadata = functions.preparePluginWireMetadata(imageRaw, functions.synthesizeTopLevel(imageRaw.toString(), {}));
  session.metadata.publicSnapshotWireHash = imageMetadata.wireHash;
  delete session.metadata.publicSnapshotComparabilityVersion;
  session.metadata.publicSnapshotTextComparable = true;
  functions.rememberPluginMessages(session.id, original, original, undefined, imageMetadata);
  assert.equal(session.metadata.publicSnapshotTextComparable, false, "migration never blindly enables an old snapshot"); checks++;
  console.log("fork wire helpers: actual candidate proof/migration OK: " + path);
}
console.log(`fork wire checks passed (${checks} assertions groups${regressed ? "; old-build control" : ""})`);
