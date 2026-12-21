#!/usr/bin/env node
// Execute B16/B19–B21 on the candidate that ships: config warnings, HTTP errors, both stream error
// shapes, the real loop adapters, legal terminal handling, the SSE-to-WS sink
// and the merged client.
// No user database, browser, gateway or model is contacted.
//
//   node scripts/check-upstream-ux.mjs [dist/index.js] [lib/client.js]
//                                      [dist/agent/dsh-native.js]
//
// The merged client is optional while install.mjs stages the proxy candidate;
// check-wrapper supplies it once the complete package exists.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { BANNER_MARKERS, DSH_COMPATIBILITY_NOTICE_MARKERS, patchBiliClientBundle, uniqueBlockSpan } from "./patch-bili-client.mjs";
import { DSH_COMPATIBILITY_RUNTIME_MARKERS, NATIVE_WS_HEADERS_MARKERS, patchBiliAgentBundle, patchDshCompatibilityRuntime } from "./patch-bili-agent.mjs";
import { readBiliBuild } from "./read-bili-build.mjs";
import { assertDshRuntimeVersion } from "./check-dsh-runtime.mjs";
import { checkContextSessionOwnership } from "./fixtures/context-session-ownership.mjs";
import { checkConflictAdaptation } from "./fixtures/conflict-adaptation.mjs";

const here = dirname(dirname(fileURLToPath(import.meta.url)));

const expectAbsent = (text, needles, what) => {
  for (const needle of needles) {
    assert.equal(text.includes(needle), false, what + " still carries " + JSON.stringify(needle));
  }
};

const expectPresent = (text, needles, what) => {
  for (const needle of needles) {
    assert.equal(text.includes(needle), true, what + " is missing " + JSON.stringify(needle));
  }
};

// Match the declaration uniquely, then let V8 parse its complete expression.
// No dependency on whatever declaration upstream happens to put next.
const functionSource = (text, name) => {
  assert.match(name, /^[A-Za-z_$][\w$]*$/);
  const escapedName = name.replace(/\$/g, "\\$");
  const pattern = new RegExp("(?<![\\w$])(?:async\\s+)?function(?:\\s+|\\s*\\*\\s*)" + escapedName + "\\s*\\(", "g");
  const matches = [...text.matchAll(pattern)];
  assert.equal(matches.length, 1, "expected one shipped function " + name + ", found " + matches.length);
  return uniqueBlockSpan(text, name, matches[0][0], { expression: true }).block;
};

const classSource = (text, name) => {
  assert.match(name, /^[A-Za-z_$][\w$]*$/);
  const pattern = new RegExp("\\b(?:var|let|const)\\s+" + name.replace(/\$/g, "\\$") + "\\s*=\\s*class\\b", "g");
  const matches = [...text.matchAll(pattern)];
  assert.equal(matches.length, 1, "expected one shipped class " + name + ", found " + matches.length);
  return uniqueBlockSpan(text, name, matches[0][0]).block;
};

const IMAGE_CONFIG_KEYS = ["maxRequestImages", "imageOffloadCountQuantum", "imageRestoreHostOffload", "requestImageMaxBytes", "requestImagePixelBudget", "maxRequestImageBytes"];

const assertImageConfigKeys = (text, what) => {
  const matches = [...text.matchAll(/\bKNOWN_TOP_LEVEL_KEYS=new Set\((\[[^\]]*\])\)/g)];
  assert.equal(matches.length, 1, what + " must have one config key registry");
  const keys = JSON.parse(matches[0][1]), warnings = [];
  const warn = runInNewContext("(" + functionSource(text, "warnUnknownTopLevelKeys") + ")", {
    KNOWN_TOP_LEVEL_KEYS: new Set(keys), seenUnknownTopLevelKeySignatures: new Set(),
    COMPRESS_SETTING_FIELDS: new Set(), INERT_REMOVED_COMPRESS_KEYS: [],
    log: (level, message) => warnings.push({ level, message }),
  });
  warn(Object.freeze({ maxRequestImages: 20, imageOffloadCountQuantum: 10, imageRestoreHostOffload: true,
    requestImageMaxBytes: 153600, requestImagePixelBudget: 1440000, maxRequestImageBytes: 2097152 }));
  assert.equal(warnings.length, 0, what + " must accept all image budget keys without warnings");
  warn({ imageRetentoin: false });
  assert.equal(warnings.length, 1, what + " must still warn about unknown config keys");
  assert.equal(warnings[0].level, "warn");
  assert.match(warnings[0].message, /unknown top-level config key\(s\): imageRetentoin/);
  warn({ imageRetentoin: false });
  assert.equal(warnings.length, 1, what + " must retain warning deduplication");
  console.log("  OK " + what + " accepts the image budget keys and still warns once for a typo");
  return { initializer: matches[0][0], keys };
};

const assertProxyConfigMigration = (distPath, text, config) => {
  const current = config.initializer;
  const originalKeys = config.keys.filter(key => !IMAGE_CONFIG_KEYS.includes(key));
  const fixtures = [
    ["original registry", "KNOWN_TOP_LEVEL_KEYS=new Set(" + JSON.stringify(originalKeys) + ")"],
  ];
  const dir = mkdtempSync(join(tmpdir(), "bili-image-config-"));
  const patcher = join(here, "scripts", "patch-bili-build.mjs");
  const chunkDir = join(dirname(distPath), "chunks");
  const split = existsSync(chunkDir);
  const path = split ? join(dir, "dist", "index.js") : join(dir, "index.js");
  const run = () => spawnSync(process.execPath, split ? [patcher, "--split-dir", dirname(path)] : [patcher, path], { encoding: "utf8", timeout: 30000 });
  const failure = (label, result) => label + ": " + JSON.stringify({
    status: result.status, signal: result.signal, error: result.error?.message,
    stderr: result.stderr, stdoutTail: result.stdout?.slice(-2000),
  });
  const readTree = (root, prefix = "", into = new Map()) => {
    for (const entry of readdirSync(prefix === "" ? root : join(root, prefix), { withFileTypes: true })) {
      const rel = prefix === "" ? entry.name : prefix + "/" + entry.name;
      if (entry.isDirectory()) readTree(root, rel, into);
      else into.set(rel, readFileSync(join(root, rel), "latin1"));
    }
    return into;
  };
  // The split build keeps the registry in a shared chunk. Copy the whole dist
  // and patch it as a directory: the migration has to work where it really
  // ships, and the result must still match every file of the checked build.
  const original = split ? (cpSync(dirname(distPath), dirname(path), { recursive: true }), readTree(dirname(path))) : null;
  const mutateRegistry = (replacement) => {
    if (!split) {
      const next = text.replace(current, replacement);
      writeFileSync(path, next, "latin1");
      return next;
    }
    const target = [...original.entries()].find(([, source]) => source.includes(current));
    assert(target, "the staged split build must carry the config registry once");
    writeFileSync(join(dirname(path), target[0]), target[1].replace(current, replacement), "latin1");
    return null;
  };
  try {
    for (const [label, registry] of fixtures) {
      mutateRegistry(registry);
      let result = run();
      assert.equal(result.status, 0, failure(label + " migration failed", result));
      if (split) assert.deepEqual(readTree(dirname(path)), original, label + " migration must produce the checked candidate byte-for-byte");
      else {
        const migrated = readFileSync(path, "latin1");
        assert.equal(migrated, text, label + " migration must produce the checked candidate byte-for-byte");
      }
      const migrated = split ? readTree(dirname(path)) : readFileSync(path, "latin1");
      result = run();
      assert.equal(result.status, 0, failure(label + " second application failed", result));
      if (split) assert.deepEqual(readTree(dirname(path)), migrated, label + " migration must be idempotent");
      else assert.equal(readFileSync(path, "latin1"), migrated, label + " migration must be idempotent");
    }
    const unknown = mutateRegistry(current.replace('"maxRequestImages"', '"futureImageBudget"'));
    const rejected = split ? readTree(dirname(path)) : unknown;
    const result = run();
    assert.notEqual(result.status, 0, "unknown proxy registry must be rejected");
    assert.match(result.stderr, /image budget config keys/);
    if (split) assert.deepEqual(readTree(dirname(path)), rejected, "a rejected proxy registry must remain unchanged");
    else assert.equal(readFileSync(path, "latin1"), unknown, "a rejected proxy registry must remain unchanged");
    console.log("  OK proxy image budget registry upgrades the original form, is idempotent and rejects unknown forms");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const assertExtractor = () => {
  const nested = [
    "function sample(value) {",
    '  const text = `${`${value} { }`}`;',
    "  // } is not the end of this function",
    "  return /[{}]/.test(text); /* } */",
    "}",
  ].join("\n");
  const input = nested + "\nfunction after() { return 0; }";
  assert.equal(functionSource(input, "sample"), nested);
  const sample = runInNewContext("(" + functionSource(input, "sample") + ")");
  assert.equal(sample("value"), true);
  const generator = "async function* sample$(value) { yield `${value} }`; }";
  assert.equal(functionSource(generator + "\n" + input, "sample$"), generator);
  assert.throws(() => functionSource(input + "\nfunction sample (value) { return value; }", "sample"), /expected one shipped function/);
  assert.throws(() => functionSource("function missing() { const text = `unfinished }`;", "missing"), /no complete block/);
};

const assertFailureResponses = (text) => {
  const names = ["__biliFailureTextZh", "upstreamFailureOf", "withUpstreamFailure", "buildProxyFailureResponse"];
  const api = runInNewContext(names.map(name => functionSource(text, name)).join("\n") +
    "\n({ say: __biliFailureTextZh, mark: withUpstreamFailure, build: buildProxyFailureResponse });", {
    UPSTREAM_FAILURE: Symbol("upstreamFailure"),
  });
  const labels = [
    ["connect-timeout", "连接超时，三次握手没有完成", "ETIMEDOUT"],
    ["connect-refused", "拒绝连接", "ECONNREFUSED"],
    ["dns", "域名解析失败", "ENOTFOUND"],
    ["tls", "TLS 握手失败", "CERT_HAS_EXPIRED"],
    ["proxy-reset", "连接被中间代理掐断", "ECONNRESET"],
    ["upstream-reset", "连接被上游掐断", "ECONNRESET"],
    ["upstream-unreachable", "网络不可达", "ENETUNREACH"],
    ["upstream-timeout", "响应超时，一直等不到数据", "UND_ERR_BODY_TIMEOUT"],
    ["upstream-headers-timeout", "迟迟没有返回第一个字节", "UPSTREAM_FIRST_BYTE_TIMEOUT"],
    ["unknown", "连接失败", "EUNKNOWN"],
    ["unheard-of", "请求失败", "ENEW"],
  ];
  const detail = "proxy request failed: original English diagnostics";
  for (const [kind, label, code] of labels) {
    const uf = { kind, code, host: "api.example.com", hint: "original upstream hint" };
    const expected = "api.example.com " + label + " [" + code + "]——dsh 会自动重试";
    assert.equal(api.say(detail, uf), expected);
    const response = api.build(detail, api.mark(new Error(detail), uf));
    const body = JSON.parse(response.body);
    assert.equal(response.status, 502);
    assert.equal(response.headers["content-type"], "application/json");
    assert.equal(response.headers["retry-after"], undefined);
    assert.equal(body.error, expected);
    assert.equal(body.detail, detail);
    assert.deepEqual(body.upstreamFailure, uf);
    assert.equal(body.error.includes(detail), false);
  }
  assert.equal(api.say(detail, { kind: "connect-refused" }), "上游端点 拒绝连接——dsh 会自动重试");
  assert.equal(api.say(detail, { kind: "client-abort", host: "api.example.com" }), "api.example.com：请求被本机取消了");
  assert.equal(api.say(detail, undefined), "bili 代理请求失败，详情见日志");
  assert.equal(api.say(detail, {}), "上游端点 请求失败——dsh 会自动重试");
  assert.equal(api.say(detail, { kind: 4, code: null, host: "" }), "上游端点 请求失败——dsh 会自动重试");
  for (const [message, status] of [[detail, 502], ["request body exceeds the endpoint limit", 413]]) {
    const response = api.build(message, new Error(message));
    const body = JSON.parse(response.body);
    assert.equal(response.status, status);
    assert.equal(response.headers["retry-after"], undefined);
    assert.equal(body.detail, message);
    assert.equal(body.upstreamFailure, undefined);
    if (status === 413) assert.match(body.error, /^请求体太大/);
    else assert.equal(body.error, "bili 代理请求失败，详情见日志");
  }
  // A legacy annotation must not reintroduce a circuit response on an upgrade.
  const legacy = api.build(detail, api.mark(new Error(detail), {
    kind: "connect-timeout", circuitOpen: true, retryAfterSeconds: 60,
  }));
  assert.equal(legacy.status, 502);
  assert.equal(legacy.headers["retry-after"], undefined);
  assert.deepEqual(JSON.parse(legacy.body).upstreamFailure, { kind: "connect-timeout" });
  console.log("  OK shipped HTTP errors preserve Chinese, original detail and 413/502 without a circuit response");
};

class CaptureResponse {
  headers = {};
  chunks = [];
  endCalls = 0;
  writableEnded = false;
  constructor(throwOnWrite = false) { this.throwOnWrite = throwOnWrite; }
  write(chunk) {
    if (this.throwOnWrite) throw new Error("closed response");
    this.chunks.push(String(chunk));
    return true;
  }
  end(chunk) {
    if (chunk !== undefined) this.chunks.push(String(chunk));
    this.endCalls++;
    this.writableEnded = true;
  }
}

const sseFrames = (body) => body.replace(/\r\n|\r/g, "\n").split("\n\n").flatMap(block => {
  const lines = block.split("\n");
  const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
  if (!data || data === "[DONE]") return [];
  const frame = JSON.parse(data), event = lines.find(line => line.startsWith("event:"));
  if (event) assert.equal(frame.type, event.slice(6).trim(), "SSE event and payload type must agree");
  return [frame];
});

const visibleText = (value) => {
  const parts = [];
  const visit = (node) => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (node === null || typeof node !== "object") return;
    for (const [key, item] of Object.entries(node)) {
      if (["detail", "meta", "upstreamFailure"].includes(key)) continue;
      if (typeof item === "string" && ["message", "text", "delta", "content"].includes(key)) parts.push(item);
      else visit(item);
    }
  };
  visit(value);
  return parts.join("\n");
};

const hasDetail = (value, detail) => {
  if (Array.isArray(value)) return value.some(item => hasDetail(item, detail));
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => key === "detail" && item === detail || hasDetail(item, detail));
};

