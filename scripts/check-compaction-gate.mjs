#!/usr/bin/env node
// Offline checks execute the final gate/shared owner, not a fake registry id
// rewrite. Real caller tracing and actual Loader rows live in check-compaction-host.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Script, runInNewContext } from "node:vm";
import {
  patchBiliCompactionGate, LEGACY_RUNTIME_PRESET_BLOCKS,
  LEGACY_REGISTER_COMPACTION_DISABLE, RUNTIME_PRESET_BLOCK,
  REGISTER_COMPACTION_DISABLE, RUNTIME_PRESET_MARKERS,
} from "./patch-bili-compaction-gate.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const arg = process.argv.indexOf("--bili");
const bili = resolve(arg < 0 ? join(root, "../vendor/billion-context") : process.argv[arg + 1]);
const gateFile = join(bili, "dist/agent/dsh-compaction-gate.js");
const gateSource = readFileSync(gateFile, "utf8");
const chunkDir = join(bili, "dist/chunks");
const sources = existsSync(chunkDir) ? readdirSync(chunkDir).filter(name => name.endsWith(".js")).map(name => readFileSync(join(chunkDir, name), "utf8")) : [gateSource];
const owners = sources.filter(source => source.includes("function presetRegistryOf("));
assert.equal(owners.length, 1, "one final gate registry owner");
const source = owners[0];
assert.equal(patchBiliCompactionGate(source).text, source, "final gate must match the current complete patch");
assert(source.includes(RUNTIME_PRESET_BLOCK), "final build must contain injected runtime registry coverage");
assert.equal(patchBiliCompactionGate(gateSource).text, gateSource);

// Derive legacy fixtures from the current complete build, keeping all unrelated
// helpers. Each recognized historical lookup is accepted only as a full block.
for (const legacy of LEGACY_RUNTIME_PRESET_BLOCKS) {
  const old = source.replace(RUNTIME_PRESET_BLOCK, legacy).replace(REGISTER_COMPACTION_DISABLE, LEGACY_REGISTER_COMPACTION_DISABLE);
  assert.equal(patchBiliCompactionGate(old).text, source, "complete legacy coverage migrates to exact final bytes");
  assert.equal(patchBiliCompactionGate(patchBiliCompactionGate(old).text).text, source);
  assert.throws(() => patchBiliCompactionGate(old.replace('registry.register=definition=>', 'registry.register=changed=>')), /unknown|incomplete/);
}
for (const bad of [
  source.replace(RUNTIME_PRESET_MARKERS[0], ""),
  source.replace(RUNTIME_PRESET_MARKERS[1], ""),
  source + RUNTIME_PRESET_MARKERS[0],
  source.replace("owners:new Set", "owners:new Map"),
  source.replace("function presetRegistryOf(ctx)", "function unknownRegistry(ctx)"),
  source + "function presetRegistryOf(ctx){}",
  source.replace(REGISTER_COMPACTION_DISABLE, LEGACY_REGISTER_COMPACTION_DISABLE),
]) assert.throws(() => patchBiliCompactionGate(bad), /compaction gate/);
if (existsSync(chunkDir)) {
  assert.throws(() => patchBiliCompactionGate(gateSource + gateSource), /compaction gate/);
  assert.throws(() => patchBiliCompactionGate(gateSource.replace("registerCompactionDisable(ctx);", "")), /compaction gate/);
}
new Script(RUNTIME_PRESET_BLOCK + ";" + REGISTER_COMPACTION_DISABLE);
console.log("  OK split/single-owner exact legacy migration, byte idempotence and partial/duplicate rejection");

