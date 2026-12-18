import { readEndpoint } from "../vendor/dsh-plugin-model-request-accelerator/lib/compress.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, unlinkSync, watchFile, unwatchFile, writeFileSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const HOSTS = new Set(["www.didudidu.asia", "154.219.111.56"]);
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** Independent settings work must not inherit the caller's HMR transaction. */
function queueOutsideHmr(scope, flush) {
  const enqueue = () => queueMicrotask(flush);
  const executing = scope.get("hmr")?.executing;
  // Enabling a plugin and settings/adapter events can run inside runExclusive.
  // Microtasks retain that AsyncLocalStorage marker after the operation ends;
  // ConfigEditor owns the next transaction and rejects a nested caller. Exit
  // only while scheduling, preserving its queue, locks and revision checks.
  if (executing?.exit) executing.exit(enqueue);
  else enqueue();
}

/** Missing authored keys only; explicit false/gzip and expressions stay intact. */
export function compressionPolicyDefaultOps(raw, providers) {
  if (!record(raw) || Object.hasOwn(raw, "__jsExpr")) return [];
  const policies = raw.providers;
  if (policies !== undefined && (!record(policies) || Object.hasOwn(policies, "__jsExpr"))) return [];
  const ops = [];
  for (const provider of new Set(providers)) {
    const policy = Object.hasOwn(policies ?? {}, provider) ? policies[provider] : undefined;
    if (policy !== undefined && (!record(policy) || Object.hasOwn(policy, "__jsExpr"))) continue;
    for (const [key, value] of [["enabled", true], ["encoding", raw.encoding === "gzip" ? "gzip" : "auto"]]) {
      if (key === "encoding" && Object.hasOwn(raw, "encoding") && !["auto", "gzip"].includes(raw.encoding)) continue;
      if (!Object.hasOwn(policy ?? {}, key)) ops.push({ op: "set", path: ["providers", provider, key], value });
    }
  }
  return ops;
}

/** Schema defaults in descriptor.value are not user choices. */
export function compressionDefaultOps(raw, directory, rows) {
  const values = new Map(rows.map((row) => [row.ns, row.value]));
  const providers = [];
  for (const provider of directory) {
    if (typeof provider.provider !== "string") continue;
    const endpoint = readEndpoint(values.get(provider.settingsNs), provider.settingsPath);
    let host;
    try { host = new URL(endpoint).hostname.toLowerCase().replace(/\.$/, ""); } catch { continue; }
    if (!HOSTS.has(host)) continue;
    providers.push(provider.provider);
  }
  return compressionPolicyDefaultOps(raw, providers);
}

/** Follow service readiness and directory/config changes; serialize writes and retry fresh revisions. */
export function installCompressionDefaults(ctx, { namespace, ready = Promise.resolve() }) {
  ctx.inject(["settings", "llm", "configEditor"], (scope) => {
    let closed = false;
    let running = false;
    let queued = false;
    let scheduled = false;
    let allowed = false;
    scope.effect(() => () => { closed = true; });
    const flush = async () => {
      scheduled = false;
      if (closed || running || !allowed) return;
      running = true;
      let conflicts = 0;
      try {
        while (queued && !closed) {
          queued = false;
          const settings = scope.get("settings");
          const rows = settings.describe();
          const own = rows.find((row) => row.ns === namespace);
          if (own === undefined) continue;
          const entry = scope.get("configEditor").entries().find((entry) => entry.options.id === namespace);
          const raw = entry === undefined ? own.user ?? {} : Object.hasOwn(entry.options, "config") ? entry.options.config : {};
          const directory = scope.get("llm").listConfigurableProviders();
          const ops = compressionDefaultOps(raw, directory, rows);
          if (ops.length === 0 || closed) continue;
          try {
            await settings.mutate(own.ns, ops, own.revision);
            conflicts = 0;
            console.warn("bili-context-patch: filled " + ops.length + " missing compression setting(s)");
          } catch (error) {
            if (error?.code === "SETTINGS_CONFLICT" && ++conflicts <= 3) {
              queued = true;
              continue;
            }
            console.warn("bili-context-patch: could not apply compression defaults: " + error.message);
            queued = false;
          }
        }
      } catch (error) {
        console.warn("bili-context-patch: could not read compression settings: " + error.message);
      } finally {
        running = false;
      }
    };
    const schedule = () => {
      if (closed) return;
      queued = true;
      if (scheduled || running || !allowed) return;
      scheduled = true;
      queueOutsideHmr(scope, () => void flush());
    };
    scope.on("settings/document-updated", schedule);
    scope.on("llm/adapters-updated", schedule);
    scope.on("app-boot/config-reload", schedule);
    void ready.then((available) => {
      if (closed || available === false) return;
      allowed = true;
      schedule();
    });
  });
}

