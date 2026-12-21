#!/usr/bin/env node
// Real candidate proxy process + localhost model gateway. Run independently:
//   node scripts/check-e2e-mock.mjs [--bili <package directory|dist/index.js>]
// It never installs/restarts a user plugin and makes no external model calls.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { request, createServer } from "node:http";
import { runInNewContext } from "node:vm";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, renameSync, rmSync, existsSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import { startGateway } from "./fixtures/e2e-mock/gateway.mjs";
import { LocalWebSocket } from "./fixtures/e2e-mock/websocket.mjs";
import { seedLegacyState, database, readKv, assertLegacyUnchanged } from "./fixtures/e2e-mock/storage.mjs";
import { imageUrl } from "./fixtures/e2e-mock/images.mjs";
import { readBiliBuild } from "./read-bili-build.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const arguments_ = process.argv.slice(2);
let bili = join(repo, "vendor/billion-context");
let nativeOnly = false;
let storageOnly = false;
let forkOnly = false;
let imagesOnly = false;
for (let i = 0; i < arguments_.length; i++) {
  if (arguments_[i] === "--bili" && arguments_[i + 1]) bili = resolve(arguments_[++i]);
  else if (arguments_[i] === "--native-only") nativeOnly = true;
  else if (arguments_[i] === "--storage-only") storageOnly = true;
  else if (arguments_[i] === "--fork-only") forkOnly = true;
  else if (arguments_[i] === "--images-only") imagesOnly = true;
  else if (arguments_[i] === "--help") { console.log("Usage: node scripts/check-e2e-mock.mjs [--bili <package directory|dist/index.js>] [--native-only|--storage-only|--fork-only|--images-only]"); process.exit(0); }
  else throw new Error("unknown argument: " + arguments_[i]);
}
assert([nativeOnly, storageOnly, forkOnly, imagesOnly].filter(Boolean).length <= 1, "choose at most one E2E subset");
const entry = statSync(bili).isDirectory() ? join(bili, "dist/index.js") : bili;
const pkg = dirname(dirname(entry));
const candidate = readBiliBuild(entry, "utf8");
const nudgeCompressionWrapper = readFileSync(join(repo, "patches/nudge-compress-wrapper.block.js"), "utf8").trimEnd();
assert(candidate.includes(nudgeCompressionWrapper), "candidate must contain the tested one-compression-per-nudge wrapper");
const candidateHash = createHash("sha256").update(candidate).digest("hex");
const nativeEntry = join(pkg, "dist/agent/dsh-native.js");
const nativeCandidate = existsSync(nativeEntry) ? readFileSync(nativeEntry, "utf8") : "";
const nativeHash = nativeCandidate ? createHash("sha256").update(nativeCandidate).digest("hex") : undefined;
// Upstream now carries two unified KV carriers (the legacy session-order row was
  // retired upstream, see its absence from the bundle); requiring the retired one
  // turned the whole storage suite into a silent SKIP.
  const hasKvMigration = candidate.includes("hydratePluginConversationsUnified") && candidate.includes("hydrateAffinityUnified");
const hasBlockLifecycle = candidate.includes("acp_retire") && candidate.includes("acp_restore") && candidate.includes("acp_rewrite");
const root = mkdtempSync(join(tmpdir(), "bili-e2e-mock-"));
const home = join(root, "home"), state = join(root, "state"), cache = join(root, "cache"), configHome = join(root, "config"), data = join(root, "data"), temporary = join(root, "tmp"), sessions = join(data, "billion-context/sessions");
for (const dir of [home, state, cache, configHome, data, temporary, sessions, join(home, ".local/state/billion-context"), join(cache, "billion-context"), join(state, "billion-context")]) mkdirSync(dir, { recursive: true });
const configFile = join(configHome, "billion-context.json"), egressLog = join(root, "blocked-egress.log"), sqliteFault = join(root, "sqlite-read-fault.json");
const privateLog = join(state, "billion-context/bili.log");
const proxyLog = () => existsSync(privateLog) ? readFileSync(privateLog, "utf8") : "";
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:BILI_|BILLION_CONTEXT_|ACP_|DSH_|CODEX_|OPENAI_|ANTHROPIC_|NODE_OPTIONS$|NODE_TEST_CONTEXT$|PORT$|HOME$|USERPROFILE$|XDG_|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$)/i.test(key)));
Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData/Roaming"), LOCALAPPDATA: join(home, "AppData/Local"), XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: state, XDG_CACHE_HOME: cache, XDG_DATA_HOME: data, TEMP: temporary, TMP: temporary, TMPDIR: temporary,
  CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude"), DSH_HOME: join(home, ".dsh"), BILI_CONFIG_FILE: configFile, BILI_SESSIONS_DIR: sessions, BILI_E2E_EGRESS_LOG: egressLog, BILI_E2E_SQLITE_FAULT_FILE: sqliteFault,
  BILI_STORAGE_UNIFIED: "full", BILI_STORAGE_JSON_WRITER: "off", BILI_SQLITE_AUTO_DOWNLOAD: "0", ACP_AUTO_UPDATE: "0", BILI_ADVISORY_CHECK: "0", BILI_RELEASE_NOTES_CHECK: "0", BILI_MITM: "0", BILI_SESSION_GC: "0", BILI_PLUGIN_SNAPSHOT: "1", BILI_SUBAGENT_SPLIT: "0", BILI_PERSONA_SPLIT: "0", BILI_AFFINITY_SIMHASH: "0", BILI_UPSTREAM_TIMEOUT_MS: "5000", BILI_UPSTREAM_FIRST_BYTE_MS: "5000", BILI_REPLAY_RETRY_MAX: "3", NO_PROXY: "*" });
// A fresh real cache avoids the candidate's hardcoded models.dev bootstrap.
writeFileSync(join(cache, "billion-context/models-dev.json"), JSON.stringify({ models: { "openai/mock-model": 1000000 }, costs: { "openai/mock-model": { input: 1, output: 1 } } }));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const json = (port, path, body, headers = {}, method = body === undefined ? "GET" : "POST") => new Promise((resolve, reject) => {
  const bytes = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  const req = request({ hostname: "127.0.0.1", port, path, method, agent: false, timeout: 12000, headers: { connection: "close", ...(bytes ? { "content-type": "application/json", "content-length": bytes.length } : {}), ...headers } }, res => {
    const chunks = []; res.on("data", chunk => chunks.push(chunk)); res.once("error", reject); res.once("aborted", () => reject(new Error("response aborted: " + path)));
    res.once("end", () => { const text = Buffer.concat(chunks).toString("utf8"); let body; try { body = JSON.parse(text); } catch { body = text; } resolve({ status: res.statusCode, headers: res.headers, body, text }); });
  });
  req.once("timeout", () => req.destroy(new Error("request timed out: " + path))); req.once("error", reject); req.end(bytes);
});
async function eventually(fn, label, timeout = 10000) {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { const result = await fn(); if (result) return result; } catch (error) { last = error; } await pause(40); }
  throw new Error(`timed out: ${label}${last ? " (" + last.message + ")" : ""}`);
}
async function reservePort() { const server = createServer(); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve)); const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port; }
const processes = new Set(), auxiliary = new Set(), clients = new Set(), checks = [], skipped = [];
const skip = (name, reason) => { skipped.push({ name, reason }); console.log(`  SKIP ${name}: ${reason}`); };
const legacy = seedLegacyState(state);
let gateway, active, baseConfiguration;
const mainContext = { root, env, configFile, sessions, state, privateLog, legacy };
async function startProxy(context = mainContext) {
  const port = await reservePort();
  const child = spawn(process.execPath, ["--import", pathToFileURL(join(repo, "scripts/fixtures/e2e-mock/loopback-guard.mjs")).href, entry, "start", "--host", "127.0.0.1", "--port", String(port), "--config", context.configFile, "--no-auto-update"], { cwd: context.root, env: context.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const run = { child, port, context, stdout: "", stderr: "", exit: null, spawnedAt: Date.now() }; processes.add(run);
  child.stdout.on("data", chunk => { run.stdout = (run.stdout + chunk).slice(-80000); }); child.stderr.on("data", chunk => { run.stderr = (run.stderr + chunk).slice(-80000); });
  run.exited = new Promise(resolve => {
    child.once("error", error => { run.error = error; run.exit = { code: null, signal: null, error: error.message }; resolve(run.exit); });
    child.once("exit", (code, signal) => { run.exit = { code, signal }; resolve(run.exit); });
  });
  try { run.health = await eventually(async () => { if (run.error) throw run.error; if (run.exit) throw new Error(`candidate exited (${JSON.stringify(run.exit)}): ${run.stderr.slice(-12000)}`); const result = await json(port, "/__bili/health"); return result.status === 200 && result.body.ok === true && result.body.pid === child.pid && result.body.instanceId ? result.body : false; }, "candidate proxy ready"); }
  catch (error) { await stopProxy(run); throw new Error(error.message + "\n" + run.stderr.slice(-12000)); }
  active = run; return run;
}
async function stopProxy(run, requireClean = false) {
  if (!run) return;
  if (run.exit) { if (active === run) active = undefined; if (requireClean) assert.equal(run.exit.code, 0, "candidate exited before its graceful shutdown"); return; }
  try { const result = await json(run.port, "/__bili/shutdown", {}); assert.equal(result.status, 202); } catch { /* finally still owns this exact child */ }
  let timer; const timed = new Promise(resolve => { timer = setTimeout(() => resolve(false), 8000); });
  const clean = await Promise.race([run.exited.then(() => true), timed]); clearTimeout(timer);
  if (!clean && !run.exit) { run.child.kill("SIGTERM"); await Promise.race([run.exited, pause(3000)]); }
  if (!run.exit) { run.child.kill("SIGKILL"); await run.exited; }
  assert(run.exit, "candidate process must exit");
  if (active === run) active = undefined;
  if (requireClean) { assert(clean, "candidate did not complete graceful shutdown in eight seconds"); assert.equal(run.exit.code, 0, "candidate exited unsuccessfully"); }
}
async function stopAuxiliary(run) {
  if (run.exit) return;
  run.child.kill("SIGTERM"); await Promise.race([run.exited, pause(3000)]);
  if (!run.exit) { run.child.kill("SIGKILL"); await run.exited; }
}
async function nativeFixture(options, fixture = "native-ws", prefix = "NATIVE_WS_E2E ") {
  const input = join(root, fixture + "-input.json"); writeFileSync(input, JSON.stringify(options));
  const child = spawn(process.execPath, ["--import", pathToFileURL(join(repo, "scripts/fixtures/e2e-mock/loopback-guard.mjs")).href, join(repo, "scripts/fixtures/e2e-mock/" + fixture + ".mjs"), nativeEntry, input], { cwd: root, env: { ...env, NODE_TEST_CONTEXT: "isolated-local-e2e" }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const run = { child, stdout: "", stderr: "", exit: null }; auxiliary.add(run);
  child.stdout.on("data", chunk => { run.stdout = (run.stdout + chunk).slice(-40000); }); child.stderr.on("data", chunk => { run.stderr = (run.stderr + chunk).slice(-40000); });
  run.exited = new Promise(resolve => {
    child.once("error", error => { run.exit = { code: null, signal: null, error: error.message }; run.stderr += error.message; resolve(run.exit); });
    child.once("exit", (code, signal) => { run.exit = { code, signal }; resolve(run.exit); });
  });
  let timer;
  try {
    await Promise.race([run.exited, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("isolated native WS fixture timed out")), 30000); })]);
    assert.equal(run.exit.code, 0, run.stderr + "\n" + run.stdout);
    const line = run.stdout.split(/\r?\n/).find(line => line.startsWith(prefix)); assert(line, "native fixture did not return its evidence: " + run.stdout);
    return JSON.parse(line.slice(prefix.length));
  } finally { clearTimeout(timer); await stopAuxiliary(run); }
}
const check = async (name, fn) => { await fn(); checks.push(name); console.log("  OK " + name); };
const pluginHeaders = cid => ({ "x-bili-plugin": "mock-e2e", "x-bili-plugin-conversation": cid, "x-bili-plugin-agent": "main", "x-bili-plugin-model": "mock-model", "x-bili-plugin-context-window": "1000000" });
const chat = (cid, messages, encoding = "off", rid = randomUUID(), options = {}) => json(active.port, `/bili/${gateway.origin}${options.path ?? "/v1/chat/completions"}`, { model: options.model ?? "mock-model", max_tokens: options.maxTokens ?? 4096, stream: options.stream ?? false, messages }, { ...pluginHeaders(cid), ...(options.proxyMode ? { "x-bili-plugin-compression": "proxy" } : {}), "x-accel-compress": encoding, "x-accel-rid": rid, ...options.headers });
const tool = (cid, name, args, extra = {}) => json(active.port, "/__bili/plugin/tool", { conversationId: cid, tool: name, args, nativeCaller: true, ...extra });
const snapshot = async cid => { const result = await json(active.port, "/__bili/plugin/snapshot?conversationId=" + encodeURIComponent(cid)); assert.equal(result.status, 200, result.text); assert.equal(result.body.ok, true); return result.body; };
const detail = async id => { const result = await json(active.port, "/__bili/sessions/" + encodeURIComponent(id) + "/detail"); assert.equal(result.status, 200, result.text); return result.body; };
const modelError = result => typeof result.body.error === "object" ? result.body.error : { ...result.body, message: result.body.message ?? result.body.error };
const wsBody = (messages, model = "mock-model") => ({ type: "response.create", model, stream: true, max_output_tokens: 4096, instructions: "You are the isolated local E2E mock assistant.", input: messages.map(m => ({ type: "message", role: m.role, content: [{ type: m.role === "assistant" ? "output_text" : "input_text", text: m.content }] })) });
const lifecycleTools = ["acp_retire", "acp_restore", "acp_rewrite"];
async function manifestToolNames() {
  const result = await json(active.port, "/__bili/plugin/manifest"); assert.equal(result.status, 200, result.text);
  assert(Array.isArray(result.body.tools?.openai), "the real manifest must provide its OpenAI tool list: " + result.text);
  return result.body.tools.openai.map(t => t.function?.name);
}
async function applyConfiguration(configuration, context = active.context) {
  const pending = context.configFile + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(pending, JSON.stringify(configuration, null, 2));
    for (let attempt = 0; ; attempt++) {
      try { renameSync(pending, context.configFile); break; }
      catch (error) { if (attempt >= 49 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error; await pause(40); }
    }
  }
  finally { rmSync(pending, { force: true }); }
  const reloaded = await json(active.port, "/__bili/config/reload", {}); assert.equal(reloaded.status, 200, reloaded.text); assert.equal(reloaded.body.ok, true);
}
function isolatedContext(name, mode, jsonWriter) {
  const nested = join(root, name), nestedHome = join(nested, "home"), nestedState = join(nested, "state"), nestedCache = join(nested, "cache"), nestedConfig = join(nested, "config"), nestedData = join(nested, "data"), nestedTemporary = join(nested, "tmp"), nestedSessions = join(nestedData, "billion-context/sessions");
  for (const path of [nestedHome, nestedState, nestedCache, nestedConfig, nestedData, nestedTemporary, nestedSessions, join(nestedState, "billion-context"), join(nestedCache, "billion-context")]) mkdirSync(path, { recursive: true });
  const nestedEnv = { ...env, HOME: nestedHome, USERPROFILE: nestedHome, APPDATA: join(nestedHome, "AppData/Roaming"), LOCALAPPDATA: join(nestedHome, "AppData/Local"), XDG_CONFIG_HOME: nestedConfig, XDG_STATE_HOME: nestedState, XDG_CACHE_HOME: nestedCache, XDG_DATA_HOME: nestedData,
    TEMP: nestedTemporary, TMP: nestedTemporary, TMPDIR: nestedTemporary, CODEX_HOME: join(nestedHome, ".codex"), CLAUDE_CONFIG_DIR: join(nestedHome, ".claude"), DSH_HOME: join(nestedHome, ".dsh"), BILI_CONFIG_FILE: join(nestedConfig, "billion-context.json"), BILI_SESSIONS_DIR: nestedSessions };
  delete nestedEnv.BILI_STORAGE_UNIFIED; delete nestedEnv.BILI_STORAGE_JSON_WRITER;
  const configuration = { ...baseConfiguration, storage: { unified: mode, jsonWriter, sqliteAutoDownload: false } };
  writeFileSync(nestedEnv.BILI_CONFIG_FILE, JSON.stringify(configuration, null, 2));
  copyFileSync(join(cache, "billion-context/models-dev.json"), join(nestedCache, "billion-context/models-dev.json"));
  return { root: nested, env: nestedEnv, configFile: nestedEnv.BILI_CONFIG_FILE, sessions: nestedSessions, state: nestedState, privateLog: join(nestedState, "billion-context/bili.log"), legacy: seedLegacyState(nestedState), configuration };
}
function sessionJsonFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? sessionJsonFiles(join(directory, entry.name)) : entry.name.endsWith(".json") && !entry.name.endsWith(".content-store.json") ? [join(directory, entry.name)] : []);
}
function savedSession(directory, sessionId) {
  const records = sessionJsonFiles(directory).map(file => {
    const envelope = JSON.parse(readFileSync(file, "utf8"));
    return { file, envelope, record: envelope.payload ?? envelope };
  }).filter(({ record }) => record.id === sessionId);
  assert.equal(records.length, 1, "exactly one real saved session envelope must match " + sessionId);
  const saved = records[0];
  assert.equal(saved.envelope.id, sessionId); assert.equal(saved.record.id, sessionId);
  assert(Array.isArray(saved.record.messages), "saved JSON must carry its actual bounded history");
  return saved;
}
async function legacyColdSnapshot(cid) {
  const result = await json(active.port, "/__bili/plugin/snapshot?conversationId=" + encodeURIComponent(cid));
  // Legacy deliberately has no transcript sidecar and does not retain a raw
  // public snapshot for a session which has never entered the fork contract.
  assert.equal(result.status, 409, result.text); assert.equal(result.body.ok, false);
  assert.equal(result.body.status, "unavailable"); assert.equal(result.body.code, "SNAPSHOT_UNAVAILABLE");
  assert.match(result.body.error, /raw snapshot unavailable; send a fresh plugin model request/);
  assert.match(result.body.error, /replicasUnavailable sidecar-missing/);
  console.log("  legacy cold snapshot contract: HTTP409 " + JSON.stringify(result.body));
  return result;
}
function corruptUnifiedKvRows(directory) {
  const keys = [["prefix-affinity", "v1"], ["plugin-conversations", "table"]];
  database(directory, db => {
    for (const [namespace, key] of keys) {
      const changed = db.prepare("UPDATE kv_store SET value_json = ? WHERE namespace = ? AND key = ?").run("{malformed", namespace, key);
      assert.equal(changed.changes, 1, "the fault must corrupt one existing real KV carrier: " + namespace + "/" + key);
      assert.equal(db.prepare("SELECT value_json FROM kv_store WHERE namespace = ? AND key = ?").get(namespace, key).value_json, "{malformed");
    }
  }, false);
}
// Upstream re-composes the affinity compound (disk file + KV entries) and writes
// it back, so byte equality is too strong once a restart hydrates it; the legacy
// chain itself has to survive. The other legacy files stay byte-identical.
function assertLegacyPreserved(assert, files) {
  for (const file of files.filter(entry => entry.name !== "prefix-affinity.json")) {
    assert.equal(readFileSync(file.file, "utf8"), file.bytes, "a hydrated unified instance must not rewrite " + file.name);
  }
  const affinity = JSON.parse(readFileSync(files.find(entry => entry.name === "prefix-affinity.json").file, "utf8"));
  assert(affinity.entries.some(entry => entry.sessionId === "e2e-legacy-affinity" && entry.tailHash === "legacy-tail"),
    "a rewritten affinity compound must keep the legacy chain");
}

