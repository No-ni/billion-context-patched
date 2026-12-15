#!/usr/bin/env node
// W5: independent shim regressions plus the actual 0.3.0 SessionCommandController,
// SessionQueryEngine, SessionStore, persisted SessionData, AgentRegistry and JSONL
// backend. The factory publishes a minimal non-running Agent, not an AgentLoop.
// Kernel flock is a process-local no-op double (isolated single-process artifacts);
// native addons, shell, model/network calls, App bootstrap and user profiles are
// never started. This does not validate native lock contention or real DSH UI.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { installForkLineage } from "../lib/fork-lineage.js";
import { installForkLineage as installBeforeOwnerFix } from "./fixtures/fork-lineage-before-owner-fix.mjs";
import { installForkLineage as installBeforeInflightFix } from "./fixtures/fork-lineage-before-inflight-fix.mjs";

const pause = () => new Promise((done) => setImmediate(done));
function scope(services) {
  const releases = [];
  const ctx = {
    get: (name) => services[name],
    inject(deps, callback) { if (deps.every((name) => services[name] !== undefined)) callback(ctx); },
    effect(callback) { const release = callback(); releases.push(release); return release; },
  };
  return { ctx, async dispose() { for (const release of releases.reverse()) await release?.(); } };
}
function methodDescriptors(target, names) {
  return names.map((name) => Object.getOwnPropertyDescriptor(target, name));
}
function ownerEnvironment(methods = ["create", "createFromData"], inherited = false) {
  const stored = [];
  class Data {
    constructor(header) { this.header = Object.freeze(header); }
    snapshotEvents() { return []; }
  }
  const agentMethods = Object.fromEntries(methods.map((name) => [name, function (value, marker) {
    assert.equal(this, agents);
    assert.equal(marker, "extra");
    return value;
  }]));
  const agents = inherited ? Object.create(agentMethods) : agentMethods;
  const sessionData = { create(header, marker) {
    assert.equal(this, sessionData);
    assert.equal(marker, "extra");
    stored.push(header);
    return new Data(header);
  } };
  const sessionController = { async fork(request, marker) {
    assert.equal(this, sessionController);
    assert.equal(marker, "extra");
    await pause();
    await request.beforeCreate?.();
    const meta = { isSeeded: true, ...request.meta };
    const value = request.method === "create" ? { meta } : request.persist
      ? services.sessionData.create(meta, marker) : new Data(meta);
    return agents[request.method](value, marker);
  } };
  const services = { agents, sessionData, sessionController };
  return { services, stored, Data };
}
async function sharedOwnerChecks(install, regressed = false) {
  for (const methods of [["create"], ["createFromData"], ["create", "createFromData"]]) {
    for (const order of [[0, 1], [1, 0]]) {
      for (const inherited of [false, true]) {
        const { services, stored, Data } = ownerEnvironment(methods, inherited);
        const { agents, sessionController, sessionData } = services;
        const originals = [methodDescriptors(agents, methods), methodDescriptors(sessionController, ["fork"]), methodDescriptors(sessionData, ["create"])];
        const owners = [scope(services), scope(services)];
        owners.forEach((owner) => install(owner.ctx));
        const pending = sessionController.fork({ sessionId: "in-flight", method: methods[0] }, "extra");
        await owners[order[0]].dispose();
        const first = await pending;
        assert.equal(first.meta?.parentSession ?? first.header?.parentSession, "in-flight");
        for (const method of methods) {
          const results = await Promise.all(["one", "two"].map((sessionId) => sessionController.fork({ sessionId, method, persist: true }, "extra")));
          assert.deepEqual(results.map((value) => value.meta?.parentSession ?? value.header?.parentSession), ["one", "two"]);
          if (method === "createFromData") {
            assert.equal(results[0] instanceof Data, true);
            assert.equal(stored.at(-1).parentSession, "two");
          }
          const authored = await sessionController.fork({ sessionId: "authored", method, persist: true, meta: { parentSession: null } }, "extra");
          assert.equal((authored.meta ?? authored.header).parentSession, null);
        }
        const lastPending = sessionController.fork({ sessionId: "all-disposed", method: methods[0] }, "extra");
        await owners[order[1]].dispose();
        const last = await lastPending;
        assert.equal(last.meta?.parentSession ?? last.header?.parentSession, undefined);
        assert.deepEqual(methodDescriptors(agents, methods), originals[0], "all owners must restore the original own descriptor, including inherited methods");
        assert.deepEqual(methodDescriptors(sessionController, ["fork"]), originals[1]);
        assert.deepEqual(methodDescriptors(sessionData, ["create"]), originals[2]);
      }
    }
  }
  if (!regressed) console.log("  OK shared W5 owners: old/data-only/both, FIFO/LIFO, in-flight owner disposal, persistence, original Data, inherited/own descriptors");
}
async function inflightOwnerChecks(install, regressed = false) {
  for (const methods of [["create"], ["createFromData"], ["create", "createFromData"]]) {
    for (const inherited of [false, true]) {
      for (const thirdParty of [false, true]) {
        for (const lifetime of ["surviving", "all-disposed", "reinstalled"]) {
          const { services, stored, Data } = ownerEnvironment(methods, inherited);
          const { agents, sessionController, sessionData } = services;
          const targets = [...methods.map((method) => [agents, method]), [sessionController, "fork"], [sessionData, "create"]];
          const originals = targets.map(([target, name]) => Object.getOwnPropertyDescriptor(target, name));
          const owners = [scope(services), scope(services)];
          const gates = [];
          const pending = [];
          const requests = [];
          let externalCalls = 0;
          let outsiders;
          let results;
          try {
            install(owners[0].ctx);
            // The asynchronous create has not started. Only A existed when each
            // fork entered ALS; wait for an explicit barrier, not a timing guess.
            for (const method of methods) {
              for (const persist of [false, true]) {
                const entered = Promise.withResolvers();
                const gate = Promise.withResolvers();
                gates.push(gate);
                const request = { sessionId: method + "-" + persist, method, persist, beforeCreate() {
                  entered.resolve();
                  return gate.promise;
                } };
                requests.push(request);
                pending.push(sessionController.fork(request, "extra"));
                await entered.promise;
              }
            }
            if (thirdParty) {
              outsiders = targets.map(([target, name]) => {
                const captured = target[name];
                return target[name] = function (...args) {
                  assert.equal(this, target);
                  externalCalls++;
                  return captured.apply(this, args);
                };
              });
            }
            install(owners[1].ctx);
            await owners[0].dispose();
            // Prove B is live and a fresh fork works before resuming A's forks.
            for (const method of methods) {
              const fresh = await sessionController.fork({ sessionId: "fresh-" + method, method, persist: true }, "extra");
              assert.equal((fresh.meta ?? fresh.header).parentSession, "fresh-" + method);
            }
            if (lifetime !== "surviving") {
              await owners[1].dispose();
              targets.forEach(([target, name], index) => {
                if (thirdParty) assert.equal(target[name], outsiders[index], "last owner must preserve third-party wrappers");
                else assert.deepEqual(Object.getOwnPropertyDescriptor(target, name), originals[index]);
              });
              if (lifetime === "reinstalled") {
                const next = scope(services);
                owners.push(next);
                install(next.ctx);
                const fresh = await sessionController.fork({ sessionId: "new-lifetime", method: methods[0] }, "extra");
                assert.equal((fresh.meta ?? fresh.header).parentSession, "new-lifetime");
              }
            }
            gates.forEach((gate) => gate.resolve());
            results = await Promise.all(pending);
            for (let index = 0; index < results.length; index++) {
              const result = results[index];
              const request = requests[index];
              const meta = result.meta ?? result.header;
              assert.equal(meta.isSeeded, true);
              if (request.method === "createFromData") {
                assert.equal(result instanceof Data, true);
                assert.equal(typeof result.snapshotEvents, "function");
                assert.equal(Object.isFrozen(result.header), true);
                if (request.persist) {
                  assert.equal(stored.includes(result.header), true, "parent must be injected before persistence, not only at the registry");
                }
              }
            }
          } finally {
            gates.forEach((gate) => gate.resolve());
            await Promise.allSettled(pending);
            for (const owner of owners.toReversed()) await owner.dispose();
          }
          targets.forEach(([target, name], index) => {
            if (thirdParty) assert.equal(target[name], outsiders[index]);
            else assert.deepEqual(Object.getOwnPropertyDescriptor(target, name), originals[index]);
          });
          if (thirdParty) assert(externalCalls > 0);
          const expected = requests.map((request) => lifetime === "surviving" && !regressed ? request.sessionId : undefined);
          assert.deepEqual(results.map((result) => (result.meta ?? result.header).parentSession), expected,
            "forks started under A must survive a late B; final disposal must stop injection and prevent resurrection");
        }
      }
    }
  }
  console.log(regressed
    ? "  OK frozen 1eabd0f negative control: late B survives with working fresh forks, but A's seeded in-flight forks lose parentSession"
    : "  OK in-flight W5 handoff: late B, concurrent old/data-only/both creation, pre-storage parent, original Data/this/args, third-party wrappers, own/inherited descriptors, last-owner stop and no resurrection");
}
async function partialInstallChecks(install) {
  for (const readonly of ["createFromData", "fork", "data", "data-effect"]) {
    const { services } = ownerEnvironment();
    const { agents, sessionController, sessionData } = services;
    if (readonly === "createFromData") Object.defineProperty(agents, "createFromData", { writable: false });
    if (readonly === "fork") Object.defineProperty(sessionController, "fork", { writable: false });
    if (readonly === "data") Object.defineProperty(sessionData, "create", { writable: false });
    const originals = [methodDescriptors(agents, ["create", "createFromData"]), methodDescriptors(sessionController, ["fork"]), methodDescriptors(sessionData, ["create"])];
    const owner = scope(services);
    if (readonly === "data-effect") {
      const originalEffect = owner.ctx.effect;
      let effects = 0;
      owner.ctx.effect = function (callback) {
        if (++effects === 2) throw new Error("injected optional effect registration failure");
        return originalEffect.call(this, callback);
      };
    }
    const warnings = [];
    const originalWarn = console.warn;
    try {
      console.warn = (message) => warnings.push(message);
      install(owner.ctx);
    } finally { console.warn = originalWarn; }
    assert.equal(warnings.length, 1, "failed installation must be reported once");
    // Check immediately, not just after normal scope disposal: a caught partial
    // install is not allowed to retain wrappers until eventual plugin teardown.
    assert.deepEqual(methodDescriptors(agents, ["create", "createFromData"]), originals[0], readonly + ": leaked registry wrapper");
    assert.deepEqual(methodDescriptors(sessionController, ["fork"]), originals[1], readonly + ": leaked controller wrapper");
    assert.deepEqual(methodDescriptors(sessionData, ["create"]), originals[2], readonly + ": leaked persistence wrapper");
    assert.equal((await sessionController.fork({ sessionId: "failed-install", method: "create", persist: true }, "extra")).meta.parentSession, undefined);
    await owner.dispose();
  }
  // A failed additional owner must not tear down an already working owner.
  const { services } = ownerEnvironment(["create"]);
  const first = scope(services);
  install(first.ctx);
  const firstCreate = services.agents.create;
  const firstFork = services.sessionController.fork;
  const firstData = services.sessionData.create;
  Object.defineProperty(services.agents, "createFromData", { value: () => {}, configurable: true, writable: false });
  const second = scope(services);
  const originalWarn = console.warn;
  try { console.warn = () => {}; install(second.ctx); }
  finally { console.warn = originalWarn; }
  assert.equal(services.agents.create, firstCreate);
  assert.equal(services.sessionController.fork, firstFork);
  assert.equal(services.sessionData.create, firstData);
  assert.equal((await services.sessionController.fork({ sessionId: "surviving-owner", method: "create" }, "extra")).meta.parentSession, "surviving-owner");
  await second.dispose();
  await first.dispose();
  console.log("  OK partial W5 installation: read-only createFromData/fork/data and optional effect failure roll back immediately, existing owner survives");
}
// Minimal late/replaced-service injection scope, with actual per-binding cleanup.
function dynamicScope(services) {
  const releases = [];
  const bindings = [];
  const ctx = {
    get: (name) => services[name],
    effect(callback) { const release = callback(); releases.push(release); return release; },
    inject(deps, callback) {
      if (deps.includes("sessionData")) {
        const binding = { callback, current: null };
        bindings.push(binding);
        if (services.sessionData) { binding.current = scope(services); callback(binding.current.ctx); }
      } else if (deps.every((name) => services[name] !== undefined)) callback(ctx);
    },
  };
  return { ctx, async replace(service) {
    for (const binding of bindings) { await binding.current?.dispose(); binding.current = null; }
    services.sessionData = service;
    if (service) for (const binding of bindings) { binding.current = scope(services); binding.callback(binding.current.ctx); }
  }, async dispose() {
    for (const release of releases.reverse()) await release?.();
    for (const binding of bindings) await binding.current?.dispose();
  } };
}
async function serviceAndThirdPartyChecks() {
  for (const order of [[0, 1], [1, 0]]) {
    const { services } = ownerEnvironment();
    const firstData = services.sessionData;
    const firstOriginal = firstData.create;
    delete services.sessionData;
    const owners = [dynamicScope(services), dynamicScope(services)];
    owners.forEach((owner) => installForkLineage(owner.ctx));
    for (const owner of owners) await owner.replace(firstData);
    assert.equal((await services.sessionController.fork({ sessionId: "late-data", method: "createFromData", persist: true }, "extra")).header.parentSession, "late-data");
    const secondData = { create(...args) { assert.equal(this, secondData); return firstOriginal.apply(firstData, args); } };
    const secondOriginal = secondData.create;
    for (const owner of owners) await owner.replace(secondData);
    assert.equal(firstData.create, firstOriginal);
    await owners[order[0]].dispose();
    assert.equal((await services.sessionController.fork({ sessionId: "replacement", method: "createFromData" }, "extra")).header.parentSession, "replacement");
    // Exercise persistence directly inside the surviving fork's ALS store.
    const controllerOriginal = services.sessionController.fork;
    const originalCreate = services.agents.createFromData;
    services.agents.createFromData = function (data, marker) {
      const persisted = secondData.create({ isSeeded: true }, marker);
      assert.equal(persisted.header.parentSession, "replacement-persisted");
      return originalCreate.call(this, data, marker);
    };
    assert.equal((await controllerOriginal.call(services.sessionController, { sessionId: "replacement-persisted", method: "createFromData" }, "extra")).header.parentSession, "replacement-persisted");
    services.agents.createFromData = originalCreate;
    await owners[order[1]].dispose();
    assert.equal(secondData.create, secondOriginal);
  }
  // A later unrelated wrapper must never be overwritten, even when it captures
  // our shim. Retained shims become inactive passthroughs; later owners can share
  // them again and still restore their descriptor when the outsider unwraps.
  for (const method of ["create", "createFromData"]) {
    const { services } = ownerEnvironment();
    const { agents, sessionController, sessionData } = services;
    const targets = [[agents, method], [sessionController, "fork"], [sessionData, "create"]];
    const originals = targets.map(([target, name]) => Object.getOwnPropertyDescriptor(target, name));
    const first = scope(services);
    installForkLineage(first.ctx);
    const captured = targets.map(([target, name]) => target[name]);
    let externalCalls = 0;
    const outsiders = targets.map(([target, name], index) => target[name] = function (...args) {
      assert.equal(this, target);
      externalCalls++;
      return captured[index].apply(this, args);
    });
    const second = scope(services);
    installForkLineage(second.ctx);
    await first.dispose();
    const thirdParty = await sessionController.fork({ sessionId: "third-party", method, persist: true }, "extra");
    assert.equal((thirdParty.meta ?? thirdParty.header).parentSession, "third-party");
    await second.dispose();
    targets.forEach(([target, name], index) => assert.equal(target[name], outsiders[index]));
    const inactive = await sessionController.fork({ sessionId: "unowned", method, persist: true }, "extra");
    assert.equal(inactive.meta?.parentSession ?? inactive.header?.parentSession, undefined);
    assert(externalCalls >= 4);
    targets.forEach(([target, name], index) => { target[name] = captured[index]; });
    const third = scope(services);
    installForkLineage(third.ctx);
    const reacquired = await sessionController.fork({ sessionId: "reacquired", method, persist: true }, "extra");
    assert.equal((reacquired.meta ?? reacquired.header).parentSession, "reacquired");
    await third.dispose();
    targets.forEach(([target, name], index) => assert.deepEqual(Object.getOwnPropertyDescriptor(target, name), originals[index]));
  }
  console.log("  OK late/replaced sessionData, independent owner bindings, third-party lifecycle, inactive retained wrappers and reacquisition");
}
async function unitChecks() {
  for (const methods of [["create"], ["createFromData"], ["create", "createFromData"]]) {
    const agents = {};
    const stored = [];
    const dataService = { create(header, options, extra) {
      assert.equal(this, dataService);
      assert.equal(extra, "extra");
      stored.push(header);
      return { header: Object.freeze(header), options, snapshotEvents() { return []; } };
    } };
    for (const method of methods) agents[method] = function (value, extra) {
      assert.equal(this, agents);
      assert.equal(extra, "extra");
      return value;
    };
    const controller = { async fork(request, extra) {
      assert.equal(this, controller);
      assert.equal(extra, "extra");
      if (request.nested) {
        const child = await controller.fork({ sessionId: "nested-parent", method: request.method }, extra);
        assert.equal(child.header?.parentSession ?? child.meta?.parentSession, "nested-parent");
      }
      await pause();
      if (request.fail) throw new Error("injected fork failure");
      const meta = { isSeeded: request.seeded !== false, ...request.meta };
      class Data {
        constructor(header) { this.header = Object.freeze(header); }
        snapshotEvents() { return []; }
      }
      const value = request.method === "create" ? { meta } : request.useData
        ? dataService.create(Object.freeze(meta), {}, extra)
        : new Data(meta);
      const result = agents[request.method](value, extra);
      if (request.method === "createFromData") {
        assert.equal(result, value);
        if (!request.useData) assert.equal(result instanceof Data, true);
        assert.equal(typeof result.snapshotEvents, "function");
        assert.equal(Object.isFrozen(result.header), true);
      } else assert.equal(value.meta.parentSession, request.meta?.parentSession);
      return result;
    } };
    const originals = methods.map((method) => agents[method]);
    const originalFork = controller.fork;
    const originalData = dataService.create;
    const test = scope({ agents, sessionController: controller, ...(methods.length === 2 ? { sessionData: dataService } : {}) });
    installForkLineage(test.ctx);
    for (const method of methods) {
      const parentOf = (value) => (method === "create" ? value.meta : value.header).parentSession;
      const children = await Promise.all(["one", "two", "three"].map((sessionId) => controller.fork({ sessionId, method }, "extra")));
      assert.deepEqual(children.map(parentOf), ["one", "two", "three"]);
      assert.equal(parentOf(await controller.fork({ sessionId: "outer", method, nested: true }, "extra")), "outer");
      for (const parentSession of ["authored", null, ""]) {
        assert.equal(parentOf(await controller.fork({ sessionId: "parent", method, meta: { parentSession } }, "extra")), parentSession);
      }
      assert.equal(parentOf(await controller.fork({ sessionId: "parent", method, seeded: false }, "extra")), undefined);
      for (const sessionId of [undefined, null, "", 0]) assert.equal(parentOf(await controller.fork({ sessionId, method }, "extra")), undefined);
      const outside = method === "create" ? { meta: { isSeeded: true } } : { header: { isSeeded: true } };
      assert.equal(agents[method](outside, "extra"), outside);
      assert.equal(parentOf(outside), undefined);
      await assert.rejects(controller.fork({ sessionId: "failed", method, fail: true }, "extra"), /injected fork failure/);
      assert.equal(parentOf(agents[method](outside, "extra")), undefined);
      if (method === "createFromData" && methods.length === 2) {
        assert.equal(parentOf(await controller.fork({ sessionId: "before-storage", method, useData: true }, "extra")), "before-storage");
        assert.equal(stored.at(-1).parentSession, "before-storage");
      }
    }
    const pending = controller.fork({ sessionId: "disposed", method: methods[0] }, "extra");
    await test.dispose();
    const completedAfterDispose = await pending;
    assert.equal(completedAfterDispose.meta?.parentSession ?? completedAfterDispose.header?.parentSession, undefined);
    methods.forEach((method, index) => assert.equal(agents[method], originals[index]));
    assert.equal(controller.fork, originalFork);
    assert.equal(dataService.create, originalData);
  }
  // Do not overwrite a later owner's wrapper on teardown; retained old wrappers
  // must also stop injecting once the shim's scope is gone.
  {
    const agents = { create(value) { return value; } };
    const controller = { fork(request) { return agents.create({ meta: { isSeeded: true } }); } };
    const test = scope({ agents, sessionController: controller });
    installForkLineage(test.ctx);
    const wrapped = agents.create;
    const later = function (...args) { return wrapped.apply(this, args); };
    agents.create = later;
    await test.dispose();
    assert.equal(agents.create, later);
    assert.equal(controller.fork({ sessionId: "after-dispose" }).meta.parentSession, undefined);
  }
  {
    const agents = { create(...args) { assert.equal(this, agents); return args; } };
    const sessionData = { create(...args) { assert.equal(this, sessionData); return args; } };
    const controller = { fork(request) {
      return sessionData.create(request.sessionId, request.meta, request.options, "last");
    } };
    const test = scope({ agents, sessionData, sessionController: controller });
    installForkLineage(test.ctx);
    assert.equal(agents.create().length, 0);
    assert.equal(sessionData.create().length, 0);
    const meta = { isSeeded: true };
    const options = { seed: [] };
    const result = controller.fork({ sessionId: "string-overload", meta, options });
    assert.deepEqual(result, ["string-overload", { isSeeded: true, parentSession: "string-overload" }, options, "last"]);
    assert.equal(result[2], options);
    assert.equal(meta.parentSession, undefined);
    await test.dispose();
  }
  console.log("  OK independent W5: both/old/data-only hosts, actual data/header shape, pre-storage injection, nested/concurrent forks, authored/null/non-seeded/outside metadata, args/this, failure and disposal");
}