const CONFIG_MAX_IMAGES = "maxRequestImages";
const HOST_MAX_IMAGES = "maxImagesPerRequest";
const OFFLOAD_QUANTUM = "imageOffloadCountQuantum";
const IMAGE_BUDGET_PROVIDERS = new Set(["deepseek-official", "deepseek-account"]);
const PI_IMAGE_BUDGET_NAMESPACE = "llm-pi-ai";
const PI_IMAGE_MAX_BYTES = "requestImageMaxBytes";
const PI_IMAGE_PIXEL_BUDGET = "requestImagePixelBudget";
const PI_MAX_REQUEST_BYTES = "maxRequestImageBytes";
const PI_IMAGE_DEFAULTS = Object.freeze({
  [PI_IMAGE_MAX_BYTES]: 150 * 1024,
  [PI_IMAGE_PIXEL_BUDGET]: 1_440_000,
  [PI_MAX_REQUEST_BYTES]: 3584 * 1024,
});
// Unnamed records from <= 0.9.2 always contain these three fields in this order.
const PI_LEGACY_IMAGE_KEYS = Object.keys(PI_IMAGE_DEFAULTS);
const PI_IMAGE_KEYS = [...PI_LEGACY_IMAGE_KEYS, CONFIG_MAX_IMAGES, OFFLOAD_QUANTUM];
// A write can collide with any other writer of the same namespace; one route
// retries this many times from a fresh snapshot before the pass reports it.
const BUDGET_CONFLICT_RETRIES = 3;
const positiveInt = value => Number.isSafeInteger(value) && value > 0;
const expression = value => record(value) && Object.hasOwn(value, "__jsExpr");

/** The same global count policy drives PI settings and host-side byte recovery. */
export function piImageCountBudget(config) {
  if (!record(config) || expression(config)) return undefined;
  const limit = Object.hasOwn(config, CONFIG_MAX_IMAGES) ? config[CONFIG_MAX_IMAGES] : 20;
  const quantum = Object.hasOwn(config, OFFLOAD_QUANTUM) ? config[OFFLOAD_QUANTUM] : Math.min(10, limit);
  if (!positiveInt(limit) || !positiveInt(quantum) || quantum > limit) return undefined;
  return { [CONFIG_MAX_IMAGES]: limit, [OFFLOAD_QUANTUM]: quantum };
}

// SettingsForms projects only volatile fields, so the required provider key
// is absent from row.user. Read the actual entry and its loaded plugin schema,
// never infer an independent PI row from its id or the directory provider name.
function piProviderEntry(row, route, entry) {
  const runtime = entry?.fiber?.runtime;
  const fields = runtime?.Config?.dict;
  return route.settingsPath.length === 0 && entry?.options?.id === row.ns &&
    runtime?.name === "llm-pi-ai-provider" && fields?.provider?.type === "string" &&
    fields.provider.meta?.required === true &&
    PI_LEGACY_IMAGE_KEYS.every(key => fields[key]?.type === "number" && fields[key].meta?.volatile === true) &&
    record(entry.options.config) && !expression(entry.options.config) &&
    typeof route.provider === "string" && entry.options.config.provider === route.provider;
}

