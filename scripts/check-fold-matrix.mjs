#!/usr/bin/env node
// Fold matrix E2E: a real candidate proxy in front of a loopback mock gateway,
// driven the way the desktop client drives it (the whole transcript is re-sent
// every turn). Every assertion is made on the OpenAI Chat messages the mock
// gateway actually received, not on an internal view.
//
//   node scripts/check-fold-matrix.mjs                     # candidate must pass
//   node scripts/check-fold-matrix.mjs --bili <0.8.2 dist> # negative control: the
//                                                          # stored-summary core
//                                                          # scenario must fail
//   node scripts/check-fold-matrix.mjs --bili <pkg|dist/index.js> --keep
//
// Scenarios: (1) two folded rounds with persisted acp_summary_bN rows in the
// database tail; (2) fastpath continuation immediately after the fold vs a
// request made after persistence; (3) fork with a folded parent and a stored
// tail summary; (4) a streaming request aborted mid-stream after the fold and
// then re-sent; (5) proxy restart after the fold; (6) a duplicate summary id
// injected before the anchor (a) and after the anchor/old tool pair (b); the
// client-tail variant (c) cannot be produced over the public HTTP lane because
// "acp_summary_" is a reserved biliMsgIds prefix, so it stays covered by
// check-views.mjs; (7) two blocks from one compress call plus a second compress
// on the remaining range, then retirement of the first block; (8) pure append
// rounds plus a client edit/delete of history.
//
// Gaps: the real upstream cache-hit rate is not observable here; a replayed
// gateway only proves the byte prefix. tailStart is not exposed on the wire, so
// the matrix asserts its observable equivalent (the filtered tail begins at the
// first appended client message, with byte-stable prefix and message counts)
// rather than reading snapshotRenderTailStart directly. The WS delta lane and
// native image payloads are out of scope.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer, request } from "node:http";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { startGateway } from "./fixtures/e2e-mock/gateway.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const argv = process.argv.slice(2);
let bili = join(repo, "vendor/billion-context");
let expect = "pass";
let keep = false;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--bili" && argv[i + 1]) bili = resolve(argv[++i]);
  else if (argv[i] === "--expect" && argv[i + 1]) expect = argv[++i];
  else if (argv[i] === "--keep") keep = true;
  else if (argv[i] === "--help") {
    console.log("usage: node scripts/check-fold-matrix.mjs [--bili <package|dist/index.js>] [--expect pass|regressed] [--keep]");
    process.exit(0);
  } else throw new Error("unknown argument: " + argv[i]);
}
assert(expect === "pass" || expect === "regressed", "--expect must be pass or regressed");
const entry = bili.endsWith(".js") ? bili : join(bili, "dist/index.js");
assert(existsSync(entry), "candidate not found: " + entry);
const candidateVersion = (() => {
  try { return JSON.parse(readFileSync(join(resolve(entry, "../.."), "package.json"), "utf8")).version; } catch { return "unknown"; }
})();

const root = mkdtempSync(join(tmpdir(), "bili-fold-matrix-"));
const home = join(root, "home"), state = join(root, "state"), cache = join(root, "cache"), configHome = join(root, "config"), data = join(root, "data"), temporary = join(root, "tmp"), sessions = join(data, "billion-context/sessions");
for (const dir of [home, state, cache, configHome, data, temporary, sessions, join(cache, "billion-context"), join(state, "billion-context")]) mkdirSync(dir, { recursive: true });
const configFile = join(configHome, "billion-context.json");
const proxyLogPath = join(state, "billion-context/bili.log");
const proxyLog = () => existsSync(proxyLogPath) ? readFileSync(proxyLogPath, "utf8") : "";
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:BILI_|BILLION_CONTEXT_|ACP_|DSH_|CODEX_|OPENAI_|ANTHROPIC_|NODE_OPTIONS$|NODE_TEST_CONTEXT$|PORT$|HOME$|USERPROFILE$|XDG_|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$)/i.test(key)));
Object.assign(env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: state, XDG_CACHE_HOME: cache, XDG_DATA_HOME: data, TEMP: temporary, TMP: temporary, TMPDIR: temporary,
  BILI_CONFIG_FILE: configFile, BILI_SESSIONS_DIR: sessions, BILI_PERSIST_TAIL_TOKENS: "200",
  BILI_STORAGE_UNIFIED: "full", BILI_STORAGE_JSON_WRITER: "off", BILI_SQLITE_AUTO_DOWNLOAD: "0",
  ACP_AUTO_UPDATE: "0", BILI_ADVISORY_CHECK: "0", BILI_RELEASE_NOTES_CHECK: "0", BILI_MITM: "0", BILI_SESSION_GC: "0",
  BILI_PLUGIN_SNAPSHOT: "1", BILI_UPSTREAM_TIMEOUT_MS: "5000", BILI_UPSTREAM_FIRST_BYTE_MS: "5000", NO_PROXY: "*" });
writeFileSync(join(cache, "billion-context/models-dev.json"), JSON.stringify({ models: { "openai/mock-model": 1000000 }, costs: { "openai/mock-model": { input: 1, output: 1 } } }));

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const json = (port, path, body, headers = {}, method = body === undefined ? "GET" : "POST") => new Promise((resolve, reject) => {
  const bytes = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  const req = request({ hostname: "127.0.0.1", port, path, method, agent: false, timeout: 12000, headers: { connection: "close", ...(bytes ? { "content-type": "application/json", "content-length": bytes.length } : {}), ...headers } }, res => {
    const chunks = [];
    res.on("data", chunk => chunks.push(chunk));
    res.once("error", reject);
    res.once("aborted", () => reject(new Error("response aborted: " + path)));
    res.once("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let parsed;
      try { parsed = JSON.parse(text); } catch { parsed = text; }
      resolve({ status: res.statusCode, headers: res.headers, body: parsed, text });
    });
  });
  req.once("timeout", () => req.destroy(new Error("request timed out: " + path)));
  req.once("error", reject);
  req.end(bytes);
});
async function eventually(fn, label, timeout = 15000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { const result = await fn(); if (result) return result; } catch (error) { last = error; }
    await pause(50);
  }
  throw new Error("timed out: " + label + (last ? " (" + last.message + ")" : ""));
}
async function reservePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

const gateway = await startGateway();
const configuration = {
  upstream: gateway.origin, upstreamProxyMode: "direct", autoUpdate: false, advisoryCheck: false, releaseNotesCheck: false,
  remoteAnnouncementsUrl: gateway.origin + "/announcements", mitm: { enabled: false }, modelContextLimit: 4000,
  storage: { unified: "full", jsonWriter: "off", sqliteAutoDownload: false },
  rollout: { installId: "fold-matrix-install", features: { snapshotRender: true, snapshotRenderShadow: false, pluginLaneServerHistory: true } },
  compress: { preserveRecentMessages: 2, preserveRecentTokens: 0, minCompressRangeChars: 1, minSummaryLength: 1, maxSummaryLength: 2000, requireNudge: false, requireRecommendation: false, blockOps: { enabled: true } },
  providers: { [gateway.origin]: { models: { "mock-model": { context: 4000, output: 512 } }, calibration: { disabled: true } } },
};
writeFileSync(configFile, JSON.stringify(configuration, null, 2));

