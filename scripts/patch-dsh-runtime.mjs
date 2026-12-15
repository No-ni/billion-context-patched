// W9: read the kernel manifest in the host, not in the external proxy's tree.
export const DSH_COMPATIBILITY_RUNTIME_MARKERS = [
  "// <bili-dsh-compat-runtime begin>",
  "// <bili-dsh-compat-runtime end>",
  'req.url.split("?")[0]==="/__bili/plugin/compatibility"',
];
export const LEGACY_DSH_COMPATIBILITY_RUNTIME_BLOCK = `// <bili-dsh-compat-runtime begin>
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
const validVersion = `function __biliValidDshVersion(value) {
  if (typeof value !== "string" || value.length > 128 || !/^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?(?![\\s\\S])/.test(value)) return null;
  const prerelease = value.split("+", 1)[0].split("-").slice(1).join("-");
  return prerelease.split(".").some(part => /^0[0-9]+$/.test(part)) ? null : value;
}`;
const finder = `function __biliFindDshRuntimeVersion(startDir) {
  let dir = startDir;
  for (let hop = 0; hop < 8; hop += 1) {
    try {
      const doc = JSON.parse(__biliDshVersionFs.readFileSync(__biliDshVersionPath.join(dir, "node_modules", "@deepseek-ai", "dsh", "package.json"), "utf8"));
      const version = doc.name === "@deepseek-ai/dsh" ? __biliValidDshVersion(doc.version) : null;
      if (version !== null) return version;
    } catch {}
    const up = __biliDshVersionPath.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}`;
export const DSH_COMPATIBILITY_RUNTIME_BLOCK = `// <bili-dsh-compat-runtime begin>
const __biliDshVersionFs = require("node:fs");
const __biliDshVersionPath = require("node:path");
const __biliDshVersionUrl = require("node:url");
${validVersion}
${finder}
const __biliDshHostVersions = new Map();
function __biliRememberDshRuntimeVersion(pid, value) {
  const version = __biliValidDshVersion(value);
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || version === null) return;
  if (__biliDshHostVersions.has(pid) && __biliDshHostVersions.get(pid) !== version) {
    __biliDshHostVersions.set(pid, null);
  } else {
    __biliDshHostVersions.set(pid, version);
  }
}
__biliRememberDshRuntimeVersion(Number(process.env.BILI_PARENT_PID), process.env.BILI_DSH_RUNTIME_VERSION);
function __biliGetDshRuntimeVersion() {
  for (const pid of __biliDshHostVersions.keys()) {
    try { process.kill(pid, 0); }
    catch (error) { if (error?.code === "ESRCH") __biliDshHostVersions.delete(pid); }
  }
  if (__biliDshHostVersions.size > 0) {
    const versions = new Set(__biliDshHostVersions.values());
    return versions.size === 1 ? versions.values().next().value : null;
  }
  try {
    return __biliFindDshRuntimeVersion(__biliDshVersionPath.dirname(__biliDshVersionUrl.fileURLToPath(import.meta.url)));
  } catch { return null; }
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
const route = 'if(req.method==="GET"&&typeof req.url==="string"&&req.url.split("?")[0]==="/__bili/plugin/compatibility"){__biliSendDshCompatibility(res,req.headers.origin);return}';
const watcher = 'proxyWatchers.add(pid);if(parsed.hb===true)';
const patchedWatcher = 'proxyWatchers.add(pid);__biliRememberDshRuntimeVersion(pid,parsed.dshRuntimeVersion);if(parsed.hb===true)';
const requireAnchor = "const require = __biliCreateRequire(import.meta.url);";
const count = (source, anchor) => source.split(anchor).length - 1;
const replaceOnce = (source, from, to, label) => {
  if (count(source, from) !== 1) throw new Error(label + ": upstream anchor changed or duplicated");
  return source.replace(from, to);
};
export function patchDshCompatibilityRuntime(source) {
  const counts = DSH_COMPATIBILITY_RUNTIME_MARKERS.map(marker => count(source, marker));
  if (counts.some(n => n > 0) && !counts.every(n => n === 1)) {
    throw new Error("DSH compatibility endpoint: partial or duplicate patch markers");
  }
  if (counts.every(n => n === 1)) {
    const from = source.indexOf(DSH_COMPATIBILITY_RUNTIME_MARKERS[0]);
    const to = source.indexOf(DSH_COMPATIBILITY_RUNTIME_MARKERS[1]) + DSH_COMPATIBILITY_RUNTIME_MARKERS[1].length;
    const block = source.slice(from, to);
    if (count(source, route) !== 1) throw new Error("DSH compatibility endpoint: changed runtime detector or route");
    if (block === DSH_COMPATIBILITY_RUNTIME_BLOCK && count(source, patchedWatcher) === 1) return { text: source, changed: false };
    if (block !== LEGACY_DSH_COMPATIBILITY_RUNTIME_BLOCK || count(source, patchedWatcher) !== 0) {
      throw new Error("DSH compatibility endpoint: changed runtime detector or route");
    }
    const text = replaceOnce(source, block, DSH_COMPATIBILITY_RUNTIME_BLOCK, "DSH compatibility migration");
    return { text: replaceOnce(text, watcher, patchedWatcher, "DSH version watcher"), changed: true };
  }
  if (source.includes("__biliRememberDshRuntimeVersion")) throw new Error("DSH compatibility endpoint: partial patch");
  const status = 'if(req.method==="GET"&&req.url?.startsWith("/__bili/plugin/status")){';
  let text = replaceOnce(source, requireAnchor, requireAnchor + "\n" + DSH_COMPATIBILITY_RUNTIME_BLOCK, "DSH compatibility endpoint");
  text = replaceOnce(text, status, route + status, "DSH compatibility endpoint");
  text = replaceOnce(text, watcher, patchedWatcher, "DSH version watcher");
  return { text, changed: true };
}

export const DSH_VERSION_LAUNCHER_BLOCK = `// <bili-dsh-version-launcher begin>
const __biliDshVersionFs = require("node:fs");
const __biliDshVersionPath = require("node:path");
${validVersion}
${finder}
function __biliReadHostDshVersion() {
  const entry = process.argv[1];
  if (typeof entry !== "string" || !__biliDshVersionPath.isAbsolute(entry)) return null;
  try {
    const hostRequire = require("node:module").createRequire(entry);
    const doc = JSON.parse(__biliDshVersionFs.readFileSync(hostRequire.resolve("@deepseek-ai/dsh/package.json"), "utf8"));
    const version = doc.name === "@deepseek-ai/dsh" ? __biliValidDshVersion(doc.version) : null;
    if (version !== null) return version;
  } catch {}
  return __biliFindDshRuntimeVersion(__biliDshVersionPath.dirname(entry));
}
function __biliDshVersionEnv(env) {
  const next = { ...env };
  const version = __biliReadHostDshVersion();
  if (version === null) delete next.BILI_DSH_RUNTIME_VERSION;
  else next.BILI_DSH_RUNTIME_VERSION = version;
  return next;
}
// <bili-dsh-version-launcher end>`;
// Freeze the shipped 1eabd0f send paths for exact migration and the negative regression.
export const LEGACY_DSH_VERSION_LAUNCHER_EDITS = [
  ['body:JSON.stringify({pid}),signal:AbortSignal.timeout(2e3)', 'body:JSON.stringify({pid,dshRuntimeVersion:__biliReadHostDshVersion()}),signal:AbortSignal.timeout(2e3)'],
  ['post(JSON.stringify({pid,hb:true}))', 'post(JSON.stringify({pid,hb:true,dshRuntimeVersion:__biliReadHostDshVersion()}))'],
  ['const { origin, pid, intervalMs, timeoutMs } = workerData;', 'const { origin, pid, intervalMs, timeoutMs, dshRuntimeVersion } = workerData;'],
  ['body: JSON.stringify({ pid, hb: true }),', 'body: JSON.stringify({ pid, hb: true, dshRuntimeVersion }),'],
  ['{origin,pid,intervalMs,timeoutMs:OWNER_HEARTBEAT_POST_TIMEOUT_MS}', '{origin,pid,intervalMs,timeoutMs:OWNER_HEARTBEAT_POST_TIMEOUT_MS,dshRuntimeVersion:__biliReadHostDshVersion()}'],
  ['env:{...stripInheritedLauncherChannels', 'env:__biliDshVersionEnv({...stripInheritedLauncherChannels'],
  ['...codeFingerprint!==void 0?{[SPAWN_FINGERPRINT_ENV]:codeFingerprint}:{}}})', '...codeFingerprint!==void 0?{[SPAWN_FINGERPRINT_ENV]:codeFingerprint}:{}})})'],
];
// The worker never reads the host's ASAR. Its existing beat asks the host for
// a fresh report without waiting for the host event loop or adding any timer.
export const DSH_VERSION_HEARTBEAT_EDITS = [
  ['const { origin, pid, intervalMs, timeoutMs, dshRuntimeVersion } = workerData;',
    'const { origin, pid, intervalMs, timeoutMs } = workerData;\nlet dshRuntimeVersion = workerData.dshRuntimeVersion;\n' + validVersion.replaceAll("\\", "\\\\")],
  ['parentPort.on("message", (m) => { if (m === "stop") stopped = true; });',
    'parentPort.on("message", (m) => { if (m === "stop") stopped = true; else if (!stopped) { const version = __biliValidDshVersion(m?.dshRuntimeVersion); if (version !== null) dshRuntimeVersion = version; } });'],
  ['        try {\n            const res = await fetch(origin + "/__bili/watcher", {',
    '        try {\n            parentPort.postMessage("dsh-version");\n            const res = await fetch(origin + "/__bili/watcher", {'],
  ['beatWorker.on("message",message=>{if(message==="ack")noteWatcherHeartbeatAck(origin);beatWorker.unref()});',
    'beatWorker.on("message",message=>{if(!stopped&&message==="dsh-version"){try{beatWorker.postMessage({dshRuntimeVersion:__biliReadHostDshVersion()})}catch{}}if(message==="ack")noteWatcherHeartbeatAck(origin);beatWorker.unref()});'],
];
const hasEdits = (source, edits) => edits.every(([, patched]) => count(source, patched) === 1);
export function patchDshVersionLauncher(source) {
  const begin = "// <bili-dsh-version-launcher begin>", end = "// <bili-dsh-version-launcher end>";
  if (count(source, begin) || count(source, end)) {
    if (count(source, begin) !== 1 || count(source, end) !== 1 ||
        source.slice(source.indexOf(begin), source.indexOf(end) + end.length) !== DSH_VERSION_LAUNCHER_BLOCK) {
      throw new Error("DSH version launcher: partial or changed patch");
    }
    const currentEdits = LEGACY_DSH_VERSION_LAUNCHER_EDITS.map(([from, to]) =>
      [from, DSH_VERSION_HEARTBEAT_EDITS.find(([old]) => old === to)?.[1] ?? to]);
    if (hasEdits(source, currentEdits) && hasEdits(source, DSH_VERSION_HEARTBEAT_EDITS) &&
        DSH_VERSION_HEARTBEAT_EDITS.every(([old]) => count(source, old) === 0)) {
      return { text: source, changed: false };
    }
    if (!hasEdits(source, LEGACY_DSH_VERSION_LAUNCHER_EDITS) ||
        !DSH_VERSION_HEARTBEAT_EDITS.every(([old, patched]) => count(source, old) === 1 && count(source, patched) === 0)) {
      throw new Error("DSH version launcher: partial or changed heartbeat patch");
    }
    let text = source;
    for (const [from, to] of DSH_VERSION_HEARTBEAT_EDITS) text = replaceOnce(text, from, to, "DSH version heartbeat migration");
    return { text, changed: true };
  }
  if (source.includes("__biliReadHostDshVersion") || source.includes('postMessage("dsh-version")')) {
    throw new Error("DSH version launcher: partial patch");
  }
  let text = replaceOnce(source, requireAnchor, requireAnchor + "\n" + DSH_VERSION_LAUNCHER_BLOCK, "DSH version launcher");
  for (const [from, to] of [...LEGACY_DSH_VERSION_LAUNCHER_EDITS, ...DSH_VERSION_HEARTBEAT_EDITS]) {
    text = replaceOnce(text, from, to, "DSH version launcher");
  }
  return { text, changed: true };
}