export function imageBudgetOps(config, row, route, entry) {
  if (!record(config) || expression(config) || !record(row) || !record(route) || route.settingsNs !== row.ns ||
      !Array.isArray(route.settingsPath)) return [];
  if (route.settingsNs === PI_IMAGE_BUDGET_NAMESPACE || piProviderEntry(row, route, entry)) {
    return piImageBudgetOps(config, row, route, entry);
  }
  if (!IMAGE_BUDGET_PROVIDERS.has(route.provider) || route.settingsPath.length !== 0) return [];
  const user = row.user ?? {};
  if (!record(user) || expression(user)) return [];
  const custom = Object.hasOwn(config, CONFIG_MAX_IMAGES) || Object.hasOwn(config, OFFLOAD_QUANTUM);
  if (expression(user[HOST_MAX_IMAGES]) || expression(user[OFFLOAD_QUANTUM])) return [];
  const authoredMax = Object.hasOwn(user, HOST_MAX_IMAGES) ? user[HOST_MAX_IMAGES] : undefined;
  const authoredQuantum = Object.hasOwn(user, OFFLOAD_QUANTUM) ? user[OFFLOAD_QUANTUM] : undefined;
  if ((authoredMax !== undefined && !positiveInt(authoredMax)) ||
      (authoredQuantum !== undefined && !positiveInt(authoredQuantum))) return [];
  const limit = custom
    ? config[CONFIG_MAX_IMAGES] ?? 20
    : authoredMax ?? Math.max(20, authoredQuantum ?? 1);
  const quantum = custom
    ? config[OFFLOAD_QUANTUM] ?? Math.min(10, limit)
    : authoredQuantum ?? Math.min(10, limit);
  if (!positiveInt(limit) || !positiveInt(quantum) || quantum > limit) return [];
  // Explicit plugin values win. Otherwise preserve any native setting the user
  // authored and fill only its missing counterpart with a compatible default.
  const current = record(row.value) ? row.value : {};
  const ops = [];
  for (const [key, value] of [[HOST_MAX_IMAGES, limit], [OFFLOAD_QUANTUM, quantum]]) {
    if (current[key] !== value) ops.push({ op: "set", path: [key], value });
  }
  return ops;
}

/** Fill the image projection limits on one authored PI dict profile or row. */
export function piImageBudgetOps(config, row, route, entry) {
  if (!record(config) || expression(config) || !record(row) || !record(route) ||
      route.settingsNs !== row.ns || !Array.isArray(route.settingsPath) ||
      !record(row.user) || expression(row.user)) return [];
  const counts = piImageCountBudget(config);
  if (!counts) return [];
  const root = piProviderEntry(row, route, entry);
  if (!root && (route.settingsNs !== PI_IMAGE_BUDGET_NAMESPACE ||
      route.settingsPath.length !== 2 || route.settingsPath[0] !== "providers" ||
      typeof route.settingsPath[1] !== "string" || route.settingsPath[1] !== route.provider)) return [];
  const explicit = {};
  for (const key of PI_IMAGE_KEYS) {
    if (Object.hasOwn(config, key)) {
      if (!positiveInt(config[key])) return [];
      explicit[key] = config[key];
    }
  }
  const providers = root ? undefined : row.user.providers;
  if (providers !== undefined && (!record(providers) || expression(providers))) return [];
  const authored = root ? entry.options.config : providers?.[route.settingsPath[1]];
  // Only a profile the user stored is a provider profile to fill. DSH reports a
  // provider as configured once its profile exists, so filling every shipped
  // catalog route would present providers nobody configured as configured.
  if (authored === undefined) return [];
  if (!record(authored) || expression(authored)) return [];
  const current = piImageProfile(row.value, route);
  if (current !== undefined && (!record(current) || expression(current))) return [];
  if (PI_IMAGE_KEYS.some(key => expression(authored[key]) || expression(current?.[key]))) return [];
  const ops = [];
  const defaults = { ...PI_IMAGE_DEFAULTS, ...counts };
  for (const key of PI_IMAGE_KEYS) {
    const value = Object.hasOwn(explicit, key) ? explicit[key] : defaults[key];
    if (!positiveInt(value)) return [];
    if (current?.[key] !== value) ops.push({ op: "set", path: [...route.settingsPath, key], value });
  }
  return ops;
}

const piImageProfile = (root, route) => route.settingsPath.reduce((value, key) => (
  record(value) && !Array.isArray(value) ? value[key] : undefined
), root);

function capturePiImageBudget(row, route, ops, entry) {
  const root = piProviderEntry(row, route, entry);
  if ((!root && route.settingsNs !== PI_IMAGE_BUDGET_NAMESPACE) || ops.length === 0) return undefined;
  const profile = root ? entry.options.config : piImageProfile(row.user, route);
  const fields = new Map();
  for (const op of ops) {
    const name = op.path.at(-1);
    if (fields.has(name)) continue;
    fields.set(name, {
      hadValue: Object.hasOwn(profile ?? {}, name),
      previous: profile?.[name],
      applied: op.value,
    });
  }
  return { ns: row.ns, path: route.settingsPath, ...(root ? { provider: route.provider } : {}), fields };
}

