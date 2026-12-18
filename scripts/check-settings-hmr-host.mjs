#!/usr/bin/env node
// Actual DSH HMR queue, ConfigEditor's exclusive writer, SettingsForms, Cordis,
// Loader and PI plugins. Persistence and profile composition use temporary-file
// fixtures; no application, user profile, model, credential or network access.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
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
assert.equal(JSON.parse(readFileSync(join(modules, "@deepseek-ai/dsh/package.json"), "utf8")).version, "0.3.0-rc.1");
const repo = fileURLToPath(new URL("../", import.meta.url));
const defaultsPath = realpathSync(resolve(option("--defaults") ?? join(repo, "lib/defaults.js")));
const regressed = process.argv.includes("--expect-regressed");
const restoreRegressed = process.argv.includes("--expect-restore-regressed");
const lockRegressed = process.argv.includes("--expect-lock-regressed");
assert.ok([regressed,restoreRegressed,lockRegressed].filter(Boolean).length <= 1, "choose one saved regression");
const hooks = registerHooks({ resolve(specifier, context, next) {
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
  if (context.parentURL?.split("?")[0] === pathToFileURL(defaultsPath).href && specifier.startsWith("../vendor/")) {
    return { url: pathToFileURL(join(repo, specifier.slice(3))).href, shortCircuit: true };
  }
  return next(specifier, context);
} });
const task = mkdtempSync(join(tmpdir(), "bili-settings-hmr-host-"));
const cleanup = () => rmSync(task, { recursive: true, force: true });
process.once("exit", cleanup);
const contexts = [];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const eventually = async (predicate, label) => {
  const end = Date.now() + 5000;
  while (!await predicate()) {
    if (Date.now() > end) throw new Error("timed out: " + label);
    await pause(10);
  }
};
const warnings = [];
const originalWarn = console.warn;
console.warn = (...args) => { warnings.push(args.join(" ")); };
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
  const { default: Hmr } = await import("@deepseek-ai/dsh-hmr");
  const { default: ConfigEditor } = await import("@deepseek-ai/dsh-config-editor");
  const pi = await import("@deepseek-ai/dsh-llm-pi-ai");
  const provider = await import("@deepseek-ai/dsh-llm-pi-ai/provider");
  const accelerator = await import("../vendor/dsh-plugin-model-request-accelerator/lib/index.js");
  const { compilePolicies } = await import("../vendor/dsh-plugin-model-request-accelerator/lib/compress.js");
  const { installCompressionDefaults, installImageBudgetDefaults } = await import(pathToFileURL(defaultsPath));
  const ctx = new Context();
  contexts.push(ctx);
  const loader = new Loader(ctx);
  for (const runtime of ctx.registry.values()) for (const fiber of runtime.fibers) await fiber.await();
  await ctx.plugin(LlmRuntime);
  ctx.reflect.provide("profileContext", { dir: task, home: task, name: "isolated-settings-hmr" });
  writeFileSync(join(task, "package.json"), "{}");
  writeFileSync(join(task, "cordis.patch.yml"), "[]\n");
  // Execute the unmodified host queue without starting HMR's file watchers.
  const hmr = { executing: new AsyncLocalStorage(), operations: Promise.resolve(), closing: false, runExclusive: Hmr.prototype.runExclusive };
  assert.equal(typeof hmr.runExclusive, "function");
  ctx.reflect.provide("hmr", hmr);
  const editor = new ConfigEditor(ctx);
  editor.entries = () => [...loader.entries()];
  editor.configuration = () => [...loader.entries()].map(entry => ({ entry, inherited: {}, override: entry.options.config ?? {} }));
  const persisted = join(task, "settings.json");
  let injectEdit, holdBudget, edits = 0, budgetRequests = 0, budgetEdits = 0, conflicts = 0;
  editor.edit = async (entry, change) => {
    const isBudget = entry.options.id === "llm-pi-ai" || entry.options.id === "independent-pi";
    if (isBudget) budgetRequests++;
    if (isBudget && holdBudget) { const gate = holdBudget; holdBudget = undefined; await gate; }
    return editor.exclusive(async () => {
      assert.equal(hmr.executing.getStore(), true, "the host writer must own an HMR transaction");
      if (entry.fiber?.state !== 2) throw new Error("fixture configuration entry is no longer active");
      edits++;
      if (isBudget) budgetEdits++;
      if (injectEdit && entry.options.id === "bili-context-patch") {
        const inject = injectEdit;
        injectEdit = undefined;
        await inject(entry);
      }
      let next;
      try { next = change(structuredClone(entry.options.config ?? {}), {}); }
      catch (error) { if (error.code === "SETTINGS_CONFLICT") conflicts++; throw error; }
      await entry.update({ config: next });
      writeFileSync(persisted, JSON.stringify([...loader.entries()].map(entry => entry.options)));
    });
  };
  const configPath = join(task, "bili.json");
  const backupPath = configPath + ".image-budget-backup.json";
  writeFileSync(configPath, "{}");
  await ctx.plugin(SettingsForms);
  loader.builtins.pi = pi;
  loader.builtins.provider = provider;
  loader.builtins.defaults = { Config: accelerator.Config, apply(scope) {
    installCompressionDefaults(scope, { namespace: scope.fiber.entry.options.id, ready: Promise.resolve(true) });
    installImageBudgetDefaults(scope, { ready: Promise.resolve(true), configPath: () => configPath, readConfig: path => JSON.parse(readFileSync(path, "utf8")) });
  } };
  const profile = baseURL => ({ api: "openai-completions", baseURL, models: [{ id: "fixture", contextWindow: 32768, maxTokens: 4096 }] });
  injectEdit = async entry => {
    const next = structuredClone(entry.options.config);
    next.providers.partial.encoding = "gzip";
    await entry.update({ config: next });
    ctx.settings.describe();
  };
  const options = [
    { id: "bili-context-patch", name: "cordis:defaults", config: { providers: { off: { enabled: false, encoding: "gzip" }, partial: { minBytes: 321 } } } },
    { id: "llm-pi-ai", name: "cordis:pi", config: { providers: {
      nim: profile("http://154.219.111.56:8080/v1"),
      partial: profile("https://www.didudidu.asia/v1"),
      off: profile("http://154.219.111.56/v1"),
      other: profile("https://other.invalid/v1"),
    } } },
    { id: "independent-pi", name: "cordis:provider", config: { provider: "root", ...profile("http://154.219.111.56:8080/v1") } },
  ];
  await hmr.runExclusive(async () => { await loader.root.update(options); await loader.await(); });
  const wrapper = () => loader.store["bili-context-patch"].options.config;
  const dict = () => loader.store["llm-pi-ai"].options.config.providers;
  const root = () => loader.store["independent-pi"].options.config;
  if (regressed) {
    await eventually(() => warnings.some(line => /compression defaults: HMR transactions cannot be nested/.test(line)) &&
      warnings.some(line => /image budget to llm-pi-ai providers.nim: HMR transactions cannot be nested/.test(line)), "the actual nested HMR failures");
    assert.equal(wrapper().providers.nim, undefined);
    assert.deepEqual(budget(dict().nim), keys.map(() => undefined));
    assert.equal(edits, 0, "the host must reject before the writer or its file locks run");
    ok("saved defaults reproduce both production nested-HMR errors with the real queue and SettingsForms");
  } else {
    await eventually(() => wrapper().providers.nim?.enabled === true &&
      Object.values(dict()).every(config => JSON.stringify(budget(config)) === JSON.stringify(standard)) &&
      JSON.stringify(budget(root())) === JSON.stringify(standard) && existsSync(backupPath) &&
      JSON.parse(readFileSync(backupPath, "utf8")).entries.length >= 5, "compression, every PI route and its persisted restore proof after HMR enable");
    assert.deepEqual(wrapper().providers.nim, { enabled: true, encoding: "auto" });
    assert.deepEqual(wrapper().providers.off, { enabled: false, encoding: "gzip" });
    assert.deepEqual(wrapper().providers.partial, { minBytes: 321, encoding: "gzip", enabled: true });
    assert.equal(wrapper().providers.other, undefined);
    assert.equal(compilePolicies(wrapper()).get("nim").encoding, "br");
    assert.equal(compilePolicies({ providers: loader.store["bili-context-patch"].fiber.effectiveConfig.providers.get() }).get("nim").encoding, "br");
    assert.equal(conflicts, 1);
    assert.ok(JSON.parse(readFileSync(persisted, "utf8")).some(row => row.id === "bili-context-patch" && row.config.providers.nim.enabled));
    ok("HMR enable persists compression defaults, keeps explicit false/gzip and retries a fresh revision; auto selects br");
    for (const config of Object.values(dict())) assert.deepEqual(budget(config), standard);
    assert.deepEqual(budget(root()), standard);
    assert.ok(JSON.parse(readFileSync(backupPath, "utf8")).entries.length >= 5);
    ok("the real HMR writer persists all five PI budgets for every configured dict and independent route");

    // A later HMR event retains the same marker even after its transaction ends.
    await hmr.runExclusive(async () => {
      const entry = loader.store["llm-pi-ai"];
      const next = structuredClone(entry.options.config);
      next.providers.late = profile("http://154.219.111.56:8080/v1");
      await entry.update({ config: next });
      ctx.emit("settings/document-updated");
      ctx.emit("llm/adapters-updated");
    });
    await eventually(() => wrapper().providers.late?.enabled === true && JSON.stringify(budget(dict().late)) === JSON.stringify(standard), "a provider added inside HMR");
    ok("settings/adapters events emitted inside HMR apply both defaults to a late provider");

    await ctx.settings.mutate("bili-context-patch", [{ op: "set", path: ["providers", "nim", "enabled"], value: false }]);
    await hmr.runExclusive(() => ctx.emit("llm/adapters-updated"));
    await pause(50);
    assert.equal(wrapper().providers.nim.enabled, false);
    assert.ok(!warnings.some(line => /HMR transactions cannot be nested/.test(line)), warnings.join("\n"));
    ok("an explicit user disable survives later HMR events without nested-transaction warnings");

    await hmr.runExclusive(async () => {
      await assert.rejects(hmr.runExclusive(() => {}), /HMR transactions cannot be nested/);
      assert.equal(hmr.executing.getStore(), true);
    });
    ok("the original host queue still rejects genuine nested transactions");
  }
  await loader.store["bili-context-patch"].fiber.dispose();
  if (!regressed) {
    for (const config of Object.values(dict())) assert.deepEqual(budget(config), keys.map(() => undefined));
    assert.deepEqual(budget(root()), keys.map(() => undefined));
    assert.equal(existsSync(backupPath), false);
    const before = edits;
    await hmr.runExclusive(() => { ctx.emit("settings/document-updated"); ctx.emit("llm/adapters-updated"); });
    await pause(50);
    assert.equal(edits, before);
    ok("normal disposal restores PI budgets, removes backups and cancels pending default writes");

    const entry = loader.store["bili-context-patch"];
    const enabled = () => Object.values(dict()).every(config => JSON.stringify(budget(config)) === JSON.stringify(standard)) &&
      JSON.stringify(budget(root())) === JSON.stringify(standard) && existsSync(backupPath) &&
      JSON.parse(readFileSync(backupPath, "utf8")).entries.length >= 5;
    const restored = () => Object.values(dict()).every(config => budget(config).every(value => value === undefined)) &&
      budget(root()).every(value => value === undefined) && !existsSync(backupPath) && !existsSync(backupPath + ".lock");
    const enable = async () => {
      await entry.update({ disabled: true });
      await entry.update({ disabled: false });
      await loader.await();
      await eventually(enabled, "re-enabled defaults and restore proof");
    };
    await enable();
    await hmr.runExclusive(() => entry.fiber.dispose());
    if (restoreRegressed) {
      assert.ok(warnings.some(line => /could not restore the PI image budget: HMR transactions cannot be nested/.test(line)), warnings.join("\n"));
      assert.deepEqual(budget(dict().nim), standard);
      assert.ok(existsSync(backupPath));
      ok("saved scheduling-only fix reproduces PI restoration failure during actual HMR disposal");
    } else {
      await eventually(restored, "PI restoration after HMR-owned disposal");
      ok("HMR-owned disposal returns to the queue before restoring all PI fields and removing backups");

      await entry.update({ disabled: true });
      const beforeRequests = budgetRequests, beforeEdits = budgetEdits;
      await hmr.runExclusive(async () => {
        await entry.update({ disabled: false });
        await loader.await();
        await eventually(() => budgetRequests > beforeRequests, "a PI write queued behind this HMR operation");
        await entry.fiber.dispose();
      });
      await eventually(() => budgetEdits > beforeEdits && restored(), "queued PI commit followed by restore and lock cleanup after HMR disposal");
      ok("disposing inside HMR during a queued PI write avoids deadlock and restores its late commit");

      await enable();
      await hmr.runExclusive(async () => {
        await entry.update({ disabled: true });
        await entry.update({ disabled: false });
        await loader.await();
      });
      await eventually(() => enabled() && JSON.parse(readFileSync(backupPath, "utf8")).claims.length === 1, "new owner after HMR replacement");
      await entry.fiber.dispose();
      await eventually(restored, "final replacement owner's restore");
      assert.ok(!warnings.some(line => /HMR transactions cannot be nested/.test(line)), warnings.join("\n"));
      ok("HMR replacement preserves the new owner's budgets and the last owner restores the original fields");

      // A second ESM generation must share the queue with a still-running old
      // writer. The file-lock deadline is two seconds; HMR itself can take
      // longer, so same-process owners must queue without falling back early.
      const generation = await import(pathToFileURL(defaultsPath).href + "?hmr-generation=2");
      loader.builtins["defaults-generation2"] = { Config: accelerator.Config, apply(scope) {
        generation.installCompressionDefaults(scope, { namespace: scope.fiber.entry.options.id, ready: Promise.resolve(true) });
        generation.installImageBudgetDefaults(scope, { ready: Promise.resolve(true), configPath: () => configPath, readConfig: path => JSON.parse(readFileSync(path, "utf8")) });
      } };
      let releaseBudget;
      holdBudget = new Promise(resolve => { releaseBudget = resolve; });
      const requestCount = budgetRequests, warningCount = warnings.length;
      await entry.update({ disabled: true });
      await entry.update({ disabled: false });
      await loader.await();
      await eventually(() => budgetRequests > requestCount && existsSync(backupPath + ".lock"), "an old generation holding the backup lock while its PI write is delayed");
      try {
        await hmr.runExclusive(async () => {
          await entry.update({ disabled: true });
          await entry.update({ name: "cordis:defaults-generation2", disabled: false });
          await loader.await();
        });
        if (lockRegressed) {
          await eventually(() => warnings.slice(warningCount).some(line => /timed out waiting for the image budget backup lock/.test(line)), "the saved same-process lock timeout");
        } else {
          await pause(2300);
          assert.ok(!warnings.slice(warningCount).some(line => /timed out waiting for the image budget backup lock/.test(line)), warnings.slice(warningCount).join("\n"));
        }
      } finally { releaseBudget(); }
      if (lockRegressed) {
        await pause(200);
        ok("saved restoration fix reproduces a new ESM owner's two-second backup lock timeout");
      } else {
        await eventually(() => enabled() && JSON.parse(readFileSync(backupPath,"utf8")).claims.length === 1, "the new generation's restore claim after the old delayed write");
        await entry.fiber.dispose();
        await eventually(restored, "the last ESM generation restoring every original field");
        assert.equal(globalThis[Symbol.for("bili-context-patch.pi-image-backup-queue")], undefined);
        ok("different ESM generations queue a slow PI write, preserve the new claim and clean up the shared queue after restore");
      }
    }
  }
  await hmr.operations;
  assert.equal(hmr.executing.getStore(), undefined);
  console.log("settings HMR host: " + checks + " checks passed" + (regressed ? " (saved regression)" : restoreRegressed ? " (saved restore regression)" : lockRegressed ? " (saved lock regression)" : ""));
} finally {
  for (const ctx of contexts.reverse()) await ctx.fiber.dispose();
  console.warn = originalWarn;
  hooks.deregister();
  cleanup();
  process.removeListener("exit", cleanup);
}