// The two carriers disagree by design on a row that will not parse (#7156):
// the conversation carrier treats it as absent and rewrites it from the legacy
// JSON file (#5753), while the affinity carrier's parse error aborts its
// hydration (one warning) and leaves the row untouched. The check pins both.
async function assertMalformedKvHandling(directory) {
  const table = await eventually(() => readKv(directory)["plugin-conversations/table"], "the conversation carrier rewrites its malformed row from legacy JSON");
  assert.equal(table["e2e-legacy-alias"].sessionId, "e2e-parent", "the rewritten carrier must keep the pre-migration alias");
  database(directory, db => {
    assert.equal(db.prepare("SELECT value_json FROM kv_store WHERE namespace = ? AND key = ?").get("prefix-affinity", "v1").value_json, "{malformed",
      "the affinity carrier must leave the row it could not parse untouched");
  }, false);
}
async function assertStorageMode(mode) {
  const response = await json(active.port, "/__bili/status"); assert.equal(response.status, 200, response.text);
  assert.equal(response.body.storage.requested, mode); assert.equal(response.body.storage.effective, mode); assert.equal(response.body.storage.degraded, false);
}
async function imageRetirementChecks() {
  const persistedImageRefs = cid => eventually(() => database(sessions, db => db.prepare(`
    SELECT r.ref, c.bytes FROM refs AS r JOIN messages AS m ON m.session_id = r.session_id AND m.msg_id = r.raw_id
      JOIN content AS c ON c.hash = m.content_hash WHERE r.session_id = ? AND m.retired_at IS NULL ORDER BY r.ord
  `).all(cid).filter(row => /^m\d+$/.test(row.ref)).map(row => ({ ref: row.ref, ...JSON.parse(Buffer.from(row.bytes).toString()) })), true), "initial multimodal refs persisted: " + cid);
  const imageToken = (seed) => "sha256:" + createHash("sha256").update(seed).digest("hex");
  const imageHandle = (id) => "Image " + id + "; request preview 1x1px. It may be resized or re-encoded; source dimensions, format, and byte size may differ.";
  const offloadText = (id) => "[image omitted to fit request image limits; " + id + ". No local normalized image path is available; ask the user to attach it again if needed.]";
  const markerMessage = (marker) => gateway.http.at(-1).body.messages.find(message => JSON.stringify(message).includes(marker));
  const liveImageMessages = (id, marker) => [
    { role: "system", content: "You are the isolated local image-restore mock assistant." },
    { role: "user", content: [{ type: "text", text: marker + ": the earlier screenshot." }, { type: "text", text: imageHandle(id) }, { type: "image_url", image_url: { url: imageUrl([12, 34, 56]) } }] },
    { role: "assistant", content: "The earlier screenshot is in history." },
  ];
  await check("DSH image retirement stays retired even with an old enabled preference", async () => {
    await applyConfiguration({ ...baseConfiguration, imageRestoreHostOffload: true });
    const cid = "e2e-image-retirement", id = imageToken(cid), messages = liveImageMessages(id, "E2E_IMAGE_RETIREMENT_MARKER");
    const first = await chat(cid, messages); assert.equal(first.status, 200, first.text);
    const before = markerMessage("E2E_IMAGE_RETIREMENT_MARKER");
    assert(Array.isArray(before.content) && before.content.some(part => part.type === "image_url"));
    const offloaded = [messages[0], { role: "user", content: [{ type: "text", text: "E2E_IMAGE_RETIREMENT_MARKER: the earlier screenshot." }, { type: "text", text: offloadText(id) }] }, messages[2], { role: "user", content: "Continue with the retired screenshot." }];
    const second = await chat(cid, offloaded); assert.equal(second.status, 200, second.text);
    const after = JSON.stringify(markerMessage("E2E_IMAGE_RETIREMENT_MARKER"));
    assert(after.includes(offloadText(id)), "the native placeholder must stay on the wire");
    assert(!after.includes("image_url"), "an old enabled preference cannot restore pixels");
    assert.doesNotMatch(proxyLog(), new RegExp("\\[" + cid + "\\] \\[image-restore\\]"));
  });
  await check("a joined multi-image offload sends only the current native placeholders", async () => {
    await applyConfiguration({ ...baseConfiguration, imageRestoreHostOffload: true });
    const cid = "e2e-image-retirement-string", id = imageToken(cid), other = imageToken(cid + "-other");
    const messages = liveImageMessages(id, "E2E_IMAGE_RETIREMENT_STRING_MARKER");
    messages[1].content.push({ type: "text", text: imageHandle(other) }, { type: "image_url", image_url: { url: imageUrl([45, 67, 89]) } });
    const first = await chat(cid, messages); assert.equal(first.status, 200, first.text);
    const joined = ["E2E_IMAGE_RETIREMENT_STRING_MARKER: the earlier screenshot.", offloadText(id), offloadText(other)].join("\n");
    const offloaded = [messages[0], { role: "user", content: joined }, messages[2], { role: "user", content: "Continue without retired pixels." }];
    const second = await chat(cid, offloaded); assert.equal(second.status, 200, second.text);
    const after = JSON.stringify(markerMessage("E2E_IMAGE_RETIREMENT_STRING_MARKER"));
    assert(after.includes(offloadText(id)) && after.includes(offloadText(other)));
    assert(!after.includes("image_url"), "both retired occurrences must remain text");
    assert.doesNotMatch(proxyLog(), new RegExp("\\[" + cid + "\\] \\[image-restore\\]"));
  });
  await check("an obsolete disabled preference also leaves host placeholders on the wire", async () => {
    await applyConfiguration({ ...baseConfiguration, imageRestoreHostOffload: false });
    const cid = "e2e-image-restore-off", id = imageToken(cid), messages = liveImageMessages(id, "E2E_IMAGE_RESTORE_OFF_MARKER");
    const first = await chat(cid, messages); assert.equal(first.status, 200, first.text);
    const offloaded = [messages[0], { role: "user", content: [{ type: "text", text: "E2E_IMAGE_RESTORE_OFF_MARKER: the earlier screenshot." }, { type: "text", text: offloadText(id) }] }, messages[2], { role: "user", content: "E2E_IMAGE_RESTORE_OFF_CONTINUE: continue without pixels." }];
    const second = await chat(cid, offloaded); assert.equal(second.status, 200, second.text);
    const wire = JSON.stringify(markerMessage("E2E_IMAGE_RESTORE_OFF_MARKER").content);
    assert(wire.includes("image omitted to fit request image limits"), "the placeholder must stay on the wire when the switch is off: " + wire);
    assert(!wire.includes("image_url"), "no image part may be re-added when the switch is off");
    await applyConfiguration(baseConfiguration);
  });
  await check("existing blocks survive image retirement, cold continuation and a later compression", async () => {
    await applyConfiguration({ ...baseConfiguration,
      rollout: { ...baseConfiguration.rollout, features: { ...baseConfiguration.rollout.features, pluginFullResendWatermark: true } } });
    const cid = "e2e-image-retirement-fold", one = imageToken(cid), two = imageToken(cid + "-two");
    const firstMarker = "IMAGE_RETIREMENT_COVERED", secondMarker = "IMAGE_RETIREMENT_UNCOVERED";
    const summary = "IMAGE_RETIREMENT_EXISTING_SUMMARY", nextSummary = "IMAGE_RETIREMENT_LATER_SUMMARY";
    const history = liveImageMessages(one, firstMarker);
    history[1].content.push({ type: "text", text: imageHandle(two) }, { type: "image_url", image_url: { url: imageUrl([45, 67, 89]) } });
    for (let i = 0; i < 12; i++) history.push({ role: i % 2 ? "assistant" : "user", content: "IMAGE_RETIREMENT_TEXT_" + i + ": " + "unchanged history ".repeat(20) });
    const secondIndex = history.length;
    history.push({ role: "user", content: [{ type: "text", text: secondMarker + ": a later occurrence of the same attachment." },
      { type: "text", text: imageHandle(one) }, { type: "image_url", image_url: { url: imageUrl([12, 34, 56]) } }] },
      { role: "assistant", content: null, tool_calls: [{ id: "image_retirement_tool", type: "function", function: { name: "inspect", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "image_retirement_tool", content: "IMAGE_RETIREMENT_TOOL_RESULT" },
      { role: "user", content: "Freeze the history before image retirement." });
    assert.equal((await chat(cid, history)).status, 200);
    const snap = { sessionId: cid };
    const refs = await persistedImageRefs(cid);
    assert(refs.length > 20);
    const firstFold = await tool(cid, "compress", { content: JSON.stringify([{ startId: refs[0].ref, endId: refs[4].ref, summary }]) });
    assert.equal(firstFold.body.outcome, "applied", firstFold.text);
    assert.equal((await chat(cid, history)).status, 200);
    const beforeWire = gateway.http.at(-1).body.messages;
    assert.equal(beforeWire.filter(message => JSON.stringify(message).includes(summary)).length, 1);
    const saved = () => database(sessions, db => ({
      blocks: db.prepare("SELECT block_id, active, payload_json FROM blocks WHERE session_id = ? ORDER BY ord").all(snap.sessionId)
        .map(row => ({ id: row.block_id, active: row.active, ...JSON.parse(row.payload_json) })),
      refs: new Map(db.prepare("SELECT raw_id, ref FROM refs WHERE session_id = ?").all(snap.sessionId).map(row => [row.raw_id, row.ref])),
      metadata: JSON.parse(db.prepare("SELECT metadata_json FROM sessions WHERE session_id = ?").get(snap.sessionId).metadata_json),
    }), true);
    const before = saved(), logStart = proxyLog().length;
    const retired = structuredClone(history);
    retired[1].content = [firstMarker + ": the earlier screenshot.", offloadText(one), offloadText(two)].join("\n");
    retired[secondIndex].content = [secondMarker + ": a later occurrence of the same attachment.", offloadText(one)].join("\n");
    const first = [...retired, { role: "assistant", content: "The images are retired." }, { role: "user", content: "First continuation." }];
    assert.equal((await chat(cid, first)).status, 200);
    const oneWire = structuredClone(gateway.http.at(-1).body.messages);
    assert.equal(oneWire.filter(message => JSON.stringify(message).includes(summary)).length, 1);
    assert(!JSON.stringify(oneWire).includes("image_url"));
    assert(JSON.stringify(oneWire).includes(offloadText(one)), "the uncovered occurrence must remain a placeholder");
    const summaryAt = beforeWire.findIndex(message => JSON.stringify(message).includes(summary));
    assert.deepEqual(oneWire.slice(0, summaryAt + 1), beforeWire.slice(0, summaryAt + 1), "retirement inside the block must preserve its summary prefix");
    const second = [...first, { role: "assistant", content: "Continue after retirement." }, { role: "user", content: "Second continuation." }];
    assert.equal((await chat(cid, second)).status, 200);
    const twoWire = structuredClone(gateway.http.at(-1).body.messages);
    assert.equal(JSON.stringify(twoWire.slice(0, oneWire.length)), JSON.stringify(oneWire), "the next append must keep the whole retired prefix");
    await stopProxy(active, true); await startProxy();
    const third = [...second, { role: "assistant", content: "Cold continuation." }, { role: "user", content: "After restart." }];
    assert.equal((await chat(cid, third)).status, 200);
    const threeWire = structuredClone(gateway.http.at(-1).body.messages), after = saved();
    assert.equal(JSON.stringify(threeWire.slice(0, twoWire.length)), JSON.stringify(twoWire), "a cold restart must preserve the same prefix");
    assert.deepEqual(after.blocks.map(block => [block.id, block.active, block.summary, block.effectiveMessageIds]),
      before.blocks.map(block => [block.id, block.active, block.summary, block.effectiveMessageIds]));
    for (const [id, ref] of before.refs) assert.equal(after.refs.get(id), ref, "old core refs must stay valid: " + id);
    assert.equal(after.metadata.compactionBoundary, undefined);
    const log = proxyLog().slice(logStart);
    assert.match(log, /\[image-retirement\] accepted 3 host-offloaded occurrence/);
    assert.doesNotMatch(log, /unannounced client history rewrite detected|native compaction boundary|block-unanchored|legacy fallback|\[image-restore\] put/);
    // The later occurrence's original three refs must be compressible after
    // retirement; it must not become a DEAD range or retire the older block.
    const secondStart = refs.findIndex(message => message.text?.includes(secondMarker));
    assert(secondStart >= 0, "the persisted later message must have a ref");
    const start = secondStart;
    const later = await tool(cid, "compress", { content: JSON.stringify([{ startId: refs[start].ref, endId: refs[start + 2].ref, summary: nextSummary }]) });
    assert.equal(later.body.outcome, "applied", later.text); assert.doesNotMatch(later.text, /DEAD|client rewrote or dropped/);
    assert.equal((await chat(cid, third)).status, 200);
    const final = JSON.stringify(gateway.http.at(-1).body.messages);
    assert(final.includes(summary) && final.includes(nextSummary)); assert(!final.includes("image_url"));
    assert(final.includes("IMAGE_RETIREMENT_TOOL_RESULT"));
    console.log("  image retirement evidence: 3 occurrences, existing summary prefix stable, append/restart prefixes identical, old refs retained, later compression applied");
    await applyConfiguration(baseConfiguration);
  });
  await check("a covered image-only occurrence can retire while its duplicate reuses host IDs", async () => {
    await applyConfiguration(baseConfiguration);
    const cid = "e2e-image-retirement-duplicate-partial", id = imageToken(cid), url = imageUrl([12, 34, 56]);
    const summary = "DUPLICATE_PARTIAL_SUMMARY: the first screenshot has been summarized in this block.";
    const history = [{ role: "system", content: "You are the isolated partial image retirement assistant." },
      { role: "user", content: [{ type: "text", text: imageHandle(id) }, { type: "image_url", image_url: { url } },
        { type: "text", text: imageHandle(id) }, { type: "image_url", image_url: { url } }] },
      { role: "assistant", content: "Both occurrences were seen." },
      { role: "user", content: "DUPLICATE_PARTIAL_MARKER: keep the second occurrence live." }];
    assert.equal((await chat(cid, history)).status, 200);
    const refs = await persistedImageRefs(cid); assert(refs.length >= 6);
    const folded = await tool(cid, "compress", { content: JSON.stringify([{ startId: refs[0].ref, endId: refs[1].ref, summary }]) });
    assert.equal(folded.body.outcome, "applied", folded.text);
    assert.equal((await chat(cid, history)).status, 200);
    const before = structuredClone(gateway.http.at(-1).body.messages);
    assert(JSON.stringify(before).includes(summary));
    assert.equal(before.flatMap(message => Array.isArray(message.content) ? message.content : []).filter(part => part.type === "image_url").length, 1);
    const logStart = proxyLog().length, partial = structuredClone(history);
    partial[1].content = [{ type: "text", text: offloadText(id) }, ...partial[1].content.slice(2)];
    assert.equal((await chat(cid, partial)).status, 200);
    const after = gateway.http.at(-1).body.messages;
    assert.deepEqual(after, before, "retirement inside the covered first occurrence must not change the live duplicate or the prefix");
    const retained = await persistedImageRefs(cid);
    for (const ref of refs) assert(retained.some(message => message.id === ref.id && message.ref === ref.ref), "original occurrence ref must survive: " + ref.ref);
    const ownLog = proxyLog().slice(logStart).split("\n").filter(line => line.includes("[" + cid + "]")).join("\n");
    assert.match(ownLog, /\[image-retirement\] accepted 1 host-offloaded occurrence/);
    assert.doesNotMatch(ownLog, /legacy fallback|unannounced client history rewrite|native compaction boundary/);
  });
  for (const withBridge of [false, true]) await check("PI tool image carriers " + (withBridge ? "with the fixed assistant bridge " : "") +
    "preserve blocks through partial/full retirement, a new carrier and cold compression", async () => {
    await applyConfiguration(baseConfiguration);
    const cid = "e2e-image-retirement-tool-carrier" + (withBridge ? "-bridge" : ""), first = imageToken(cid), second = imageToken(cid + "-second");
    const firstUrl = imageUrl([12, 34, 56]), secondUrl = imageUrl([45, 67, 89]);
    const normalizedAccess = id => " Normalized copy (read-only; may be resized or re-encoded): " +
      JSON.stringify("/tmp/bili]images/" + id.slice(7) + ".png") +
      " (640x480px, image/png). Source dimensions, format, and byte size may differ. Copy to a writable path ending in .png before editing.";
    const toolHandle = id => withBridge ? "Image " + id + "; request preview 640x480px." + normalizedAccess(id) : imageHandle(id);
    const omitted = id => withBridge ? "[image omitted to fit request image limits; " + id + "." + normalizedAccess(id) + "]" : offloadText(id);
    const summary = "TOOL_CARRIER_EXISTING_SUMMARY", laterSummary = "TOOL_CARRIER_LATER_SUMMARY";
    const history = [{ role: "system", content: "You are the isolated PI tool carrier retirement assistant." },
      { role: "user", content: "TOOL_CARRIER_REQUEST: inspect two tool screenshots. " + "Keep these tool identities. ".repeat(20) },
      { role: "assistant", content: null, tool_calls: [{ id: "carrier_call_1", type: "function", function: { name: "inspect", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "carrier_call_1", content: "TOOL_CARRIER_RESULT\n" + toolHandle(first) + "\n" + toolHandle(second) },
      { role: "user", content: [{ type: "text", text: "Attached image(s) from tool result:" },
        { type: "image_url", image_url: { url: firstUrl } }, { type: "image_url", image_url: { url: secondUrl } }] },
      { role: "assistant", content: "The tool screenshots were inspected." }];
    if (withBridge) history.splice(4, 0, { role: "assistant", content: "I have processed the tool results." });
    const carrierAt = withBridge ? 5 : 4;
    for (let i = 0; i < 12; i++) history.push({ role: i % 2 ? "assistant" : "user", content: "TOOL_CARRIER_HISTORY_" + i + ": " + "unchanged body ".repeat(20) });
    assert.equal((await chat(cid, history)).status, 200);
    const refs = await persistedImageRefs(cid), lastImage = refs.findLastIndex(message => message.imagePart === true);
    assert(lastImage > 0);
    const fold = await tool(cid, "compress", { content: JSON.stringify([{ startId: refs[0].ref, endId: refs[lastImage].ref, summary }]) });
    assert.equal(fold.body.outcome, "applied", fold.text);
    assert.equal((await chat(cid, history)).status, 200);
    const beforeWire = structuredClone(gateway.http.at(-1).body.messages);
    const blocks = () => database(sessions, db => db.prepare("SELECT block_id, active, payload_json FROM blocks WHERE session_id=? ORDER BY ord").all(cid)
      .map(row => { const payload = JSON.parse(row.payload_json); delete payload.survivedCount; delete payload.generation;
        return { id: row.block_id, active: row.active, payload }; }), true);
    const beforeBlocks = blocks(), logStart = proxyLog().length;
    const partial = structuredClone(history);
    partial[3].content = "TOOL_CARRIER_RESULT\n" + omitted(first) + "\n" + toolHandle(second);
    partial[carrierAt].content.splice(1, 1);
    assert.equal((await chat(cid, partial)).status, 200);
    assert.deepEqual(gateway.http.at(-1).body.messages, beforeWire, "a covered partial tool retirement preserves the whole wire");
    const missingBodies = () => database(sessions, db => db.prepare("SELECT raw_id, ref FROM bili_ref_body_status WHERE session_id=? AND body_status='missing'").all(cid), true);
    assert.deepEqual(missingBodies(), [], "retirement must not manufacture aliases without a stored body");
    const retired = structuredClone(partial);
    retired[3].content = "TOOL_CARRIER_RESULT\n" + omitted(first) + "\n" + omitted(second);
    retired.splice(4, withBridge ? 2 : 1);
    // This next live carrier is assigned the earlier carrier/image's generated
    // IDs by the current host counter; it must receive its own new references.
    retired.push({ role: "assistant", content: null, tool_calls: [{ id: "carrier_call_2", type: "function", function: { name: "inspect", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "carrier_call_2", content: "TOOL_CARRIER_NEW_RESULT\n" + toolHandle(first) },
      ...(withBridge ? [{ role: "assistant", content: "I have processed the tool results." }] : []),
      { role: "user", content: [{ type: "text", text: "Attached image(s) from tool result:" }, { type: "image_url", image_url: { url: firstUrl } }] });
    assert.equal((await chat(cid, retired)).status, 200);
    const retiredWire = structuredClone(gateway.http.at(-1).body.messages), summaryAt = beforeWire.findIndex(message => JSON.stringify(message).includes(summary));
    assert(summaryAt >= 0);
    assert.deepEqual(retiredWire.slice(0, summaryAt + 1), beforeWire.slice(0, summaryAt + 1));
    assert.equal(retiredWire.flatMap(message => Array.isArray(message.content) ? message.content : []).filter(part => part.type === "image_url").length, 1);
    const continued = [...retired, { role: "assistant", content: "New tool screenshot received." }, { role: "user", content: "Continue with stable tool references." }];
    assert.equal((await chat(cid, continued)).status, 200);
    const appendedWire = structuredClone(gateway.http.at(-1).body.messages);
    assert.deepEqual(appendedWire.slice(0, retiredWire.length), retiredWire);
    await stopProxy(active, true); await startProxy();
    const cold = [...continued, { role: "assistant", content: "Cold tool continuation." }, { role: "user", content: "Compress the new tool image." }];
    assert.equal((await chat(cid, cold)).status, 200);
    assert.deepEqual(gateway.http.at(-1).body.messages.slice(0, appendedWire.length), appendedWire);
    assert.deepEqual(blocks(), beforeBlocks);
    assert.deepEqual(missingBodies(), [], "cold retirement must keep the reference body diagnostics clear");
    const retained = await persistedImageRefs(cid);
    for (const previous of refs) assert(retained.some(message => message.id === previous.id && message.ref === previous.ref), "original tool ref changed: " + previous.ref);
    const newStart = retained.findIndex(message => message.text?.includes("TOOL_CARRIER_NEW_RESULT"));
    const newImageAt = retained.findIndex((message, index) => index > newStart && message.imagePart === true);
    assert(newStart >= 0 && newImageAt > newStart);
    const later = await tool(cid, "compress", { content: JSON.stringify([{ startId: retained[newStart].ref, endId: retained[newImageAt].ref, summary: laterSummary }]) });
    assert.equal(later.body.outcome, "applied", later.text); assert.doesNotMatch(later.text, /DEAD|client rewrote or dropped/);
    assert.equal((await chat(cid, cold)).status, 200);
    const final = JSON.stringify(gateway.http.at(-1).body.messages);
    assert(final.includes(summary) && final.includes(laterSummary)); assert(!final.includes("image_url"));
    assert.deepEqual(blocks()[0], beforeBlocks[0]);
    assert.deepEqual(missingBodies(), [], "later compression must keep every reference body accounted for");
    const ownLog = proxyLog().slice(logStart).split("\n").filter(line => line.includes("[" + cid + "]")).join("\n");
    assert.match(ownLog, /\[image-retirement\] accepted/);
    assert.doesNotMatch(ownLog, /legacy fallback|unannounced client history rewrite|native compaction boundary|block-unanchored|ref-body gap|DIGEST DRIFT/);
  });
  for (const originalHandleEdited of [false, true]) await check((originalHandleEdited
    ? "deleting authored text from an original image handle" : "a non-native covered image edit") +
    " cannot borrow the old image summary", async () => {
    await applyConfiguration(baseConfiguration);
    const cid = "e2e-image-retirement-edited-" + (originalHandleEdited ? "original" : "placeholder"), id = imageToken(cid), summary = "ORIGINAL_COVERED_IMAGE_SUMMARY";
    const history = liveImageMessages(id, "COVERED_IMAGE_EDIT_REQUEST");
    if (originalHandleEdited) history[1].content[1].text += " AUTHORED_HANDLE_TEXT_MUST_NOT_DISAPPEAR";
    for (let i = 0; i < 6; i++) history.push({ role: i % 2 ? "assistant" : "user", content: "EDIT_HISTORY_" + i + ": " + "unchanged tail ".repeat(20) });
    assert.equal((await chat(cid, history)).status, 200);
    const refs = await persistedImageRefs(cid), imageAt = refs.findIndex(message => message.imagePart === true);
    assert(imageAt > 0);
    const folded = await tool(cid, "compress", { content: JSON.stringify([{ startId: refs[0].ref, endId: refs[imageAt].ref, summary }]) });
    assert.equal(folded.body.outcome, "applied", folded.text);
    assert.equal((await chat(cid, history)).status, 200);
    assert(JSON.stringify(gateway.http.at(-1).body.messages).includes(summary));
    const edited = structuredClone(history), edit = originalHandleEdited ? offloadText(id)
      : "[image omitted to fit request image limits; " + id + ". EDITED_COVERED_IMAGE_BODY]";
    edited[1].content = [edited[1].content[0], { type: "text", text: edit }];
    const logStart = proxyLog().length, result = await chat(cid, edited);
    if (result.status === 200) {
      const sent = JSON.stringify(gateway.http.at(-1).body.messages);
      assert(sent.includes(originalHandleEdited ? offloadText(id) : "EDITED_COVERED_IMAGE_BODY"), "the actual covered edit must remain visible");
      assert(!sent.includes(summary), "an unproved covered edit must not reuse the old image summary");
    } else assert.equal(result.status, 409, result.text);
    const ownLog = proxyLog().slice(logStart).split("\n").filter(line => line.includes("[" + cid + "]")).join("\n");
    assert.match(ownLog, /\[image-retirement\] continuity not proved/);
    assert.doesNotMatch(ownLog, /\[image-retirement\] accepted/);
  });
  for (const shape of ["single", "split", "split-item"]) await check("a Responses " + shape + " text sidecar cannot be hidden by the old image summary", async () => {
    await applyConfiguration(baseConfiguration);
    const cid = "e2e-image-retirement-responses-sidecar-" + shape, id = imageToken(cid), summary = "RESPONSES_ORIGINAL_IMAGE_SUMMARY";
    const send = input => json(active.port, `/bili/${gateway.origin}/v1/responses`,
      { model: "mock-model", max_output_tokens: 4096, stream: false, instructions: "Isolated Responses retirement review.", input }, pluginHeaders(cid));
    const input = [{ type: "message", role: "user", content: [
      { type: "input_text", text: "Inspect this screenshot." }, { type: "input_text", text: imageHandle(id) },
      { type: "input_image", image_url: imageUrl([12, 34, 56]) }] }];
    for (let i = 0; i < 7; i++) input.push({ type: "message", role: i % 2 ? "user" : "assistant", content: "RESPONSES_TAIL_" + i + ": " + "unchanged tail ".repeat(20) });
    assert.equal((await send(input)).status, 200);
    const refs = await persistedImageRefs(cid), imageAt = refs.findIndex(message => message.imagePart === true);
    assert(imageAt > 0);
    const folded = await tool(cid, "compress", { content: JSON.stringify([{ startId: refs[0].ref, endId: refs[imageAt].ref, summary }]) });
    assert.equal(folded.body.outcome, "applied", folded.text);
    assert.equal((await send(input)).status, 200);
    assert(JSON.stringify(gateway.http.at(-1).body.input).includes(summary));
    const current = structuredClone(input);
    current[0].content = shape === "single" ? [{ type: "input_text", text: "Inspect this screenshot." + offloadText(id),
      annotations: [{ text: "VISIBLE_RESPONSE_SIDECAR", start_index: 0, end_index: 7 }] }] : [{ type: "input_text", text: "Inspect this screenshot." },
      { type: "input_text", text: offloadText(id), ...(shape === "split" ? { annotations: [{ text: "VISIBLE_RESPONSE_SIDECAR", start_index: 0, end_index: 7 }] } : {}) }];
    if (shape === "split-item") current[0].status = "VISIBLE_RESPONSE_SIDECAR";
    const logStart = proxyLog().length, result = await send(current);
    if (result.status === 200) {
      const sent = JSON.stringify(gateway.http.at(-1).body.input);
      assert(sent.includes("VISIBLE_RESPONSE_SIDECAR"), "the actual Responses sidecar must remain on the wire");
      assert(!sent.includes(summary), "an unproved sidecar must not borrow the old summary");
      const annotated = current[0].content.find(part => part.annotations);
      if (annotated) {
        const parts = gateway.http.at(-1).body.input.flatMap(item => Array.isArray(item.content) ? item.content : []);
        assert.deepEqual(parts.find(part => part.annotations), annotated, "annotation offsets and the original text segment must stay intact");
      } else assert.equal(gateway.http.at(-1).body.input.find(item => item.status)?.status, current[0].status);
    } else assert.equal(result.status, 409, result.text);
    const ownLog = proxyLog().slice(logStart).split("\n").filter(line => line.includes("[" + cid + "]")).join("\n");
    assert.match(ownLog, /\[image-retirement\] continuity not proved/);
    assert.doesNotMatch(ownLog, /\[image-retirement\] accepted/);
  });
  const upload413Case = async (cid, refusal) => {
    const path = "/v1/chat/completions", history = [], marker = cid.toUpperCase().replaceAll("-", "_") + "_0";
    for (let i = 0; i < 10; i++) history.push({ role: i % 2 === 0 ? "user" : "assistant", content: marker + "_" + i + ": " + "foldable local history body. ".repeat(80) });
    history.push({ role: "user", content: marker + "_FINAL: answer after the transport refusal." });
    const plan = gateway.planPath(path, [{ kind: "status", status: 413, body: JSON.stringify(refusal) }]);
    const start = gateway.http.length;
    let result;
    try { result = await chat(cid, history, "off", randomUUID()); } finally { plan.cancel(); }
    assert.equal(result.status, 200, result.text);
    const sends = gateway.http.slice(start).filter(record => record.path === path);
    assert(sends.length >= 2, "the refusal must be followed by a re-send: " + JSON.stringify(gateway.http.slice(start).map(record => record.path)));
    assert(sends[0].decoded.includes(marker), "the rejected attempt must carry the whole history");
    assert(sends.at(-1).decoded.length < sends[0].decoded.length, "the re-sent body must be smaller than the rejected one");
    assert.match(proxyLog(), /\[upload-413\].*folded once/);
  };
  await check("an upload-limit 413 that is not a context overflow folds once and re-sends", () =>
    upload413Case("e2e-upload-413", { error: { message: "Request body exceeds the upload size limit", type: "upload_limit" } }));
  await check("a generic request_too_large 413 with no context window folds once", () =>
    upload413Case("e2e-upload-413-generic", { error: { message: "request_too_large: the request body is too large for this endpoint", type: "request_too_large" } }));
  await check("a Chinese request-body-too-large 413 folds once", () =>
    upload413Case("e2e-upload-413-zh", { error: { message: "请求体过大，超过了上传限制", type: "upload_limit" } }));
  await check("an upload-limit 413 whose forced fold fails restores the count and the pending view", async () => {
    const cid = "e2e-upload-413-fail", path = "/v1/chat/completions", marker = "E2E_UPLOAD_413_FAIL_0", history = [];
    for (let i = 0; i < 10; i++) history.push({ role: i % 2 === 0 ? "user" : "assistant", content: marker + "_" + i + ": " + "foldable local history body. ".repeat(80) });
    history.push({ role: "user", content: marker + "_FINAL: request after the refused fold." });
    const plan = gateway.planPath(path, [{ kind: "status", status: 413, body: JSON.stringify({ error: { message: "request_too_large: the request body is too large for this endpoint", type: "request_too_large" } }) }]);
    const start = gateway.http.length;
    let result;
    gateway.failSummarizer(true);
    try { result = await chat(cid, history, "off", randomUUID()); }
    finally { gateway.failSummarizer(false); plan.cancel(); }
    assert.equal(result.status, 413, result.text);
    const sends = gateway.http.slice(start).filter(record => record.path === path);
    assert.equal(sends[0].decoded.includes(marker), true, "the rejected attempt must carry the history");
    const summaryAttempts = sends.filter(record => JSON.stringify(record.body).includes("TASK: The conversation segment below")).length;
    assert(summaryAttempts >= 1, "the failed fold must actually have tried the summarizer");
    const after = await snapshot(cid), saved = await detail(after.sessionId);
    assert.equal(saved.requests, 1, "a failed forced fold must not leave request counts behind: " + saved.requests);
    assert.equal(saved.blockDetails.filter(block => block.active).length, 0, "a fold that produced nothing must not leave an active block");
    // The pending view has to be the original one, not the half-folded body: a
    // small follow-up must still carry the marker that the rollback restored.
    const followUp = await chat(cid, [{ role: "user", content: marker + "_FOLLOW_UP" }]);
    assert.equal(followUp.status, 200, followUp.text);
    assert.match(proxyLog(), /\[upload-413\].*(failed|produced no smaller body)/, "the refused fold must leave a diagnostic");
  });
}

async function ingressChecks() {
  await check("completed gzip decode and text ingest limits return Chinese 413 before any gateway send", async () => {
    const previousContext = active.context; await stopProxy(active, true);
    const context = isolatedContext("ingress-limits", "full", "off"), receiveCap = 16 * 1024, cap = 512;
    const body = { model: "mock-model", max_tokens: 4096, stream: false, messages: [{ role: "user", content: "E2E_INGRESS_LIMIT_MARKER: " + "x".repeat(1536) }] };
    const plain = Buffer.from(JSON.stringify(body)), compressed = gzipSync(plain);
    assert(plain.length > cap && plain.length < 4096); assert(compressed.length < cap); assert(plain.length < receiveCap);
    const configuration = { ...context.configuration, network: { ...context.configuration.network, receiveBodyBytes: receiveCap, decodedBodyBytes: cap, ingestBodyBytes: 0 } };
    writeFileSync(context.configFile, JSON.stringify(configuration, null, 2));
    const path = `/bili/${gateway.origin}/v1/chat/completions`, headers = pluginHeaders("e2e-ingress-limit"), start = gateway.http.length;
    const assertLimit = (response, stage, detail) => {
      assert.equal(response.status, 413, response.text); assert.equal(response.headers["retry-after"], undefined);
      assert.equal(response.body.error?.type, "request_too_large"); assert.equal(response.body.error.stage, stage);
      assert.match(response.body.error.message, /[\u4e00-\u9fff]/); assert.match(response.body.error.message, /过大|超出/);
      assert(response.body.error.message.length <= 64, "the visible 413 must remain a short Chinese sentence");
      assert.equal(response.body.error.detail, detail, "the original limit diagnostic must remain complete in detail");
      assert.equal(gateway.http.length, start, "an ingress refusal must never send a request to the localhost model");
    };
    let ingressRun;
    try {
      ingressRun = await startProxy(context);
      // Both wire bodies fit the RECEIVE cap. These refusals occur only after
      // readBody has completed; a receive overflow destroys its real socket
      // and therefore cannot promise that a JSON 413 reaches the caller.
      const decoded = await json(active.port, path, compressed, { ...headers, "content-encoding": "gzip" });
      assertLimit(decoded, "decode", `decompressed request exceeds ${cap} bytes`);
      await applyConfiguration({ ...configuration, network: { ...configuration.network, decodedBodyBytes: plain.length, ingestBodyBytes: cap } });
      const ingested = await json(active.port, path, plain, headers);
      const ingestDetail = `request body ${plain.length.toLocaleString("en-US")} B (after decode) exceeds the ingestion cost band ${cap.toLocaleString("en-US")} B (#5794: bodies this large are ≥ ~8M tokens — beyond every model window — and burn the event loop for seconds in the parse sweep). Reduce the session history — restart the session or rewind to an earlier point — and retry.`;
      assertLimit(ingested, "ingest", ingestDetail);
      await applyConfiguration({ ...configuration, network: { ...configuration.network, decodedBodyBytes: plain.length, ingestBodyBytes: 0 } });
      const allowed = await json(active.port, path, compressed, { ...headers, "content-encoding": "gzip" });
      assert.equal(allowed.status, 200, allowed.text); assert.equal(gateway.http.length, start + 1);
      assert(gateway.http.at(-1).decoded.includes("E2E_INGRESS_LIMIT_MARKER"), "the same gzip body must pass at the exact decode cap when ingest is explicitly disabled");
      console.log(`  ingress limit evidence: gzip wire=${compressed.length} B, complete JSON=${plain.length} B, receive cap=${receiveCap} B; decode/ingest HTTP413, blocked gateway sends=0; exact decode cap plus ingest=0 forwarded once`);
    } finally { await stopProxy(ingressRun, true); }
    await startProxy(previousContext);
  });
}
async function wsIngressChecks() {
  await check("a small Responses WS continuation rejects expanded history with Chinese 413 and preserves its checkpoint", async () => {
    const previousContext = active.context; await stopProxy(active, true);
    const context = isolatedContext("ws-ingress-limits", "full", "off"), cap = 1536;
    const configuration = { ...context.configuration,
      diagnostics: { ...context.configuration.diagnostics, noInjectTool: true, noCompressPrompt: true },
      rollout: { ...context.configuration.rollout, features: { ...context.configuration.rollout.features, wsDeltaContinuation: false } },
      network: { ...context.configuration.network, receiveBodyBytes: cap, decodedBodyBytes: 16 * 1024, ingestBodyBytes: 0 } };
    writeFileSync(context.configFile, JSON.stringify(configuration, null, 2));
    let run, client;
    try {
      run = await startProxy(context);
      client = await openSocket(`ws://127.0.0.1:${active.port}/bili/${gateway.origin}/backend-api/codex/responses`, { "session-id": "e2e-ws-ingress-limit", "user-agent": "codex_cli_rs/e2e", authorization: "Bearer local-e2e-only" });
      const start = gateway.ws.length, httpStart = gateway.http.length;
      const invalid = await wsExchange(client, { type: "unsupported_e2e_event" }, { allowError: true });
      assert.equal(invalid.at(-1).status, 400); assert.equal(invalid.at(-1).error?.code, "invalid_request");
      const prefix = "WS_LIMIT_PREFIX: " + "p".repeat(512), firstFrame = wsBody([{ role: "user", content: prefix }]);
      assert(Buffer.byteLength(JSON.stringify(firstFrame)) < cap); assert.notEqual(firstFrame.generate, false); assert(firstFrame.input.length > 0);
      const first = await wsExchange(client, firstFrame), completed = first.find(event => event.type === "response.completed"); assert(completed?.response?.id);
      assert.equal(gateway.ws.length, start + 1, "the first frame must be an actual model generation, not a transport warmup"); assert(gateway.ws.at(-1).raw.includes("WS_LIMIT_PREFIX"));
      const missing = await wsExchange(client, { ...wsBody([{ role: "user", content: "WS_LIMIT_UNKNOWN_PREVIOUS" }]), previous_response_id: "e2e-unknown-response" }, { allowError: true });
      assert.equal(missing.at(-1).status, 400); assert.equal(missing.at(-1).error?.code, "previous_response_not_found");
      const oversized = { ...wsBody([{ role: "user", content: "WS_LIMIT_REJECTED_TAIL: " + "q".repeat(960) }]), previous_response_id: completed.response.id };
      assert(Buffer.byteLength(JSON.stringify(oversized)) < cap, "the new delta frame itself must fit the wire receive cap");
      const rejected = await wsExchange(client, oversized, { allowError: true }), failure = rejected.at(-1);
      assert.equal(failure.type, "error"); assert.equal(failure.status, 413); assert.equal(failure.error?.type, "invalid_request_error"); assert.equal(failure.error.code, "request_too_large");
      assert.match(failure.error.message, /[\u4e00-\u9fff]/); assert(failure.error.message.length <= 64);
      assert.equal(failure.error.detail, `response.create exceeds the ${Math.round(cap / (1024 * 1024))} MiB request limit`);
      assert.equal(failure["retry-after"], undefined); assert.equal(failure.error["retry-after"], undefined);
      assert.equal(gateway.ws.length, start + 1, "the expanded history refusal must not forward the rejected model turn"); assert.equal(gateway.http.length, httpStart, "a WS admission failure must not become an HTTP model retry");
      const healthy = await wsExchange(client, { ...wsBody([{ role: "user", content: "WS_LIMIT_HEALTHY_RETRY" }]), previous_response_id: completed.response.id });
      assert(healthy.some(event => event.type === "response.completed"), "a rejected expansion must preserve the previous valid checkpoint");
      assert.equal(gateway.ws.length, start + 2); assert(gateway.ws.at(-1).raw.includes("WS_LIMIT_HEALTHY_RETRY")); assert(!gateway.ws.at(-1).raw.includes("WS_LIMIT_REJECTED_TAIL"));
      console.log(`  WS ingress evidence: wire delta=${Buffer.byteLength(JSON.stringify(oversized))} B < cap=${cap} B; expansion HTTP-style status413, 400 codes preserved, rejected sends=0, same-checkpoint healthy continuation succeeded`);
    } finally { if (client) { client.close(); client.terminate?.(); } await stopProxy(run, true); }
    await startProxy(previousContext);
  });
}
async function clientCloseChecks() {
  // B25/B26 (self-fixes, see docs/SELF-FIXES.md): the DSH client closes the
  // response socket the instant it holds the terminal frame, so the abort
  // classification has to follow the terminal event; and the failure-arm
  // estimate has to stay in token space.
  const hangUpAfter = (cid, content, marker) => new Promise(resolve => {
    const payload = Buffer.from(JSON.stringify({ model: "mock-model", max_tokens: 4096, stream: true, messages: [{ role: "user", content }] }));
    const req = request({ hostname: "127.0.0.1", port: active.port, path: `/bili/${gateway.origin}/v1/chat/completions`, method: "POST", agent: false, headers: { connection: "close", "content-type": "application/json", "content-length": payload.length, ...pluginHeaders(cid) } }, res => {
      let seen = "";
      const finish = hungUp => resolve({ hungUp, seen });
      res.on("data", chunk => { seen += chunk.toString("utf8"); if (seen.includes(marker)) { req.destroy(); finish(true); } });
      res.once("end", () => finish(false));
      res.once("error", () => finish(seen.includes(marker)));
      res.once("aborted", () => finish(seen.includes(marker)));
    });
    req.once("error", () => {});
    req.end(payload);
  });
  const closeLines = mark => proxyLog().slice(mark).split(/\r?\n/).filter(line => /client (?:closed after terminal|aborted mid-stream)/.test(line));

  await check("a client close after the terminal frame is not a mid-stream abort (B25)", async () => {
    const cid = "e2e-close-after-terminal";
    const plan = gateway.planPath("/v1/chat/completions", [{ kind: "hold", ms: 1500 }]);
    const mark = proxyLog().length;
    try {
      const closed = await hangUpAfter(cid, "E2E_CLOSE_AFTER_TERMINAL", '"finish_reason":"stop"');
      assert(closed.hungUp, "the test client must hold the terminal frame before hanging up: " + closed.seen.slice(-400));
      const lines = await eventually(() => { const found = closeLines(mark); return found.length ? found : false; }, "client close classification");
      assert(lines.some(line => line.includes("client closed after terminal")), "a close after the terminal frame belongs to the terminal event:\n" + lines.join("\n"));
      assert(!lines.some(line => line.includes("client aborted mid-stream")), "a finished reply must not be recorded as an abort:\n" + lines.join("\n"));
      assert(!proxyLog().slice(mark).includes("aborted-turn growth absorbed"), "a finished reply must not re-anchor the nudge reference");
      assert(proxyLog().slice(mark).split(/\r?\n/).some(line => line.includes("[stream-trace]") && line.includes("closed after")), "the B24 trace must still record the close");
    } finally { plan.cancel(); }
  });

  // The negative control for B25. Growth absorption (#5415) is not asserted
  // here: it needs a usage-sourced meter above the anchor, while this fixture
  // prices usage at 4 chars/token — effectiveTokenCount then sees the char mass
  // as an impossible anchor and answers in estimate space, which absorb rejects
  // by design. Upstream covers that path in tests/issue5415-absorb-debt.test.ts.
  await check("a client close before the terminal frame still records the abort (B25)", async () => {
    const cid = "e2e-close-before-terminal";
    const seed = await chat(cid, [{ role: "user", content: "E2E_ABORT_SEED NUDGE_GATE_USAGE_BASELINE" }]);
    assert.equal(seed.status, 200, seed.text);
    const plan = gateway.planPath("/v1/chat/completions", [{ kind: "hold", beforeTerminal: true, ms: 1500 }]);
    const mark = proxyLog().length;
    try {
      const closed = await hangUpAfter(cid, "E2E_CLOSE_BEFORE_TERMINAL", "MOCK_HELD_DELTA");
      assert(closed.hungUp, "the test client must receive the non-terminal delta before hanging up");
      const lines = await eventually(() => { const found = closeLines(mark); return found.length ? found : false; }, "abort classification");
      assert(lines.some(line => line.includes("client aborted mid-stream")), "a close before the terminal frame is a real abort:\n" + lines.join("\n"));
      assert(!lines.some(line => line.includes("client closed after terminal")), "an unfinished reply must not be recorded as terminal:\n" + lines.join("\n"));
    } finally { plan.cancel(); }
  });

  await check("the failure-arm estimate is quoted in tokens, not characters (B26)", async () => {
    const cid = "e2e-arm-estimate";
    const plan = gateway.planPath("/v1/chat/completions", [{ kind: "status", status: 500, body: '{"error":{"message":"mock upstream failure"}}' }, { kind: "status", status: 500, body: '{"error":{"message":"mock upstream failure"}}' }, { kind: "status", status: 500, body: '{"error":{"message":"mock upstream failure"}}' }]);
    const mark = proxyLog().length;
    const content = "E2E_ARM_ESTIMATE " + "dense payload text ".repeat(9000);
    try {
      await chat(cid, [{ role: "user", content }]);
      const line = await eventually(() => proxyLog().slice(mark).split(/\r?\n/).find(entry => entry.includes("[" + cid + "]") && entry.includes("armed emergency shrink with local estimate")), "failure-arm log");
      const estimate = Number(/local estimate (\d+) tokens/.exec(line)?.[1]);
      assert(Number.isFinite(estimate) && estimate > 0, line);
      assert(estimate < content.length / 2, `the arm estimate must be in token space: ${estimate} tokens for ${content.length} characters\n` + line);
      assert(estimate >= Math.ceil(content.length / 3), "the arm estimate must still bound the payload from above: " + line);
      console.log(`  arm estimate evidence: ${content.length} core characters -> ${estimate} tokens`);
    } finally { plan.cancel(); }
  });
}
async function storageChecks() {
  await stopProxy(active, true);
  await check("default SQLite-only storage survives cold restart without JSON envelopes", async () => {
    const context = isolatedContext("storage-default"), cid = "e2e-storage-default";
    const history = [{ role: "user", content: "DEFAULT_SQLITE_MARKER: preserve this history through a cold restart with no storage mode or writer preference." }];
    await startProxy(context); await assertStorageMode("full");
    const turn = await chat(cid, history); assert.equal(turn.status, 200, turn.text);
    const before = await snapshot(cid); await stopProxy(active, true);
    assert(existsSync(join(context.sessions, "index.db")));
    assert.equal(sessionJsonFiles(context.sessions).length, 0, "the default must not write session envelopes");
    await startProxy(context); const cold = await snapshot(cid);
    assert.deepEqual(cold.orderedMessages, before.orderedMessages);
    assert(cold.messages.some(message => message.text?.includes("DEFAULT_SQLITE_MARKER")));
    const continued = await chat(cid, [...history, { role: "assistant", content: "DEFAULT_SQLITE_ACK" }, { role: "user", content: "DEFAULT_SQLITE_CONTINUE" }]);
    assert.equal(continued.status, 200, continued.text); await stopProxy(active, true);
    assert.equal(sessionJsonFiles(context.sessions).length, 0);
    assertLegacyUnchanged(assert, context.legacy);
  });
  const legacyContext = isolatedContext("storage-legacy", "legacy"), shadowContext = isolatedContext("storage-shadow", "shadow"), fullContext = isolatedContext("storage-full-fallback", "full");
  await check("explicit legacy file mode keeps JSON routing and never opens a unified database", async () => {
    await startProxy(legacyContext); await assertStorageMode("legacy");
    const cid = "e2e-storage-legacy", history = [{ role: "user", content: "LEGACY_STORAGE_MARKER: persist with the explicit legacy file setting." }];
    const turn = await chat(cid, history); assert.equal(turn.status, 200, turn.text); const before = await snapshot(cid); await stopProxy(active, true);
    assert(!existsSync(join(legacyContext.sessions, "index.db")), "explicit legacy must not silently turn on SQLite");
    const saved = savedSession(legacyContext.sessions, before.sessionId), first = before.orderedMessages[0]; assert(first.ref);
    assert.equal(saved.record.metadata.storageMode, "legacy"); assert.equal(saved.record.messagesFolded, true);
    assert.equal(saved.record.pluginSnapshot, undefined, "a raw fork snapshot is retained only after the real fork contract");
    assert.equal(saved.record.stats.requests, 1); assert.equal(saved.record.messages[0].text, history[0].content);
    assert.equal(saved.record.messages[0].id, first.rawId); assert.equal(saved.record.state.messageRefs.byRef[first.ref], first.rawId);
    assert.equal(saved.record.state.messageRefs.byRaw[first.rawId], first.ref);
    const fileTable = JSON.parse(readFileSync(legacyContext.legacy.find(file => file.name === "plugin-conversations.json").file, "utf8")); assert.equal(fileTable[cid].sessionId, before.sessionId);
    await startProxy(legacyContext); await assertStorageMode("legacy"); await legacyColdSnapshot(cid);
    const cold = await detail(before.sessionId); assert.equal(cold.id, before.sessionId); assert.equal(cold.storageMode, "legacy"); assert.equal(cold.requests, saved.record.stats.requests);
    const original = await json(active.port, `/__bili/sessions/${encodeURIComponent(before.sessionId)}/message?ref=${encodeURIComponent(first.ref)}`);
    assert.equal(original.status, 200, original.text); assert.equal(original.body.text, history[0].content, "legacy cold lookup must read the saved original under its real ref");
    const continuation = [...history, { role: "assistant", content: "LEGACY_COLD_ACK" }, { role: "user", content: "LEGACY_COLD_CONTINUE: retain the saved history while respecting file mode." }], wireStart = gateway.http.length;
    const continued = await chat(cid, continuation); assert.equal(continued.status, 200, continued.text);
    const forwards = gateway.http.slice(wireStart); assert.equal(forwards.length, 1); assert(forwards[0].decoded.includes(history[0].content)); assert(forwards[0].decoded.includes("LEGACY_COLD_CONTINUE"));
    const fresh = await snapshot(cid); assert.equal(fresh.sessionId, before.sessionId); assert.deepEqual(fresh.orderedMessages.slice(0, before.orderedMessages.length), before.orderedMessages, "a fresh real client request must restore the raw snapshot with its original stable identity");
    assert(fresh.messages.some(message => message.text?.includes("LEGACY_COLD_CONTINUE"))); await stopProxy(active, true);
    const continuedSaved = savedSession(legacyContext.sessions, before.sessionId).record;
    assert.equal(continuedSaved.metadata.storageMode, "legacy"); assert.equal(continuedSaved.stats.requests, 2);
    assert(continuedSaved.messages.some(message => message.text === history[0].content)); assert(continuedSaved.messages.some(message => message.text?.includes("LEGACY_COLD_CONTINUE")));
    assert.equal(continuedSaved.state.messageRefs.byRef[first.ref], first.rawId);
    assert(!existsSync(join(legacyContext.sessions, "index.db")), "restart and continuation must keep the explicit legacy mode");
  });
  await check("shadow mode migrates both carriers, keeps malformed rows untouched and recovers history from JSON", async () => {
    await startProxy(shadowContext); await assertStorageMode("shadow");
    await eventually(() => { const kv = readKv(shadowContext.sessions); return kv["prefix-affinity/v1"] && kv["plugin-conversations/table"] ? kv : false; }, "shadow KV migration");
    const cid = "e2e-storage-shadow", history = [{ role: "user", content: "SHADOW_STORAGE_MARKER: persist both the actual SQLite index and legacy envelope." }];
    const turn = await chat(cid, history); assert.equal(turn.status, 200, turn.text); const before = await snapshot(cid); await stopProxy(active, true);
    const saved = savedSession(shadowContext.sessions, before.sessionId).record; assert.equal(saved.metadata.storageMode, "shadow"); assert(saved.messages.some(message => message.text === history[0].content)); assertLegacyUnchanged(assert, shadowContext.legacy);
    await startProxy(shadowContext); await assertStorageMode("shadow"); const cold = await snapshot(cid); assert.deepEqual(cold.orderedMessages, before.orderedMessages); assert.equal(readKv(shadowContext.sessions)["plugin-conversations/table"][cid].sessionId, before.sessionId); await stopProxy(active, true);
    corruptUnifiedKvRows(shadowContext.sessions);
    await startProxy(shadowContext); await assertStorageMode("shadow"); await assertMalformedKvHandling(shadowContext.sessions);
    const recovered = await snapshot(before.sessionId); assert.deepEqual(recovered.orderedMessages, before.orderedMessages); assert(recovered.messages.some(message => message.text === history[0].content)); assertLegacyPreserved(assert, shadowContext.legacy);
    const continuation = [...history, { role: "assistant", content: "SHADOW_FALLBACK_ACK" }, { role: "user", content: "SHADOW_FALLBACK_CONTINUE" }], start = gateway.http.length;
    const continued = await chat(cid, continuation); assert.equal(continued.status, 200, continued.text); assert.equal(gateway.http.length, start + 1); assert(gateway.http.at(-1).decoded.includes(history[0].content)); assert(gateway.http.at(-1).decoded.includes("SHADOW_FALLBACK_CONTINUE")); await stopProxy(active, true);
    assert.equal(savedSession(shadowContext.sessions, before.sessionId).record.metadata.storageMode, "shadow"); assertLegacyPreserved(assert, shadowContext.legacy);
  });
  await check("full mode uses preserved legacy envelopes when its index row is gone and leaves malformed KV rows alone", async () => {
    await startProxy(fullContext); await assertStorageMode("full");
    await eventually(() => { const kv = readKv(fullContext.sessions); return kv["prefix-affinity/v1"] && kv["plugin-conversations/table"] ? kv : false; }, "full KV migration");
    const cid = "e2e-storage-full", history = [{ role: "user", content: "FULL_FALLBACK_MARKER: preserve this session envelope before removing only its synthetic SQLite test record." }];
    const turn = await chat(cid, history); assert.equal(turn.status, 200, turn.text); const before = await snapshot(cid);
    const parent = await chat("e2e-parent", [{ role: "user", content: "FULL_LEGACY_ALIAS_TARGET" }]); assert.equal(parent.status, 200, parent.text); await stopProxy(active, true);
    const backupDirectory = join(fullContext.root, "saved-json-envelopes"); mkdirSync(backupDirectory);
    const backups = sessionJsonFiles(fullContext.sessions).map((file, index) => { const saved = join(backupDirectory, String(index) + ".json"); copyFileSync(file, saved); return { file, saved, bytes: readFileSync(saved) }; }); assert(backups.length > 0); assertLegacyUnchanged(assert, fullContext.legacy);
    assert.equal(savedSession(fullContext.sessions, before.sessionId).record.metadata.storageMode, "full");
    database(fullContext.sessions, db => { db.exec("PRAGMA foreign_keys = ON"); assert.equal(db.prepare("DELETE FROM sessions WHERE session_id = ?").run(before.sessionId).changes, 1, "remove exactly the actual synthetic session index row"); assert.equal(db.prepare("SELECT session_id FROM sessions WHERE session_id = ?").get(before.sessionId), undefined); }, false);
    corruptUnifiedKvRows(fullContext.sessions);
    await startProxy(fullContext); await assertStorageMode("full"); const cold = await snapshot(cid); assert.deepEqual(cold.orderedMessages, before.orderedMessages, "a missing synthetic index row must fall back to its preserved real envelope");
    const routed = await snapshot("e2e-legacy-alias"); assert.equal(routed.sessionId, "e2e-parent", "malformed unified routing must retain the pre-migration alias");
    await assertMalformedKvHandling(fullContext.sessions); assertLegacyPreserved(assert, fullContext.legacy);
    const continued = await chat(cid, [...history, { role: "assistant", content: "FULL_FALLBACK_ACK" }, { role: "user", content: "FULL_FALLBACK_CONTINUE" }]); assert.equal(continued.status, 200, continued.text); await stopProxy(active, true);
    for (const backup of backups) { assert(existsSync(backup.file), "fallback must preserve original backup paths"); assert.deepEqual(readFileSync(backup.saved), backup.bytes, "the frozen pre-fallback backup must remain unchanged"); }
  });
  await check("an actual online SQLite backup restores only its checkpoint and leaves later writes behind", async () => {
    const backupContext = isolatedContext("storage-online-backup", "full", "off"), rollbackContext = isolatedContext("storage-backup-rollback", "full", "off"), cid = "e2e-storage-backup";
    await startProxy(backupContext); await assertStorageMode("full");
    const history = [{ role: "user", content: "BACKUP_POINT_MARKER: only this prefix belongs to the frozen checkpoint." }];
    const initial = await chat(cid, history); assert.equal(initial.status, 200, initial.text); const point = await snapshot(cid);
    const checkpoint = await json(active.port, "/__bili/replicas", { sessionId: point.sessionId, label: "e2e online backup save barrier" }); assert.equal(checkpoint.status, 201, checkpoint.text);
    const path = join(backupContext.root, "frozen-index.db"), saved = await json(active.port, "/__bili/storage/backup", { dst: path }); assert.equal(saved.status, 200, saved.text); assert.equal(saved.body.ok, true); assert.equal(resolve(saved.body.path), resolve(path));
    const bytes = readFileSync(path);
    const later = await chat(cid, [...history, { role: "assistant", content: "BACKUP_AFTER_ACK" }, { role: "user", content: "AFTER_BACKUP_MARKER: this later turn must not appear after restoring the older checkpoint." }]); assert.equal(later.status, 200, later.text); const latest = await snapshot(cid); assert(latest.orderedMessages.length > point.orderedMessages.length); await stopProxy(active, true);
    assert.deepEqual(readFileSync(path), bytes, "later writes must not modify the frozen backup");
    copyFileSync(path, join(rollbackContext.sessions, "index.db"));
    await startProxy(rollbackContext); await assertStorageMode("full"); const restored = await snapshot(cid);
    assert.deepEqual(restored.orderedMessages, point.orderedMessages, "restored history must equal exactly the backup point"); assert(restored.messages.some(message => message.text?.includes("BACKUP_POINT_MARKER"))); assert(!restored.messages.some(message => message.text?.includes("AFTER_BACKUP_MARKER")), "an older backup cannot recover later writes"); await stopProxy(active, true);
    console.log("  backup rollback evidence: checkpoint messages=" + point.orderedMessages.length + ", live messages=" + latest.orderedMessages.length + ", restored messages=" + restored.orderedMessages.length + "; later writes intentionally absent from the older backup");
  });
  await startProxy();
}
async function openSocket(url, headers) {
  const client = new LocalWebSocket(url, { headers }); clients.add(client);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error("local WebSocket upgrade timed out")), 10000);
    const opened = () => finish(), failed = event => finish(event.error ?? new Error("local WebSocket upgrade failed"));
    const finish = error => { clearTimeout(timer); client.removeEventListener("open", opened); client.removeEventListener("error", failed); error ? reject(error) : resolve(); };
    client.addEventListener("open", opened, { once: true }); client.addEventListener("error", failed, { once: true });
  });
  return client;
}
const wsExchange = (client, body, { allowError = false } = {}) => new Promise((resolve, reject) => {
  const events = [], timer = setTimeout(() => finish(new Error("local Responses WS exchange timed out")), 12000);
  const finish = error => { clearTimeout(timer); client.removeEventListener("message", message); client.removeEventListener("error", failed); error ? reject(error) : resolve(events); };
  const failed = event => finish(event.error ?? new Error("Responses WS exchange failed"));
  const message = event => { let body; try { body = JSON.parse(String(event.data)); } catch { return; } events.push(body); if (body.type === "response.completed") finish(); else if (body.type === "error" || body.type === "response.failed") finish(allowError ? undefined : new Error(JSON.stringify(body))); };
  client.addEventListener("message", message); client.addEventListener("error", failed, { once: true });
  try { client.send(JSON.stringify(body)); } catch (error) { finish(error); }
});
const SUMMARY = "E2E_SUMMARY_ALPHA: the local mock history established stable references, conserved the original passages, and finished the preparation work. The next step is to continue the same task after folding.";
const messages = [{ role: "system", content: "You are the isolated local E2E mock assistant." }];
for (let i = 0; i < 8; i++) { messages.push({ role: "user", content: `ORIGINAL_USER_${i}: ` + "The local context fixture records a completed action and its exact outcome. ".repeat(10) }); messages.push({ role: "assistant", content: `ORIGINAL_ASSISTANT_${i}: ` + "The mock assistant verified its earlier action and retained the evidence. ".repeat(10) }); }
messages.push({ role: "user", content: "PARENT_INITIAL: acknowledge the completed history." });
const parentCid = "e2e-parent", childCid = "e2e-child";
let parentSnap, childSnap, blockId, firstRef, firstRaw, parentRequest, forkRequest, normalBody, currentParentMessages = messages, currentChildMessages, coveredLabels;
const nativeCheckName = "candidate native WS awaits real fork preparation and refuses stale identity, model and origin (mock host metadata)";
async function nativeWsChecks() {
  const nativeParent = "e2e-native-parent", nativeChild = "e2e-native-child", nativeSummary = "E2E_NATIVE_WS_SUMMARY: the earlier native history has been verified locally and the fork must inherit this finished work.";
  const nativeHistory = [];
  for (let i = 0; i < 5; i++) { nativeHistory.push({ role: "user", content: `NATIVE_ORIGINAL_USER_${i}: ` + "The localhost native fork fixture preserves completed work. ".repeat(8) }, { role: "assistant", content: `NATIVE_ORIGINAL_ASSISTANT_${i}: ` + "The result is recorded before the child continues. ".repeat(8) }); }
  nativeHistory.push({ role: "user", content: "NATIVE_PARENT_INITIAL" });
  const body = wsBody(nativeHistory), result = await json(active.port, `/bili/${gateway.origin}/backend-api/codex/responses`, { ...body, type: undefined, stream: false }, pluginHeaders(nativeParent)); assert.equal(result.status, 200, result.text);
  const parent = await snapshot(nativeParent), refs = parent.orderedMessages.filter(message => message.ref);
  const compressed = await tool(nativeParent, "compress", { content: JSON.stringify([{ startId: refs[0].ref, endId: refs[5].ref, summary: nativeSummary }]) }, { toolCallId: "plugin_e2e_native_compress" }); assert.equal(compressed.status, 200, compressed.text); assert.equal(compressed.body.outcome, "applied", compressed.text);
  const count = gateway.ws.length;
  const evidence = await nativeFixture({ proxyOrigin: `http://127.0.0.1:${active.port}`, upstreamWs: gateway.origin.replace(/^http/, "ws") + "/backend-api/codex/responses", parentCid: nativeParent, childCid: nativeChild, summary: nativeSummary, inheritedRefs: parent.orderedMessages.slice(0, 6), body: { ...body, input: [...body.input, { type: "message", role: "user", content: [{ type: "input_text", text: "NATIVE_WS_FIRST_FORK" }] }] } });
  console.log("  native WS evidence: " + JSON.stringify(evidence));
  assert(evidence.toolsGateHeldUpgrade && evidence.inheritedBeforeWire && evidence.completeCandidateBundle && evidence.simulatedHostMetadata); assert(evidence.bodyPreparations >= 2);
  assert.deepEqual(evidence.authoritativeHeaderShapes, ["object", "tuples", "Headers"]);
  const forwarded = gateway.ws.slice(count); assert.equal(forwarded.length, 2, "only the first fork turn and same-identity continuation may reach the gateway");
  assert(forwarded[0].raw.includes(nativeSummary), "the first native response.create must already carry inherited compression"); assert(forwarded[0].raw.includes("NATIVE_WS_FIRST_FORK")); assert(forwarded[1].raw.includes("NATIVE_WS_CONTINUE_ALLOWED"));
  assert(!forwarded.some(record => /NATIVE_WS_(?:IDENTITY|MODEL|ORIGIN)_FORBIDDEN/.test(record.raw))); assert.equal(forwarded[0].headers["session-id"], nativeChild);
}
async function nudgeCompressionChecks() {
  const deferred = () => {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
  };
  const oldCall = deferred(), newCall = deferred(), oldStarted = deferred(), newStarted = deferred();
  const calls = [];
  const session = { transient: { unpromptedGate: { credit: 20, nudgeId: 1, completedNudgeId: 0, compressionInFlightNudgeId: 0 } } };
  const gateOf = current => {
    const gate = current.transient?.unpromptedGate;
    if (!gate) return { nudgeId: 0, compressed: false, compressionInFlight: false };
    return {
      armed: Number.isFinite(gate.credit) && gate.credit > 0,
      nudgeId: Number.isSafeInteger(gate.nudgeId) ? gate.nudgeId : 0,
      compressed: Number.isSafeInteger(gate.nudgeId) && gate.nudgeId > 0 && gate.completedNudgeId === gate.nudgeId,
      compressionInFlight: Number.isSafeInteger(gate.nudgeId) && gate.nudgeId > 0 && gate.compressionInFlightNudgeId === gate.nudgeId,
    };
  };
  const apply = runInNewContext(nudgeCompressionWrapper + "\napplyConfiguredCompression;", {
    unpromptedGateOf: gateOf,
    compressResult: (result, outcome, blocksCreated, code) => ({ result, outcome, blocksCreated, code }),
    applyConfiguredCompressionCore: input => {
      calls.push(input);
      if (input === "old") { oldStarted.resolve(); return oldCall.promise; }
      if (input === "new") { newStarted.resolve(); return newCall.promise; }
      if (input === "throw") throw new Error("fixture failure");
      if (input === "zero") return { outcome: "refused", blocksCreated: 0 };
      if (input === "retry" || input === "expired") return { outcome: "applied", blocksCreated: 1 };
      throw new Error("unexpected compression call: " + input);
    },
  });
  const context = { session, log() {} };
  const oldPending = apply("old", context, "old", undefined);
  await oldStarted.promise;
  Object.assign(session.transient.unpromptedGate, { credit: 20, nudgeId: 2 });
  const newPending = apply("new", context, "new", undefined);
  await newStarted.promise;
  oldCall.resolve({ outcome: "applied", blocksCreated: 1 });
  await oldPending;
  assert.equal(session.transient.unpromptedGate.completedNudgeId, 1, "an old completion may only complete its own generation");
  assert.equal(session.transient.unpromptedGate.credit, 20, "the old completion must not consume the new nudge credit");
  assert.equal(session.transient.unpromptedGate.compressionInFlightNudgeId, 2, "the old finally block must preserve the new generation's lock");
  const locked = await apply("third", context, "third", undefined);
  assert.equal(locked.outcome, "refused");
  assert.equal(calls.length, 2, "a third call must not enter the core while the new generation is in flight");
  newCall.resolve({ outcome: "partial", blocksCreated: 1 });
  await newPending;
  assert.equal(session.transient.unpromptedGate.completedNudgeId, 2, "a partial new-generation success must complete that generation");
  assert.equal(session.transient.unpromptedGate.credit, 0);
  assert.equal(session.transient.unpromptedGate.compressionInFlightNudgeId, 0);

  Object.assign(session.transient.unpromptedGate, { credit: 20, nudgeId: 3 });
  await assert.rejects(apply("throw", context, "throw", undefined), /fixture failure/);
  assert.equal(session.transient.unpromptedGate.completedNudgeId, 2, "a thrown compression must not consume the nudge");
  assert.equal(session.transient.unpromptedGate.credit, 20, "a thrown compression must preserve retry credit");
  assert.equal(session.transient.unpromptedGate.compressionInFlightNudgeId, 0, "a thrown compression must release its lock");
  await apply("retry", context, "retry", undefined);
  assert.equal(session.transient.unpromptedGate.completedNudgeId, 3, "the same generation may retry after an exception");
  assert.equal(session.transient.unpromptedGate.credit, 0);

  Object.assign(session.transient.unpromptedGate, { credit: 20, nudgeId: 4 });
  const zero = await apply("zero", context, "zero", undefined);
  assert.equal(zero.blocksCreated, 0);
  assert.equal(session.transient.unpromptedGate.completedNudgeId, 3, "a zero-block result must not consume the nudge");
  assert.equal(session.transient.unpromptedGate.credit, 20, "a zero-block result must preserve retry credit");
  assert.equal(session.transient.unpromptedGate.compressionInFlightNudgeId, 0, "a zero-block result must release its lock");
  await apply("retry", context, "retry-after-zero", undefined);
  assert.equal(session.transient.unpromptedGate.completedNudgeId, 4, "a zero-block result must allow a successful retry in the same generation");
  assert.equal(session.transient.unpromptedGate.credit, 0);

  Object.assign(session.transient.unpromptedGate, { credit: 0, nudgeId: 5 });
  await apply("expired", context, "expired", undefined);
  assert.equal(session.transient.unpromptedGate.completedNudgeId, 4, "an expired, unconsumed nudge must not claim a later manual compression");
  assert.equal(session.transient.unpromptedGate.compressionInFlightNudgeId, 0);

  const config = { ...baseConfiguration, compress: { ...baseConfiguration.compress, nudgeGrowthTokens: 500, requireNudge: true, requireRecommendation: false } };
  const cid = "e2e-nudge-compress-once", history = [
    { role: "system", content: "You are the isolated local E2E mock assistant." },
    { role: "user", content: "NUDGE_GATE_USAGE_BASELINE" },
  ];
  try {
    await applyConfiguration(config);
    const baseline = await chat(cid, history, "off", randomUUID(), { maxTokens: 256, headers: { "x-bili-plugin-context-window": "100000" } });
    assert.equal(baseline.status, 200, baseline.text);
    history.push({ role: "assistant", content: "NUDGE_GATE_USAGE_BASELINE_ACK" });
    for (let i = 0; i < 6; i++) {
      history.push({ role: "user", content: `NUDGE_GATE_OLD_USER_${i}: ` + "The original local passage remains available for one bounded summary. ".repeat(200) });
      history.push({ role: "assistant", content: `NUDGE_GATE_OLD_ASSISTANT_${i}: ` + "The earlier work was completed and its evidence is preserved. ".repeat(200) });
    }
    history.push({ role: "user", content: "NUDGE_GATE_INITIAL_TURN" });
    const measurement = await chat(cid, history, "off", randomUUID(), { maxTokens: 256, headers: { "x-bili-plugin-context-window": "100000" } });
    assert.equal(measurement.status, 200, measurement.text);
    const before = await snapshot(cid), refs = before.orderedMessages.filter(message => message.ref);
    assert(refs.length >= 12, "the nudge fixture needs several compressible messages");
    const injectionCount = () => proxyLog().split(/\r?\n/).filter(line => line.includes(`[${before.sessionId}] nudge INJECT T1:`)).length;
    assert.equal(injectionCount(), 0, "the larger request first establishes its real usage sample");
    history.push({ role: "assistant", content: measurement.body.choices?.[0]?.message?.content ?? "NUDGE_GATE_USAGE_MEASUREMENT_ACK" });
    history.push({ role: "user", content: "NUDGE_GATE_INITIAL_USAGE_SETTLED" });
    const initial = await chat(cid, history, "off", randomUUID(), { maxTokens: 256, headers: { "x-bili-plugin-context-window": "100000" } });
    assert.equal(initial.status, 200, initial.text);
    assert.equal(injectionCount(), 1, "the localhost turn must inject one real T1 compression nudge\n" + proxyLog().split(/\r?\n/).filter(line => line.includes(`[${before.sessionId}] nudge `)).join("\n"));
    const invalid = await tool(cid, "compress", { content: JSON.stringify([{ startId: "m99998", endId: "m99999", summary: "invalid range" }]) });
    assert.equal(invalid.status, 200, invalid.text); assert.equal(invalid.body.blocksCreated, 0, invalid.text); assert.equal(invalid.body.outcome, "refused", invalid.text);

    const growth = [];
    for (let i = 0; i < 6; i++) {
      growth.push({ role: "user", content: `NUDGE_GATE_NEW_USER_${i}: ` + "New local work is ready for a separate compression nudge after the previous one completed. ".repeat(140) });
      growth.push({ role: "assistant", content: `NUDGE_GATE_NEW_ASSISTANT_${i}: ` + "This new section records completed work beyond the previous nudge. ".repeat(140) });
    }
    growth.push({ role: "user", content: "NUDGE_GATE_SECOND_NUDGE" });
    const growthHistory = [...history, { role: "assistant", content: "NUDGE_GATE_FIRST_COMPRESSION_ACK" }, ...growth];
    const growthMeasurement = await chat(cid, growthHistory, "off", randomUUID(), { maxTokens: 256, headers: { "x-bili-plugin-context-window": "100000" } });
    assert.equal(growthMeasurement.status, 200, growthMeasurement.text);
    assert.equal(injectionCount(), 1, "the growth request first establishes its real usage sample");
    const measuredGrowth = await snapshot(cid), concurrentRefs = measuredGrowth.orderedMessages.filter(message => message.ref).slice(-8, -2);
    assert.equal(concurrentRefs.length, 6, "the new nudge needs two independent compressible ranges");
    growthHistory.push({ role: "assistant", content: growthMeasurement.body.choices?.[0]?.message?.content ?? "NUDGE_GATE_GROWTH_MEASUREMENT_ACK" });
    growthHistory.push({ role: "user", content: "NUDGE_GATE_SECOND_NUDGE_SETTLED" });
    const refreshed = await chat(cid, growthHistory, "off", randomUUID(), { maxTokens: 256, headers: { "x-bili-plugin-context-window": "100000" } });
    assert.equal(refreshed.status, 200, refreshed.text); assert.equal(injectionCount(), 2, "new growth must inject a second nudge in the same session\n" + proxyLog().split(/\r?\n/).filter(line => line.includes(`[${before.sessionId}] nudge `)).join("\n"));
    const concurrentRanges = [
      { startId: concurrentRefs[0].ref, endId: concurrentRefs[2].ref, summary: "NUDGE_GATE_SECOND_A: first concurrent range." },
      { startId: concurrentRefs[3].ref, endId: concurrentRefs[5].ref, summary: "NUDGE_GATE_SECOND_B: second concurrent range." },
    ];
    const invalidRange = { startId: "m99998", endId: "m99999", summary: "invalid range" };
    const concurrent = await Promise.all(concurrentRanges.map((range, i) => tool(cid, "compress", { content: JSON.stringify([range, invalidRange]) }, { toolCallId: `nudge-gate-concurrent-${i}` })));
    for (const result of concurrent) assert.equal(result.status, 200, result.text);
    assert.equal(concurrent.filter(result => result.body.blocksCreated > 0).length, 1, JSON.stringify(concurrent.map(result => result.body)));
    const partial = concurrent.find(result => result.body.blocksCreated > 0);
    assert.equal(partial.body.outcome, "partial", partial.text);
    const refusedConcurrent = concurrent.find(result => result.body.blocksCreated === 0);
    assert.equal(refusedConcurrent.body.outcome, "refused", refusedConcurrent.text);
    assert.match(refusedConcurrent.body.result, /already completed a successful compression|already in progress/);
    const duplicateRange = concurrentRanges[concurrent.indexOf(partial)];
    const duplicate = await tool(cid, "compress", { content: JSON.stringify([duplicateRange]) });
    assert.equal(duplicate.status, 200, duplicate.text); assert.equal(duplicate.body.outcome, "refused", duplicate.text); assert.match(duplicate.body.result, /already completed a successful compression/);
  } finally { await applyConfiguration(baseConfiguration); }
}

// The November 30 DSH session started with five stamped non-system messages.
// The next requests appended tool pairs, each split into three core messages.
async function watermarkIdentityChecks() {
  const configuration = {
    ...baseConfiguration, debug: true,
    rollout: { ...baseConfiguration.rollout, features: {
      ...baseConfiguration.rollout.features, pluginFullResendWatermark: true, pluginMsgIdIncremental: false,
    } },
    compress: { ...baseConfiguration.compress, nudgeGrowthTokens: 500, requireNudge: true },
  };
  const cid = "session-e2e-watermark-identity";
  const history = [{ role: "system", content: "NUDGE_GATE_USAGE_BASELINE" }];
  for (let i = 0; i < 5; i++) history.push({ role: "user", content: "WATERMARK_SEED_" + i });
  const keepCall = "call_watermark_keep";
  const addPair = (id, text) => {
    const index = history.length;
    history.push(
      { role: "assistant", content: null, reasoning_content: "Reasoning for " + id, tool_calls: [
        { id, type: "function", function: { name: "run_code", arguments: "{}" } },
      ] },
      { role: "tool", tool_call_id: id, content: text },
    );
    return { assistant: "host-" + index, result: "host-" + (index + 1) };
  };
  let previousCount = 0;
  async function send() {
    const offset = proxyLog().length;
    const ids = history.map((_, index) => "host-" + index);
    const watermark = previousCount ? {
      "x-bili-pf-count": String(previousCount),
      "x-bili-pf-tail-ids": ids.slice(previousCount - 1).join(","),
    } : {};
    const response = await json(active.port, "/bili/" + gateway.origin + "/v1/chat/completions", {
      model: "mock-model", max_tokens: 256, stream: true, messages: history, biliMsgIds: ids.slice(1),
      tools: [{ type: "function", function: { name: "run_code", parameters: { type: "object" } } }],
    }, { ...pluginHeaders(cid), "x-bili-plugin": "dsh", "x-bili-plugin-agent": "dsh", ...watermark });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.headers["x-bili-pf-seq"], String(history.length));
    if (previousCount) assert.match(proxyLog().slice(offset), /fastpath HIT/);
    previousCount = history.length;
    return gateway.http.at(-1);
  }
  const refs = (...ids) => database(sessions, db => ids.map(id => db.prepare(
    "SELECT r.ref FROM refs r JOIN messages m ON m.session_id = r.session_id AND m.msg_id = r.raw_id " +
    "WHERE r.session_id = ? AND r.raw_id = ? AND m.retired_at IS NULL",
  ).get(cid, id)?.ref));
  const nudgeCount = () => proxyLog().split(/\r?\n/).filter(line => line.includes("[" + cid + "] nudge INJECT T1:")).length;
  const fold = async (startId, endId, summary) => {
    assert.match(startId, /^m\d+$/);
    assert.match(endId, /^m\d+$/);
    const response = await tool(cid, "compress", { content: JSON.stringify([{ startId, endId, summary }]) });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.blocksCreated, 1, response.text);
  };
  const oldToolIds = ["call_watermark_first", "call_watermark_second"];
  const firstSummary = "WATERMARK_SUMMARY_FIRST";
  const secondSummary = "WATERMARK_SUMMARY_SECOND";
  try {
    await applyConfiguration(configuration);
    await send();
    const first = addPair(oldToolIds[0], "First small tool result.");
    await send();
    const split = addPair(oldToolIds[1], "Second small tool result.");
    await send();
    assert(refs(split.assistant, split.assistant + "#p1", split.result).every(ref => /^m\d+$/.test(ref)),
      "watermark storage must join the three split core IDs back to their refs before any fold");
    for (let i = 0; i < 6; i++) {
      const id = "call_watermark_old_" + i;
      oldToolIds.push(id);
      addPair(id, "Older tool output to compress. ".repeat(650));
    }
    const lastOld = "host-" + (history.length - 1);
    addPair(keepCall, "WATERMARK_RETAINED_TOOL_RESULT");
    history.push({ role: "user", content: "Prepare the first fold." });
    await send();
    history.push({ role: "assistant", content: "First measurement completed." }, { role: "user", content: "Continue the first fold." });
    const beforeFirst = await send();
    assert.equal(nudgeCount(), 1, "the first fold must use an injected T1 nudge");
    await fold(...refs(first.assistant, lastOld), firstSummary);
    history.push({ role: "assistant", content: "First fold applied." }, { role: "user", content: "Continue after the first fold." });
    const afterFirst = await send();
    assert(afterFirst.decoded.length < beforeFirst.decoded.length / 2, "the first folded request must shrink");
    assert(afterFirst.decoded.includes(firstSummary));
    assert(!afterFirst.body.messages.some(m => oldToolIds.includes(m.tool_call_id)));
    const kept = afterFirst.body.messages.findIndex(m => m.tool_call_id === keepCall);
    assert(kept > 0 && afterFirst.body.messages[kept - 1].tool_calls?.some(call => call.id === keepCall));
    assert(afterFirst.body.messages[kept].content.includes("WATERMARK_RETAINED_TOOL_RESULT"));

    const nextStart = "host-" + history.length;
    const nextToolIds = [];
    let beforeSecond;
    let nextEnd;
    for (let i = 0; i < 10 && nudgeCount() === 1; i++) {
      const id = "call_watermark_new_" + i;
      nextToolIds.push(id);
      nextEnd = addPair(id, ("New tool output " + i + " for the independent second fold. ").repeat(350)).result;
      await send();
      history.push({ role: "assistant", content: "Tool output received " + i }, { role: "user", content: "Measure new history after the first fold " + i });
      beforeSecond = await send();
    }
    assert.equal(nudgeCount(), 2, "new growth must produce its own T1 nudge");
    const freshRefs = refs(nextStart, nextEnd);
    assert(freshRefs.every(Boolean), `the second range must have both endpoints in storage (${nextStart}, ${nextEnd}: ${freshRefs})`);
    await fold(...freshRefs, secondSummary);
    history.push({ role: "assistant", content: "Second fold applied." }, { role: "user", content: "Continue after the second fold." });
    const afterSecond = await send();
    assert(afterSecond.decoded.length < beforeSecond.decoded.length / 2, "the second folded request must shrink");
    for (const summary of [firstSummary, secondSummary]) {
      assert.equal(afterSecond.body.messages.filter(message => typeof message.content === "string" && message.content.includes(summary)).length, 1);
    }
    assert(!afterSecond.body.messages.some(m => nextToolIds.includes(m.tool_call_id)), "the second fold must remove all covered tool results");
    const keptAfterSecond = afterSecond.body.messages.findIndex(m => m.tool_call_id === keepCall);
    assert(keptAfterSecond > 0 && afterSecond.body.messages[keptAfterSecond - 1].tool_calls?.some(call => call.id === keepCall));
  } finally { await applyConfiguration(baseConfiguration); }
}

// December 11: the >1 MiB full-resend envelope hid messages from the public
// fork proof. Exercise both parsing paths and the complete native adoption.
async function forkWireChecks() {
  const cid = "session-e2e-fork-wire-parent", child = "session-e2e-fork-wire-child";
  const summaryA = "FORK_WIRE_SUMMARY_A: earlier tools completed and their original evidence remains retrievable.";
  const summaryB = "FORK_WIRE_SUMMARY_B: the third completed tool range is summarized independently.";
  const history = [{ role: "system", content: "Fork wire isolated system" }, { role: "user", content: "FORK_WIRE_START" }];
  for (let i = 0; i < 4; i++) history.push(
    { role: "assistant", content: null, reasoning_content: "Reasoning for fork wire tool " + i, tool_calls: [
      { id: "call_fork_wire_" + i, type: "function", function: { name: "run_code", arguments: JSON.stringify({ code: "return " + i }) } },
    ] },
    { role: "tool", tool_call_id: "call_fork_wire_" + i, content: (i < 3 ? "FORK_WIRE_COVERED_" + i + " " : "FORK_WIRE_RETAINED ") + "completed evidence ".repeat(i < 3 ? 24000 : 1000) },
  );
  history.push({ role: "user", content: "FORK_WIRE_PARENT_CONTINUE" });
  const configuration = { ...baseConfiguration, debug: true, rollout: { ...baseConfiguration.rollout, features: {
    ...baseConfiguration.rollout.features, pluginFullResendWatermark: true, pluginMsgIdIncremental: false,
  } } };
  const bodyFor = messages => ({ model: "mock-model", max_tokens: 4096, stream: true, messages,
    biliMsgIds: messages.slice(1).map((_, index) => "fork-host-" + (index + 1)) });
  const headersFor = target => ({ ...pluginHeaders(target), "x-bili-plugin": "dsh", "x-bili-plugin-agent": "dsh" });
  const send = async (target, messages, headers = {}, preparedBody) => {
    const before = gateway.http.length;
    const result = await json(active.port, "/bili/" + gateway.origin + "/v1/chat/completions", preparedBody ?? bodyFor(messages), { ...headersFor(target), ...headers });
    assert.equal(result.status, 200, result.text);
    const sends = gateway.http.slice(before); assert.equal(sends.length, 1, "fork must not need a second model send or emergency fold");
    return sends[0];
  };
  const verify = (wire, summaries, marker, omitted = [0, 1, 2]) => {
    for (const summary of summaries) assert.equal(wire.body.messages.filter(m => typeof m.content === "string" && m.content.includes(summary)).length, 1, "inherited summary occurs once");
    for (const i of omitted) assert(!wire.decoded.includes("FORK_WIRE_COVERED_" + i), "covered original must not reappear on first fork send");
    assert(wire.decoded.includes(marker));
    assert(wire.decoded.length < Buffer.byteLength(JSON.stringify(bodyFor(history))) / 4, "fork wire must retain the compressed scale");
  };
  const fork = async (parent, target, snap, count = snap.orderedMessages.length) => {
    const orderedMessages = snap.orderedMessages.slice(0, count);
    const payload = { protocolVersion: snap.protocolVersion, parentConversationId: parent, childConversationId: target,
      parentRevision: snap.parentRevision, branchPoint: { messageCount: count, orderHash: createHash("sha256").update(JSON.stringify(orderedMessages)).digest("hex") },
      orderedMessages, idempotencyKey: "fork-wire-" + target };
    const result = await json(active.port, "/__bili/plugin/fork", payload); assert.equal(result.status, 201, result.text); return { payload, result };
  };
  try {
    await applyConfiguration(configuration);
    let snap;
    await check("B33 large text/reasoning/tool history retains fork proof through fastpath HIT and MISS", async () => {
      assert(Buffer.byteLength(JSON.stringify(bodyFor(history))) > 1048576);
      await send(cid, history); snap = await snapshot(cid);
      const byId = id => snap.orderedMessages.find(m => m.rawId === id)?.ref;
      for (const [start, end, summary] of [["fork-host-1", "fork-host-5", summaryA], ["fork-host-6", "fork-host-7", summaryB]]) {
        assert(byId(start) && byId(end), "stable fork fixture refs must be present before folding");
        const result = await tool(cid, "compress", { content: JSON.stringify([{ startId: byId(start), endId: byId(end), summary }]) });
        assert.equal(result.status, 200, result.text); assert(result.body.blocksCreated > 0, result.text);
      }
      const previousCount = history.length;
      history.push({ role: "assistant", content: "FOLD_ACK" }, { role: "user", content: "FORK_WIRE_FASTPATH_PROGRESS" });
      const offset = proxyLog().length;
      const hit = await send(cid, history, { "x-bili-pf-count": String(previousCount), "x-bili-pf-tail-ids": history.slice(previousCount - 1).map((_, index) => "fork-host-" + (previousCount - 1 + index)).join(",") });
      assert.match(proxyLog().slice(offset), /fastpath HIT/); verify(hit, [summaryA, summaryB], "FORK_WIRE_RETAINED");
      snap = await snapshot(cid);
      const missOffset = proxyLog().length;
      const miss = await send(cid, history, { "x-bili-pf-count": "1", "x-bili-pf-tail-ids": "deliberately-wrong-id" });
      assert.match(proxyLog().slice(missOffset), /fastpath (?!HIT)/); verify(miss, [summaryA, summaryB], "FORK_WIRE_RETAINED");
      snap = await snapshot(cid);
    });
    await check("B33 complete native adoption publishes inherited blocks before the first model send", async () => {
      const childHistory = [...history, { role: "assistant", content: "PARENT_ACK" }, { role: "user", content: "FORK_WIRE_CHILD_FIRST" }];
      const output = join(root, "native-fork-http-output.json");
      const evidence = await nativeFixture({ proxyOrigin: "http://127.0.0.1:" + active.port, upstream: gateway.origin + "/v1/chat/completions",
        parentCid: cid, childCid: child, summary: summaryA, output, body: bodyFor(childHistory) }, "native-fork-http", "NATIVE_FORK_HTTP_E2E ");
      assert(evidence.inheritedBeforeWire);
      const first = await send(child, childHistory, {}, JSON.parse(readFileSync(output, "utf8"))); verify(first, [summaryA, summaryB], "FORK_WIRE_CHILD_FIRST");
      assert(first.decoded.includes("FORK_WIRE_RETAINED"));
      const toolAt = first.body.messages.findIndex(m => m.tool_call_id === "call_fork_wire_3");
      assert(toolAt > 0 && first.body.messages[toolAt - 1].tool_calls.some(call => call.id === "call_fork_wire_3"));
      console.log("  fork wire evidence: full=" + Buffer.byteLength(JSON.stringify(bodyFor(childHistory))) + " B, first=" + first.decoded.length + " B, inherited before wire=true");
      history.child = childHistory;
    });
    await check("B33 child continuation, cold restart and grandchild retain inherited compression", async () => {
      const continuation = [...history.child, { role: "assistant", content: "CHILD_ACK" }, { role: "user", content: "FORK_WIRE_CHILD_NEXT" }];
      verify(await send(child, continuation), [summaryA, summaryB], "FORK_WIRE_CHILD_NEXT");
      await stopProxy(active, true); await startProxy();
      verify(await send(child, continuation), [summaryA, summaryB], "FORK_WIRE_CHILD_NEXT");
      const childSnap = await snapshot(child), grandchild = "session-e2e-fork-wire-grandchild";
      await fork(child, grandchild, childSnap);
      verify(await send(grandchild, [...continuation, { role: "assistant", content: "GRANDCHILD_ACK" }, { role: "user", content: "FORK_WIRE_GRANDCHILD" }]), [summaryA, summaryB], "FORK_WIRE_GRANDCHILD");
      assert((await detail(cid)).blockDetails.some(b => b.active && b.summary === summaryA), "children do not mutate parent blocks");
    });
    await check("B33 old same-hash false proof refreshes after cold restart without clearing blocks", async () => {
      await stopProxy(active, true);
      database(sessions, db => {
        const row = db.prepare("SELECT metadata_json FROM sessions WHERE session_id = ?").get(cid);
        const metadata = JSON.parse(row.metadata_json); assert(metadata.publicSnapshotWireHash);
        metadata.publicSnapshotTextComparable = false; delete metadata.publicSnapshotComparabilityVersion;
        db.prepare("UPDATE sessions SET metadata_json = ? WHERE session_id = ?").run(JSON.stringify(metadata), cid);
      }, false);
      await startProxy();
      const before = await json(active.port, "/__bili/plugin/snapshot?conversationId=" + cid); assert.equal(before.status, 409, before.text);
      await send(cid, history, { "x-bili-pf-count": String(history.length), "x-bili-pf-tail-ids": "fork-host-" + (history.length - 1) });
      snap = await snapshot(cid);
      const recovered = "session-e2e-fork-wire-migrated"; await fork(cid, recovered, snap);
      verify(await send(recovered, [...history, { role: "assistant", content: "MIGRATED_ACK" }, { role: "user", content: "FORK_WIRE_MIGRATED" }]), [summaryA, summaryB], "FORK_WIRE_MIGRATED");
      await stopProxy(active, true);
      const metadata = database(sessions, db => JSON.parse(db.prepare("SELECT metadata_json FROM sessions WHERE session_id = ?").get(cid).metadata_json));
      assert.equal(metadata.publicSnapshotTextComparable, true); assert.equal(metadata.publicSnapshotComparabilityVersion, 1);
      await startProxy();
    });
    await check("B33 middle fork inherits only complete earlier blocks and retains its actual tail", async () => {
      snap = await snapshot(cid);
      const count = snap.orderedMessages.findIndex(m => m.rawId === "fork-host-5") + 1; assert(count > 0);
      const middle = "session-e2e-fork-wire-middle"; await fork(cid, middle, snap, count);
      const wire = await send(middle, [...history.slice(0, 6), { role: "assistant", content: "MIDDLE_ACK" }, { role: "user", content: "FORK_WIRE_MIDDLE" }]);
      verify(wire, [summaryA], "FORK_WIRE_MIDDLE", [0, 1]); assert(!wire.decoded.includes(summaryB)); assert(!wire.decoded.includes("FORK_WIRE_RETAINED"));
    });
    await check("B33 a fork cutting through a block expands only that inherited fragment", async () => {
      snap = await snapshot(cid);
      const count = snap.orderedMessages.findIndex(m => m.rawId === "fork-host-3") + 1; assert(count > 0);
      const crossing = "session-e2e-fork-wire-crossing", { result } = await fork(cid, crossing, snap, count);
      assert.equal(result.body.status, "expanded"); assert(result.body.expandedBlocks.length > 0);
      const wire = await send(crossing, [...history.slice(0, 4), { role: "assistant", content: "CROSSING_ACK" }, { role: "user", content: "FORK_WIRE_CROSSING" }]);
      assert(wire.decoded.includes("FORK_WIRE_COVERED_0"), "a partial block cannot pretend its later summary belongs to the fork");
      assert(!wire.decoded.includes("FORK_WIRE_COVERED_1")); assert(!wire.decoded.includes("FORK_WIRE_COVERED_2"));
      assert(!wire.decoded.includes(summaryA)); assert(!wire.decoded.includes(summaryB));
      assert(wire.decoded.length < Buffer.byteLength(JSON.stringify(bodyFor(history))) / 2, "later parent history never joins the partial fork");
    });
    await check("B33 real late/early images and unknown content are refused on the deferred path", async () => {
      for (const [name, attachment, early] of [
        ["late-image", { type: "image_url", image_url: { url: imageUrl([80, 120, 160]) } }, false],
        ["early-image", { type: "image_url", image_url: { url: imageUrl([80, 120, 160]) } }, true],
        ["unknown-part", { type: "unrecognized-part", value: "opaque" }, false],
      ]) {
        const target = "session-e2e-fork-wire-" + name;
        const text = { role: "user", content: "FORK_WIRE_OPAQUE_TEXT ".repeat(56000) };
        const attached = { role: "user", content: [{ type: "text", text: "attachment" }, attachment] };
        const messages = [{ role: "system", content: "Opaque fixture system" }, ...(early ? [attached, text] : [text, attached])];
        await send(target, messages);
        const offset = proxyLog().length;
        messages.push({ role: "assistant", content: "OPAQUE_ACK" }, { role: "user", content: "OPAQUE_NEXT" });
        await send(target, messages, { "x-bili-pf-count": "3", "x-bili-pf-tail-ids": "fork-host-2,fork-host-3,fork-host-4" });
        assert.match(proxyLog().slice(offset), /fastpath/);
        const refused = await json(active.port, "/__bili/plugin/snapshot?conversationId=" + target);
        assert.equal(refused.status, 409, refused.text); assert.equal(refused.body.code, "SNAPSHOT_UNAVAILABLE");
        assert.match(refused.body.error, /multimodal or opaque/);
        await stopProxy(active, true);
        const metadata = database(sessions, db => JSON.parse(db.prepare("SELECT metadata_json FROM sessions WHERE session_id = ?").get(target).metadata_json));
        assert.equal(metadata.publicSnapshotTextComparable, false); assert.equal(metadata.publicSnapshotComparabilityVersion, 1);
        await startProxy();
        const cold = await json(active.port, "/__bili/plugin/snapshot?conversationId=" + target);
        assert.equal(cold.status, 409, "cold reload cannot launder an unsupported attachment into a text proof");
      }
    });
    await check("B33 stale revision, edited prefix and conflicting fork publication remain refused", async () => {
      snap = await snapshot(cid);
      const target = "session-e2e-fork-wire-conflict", { payload } = await fork(cid, target, snap);
      const conflicting = await json(active.port, "/__bili/plugin/fork", { ...payload, idempotencyKey: "changed" }); assert.equal(conflicting.status, 409);
      const stale = await json(active.port, "/__bili/plugin/fork", { ...payload, childConversationId: target + "-stale", parentRevision: "0".repeat(64) }); assert.equal(stale.status, 409); assert.equal(stale.body.code, "PARENT_REVISION_CONFLICT");
      const orderedMessages = payload.orderedMessages.map((m, i) => i ? m : { ...m, identityHash: "0".repeat(64) });
      const edited = await json(active.port, "/__bili/plugin/fork", { ...payload, childConversationId: target + "-edited", orderedMessages,
        branchPoint: { messageCount: orderedMessages.length, orderHash: createHash("sha256").update(JSON.stringify(orderedMessages)).digest("hex") } });
      assert.equal(edited.status, 409); assert.equal(edited.body.code, "BRANCH_POINT_CONFLICT");
      assert((await detail(cid)).blockDetails.some(b => b.active && b.summary === summaryA));
    });
  } finally { await applyConfiguration(baseConfiguration); }
}

try {
  gateway = await startGateway(); env.BILI_ANNOUNCEMENTS_URL = gateway.origin + "/announcements";
  baseConfiguration = { upstream: gateway.origin, upstreamProxyMode: "direct", autoUpdate: false, advisoryCheck: false, releaseNotesCheck: false, remoteAnnouncementsUrl: gateway.origin + "/announcements", mitm: { enabled: false }, modelContextLimit: 1000000,
    storage: { unified: "full", jsonWriter: "off", sqliteAutoDownload: false }, rollout: { installId: "e2e-mock-install", features: { snapshotRender: true, snapshotRenderShadow: false, pluginLaneServerHistory: true } },
    compress: { preserveRecentMessages: 2, preserveRecentTokens: 0, minCompressRangeChars: 1, minSummaryLength: 1, maxSummaryLength: 2000, requireNudge: false, requireRecommendation: false }, providers: { [gateway.origin]: { models: { "mock-model": { context: 1000000, output: 4096 }, "mock-tiny": { context: 128, output: 16 }, "mock-side": { context: 1024, output: 128 } }, calibration: { disabled: true } } } };
  writeFileSync(configFile, JSON.stringify(baseConfiguration, null, 2));
  console.log(`e2e mock candidate: ${entry}\n  sha256 ${candidateHash}${nativeHash ? "\n  native sha256 " + nativeHash : ""}\n  Node ${process.version}; local gateway only; temporary SQLite and XDG homes`);
  await startProxy();
  if (nativeOnly) {
    assert(nativeCandidate.includes("installDshIntercepts"), "--native-only requires the candidate's real native WS installer");
    await check(nativeCheckName, nativeWsChecks);
  } else if (storageOnly) {
    assert(hasKvMigration, "--storage-only requires both real unified KV carrier implementations"); await storageChecks();
  } else if (forkOnly) {
    await forkWireChecks();
  } else if (imagesOnly) {
    await imageRetirementChecks();
  } else {
  await forkWireChecks();
  await check("block lifecycle tools default off and egress transforms start absent or empty", async () => {
    const names = await manifestToolNames(); for (const name of lifecycleTools) assert(!names.includes(name), "default manifest must not advertise " + name);
    const config = await json(active.port, "/__bili/config"); assert.equal(config.status, 200, config.text); const file = JSON.parse(config.body.raw);
    assert.equal(file.compress.blockOps, undefined); assert.equal(file.egressTransforms, undefined);
    await applyConfiguration({ ...baseConfiguration, egressTransforms: [] });
    const empty = await json(active.port, "/__bili/config"); assert.deepEqual(JSON.parse(empty.body.raw).egressTransforms, []);
    await applyConfiguration(baseConfiguration);
  });
  await check("one successful model compression per injected nudge, including partial and concurrent calls", nudgeCompressionChecks);
  await check("watermark stores stamped split messages before two independently prompted folds", watermarkIdentityChecks);
  if (hasKvMigration) await check("real startup migrates the legacy affinity and conversation files into SQLite KV", async () => {
    const kv = await eventually(() => { const value = readKv(sessions); return value["prefix-affinity/v1"] && value["plugin-conversations/table"] ? value : false; }, "KV startup migration");
    assert(kv["prefix-affinity/v1"].entries.some(x => x.sessionId === "e2e-legacy-affinity" && x.tailHash === "legacy-tail"));
    assert.equal(kv["plugin-conversations/table"]["e2e-legacy-alias"].sessionId, parentCid); assertLegacyUnchanged(assert, legacy);
  }); else skip("SQLite KV migration", "candidate predates the three legacy-state KV carriers");
  await check("real normal turn records a session and stable message refs", async () => {
    const result = await chat(parentCid, messages); assert.equal(result.status, 200, result.text); assert.match(result.text, /MOCK_REPLY_/);
    parentRequest = gateway.http.at(-1); normalBody = parentRequest.decoded; assert(parentRequest.decoded.includes("ORIGINAL_USER_0"));
    assert.equal(typeof parentRequest.body.prompt_cache_key, "string", "default routing must emit a concrete cache key"); assert(parentRequest.body.prompt_cache_key.length > 0);
    parentSnap = await snapshot(parentCid); assert(parentSnap.orderedMessages.length >= 17); assert(parentSnap.orderedMessages.some(x => /^m\d{5,}$/.test(x.ref)));
    assert.equal(parentRequest.headers["x-accel-compress"], undefined); assert.equal(parentRequest.headers["x-accel-rid"], undefined);
  });
  await check("PCK-02 disabled and auto routing stop the proxy from adding a key it did not get", async () => {
    // B11 keeps the default enabled; PCK-02 says an explicit choice wins. The
    // promptCache routing is part of the startup options (the live reload only
    // refreshes routes/providers/compress), so each mode gets its own process.
    const previousContext = active.context; await stopProxy(active, true);
    try {
      for (const routing of ["disabled", "auto", "enabled"]) {
        const context = isolatedContext("prompt-cache-" + routing, "full", "off");
        writeFileSync(context.configFile, JSON.stringify({ ...baseConfiguration, promptCache: { routing } }, null, 2));
        const run = await startProxy(context);
        try {
          const start = gateway.http.length;
          const result = await chat("e2e-prompt-cache-" + routing, [{ role: "user", content: "PCK_ROUTING_MARKER_" + routing }]);
          assert.equal(result.status, 200, result.text);
          const send = gateway.http.slice(start).filter(record => record.path === "/v1/chat/completions").at(-1);
          assert(send, "the request must reach the local gateway");
          // On a bili plugin lane the relay-affinity rule is drop only when the
          // operator says disabled: auto and enabled both stamp a key (the
          // upstream OpenAI-hostname rule governs lanes without our header).
          if (routing === "disabled") assert.equal(send.body.prompt_cache_key, undefined, "disabled routing must not add a key");
          else assert.equal(typeof send.body.prompt_cache_key, "string", routing + " routing must stamp the key");
        } finally { await stopProxy(run, true); }
      }
    } finally { await startProxy(previousContext); }
  });
  await check("real plugin compression creates a retrievable block", async () => {
    const refs = parentSnap.orderedMessages.filter(x => x.ref); firstRef = refs[0].ref; firstRaw = parentSnap.messages.find(x => x.ref === firstRef)?.text;
    const result = await tool(parentCid, "compress", { content: JSON.stringify([{ startId: firstRef, endId: refs[5].ref, summary: SUMMARY }]) }, { toolCallId: "plugin_e2e_compress" });
    assert.equal(result.status, 200, result.text); assert.equal(result.body.outcome, "applied", result.text); assert(result.body.blocksCreated > 0, result.text);
    const saved = await detail(parentSnap.sessionId); const block = saved.blockDetails.find(x => x.active && x.summary?.includes(SUMMARY)); assert(block, JSON.stringify(saved.blockDetails)); blockId = block.blockId;
    coveredLabels = block.directMessageRefs.flatMap(ref => { const text = parentSnap.messages.find(m => m.ref === ref)?.text ?? ""; return text.match(/ORIGINAL_(?:USER|ASSISTANT)_\d+/g) ?? []; });
    assert(coveredLabels.length >= 6, "the lifecycle fixture must actually cover six original passages"); assert.equal(typeof firstRaw, "string"); assert(firstRaw.length > 60);
    const original = await json(active.port, `/__bili/sessions/${encodeURIComponent(parentSnap.sessionId)}/block-content?blockId=${encodeURIComponent(blockId)}&view=full`); assert.equal(original.status, 200, original.text); assert.match(original.text, /ORIGINAL_(?:USER|ASSISTANT)_/);
  });
  messages.push({ role: "assistant", content: "MOCK_PARENT_ACK" }, { role: "user", content: "PARENT_CONTINUE: continue after compression." });
  await check("continuation sends the compressed snapshot to the real local gateway", async () => {
    const result = await chat(parentCid, messages); assert.equal(result.status, 200, result.text); parentRequest = gateway.http.at(-1);
    assert(parentRequest.decoded.includes(SUMMARY), parentRequest.decoded.toString().slice(-4000)); assert(parentRequest.decoded.includes("PARENT_CONTINUE"));
    const beforeMarkers = (normalBody.toString().match(/ORIGINAL_(?:USER|ASSISTANT)_\d+/g) ?? []).length;
    const afterMarkers = (parentRequest.decoded.toString().match(/ORIGINAL_(?:USER|ASSISTANT)_\d+/g) ?? []).length;
    assert(afterMarkers < beforeMarkers, `covered originals must leave the wire view (${beforeMarkers} -> ${afterMarkers}; bytes ${normalBody.length} -> ${parentRequest.decoded.length})`); parentSnap = await snapshot(parentCid);
  });

  await check("B10 the shadow lane watches the live session and can be switched off", async () => {
    // The shadow lane rebuilds the view next to the legacy outbound path and
    // only reports mechanical mismatches. It is the fallback when the live
    // snapshotRender feature is off, and it only engages once the session has an
    // active block, so this runs after the continuation turn above with the
    // live render explicitly off.
    const offRollout = { ...baseConfiguration.rollout, features: { ...(baseConfiguration.rollout?.features ?? {}), snapshotRender: false } };
    await applyConfiguration({ ...baseConfiguration, snapshot: { shadow: true }, rollout: offRollout });
    const watchedTurn = await chat(parentCid, messages);
    assert.equal(watchedTurn.status, 200, watchedTurn.text);
    const status = await json(active.port, "/__bili/status");
    assert.equal(status.status, 200, status.text);
    assert.equal(status.body.snapshotShadow.enabled, true, "the shadow lane is on by default");
    const watched = await eventually(async () => {
      const polled = await json(active.port, "/__bili/status");
      return polled.body.snapshotShadow.watching >= 1 && polled.body.snapshotShadow.errors === 0 ? polled.body.snapshotShadow : undefined;
    }, "the shadow lane must watch the live session without mismatches");
    assert.equal(watched.errors, 0, "the shadow lane must not report mismatches: " + JSON.stringify(watched));
    assert(!proxyLog().includes("[snapshot-shadow]"), "no shadow warning may appear in the log");
    await applyConfiguration({ ...baseConfiguration, snapshot: { shadow: false }, rollout: offRollout });
    const turned = await chat("e2e-shadow-off", [{ role: "user", content: "SHADOW_LANE_OFF" }]);
    assert.equal(turned.status, 200, turned.text);
    const off = await json(active.port, "/__bili/status");
    assert.equal(off.body.snapshotShadow.enabled, false, "an explicit off must disable the shadow lane");
    await applyConfiguration(baseConfiguration);
    // The watched turn advanced the parent revision; the fork below forks the
    // live parent, so re-read it instead of comparing against a stale snapshot.
    parentSnap = await snapshot(parentCid);
  });

  await check("explicit fork inherits compression, refs and the actual parent cache key", async () => {
    forkRequest = { protocolVersion: parentSnap.protocolVersion, parentConversationId: parentCid, childConversationId: childCid, parentRevision: parentSnap.parentRevision, branchPoint: { messageCount: parentSnap.orderedMessages.length, orderHash: parentSnap.orderHash }, orderedMessages: parentSnap.orderedMessages, idempotencyKey: "e2e-fork-inheritance" };
    const fork = await json(active.port, "/__bili/plugin/fork", forkRequest); assert.equal(fork.status, 201, fork.text); assert.equal(fork.body.ok, true);
    const replay = await json(active.port, "/__bili/plugin/fork", forkRequest); assert.equal(replay.status, 200, replay.text); assert.equal(replay.body.replayed, true);
    const conflict = await json(active.port, "/__bili/plugin/fork", { ...forkRequest, idempotencyKey: "different-request" }); assert.equal(conflict.status, 409, conflict.text);
    const before = await snapshot(childCid); assert.deepEqual(before.orderedMessages.slice(0, parentSnap.orderedMessages.length), parentSnap.orderedMessages);
    currentChildMessages = [...messages, { role: "assistant", content: "MOCK_PARENT_REPLY" }, { role: "user", content: "CHILD_FIRST: keep the inherited summary." }];
    const result = await chat(childCid, currentChildMessages); assert.equal(result.status, 200, result.text);
    const forwarded = gateway.http.at(-1); assert(forwarded.decoded.includes(SUMMARY)); assert(forwarded.decoded.includes("CHILD_FIRST")); assert.equal(forwarded.body.prompt_cache_key, parentRequest.body.prompt_cache_key); childSnap = await snapshot(childCid);
  });
  await check("gzip and br compress the final folded body and expose matching receipts", async () => {
    for (const encoding of ["gzip", "br"]) {
      const rid = randomUUID(), result = await chat(parentCid, messages, encoding, rid); assert.equal(result.status, 200, result.text);
      const forwarded = gateway.http.at(-1); assert.equal(forwarded.headers["content-encoding"], encoding); assert.equal(Number(forwarded.headers["content-length"]), forwarded.wire.length); assert(forwarded.decoded.includes(SUMMARY));
      assert.equal(forwarded.headers["x-accel-compress"], undefined); assert.equal(forwarded.headers["x-accel-rid"], undefined);
      const records = await json(active.port, "/__bili/encode-stats?rid=" + rid); assert.equal(records.status, 200); assert.equal(records.body.records.length, 1, records.text);
      const receipt = records.body.records[0]; assert.equal(receipt.encoding, encoding); assert.equal(receipt.origBytes, forwarded.decoded.length); assert.equal(receipt.wireBytes, forwarded.wire.length); assert(receipt.wireBytes < receipt.origBytes * 0.95);
    }
  });
  await check("restart replaces the real process and cold-loads fork blocks and original refs", async () => {
    const replica = await json(active.port, "/__bili/replicas", { sessionId: parentSnap.sessionId, label: "e2e persistence checkpoint" }); assert.equal(replica.status, 201, replica.text);
    if (hasKvMigration) assertLegacyUnchanged(assert, legacy);
    const before = active.health; await stopProxy(active, true); const after = await startProxy(); assert.notEqual(after.health.instanceId, before.instanceId); assert.notEqual(after.health.pid, before.pid);
    const coldParent = await snapshot(parentCid), coldChild = await snapshot(childCid); assert.equal(coldParent.sessionId, parentSnap.sessionId); assert.equal(coldChild.sessionId, childSnap.sessionId); assert.deepEqual(coldParent.orderedMessages, parentSnap.orderedMessages);
    const original = await json(active.port, `/__bili/sessions/${encodeURIComponent(parentSnap.sessionId)}/message?ref=${encodeURIComponent(firstRef)}`); assert.equal(original.status, 200, original.text); assert(original.text.includes(firstRaw.slice(0, 60)), original.text);
    const childBlocks = (await detail(childSnap.sessionId)).blockDetails; assert(childBlocks.some(x => x.blockId === blockId && x.active && x.summary?.includes(SUMMARY)));
    currentParentMessages = [...messages, { role: "assistant", content: "MOCK_COLD_ACK" }, { role: "user", content: "PARENT_COLD_CONTINUE" }];
    const result = await chat(parentCid, currentParentMessages); assert.equal(result.status, 200, result.text); assert(gateway.http.at(-1).decoded.includes(SUMMARY));
  });
  const enabledBlockConfiguration = { ...baseConfiguration, compress: { ...baseConfiguration.compress, blockOps: { enabled: true } } };
  await applyConfiguration(enabledBlockConfiguration); const availableTools = await manifestToolNames();
  if (hasBlockLifecycle) await check("retired blocks invalidate old pinned views and remain retrievable before restoration", async () => {
    assert(lifecycleTools.every(name => availableTools.includes(name)), "a candidate implementing lifecycle must expose all three tools after explicit enable; missing tools are a failure, not an unsupported capability");
    // The plugin executor uses this session's last wire-resolved config. A new
    // real prepare adopts the enabled setting and leaves a pinned old view to
    // invalidate; a disabled acknowledgement is not a successful operation.
    const enabled = await chat(parentCid, currentParentMessages); assert.equal(enabled.status, 200, enabled.text); assert(gateway.http.at(-1).decoded.includes(SUMMARY));
    const retired = await tool(parentCid, "acp_retire", { blockId }); assert.equal(retired.status, 200, retired.text); assert(retired.body.result.startsWith("[acp_retire:"), retired.text); assert(retired.body.result.includes(blockId + " retired"), retired.text); assert(!retired.body.result.includes("FAILED"), retired.text);
    const result = await chat(parentCid, currentParentMessages); assert.equal(result.status, 200, result.text); const wire = gateway.http.at(-1).decoded.toString(); assert(!wire.includes(SUMMARY), "old pinned summary must not survive retirement");
    for (const label of coveredLabels) assert(!wire.includes(label), "retirement must not resurrect covered original " + label);
    const original = await tool(parentCid, "decompress", { blockId, full: true }); assert.equal(original.status, 200, original.text); assert.match(original.body.result, /ORIGINAL_(?:USER|ASSISTANT)_/);
    const restored = await tool(parentCid, "acp_restore", { blockId }); assert.equal(restored.status, 200, restored.text); assert(restored.body.result.startsWith("[acp_restore:"), restored.text); assert(restored.body.result.includes(blockId + " restored"), restored.text); assert(!restored.body.result.includes("FAILED"), restored.text);
    const continued = await chat(parentCid, currentParentMessages); assert.equal(continued.status, 200, continued.text); assert(gateway.http.at(-1).decoded.includes(SUMMARY), "restoration must replace the retired wire view with the active summary");
    const rewrittenSummary = SUMMARY.replace("ALPHA", "BETA");
    const rewritten = await tool(parentCid, "acp_rewrite", { blockId, summary: rewrittenSummary }); assert.equal(rewritten.status, 200, rewritten.text); assert(!rewritten.body.result.includes("FAILED"), rewritten.text);
    const changed = await chat(parentCid, currentParentMessages); assert.equal(changed.status, 200, changed.text); const final = gateway.http.at(-1).decoded.toString(); assert(final.includes(rewrittenSummary)); assert(!final.includes(SUMMARY), "an old view must not freeze the previous summary after rewrite");
    await applyConfiguration({ ...baseConfiguration, compress: { ...baseConfiguration.compress, blockOps: { enabled: false } } });
    const disabledNames = await manifestToolNames(); for (const name of lifecycleTools) assert(!disabledNames.includes(name), "disabled lifecycle tool must disappear: " + name);
    const refreshed = await chat(parentCid, currentParentMessages); assert.equal(refreshed.status, 200, refreshed.text);
    const disabledRetire = await tool(parentCid, "acp_retire", { blockId }); assert.equal(disabledRetire.status, 200, disabledRetire.text); assert.match(disabledRetire.body.result, /not enabled/);
    assert((await detail(parentSnap.sessionId)).blockDetails.some(block => block.blockId === blockId && block.active && block.summary === rewrittenSummary), "disabled tools must not mutate the active block");
  }); else skip("block lifecycle", "candidate does not expose the opt-in retire/restore tools");
  if (hasKvMigration) await check("cold startup honors fresher SQLite conversation routing over legacy files", async () => {
    await stopProxy(active, true);
    database(sessions, db => { const row = db.prepare("SELECT value_json FROM kv_store WHERE namespace = ? AND key = ?").get("plugin-conversations", "table"); const table = JSON.parse(row.value_json); table["e2e-legacy-alias"] = { sessionId: childSnap.sessionId, lastSeen: Date.now() + 10000 }; db.prepare("UPDATE kv_store SET value_json = ?, updated_at = ? WHERE namespace = ? AND key = ?").run(JSON.stringify(table), Date.now(), "plugin-conversations", "table"); }, false);
    await startProxy(); const fromKv = await snapshot("e2e-legacy-alias"); assert.equal(fromKv.sessionId, childSnap.sessionId, "cold plugin lookup must follow the fresher KV alias without a model rebind"); assertLegacyUnchanged(assert, legacy);
    const kv = readKv(sessions); assert(kv["prefix-affinity/v1"].entries.some(x => x.sessionId === "e2e-legacy-affinity"));
  });
  if (candidate.includes("codex-responses-ws")) await check("a real Codex Responses WebSocket frame crosses the candidate proxy and local gateway", async () => {
    const count = gateway.ws.length;
    const client = await openSocket(`ws://127.0.0.1:${active.port}/bili/${gateway.origin}/backend-api/codex/responses`, { "session-id": "e2e-codex-ws", "user-agent": "codex_cli_rs/e2e", authorization: "Bearer local-e2e-only" });
    const events = await wsExchange(client, wsBody([{ role: "user", content: "CODEX_WS_FIRST: acknowledge the real local WebSocket path." }]));
    assert(events.some(event => event.type === "response.completed")); assert(gateway.ws.length > count); assert(gateway.ws.at(-1).raw.includes("CODEX_WS_FIRST")); assert.equal(gateway.ws.at(-1).headers["session-id"], "e2e-codex-ws");
    client.close(); client.terminate(); clients.delete(client);
  }); else skip("Codex Responses WS bridge", "candidate does not contain the Codex WS codec");
  if (nativeCandidate.includes("installDshIntercepts")) await check(nativeCheckName, nativeWsChecks); else skip("native WS fork and cached connection identity", "candidate predates installDshIntercepts and its frame-preparation wrapper");
  await check("a one-shot SQLite transcript read miss recovers after the real queued save without double-counting the model request", async () => {
    const forwardedBefore = gateway.http.length;
    await stopProxy(active, true);
    const before = database(sessions, db => {
      const session = db.prepare("SELECT stats_json FROM sessions WHERE session_id = ?").get(childSnap.sessionId); const count = JSON.parse(session.stats_json).requests;
      const rows = db.prepare("SELECT seq, msg_id, content_hash FROM messages WHERE session_id = ? AND ref = ?").all(childSnap.sessionId, firstRef); assert.equal(rows.length, 1);
      return { rows, count };
    });
    await startProxy(); const logStart = proxyLog().length;
    writeFileSync(sqliteFault, JSON.stringify({ sessionId: childSnap.sessionId, remaining: 1, fired: 0 }));
    let recovered;
    try { recovered = await chat(childCid, [...currentChildMessages, { role: "assistant", content: "MOCK_RECOVERY_ACK" }, { role: "user", content: "CHILD_RECOVERY_CONTINUE" }]); assert.equal(JSON.parse(readFileSync(sqliteFault, "utf8")).fired, 1, "the one-shot fault must hit the actual candidate transcript renderer"); }
    finally { rmSync(sqliteFault, { force: true }); }
    assert.equal(recovered.status, 200, recovered.text); const recoveredDetail = await detail(childSnap.sessionId); assert(gateway.http.at(-1).decoded.includes(SUMMARY), "recovery wire must retain the active summary; block details=" + JSON.stringify(recoveredDetail.blockDetails) + "\n" + proxyLog().slice(-5000)); assert(gateway.http.at(-1).decoded.includes("CHILD_RECOVERY_CONTINUE"));
    const recoveryLines = await eventually(() => { const lines = proxyLog().slice(logStart).split(/\r?\n/).filter(line => line.includes("[snapshot-recovery]") && line.includes(childSnap.sessionId)); return lines.length ? lines : false; }, "real snapshot recovery log"); assert.equal(recoveryLines.length, 1, "one bounded recovery must run"); assert.match(recoveryLines[0], /re-prepared once.*rendered=true/);
    assert.equal(gateway.http.length, forwardedBefore + 1, "one client request must make exactly one real model send after recovery");
    assert.deepEqual(database(sessions, db => db.prepare("SELECT seq, msg_id, content_hash FROM messages WHERE session_id = ? AND ref = ?").all(childSnap.sessionId, firstRef)), before.rows, "the fault must preserve original SQLite content and stable refs");
    const original = await json(active.port, `/__bili/sessions/${encodeURIComponent(childSnap.sessionId)}/message?ref=${encodeURIComponent(firstRef)}`); assert.equal(original.status, 200); assert(original.text.includes(firstRaw.slice(0, 60)));
    // Compare actual persisted stats after the real graceful flush; public
    // snapshot payload shapes differ across upstream and patched builds.
    await stopProxy(active, true);
    const afterRequests = database(sessions, db => JSON.parse(db.prepare("SELECT stats_json FROM sessions WHERE session_id = ?").get(childSnap.sessionId).stats_json).requests);
    assert.equal(afterRequests, before.count + 1, "re-preparation must not count a second persisted model request");
    await startProxy();
  });
  await check("repeated connection failures remain Chinese 502 and healthy retry succeeds", async () => {
    // Every retry has to reach the upstream: a local circuit breaker would also
    // answer 502 with Chinese text, so the send count is the discriminator.
    const failureStart = gateway.http.length;
    for (let i = 0; i < 4; i++) {
      const result = await chat("e2e-failure", [{ role: "user", content: "local reset retry " + i }], "off", randomUUID(), { path: "/fail-reset/v1/chat/completions" });
      assert.equal(result.status, 502, result.text); const error = modelError(result); assert.match(error.message ?? "", /[\u4e00-\u9fff]/, result.text); assert(!/(acp-proxy failure|circuit open)/i.test(error.message ?? "")); assert.equal(result.headers["retry-after"], undefined); assert(error.detail || error.upstreamFailure, result.text);
    }
    // The proxy's bounded transparent replay may send more than one request per
    // attempt; a local circuit breaker is what would send fewer than four.
    const failForwards = gateway.http.slice(failureStart).filter(record => String(record.path).includes("fail-reset"));
    assert(failForwards.length >= 4, `each failing attempt must reach the upstream; saw ${failForwards.length} forwards`);
    const result = await chat("e2e-failure", [{ role: "user", content: "retry using the healthy local gateway" }]); assert.equal(result.status, 200, result.text);
  });

  // An empty terminal turn is the degenerate shape the retry exists for: the
  // upstream streams thinking and a clean stop, but no visible text and no tool
  // call. One bounded re-send with the continuation nudge is allowed; a second
  // degenerate answer must surface as an in-band stream error, never a loop.
  await check("an empty terminal turn is retried once with the continuation nudge", async () => {
    const mark = proxyLog().length;
    const plan = gateway.planPath("/v1/chat/completions", [{ kind: "empty" }]);
    const start = gateway.http.length;
    let result;
    try { result = await chat("e2e-empty-turn", [{ role: "user", content: "EMPTY_TURN_RETRY reach a conclusion" }], "off", randomUUID(), { stream: true }); }
    finally { plan.cancel(); }
    assert.equal(result.status, 200, result.text);
    const forwards = gateway.http.slice(start);
    assert.equal(forwards.length, 2, "one empty turn must cost exactly one bounded retry: " + result.text);
    const nudge = "Your previous response ended without a tool call. Continue now";
    assert(!JSON.stringify(forwards[0].body.messages).includes(nudge), "the first send must be the client's own turn");
    assert(JSON.stringify(forwards[1].body.messages).includes(nudge), "the retry must carry the continuation nudge");
    assert(result.text.includes("MOCK_REPLY_"), "the retried turn's visible answer must reach the client: " + result.text);
    assert(!result.text.includes('"stream_error"'), "a recovered degenerate turn must not surface an in-band error: " + result.text);
    const retried = proxyLog().slice(mark).split(/\r?\n/).filter(line => line.includes("[plugin] degenerate terminal turn (no usable output); retrying once with a continuation nudge"));
    assert.equal(retried.length, 1, "exactly one retry must be logged:\n" + proxyLog().slice(mark));
  });
  await check("a repeatedly empty turn stops after one bounded retry and reports the degeneration in-band", async () => {
    const mark = proxyLog().length;
    const plan = gateway.planPath("/v1/chat/completions", [{ kind: "empty" }, { kind: "empty" }]);
    const start = gateway.http.length;
    let result;
    try { result = await chat("e2e-empty-turn-stuck", [{ role: "user", content: "EMPTY_TURN_STUCK reach a conclusion" }], "off", randomUUID(), { stream: true }); }
    finally { plan.cancel(); }
    assert.equal(result.status, 200, result.text);
    assert.equal(gateway.http.length - start, 2, "a second degenerate turn must not trigger another send: " + result.text);
    assert(result.text.includes('"stream_error"'), "the stuck turn must surface an in-band stream error: " + result.text);
    assert(result.text.includes("the turn degenerated again after the continuation nudge"), "the error must name the spent continuation nudge: " + result.text);
    const message = /"message":"([^"]+)"/.exec(result.text);
    assert(message && /[\u4e00-\u9fff]/.test(message[1]), "the client-visible error must stay in Chinese: " + result.text);
    const gaveUp = proxyLog().slice(mark).split(/\r?\n/).filter(line => line.includes("degenerate terminal turn again after 1 continuation nudge"));
    assert.equal(gaveUp.length, 1, "the give-up must be logged once:\n" + proxyLog().slice(mark));
  });
  await check("an estimate-only overflow forwards once at #7537, while the side guard still refuses 413 locally", async () => {
    const start = gateway.http.length;
    // #7537 moved the size verdict upstream: the local estimate no longer refuses.
    // One forward, no fold ladder, and the upstream's own answer decides.
    const result = await chat("e2e-oversized", [{ role: "system", content: "irreducible system ".repeat(500) }, { role: "user", content: "tiny window" }], "off", randomUUID(), { model: "mock-tiny", headers: { "x-bili-plugin-model": "mock-tiny", "x-bili-plugin-context-window": "128", "x-bili-plugin-max-output": "16" } });
    assert.equal(result.status, 200, result.text);
    assert.equal(gateway.http.length, start + 1, "an estimate-only overflow must reach the upstream exactly once");
    assert.equal(result.headers["retry-after"], undefined);
    const headers = { ...pluginHeaders("e2e-side-request-oversized"), "x-bili-plugin-model": "mock-side", "x-bili-plugin-context-window": "1024", "x-bili-plugin-max-output": "128" };
    delete headers["x-bili-plugin-agent"];
    const side = { model: "mock-side", max_tokens: 128, stream: false, messages: [] };
    for (let i = 0; i < 4; i++) side.messages.push({ role: i % 2 ? "assistant" : "user", content: `SIDE_HISTORY_${i}: ` + "s".repeat(2048) });
    side.messages.push({ role: "user", content: "SIDE_TITLE_REQUEST: derive a brief label from the prior history." });
    assert.equal(side.tools, undefined);
    const refusal = await json(active.port, `/bili/${gateway.origin}/v1/chat/completions`, side, headers), sideError = refusal.body.error;
    assert.equal(refusal.status, 413, refusal.text); assert.equal(refusal.headers["retry-after"], undefined); assert.equal(sideError?.type, "server_error"); assert.equal(sideError.code, "side_request_payload_too_large"); assert.equal(sideError.retryable, false);
    assert.match(sideError.message, /[\u4e00-\u9fff]/); assert(sideError.message.length <= 64);
    const original = /^side request payload ~(\d+) tokens reaches the effective context window (\d+) \(model=mock-side\); NOT forwarded — side requests bypass compression by design \(#388\)\. Shrink the conversation or raise the model's context window\.$/.exec(sideError.detail);
    assert(original, "the actual side guard must preserve the complete original detail: " + refusal.text); assert(Number(original[1]) > Number(original[2])); assert(Number(original[2]) > 0 && Number(original[2]) <= 1024);
    assert.equal(gateway.http.length, start + 1, "side-request rejection must add no model sends");
    console.log(`  side request evidence: no tools, max_tokens=128, estimate=${original[1]}, effective window=${original[2]}, HTTP413 and zero model sends`);
  });
  await imageRetirementChecks();
  await ingressChecks();
  await wsIngressChecks();
  await clientCloseChecks();
  if (hasKvMigration) await storageChecks(); else skip("isolated legacy, shadow and full storage mode fallbacks", "candidate predates the unified KV carriers");
  }
  // A skipped block is a check that did not run: the suite asserts it covered
  // every capability instead of counting the skips and exiting green.
  assert.deepEqual(skipped.map(entry => entry.name), [], "every E2E capability must be exercised, not skipped");
  assert.deepEqual(gateway.errors, []);
  assert.equal(createHash("sha256").update(readBiliBuild(entry, "utf8")).digest("hex"), candidateHash, "candidate build changed during the E2E run");
  if (nativeHash) assert.equal(createHash("sha256").update(readFileSync(nativeEntry)).digest("hex"), nativeHash, "candidate native bundle changed during the E2E run");
  assert(!existsSync(egressLog) || readFileSync(egressLog, "utf8") === "", "external egress was attempted; test guard withheld it");
  console.log(`e2e mock ${nativeOnly ? "native-only " : storageOnly ? "storage-only " : forkOnly ? "fork-only " : imagesOnly ? "images-only " : ""}checks passed (${checks.length}); skipped=${skipped.length}; gateway HTTP=${gateway.http.length} WS=${gateway.ws.length}`);
} catch (error) {
  console.error(`e2e mock FAILED after ${checks.length} checks: ${error.stack ?? error}`);
  if (active) console.error("candidate log tail:\n" + active.stderr.slice(-16000));
  const logs = [...new Set([...processes].map(run => run.context.privateLog))];
  for (const path of logs) if (existsSync(path)) console.error("isolated private log tail (" + path + "):\n" + readFileSync(path, "utf8").slice(-16000));
  process.exitCode = 1;
} finally {
  for (const client of clients) { try { client.close(); client.terminate?.(); } catch {} }
  for (const run of auxiliary) { try { await stopAuxiliary(run); } catch (error) { console.error("native child cleanup failed:", error); process.exitCode = 1; } }
  for (const run of processes) { try { await stopProxy(run); } catch (error) { console.error("cleanup failed:", error); process.exitCode = 1; } }
  try { if (gateway) await gateway.close(); }
  catch (error) { console.error("gateway cleanup failed:", error); process.exitCode = 1; }
  finally { rmSync(root, { recursive: true, force: true }); }
  console.log("e2e mock cleanup: candidate children exited, localhost sockets closed, isolated files removed");
}
