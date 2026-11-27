#!/usr/bin/env node
// Incident replay: the exact post-fold requests from the desktop session that
// exposed the stored-summary relocation (2026-11-27, session-080550db-…).
//
// This is a local validation harness, not an offline fixture: it needs the
// user's billion-context session DB and the host session JSONL that holds the
// 87,192-byte system prompt. It copies the DB three times, prunes each copy to
// the state the next request saw, drives the real proxy against a loopback
// gateway, and compares the OpenAI Chat bodies that actually left the proxy.
//
//   node scripts/check-incident-replay.mjs                 # candidate must hold
//   node scripts/check-incident-replay.mjs --expect regressed
//   node scripts/check-incident-replay.mjs --bili <pkg|dist/index.js>
//
// Candidate: summaries stay at the block anchors and each request's messages
// are an exact prefix of the next. 0.8.2: turn two moves both summaries past
// the retained tool pair; the first differing byte is ~120,179 in the messages
// JSON (the incident ledger recorded 120,221 for the full request body).
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, copyFileSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { zstdDecompressSync } from "node:zlib";
import { startGateway } from "./fixtures/e2e-mock/gateway.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const argv = process.argv.slice(2);
let bili = join(repo, "vendor/billion-context"), expect = "folded", sessionId = "", keep = false, sessionDir = "";
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--bili" && argv[i + 1]) bili = resolve(argv[++i]);
  else if (argv[i] === "--expect" && argv[i + 1]) expect = argv[++i];
  else if (argv[i] === "--session" && argv[i + 1]) sessionId = argv[++i];
  else if (argv[i] === "--session-dir" && argv[i + 1]) sessionDir = resolve(argv[++i]);
  else if (argv[i] === "--keep") keep = true;
  else if (argv[i] === "--help") { console.log("usage: node scripts/check-incident-replay.mjs [--bili <package|dist/index.js>] [--expect folded|regressed] [--session <id>] [--session-dir <dir>] [--keep]"); process.exit(0); }
  else throw new Error("unknown argument: " + argv[i]);
}
assert(expect === "folded" || expect === "regressed", "--expect must be folded or regressed");
const entry = bili.endsWith(".js") ? bili : join(bili, "dist/index.js");
assert(existsSync(entry), "candidate not found: " + entry);

const liveDb = join(homedir(), ".local/share/billion-context/sessions/index.db");
const hostSessionsRoot = join(homedir(), ".dsh/sessions");
assert(existsSync(liveDb), "billion-context session DB not found: " + liveDb);

