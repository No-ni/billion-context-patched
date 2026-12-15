#!/usr/bin/env node
// W9 regression checks against final shared chunks, never the complete proxy.
// Only Node built-ins, isolated fixtures and VM excerpts; no user app/profile.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import { runInNewContext, Script } from "node:vm";
import { uniqueBlockSpan } from "./patch-bili-client.mjs";
import {
  patchDshCompatibilityRuntime, patchDshVersionLauncher,
  DSH_COMPATIBILITY_RUNTIME_MARKERS, LEGACY_DSH_COMPATIBILITY_RUNTIME_BLOCK,
  LEGACY_DSH_VERSION_LAUNCHER_EDITS, DSH_VERSION_HEARTBEAT_EDITS,
} from "./patch-dsh-runtime.mjs";

const defaultDist = url.fileURLToPath(new URL("../vendor/billion-context/dist/", import.meta.url));
const VERSION = "0.2.3-alpha.4";
const OTHER_VERSION = "0.2.3-alpha.2";
const SELF_PID = 990001;
const OWNER_PID = 990002;
const count = (source, needle) => source.split(needle).length - 1;
const plain = value => JSON.parse(JSON.stringify(value));

function owners(distDir) {
  const files = fs.readdirSync(path.join(distDir, "chunks")).filter(name => name.endsWith(".js")).sort();
  const found = { runtime: [], launcher: [] };
  // Read each chunk once; do not concatenate multi-megabyte ESM artifacts.
  for (const name of files) {
    const file = path.join(distDir, "chunks", name);
    const source = fs.readFileSync(file, "utf8");
    if (source.includes("async function handlePluginStatus(")) found.runtime.push({ file, source });
    if (source.includes("async function ensureProxyRunning(")) found.launcher.push({ file, source });
  }
  for (const [kind, entries] of Object.entries(found)) {
    assert.equal(entries.length, 1, `DSH ${kind}: expected exactly one final shared chunk owner`);
  }
  return { runtime: found.runtime[0], launcher: found.launcher[0] };
}

function fn(source, name) {
  const match = source.match(new RegExp(`(?:async )?function ${name}\\(`));
  assert(match, `DSH runtime: missing actual function ${name}`);
  // VM scripts cannot parse import.meta; a same-length identifier preserves
  // original boundaries while V8 checks the actual function structure.
  const parseable = source.replaceAll("import.meta.url", "__biliMetaUrl__");
  const span = uniqueBlockSpan(parseable, name, match[0], { expression: true });
  return source.slice(span.start, span.end);
}

