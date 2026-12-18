#!/usr/bin/env node
// Fold-seam E2E: a real candidate proxy in front of a loopback mock gateway,
// driven the way the desktop client drives it — every turn re-sends the whole
// transcript and the proxy projects it. No installed plugin, no user profile,
// no real model.
//
//   node scripts/check-fold-seam.mjs                     # candidate must hold the seam
//   node scripts/check-fold-seam.mjs --expect regressed  # older build must reproduce it
//   node scripts/check-fold-seam.mjs --bili <pkg|dist> --tail-tokens 200 --keep
//
// The scenario lets one over-window turn fold the history for real, freezes the
// state the desktop incident persisted (tail_json keeps two rows, tailFolded is
// true), restarts the proxy, and drives the next turns. A build with the 0.8.1
// anchoring bug logs block-unanchored / legacy fallback there; a working build
// keeps sending the folded view. A separate B10 scenario adds a stored summary
// past a retained tool pair between two folded requests.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer, request } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";
import { startGateway } from "./fixtures/e2e-mock/gateway.mjs";
import { readBiliBuild } from "./read-bili-build.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const argv = process.argv.slice(2);
let bili = join(repo, "vendor/billion-context"), expect = "folded", tailTokens = "200", keep = false, replay = false, incidentArchive;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--bili" && argv[i + 1]) bili = resolve(argv[++i]);
  else if (argv[i] === "--expect" && argv[i + 1]) expect = argv[++i];
  else if (argv[i] === "--tail-tokens" && argv[i + 1]) tailTokens = argv[++i];
  else if (argv[i] === "--keep") keep = true;
  else if (argv[i] === "--reasoning-replay") replay = true;
  else if (argv[i] === "--incident-archive" && argv[i + 1]) { replay = true; incidentArchive = resolve(argv[++i]); }
  else if (argv[i] === "--help") { console.log("usage: node scripts/check-fold-seam.mjs [--bili <package|dist/index.js>] [--expect folded|regressed|regressed-087] [--tail-tokens <n>] [--reasoning-replay | --incident-archive <requests.sqlite>] [--keep]"); process.exit(0); }
  else throw new Error("unknown argument: " + argv[i]);
}
assert(expect === "folded" || expect === "regressed" || expect === "regressed-087", "--expect must be folded, regressed or regressed-087");
const entry = bili.endsWith(".js") ? bili : join(bili, "dist/index.js");
assert(existsSync(entry), "candidate not found: " + entry);

const root = mkdtempSync(join(tmpdir(), "bili-fold-seam-"));
const home = join(root, "home"), state = join(root, "state"), cache = join(root, "cache"), configHome = join(root, "config"), data = join(root, "data"), temporary = join(root, "tmp"), sessions = join(data, "billion-context/sessions");
for (const dir of [home, state, cache, configHome, data, temporary, sessions, join(cache, "billion-context"), join(state, "billion-context")]) mkdirSync(dir, { recursive: true });
const configFile = join(configHome, "billion-context.json"), egressLog = join(root, "blocked-egress.log");
const proxyLogPath = join(state, "billion-context/bili.log");
const archivePath = join(state, "billion-context/fold-archive/requests.sqlite");
const proxyLog = () => existsSync(proxyLogPath) ? readFileSync(proxyLogPath, "utf8") : "";
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:BILI_|BILLION_CONTEXT_|ACP_|DSH_|CODEX_|OPENAI_|ANTHROPIC_|NODE_OPTIONS$|NODE_TEST_CONTEXT$|PORT$|HOME$|USERPROFILE$|XDG_|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$)/i.test(key)));
Object.assign(env, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: configHome, XDG_STATE_HOME: state, XDG_CACHE_HOME: cache, XDG_DATA_HOME: data, TEMP: temporary, TMP: temporary, TMPDIR: temporary,
  BILI_CONFIG_FILE: configFile, BILI_SESSIONS_DIR: sessions, BILI_E2E_EGRESS_LOG: egressLog, BILI_PERSIST_TAIL_TOKENS: tailTokens,
  BILI_STORAGE_UNIFIED: "full", BILI_STORAGE_JSON_WRITER: "off", BILI_SQLITE_AUTO_DOWNLOAD: "0",
  ACP_AUTO_UPDATE: "0", BILI_ADVISORY_CHECK: "0", BILI_RELEASE_NOTES_CHECK: "0", BILI_MITM: "0", BILI_SESSION_GC: "0",
  BILI_PLUGIN_SNAPSHOT: "1", BILI_UPSTREAM_TIMEOUT_MS: "5000", BILI_UPSTREAM_FIRST_BYTE_MS: "5000", NO_PROXY: "*" });
writeFileSync(join(cache, "billion-context/models-dev.json"), JSON.stringify({ models: { "openai/mock-model": 1000000 }, costs: { "openai/mock-model": { input: 1, output: 1 } } }));

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const json = (port, path, body, headers = {}, method = body === undefined ? "GET" : "POST") => new Promise((resolve, reject) => {
  const bytes = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  const req = request({ hostname: "127.0.0.1", port, path, method, agent: false, timeout: 12000, headers: { connection: "close", ...(bytes ? { "content-type": "application/json", "content-length": bytes.length } : {}), ...headers } }, res => {
    const chunks = []; res.on("data", chunk => chunks.push(chunk)); res.once("error", reject); res.once("aborted", () => reject(new Error("response aborted: " + path)));
    res.once("end", () => { const text = Buffer.concat(chunks).toString("utf8"); let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; } resolve({ status: res.statusCode, headers: res.headers, body: parsed, text }); });
  });
  req.once("timeout", () => req.destroy(new Error("request timed out: " + path))); req.once("error", reject); req.end(bytes);
});
async function eventually(fn, label, timeout = 15000) {
  const end = Date.now() + timeout; let last;
  while (Date.now() < end) { try { const result = await fn(); if (result) return result; } catch (error) { last = error; } await pause(50); }
  throw new Error("timed out: " + label + (last ? " (" + last.message + ")" : ""));
}
async function reservePort() { const server = createServer(); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve)); const port = server.address().port; await new Promise(resolve => server.close(resolve)); return port; }

