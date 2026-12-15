#!/usr/bin/env node
// Final merged client registration and provider layer, with optional real host
// ledger/retry-policy functions. No browser, profile, model or network access.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import yaml from "../vendor/yaml/dist/index.js";
import { patchBiliClientBundle, uniqueBlockSpan } from "./patch-bili-client.mjs";
import { patchWrapperRetryPolicy } from "./patch-wrapper-layer.mjs";
import { assertDshHostVersionBridge } from "./check-dsh-runtime.mjs";
const repo = fileURLToPath(new URL("../", import.meta.url));
const args = process.argv.slice(2);
const at = args.indexOf("--host-modules");
if (args.length && (at !== 0 || args.length !== 2 || !args[1])) throw new Error("usage: check-wrapper-compat.mjs [--host-modules <directory>]");
const modules = at >= 0 ? args[1] : undefined;
const upstream = readFileSync(join(repo, "vendor/billion-context/dist/agent/dsh-native-client.js"), "utf8");
const patched = patchBiliClientBundle(upstream).text;
assert.equal(patchBiliClientBundle(patched).text, patched);
const oldSlot = 'ctx.slots.register({ name: "plugins.bundle.config", key: "billion-context", locale: NS }, panel(false))';
const newSlot = oldSlot.replace('key: "billion-context"', 'key: "bili-context-patch"');
assert.ok(upstream.includes(oldSlot));
assert.ok(patched.includes(newSlot));
for (const broken of [upstream.replace(oldSlot, "void 0"), upstream.replace(oldSlot, "(" + oldSlot + "," + oldSlot + ")"), upstream.replace(oldSlot, oldSlot.replace('key: "billion-context"', 'key: "unknown"'))]) {
  assert.throws(() => patchBiliClientBundle(broken), /bundle config/);
}
function registrations(text) {
  const entries = [];
  const ctx = {
    effect(callback) { return callback(); },
    on() {},
    remote: {settings: {}, llm: {}},
    locale: { define() {}, register: () => () => {}, bind: () => key => key, t: key => key, getSnapshot: () => ({revision: 0}), subscribe: () => () => {} },
    slots: {
      inject(_name, callback) { callback(); },
      register(options, component) { entries.push({options, component}); },
      entries: name => entries.filter(entry => entry.options.name === name),
      getVersion: () => entries.length,
      subscribe: () => () => {},
    },
  };
  let exported;
  const storage = {getItem: () => null};
  runInNewContext(text, {
    window: { __ModuleLoader__: {load({factory}) { exported = factory(() => ({})); }}, localStorage: storage },
    localStorage: storage, console, URL, Map, Set,
  });
  exported.apply(ctx);
  return {ctx, entries};
}
const finalClient = readFileSync(join(repo, "lib/client.js"), "utf8");
const current = registrations(finalClient);
assert.deepEqual(current.entries.filter(entry => entry.options.name === "plugins.bundle.config").map(entry => entry.options.key), ["bili-context-patch"]);
const prior = registrations(finalClient.replace(newSlot, oldSlot));
assert.equal(prior.entries.some(entry => entry.options.name === "plugins.bundle.config" && entry.options.key === "bili-context-patch"), false);
const sourceLayer = readFileSync(join(repo, "vendor/billion-context/dsh.bundle.patch.yml"), "utf8");
const nextLayer = patchWrapperRetryPolicy(sourceLayer);
assert.equal(patchWrapperRetryPolicy(nextLayer), nextLayer);
assert.ok(patchWrapperRetryPolicy(sourceLayer.replaceAll("TRANSPORT,", "TRANSPORT, FUTURE_HOST_CODE,")).includes("FUTURE_HOST_CODE"));
for (const broken of [sourceLayer.replace("- id: llm-deepseek\n", ""), sourceLayer.replace("mode: normal", "mode: always"), sourceLayer.replace("TRANSPORT,", "TRANSPORT, TRANSPORT,")]) assert.throws(() => patchWrapperRetryPolicy(broken), /retry policy/);
const rows = yaml.parse(readFileSync(join(repo, "dsh.bundle.patch.yml"), "utf8"), {customTags: [{tag: "tag:yaml.org,2002:js", resolve: value => ({__jsExpr: value})}]});
const originalRows = yaml.parse(sourceLayer);
for (const id of ["llm-deepseek", "llm-deepseek-account"]) {
  const codes = rows.find(row => row.id === id).config.retryPolicy.retryableCodes;
  for (const code of [...originalRows.find(row => row.id === id).config.retryPolicy.retryableCodes, "INVALID_TOOL_ARGUMENTS", "MALFORMED_RESPONSE"]) assert.ok(codes.includes(code));
}
if (modules) {
  const manager = readFileSync(join(modules, "@deepseek-ai/dsh-client-ui-plugin-manager/lib/client.js"), "utf8");
  const fn = uniqueBlockSpan(manager, "actual config ledger", "function configLedgerSource(ctx)").block;
  const ledger = ctx => runInNewContext(fn + "\nconfigLedgerSource(ctx).getSnapshot();", {
    ctx, SLOTS: ["plugins.item", "plugins.group", "plugins.bundle.hidden", "plugins.item.hidden", "plugins.bundle.config", "plugins.row.config", "settings.section"],
    _deepseek_ai_dsh_client_ui_slots_client: {resolveSlotLabel: label => typeof label === "function" ? label() : label},
  });
  assert.equal(ledger(current.ctx).bundles.has("bili-context-patch"), true);
  assert.equal(ledger(prior.ctx).bundles.has("bili-context-patch"), false);
  assert.ok(manager.includes("ledger.bundles.has(pkg.name)"));
  assert.ok(manager.includes("entryKey:pkg.name"));
  const llm = readFileSync(join(modules, "@deepseek-ai/dsh-llm/lib/index.js"), "utf8");
  const begin = llm.indexOf("const DEFAULT_MAX_RETRIES =");
  const end = llm.indexOf("const backoffSchema", begin);
  assert.ok(begin >= 0 && end > begin);
  const defaults = llm.slice(begin, end);
  const policy = uniqueBlockSpan(llm, "actual retry policy", "function resolveRetryPolicy(config, path)").block;
  const helpers = ["validateKeys", "resolveBackoff"].map(name => uniqueBlockSpan(llm, name, "function " + name + "(").block).join("\n");
  const resolvePolicy = runInNewContext(defaults + helpers + policy + "\nresolveRetryPolicy;", {
    EMPTY_RESPONSE_CODE: "EMPTY_RESPONSE", MAX_TIMER_DELAY_MS: 2147483647,
    NORMAL_POLICY_KEYS: new Set(["mode", "maxRetries", "retryableCodes", "backoff"]),
    ALWAYS_POLICY_KEYS: new Set(["mode", "maxRetries", "retryableCodes", "backoff"]),
    BACKOFF_KEYS: new Set(["initialDelayMs", "maxDelayMs", "jitterRatio"]),
  });
  const stock = resolvePolicy(undefined, "stock");
  assert.ok(stock.retryableCodes.includes("INVALID_TOOL_ARGUMENTS"));
  for (const id of ["llm-deepseek", "llm-deepseek-account"]) {
    const config = rows.find(row => row.id === id).config.retryPolicy;
    const resolved = resolvePolicy(config, id);
    for (const code of stock.retryableCodes) assert.ok(resolved.retryableCodes.includes(code), id + " must retain " + code);
    assert.ok(resolved.retryableCodes.includes("MALFORMED_RESPONSE"));
    assert.equal(resolvePolicy(originalRows.find(row => row.id === id).config.retryPolicy, id).retryableCodes.includes("INVALID_TOOL_ARGUMENTS"), false);
    assert.equal(resolvePolicy({...config, retryableCodes:["CUSTOM_USER_CODE"]}, id).retryableCodes[0], "CUSTOM_USER_CODE");
  }
  const version = await assertDshHostVersionBridge(join(repo, "vendor/billion-context/dist"), join(modules, "@deepseek-ai/dsh/package.json"));
  console.log("OK actual host " + version + " manifest → launcher/register/heartbeat → compatibility JSON");
  console.log("OK actual host manager ledger and retry resolution; old artifacts reproduce both failures");
}
console.log("OK wrapper package addressing, retry defaults, future codes, idempotence and negative anchors");
