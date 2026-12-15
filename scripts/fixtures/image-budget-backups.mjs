import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const eventually = async (predicate, label) => {
  for (let i = 0; i < 700; i++) { if (await predicate()) return; await pause(10); }
  throw new Error("timed out: " + label);
};
const keys = ["requestImageMaxBytes", "requestImagePixelBudget", "maxRequestImageBytes"];
const entry = (ns, provider = "shared-provider") => ({ options: { id: ns, config: { provider, requestImageMaxBytes: 180001 } }, fiber: { runtime: {
  name: "llm-pi-ai-provider", Config: { dict: {
    provider: { type: "string", meta: { required: true } },
    ...Object.fromEntries(keys.map(key => [key, { type: "number", meta: { volatile: true } }])),
  } },
} } });
const readEntries = path => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).entries : [];
// Exercise the shipped installer with only filesystem/service boundaries doubled.
// No disk, watcher, worker or network resources are created by these cases.
export async function checkPiFailedBackupBaseline({ defaults, expectRegressed = false }) {
  const source = readFileSync(defaults, "utf8").replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
  let checks = 0;
  for (const root of [false, true]) for (const failure of ["write", "rename"]) {
    for (const finish of ["unload", "retry", "repeated", "intervening", "cleared", "post-edit"]) {
      const files = new Map(), warnings = [], releases = [];
      const path = "/isolated/bili.json", backup = path + ".image-budget-backup.json";
      let blocked = false, token = 0;
      const ioError = code => Object.assign(new Error("fixture backup " + code), { code });
      const read = filename => { if (!files.has(filename)) throw ioError("ENOENT"); return files.get(filename); };
      const write = (filename, value, options = {}) => {
        if (options.flag === "wx" && files.has(filename)) throw ioError("EEXIST");
        if (blocked && failure === "write" && filename.endsWith(".tmp")) throw ioError("EACCES");
        files.set(filename, String(value));
      };
      const install = runInNewContext(source + "\ninstallImageBudgetDefaults;", {
        createHash, randomUUID: () => "fixture-" + (++token), resolve: (...parts) => parts.join("/"), structuredClone,
        readEndpoint: () => undefined, existsSync: filename => files.has(filename), readFileSync: read,
        realpathSync: filename => filename, writeFileSync: write,
        renameSync(from, to) {
          if (blocked && failure === "rename" && from.endsWith(".tmp")) throw ioError("EACCES");
          files.set(to, read(from)); files.delete(from);
        },
        unlinkSync(filename) { if (!files.delete(filename)) throw ioError("ENOENT"); },
        readFile: async filename => read(filename), writeFile: async (...args) => write(...args),
        rm: async filename => { files.delete(filename); }, delay: async () => {},
        watchFile() {}, unwatchFile() {}, queueMicrotask,
        process: { pid: 990001, kill() {} }, console: { warn: message => warnings.push(message) },
      });
      const provider = "fixture-provider", ns = root ? "fixture-root" : "llm-pi-ai";
      const profile = { requestImageMaxBytes: 180000 };
      const descriptor = { ns, user: root ? profile : { providers: { [provider]: profile } }, revision: 1 };
      descriptor.value = structuredClone(descriptor.user);
      const runtimeEntry = entry(ns, provider);
      runtimeEntry.options.config = { provider, ...profile };
      const route = { provider, settingsNs: ns, settingsPath: root ? [] : ["providers", provider] };
      const targets = () => [root ? descriptor.user : descriptor.user.providers[provider],
        root ? descriptor.value : descriptor.value.providers[provider], ...(root ? [runtimeEntry.options.config] : [])];
      const edit = value => { for (const target of targets()) {
        if (value === undefined) delete target.requestImageMaxBytes; else target.requestImageMaxBytes = value;
      } descriptor.revision++; };
      const services = {
        profileContext: { dir: "/isolated/profile" }, configEditor: { entries: () => [runtimeEntry] },
        llm: { listConfigurableProviders: () => [route] },
        settings: { describe: () => [structuredClone(descriptor)], mutate: async (_, ops, revision) => {
          assert.equal(revision, descriptor.revision);
          for (const op of ops) for (const target of [descriptor.user, descriptor.value, ...(root ? [runtimeEntry.options.config] : [])]) {
            let value = target;
            for (const segment of op.path.slice(0, -1)) value = value[segment] ??= {};
            if (op.op === "unset") delete value[op.path.at(-1)]; else value[op.path.at(-1)] = op.value;
          }
          descriptor.revision++;
        } },
      };
      const boot = () => {
        const listeners = new Map();
        let dispose;
        install({ inject: (_, callback) => callback({ get: name => services[name],
          effect: effect => { dispose = effect(); }, on: (event, listener) => listeners.set(event, listener),
        }) }, { ready: Promise.resolve(true), configPath: () => path, readConfig: () => ({}) });
        const instance = { event: () => listeners.get("settings/document-updated")(), stop: () => dispose() };
        releases.push(instance);
        return instance;
      };
      const settle = async () => { for (let i = 0; i < 12; i++) await new Promise(setImmediate); };
      const baseline = () => JSON.parse(read(backup)).entries[0].fields.find(field => field.name === keys[0]);
      try {
        const first = boot(); await settle();
        assert.equal(baseline().previous, 180000);
        const before = read(backup);
        edit(finish === "cleared" ? undefined : 170000);
        blocked = true; first.event(); await settle();
        assert.equal(targets()[0].requestImageMaxBytes, 153600, "budget write still succeeds");
        assert.equal(read(backup), before, "failed commit preserves the existing disk record");
        assert.ok(warnings.some(message => message.includes("EACCES")));
        assert.ok(![...files.keys()].some(filename => filename.endsWith(".tmp")));
        if (finish === "repeated") {
          edit(172000); first.event(); await settle();
          assert.equal(targets()[0].requestImageMaxBytes, 153600);
          assert.equal(read(backup), before, "a second failed pass keeps the original disk proof");
        }
        blocked = false;
        let expected = finish === "cleared" ? undefined : finish === "repeated" ? 172000 : 170000;
        if (finish === "retry") {
          first.event(); await settle();
          assert.equal(baseline().previous, expectRegressed ? 180000 : expected, "no-op retry commits the pending user baseline");
        } else if (finish === "intervening") {
          edit(177777);
          const next = boot(); await settle();
          assert.equal(baseline().previous, 177777, "newer successful owner records its user baseline");
          await next.stop();
          expected = 177777;
        } else if (finish === "post-edit") {
          edit(165000); expected = 165000;
        }
        await first.stop();
        assert.equal(targets()[0].requestImageMaxBytes,
          expectRegressed && ["unload", "retry", "repeated", "cleared"].includes(finish) ? 180000 : expected,
          "unload preserves the latest proven user baseline, not a stale disk value");
        assert.ok(!files.has(backup), "last unload removes restored records");
        checks++;
      } finally { blocked = false; for (const instance of releases.reverse()) await instance.stop(); }
    }
  }
  console.log("  OK pending PI backup baselines: dict/root, write/rename and repeated failures, unload/no-op retry, cleared/user-edited fields and newer owner (" + checks + " cases)");
  return checks;
}