await unitChecks();
await assert.rejects(sharedOwnerChecks(installBeforeOwnerFix, true), /all owners must restore/);
await assert.rejects(partialInstallChecks(installBeforeOwnerFix), /leaked registry wrapper/);
console.log("  OK old implementation negative controls reproduce FIFO wrapper restoration and read-only partial-install leak");
await inflightOwnerChecks(installBeforeInflightFix, true);
await inflightOwnerChecks(installForkLineage);
await sharedOwnerChecks(installForkLineage);
await partialInstallChecks(installForkLineage);
await serviceAndThirdPartyChecks();
if (process.argv.includes("--unit-only")) console.log("unit-only fork checks passed (host checks NOT RUN)");
else await hostChecks();

async function hostChecks() {
  const index = process.argv.indexOf("--host-modules");
  const provided = index < 0 ? process.env.DSH_HOST_MODULES : process.argv[index + 1];
  if (!provided || provided.startsWith("--")) throw new Error("host fork checks NOT RUN: use --host-modules <DSH node_modules directory> (or --unit-only for independent checks)");
  const modules = resolve(provided);
  let manifest;
  try { manifest = JSON.parse(readFileSync(join(modules, "@deepseek-ai/dsh/package.json"), "utf8")); }
  catch (error) { throw new Error("host fork checks NOT RUN: cannot read DSH manifest in " + modules, { cause: error }); }
  if (manifest.name !== "@deepseek-ai/dsh" || manifest.version !== "0.3.0-rc.1") throw new Error("host fork checks NOT RUN: expected @deepseek-ai/dsh@0.3.0-rc.1, found " + manifest.name + "@" + manifest.version);
  const tempBase = process.platform === "darwin" ? "/tmp" : tmpdir();
  const taskRoot = mkdtempSync(join(tempBase, "bili-fork-host-"));
  const contexts = [];
  const handles = [];
  const envKeys = ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "DSH_PROFILE_DIR"];
  const previous = new Map(envKeys.map((key) => [key, process.env[key]]));
  for (const key of envKeys) {
    process.env[key] = join(taskRoot, key.toLowerCase());
    mkdirSync(process.env[key], { recursive: true, mode: 0o700 });
  }
  const controllerURL = pathToFileURL(join(modules, "@deepseek-ai/dsh-api-session-controller/lib/index.js")).href;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "@deepseek-ai/node-addon-system/flock") return {
        url: "data:text/javascript,export async function tryLockExclusive(){ /* isolated single-process lock double */ }", shortCircuit: true,
      };
      if (specifier.startsWith("@deepseek-ai/node-addon-system")) throw new Error("native addon is outside host fork checks: " + specifier);
      if (specifier.startsWith("@deepseek-ai/")) {
        const [scope, name, ...rest] = specifier.split("/");
        const root = join(modules, scope, name);
        const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
        const pick = (entry) => typeof entry === "string" ? entry : entry?.node ? pick(entry.node) : entry?.import ? pick(entry.import) : entry?.default ? pick(entry.default) : undefined;
        const key = rest.length ? "./" + rest.join("/") : ".";
        const target = key === "./package.json" ? "package.json" : pick(typeof pkg.exports === "string" ? pkg.exports : pkg.exports?.[key]) ?? pkg.main;
        if (!target) throw new Error("missing host export: " + specifier);
        return { url: pathToFileURL(join(root, target)).href, shortCircuit: true };
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      const result = next(url, context);
      if (url === controllerURL) {
        const source = typeof result.source === "string" ? result.source : Buffer.from(result.source).toString("utf8");
        assert.equal((source.match(/var SessionCommandController = class/g) ?? []).length, 1);
        assert.equal((source.match(/var ApiSessionAgentController = class/g) ?? []).length, 1);
        // Export existing lexical classes only; no host function is changed.
        return { ...result, source: source + "\nexport { SessionCommandController, ApiSessionAgentController };\n" };
      }
      return result;
    },
  });
  try {
    const { Context, Service } = await import("@deepseek-ai/cordis");
    const { SessionStore } = await import("@deepseek-ai/dsh-session-store");
    const { PersistedSessionDataService } = await import("@deepseek-ai/dsh-session-data-persisted");
    const { SessionProjectionRegistry } = await import("@deepseek-ai/dsh-session-projection");
    const { SessionQueryEngine } = await import("@deepseek-ai/dsh-session-query");
    const { AgentRegistry } = await import("@deepseek-ai/dsh-agent");
    const { JsonlSessionPersistence } = await import("@deepseek-ai/dsh-session-persistence-jsonl");
    const { SessionCommandController, ApiSessionAgentController } = await import("@deepseek-ai/dsh-api-session-controller");
    const root = join(taskRoot, "sessions");
    mkdirSync(root, { mode: 0o700 });
    async function environment() {
      const ctx = new Context();
      contexts.push(ctx);
      // Permission/config paths are confined even though no shell or permission
      // plugin is mounted: nothing in this test can admit an actual tool action.
      ctx.reflect.provide("profileContext", { dir: process.env.DSH_PROFILE_DIR, home: process.env.HOME });
      new JsonlSessionPersistence(ctx, { root, compression: "none" });
      new SessionStore(ctx);
      new PersistedSessionDataService(ctx);
      new SessionProjectionRegistry(ctx);
      const agents = new AgentRegistry(ctx);
      const query = new SessionQueryEngine(ctx);
      for (const service of [agents, query]) await service[Service.init]();
      ctx.reflect.provide("workspaceRegistry", { list: () => [] });
      ctx.reflect.provide("agentDefaultModel", { currentSelection: () => ({ provider: "not-called", model: "not-called" }) });
      // Keep the registry's real factory delegation and SessionStore publication;
      // only the running loop/LLM engine is replaced by this inert factory.
      agents.setFactory({
        async createAgent(owner, options) {
          const data = await owner.sessionData.create(options.sessionId, options.meta, options);
          return this.createFromData(owner, data, { ...options, mode: "create" });
        },
        async createFromData(owner, data, options) {
          let detachSession;
          let detachAgent;
          try {
            await pause();
            const session = owner.sessions.prepare(data, { mode: options.mode });
            await data.flush();
            detachSession = owner.sessions.enter(session);
            owner.sessions.announce(session);
            const agent = { id: session.id, session, ctx: owner, status: "idle" };
            detachAgent = agents.enter(agent);
            await options.setup?.(owner, agent);
            await agents.announce(agent, "startup");
            const handle = { agent, async dispose() { detachAgent(); detachSession(); await data.close(); } };
            handles.push(handle);
            return handle;
          } catch (error) {
            detachAgent?.();
            detachSession?.();
            await data.close();
            throw error;
          }
        },
      });
      const commands = new SessionCommandController(ctx, new ApiSessionAgentController(ctx), taskRoot);
      ctx.reflect.provide("sessionController", commands);
      return { ctx, agents, query, commands };
    }
    const host = await environment();
    const parentIds = ["session-parent-one", "session-parent-two"];
    for (const sessionId of parentIds) {
      await host.ctx.agents.create({ sessionId, meta: { cwd: taskRoot }, seed: [
        { type: "turn/start", seq: 0, time: 1, data: { turn: 1 } },
        { type: "turn/end", seq: 1, time: 2, data: { turn: 1, reason: { kind: "completed" } } },
      ] });
    }
    // First prove the exact unmodified host regression, not a fake service bug.
    assert.equal(host.ctx.sessions.get(parentIds[0]).seq, 3); // host adds session/end-seed
    const baseline = await host.ctx.sessionController.fork({ sessionId: parentIds[0] });
    assert.equal(host.ctx.sessions.get(baseline.sessionId).header.isSeeded, true);
    assert.equal(host.ctx.sessions.get(baseline.sessionId).header.parentSession, undefined);
    console.log("  OK actual unmodified 0.3.0-rc.1 fork reproduces seeded child without parentSession");
    const originals = [host.agents.create, host.agents.createFromData, host.commands.fork, host.ctx.sessionData[Symbol.for("cordis.original")].create];
    const rawData = host.ctx.sessionData[Symbol.for("cordis.original")];
    const targets = [[host.agents, "create"], [host.agents, "createFromData"], [host.commands, "fork"], [rawData, "create"]];
    const descriptors = targets.map(([target, name]) => Object.getOwnPropertyDescriptor(target, name));
    const descriptorSnapshot = () => targets.map(([target, name]) => Object.getOwnPropertyDescriptor(target, name));
    const restoreTestDescriptors = () => targets.forEach(([target, name], index) => {
      if (descriptors[index]) Object.defineProperty(target, name, descriptors[index]);
      else delete target[name];
    });
    const ownerChildren = [];
    // Real Cordis scopes must share original instances and survive either disposal
    // order, including a fork started before the first owner goes away.
    for (const order of [[0, 1], [1, 0]]) {
      const owners = [0, 1].map((index) => host.ctx.plugin({ name: "bili-fork-owner-" + order.join("") + "-" + index, apply: (ctx) => installForkLineage(ctx) }));
      await Promise.all(owners.map((owner) => owner.await()));
      const pending = host.ctx.sessionController.fork({ sessionId: parentIds[0] });
      await owners[order[0]].dispose();
      const inFlight = await pending;
      ownerChildren.push({ sessionId: inFlight.sessionId, parent: parentIds[0] });
      assert.equal(host.ctx.sessions.get(inFlight.sessionId).header.parentSession, parentIds[0]);
      const remaining = await host.ctx.sessionController.fork({ sessionId: parentIds[1] });
      assert.equal(host.ctx.sessions.get(remaining.sessionId).header.parentSession, parentIds[1]);
      assert.equal((await host.ctx.sessionPersistence.stat(remaining.sessionId)).header.parentSession, parentIds[1]);
      ownerChildren.push({ sessionId: remaining.sessionId, parent: parentIds[1] });
      await owners[order[1]].dispose();
      assert.deepEqual(descriptorSnapshot(), descriptors, "real Cordis FIFO/LIFO final descriptors");
    }
    // Fixed old code is a host-level negative control too, not just a fake scope.
    const oldOwners = [0, 1].map((index) => host.ctx.plugin({ name: "bili-fork-old-owner-" + index, apply: (ctx) => installBeforeOwnerFix(ctx) }));
    await Promise.all(oldOwners.map((owner) => owner.await()));
    await oldOwners[0].dispose();
    await oldOwners[1].dispose();
    assert.notDeepEqual(descriptorSnapshot(), descriptors, "old FIFO must leave captured inactive wrappers");
    restoreTestDescriptors(); // confined host objects, after both old scopes exit
    for (const [label, install] of [["old", installBeforeOwnerFix], ["fixed", installForkLineage]]) {
      Object.defineProperty(host.agents, "createFromData", { value: originals[1], writable: false, enumerable: false, configurable: true });
      const readOnlyDescriptors = descriptorSnapshot();
      const warnings = [];
      const originalWarn = console.warn;
      let partial;
      try {
        console.warn = (message) => warnings.push(message);
        partial = host.ctx.plugin({ name: "bili-fork-readonly-" + label, apply: (ctx) => install(ctx) });
        await partial.await();
        await pause(); // Cordis schedules the injected scope after plugin apply.
      } finally { console.warn = originalWarn; }
      if (label === "fixed") assert.equal(warnings.length, 1, "fixed read-only install must report its rollback");
      if (label === "old") assert.notDeepEqual(descriptorSnapshot(), readOnlyDescriptors, "old actual Cordis partial install must leak wrappers");
      else assert.deepEqual(descriptorSnapshot(), readOnlyDescriptors, "fixed actual Cordis partial install must immediately roll back");
      await partial.dispose();
      restoreTestDescriptors();
    }
    console.log("  OK actual Cordis shared originals: FIFO/LIFO, in-flight disposal, persisted parent; old FIFO/read-only leak controls and fixed immediate rollback");
    const shim = host.ctx.plugin({ name: "bili-fork-lineage-test", apply: installForkLineage });
    await shim.await();
    const children = await Promise.all(parentIds.map((sessionId) => host.ctx.sessionController.fork({ sessionId })));
    for (let i = 0; i < children.length; i++) {
      const child = host.ctx.sessions.get(children[i].sessionId);
      assert.equal(child.header.parentSession, parentIds[i]);
      assert.equal(child.header.isSeeded, true);
      assert.equal(child.inheritedEventCount, 3);
      const observed = await host.query.observeSession(child.id);
      try { assert.equal(observed.header.parentSession, parentIds[i]); }
      finally { observed[Symbol.dispose](); }
      const stored = await host.ctx.sessionPersistence.stat(child.id);
      assert.equal(stored.header.parentSession, parentIds[i]);
    }
    const grandchild = await host.ctx.sessionController.fork({ sessionId: children[0].sessionId, atSeq: 1 });
    assert.equal(host.ctx.sessions.get(grandchild.sessionId).header.parentSession, children[0].sessionId);
    const side = await host.ctx.sessionController.fork({ sessionId: parentIds[1], origin: "side" });
    assert.equal(host.ctx.sessions.get(side.sessionId).header.parentSession, parentIds[1]);
    assert.equal(host.ctx.sessions.get(side.sessionId).header.origin, "side");
    await assert.rejects(host.ctx.sessionController.fork({ sessionId: parentIds[0], atSeq: -1 }), /atSeq/);
    await assert.rejects(host.ctx.sessionController.fork({ sessionId: parentIds[0], origin: "invalid" }), /origin/);
    const ordinary = await host.ctx.agents.create({ sessionId: "session-ordinary", meta: {} });
    assert.equal(ordinary.agent.session.header.parentSession, undefined);
    await shim.dispose();
    assert.equal(host.agents.create, originals[0]);
    assert.equal(host.agents.createFromData, originals[1]);
    assert.equal(host.commands.fork, originals[2]);
    assert.equal(host.ctx.sessionData[Symbol.for("cordis.original")].create, originals[3]);
    const after = await host.ctx.sessionController.fork({ sessionId: parentIds[0] });
    assert.equal(host.ctx.sessions.get(after.sessionId).header.parentSession, undefined);
    for (const handle of handles.splice(0).reverse()) await handle.dispose();
    await host.ctx.fiber.dispose();
    // New service instances have no live sessions and no observation cache: the
    // values below must come from the isolated real JSONL artifacts on disk.
    const cold = await environment();
    for (let i = 0; i < children.length; i++) {
      const observed = await cold.query.observeSession(children[i].sessionId);
      try {
        assert.equal(observed.source, "prepared");
        assert.equal(observed.header.parentSession, parentIds[i]);
        assert.equal(observed.header.isSeeded, true);
        assert.equal(observed.inheritedEventCount, 3);
      } finally { observed[Symbol.dispose](); }
      const lineage = await cold.query.traceSession(children[i].sessionId);
      assert.equal(lineage.ancestors[0].header.id, parentIds[i]);
    }
    for (const { sessionId, parent } of ownerChildren) {
      const observed = await cold.query.observeSession(sessionId);
      try { assert.equal(observed.header.parentSession, parent); }
      finally { observed[Symbol.dispose](); }
    }
    const lineage = await cold.query.traceSession(grandchild.sessionId);
    assert.deepEqual(lineage.ancestors.map((record) => record.header.id), [children[0].sessionId, parentIds[0]]);
    assert.equal((await cold.ctx.sessionPersistence.stat(baseline.sessionId)).header.parentSession, undefined);
    assert.equal((await cold.ctx.sessionPersistence.stat(after.sessionId)).header.parentSession, undefined);
    console.log("  OK actual 0.3.0-rc.1 controller/query/store/data/registry/JSONL: concurrent forks, inherited cut, side parent, ordinary create, validation, restore/dispose, persisted headers, cold recovery and multi-generation trace");
    console.log("host fork checks passed (inert Agent factory and process-local flock double; no native/UI/model/network validation)");
  } catch (error) {
    throw new Error("host fork checks FAILED or NOT RUN: " + error.message, { cause: error });
  } finally {
    try {
      for (const handle of handles.reverse()) await handle.dispose();
      for (const ctx of contexts.reverse()) await ctx.fiber.dispose();
    } finally {
      hooks.deregister();
      for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
      assert(resolve(taskRoot).startsWith(resolve(tempBase) + sep));
      rmSync(taskRoot, { recursive: true, force: true });
    }
  }
}