const guard = pathToFileURL(join(repo, "scripts/fixtures/e2e-mock/loopback-guard.mjs")).href;
let proxy;
let health1, health2;
async function startProxy() {
  const port = await reservePort();
  const child = spawn(process.execPath, ["--import", guard, entry, "start", "--host", "127.0.0.1", "--port", String(port), "--config", configFile, "--no-auto-update"], { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const run = { child, port, stdout: "", stderr: "", exit: null };
  child.stdout.on("data", chunk => { run.stdout = (run.stdout + chunk).slice(-40000); });
  child.stderr.on("data", chunk => { run.stderr = (run.stderr + chunk).slice(-40000); });
  run.exited = new Promise(resolve => {
    child.once("error", error => { run.exit = { code: null, error: error.message }; resolve(run.exit); });
    child.once("exit", (code, signal) => { run.exit = { code, signal }; resolve(run.exit); });
  });
  try {
    run.health = await eventually(async () => {
      if (run.exit) throw new Error("candidate exited (" + JSON.stringify(run.exit) + "): " + run.stderr.slice(-6000));
      const result = await json(port, "/__bili/health");
      return result.status === 200 && result.body.ok === true && result.body.pid === child.pid && result.body.instanceId ? result.body : false;
    }, "candidate proxy ready");
  } catch (error) {
    child.kill("SIGKILL");
    throw new Error(error.message + "\n" + run.stderr.slice(-6000));
  }
  return run;
}
async function stopProxy(run) {
  if (!run || run.exit) return;
  try { await json(run.port, "/__bili/shutdown", {}); } catch { /* the kill path below owns this child */ }
  const timer = setTimeout(() => run.child.kill("SIGTERM"), 8000);
  await Promise.race([run.exited, pause(9000)]);
  clearTimeout(timer);
  if (!run.exit) { run.child.kill("SIGKILL"); await run.exited; }
}
const headers = cid => ({ "x-bili-plugin": "fold-matrix-e2e", "x-bili-plugin-conversation": cid, "x-bili-plugin-agent": "main", "x-bili-plugin-model": "mock-model", "x-bili-plugin-context-window": "4000", "x-accel-compress": "off", "x-accel-rid": randomUUID() });
const chatPath = () => "/bili/" + gateway.origin + "/v1/chat/completions";
const chat = (cid, messages, options = {}) => json(proxy.port, chatPath(), { model: "mock-model", max_tokens: 4096, stream: options.stream === true, messages }, headers(cid));
const snapshot = async cid => {
  const result = await json(proxy.port, "/__bili/plugin/snapshot?conversationId=" + encodeURIComponent(cid));
  assert.equal(result.status, 200, result.text);
  assert.equal(result.body.ok, true, result.text);
  return result.body;
};
const detail = async id => {
  const result = await json(proxy.port, "/__bili/sessions/" + encodeURIComponent(id) + "/detail");
  assert.equal(result.status, 200, result.text);
  return result.body;
};
const tool = (cid, name, args) => json(proxy.port, "/__bili/plugin/tool", { conversationId: cid, tool: name, args, nativeCaller: true, toolCallId: "fold_matrix_" + randomUUID() });
const compress = (cid, ranges) => tool(cid, "compress", { content: JSON.stringify(ranges) });
const forwarded = () => gateway.http.filter(record => record.path === "/v1/chat/completions");
function captured() {
  const record = forwarded().at(-1);
  assert(record, "the gateway must have forwarded a model request");
  const messages = record.body.messages;
  assert(record.decoded.toString("utf8").includes('"messages":' + JSON.stringify(messages)), "the captured messages must be the serialized wire messages");
  return { messages, bytes: record.decoded.length };
}
function summaryIndexes(messages, marker) {
  return messages.flatMap((message, index) => typeof message.content === "string" && message.content.includes(marker) ? [index] : []);
}
function placement(messages, marker, toolCallId) {
  const indexes = summaryIndexes(messages, marker);
  assert.equal(indexes.length, 1, "the folded request must carry exactly one summary (" + marker + "): " + JSON.stringify(indexes));
  const calls = messages.flatMap((message, index) => message.tool_calls?.some(call => call.id === toolCallId) ? [index] : []);
  const results = messages.flatMap((message, index) => message.role === "tool" && message.tool_call_id === toolCallId ? [index] : []);
  if (calls.length === 0 && results.length === 0) return { summaryIndex: indexes[0], callIndex: -1, resultIndex: -1 };
  assert.equal(calls.length, 1, "the retained tool call must stay on the wire");
  assert.equal(results.length, 1, "the retained tool result must stay on the wire");
  assert.equal(results[0], calls[0] + 1, "the retained tool call and result must stay adjacent");
  return { summaryIndex: indexes[0], callIndex: calls[0], resultIndex: results[0] };
}
const prefixIdentical = (messages, first) => messages.length >= first.length && JSON.stringify(messages.slice(0, first.length)) === JSON.stringify(first);
function roleIndex(messages, text) {
  const found = messages.flatMap((message, index) => typeof message.content === "string" && message.content.includes(text) ? [index] : []);
  assert.equal(found.length, 1, "expected exactly one message carrying " + text + ", got " + JSON.stringify(found));
  return found[0];
}

// --- isolated SQLite inspection / injection --------------------------------
function copyDb(label) {
  const target = join(root, "inspect-" + label + "-" + randomUUID());
  mkdirSync(target, { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) {
    const source = join(sessions, "index.db" + suffix);
    if (existsSync(source)) copyFileSync(source, join(target, "index.db" + suffix));
  }
  return { database: new DatabaseSync(join(target, "index.db")), close() { this.database.close(); } };
}
function inspectSession(sessionId) {
  const copy = copyDb("read");
  try {
    const row = copy.database.prepare("select tail_json from sessions where session_id = ?").get(sessionId);
    const rows = copy.database.prepare("select seq, msg_id, role, kind, retired_at from messages where session_id = ? order by seq").all(sessionId);
    const tail = row ? JSON.parse(row.tail_json ?? "{}") : {};
    return { tail, tailSeqs: tail.tailSeqs ?? [], rows, summaryRows: rows.filter(entry => String(entry.msg_id).startsWith("acp_summary_")) };
  } finally { copy.close(); }
}
function sha256(value) { return createHash("sha256").update(value).digest("hex"); }
function insertRow(database, sessionId, seq, message, tail) {
  const bytes = Buffer.from(JSON.stringify(message));
  const digest = sha256(bytes);
  database.prepare("INSERT OR REPLACE INTO content (hash, byte_len, refcount, bytes) VALUES (?, ?, 1, ?) ON CONFLICT(hash) DO UPDATE SET refcount = refcount + 1").run(digest, bytes.length, bytes);
  const { id, ...rest } = message;
  database.prepare("INSERT INTO messages (session_id, seq, msg_id, role, kind, content_hash, identity) VALUES (?, ?, ?, ?, ?, ?, ?)").run(sessionId, seq, id, rest.role, rest.contentType, digest, sha256(JSON.stringify(rest)));
  tail.tailSeqs.push(seq);
}
function injectStoredSummary(sessionId, summaryText, reply, options = {}) {
  const database = new DatabaseSync(join(sessions, "index.db"));
  database.exec("PRAGMA busy_timeout = 5000");
  try {
    database.exec("BEGIN IMMEDIATE");
    const last = database.prepare("SELECT max(seq) AS seq FROM messages WHERE session_id = ?").get(sessionId);
    assert(Number.isInteger(last.seq), "the session must have persisted history");
    const session = database.prepare("SELECT tail_json FROM sessions WHERE session_id = ?").get(sessionId);
    const tail = JSON.parse(session.tail_json);
    tail.tailSeqs = Array.isArray(tail.tailSeqs) ? tail.tailSeqs : [];
    const summary = { id: options.summaryId ?? ("acp_summary_" + options.blockId), role: "system", contentType: "text", text: summaryText };
    const overlap = { id: "fold-matrix-reply-" + randomUUID().slice(0, 8), role: reply.role ?? "assistant", contentType: "text", text: reply.content };
    insertRow(database, sessionId, last.seq + 1, summary, tail);
    insertRow(database, sessionId, last.seq + 2, overlap, tail);
    database.prepare("UPDATE sessions SET tail_json = ? WHERE session_id = ?").run(JSON.stringify(tail), sessionId);
    database.exec("COMMIT");
    return { summarySeq: last.seq + 1, overlapSeq: last.seq + 2 };
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch { /* the original error wins */ }
    throw error;
  } finally { database.close(); }
}
// Replace one covered message row with the same-id summary placeholder. This is
// the "duplicate before the anchor" position: the block loses that row, so the
// summary sits below the block's max covered seq and left of its anchor.
function rewriteCoveredRowAsSummary(sessionId, rawId, summaryId, summaryText) {
  const database = new DatabaseSync(join(sessions, "index.db"));
  database.exec("PRAGMA busy_timeout = 5000");
  try {
    database.exec("BEGIN IMMEDIATE");
    const row = database.prepare("SELECT seq FROM messages WHERE session_id = ? AND msg_id = ? AND retired_at IS NULL").get(sessionId, rawId);
    assert(row, "the covered row to rewrite must still be live: " + rawId);
    const message = { id: summaryId, role: "system", contentType: "text", text: summaryText };
    const bytes = Buffer.from(JSON.stringify(message));
    const digest = sha256(bytes);
    database.prepare("INSERT OR REPLACE INTO content (hash, byte_len, refcount, bytes) VALUES (?, ?, 1, ?)").run(digest, bytes.length, bytes);
    const { id, ...rest } = message;
    database.prepare("UPDATE messages SET msg_id = ?, role = ?, kind = ?, content_hash = ?, identity = ?, ref = NULL, ref_num = NULL, retired_at = NULL WHERE session_id = ? AND seq = ?")
      .run(id, rest.role, rest.contentType, digest, sha256(JSON.stringify(rest)), sessionId, row.seq);
    database.exec("COMMIT");
    return { seq: row.seq };
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch { /* the original error wins */ }
    throw error;
  } finally { database.close(); }
}

// --- scenario scaffolding ---------------------------------------------------
const scenarios = [];
const results = [];
function defineScenario(name, description, setup, verify, inject) {
  setup.scenarioName = name;
  scenarios.push({ name, description, setup, verify, inject, setupError: undefined, injectError: undefined, verifyError: undefined, evidence: {} });
}
function line(scenario, round, data) {
  const parts = ["SCENARIO " + (scenario?.scenarioName ?? scenario?.name ?? "?"), "round=" + round];
  if (data.summaryIndex !== undefined) parts.push("summaryIndex=" + data.summaryIndex);
  if (data.summaries !== undefined) parts.push("summaries=" + data.summaries);
  if (data.bytes !== undefined) parts.push("bytes=" + data.bytes);
  if (data.prefix !== undefined) parts.push("prefix=" + data.prefix);
  if (data.note) parts.push("note=" + data.note);
  console.log("  " + parts.join(" "));
}

// Scenario 1: fold, persist the same-id summary row in the DB tail, continue.
const S1 = { marker: "MATRIX_S1_SUMMARY_ALPHA", toolCall: "call_matrix_s1_keep", toolResult: "MATRIX_S1_KEEP_RESULT" };
function historyS1() {
  const history = [];
  for (let i = 0; i < 6; i++) history.push({ role: i % 2 === 0 ? "user" : "assistant", content: "MATRIX_S1_OLD_" + i + ": " + "matrix foldable body. ".repeat(12) });
  history.push({ role: "user", content: "MATRIX_S1_KEEP: run the tool." });
  history.push({ role: "assistant", content: null, tool_calls: [{ id: S1.toolCall, type: "function", function: { name: "lookup", arguments: "{}" } }] });
  history.push({ role: "tool", tool_call_id: S1.toolCall, content: S1.toolResult });
  history.push({ role: "user", content: "MATRIX_S1_SEED: acknowledge the stored history." });
  return history;
}
defineScenario("stored-summary-two-rounds", "DB tail carries acp_summary_bN rows; two folded rounds must keep one anchored summary and a byte-exact prefix", async () => {
  const cid = "matrix-stored-summary";
  const history = historyS1();
  const seed = await chat(cid, history);
  assert.equal(seed.status, 200, seed.text);
  const snap = await snapshot(cid);
  const refs = snap.orderedMessages.filter(message => message.ref);
  const fold = await compress(cid, [{ startId: refs[0].ref, endId: refs[5].ref, summary: S1.marker }]);
  assert.equal(fold.status, 200, fold.text);
  assert.equal(fold.body.outcome, "applied", fold.text);
  const blocks = (await detail(snap.sessionId)).blockDetails.filter(block => block.active);
  assert.equal(blocks.length, 1, "this fixture needs one active block");
  const firstInput = [...history, seed.body.choices[0].message, { role: "user", content: "MATRIX_S1_FIRST: continue after the fold." }];
  const first = await chat(cid, firstInput);
  assert.equal(first.status, 200, first.text);
  const firstCaptured = captured();
  const firstPlacement = placement(firstCaptured.messages, S1.marker, S1.toolCall);
  assert(firstPlacement.summaryIndex < firstPlacement.callIndex, "the first folded request must anchor the summary before the retained tool pair");
  Object.assign(S1, { cid, sessionId: snap.sessionId, blockId: blocks[0].blockId, firstInput, firstMessages: firstCaptured.messages, firstPlacement, firstBytes: firstCaptured.bytes, reply: first.body.choices[0].message });
  line(S1, 1, { summaryIndex: firstPlacement.summaryIndex, bytes: firstCaptured.bytes, prefix: "baseline" });
}, async () => {
  const stored = inspectSession(S1.sessionId);
  assert(stored.tailSeqs.includes(S1.injected.summarySeq), "the stored summary row must be part of the tail pointer");
  const liveSummaries = stored.rows.filter(row => row.msg_id === "acp_summary_" + S1.blockId && row.retired_at === null);
  assert(liveSummaries.length >= 1, "the injected summary row must be live");
  const secondInput = [...S1.firstInput, S1.reply, { role: "user", content: "MATRIX_S1_SECOND: continue after the stored row." }];
  const second = await chat(S1.cid, secondInput);
  assert.equal(second.status, 200, second.text);
  const secondCaptured = captured();
  const secondPlacement = placement(secondCaptured.messages, S1.marker, S1.toolCall);
  assert.equal(secondCaptured.messages.length, S1.firstMessages.length + 2, "the second round must append exactly two messages");
  const identical = prefixIdentical(secondCaptured.messages, S1.firstMessages);
  assert(identical, "the first folded request's serialized messages must be an exact prefix of the second");
  assert.equal(secondPlacement.summaryIndex, S1.firstPlacement.summaryIndex, "the stored summary must stay at the block anchor");
  assert.equal(secondPlacement.resultIndex, secondPlacement.callIndex + 1, "the retained tool pair must stay adjacent");
  S1.evidence = { secondMessages: secondCaptured.messages, secondPlacement, identical };
  line(S1, 2, { summaryIndex: secondPlacement.summaryIndex, bytes: secondCaptured.bytes, prefix: identical ? "identical" : "changed", note: "storedRows=" + liveSummaries.length + " tailSeqs=" + stored.tailSeqs.length });
}, async () => {
  S1.injected = injectStoredSummary(S1.sessionId, S1.firstMessages[S1.firstPlacement.summaryIndex].content, S1.reply, { summaryId: "acp_summary_" + S1.blockId });
});

// Scenario 2: fastpath (request immediately after the fold) vs delayed request.
const S2 = { marker: "MATRIX_S2_SUMMARY_BETA", toolCall: "call_matrix_s2_keep", toolResult: "MATRIX_S2_KEEP_RESULT" };
defineScenario("fastpath-vs-delayed", "the first request right after the fold and the next request after persistence must both stay anchored", async () => {
  const cid = "matrix-fastpath";
  const history = [];
  for (let i = 0; i < 6; i++) history.push({ role: i % 2 === 0 ? "user" : "assistant", content: "MATRIX_S2_OLD_" + i + ": " + "fastpath body. ".repeat(12) });
  history.push({ role: "user", content: "MATRIX_S2_KEEP: run the tool." });
  history.push({ role: "assistant", content: null, tool_calls: [{ id: S2.toolCall, type: "function", function: { name: "lookup", arguments: "{}" } }] });
  history.push({ role: "tool", tool_call_id: S2.toolCall, content: S2.toolResult });
  history.push({ role: "user", content: "MATRIX_S2_SEED: acknowledge." });
  const seed = await chat(cid, history);
  assert.equal(seed.status, 200, seed.text);
  const snap = await snapshot(cid);
  const refs = snap.orderedMessages.filter(message => message.ref);
  const fold = await compress(cid, [{ startId: refs[0].ref, endId: refs[5].ref, summary: S2.marker }]);
  assert.equal(fold.status, 200, fold.text);
  assert.equal(fold.body.outcome, "applied", fold.text);
  const firstInput = [...history, seed.body.choices[0].message, { role: "user", content: "MATRIX_S2_FIRST: immediate continuation." }];
  // No wait: the first folded request goes out before the tail is persisted.
  const first = await chat(cid, firstInput);
  assert.equal(first.status, 200, first.text);
  const firstCaptured = captured();
  const firstPlacement = placement(firstCaptured.messages, S2.marker, S2.toolCall);
  await eventually(() => inspectSession(snap.sessionId).rows.some(row => row.msg_id === "acp_summary_" + (fold.body.blockId ?? "b1")) || inspectSession(snap.sessionId).tailSeqs.length > 0, "the fold/persistence landed");
  const reply = first.body.choices[0].message;
  const secondInput = [...firstInput, reply, { role: "user", content: "MATRIX_S2_SECOND: delayed continuation." }];
  const second = await chat(cid, secondInput);
  assert.equal(second.status, 200, second.text);
  const secondCaptured = captured();
  const secondPlacement = placement(secondCaptured.messages, S2.marker, S2.toolCall);
  const identical = prefixIdentical(secondCaptured.messages, firstCaptured.messages);
  assert.equal(secondCaptured.messages.length, firstCaptured.messages.length + 2, "the delayed round must append two messages");
  assert(identical, "the immediate folded request must remain the byte prefix of the delayed one");
  assert.equal(secondPlacement.summaryIndex, firstPlacement.summaryIndex, "the summary index must not move between the fastpath and the delayed request");
  Object.assign(S2, { firstMessages: firstCaptured.messages, firstPlacement, secondMessages: secondCaptured.messages, secondPlacement, evidence: { identical } });
  line(S2, "1+2", { summaryIndex: firstPlacement.summaryIndex + "/" + secondPlacement.summaryIndex, bytes: firstCaptured.bytes + "/" + secondCaptured.bytes, prefix: identical ? "identical" : "changed" });
}, async () => {});

// Scenario 3: fork a folded parent that has a live stored tail summary. The
// whole scenario runs on the same proxy process: the in-memory raw snapshot is
// only available before a restart, and the child borrows the parent transcript.
const S3 = { marker: "MATRIX_S3_SUMMARY_GAMMA", toolCall: "call_matrix_s3_keep", toolResult: "MATRIX_S3_KEEP_RESULT" };
defineScenario("fork-inherits-fold-anchor", "a child forked from a folded parent keeps the parent anchor while the parent tail carries a stored summary row", async () => {
  const parentCid = "matrix-fork-parent", childCid = "matrix-fork-child";
  const history = [];
  for (let i = 0; i < 6; i++) history.push({ role: i % 2 === 0 ? "user" : "assistant", content: "MATRIX_S3_OLD_" + i + ": " + "fork body. ".repeat(12) });
  history.push({ role: "user", content: "MATRIX_S3_KEEP: run the tool." });
  history.push({ role: "assistant", content: null, tool_calls: [{ id: S3.toolCall, type: "function", function: { name: "lookup", arguments: "{}" } }] });
  history.push({ role: "tool", tool_call_id: S3.toolCall, content: S3.toolResult });
  history.push({ role: "user", content: "MATRIX_S3_SEED: acknowledge." });
  const seed = await chat(parentCid, history);
  assert.equal(seed.status, 200, seed.text);
  const snap = await snapshot(parentCid);
  const refs = snap.orderedMessages.filter(message => message.ref);
  const fold = await compress(parentCid, [{ startId: refs[0].ref, endId: refs[5].ref, summary: S3.marker }]);
  assert.equal(fold.status, 200, fold.text);
  assert.equal(fold.body.outcome, "applied", fold.text);
  const blocks = (await detail(snap.sessionId)).blockDetails.filter(block => block.active);
  assert.equal(blocks.length, 1, "the fork fixture needs one active block");
  const firstInput = [...history, seed.body.choices[0].message, { role: "user", content: "MATRIX_S3_PARENT_FIRST: continue." }];
  const first = await chat(parentCid, firstInput);
  assert.equal(first.status, 200, first.text);
  const firstCaptured = captured();
  const firstPlacement = placement(firstCaptured.messages, S3.marker, S3.toolCall);
  assert(firstPlacement.summaryIndex < firstPlacement.callIndex, "the parent's first folded request must anchor the summary");
  // The stored row must be live and inside the tail pointer. Written on the
  // running proxy so the raw snapshot below stays reconstructible.
  const injected = injectStoredSummary(snap.sessionId, firstCaptured.messages[firstPlacement.summaryIndex].content + " [stored-tail]", first.body.choices[0].message, { summaryId: "acp_summary_" + blocks[0].blockId });
  const stored = inspectSession(snap.sessionId);
  assert(stored.tailSeqs.includes(injected.summarySeq), "the fork parent must keep the stored summary row in its tail");
  Object.assign(S3, { parentCid, childCid, sessionId: snap.sessionId, firstInput, firstCaptured, firstMessages: firstCaptured.messages, firstPlacement, firstBytes: firstCaptured.bytes, reply: first.body.choices[0].message, injected });
  const parentSnap = await snapshot(parentCid);
  const fork = await json(proxy.port, "/__bili/plugin/fork", {
    protocolVersion: parentSnap.protocolVersion,
    parentConversationId: parentCid,
    childConversationId: childCid,
    parentRevision: parentSnap.parentRevision,
    branchPoint: { messageCount: parentSnap.orderedMessages.length, orderHash: parentSnap.orderHash },
    orderedMessages: parentSnap.orderedMessages,
    idempotencyKey: "matrix-fork-inheritance",
  });
  assert.equal(fork.status, 201, fork.text);
  assert.equal(fork.body.ok, true, fork.text);
  const childInput = [...firstInput, first.body.choices[0].message, { role: "user", content: "MATRIX_S3_CHILD_FIRST: keep the inherited summary." }];
  const childFirst = await chat(childCid, childInput);
  assert.equal(childFirst.status, 200, childFirst.text);
  const childFirstCaptured = captured();
  const childFirstPlacement = placement(childFirstCaptured.messages, S3.marker, S3.toolCall);
  assert.equal(childFirstPlacement.summaryIndex, firstPlacement.summaryIndex, "the child's first folded request must reuse the parent anchor");
  const childInheritedPrefix = prefixIdentical(childFirstCaptured.messages, firstCaptured.messages);
  assert(childInheritedPrefix, "the child's inherited messages must stay byte-identical to the parent's first folded request");
  const childSecondInput = [...childInput, childFirst.body.choices[0].message, { role: "user", content: "MATRIX_S3_CHILD_SECOND: continue." }];
  const childSecond = await chat(childCid, childSecondInput);
  assert.equal(childSecond.status, 200, childSecond.text);
  const childSecondCaptured = captured();
  const childSecondPlacement = placement(childSecondCaptured.messages, S3.marker, S3.toolCall);
  assert.equal(childSecondPlacement.summaryIndex, childFirstPlacement.summaryIndex, "the child anchor must stay put on its second round");
  assert(prefixIdentical(childSecondCaptured.messages, childFirstCaptured.messages), "the child's first request must remain the prefix of its second");
  const childSnap = await snapshot(childCid);
  const childRefs = childSnap.orderedMessages.filter(message => message.ref);
  const childFold = await compress(childCid, [{ startId: childRefs[6].ref, endId: childRefs[8].ref, summary: "MATRIX_S3_CHILD_SUMMARY" }]);
  assert.equal(childFold.status, 200, childFold.text);
  assert.equal(childFold.body.outcome, "applied", childFold.text);
  const parentSecondInput = [...firstInput, first.body.choices[0].message, { role: "user", content: "MATRIX_S3_PARENT_SECOND: continue after the child compress." }];
  const parentSecond = await chat(parentCid, parentSecondInput);
  assert.equal(parentSecond.status, 200, parentSecond.text);
  const parentSecondCaptured = captured();
  const parentSecondPlacement = placement(parentSecondCaptured.messages, S3.marker, S3.toolCall);
  assert.equal(parentSecondPlacement.summaryIndex, firstPlacement.summaryIndex, "the child compress must not move the parent anchor");
  assert(prefixIdentical(parentSecondCaptured.messages, firstCaptured.messages), "the parent's folded prefix must stay stable after the child compress");
  assert.equal(parentSecondCaptured.messages.length, firstCaptured.messages.length + 2, "the parent round must append exactly two messages");
  line(S3, "child1/child2/parent2", { summaryIndex: childFirstPlacement.summaryIndex + "/" + childSecondPlacement.summaryIndex + "/" + parentSecondPlacement.summaryIndex, bytes: childFirstCaptured.bytes + "/" + childSecondCaptured.bytes + "/" + parentSecondCaptured.bytes, prefix: "child=" + childInheritedPrefix + " child2=" + prefixIdentical(childSecondCaptured.messages, childFirstCaptured.messages) + " parent=" + prefixIdentical(parentSecondCaptured.messages, firstCaptured.messages), note: "childCompress=" + childFold.body.outcome + " storedSeqs=" + injected.summarySeq });
}, async () => {});

// Scenario 4: a streaming request aborted after the fold, then re-sent.
const S4 = { marker: "MATRIX_S4_SUMMARY_DELTA", toolCall: "call_matrix_s4_keep", toolResult: "MATRIX_S4_KEEP_RESULT" };
async function hangUp(cid, messages, marker) {
  const payload = Buffer.from(JSON.stringify({ model: "mock-model", max_tokens: 4096, stream: true, messages }));
  return new Promise(resolve => {
    let settled = false;
    const finish = hungUp => { if (!settled) { settled = true; resolve({ hungUp, seen }); } };
    let seen = "";
    const req = request({ hostname: "127.0.0.1", port: proxy.port, path: chatPath(), method: "POST", agent: false, timeout: 12000, headers: { connection: "close", "content-type": "application/json", "content-length": payload.length, ...headers(cid) } }, res => {
      res.on("data", chunk => { seen += chunk.toString("utf8"); if (seen.includes(marker)) { req.destroy(); finish(true); } });
      res.once("end", () => finish(false));
      res.once("error", () => finish(false));
      res.once("aborted", () => finish(false));
    });
    req.once("error", () => finish(false));
    req.once("timeout", () => { req.destroy(); finish(false); });
    req.end(payload);
  });
}
defineScenario("abort-then-resend", "a mid-stream client abort after the fold must not duplicate the summary and the re-sent request must keep the prefix", async () => {
  const cid = "matrix-interrupt";
  const history = [];
  for (let i = 0; i < 6; i++) history.push({ role: i % 2 === 0 ? "user" : "assistant", content: "MATRIX_S4_OLD_" + i + ": " + "interrupt body. ".repeat(12) });
  history.push({ role: "user", content: "MATRIX_S4_KEEP: run the tool." });
  history.push({ role: "assistant", content: null, tool_calls: [{ id: S4.toolCall, type: "function", function: { name: "lookup", arguments: "{}" } }] });
  history.push({ role: "tool", tool_call_id: S4.toolCall, content: S4.toolResult });
  history.push({ role: "user", content: "MATRIX_S4_SEED: acknowledge." });
  const seed = await chat(cid, history);
  assert.equal(seed.status, 200, seed.text);
  const snap = await snapshot(cid);
  const refs = snap.orderedMessages.filter(message => message.ref);
  const fold = await compress(cid, [{ startId: refs[0].ref, endId: refs[5].ref, summary: S4.marker }]);
  assert.equal(fold.status, 200, fold.text);
  const firstInput = [...history, seed.body.choices[0].message, { role: "user", content: "MATRIX_S4_FIRST: abort this stream." }];
  const before = (await detail(snap.sessionId)).requests;
  const plan = gateway.planPath("/v1/chat/completions", [{ kind: "hold", beforeTerminal: true, ms: 1500 }]);
  let aborted;
  try {
    aborted = await hangUp(cid, firstInput, "MOCK_HELD_DELTA");
    assert(aborted.hungUp, "the test client must receive the non-terminal delta before hanging up");
    await eventually(() => proxyLog().slice(-8000).split(/\r?\n/).some(entry => entry.includes("client aborted mid-stream")), "the proxy must classify the close as a mid-stream abort");
  } finally { plan.cancel(); }
  const abortedCaptured = captured();
  const abortedPlacement = placement(abortedCaptured.messages, S4.marker, S4.toolCall);
  const afterAbort = (await eventually(async () => {
    const value = (await detail(snap.sessionId)).requests;
    return value >= before ? value : false;
  }, "request counter after abort"));
  const resend = await chat(cid, firstInput);
  assert.equal(resend.status, 200, resend.text);
  const resendCaptured = captured();
  const resendPlacement = placement(resendCaptured.messages, S4.marker, S4.toolCall);
  const afterResend = (await detail(snap.sessionId)).requests;
  const identical = prefixIdentical(resendCaptured.messages, abortedCaptured.messages);
  assert.equal(resendPlacement.summaryIndex, abortedPlacement.summaryIndex, "the abort must not move the summary");
  assert(identical, "the re-sent request must reproduce the aborted outbound prefix");
  assert.equal(afterResend, afterAbort + 1, "the re-sent request must persist exactly one additional request, not a duplicate of the aborted turn");
  Object.assign(S4, { abortedMessages: abortedCaptured.messages, resendMessages: resendCaptured.messages, placement: resendPlacement });
  line(S4, "abort/resend", { summaryIndex: abortedPlacement.summaryIndex + "/" + resendPlacement.summaryIndex, bytes: abortedCaptured.bytes + "/" + resendCaptured.bytes, prefix: identical ? "identical" : "changed", note: "requests=" + before + "->" + afterAbort + "->" + afterResend });
}, async () => {});

// Scenario 5: stop and restart the proxy after the fold, then two rounds.
const S5 = { marker: "MATRIX_S5_SUMMARY_EPSILON", toolCall: "call_matrix_s5_keep", toolResult: "MATRIX_S5_KEEP_RESULT" };
defineScenario("restart-then-two-rounds", "a proxy restart after the fold must keep the summary index and the byte prefix across two rounds", async () => {
  const cid = "matrix-restart";
  const history = [];
  for (let i = 0; i < 6; i++) history.push({ role: i % 2 === 0 ? "user" : "assistant", content: "MATRIX_S5_OLD_" + i + ": " + "restart body. ".repeat(12) });
  history.push({ role: "user", content: "MATRIX_S5_KEEP: run the tool." });
  history.push({ role: "assistant", content: null, tool_calls: [{ id: S5.toolCall, type: "function", function: { name: "lookup", arguments: "{}" } }] });
  history.push({ role: "tool", tool_call_id: S5.toolCall, content: S5.toolResult });
  history.push({ role: "user", content: "MATRIX_S5_SEED: acknowledge." });
  const seed = await chat(cid, history);
  assert.equal(seed.status, 200, seed.text);
  const snap = await snapshot(cid);
  const refs = snap.orderedMessages.filter(message => message.ref);
  const fold = await compress(cid, [{ startId: refs[0].ref, endId: refs[5].ref, summary: S5.marker }]);
  assert.equal(fold.status, 200, fold.text);
  const firstInput = [...history, seed.body.choices[0].message, { role: "user", content: "MATRIX_S5_FIRST: continue before restart." }];
  const first = await chat(cid, firstInput);
  assert.equal(first.status, 200, first.text);
  const firstCaptured = captured();
  const firstPlacement = placement(firstCaptured.messages, S5.marker, S5.toolCall);
  Object.assign(S5, { cid, firstInput, firstMessages: firstCaptured.messages, firstPlacement, reply: first.body.choices[0].message, bytes: firstCaptured.bytes });
}, async () => {
  assert.notEqual(health2.instanceId, health1.instanceId, "the proxy process must have restarted");
  const secondInput = [...S5.firstInput, S5.reply, { role: "user", content: "MATRIX_S5_SECOND: continue after restart." }];
  const second = await chat(S5.cid, secondInput);
  assert.equal(second.status, 200, second.text);
  const secondCaptured = captured();
  const secondPlacement = placement(secondCaptured.messages, S5.marker, S5.toolCall);
  assert.equal(secondPlacement.summaryIndex, S5.firstPlacement.summaryIndex, "the restart must not move the summary");
  assert(prefixIdentical(secondCaptured.messages, S5.firstMessages), "the pre-restart folded request must remain the byte prefix after restart");
  const thirdInput = [...secondInput, second.body.choices[0].message, { role: "user", content: "MATRIX_S5_THIRD: continue after restart." }];
  const third = await chat(S5.cid, thirdInput);
  assert.equal(third.status, 200, third.text);
  const thirdCaptured = captured();
  const thirdPlacement = placement(thirdCaptured.messages, S5.marker, S5.toolCall);
  assert.equal(thirdPlacement.summaryIndex, secondPlacement.summaryIndex, "the second post-restart round must keep the summary index");
  assert(prefixIdentical(thirdCaptured.messages, secondCaptured.messages), "the first post-restart request must remain the prefix of the next one");
  line(S5, "pre/restart1/restart2", { summaryIndex: S5.firstPlacement.summaryIndex + "/" + secondPlacement.summaryIndex + "/" + thirdPlacement.summaryIndex, bytes: S5.bytes + "/" + secondCaptured.bytes + "/" + thirdCaptured.bytes, prefix: "restart1=" + prefixIdentical(secondCaptured.messages, S5.firstMessages) + " restart2=" + prefixIdentical(thirdCaptured.messages, secondCaptured.messages) });
}, async () => {});

// Scenario 6: same-id summary before the anchor and after the anchor/old tool pair.
const S6 = { marker: "MATRIX_S6_SUMMARY_ZETA", toolCall: "call_matrix_s6_keep", toolResult: "MATRIX_S6_KEEP_RESULT" };
defineScenario("duplicate-position-matrix", "a same-id summary before the anchor and a stored row after the old tool pair must collapse to the single anchor", async () => {
  const cid = "matrix-duplicate-position";
  const history = [];
  for (let i = 0; i < 6; i++) history.push({ role: i % 2 === 0 ? "user" : "assistant", content: "MATRIX_S6_OLD_" + i + ": " + "matrix body. ".repeat(12) });
  history.push({ role: "user", content: "MATRIX_S6_KEEP: run the tool." });
  history.push({ role: "assistant", content: null, tool_calls: [{ id: S6.toolCall, type: "function", function: { name: "lookup", arguments: "{}" } }] });
  history.push({ role: "tool", tool_call_id: S6.toolCall, content: S6.toolResult });
  history.push({ role: "user", content: "MATRIX_S6_SEED: acknowledge." });
  const seed = await chat(cid, history);
  assert.equal(seed.status, 200, seed.text);
  const snap = await snapshot(cid);
  const refs = snap.orderedMessages.filter(message => message.ref);
  const fold = await compress(cid, [{ startId: refs[0].ref, endId: refs[5].ref, summary: S6.marker }]);
  assert.equal(fold.status, 200, fold.text);
  const blocks = (await detail(snap.sessionId)).blockDetails.filter(block => block.active);
  assert.equal(blocks.length, 1, "this fixture needs one active block");
  const rewriteSource = refs[3];
  const firstInput = [...history, seed.body.choices[0].message, { role: "user", content: "MATRIX_S6_FIRST: continue." }];
  const first = await chat(cid, firstInput);
  assert.equal(first.status, 200, first.text);
  const firstCaptured = captured();
  const firstPlacement = placement(firstCaptured.messages, S6.marker, S6.toolCall);
  assert(firstPlacement.summaryIndex < firstPlacement.callIndex, "the first folded request must anchor the summary before the tool pair");
  Object.assign(S6, { cid, sessionId: snap.sessionId, blockId: blocks[0].blockId, rewriteSource, history, historyWithoutRewritten: history.filter(message => !(typeof message.content === "string" && message.content.includes("MATRIX_S6_OLD_3"))), firstInput, firstMessages: firstCaptured.messages, firstPlacement, firstBytes: firstCaptured.bytes, reply: first.body.choices[0].message, seedReply: seed.body.choices[0].message });
}, async () => {
  const stored = inspectSession(S6.sessionId);
  assert(stored.tailSeqs.includes(S6.injected.summarySeq), "the stored summary row must be part of the tail pointer");
  assert(stored.rows.some(row => row.seq === S6.rewritten.seq && row.msg_id === "acp_summary_" + S6.blockId), "the before-anchor summary row must exist in the DB rows");
  const secondInput = [...S6.historyWithoutRewritten, S6.seedReply, S6.reply, { role: "user", content: "MATRIX_S6_SECOND: continue with the duplicate rows." }];
  const second = await chat(S6.cid, secondInput);
  assert.equal(second.status, 200, second.text);
  const secondCaptured = captured();
  const secondPlacement = placement(secondCaptured.messages, S6.marker, S6.toolCall);
  assert.equal(secondCaptured.messages.length, S6.firstMessages.length + 2, "the duplicate rows must not add or drop wire messages");
  const identical = prefixIdentical(secondCaptured.messages, S6.firstMessages);
  assert(identical, "the duplicate summary rows must be skipped without moving the prefix");
  assert.equal(secondPlacement.summaryIndex, S6.firstPlacement.summaryIndex, "the only summary must stay at the block anchor");
  assert.equal(secondPlacement.resultIndex, secondPlacement.callIndex + 1, "the old tool pair must stay adjacent");
  const keepIndex = roleIndex(secondCaptured.messages, "MATRIX_S6_KEEP: run the tool.");
  assert.equal(secondPlacement.summaryIndex, keepIndex + 1, "the anchor must sit directly after the retained first-user pin");
  assert(!secondCaptured.messages.some(message => typeof message.content === "string" && message.content.includes("MATRIX_S6_OLD_3")), "the covered message rewritten into a summary must not reappear as content");
  Object.assign(S6, { secondMessages: secondCaptured.messages, secondPlacement });
  line(S6, "before+after", { summaryIndex: S6.firstPlacement.summaryIndex + "/" + secondPlacement.summaryIndex, bytes: S6.firstBytes + "/" + secondCaptured.bytes, prefix: identical ? "identical" : "changed", note: "dbSummaries=" + stored.summaryRows.length + " keepIndex=" + keepIndex });
}, async () => {
  S6.rewritten = rewriteCoveredRowAsSummary(S6.sessionId, S6.rewriteSource.rawId, "acp_summary_" + S6.blockId, S6.firstMessages[S6.firstPlacement.summaryIndex].content);
  S6.injected = injectStoredSummary(S6.sessionId, S6.firstMessages[S6.firstPlacement.summaryIndex].content + " [stale-row]", S6.reply, { summaryId: "acp_summary_" + S6.blockId });
});

// Scenario 7: two blocks from one compress, a second compress on the rest.
const S7 = { markers: ["MATRIX_S7_SUMMARY_A", "MATRIX_S7_SUMMARY_B", "MATRIX_S7_SUMMARY_C"] };
defineScenario("multi-fold-then-retire", "two blocks from one compress plus a later compress keep every active summary once; retiring a block keeps its stored summary row", async () => {
  const cid = "matrix-multi-fold";
  const history = [];
  for (let i = 0; i < 12; i++) history.push({ role: i % 2 === 0 ? "user" : "assistant", content: "MATRIX_S7_OLD_" + i + ": " + "multifold body. ".repeat(10) });
  history.push({ role: "user", content: "MATRIX_S7_SEED: acknowledge." });
  const seed = await chat(cid, history);
  assert.equal(seed.status, 200, seed.text);
  const snap = await snapshot(cid);
  const refs = snap.orderedMessages.filter(message => message.ref);
  const first = await compress(cid, [
    { startId: refs[0].ref, endId: refs[3].ref, summary: S7.markers[0] },
    { startId: refs[4].ref, endId: refs[7].ref, summary: S7.markers[1] },
  ]);
  assert.equal(first.status, 200, first.text);
  assert.equal(first.body.outcome, "applied", first.text);
  const afterFirst = (await detail(snap.sessionId)).blockDetails.filter(block => block.active);
  assert.equal(afterFirst.length, 2, "one compress call must create two blocks: " + JSON.stringify(afterFirst.map(block => block.blockId)));
  const maxEnd = Math.max(...afterFirst.map(block => Number(block.endRef.slice(1))));
  const remainingStart = "m" + String(maxEnd + 1).padStart(5, "0");
  const remainingEnd = "m" + String(Math.min(maxEnd + 2, refs.length - 1)).padStart(5, "0");
  const second = await compress(cid, [{ startId: remainingStart, endId: remainingEnd, summary: S7.markers[2] }]);
  assert.equal(second.status, 200, second.text);
  assert.equal(second.body.outcome, "applied", second.text + " (remaining " + remainingStart + ".." + remainingEnd + ")");
  const afterSecond = (await detail(snap.sessionId)).blockDetails.filter(block => block.active);
  assert.equal(afterSecond.length, 3, "the second compress must add one block");
  const firstInput = [...history, seed.body.choices[0].message, { role: "user", content: "MATRIX_S7_FIRST: continue." }];
  const turn = await chat(cid, firstInput);
  assert.equal(turn.status, 200, turn.text);
  const turnCaptured = captured();
  for (const marker of S7.markers) assert.equal(summaryIndexes(turnCaptured.messages, marker).length, 1, "every active block must render one summary: " + marker);
  Object.assign(S7, { cid, sessionId: snap.sessionId, firstInput, firstMessages: turnCaptured.messages, firstBytes: turnCaptured.bytes, blocks: afterSecond, reply: turn.body.choices[0].message });
  line(S7, 1, { summaries: S7.markers.map(marker => summaryIndexes(turnCaptured.messages, marker).join(",")).join("/"), bytes: turnCaptured.bytes, prefix: "baseline" });
}, async () => {
  const secondInput = [...S7.firstInput, S7.reply, { role: "user", content: "MATRIX_S7_SECOND: continue." }];
  const second = await chat(S7.cid, secondInput);
  assert.equal(second.status, 200, second.text);
  const secondCaptured = captured();
  for (const marker of S7.markers) assert.equal(summaryIndexes(secondCaptured.messages, marker).length, 1, "a summary must not drift or duplicate: " + marker);
  assert(prefixIdentical(secondCaptured.messages, S7.firstMessages), "the multi-fold first round must remain the byte prefix");
  const retireId = S7.blocks[0].blockId;
  const retire = await tool(S7.cid, "acp_retire", { blockId: retireId });
  assert.equal(retire.status, 200, retire.text);
  assert.match(retire.body.result, /retired/, retire.text);
  const thirdInput = [...secondInput, second.body.choices[0].message, { role: "user", content: "MATRIX_S7_THIRD: continue after retire." }];
  const third = await chat(S7.cid, thirdInput);
  assert.equal(third.status, 200, third.text);
  const thirdCaptured = captured();
  assert.equal(summaryIndexes(thirdCaptured.messages, S7.markers[0]).length, 0, "the retired block's summary must leave the wire");
  assert.equal(summaryIndexes(thirdCaptured.messages, S7.markers[1]).length, 1, "the second active summary must stay");
  assert.equal(summaryIndexes(thirdCaptured.messages, S7.markers[2]).length, 1, "the third active summary must stay");
  const stored = inspectSession(S7.sessionId);
  const retiredRow = stored.rows.filter(row => row.msg_id === "acp_summary_" + retireId);
  assert(retiredRow.length >= 1, "a retired block's stored summary row must be kept, not deleted");

  line(S7, "second/retired", { summaries: S7.markers.map((marker, index) => index === 0 ? "0" : String(summaryIndexes(thirdCaptured.messages, marker).length)).join("/"), bytes: secondCaptured.bytes + "/" + thirdCaptured.bytes, prefix: prefixIdentical(secondCaptured.messages, S7.firstMessages) ? "identical" : "changed", note: "retiredRows=" + retiredRow.length });
}, async () => {});

// Scenario 8: pure append rounds, then client edit/delete.
const S8 = { marker: "MATRIX_S8_SUMMARY_ETA", toolCall: "call_matrix_s8_keep", toolResult: "MATRIX_S8_KEEP_RESULT" };
defineScenario("pure-append-and-edit", "pure append rounds stay byte-identical; a client edit or delete must not crash or drop the summary", async () => {
  const cid = "matrix-append";
  const history = [];
  for (let i = 0; i < 6; i++) history.push({ role: i % 2 === 0 ? "user" : "assistant", content: "MATRIX_S8_OLD_" + i + ": " + "append body. ".repeat(12) });
  history.push({ role: "user", content: "MATRIX_S8_KEEP: run the tool." });
  history.push({ role: "assistant", content: null, tool_calls: [{ id: S8.toolCall, type: "function", function: { name: "lookup", arguments: "{}" } }] });
  history.push({ role: "tool", tool_call_id: S8.toolCall, content: S8.toolResult });
  history.push({ role: "user", content: "MATRIX_S8_SEED: acknowledge." });
  const seed = await chat(cid, history);
  assert.equal(seed.status, 200, seed.text);
  const snap = await snapshot(cid);
  const refs = snap.orderedMessages.filter(message => message.ref);
  const fold = await compress(cid, [{ startId: refs[0].ref, endId: refs[5].ref, summary: S8.marker }]);
  assert.equal(fold.status, 200, fold.text);
  const turn1Input = [...history, seed.body.choices[0].message, { role: "user", content: "MATRIX_S8_TURN1: continue." }];
  const turn1 = await chat(cid, turn1Input);
  assert.equal(turn1.status, 200, turn1.text);
  const turn1Captured = captured();
  const turn1Placement = placement(turn1Captured.messages, S8.marker, S8.toolCall);
  const turn2Input = [...turn1Input, turn1.body.choices[0].message, { role: "user", content: "MATRIX_S8_TURN2: append." }];
  const turn2 = await chat(cid, turn2Input);
  assert.equal(turn2.status, 200, turn2.text);
  const turn2Captured = captured();
  const turn2Placement = placement(turn2Captured.messages, S8.marker, S8.toolCall);
  assert(prefixIdentical(turn2Captured.messages, turn1Captured.messages), "an append-only round must keep the first round's bytes");
  const turn3Input = [...turn2Input, turn2.body.choices[0].message, { role: "user", content: "MATRIX_S8_TURN3: append again." }];
  const turn3 = await chat(cid, turn3Input);
  assert.equal(turn3.status, 200, turn3.text);
  const turn3Captured = captured();
  assert(prefixIdentical(turn3Captured.messages, turn2Captured.messages), "the second append-only round must keep the first round's bytes");
  const edited = turn3Input.map(message => message.content === history[0].content ? { ...message, content: "MATRIX_S8_OLD_0_EDITED: " + "append body. ".repeat(12) } : message);
  const editedResult = await chat(cid, [...edited, turn3.body.choices[0].message, { role: "user", content: "MATRIX_S8_EDITED: continue after the edit." }]);
  assert.equal(editedResult.status, 200, editedResult.text);
  const editedCaptured = captured();
  assert.equal(summaryIndexes(editedCaptured.messages, S8.marker).length, 1, "a client edit must not drop or duplicate the summary");
  const deleted = edited.filter(message => !(typeof message.content === "string" && message.content.includes("MATRIX_S8_KEEP")));
  const deletedResult = await chat(cid, [...deleted, editedResult.body.choices[0].message, { role: "user", content: "MATRIX_S8_DELETED: continue after the delete." }]);
  assert.equal(deletedResult.status, 200, deletedResult.text);
  const deletedCaptured = captured();
  assert.equal(summaryIndexes(deletedCaptured.messages, S8.marker).length, 1, "a client delete must not drop or duplicate the summary");
  Object.assign(S8, { turn1Messages: turn1Captured.messages, turn1Placement, turn2Messages: turn2Captured.messages, turn2Placement, editedMessages: editedCaptured.messages, deletedMessages: deletedCaptured.messages });
  line(S8, "append/edit/delete", { summaryIndex: turn1Placement.summaryIndex + "/" + turn2Placement.summaryIndex, bytes: turn1Captured.bytes + "/" + turn2Captured.bytes + "/" + editedCaptured.bytes + "/" + deletedCaptured.bytes, prefix: "append=" + prefixIdentical(turn3Captured.messages, turn2Captured.messages) + " editSummary=" + summaryIndexes(editedCaptured.messages, S8.marker).length + " deleteSummary=" + summaryIndexes(deletedCaptured.messages, S8.marker).length });
}, async () => {});

S1.scenarioName = "stored-summary-two-rounds";
S2.scenarioName = "fastpath-vs-delayed";
S3.scenarioName = "fork-inherits-fold-anchor";
S4.scenarioName = "abort-then-resend";
S5.scenarioName = "restart-then-two-rounds";
S6.scenarioName = "duplicate-position-matrix";
S7.scenarioName = "multi-fold-then-retire";
S8.scenarioName = "pure-append-and-edit";

// --- run: setup -> one restart (+ injections) -> verify ---------------------
let failed = false;
try {
  proxy = await startProxy();
  health1 = proxy.health;
  for (const scenario of scenarios) {
    try { await scenario.setup(); } catch (error) { scenario.setupError = error; console.log("  SETUP FAIL " + scenario.name + ": " + error.message); }
  }
  await stopProxy(proxy);
  proxy = undefined;
  for (const scenario of scenarios) {
    if (!scenario.inject || scenario.setupError) continue;
    try { await scenario.inject(); } catch (error) { scenario.injectError = error; console.log("  INJECT FAIL " + scenario.name + ": " + error.message); }
  }
  proxy = await startProxy();
  health2 = proxy.health;
  for (const scenario of scenarios) {
    if (scenario.setupError || scenario.injectError) { results.push({ name: scenario.name, ok: false, error: scenario.setupError ?? scenario.injectError }); failed = true; continue; }
    try {
      await scenario.verify();
      results.push({ name: scenario.name, ok: true });
    } catch (error) {
      scenario.verifyError = error;
      results.push({ name: scenario.name, ok: false, error });
      failed = true;
      console.log("  VERIFY FAIL " + scenario.name + ": " + error.message);
    }
  }
} finally {
  if (proxy) await stopProxy(proxy);
  await gateway.close();
  if (!keep) rmSync(root, { recursive: true, force: true });
  else console.log("kept: " + root);
}

const passed = results.filter(result => result.ok).length;
const failedResults = results.filter(result => !result.ok);
console.log("\nfold matrix: " + passed + " passed, " + failedResults.length + " failed (entry " + entry + ")");
if (failedResults.length > 0) {
  for (const result of failedResults) console.log("  - " + result.name + ": " + result.error.message.split("\n")[0]);
  if (expect === "regressed") { console.log("REGRESSION observed: the older build fails the matrix as expected"); process.exit(0); }
  process.exit(1);
}
if (expect === "regressed") { console.error("the older build must fail at least one matrix scenario; all passed, so the negative control is not discriminating"); process.exit(1); }
console.log("OK fold matrix held on the candidate");