// Same protocol as dsh-atomic-write: exclusive PID lock, dead-holder takeover
// serialized by a claim, async bounded backoff. No host import/dependency is
// needed by old hosts or the offline checks. Never steal an incomplete lock,
// live/reused PID, or a lock whose ownership cannot be proved.
const backupHash = value => createHash("sha256").update(value).digest("hex");
const exited = pid => {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) return false;
  try { process.kill(pid, 0); return false; } catch (error) { return error?.code === "ESRCH"; }
};
async function takeOverPiLock(lock, depth = 0) {
  if (depth > 4) return false;
  let holder;
  try { holder = await readFile(lock, "utf8"); } catch { return false; }
  if (!/^\d+\n$/.test(holder) || !exited(Number(holder.trim()))) return false;
  const claim = lock + ".takeover-" + backupHash(holder).slice(0, 16);
  let acquired = false;
  try {
    try { await writeFile(claim, process.pid + "\n", { mode: 0o600, flag: "wx" }); }
    catch (error) {
      if (error?.code !== "EEXIST" && !(error?.code === "EPERM" && existsSync(claim))) throw error;
      // A crash while reclaiming a dead writer can leave the claim behind.
      // Reclaim that claim with the same proof, never a timestamp timeout.
      if (!await takeOverPiLock(claim, depth + 1)) return false;
      try { await writeFile(claim, process.pid + "\n", { mode: 0o600, flag: "wx" }); }
      catch (error) { if (error?.code === "EEXIST" || error?.code === "EPERM") return false; throw error; }
    }
    acquired = true;
    if (await readFile(lock, "utf8") !== holder || !exited(Number(holder.trim()))) return false;
    await rm(lock, { force: true });
    return true;
  } catch (error) { if (error?.code === "ENOENT") return false; throw error; }
  finally { if (acquired) await rm(claim, { force: true }); }
}
async function withPiBackupFileLock(path, operation) {
  if (!path) return operation();
  const lock = path + ".lock", deadline = Date.now() + 2000;
  let wait = 20;
  for (;;) {
    try { await writeFile(lock, process.pid + "\n", { mode: 0o600, flag: "wx" }); break; }
    catch (error) {
      if (error?.code !== "EEXIST" && !(error?.code === "EPERM" && existsSync(lock))) throw error;
      if (await takeOverPiLock(lock)) continue;
      if (Date.now() >= deadline) throw new Error("timed out waiting for the image budget backup lock at " + lock);
      await delay(wait);
      wait = Math.min(wait * 2, 200);
    }
  }
  try { return await operation(); }
  finally { await rm(lock, { force: true }); }
}

const PI_BACKUP_QUEUE = Symbol.for("bili-context-patch.pi-image-backup-queue");
function withPiBackupLock(path, operation) {
  if (!path) return operation();
  let key = resolve(path);
  try { key = resolve(realpathSync(dirname(key)), basename(key)); } catch {}
  // HMR generations share one process. Queue their complete transactions
  // before taking the file lock, so a slow Settings write does not make the
  // next owner time out on its own PID and lose the restore claim. Other
  // processes still use the bounded file lock and the same takeover proof.
  const queues = globalThis[PI_BACKUP_QUEUE] ??= new Map();
  const task = (queues.get(key) ?? Promise.resolve()).then(() => withPiBackupFileLock(path, operation));
  const tail = task.catch(() => {});
  queues.set(key, tail);
  return task.finally(() => {
    if (queues.get(key) !== tail) return;
    queues.delete(key);
    if (queues.size === 0 && globalThis[PI_BACKUP_QUEUE] === queues) delete globalThis[PI_BACKUP_QUEUE];
  });
}