const assertStreamResponses = (text) => {
  const names = ["__biliFailureTextZh", "__biliStreamErrorInfo", "safeWrite", "nativeErrorChunk", "legacyCompletionChunk", "emitStreamError", "emitUpstreamTruncation"];
  const api = runInNewContext(names.map(name => functionSource(text, name)).join("\n") +
    "\n({ __biliStreamErrorInfo, emitStreamError, emitUpstreamTruncation });");
  const detail = "upstream HTTP 502: original English gateway diagnostics";
  const info = api.__biliStreamErrorInfo(detail);
  assert.match(info.message, /[\u4e00-\u9fff]/);
  assert.equal(info.message.includes(detail), false);
  assert.equal(info.detail, detail);
  for (const protocol of ["openai", "responses", "anthropic", "google"]) {
    for (const shape of ["protocol", "completion"]) {
      const res = new CaptureResponse(), logs = [];
      api.emitStreamError(res, protocol, detail, message => logs.push(message), shape);
      const body = res.chunks.join(""), frames = sseFrames(body), visible = visibleText(frames);
      assert.match(visible, /[\u4e00-\u9fff]/, protocol + " " + shape + " needs a Chinese visible error");
      expectAbsent(visible, [detail, "acp-proxy:", "upstream HTTP"], protocol + " " + shape + " visible error");
      assert(hasDetail(frames, detail), protocol + " " + shape + " lost original detail");
      assert(logs.some(line => line.includes(detail)), "stream diagnostics must remain in the log");
      assert.equal(res.endCalls, 1);
      assert.equal(res.headers["retry-after"], undefined);
      if (shape === "protocol" || protocol === "google") {
        const error = frames[0].error ?? frames[0];
        assert.equal(error.code, protocol === "google" ? 502 : "stream_error");
        assert.equal(error.detail, detail);
      }
      if (protocol === "openai") assert.match(body, /data: \[DONE\]\n\n$/);
      else if (protocol === "responses") {
        assert.equal(frames.at(-1).type, shape === "protocol" ? "error" : "response.completed");
      } else if (protocol === "anthropic") {
        assert.equal(frames.at(-1).type, shape === "protocol" ? "error" : "message_stop");
      }
    }
    const closed = new CaptureResponse(true);
    api.emitStreamError(closed, protocol, detail);
    assert.equal(closed.endCalls, 1, "write failure must still end the response");

    const diag = { classification: "transport", cause: "remote-close", code: "ECONNRESET" };
    const res = new CaptureResponse(), truncationLogs = [];
    api.emitUpstreamTruncation(res, protocol, false, line => truncationLogs.push(line), diag);
    const error = sseFrames(res.chunks.join(""))[0];
    const payload = error.error ?? error;
    assert.match(payload.message, /[\u4e00-\u9fff]/);
    assert.equal(payload.meta, undefined, "upstream transport diagnostics stay in local logs");
    assert(truncationLogs.some(line => line.includes(JSON.stringify(diag))), "truncation diagnostics must remain inspectable in the log");
    assert.equal(payload.code, protocol === "google" ? 502 : "upstream_stream_truncated");
    assert.equal(res.endCalls, 1);
    const transparent = new CaptureResponse();
    api.emitUpstreamTruncation(transparent, protocol, false, undefined, diag, true);
    assert.equal(transparent.chunks.length, 0, "transparent streams keep host truncation handling");
    assert.equal(transparent.endCalls, 1);
  }
  for (const protocol of ["openai", "anthropic", "google"]) {
    const res = new CaptureResponse();
    api.emitUpstreamTruncation(res, protocol, true);
    const frames = sseFrames(res.chunks.join(""));
    assert.equal(visibleText(frames), "", "a delivered finish reason needs no visible failure");
    if (protocol === "openai") assert.equal(res.chunks.join(""), "data: [DONE]\n\n");
    else if (protocol === "anthropic") assert.equal(frames.at(-1).type, "message_stop");
    else assert.equal(res.chunks.length, 0);
    assert.equal(res.endCalls, 1);
  }
  console.log("  OK four stream protocols keep Chinese/detail, both error shapes and legal terminal handling");
};