function routeSpan(source, label, signature) {
  assert.equal(count(source, signature), 1, label + ": expected one actual route");
  const start = source.indexOf(signature), open = source.indexOf("{", start);
  // A route has an outer-function return (and watcher input has await), so
  // compile candidate boundaries inside an async function without executing it.
  for (let end = source.indexOf("}", open); end >= 0; end = source.indexOf("}", end + 1)) {
    const block = source.slice(start, end + 1);
    try { new Script("(async function(req,res){" + block + "})"); return { start, end: end + 1, block }; }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
  throw new Error(label + ": no complete route");
}

function markedBlock(source, markers = DSH_COMPATIBILITY_RUNTIME_MARKERS) {
  const [begin, end] = markers;
  assert.equal(count(source, begin), 1, "runtime helper begin marker must be unique");
  assert.equal(count(source, end), 1, "runtime helper end marker must be unique");
  const start = source.indexOf(begin), finish = source.indexOf(end) + end.length;
  assert(finish > start, "runtime helper markers must be ordered");
  return source.slice(start, finish);
}

function response() {
  return {
    status: null, headers: null, body: null,
    writeHead(status, headers) { this.status = status; this.headers = plain(headers); },
    end(body) { this.body = JSON.parse(body); },
  };
}

function fixture() {
  const root = fs.mkdtempSync(path.join(tmpdir(), "bili-dsh-runtime-"));
  // Match the shipped wrapper -> vendor -> billion-context -> dist/chunks layout.
  const plugin = path.join(root, "profile", "plugins", "bili-context-patch");
  const chunk = path.join(plugin, "vendor", "billion-context", "dist", "chunks", "status.js");
  const host = path.join(root, "separate-host");
  const entry = path.join(host, "resources", "app.asar", "dist", "main.js");
  const manifest = path.join(host, "resources", "app.asar", "node_modules", "@deepseek-ai", "dsh", "package.json");
  fs.mkdirSync(path.dirname(chunk), { recursive: true });
  fs.mkdirSync(path.dirname(entry).split(`${path.sep}app.asar${path.sep}`)[0], { recursive: true });
  fs.writeFileSync(path.join(host, "resources", "app.asar"), "mock ASAR archive, not a Node directory");
  const virtual = new Map([[manifest, JSON.stringify({ name: "@deepseek-ai/dsh", version: VERSION })]]);
  const asarFs = {
    ...fs,
    readFileSync(file, encoding) {
      const key = path.resolve(String(file));
      if (virtual.has(key)) return encoding ? virtual.get(key) : Buffer.from(virtual.get(key));
      return fs.readFileSync(file, encoding);
    },
    existsSync(file) { return virtual.has(path.resolve(String(file))) || fs.existsSync(file); },
    statSync(file) {
      if (virtual.has(path.resolve(String(file)))) return { isFile: () => true, isDirectory: () => false };
      return fs.statSync(file);
    },
  };
  const writeManifest = (dir, version, name = "@deepseek-ai/dsh") => {
    const file = path.join(dir, "node_modules", "@deepseek-ai", "dsh", "package.json");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ name, version }));
    return file;
  };
  return { root, plugin, chunk, host, entry, manifest, virtual, asarFs, writeManifest,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function runtimeVm(source, fixture, options = {}) {
  const live = options.live ?? new Map([[OWNER_PID, "alive"]]);
  const fakeProcess = {
    pid: SELF_PID, argv: [process.execPath, fixture.chunk],
    env: { ...options.env },
    kill(pid, signal) {
      assert.equal(signal, 0, "runtime detection must only probe, never signal, a host");
      if (live.get(pid) === "alive") return;
      const error = new Error("mock PID probe");
      error.code = live.get(pid) === "eperm" ? "EPERM" : "ESRCH";
      throw error;
    },
  };
  const builtins = { "node:fs": options.fs ?? fs, "node:path": path, "node:url": url };
  const block = markedBlock(source).replaceAll("import.meta.url", "__biliFixtureModuleUrl");
  const api = runInNewContext(block + `\n;({
    valid: __biliValidDshVersion, find: __biliFindDshRuntimeVersion,
    remember: __biliRememberDshRuntimeVersion, get: __biliGetDshRuntimeVersion,
    send: __biliSendDshCompatibility,
  });`, {
    require: name => { assert(name in builtins, "runtime helper unexpected import: " + name); return builtins[name]; },
    process: fakeProcess, __biliFixtureModuleUrl: url.pathToFileURL(fixture.chunk).href,
  }, { timeout: 1000 });
  return { ...api, live, fakeProcess };
}

function assertRuntimePatching(source) {
  const current = markedBlock(source);
  assert.equal(patchDshCompatibilityRuntime(source).text, source, "final runtime patch must be byte-idempotent");
  assert.equal(patchDshCompatibilityRuntime(source).changed, false);
  const legacy = source.replace(current, LEGACY_DSH_COMPATIBILITY_RUNTIME_BLOCK)
    .replace(/__biliRememberDshRuntimeVersion\(pid,parsed\.dshRuntimeVersion\);?/, "");
  const migrated = patchDshCompatibilityRuntime(legacy);
  assert.equal(migrated.changed, true, "the exact legacy detector must migrate");
  assert.equal(migrated.text, source, "legacy migration must produce the same final detector and accepted route");
  const route = routeSpan(source, "compatibility route", 'if(req.method==="GET"&&typeof req.url==="string"&&req.url.split("?")[0]==="/__bili/plugin/compatibility")').block;
  const clean = legacy.replace("\n" + LEGACY_DSH_COMPATIBILITY_RUNTIME_BLOCK, "").replace(route, "");
  const patched = patchDshCompatibilityRuntime(clean);
  assert.equal(patched.changed, true, "a clean shared chunk must be patched");
  assert.equal(patchDshCompatibilityRuntime(patched.text).text, patched.text);
  assert.equal(markedBlock(patched.text), current);
  assert.equal(patched.text, source, "clean runtime first patch reproduces final bytes");
  for (const broken of [
    source.replace(DSH_COMPATIBILITY_RUNTIME_MARKERS[1], "// incomplete detector"),
    source + "\n" + current,
    source.replace(fn(source, "__biliGetDshRuntimeVersion"), "function __biliGetDshRuntimeVersion(){return null}"),
    source.replace(route, ""),
    legacy.replace("let __biliDshVersionResolved = false;", "let __biliDshVersionResolved = true;"),
    source.replace("__biliRememberDshRuntimeVersion(pid,parsed.dshRuntimeVersion)", "__biliRememberDshRuntimeVersion(pid,parsed.changedVersion)"),
  ]) assert.throws(() => patchDshCompatibilityRuntime(broken), /DSH|runtime|compatibility|watcher/i,
    "partial, duplicated or unknown altered helper/route must fail closed");
}

function assertAcceptedWatcher(source, runtime, senderBody = { pid: OWNER_PID, dshRuntimeVersion: VERSION }) {
  const route = routeSpan(source, "watcher route", 'if(req.method==="POST"&&req.url==="/__bili/watcher")').block;
  assert.equal(count(route, "__biliRememberDshRuntimeVersion(pid,parsed.dshRuntimeVersion)"), 1,
    "accepted watcher route must wire actual runtime reports exactly once");
  const watchers = new Set(), lastSeen = new Map();
  let remembered = 0;
  // Only the asynchronous input read is adapted. All validation, acceptance,
  // refusal and response statements are the actual shipped route.
  assert.equal(count(route, "await readBody(req)"), 1);
  const execute = runInNewContext("(function(req,res,initialWatcherPid,__biliFixtureBody){" +
    route.replace("await readBody(req)", "__biliFixtureBody") + "})", {
    process: runtime.fakeProcess, proxyWatchers: watchers, watcherLastSeen: lastSeen,
    __biliRememberDshRuntimeVersion(pid, version) { remembered++; runtime.remember(pid, version); },
    BodyTooLargeError: class BodyTooLargeError extends Error {},
  }, { timeout: 1000 });
  const post = (body, initial = OWNER_PID) => {
    const res = response();
    execute({ method: "POST", url: "/__bili/watcher" }, res, initial, Buffer.from(JSON.stringify(body)));
    return res;
  };
  for (const pid of [null, "990003", 1, 0, -1, 1.5, SELF_PID]) {
    assert.equal(post({ pid, dshRuntimeVersion: VERSION }).status, 400);
  }
  assert.equal(post({ pid: OWNER_PID, dshRuntimeVersion: VERSION }, null).status, 409);
  assert.equal(watchers.size, 0, "invalid/refused owners cannot be added");
  assert.equal(remembered, 0, "invalid/refused owners cannot poison compatibility reports");
  assert.equal(runtime.get(), null);
  const malformed = response();
  execute({ method: "POST", url: "/__bili/watcher" }, malformed, OWNER_PID, Buffer.from("{invalid-json"));
  assert.equal(malformed.status, 400, "malformed watcher bodies remain rejected");
  assert.equal(watchers.size, 0);
  assert.equal(post({ pid: OWNER_PID, dshRuntimeVersion: "invalid" }).status, 200,
    "invalid optional versions do not reject an otherwise valid owner");
  assert.equal(runtime.get(), null, "accepted invalid report does not manufacture a compatibility version");
  assert.equal(post({ ...senderBody, hb: true }).status, 200);
  assert(watchers.has(OWNER_PID));
  assert(lastSeen.has(OWNER_PID));
  assert.equal(runtime.get(), senderBody.dshRuntimeVersion, "actual accepted watcher report reaches compatibility version");
  assert.equal(post({ pid: OWNER_PID, dshRuntimeVersion: "Electron/40" }).status, 200);
  assert.equal(runtime.get(), senderBody.dshRuntimeVersion, "invalid version does not erase a valid accepted owner report");
}

/** Synchronous final-dist gate for installer/UX callers. */
export function assertDshRuntimeVersion(distDir = defaultDist) {
  const { runtime: { source, file } } = owners(path.resolve(distDir));
  assertRuntimePatching(source);
  const f = fixture();
  try {
    const runtime = runtimeVm(source, f);
    for (const value of [VERSION, OTHER_VERSION, "1.2.3", "1.2.3-rc.0", "1.2.3-01alpha", "1.2.3+build.007"]) {
      assert.equal(runtime.valid(value), value, "valid exact semver must be preserved");
    }
    for (const value of [null, undefined, 123, {}, "", "v1.2.3", "1.2", "01.2.3", "1.02.3", "1.2.03",
      "1.2.3-01", "1.2.3-alpha.01", " 1.2.3", "1.2.3 ", "1.2.3\n", "1.2.3\r\n", ">=1.2.3",
      "1.2.3 || 2.0.0", "1.2.3-", "1.2.3+", "1.2.3-α", "1.2.3+" + "a".repeat(128), "Electron/40.0.0"]) {
      assert.equal(runtime.valid(value), null, "unknown/malformed version must be rejected: " + String(value));
    }
    assert.equal(runtime.find(path.dirname(f.chunk)), null, "vendor ancestors are not the separate actual host");
    assert.equal(runtime.find(path.dirname(f.entry)), null, "ordinary Node cannot read an ASAR archive as directories");
    const electronRuntime = runtimeVm(source, f, { fs: f.asarFs });
    assert.equal(electronRuntime.find(path.dirname(f.entry)), VERSION, "ASAR-capable host filesystem can read actual DSH");
    assert.equal(runtime.get(), null, "first unresolved read is unknown");
    const manifest = f.writeManifest(f.plugin, VERSION);
    assert.equal(runtime.get(), VERSION, "a null result must recover when package.json becomes available");
    f.writeManifest(f.plugin, OTHER_VERSION);
    assert.equal(runtime.get(), OTHER_VERSION, "package version is not permanently cached");
    for (const [name, version] of [["not-dsh", VERSION], ["@deepseek-ai/dsh", "bogus"], ["@deepseek-ai/dsh", 123]]) {
      f.writeManifest(f.plugin, version, name);
      assert.equal(runtime.find(path.dirname(f.chunk)), null, "manifest identity and exact version must both be valid");
    }
    fs.writeFileSync(manifest, "{broken-json");
    assert.equal(runtime.get(), null, "unreadable/malformed manifest remains non-blocking unknown");
    fs.rmSync(path.join(f.plugin, "node_modules"), { recursive: true, force: true });
    const bounded = path.join(f.root, "bounded");
    const dirs = [bounded];
    for (let i = 0; i < 8; i++) dirs.push(path.join(dirs.at(-1), "hop"));
    fs.mkdirSync(dirs.at(-1), { recursive: true });
    f.writeManifest(dirs[0], VERSION);
    assert.equal(runtime.find(dirs[7]), VERSION, "the eighth visited directory is included");
    assert.equal(runtime.find(dirs[8]), null, "the ninth ancestor is not searched");
    const seeded = runtimeVm(source, f, { env: { BILI_PARENT_PID: String(OWNER_PID), BILI_DSH_RUNTIME_VERSION: VERSION } });
    assert.equal(seeded.get(), VERSION, "spawn environment seeds a live parent report");
    for (const env of [
      { BILI_PARENT_PID: String(OWNER_PID), BILI_DSH_RUNTIME_VERSION: "invalid" },
      { BILI_PARENT_PID: "bad-pid", BILI_DSH_RUNTIME_VERSION: VERSION },
      { BILI_PARENT_PID: "1", BILI_DSH_RUNTIME_VERSION: VERSION },
      { BILI_PARENT_PID: "0", BILI_DSH_RUNTIME_VERSION: VERSION },
      { BILI_PARENT_PID: "1.5", BILI_DSH_RUNTIME_VERSION: VERSION },
      { BILI_PARENT_PID: String(SELF_PID), BILI_DSH_RUNTIME_VERSION: VERSION },
    ]) assert.equal(runtimeVm(source, f, { env }).get(), null, "invalid seed cannot create a host report");
    const reports = runtimeVm(source, f);
    for (const pid of [null, "990002", 1, 0, -1, 1.5, SELF_PID]) reports.remember(pid, VERSION);
    assert.equal(reports.get(), null, "invalid PID reports cannot create an owner");
    reports.remember(OWNER_PID, "invalid");
    assert.equal(reports.get(), null);
    reports.remember(OWNER_PID, VERSION);
    assert.equal(reports.get(), VERSION, "a later valid report recovers an initially unknown version");
    reports.remember(OWNER_PID, null);
    assert.equal(reports.get(), VERSION, "a missing heartbeat version preserves the first valid report");
    reports.live.set(OWNER_PID + 1, "eperm");
    reports.remember(OWNER_PID + 1, VERSION);
    assert.equal(reports.get(), VERSION, "EPERM means the host is alive");
    reports.remember(OWNER_PID + 1, OTHER_VERSION);
    assert.equal(reports.get(), null, "two valid versions from one live PID mark a conflict");
    reports.remember(OWNER_PID + 1, VERSION);
    assert.equal(reports.get(), null, "a conflicting PID cannot be silently repaired by later reports");
    reports.live.delete(OWNER_PID + 1);
    assert.equal(reports.get(), VERSION, "dead conflicting host reports are pruned");
    reports.live.set(OWNER_PID + 2, "alive");
    reports.remember(OWNER_PID + 2, OTHER_VERSION);
    assert.equal(reports.get(), null, "different live hosts reporting different versions remain unknown");
    f.writeManifest(f.plugin, VERSION);
    assert.equal(reports.get(), null, "conflicting live reports take precedence over a local package fallback");
    const conflictResponse = response(); reports.send(conflictResponse, "https://dsh.local");
    assert.deepEqual(conflictResponse.body, { dshRuntimeVersion: null }, "conflicts are actually sent as unknown, not a guessed version");
    fs.rmSync(path.join(f.plugin, "node_modules"), { recursive: true, force: true });
    reports.live.delete(OWNER_PID);
    assert.equal(reports.get(), OTHER_VERSION, "only the surviving live host determines compatibility");
    reports.live.delete(OWNER_PID + 2);
    assert.equal(reports.get(), null, "no dead host report remains cached");
    reports.live.set(OWNER_PID + 2, "alive");
    assert.equal(reports.get(), null, "PID reuse does not revive a pruned report");
    reports.remember(OWNER_PID + 2, VERSION);
    assert.equal(reports.get(), VERSION, "a fresh valid report recovers after all owners died");
    assertAcceptedWatcher(source, runtimeVm(source, f));
    for (const origin of [undefined, "", "https://dsh.local", "null"]) {
      const res = response();
      reports.send(res, origin);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { dshRuntimeVersion: VERSION }, "actual finder/report result is sent unchanged");
      assert.equal(res.headers["content-type"], "application/json");
      assert.equal(res.headers["access-control-allow-origin"], origin || undefined);
      assert.equal(res.headers.vary, origin ? "Origin" : undefined);
    }
    const route = routeSpan(source, "compatibility route", 'if(req.method==="GET"&&typeof req.url==="string"&&req.url.split("?")[0]==="/__bili/plugin/compatibility")').block;
    const dispatch = runInNewContext("(function(req,res){" + route + "return false})", {
      __biliSendDshCompatibility: reports.send,
    });
    const res = response();
    dispatch({ method: "GET", url: "/__bili/plugin/compatibility?refresh=1", headers: { origin: "https://dsh.local" } }, res);
    assert.deepEqual(res.body, { dshRuntimeVersion: VERSION });
    assert.equal(dispatch({ method: "POST", url: "/__bili/plugin/compatibility", headers: {} }, response()), false);
    assert.equal(dispatch({ method: "GET", url: "/__bili/plugin/compatibility-extra", headers: {} }, response()), false);
    return { file, checks: "manifest/ASAR, recovery, seed, live/dead/conflicting hosts, accepted route, CORS, migration/idempotence" };
  } finally { f.cleanup(); }
}