// ---- source snapshot -------------------------------------------------------
const root = mkdtempSync(join(tmpdir(), "bili-incident-"));
const source = join(root, "source");
mkdirSync(source, { recursive: true });
const sourceDb = join(source, "index.db");
// The live proxy keeps the DB in WAL mode and writes while this runs; copying
// db/wal/shm separately can catch a torn checkpoint. Take a consistent online
// snapshot when the sqlite3 CLI is available, and fall back to a plain copy.
try {
  execFileSync("sqlite3", ["file:" + liveDb + "?mode=ro", "VACUUM INTO '" + sourceDb.replace(/'/g, "''") + "'"], { stdio: ["ignore", "ignore", "pipe"] });
} catch (error) {
  for (const suffix of ["", "-wal", "-shm"]) {
    const from = liveDb + suffix;
    if (existsSync(from)) copyFileSync(from, sourceDb + suffix);
  }
}
assert(existsSync(sourceDb), "could not snapshot the session DB");
try {
  const check = new DatabaseSync(sourceDb, { readOnly: true });
  const result = check.prepare("PRAGMA quick_check").get();
  check.close();
  assert(result.quick_check === "ok", "the session DB snapshot is not consistent: " + JSON.stringify(result));
} catch (error) {
  throw new Error("could not read a consistent session DB snapshot: " + error.message);
}
function openSource() {
  return new DatabaseSync(join(source, "index.db"), { readOnly: true });
}
function pickSession() {
  const database = openSource();
  try {
    if (!sessionId) {
      const rows = database.prepare(`
        SELECT m.session_id AS id, COUNT(*) AS n
        FROM messages m
        WHERE m.msg_id IN ('acp_summary_b1', 'acp_summary_b2')
        GROUP BY m.session_id
        HAVING n = 2
      `).all();
      const candidates = rows.filter(row => {
        const blocks = database.prepare("SELECT COUNT(*) AS n FROM blocks WHERE session_id = ? AND active = 1").get(row.id);
        const messages = database.prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = ?").get(row.id);
        return blocks.n === 2 && messages.n === 399;
      });
      assert.equal(candidates.length, 1, "cannot auto-detect the incident session; pass --session <id> (candidates: " + JSON.stringify(candidates.map(r => r.id)) + ")");
      sessionId = candidates[0].id;
    }
    const session = database.prepare("SELECT metadata_json, tail_json FROM sessions WHERE session_id = ?").get(sessionId);
    assert(session, "session not found: " + sessionId);
    const summaries = database.prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND msg_id LIKE 'acp_summary_%'").get(sessionId);
    const blocks = database.prepare("SELECT COUNT(*) AS n FROM blocks WHERE session_id = ? AND active = 1").get(sessionId);
    assert.equal(summaries.n, 2, "the incident session must have exactly two stored summary rows");
    assert.equal(blocks.n, 2, "the incident session must have exactly two active blocks");
    return { metadata: JSON.parse(session.metadata_json), tail: JSON.parse(session.tail_json) };
  } finally {
    database.close();
  }
}
const state = pickSession();
const model = state.metadata.lastModel || "deepseek-v4.1-flash";
const contextWindow = Number(state.metadata.effectiveContextLimit) || 700000;
const agent = state.metadata.pluginAgent || "dsh";

// Host session JSONL: a zstd container made of one frame per append.
function findHostJsonl() {
  if (sessionDir) return join(sessionDir, "session.v4.jsonl.zstd");
  const expected = "session-" + sessionId.replace(/^session-/, "");
  for (const workspace of readdirSync(hostSessionsRoot)) {
    const candidate = join(hostSessionsRoot, workspace, expected, "session.v4.jsonl.zstd");
    if (existsSync(candidate)) return candidate;
  }
  return "";
}
const hostJsonl = findHostJsonl();
assert(hostJsonl && existsSync(hostJsonl), "host session JSONL not found for " + sessionId + "; pass --session-dir");
function readZstdFrames(file) {
  const bytes = readFileSync(file);
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  const offsets = [];
  let at = 0;
  while ((at = bytes.indexOf(magic, at)) !== -1) { offsets.push(at); at += magic.length; }
  assert(offsets.length > 0, "not a zstd file: " + file);
  const out = [];
  for (let i = 0; i < offsets.length; i++) {
    const end = i + 1 < offsets.length ? offsets[i + 1] : bytes.length;
    out.push(zstdDecompressSync(bytes.subarray(offsets[i], end)));
  }
  return Buffer.concat(out).toString("utf8");
}
const hostEvents = readZstdFrames(hostJsonl).trim().split("\n").map(line => JSON.parse(line));
const systemMessage = hostEvents.find(event => event.type === "system/message");
assert(systemMessage, "host session JSONL has no system/message event");
const systemText = (systemMessage.data.message.content ?? []).map(part => part.text ?? "").join("");

// ---- reconstruct the wire transcript --------------------------------------
function readRows() {
  const database = openSource();
  try {
    return database.prepare(`
      SELECT m.seq, m.msg_id, m.role, m.kind, c.bytes AS content
      FROM messages m JOIN content c ON c.hash = m.content_hash
      WHERE m.session_id = ? ORDER BY m.seq
    `).all(sessionId).map(row => {
      const text = typeof row.content === "string" ? row.content : Buffer.from(row.content).toString("utf8");
      return { seq: row.seq, msgId: row.msg_id, role: row.role, kind: row.kind, ...JSON.parse(text) };
    });
  } finally {
    database.close();
  }
}
const rows = readRows();
const groups = new Map();
for (const row of rows) {
  if (typeof row.wireIndex !== "number") continue;
  if (!groups.has(row.wireIndex)) groups.set(row.wireIndex, []);
  groups.get(row.wireIndex).push(row);
}
const groupIds = [...groups.keys()].sort((a, b) => a - b);
assert(groupIds.length === 274, "expected 274 wire messages in the incident transcript, got " + groupIds.length);
assert.deepEqual(groupIds, Array.from({ length: 274 }, (_, i) => i + 1), "wireIndex must be contiguous from 1");
function toWire(groupId) {
  const messages = groups.get(groupId);
  const role = messages[0].role;
  if (role === "user") return { role: "user", content: messages.map(m => m.text ?? "").join("") };
  if (role === "tool") return { role: "tool", tool_call_id: messages[0].toolCallId ?? "", content: messages.map(m => m.text ?? "").join("") };
  let text = null, reasoning = null, reasoningPresent = false;
  const toolCalls = [];
  for (const message of messages) {
    if (message.reasoningPresent) reasoningPresent = true;
    if (message.contentType === "reasoning") reasoning = (reasoning ?? "") + (message.reasoningContent ?? message.text ?? "");
    else if (message.contentType === "text") text = (text ?? "") + (message.text ?? "");
    else if (message.contentType === "tool-call") toolCalls.push({ id: message.toolCallId ?? "call_" + message.id, type: "function", function: { name: message.toolName ?? "unknown", arguments: message.text ?? "" } });
  }
  const reasoningField = reasoning ? { reasoning_content: reasoning } : reasoningPresent ? { reasoning_content: "" } : {};
  if (toolCalls.length > 0) return { role: "assistant", content: text ?? null, tool_calls: toolCalls, ...reasoningField };
  if (text !== null) return { role: "assistant", content: text, ...reasoningField };
  return { role: "assistant", content: null, ...reasoningField };
}
const transcript = [{ role: "system", content: systemText }];
for (const groupId of groupIds) transcript.push(toWire(groupId));

// The incident's three post-fold requests end at wire groups 270, 272, 274.
// The first one was served before groups 269–270 were persisted; the later two
// saw the stored summary rows in the joined row range.
const TURNS = [
  { name: "folded-1", endGroup: 270, dbLimit: 389, expectedMessages: 29 },
  { name: "folded-2", endGroup: 272, dbLimit: 395, expectedMessages: 31 },
  { name: "folded-3", endGroup: 274, dbLimit: 398, expectedMessages: 33 },
];
for (const turn of TURNS) {
  turn.messages = transcript.slice(0, turn.endGroup + 1);
}

// ---- isolated proxy --------------------------------------------------------
const gateway = await startGateway();
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const json = (port, path, body, headers = {}, method = body === undefined ? "GET" : "POST") => new Promise((resolve, reject) => {
  const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  const req = httpRequest({ hostname: "127.0.0.1", port, path, method, agent: false, timeout: 30000, headers: { connection: "close", ...(bytes ? { "content-type": "application/json", "content-length": bytes.length } : {}), ...headers } }, res => {
    const chunks = []; res.on("data", chunk => chunks.push(chunk)); res.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
      resolve({ status: res.statusCode, body: parsed, text });
    });
  });
  req.once("error", reject); req.end(bytes);
});
async function eventually(fn, label, timeout = 30000) {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { const result = await fn(); if (result) return result; } catch (error) { last = error; } await pause(100); }
  throw new Error("timed out: " + label + (last ? " (" + last.message + ")" : ""));
}
async function reservePort() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}
const guard = pathToFileURL(join(repo, "scripts/fixtures/e2e-mock/loopback-guard.mjs")).href;
async function runTurn(turn, index) {
  const turnRoot = join(root, "turn-" + index);
  const home = join(turnRoot, "home"), stateDir = join(turnRoot, "state"), cache = join(turnRoot, "cache"), configHome = join(turnRoot, "config"), data = join(turnRoot, "data"), temporary = join(turnRoot, "tmp"), sessions = join(turnRoot, "sessions");
  for (const dir of [home, stateDir, cache, configHome, data, temporary, sessions, join(cache, "billion-context"), join(stateDir, "billion-context")]) mkdirSync(dir, { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) {
    const from = join(source, "index.db" + suffix);
    if (existsSync(from)) copyFileSync(from, join(sessions, "index.db" + suffix));
  }
  const database = new DatabaseSync(join(sessions, "index.db"));
  try {
    database.exec("BEGIN IMMEDIATE");
    database.prepare("DELETE FROM messages WHERE session_id = ? AND seq > ?").run(sessionId, turn.dbLimit);
    database.prepare("DELETE FROM refs WHERE session_id = ? AND ord > ?").run(sessionId, turn.dbLimit);
    const tail = JSON.parse(database.prepare("SELECT tail_json FROM sessions WHERE session_id = ?").get(sessionId).tail_json);
    tail.tailSeqs = (tail.tailSeqs ?? []).filter(seq => seq <= turn.dbLimit);
    database.prepare("UPDATE sessions SET tail_json = ? WHERE session_id = ?").run(JSON.stringify(tail), sessionId);
    database.exec("COMMIT");
  } finally { database.close(); }
  const configFile = join(configHome, "billion-context.json");
  writeFileSync(configFile, JSON.stringify({
    upstream: gateway.origin, upstreamProxyMode: "direct", autoUpdate: false, advisoryCheck: false, releaseNotesCheck: false,
    remoteAnnouncementsUrl: gateway.origin + "/announcements", mitm: { enabled: false }, modelContextLimit: contextWindow,
    storage: { unified: "full", jsonWriter: "off", sqliteAutoDownload: false },
    rollout: { installId: "incident-replay", features: { snapshotRender: true, snapshotRenderShadow: false, pluginLaneServerHistory: true } },
    compress: { preserveRecentMessages: 2, preserveRecentTokens: 0, minCompressRangeChars: 1, minSummaryLength: 1, maxSummaryLength: 8000, requireNudge: false, requireRecommendation: false },
    providers: { [gateway.origin]: { models: { [model]: { context: contextWindow, output: 512 } }, calibration: { disabled: true } } },
  }, null, 2));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:BILI_|BILLION_CONTEXT_|ACP_|DSH_|CODEX_|OPENAI_|ANTHROPIC_|NODE_OPTIONS$|NODE_TEST_CONTEXT$|PORT$|HOME$|USERPROFILE$|XDG_|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$)/i.test(key)));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: stateDir, XDG_CACHE_HOME: cache, XDG_DATA_HOME: data,
    TEMP: temporary, TMP: temporary, TMPDIR: temporary, BILI_CONFIG_FILE: configFile, BILI_SESSIONS_DIR: sessions,
    BILI_STORAGE_UNIFIED: "full", BILI_STORAGE_JSON_WRITER: "off", BILI_SQLITE_AUTO_DOWNLOAD: "0",
    ACP_AUTO_UPDATE: "0", BILI_ADVISORY_CHECK: "0", BILI_RELEASE_NOTES_CHECK: "0", BILI_MITM: "0", BILI_SESSION_GC: "0",
    BILI_PLUGIN_SNAPSHOT: "1", BILI_UPSTREAM_TIMEOUT_MS: "15000", BILI_UPSTREAM_FIRST_BYTE_MS: "15000", NO_PROXY: "*",
  });
  const port = await reservePort();
  const child = spawn(process.execPath, ["--import", guard, entry, "start", "--host", "127.0.0.1", "--port", String(port), "--config", configFile, "--no-auto-update"], { cwd: turnRoot, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "", exit = null;
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-30000); });
  child.on("exit", (code, signal) => { exit = { code, signal }; });
  const stop = async () => {
    if (!exit) {
      try { await json(port, "/__bili/shutdown", {}); } catch { /* the kill below owns the child */ }
      const deadline = Date.now() + 8000;
      while (!exit && Date.now() < deadline) await pause(100);
      if (!exit) { child.kill("SIGKILL"); while (!exit) await pause(50); }
    }
  };
  try {
    await eventually(async () => {
      if (exit) throw new Error("candidate exited (" + JSON.stringify(exit) + "): " + stderr.slice(-6000));
      const health = await json(port, "/__bili/health");
      return health.status === 200 && health.body.ok === true;
    }, "candidate proxy ready");
    const before = gateway.http.length;
    const headers = { "x-bili-plugin": "incident-replay", "x-bili-plugin-conversation": sessionId, "x-bili-plugin-agent": agent, "x-bili-plugin-model": model, "x-bili-plugin-context-window": String(contextWindow), "x-accel-compress": "off", "x-accel-rid": randomUUID() };
    const started = Date.now();
    const response = await json(port, "/bili/" + gateway.origin + "/v1/chat/completions", { model, max_tokens: 4096, stream: false, messages: turn.messages }, headers);
    assert.equal(response.status, 200, turn.name + " failed: " + response.text.slice(0, 1000));
    const record = gateway.http.slice(before).filter(call => call.path === "/v1/chat/completions").at(-1);
    assert(record, turn.name + " did not reach the upstream");
    const outbound = record.body.messages;
    const summaryIndexes = outbound.flatMap((message, index) => typeof message.content === "string" && message.content.includes("[Compressed conversation section]") ? [index] : []);
    return { name: turn.name, dbLimit: turn.dbLimit, summaryIndexes, outbound, bytes: Buffer.byteLength(JSON.stringify(outbound)), ms: Date.now() - started };
  } finally {
    await stop();
  }
}