// Construct the complete shipped factories, including their own builders and
// closure state. Parsing and request-building methods stay idle, so no model,
// filter, database or transport stand-in determines these error bytes.
const assertLoopAdapterErrors = (text) => {
  const names = ["__biliFailureTextZh", "__biliStreamErrorInfo", "sseFrame",
    "createOpenaiAdapter", "createAnthropicAdapter", "createResponsesAdapter", "createGoogleAdapter"];
  const api = runInNewContext(names.map(name => functionSource(text, name)).join("\n") +
    "\n({ createOpenaiAdapter, createAnthropicAdapter, createResponsesAdapter, createGoogleAdapter });", { Buffer });
  const diagnostics = [
    "upstream stream truncated (upstream stream error: original English diagnostics; round 2, 9 text chars + 0 reasoning chars received)",
    "compression committed; the follow-up request to the model failed (connection reset) before any response — original English diagnostics",
    "上游返回错误 502 after 2 attempt(s)：original English diagnostics",
    "上游返回错误 502：响应体为空；original English diagnostics",
  ];
  const factories = [
    ["openai", "protocol", () => api.createOpenaiAdapter({ model: "mock" })],
    ["openai", "completion", () => api.createOpenaiAdapter({ model: "mock" }, undefined, undefined, undefined, "completion")],
    ["anthropic", "protocol", () => api.createAnthropicAdapter({ model: "mock" })],
    ["anthropic", "completion", () => api.createAnthropicAdapter({ model: "mock" }, undefined, undefined, "completion")],
    ["responses", "protocol", () => api.createResponsesAdapter()],
    ["google", "protocol", () => api.createGoogleAdapter({ model: "mock" })],
  ];
  for (const [protocol, shape, create] of factories) {
    for (const detail of diagnostics) {
      const adapter = create(), label = protocol + " loop " + shape;
      for (const call of [0, 1]) {
        const wire = adapter.emitError(detail);
        assert(Buffer.isBuffer(wire), label + " must keep the loop's Buffer contract");
        const body = wire.toString("utf8"), frames = sseFrames(body), visible = visibleText(frames);
        assert.match(visible, /[\u4e00-\u9fff]/, label + " needs a Chinese visible error");
        expectAbsent(visible, [detail, "original English diagnostics", "acp-proxy:", "after 2 attempt(s)"], label + " visible error");
        assert(hasDetail(frames, detail), label + " lost the original loop diagnostic");
        if (protocol === "openai") {
          assert.match(body, /data: \[DONE\]\n\n$/);
          if (shape === "protocol") {
            assert.equal(frames.length, 1);
            assert.equal(frames[0].error.code, "upstream_error");
            assert.equal(frames[0].error.type, "server_error");
            assert.equal(frames[0].error.detail, detail);
            assert.equal(frames[0].choices, undefined, "native loop errors must preserve the client's failure channel");
          } else {
            assert.equal(frames.at(-1).choices[0].finish_reason, "stop");
            assert.equal(frames.at(-1).choices[0].delta.content, undefined);
          }
        } else if (protocol === "anthropic") {
          assert.equal(frames.filter(frame => frame.type === "message_start").length, call === 0 ? 1 : 0,
            "loop errors must create a missing message once");
          if (call === 0) {
            assert.equal(frames[0].message.role, "assistant");
            assert.equal(frames[0].message.model, "mock");
          }
          if (shape === "protocol") {
            assert.match(body, /event: error\ndata: /);
            assert.equal(frames.at(-1).type, "error");
            assert.equal(frames.at(-1).error.code, "upstream_error");
            assert.equal(frames.at(-1).error.type, "server_error");
            assert.equal(frames.at(-1).error.detail, detail);
            assert.equal(frames.some(frame => frame.type === "message_stop"), false,
              "native loop errors must not acquire a success terminal");
          } else {
            assert.equal(frames.at(-1).type, "message_stop");
            assert.equal(frames.at(-2).delta.stop_reason, "end_turn");
            const start = frames.find(frame => frame.type === "content_block_start");
            const stop = frames.find(frame => frame.type === "content_block_stop");
            assert(start && stop, "completion errors must close their text block");
            assert.equal(start.index, stop.index);
          }
        } else if (protocol === "responses") {
          assert.match(body, /event: response.failed\ndata: /);
          assert.equal(frames.filter(frame => frame.type === "response.created").length, call === 0 ? 1 : 0,
            "loop errors must create a missing response once");
          assert.equal(frames.at(-1).type, "response.failed");
          assert.equal(frames.at(-1).response.status, "failed");
          assert.equal(frames.at(-1).response.error.code, "server_error");
          assert.equal(frames.at(-1).response.error.detail, detail);
          if (call === 0) assert.equal(frames[0].response.id, frames.at(-1).response.id);
          assert.equal(frames.some(frame => frame.type === "response.completed"), false);
        } else {
          assert.equal(frames.length, 1);
          assert.equal(frames[0].error.code, 500);
          assert.equal(frames[0].error.status, "INTERNAL");
          assert.equal(frames[0].error.detail, detail);
          assert.equal(frames[0].candidates, undefined);
        }
      }
    }
  }
  // Responses has a separate locally synthesized failure in emitCompletion.
  // It is already terminal, so the WS sink forwards it without a fallback.
  const missing = api.createResponsesAdapter();
  for (const call of [0, 1]) {
    const frames = sseFrames(missing.emitCompletion({ finishReason: "failed" }).toString("utf8"));
    assert.equal(frames.filter(frame => frame.type === "response.created").length, call === 0 ? 1 : 0);
    assert.equal(frames.at(-1).type, "response.failed");
    assert.equal(frames.at(-1).response.status, "failed");
    assert.equal(frames.at(-1).response.error.code, "server_error");
    assert.match(visibleText(frames), /[\u4e00-\u9fff]/);
    expectAbsent(visibleText(frames), ["upstream returned no response"], "missing Responses terminal");
    assert.equal(frames.at(-1).response.error.detail, "upstream returned no response");
  }
  console.log("  OK the four shipped loop adapters hide raw diagnostics, retain detail and terminate protocol/completion errors correctly");
};