function readPiImageBackups(path, warn = () => {}) {
  const state = { entries: new Map(), claims: [] };
  if (!path || !existsSync(path)) return state;
  let value;
  try { value = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    warn("could not read " + path + " (" + String(error?.message ?? error) + "); starting without image budget restore records");
    // Called only under the writer lock, including normalization/quarantine.
    const aside = path + ".corrupt-" + Date.now() + "-" + randomUUID();
    renameSync(path, aside);
    warn("moved the unreadable image budget backup to " + aside);
    return state;
  }
  if (!Array.isArray(value?.entries)) {
    warn("ignored " + path + ": it is not an image budget backup");
    return state;
  }
  state.claims = (Array.isArray(value.claims) ? value.claims : []).filter(claim =>
    record(claim) && typeof claim.owner === "string" && typeof claim.token === "string" &&
    Number.isSafeInteger(claim.pid) && claim.pid > 0 && !exited(claim.pid));
  for (const entry of value.entries) {
    if (!record(entry) || typeof entry.key !== "string" || typeof entry.ns !== "string" ||
        !Array.isArray(entry.path) || !entry.path.every(segment => typeof segment === "string")) continue;
    const rawFields = Array.isArray(entry.fields) ? entry.fields : [];
    if (rawFields.length === PI_LEGACY_IMAGE_KEYS.length && rawFields.every(field => record(field) && typeof field.name !== "string")) {
      rawFields.forEach((field, index) => { field.name = PI_LEGACY_IMAGE_KEYS[index]; });
    }
    const fields = new Map();
    for (const field of rawFields) {
      if (record(field) && PI_IMAGE_KEYS.includes(field.name) && typeof field.hadValue === "boolean" && positiveInt(field.applied)) fields.set(field.name, field);
    }
    if (fields.size === 0 || (entry.path.length === 0 && typeof entry.provider !== "string")) continue;
    state.entries.set(entry.key, { ...entry, fields });
  }
  return state;
}

// A stable settings/profile identity separates hosts sharing the proxy config.
// PID/token are only active-instance claims, never the cold-restore identity.
function piBackupOwner(scope, path) {
  let profile;
  try { profile = scope.get("profileContext"); } catch {}
  let identity = profile?.dir;
  if (typeof identity !== "string" && typeof profile?.home === "string") identity = resolve(profile.home, "profiles", profile.name ?? "default");
  if (typeof identity !== "string") identity = path;
  try { identity = realpathSync(identity); } catch { identity = resolve(identity); }
  return backupHash(identity);
}
const piBackupKey = (owner, backup) => JSON.stringify([owner, backup.ns, backup.path, backup.provider ?? null]);

function selectPiImageBackups(state, owner, rows, entries) {
  const applied = new Map();
  for (const [key, backup] of state.entries) {
    if (backup.owner !== undefined && backup.owner !== owner) continue;
    if (backup.owner === undefined) {
      const row = rows.find(row => row.ns === backup.ns);
      const entry = entries?.find(entry => entry.options.id === backup.ns);
      // Legacy files have no profile ownership. Claim only a profile proven in
      // this context, not every root in the shared file; unknowns stay intact.
      const known = backup.path.length === 0
        ? row && piProviderEntry(row, { settingsPath: [], provider: backup.provider }, entry)
        : row && backup.ns === PI_IMAGE_BUDGET_NAMESPACE && record(row.user) && !expression(row.user) &&
          (row.user.providers === undefined || (record(row.user.providers) && !expression(row.user.providers)));
      if (!known) continue;
      state.entries.delete(key);
      backup.owner = owner;
      const ownedKey = piBackupKey(owner, backup);
      // A preexisting owned record is more precise than an ambiguous legacy one.
      if (!state.entries.has(ownedKey)) state.entries.set(ownedKey, backup);
      continue;
    }
    applied.set(key, backup);
  }
  // Include records just migrated above.
  for (const [key, backup] of state.entries) if (backup.owner === owner) applied.set(key, backup);
  return applied;
}

function prunePiImageBackups(applied, rows, entries, seenRoots) {
  const removed = [];
  for (const [key, backup] of applied) {
    const row = rows.find(candidate => candidate.ns === backup.ns);
    if (backup.path.length === 0) {
      const entry = entries?.find(candidate => candidate.options.id === backup.ns);
      if (entry) { seenRoots.set(key, entry); continue; }
      const seen = seenRoots.get(key);
      // describe()/configEditor absence is NOT deletion. Only an observed
      // Loader entry removed from its authoritative parent store is evidence.
      // Disabled/reloading entries remain there even when their fiber vanishes.
      if (!seen?.parent?.tree?.store || Object.hasOwn(seen.parent.tree.store, backup.ns)) continue;
    } else {
      if (backup.ns !== PI_IMAGE_BUDGET_NAMESPACE || backup.path.length !== 2 || backup.path[0] !== "providers" ||
          !row || !record(row.user) || expression(row.user)) continue;
      const providers = row.user.providers;
      if (providers !== undefined && (!record(providers) || expression(providers))) continue;
      if (providers?.[backup.path[1]] !== undefined) continue;
    }
    applied.delete(key);
    removed.push(key);
  }
  return removed;
}