const results = [];
try {
  for (let i = 0; i < TURNS.length; i++) results.push(await runTurn(TURNS[i], i));
} finally {
  await gateway.close();
  if (!keep) rmSync(root, { recursive: true, force: true });
  else console.log("kept: " + root);
}

// ---- assertions -----------------------------------------------------------
const [first, second, third] = results;
const evidence = {
  session: sessionId, model, contextWindow, expect,
  turns: results.map(result => ({ name: result.name, dbLimit: result.dbLimit, outboundMessages: result.outbound.length, outboundBytes: result.bytes, summaryIndexes: result.summaryIndexes, localMs: result.ms })),
};
function prefixOf(prefix, whole) {
  return JSON.stringify(whole.slice(0, prefix.length)) === JSON.stringify(prefix);
}
function firstByteDifference(a, b) {
  const ab = Buffer.from(JSON.stringify(a)), bb = Buffer.from(JSON.stringify(b));
  let i = 0;
  while (i < ab.length && i < bb.length && ab[i] === bb[i]) i++;
  return i;
}
function toolPair(outbound) {
  const callIndexes = outbound.flatMap((message, index) => message.tool_calls?.length ? [index] : []);
  const resultIndexes = outbound.flatMap((message, index) => message.role === "tool" ? [index] : []);
  assert(callIndexes.length > 0 && resultIndexes.length > 0, "the folded view must retain at least one old tool pair");
  const callIndex = callIndexes[0], resultIndex = resultIndexes[0];
  assert.equal(outbound[resultIndex].tool_call_id, outbound[callIndex].tool_calls[0].id, "tool call and result must stay paired");
  return { callIndex, resultIndex };
}
console.log("incident replay evidence: " + JSON.stringify(evidence, null, 2));
for (const result of results) {
  assert.equal(result.outbound.length, TURNS.find(turn => turn.name === result.name).expectedMessages + 0, result.name + " outbound message count changed: " + result.outbound.length);
}
if (expect === "folded") {
  assert.deepEqual(second.summaryIndexes, first.summaryIndexes, "the second folded request moved the summaries");
  assert.deepEqual(third.summaryIndexes, first.summaryIndexes, "the third folded request moved the summaries");
  assert.equal(first.summaryIndexes.length, 2, "both summaries must be present");
  const pair = toolPair(first.outbound);
  assert(first.summaryIndexes.every(index => index < pair.callIndex), "summaries must stay before the retained tool pair");
  assert(prefixOf(first.outbound, second.outbound), "turn two must preserve the first request byte-for-byte and append only");
  assert(prefixOf(second.outbound, third.outbound), "turn three must preserve the second request byte-for-byte and append only");
  console.log("\nOK incident replay: summaries " + JSON.stringify(first.summaryIndexes) + " stayed at the block anchors; outbound " + first.outbound.length + " → " + second.outbound.length + " → " + third.outbound.length + " messages, prefix-stable");
} else {
  assert.notDeepEqual(second.summaryIndexes, first.summaryIndexes, "the older build must reproduce the summary relocation");
  assert(second.summaryIndexes.some(index => index > toolPair(first.outbound).callIndex), "the older build must move summaries past the tool pair");
  assert(!prefixOf(first.outbound, second.outbound), "the older build must change the first request's prefix");
  const offset = firstByteDifference(first.outbound, second.outbound);
  const before = Buffer.byteLength(JSON.stringify(first.outbound.slice(0, first.summaryIndexes[0])));
  console.log("\nREGRESSION reproduced: summaries " + JSON.stringify(first.summaryIndexes) + " → " + JSON.stringify(second.summaryIndexes) + "; first differing byte " + offset + " (message " + first.summaryIndexes[0] + ", " + before + " bytes before it); ledger recorded 120,221");
  assert(offset > 100000 && offset < 130000, "the reproduced divergence is outside the incident's byte range: " + offset);
}
