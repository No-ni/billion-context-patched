#!/usr/bin/env node
// Patch the selected complete native bundle before installer replacement.
// Its WebSocket identity stamps must override host case variants and tuples.
// Its config registry must recognize the DSH-native image budget keys consumed
// by the proxy.
//
//   node scripts/patch-bili-agent.mjs [dist/agent/dsh-native.js]
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { uniqueBlockSpan } from "./patch-bili-client.mjs";
import { patchForkWire } from "./patch-fork-wire.mjs";
import { patchBiliCompactionGate } from "./patch-bili-compaction-gate.mjs";

export const NATIVE_WS_HEADERS_MARKERS = [
  "// <bili-native-ws-headers begin>",
  "// <bili-native-ws-headers end>",
];
const replacement = readFileSync(new URL("../patches/native-ws-headers.block.js", import.meta.url), "utf8")
  .replaceAll("\r\n", "\n").trimEnd();

// Exact compiled helper from fixed upstream 0d94a8a2. Parse its boundary before
// comparing the baseline, so nested braces never turn a partial match into a
// successful patch. A changed upstream implementation needs a fresh audit.
const original = 'function mergeWsInitHeaders(arg,extra){if(extra===void 0||Object.keys(extra).length===0)return arg;if(arg===void 0||arg===null)return{headers:{...extra}};if(typeof arg==="string"||Array.isArray(arg))return{protocols:arg,headers:{...extra}};if(typeof arg==="object"){const init={...arg};const h=init.headers;if(h===void 0||h===null){init.headers={...extra}}else if(h instanceof Headers){const merged=new Headers(h);for(const[k2,v2]of Object.entries(extra))merged.set(k2,v2);init.headers=merged}else if(Array.isArray(h)){init.headers=[...h,...Object.entries(extra)]}else if(typeof h==="object"){init.headers={...h,...extra}}else{return arg}return init}return arg}';
const originalConfigKeys = ',"autoModeForge","imageRescale","guardrails","cacheKeepalive","egressTransforms"]);';
// Builds from the previous release already list the budget keys but predate the
// host-offload switch; migrate that exact form instead of rejecting the build.
const legacyPatchedConfigKeys = ',"autoModeForge","imageRescale","maxRequestImages","imageOffloadCountQuantum","requestImageMaxBytes","requestImagePixelBudget","maxRequestImageBytes","guardrails","cacheKeepalive","egressTransforms"]);';
const patchedConfigKeys = ',"autoModeForge","imageRescale","maxRequestImages","imageOffloadCountQuantum","imageRestoreHostOffload","requestImageMaxBytes","requestImagePixelBudget","maxRequestImageBytes","guardrails","cacheKeepalive","egressTransforms"]);';
// Use the native plugin's config path and parser, but fail closed on a broken
// draft rather than writing defaults from loadConfigFile's empty fallback. The
// proxy's budget installer reads the same file, so the export is not image
// behavior; it only reports whether the user authored a budget by hand.
// The minifier renumbers local fs aliases between builds (readFileSync2 became
// readFileSync3 in the 8cdad29 build), so the appended reader must borrow the
// alias loadConfigFile actually uses instead of pinning one name. Only the shape
// of that call is contractual: function loadConfigFile() reading configFile()
// through readFileSyncN(pathN,"utf8") and parsing it with parseBiliConfig(raw).
const configReaderAlias = (source) => {
  const matches = [...source.matchAll(/(?<![\w$])function\s+loadConfigFile\s*\(\s*\)\s*\{/g)];
  if (matches.length !== 1) throw new Error("native config reader: expected one loadConfigFile declaration, found " + matches.length + " — re-derive the patch");
  const body = source.slice(matches[0].index, matches[0].index + 400);
  const call = body.match(/readFileSync[\d]*\(path[\d]*,"utf8"\)/);
  if (!call) throw new Error("native config reader: loadConfigFile no longer reads its file through readFileSync(path,\"utf8\") — re-derive the patch");
  return call[0].slice(0, call[0].indexOf("("));
};
export const DSH_COMPATIBILITY_RUNTIME_MARKERS = [
  "// <bili-dsh-compat-runtime begin>",
  "// <bili-dsh-compat-runtime end>",
  'req.url.split("?")[0]==="/__bili/plugin/compatibility"',
];
const DSH_COMPATIBILITY_RUNTIME_BLOCK = `// <bili-dsh-compat-runtime begin>
const __biliDshVersionFs = require("node:fs");
const __biliDshVersionPath = require("node:path");
const __biliDshVersionUrl = require("node:url");
function __biliFindDshRuntimeVersion(startDir) {
  let dir = startDir;
  for (let hop = 0; hop < 8; hop += 1) {
    try {
      const doc = JSON.parse(__biliDshVersionFs.readFileSync(__biliDshVersionPath.join(dir, "node_modules", "@deepseek-ai", "dsh", "package.json"), "utf8"));
      if (typeof doc.version === "string" && doc.version.length > 0 && doc.version.length <= 128) return doc.version;
    } catch {}
    const up = __biliDshVersionPath.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}
let __biliDshVersionResolved = false;
let __biliDshVersionValue = null;
function __biliGetDshRuntimeVersion() {
  if (__biliDshVersionResolved) return __biliDshVersionValue;
  __biliDshVersionResolved = true;
  try {
    __biliDshVersionValue = __biliFindDshRuntimeVersion(__biliDshVersionPath.dirname(__biliDshVersionUrl.fileURLToPath(import.meta.url)));
  } catch {}
  return __biliDshVersionValue;
}
function __biliSendDshCompatibility(res, origin) {
  const headers = { "content-type": "application/json" };
  if (typeof origin === "string" && origin.length > 0) {
    headers["access-control-allow-origin"] = origin;
    headers.vary = "Origin";
  }
  res.writeHead(200, headers);
  res.end(JSON.stringify({ dshRuntimeVersion: __biliGetDshRuntimeVersion() }));
}
// <bili-dsh-compat-runtime end>`;
const DSH_COMPATIBILITY_ROUTE = 'if(req.method==="GET"&&typeof req.url==="string"&&req.url.split("?")[0]==="/__bili/plugin/compatibility"){__biliSendDshCompatibility(res,req.headers.origin);return}';

export const patchDshCompatibilityRuntime = source => {
  const markerCounts = DSH_COMPATIBILITY_RUNTIME_MARKERS.map(marker => source.split(marker).length - 1);
  const helperPresent = markerCounts[0] === 1 && markerCounts[1] === 1;
  const routePresent = markerCounts[2] === 1;
  const anyMarkerPresent = markerCounts.some(count => count > 0);
  if (anyMarkerPresent && (!markerCounts.every(count => count === 1) || helperPresent !== routePresent)) {
    throw new Error("DSH compatibility endpoint: partial or duplicate patch markers");
  }
  if (helperPresent) {
    const from = source.indexOf(DSH_COMPATIBILITY_RUNTIME_MARKERS[0]);
    const to = source.indexOf(DSH_COMPATIBILITY_RUNTIME_MARKERS[1]) + DSH_COMPATIBILITY_RUNTIME_MARKERS[1].length;
    if (source.slice(from, to) !== DSH_COMPATIBILITY_RUNTIME_BLOCK || !source.includes(DSH_COMPATIBILITY_ROUTE)) {
      throw new Error("DSH compatibility endpoint: changed runtime detector or route");
    }
    return { text: source, changed: false };
  }
  const requireAnchor = "const require = __biliCreateRequire(import.meta.url);";
  const statusRouteAnchor = 'if(req.method==="GET"&&req.url?.startsWith("/__bili/plugin/status")){';
  if (source.split(requireAnchor).length - 1 !== 1 || source.split(statusRouteAnchor).length - 1 !== 1) {
    throw new Error("DSH compatibility endpoint: upstream shared router layout changed");
  }
  let text = source.replace(requireAnchor, requireAnchor + "\n" + DSH_COMPATIBILITY_RUNTIME_BLOCK);
  text = text.replace(statusRouteAnchor, DSH_COMPATIBILITY_ROUTE + statusRouteAnchor);
  return { text, changed: true };
};

const configReaderFor = alias => `export { configFile as biliConfigPath };
export function readBiliConfig(path) {
  try { return parseBiliConfig(${alias}(path,"utf8").replace(/^\\uFEFF/,"")); }
  catch (error) { if (error?.code === "ENOENT") return {}; throw error; }
}`;

const helperSpan = (source) => {
  const matches = [...source.matchAll(/(?<![\w$])function\s+mergeWsInitHeaders\s*\(/g)];
  if (matches.length !== 1) throw new Error("native WS headers: expected one mergeWsInitHeaders declaration, found " + matches.length + " — re-derive the patch");
  return uniqueBlockSpan(source, "native WS headers", matches[0][0], { expression: true });
};

/** Return a checked candidate string without changing the selected package. */
export function patchBiliAgentBundle(source, options = {}) {
  if (typeof source !== "string") throw new TypeError("native agent: source must be a string");
  if (source.includes("readBiliImageConfig")) {
    throw new Error("native image config reader: this build still carries the removed image patches — rebuild from a clean upstream");
  }
  const configAnchors = [originalConfigKeys, legacyPatchedConfigKeys, patchedConfigKeys];
  const configCounts = configAnchors.map(anchor => source.split(anchor).length - 1);
  const splitOfficial = configCounts.reduce((sum, count) => sum + count, 0) === 0;
  if (splitOfficial) {
    if (source.includes("KNOWN_TOP_LEVEL_KEYS=")) throw new Error("native image budget config keys: unknown registry");
    if (!source.includes('from"../chunks/') || !source.includes('var name="bili-native"')) {
      throw new Error("native shared chunks: unrecognized entry");
    }
    return { text: source, steps: ["native shared chunks: deferred to installer"] };
  }
  if (configCounts.reduce((sum, count) => sum + count, 0) !== 1) {
    throw new Error("native image budget config keys: expected one original, legacy, or patched anchor — re-derive the patch");
  }
  const configIndex = configCounts.indexOf(1);
  const configStep = "native image budget config keys: " +
    (configIndex === 2 ? "already patched" : configIndex === 1 ? "migrated from the previous patch" : "patched");
  source = source.replace(configAnchors[configIndex], patchedConfigKeys);
  if (!source.includes("function readBiliConfig(path) {")) {
    if (source.includes("readBiliConfig") || !/function configFile\(\)\{|function loadConfigFile\(\)/.test(source) ||
        !source.includes("parseBiliConfig(raw)")) {
      throw new Error("native config reader: upstream changed");
    }
    source += "\n" + configReaderFor(configReaderAlias(source)) + "\n";
  }
  const forkWire = patchForkWire(source);
  source = forkWire.text;
  const forkStep = "fork wire comparability: " + (forkWire.changed ? "patched" : "already patched");
  const span = helperSpan(source);
  const block = source.includes("\r\n") ? replacement.replaceAll("\n", "\r\n") : replacement;
  const [begin, end] = NATIVE_WS_HEADERS_MARKERS;
  const counts = NATIVE_WS_HEADERS_MARKERS.map(marker => source.split(marker).length - 1);
  if (counts.some(count => count !== 0)) {
    if (counts.some(count => count !== 1)) throw new Error("native WS headers: incomplete or duplicate patch markers");
    const from = source.indexOf(begin), to = source.indexOf(end) + end.length;
    if (from >= span.start || to <= span.end || source.slice(from, to) !== block) {
      throw new Error("native WS headers: changed or reordered patched block — re-derive the patch");
    }
    return { text: source, steps: [configStep, forkStep, "native WS headers: already patched"] };
  }
  if (span.block !== original) throw new Error("native WS headers: upstream helper changed — re-derive the patch");
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const text = source.slice(0, span.start) + block + newline + source.slice(span.end);
  helperSpan(text);
  return { text, steps: [configStep, forkStep, "native WS headers: authoritative stamps replace host case variants"] };
}


/** Patch the shared dist layout introduced by billion-context 0.1.219. */
export function patchBiliSplitDist(distDir) {
  const read = file => readFileSync(file, "utf8");
  const files = readdirSync(resolve(distDir, "chunks"), { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(".js"))
    .map(entry => resolve(distDir, "chunks", entry.name));
  const gateFiles = files.filter(file => read(file).includes("function presetRegistryOf("));
  if (gateFiles.length !== 1) throw new Error("compaction gate: expected one shared registry owner");
  const gateSource = read(gateFiles[0]);
  const gate = patchBiliCompactionGate(gateSource);
  if (gate.text !== gateSource) writeFileSync(gateFiles[0], gate.text);
  const wsFile = files.find(file => read(file).includes("function mergeWsInitHeaders("));
  if (!wsFile) throw new Error("native WS headers: official shared chunk not found");
  let ws = read(wsFile);
  const span = helperSpan(ws);
  const block = ws.includes("\r\n") ? replacement.replaceAll("\n", "\r\n") : replacement;
  const [begin, end] = NATIVE_WS_HEADERS_MARKERS;
  const counts = NATIVE_WS_HEADERS_MARKERS.map(marker => ws.split(marker).length - 1);
  if (counts.every(count => count === 0)) {
    ws = ws.slice(0, span.start) + block + (ws.includes("\r\n") ? "\r\n" : "\n") + ws.slice(span.end);
    writeFileSync(wsFile, ws);
  } else if (counts.every(count => count === 1)) {
    const from = ws.indexOf(begin), to = ws.indexOf(end) + end.length;
    if (ws.slice(from, to) !== block) throw new Error("native WS headers: shared patch differs");
  } else throw new Error("native WS headers: incomplete shared patch markers");

  const compatibilityFiles = files.filter(file => read(file).includes("async function handlePluginStatus("));
  if (compatibilityFiles.length !== 1) throw new Error("DSH compatibility endpoint: expected one shared status router owner");
  const compatibilitySource = read(compatibilityFiles[0]);
  const compatibility = patchDshCompatibilityRuntime(compatibilitySource);
  if (compatibility.changed) writeFileSync(compatibilityFiles[0], compatibility.text);

  const forkFile = files.find(file => read(file).includes("function preparePluginWireMetadata("));
  if (!forkFile) throw new Error("fork wire: official shared chunk not found");
  const fork = patchForkWire(read(forkFile));
  if (fork.changed) writeFileSync(forkFile, fork.text);

  const nativeFile = resolve(distDir, "agent", "dsh-native.js");
  let native = read(nativeFile);
  if (!native.includes("export { configFile as biliConfigPath };")) {
    const configFile = files.find(file => read(file).includes("function configFile()"));
    const configChunk = files.find(file => read(file).includes("function parseBiliConfig("));
    if (!configFile || !configChunk) throw new Error("native config bridge: official config chunks not found");
    let configText = read(configFile);
    if (!configText.match(/export\{[^}]*configFile/)) throw new Error("native config bridge: configFile export list changed");
    configText = configText.replace(/export\{([^}]*)\}/, (full, body) => body.includes("configFile") ? full : `export{${body},configFile}`);
    writeFileSync(configFile, configText);
    let parseText = read(configChunk);
    if (!parseText.match(/export\{[^}]*parseBiliConfig/)) throw new Error("native config bridge: parseBiliConfig export list changed");
    parseText = parseText.replace(/export\{([^}]*)\}/, (full, body) => body.includes("parseBiliConfig") ? full : `export{${body},parseBiliConfig}`);
    writeFileSync(configChunk, parseText);
    const dshConfigImport = native.match(/import\{([^}]*)\}from"\.\.\/chunks\/bili-GMQIBOHH\.js";/);
    const versionImport = native.match(/import\{([^}]*)\}from"\.\.\/chunks\/bili-3AY2EVT3\.js";/);
    if (!dshConfigImport || !versionImport) throw new Error("native config bridge: import layout changed");
    native = native.replace(dshConfigImport[0], dshConfigImport[0].replace("}", ",parseBiliConfig}"));
    native = native.replace(versionImport[0], versionImport[0].replace("}", ",configFile}"));
    native += '\nexport { configFile as biliConfigPath };\nexport function readBiliConfig(path) { try { return parseBiliConfig(readFileSync2(path,"utf8").replace(/^\\uFEFF/,"")); } catch (error) { if (error?.code === "ENOENT") return {}; throw error; } }\n';
    writeFileSync(nativeFile, native);
  }
  return { steps: ["native shared chunks patched", "DSH compatibility version endpoint ready", "native config bridge ready"] };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = resolve(process.argv[2] ?? fileURLToPath(new URL("../vendor/billion-context/dist/agent/dsh-native.js", import.meta.url)));
  const source = readFileSync(target, "utf8"), candidate = patchBiliAgentBundle(source);
  for (const step of candidate.steps) console.log(step);
  if (candidate.text !== source) {
    writeFileSync(target, candidate.text);
    console.log("wrote " + target);
  }
}
