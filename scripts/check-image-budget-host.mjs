#!/usr/bin/env node
// Actual Cordis/Loader, SettingsForms, LlmRuntime, PI adapter and provider-row
// plugins. Only config-editor persistence is a temporary-file test double.
// No application/profile/database, model request, credential or network access.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const option = name => {
  const index = process.argv.indexOf(name);
  return index < 0 ? undefined : process.argv[index + 1];
};
const host = option("--host-modules") ?? process.env.DSH_HOST_MODULES;
if (!host) throw new Error("use --host-modules <actual DSH node_modules directory>");
const modules = resolve(host);
const repo = fileURLToPath(new URL("../", import.meta.url));
const defaultsPath = realpathSync(resolve(option("--defaults") ?? join(repo, "lib/defaults.js")));
const regressed = process.argv.includes("--expect-regressed");
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith("@deepseek-ai/")) {
    const [scope, name, ...rest] = specifier.split("/");
    const root = join(modules, scope, name);
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const pick = value => typeof value === "string" ? value : value?.node ? pick(value.node) : value?.import ? pick(value.import) : value?.default ? pick(value.default) : undefined;
    const key = rest.length ? "./" + rest.join("/") : ".";
    const target = pick(typeof manifest.exports === "string" ? manifest.exports : manifest.exports?.[key]) ?? manifest.main;
    if (!target) throw new Error("missing host module export: " + specifier);
    return { url: pathToFileURL(join(root, target)).href, shortCircuit: true };
  }
  // A saved old defaults.js can live in /tmp, without copying vendor code.
  if (context.parentURL === pathToFileURL(defaultsPath).href && specifier.startsWith("../vendor/")) {
    return { url: pathToFileURL(join(repo, specifier.slice(3))).href, shortCircuit: true };
  }
  return next(specifier, context);
} });
const task = mkdtempSync(join(tmpdir(), "bili-image-budget-host-"));
const contexts = [];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const eventually = async (predicate, label) => {
  const end = Date.now() + 5000;
  while (!await predicate()) {
    if (Date.now() > end) throw new Error("timed out: " + label);
    await pause(10);
  }
};
const keys = ["requestImageMaxBytes", "requestImagePixelBudget", "maxRequestImageBytes", "maxRequestImages", "imageOffloadCountQuantum"];
const standard = [153600, 1440000, 3670016, 20, 10];
const budget = config => keys.map(key => config[key]);
let checks = 0;
const ok = label => { checks++; console.log("  OK " + label); };
try {
  const { Context } = await import("@deepseek-ai/cordis");
  const { Loader } = await import("@deepseek-ai/cordis-plugin-loader");
  const { SettingsForms } = await import("@deepseek-ai/dsh-settings");
  const { LlmRuntime } = await import("@deepseek-ai/dsh-llm");
  const pi = await import("@deepseek-ai/dsh-llm-pi-ai");
  const provider = await import("@deepseek-ai/dsh-llm-pi-ai/provider");
  const { imageBudgetOps, installImageBudgetDefaults } = await import(pathToFileURL(defaultsPath));
  assert.equal(provider.name, "llm-pi-ai-provider");
  assert.equal(provider.Config.dict.provider.type, "string");
  assert.equal(provider.Config.dict.provider.meta.required, true);
  for (const key of keys) {
    assert.equal(provider.Config.dict[key].type, "number");
    assert.equal(provider.Config.dict[key].meta.volatile, true);
  }
  const ctx = new Context();
  contexts.push(ctx);
  const loader = new Loader(ctx);
  for (const runtime of ctx.registry.values()) for (const fiber of runtime.fibers) await fiber.await();
  await ctx.plugin(LlmRuntime);
  ctx.reflect.provide("profileContext", { home: task, name: "isolated-image-budget" });
  const settingsFile = join(task, "settings.json");
  const configPath = join(task, "bili.json");
  const backupPath = configPath + ".image-budget-backup.json";
  writeFileSync(configPath, "{}");
  const persist = () => writeFileSync(settingsFile, JSON.stringify([...loader.entries()].map(entry => entry.options)));
  let injectEdit, injectNs, rejectedNs, hideRoot = false, edits = 0, conflicts = 0;
  ctx.reflect.provide("configEditor", {
    entries: () => [...loader.entries()].filter(entry => !hideRoot || entry.options.id !== "arbitrary-root-id"),
    configuration: () => [...loader.entries()].map(entry => ({ entry, inherited: {}, override: entry.options.config ?? {} })),
    async edit(entry, change) {
      edits++;
      if (entry.options.id === rejectedNs) throw new Error("fixture route is read only");
      if (injectEdit && (injectNs === undefined || injectNs === entry.options.id)) {
        const inject = injectEdit;
        injectEdit = undefined;
        injectNs = undefined;
        await inject(entry);
      }
      let next;
      try { next = change(structuredClone(entry.options.config ?? {}), {}); }
      catch (error) { if (error.code === "SETTINGS_CONFLICT") conflicts++; throw error; }
      await entry.update({ config: next });
      persist();
    },
  });
  loader.builtins.pi = pi;
  loader.builtins.provider = provider;
  // Same budget-shaped schema, but not the PI plugin: a row-name decoy.
  loader.builtins.decoy = { name: "unrelated-provider", Config: provider.Config, apply() {} };
  const profile = name => ({ api: "openai-completions", baseURL: "https://" + name + ".invalid/v1", models: [{ id: "fixture", contextWindow: 32768, maxTokens: 4096 }] });
  let options = [
    { id: "llm-pi-ai", name: "cordis:pi", config: { providers: { "fixture-dict": profile("dict") } } },
    { id: "arbitrary-root-id", name: "cordis:provider", config: { provider: "fixture-root", ...profile("root"), requestImageMaxBytes: 180000 } },
    { id: "llm-pi-ai-provider-lookalike", name: "cordis:decoy", config: { provider: "decoy", ...profile("decoy") } },
  ];
  await loader.root.update(options);
  await loader.await();
  const settingsFiber = await ctx.plugin(SettingsForms);
  const root = () => loader.store["arbitrary-root-id"].options.config;
  const dict = () => loader.store["llm-pi-ai"].options.config.providers["fixture-dict"];
  const routes = () => ctx.llm.listConfigurableProviders();
  const rootRoute = routes().find(route => route.provider === "fixture-root");
  const dictRoute = routes().find(route => route.provider === "fixture-dict");
  assert.deepEqual([rootRoute.settingsNs, rootRoute.settingsPath], ["arbitrary-root-id", []]);
  assert.deepEqual([dictRoute.settingsNs, dictRoute.settingsPath], ["llm-pi-ai", ["providers", "fixture-dict"]]);
  const descriptor = ctx.settings.describe().find(row => row.ns === rootRoute.settingsNs);
  assert.equal(descriptor.user.provider, undefined, "SettingsForms hides nonvolatile provider identity");
  const ops = imageBudgetOps({}, descriptor, rootRoute, loader.store[rootRoute.settingsNs]);
  if (regressed) {
    assert.equal(ops.length, 0, "the saved old implementation must miss the actual independent PI row");
    assert.equal(imageBudgetOps({}, ctx.settings.describe().find(row => row.ns === "llm-pi-ai"), dictRoute).length, 3);
    ok("saved old implementation misses root-row budgets while still supporting the actual PI dict route");
  } else {
    assert.deepEqual(ops.map(op => op.path), keys.map(key => [key]));
    ok("actual host directory and plugin schema identify root PI rows without row-name heuristics");
    // An unknown directory entry with a familiar provider/id is not sufficient.
    const decoyRoute = { provider: "decoy", settingsNs: "llm-pi-ai-provider-lookalike", settingsPath: [] };
    const decoyRow = ctx.settings.describe().find(row => row.ns === decoyRoute.settingsNs);
    assert.deepEqual(imageBudgetOps({}, decoyRow, decoyRoute, loader.store[decoyRoute.settingsNs]), []);
    assert.deepEqual(imageBudgetOps({}, descriptor, { ...rootRoute, provider: "wrong" }, loader.store[rootRoute.settingsNs]), []);
    assert.deepEqual(imageBudgetOps({}, descriptor, rootRoute), []);
    const catalog = routes().find(route => route.settingsNs === "llm-pi-ai" && route.provider !== "fixture-dict");
    assert.ok(catalog, "the actual PI directory must contain dormant catalog providers");
    assert.deepEqual(imageBudgetOps({}, ctx.settings.describe().find(row => row.ns === "llm-pi-ai"), catalog), []);
    ok("unknown rows, mismatched provider identities and unconfigured catalog routes are not written");
    const boot = async () => {
      const fiber = await ctx.plugin({ name: "fixture-image-budget", apply(scope) {
        installImageBudgetDefaults(scope, { ready: Promise.resolve(true), configPath: () => configPath, readConfig: path => JSON.parse(readFileSync(path, "utf8")) });
      } });
      return fiber;
    };
    let current = await boot();
    await eventually(() => JSON.stringify(budget(root())) === JSON.stringify(standard) && JSON.stringify(budget(dict())) === JSON.stringify(standard), "root and dict default budgets");
    assert.equal(Object.keys(loader.store["llm-pi-ai"].options.config.providers).length, 1);
    assert.equal(budget(loader.store[decoyRoute.settingsNs].options.config).filter(value => value !== undefined).length, 0);
    assert.ok(JSON.parse(readFileSync(settingsFile, "utf8")).some(row => row.id === rootRoute.settingsNs && row.config.maxRequestImageBytes === standard[2]));
    const rootBackup = JSON.parse(readFileSync(backupPath, "utf8")).entries.find(entry => entry.ns === rootRoute.settingsNs);
    assert.deepEqual(rootBackup.path, []);
    assert.equal(rootBackup.provider, "fixture-root");
    assert.deepEqual(rootBackup.fields.map(field => field.name), keys);
    ok("actual SettingsForms persists all five root/dict budgets and restorable root identity");

    // A real disabled Entry stays authored but loses its runtime/descriptor.
    // Successful describe() therefore cannot be used as deletion evidence.
    await loader.store[rootRoute.settingsNs].update({ disabled: true });
    await loader.await();
    ctx.settings.describe();
    ctx.emit("settings/document-updated");
    await pause(100);
    assert.ok(!ctx.settings.describe().some(row => row.ns === rootRoute.settingsNs));
    assert.ok(JSON.parse(readFileSync(backupPath, "utf8")).entries.some(entry => entry.ns === rootRoute.settingsNs));
    await current.dispose();
    assert.equal(root().requestImageMaxBytes, standard[0]);
    assert.ok(JSON.parse(readFileSync(backupPath, "utf8")).entries.some(entry => entry.ns === rootRoute.settingsNs));
    await loader.store[rootRoute.settingsNs].update({ disabled: false });
    await loader.await();
    ctx.settings.describe();
    current = await boot();
    await pause(100);
    await current.dispose();
    assert.equal(root().requestImageMaxBytes, 180000);
    assert.equal(root().requestImagePixelBudget, undefined);
    assert.ok(!existsSync(backupPath));
    ok("real disabled root entries keep backups through unload and restore after re-enable/cold boot");
    current = await boot();
    await eventually(() => root().requestImageMaxBytes === standard[0], "budget after disabled restore");
    hideRoot = true;
    ctx.settings.describe();
    ctx.emit("settings/document-updated");
    await pause(100);
    assert.ok(JSON.parse(readFileSync(backupPath, "utf8")).entries.some(entry => entry.ns === rootRoute.settingsNs));
    await current.dispose();
    assert.equal(root().requestImageMaxBytes, standard[0]);
    assert.ok(existsSync(backupPath));
    hideRoot = false;
    ctx.settings.describe();
    current = await boot();
    await pause(100);
    await current.dispose();
    assert.equal(root().requestImageMaxBytes, 180000);
    assert.ok(!existsSync(backupPath));
    ok("a temporarily absent configEditor root is not deletion and cold restore waits for trusted identity");
    current = await boot();
    await eventually(() => root().requestImageMaxBytes === standard[0], "budget after temporary absence");

    const explicit = [120000, 900000, 1100000, 20, 15];
    injectEdit = async entry => {
      await entry.update({ config: { ...entry.options.config, timeoutMs: 456 } });
      ctx.settings.describe();
    };
    writeFileSync(configPath, JSON.stringify(Object.fromEntries(keys.map((key, index) => [key, explicit[index]]))));
    ctx.emit("settings/document-updated");
    await eventually(() => JSON.stringify(budget(root())) === JSON.stringify(explicit) && JSON.stringify(budget(dict())) === JSON.stringify(explicit), "explicit budgets and fresh-revision retry");
    assert.equal(conflicts, 1);
    assert.equal(loader.store["llm-pi-ai"].options.config.timeoutMs, 456);
    ok("explicit PI values override both layouts and a real SETTINGS_CONFLICT retries only the current route");
    injectNs = rootRoute.settingsNs;
    injectEdit = async entry => {
      await entry.update({ config: { ...entry.options.config, timeoutMs: 987 } });
      ctx.settings.describe();
    };
    const rootConflicts = conflicts;
    writeFileSync(configPath, JSON.stringify({ requestImageMaxBytes: 125000 }));
    ctx.emit("settings/document-updated");
    await eventually(() => root().requestImageMaxBytes === 125000 && dict().requestImageMaxBytes === 125000, "root conflict retry");
    assert.equal(conflicts, rootConflicts + 1);
    assert.equal(root().timeoutMs, 987);
    ok("an independent root-row SETTINGS_CONFLICT also retries from the latest entry config");

    // User modifications are preserved even if a subsequent plugin pass writes
    // its required budget back on top: restoration follows the latest user value.
    await loader.store[rootRoute.settingsNs].update({ config: { ...root(), requestImageMaxBytes: 170001 } });
    ctx.settings.describe();
    await eventually(() => root().requestImageMaxBytes === 125000, "reapply after user edit");
    await current.dispose();
    assert.equal(root().requestImageMaxBytes, 170001);
    assert.equal(root().requestImagePixelBudget, undefined);
    assert.equal(root().maxRequestImageBytes, undefined);
    assert.equal(dict().requestImageMaxBytes, undefined);
    assert.ok(!existsSync(backupPath));
    ok("uninstall restores preexisting/latest user values instead of erasing a later user choice");

    writeFileSync(configPath, "{}");
    current = await boot();
    await eventually(() => root().requestImageMaxBytes === standard[0], "second boot");
    const lateId = "another-arbitrary-id";
    options = [...options, { id: lateId, name: "cordis:provider", config: { provider: "fixture-late", ...profile("late") } }];
    // Preserve the live configs when adding/removing rows, as a real editor does.
    options = options.map(option => loader.store[option.id]?.fiber ? { ...option, config: loader.store[option.id].options.config } : option);
    await loader.root.update(options);
    await loader.await();
    const late = () => loader.store[lateId].options.config;
    await eventually(() => late().requestImageMaxBytes === standard[0], "runtime new provider row");
    assert.equal(late().requestImagePixelBudget, standard[1]);
    assert.equal(late().maxRequestImageBytes, standard[2]);
    ok("the actual PI provider registry and settings events budget a newly added root row while running");
    options = options.filter(option => option.id !== lateId).map(option => ({ ...option, config: loader.store[option.id].options.config }));
    await loader.root.update(options);
    await loader.await();
    ctx.settings.describe();
    await eventually(() => !readFileSync(backupPath, "utf8").includes(lateId), "deleted root backup pruning");
    assert.ok(!loader.store[lateId]);
    ok("deleting a root provider row prunes its backup without recreating the row or catalog profile");

    // Reject the dict route repeatedly while a root route behind it succeeds.
    rejectedNs = "llm-pi-ai";
    const warnings = [], warn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    try {
      writeFileSync(configPath, JSON.stringify({ requestImageMaxBytes: 130000 }));
      ctx.emit("settings/document-updated");
      await eventually(() => root().requestImageMaxBytes === 130000, "route failure isolation");
      assert.equal(dict().requestImageMaxBytes, standard[0]);
      assert.ok(warnings.some(message => message.includes("fixture route is read only")));
    } finally { console.warn = warn; rejectedNs = undefined; }
    ok("one route's write failure does not starve a later independent root route");

    // A restore conflict must recompute against the user's new value and leave it.
    injectEdit = async entry => {
      const config = structuredClone(entry.options.config);
      config.providers["fixture-dict"].requestImagePixelBudget = 777777;
      await entry.update({ config });
      ctx.settings.describe();
      injectNs = rootRoute.settingsNs;
      injectEdit = async rootEntry => {
        await rootEntry.update({ config: { ...rootEntry.options.config, maxRequestImageBytes: 999999 } });
        ctx.settings.describe();
      };
    };
    const beforeConflicts = conflicts;
    await current.dispose();
    assert.ok(conflicts > beforeConflicts);
    assert.equal(dict().requestImagePixelBudget, 777777);
    assert.equal(root().requestImageMaxBytes, 170001);
    assert.equal(root().maxRequestImageBytes, 999999);
    assert.equal(conflicts, beforeConflicts + 2);
    assert.ok(!existsSync(backupPath));
    ok("dict and root restoration retry real conflicts against fresh user values and keep modified fields");

    // Restart using an already-written root backup, then unload without any new
    // writes. This exercises records belonging to the previous runtime instance.
    writeFileSync(configPath, "{}");
    current = await boot();
    await eventually(() => root().requestImageMaxBytes === standard[0], "pre-restart budgets");
    await settingsFiber.dispose();
    const shutdownWarnings = [], originalWarn = console.warn;
    console.warn = (...args) => shutdownWarnings.push(args.join(" "));
    try { await current.dispose(); } finally { console.warn = originalWarn; }
    assert.deepEqual(shutdownWarnings, []);
    assert.ok(existsSync(backupPath));
    await ctx.plugin(SettingsForms);
    current = await boot();
    await pause(60);
    await current.dispose();
    assert.equal(root().requestImageMaxBytes, 170001);
    assert.equal(root().maxRequestImageBytes, 999999);
    assert.equal(dict().requestImagePixelBudget, 777777);
    assert.ok(!existsSync(backupPath));
    ok("host shutdown keeps backups without warnings; restart and uninstall restore root and dict records");

    // Independent real host contexts share the proxy file, including the same
    // provider/id. Their profile identity, not PID or provider, owns restoration.
    const other = new Context();
    contexts.push(other);
    const otherLoader = new Loader(other);
    for (const runtime of other.registry.values()) for (const fiber of runtime.fibers) await fiber.await();
    await other.plugin(LlmRuntime);
    other.reflect.provide("profileContext", { home: task, dir: join(task, "other-profile"), name: "other" });
    other.reflect.provide("configEditor", {
      entries: () => [...otherLoader.entries()],
      configuration: () => [...otherLoader.entries()].map(entry => ({ entry, inherited: {}, override: entry.options.config ?? {} })),
      async edit(entry, change) { await entry.update({ config: change(structuredClone(entry.options.config ?? {}), {}) }); },
    });
    otherLoader.builtins.pi = pi;
    otherLoader.builtins.provider = provider;
    await otherLoader.root.update([
      { id: "llm-pi-ai", name: "cordis:pi", config: {} },
      { id: rootRoute.settingsNs, name: "cordis:provider", config: { provider: "fixture-root", ...profile("other"), requestImageMaxBytes: 185000 } },
    ]);
    await otherLoader.await();
    await other.plugin(SettingsForms);
    const otherRoot = () => otherLoader.store[rootRoute.settingsNs].options.config;
    current = await boot();
    await eventually(() => root().requestImageMaxBytes === standard[0], "first real host owner");
    const otherBudget = await other.plugin({ name: "fixture-other-budget", apply(scope) {
      installImageBudgetDefaults(scope, { ready: Promise.resolve(true), configPath: () => configPath, readConfig: path => JSON.parse(readFileSync(path, "utf8")) });
    } });
    await eventually(() => otherRoot().requestImageMaxBytes === standard[0] &&
      JSON.parse(readFileSync(backupPath, "utf8")).entries.filter(entry => entry.ns === rootRoute.settingsNs).length === 2, "two real host owners");
    await current.dispose();
    assert.equal(root().requestImageMaxBytes, 170001);
    assert.equal(otherRoot().requestImageMaxBytes, standard[0]);
    assert.ok(JSON.parse(readFileSync(backupPath, "utf8")).entries.some(entry => entry.ns === rootRoute.settingsNs));
    await otherBudget.dispose();
    assert.equal(otherRoot().requestImageMaxBytes, 185000);
    assert.ok(!existsSync(backupPath));
    ok("two actual hosts sharing a config and provider/id keep distinct profile-owned backups and restore independently");
    assert.ok(edits > 0);
  }
} finally {
  for (const ctx of contexts.reverse()) await ctx.fiber.dispose();
  hooks.deregister();
  rmSync(task, { recursive: true, force: true });
}
console.log("image budget host: " + checks + " checks passed" + (regressed ? " (expected old regression)" : ""));