const launcherMarkers = ["// <bili-dsh-version-launcher begin>", "// <bili-dsh-version-launcher end>"];

function launcherVm(source, f, options = {}) {
  const fakeProcess = { pid: OWNER_PID, argv: [process.execPath, options.entry ?? f.entry],
    env: { BILI_DSH_RUNTIME_VERSION: "inherited-stale-version", KEEP: "untouched" },
    versions: { electron: "99.0.0", node: process.versions.node } };
  const resolverCalls = [];
  const builtins = { "node:fs": options.fs ?? f.asarFs, "node:path": path,
    "node:module": { createRequire(entry) {
      assert.equal(entry, fakeProcess.argv[1], "resolve from the host entry, not plugin/vendor/import.meta URL");
      return { resolve(specifier) {
        resolverCalls.push(specifier);
        assert.equal(specifier, "@deepseek-ai/dsh/package.json");
        if (options.resolve === false) throw new Error("mock missing package export");
        return options.resolve ? options.resolve(entry, specifier) : f.manifest;
      } };
    } } };
  const api = runInNewContext(markedBlock(source, launcherMarkers) +
    "\n;({read:__biliReadHostDshVersion,env:__biliDshVersionEnv,find:__biliFindDshRuntimeVersion});", {
      process: fakeProcess,
      require: name => { assert(name in builtins, "launcher helper unexpected import: " + name); return builtins[name]; },
    }, { timeout: 1000 });
  return { ...api, fakeProcess, resolverCalls };
}

