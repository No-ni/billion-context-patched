#!/usr/bin/env node
// Real Cordis, Loader, AgentPresetRegistry and AgentPreset. Full shipped native
// and gate apply run without App, user profile, database or network. Only proxy
// startup, prerequisite services and leaf plugins are doubles. Fixtures are
// isolated; --bili selects a build for negative regression checks.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
// Host YAML parser below preserves the Loader's !!js expression dialect.

const option = key => { const n = process.argv.indexOf(key); return n < 0 ? undefined : process.argv[n + 1]; };
const host = option("--host-modules") ?? process.env.DSH_HOST_MODULES;
if (!host) throw new Error("use --host-modules <DSH node_modules directory>");
const modules = resolve(host);
const bili = resolve(option("--bili") ?? fileURLToPath(new URL("../vendor/billion-context", import.meta.url)));
const scratch = mkdtempSync(join(tmpdir(), "bili-compaction-host-"));
const dist = join(scratch, "dist");
cpSync(join(bili, "dist"), dist, { recursive: true });
writeFileSync(join(scratch, "package.json"), '{"type":"module"}');
const beforeEnv = { ...process.env };
const globals = ["__BILI_DSH_COMPACTION_VERDICT__", "__BILI_DSH_COMPACTION_GATE_TELEMETRY__"];
const beforeGlobals = globals.map(key => globalThis[key]);
const originalFetch = globalThis.fetch;
let bootstrapCalls = 0;
globalThis.__biliCompactionBootstrap = async () => { bootstrapCalls++; return { origin: undefined }; };
globalThis.fetch = async () => { throw new Error("network forbidden in compaction host check"); };
// Prevent all native config/log discovery from reaching the user's home.
for (const key of ["BILI_CONFIG", "BILI_CONFIG_FILE", "DSH_HOME", "HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) process.env[key] = join(scratch, "isolated-home");
for (const key of ["BILLION_CONTEXT_PROXY", "BILI_NATIVE_ORIGIN", "BILI_PROVIDER_REWRITES", "BILLION_CONTEXT_PLUGIN", "BILI_NATIVE_DSH", "NODE_TEST_CONTEXT"]) delete process.env[key];
process.env.NODE_TEST_CONTEXT = "compaction-host";
process.env.BILI_NATIVE_DSH = "1";
const stub = "data:text/javascript," + encodeURIComponent("export const LAUNCHER_DEFAULT_HOST='127.0.0.1';export const ensureProxyRunning=(...args)=>globalThis.__biliCompactionBootstrap(...args);export const requestInstanceShutdown=()=>{throw new Error('shutdown forbidden')};");
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(pathToFileURL(dist).href) && /\/bili-[A-Z0-9]+\.js$/.test(specifier)) {
    const file = fileURLToPath(new URL(specifier, context.parentURL));
    if (readFileSync(file, "utf8").includes("async function ensureProxyRunning(")) return { url: stub, shortCircuit: true };
  }
  if (specifier.startsWith("@deepseek-ai/")) {
    const [scope, name, ...rest] = specifier.split("/");
    const root = join(modules, scope, name);
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const pick = value => typeof value === "string" ? value : value?.node ? pick(value.node) : value?.import ? pick(value.import) : value?.default ? pick(value.default) : undefined;
    const key = rest.length ? "./" + rest.join("/") : ".";
    const target = key === "./package.json" ? "package.json" : pick(typeof manifest.exports === "string" ? manifest.exports : manifest.exports?.[key]) ?? manifest.main;
    if (!target) throw new Error("missing host module export: " + specifier);
    return { url: pathToFileURL(join(root, target)).href, shortCircuit: true };
  }
  return next(specifier, context);
} });
const contexts = [];
let native;
const settle = async ctx => {
  for (let n = 0; n < 5; n++) {
    for (const runtime of ctx.registry.values()) for (const fiber of runtime.fibers) await fiber.await();
    await new Promise(done => setTimeout(done, 0));
  }
};
try {
  const { Context, Service } = await import("@deepseek-ai/cordis");
  const { Loader } = await import("@deepseek-ai/cordis-plugin-loader");
  const { default: AgentPresetRegistry } = await import("@deepseek-ai/dsh-agent-preset-registry");
  const { default: AgentPreset } = await import("@deepseek-ai/dsh-agent-preset");
  const { default: group } = await import("@deepseek-ai/cordis-plugin-group");
  const { parseEntryYaml } = await import("@deepseek-ai/cordis-plugin-include");
  native = await import(pathToFileURL(join(dist, "agent/dsh-native.js")));
  const gate = await import(pathToFileURL(join(dist, "agent/dsh-compaction-gate.js")));
  const BASIC = "@deepseek-ai/dsh-compaction-basic";
  const COMMAND = "@deepseek-ai/dsh-command-compact";
  const CUSTOM = "custom-compaction-plugin";
  const make = async () => {
    const ctx = new Context(); ctx.baseUrl = pathToFileURL(join(scratch, "fixture.mjs")).href; contexts.push(ctx);
    const loader = new Loader(ctx);
    const calls = [];
    ctx.reflect.provide("tools", { register() {}, get() {} });
    ctx.reflect.provide("commands", { register() {} });
    ctx.reflect.provide("agents", {});
    ctx.reflect.provide("sessionProjections", { async register() { return { stateOf() { return null; } }; } });
    loader.builtins["agent-preset"] = AgentPreset;
    loader.builtins.group = group;
    // Leaf execution is observed, but no real compaction/model call is made.
    loader.internal = { async import(name) { return name === "@deepseek-ai/dsh-agent-preset" ? { default: AgentPreset } : { name, apply(_ctx, config) { calls.push({ name, config }); } }; } };
    await settle(ctx);
    return { ctx, loader, calls };
  };
  const registryFor = async ctx => {
    const fiber = ctx.plugin(AgentPresetRegistry, {});
    await fiber.await(); await settle(ctx);
    const registry = ctx.get("agentPresets");
    assert(registry instanceof AgentPresetRegistry, "the real AgentPresetRegistry must be active");
    return { registry: registry[Symbol.for("cordis.original")] ?? registry, fiber };
  };
  const register = async (ctx, definition) => {
    let off, caller;
    const fiber = ctx.inject(["agentPresets"], async inner => { caller = inner; off = await inner.agentPresets.register(definition); inner.effect(() => off); });
    await fiber.await(); await settle(ctx);
    return { fiber, caller };
  };
  const records = registry => [...registry.definitions.values()];
  const entries = record => [...record.generation.mount.tree.entries()];
  const basicEntry = record => entries(record).find(entry => entry.options.name === BASIC);
  for (const order of ["registry-first", "gate-first"]) {
    delete globalThis.__BILI_DSH_COMPACTION_VERDICT__;
    delete globalThis.__BILI_DSH_COMPACTION_GATE_TELEMETRY__;
    const { ctx, loader, calls } = await make();
    let service = order === "registry-first" ? await registryFor(ctx) : undefined;
    let nativeFiber, gateFiber;
    if (order === "gate-first") { gateFiber = ctx.plugin(gate); await gateFiber.await(); }
    nativeFiber = ctx.plugin(native); await nativeFiber.await();
    gateFiber ??= ctx.plugin(gate); await gateFiber.await(); await settle(ctx);
    assert.equal(ctx.get("biliBasicCompactionPolicy").owner, "billion-context", "gate policy must not wait for optional registry");
    service ??= await registryFor(ctx);
    const { registry } = service;
    const original = AgentPresetRegistry.prototype.register;
    const didWrap = registry.register !== original;
    const input = { id: "direct-" + order, isolate: { compaction: true }, plugins: [
      { id: "renamed-basic", name: BASIC, config: { auto: true }, isolate: { compaction: true } },
      { id: "renamed-command", name: COMMAND },
      { id: "custom", name: CUSTOM },
    ] };
    const invocation = await register(ctx, input);
    const record = records(registry).find(record => record.config.id === input.id);
    assert.equal(record.context.fiber, invocation.caller.fiber, "wrapper must preserve registering caller context");
    assert.equal(input.plugins[0].disabled, undefined, "do not mutate caller definition");
    assert(record.generation, "actual direct preset mount: " + record.broken);
    const row = basicEntry(record);
    assert(row, "inspect the actual retained Loader row");
    console.log(`  ${order}: actual row ${row.options.id} disabled=${row.disabled} auto=${row.options.config.auto} registryWrapped=${didWrap}`);
    assert.equal(row.disabled, true, "actual direct Loader row must be disabled");
    assert.equal(record.config.plugins[0].disabled, true, "direct runtime registration must disable known compaction");
    assert(didWrap, order + ": actual registry must be wrapped");
    assert.equal(calls.some(call => call.name === BASIC), false, "known compaction must never start");
    assert(calls.some(call => call.name === CUSTOM), "unknown custom plugin must remain active");
    assert.equal(record.config.isolate, input.isolate, "preserve definition isolation metadata");
    // The four actual host declarations still pass through internal/config.
    for (const id of ["standard", "ptc", "minimal", "cordis"]) {
      const file = join(modules, "@deepseek-ai/dsh-web-app/presets", id + ".patch.yml");
      assert(existsSync(file), "missing actual host preset " + id);
      const declared = parseEntryYaml(readFileSync(file, "utf8"))[0].insert[0];
      await loader.root.update([declared]); await loader.await(); await settle(ctx);
      const preset = records(registry).find(record => record.config.id === id);
      assert(preset?.generation, id + ": actual preset mounted: " + preset?.broken);
      assert.equal(basicEntry(preset).disabled, true, id + ": nested compaction disabled");
      assert(entries(preset).filter(entry => entry.options.name === COMMAND).every(entry => entry.disabled));
      assert(entries(preset).filter(entry => entry.options.name === "@deepseek-ai/dsh-compaction-tool-result-pruner").every(entry => !entry.disabled), "do not disable unknown compaction-related plugin");
    }
    assert(globalThis.__BILI_DSH_COMPACTION_GATE_TELEMETRY__.runtimeWrapped);
    await loader.root.update([]); await loader.await();
    await invocation.fiber.dispose();
    // Provider unload/replacement releases the injected owner; a late service
    // gets a fresh guard and disposal must restore its inherited method.
    await service.fiber.dispose(); await settle(ctx);
    assert.equal(registry.register, original, "service unload restores old registry");
    service = await registryFor(ctx);
    assert.notEqual(service.registry.register, original, "replacement registry wrapped");
    await gateFiber.dispose(); await settle(ctx);
    assert.equal(service.registry.register, original, "gate disposal restores replacement registry");
    assert.equal(Object.hasOwn(service.registry, "register"), false, "restore inherited descriptor exactly");
    const after = await register(ctx, { id: "after-dispose", isolate: { compaction: false }, plugins: [{ id: "after-basic", name: BASIC, config: { auto: true }, isolate: { compaction: true } }] });
    const resumed = records(service.registry).find(record => record.config.id === "after-dispose");
    assert(resumed.generation, "after-dispose preset: " + resumed.broken);
    assert(basicEntry(resumed), "after-dispose basic row must exist");
    assert.equal(basicEntry(resumed).disabled, false, "native compaction resumes after gate disposal");
    assert.equal(resumed.config.isolate.compaction, false, "definition metadata remains untouched");
    await after.fiber.dispose(); await nativeFiber.dispose(); await ctx.fiber.dispose();
    native._resetRegisterForTest(undefined);
    console.log("  OK four real host presets, service replacement and dispose restoration");
  }
  // A caller already waiting on the gate policy must not win the activation
  // race and register before the runtime service wrapper is installed.
  {
    delete globalThis.__BILI_DSH_COMPACTION_VERDICT__;
    const { ctx } = await make();
    const { registry } = await registryFor(ctx);
    await ctx.plugin(native).await();
    const waiting = ctx.inject(["agentPresets", "biliBasicCompactionPolicy"], async inner => {
      const off = await inner.agentPresets.register({ id: "policy-race", plugins: [{ id: "race-basic", name: BASIC, config: { auto: true }, isolate: { compaction: true } }] });
      inner.effect(() => off);
    });
    await ctx.plugin(gate).await(); await waiting.await(); await settle(ctx);
    const record = records(registry).find(record => record.config.id === "policy-race");
    assert.equal(basicEntry(record).disabled, true, "policy release must follow runtime guard installation");
    await ctx.fiber.dispose(); native._resetRegisterForTest(undefined);
    console.log("  OK policy-release runtime registration race");
  }
  // Disposing a gate while the optional service is absent must cancel its
  // queued injection, not wrap a provider that appears after disposal.
  {
    const { ctx } = await make();
    const queued = ctx.plugin(gate); await queued.await();
    await queued.dispose();
    const { registry } = await registryFor(ctx);
    assert.equal(registry.register, AgentPresetRegistry.prototype.register, "disposed gate cannot wrap a late provider");
    await ctx.fiber.dispose();
    console.log("  OK gate disposed before optional registry arrival");
  }
  // Existing explicit native-off switch must leave BOTH runtime and nested rows
  // alone. No isolate-field opt-out is invented by the patch.
  delete globalThis.__BILI_DSH_COMPACTION_VERDICT__;
  process.env.BILI_NATIVE_DSH = "0";
  const { ctx, loader } = await make();
  const { registry } = await registryFor(ctx);
  await ctx.plugin(native).await(); await ctx.plugin(gate).await(); await settle(ctx);
  assert.equal(globalThis.__BILI_DSH_COMPACTION_VERDICT__, undefined);
  const off = await register(ctx, { id: "native-off", plugins: [{ id: "off-basic", name: BASIC, config: { auto: true }, isolate: { compaction: true } }] });
  assert.equal(basicEntry(records(registry)[0]).disabled, false);
  await loader.root.update([{ id: "off-preset", name: "@deepseek-ai/dsh-agent-preset", config: { id: "nested-off", plugins: [{ id: "off-basic", name: BASIC, config: { auto: true }, isolate: { compaction: true } }] } }]);
  await loader.await(); await settle(ctx);
  assert.equal(basicEntry(records(registry).find(record => record.config.id === "nested-off")).disabled, false);
  await off.fiber.dispose(); await ctx.fiber.dispose();
  console.log("  OK BILI_NATIVE_DSH=0 permits runtime and nested compaction");
  assert.equal(bootstrapCalls, 0, "NODE_TEST_CONTEXT must not bootstrap a proxy");
  console.log("compaction host checks passed (real host " + JSON.parse(readFileSync(join(modules, "@deepseek-ai/dsh/package.json"))).version + ")");
} finally {
  for (const ctx of contexts.reverse()) { try { await ctx.fiber.dispose(); } catch {} }
  native?._resetRegisterForTest(undefined);
  if (native?._settleNativeForTest) await native._settleNativeForTest();
  hooks.deregister(); globalThis.fetch = originalFetch;
  delete globalThis.__biliCompactionBootstrap;
  for (const key of Object.keys(process.env)) if (!(key in beforeEnv)) delete process.env[key];
  Object.assign(process.env, beforeEnv);
  globals.forEach((key, i) => { if (beforeGlobals[i] === undefined) delete globalThis[key]; else globalThis[key] = beforeGlobals[i]; });
  rmSync(scratch, { recursive: true, force: true });
}
