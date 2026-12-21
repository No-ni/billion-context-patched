#!/usr/bin/env node
// Replay a supplied session.v4 corpus through the shipped proxy. The prepared
// input contains the original events and digest-checked ZIP attachments; the
// selected host modules supply the real image projection and PI wire converter.
// No logged tool program is executed and no external model is contacted.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { request, createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { DatabaseSync } from "node:sqlite";
import { uniqueBlockSpan } from "./patch-bili-client.mjs";
import { readBiliBuild } from "./read-bili-build.mjs";
import { startGateway } from "./fixtures/e2e-mock/gateway.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
let inputFile, modules, outputFile, sourceSeq, limit = Infinity;
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i];
  if (arg === "--input") inputFile = resolve(process.argv[++i]);
  else if (arg === "--host-modules") modules = resolve(process.argv[++i]);
  else if (arg === "--out") outputFile = resolve(process.argv[++i]);
  else if (arg === "--limit") limit = Number(process.argv[++i]);
  else if (arg === "--source-seq") sourceSeq = Number(process.argv[++i]);
  else throw new Error("usage: check-session-log-replay.mjs --input <events/media JSON> --host-modules <selected modules> [--limit N] [--out <report.json>]");
}
assert(inputFile && modules, "the original corpus and actual host modules are required");
const input = JSON.parse(readFileSync(inputFile, "utf8"));
assert.equal(input.events[0].version, 4);
const hostVersion = JSON.parse(readFileSync(join(modules, "@deepseek-ai/dsh/package.json"), "utf8")).version;
for (const [name, digest] of Object.entries(input.source?.hostFiles ?? {})) {
  assert.equal(createHash("sha256").update(readFileSync(join(modules, name))).digest("hex"), digest, "selected host module changed: " + name);
}
const host = name => readFileSync(join(modules, name), "utf8");
const fn = (source, name) => uniqueBlockSpan(source, name, "function " + name + "(", { expression: true }).block;
const plainModule = source => source.replace(/^import\s[\s\S]*?;\s*(?=\r?\n)/gm, "")
  .replace(/\bexport (?=(?:function|const|let|class)\b)/g, "").replace(/^export\s*\{[\s\S]*?\};?\s*$/gm, "");
const scope = createContext({ Buffer, structuredClone, deepFreeze: value => value });
const llm = host("@deepseek-ai/dsh-llm/lib/index.js");
const pi = host("@deepseek-ai/dsh-llm-pi-ai/lib/index.js");
const native = host("@deepseek-ai/dsh-compaction-image-offload/lib/index.js");
runInContext(["quoted", "imageIdentity", "extension", "normalizedAccessText", "requestImageHandleText", "offloadedImageText", "replaceOffloadedImages", "projectOffloadedImages"].map(name => fn(llm, name)).join("\n") +
  "\n" + fn(native, "offloadMessageImages") + "\n" + fn(pi, "userContent"), scope);
for (const name of ["utils/text.js", "utils/transcript.js", "utils/sanitize-unicode.js", "utils/hash.js", "api/transform-messages.js", "api/openai-completions-reasoning.js"]) {
  runInContext(plainModule(host("@earendil-works/pi-ai/dist/" + name)), scope, { filename: name });
}
const openai = host("@earendil-works/pi-ai/dist/api/openai-completions.js");
runInContext(["isTextContentBlock", "isThinkingContentBlock", "isToolCallBlock", "isImageContentBlock", "resolveReasoningReplay", "convertMessages"].map(name => fn(openai, name)).join("\n"), scope);
const api = runInContext("({offloadMessageImages,projectOffloadedImages,offloadedImageText,userContent,convertMessages})", scope);
const model = { id: "deepseek-v4.1-flash", provider: "ylin", api: "openai-completions", input: ["text", "image"], reasoning: true };
const compat = { supportsMidConvoSystemMessages: false, supportsMidConvoToolAdditions: false, supportsDeveloperRole: false,
  requiresToolResultName: false, requiresAssistantAfterToolResult: false, requiresNonNullAssistantContent: false,
  requiresThinkingAsText: false, requiresReasoningContentOnAssistantMessages: true };