// The real candidate classes do the framing and lifecycle work. The only
// substitutes here are the HTTP base object, peer socket and receive budget.
const assertResponsesWsSink = (text, sinkSource = text) => {
  const output = classSource(text, "ResponsesWsOutput");
  const response = classSource(text, "ResponsesWsResponse");
  const predicates = [...new Set([...output.matchAll(/\b(object\d*)\(/g), ...response.matchAll(/\b(object\d*)\(/g)].map(match => match[1]))];
  const httpName = response.match(/extends\s+([\w$]+)\.ServerResponse/)?.[1];
  assert(httpName, "WS sink no longer extends the expected HTTP response base");
  const socketNames = [...new Set([...response.matchAll(/\b([\w$]+)\.OPEN\b/g)].map(match => match[1]))];
  assert(socketNames.length > 0, "WS sink has no recognizable open-peer guard");
  class ServerResponseStub extends EventEmitter {
    statusCode = 200;
    destroyed = false;
    destroy() { this.destroyed = true; return this; }
  }
  const names = ["__biliFailureTextZh", "__biliStreamErrorInfo", "errorFrame", "normalizeSseLineEndings", "finalizeSseLineEndings",
    "createResponsesAdapter", ...predicates];
  const context = { Buffer, TextDecoder, Uint8Array, limitsReceiveBytes: () => 1024 * 1024,
    [httpName]: { ServerResponse: ServerResponseStub } };
  for (const name of socketNames) context[name] = { OPEN: 1 };
  const { Sink, createResponsesAdapter } = runInNewContext(names.map(name => functionSource(predicates.includes(name) ? sinkSource : text, name)).join("\n") +
    "\n" + output + ";\n" + response + ";\n({ Sink: ResponsesWsResponse, createResponsesAdapter });", context);
  const fixture = (readyState = 1) => {
    const peer = { readyState, bufferedAmount: 0, frames: [], closes: [],
      send(data) { this.frames.push(JSON.parse(String(data))); },
      close(code, reason) { this.closes.push({ code, reason }); this.readyState = 3; } };
    const res = new Sink({ socket: {} }, peer);
    const events = { finish: 0, close: 0 };
    res.on("finish", () => events.finish++);
    res.on("close", () => events.close++);
    return { peer, res, events };
  };
  const detail = "original English HTTP failure diagnostics";
  for (const status of [413, 502]) {
    const { peer, res, events } = fixture();
    res.statusCode = status;
    const message = status === 413 ? "请求体太大，请减少历史或图片。" : "连接上游失败，DSH 会自动重试。";
    res.end(JSON.stringify({ error: message, detail,
      upstreamFailure: { kind: "connect-timeout", host: "api.example.com" } }));
    res.end();
    assert.equal(peer.frames.length, 1);
    const frame = peer.frames[0];
    assert.equal(frame.type, "error"); assert.equal(frame.status, status);
    assert.equal(frame.error.code, "proxy_failure");
    assert.equal(frame.error.message, message);
    assert.equal(frame.error.detail, detail);
    assert.deepEqual(frame.upstreamFailure, { kind: "connect-timeout", host: "api.example.com" });
    assert.deepEqual(events, { finish: 1, close: 1 });
    assert.equal(res.writableEnded, true);
  }
  for (const status of [401, 429]) {
    const { peer, res } = fixture();
    res.statusCode = status;
    const error = { type: "server_error", code: "upstream_rejected", message: "上游拒绝请求", detail };
    res.end(JSON.stringify({ error }));
    assert.deepEqual(peer.frames[0].error, error, "an already structured error must keep its protocol fields");
    assert.equal(peer.frames[0].status, status, "real upstream HTTP statuses keep their forwarding semantics");
  }
  const incomplete = fixture();
  incomplete.res.end();
  assert.equal(incomplete.peer.frames.length, 1);
  assert.equal(incomplete.peer.frames[0].error.code, "incomplete_response");
  assert.equal(incomplete.peer.frames[0].status, 502);
  assert.match(incomplete.peer.frames[0].error.message, /[\u4e00-\u9fff]/);
  assert(hasDetail(incomplete.peer.frames[0], "Responses exchange ended without a terminal event"));

  for (const type of ["response.completed", "response.failed", "response.incomplete", "error"]) {
    const { peer, res, events } = fixture();
    const frame = type === "response.completed" ? { type, response: { id: "r1", output: [] } }
      : { type, error: { message: "本轮结束", detail } };
    // A final lone CR must be finalized at end(), including terminal frames.
    const wire = Buffer.from("event: " + type + "\r\ndata: " + JSON.stringify(frame) + "\r\n\r");
    res.write(wire.subarray(0, 13)); res.write(wire.subarray(13)); res.end();
    assert.deepEqual(peer.frames, [frame], "terminal SSE must not acquire an extra WS error");
    assert.equal(res.terminal, true);
    assert.deepEqual(events, { finish: 1, close: 1 });
  }
  const accumulated = fixture();
  accumulated.res.write('data: {"type":"response.output_item.done","output_index":0,"item":{"type":"message","id":"m1","content":[]}}\n\n');
  accumulated.res.write('data: {"type":"response.completed","response":{"id":"r1","output":[]}}\n\n');
  accumulated.res.end();
  assert.equal(accumulated.res.response.output.length, 1);
  assert.equal(accumulated.res.restoredOutputItems, 1);
  assert.equal(accumulated.peer.frames.length, 2);

  for (const completion of [false, true]) {
    const { peer, res, events } = fixture(), adapter = createResponsesAdapter();
    const diagnostic = completion ? "upstream returned no response" : detail;
    const wire = completion ? adapter.emitCompletion({ finishReason: "failed" }) : adapter.emitError(diagnostic);
    const split = wire.findIndex(byte => byte >= 0xe0) + 1;
    assert(split > 0, "the adapter must supply a Chinese message before the WS sink");
    // Split inside a real Chinese UTF-8 code point, then finalize the stream.
    res.write(wire.subarray(0, split)); res.write(wire.subarray(split)); res.end();
    assert.equal(peer.frames.length, 2, "a loop failure must not acquire a third WS fallback frame");
    assert.equal(peer.frames[0].type, "response.created");
    assert.equal(peer.frames[1].type, "response.failed");
    assert.equal(peer.frames[1].response.status, "failed");
    assert.equal(peer.frames[1].response.error.detail, diagnostic);
    assert.match(visibleText(peer.frames), /[\u4e00-\u9fff]/);
    expectAbsent(visibleText(peer.frames), [diagnostic, "acp-proxy:"], "loop-to-WS visible error");
    assert.equal(res.terminal, true);
    assert.deepEqual(events, { finish: 1, close: 1 });
  }

  const closed = fixture(3); closed.res.end();
  assert.equal(closed.peer.frames.length, 0, "a closed peer receives no synthetic frame");
  const destroyed = fixture(3); destroyed.res.destroy(); destroyed.res.destroy(); destroyed.res.end();
  assert.deepEqual(destroyed.events, { finish: 1, close: 1 }, "destroy/end must not duplicate close or lose cancellation");
  const blocked = fixture(); blocked.peer.bufferedAmount = 2 * 1024 * 1024;
  blocked.res.write(""); blocked.res.end();
  assert.equal(blocked.peer.closes.length, 1);
  assert.equal(blocked.peer.closes[0].code, 1013);
  assert(Buffer.byteLength(blocked.peer.closes[0].reason) <= 123, "WS close reasons must fit the control-frame limit");
  assert.deepEqual(blocked.events, { finish: 1, close: 1 });
  console.log("  OK the shipped SSE-to-WS sink preserves wrapped errors, terminal frames and close/destroy semantics");
};

export const assertDistUpstreamUx = (distPath) => {
  // The official split build keeps the config registry in a shared chunk. Read
  // the entry and its chunks as one text so index-only reads do not report an
  // empty registry, matching check-views and check-fork-wire.
  const sourceFiles = [distPath];
  const chunkDir = join(dirname(distPath), "chunks");
  try {
    sourceFiles.push(...readdirSync(chunkDir).filter((name) => name.endsWith(".js")).sort().map((name) => join(chunkDir, name)));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const text = sourceFiles.map((file) => readFileSync(file, "latin1")).join("\n");
  const conflictOwner = sourceFiles.map(file => readFileSync(file, "latin1"))
    .find(source => source.includes("function formatConflictSection("));
  assert(conflictOwner, "the candidate must carry conflict diagnostics");
  console.log("  OK recovered ID adaptation: " + checkConflictAdaptation(text, conflictOwner) + " cases");
  const config = assertImageConfigKeys(text, "proxy");
  assertProxyConfigMigration(distPath, text, config);
  expectAbsent(text, [
    "CIRCUIT_OPEN_AFTER", "circuitProbeCooldownMs", "MAX_CIRCUITS",
    "upstreamCircuitBlockReason", "upstreamCircuitLastFailureKind",
    "upstreamCircuitRetryAfterSeconds", "noteCircuitFailFastLog",
    "recordUpstreamCircuitFailure", "recordUpstreamCircuitSuccess",
    "getOpenUpstreamCircuits", "getUpstreamHealthReport", "/__bili/upstreams",
    "acp-proxy failure:", "circuit open", "retryAfterSeconds", "circuitOpen",
  ], "proxy build");
  expectPresent(text, [
    "__biliFailureTextZh", "__biliStreamErrorInfo", "classifyUpstreamFailure",
    "describeUpstreamFailure", "recordUpstreamAlert", "clearUpstreamAlertsForHost",
    "getUpstreamAlerts",
  ], "proxy build");
  const failed = runInNewContext(uniqueBlockSpan(text, "proxy tool failure", "function proxyToolResultFailed(", { expression: true }).block + ";proxyToolResultFailed");
  assert(failed("[ACP compress FAILED: invalid range]\nretry later"));
  assert(!failed("[ACP compress OK]\nSummary mentions FAILED in quoted output"));
  assertExtractor();
  assertFailureResponses(text);
  assertStreamResponses(text);
  assertLoopAdapterErrors(text);
  const sinkSource = sourceFiles.map(file => readFileSync(file, "latin1")).find(source => /ResponsesWsResponse\s*=\s*class\b/.test(source));
  assert(sinkSource, "the split build must carry its real WS response sink");
  assertResponsesWsSink(text, sinkSource);
};

export const assertClientUpstreamUx = async (clientPath, distPath = join(here, "vendor", "billion-context", "dist", "index.js")) => {
  const text = readFileSync(clientPath, "utf8");
  expectAbsent(text, BANNER_MARKERS, "client bundle");
  expectPresent(text, ["连接 bili 失败", "renderContextView", "ContextWebview", "contextViewPresent", '"conversation.view"'], "client bundle");
  expectPresent(text, [
    '"ctx_compatibility": "兼容性说明"', '"ctx_compatibility": "Compatibility"',
    "本插件已验证支持 DSH 0.2.3-alpha.2、0.2.3-alpha.4 和 0.3.0-rc.1", "This plugin has verified support for DSH",
    "本插件已验证支持范围", "this plugin's verified supported versions", "not necessarily incompatible",
    "支持范围取上游公开验证版本与本定制版测试通过版本的并集", "union of publicly verified upstream versions",
    "插件不会因 DSH 版本阻止安装或使用", "Installation and use are not blocked by DSH version",
    "https://www.dsh.so/zh/artifact/billion-context",
    ...DSH_COMPATIBILITY_NOTICE_MARKERS,
    "0.2.3-alpha.2", "0.2.3-alpha.4", "当前 DSH 版本 {version}", "DSH {version}",
    "此提示不影响使用", "This notice does not block use", "我知道了", "I understand",
  ], "client compatibility disclosure");
  expectAbsent(text, ["UPSTREAM_VERIFIED_DSH_RUNTIME_VERSIONS", "isUpstreamVerifiedDshRuntimeVersion",
    "尚未列入上游已验证列表", "upstream-verified list", "其他版本未实测", "Other versions are untested"], "client compatibility policy");
  const compatibilityNames = ["normalizeDshRuntimeVersion", "isVerifiedDshRuntimeVersion", "dshCompatibilityDismissalKey",
    "wasDshCompatibilityDismissed", "dismissDshCompatibility"];
  const compatibilityDeclarations = ["VERIFIED_DSH_RUNTIME_VERSIONS", "DSH_COMPATIBILITY_POLICY_ID"].map(name => {
    const declarations = text.match(new RegExp("const " + name + " = [^\\n]+;", "g"));
    assert.equal(declarations?.length, 1, "the generated client must carry one " + name);
    return declarations[0];
  }).join("\n");
  const compatibilityFunctions = compatibilityDeclarations + "\n" +
    compatibilityNames.map(name => functionSource(text, name)).join("\n") +
    "\n[" + compatibilityNames.join(",") + "];";
  const compatibilityStorage = new Map();
  const compatibilityEnvironment = {
    localStorage: { getItem: key => compatibilityStorage.get(key) ?? null, setItem: (key, value) => compatibilityStorage.set(key, value) },
  };
  const compatibilityApi = runInNewContext(compatibilityFunctions, compatibilityEnvironment);
  const [normalizeVersion, isVerified, dismissalKey, wasDismissed, dismiss] = compatibilityApi;
  assert.equal(normalizeVersion("0.2.3-alpha.4"), "0.2.3-alpha.4");
  assert.equal(normalizeVersion("0.2.3-alpha.4\n"), null, "version values must not accept unexpected characters");
  assert.equal(normalizeVersion(null), null, "a missing host version must stay unknown");
  assert.equal(isVerified("0.2.3-alpha.2"), true);
  assert.equal(isVerified("0.2.3-alpha.4"), true);
  assert.equal(isVerified("0.3.0-rc.1"), true, "local host validation must join the upstream verified versions");
  for (const version of ["0.2.3-alpha.3", "0.2.3-alpha.5", "0.2.3-alpha.4+local", "0.3.0-rc.2", "0.3.0", "0.3.0-rc.1+local", null, undefined]) {
    assert.equal(isVerified(version), false, "verified support must match exact versions, not ranges or inferred releases");
  }
  assert.match(dismissalKey("0.3.0-rc.2"), /bili-context-patch-verified-union-2026-12-15/);
  compatibilityStorage.set("bili-context-patch:dsh-compatibility:billion-context-0.1.219-2026-12-12:0.3.0-rc.2", "1");
  assert.equal(wasDismissed("0.3.0-rc.2"), false, "a changed support policy must not inherit old acknowledgements");
  const nextPolicyApi = runInNewContext(compatibilityFunctions.replace('"bili-context-patch-verified-union-2026-12-15"', '"next-policy"'), { ...compatibilityEnvironment });
  assert.notEqual(nextPolicyApi[2]("0.3.0-rc.2"), dismissalKey("0.3.0-rc.2"), "acknowledgements must be scoped to the support policy");
  assert.notEqual(dismissalKey("0.2.3-alpha.3"), dismissalKey("0.2.3-alpha.5"), "dismissal is scoped to the exact DSH version");
  assert.match(dismissalKey(null), /unknown$/);
  assert.equal(wasDismissed("0.2.3-alpha.3"), false);
  dismiss("0.2.3-alpha.3");
  assert.equal(wasDismissed("0.2.3-alpha.3"), true);
  assert.equal(wasDismissed("0.2.3-alpha.5"), false, "acknowledging one DSH version must not suppress another");
  const compatibilityContextStart = text.indexOf("const contextPanel = () => (props) => {");
  const compatibilityContextEnd = text.indexOf("const panel =", compatibilityContextStart);
  const compatibilityPanel = text.slice(compatibilityContextStart, compatibilityContextEnd);
  assert.match(compatibilityPanel, /fetch\(origin \+ "\/__bili\/plugin\/compatibility"/, "the panel must ask the current proxy for the host DSH version");
  assert.match(compatibilityPanel, /\[origin, reloadTick\]/, "refreshing the context page must recheck the host version");
  assert.match(compatibilityPanel, /role: "status"/, "the warning must not be a blocking modal");
  assert.match(compatibilityPanel, /setCompatibilityNoticeDismissed\(true\)/, "the user must be able to dismiss the notice");
  const alertStart = compatibilityPanel.indexOf("compatibilityVersion !== void 0 &&");
  const alertEnd = compatibilityPanel.indexOf('\n      (0, import_react.createElement)("div", { id: "bili-dsh-compatibility-note"', alertStart);
  assert.ok(alertStart >= 0 && alertEnd > alertStart, "the real compatibility alert expression must be present");
  const alertExpression = compatibilityPanel.slice(alertStart, alertEnd).trim().replace(/,$/, "");
  const renderCompatibilityAlert = (version, dismissed = false) => runInNewContext(
    compatibilityDeclarations + "\n" + functionSource(text, "isVerifiedDshRuntimeVersion") + "\n(" + alertExpression + ");", {
      compatibilityVersion: version, compatibilityNoticeDismissed: dismissed,
      import_react: { createElement: (type, props, ...children) => ({ type, props, children }) },
      t: key => key + " {version}",
    });
  for (const version of ["0.2.3-alpha.2", "0.2.3-alpha.4", "0.3.0-rc.1", undefined]) {
    assert.equal(renderCompatibilityAlert(version), null, "verified versions must not render a compatibility alert");
  }
  for (const version of ["0.2.3-alpha.3", "0.3.0-rc.2", "0.3.0", null]) {
    const alert = renderCompatibilityAlert(version);
    assert.equal(alert.props.id, "bili-dsh-compatibility-alert");
    assert.match(alert.children[0].children[0], version === null ? /notice_unknown/ : /notice_unverified/);
    assert.equal(renderCompatibilityAlert(version, true), null, "acknowledgement must hide the nonblocking notice");
  }
  assert.equal(text.includes("} else if (framed) {"), true, "the original session detail route must remain available");
  const contextStart = text.indexOf("const contextPanel = () => (props) => {");
  const contextEnd = text.indexOf("const panel =", contextStart);
  assert.ok(contextStart >= 0 && contextEnd > contextStart, "client context component boundaries must be present");
  const contextPanel = text.slice(contextStart, contextEnd);
  assert.doesNotMatch(contextPanel, /createElement\)?\s*\(\s*["\']iframe["\']/, "the detailed page must not use the blocked loopback iframe");
  assert.match(contextPanel, /ContextWebview/, "the full session page must use the DSH leased webview");
  assert.match(contextPanel, /"aria-expanded": compatibilityOpen/, "the compatibility explanation must be keyboard-accessible and collapsed by default");
  assert.match(contextPanel, /setCompatibilityOpen\(\(value\) => !value\)/, "the compatibility explanation must be user-toggleable");
  assert.match(contextPanel, /role: "note"/, "the compatibility explanation must be announced as a non-blocking note");
  assert.match(contextPanel, /target: "_blank", rel: "noopener noreferrer"/, "the upstream evidence link must open safely outside the client view");
  assert.match(contextPanel, /height: "var\(--dsh-conversation-viewport-height, calc\(100vh - 144px\)\)"/, "the context view must use the host's measured conversation viewport, not an auto-height intrinsic guest");
  assert.match(contextPanel, /framed \? \{ display: "flex", flex: 1, width: "100%", minWidth: 0, minHeight: 0, overflow: "hidden" \}/, "the detailed-page slot must fill the available conversation width");
  assert.match(contextPanel, /status\?\.ok === true && status\.viaFallback !== true && status\.conversationId === hostSessionId/, "a known host session must require matching conversation identity");
  await checkContextSessionOwnership(text, readBiliBuild(distPath));
  assert.match(contextPanel, /clearInterval\(timer\)/, "native status polling must be cleaned up when the tab unmounts");
  assert.match(contextPanel, /cancelled = true/, "late status responses must be ignored after unmount");
  assert.ok(contextPanel.indexOf('status.phase === "pre-first-request"') < contextPanel.indexOf('middle = hintP("ctx_stale")'), "first-request waiting must precede legacy-proxy fallback");
  assert.ok(contextPanel.indexOf('middle = hintP("ctx_stale")') < contextPanel.indexOf('middle = hintP("ctx_nodata")'), "legacy and current no-data states must remain distinct");
  assert.ok(contextPanel.includes("#/session/${encodeURIComponent(sessionId)}"), "the full official session route must receive the proxy session id");

  const webviewSource = functionSource(text, "ContextWebview");
  assert.match(webviewSource, /browser\.acquire\(workspaceKey\)/, "webview must obtain a DSH-issued lease for its own session partition");
  assert.match(contextPanel, /workspaceKey: "bili-context-patch:session:" \+ sessionId/, "each DSH conversation must own a separate webview partition key");
  assert.match(webviewSource, /browser\.release\(current\.lease\)/, "webview lease must be released");
  assert.match(webviewSource, /flex: "1 1 0%", width: "100%", minWidth: 0, height: "100%", minHeight: 0/, "the webview guest must stretch within the measured slot instead of staying at its intrinsic 300×150 size");
  assert.match(webviewSource, /ref: mountRef, style: \{ display: phase === "ready" \? "flex" : "none"/, "ready mount must lay out the native webview as a flex item");
  assert.match(webviewSource, /flex: "1 1 auto", width: "100%", height: "100%", minWidth: 0, minHeight: 0/, "the native guest element must fill both axes");
  assert.match(webviewSource, /data-sidebar-browser-frame/, "webview must carry the host-approved browser marker");
  assert.match(webviewSource, /about:blank#" \+ next\.lease/, "webview must begin on the inert lease handshake page");

  // The settings.section and plugins.bundle.config slots share one panel. Exercise
  // both registrations through that actual generated component, rather than only
  // checking that a ContextWebview token appears somewhere in the bundle.
  const sharedPanel = uniqueBlockSpan(text, "shared bili settings panel", "const panel = (titled) => () => {");
  const makeSharedPanel = (titled) => {
    const hookState = [];
    let hookIndex = 0;
    const origin = "http://127.0.0.1:18806";
    const panelFactory = runInNewContext(sharedPanel.block + "\npanel;", {
      PAGE_IDS: ["overview", "sessions", "config", "logs", "updates", "blog"],
      PAGE_KEYS: { overview: "tab_overview", sessions: "tab_sessions", config: "tab_config", logs: "tab_logs", updates: "tab_updates", blog: "tab_blog" },
      EMBED_HEIGHT: "min(640px, 78vh)",
      ContextWebview: function ContextWebview() {},
      copyText: async () => true,
      detectHostTheme: () => "dark",
      embedVerdicts: new Map([[origin, "ok"]]),
      hintColumn: (hint, box) => box === null ? hint : ({ type: "div", props: {}, children: [hint, box] }),
      import_react: {
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
        useState: initial => {
          const index = hookIndex++;
          if (!(index in hookState)) hookState[index] = typeof initial === "function" ? initial() : initial;
          return [hookState[index], next => { hookState[index] = typeof next === "function" ? next(hookState[index]) : next; }];
        },
        useEffect: () => {},
      },
      openWebButton: (_origin, _t, style) => ({ type: "button", props: { "data-open-web": true, style }, children: ["open Web UI"] }),
      probeEmbedRoute: () => {},
      probeOrigin: () => {},
      readOrigin: () => origin,
      remoteMismatch: () => false,
      renderProbeError: () => null,
      renderRemoteBlock: () => null,
      setTimeout: () => 1,
      t: key => key === "nav" ? "nav-zh" : key,
      zhDict: { nav: "nav-zh" },
    });
    const component = panelFactory(titled);
    const render = () => { hookIndex = 0; return component(); };
    return { render };
  };
  const walkNodes = (node, visit, parent = null) => {
    if (Array.isArray(node)) return node.flatMap(child => walkNodes(child, visit, parent));
    if (!node || typeof node !== "object") return [];
    const found = visit(node, parent) ? [{ node, parent }] : [];
    return found.concat(...(node.children ?? []).map(child => walkNodes(child, visit, node)));
  };
  const settingsPanelRuns = [
    { titled: true, workspaceKey: "bili-context-patch:settings" },
    { titled: false, workspaceKey: "bili-context-patch:bundle-config" },
  ];
  for (const run of settingsPanelRuns) {
    const harness = makeSharedPanel(run.titled);
    const initialTree = harness.render();
    let matches = walkNodes(initialTree, node => node.type?.name === "ContextWebview");
    assert.equal(matches.length, 1, run.workspaceKey + " must render one leased official UI guest");
    assert.equal(matches[0].node.props.workspaceKey, run.workspaceKey, "settings and bundle config must use distinct lease partitions");
    assert.equal(matches[0].node.props.url, "http://127.0.0.1:18806/__bili/?embed=1&lang=zh&theme=dark#/overview");
    assert.equal(matches[0].node.props.fallback, null);
    assert.match(matches[0].node.props.unavailableText, /bili 页面无法嵌入/);
    assert.equal(walkNodes(initialTree, node => node.props?.["data-open-web"] === true).length, 1, "the browser fallback action must remain visible");
    const tabs = walkNodes(initialTree, node => node.type === "button" && /^tab_/.test(String(node.children?.[0] ?? "")));
    assert.equal(tabs.length, 6, "the shared panel must retain all official page navigation tabs");
    const configTab = tabs.find(({ node }) => node.children[0] === "tab_config");
    assert.ok(configTab, "the official config route must remain navigable");
    configTab.node.props.onClick();
    matches = walkNodes(harness.render(), node => node.type?.name === "ContextWebview");
    assert.equal(matches[0].node.props.url.endsWith("#/config"), true, "selecting config must navigate the leased guest to the official config route");
  }
  assert.equal(walkNodes(makeSharedPanel(true).render(), node => node.type === "h3").length, 1, "settings.section must retain its own page heading");
  assert.equal(walkNodes(makeSharedPanel(false).render(), node => node.type === "h3").length, 0, "bundle config must not gain the settings-only heading");
  const ordinaryIframePattern = /createElement\)?\s*\(\s*["']iframe["']/;
  assert.match('(0, import_react.createElement)("iframe", {})', ordinaryIframePattern, "the regression must recognize the upstream transpiled iframe syntax");
  assert.doesNotMatch(text, ordinaryIframePattern, "no official loopback UI in the merged client may use a host-blocked ordinary iframe");
  console.log("  OK settings.section and plugins.bundle.config render the official UI through separate DSH leases");

  const reactNode = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const eventHandlers = new Map();
  const calls = { acquired: [], released: [], loaded: [], opened: [], removed: 0, phases: [] };
  const container = { child: null, replaceChildren(node) { this.child = node; } };
  const guest = {
    attrs: {}, style: {}, url: "",
    setAttribute(name, value) { this.attrs[name] = value; },
    addEventListener(name, callback) { eventHandlers.set(name, callback); },
    loadURL(url) { calls.loaded.push(url); this.url = url; return Promise.resolve(); },
    getURL() { return this.url; },
    remove() { calls.removed += 1; },
  };
  let cleanup;
  const bridge = {
    acquire: async (workspace) => { calls.acquired.push(workspace); return { lease: "lease-test", partition: "persist:test" }; },
    release: async (lease) => { calls.released.push(lease); },
    onOpenRequested: (_lease, listener) => { calls.openListener = listener; return () => { calls.unsubscribed = true; }; },
  };
  const lifecycleContext = runInNewContext(webviewSource + "\nContextWebview;", {
    dshDesktop: { protocolVersion: 1, browser: bridge },
    URL,
    document: { createElement: (tag) => { assert.equal(tag, "webview"); return guest; } },
    import_react: {
      createElement: reactNode,
      useRef: () => ({ current: container }),
      useState: (initial) => [initial, (value) => calls.phases.push(value)],
      useEffect: (effect) => { cleanup = effect(); },
    },
    openExternal: (url) => calls.opened.push(url),
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  const webviewTree = lifecycleContext({ url: "http://127.0.0.1:18806/__bili/?embed=1#/session/session-test", workspaceKey: "bili-context-patch:session:session-test", fallback: null, loadingText: "loading", unavailableText: "unavailable" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(webviewTree.type, "div");
  assert.equal(webviewTree.props.style.flex, "1 1 0%");
  assert.equal(webviewTree.props.style.width, "100%");
  assert.equal(webviewTree.props.style.minWidth, 0);
  assert.equal(webviewTree.props.style.height, "100%");
  assert.equal(webviewTree.props.style.minHeight, 0);
  assert.deepEqual(calls.acquired, ["bili-context-patch:session:session-test"]);
  assert.equal(container.child, guest);
  assert.equal(guest.attrs["data-sidebar-browser-frame"], "webview");
  assert.equal(guest.attrs.name, "lease-test");
  assert.equal(guest.attrs.partition, "persist:test");
  assert.equal(guest.attrs.src, "about:blank#lease-test");
  assert.equal(guest.style.display, "flex", "Electron needs a flex host to stretch the inner frame beyond its intrinsic 150px height");
  assert.equal(guest.style.flex, "1 1 auto");
  assert.equal(guest.style.width, "100%");
  assert.equal(guest.style.height, "100%");
  assert.equal(guest.style.minWidth, 0);
  assert.equal(guest.style.minHeight, 0);
  calls.openListener("https://example.com/help");
  assert.deepEqual(calls.opened, ["https://example.com/help"]);
  eventHandlers.get("dom-ready")();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls.loaded, ["http://127.0.0.1:18806/__bili/?embed=1#/session/session-test"]);
  eventHandlers.get("did-finish-load")();
  assert.ok(calls.phases.includes("ready"), "the guest should reveal only after the detailed route finishes loading");
  cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(calls.removed, 1);
  assert.deepEqual(calls.released, ["lease-test"]);
  assert.equal(calls.unsubscribed, true);

  const noApiPhases = [];
  const noApiContext = runInNewContext(webviewSource + "\nContextWebview;", {
    dshDesktop: { protocolVersion: 1 },
    import_react: { createElement: reactNode, useRef: () => ({ current: container }),
      useState: (initial) => [initial, (value) => noApiPhases.push(value)], useEffect: (effect) => effect() },
    setTimeout: () => 1, clearTimeout: () => {},
  });
  noApiContext({ url: "http://127.0.0.1/__bili/#/session/session-test", workspaceKey: "bili-context-patch:session:session-test", fallback: "summary", loadingText: "loading", unavailableText: "unavailable" });
  assert.deepEqual(noApiPhases, ["unavailable"], "hosts without an approved browser bridge must retain the summary fallback");

  const failEvents = new Map();
  const failPhases = [];
  const failCalls = { released: [] };
  const failContainer = { replaceChildren() {} };
  const failGuest = {
    style: {}, setAttribute() {}, addEventListener(name, callback) { failEvents.set(name, callback); },
    loadURL() { return Promise.reject(new Error("blocked")); }, remove() {},
  };
  const failContext = runInNewContext(webviewSource + "\nContextWebview;", {
    dshDesktop: { protocolVersion: 1, browser: {
      acquire: async () => ({ lease: "lease-fail", partition: "persist:fail" }),
      release: async (lease) => failCalls.released.push(lease),
    } },
    URL,
    document: { createElement: () => failGuest },
    import_react: { createElement: reactNode, useRef: () => ({ current: failContainer }),
      useState: (initial) => [initial, (value) => failPhases.push(value)], useEffect: (effect) => { failCalls.cleanup = effect(); } },
    setTimeout: () => 2, clearTimeout: () => {},
  });
  failContext({ url: "http://127.0.0.1/__bili/#/session/session-test", workspaceKey: "bili-context-patch:session:session-test", fallback: "summary", loadingText: "loading", unavailableText: "unavailable" });
  await new Promise((resolve) => setTimeout(resolve, 0));
  failEvents.get("dom-ready")();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(failPhases, ["unavailable"], "a rejected detailed-page navigation must reveal the summary fallback");
  assert.deepEqual(failCalls.released, ["lease-fail"], "a failed detailed-page navigation must release its host lease");
  failCalls.cleanup();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(failCalls.released, ["lease-fail"], "failure followed by unmount must not release a lease twice");

  // Late asynchronous events cannot revive a failed or unmounted guest.
  const makeLeaseRace = () => {
    const events = new Map();
    const calls = { released: [], phases: [], loaded: [], created: 0, removed: 0 };
    let resolveLease;
    let timeout;
    let cleanup;
    const lease = new Promise(resolve => { resolveLease = resolve; });
    const url = "http://127.0.0.1/__bili/#/config";
    const guest = {
      style: {}, setAttribute() {}, addEventListener(name, callback) { events.set(name, callback); },
      loadURL(target) { calls.loaded.push(target); return Promise.resolve(); },
      getURL: () => url, remove() { calls.removed++; },
    };
    const component = runInNewContext(webviewSource + "\nContextWebview;", {
      dshDesktop: { protocolVersion: 1, browser: {
        acquire: () => lease, release: async value => calls.released.push(value),
        onOpenRequested: () => () => { calls.unsubscribed = true; },
      } }, URL,
      document: { createElement() { calls.created++; return guest; } },
      import_react: { createElement: reactNode, useRef: () => ({ current: { replaceChildren() {} } }),
        useState: initial => [initial, value => calls.phases.push(value)], useEffect: effect => { cleanup = effect(); } },
      setTimeout: callback => { timeout = callback; return 1; }, clearTimeout() {},
    });
    component({ url, workspaceKey: "bili-context-patch:settings", fallback: null, loadingText: "loading", unavailableText: "unavailable" });
    return { calls, events, resolve: () => resolveLease({ lease: "lease-race", partition: "persist:race" }),
      timeout: () => timeout(), cleanup: () => cleanup() };
  };
  const settleLease = () => new Promise(resolve => setTimeout(resolve, 0));
  for (const action of ["timeout", "cleanup"]) {
    const race = makeLeaseRace();
    race[action]();
    race.resolve();
    await settleLease();
    assert.equal(race.calls.created, 0, "a lease arriving after " + action + " must never mount");
    assert.deepEqual(race.calls.released, ["lease-race"], "release a late lease immediately");
    race.cleanup();
    assert.deepEqual(race.calls.released, ["lease-race"], "late cleanup must not double-release");
  }
  for (const action of ["timeout", "cleanup", "navigation-failure"]) {
    const race = makeLeaseRace();
    race.resolve();
    await settleLease();
    if (action === "navigation-failure") {
      race.events.get("did-finish-load")();
      assert.deepEqual(race.calls.phases, ["ready"]);
      race.events.get("did-fail-load")({ isMainFrame: false, errorCode: -2 });
      race.events.get("did-fail-load")({ isMainFrame: true, errorCode: -3 });
      assert.deepEqual(race.calls.released, [], "ignore subframe and aborted navigation failures");
      race.events.get("did-fail-load")({ isMainFrame: true, errorCode: -2 });
    } else race[action]();
    race.events.get("dom-ready")();
    race.events.get("did-finish-load")();
    await settleLease();
    assert.deepEqual(race.calls.loaded, [], "late dom-ready cannot navigate a removed guest");
    assert.equal(race.calls.removed, 1);
    assert.deepEqual(race.calls.released, ["lease-race"]);
    assert.equal(race.calls.unsubscribed, true);
    assert.equal(race.calls.phases.at(-1), action === "cleanup" ? undefined : "unavailable");
    race.cleanup();
    assert.deepEqual(race.calls.released, ["lease-race"], "failure followed by unmount releases once");
  }
  console.log("  OK webview lease races: late acquisition/events, post-ready failure and single release");

  const oldWebview = webviewSource
    .replace('if (disposed || failed) return;', 'if (disposed || loaded || failed) return;')
    .replace('      if (disposed || failed) { void Promise.resolve(browser.release(next.lease)).catch(() => {}); return; }\n', '')
    .replace('      if (next === null', '      if (disposed) { void Promise.resolve(browser.release(next.lease)).catch(() => {}); return; }\n      if (next === null')
    .replace('if (!disposed && !failed && typeof target', 'if (!disposed && typeof target')
    .replace('        if (disposed || failed || guest !== element) return;\n        void Promise.resolve().then(() => { if (!disposed && !failed && guest === element) return element.loadURL(url); }).catch(fail);',
      '        if (disposed) return;\n        void Promise.resolve(element.loadURL(url)).catch(fail);');
  assert.notEqual(oldWebview, webviewSource, "the legacy lease fixture must mutate the candidate");
  assert.equal(patchBiliClientBundle(text.replace(webviewSource, oldWebview)).text, text, "migrate the exact old helper to the current byte-idempotent client");
  assert.throws(() => patchBiliClientBundle(text.replace('if (disposed || failed) return;', 'if (disposed) return;')), /partial patch detected/);

  const parseStatus = runInNewContext(functionSource(text, "parseCtxStatus") + "\nparseCtxStatus;", {});
  const view = { sentTotal: 1234, growth: 25, limit: 8192, categories: [{ key: "text", tokens: 900, pct: 73 }], anchor: { tokens: 1100, kind: "usage" }, folds: [], switches: [] };
  const parsedCurrent = parseStatus({ ok: true, panel: "ready", contextView: view });
  assert.equal(parsedCurrent.contextView.sentTotal, 1234, "current context status must preserve the native view payload");
  assert.equal(parsedCurrent.contextViewPresent, true);
  const parsedOld = parseStatus({ ok: true, panel: "legacy" });
  assert.equal(parsedOld.contextViewPresent, false, "a legacy proxy must be distinguishable from a current no-data response");
  const parsedEmpty = parseStatus({ ok: true, contextView: null });
  assert.equal(parsedEmpty.contextViewPresent, true, "an explicit no-data response must not be confused with a legacy proxy");

  const nativeContext = runInNewContext(functionSource(text, "renderContextView") + "\nrenderContextView;", {
    import_react: { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) },
  });
  const card = nativeContext(view, key => ({ sent: "sent", anchor: "anchor", events: "events", empty: "empty", limit: "limit", growth: "growth" }[key] ?? key), "zh");
  assert.equal(card.type, "div");
  assert.match(card.children[0].children[0].children[0], /1.2k tokens/);
  assert.equal(card.children[2].children[0][0].props.title, "对话文本: 900 (73%)");
  const exactThousand = nativeContext({ sentTotal: 1000, categories: [], folds: [], switches: [] }, key => key, "en");
  assert.equal(exactThousand.children[0].children[0].children[0], "1k tokens", "compact token labels must not retain a spurious decimal zero");
  const emptyCard = nativeContext({ sentTotal: 0, categories: [], folds: [], switches: [] }, key => key, "en");
  assert.match(emptyCard.children.at(-1).children[0], /No compression or switch events yet/);
  const oddKeys = nativeContext({ sentTotal: 1, categories: [{ key: "toString", tokens: 1, pct: 100 }], folds: [], switches: [{ dim: "toString", at: 1, to: "unknown" }] }, key => key, "en");
  assert.equal(oddKeys.type, "div", "unrecognized server category and event labels must render safely");
  assert.equal(oddKeys.children[3].children[1].children[0], "toString", "inherited object keys must not become React children");
  const partialNative = text.replace('contextViewPresent: Object.prototype.hasOwnProperty.call(o, "contextView"),', "");
  assert.throws(() => patchBiliClientBundle(partialNative), /partial patch detected/);
  const partialGuest = text.replace("function ContextWebview({ url, workspaceKey, fallback, loadingText, unavailableText, ariaLabel =", "function BrokenContextWebview({ url, workspaceKey, fallback, loadingText, unavailableText, ariaLabel =");
  assert.notEqual(partialGuest, text, "the partial helper fixture must actually mutate the generated client");
  assert.throws(() => patchBiliClientBundle(partialGuest), /partial patch detected/);
  const partialSettingsGuest = text.replace('workspaceKey: titled ? "bili-context-patch:settings" : "bili-context-patch:bundle-config",', 'workspaceKey: titled ? "bili-context-patch:settings" : "bili-context-patch:settings",');
  assert.throws(() => patchBiliClientBundle(partialSettingsGuest), /settings webview: partial patch detected/,
    "a shared panel with a missing independent lease key must not be accepted as already patched");
  const clippedGuest = text.replace('Object.assign(element.style, { display: "flex"', 'Object.assign(element.style, { display: "block"');
  assert.throws(() => patchBiliClientBundle(clippedGuest), /partial patch detected/, "do not classify a clipped guest as already patched");
  assert.equal(patchBiliClientBundle(text).text, text, "published client is not the fully patched, idempotent result");
  const legacyCompatibilityLocales = [
    ["ctx_compatibility_detail", "建议使用 DSH 0.2.3-alpha.4。上游 billion-context@0.1.219 有 DSH 0.2.3-alpha.2 和 0.2.3-alpha.4 的运行验证记录；其他版本未实测，不代表不兼容。验证针对上游原版，不代表本定制构建获得官方验证。插件不会因 DSH 版本阻止安装。"],
    ["ctx_compatibility_detail", "Recommended: DSH 0.2.3-alpha.4. Upstream billion-context@0.1.219 has runtime validation records for DSH 0.2.3-alpha.2 and 0.2.3-alpha.4. Other versions are untested, not necessarily incompatible. Those results cover the upstream plugin, not this customized build. Installation is not blocked by DSH version."],
    ["ctx_compatibility_notice_unverified", "当前 DSH 版本 {version} 尚未列入上游已验证列表（0.2.3-alpha.2、0.2.3-alpha.4）。这表示尚无对应的上游验证记录，不代表一定不兼容；你可以继续使用。"],
    ["ctx_compatibility_notice_unknown", "暂时无法读取当前 DSH 版本，因此无法确认是否在上游已验证列表中。此提示不影响使用。"],
    ["ctx_compatibility_notice_unverified", "DSH {version} is not listed among the upstream-verified versions (0.2.3-alpha.2 and 0.2.3-alpha.4). This means there is no corresponding upstream validation record, not that it is necessarily incompatible. You can continue using the plugin."],
    ["ctx_compatibility_notice_unknown", "The current DSH version could not be read, so it cannot be checked against the upstream-verified list. This notice does not block use."],
  ];
  const legacyLocaleIndices = new Map();
  const compatibilityMigrations = legacyCompatibilityLocales.map(([key, value]) => {
    const matches = [...text.matchAll(new RegExp(JSON.stringify(key) + ': ("(?:\\\\.|[^"\\\\])*")', "g"))];
    assert.equal(matches.length, 2, "compatibility locales must contain exactly two translations");
    const index = legacyLocaleIndices.get(key) ?? 0;
    legacyLocaleIndices.set(key, index + 1);
    return [matches[index][0], JSON.stringify(key) + ": " + JSON.stringify(value)];
  });
  compatibilityMigrations.push(
    ['const VERIFIED_DSH_RUNTIME_VERSIONS = Object.freeze(["0.2.3-alpha.2", "0.2.3-alpha.4", "0.3.0-rc.1"]);', 'const UPSTREAM_VERIFIED_DSH_RUNTIME_VERSIONS = Object.freeze(["0.2.3-alpha.2", "0.2.3-alpha.4"]);'],
    ['"bili-context-patch-verified-union-2026-12-15"', '"billion-context-0.1.219-2026-12-12"'],
    ["function isVerifiedDshRuntimeVersion(version)", "function isUpstreamVerifiedDshRuntimeVersion(version)"],
    ["VERIFIED_DSH_RUNTIME_VERSIONS.includes(version)", "UPSTREAM_VERIFIED_DSH_RUNTIME_VERSIONS.includes(version)"],
    ["!isVerifiedDshRuntimeVersion(compatibilityVersion)", "!isUpstreamVerifiedDshRuntimeVersion(compatibilityVersion)"],
  );
  let legacyCompatibilityClient = text;
  for (const [current, legacy] of compatibilityMigrations) {
    assert.equal(legacyCompatibilityClient.split(current).length - 1, 1, "the legacy policy fixture must reverse each exact current anchor");
    legacyCompatibilityClient = legacyCompatibilityClient.replace(current, legacy);
    const partialPolicy = text.replace(current, legacy);
    assert.throws(() => patchBiliClientBundle(partialPolicy), /DSH compatibility notice/, "partial policy migration must fail closed");
    assert.throws(() => patchBiliClientBundle(text.replace(current, current.slice(0, -1) + " " + current.at(-1))), /DSH compatibility notice/,
      "changed policy anchors must not count as already patched");
  }
  assert.equal(patchBiliClientBundle(legacyCompatibilityClient).text, text, "the previous upstream-only policy must migrate byte-for-byte");
  assert.throws(() => patchBiliClientBundle(text + "\n" + compatibilityDeclarations), /DSH compatibility notice/,
    "duplicate policy declarations must fail closed");
  // Derive the negative cases from the candidate, including a lone poll route
  // that the former two-marker 'already removed' test silently accepted.
  for (const marker of BANNER_MARKERS) {
    assert.throws(() => patchBiliClientBundle(text + "\nvoid " + JSON.stringify(marker) + ";\n"), /upstream banner/,
      "partial removal with " + marker + " must fail");
  }
  assert.throws(() => patchBiliClientBundle(text + '\nvoid ({"probe_error": "extra"});\n'), /exactly two locale/);
  const probes = [...text.matchAll(/"probe_error": ("(?:\\.|[^"\\])*")/g)];
  assert.equal(probes.length, 2, "published client must have exactly the two probe translations");
  const translations = probes.map(match => JSON.parse(match[1]));
  assert.deepEqual(translations, [
    "连接 bili 失败——最近一次连接错误（可复制用于反馈）：",
    "Failed to connect to bili — last connection error (copyable for reporting):",
  ]);
  assert.throws(() => patchBiliClientBundle(text.replace(probes[0][0], '"probe_error": 7')), /value must be a string/);
  const reversed = text.replace("var zh = {", "var __probeLocale = {").replace("var en = {", "var zh = {").replace("var __probeLocale = {", "var en = {");
  assert.throws(() => patchBiliClientBundle(reversed), /ordered locale/);
  assert.throws(() => patchBiliClientBundle(text + "\nvoid ("), /does not parse/);

  const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const render = runInNewContext(functionSource(text, "renderProbeError") + "\nrenderProbeError;", {
    import_react: { createElement }, ACTION_BTN_STYLE: {},
  });
  const detail = "TypeError: Failed to fetch https://api.example.com";
  let copied = 0;
  const t = key => ({ probe_error: translations[0], copy: "复制", copied: "已复制" })[key];
  const box = render(t, detail, false, () => copied++);
  assert.equal(box.children[0].children[0], translations[0]);
  assert.equal(box.children[1].type, "code");
  assert.equal(box.children[1].children[0], detail);
  const button = box.children[2];
  assert.equal(button.type, "button"); assert.equal(button.props.title, detail);
  assert.equal(button.children[0], "复制"); button.props.onClick(); assert.equal(copied, 1);
  assert.equal(render(t, detail, true, () => {}).children[2].children[0], "已复制");
  console.log("  OK the client removes the banner, fills the DSH conversation viewport with the full leased session route, falls back safely, and rejects partial patches");
};

export const assertAgentUpstreamUx = (agentPath) => {
  const entryText = readFileSync(agentPath, "utf8");
  const distDir = dirname(dirname(agentPath));
  if (existsSync(join(distDir, "chunks"))) {
    const chunkFiles = readdirSync(join(distDir, "chunks"), { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith(".js"))
      .map(entry => join(distDir, "chunks", entry.name));
    const compatibilityFiles = chunkFiles.filter(file => readFileSync(file, "utf8").includes("__biliGetDshRuntimeVersion"));
    assert.equal(compatibilityFiles.length, 1, "the shared proxy must have exactly one runtime-version endpoint");
    const compatibilitySource = readFileSync(compatibilityFiles[0], "utf8");
    expectPresent(compatibilitySource, [...DSH_COMPATIBILITY_RUNTIME_MARKERS,
      '"node_modules", "@deepseek-ai", "dsh", "package.json"',
      '"access-control-allow-origin"', '"/__bili/plugin/status"'], "DSH compatibility endpoint");
    assert.equal(patchDshCompatibilityRuntime(compatibilitySource).text, compatibilitySource,
      "the DSH version endpoint patch must be byte-stable and idempotent");
    assert.throws(() => patchDshCompatibilityRuntime(compatibilitySource.replace(DSH_COMPATIBILITY_RUNTIME_MARKERS[1], "// incomplete runtime helper")),
      /partial or duplicate patch markers/);

    assertDshRuntimeVersion(distDir);
    console.log("  OK the context panel can read the exact DSH kernel version and uses the plugin's verified exact-version union without blocking use");
  }
  const text = existsSync(join(distDir, "chunks"))
    ? readBiliBuild(join(distDir, "index.js"), "utf8") + "\n" + entryText
    : entryText;
  const config = assertImageConfigKeys(text, "native agent");
  const previous = text.replace(config.initializer,
    "KNOWN_TOP_LEVEL_KEYS=new Set(" + JSON.stringify(config.keys.filter(key => !IMAGE_CONFIG_KEYS.includes(key))) + ")");
  assert.equal(patchBiliAgentBundle(previous).text, text, "native config migration must preserve every other byte");
  assert.throws(() => patchBiliAgentBundle(text + "\n" + config.initializer + ";"), /native image budget config keys/);
  assert.throws(() => patchBiliAgentBundle(text.replace("readBiliConfig", "readBiliImageConfig")), /removed image patches/);
  assert.throws(() => patchBiliAgentBundle(text.replace(config.initializer,
    config.initializer.replace('"cacheKeepalive"', '"futureCacheKeepalive"'))), /native image budget config keys/);
  expectPresent(text, NATIVE_WS_HEADERS_MARKERS, "native agent bundle");
  assert.equal(patchBiliAgentBundle(text).text, text, "published native agent is not the idempotent patched result");
  const source = functionSource(text, "mergeWsInitHeaders");
  const merge = runInNewContext("(" + source + ")", { Headers });
  const stamps = Object.freeze({ "x-bili-plugin": "dsh", "x-bili-plugin-conversation": "child",
    "x-bili-plugin-model": "mock-model", "x-bili-plugin-context-window": "1000000" });
  const hostRecord = { "X-Bili-Plugin-Conversation": "stale-host", "X-BILI-PLUGIN": "stale-plugin",
    "X-Bili-Plugin-Model": "stale-model", "Session-Id": "host-session", authorization: "Bearer local-test" };
  const tupleHeaders = [...Object.entries(hostRecord), ["x-bili-plugin-conversation", "stale-duplicate"],
    ["X-Trace", "first"], ["x-trace", "second"]];
  const frozenTuples = Object.freeze(tupleHeaders.map(pair => Object.freeze([...pair])));
  const protocols = Object.freeze(["proto-one", "proto-two"]);
  const fixtures = [
    ["object", Object.freeze({ ...hostRecord })],
    ["tuples", frozenTuples],
    ["Headers", new Headers(tupleHeaders)],
  ];
  for (const [shape, headers] of fixtures) {
    const before = [...new Headers(headers)], init = Object.freeze({ headers, protocols, keepAlive: true });
    const next = merge(init, stamps), merged = new Headers(next.headers);
    assert.notEqual(next, init);
    assert.notEqual(next.headers, headers, "identity stamping must rebuild the host's header container");
    assert.equal(next.protocols, protocols); assert.equal(next.keepAlive, true);
    assert.deepEqual([...new Headers(headers)], before, "identity stamping changed host headers");
    for (const [name, value] of Object.entries(stamps)) {
      assert.equal(merged.get(name), value, shape + " retained a conflicting host identity");
      assert.equal([...merged.keys()].filter(key => key.toLowerCase() === name).length, 1);
    }
    assert.equal(merged.get("session-id"), "host-session");
    assert.equal(merged.get("authorization"), "Bearer local-test");
    if (shape !== "object") assert.equal(merged.get("x-trace"), "first, second");
    assert.equal(next.headers instanceof Headers, shape === "Headers");
    assert.equal(Array.isArray(next.headers), shape === "tuples");
  }
  for (const arg of [undefined, null, "proto-one", protocols, {}, { headers: undefined }, { headers: null }]) {
    const merged = merge(arg, stamps);
    assert.deepEqual(Object.fromEntries(new Headers(merged.headers)), { ...stamps });
    if (typeof arg === "string" || Array.isArray(arg)) assert.equal(merged.protocols, arg);
  }
  const unsupported = [true, 7, () => {}, { headers: true }, { headers: 7 }, { headers: "unsupported" }];
  for (const arg of unsupported) assert.equal(merge(arg, stamps), arg, "unknown constructor forms must keep the original passthrough");
  for (const arg of [...unsupported, ...fixtures.map(([, headers]) => ({ headers })), protocols, "proto", undefined, null]) {
    assert.equal(merge(arg, undefined), arg); assert.equal(merge(arg, {}), arg);
  }
  assert.throws(() => patchBiliAgentBundle(text.replace(NATIVE_WS_HEADERS_MARKERS[1], "// broken marker")), /markers/);
  assert.throws(() => patchBiliAgentBundle(text + "\n" + NATIVE_WS_HEADERS_MARKERS[0]), /markers/);
  assert.throws(() => patchBiliAgentBundle(text + "\nfunction mergeWsInitHeaders (arg, extra) { return arg; }"), /expected one/);
  assert.throws(() => patchBiliAgentBundle(text.replace(source, source.replace("headers.set(key, value)", "headers.append(key, value)"))), /changed or reordered/);
  console.log("  OK the shipped native helper replaces mixed-case/tuple stamps, preserves host init and rejects partial patches");
};

// B20 (shell) and the native half of B16 only exist in the merged client and the
// patched agent. Skipping them when the caller omits a path is how a standalone
// run used to print "passed" while covering the proxy alone, so the paths are
// required: the CLI defaults them to this checkout, and callers pass the build.
export const assertUpstreamUx = async (distPath, clientPath, agentPath) => {
  assert(distPath !== undefined, "the proxy bundle path is required");
  assert(clientPath !== undefined, "the merged client path is required: pass lib/client.js");
  assert(agentPath !== undefined, "the native agent path is required: pass dist/agent/dsh-native.js");
  assertDistUpstreamUx(distPath);
  await assertClientUpstreamUx(clientPath, distPath);
  assertAgentUpstreamUx(agentPath);
};

if (process.argv[1] !== void 0 && process.argv[1].endsWith("check-upstream-ux.mjs")) {
  const dist = process.argv[2] ?? join(here, "vendor", "billion-context", "dist", "index.js");
  // "-" says the caller has not built that artifact yet and validates it
  // elsewhere (install.mjs checks the staged native agent; check-wrapper checks
  // the merged client once the package exists). Without it, all three run.
  const client = process.argv[3] === "-" ? undefined : process.argv[3] ?? join(here, "lib", "client.js");
  const agent = process.argv[4] === "-" ? undefined : process.argv[4] ?? join(here, "vendor", "billion-context", "dist", "agent", "dsh-native.js");
  assertDistUpstreamUx(dist);
  if (client === undefined) console.log("  note: client half not requested; check-wrapper validates the built lib/client.js");
  else await assertClientUpstreamUx(client, dist);
  if (agent === undefined) console.log("  note: native agent half not requested; install.mjs validates the staged agent");
  else assertAgentUpstreamUx(agent);
  console.log("upstream ux checks passed");
}