function legacyLauncher(source) {
  let legacy = source;
  for (const [from, to] of DSH_VERSION_HEARTBEAT_EDITS) {
    assert.equal(count(legacy, to), 1, "exact current heartbeat anchor must be unique");
    legacy = legacy.replace(to, from);
  }
  return legacy;
}

function assertLauncherPatching(source) {
  const block = markedBlock(source, launcherMarkers);
  assert.equal(patchDshVersionLauncher(source).text, source, "final launcher must be byte-idempotent");
  assert.equal(patchDshVersionLauncher(source).changed, false);
  const legacy = legacyLauncher(source);
  const migrated = patchDshVersionLauncher(legacy);
  assert.equal(migrated.changed, true, "exact fixed-version worker must migrate");
  assert.equal(migrated.text, source, "old worker migration reproduces final bytes");
  let clean = legacy.replace("\n" + block, "");
  for (const [from, to] of LEGACY_DSH_VERSION_LAUNCHER_EDITS) {
    assert.equal(count(clean, to), 1, "fixed old launcher anchor must be unique");
    clean = clean.replace(to, from);
  }
  const patched = patchDshVersionLauncher(clean);
  assert.equal(patched.changed, true, "clean launcher must patch all send paths");
  assert.equal(patched.text, source, "clean first patch must reproduce final launcher bytes");
  assert.equal(patchDshVersionLauncher(patched.text).text, patched.text);
  for (const [from, to] of LEGACY_DSH_VERSION_LAUNCHER_EDITS) {
    for (const broken of [clean.replace(from, to), clean.replace(from, ""), clean + "\n" + from]) {
      assert.throws(() => patchDshVersionLauncher(broken), /DSH|launcher|patch/i,
        "partial or duplicate clean launcher input must fail closed");
    }
  }
  for (const broken of [
    source.replace(launcherMarkers[1], "// incomplete launcher"),
    source + "\n" + block,
    source.replace(fn(source, "__biliReadHostDshVersion"), "function __biliReadHostDshVersion(){return process.versions.electron}"),
    source.replace('body:JSON.stringify({pid,dshRuntimeVersion:__biliReadHostDshVersion()})', 'body:JSON.stringify({pid})'),
    source.replace('body: JSON.stringify({ pid, hb: true, dshRuntimeVersion }),', 'body: JSON.stringify({ pid, hb: true }),'),
    ...DSH_VERSION_HEARTBEAT_EDITS.map(([from, to]) => source.replace(to, from)),
    ...DSH_VERSION_HEARTBEAT_EDITS.map(([, to]) => source + "\n" + to),
    ...DSH_VERSION_HEARTBEAT_EDITS.map(([from]) => source + "\n" + from),
    ...DSH_VERSION_HEARTBEAT_EDITS.map(([from]) => legacy + "\n" + from),
    ...DSH_VERSION_HEARTBEAT_EDITS.map(([from, to]) => legacy.replace(from, to)),
    legacy.replace('beatWorker.on("message",message=>{if(message==="ack")', 'beatWorker.on("message",message=>{if(message==="changed-ack")'),
  ]) assert.throws(() => patchDshVersionLauncher(broken), /DSH|launcher|patch/i,
    "partial or unknown launcher/send helpers must be rejected");
}