// The caller holds the lock across the complete read/normalize/merge/mutate/
// rename transaction. This writes the fresh shared state, never a stale full
// context snapshot, so another owner's roots cannot be erased or resurrected.
function writePiImageBackups(path, state, warn = () => {}) {
  if (!path) return;
  const temp = path + "." + process.pid + "." + randomUUID() + ".tmp";
  try {
    if (state.entries.size === 0 && state.claims.length === 0) {
      try { unlinkSync(path); } catch (error) { if (error?.code !== "ENOENT") throw error; }
      return;
    }
    const entries = [...state.entries].map(([key, entry]) => ({ ...entry, key,
      fields: [...entry.fields].map(([name, field]) => ({ ...field, name })),
    }));
    writeFileSync(temp, JSON.stringify({ version: 2, entries, claims: state.claims }) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } catch (error) {
    try { unlinkSync(temp); } catch {}
    warn("could not write the image budget backup at " + path + ": " + String(error?.message ?? error));
    throw error;
  }
}

/** Persist the native DeepSeek budget, so disabling this wrapper doesn't undo it. */
export function installImageBudgetDefaults(ctx, { ready, configPath, readConfig }) {
  ctx.inject(["settings", "llm"], (scope) => {
    let closed = false, active = false, running = false, queued = false;
    let path, backupPath, owner, lastReadError;
    const token = randomUUID();
    const applied = new Map(), seenRoots = new Map(), pending = new Map(), observed = new Map();
    const fieldProof = field => field === undefined ? undefined : JSON.stringify({ hadValue: field.hadValue, previous: field.previous, applied: field.applied });
    let backupState;
    const idleWaiters = [];
    const reported = new Map();
    const report = (key, message) => {
      if (reported.get(key) === message) return;
      reported.set(key, message);
      console.warn("bili-context-patch: " + message);
    };
    const routeKey = route => route.settingsNs + "\u0000" + route.settingsPath.join("\u0000");
    const providerEntries = () => {
      try { return scope.get("configEditor")?.entries?.(); }
      catch (error) {
        // Identity lookup failing is not a reason to starve legacy dict routes.
        report("editor", "could not read PI provider entry identity: " + String(error?.message ?? error));
        return undefined;
      }
    };
    const schedule = () => {
      queued = true;
      if (!closed && active && !running) {
        running = true;
        queueOutsideHmr(scope, flush);
      }
    };
    const backupWarn = message => report("backup", message);
    const rememberPending = () => {
      for (const [key, backup] of applied) pending.set(key, {
        backup: structuredClone(backup),
        // Preserve the disk proof across repeated failed passes. The mutable
        // backupState already contains our uncommitted changes, not that proof.
        before: pending.get(key)?.before ?? observed.get(key),
      });
    };
    const observeBackups = () => {
      observed.clear();
      for (const [key, backup] of backupState.entries) if (backup.owner === owner) {
        observed.set(key, new Map([...backup.fields].map(([name, field]) => [name, fieldProof(field)])));
      }
    };
    const persistBackups = () => {
      if (!backupState) { rememberPending(); return; }
      for (const [key, backup] of applied) backupState.entries.set(key, backup);
      try { writePiImageBackups(backupPath, backupState, backupWarn); pending.clear(); observeBackups(); }
      catch { rememberPending(); }
    };
    async function pass() {
      try {
        while (queued && !closed) {
          queued = false;
          let config;
          try {
            config = readConfig(path);
            lastReadError = undefined;
          } catch (error) {
            const message = String(error?.message ?? error);
            // A malformed or unreadable config must not disable the budget
            // pass: use the built-in defaults once and keep watching the file
            // so a later fix is picked up without a restart.
            if (message !== lastReadError) {
              report("config", "could not read the image configuration at " + String(path) + ": " + message + "; using built-in defaults for this pass");
              lastReadError = message;
            }
            config = {};
          }
          const settings = scope.get("settings");
          const llm = scope.get("llm");
          if (!settings || !llm) break;
          let routes;
          try { routes = llm.listConfigurableProviders(); }
          catch (error) {
            report("routes", "could not list the image budget routes: " + String(error?.message ?? error));
            break;
          }
          let rows;
          try { rows = settings.describe(); }
          catch (error) {
            report("settings", "could not read the image budget settings: " + String(error?.message ?? error));
            break;
          }
          // A profile the user removed leaves a backup nothing can restore
          // into; drop it before this pass rewrites the file.
          const entries = providerEntries();
          const pruned = prunePiImageBackups(applied, rows, entries, seenRoots);
          for (const key of pruned) { backupState?.entries.delete(key); pending.delete(key); }
          if (pruned.length > 0) persistBackups();
          for (const route of routes) {
            if (closed) break;
            const key = routeKey(route);
            let conflicts = 0;
            try {
              for (;;) {
                if (closed || !scope.get("settings") || !scope.get("llm")) break;
                const row = rows.find(candidate => candidate.ns === route.settingsNs);
                if (!row) break;
                const entry = providerEntries()?.find(candidate => candidate.options.id === row.ns);
                const ops = imageBudgetOps(config, row, route, entry);
                if (ops.length === 0) break;
                const backup = capturePiImageBudget(row, route, ops, entry);
                try {
                  await settings.mutate(row.ns, ops, row.revision);
                } catch (error) {
                  // Someone else owns this namespace right now: retry this route
                  // from a snapshot taken after their write. Other failures stay
                  // local to this route so later routes are still considered.
                  if (error?.code !== "SETTINGS_CONFLICT" || ++conflicts > BUDGET_CONFLICT_RETRIES) throw error;
                  if (!scope.get("settings") || !scope.get("llm")) break;
                  rows = settings.describe();
                  continue;
                }
                if (backup) {
                  backup.owner = owner;
                  const ownedKey = piBackupKey(owner, backup);
                  if (backup.path.length === 0) seenRoots.set(ownedKey, entry);
                  const previous = applied.get(ownedKey);
                  if (previous) {
                    for (const [name, field] of backup.fields) {
                      const state = previous.fields.get(name);
                      // If the user changed a field since our last write, that
                      // choice is now the restoration baseline, not the older
                      // pre-install value. Plugin-only budget changes keep it.
                      if (!state || field.previous !== state.applied) previous.fields.set(name, field);
                      else state.applied = field.applied;
                    }
                  } else {
                    applied.set(ownedKey, backup);
                  }
                  persistBackups();
                }
                if (closed || !scope.get("settings") || !scope.get("llm")) break;
                rows = settings.describe();
                break;
              }
              reported.delete("route:" + key);
            } catch (error) {
              if (closed) break;
              report("route:" + key, "could not apply the image budget to " + route.settingsNs +
                (route.settingsPath.length === 0 ? "" : " " + route.settingsPath.join(".")) +
                ": " + String(error?.message ?? error));
            }
          }
        }
      } catch (error) {
        report("flush", "could not apply the DeepSeek image budget: " + String(error?.message ?? error));
        queued = false;
      } finally { persistBackups(); }
    }
    function loadBackups(readServices = true) {
      backupState = readPiImageBackups(backupPath, backupWarn);
      const rows = readServices ? scope.get("settings")?.describe() ?? [] : [];
      const selected = selectPiImageBackups(backupState, owner, rows, readServices ? providerEntries() : undefined);
      observeBackups();
      // A failed bookkeeping write may leave only the in-memory restore proof.
      // Replace an existing field only if disk still has the exact baseline we
      // read before that failed commit. A newer successful owner's record wins,
      // even when both owners applied the same numeric budget.
      for (const [key, { backup, before }] of pending) {
        const fresh = selected.get(key);
        if (!fresh) selected.set(key, backup);
        else for (const [name, field] of backup.fields) {
          const state = fresh.fields.get(name);
          if (!state || (before?.has(name) && fieldProof(state) === before.get(name))) fresh.fields.set(name, field);
        }
        // Rebase the next attempt on what this locked read actually observed,
        // including records a successful intervening owner replaced.
        pending.set(key, { backup: structuredClone(selected.get(key)), before: observed.get(key) });
      }
      applied.clear();
      for (const [key, backup] of selected) applied.set(key, backup);
    }
    async function flush() {
      try {
        await withPiBackupLock(backupPath, async () => {
          loadBackups();
          if (!closed && !backupState.claims.some(claim => claim.token === token)) backupState.claims.push({ owner, token, pid: process.pid });
          await pass();
        });
      } catch (error) {
        backupWarn("could not write the image budget backup at " + backupPath + ": " + String(error?.message ?? error));
        // A permission/lock failure must not starve native budget writes. Keep
        // local restore evidence and never commit an unlocked shared snapshot.
        backupState = undefined;
        await pass();
      } finally {
        backupState = undefined;
        running = false;
        for (const resolve of idleWaiters.splice(0)) resolve();
        if (queued && !closed) schedule();
      }
    }
    async function restorePass() {
      if (applied.size === 0) return;
      // The host can dispose settings before the plugin's teardown.
      if (!scope.get("settings")) return;
      const removed = [];
      for (const [key, backup] of applied) {
        let conflicts = 0;
        try {
          for (;;) {
            const settings = scope.get("settings");
            if (!settings) return;
            const row = settings.describe().find(candidate => candidate.ns === backup.ns);
            const root = backup.path.length === 0;
            const entries = root ? providerEntries() : undefined;
            const entry = entries?.find(candidate => candidate.options.id === backup.ns);
            if (!row || (root && !piProviderEntry(row, { settingsPath: [], provider: backup.provider }, entry))) break;
            {
              const profile = root ? entry.options.config : piImageProfile(row.user, { settingsPath: backup.path });
              if (expression(profile) || (!root && !record(profile))) break;
              const ops = [];
              for (const [name, state] of backup.fields) {
                // Never overwrite a value changed after our most recent write.
                if (!PI_IMAGE_KEYS.includes(name) || profile?.[name] !== state.applied) continue;
                ops.push(state.hadValue
                  ? { op: "set", path: [...backup.path, name], value: state.previous }
                  : { op: "unset", path: [...backup.path, name] });
              }
              if (ops.length > 0) {
                try { await settings.mutate(row.ns, ops, row.revision); }
                catch (error) {
                  if (error?.code !== "SETTINGS_CONFLICT" || ++conflicts > BUDGET_CONFLICT_RETRIES) throw error;
                  continue;
                }
              }
            }
            applied.delete(key);
            removed.push(key);
            break;
          }
        } catch (error) {
          report("restore:" + key, "could not restore the PI image budget: " + String(error?.message ?? error));
        }
      }
      // Delete only restored/pruned entries; preserve another process's records
      // and this process's failures so a later restart can still restore them.
      for (const key of removed) { backupState.entries.delete(key); pending.delete(key); }
      persistBackups();
    }
    async function restore() {
      if (!owner) return;
      try {
        await withPiBackupLock(backupPath, async () => {
          // Do not read destroyed services, but release our active claim. The
          // entries remain available to the next instance with this owner.
          loadBackups(Boolean(scope.get("settings")));
          backupState.claims = backupState.claims.filter(claim => claim.token !== token);
          if (!backupState.claims.some(claim => claim.owner === owner)) await restorePass();
          persistBackups();
        });
      } catch (error) { backupWarn("could not write the image budget backup at " + backupPath + ": " + String(error?.message ?? error)); }
      finally { backupState = undefined; }
    }
    scope.effect(() => () => {
      closed = true;
      queued = false;
      if (active) unwatchFile(path, schedule);
      // Let an in-flight write finish and record its backup before undoing the
      // writes; otherwise a provider mutated during teardown keeps the budget.
      const idle = running ? new Promise(resolve => idleWaiters.push(resolve)) : Promise.resolve();
      if (scope.get("hmr")?.executing?.getStore?.()) {
        // HMR awaits this disposal, while Settings writes await the HMR queue.
        // Return control to that transaction before waiting for an in-flight
        // write or restoring. The detached continuation still waits for idle
        // and keeps the same backup/owner checks; no new timer is required.
        queueOutsideHmr(scope, () => void idle.then(restore));
        return;
      }
      return idle.then(restore);
    });
    scope.on("settings/document-updated", schedule);
    scope.on("llm/adapters-updated", schedule);
    // Independent rows need entry identity, but old dict hosts must not wait
    // for this optional service. Its first/next appearance retries root rows.
    scope.inject?.(["configEditor"], () => { schedule(); });
    void ready.then(available => {
      if (closed || available === false) return;
      path = configPath();
      backupPath = path + ".image-budget-backup.json";
      owner = piBackupOwner(scope, path);
      watchFile(path, { persistent: false, interval: 750 }, schedule);
      active = true;
      schedule();
    }).catch(error => {
      if (!closed) report("watch", "could not watch the image configuration: " + String(error?.message ?? error));
    });
  });
}