const gateway = await startGateway();
// Keep the large incident transcript and the original fold/rejection assertions.
// The split upstream adds prompt/tool overhead; 10K still forces compression
// while allowing the mandatory retained tail and real summary to fit.
const seamWindow = 10000;
const configuration = { upstream: gateway.origin, upstreamProxyMode: "direct", autoUpdate: false, advisoryCheck: false, releaseNotesCheck: false, remoteAnnouncementsUrl: gateway.origin + "/announcements", mitm: { enabled: false }, modelContextLimit: seamWindow,
  storage: { unified: "full", jsonWriter: "off", sqliteAutoDownload: false },
  rollout: { installId: "fold-seam-install", features: { snapshotRender: true, snapshotRenderShadow: false, pluginLaneServerHistory: true } },
  compress: { preserveRecentMessages: 2, preserveRecentTokens: 0, minCompressRangeChars: 1, minSummaryLength: 1, maxSummaryLength: 2000, requireNudge: false, requireRecommendation: false },
  providers: { [gateway.origin]: { models: { "mock-model": { context: seamWindow, output: 512 } }, calibration: { disabled: true } } } };

const guard = pathToFileURL(join(repo, "scripts/fixtures/e2e-mock/loopback-guard.mjs")).href;
let proxy;
async function startProxy(debug = false) {
  writeFileSync(configFile, JSON.stringify({ ...configuration, debug }, null, 2));
  const port = await reservePort();
  const child = spawn(process.execPath, ["--import", guard, entry, "start", "--host", "127.0.0.1", "--port", String(port), "--config", configFile, "--no-auto-update"], { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const run = { child, port, stdout: "", stderr: "", exit: null };
  child.stdout.on("data", chunk => { run.stdout = (run.stdout + chunk).slice(-40000); });
  child.stderr.on("data", chunk => { run.stderr = (run.stderr + chunk).slice(-40000); });
  run.exited = new Promise(resolve => { child.once("error", error => { run.exit = { code: null, error: error.message }; resolve(run.exit); }); child.once("exit", (code, signal) => { run.exit = { code, signal }; resolve(run.exit); }); });
  try {
    await eventually(async () => {
      if (run.exit) throw new Error("candidate exited (" + JSON.stringify(run.exit) + "): " + run.stderr.slice(-6000));
      const result = await json(port, "/__bili/health");
      return result.status === 200 && result.body.ok === true && result.body.pid === child.pid;
    }, "candidate proxy ready");
  } catch (error) { child.kill("SIGKILL"); throw new Error(error.message + "\n" + run.stderr.slice(-6000)); }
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
const headers = cid => ({ "x-bili-plugin": "fold-seam-e2e", "x-bili-plugin-conversation": cid, "x-bili-plugin-agent": "main", "x-bili-plugin-model": "mock-model", "x-bili-plugin-context-window": String(seamWindow), "x-accel-compress": "off", "x-accel-rid": randomUUID() });
// DSH pins one id per core message (an assistant turn splits into a reasoning
// core, a text core and one core per tool call). Keep the ids of early wire
// messages stable and mint fresh ones for the rest, so a provider switch looks
// like the real incident: some pre-turn refs still match, most do not.
function coreIdList(messages, tag, keep = () => false) {
  const ids = [];
  for (const [wireIndex, message] of messages.entries()) {
    if (wireIndex === 0 && (message.role === "system" || message.role === "developer")) continue;
    const id = kind => keep(wireIndex) ? `stable_${wireIndex}_${kind}` : `${tag}_${wireIndex}_${kind}`;
    if (message.role === "assistant") {
      if (typeof message.reasoning_content === "string" && message.reasoning_content.length > 0) ids.push(id("r"));
      if (typeof message.content === "string" && message.content.length > 0) ids.push(id("t"));
      for (const [index, call] of (message.tool_calls ?? []).entries()) ids.push(id("c" + index + "_" + call.id));
    } else {
      ids.push(id("m"));
    }
  }
  return ids;
}
const chat = (cid, messages) => json(proxy.port, "/bili/" + gateway.origin + "/v1/chat/completions", { model: "mock-model", max_tokens: 4096, stream: false, messages }, headers(cid));
const snapshot = async cid => { const result = await json(proxy.port, "/__bili/plugin/snapshot?conversationId=" + encodeURIComponent(cid)); assert.equal(result.status, 200, result.text); assert.equal(result.body.ok, true, result.text); return result.body; };
const detail = async id => { const result = await json(proxy.port, "/__bili/sessions/" + encodeURIComponent(id) + "/detail"); assert.equal(result.status, 200, result.text); return result.body; };
const compressTool = (cid, content) => json(proxy.port, "/__bili/plugin/tool", { conversationId: cid, tool: "compress", args: { content }, nativeCaller: true, toolCallId: "fold_seam_compress_" + randomUUID() });

const BODY = "foldable local history body. ";
const marker = "FOLD_SEAM_MARKER: ";
const summaryMarker = "FOLD_SEAM_STORED_SUMMARY";
const keptToolId = "call_fold_seam_keep";
const keptToolResult = "FOLD_SEAM_KEEP_RESULT";
const history = [];
for (let i = 0; i < 16; i++) history.push({ role: i % 2 === 0 ? "user" : "assistant", content: marker + i + ": " + BODY.repeat(80) });
const firstTurn = [...history, { role: "user", content: marker + "FINAL: acknowledge the completed history." }];
const inspectTail = id => {
  const database = new DatabaseSync(join(sessions, "index.db"), { readOnly: true });
  try {
    database.exec("PRAGMA busy_timeout = 5000; BEGIN");
    const row = database.prepare("select tail_json from sessions where session_id = ?").get(id);
    const live = database.prepare("select count(*) as n from messages where session_id = ? and retired_at is null").get(id);
    const parsed = row ? JSON.parse(row.tail_json ?? "{}") : {};
    return { tailSeqs: (parsed.tailSeqs ?? []).length, tailFolded: parsed.tailFolded === true, live: live?.n ?? 0 };
  } finally { database.close(); }
};
const injectTrimmedTail = id => {
  const database = new DatabaseSync(join(sessions, "index.db"));
  try {
    const seqs = database.prepare("select seq from messages where session_id = ? and retired_at is null order by seq desc limit 2").all(id).map(row => row.seq).reverse();
    database.prepare("update sessions set tail_json = ? where session_id = ?").run(JSON.stringify({ tailSeqs: seqs, tailFolded: true, pluginSnapshotSeqs: [] }), id);
  } finally { database.close(); }
};
function injectStoredSummary(sessionId, summary, reply, blockWithoutAnchor, keepOne = false) {
  const database = new DatabaseSync(join(sessions, "index.db"));
  try {
    database.exec("BEGIN IMMEDIATE");
    const last = database.prepare("SELECT max(seq) AS seq FROM messages WHERE session_id = ?").get(sessionId);
    assert(Number.isInteger(last.seq), "the session must have persisted history");
    const session = database.prepare("SELECT tail_json FROM sessions WHERE session_id = ?").get(sessionId);
    const tail = JSON.parse(session.tail_json);
    const putContent = database.prepare(`
      INSERT INTO content (hash, byte_len, refcount, bytes) VALUES (?, ?, 1, ?)
      ON CONFLICT(hash) DO UPDATE SET refcount = refcount + 1
    `);
    const putMessage = database.prepare(`
      INSERT INTO messages (session_id, seq, msg_id, role, kind, content_hash, identity) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    // The next client turn appends this reply. A matching ordinary row past
    // the summary makes the snapshot join include the summary's stored row.
    const overlap = { id: "fold-seam-reply-overlap", role: reply.role, contentType: "text", text: reply.content };
    const hash = value => createHash("sha256").update(value).digest("hex");
    for (const [offset, message] of [summary, overlap].entries()) {
      const seq = last.seq + offset + 1;
      const { id, ...content } = message;
      const bytes = Buffer.from(JSON.stringify(message));
      const digest = hash(bytes);
      putContent.run(digest, bytes.length, bytes);
      putMessage.run(sessionId, seq, id, content.role, content.contentType, digest, hash(JSON.stringify(content)));
      tail.tailSeqs.push(seq);
    }
    database.prepare("UPDATE sessions SET tail_json = ? WHERE session_id = ?").run(JSON.stringify(tail), sessionId);
    if (blockWithoutAnchor) {
      const changed = database.prepare(`
        UPDATE messages SET msg_id = 'old-render-id-' || seq
        WHERE session_id = ? AND seq <> coalesce(?, -1) AND msg_id IN (
          SELECT value FROM blocks, json_each(blocks.payload_json, '$.effectiveMessageIds')
          WHERE blocks.session_id = ? AND blocks.block_id = ?
        )
      `).run(sessionId, keepOne ? database.prepare(`
        SELECT min(seq) AS seq FROM messages
        WHERE session_id = ? AND msg_id IN (
          SELECT value FROM blocks, json_each(blocks.payload_json, '$.effectiveMessageIds')
          WHERE blocks.session_id = ? AND blocks.block_id = ?
        )
      `).get(sessionId, sessionId, blockWithoutAnchor).seq : null, sessionId, blockWithoutAnchor);
      assert(changed.changes > 0, "the fixture must replace persisted IDs of covered messages");
    }
    database.exec("COMMIT");
  } finally { database.close(); }
}

function outboundPlacement(messages) {
  const summaryIndexes = messages.flatMap((msg, index) =>
    typeof msg.content === "string" && msg.content.includes(summaryMarker) ? [index] : []);
  assert.equal(summaryIndexes.length, 1, "the folded request must carry exactly one summary");
  const calls = messages.flatMap((msg, index) => msg.tool_calls?.some(call => call.id === keptToolId) ? [index] : []);
  const results = messages.flatMap((msg, index) => msg.role === "tool" && msg.tool_call_id === keptToolId ? [index] : []);
  assert.equal(calls.length, 1, "the old tool call must remain on the wire");
  assert.equal(results.length, 1, "the old tool result must remain on the wire");
  const [callIndex] = calls, [resultIndex] = results;
  assert.equal(resultIndex, callIndex + 1, "the tool call and result must stay together");
  assert(messages[resultIndex].content.includes(keptToolResult), "the retained result must keep its content");
  return { summaryIndex: summaryIndexes[0], callIndex, resultIndex };
}

const repeats = text => (text.match(/foldable local history body/g) ?? []).length;
const forwarded = () => gateway.http.filter(record => record.path === "/v1/chat/completions");

function capturedMessages() {
  const record = forwarded().at(-1);
  const messages = record.body.messages;
  assert(record.decoded.includes('"messages":' + JSON.stringify(messages)), "the serialized messages must match the captured wire bytes");
  return messages;
}

const sha256 = value => createHash("sha256").update(value).digest("hex");
const traceEvents = log => log.split(/\r?\n/).flatMap(line => {
  const marker = "[fold-trace] ";
  const at = line.indexOf(marker);
  return at === -1 ? [] : [JSON.parse(line.slice(at + marker.length))];
});
function withArchive(run) {
  const db = new DatabaseSync(archivePath, { timeout: 2000 });
  try { return run(db); } finally { db.close(); }
}
const archived = (rid, stage, attempt = 0) => {
  const row = withArchive(db => db.prepare("SELECT * FROM capture WHERE rid = ? AND stage = ? AND attempt = ?").get(rid, stage, attempt));
  assert(row, "missing archived " + stage + " for " + rid + "/" + attempt);
  return { ...row, body: Buffer.from(row.body), headers: JSON.parse(row.headers) };
};

async function checkArchive() {
  const build = readBiliBuild(entry);
  const archiveBlock = build.match(/\/\/ <bili-fold-archive>[\s\S]*?\/\/ <\/bili-fold-archive>/)?.[0];
  assert(archiveBlock, "candidate must include the archive helper");
  const capture = runInNewContext(archiveBlock + "\n__biliArchiveCapture", { Buffer, Headers });
  const oversized = Buffer.alloc(16 * 1024 * 1024 + 1);
  const skipped = [];
  capture({ emit: (...args) => skipped.push(args) }, "inbound", 0, oversized, {}, "");
  assert.deepEqual(skipped.map(([event, data]) => [event, data.status, data.reason]), [
    ["archive", "skipped", "record-too-large"],
  ]);

  const cid = "fold-archive-content";
  const path = "/v1/chat/completions";
  const attachment = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XlQAAAABJRU5ErkJggg==";
  const argumentsJson = JSON.stringify({ query: "ARCHIVE_工具参数" });
  const body = Buffer.from(JSON.stringify({ model: "mock-model", max_tokens: 256, stream: true, messages: [
    { role: "user", content: "ARCHIVE_正文 " + BODY.repeat(60) },
    { role: "assistant", tool_calls: [{ id: keptToolId, type: "function", function: { name: "lookup", arguments: argumentsJson } }] },
    { role: "tool", tool_call_id: keptToolId, content: keptToolResult },
    { role: "user", content: [{ type: "text", text: "Inspect this image." }, { type: "image_url", image_url: { url: attachment } }] },
  ] }, null, 2));
  const plan = gateway.planPath(path, [{ kind: "empty" }]);
  const start = proxyLog().length, observedStart = forwarded().length;
  try {
    const reply = await json(proxy.port, "/bili/" + gateway.origin + path, gzipSync(body), {
      ...headers(cid), "content-encoding": "gzip", "x-accel-compress": "gzip",
      "x-request-id": "archive-headers", authorization: "Bearer ARCHIVE_CREDENTIAL", cookie: "secret=ARCHIVE_COOKIE",
      "x-api-key": "ARCHIVE_API_KEY",
    });
    assert.equal(reply.status, 200, reply.text);
    assert.match(reply.text, /MOCK_REPLY_/);
    assert.equal(plan.remaining(), 0);
  } finally { plan.cancel(); }
  const events = traceEvents(proxyLog().slice(start));
  const sends = events.filter(event => event.event === "send");
  assert.deepEqual(sends.map(send => send.attempt), [1, 2]);
  assert.equal(new Set(sends.map(send => send.rid)).size, 1);
  const rid = sends[0].rid;
  const incoming = archived(rid, "inbound");
  assert.deepEqual(incoming.body, body);
  const parsed = JSON.parse(incoming.body);
  assert.equal(parsed.messages[1].tool_calls[0].function.arguments, argumentsJson);
  assert.equal(parsed.messages[3].content[1].image_url.url, attachment);
  assert.equal(incoming.body_encoding, "");
  assert.equal(incoming.headers["content-encoding"], "gzip");
  assert.equal(incoming.headers["x-request-id"], "archive-headers");
  assert.equal(incoming.headers.authorization, null);
  assert.equal(incoming.headers.cookie, null);
  assert.equal(incoming.headers["x-api-key"], null);
  const observed = forwarded().slice(observedStart);
  assert.equal(observed.length, 2);
  for (const [index, send] of sends.entries()) {
    const outgoing = archived(rid, "outbound", send.attempt);
    assert.deepEqual(outgoing.body, observed[index].decoded);
    assert.equal(send.sha256, sha256(outgoing.body));
    assert.equal(outgoing.body_encoding, "");
    assert.equal(outgoing.headers["content-encoding"], "gzip");
    assert.equal(outgoing.headers["content-encoding"], observed[index].headers["content-encoding"]);
    assert(events.some(event => event.event === "archive" && event.rid === rid && event.stage === "outbound" &&
      event.attempt === send.attempt && event.status === "saved"));
  }
  assert.doesNotMatch(JSON.stringify(events), /ARCHIVE_|iVBORw0KGgo/);

  // Seed the byte accounting at capacity without allocating hundreds of MiB in every CI run.
  const maxPayload = 240 * 1024 * 1024;
  withArchive(db => {
    const insert = db.prepare("INSERT INTO capture(created_at,rid,stage,attempt,headers,body_encoding,body,bytes) VALUES(?,?,'inbound',0,'{}','',x'78',?)");
    insert.run(Date.now(), "capacity-oldest", maxPayload - 1024 * 1024);
    insert.run(Date.now(), "capacity-newer", 1024 * 1024);
  });
  assert.equal((await chat("archive-capacity", [{ role: "user", content: "capacity" }])).status, 200);
  withArchive(db => {
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM capture WHERE rid='capacity-oldest'").get().count, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM capture WHERE rid='capacity-newer'").get().count, 1);
    assert(db.prepare("SELECT SUM(bytes) AS bytes FROM capture").get().bytes <= maxPayload);
    db.prepare("UPDATE capture SET created_at = ? WHERE rid = 'capacity-newer'").run(Date.now() - 73 * 60 * 60 * 1000);
  });

  renameSync(archivePath, archivePath + ".test-backup");
  try {
    mkdirSync(archivePath);
    const logStart = proxyLog().length;
    assert.equal((await chat("archive-storage-failure", [{ role: "user", content: "still forwarded" }])).status, 200);
    const skipped = traceEvents(proxyLog().slice(logStart)).filter(event => event.event === "archive" && event.reason === "storage-unavailable");
    assert.deepEqual(skipped.map(event => event.stage), ["inbound", "outbound"]);
    assert(skipped.every(event => event.status === "skipped"));
  } finally {
    rmSync(archivePath, { recursive: true, force: true });
    renameSync(archivePath + ".test-backup", archivePath);
  }

  await stopProxy(proxy);
  proxy = await startProxy();
  const remaining = withArchive(db => {
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM capture WHERE rid='capacity-newer'").get().count, 0);
    return db.prepare("SELECT COUNT(*) AS count FROM capture").get().count;
  });
  assert(remaining > 0);
  assert.equal((await chat("archive-disabled", [{ role: "user", content: "no new capture" }])).status, 200);
  assert.equal(withArchive(db => db.prepare("SELECT COUNT(*) AS count FROM capture").get().count), remaining);
  console.log("OK fold archive: decoded input, redacted headers, inline attachment, two byte-exact sends, eviction, expiry, oversize and failure isolation");
}

function checkFoldTrace(events, sessionId, blockId, coveredCount) {
  events = events.filter(event => event.session === sessionId);
  const compress = events.find(event => event.event === "compress");
  assert(compress?.ranges[0].every(endpoint => endpoint.visible && endpoint.ref && endpoint.id));
  assert(events.some(event => event.rid === compress.rid && event.event === "compress-result" && event.blocksCreated === 1));
  const tool = archived(compress.rid, "tool");
  assert.equal(JSON.parse(tool.body).tool, "compress");
  assert.equal(JSON.parse(JSON.parse(tool.body).args.content)[0].summary, summaryMarker);
  const send = events.findLast(event => event.event === "send");
  assert(send && send.rid !== compress.rid);
  const request = events.filter(event => event.rid === send.rid);
  const observed = forwarded().at(-1);
  assert.equal(send.sha256, sha256(observed.decoded));
  assert.equal(send.bytes, observed.decoded.length);
  const items = request.filter(event => event.event === "wire-message" && event.group === "messages" && event.attempt === send.attempt);
  assert.deepEqual(items.map(item => [item.index, item.sha256]), observed.body.messages.map((item, index) => [index, sha256(JSON.stringify(item))]));
  const coverage = request.find(event => event.event === "coverage" && event.block === blockId);
  assert.equal(coverage?.expected, coveredCount);
  assert.equal(coverage.matchedRows, 0);
  const missing = request.filter(event => event.event === "coverage-message" && event.block === blockId);
  assert.equal(missing.filter(event => event.match === "missing").length, coveredCount);
  const inbound = request.filter(event => event.stage === "inbound" && event.event === "message");
  const rendered = request.filter(event => event.stage === "render" && event.event === "message");
  for (const entry of missing) {
    assert(inbound.some(message => message.id === entry.id));
    assert(!rendered.some(message => message.id === entry.id));
  }
  assert(rendered.some(message => message.block === blockId));
  assert.equal(items.filter(item => item.calls.includes(sha256(keptToolId))).length, 2);
  assert(request.some(event => event.event === "upstream" && event.attempt === send.attempt && event.status === 200));
  assert(request.some(event => event.event === "usage" && event.attempt === send.attempt && event.input === 256));
  assert.doesNotMatch(JSON.stringify(events), /SUMMARY_FIXTURE_|FOLD_SEAM_KEEP_RESULT|call_fold_seam_keep/);
}

async function checkStoredSummaryPrefix(mode = "anchored") {
  const anchorMiss = mode === "missing";
  const partial = mode === "partial";
  const cid = "fold-stored-summary-" + mode;
  const logStart = proxyLog().length;
  const foldable = Array.from({ length: 6 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: "SUMMARY_FIXTURE_OLD_" + index + ": " + BODY.repeat(12),
  }));
  const history = [
    ...foldable,
    { role: "user", content: "SUMMARY_FIXTURE_KEEP: run the tool." },
    { role: "assistant", content: null, tool_calls: [{ id: keptToolId, type: "function", function: { name: "lookup", arguments: "{}" } }] },
    { role: "tool", tool_call_id: keptToolId, content: keptToolResult },
    { role: "user", content: "SUMMARY_FIXTURE_SEED: acknowledge the stored history." },
  ];
  const seed = await chat(cid, history);
  assert.equal(seed.status, 200, seed.text);
  const { sessionId, orderedMessages } = await snapshot(cid);
  const refs = orderedMessages.filter(message => message.ref);
  assert(refs.length >= history.length, "the tool pair and the fold range must both be indexed");
  const fold = await compressTool(cid, JSON.stringify([{
    startId: refs[0].ref, endId: refs[foldable.length - 1].ref, summary: summaryMarker,
  }]));
  assert.equal(fold.status, 200, fold.text);
  assert.equal(fold.body.outcome, "applied", fold.text);
  const activeBlocks = (await detail(sessionId)).blockDetails.filter(block => block.active);
  assert.equal(activeBlocks.length, 1, "the summary relocation fixture requires one active block");
  const [{ blockId }] = activeBlocks;

  const firstInput = [
    ...history,
    seed.body.choices[0].message,
    { role: "user", content: "SUMMARY_FIXTURE_FIRST: continue after the fold." },
  ];
  const first = await chat(cid, firstInput);
  assert.equal(first.status, 200, first.text);
  const firstMessages = capturedMessages();
  const firstPlacement = outboundPlacement(firstMessages);
  assert(firstPlacement.summaryIndex < firstPlacement.callIndex, "the first folded request must place the summary before the tool pair");
  const reply = first.body.choices[0].message;

  await stopProxy(proxy);
  injectStoredSummary(sessionId, {
    id: "acp_summary_" + blockId,
    role: "system",
    contentType: "text",
    text: firstMessages[firstPlacement.summaryIndex].content,
  }, reply, anchorMiss || partial ? blockId : undefined, partial);
  proxy = await startProxy(anchorMiss || partial);

  const followUp = { role: "user", content: "SUMMARY_FIXTURE_SECOND: continue after the restart." };
  const secondInput = [...firstInput, reply, followUp];
  const second = await chat(cid, secondInput);
  assert.equal(second.status, 200, second.text);
  const secondMessages = capturedMessages();
  const log = proxyLog().slice(logStart);
  if (partial) {
    const events = traceEvents(log).filter(event => event.session === sessionId);
    const send = events.findLast(event => event.event === "send");
    assert(send, "the partial coverage request must be traced");
    const request = events.filter(event => event.rid === send.rid);
    const coverage = request.find(event => event.event === "coverage" && event.block === blockId);
    assert.equal(coverage?.expected, foldable.length);
    assert.equal(coverage.matchedRows, 1);
    assert.equal(request.filter(event => event.event === "coverage-message" && event.match === "missing").length, foldable.length - 1);
    assert(request.some(event => event.event === "nudge" && Number.isFinite(event.pendingT1)));
    assert.equal(send.sha256, sha256(forwarded().at(-1).decoded));
    return;
  }
  const secondPlacement = outboundPlacement(secondMessages);
  assert.match(log, /\[snapshot-render\] active: outbound prefix/);
  assert.doesNotMatch(log, /\[snapshot-render\] legacy fallback/);
  if (anchorMiss) {
    assert.match(log, /\[snapshot-render\] client-fold fallback: carried=1 dropped=6/);
    assert.doesNotMatch(log, /re-prepared once after block-unanchored/);
    assert.doesNotMatch(JSON.stringify(secondMessages), /SUMMARY_FIXTURE_OLD_/);
    const send = traceEvents(log).findLast(event => event.event === "send");
    assert(send, "debug logging must record the outbound attempt");
    const events = await eventually(() => {
      const current = traceEvents(proxyLog().slice(logStart));
      return current.some(event => event.rid === send.rid && event.event === "usage") && current;
    }, "gateway usage recorded for the follow-up", 3000);
    checkFoldTrace(events, sessionId, blockId, foldable.length);
  } else {
    assert.doesNotMatch(log, /\[fold-trace\]/, "debug disabled must produce no fold trace");
  }
  assert.equal(secondMessages.length, firstMessages.length + 2, "the second request must append exactly two messages");
  const [assistant, user] = secondMessages.slice(-2);
  assert(assistant.role === reply.role && assistant.content.includes(reply.content), "the reply must be appended");
  assert(user.role === followUp.role && user.content.includes(followUp.content), "the follow-up must be appended");
  // Serialize a slice so the array's closing bracket is in the same position.
  const prefixIdentical = JSON.stringify(secondMessages.slice(0, firstMessages.length)) === JSON.stringify(firstMessages);
  console.log("stored summary evidence: " + JSON.stringify({ firstPlacement, secondPlacement, prefixIdentical }));
  assert.equal(secondPlacement.summaryIndex, firstPlacement.summaryIndex, "a stored summary must stay at the original wire position");
  const firstDifference = firstMessages.findIndex((message, index) => JSON.stringify(message) !== JSON.stringify(secondMessages[index]));
  assert(prefixIdentical, "folded prefix changed at message " + firstDifference + ": " +
    JSON.stringify([firstMessages[firstDifference], secondMessages[firstDifference]]).slice(-1100));
}

async function checkReasoningReplay() {
  const cid = "fold-reasoning-replay";
  const summary = "REASONING_REPLAY_FOLD_SUMMARY";
  const original = [{ role: "system", content: "Replay test" }, { role: "user", content: "Replay retained start" }];
  for (let i = 0; i < 48; i++) {
    const id = "call_replay_" + i;
    original.push(
      { role: "assistant", content: null, reasoning_content: "OLD_REPLAY_REASONING_" + i, tool_calls: [
        { id, type: "function", function: { name: "lookup", arguments: JSON.stringify({ index: i }) } },
      ] },
      { role: "tool", tool_call_id: id, content: "Replay tool result " + i },
    );
  }
  original.push({ role: "user", content: "Switch provider after this turn" });
  const first = original.map(({ reasoning_content, ...message }) => message).concat(
    { role: "assistant", content: "Reply before provider switch" },
    { role: "user", content: "First request after the switch" },
  );
  const second = first.concat(
    { role: "assistant", content: "Reply after provider switch", reasoning_content: "NEW_REPLAY_REASONING" },
    { role: "user", content: "Second request after the switch" },
  );
  const turns = incidentArchive ? readReasoningIncident(incidentArchive) : [original, first, second];
  const model = incidentArchive ? "deepseek-v4.1-flash" : "mock-model";
  const context = incidentArchive ? 572000 : 16000;
  configuration.providers[gateway.origin].models[model] = { context, output: 512 };
  configuration.rollout.features.pluginFullResendWatermark = true;
  proxy = await startProxy(true);
  const send = async (messages, extra = {}, extraHeaders = {}) => {
    const response = await json(proxy.port, "/bili/" + gateway.origin + "/v1/chat/completions",
      { model, max_tokens: 512, stream: false, messages, ...extra },
      { ...headers(cid), "x-bili-plugin": "dsh", "x-bili-plugin-agent": "dsh",
        "x-bili-plugin-model": model, "x-bili-plugin-context-window": String(context), ...extraHeaders });
    assert.equal(response.status, 200, "replay HTTP status");
    return capturedMessages();
  };
  const keepWire = 5;
  const seedIds = coreIdList(turns[0], "stable", () => true);
  const switchIds = messages => coreIdList(messages, "switch1", wireIndex => wireIndex < keepWire);
  await send(turns[0], { ...(incidentArchive ? {} : { biliMsgIds: seedIds }), reasoning_effort: "high" });
  const { sessionId, orderedMessages } = await snapshot(cid);
  const refs = orderedMessages.filter(message => /^m\d+$/.test(message.ref));
  const start = incidentArchive ? 4 : 1;
  const end = incidentArchive ? 170 : 140;
  assert(refs[end], "seed transcript must expose the full fold range");
  const fold = await compressTool(cid, JSON.stringify([{ startId: refs[start].ref, endId: refs[end].ref, summary }]));
  assert.equal(fold.body.outcome, "applied", fold.text);
  const beforeSwitch = await send(turns[0], { ...(incidentArchive ? {} : { biliMsgIds: seedIds }), reasoning_effort: "high" });

  const savedState = () => {
    const db = new DatabaseSync(join(sessions, "index.db"), { readOnly: true });
    try {
      const { metadata_json } = db.prepare("SELECT metadata_json FROM sessions WHERE session_id = ?").get(sessionId);
      return {
        refs: new Map(db.prepare("SELECT raw_id, ref FROM refs WHERE session_id = ?").all(sessionId).map(row => [row.raw_id, row.ref])),
        blocks: db.prepare("SELECT block_id, active, payload_json FROM blocks WHERE session_id = ? ORDER BY ord").all(sessionId)
          .map(row => ({ blockId: row.block_id, active: row.active === 1, effectiveMessageIds: JSON.parse(row.payload_json).effectiveMessageIds ?? [] })),
        boundary: JSON.parse(metadata_json).compactionBoundary,
      };
    } finally { db.close(); }
  };
  await eventually(() => savedState().blocks.length === 1, "the active block persisted");
  const before = savedState();
  const logStart = proxyLog().length;
  const one = incidentArchive
    ? await send(turns[1], { reasoning_effort: "max" })
    : await send(turns[1], { biliMsgIds: switchIds(turns[1]), reasoning_effort: "max" }, { "x-bili-pf-count": String(turns[0].length) });
  const twoHeaders = incidentArchive ? {} : { "x-bili-pf-count": String(turns[1].length) };
  // Bare converter messages carry a fresh clock on each request. Cross a
  // displayed-second boundary so a lost first-display proof cannot pass by
  // coincidence; the complete wire prefix still has to match byte for byte.
  if (!incidentArchive) await pause(1100);
  const two = incidentArchive
    ? await send(turns[2], { reasoning_effort: "max" })
    : await send(turns[2], { biliMsgIds: switchIds(turns[2]), reasoning_effort: "max" }, twoHeaders);
  const after = savedState();
  const log = proxyLog().slice(logStart);
  const oldReasoning = new Set(turns[0].map(message => message.reasoning_content).filter(Boolean));
  const newReasoning = turns[2].map(message => message.reasoning_content).filter(Boolean);
  const replayEvidence = {
    firstOldReasoning: one.filter(message => oldReasoning.has(message.reasoning_content)).length,
    secondOldReasoning: two.filter(message => oldReasoning.has(message.reasoning_content)).length,
    oldRefs: before.refs.size,
    newRefs: after.refs.size,
    removedRefs: [...before.refs].filter(([id, ref]) => after.refs.get(id) !== ref).length,
    nativeBoundary: !!after.boundary,
    fastpathHit: /fastpath HIT/.test(log),
  };
  console.log("reasoning replay evidence: " + JSON.stringify(replayEvidence));
  if (!incidentArchive) assert.equal(replayEvidence.fastpathHit, true, "the second post-switch request must exercise the watermark fastpath");
  if (expect === "regressed") {
    assert(replayEvidence.firstOldReasoning > 0 && replayEvidence.nativeBoundary && replayEvidence.removedRefs > 0,
      "old build must resend old reasoning and prune refs at a false boundary");
    return;
  }
  if (expect === "regressed-087") {
    assert.equal(replayEvidence.firstOldReasoning, 0, "0.8.7 already removes old reasoning on the first replay");
    assert.equal(replayEvidence.nativeBoundary, true, "0.8.7 must misread the reasoning-only fastpath continuation as a rewrite");
    assert(replayEvidence.removedRefs > 0, "0.8.7 must prune refs at the false boundary");
    assert.match(log, /unannounced client history rewrite detected/, "0.8.7 must log the false rewrite");
    return;
  }
  assert.equal(replayEvidence.firstOldReasoning, 0);
  assert.equal(replayEvidence.secondOldReasoning, 0);
  assert.equal(replayEvidence.nativeBoundary, false);
  assert.equal(replayEvidence.removedRefs, 0);
  assert(replayEvidence.newRefs >= replayEvidence.oldRefs, "replayed host ids must not shrink the ref map");
  assert.deepEqual(after.blocks.map(block => [block.blockId, block.active]), before.blocks.map(block => [block.blockId, block.active]),
    "the replay must keep the same active blocks");
  assert.deepEqual(after.blocks.map(block => block.effectiveMessageIds.length), before.blocks.map(block => block.effectiveMessageIds.length),
    "the replay must keep the same covered span");
  assert.doesNotMatch(log, /fold coverage mismatch/);
  assert(newReasoning.length > 0 && newReasoning.every(reasoning => two.some(message => message.reasoning_content === reasoning)));
  const summaryIndices = [one, two].map(messages => messages.flatMap((message, index) =>
    typeof message.content === "string" && message.content.includes(summary) ? [index] : []));
  assert.equal(summaryIndices[0].length, 1);
  assert.deepEqual(summaryIndices[1], summaryIndices[0]);
  assert.equal(JSON.stringify(two.slice(0, one.length)), JSON.stringify(one), "the second wire prefix must be byte-identical");
  const callIds = messages => messages.flatMap(message => (message.tool_calls ?? []).map(call => call.id));
  const retainedCalls = new Set(callIds(beforeSwitch));
  assert(retainedCalls.size > 0, "the fixture must retain tools outside the fold");
  assert.deepEqual(callIds(one).filter(id => retainedCalls.has(id)), [...retainedCalls],
    "retained tool calls must keep their IDs and order on the first replay");
  for (const messages of [one, two]) {
    const seen = new Set();
    for (const message of messages) {
      for (const call of message.tool_calls ?? []) seen.add(call.id);
      if (message.role === "tool") assert(seen.delete(message.tool_call_id), "a tool result needs its preceding call");
    }
    assert.equal(seen.size, 0, "each surviving tool call needs a result");
  }
  assert.doesNotMatch(log, /kernel transform failed|unannounced client history rewrite detected|native compaction boundary|block-unanchored|legacy fallback|\[acp-proxy: compress requested/);
  if (!incidentArchive) {
    // A host may re-mint ids again on a later projection, so none of the ids
    // adopted from the first switch are on the wire. Old reasoning is already
    // gone, so the replay proof has nothing to remove here: the reconcile
    // residual classification alone has to keep the boundary shut without
    // dropping any refs or block coverage.
    const remintIds = coreIdList(turns[2], "switch2", wireIndex => wireIndex < keepWire);
    const remintStart = proxyLog().length;
    const three = await send(turns[2], { biliMsgIds: remintIds, reasoning_effort: "max" });
    const remintLog = await eventually(() => {
      const current = proxyLog().slice(remintStart);
      return /replayed host id\(s\) adopted/.test(current) && current;
    }, "the second id re-mint must enter the verified replay path");
    const reminted = savedState();
    assert.equal(reminted.boundary, undefined, "a second id re-mint must not write a compaction boundary");
    assert.doesNotMatch(remintLog, /unannounced client history rewrite detected|native compaction boundary/);
    assert.deepEqual(reminted.blocks.map(block => [block.blockId, block.active]), before.blocks.map(block => [block.blockId, block.active]));
    assert.deepEqual(reminted.blocks.map(block => block.effectiveMessageIds.length), before.blocks.map(block => block.effectiveMessageIds.length));
    assert(reminted.refs.size >= after.refs.size, "the second id re-mint must not shrink the ref map");
    assert.deepEqual(three.filter(message => oldReasoning.has(message.reasoning_content)), []);
    assert.equal(JSON.stringify(three.slice(0, two.length)), JSON.stringify(two), "the third wire prefix must be byte-identical");
  }
  const assertNoHalfPruned = state => {
    for (const block of state.blocks.filter(block => block.active)) {
      assert(block.effectiveMessageIds.length === 0 || block.effectiveMessageIds.some(id => state.refs.has(id)),
        "active block " + block.blockId + " kept no ref for any effective id after a boundary");
    }
  };

  // A real tool identity change must still be a conflict even though old
  // reasoning is omitted: the reasoning-only exemption must not swallow it.
  const toolAt = turns[2].findIndex(message => message.role === "tool" && message.tool_call_id === "call_replay_0");
  assert(toolAt > 0, "the fixture must contain the first tool result");
  const retooled = turns[2].map((message, index) => index === toolAt
    ? { ...message, tool_call_id: "call_tampered_identity" } : message);
  const retoolStart = proxyLog().length;
  await send(retooled, { biliMsgIds: coreIdList(retooled, "retool", wireIndex => wireIndex < keepWire) });
  await eventually(() => /unannounced client history rewrite detected/.test(proxyLog().slice(retoolStart)),
    "a changed tool identity must still trigger the boundary");
  assert(savedState().boundary, "the tool identity boundary must be persisted");
  assertNoHalfPruned(savedState());

  // Dropping a covered tool result is a real body loss, not a reasoning-only
  // replay: the exemption must not swallow it.
  const tamperAt = turns[2].findIndex((message, index) => index > keepWire && index < 40 && message.role === "tool");
  assert(tamperAt > keepWire, "the fixture must contain a covered tool result outside the stable id window");
  const tampered = turns[2].filter((_message, index) => index !== tamperAt);
  const tamperStart = proxyLog().length;
  await send(tampered, { biliMsgIds: coreIdList(tampered, "tamper", wireIndex => wireIndex < 5) });
  await eventually(() => /unannounced client history rewrite detected/.test(proxyLog().slice(tamperStart)),
    "a dropped body/tool message must still trigger the boundary");
  assert(savedState().boundary, "the body-loss boundary must be persisted");
  assertNoHalfPruned(savedState());

  const replacement = turns[2].slice(0, 3).concat(Array.from({ length: 60 }, (_, index) => ({
    role: "user", content: "An independent replacement transcript " + index,
  })));
  const replacementStart = proxyLog().length;
  await send(replacement, { biliMsgIds: coreIdList(replacement, "replace", wireIndex => wireIndex < 5) });
  await eventually(() => /unannounced client history rewrite detected/.test(proxyLog().slice(replacementStart)),
    "replacing real history must still trigger the boundary");
  assert(savedState().boundary, "the real history rewrite boundary must be persisted");
}

function readReasoningIncident(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const capture = db.prepare("SELECT body, body_encoding FROM capture WHERE stage = 'inbound' AND rid = ?");
    return [
      "f763c7ba-93a8-4fb4-908d-2db856df72e0",
      "2a6a72b0-bb53-4382-8a38-684641d4e5eb",
      "37b3dd3b-bde8-4669-bea6-3edc3edebf63",
    ].map((rid, index) => {
      const row = capture.get(rid);
      assert(row && !row.body_encoding, "missing or encoded incident capture " + rid);
      const { messages } = JSON.parse(Buffer.from(row.body).toString("utf8"));
      assert.equal(messages.length, [231, 234, 237][index]);
      return messages;
    });
  } finally { db.close(); }
}

async function checkExistingFoldSeam() {
  const evidence = {};
  proxy = await startProxy();
  const first = await chat("fold-seam", firstTurn);
  assert.equal(first.status, 200, first.text);
  const firstForwarded = forwarded();
  assert(firstForwarded.at(-1).decoded.toString("utf8").includes(marker), "the first turn must carry the whole transcript");
  const summaryCalls = () => forwarded().filter(record => !record.body.stream &&
    record.body.messages?.some(message => message.role === "system" &&
      /TASK:\s*The conversation segment below/.test(JSON.stringify(message.content))));
  assert(summaryCalls().length >= 1, "the over-window seam must exercise a successful official distillation request");
  assert.match(JSON.stringify(summaryCalls()[0].body), /MOCK_SUMMARY|TASK:|conversation segment below|distill/i);

  const after = await snapshot("fold-seam");
  const activeBlocks = (await detail(after.sessionId)).blockDetails.filter(block => block.active);
  assert(activeBlocks.length >= 1, "the turn must fold the over-window history into an active block");
  await eventually(() => inspectTail(after.sessionId, "fold-seam").live > 0, "session persisted");

  // Freeze the shape the desktop incident persisted: the block spans the
  // history, but the resident tail pointer only keeps the newest two rows.
  await stopProxy(proxy);
  injectTrimmedTail(after.sessionId);
  proxy = await startProxy();
  const injected = inspectTail(after.sessionId);
  evidence.tailSeqs = injected.tailSeqs;
  evidence.tailFolded = injected.tailFolded;
  evidence.liveMessages = injected.live;
  assert(evidence.tailFolded === true && evidence.tailSeqs * 2 < evidence.liveMessages, "the injected state must be a trimmed tail: " + JSON.stringify(evidence));

  const turnTwo = [...firstTurn, { role: "assistant", content: "MOCK_REPLY_1" }, { role: "user", content: marker + "SECOND_TURN: continue the same task." }];
  const second = await chat("fold-seam", turnTwo);
  assert.equal(second.status, 200, second.text);
  const wireTwo = forwarded().at(-1).decoded.toString("utf8");
  evidence.turn2IncomingBytes = Buffer.byteLength(JSON.stringify(turnTwo));
  evidence.turn2ForwardedBytes = Buffer.byteLength(wireTwo);
  evidence.turn2HistoryRepeats = repeats(wireTwo);
  evidence.turn2HasSummary = wireTwo.includes("condensed history chunk");

  await stopProxy(proxy);
  proxy = await startProxy();
  const turnThree = [...turnTwo, { role: "assistant", content: "MOCK_REPLY_2" }, { role: "user", content: marker + "THIRD_TURN: after the restart." }];
  const third = await chat("fold-seam", turnThree);
  assert.equal(third.status, 200, third.text);
  const wireThree = forwarded().at(-1).decoded.toString("utf8");
  evidence.turn3IncomingBytes = Buffer.byteLength(JSON.stringify(turnThree));
  evidence.turn3ForwardedBytes = Buffer.byteLength(wireThree);
  evidence.turn3HistoryRepeats = repeats(wireThree);
  evidence.turn3HasSummary = wireThree.includes("condensed history chunk");

  const log = proxyLog();
  evidence.blockUnanchored = (log.match(/block-unanchored/g) ?? []).length;
  evidence.legacyFallback = (log.match(/legacy fallback/g) ?? []).length;

  // preserveRecentMessages keeps the newest long messages on the wire; one raw
  // history message is 80 repeats, the whole unfolded transcript is 960.
  const held = wireTwo.includes("condensed history chunk") && repeats(wireTwo) <= 200 && evidence.turn2ForwardedBytes < evidence.turn2IncomingBytes * 0.85;
  const heldAfterRestart = wireThree.includes("condensed history chunk") && repeats(wireThree) <= 200;
  const clean = evidence.legacyFallback === 0 && evidence.blockUnanchored === 0;

  console.log("fold-seam evidence: " + JSON.stringify(evidence, null, 2));
  if (expect === "folded") {
    assert(held, "turn two must stay folded: forwarded=" + evidence.turn2ForwardedBytes + " B of " + evidence.turn2IncomingBytes + " B, repeats=" + evidence.turn2HistoryRepeats);
    assert(heldAfterRestart, "turn three after a restart must stay folded: forwarded=" + evidence.turn3ForwardedBytes + " B, repeats=" + evidence.turn3HistoryRepeats);
    assert(clean, "no block-unanchored/legacy fallback may appear: " + JSON.stringify(evidence));
    console.log("\nOK fold seam held: turn two " + evidence.turn2ForwardedBytes + " B of " + evidence.turn2IncomingBytes + " B (" + evidence.turn2HistoryRepeats + " raw history repeats), after restart " + evidence.turn3ForwardedBytes + " B; 0 fallbacks");
    await checkStoredSummaryPrefix();
    assert(!existsSync(archivePath), "debug disabled must not create a request archive");
    await stopProxy(proxy);
    proxy = await startProxy(true);
    await checkStoredSummaryPrefix("missing");
    await checkStoredSummaryPrefix("partial");
    await checkArchive();
    await stopProxy(proxy);
    await checkReasoningReplay();
  } else {
    assert(!held || !clean, "the older build must reproduce the seam: " + JSON.stringify(evidence));
    console.log("\nREGRESSION reproduced: turn two forwarded " + evidence.turn2ForwardedBytes + " B with " + evidence.turn2HistoryRepeats + " raw repeats; block-unanchored=" + evidence.blockUnanchored + ", legacy fallback=" + evidence.legacyFallback);
  }
}

try {
  if (replay) await checkReasoningReplay();
  else await checkExistingFoldSeam();
} finally {
  if (proxy) await stopProxy(proxy);
  await gateway.close();
  if (!keep) rmSync(root, { recursive: true, force: true });
  else console.log("kept: " + root);
}