const scratch = mkdtempSync(join(tmpdir(), "bili-compaction-gate-"));
const keys = ["__BILI_DSH_COMPACTION_VERDICT__", "__BILI_DSH_COMPACTION_GATE_TELEMETRY__"];
const before = keys.map(key => globalThis[key]);
try {
  // Full original module tree is imported; only copying preserves chunk identity.
  cpSync(join(bili, "dist"), join(scratch, "dist"), { recursive: true });
  writeFileSync(join(scratch, "package.json"), '{"type":"module"}');
  const gate = await import(pathToFileURL(join(scratch, "dist/agent/dsh-compaction-gate.js")));
  if (existsSync(chunkDir)) {
    // Recreate the older self-contained gate module from the actual owner,
    // retaining its complete helpers and public gate apply shape.
    const single = source.replace(/export\{[^{}]+\};?\s*$/, "") + '\nvar name="bili-compaction-gate";var inject=[];function apply(ctx){registerCompactionDisable(ctx)}export{apply,inject,name};';
    const oldSingle = single.replace(RUNTIME_PRESET_BLOCK, LEGACY_RUNTIME_PRESET_BLOCKS[0]).replace(REGISTER_COMPACTION_DISABLE, LEGACY_REGISTER_COMPACTION_DISABLE);
    assert.equal(patchBiliCompactionGate(oldSingle).text, single, "old complete single bundle migrates exactly");
    writeFileSync(join(scratch, "single-gate.mjs"), patchBiliCompactionGate(oldSingle).text);
    const singleGate = await import(pathToFileURL(join(scratch, "single-gate.mjs")));
    const rows = [];
    const registry = { register(definition) { rows.push(definition); } };
    globalThis.__BILI_DSH_COMPACTION_VERDICT__ = "active";
    singleGate.apply({ agentPresets: registry, on() {}, reflect: { provide() {} } });
    registry.register({ id: "single-direct", plugins: [{ name: "@deepseek-ai/dsh-compaction-basic" }] });
    assert.equal(rows[0].plugins[0].disabled, true, "complete single gate apply covers runtime registration");
  }
  const BASIC = "@deepseek-ai/dsh-compaction-basic", COMMAND = "@deepseek-ai/dsh-command-compact";
  const fixture = (registry, options = {}) => {
    const callbacks = [], effects = [], handlers = new Map(), provided = [];
    const ctx = {
      on(name, handler) { handlers.set(name, handler); },
      get() { if (options.throwGet) throw new Error("get unavailable"); return registry; },
      reflect: { provide(name, value) { provided.push({ name, value }); } },
      effect(effect) { const off = effect(); effects.push(off); },
    };
    Object.defineProperty(ctx, "agentPresets", { get() { if (options.throwDirect) throw new Error("without inject"); return registry; } });
    if (options.inject) ctx.inject = (deps, callback) => {
      callbacks.push({ deps, callback });
      if (deps.includes("agentPresets") && registry) callback({ ...ctx, agentPresets: registry });
    };
    return { ctx, callbacks, effects, handlers, provided, dispose() { for (const off of effects.reverse()) off?.(); } };
  };
  globalThis.__BILI_DSH_COMPACTION_VERDICT__ = "active";
  const unavailable = fixture(undefined, { throwDirect: true, throwGet: true, inject: true });
  assert.doesNotThrow(() => gate.apply(unavailable.ctx));
  assert.equal(unavailable.provided.find(row => row.name === "biliBasicCompactionPolicy")?.value.owner, "billion-context");
  assert(unavailable.callbacks.some(row => row.deps.includes("agentPresets")), "optional registry must be followed through inject");
  const registered = [];
  const registry = { register(definition, extra) { registered.push({ definition, extra, receiver: this }); return "returned"; } };
  const original = registry.register;
  const late = unavailable.callbacks.find(row => row.deps.includes("agentPresets"));
  late.callback({ ...unavailable.ctx, agentPresets: registry });
  const definition = { id: "custom-direct-id", isolate: { compaction: false }, plugins: [
    { id: "renamed", name: BASIC, config: { auto: true } },
    { name: "cordis:group", group: true, config: [{ name: COMMAND }, { name: "custom-compaction-plugin" }] },
  ] };
  const caller = Object.create(registry);
  assert.equal(registry.register.call(caller, definition, 42), "returned");
  assert.equal(registered[0].receiver, caller, "retain caller receiver");
  assert.equal(registered[0].extra, 42);
  assert.equal(registered[0].definition.plugins[0].disabled, true);
  assert.equal(registered[0].definition.plugins[1].config[0].disabled, true);
  assert.equal(registered[0].definition.plugins[1].config[1], definition.plugins[1].config[1]);
  assert.equal(registered[0].definition.isolate, definition.isolate);
  assert.equal(definition.plugins[0].disabled, undefined);
  const nested = unavailable.handlers.get("internal/config")({}, () => definition);
  assert.equal(nested.plugins[0].disabled, true);
  delete globalThis.__BILI_DSH_COMPACTION_VERDICT__;
  registry.register(definition);
  assert.equal(registered[1].definition, definition, "inactive verdict permits runtime compaction");
  assert.equal(unavailable.handlers.get("internal/config")({}, () => definition), definition, "inactive verdict permits nested compaction");
  unavailable.dispose();
  assert.equal(registry.register, original, "late service wrap restored on disposal");

  globalThis.__BILI_DSH_COMPACTION_VERDICT__ = "active";
  const first = fixture(registry), second = fixture(registry);
  gate.apply(first.ctx); const wrapped = registry.register; gate.apply(second.ctx);
  assert.equal(registry.register, wrapped, "one wrapper for multiple owners");
  first.dispose(); assert.equal(registry.register, wrapped, "remaining owner retains guard");
  second.dispose(); assert.equal(registry.register, original);
  const external = fixture(registry); gate.apply(external.ctx);
  const replacement = function () {};
  registry.register = replacement; external.dispose();
  assert.equal(registry.register, replacement, "do not overwrite another installed method");
  console.log("  OK full gate apply: optional lookup, late registry, structural rows, caller/return, native-off and owned disposal");

  // Prove the historic algorithm cannot satisfy the new late-service regression,
  // without pretending its mock registry exercises Cordis tracing.
  let oldWrapped = false;
  const sandbox = { Symbol, isDshCompactionActive: () => true, countCompactionRows: () => 1,
    noteRuntimePresetCoverage() {}, disableBasicCompaction: rows => rows, noteRuntimeWrapped() { oldWrapped = true; } };
  const oldInstall = runInNewContext(LEGACY_RUNTIME_PRESET_BLOCKS[1] + ";installRuntimePresetCoverage", sandbox);
  oldInstall({ get() { throw new Error("without inject"); }, get agentPresets() { throw new Error("without inject"); } });
  assert.equal(oldWrapped, false, "historic guarded lookup silently missed the runtime registry");
} finally {
  keys.forEach((key, i) => { if (before[i] === undefined) delete globalThis[key]; else globalThis[key] = before[i]; });
  rmSync(scratch, { recursive: true, force: true });
}
console.log("compaction gate compatibility checks passed");