const images = new Map();
for (const [id, image] of Object.entries(input.media)) {
  const data = Buffer.from(image.base64, "base64");
  assert.equal(id, "sha256:" + createHash("sha256").update(data).digest("hex"), "attachment differs from its durable digest");
  images.set(id, data);
}
const access = ref => ({ readonlyPath: "C:\\Users\\admin\\.dsh-beta\\attachments\\v1\\objects\\" + ref.attachmentId.slice(7, 9) + "\\" + ref.attachmentId.slice(7) });
function wire(messages) {
  const versions = new Map();
  for (const message of messages) for (const block of message.content) if (block.type === "image" && !block.offloaded) {
    const ref = block.attachment, data = images.get(ref.attachmentId);
    assert(data, "attachment missing from the original ZIP: " + ref.attachmentId);
    versions.set(ref.attachmentId, { data, mediaType: ref.mediaType, width: ref.width, height: ref.height, bytes: data.length });
  }
  const projected = api.projectOffloadedImages(messages, ref => api.offloadedImageText(ref, access(ref)));
  const history = [], toolNames = new Map();
  let systemPrompt;
  for (const [index, message] of projected.entries()) {
    if (message.role === "system") {
      const text = message.content.filter(block => block.type === "text").map(block => block.text).join("");
      if (index === 0) systemPrompt = text;
      else history.push({ role: "user", content: "<system-reminder>\n" + text.replaceAll("</system-reminder>", "<\\/system-reminder>") + "\n</system-reminder>", timestamp: 0 });
    } else if (message.role === "assistant") {
      const signatures = message.source?.replayState?.blocks ?? [];
      const content = message.content.map((block, at) => {
        if (block.type === "reasoning") return { type: "thinking", thinking: block.text, thinkingSignature: signatures[at]?.thinkingSignature ?? "reasoning_content" };
        if (block.type === "tool-call") {
          toolNames.set(block.id, block.name);
          return { type: "toolCall", id: block.id, name: block.name, arguments: JSON.parse(block.arguments) };
        }
        return block;
      });
      history.push({ role: "assistant", content, api: model.api, provider: model.provider, model: model.id,
        stopReason: message.source?.replayState?.response?.stopReason ?? "stop", timestamp: 0 });
    } else {
      const content = api.userContent(message.content, versions, access);
      if (message.role === "tool") history.push({ role: "toolResult", content, toolCallId: message.toolCallId,
        toolName: toolNames.get(message.toolCallId) ?? "run_code", isError: message.isError ?? false, timestamp: 0 });
      else history.push({ role: "user", content, timestamp: 0 });
    }
  }
  return api.convertMessages(model, { systemPrompt, messages: history }, compat);
}
const nodes = [], messages = new Map(), modelInputs = [], offloads = [];
for (const event of input.events) {
  if (event.type === "assistant/message") modelInputs.push({ seq: event.seq, messages: nodes.map(seq => messages.get(seq)) });
  if (event.surfaceOp === "append") {
    const message = event.data.message ?? event.data;
    assert(message.role && Array.isArray(message.content), "unsupported surface append: " + event.type);
    nodes.push(event.seq); messages.set(event.seq, message);
  }
  if (event.type === "image/offload") {
    const targets = event.data.targets;
    for (const target of targets) {
      const original = messages.get(target.seq); assert(original, "offload refers to an absent source event");
      messages.set(target.seq, api.offloadMessageImages(original, target.imageIndexes));
    }
    offloads.push({ seq: event.seq, time: event.time, targets, before: modelInputs.at(-1) });
  }
}
for (const offload of offloads) {
  offload.afterIndex = modelInputs.findIndex(turn => turn.seq > offload.seq);
  assert(offload.before && offload.afterIndex >= 0);
}
const selectedOffloads = offloads.filter(offload => sourceSeq === undefined || offload.seq === sourceSeq).slice(0, limit);
assert(selectedOffloads.length > 0, "no matching offload checkpoints");
const root = mkdtempSync(join(tmpdir(), "bili-log-proxy-"));
const paths = Object.fromEntries(["home", "config", "state", "cache", "data", "tmp"].map(name => [name, join(root, name)]));
for (const path of Object.values(paths)) mkdirSync(path, { recursive: true });
const sessions = join(paths.data, "billion-context/sessions"), configFile = join(paths.config, "bili.json");
mkdirSync(sessions, { recursive: true }); mkdirSync(join(paths.cache, "billion-context"), { recursive: true });
writeFileSync(join(paths.cache, "billion-context/models-dev.json"), JSON.stringify({ models: { "openai/mock-model": 10000000 }, costs: {} }));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:BILI_|BILLION_CONTEXT_|ACP_|DSH_|CODEX_|OPENAI_|ANTHROPIC_|NODE_OPTIONS$|NODE_TEST_CONTEXT$|PORT$|HOME$|USERPROFILE$|XDG_|HTTP_PROXY$|HTTPS_PROXY$|ALL_PROXY$|NO_PROXY$)/i.test(key)));
Object.assign(env, { HOME: paths.home, USERPROFILE: paths.home, XDG_CONFIG_HOME: paths.config, XDG_STATE_HOME: paths.state, XDG_CACHE_HOME: paths.cache, XDG_DATA_HOME: paths.data, TEMP: paths.tmp, TMP: paths.tmp, TMPDIR: paths.tmp,
  DSH_HOME: join(paths.home, ".dsh"), CODEX_HOME: join(paths.home, ".codex"), BILI_CONFIG_FILE: configFile, BILI_SESSIONS_DIR: sessions, BILI_E2E_EGRESS_LOG: join(root, "egress.log"),
  BILI_STORAGE_UNIFIED: "full", BILI_STORAGE_JSON_WRITER: "off", BILI_SQLITE_AUTO_DOWNLOAD: "0", ACP_AUTO_UPDATE: "0", BILI_ADVISORY_CHECK: "0", BILI_RELEASE_NOTES_CHECK: "0", BILI_MITM: "0", BILI_SESSION_GC: "0",
  BILI_PLUGIN_SNAPSHOT: "1", BILI_SUBAGENT_SPLIT: "0", BILI_PERSONA_SPLIT: "0", BILI_AFFINITY_SIMHASH: "0", NO_PROXY: "*" });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const json = (port, path, body, headers = {}, timeout = 90000) => new Promise((resolve, reject) => {
  const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
  // The corpus uses untranscoded ZIP images and complete reconstructed source
  // histories; this structural test can exceed a normal preview request size.
  const req = request({ hostname: "127.0.0.1", port, path, method: bytes ? "POST" : "GET", agent: false, timeout,
    headers: { connection: "close", ...(bytes ? { "content-type": "application/json", "content-length": bytes.length } : {}), ...headers } }, res => {
      const chunks = []; res.on("data", value => chunks.push(value)); res.once("error", reject); res.once("end", () => {
        const text = Buffer.concat(chunks).toString("utf8"); let body; try { body = JSON.parse(text); } catch { body = text; }
        resolve({ status: res.statusCode, body, text });
      });
    });
  req.once("timeout", () => req.destroy(new Error("proxy request timed out"))); req.once("error", reject); req.end(bytes);
});
const privateLog = join(paths.state, "billion-context/bili.log");
const log = () => existsSync(privateLog) ? readFileSync(privateLog, "utf8") : "";
let gateway, child, exited, port, childOutput = "";
const report = { corpus: { sessionId: input.events[0].id, events: input.events.length, modelInputs: modelInputs.length, attachments: images.size, offloads: offloads.length }, hostVersion,
  source: input.source,
  candidateSha256: createHash("sha256").update(readBiliBuild(join(repo, "vendor/billion-context/dist/index.js"), "utf8")).digest("hex"), cases: [],
  boundary: "Reconstructed host histories and original ZIP bytes; original bili DB/outbound bodies and historical PI image transcoding are unavailable. Loopback gateway usage is synthetic." };
