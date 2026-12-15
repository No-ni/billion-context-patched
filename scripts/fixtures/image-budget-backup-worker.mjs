// Real Node workers run the actual install path. Pause after the actual backup
// read, not around a mock rename: the old two writers read the same snapshot.
import { createRequire, registerHooks, syncBuiltinESMExports } from "node:module";
import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
const require = createRequire(import.meta.url);
const fs = require("node:fs");
const { defaults, repo, path, index, shared, fixed } = workerData;
const control = new Int32Array(shared);
let reads = 0, disposed;
const originalRead = fs.readFileSync;
fs.readFileSync = function(filename, ...args) {
  const content = originalRead.call(this, filename, ...args);
  if (String(filename) === path + ".image-budget-backup.json" && ++reads === (fixed ? 1 : 2)) {
    Atomics.store(control, index, 1);
    Atomics.notify(control, index);
    Atomics.wait(control, index + 2, 0, 10000);
  }
  return content;
};
syncBuiltinESMExports();
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (context.parentURL === pathToFileURL(defaults).href && specifier.startsWith("../vendor/")) {
    return { url: pathToFileURL(join(repo, specifier.slice(3))).href, shortCircuit: true };
  }
  return next(specifier, context);
} });
const { installImageBudgetDefaults } = await import(pathToFileURL(defaults));
const ns = "worker-root-" + index, provider = "same-provider";
const entry = { options: { id: ns, config: { provider } }, fiber: { runtime: {
  name: "llm-pi-ai-provider", Config: { dict: {
    provider: { type: "string", meta: { required: true } },
    ...Object.fromEntries(["requestImageMaxBytes", "requestImagePixelBudget", "maxRequestImageBytes"].map(key => [key, { type: "number", meta: { volatile: true } }])),
  } },
} } };
const descriptor = { ns, revision: 1, user: {}, value: {} };
const services = {
  profileContext: { dir: join(path, "..", "owner-" + index) },
  configEditor: { entries: () => [entry] },
  llm: { listConfigurableProviders: () => [{ provider, settingsNs: ns, settingsPath: [] }] },
  settings: { describe: () => [{ ...descriptor }], mutate: async (_, ops) => {
    for (const op of ops) for (const target of [entry.options.config, descriptor.user, descriptor.value]) {
      if (op.op === "unset") delete target[op.path[0]];
      else target[op.path[0]] = op.value;
    }
    descriptor.revision++;
  } },
};
installImageBudgetDefaults({ inject: (_, callback) => callback({
  get: name => services[name], effect: effect => { disposed = effect(); }, on: () => {},
}) }, { ready: Promise.resolve(true), configPath: () => path, readConfig: () => ({}) });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
for (let attempt = 0; attempt < 1000; attempt++) {
  const text = originalRead(path + ".image-budget-backup.json", "utf8");
  if (text.includes(ns)) break;
  await pause(10);
  if (attempt === 999) throw new Error("worker failed to persist its own key");
}
parentPort.postMessage({ written: index });
parentPort.once("message", async () => {
  delete services.settings; // Stop watching without undoing the concurrency proof.
  await disposed();
  hooks.deregister();
  fs.readFileSync = originalRead;
  syncBuiltinESMExports();
  parentPort.postMessage({ stopped: index });
  parentPort.close();
});