function manualClock() {
  const pending = [];
  const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  return {
    setTimeout(callback, ms) { const timer = { callback, ms, unref() {} }; pending.push(timer); return timer; },
    async tick() { assert(pending.length > 0, "actual heartbeat must schedule another retry"); pending.shift().callback(); await flush(); },
    async drain() { while (pending.length) { pending.shift().callback(); await flush(); } },
    size() { return pending.length; },
  };
}

function workerSource(source) {
  const signature = "var OWNER_HEARTBEAT_WORKER_SOURCE=`";
  assert.equal(count(source, signature), 1, "worker source owner must be unique");
  const start = source.indexOf(signature), end = source.indexOf("`;", start) + 2;
  assert(end > start, "heartbeat worker string must be complete");
  return runInNewContext(source.slice(start, end) + ";OWNER_HEARTBEAT_WORKER_SOURCE", {}, { timeout: 1000 });
}

async function assertLauncherSendPaths(source, api, version) {
  const origin = "http://127.0.0.1:12345";
  const pid = OWNER_PID;
  const requests = [];
  const statuses = [500, 500, 200];
  const register = runInNewContext(fn(source, "registerWatcherDefault") + ";registerWatcherDefault", {
    process: api.fakeProcess, __biliReadHostDshVersion: api.read,
    AbortSignal: { timeout: () => ({}) }, console: { error() {} }, formatWatcherError: String,
    fetch: async (target, options) => {
      requests.push({ target, body: JSON.parse(options.body) });
      const status = statuses.shift() ?? 200;
      return { status, ok: status >= 200 && status < 300 };
    },
  });
  const ensure = fn(source, "ensureProxyRunning");
  const registerOwner = uniqueBlockSpan(ensure, "registerOwner", "const registerOwner=async inst=>").block;
  let backoffs = 0;
  const retry = runInNewContext(registerOwner + ";registerOwner", {
    registerWatcher: register, watchPid: pid, WATCHER_REG_ATTEMPTS: 3,
    WATCHER_REG_RETRY_BACKOFF_MS: 1, sleepImpl: async () => { backoffs++; },
  });
  assert.equal(await retry({ origin }), "ok", "actual owner registration retries until acknowledged");
  assert.equal(backoffs, 2);
  assert.equal(requests.length, 3);
  for (const request of requests) {
    assert.equal(request.target, origin + "/__bili/watcher");
    assert.deepEqual(request.body, { pid, dshRuntimeVersion: version }, "each actual registration retry reports host version");
  }
  const originalEnv = plain(api.fakeProcess.env);
  const spawnSignature = "child=spawnImpl(runtime,";
  assert.equal(count(ensure, spawnSignature), 1);
  const spawnStart = ensure.indexOf(spawnSignature);
  const spawnEnd = ensure.indexOf("}finally", spawnStart);
  assert(spawnEnd > spawnStart);
  // Execute the complete actual spawn call, not a reconstructed options object.
  const spawnStatement = ensure.slice(spawnStart, spawnEnd);
  let spawned;
  runInNewContext("let child;" + spawnStatement + ";child", {
    process: api.fakeProcess, opts: { parentPid: pid, lane: "native", modelWindows: { mock: 10000 } },
    runtime: "/mock/node", script: "/isolated/vendor/billion-context/dist/index.js", port: 12345,
    launchToken: "isolated-token", codeFingerprint: "fixture-fingerprint", SPAWN_FINGERPRINT_ENV: "MOCK_FINGERPRINT", logFd: 7,
    __biliDshVersionEnv: api.env, proxyStartArgs: opts => ["start", "--port", String(opts.port)],
    stripInheritedLauncherChannels: env => ({ ...env }), stripInheritedProxy: env => ({ ...env }),
    captureInheritedProxyEnv: () => ({ HTTP_PROXY: "http://mock.invalid" }),
    spawnImpl(runtime, argv, options) { spawned = { runtime, argv: plain(argv), options: plain(options) }; return {}; },
  }, { timeout: 1000 });
  assert.equal(spawned.runtime, "/mock/node");
  assert.equal(spawned.options.env.BILI_PARENT_PID, String(pid));
  assert.equal(spawned.options.env.BILI_DSH_RUNTIME_VERSION, version ?? undefined);
  assert.equal(spawned.options.env.KEEP, "untouched");
  assert.equal(spawned.options.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(spawned.options.env.BILI_LAUNCHER_LANE, "native");
  assert.equal(spawned.options.env.MOCK_FINGERPRINT, "fixture-fingerprint");
  assert.deepEqual(api.fakeProcess.env, originalEnv, "spawn must not mutate host process.env");
  const clock = manualClock();
  const loopBodies = [];
  let acks = 0;
  const loop = runInNewContext(fn(source, "runOwnerHeartbeatLoop") + ";runOwnerHeartbeatLoop", {
    setTimeout: clock.setTimeout, __biliReadHostDshVersion: api.read,
    noteWatcherHeartbeatAck: target => { assert.equal(target, origin); acks++; },
  });
  const stopLoop = loop(async body => { loopBodies.push(JSON.parse(body)); if (loopBodies.length === 1) throw new Error("transient mock error"); return true; }, pid, 1, origin);
  try {
    await clock.tick(); await clock.tick();
    assert.equal(loopBodies.length, 2);
    assert.equal(acks, 1, "heartbeat only acknowledges successful retry");
    for (const body of loopBodies) assert.deepEqual(body, { pid, hb: true, dshRuntimeVersion: version });
  } finally { stopLoop(); await clock.drain(); }
  const body = workerSource(source);
  const workers = new Map(), pending = new Map();
  const workerClock = manualClock();
  const listeners = new Map();
  let workerData, stopped = false, terminated = false;
  const fakeWorker = {
    on(event, callback) { listeners.set(event, callback); }, unref() {},
    postMessage(message) { assert.equal(message, "stop"); stopped = true; },
    terminate() { terminated = true; },
  };
  const launchWorker = runInNewContext(fn(source, "runOwnerHeartbeatWorker") + ";runOwnerHeartbeatWorker", {
    ownerHeartbeatWorkers: workers, watcherPendingRecovery: pending, OWNER_HEARTBEAT_POST_TIMEOUT_MS: 100,
    OWNER_HEARTBEAT_WORKER_SOURCE: body, __biliReadHostDshVersion: api.read,
    setTimeout: workerClock.setTimeout, noteWatcherHeartbeatAck() {},
    runOwnerHeartbeatLoop() { throw new Error("unexpected fallback"); }, defaultOwnerPost() {},
  });
  const release = launchWorker(origin, pid, 1, (actualBody, data) => { assert.equal(actualBody, body); workerData = plain(data); return fakeWorker; });
  try {
    assert.deepEqual(workerData, { origin, pid, intervalMs: 1, timeoutMs: 100, dshRuntimeVersion: version });
    assert(listeners.has("error") && listeners.has("message"), "actual worker launcher preserves lifecycle listeners");
  } finally { release(); await workerClock.drain(); }
  assert(stopped && terminated && workers.size === 0, "actual worker release cleans up its tracked worker");
  const beatClock = manualClock();
  const beats = [], messages = [];
  let workerStop;
  runInNewContext(body, {
    require(name) { assert.equal(name, "node:worker_threads"); return {
      workerData, parentPort: { on(event, callback) { assert.equal(event, "message"); workerStop = () => callback("stop"); },
        postMessage(message) { messages.push(message); } },
    }; },
    setTimeout: beatClock.setTimeout, AbortSignal: { timeout: () => ({}) },
    fetch: async (target, options) => {
      assert.equal(target, origin + "/__bili/watcher"); beats.push(JSON.parse(options.body));
      if (beats.length === 2) throw new Error("mock transient disconnect");
      return { status: beats.length === 1 ? 409 : beats.length === 3 ? 500 : 200, ok: beats.length >= 4 };
    },
  }, { timeout: 1000 });
  try {
    for (let i = 0; i < 5; i++) await beatClock.tick();
    assert.equal(beats.length, 5, "worker retries after refused, failed and disconnected responses");
    for (const beat of beats) assert.deepEqual(beat, { pid, hb: true, dshRuntimeVersion: version });
    assert.deepEqual(messages.filter(message => message === "ack"), ["ack"], "only first successful actual worker heartbeat is acknowledged");
    assert.equal(messages.filter(message => message === "dsh-version").length, 5,
      "each existing heartbeat asks the ASAR-capable host, including failed attempts");
  } finally { workerStop(); await beatClock.drain(); }
  return requests[0].body;
}

// Pair the actual host listener and worker source. Message delivery is deferred
// like worker_threads, so a heartbeat stays independent of a busy host and a
// fresh host report takes effect by the following beat; no synthetic sender.
async function assertDynamicWorkerRecovery(source, runtimeSource, f, legacy = false) {
  const api = launcherVm(source, f);
  const body = workerSource(source), workerClock = manualClock(), hostClock = manualClock();
  const workers = new Map(), pending = new Map([["http://127.0.0.1:12345", {}]]);
  const listeners = new Map(), beats = [], updates = [], acks = [], workerMessages = [];
  const origin = "http://127.0.0.1:12345", pid = OWNER_PID;
  const receiver = runtimeVm(runtimeSource, f);
  const watchers = new Set(), lastSeen = new Map();
  const acceptedRoute = routeSpan(runtimeSource, "dynamic watcher route", 'if(req.method==="POST"&&req.url==="/__bili/watcher")').block;
  const accept = runInNewContext("(function(req,res,initialWatcherPid,__biliFixtureBody){" +
    acceptedRoute.replace("await readBody(req)", "__biliFixtureBody") + "})", {
    process: receiver.fakeProcess, proxyWatchers: watchers, watcherLastSeen: lastSeen,
    __biliRememberDshRuntimeVersion: receiver.remember, BodyTooLargeError: class extends Error {},
  });
  const compatibility = () => { const res = response(); receiver.send(res, "https://dsh.local"); return res.body.dshRuntimeVersion; };
  let receive, spawned = 0, terminated = 0, workerData, stopMessages = 0, held = false;
  let fallbackStops = 0, fallbackStarts = 0;
  const hostQueue = [];
  const fakeWorker = {
    on(event, callback) { listeners.set(event, callback); }, unref() {},
    postMessage(message) {
      if (message === "stop") stopMessages++; else updates.push(plain(message));
      queueMicrotask(() => receive(message));
    },
    terminate() { terminated++; },
  };
  const launch = runInNewContext(fn(source, "runOwnerHeartbeatWorker") + ";runOwnerHeartbeatWorker", {
    ownerHeartbeatWorkers: workers, watcherPendingRecovery: pending, OWNER_HEARTBEAT_POST_TIMEOUT_MS: 100,
    OWNER_HEARTBEAT_WORKER_SOURCE: body, __biliReadHostDshVersion: api.read,
    setTimeout: hostClock.setTimeout, noteWatcherHeartbeatAck: target => acks.push(target),
    runOwnerHeartbeatLoop() { fallbackStarts++; return () => { fallbackStops++; }; }, defaultOwnerPost: target => target,
  });
  const spawn = (actualBody, data) => {
    spawned++; assert.equal(actualBody, body); workerData = plain(data);
    runInNewContext(body, {
      require(name) {
        assert.equal(name, "node:worker_threads", "ordinary worker cannot import an ASAR filesystem/resolver");
        return { workerData, parentPort: {
          on(event, callback) { assert.equal(event, "message"); receive = callback; },
          postMessage(message) {
            workerMessages.push(message);
            if (held) hostQueue.push(message); else queueMicrotask(() => listeners.get("message")?.(message));
          },
        } };
      },
      setTimeout: workerClock.setTimeout, AbortSignal: { timeout: () => ({}) },
      fetch: async (target, options) => {
        assert.equal(target, origin + "/__bili/watcher");
        const report = JSON.parse(options.body); beats.push(report);
        const res = response();
        accept({ method: "POST", url: "/__bili/watcher" }, res, pid, Buffer.from(options.body));
        assert.equal(res.status, 200, "actual watcher accepts normal heartbeat and optional unknown report");
        return { ok: true, status: res.status };
      },
    }, { timeout: 1000 });
    return fakeWorker;
  };
  f.virtual.delete(f.manifest);
  const release = launch(origin, pid, 1, spawn);
  let releaseShared;
  try {
    assert.equal(workerData.dshRuntimeVersion, null, "normal worker starts when host manifest is unavailable");
    assert.equal(compatibility(), null);
    await workerClock.tick();
    f.virtual.set(f.manifest, JSON.stringify({ name: "@deepseek-ai/dsh", version: "0.3.0-rc.1" }));
    assert.equal(api.read(), "0.3.0-rc.1", "same host can now read its actual ASAR manifest");
    await workerClock.tick(); await workerClock.tick();
    if (legacy) {
      assert.deepEqual(beats.map(beat => beat.dshRuntimeVersion), [null, null, null],
        "fixed old same worker never recovers its workerData null");
      assert.equal(compatibility(), null, "client refresh cannot repair the old worker's unknown report");
      assert.equal(compatibility(), null);
      assert.equal(updates.length, 0);
      return;
    }
    assert.deepEqual(beats.map(beat => beat.dshRuntimeVersion), [null, null, "0.3.0-rc.1"],
      "same existing heartbeat requests host re-probe and receives known version on the next beat");
    assert.equal(compatibility(), "0.3.0-rc.1", "actual watcher route and compatibility endpoint recover without client refresh");
    assert.equal(updates.at(-1).dshRuntimeVersion, "0.3.0-rc.1");
    assert.equal(spawned, 1, "recovery must not replace the running worker");
    assert.deepEqual(acks, [origin], "first success remains the only acknowledgement, unrelated to version recovery");
    releaseShared = launch(origin, pid, 1, () => { throw new Error("shared worker must not respawn"); });
    assert.equal(workers.get(origin).refs, 2);
    releaseShared(); releaseShared(); releaseShared = undefined;
    assert.equal(workers.get(origin).refs, 1);
    for (const doc of [null, "{broken-json", JSON.stringify({ name: "not-dsh", version: "0.3.0-rc.1" }),
      JSON.stringify({ name: "@deepseek-ai/dsh", version: "bogus" })]) {
      if (doc === null) f.virtual.delete(f.manifest); else f.virtual.set(f.manifest, doc);
      await workerClock.tick(); await workerClock.tick();
      assert.equal(updates.at(-1).dshRuntimeVersion, null);
      assert.equal(beats.at(-1).dshRuntimeVersion, "0.3.0-rc.1", "unknown/bad host read cannot erase confirmed worker version");
      assert.equal(compatibility(), "0.3.0-rc.1");
    }
    for (const value of [null, undefined, "bogus", "1.2.3-01", 123, {}, "0.3.0-rc.1\n"]) {
      receive({ dshRuntimeVersion: value });
      await workerClock.tick();
      assert.equal(beats.at(-1).dshRuntimeVersion, "0.3.0-rc.1", "malformed worker update cannot replace a confirmed version");
    }
    held = true;
    f.virtual.set(f.manifest, JSON.stringify({ name: "@deepseek-ai/dsh", version: OTHER_VERSION }));
    const beforeBusy = beats.length;
    await workerClock.tick(); await workerClock.tick();
    assert.equal(beats.length, beforeBusy + 2, "busy host does not stall independent heartbeats");
    assert.equal(beats.at(-1).dshRuntimeVersion, "0.3.0-rc.1");
    held = false;
    for (const message of hostQueue.splice(0)) listeners.get("message")(message);
    await workerClock.tick();
    assert.equal(beats.at(-1).dshRuntimeVersion, OTHER_VERSION, "later valid host report still reaches same worker");
    assert.equal(compatibility(), null, "two different confirmed versions from one live host retain conflict semantics");
    receive({ dshRuntimeVersion: "0.3.0-rc.1" }); await workerClock.tick();
    assert.equal(compatibility(), null, "later report cannot heal a confirmed live conflict");
    receiver.live.delete(pid);
    assert.equal(compatibility(), null, "dead host report is removed, not guessed from plugin tree");
    assert.equal(workerMessages.filter(message => message === "dsh-version").length, beats.length);
    assert.equal(hostClock.size(), 0, "version recovery creates no host timer");
    listeners.get("error")(); listeners.get("error")();
    assert.equal(fallbackStarts, 1, "worker errors preserve single heartbeat-loop fallback");
  } finally {
    releaseShared?.(); release(); release();
    const updateCount = updates.length;
    listeners.get("message")("dsh-version");
    assert.equal(updates.length, updateCount, "late version requests after release cannot restart host probing");
    receive({ dshRuntimeVersion: VERSION });
    const beatCount = beats.length;
    await workerClock.drain(); await hostClock.drain();
    assert.equal(beats.length, beatCount, "stopped worker emits no late heartbeat");
    assert.equal(spawned, 1); assert.equal(stopMessages, 1); assert.equal(terminated, 1);
    assert.equal(workers.size, 0); assert.equal(pending.size, 0);
    assert.equal(fallbackStops, fallbackStarts, "release also stops any existing fallback loop");
    assert.equal(workerClock.size() + hostClock.size(), 0);
  }
}

async function assertWorkerRecoveryRegression(source, runtimeSource, f) {
  const legacy = legacyLauncher(source);
  const signature = "var OWNER_HEARTBEAT_WORKER_SOURCE=`", start = legacy.indexOf(signature);
  const rawWorker = legacy.slice(start, legacy.indexOf("`;", start) + 2);
  assert.equal(createHash("sha256").update(rawWorker + "\n" + fn(legacy, "runOwnerHeartbeatWorker")).digest("hex"),
    "fee02c1bd2adc7a9853e39cb246f9d25ea42756cb4461ffd7591f7c2c419ce0d",
    "negative regression locks exact 1eabd0f worker source and host lifecycle, not a simplified old substitute");
  await assertDynamicWorkerRecovery(legacy, runtimeSource, f, true);
  await assertDynamicWorkerRecovery(source, runtimeSource, f);
}

/** Verify a supplied real host manifest across the shipped sender/receiver bridge. */
export async function assertDshHostVersionBridge(distDir, manifestPath) {
  const doc = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(doc.name, "@deepseek-ai/dsh");
  assert.equal(typeof doc.version, "string");
  const { launcher, runtime } = owners(path.resolve(distDir));
  const f = fixture();
  try {
    f.virtual.set(f.manifest, JSON.stringify(doc));
    const api = launcherVm(launcher.source, f);
    assert.equal(api.read(), doc.version, "actual host manifest must resolve through the ASAR-capable launcher");
    const senderBody = await assertLauncherSendPaths(launcher.source, api, doc.version);
    assertAcceptedWatcher(runtime.source, runtimeVm(runtime.source, f), senderBody);
    const receiver = runtimeVm(runtime.source, f, { env: {
      BILI_PARENT_PID: String(OWNER_PID), BILI_DSH_RUNTIME_VERSION: api.env({}).BILI_DSH_RUNTIME_VERSION,
    } });
    const res = response(); receiver.send(res, "https://dsh.local");
    assert.deepEqual(res.body, { dshRuntimeVersion: doc.version });
    return doc.version;
  } finally { f.cleanup(); }
}

/** Optional asynchronous launcher checks; runs only extracted shipped functions. */
export async function assertDshVersionLauncher(distDir = defaultDist) {
  const { launcher: { source, file }, runtime } = owners(path.resolve(distDir));
  assertLauncherPatching(source);
  const nativeFile = path.join(path.resolve(distDir), "agent", "dsh-native.js");
  const nativeSource = fs.readFileSync(nativeFile, "utf8");
  const bootstrap = fn(nativeSource, "bootstrap");
  assert(bootstrap.includes('ensureProxyRunning({host:LAUNCHER_DEFAULT_HOST,port:0,passthrough:false,debug:false,lane:"dsh"},{scriptPath:nativeProxyScriptPath()})'),
    "native bootstrap keeps its unchanged ensureProxyRunning boundary");
  assert(!bootstrap.includes("dshRuntimeVersion") && !bootstrap.includes("BILI_DSH_RUNTIME_VERSION"),
    "native bootstrap does not guess or mutate the host runtime version");
  const f = fixture();
  try {
    const api = launcherVm(source, f);
    assert.equal(api.read(), VERSION, "host resolver reads actual DSH package in the separate ASAR-capable host");
    assert.equal(api.resolverCalls.length, 1);
    const input = { BILI_DSH_RUNTIME_VERSION: "stale", KEEP: "preserved" };
    const next = api.env(input);
    assert.notEqual(next, input, "child environment is a clone");
    assert.deepEqual(plain(next), { BILI_DSH_RUNTIME_VERSION: VERSION, KEEP: "preserved" });
    assert.deepEqual(input, { BILI_DSH_RUNTIME_VERSION: "stale", KEEP: "preserved" });
    const ordinary = launcherVm(source, f, { fs });
    assert.equal(ordinary.read(), null, "ordinary Node cannot assume ASAR reads work");
    assert.equal(ordinary.env(input).BILI_DSH_RUNTIME_VERSION, undefined, "unknown host removes inherited version");
    assert.equal(launcherVm(source, f, { resolve: false }).read(), VERSION, "limited entry ancestors rescue unavailable package resolution");
    const normalEntry = path.join(f.host, "normal", "dist", "main.js");
    f.writeManifest(path.dirname(path.dirname(normalEntry)), VERSION);
    const normal = launcherVm(source, f, { fs, entry: normalEntry, resolve: (entry, specifier) => createRequire(entry).resolve(specifier) });
    assert.equal(normal.read(), VERSION, "ordinary directory host also works with real Node createRequire resolution");
    for (const entry of ["relative-host.js", "", null]) {
      const invalid = launcherVm(source, f, { entry: entry === null ? undefined : entry });
      if (entry === null) invalid.fakeProcess.argv[1] = null;
      assert.equal(invalid.read(), null, "missing/non-absolute host entry does not guess a version");
    }
    const senderBody = await assertLauncherSendPaths(source, api, VERSION);
    const { source: runtimeSource } = runtime;
    assertAcceptedWatcher(runtimeSource, runtimeVm(runtimeSource, f), senderBody);
    const receiver = runtimeVm(runtimeSource, f, { env: { BILI_PARENT_PID: String(OWNER_PID),
      BILI_DSH_RUNTIME_VERSION: api.env({}).BILI_DSH_RUNTIME_VERSION } });
    const res = response(); receiver.send(res, "https://dsh.local");
    assert.deepEqual(res.body, { dshRuntimeVersion: VERSION }, "actual host sender result becomes proxy compatibility result");
    for (const doc of [
      { name: "not-dsh", version: VERSION }, { name: "@deepseek-ai/dsh", version: "Electron/99.0.0" },
      { name: "@deepseek-ai/dsh", version: "1.2.3-01" },
    ]) {
      f.virtual.set(f.manifest, JSON.stringify(doc));
      assert.equal(api.read(), null, "host manifest validates actual identity and exact semver");
    }
    f.virtual.set(f.manifest, "{invalid-json");
    assert.equal(api.read(), null);
    await assertLauncherSendPaths(source, api, null);
    f.virtual.set(f.manifest, JSON.stringify({ name: "@deepseek-ai/dsh", version: OTHER_VERSION }));
    assert.equal(api.read(), OTHER_VERSION, "host lookup recovers after missing/broken package");
    await assertWorkerRecoveryRegression(source, runtimeSource, f);
    return { file, runtimeFile: runtime.file, checks: "host resolver/ASAR, environment, registration retries, spawn, heartbeat loop/worker, exact old same-worker negative and dynamic recovery/lifecycle" };
  } finally { f.cleanup(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === url.fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  assert(args.length <= 1, "usage: check-dsh-runtime.mjs [distDir]");
  const distDir = args[0] ?? defaultDist;
  const runtime = assertDshRuntimeVersion(distDir);
  assert.equal(typeof runtime?.then, "undefined", "installer runtime gate must remain synchronous");
  const launcher = await assertDshVersionLauncher(distDir);
  console.log("DSH runtime version checks passed: " + runtime.file);
  console.log("DSH launcher version checks passed: " + launcher.file);
}