export async function checkPiBackupRegressions({ install, defaults, regressed = false }) {
  const task = mkdtempSync(join(tmpdir(), "bili-pi-backup-regressions-"));
  const disposers = [], workers = [];
  let checks = 0;
  const ok = label => { checks++; console.log("  OK " + label + (regressed ? " (old regression reproduced)" : "")); };
  const path = join(task, "bili.json"), backup = path + ".image-budget-backup.json";
  writeFileSync(path, "{}");
  function boot({ ns = "shared-root", owner = "one", services: previous } = {}) {
    const root = previous?.root ?? entry(ns);
    const descriptor = previous?.descriptor ?? { ns, user: { requestImageMaxBytes: 180001 }, value: { requestImageMaxBytes: 180001 }, revision: 1 };
    const services = previous ?? {
      root, descriptor, visible: true, editorVisible: true,
      profileContext: { dir: join(task, owner) },
      configEditor: { entries: () => services.editorVisible ? [root] : [] },
      llm: { listConfigurableProviders: () => services.visible ? [{ provider: root.options.config.provider, settingsNs: ns, settingsPath: [] }] : [] },
      settings: { describe: () => services.visible ? [{ ...descriptor }] : [], mutate: async (_, ops, revision) => {
        assert.equal(revision, descriptor.revision);
        for (const op of ops) for (const value of [root.options.config, descriptor.user, descriptor.value]) {
          if (op.op === "unset") delete value[op.path[0]]; else value[op.path[0]] = op.value;
        }
        descriptor.revision++;
      } },
    };
    const listeners = new Map();
    let dispose;
    install({ inject: (_, callback) => callback({ get: name => services[name], effect: effect => { dispose = effect(); },
      on: (event, listener) => listeners.set(event, listener),
    }) }, { ready: Promise.resolve(true), configPath: () => path, readConfig: () => ({}) });
    let stopped = false;
    const stop = async () => { if (!stopped) { stopped = true; await dispose(); } };
    disposers.push(stop);
    return { services, root, stop, event: () => listeners.get("settings/document-updated")() };
  }
  const has = ns => readEntries(backup).some(entry => entry.ns === ns);
  const budgeted = instance => instance.root.options.config.requestImageMaxBytes === 153600 && has(instance.root.options.id);
  try {
    // A disabled row is still authored, but not a settings descriptor. Neither
    // a successful empty describe nor a temporarily empty editor proves delete.
    for (const mode of ["disabled", "temporary-empty-editor"]) {
      const instance = boot();
      await eventually(() => budgeted(instance), "initial root backup");
      if (mode === "disabled") instance.services.visible = false;
      else instance.services.editorVisible = false;
      instance.event();
      await pause(100);
      assert.equal(has("shared-root"), !regressed, mode + " must keep restore evidence");
      await instance.stop();
      assert.equal(has("shared-root"), !regressed, "teardown cannot discard unavailable root evidence");
      instance.services.visible = instance.services.editorVisible = true;
      const cold = boot({ services: instance.services });
      await pause(100);
      await cold.stop();
      assert.equal(cold.root.options.config.requestImageMaxBytes, regressed ? 153600 : 180001,
        "a cold instance restores only when root identity is available again");
      if (existsSync(backup)) rmSync(backup);
      ok(mode + " and cold restore preserve authored root fields");
    }
    // Identical provider names AND namespace IDs in independent profiles must
    // not alias, and one owner's uninstall cannot mutate the other profile.
    const one = boot({ ns: "same-id", owner: "first-profile" });
    await eventually(() => budgeted(one), "first owner");
    const two = boot({ ns: "same-id", owner: "second-profile" });
    await eventually(() => budgeted(two), "second owner");
    await pause(100);
    assert.equal(readEntries(backup).filter(entry => entry.ns === "same-id").length, regressed ? 1 : 2);
    await one.stop();
    assert.equal(two.root.options.config.requestImageMaxBytes, 153600);
    assert.equal(has("same-id"), !regressed, "first owner's uninstall cannot erase second owner's restore record");
    await two.stop();
    assert.equal(two.root.options.config.requestImageMaxBytes, 180001);
    ok("two profile owners with the same namespace/provider retain independent restore records");

    const a = boot({ ns: "owner-a", owner: "first-profile" });
    await eventually(() => budgeted(a), "owner a");
    const b = boot({ ns: "owner-b", owner: "second-profile" });
    await eventually(() => budgeted(b), "owner b");
    assert.equal(has("owner-a"), !regressed, "context b cannot prune a root it cannot see");
    await a.stop(); await b.stop();
    ok("two contexts cannot prune each other's invisible root namespaces");

    if (!regressed) {
      const initial = boot({ ns: "live-overlap", owner: "same-profile" });
      await eventually(() => budgeted(initial), "overlap first");
      const next = boot({ ns: "live-overlap", services: initial.services });
      await pause(100); await initial.stop();
      assert.equal(next.root.options.config.requestImageMaxBytes, 153600, "a live owner blocks another instance's restore");
      await next.stop();
      assert.equal(next.root.options.config.requestImageMaxBytes, 180001);
      ok("same-owner active instance claims defer restoration until the last unload");

      const stale = boot({ ns: "stale-memory", owner: "same-profile" });
      await eventually(() => budgeted(stale), "stale writer initial");
      const latest = boot({ ns: "stale-memory", services: stale.services });
      await pause(100);
      // A real user edit after the first writer's snapshot becomes the newer
      // restoration baseline when the other active instance reapplies budgets.
      for (const target of [latest.root.options.config, latest.services.descriptor.user, latest.services.descriptor.value]) target.requestImageMaxBytes = 177777;
      latest.event();
      await eventually(() => latest.root.options.config.requestImageMaxBytes === 153600 &&
        readEntries(backup).find(entry => entry.ns === "stale-memory")?.fields.find(field => field.name === keys[0])?.previous === 177777,
        "new writer baseline");
      await latest.stop();
      await stale.stop();
      assert.equal(stale.root.options.config.requestImageMaxBytes, 177777, "a stale local full map cannot replace the latest disk baseline");
      ok("stale owner snapshots cannot overwrite another active instance's newer user-edit restore baseline");

      // Legacy root must not be claimed by a context lacking its identity.
      const legacy = { key: "legacy-root", ns: "legacy-root", path: [], provider: "shared-provider",
        fields: keys.map((name, i) => ({ name, hadValue: i === 0, ...(i === 0 ? { previous: 180001 } : {}), applied: [153600, 1440000, 2097152][i] })) };
      writeFileSync(backup, JSON.stringify({ version: 1, entries: [legacy] }));
      const foreign = boot({ ns: "other-root", owner: "foreign" });
      await eventually(() => budgeted(foreign), "legacy foreign");
      assert.ok(has("legacy-root"));
      assert.equal(readEntries(backup).find(entry => entry.ns === "legacy-root").owner, undefined);
      await foreign.stop();
      const cold = boot({ ns: "legacy-root", owner: "legacy-owner" });
      for (const [i, key] of keys.entries()) for (const target of [cold.root.options.config, cold.services.descriptor.user, cold.services.descriptor.value]) target[key] = [153600, 1440000, 2097152][i];
      await pause(100); await cold.stop();
      assert.equal(cold.root.options.config.requestImageMaxBytes, 180001);
      assert.ok(!has("legacy-root"));
      ok("legacy no-owner root records migrate only with proven local provider identity");

      // Lock protocol recovers a dead PID, never steals live or incomplete locks.
      // Find a certainly nonexistent PID without assuming the OS maximum.
      let dead = 2147483647;
      while (dead > 2147483000) { try { process.kill(dead, 0); dead--; } catch (error) { if (error.code === "ESRCH") break; dead--; } }
      const crashed = boot({ ns: "crash-claim", owner: "crash-profile" });
      await eventually(() => budgeted(crashed), "pre-crash owner claim");
      const savedSettings = crashed.services.settings;
      delete crashed.services.settings;
      await crashed.stop();
      const crashedFile = JSON.parse(readFileSync(backup, "utf8"));
      crashedFile.claims = [{ owner: crashedFile.entries.find(entry => entry.ns === "crash-claim").owner, token: "dead-instance", pid: dead }];
      writeFileSync(backup, JSON.stringify(crashedFile));
      crashed.services.settings = savedSettings;
      const survivor = boot({ ns: "crash-claim", services: crashed.services });
      await pause(100); await survivor.stop();
      assert.equal(survivor.root.options.config.requestImageMaxBytes, 180001);
      assert.ok(!has("crash-claim"));
      ok("cold startup removes a proven-dead instance claim and restores its profile-owned record");
      writeFileSync(backup + ".lock", dead + "\n");
      const abandonedClaim = backup + ".lock.takeover-" + createHash("sha256").update(dead + "\n").digest("hex").slice(0, 16);
      writeFileSync(abandonedClaim, dead + "\n");
      const recovered = boot({ ns: "after-crash" });
      await eventually(() => budgeted(recovered), "dead writer lock recovery");
      await recovered.stop();
      assert.ok(!readdirSync(task).some(name => name.includes(".lock")));
      ok("dead PID writer locks and abandoned takeover claims recover without residual resources");

      const originalWarn = console.warn;
      for (const record of [process.pid + "\n", ""]) {
        writeFileSync(backup, JSON.stringify({ version: 2, entries: [] }));
        const before = readFileSync(backup, "utf8"), warnings = [];
        writeFileSync(backup + ".lock", record);
        console.warn = message => warnings.push(String(message));
        try {
          const blocked = boot({ ns: "contended-root" });
          await eventually(() => blocked.root.options.config.requestImageMaxBytes === 153600, "bounded lock failure still applies budgets");
          assert.equal(readFileSync(backup, "utf8"), before, "no unlocked backup commit on timeout");
          assert.equal(readFileSync(backup + ".lock", "utf8"), record, "live or incomplete locks cannot be stolen");
          assert.ok(warnings.some(message => message.includes("timed out waiting")));
          rmSync(backup + ".lock");
          await blocked.stop();
          assert.equal(blocked.root.options.config.requestImageMaxBytes, 180001, "failed commit's local proof still restores after unlock");
        } finally { console.warn = originalWarn; rmSync(backup + ".lock", { force: true }); }
      }
      ok("live and incomplete locks time out asynchronously, never commit unlocked, and keep local restore evidence");
    }

    // Actual concurrent read/merge/rename on two Node worker isolates. Old code
    // barriers both readers before either rename, then loses the first key.
    // Fixed code parks writer 0 after read while writer 1 is demonstrably held
    // outside that read by the lock, then both commit and retain both keys.
    writeFileSync(backup, JSON.stringify({ version: 1, entries: [] }));
    const shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 4), control = new Int32Array(shared);
    const written = new Set(), stopped = new Set(), errors = [];
    const startWorker = index => {
      const worker = new Worker(new URL("./image-budget-backup-worker.mjs", import.meta.url), { workerData: {
        defaults, repo: dirname(dirname(dirname(fileURLToPath(import.meta.url)))), path, index, shared, fixed: !regressed,
      } });
      workers.push(worker);
      worker.on("message", message => { if (message.written !== undefined) written.add(message.written); if (message.stopped !== undefined) stopped.add(message.stopped); });
      worker.on("error", error => errors.push(error));
      return worker;
    };
    startWorker(0);
    await eventually(() => Atomics.load(control, 0) === 1 || errors.length, "first worker read barrier");
    if (errors.length) throw errors[0];
    startWorker(1);
    if (regressed) await eventually(() => Atomics.load(control, 1) === 1 || errors.length, "old second worker same snapshot");
    else { await pause(150); assert.equal(Atomics.load(control, 1), 0, "second worker cannot read inside first worker's lock"); }
    if (errors.length) throw errors[0];
    Atomics.store(control, 2, 1); Atomics.notify(control, 2);
    await eventually(() => written.has(0) || errors.length, "first worker commit");
    if (!regressed) await eventually(() => Atomics.load(control, 1) === 1 || errors.length, "second worker read after first commit");
    if (errors.length) throw errors[0];
    Atomics.store(control, 3, 1); Atomics.notify(control, 3);
    await eventually(() => written.size === 2 || errors.length, "second worker commit");
    if (errors.length) throw errors[0];
    const final = readEntries(backup);
    assert.equal(final.some(entry => entry.ns === "worker-root-0"), !regressed);
    assert.ok(final.some(entry => entry.ns === "worker-root-1"));
    for (const worker of workers) worker.postMessage("stop");
    await eventually(() => stopped.size === 2 || errors.length, "worker cleanup");
    if (errors.length) throw errors[0];
    ok("real workers coordinate read/merge/rename and retain both independent keys");
  } finally {
    for (const worker of workers) await worker.terminate();
    for (const dispose of disposers.reverse()) await dispose();
    rmSync(task, { recursive: true, force: true });
  }
  return checks;
}