async function start() {
  const server = createServer(); await new Promise(resolve => server.listen(0, "127.0.0.1", resolve)); port = server.address().port; await new Promise(resolve => server.close(resolve));
  child = spawn(process.execPath, ["--import", pathToFileURL(join(repo, "scripts/fixtures/e2e-mock/loopback-guard.mjs")).href,
    join(repo, "vendor/billion-context/dist/index.js"), "start", "--host", "127.0.0.1", "--port", String(port), "--config", configFile, "--no-auto-update"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.on("data", chunk => { childOutput = (childOutput + chunk).slice(-16000); }); child.stderr.on("data", chunk => { childOutput = (childOutput + chunk).slice(-16000); });
  exited = new Promise(resolve => { child.once("exit", (code, signal) => resolve({ code, signal })); child.once("error", error => resolve({ error: error.message })); });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) { try { if ((await json(port, "/__bili/health")).body.pid === child.pid) return; } catch {} await pause(60); }
  throw new Error("proxy not ready: " + childOutput);
}
async function stop() {
  if (!child) return;
  try { await json(port, "/__bili/shutdown", {}, {}, 5000); } catch {}
  let timer; const result = await Promise.race([exited, new Promise(resolve => { timer = setTimeout(() => resolve(null), 8000); })]); clearTimeout(timer);
  if (!result) { child.kill("SIGKILL"); await exited; } else assert.equal(result.code, 0, JSON.stringify(result));
  child = undefined;
}
const saved = cid => {
  const db = new DatabaseSync(join(sessions, "index.db"), { readOnly: true });
  try { return { refs: db.prepare("SELECT raw_id, ref FROM refs WHERE session_id = ? ORDER BY raw_id").all(cid),
    missingBodies: db.prepare("SELECT raw_id, ref FROM bili_ref_body_status WHERE session_id=? AND body_status='missing'").all(cid),
    blocks: db.prepare("SELECT block_id, active, payload_json FROM blocks WHERE session_id = ? ORDER BY ord").all(cid),
    rows: db.prepare("SELECT m.seq, m.msg_id, r.ref, c.bytes FROM messages m JOIN content c ON c.hash=m.content_hash LEFT JOIN refs r ON r.session_id=m.session_id AND r.raw_id=m.msg_id WHERE m.session_id=? ORDER BY m.seq").all(cid)
      .map(row => ({ ...row, msg: JSON.parse(Buffer.from(row.bytes).toString("utf8")) })) }; } finally { db.close(); }
};
const exact = (actual, expected, label) => assert.equal(createHash("sha256").update(JSON.stringify(actual)).digest("hex"),
  createHash("sha256").update(JSON.stringify(expected)).digest("hex"), label);
const stableBlocks = blocks => blocks.map(block => {
  const payload = JSON.parse(block.payload_json);
  // This is the normal per-request survival counter, not a block rewrite.
  delete payload.survivedCount;
  // Young blocks normally age into the old tier after several requests.
  delete payload.generation;
  return { id: block.block_id, active: block.active, payload };
});
const blocksPreserved = (previous, current, label) => {
  exact(stableBlocks(current), stableBlocks(previous), label);
  for (const old of previous) {
    const before = JSON.parse(old.payload_json).generation;
    const after = JSON.parse(current.find(block => block.block_id === old.block_id).payload_json).generation;
    assert(before === after || before === "young" && after === "old", label + ": invalid block age change");
  }
};
const noRetiredPixels = (forwarded, current) => {
  const counts = messages => {
    const values = new Map();
    for (const message of messages) for (const part of Array.isArray(message.content) ? message.content : []) {
      if (part.type !== "image_url") continue;
      const key = createHash("sha256").update(part.image_url.url).digest("hex");
      values.set(key, (values.get(key) ?? 0) + 1);
    }
    return values;
  };
  const live = counts(current);
  for (const [image, count] of counts(forwarded)) assert(count <= (live.get(image) ?? 0), "the proxy re-added a retired image occurrence");
};
const retainedRefs = (previous, current, label) => {
  const refs = new Map(current.refs.map(ref => [ref.raw_id, ref.ref]));
  for (const ref of previous.refs) assert.equal(refs.get(ref.raw_id), ref.ref, label + ": " + ref.ref);
  assert.deepEqual(current.missingBodies, [], label + ": reference body gaps");
};
const cleanContinuityLog = ownLog => assert.doesNotMatch(ownLog,
  /unannounced client history rewrite detected|native compaction boundary|block-unanchored|legacy fallback|\[fold-reconcile\] resent history drifted|\[image-restore\] put|\[storage\] ref-body gap|unified shadow DIGEST DRIFT/);
async function resetStore() {
  await stop();
  rmSync(sessions, { recursive: true, force: true });
  rmSync(join(paths.state, "billion-context"), { recursive: true, force: true });
  mkdirSync(sessions, { recursive: true });
  await start();
}
async function send(cid, messages) {
  const result = await json(port, "/bili/" + gateway.origin + "/v1/chat/completions", { model: "mock-model", max_tokens: 4096, stream: false, messages },
    { "x-bili-plugin": "dsh-log-replay", "x-bili-plugin-conversation": cid, "x-bili-plugin-agent": "main", "x-bili-plugin-model": "mock-model", "x-bili-plugin-context-window": "10000000" });
  assert.equal(result.status, 200, result.text.slice(0, 2000));
  const out = gateway.http.at(-1).body.messages; gateway.http.splice(0, Math.max(0, gateway.http.length - 2)); return out;
}
try {
  gateway = await startGateway(); env.BILI_ANNOUNCEMENTS_URL = gateway.origin + "/announcements";
  writeFileSync(configFile, JSON.stringify({ upstream: gateway.origin, upstreamProxyMode: "direct", autoUpdate: false, advisoryCheck: false, releaseNotesCheck: false, remoteAnnouncementsUrl: gateway.origin + "/announcements", mitm: { enabled: false }, modelContextLimit: 10000000,
    storage: { unified: "full", jsonWriter: "off", sqliteAutoDownload: false }, rollout: { installId: "real-log-replay", features: { snapshotRender: true, snapshotRenderShadow: false, pluginLaneServerHistory: true } },
    compress: { preserveRecentMessages: 2, preserveRecentTokens: 0, minCompressRangeChars: 1, minSummaryLength: 1, maxSummaryLength: 10000, requireNudge: false, requireRecommendation: false }, providers: { [gateway.origin]: { models: { "mock-model": { context: 10000000, output: 4096 } }, calibration: { disabled: true } } } }));
  await start();
  for (const [index, offload] of selectedOffloads.entries()) {
    // Each pair starts with its own history and representative block. Separate
    // stores prevent the proxy's legitimate cross-session resume inheritance
    // from importing the synthetic continuation of an earlier test case.
    if (index > 0) await resetStore();
    const cid = "session-real-log-" + offload.seq;
    const before = wire(offload.before.messages), after = wire(modelInputs[offload.afterIndex].messages);
    await send(cid, before);
    // A newly imported, already offloaded history has no prior local proof.
    // Begin the continuity assertions after that initial ingestion.
    const startLog = log().length;
    const initial = saved(cid), refs = initial.rows.filter(row => row.ref && !row.msg_id.startsWith("acp_summary_"));
    assert(refs.length > 30);
    const summary = "REAL_LOG_EXISTING_SUMMARY_" + offload.seq;
    const compressed = await json(port, "/__bili/plugin/tool", { conversationId: cid, tool: "compress", nativeCaller: true,
      args: { content: JSON.stringify([{ startId: refs[0].ref, endId: refs.at(-25).ref, summary }]) } });
    assert.equal(compressed.body.outcome, "applied", compressed.text.slice(0, 2000));
    const folded = await send(cid, before), stored = saved(cid);
    const retired = await send(cid, after), changed = saved(cid);
    report.lastBlockComparison = changed.blocks.map((block, at) => {
      const current = JSON.parse(block.payload_json), previous = JSON.parse(stored.blocks[at]?.payload_json ?? "{}");
      const fields = [...new Set([...Object.keys(current), ...Object.keys(previous)])].filter(key => JSON.stringify(current[key]) !== JSON.stringify(previous[key]));
      return { id: block.block_id, active: block.active, changes: fields.map(key => ({ field: key,
        previous: ["string", "number", "boolean"].includes(typeof previous[key]) ? previous[key] : JSON.stringify(previous[key])?.slice(0, 1200),
        current: ["string", "number", "boolean"].includes(typeof current[key]) ? current[key] : JSON.stringify(current[key])?.slice(0, 1200) })) };
    });
    blocksPreserved(stored.blocks, changed.blocks, "retirement must not change the existing block at source seq " + offload.seq);
    retainedRefs(stored, changed, "old ref changed at source seq " + offload.seq);
    noRetiredPixels(retired, after);
    const summaryAt = folded.findIndex(message => JSON.stringify(message).includes(summary)); assert(summaryAt >= 0);
    report.lastPrefixComparison = { sourceSeq: offload.seq, summaryAt,
      changed: folded.slice(0, summaryAt + 1).flatMap((previous, index) => {
        const current = retired[index];
        if (JSON.stringify(previous) === JSON.stringify(current)) return [];
        const oldText = JSON.stringify(previous), newText = JSON.stringify(current);
        let at = 0; while (at < oldText.length && at < newText.length && oldText[at] === newText[at]) at++;
        return [{ index, previousRole: previous.role, currentRole: current?.role,
          fields: [...new Set([...Object.keys(previous), ...Object.keys(current ?? {})])].filter(key => JSON.stringify(previous[key]) !== JSON.stringify(current?.[key])),
          firstDifference: at, previous: oldText.slice(Math.max(0, at - 200), at + 1000), current: newText.slice(Math.max(0, at - 200), at + 1000) }];
      }) };
    const retiredSummaryAt = retired.findIndex(message => JSON.stringify(message).includes(summary)); assert(retiredSummaryAt >= 0);
    exact(retired[retiredSummaryAt], folded[summaryAt], "the original summary changed");
    // A protected/uncovered image can precede the summary. Its first native
    // retirement legitimately changes that prefix or removes its carrier;
    // every following append still has to preserve the entire new wire.
    const summaryPrefixStable = JSON.stringify(retired.slice(0, retiredSummaryAt + 1)) === JSON.stringify(folded.slice(0, summaryAt + 1));
    const continuation = [...after, { role: "assistant", content: "REPLAY_APPEND_ACK" }, { role: "user", content: "REPLAY_APPEND_NEXT" }];
    const appended = await send(cid, continuation);
    exact(appended.slice(0, retired.length), retired, "the next pure append changed the retired prefix");
    const item = { sourceSeq: offload.seq, occurrences: offload.targets.reduce((n, target) => n + target.imageIndexes.length, 0),
      beforeMessages: before.length, afterMessages: after.length, blockPreserved: true, refsPreserved: stored.refs.length,
      summaryStable: true, summaryPrefixStable, appendPrefixStable: true, noRetiredPixels: true, referenceBodiesComplete: true };
    if (index === 0 || index === selectedOffloads.length - 1) {
      await stop(); await start();
      const coldInput = [...continuation, { role: "assistant", content: "REPLAY_COLD_ACK" }, { role: "user", content: "REPLAY_COLD_NEXT" }];
      const cold = await send(cid, coldInput), coldStored = saved(cid);
      exact(cold.slice(0, appended.length), appended, "cold continuation changed the prefix"); item.coldPrefixStable = true;
      blocksPreserved(stored.blocks, coldStored.blocks, "cold continuation changed the block");
      retainedRefs(stored, coldStored, "cold continuation changed an old ref"); noRetiredPixels(cold, coldInput);
      const laterSummary = "REAL_LOG_LATER_SUMMARY_" + offload.seq;
      const later = await json(port, "/__bili/plugin/tool", { conversationId: cid, tool: "compress", nativeCaller: true,
        args: { content: JSON.stringify([{ startId: refs.at(-10).ref, endId: refs.at(-4).ref, summary: laterSummary }]) } });
      assert.equal(later.body.outcome, "applied", later.text.slice(0, 2000)); assert.doesNotMatch(later.text, /DEAD|client rewrote or dropped/);
      const refolded = await send(cid, coldInput), refoldedStored = saved(cid);
      assert(refolded.some(message => JSON.stringify(message).includes(summary)) && refolded.some(message => JSON.stringify(message).includes(laterSummary)));
      blocksPreserved(stored.blocks, refoldedStored.blocks.filter(block => stored.blocks.some(old => old.block_id === block.block_id)),
        "later compression changed the original block");
      retainedRefs(stored, refoldedStored, "later compression changed an old ref"); item.laterCompressionApplied = true;
    }
    const ownLog = log().slice(startLog); cleanContinuityLog(ownLog); assert.match(ownLog, /\[image-retirement\] accepted/);
    report.cases.push(item); console.log("PASS " + JSON.stringify(item));
  }
  assert.equal(report.cases.length, selectedOffloads.length); assert.equal(gateway.errors.length, 0);
  // Keep one existing block while the real source history advances through all
  // selected offloads. Synthetic appends are confined to the end of this pass.
  await resetStore();
  const cid = "session-real-log-timeline", first = selectedOffloads[0], initialWire = wire(first.before.messages);
  await send(cid, initialWire);
  const initial = saved(cid), refs = initial.rows.filter(row => row.ref && !row.msg_id.startsWith("acp_summary_"));
  const summary = "REAL_LOG_TIMELINE_EXISTING_SUMMARY";
  const compressed = await json(port, "/__bili/plugin/tool", { conversationId: cid, tool: "compress", nativeCaller: true,
    args: { content: JSON.stringify([{ startId: refs[0].ref, endId: refs.at(-25).ref, summary }]) } });
  assert.equal(compressed.body.outcome, "applied", compressed.text.slice(0, 2000));
  let previousWire = await send(cid, initialWire), baseline = saved(cid);
  const summaryAt = previousWire.findIndex(message => JSON.stringify(message).includes(summary)); assert(summaryAt >= 0);
  const prefix = previousWire.slice(0, summaryAt + 1), timelineLogStart = log().length;
  report.timeline = { cases: [], originalRefs: baseline.refs.length };
  for (const [index, offload] of selectedOffloads.entries()) {
    if (index > 0) {
      const advanced = await send(cid, wire(offload.before.messages)), advancedStored = saved(cid);
      const advancedSummaryAt = advanced.findIndex(message => JSON.stringify(message).includes(summary)); assert(advancedSummaryAt >= 0);
      exact(advanced[advancedSummaryAt], prefix.at(-1), "source continuation changed the old summary");
      blocksPreserved(baseline.blocks, advancedStored.blocks, "source continuation changed the old block");
      retainedRefs(baseline, advancedStored, "source continuation changed an old ref"); baseline = advancedStored;
    }
    const after = wire(modelInputs[offload.afterIndex].messages);
    previousWire = await send(cid, after);
    const current = saved(cid);
    const currentSummaryAt = previousWire.findIndex(message => JSON.stringify(message).includes(summary)); assert(currentSummaryAt >= 0);
    exact(previousWire[currentSummaryAt], prefix.at(-1), "accumulated retirement changed the old summary");
    blocksPreserved(baseline.blocks, current.blocks, "accumulated retirement changed the old block");
    retainedRefs(baseline, current, "accumulated retirement changed an old ref"); noRetiredPixels(previousWire, after);
    baseline = current;
    const item = { sourceSeq: offload.seq, blockPreserved: true, refsPreserved: current.refs.length, summaryStable: true,
      summaryPrefixStable: JSON.stringify(previousWire.slice(0, currentSummaryAt + 1)) === JSON.stringify(prefix), noRetiredPixels: true, referenceBodiesComplete: true };
    report.timeline.cases.push(item); console.log("TIMELINE PASS " + JSON.stringify(item));
  }
  if (selectedOffloads.length === offloads.length) {
    const finalInput = wire(modelInputs.at(-1).messages), final = await send(cid, finalInput);
    const finalSummaryAt = final.findIndex(message => JSON.stringify(message).includes(summary)); assert(finalSummaryAt >= 0);
    exact(final[finalSummaryAt], prefix.at(-1), "the actual final source turn changed the old summary"); noRetiredPixels(final, finalInput);
    retainedRefs(baseline, saved(cid), "the actual final source turn changed an old ref");
    const next = [...finalInput, { role: "assistant", content: "TIMELINE_APPEND_ACK" }, { role: "user", content: "TIMELINE_APPEND_NEXT" }];
    const appended = await send(cid, next); exact(appended.slice(0, final.length), final, "final append changed the whole prefix");
    await stop(); await start();
    const cold = await send(cid, [...next, { role: "assistant", content: "TIMELINE_COLD_ACK" }, { role: "user", content: "TIMELINE_COLD_NEXT" }]);
    exact(cold.slice(0, appended.length), appended, "accumulated cold continuation changed the whole prefix");
    const coldStored = saved(cid); blocksPreserved(baseline.blocks, coldStored.blocks, "accumulated cold continuation changed the block");
    retainedRefs(baseline, coldStored, "accumulated cold continuation changed an old ref");
    report.timeline.finalSourceSeq = modelInputs.at(-1).seq; report.timeline.finalAppendPrefixStable = true; report.timeline.coldPrefixStable = true;
  }
  cleanContinuityLog(log().slice(timelineLogStart));
  assert.equal(createHash("sha256").update(readBiliBuild(join(repo, "vendor/billion-context/dist/index.js"), "utf8")).digest("hex"),
    report.candidateSha256, "the candidate changed during the replay");
  report.passed = true;
  if (outputFile) writeFileSync(outputFile, JSON.stringify(report, null, 2) + "\n");
  console.log("real log replay passed: " + report.cases.length + " original image/offload checkpoints; " + modelInputs.length + " reconstructed source model inputs");
} catch (error) {
  report.passed = false; report.error = error.message; report.proxyLogTail = log().slice(-18000);
  if (outputFile) writeFileSync(outputFile, JSON.stringify(report, null, 2) + "\n");
  throw error;
} finally {
  try { await stop(); } finally { if (gateway) await gateway.close(); rmSync(root, { recursive: true, force: true }); }
  console.log("real log replay cleanup: child exited, localhost sockets closed, isolated profile and SQLite removed");
}
