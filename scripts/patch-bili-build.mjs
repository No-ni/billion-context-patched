#!/usr/bin/env node
// The changes we make to a billion-context build. Every one of them is
// re-applied by install.mjs after a build lands, so an upstream refresh cannot
// quietly drop them; each step checks its own anchors and stops with a message
// when upstream moved the code it edits.
//
//   1. outbound request-body compression — gzip/brotli before the body leaves
//      the machine, the x-accel-compress directive, the per-request receipt
//      ring and GET /__bili/encode-stats. The block itself lives in
//      patches/outbound-encoding.block.js because it is a single long line.
//
//   2. plugin-lane snapshot render — the dsh shim resends the whole history
//      every turn; snapshot render is skipped on plugin lanes by design, so the
//      outbound prefix was re-derived (and re-folded) each round and the cache
//      seam landed mid-body. The guard now asks a marker file.
//
//   3. fork child renders the parent transcript on its first request — the
//      child has no unified rows until its first save, which is exactly the
//      turn that could have reused the parent's cached prefix.
//   4. fork-pin — patch 3 makes the child render the same transcript, but the
//      rendered view still differs (block anchors, tail split), so the cache
//      seam moves and the first turn misses anyway. The parent's last rendered
//      view is kept here and handed to the child for that one turn, verbatim.
//
//   5. body dump — diagnostics only, writes the outbound body when a marker
//      file exists; off unless someone is comparing two turns.
//
//   6. fork cache-key lineage — the forked session stamps the key its parent
//      actually used, so upstream files both under the same cache entry.
//
//   7. fork timestamps — the child's stamp table starts empty, so inherited
//      messages would be re-stamped at the fork's clock and the tag bytes
//      drift; the parent's stamps are copied for the prefix instead.
//
//   8. sticky view — when the unified transcript cannot anchor a block, the
//      old path hands back the client's messages, which on a plugin lane is the
//      whole raw history and gets refused as over-window; the session's own last
//      rendered view is reused instead.
//
// Usage: node scripts/patch-bili-build.mjs [dist/index.js]
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { uniqueBlockSpan } from "./patch-bili-client.mjs";
import { patchForkWire } from "./patch-fork-wire.mjs";
import { patchConflictAdaptation } from "./patch-conflict-adaptation.mjs";
import { patchStorageTimestamps } from "./patch-storage-timestamps.mjs";

const here = dirname(dirname(fileURLToPath(import.meta.url)));
const splitMode = process.argv[2] === "--split-dir";
const target = splitMode
  ? process.argv[3]
  : process.argv[2] ?? join(here, "vendor", "billion-context", "dist", "index.js");
if (typeof target !== "string" || target.length === 0) throw new Error("usage: patch-bili-build.mjs [--split-dir dist-dir] [dist/index.js]");
const splitFiles = splitMode
  ? [join(target, "index.js"), ...readdirSync(join(target, "chunks"))
      .filter(name => name.endsWith(".js"))
      .sort()
      .map(name => join(target, "chunks", name))]
  : [];
const splitBoundary = "\n/* __bili_patch_split_boundary_9c4e7d4b */\n";
// Esbuild emits POSIX-like relative import specifiers on every platform, while
// splitFiles uses the host path separator. Normalize before deriving a chunk
// basename so Windows does not inject duplicate cross-chunk imports.
const splitChunkModule = file => "./" + file.replaceAll("\\", "/").split("/").at(-1);
let text = splitMode
  ? splitFiles.map(file => readFileSync(file, "latin1")).join(splitBoundary)
  : readFileSync(target, "latin1");
let changed = false;
// The old bundle called the active block list `activeBlocks2`; 0.1.219 uses
// `activeBlocks`. Keep this patch parameterized by the official build so a
// compatibility fix never introduces a reference to a name the upstream
// function does not define.
const activeBlocksVar = text.includes("const activeBlocks=session.state.blocks.filter(b=>b.active)")
  ? "activeBlocks"
  : "activeBlocks2";
const staleUnanchoredGuard = "activeBlocks2[activeBlocks2.length-1]";
const currentUnanchoredGuard = `${activeBlocksVar}[${activeBlocksVar}.length-1]`;
if (activeBlocksVar === "activeBlocks" && text.includes(staleUnanchoredGuard)) {
  text = text.replaceAll(staleUnanchoredGuard, currentUnanchoredGuard);
  changed = true;
  console.log("unanchored-newest: repaired active-block variable for official build");
}

const replaceOnce = (label, find, replacement) => {
  const hits = text.split(find).length - 1;
  if (hits === 0) { console.log(label + ': skipped (official build changed this path)'); return; }
  if (hits !== 1) {
    console.error(label + ': "' + find + '" matched ' + hits + " times, expected 1 — upstream changed, re-derive the patch");
    process.exit(1);
  }
  text = text.replace(find, replacement);
  changed = true;
};

// Parse the complete shipped function/factory before editing its internals.
// A changed or partially patched block must fail at its own seam.
const editFunction = (label, name, transform) => {
  let opener = "function " + name + "(";
  if (text.split(opener).length - 1 === 0) { console.log(label + ': skipped (official build changed this function)'); return; }
  if (text.split(opener).length - 1 !== 1) throw new Error(label + ": function is not unique");
  const at = text.indexOf(opener);
  if (text.slice(Math.max(0, at - 6), at) === "async ") opener = "async " + opener;
  const { block } = uniqueBlockSpan(text, label, opener, { expression: true });
  const next = transform(block);
  if (next !== block) replaceOnce(label, block, next);
};
const editInside = (label, body, find, replacement) => {
  if (body.includes(replacement)) return body;
  if (body.split(find).length - 1 === 0) return body;
  if (body.split(find).length - 1 !== 1) throw new Error(label + ": internal anchor moved");
  return body.replace(find, replacement);
};

// R1. Avoid the incremental ID path that can fall back to full history after a fold.
const incrementalIdUpstream = "pluginMsgIdIncremental:{percent:100}";
const incrementalIdDisabled = "pluginMsgIdIncremental:{percent:0}";
const incrementalIdUpstreamSpaced = "pluginMsgIdIncremental: { percent: 100 }";
const incrementalIdDisabledSpaced = "pluginMsgIdIncremental: { percent: 0 }";
if (text.includes(incrementalIdDisabled) || text.includes(incrementalIdDisabledSpaced)) {
  console.log("incremental message ID default: already patched");
} else if (text.includes(incrementalIdUpstreamSpaced)) {
  replaceOnce("incremental message ID default", incrementalIdUpstreamSpaced, incrementalIdDisabledSpaced);
} else if (text.split(incrementalIdDisabled).length === 2 && !text.includes(incrementalIdUpstream)) {
  console.log("incremental message ID default: already patched");
} else {
  if (text.includes(incrementalIdDisabled)) throw new Error("incremental message ID default: ambiguous anchors");
  replaceOnce("incremental message ID default", incrementalIdUpstream, incrementalIdDisabled);
}

// Node 24 can stringify nesting that overflows the recursive digest verifier.
// Reject it at the message boundary so storage forensics retain the row id.
const STORE_DEPTH_HELPER = 'function __biliJsonNestingTooDeep(json){if(typeof json!=="string")return false;let depth=0,inString=false,escaped=false;for(let i=0;i<json.length;i++){const c=json.charCodeAt(i);if(inString){if(escaped)escaped=false;else if(c===92)escaped=true;else if(c===34)inString=false;continue}if(c===34){inString=true;continue}if(c===123||c===91){if(++depth>512)return true}else if(c===125||c===93)depth--}return false}\n';
if (!text.includes("function __biliJsonNestingTooDeep(")) {
  replaceOnce("storage JSON depth helper", "function stringifyForStore(", STORE_DEPTH_HELPER + "function stringifyForStore(");
}
editFunction("storage JSON depth guard", "stringifyForStore", body => {
  if (body.includes('if(__biliJsonNestingTooDeep(json))')) return body;
  const anchor = body.match(/try\{return JSON\.stringify\((m\d*)\)\}catch\((err\d*)\)\{/);
  if (!anchor) throw new Error("storage JSON depth guard: stringifier changed");
  return body.replace(anchor[0], `try{const json=JSON.stringify(${anchor[1]});if(__biliJsonNestingTooDeep(json))throw new RangeError("JSON nesting depth exceeds the storage limit");return json}catch(${anchor[2]}){`);
});

const storageTimestamps = patchStorageTimestamps(text);
text = storageTimestamps.text;
changed ||= storageTimestamps.changed;
console.log("storage timestamp verification: " + (storageTimestamps.changed ? "patched" : "already patched"));

// ── 1. outbound request-body compression ────────────────────────────────────
const BLOCK = readFileSync(join(here, "patches", "outbound-encoding.block.js"), "latin1").replace(/\s+$/, "");
const FETCH_ANCHOR = "async function fetchWithTimeout(";
const ENTER = "checkOutboundBody(opts.body);";
const LOGS_ROUTE = "return sendWebLogs(res,req);";
const LEGACY_ENCODING_POLICY = `function __biliEncPolicy(source,projected,opts){
  var sm=__biliEncMeta(source),pm=__biliEncMeta(projected),prior=(sm&&sm.policy)||(pm&&pm.policy);
  var dir=__biliEncHeaderRead(source,"x-accel-compress"),rid=__biliEncHeaderRead(source,"x-accel-rid");
  if(dir===null&&projected!==source)dir=__biliEncHeaderRead(projected,"x-accel-compress");
  if(rid===null&&projected!==source)rid=__biliEncHeaderRead(projected,"x-accel-rid");
  dir=dir===null?(prior?prior.dir:opts&&typeof opts.__biliCompress==="string"?opts.__biliCompress:""):dir.trim().toLowerCase();
  rid=rid===null?(prior?prior.rid:opts&&typeof opts.__biliRid==="string"?opts.__biliRid:null):(rid||null);
  var policy=prior&&prior.dir===dir&&prior.rid===rid?prior:{dir:dir,rid:rid,resolved:false,encoding:""};
  if(source&&typeof source==="object")__biliEncHeaderMeta.set(source,{policy:policy,own:sm&&sm.own,decision:sm&&sm.decision});
  return policy;
}`;

if (text.includes("var __biliEncZlib=")) {
  for (const match of BLOCK.matchAll(/function (__bili\w+)\(/g)) {
    const name = match[1], opener = "function " + name + "(";
    const expected = uniqueBlockSpan(BLOCK, "encoding source " + name, opener, { expression: true }).block;
    const actual = uniqueBlockSpan(text, "encoding artifact " + name, opener, { expression: true }).block;
    // B5's diagnostic call is the only later edit inside an encoder function.
    const normalized = name === "__biliEncodeOutbound" ? actual.replace("__biliDumpBody(opts,url);", "") : actual;
    if (normalized !== expected) {
      if (name !== "__biliEncPolicy" || actual !== LEGACY_ENCODING_POLICY) {
        throw new Error("outbound encoding: helper body differs; rebuild from the selected clean upstream (" + name + ")");
      }
      const span = uniqueBlockSpan(text, "legacy encoding policy", opener, { expression: true });
      text = text.slice(0, span.start) + expected + text.slice(span.end);
      changed = true;
      console.log("outbound encoding: migrated missing-directive default to off");
    }
  }
  console.log("outbound encoding: already patched");
} else {
  if (!text.includes("const require = __biliCreateRequire(import.meta.url);")) {
    console.error("outbound encoding: this build has no module-level require — the block would not resolve node:zlib");
    process.exit(1);
  }
  replaceOnce("outbound encoding", FETCH_ANCHOR, BLOCK + "\n" + FETCH_ANCHOR);
  replaceOnce("outbound encoding", ENTER, ENTER + "__biliEncodeOutbound(opts,url);");
  replaceOnce(
    "outbound encoding",
    LOGS_ROUTE,
    LOGS_ROUTE + 'if(req.method==="GET"&&req.url?.startsWith("/__bili/encode-stats"))return __biliSendEncStats(res,req);',
  );
  console.log("outbound encoding: patched");
}

// ── 2. the plugin-lane guard ────────────────────────────────────────────────
const ORIGINAL = "if(deps.pluginMode)return clientMsgs;";
const PATCHED = "if(deps.pluginMode&&!__biliPluginLaneSnapshot())return clientMsgs;";
const VIEW_ANCHOR = "function maybeSnapshotView(session,clientMsgs,deps){";
const HELPER_LANE =
  'function __biliPluginLaneSnapshot(){const v=process.env.BILI_PLUGIN_SNAPSHOT;if(v==="1")return true;if(v==="0")return false;try{const fs9=require("node:fs"),path9=require("node:path"),os9=require("node:os"),base9=process.env.XDG_CONFIG_HOME||path9.join(os9.homedir(),".config");return fs9.existsSync(path9.join(base9,"billion-context","plugin-lane-snapshot.on"))}catch{return false}}';

if (text.includes(PATCHED) && text.includes("function __biliPluginLaneSnapshot()")) {
  console.log("plugin-lane snapshot: already patched");
} else {
  if (text.split(ORIGINAL).length !== 2) {
    console.error("plugin-lane snapshot: expected exactly one guard, found " + (text.split(ORIGINAL).length - 1) + " — upstream changed, re-derive the patch");
    process.exit(1);
  }
  if (text.split(VIEW_ANCHOR).length !== 2) {
    console.error("plugin-lane snapshot: maybeSnapshotView anchor not unique — upstream changed");
    process.exit(1);
  }
  text = text.replace(ORIGINAL, PATCHED).replace(VIEW_ANCHOR, HELPER_LANE + VIEW_ANCHOR);
  changed = true;
  console.log("plugin-lane snapshot: patched");
}

// ── 3. a fork child renders the parent transcript on its first request ──────
const CHILD_ANCHOR = "function loadTranscriptBase(session){";
const FUNCTION_END = "function assembleView(rows,blockSeeds,coveredSeqUnion,d,tailMsgs){";
const HELPER_FORK =
  "function __biliForkTranscriptSource(session,store){try{const parent=session&&session.metadata&&session.metadata.parentConversationId;if(typeof parent===\"string\"&&parent.length>0){const own=store.unifiedMessageIdRows(session.id);if(!own||own.length===0)return parent}}catch{}return session.id}";

if (text.includes("function __biliForkTranscriptSource(session,store)")) {
  console.log("fork transcript source: already patched");
} else {
  const from = text.indexOf(CHILD_ANCHOR);
  const to = text.indexOf(FUNCTION_END);
  if (from === -1 || to === -1 || to < from) {
    console.error("fork transcript source: loadTranscriptBase span not found — upstream changed");
    process.exit(1);
  }
  const body = text.slice(from, to);
  const swaps = [
    ['const store2=getStore();if(!store2)return{reason:"store-unavailable"};',
     'const store2=getStore();if(!store2)return{reason:"store-unavailable"};const __transcriptId=__biliForkTranscriptSource(session,store2);'],
    ["unifiedMessageIdRows(session.id)", "unifiedMessageIdRows(__transcriptId)"],
    ["unifiedTailSeqs(session.id)", "unifiedTailSeqs(__transcriptId)"],
    ["unifiedUncoveredRows(session.id,intervals)", "unifiedUncoveredRows(__transcriptId,intervals)"],
    ["unifiedTailViewRows(session.id)", "unifiedTailViewRows(__transcriptId)"],
  ];
  let next = body;
  for (const [find, repl] of swaps) {
    const n = next.split(find).length - 1;
    if (n !== 1) {
      console.error('fork transcript source: "' + find + '" matched ' + n + " times inside loadTranscriptBase, expected 1");
      process.exit(1);
    }
    next = next.replace(find, repl);
  }
  text = text.slice(0, from) + HELPER_FORK + next + text.slice(to);
  changed = true;
  console.log("fork transcript source: patched");
}

// ── 4. a fork child's first request reuses the parent's rendered prefix ─────
// Patch 3 gives the child the same raw transcript, but the rendered view is
// still re-derived (anchors, covered rows, tail) and the outbound bytes land
// differently, so the cache seam moves and the first turn pays full price. The
// parent's last live view is pinned here and reused verbatim for the child's
// first request, then dropped.
const PIN_HELPERS = [
  "const __biliPinnedViews=new Map();",
  'const __biliPinLog=(deps,line)=>{try{if(deps&&typeof deps.log==="function")return void deps.log("info",line)}catch{}try{console.warn(line)}catch{}};',
  'const __biliPinViewRecord=(session,clientMsgs,view)=>{try{if(!session||typeof session.id!=="string"||!Array.isArray(clientMsgs)||!Array.isArray(view)||view.length===0)return;const pin={view:JSON.parse(JSON.stringify(view)),count:clientMsgs.length,tail:JSON.stringify(clientMsgs[clientMsgs.length-1]??null).slice(0,200),at:Date.now()};__biliPinnedViews.delete(session.id);__biliPinnedViews.set(session.id,pin);while(__biliPinnedViews.size>8)__biliPinnedViews.delete(__biliPinnedViews.keys().next().value)}catch{}};',
  'const __biliForkPinView=(session,clientMsgs,deps)=>{try{const md=session&&session.metadata;if(!md||md.__biliForkPinned)return null;const parent=md.parentConversationId;if(typeof parent!=="string"||parent.length===0)return null;const pin=__biliPinnedViews.get(parent);if(!pin){__biliPinLog(deps,"[snapshot-render] fork-pin skipped: no-pin-for-parent");return null}if(!Array.isArray(clientMsgs)||clientMsgs.length<pin.count){__biliPinLog(deps,"[snapshot-render] fork-pin skipped: shorter-than-pin");return null}if(JSON.stringify(clientMsgs[pin.count-1]??null).slice(0,200)!==pin.tail){__biliPinLog(deps,"[snapshot-render] fork-pin skipped: prefix-mismatch");return null}if(clientMsgs.length-pin.count>8){__biliPinLog(deps,"[snapshot-render] fork-pin skipped: too-many-new-messages");return null}const extra=clientMsgs.slice(pin.count);if(extra.length>0&&extra[0]&&extra[0].role==="tool"){__biliPinLog(deps,"[snapshot-render] fork-pin skipped: appended-starts-with-tool");return null}const msgs=pin.view.concat(extra);if(msgs.length===0){__biliPinLog(deps,"[snapshot-render] fork-pin skipped: empty");return null}__biliPinViewRecord(session,clientMsgs,msgs);md.__biliForkPinned=true;__biliPinLog(deps,"[snapshot-render] fork-pin active parent="+parent.slice(0,8)+" pinned="+pin.view.length+" appended="+extra.length);return msgs}catch(e){__biliPinLog(deps,"[snapshot-render] fork-pin skipped: "+((e&&e.message)||"error"));return null}};',
].join("\n");

const PIN_MARK = "const __biliPinnedViews=new Map();";
const LIVE_ANCHOR = "if(!live&&!shadow)return clientMsgs;";
const RETURN_ANCHOR = "noteRender(session,deps);return r.view}";
const PIN_GO = "if(!live&&!shadow)return clientMsgs;if(live){const __biliPinHit=__biliForkPinView(session,clientMsgs,deps);if(__biliPinHit)return __biliPinHit}";
const PIN_SAVE = "noteRender(session,deps);__biliPinViewRecord(session,clientMsgs,r.view);return r.view}";

if (text.includes(PIN_MARK)) {
  console.log("fork-pin: already patched");
} else {
  if (!text.includes(PATCHED) || !text.includes("function __biliForkTranscriptSource(session,store)")) {
    console.error("fork-pin: needs steps 2 and 3 applied first — run them, then re-run this script");
    process.exit(1);
  }
  replaceOnce("fork-pin", VIEW_ANCHOR, PIN_HELPERS + VIEW_ANCHOR);
  replaceOnce("fork-pin", LIVE_ANCHOR, PIN_GO);
  replaceOnce("fork-pin", RETURN_ANCHOR, PIN_SAVE);
  console.log("fork-pin: patched");
}

// 5. body dump (diagnostics only, gated by ~/.local/state/billion-context/body-dump.on)
const DUMP_MARK = "function __biliDumpBody(opts,url){";
const DUMP_ANCHOR = "function __biliEncodeOutbound(opts,url){";
const DUMP_HELPER = "function __biliDumpBody(opts,url){try{var fs=require(\"node:fs\"),path=require(\"node:path\"),os=require(\"node:os\");var base=process.env.XDG_STATE_HOME||path.join(os.homedir(),\".local\",\"state\");var root=path.join(base,\"billion-context\");if(!fs.existsSync(path.join(root,\"body-dump.on\")))return;var b=opts&&opts.body;if(b===undefined||b===null)return;var txt=typeof b===\"string\"?b:(Buffer.isBuffer(b)?b.toString(\"utf8\"):(b instanceof Uint8Array?Buffer.from(b).toString(\"utf8\"):\"\"));if(!txt)return;var dir=path.join(root,\"body-dump\");fs.mkdirSync(dir,{recursive:true});var name=new Date().toISOString().replace(/[:.]/g,\"-\")+\"-\"+txt.length+\".json\";fs.writeFileSync(path.join(dir,name),txt)}catch(e){}};";

if (text.includes(DUMP_MARK)) {
  console.log("body-dump: already patched");
} else {
  replaceOnce("body-dump", DUMP_ANCHOR, DUMP_HELPER + DUMP_ANCHOR + "__biliDumpBody(opts,url);");
  console.log("body-dump: patched");
}

// 6. fork cache-key lineage: a forked session stamps its parent's effective key
const PKC_MARK = "const __biliPckChain=new Map();";
const PKC_ANCHOR = "if(pckDecision===\"stamp\"){rebuilt.prompt_cache_key=session.id}";
const PKC_REPL = "if(pckDecision===\"stamp\"){rebuilt.prompt_cache_key=__biliForkPck(session)}";
const PKC_OLD = "function __biliForkPck(session){try{var md=session&&session.metadata;if(md&&typeof md.parentConversationId===\"string\"&&md.parentConversationId.length&&__biliPluginLaneSnapshot())return md.parentConversationId}catch(e){}return session.id};";
const PKC_HELPER = "const __biliPckChain=new Map();function __biliForkPck(session){try{var own=session&&session.id;var md=session&&session.metadata;var key=own;if(md&&typeof md.parentConversationId===\"string\"&&md.parentConversationId.length&&__biliPluginLaneSnapshot()){var up=__biliPckChain.get(md.parentConversationId);key=up||md.parentConversationId}if(own){__biliPckChain.delete(own);__biliPckChain.set(own,key)}while(__biliPckChain.size>512)__biliPckChain.delete(__biliPckChain.keys().next().value);return key}catch(e){return session&&session.id}};";

if (text.includes(PKC_MARK)) {
  console.log("fork-pck: already patched");
} else if (text.includes(PKC_OLD)) {
  text = text.split(PKC_OLD).join(PKC_HELPER);
  changed = true;
  console.log("fork-pck: helper upgraded to key chain");
} else if (!text.includes(PKC_ANCHOR)) {
  throw new Error("fork-pck: stamp anchor not found; re-derive the patch");
} else {
  replaceOnce("fork-pck", "function __biliEncodeOutbound(opts,url){", PKC_HELPER + "function __biliEncodeOutbound(opts,url){");
  text = text.split(PKC_ANCHOR).join(PKC_REPL);
  changed = true;
  console.log("fork-pck: patched");
}

// 7. Explicit forks inherit only proven prefix times. Reserved parent refs
// outside that prefix remain available without suppressing a child's own clock.
const TS_HELPERS = readFileSync(join(here, "patches", "fork-timestamps.block.js"), "utf8").trimEnd();
const TS_OBSERVATION_PREVIOUS = `  if (enabled && pending.length) {
    const firstSight = new Set(pending);
    const stamps = io.state.tsStamps ?? {};
    for (const m of io.messages) {
      if (firstSight.has(m.id) && Object.hasOwn(stamps, m.id) &&`;
const TS_OBSERVATION_CURRENT = `  if (enabled) {
    const stamps = io.state.tsStamps ?? {};
    for (const m of io.messages) {
      if (Object.hasOwn(stamps, m.id) &&`;
if (!TS_HELPERS.includes(TS_OBSERVATION_CURRENT)) throw new Error("timestamp visibility: current helper shape changed");
const TS_PREVIOUS_HELPERS = TS_HELPERS.replace(TS_OBSERVATION_CURRENT, TS_OBSERVATION_PREVIOUS);
const forkBody = uniqueBlockSpan(text, "fork timestamp owner", "async function handlePluginFork(", { expression: true }).block;
const forkClock = [...forkBody.matchAll(/(\w+)\.state\.nextRunId=(\w+)\.state\.nextRunId;/g)];
if (forkClock.length !== 1) throw new Error("fork-ts: expected one child/parent clock assignment");
const [, forkChild, forkParent] = forkClock[0];
const TS_ANCHOR = forkClock[0][0];
const TS_OLD_REPL = TS_ANCHOR + `if(${forkParent}.state.tsStamps){const __biliCopyTsStamps={};for(const __tsm of prefix){const __tss=${forkParent}.state.tsStamps[__tsm.rawId];if(typeof __tss==="number")__biliCopyTsStamps[__tsm.rawId]=__tss}${forkChild}.state.tsStamps=__biliCopyTsStamps}`;
const TS_REPL = TS_ANCHOR + `__biliCopyForkTimestamps(${forkChild},${forkParent},prefix);`;
if (!text.includes("function __biliCopyForkTimestamps(")) {
  replaceOnce("fork-ts helpers", CHILD_ANCHOR, TS_HELPERS + "\n" + CHILD_ANCHOR);
} else if (!text.includes(TS_HELPERS)) {
  if (!text.includes(TS_PREVIOUS_HELPERS)) throw new Error("fork-ts: helper body differs; rebuild from the selected clean upstream");
  replaceOnce("timestamp visibility migration", TS_PREVIOUS_HELPERS, TS_HELPERS);
}
if (text.includes(TS_REPL)) {
  console.log("fork-ts: prefix copy already patched");
} else if (text.includes(TS_OLD_REPL)) {
  replaceOnce("fork-ts prefix migration", TS_OLD_REPL, TS_REPL);
} else {
  replaceOnce("fork-ts prefix", TS_ANCHOR, TS_REPL);
}
const TS_FORK_ARM = `seedTimestampsFromParent(${forkChild},${forkParent});${forkChild}.state.suppressMintingOnce=true;`;
if (text.includes(TS_FORK_ARM)) {
  replaceOnce("fork-ts whole-parent suppression", TS_FORK_ARM, "");
} else if (forkBody.includes(`seedTimestampsFromParent(${forkChild},${forkParent})`) || forkBody.includes(`${forkChild}.state.suppressMintingOnce=true`)) {
  throw new Error("fork-ts: upstream fork timestamp arm changed; re-derive the patch");
}
const TS_PIPELINE_EDITS = [
  ["fork-ts disabled observation", 'if(!enabled)return{name:"stamp-timestamps",run(io2){return io2}};', 'if(!enabled)return{name:"stamp-timestamps",run(io2){return __biliObserveForkTimestampIds(io2)}};'],
  ["fork-ts pending sightings", 'const suppressed=io2.state.suppressMintingOnce===true;const messages=', 'const suppressed=io2.state.suppressMintingOnce===true;const __biliPendingTs=new Set(io2.state.__biliForkTsPending??[]);const __biliVisibleTs=__biliForkTimestampVisibility(io2.state);const messages='],
  ["fork-ts proven child visibility", 'if(seq===null||seq<=hwm)return m2;', 'if(!__biliVisibleTs.has(m2.id)&&(seq===null||seq<=hwm))return m2;'],
  ["fork-ts child clock", '!suppressed&&knownIds[m2.id]===void 0?Date.now():void 0', '!suppressed&&(knownIds[m2.id]===void 0||__biliPendingTs.has(m2.id))?Date.now():void 0'],
  ["fork-ts unchanged observation", 'if(!changed&&!hwmFresh&&!suppressed)return io2;', 'if(!changed&&!hwmFresh&&!suppressed)return __biliObserveForkTimestampIds(io2,true);'],
  ["fork-ts enabled observation", 'if(suppressed)delete nextState.suppressMintingOnce;return{...io2,messages,state:nextState}', 'if(suppressed)delete nextState.suppressMintingOnce;return __biliObserveForkTimestampIds({...io2,messages,state:nextState},true)'],
  ["fork-ts hydration", 'tsStamps:parsed.tsStamps??fresh.tsStamps,viewLatchConfigDigest:', 'tsStamps:parsed.tsStamps??fresh.tsStamps,...Array.isArray(parsed.__biliForkTsPending)?{__biliForkTsPending:[...parsed.__biliForkTsPending]}:{},...Array.isArray(parsed.__biliForkTsVisible)?{__biliForkTsVisible:[...parsed.__biliForkTsVisible]}:{},viewLatchConfigDigest:'],
  ["fork-ts persistence whitelist", 'probe.timestampsHighWaterRefSeq=0;return Object.keys(mergeState(probe))', 'probe.timestampsHighWaterRefSeq=0;probe.__biliForkTsPending=[];probe.__biliForkTsVisible=[];return Object.keys(mergeState(probe))'],
];
for (const [label, old, next] of TS_PIPELINE_EDITS) {
  const find = splitMode ? old.replaceAll("io2", "io").replaceAll("m2", "m") : old;
  const replacement = splitMode ? next.replaceAll("io2", "io").replaceAll("m2", "m") : next;
  if (!text.includes(replacement)) {
    if (!text.includes(find)) throw new Error(label + ": timestamp anchor changed");
    replaceOnce(label, find, replacement);
  }
}
if (splitMode) {
  const parts = text.split(splitBoundary);
  const owner = parts.findIndex(part => part.includes("function __biliObserveForkTimestampIds("));
  const pipeline = parts.findIndex(part => part.includes("function createStampTimestampsNode("));
  if (owner < 0 || pipeline < 0) throw new Error("fork-ts: missing split helper owner");
  if (owner !== pipeline) {
    if (!parts[owner].includes(TS_HELPERS + "\n")) throw new Error("fork-ts: helper block changed");
    parts[owner] = parts[owner].replace(TS_HELPERS + "\n", "");
    parts[pipeline] = parts[pipeline].replace("function createStampTimestampsNode(", TS_HELPERS + "\nfunction createStampTimestampsNode(");
    const module = splitChunkModule(splitFiles[pipeline]);
    const imported = [...parts[owner].matchAll(/import\{([^{}]+)\}from"([^"]+)";/g)].find(hit => hit[2] === module);
    if (!imported || !parts[pipeline].includes("export{")) throw new Error("fork-ts: split bindings changed");
    parts[pipeline] = parts[pipeline].replace("export{", "export{__biliCopyForkTimestamps,");
    parts[owner] = parts[owner].replace(imported[0], imported[0].replace("import{", "import{__biliCopyForkTimestamps,"));
    text = parts.join(splitBoundary); changed = true;
  }
}
const cloneStateName = splitMode ? "state" : "state7";
const TS_CLONE_OLD = `tsStamps:${cloneStateName}.tsStamps?{...${cloneStateName}.tsStamps}:void 0`;
const TS_CLONE_NEW = TS_CLONE_OLD + `,...Array.isArray(${cloneStateName}.__biliForkTsPending)?{__biliForkTsPending:[...${cloneStateName}.__biliForkTsPending]}:{},...Array.isArray(${cloneStateName}.__biliForkTsVisible)?{__biliForkTsVisible:[...${cloneStateName}.__biliForkTsVisible]}:{}`;
if (text.split(TS_CLONE_NEW).length - 1 !== 2) {
  if (text.includes(TS_CLONE_NEW) || text.split(TS_CLONE_OLD).length - 1 !== 2) throw new Error("fork-ts clone: state clone contract changed");
  text = text.split(TS_CLONE_OLD).join(TS_CLONE_NEW);
  changed = true;
}
console.log("fork-ts: clock, observation, clones and persistence patched");
// 8. keep the last good view when the unified transcript cannot be anchored ---------
// maybeSnapshotView hands the client's messages back whenever the store cannot line a
// block up with its rows. That is transient — a commit lands, the ingest that writes its
// rows lags (the delta fast path falls back, the WAL grows) and a moment later the rows
// are there, which is exactly what the host's automatic retry sees. In the plugin lane
// the client's messages ARE the whole raw history, so the fallback ships megabytes and
// preflight refuses the request with a 502 instead of compressing it. Reuse the session's
// own last rendered view, behind the same guards as the fork pin, so a store hiccup costs
// one turn without new compression rather than the request itself.
const STICKY_MARK = "function __biliStickyView(";
const STICKY_ANCHOR = "function legacyFor(session,deps,clientMsgs,reason){";
const STICKY_CALL_ANCHOR = 'session.metadata["snapshotRenderDegradeReason"]=reason;';
const STICKY_CALL = STICKY_CALL_ANCHOR + "const __biliSticky=__biliStickyView(session,clientMsgs,deps,reason);if(__biliSticky)return __biliSticky;";
const STICKY_HELPER =
  'function __biliStickyView(session,clientMsgs,deps,reason){try{if(!deps||!deps.pluginMode)return null;const pin=session&&__biliPinnedViews.get(session.id);if(!pin)return null;if(!Array.isArray(clientMsgs)||clientMsgs.length<pin.count)return null;if(JSON.stringify(clientMsgs[pin.count-1]??null).slice(0,200)!==pin.tail)return null;const extra=clientMsgs.slice(pin.count);if(extra.length>8)return null;if(extra.length>0&&extra[0]&&extra[0].role==="tool")return null;const msgs=pin.view.concat(extra);if(msgs.length===0)return null;__biliPinLog(deps,"[snapshot-render] sticky view ("+reason+"): pinned="+pin.view.length+" appended="+extra.length);return msgs}catch(e){__biliPinLog(deps,"[snapshot-render] sticky view skipped: "+((e&&e.message)||"error"));return null}};';

if (text.includes(STICKY_MARK)) {
  console.log("sticky-view: already patched");
} else if (!text.includes(PIN_MARK)) {
  console.error("sticky-view: needs step 4 applied first — run it, then re-run this script");
  process.exit(1);
} else {
  replaceOnce("sticky-view", STICKY_ANCHOR, STICKY_HELPER + STICKY_ANCHOR);
  replaceOnce("sticky-view", STICKY_CALL_ANCHOR, STICKY_CALL);
  console.log("sticky-view: patched");
}
// 9. an unanchored newest block must not sink the whole render ----------------------
// A block is committed before the ingest that writes its message rows, so for a moment
// the newest block matches no row. loadTranscriptBase used to give up there, which on a
// plugin lane means shipping the client's raw history and being refused as over-window.
// The newest block's messages are exactly the ones still arriving in the client's tail,
// so dropping it from this render costs nothing: they go out raw and the rest of the view
// stays compressed. An older block stays fatal — its messages would silently vanish.
const UNANCHORED_MARK = 'newest block "+block.blockId+" is not in the transcript yet';
const UNANCHORED_ANCHOR = 'if(blockSeqs.size===0)return{reason:"block-unanchored"};';
const UNANCHORED_REPL = `if(blockSeqs.size===0){if(block!==${activeBlocksVar}[${activeBlocksVar}.length-1]||blockSeeds.length===0)return{reason:"block-unanchored"};try{console.warn("[snapshot-render] newest block "+block.blockId+" is not in the transcript yet, rendered raw this turn")}catch{}continue}`;

if (text.includes(UNANCHORED_MARK)) {
  console.log("unanchored-newest: already patched");
} else {
  replaceOnce("unanchored-newest", UNANCHORED_ANCHOR, UNANCHORED_REPL);
  console.log("unanchored-newest: patched");
}
// 9b. A folded (trimmed) resident tail must not blind the render --------------------
// A fold commit replaces the session's resident tail with a bounded folded snapshot and
// marks lastMessagesFolded. That snapshot is a memory bound, not the render source: after
// the trim it keeps the fold point plus the newest messages, so the tail pointer no longer
// lists the span the block covers. loadTranscriptBase intersected the transcript rows with
// that pointer, so a folded block's ids matched no row at all and it threw block-unanchored
// - the render then degraded to the client's raw history on the first request after every
// fold. The ids were never stale: on a trimmed session 259 of 260 covered ids still resolve
// against the full transcript, and 0 of 260 against the trimmed pointer. Render the whole
// transcript whenever the resident tail is folded or visibly trimmed; block anchors and the
// uncovered tail then come from the same rows the never-folded path uses. The base-id
// comparison stays: a ref suffix on a block id must not break the anchor.
const TAILFOLD_MARK = "const __tailTrimmed=seqs.length*2<bySeq.size;";
const TAILFOLD_LOOP = 'for(const seq of seqs){const v2=bySeq.get(seq);if(!v2)return{reason:"view-pointer-missing-row"};rows.push(v2)}';
const TAILFOLD_REPL =
  TAILFOLD_MARK +
  'if((session&&session.lastMessagesFolded===true)||__tailTrimmed){' +
  'for(const row of light){const v2=bySeq.get(row.seq);if(v2)rows.push(v2)}}' +
  'else{' + TAILFOLD_LOOP + '}';
const BASE_HELPER = 'function __biliBaseOfId(id){const s=String(id);const h=s.indexOf("#");return h>0?s.slice(0,h):s}';
const BASE_WANTED = "const __wantedBase=new Set([...wanted].map(__biliBaseOfId));";
const SEQ_HELPER_MARK = "function __biliSeqAnchor(";
const SEQ_OLD_CALL =
  'if(blockSeqs.size===0&&__biliSeqAnchor(block,rows,blockSeqs)===0){if(block!==activeBlocks2[activeBlocks2.length-1]||blockSeeds.length===0)return{reason:"block-unanchored"};try{console.warn("[snapshot-render] newest block "+block.blockId+" is not in the transcript yet, rendered raw this turn")}catch{}continue}';

if (text.includes(SEQ_HELPER_MARK)) {
  // 0.8.1 shipped an interval anchor that read the same blinded row set, so it never
  // fired once (no seq-anchor line in a day of logs). Drop it here so a rebuild cannot
  // resurrect a rule that cannot see the rows it searches.
  const from = text.indexOf(SEQ_HELPER_MARK);
  const to = text.indexOf("function loadTranscriptBase(", from);
  if (from < 0 || to < 0 || to <= from) throw new Error("folded-tail: cannot locate the 0.8.1 interval anchor to remove");
  text = text.slice(0, from) + text.slice(to);
  if (text.includes(SEQ_OLD_CALL)) text = text.split(SEQ_OLD_CALL).join(UNANCHORED_REPL);
  changed = true;
  console.log("folded-tail: removed the 0.8.1 interval anchor");
}
if (!text.includes(BASE_HELPER)) {
  replaceOnce("folded-tail base helper", "function loadTranscriptBase(", BASE_HELPER + "function loadTranscriptBase(");
  console.log("folded-tail base helper: patched");
}
if (text.includes(TAILFOLD_MARK)) {
  console.log("folded-tail render: already patched");
} else {
  editFunction("folded-tail render", "loadTranscriptBase", body => {
    const loop = body.match(/for\(const seq of seqs\)\{const (v\d*)=bySeq\.get\(seq\);if\(!\1\)return\{reason:"view-pointer-missing-row"\};rows\.push\(\1\)\}/);
    if (!loop) throw new Error("folded-tail render: pointer loop changed");
    return body.replace(loop[0], TAILFOLD_MARK +
      'if((session&&session.lastMessagesFolded===true)||__tailTrimmed){for(const row of light){const v=bySeq.get(row.seq);if(v)rows.push(v)}}else{' + loop[0] + '}');
  });
  console.log("folded-tail render: patched");
}
if (text.includes(BASE_WANTED)) {
  console.log("folded-tail base id: already patched");
} else {
  replaceOnce("folded-tail wanted", "const wanted=new Set(block.effectiveMessageIds);", "const wanted=new Set(block.effectiveMessageIds);" + BASE_WANTED);
  replaceOnce("folded-tail match", "if(wanted.has(rows[i].msgId))blockSeqs.add(rows[i].seq)", "if(wanted.has(rows[i].msgId)||__wantedBase.has(__biliBaseOfId(rows[i].msgId)))blockSeqs.add(rows[i].seq)");
  console.log("folded-tail base id: patched");
}
// 9c. Project the reconciled coverage onto client messages after an anchor miss.
const CLIENT_FOLD_START = "function __biliClientRefIndex(";
const CLIENT_FOLD_NEW_START = "function __biliClientFoldRef(";
const CLIENT_FOLD_HELPER = readFileSync(join(here, "patches", "client-fold.block.js"), "utf8").trimEnd() + "\n";
const CLIENT_FOLD_OLD_CALL = "const __biliClientFold=__biliClientFoldView(session,clientMsgs,deps);if(__biliClientFold)return __biliClientFold;";
const CLIENT_FOLD_STAMP = splitMode
  ? "renderMsgs=stampEgressRids(getStore()?.egressOpLogStore(),sessionId,renderMsgs,void 0);judgeBaseline=renderMsgs!==msgs?renderMsgs:void 0;"
  : "renderMsgs=stampEgressSeqs(getStore()?.egressOpLogStore(),sessionId,renderMsgs);judgeBaseline=renderMsgs!==msgs?renderMsgs:void 0;";
const CLIENT_FOLD_OLD_PROJECT = "renderMsgs=__biliClientFoldAfterReconcile(session,renderMsgs,msgs,log2);";
const CLIENT_FOLD_PROJECT = "renderMsgs=__biliClientFoldAfterReconcile(session,renderMsgs,msgs,log2,reconcileOutcome);";

if (text.includes(CLIENT_FOLD_OLD_CALL)) replaceOnce("client-fold old call", CLIENT_FOLD_OLD_CALL, "");
const clientFoldStart = text.includes(CLIENT_FOLD_NEW_START) ? CLIENT_FOLD_NEW_START : CLIENT_FOLD_START;
if (text.includes(clientFoldStart)) {
  const from = text.indexOf(clientFoldStart), to = text.indexOf("function parseRow(", from);
  if (to <= from) throw new Error("client-fold: cannot locate the helper span");
  const old = text.slice(from, to);
  if (old !== CLIENT_FOLD_HELPER) replaceOnce("client-fold helpers", old, CLIENT_FOLD_HELPER);
} else {
  replaceOnce("client-fold helpers", "function parseRow(", CLIENT_FOLD_HELPER + "function parseRow(");
}
editFunction("client-fold logging", "legacyFor", body => editInside("client-fold logging", body,
  'deps.log?.("debug",`[snapshot-render] legacy fallback (${reason})`);',
  'if(reason!=="block-unanchored")deps.log?.("debug",`[snapshot-render] legacy fallback (${reason})`);'));
const clientFoldLanes = [...text.matchAll(/maybeSnapshotView\(session,msgs,\{sessionId,pluginMode,log:log2\}\)[\s\S]*?(?=const foldCoveredBefore=)/g)];
if (clientFoldLanes.length !== 4) throw new Error("client-fold: expected four render lanes");
for (const [lane] of clientFoldLanes) {
  const estimates = lane.match(/const\{tokens:tokenCount,source:tokenCountSource\}=effectiveTokenCount\(session,renderMsgs,[^;]+\);/g);
  if (!lane.includes("reconcileFoldCoverage(session,msgs,") || estimates?.length !== 1 ||
      lane.split(CLIENT_FOLD_STAMP).length !== 2) throw new Error("client-fold: render/reconcile/estimate seam changed");
  const [estimate] = estimates;
  if (lane.endsWith(CLIENT_FOLD_PROJECT + CLIENT_FOLD_STAMP + estimate)) continue;
  if (lane.includes(CLIENT_FOLD_PROJECT)) throw new Error("client-fold: partially patched render lane");
  const withOutcome = lane.replace(";reconcileFoldCoverage(session,msgs,", ";const reconcileOutcome=reconcileFoldCoverage(session,msgs,");
  replaceOnce("client-fold render lane", lane, withOutcome.replace(CLIENT_FOLD_OLD_PROJECT, "")
    .replace(CLIENT_FOLD_STAMP, "").replace(estimate, "") +
    CLIENT_FOLD_PROJECT + CLIENT_FOLD_STAMP + estimate);
}
console.log("client-fold: helpers and four render lanes verified");
// 10. Verify complete prefixes and prove skipped-block raw coverage.
// Upgrade existing patched builds as well as fresh upstream builds.
const safety = readFileSync(join(here, "patches", "view-safety.block.js"), "utf8").trimEnd() + "\n";
const SAFETY_MARK = "function __biliPrefixDigest(";
if (!text.includes(SAFETY_MARK)) {
  const removeSpan = (start, end) => {
    const a = text.indexOf(start), b = text.indexOf(end, a);
    if (a < 0 || b <= a || text.indexOf(start, a + start.length) !== -1) {
      throw new Error("view-safety: upstream span changed: " + start);
    }
    text = text.slice(0, a) + text.slice(b);
    changed = true;
  };
  removeSpan("const __biliPinViewRecord=", "function maybeSnapshotView(");
  removeSpan("function __biliStickyView(", "function legacyFor(");
  replaceOnce("view-safety helpers", PIN_MARK, safety + "\n" + PIN_MARK);
  replaceOnce("view-safety client seam",
    "const d=joinRow+1;const merged=assembleView(",
    'if(!__biliSkippedCoverage(session,blockSeeds,clientMsgs.slice(clientJoin)))return{ok:false,reason:"skipped-block-not-in-tail"};const d=joinRow+1;const merged=assembleView(');
  replaceOnce("view-safety anchored seam",
    "const d=rows.length;const merged=assembleView(",
    'if(!__biliSkippedCoverage(session,blockSeeds,tailMsgs))return{ok:false,reason:"skipped-block-not-in-tail"};const d=rows.length;const merged=assembleView(');
  console.log("view-safety: patched");
} else {
  const from = text.indexOf(SAFETY_MARK), to = text.indexOf(PIN_MARK, from);
  if (from < 0 || to <= from || text.indexOf(SAFETY_MARK, from + SAFETY_MARK.length) !== -1) {
    throw new Error("view-safety: ambiguous helper span; re-derive the patch");
  }
  // Include the leading digest comment when migrating the pre-0.6.8 block.
  const comment = "// The digest covers every field, including edits beyond the old 200-char probe.\n";
  const start = text.slice(0, from).endsWith(comment) ? from - comment.length : from;
  const next = safety + "\n";
  if (text.slice(start, to) !== next) {
    text = text.slice(0, start) + next + text.slice(to);
    changed = true;
    console.log("view-safety: helpers updated");
  } else console.log("view-safety: already patched");
}
// 10b. Deduplicate rendered summary placeholders at the assembly point ----------
// A fold stores a rendered summary row in the transcript. On the next render the
// kernel's collectSummaryAnchors prefers the LAST occurrence of that summary id,
// so a stored row that sits in the tail (or before the block anchor) moves the
// summary after old tool results; the cache seam then moves from the fold point
// to the tail. Keep one synthetic placeholder at the block anchor and drop every
// stored row with the same id while merging, including the client tail. The
// caller records tailStart after that filtering so the tail boundary cannot be
// one message early. Only blocks that received an anchor this turn are in the
// set; a retired block's stored row stays untouched.
const SUMMARY_DEDUPE_MARK = "const __summaryIds=new Set(anchors.map(a=>a.msg.id));";
const ASSEMBLE_OLD = 'function assembleView(rows,blockSeeds,coveredSeqUnion,d,tailMsgs){const anchors=[];for(const{blockId,seqs:blockSeqs,retired}of blockSeeds){if(retired)continue;let maxCover=-1;for(const seq of blockSeqs)maxCover=Math.max(maxCover,seq);let at2=d;for(let i=0;i<d;i++){if(rows[i].seq>maxCover){at2=i;break}}anchors.push({at:at2,msg:{id:`acp_summary_${blockId}`,role:"system",contentType:"text",text:""}})}anchors.sort((a,b2)=>a.at-b2.at);const merged=[];let ai2=0;for(let i=0;i<d;i++){while(ai2<anchors.length&&anchors[ai2].at===i)merged.push(anchors[ai2++].msg);if(coveredSeqUnion.has(rows[i].seq))continue;const m2=rows[i].msg;if(!m2)return null;merged.push(m2)}while(ai2<anchors.length)merged.push(anchors[ai2++].msg);for(const m2 of tailMsgs)merged.push(m2);return merged}';
const ASSEMBLE_NEW = 'function assembleView(rows,blockSeeds,coveredSeqUnion,d,tailMsgs){const anchors=[];for(const{blockId,seqs:blockSeqs,retired}of blockSeeds){if(retired)continue;let maxCover=-1;for(const seq of blockSeqs)maxCover=Math.max(maxCover,seq);let at2=d;for(let i=0;i<d;i++){if(rows[i].seq>maxCover){at2=i;break}}anchors.push({at:at2,msg:{id:`acp_summary_${blockId}`,role:"system",contentType:"text",text:""}})}anchors.sort((a,b2)=>a.at-b2.at);const __summaryIds=new Set(anchors.map(a=>a.msg.id));const merged=[];let ai2=0;for(let i=0;i<d;i++){while(ai2<anchors.length&&anchors[ai2].at===i)merged.push(anchors[ai2++].msg);if(coveredSeqUnion.has(rows[i].seq))continue;const m2=rows[i].msg;if(!m2)return null;if(__summaryIds.has(m2.id))continue;merged.push(m2)}while(ai2<anchors.length)merged.push(anchors[ai2++].msg);const tailStart=merged.length;for(const m2 of tailMsgs){if(__summaryIds.has(m2.id))continue;merged.push(m2)}return{merged,tailStart}}';
const BUILD_SEAM_OLD = "const d=joinRow+1;const merged=assembleView(";
const BUILD_SEAM_NEW = "const d=joinRow+1;const __assembled=assembleView(";
const BUILD_RET_OLD = 'if(merged===null)return{ok:false,reason:"row-unparsable"};const tailCount=clientMsgs.length-clientJoin;return{ok:true,view:merged,tailStart:merged.length-tailCount}';
const BUILD_RET_NEW = 'if(__assembled===null)return{ok:false,reason:"row-unparsable"};return{ok:true,view:__assembled.merged,tailStart:__assembled.tailStart}';
const ANCHORED_SEAM_OLD = "const d=rows.length;const merged=assembleView(";
const ANCHORED_SEAM_NEW = "const d=rows.length;const __assembled=assembleView(";
const ANCHORED_RET_OLD = 'if(merged===null)return{ok:false,reason:"row-unparsable"};return{ok:true,view:merged,tailStart:merged.length-tailMsgs.length}';

if (text.includes(SUMMARY_DEDUPE_MARK)) {
  console.log("summary placeholder dedupe: already patched");
} else if (text.includes(ASSEMBLE_OLD)) {
  replaceOnce("summary placeholder dedupe (assembly)", ASSEMBLE_OLD, ASSEMBLE_NEW);
  replaceOnce("summary placeholder dedupe (client seam)", BUILD_SEAM_OLD, BUILD_SEAM_NEW);
  replaceOnce("summary placeholder dedupe (client return)", BUILD_RET_OLD, BUILD_RET_NEW);
  replaceOnce("summary placeholder dedupe (anchored seam)", ANCHORED_SEAM_OLD, ANCHORED_SEAM_NEW);
  replaceOnce("summary placeholder dedupe (anchored return)", ANCHORED_RET_OLD, BUILD_RET_NEW);
  console.log("summary placeholder dedupe: patched");
} else {
  editFunction("summary placeholder dedupe (split assembly)", "assembleView", body => {
    const sorted = body.match(/anchors\.sort\(\(a,(b\d*)\)=>a\.at-\1\.at\);/);
    const row = body.match(/const (m\d*)=rows\[i\]\.msg;if\(!\1\)return null;merged\.push\(\1\)/);
    const tail = body.match(/for\(const (m\d*) of tailMsgs\)merged\.push\(\1\);return merged/);
    if (!sorted || !row || !tail) throw new Error("summary placeholder dedupe: assembly contract changed");
    return body.replace(sorted[0], sorted[0] + SUMMARY_DEDUPE_MARK)
      .replace(row[0], `const ${row[1]}=rows[i].msg;if(!${row[1]})return null;if(__summaryIds.has(${row[1]}.id))continue;merged.push(${row[1]})`)
      .replace(tail[0], `const tailStart=merged.length;for(const ${tail[1]} of tailMsgs){if(__summaryIds.has(${tail[1]}.id))continue;merged.push(${tail[1]})}return{merged,tailStart}`);
  });
  for (const [name, seam, next, result] of [
    ["buildView", BUILD_SEAM_OLD, BUILD_SEAM_NEW, BUILD_RET_OLD],
    ["buildAnchoredView", ANCHORED_SEAM_OLD, ANCHORED_SEAM_NEW, ANCHORED_RET_OLD],
  ]) editFunction("summary placeholder dedupe (split caller)", name, body => {
    if (!body.includes(seam) || !body.includes(result)) throw new Error("summary placeholder dedupe: caller contract changed: " + name);
    return body.replace(seam, next).replace(result, BUILD_RET_NEW);
  });
  console.log("summary placeholder dedupe: split assembly and callers patched");
}
// Equal tool output is not the same message when it belongs to another call.
// The shared signature also backs WS probes and shadow comparisons, whose
// producers and consumers must agree on the complete call identity.
editFunction("snapshot tool-call identity", "identitySig", body => {
  if (/JSON\.stringify\((m\d*)\.toolCallId\?\?null\)/.test(body)) return body;
  const anchor = body.match(/\$\{(m\d*)\.toolName\?\?""\}\|\$\{(text\d*)\}\$\{img\}/);
  if (!anchor) throw new Error("tool-call identity: signature changed");
  return body.replace(anchor[0], '${' + anchor[1] + '.toolName??""}|${JSON.stringify(' + anchor[1] + '.toolCallId??null)}|${' + anchor[2] + '}${img}');
});
// 11. Required fork default: stamp cache keys unless the user chose a routing mode.
const CACHE_DEFAULT_OLD = 'function parsePromptCacheRouting(value){return value==="auto"||value==="enabled"||value==="disabled"?value:"disabled"}';
const CACHE_DEFAULT_NEW = CACHE_DEFAULT_OLD.replace('?value:"disabled"}', '?value:"enabled"}');
if (text.includes(CACHE_DEFAULT_NEW)) {
  if (text.split(CACHE_DEFAULT_NEW).length !== 2 || text.includes(CACHE_DEFAULT_OLD)) {
    throw new Error("cache-key-default: ambiguous parser; re-derive the patch");
  }
  console.log("cache-key-default: already patched");
} else {
  replaceOnce("cache-key-default", CACHE_DEFAULT_OLD, CACHE_DEFAULT_NEW);
  console.log("cache-key-default: patched");
}
// The settings page has its own absent-config default and bilingual help text.
const cacheUiChanges = [
  [
    "const pcv = (draft.promptCache && typeof draft.promptCache === \"object\" && !Array.isArray(draft.promptCache) && typeof draft.promptCache.routing === \"string\") ? draft.promptCache.routing : \"disabled\";",
    "const pcv = (draft.promptCache && typeof draft.promptCache === \"object\" && !Array.isArray(draft.promptCache) && typeof draft.promptCache.routing === \"string\") ? draft.promptCache.routing : \"enabled\";"
  ],
  [
    "\"cfg.q_pck_disabled_desc\":\"\\u5173\\u95ED\\uFF08\\u5F53\\u524D\\u9ED8\\u8BA4\\uFF09\\uFF1Abili \\u4E0D\\u81EA\\u884C\\u5199 prompt_cache_key\\uFF0C\\u5BA2\\u6237\\u7AEF\\u81EA\\u5E26\\u7684\\u503C\\u4ECD\\u539F\\u6837\\u8F6C\\u53D1\\u3002\\u76F4\\u8FDE\\u5B98\\u65B9 API \\u7684\\u7528\\u6237\\u4FDD\\u6301\\u6B64\\u9879\\u5373\\u53EF\\u3002\"",
    "\"cfg.q_pck_disabled_desc\":\"\\u5173\\u95ED\\uFF1Abili \\u4E0D\\u81EA\\u884C\\u5199 prompt_cache_key\\uFF0C\\u5BA2\\u6237\\u7AEF\\u81EA\\u5E26\\u7684\\u503C\\u4ECD\\u539F\\u6837\\u8F6C\\u53D1\\u3002\\u76F4\\u8FDE\\u5B98\\u65B9 API \\u7684\\u7528\\u6237\\u4FDD\\u6301\\u6B64\\u9879\\u5373\\u53EF\\u3002\""
  ],
  [
    "\"cfg.q_pck_disabled_desc\":\"Off (current default): bili never writes its own prompt_cache_key; client-supplied values still forward verbatim. Direct official-API users stay here.\"",
    "\"cfg.q_pck_disabled_desc\":\"Off: bili never writes its own prompt_cache_key; client-supplied values still forward verbatim. Direct official-API users stay here.\""
  ],
  [
    "\"cfg.q_pck_enabled_desc\":\"\\u5F3A\\u5236\\u5F00\\u542F\\uFF1A\\u51E1\\u652F\\u6301\\u6CE8\\u5165\\u7684\\u7EBF\\u8DEF\\u90FD\\u5199\\u5165\\u4F1A\\u8BDD id\\uFF08Responses \\u7EBF\\u4E0D\\u9650\\u4E3B\\u673A\\uFF09\\uFF0C\\u4FDD\\u7559\\u62D2\\u7EDD\\u63A2\\u6D4B\\u515C\\u5E95\\u3002\"",
    "\"cfg.q_pck_enabled_desc\":\"\\u5F3A\\u5236\\u5F00\\u542F\\uFF08\\u5F53\\u524D\\u9ED8\\u8BA4\\uFF09\\uFF1A\\u51E1\\u652F\\u6301\\u6CE8\\u5165\\u7684\\u7EBF\\u8DEF\\u90FD\\u5199\\u5165\\u4F1A\\u8BDD id\\uFF08Responses \\u7EBF\\u4E0D\\u9650\\u4E3B\\u673A\\uFF09\\uFF0C\\u4FDD\\u7559\\u62D2\\u7EDD\\u63A2\\u6D4B\\u515C\\u5E95\\u3002\""
  ],
  [
    "\"cfg.q_pck_enabled_desc\":\"Force on: stamp the session id on every supporting lane (Responses wire any host), with the rejection probe kept as a safety net.\"",
    "\"cfg.q_pck_enabled_desc\":\"Force on (current default): stamp the session id on every supporting lane (Responses wire any host), with the rejection probe kept as a safety net.\""
  ]
];
for (const [before, after] of cacheUiChanges) {
  if (text.includes(after)) {
    if (text.split(after).length !== 2) throw new Error("cache-key-ui: ambiguous patched anchor");
  } else {
    replaceOnce("cache-key-ui", before, after);
  }
}
// B12–B15 were removed on 2026-11-21 at the user's request. The image fold
// pass, the host shrink step, the image convention paragraph and the
// per-request image receipts no longer exist; only the DSH-native image budget
// keys remain, registered in step 16 below.
// ── 16. the DSH-native image budget knobs are top-level config keys ────
// These five keys belong to the host's own pi-ai request projection, not to a
// bili image transform. Registering them keeps startup from warning about a
// supported setting; no other image key is added here.
const CONFIG_KEYS_ANCHOR = ',"autoModeForge","imageRescale","guardrails","cacheKeepalive","egressTransforms"]);';
const CONFIG_KEYS_LEGACY = ',"autoModeForge","imageRescale","maxRequestImages","imageOffloadCountQuantum","requestImageMaxBytes","requestImagePixelBudget","maxRequestImageBytes","guardrails","cacheKeepalive","egressTransforms"]);';
const CONFIG_KEYS_PATCHED = ',"autoModeForge","imageRescale","maxRequestImages","imageOffloadCountQuantum","imageRestoreHostOffload","requestImageMaxBytes","requestImagePixelBudget","maxRequestImageBytes","guardrails","cacheKeepalive","egressTransforms"]);';
if (text.includes(CONFIG_KEYS_PATCHED)) {
  console.log("image budget config keys: already patched");
} else if (text.includes(CONFIG_KEYS_LEGACY)) {
  replaceOnce("image budget config keys", CONFIG_KEYS_LEGACY, CONFIG_KEYS_PATCHED);
  console.log("image budget config keys: patched (image restore switch)");
} else if (text.includes(CONFIG_KEYS_ANCHOR)) {
  replaceOnce("image budget config keys", CONFIG_KEYS_ANCHOR, CONFIG_KEYS_PATCHED);
  console.log("image budget config keys: patched");
} else {
  // replaceOnce now skips missing official anchors so a reshaped upstream path
  // can keep its own implementation. A registry is different: an unrecognized
  // key list would silently ship a build that warns about supported settings.
  console.error("image budget config keys: registry is not a known form; refusing to build");
  process.exit(1);
}
// ── 17. the image budget card in the config page ──────────────────────────
// Only the five DSH-native budget numbers remain. The card edits the same
// config draft the raw editor holds: one Save, one file. Each region sits
// between sentinels so a later revision of the card replaces the old text in
// place instead of being skipped as "already patched".
const CARD_MARKUP = readFileSync(join(here, "patches", "image-card.markup.block.js"), "utf8").replace(/\s+$/, "");
const CARD_SCRIPT = readFileSync(join(here, "patches", "image-card.script.block.js"), "utf8").replace(/\s+$/, "");
const CARD_LISTENERS = readFileSync(join(here, "patches", "image-card.listeners.block.js"), "utf8").replace(/\s+$/, "");
for (const [name, block] of [["markup", CARD_MARKUP], ["script", CARD_SCRIPT], ["listeners", CARD_LISTENERS]]) {
  if (/[^\x00-\x7e]/.test(block)) {
    throw new Error("image card " + name + ": non-ASCII bytes would be mangled by the latin1 write; keep them escaped");
  }
}
// The page dictionary is one object literal in the bundle, and the copy the
// page script uses is serialized out of it when a page renders, so adding the
// keys there covers both the rendered markup and the script side.
const IMAGE_CARD_COPY_ZH = {
  "cfg.image": "图像预算",
  "cfg.image_desc": "控制每次请求携带的图片体积、像素和数量。参数写入 DSH 原生设置，保存后对下一条请求生效；PI 预算在停用本插件时按备份恢复。",
  "cfg.image_request_kb": "每张图片请求目标（KiB）",
  "cfg.image_request_kb_hint": "默认 150 KiB；DSH 会优先使用 JPEG 或 WebP 等更紧凑格式。",
  "cfg.image_total_kb": "单次请求图片总上限（KiB）",
  "cfg.image_total_kb_hint": "默认 3584 KiB（3.5 MiB）；超出后优先按配置批次退役较早图片。",
  "cfg.image_pixel_budget": "每张图片像素预算",
  "cfg.image_pixel_budget_hint": "默认 1440000 像素，约等于 1200 像素长边级别；不会放大图片。",
  "cfg.image_max_request": "每条请求最多保留的图片数",
  "cfg.image_max_request_hint": "默认 20 张；超过后宿主会把最早的图片改成占位说明，避免原始请求体持续变大。",
  "cfg.image_offload_quantum": "每次退役的图片数",
  "cfg.image_offload_quantum_hint": "默认 10 张；PI 的数量或体积超限都按此批次退役，现存图片不足一批时取实际数量；不能大于图片上限。",
  "cfg.image_restore": "还原宿主退役的图片",
  "cfg.image_restore_hint": "默认开启。宿主把超过上限的图片换成占位说明后，代理在发送前把占位换回退役前的原始图片，上游前缀因此保持不变、缓存继续命中；取不到原始字节时保留占位。",
  "cfg.image_budget_invalid": "请输入正整数，且每次退役数量不能大于图片上限",
  "cfg.image_reset": "恢复默认",
  "cfg.image_restored": "已恢复默认值，记得保存"
};
const IMAGE_CARD_COPY_EN = {
  "cfg.image": "Image budget",
  "cfg.image_desc": "Controls image bytes, pixels and count in DSH's native settings, effective on the next request after saving. PI budgets restore from backups when this plugin is disabled.",
  "cfg.image_request_kb": "Per-image request target (KiB)",
  "cfg.image_request_kb_hint": "Defaults to 150 KiB; DSH prefers compact JPEG or WebP output.",
  "cfg.image_total_kb": "Total image cap per request (KiB)",
  "cfg.image_total_kb_hint": "Defaults to 3584 KiB (3.5 MiB); older images are offloaded in configured batches when exceeded.",
  "cfg.image_pixel_budget": "Pixels per image",
  "cfg.image_pixel_budget_hint": "Defaults to 1440000 pixels, roughly a 1200 px long edge; images are never enlarged.",
  "cfg.image_max_request": "Maximum images kept per request",
  "cfg.image_max_request_hint": "Defaults to 20. Above the limit, the host replaces the oldest images with placeholders so the original request body cannot keep growing.",
  "cfg.image_offload_quantum": "Images retired per step",
  "cfg.image_offload_quantum_hint": "Defaults to 10. PI count and byte overflows both retire batches, capped by retained images; this cannot exceed the image limit.",
  "cfg.image_restore": "Restore images retired by the host",
  "cfg.image_restore_hint": "On by default. When DSH replaces over-limit images with placeholders, the proxy puts the original pre-offload images back before sending, so the upstream prefix stays unchanged and the prompt cache keeps hitting; placeholders stay when the bytes are unknown.",
  "cfg.image_budget_invalid": "Enter positive whole numbers; the retirement count cannot exceed the image limit",
  "cfg.image_reset": "Restore defaults",
  "cfg.image_restored": "Defaults restored; remember to save"
};
const asciiJson = (value) => JSON.stringify(value).replace(/[^ -~]/g, (ch) => String.fromCharCode(92) + "u" + ch.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase());
const CARD_I18N = [
  "// <bili-image-card:i18n begin>",
  'Object.assign(MESSAGES["zh-CN"], ' + asciiJson(IMAGE_CARD_COPY_ZH) + ");",
  "Object.assign(MESSAGES.en, " + asciiJson(IMAGE_CARD_COPY_EN) + ");",
  "// <bili-image-card:i18n end>"
].join("\n");
const cardUpsert = (label, start, end, body, anchor, after) => {
  const startAt = text.indexOf(start);
  const endAt = text.indexOf(end);
  if (startAt >= 0 && endAt > startAt) {
    // The marker starts its own line: measure from the line start and drop the
    // indentation the previous copy carried, or every re-run adds four spaces
    // in front of the block and never compares equal.
    let from = startAt;
    while (from > 0 && (text[from - 1] === " " || text[from - 1] === "\t")) from--;
    const current = text.slice(from, endAt + end.length);
    if (current === body) {
      console.log(label + ": already patched");
      return;
    }
    text = text.slice(0, from) + body + text.slice(endAt + end.length);
    changed = true;
    console.log(label + ": updated");
    return;
  }
  replaceOnce(label, anchor, after ? anchor + "\n" + body : body + "\n" + anchor);
  console.log(label + ": patched");
};
cardUpsert("image card i18n", "// <bili-image-card:i18n begin>", "// <bili-image-card:i18n end>", CARD_I18N, "function translate(locale,key2,vars){", false);
cardUpsert("image card markup", "<!-- <bili-image-card begin> -->", "<!-- <bili-image-card end> -->", CARD_MARKUP, '<div class="card" id="summary-settings">', false);
cardUpsert("image card script", "// <bili-image-card:js begin>", "// <bili-image-card:js end>", CARD_SCRIPT, "    function hydrateQuickConfig(cfg) {", false);
cardUpsert("image card listeners", "// <bili-image-card:listeners begin>", "// <bili-image-card:listeners end>", CARD_LISTENERS, "            await putCfg(sq, { file: raw });\n        });", true);
const CARD_CALL_ANCHOR = "            hydrateQuickConfig(cfg);\n            hydrateSummaryConfig(cfg);";
const CARD_CALL_PATCHED = "            hydrateQuickConfig(cfg);\n            hydrateImageCard(cfg);\n            hydrateSummaryConfig(cfg);";
if (text.includes("            hydrateImageCard(cfg);")) {
  console.log("image card call: already patched");
} else {
  replaceOnce("image card call", CARD_CALL_ANCHOR, CARD_CALL_PATCHED);
  console.log("image card call: patched");
}
const CARD_DIRTY_OLD = '["card-quick", "card-file", "summary-settings"]';
const CARD_DIRTY_NEW = '["card-quick", "card-file", "card-image", "summary-settings"]';
if (text.includes(CARD_DIRTY_NEW)) {
  console.log("image card dirty list: already patched");
} else {
  replaceOnce("image card dirty list", CARD_DIRTY_OLD, CARD_DIRTY_NEW);
  console.log("image card dirty list: patched");
}
const CARD_DISABLE_OLD = '["cfg-file-edit", "save-file", "save-upstream", "save-quick", "save-summary", "save-pricing"]';
const CARD_DISABLE_NEW = '["cfg-file-edit", "save-file", "save-upstream", "save-quick", "save-image", "reset-image", "save-summary", "save-pricing"]';
if (text.includes(CARD_DISABLE_NEW)) {
  console.log("image card disable list: already patched");
} else {
  replaceOnce("image card disable list", CARD_DISABLE_OLD, CARD_DISABLE_NEW);
  console.log("image card disable list: patched");
}
// ── 18. the fold step defaults to 80k ──────────────────────────────────────
// Upstream nudges once the context has grown 50k tokens since the last fold.
// This branch's own profile has been running at 80k for months: folds are less
// frequent, summaries keep more material, and the request body stops being
// re-derived as often. The kernel default and the config page's default have to
// agree, or a fresh install shows 50000 in the card and then behaves like it.
const NUDGE_KERNEL_OLD = "growthFloor:5e4,growthCap:5e4";
const NUDGE_KERNEL_NEW = "growthFloor:8e4,growthCap:8e4";
const NUDGE_PAGE_OLD = "const NUDGE_DEFAULT = 50000, NUDGE_STEP = 5000";
const NUDGE_PAGE_NEW = "const NUDGE_DEFAULT = 80000, NUDGE_STEP = 5000";
const escapedCopy = (value) => String(value).replace(/[^ -~]/g, (ch) => String.fromCharCode(92) + "u" + ch.charCodeAt(0).toString(16).padStart(4, "0").toUpperCase());
const NUDGE_ZH_OLD = escapedCopy("内核默认 50000");
const NUDGE_ZH_NEW = escapedCopy("内核默认 80000");
const NUDGE_EN_OLD = "kernel default 50000";
const NUDGE_EN_NEW = "kernel default 80000";
const NUDGE_EDITS = [
  ["nudge default (kernel)", NUDGE_KERNEL_OLD, NUDGE_KERNEL_NEW],
  ["nudge default (config page)", NUDGE_PAGE_OLD, NUDGE_PAGE_NEW],
  ["nudge default (zh hint)", NUDGE_ZH_OLD, NUDGE_ZH_NEW],
  ["nudge default (en hint)", NUDGE_EN_OLD, NUDGE_EN_NEW],
];
let nudged = 0;
for (const [label, find, replacement] of NUDGE_EDITS) {
  if (text.includes(replacement)) continue;
  replaceOnce(label, find, replacement);
  nudged++;
}
console.log("nudge growth default: " + (nudged > 0 ? "patched (" + nudged + "/" + NUDGE_EDITS.length + ")" : "already patched"));
// A nudge grants a time-limited model-tool opportunity, but one successful
// fold must consume it. Keep completion and in-flight ownership by generation
// so a later nudge cannot erase an older operation's lock or inherit its result.
const NUDGE_GATE_STATE_OLD = "const credit=stamp2.nudgeInjected?NUDGE_CREDIT_ROUNDS:isModelRound?prevCredit-1:prevCredit;t.unpromptedGate={credit:Math.max(0,credit),requireNudge:stamp2.requireNudge===true,requireRecommendation:stamp2.requireRecommendation===true,postComPressTail:stamp2.postComPressTail===true}";
const NUDGE_GATE_STATE_DRAFT = "const credit=stamp2.nudgeInjected?NUDGE_CREDIT_ROUNDS:isModelRound?prevCredit-1:prevCredit;const previousNudgeId=Number.isSafeInteger(prev?.nudgeId)?prev.nudgeId:0;const nudgeId=stamp2.nudgeInjected?previousNudgeId+1:previousNudgeId;const compressed=!stamp2.nudgeInjected&&prev?.compressed===true;const compressionInFlight=!stamp2.nudgeInjected&&prev?.compressionInFlight===true;t.unpromptedGate={credit:Math.max(0,credit),requireNudge:stamp2.requireNudge===true,requireRecommendation:stamp2.requireRecommendation===true,nudgeId,compressed,compressionInFlight}";
const NUDGE_GATE_STATE = "const credit=stamp2.nudgeInjected?NUDGE_CREDIT_ROUNDS:isModelRound?prevCredit-1:prevCredit;const previousNudgeId=Number.isSafeInteger(prev?.nudgeId)?prev.nudgeId:0;const nudgeId=stamp2.nudgeInjected?previousNudgeId+1:previousNudgeId;const completedNudgeId=Number.isSafeInteger(prev?.completedNudgeId)&&prev.completedNudgeId>=0?prev.completedNudgeId:prev?.compressed===true&&previousNudgeId>0?previousNudgeId:0;const compressionInFlightNudgeId=Number.isSafeInteger(prev?.compressionInFlightNudgeId)&&prev.compressionInFlightNudgeId>0?prev.compressionInFlightNudgeId:prev?.compressionInFlight===true&&previousNudgeId>0?previousNudgeId:0;t.unpromptedGate={credit:Math.max(0,credit),requireNudge:stamp2.requireNudge===true,requireRecommendation:stamp2.requireRecommendation===true,postComPressTail:stamp2.postComPressTail===true,nudgeId,completedNudgeId,compressionInFlightNudgeId}";
const replaceGateShape = (label, previous, replacement) => {
  if (text.includes(replacement)) {
    console.log(label + ": already patched");
    return;
  }
  const anchor = previous.find(value => text.includes(value));
  if (!anchor) throw new Error(label + ": nudge state contract changed");
  replaceOnce(label, anchor, replacement);
  console.log(label + ": patched");
};
replaceGateShape("nudge compression state",
  splitMode ? [NUDGE_GATE_STATE_OLD.replaceAll("stamp2", "stamp"), NUDGE_GATE_STATE_DRAFT.replaceAll("stamp2", "stamp")] : [NUDGE_GATE_STATE_OLD, NUDGE_GATE_STATE_DRAFT],
  splitMode ? NUDGE_GATE_STATE.replaceAll("stamp2", "stamp") : NUDGE_GATE_STATE);
const NUDGE_GATE_READ_OLD = "return{armed:Number.isFinite(g2.credit)&&g2.credit>0,requireNudge:g2.requireNudge===true,requireRecommendation:g2.requireRecommendation===true,postComPressTail:g2.postComPressTail===true}";
const NUDGE_GATE_READ_DRAFT = "return{armed:Number.isFinite(g2.credit)&&g2.credit>0,requireNudge:g2.requireNudge===true,requireRecommendation:g2.requireRecommendation===true,nudgeId:Number.isSafeInteger(g2.nudgeId)?g2.nudgeId:0,compressed:g2.compressed===true,compressionInFlight:g2.compressionInFlight===true}";
const NUDGE_GATE_READ = "return{armed:Number.isFinite(g2.credit)&&g2.credit>0,requireNudge:g2.requireNudge===true,requireRecommendation:g2.requireRecommendation===true,postComPressTail:g2.postComPressTail===true,nudgeId:Number.isSafeInteger(g2.nudgeId)?g2.nudgeId:0,compressed:Number.isSafeInteger(g2.nudgeId)&&g2.nudgeId>0&&g2.completedNudgeId===g2.nudgeId,compressionInFlight:Number.isSafeInteger(g2.nudgeId)&&g2.nudgeId>0&&g2.compressionInFlightNudgeId===g2.nudgeId}";
replaceGateShape("nudge compression state read",
  splitMode ? [NUDGE_GATE_READ_OLD.replaceAll("g2", "g"), NUDGE_GATE_READ_DRAFT.replaceAll("g2", "g")] : [NUDGE_GATE_READ_OLD, NUDGE_GATE_READ_DRAFT],
  splitMode ? NUDGE_GATE_READ.replaceAll("g2", "g") : NUDGE_GATE_READ);
const NUDGE_COMPRESS_WRAPPER_DRAFT = 'async function applyConfiguredCompression(input,ctx,callId,signal){const gate=unpromptedGateOf(ctx.session);if(gate.compressionInFlight||gate.armed&&gate.compressed){const reason=gate.armed&&gate.compressed?"this nudge already completed one successful compression":"a compression for this nudge is already in progress";ctx.log(`[acp-proxy: refused duplicate nudge compression: ${reason}]`);return compressResult(`[Compression REFUSED: ${reason}. Do not call compress again for this nudge; continue the task. A new compression nudge is required before another fold.]`,"refused",0,"nudge-compress-once")}const nudgeId=gate.nudgeId;const ownsNudge=gate.armed;const current=ownsNudge?ctx.session.transient?.unpromptedGate:void 0;if(ownsNudge&&current&&current.nudgeId===nudgeId)current.compressionInFlight=true;try{const result=await applyConfiguredCompressionCore(input,ctx,callId,signal);const latest=ctx.session.transient?.unpromptedGate;if(ownsNudge&&latest&&latest.nudgeId===nudgeId){latest.compressionInFlight=false;if(latest.credit>0&&result?.outcome==="applied"&&result.blocksCreated>0)latest.compressed=true}return result}finally{const latest=ctx.session.transient?.unpromptedGate;if(ownsNudge&&latest&&latest.nudgeId===nudgeId)latest.compressionInFlight=false}}\n';
const NUDGE_COMPRESS_WRAPPER = readFileSync(join(here, "patches", "nudge-compress-wrapper.block.js"), "latin1").trimEnd() + "\n";
if (text.includes(NUDGE_COMPRESS_WRAPPER)) {
  console.log("one successful compression per nudge: already patched");
} else if (text.includes(NUDGE_COMPRESS_WRAPPER_DRAFT)) {
  replaceOnce("one successful compression per nudge", NUDGE_COMPRESS_WRAPPER_DRAFT, NUDGE_COMPRESS_WRAPPER);
  console.log("one successful compression per nudge: updated");
} else {
  replaceOnce("one successful compression per nudge", "async function applyConfiguredCompression(", NUDGE_COMPRESS_WRAPPER + "async function applyConfiguredCompressionCore(");
  console.log("one successful compression per nudge: patched");
}
// Estimates are useful for window checks but cannot prove an aborted request
// reached the model. Only trusted usage may consume its one-shot reanchor.
editFunction("aborted-turn growth source", "absorbAbortedTurnGrowth", body => editInside(
  "aborted-turn growth source",
  body,
  "function absorbAbortedTurnGrowth(session,tokenCount){",
  "function absorbAbortedTurnGrowth(session,tokenCount,tokenCountSource){if(tokenCountSource!==\"usage\")return;"
));
const ABORT_GROWTH_CALL = "absorbAbortedTurnGrowth(session,tokenCount);";
const ABORT_GROWTH_CALL_WITH_SOURCE = "absorbAbortedTurnGrowth(session,tokenCount,tokenCountSource);";
const abortGrowthCalls = text.split(ABORT_GROWTH_CALL).length - 1;
const abortGrowthCallsWithSource = text.split(ABORT_GROWTH_CALL_WITH_SOURCE).length - 1;
if (abortGrowthCalls === 4) {
  text = text.split(ABORT_GROWTH_CALL).join(ABORT_GROWTH_CALL_WITH_SOURCE);
  changed = true;
  console.log("aborted-turn growth callers: patched (4)");
} else if (abortGrowthCalls === 0 && abortGrowthCallsWithSource === 4) {
  console.log("aborted-turn growth callers: already patched (4)");
} else {
  console.log("aborted-turn growth callers: official caller count changed; retaining official implementation");
}
// ── 19. no upstream circuit breaker ────────────────────────────────────────
// The proxy counted pre-response failures per upstream host and, after three,
// stopped contacting that host for a minute: every request then failed with
// "503 acp-proxy failure: connect-timeout <host> (circuit open, next probe +46s)"
// before a socket was opened, and a half-open probe let exactly one real request
// through. dsh already retries with its own backoff and cap, so this was a
// second, invisible retry policy; its only visible effects were that wording and
// a red banner (B20) nobody could dismiss. Requests fail normally now, and dsh's
// retry policy decides what happens next. What stays: classifyUpstreamFailure,
// isFailFastUpstreamKind (the outbound replay ladder shares it), the alert
// ledger (diagnostics only) and the English hints.
const cutSpan = (label, from, to, insert = "") => {
  const start = text.indexOf(from);
  const end = start < 0 ? -1 : text.indexOf(to, start + from.length);
  if (start < 0 || end < 0) { console.log(label + ': skipped (official build changed this range)'); return; }
  text = text.slice(0, start) + insert + text.slice(end);
  changed = true;
};
if (splitMode) {
  // 0.1.219 keeps the alert ledger before the circuit module and self-healing
  // after it. Neither belongs to the circuit; preserve both and remove the
  // circuit's complete private implementation, including its health report.
  if (text.includes("var CIRCUIT_OPEN_AFTER=3;")) {
    const start = text.indexOf("var CIRCUIT_OPEN_AFTER=3;");
    const end = text.indexOf("var SELF_HEAL_WINDOW=5;", start);
    if (end <= start || text.slice(start, end).includes(splitBoundary)) throw new Error("upstream circuit: split module boundary changed");
    text = text.slice(0, start) + text.slice(end);
    changed = true;
  }
  for (const [from, to] of [
    ["const circuitBlock=upstreamCircuitBlockReason(upstreamUrl);", "const throttleModel=throttleModelHint??"],
    ["const openCircuits=getOpenUpstreamCircuits();", "const throttleHolds=activeThrottleHolds();"],
    ['if(req.method==="GET"&&req.url==="/__bili/upstreams"){', 'if(req.method==="GET"&&(req.url==="/__bili/sessions"||'],
  ]) {
    if (!text.includes(from)) continue;
    const start = text.indexOf(from), end = text.indexOf(to, start);
    if (end <= start || text.slice(start, end).includes(splitBoundary)) throw new Error("upstream circuit: split caller boundary changed");
    text = text.slice(0, start) + text.slice(end);
    changed = true;
  }
  for (const call of [
    "recordUpstreamCircuitSuccess(upstreamUrl)",
    "recordUpstreamCircuitFailure(upstreamUrl,error,proxyUrl!==void 0,failure.message,skippedProxy);",
  ]) {
    if (text.includes(call)) {
      text = text.replaceAll(call, "");
      changed = true;
    }
  }
  // Shared chunks expose named bindings. Remove their import/export entries as
  // well, otherwise ESM linking fails even when no runtime call remains.
  const circuitBindings = new Set(["upstreamCircuitBlockReason", "upstreamCircuitLastFailureKind", "upstreamCircuitSkippedProxy",
    "noteCircuitFailFastLog", "upstreamCircuitRetryAfterSeconds", "recordUpstreamCircuitFailure", "recordUpstreamCircuitSuccess", "getUpstreamHealthReport"]);
  const linked = text.replace(/(import|export)\{([^{}]+)\}/g, (whole, kind, names) => {
    const kept = names.split(",").filter(name => !circuitBindings.has(name.trim()));
    return kept.length === names.split(",").length ? whole : kind + "{" + kept.join(",") + "}";
  });
  changed ||= linked !== text;
  text = linked;
  for (const binding of circuitBindings) {
    if (text.includes(binding)) throw new Error("upstream circuit: unhandled split reference " + binding);
  }
}
const circuitGone = !text.includes("function upstreamCircuitBlockReason(url,now=Date.now())") && !text.includes("/__bili/upstreams");
if (circuitGone) {
  console.log("upstream circuit: already removed");
} else {
  cutSpan("upstream circuit", "var CIRCUIT_OPEN_AFTER=3;", "function truncateAtBoundary(s3,max){");
  cutSpan("upstream circuit", "function recordUpstreamCircuitFailure(url,error,viaProxy,detail){", "init_logger();init_knobs();");
  cutSpan("upstream circuit", "const circuitBlock=upstreamCircuitBlockReason(upstreamUrl);", "const throttleModel=throttleModelHint??");
  cutSpan("upstream circuit", "const openCircuits=getOpenUpstreamCircuits();", "const throttleHolds=activeThrottleHolds();");
  cutSpan("upstream circuit", 'if(req.method==="GET"&&req.url==="/__bili/upstreams"){', 'if(req.method==="GET"&&(req.url==="/__bili/sessions"||');
  replaceOnce("upstream circuit", "clearUpstreamAlertsForHost(upstreamUrl);recordUpstreamCircuitSuccess(upstreamUrl)", "clearUpstreamAlertsForHost(upstreamUrl)");
  replaceOnce("upstream circuit", "recordUpstreamCircuitFailure(upstreamUrl,error,proxyUrl!==void 0,failure.message);", "");
  console.log("upstream circuit: removed");
}

// ── 21. upstream failures read in Chinese ──────────────────────────────────
// dsh prints the error field of a proxy 5xx straight into the transcript, so a
// failed request used to read "acp-proxy failure: connect-timeout ETIMEDOUT
// <host> (circuit open, next probe +46s)": internal vocabulary, and since patch
// 19 describing a mechanism that no longer exists at all. The in-band stream
// errors have the same problem. Everything the reader can see is one Chinese
// sentence now; the English diagnostic stays in detail, in upstreamFailure and
// in the log.
const ZH = escapedCopy;
const FAIL_LABELS_ZH = {
  "client-abort": "：请求被本机取消了",
  "upstream-timeout": "响应超时，一直等不到数据",
  "upstream-headers-timeout": "迟迟没有返回第一个字节",
  "proxy-reset": "连接被中间代理掐断",
  "upstream-reset": "连接被上游掐断",
  "connect-refused": "拒绝连接",
  "connect-timeout": "连接超时，三次握手没有完成",
  "upstream-unreachable": "网络不可达",
  dns: "域名解析失败",
  tls: "TLS 握手失败",
  unknown: "连接失败"
};
const ZH_FAILURE_FN = [
  "function __biliFailureTextZh(msg,uf){",
  'const kind=uf&&typeof uf.kind==="string"?uf.kind:void 0;',
  'const host=uf&&typeof uf.host==="string"&&uf.host.length>0?uf.host:void 0;',
  'const code=uf&&typeof uf.code==="string"&&uf.code.length>0?uf.code:"";',
  'const who=host!==void 0?host:"' + ZH("上游端点") + '";',
  'if(msg.indexOf("exceeds")>=0)return"' + ZH("请求体太大：bili 已经压过一遍，仍然超过这个端点允许的上限") + '";',
  'if(uf===void 0)return"' + ZH("bili 代理请求失败，详情见日志") + '";',
  "const labels=" + asciiJson(FAIL_LABELS_ZH) + ";",
  'const known=kind!==void 0&&typeof labels[kind]==="string";',
  'if(kind==="client-abort")return who+labels[kind];',
  'const tail=code!==""?" ["+code+"]":"";',
  'if(!known)return who+"' + ZH(" 请求失败") + '"+tail+"' + ZH("——dsh 会自动重试") + '";',
  'return who+" "+labels[kind]+tail+"' + ZH("——dsh 会自动重试") + '"}',
].join("");

// A tunnel call is not proof that the formatter helper exists. Keep the helper
// next to buildProxyFailureResponse and explicitly link it to split callers.
if (!text.includes("function __biliFailureTextZh(")) {
  replaceOnce("upstream failure text helper", "function buildProxyFailureResponse(", ZH_FAILURE_FN + "function buildProxyFailureResponse(");
}
editFunction("upstream failure text formatter", "buildProxyFailureResponse", body => {
  const signature = body.match(/^function buildProxyFailureResponse\(msg,(err\d*)\)\{/);
  const status = body.indexOf("let status;const headers=");
  if (!signature || status < 0) throw new Error("upstream failure text: formatter signature changed");
  return signature[0] + "const uf=upstreamFailureOf(" + signature[1] + ");const errorField=__biliFailureTextZh(msg,uf);" + body.slice(status);
});
if (splitMode) {
  const linked = text.replace(/(import|export)\{([^{}]+)\}/g, (whole, kind, names) => {
    const bindings = names.split(",");
    if (!bindings.includes("buildProxyFailureResponse") || bindings.includes("__biliFailureTextZh")) return whole;
    bindings.splice(bindings.indexOf("buildProxyFailureResponse"), 0, "__biliFailureTextZh");
    return kind + "{" + bindings.join(",") + "}";
  });
  changed ||= linked !== text;
  text = linked;
}
{
  replaceOnce("upstream failure text", '}else if(uf&&uf.circuitOpen===true){status=503;if(typeof uf.retryAfterSeconds==="number")headers["retry-after"]=String(Math.max(1,Math.ceil(uf.retryAfterSeconds)))}else{status=502}', "}else{status=502}");
  replaceOnce("upstream failure text", 'if(uf&&uf.circuitOpen===true)diag.circuitOpen=true;if(uf&&typeof uf.retryAfterSeconds==="number")diag.retryAfterSeconds=uf.retryAfterSeconds;', "");
  cutSpan("upstream failure text", "var TRANSPORT_FAILURE_LABELS={", ";function activeAbsorbToolName(", "var TRANSPORT_FAILURE_LABELS=" + asciiJson(FAIL_LABELS_ZH));
  const noteZh = 'const note=committedTokens>0?`' + ZH("已压缩并提交（约省 ") + '${committedTokens.toLocaleString("en-US")} tokens' + '${committedBlocks>0?`' + ZH("，共 ") + '${committedBlocks}' + ZH(" 块") + '`:' + '""}' + ZH("）；") + '`:absorbed?"' + ZH("上下文已提交，继续。 ") + '":"";';
  cutSpan("upstream failure text", "const note=committedTokens>0?", "const msg=", noteZh);
  replaceOnce("upstream failure text", "the follow-up request to the model failed (${TRANSPORT_FAILURE_LABELS[kind]}) before any response \\u2014 your context is intact, resend your last message to continue", ZH("发给模型的后续请求失败了（") + "${TRANSPORT_FAILURE_LABELS[kind]}" + ZH("）；还没有收到任何响应，上下文没有被破坏，重发上一条消息即可继续"));
  replaceOnce("upstream failure text", 'adapter.emitError(`upstream error ${e.status}${suffix}: ${e.body.slice(0,200)}`)', 'adapter.emitError(`' + ZH("上游返回错误 ") + '${e.status}${suffix}' + ZH("：") + '${e.body.slice(0,200)}`)');
  replaceOnce("upstream failure text", 'adapter.emitError(`upstream error ${respResult.response.status}: empty response body`)', 'adapter.emitError(`' + ZH("上游返回错误 ") + '${respResult.response.status}' + ZH("：响应体为空") + '`)');
  replaceOnce("upstream failure text", 'const detail=streamError!==void 0?`upstream stream error: ${streamError}`:"no completion event";', 'const detail=streamError!==void 0?`' + ZH("上游流错误：") + '${streamError}`:"' + ZH("没有收到结束事件") + '";');
  replaceOnce("upstream failure text", 'const msg=`upstream stream truncated (${detail}; round ${round}, ${partialText} text chars + ${partialReasoning} reasoning chars received)`', 'const msg=`' + ZH("上游响应中断（") + '${detail}' + ZH("；第 ") + '${round}' + ZH(" 轮，已收到 ") + '${partialText}' + ZH(" 字正文、") + '${partialReasoning}' + ZH(" 字推理）") + '`');
  replaceOnce("upstream failure text", '"upstream stream ended before a completion event; this turn may be incomplete"', '"' + ZH("上游在结束事件之前就断流了，这一轮可能不完整") + '"');
  replaceOnce("upstream failure text", "[ACP] stream error: ${message}", "[ACP] " + ZH("流错误：") + "${message}");
  console.log("upstream failure text: translated");
}
// 22. Recover a degraded snapshot once, before judging the rebuilt payload.
// B21 also covers every preflight response, including committed streams.
const PREFLIGHT_BLOCK = readFileSync(join(here, "patches", "preflight.block.js"), "utf8").trimEnd();
cardUpsert("preflight helpers", "// <bili-preflight begin>", "// <bili-preflight end>",
  escapedCopy(PREFLIGHT_BLOCK).replace(/\\u000A/g, "\n"), "function emitPreflightError(", false);
const PREFLIGHT_ENTRY = "async function preflightCompressIfNeeded(prepared,runPrepare,req,inboundBody,res,opts,core,config,configuredWindow,model,resolvedNativeWindow,windowShrinkReason,route,affinity,anonymous,log2,instanceId,v1Meta){";
const PREFLIGHT_RECOVERED = PREFLIGHT_ENTRY + 'prepared=await __biliRecoverSnapshot(prepared,runPrepare,res,log2);if(prepared===null)return{failFast:true,status:0,message:"snapshot recovery aborted",retryable:false,respond:false};';
const PREFLIGHT_HTTP_OLD = 'if(res.headersSent){if(prepared.stream){emitPreflightError(res,prepared.commandcode?"commandcode":prepared.protocol,{message:outcome.message,retryable:outcome.retryable},m2=>log2("warn",m2))}else{try{res.end(JSON.stringify({error:{type:"server_error",code:"preflight_compress_failed",message:outcome.message,retryable:outcome.retryable}}))}catch{}}}else{res.writeHead(outcome.status,{"content-type":"application/json",...outcome.status===503?{"retry-after":"30"}:{}});res.end(JSON.stringify({error:{type:"server_error",code:"preflight_compress_failed",message:outcome.message,retryable:outcome.retryable}}))}';
const PREFLIGHT_HTTP_NEW = 'if(res.headersSent&&prepared.stream){emitPreflightError(res,prepared.commandcode?"commandcode":prepared.protocol,outcome,m2=>log2("warn",m2))}else{__biliReplyPreflight(res,outcome)}';
const splitPreflightHttp = PREFLIGHT_HTTP_OLD.replaceAll('m2=>log2("warn",m2)', 'm=>log2("warn",m)');
if (text.includes(splitPreflightHttp)) replaceOnce("split preflight HTTP response", splitPreflightHttp, PREFLIGHT_HTTP_NEW);
const preflightFailureVar = text.includes('const f=result.failure;') ? "f" : "f2";
if (preflightFailureVar === "f") {
  text = text.replaceAll('(f2===void 0||f2.kind==="exhausted"&&!f2.deterministic)&&__biliSnapshotRetryable(prepared)', '(f===void 0||f.kind==="exhausted"&&!f.deterministic)&&__biliSnapshotRetryable(prepared)');
  if (text.includes('const status=f?.kind==="upstream"&&f.status===429?503:502;')) replaceOnce("preflight split status", 'const status=f?.kind==="upstream"&&f.status===429?503:502;', 'const status=502;');
}
const snapshotRetry = `retryable||status===502&&imageTokens+overheadEstimate<limit&&(${preflightFailureVar}===void 0||${preflightFailureVar}.kind==="exhausted"&&!${preflightFailureVar}.deterministic)&&__biliSnapshotRetryable(prepared)`;
if (splitMode && text.includes('const ff=failFast(status,ffDetail,retryable,')) {
  replaceOnce("snapshot retry classification from official", 'const ff=failFast(status,ffDetail,retryable,', `const ff=failFast(status,ffDetail,${snapshotRetry},`);
}
const PREFLIGHT_EDITS = [
  ["snapshot recovery entry", PREFLIGHT_ENTRY, PREFLIGHT_RECOVERED],
  ["snapshot retry classification",
    'const ff=failFast(status,ffDetail,retryable||status===502&&imageTokens+overheadEstimate<limit&&__biliSnapshotRetryable(prepared),',
    `const ff=failFast(status,ffDetail,retryable||status===502&&imageTokens+overheadEstimate<limit&&(${preflightFailureVar}===void 0||${preflightFailureVar}.kind==="exhausted"&&!${preflightFailureVar}.deterministic)&&__biliSnapshotRetryable(prepared),`],
  // The local 413 arm is upstream's now: 8cdad29 refuses only against a proven
  // upstream wall (statedWall>0, "estimate-based refusals are gone") and forwards
  // otherwise for the provider to arbitrate (#7537). B19/B21 still own the other
  // half of this expression: a preflight 429 must not surface as 503 with retry-after.
  ["preflight status",
    'const status=f2?.kind==="upstream"&&f2.status===429?503:502;',
    'const status=502;'],
  ["preflight HTTP response", PREFLIGHT_HTTP_OLD, PREFLIGHT_HTTP_NEW],
  ["preflight stream error",
    'function emitPreflightError(res,protocol,error,log2){const err2={type:"server_error",code:"preflight_compress_failed",message:error.message,retryable:error.retryable};',
    'function emitPreflightError(res,protocol,error,log2){const err2=__biliPreflightError(error);'],
  ["preflight responses stream metadata",
    '{type:"error",code:err2.code,message:err2.message}',
    '{type:"error",code:err2.code,message:err2.message,retryable:err2.retryable,detail:err2.detail}'],
  ["preflight google stream metadata",
    '{error:{code:error.retryable?503:500,message:error.message,status:error.retryable?"UNAVAILABLE":"INTERNAL"}}',
    '{error:{code:error.status===413?413:502,message:err2.message,status:err2.retryable?"UNAVAILABLE":"INTERNAL",retryable:err2.retryable,detail:err2.detail}}'],
  ["preflight anthropic stream metadata",
    '{type:"error",error:{type:"server_error",code:err2.code,message:err2.message}}',
    '{type:"error",error:err2}'],
  ["decoded request backpressure",
    'log2("warn","503: large decoded request budget is busy");res.writeHead(503,{"content-type":"application/json","retry-after":"1"});res.end(JSON.stringify({error:{type:"request_body_busy",stage:"decode",message:err2.message}}));',
    'log2("warn","502: large decoded request budget is busy");res.writeHead(502,{"content-type":"application/json"});res.end(JSON.stringify({error:{type:"request_body_busy",stage:"decode",message:"' + ZH("请求处理资源暂时繁忙，DSH 会自动重试。") + '",detail:err2.message,retryable:true}}));'],
];
for (const [label, old, next] of PREFLIGHT_EDITS) {
  if (text.includes(next)) continue;
  const splitOld = label === "decoded request backpressure" ? old.replaceAll("err2.message", "err.message") : old;
  const splitNext = label === "decoded request backpressure" ? next.replaceAll("err2.message", "err.message") : next;
  if (text.includes(splitNext)) continue;
  replaceOnce(label, text.includes(old) ? old : splitOld, text.includes(old) ? next : splitNext);
}
console.log("preflight recovery and errors: patched");
// Applying existing blocks can make the kernel view fit without creating a new
// summary. Rebuild the wire payload in that case too, and judge the rebuilt
// messages rather than trusting the inner fit or the stale raw preparation.
editFunction("preflight existing-block rebuild", "preflightCompressIfNeeded", body => {
  let next = editInside("zero-fold rebuild", body,
    'if(result.compressedRanges>0){const rebuilt=pendingRebuild??await runPrepare();if(pendingRebuild===void 0){session.stats.requests-=1}pendingRebuild=void 0;outbound=rebuilt;',
    'if(result.compressedRanges>0||result.fitsWindow&&!payloadFitsWindow){let rebuilt=pendingRebuild;if(rebuilt===void 0){const requests=session.stats.requests;try{rebuilt=await runPrepare()}finally{if(session.stats.requests!==requests){session.stats.requests=requests;markDirty(session)}}}pendingRebuild=void 0;if(rebuilt.failFast)return rebuilt;outbound=rebuilt;');
  // The corrective probe is another prepare replay, including its queued save.
  next = editInside("corrective probe replay", next,
    'const probe=await runPrepare();session.stats.requests-=1;pendingRebuild=probe;',
    'let probe;const requests=session.stats.requests;try{probe=await runPrepare()}finally{if(session.stats.requests!==requests){session.stats.requests=requests;markDirty(session)}}if(probe.failFast)return probe;pendingRebuild=probe;');
  const oldFit = 'fits=unknownBaseline&&result.compressedRanges>0?result.fitsWindow:(unknownBaseline?estimateCoreMessagesUpper(rebuiltMsgs)+overheadEstimate+imageTokens:rebuiltCalibrated)<limit;';
  const newFit = oldFit.replace('+imageTokens:', '+rebuiltImageTokens:');
  if (next.includes(oldFit)) next = editInside("zero-fold rebuilt image reserve migration", next, oldFit, newFit);
  next = editInside("zero-fold fit proof", next,
    'fits=unknownBaseline?result.fitsWindow:rebuiltCalibrated<limit;', newFit);
  return editInside("zero-fold rebuild log", next,
    'log2("info",`[${session.id}] preflight compressed ${result.compressedRanges} range(s),',
    'if(result.compressedRanges===0)log2("info",`[${session.id}] preflight refreshed existing snapshot (~${foldedCalibratedSize}/${limit}) without new folds`);else log2("info",`[${session.id}] preflight compressed ${result.compressedRanges} range(s),');
});

const SNAPSHOT_BEGIN_OLD = 'function maybeSnapshotView(session,clientMsgs,deps){';
const SNAPSHOT_BEGIN_NEW = SNAPSHOT_BEGIN_OLD + '__biliBeginSnapshotTurn(session,clientMsgs,deps);';
if (!text.includes(SNAPSHOT_BEGIN_NEW)) replaceOnce("fresh snapshot attempt", SNAPSHOT_BEGIN_OLD, SNAPSHOT_BEGIN_NEW);
const SNAPSHOT_CORE_OLD = 'const turn=core.processTurn({messages:renderMsgs';
const SNAPSHOT_CORE_NEW = 'const turn=__biliSnapshotAwareTurn(session,core,{messages:renderMsgs';
if (!text.includes(SNAPSHOT_CORE_NEW)) {
  if (text.split(SNAPSHOT_CORE_OLD).length - 1 !== 4) { console.log("snapshot turn guard: official protocol prepare count changed"); }
  text = text.split(SNAPSHOT_CORE_OLD).join(SNAPSHOT_CORE_NEW);
  changed = true;
}
console.log("snapshot transient miss preserves refs, timestamps and blocks: patched");
for (const name of ["prepareOpenai", "prepareAnthropic", "prepareGoogle", "prepareResponses"]) {
  editFunction("deferred snapshot post-processing " + name, name, body => {
    let next = body;
    if (name !== "prepareResponses") {
      next = editInside(name + " rewrite gate", next, 'const rewrite=detectUnannouncedHistoryRewrite(',
        'const rewrite=turn.__biliSnapshotDeferred?{churnExplained:false,detected:false}:detectUnannouncedHistoryRewrite(');
    }
    next = editInside(name + " archive gate", next,
      'applyCompactionArchive(session,activeBefore,new Set(msgs.map(m2=>m2.id)),log2)',
      'if(!turn.__biliSnapshotDeferred)applyCompactionArchive(session,activeBefore,new Set(msgs.map(m2=>m2.id)),log2)');
    return editInside(name + " orphan gate", next, 'reapOrphansLogged(session,msgs,log2,sessionId)',
      'if(!turn.__biliSnapshotDeferred)reapOrphansLogged(session,msgs,log2,sessionId)');
  });
}
editFunction("deferred snapshot diagnostic count", "recordNudgeObservation", body => editInside("deferred observation", body,
  'surfaceOff){const now=Date.now();', 'surfaceOff){if(turn.__biliSnapshotDeferred)return null;const now=Date.now();'));

// B21 applies at every error sink, including loop-originated failures and the
// HTTP-to-WebSocket conversion. Original diagnostics ride a separate field.
const STREAM_BLOCK = readFileSync(join(here, "patches", "stream-errors.block.js"), "utf8").trimEnd();
if (/[^\x00-\x7e]/.test(STREAM_BLOCK)) throw new Error("stream errors must use ASCII escapes");
const shippedStreamFunction = name => uniqueBlockSpan(STREAM_BLOCK, name, "function " + name + "(", { expression:true }).block;
if (!text.includes("function __biliStreamErrorInfo(")) {
  replaceOnce("stream error information", "function nativeErrorChunk(", shippedStreamFunction("__biliStreamErrorInfo") + "\nfunction nativeErrorChunk(");
}
for (const name of ["nativeErrorChunk", "emitStreamError"]) {
  editFunction("Chinese " + name, name, () => shippedStreamFunction(name));
}
editFunction("completion diagnostic metadata", "legacyCompletionChunk", body => {
  body = body.replace(/^function legacyCompletionChunk\(protocol,visible,(state\d*)\)\{/, "function legacyCompletionChunk(protocol,visible,$1,detail){");
  body = editInside("completion openai detail", body, '{choices:[{index:0,delta:{content:visible},finish_reason:null}]}', '{detail,choices:[{index:0,delta:{content:visible},finish_reason:null}]}');
  body = body.replace(/\{type:"response.output_text.delta",item_id:itemId,output_index:(oi\d*),content_index:0,delta:visible\}/, '{type:"response.output_text.delta",item_id:itemId,output_index:$1,content_index:0,delta:visible,detail}');
  body = editInside("completion google detail", body, '{error:{code:500,message:visible,status:"INTERNAL"}}', '{error:{code:502,message:visible,status:"INTERNAL",detail}}');
  body = editInside("completion commandcode detail", body, '{type:"error",error:"acp_proxy_error",message:visible}', '{type:"error",error:"acp_proxy_error",message:visible,detail}');
  return editInside("completion anthropic detail", body, '{type:"content_block_delta",index:blockIndex,delta:{type:"text_delta",text:visible}}', '{type:"content_block_delta",index:blockIndex,delta:{type:"text_delta",text:visible},detail}');
});
editFunction("split preflight stream metadata", "emitPreflightError", body => {
  const local = body.match(/\{const (err\d*)=/)?.[1];
  if (!local) throw new Error("preflight error response: local error binding changed");
  const start = body.indexOf("=", body.indexOf("{const ")) + 1;
  const end = body.indexOf(";", start);
  body = body.slice(0, start) + "__biliPreflightError(error)" + body.slice(end);
  body = body.replace(/\berr2\./g, local + ".");
  body = body.replace(`{type:"error",code:${local}.code,message:${local}.message}`, `{type:"error",code:${local}.code,message:${local}.message,retryable:${local}.retryable,detail:${local}.detail}`);
  body = body.replace(`{type:"error",error:{type:"server_error",code:${local}.code,message:${local}.message}}`, `{type:"error",error:${local}}`);
  body = body.replace(`{type:"error",error:"acp_proxy_error",message:${local}.message}`, `{type:"error",error:"acp_proxy_error",message:${local}.message,retryable:${local}.retryable,detail:${local}.detail}`);
  return body;
});
editFunction("truncation google status", "emitUpstreamTruncation", body => editInside("truncation status", body,
  'code:503,message,status:"UNAVAILABLE"', 'code:502,message,status:"INTERNAL"'));

for (const name of ["createOpenaiAdapter", "createAnthropicAdapter", "createResponsesAdapter", "createGoogleAdapter", "createCommandcodeAdapter"]) {
  editFunction("loop error information " + name, name, body => {
    body = editInside(name + " error entry", body, 'emitError(message){', 'emitError(message){const __biliError=__biliStreamErrorInfo(message);');
    if (name === "createOpenaiAdapter" || name === "createAnthropicAdapter") {
      body = editInside(name + " native error", body, 'message:`[acp-proxy: ${message}]`', 'message:__biliError.message,detail:__biliError.detail');
      const old = name === "createOpenaiAdapter" ? 'buildContent(`\n[acp-proxy: ${message}]\n`)' : 'buildTextBlock(clientIndex++,`\n[acp-proxy: ${message}]\n`)';
      const next = name === "createOpenaiAdapter" ? 'buildContent(`\n${__biliError.message}\n`)' : 'buildTextBlock(clientIndex++,`\n${__biliError.message}\n`)';
      body = editInside(name + " completion text", body, old, next);
      // Completion compatibility retains its established lifecycle, with the
      // detail on its content frame. It must never spill into the text itself.
      const completionFrame = name === "createOpenaiAdapter"
        ? 'return Buffer.concat([buildContent(`\n${__biliError.message}\n`),buildFinish("stop",null),Buffer.from("data: [DONE]\\n\\n","utf8")])'
        : 'parts.push(buildTextBlock(clientIndex++,`\n${__biliError.message}\n`));parts.push(buildTerminal("end_turn",0,0,0))';
      const tagged = name === "createOpenaiAdapter"
        ? 'const __biliContent=buildContent(`\n${__biliError.message}\n`);return Buffer.concat([Buffer.from(__biliContent.toString("utf8").replace(/data: (\\{[^\\n]+\\})/g,(_,j)=>"data: "+JSON.stringify({...JSON.parse(j),detail:__biliError.detail})),"utf8"),buildFinish("stop",null),Buffer.from("data: [DONE]\\n\\n","utf8")])'
        : 'const __biliContent=buildTextBlock(clientIndex++,`\n${__biliError.message}\n`);parts.push(Buffer.from(__biliContent.toString("utf8").replace(/data: (\\{[^\\n]+\\})/g,(_,j)=>"data: "+JSON.stringify({...JSON.parse(j),detail:__biliError.detail})),"utf8"));parts.push(buildTerminal("end_turn",0,0,0))';
      body = editInside(name + " completion metadata", body, completionFrame, tagged);
    } else if (name === "createResponsesAdapter") {
      body = editInside(name + " native error", body, 'error:{code:"server_error",message}', 'error:{code:"server_error",...__biliError}');
      body = editInside(name + " missing response", body, 'error:{code:"server_error",message:"upstream returned no response"}', 'error:{code:"server_error",...__biliStreamErrorInfo("upstream returned no response")}');
    } else if (name === "createGoogleAdapter") {
      body = editInside(name + " native error", body, '{error:{code:500,message,status:"INTERNAL"}}', '{error:{code:500,...__biliError,status:"INTERNAL"}}');
    } else {
      body = editInside(name + " native error", body, '{type:"error",error:"acp_proxy_error",message}', '{type:"error",error:"acp_proxy_error",...__biliError}');
    }
    return body;
  });
}
const WS_NO_TERMINAL = 'errorFrame("incomplete_response","Responses exchange ended without a terminal event",status)';
const WS_NO_TERMINAL_NEW = 'JSON.stringify({type:"error",status,error:{code:"incomplete_response",...__biliStreamErrorInfo("Responses exchange ended without a terminal event")}})';
if (!text.includes(WS_NO_TERMINAL_NEW)) replaceOnce("WS incomplete response", WS_NO_TERMINAL, WS_NO_TERMINAL_NEW);
const WS_DETAIL_OLD = 'message:detailText!==""&&detailText!==rawError?`${rawError}: ${detailText}`:rawError';
const WS_DETAIL_NEW = 'message:rawError,...detailText!==""?{detail:detailText}:{}';
if (!text.includes(WS_DETAIL_NEW)) replaceOnce("WS separate diagnostic", WS_DETAIL_OLD, WS_DETAIL_NEW);
const WS_EMPTY_OLD = '{code:"incomplete_response",message:"Responses exchange ended without a terminal event"}';
const WS_EMPTY_NEW = '{code:"incomplete_response",...__biliStreamErrorInfo("Responses exchange ended without a terminal event")}';
if (!text.includes(WS_EMPTY_NEW)) replaceOnce("WS empty response", WS_EMPTY_OLD, WS_EMPTY_NEW);
editFunction("WS local admission and transport errors", "errorFrame", body => editInside("WS local error information", body,
  'function errorFrame(code,message,status=400){return JSON.stringify({type:"error",status,error:{type:"invalid_request_error",code,message}})}',
  'function errorFrame(code,message,status=400){const info=status===413||status>=500?__biliStreamErrorInfo(message):{message};return JSON.stringify({type:"error",status,error:{type:"invalid_request_error",code,...info}})}'));
console.log("Chinese stream, loop and WS error sinks: patched");

// A retry reuses a fresh plaintext body. A prior attempt may have written its
// compressed header onto the shared object, so recover the plaintext headers
// before the transform runs; the signature still covers the actual bytes.
const RETRY_OLD = 'const finalizeEgress=async variant=>{const transformed=await runEgress(variant,"retry",headers);applyResign(headers,transformed);return v1Wrap(transformed)};';
const RETRY_NEW = 'const finalizeEgress=async variant=>{headers=__biliPlaintextHeaders(headers);const transformed=await runEgress(variant,"retry",headers);applyResign(headers,transformed);return v1Wrap(transformed)};';
const RETRY_RESTORED = 'const finalizeEgress=async variant=>{headers=__biliPlaintextHeaders(headers);const transformed=__biliRestoreHostOffloads(await runEgress(variant,"retry",headers),prepared,log2);applyResign(headers,transformed);return v1Wrap(transformed)};';
if (!text.includes(RETRY_NEW) && !text.includes(RETRY_RESTORED)) replaceOnce("retry plaintext header ownership", RETRY_OLD, RETRY_NEW);
// #5998 drops unsigned thinking after the original sign site. Move that step
// ahead of shed/transforms/finalization so the signature covers actual bytes.
const THINKING_START = 'if(prepared&&!prepared.sidePassthrough&&prepared.protocol==="anthropic"&&req.method!=="GET"&&req.method!=="HEAD"&&typeof wireBody==="string"&&thinkingPostureIsStrict(prepared.session)){';
const THINKING_DEST = 'if(prepared&&!prepared.sidePassthrough&&prepared.protocol&&req.method!=="GET"&&req.method!=="HEAD"&&typeof wireBody==="string"){';
const THINKING_MARK = '// <bili-thinking-before-egress>\n';
if (!text.includes(THINKING_MARK)) {
  const at = text.indexOf(THINKING_START);
  if (at >= 0) {
    const moving = uniqueBlockSpan(text, "strict thinking placement", THINKING_START).block;
    replaceOnce("strict thinking remove late scrub", moving, "");
    const guarded = editInside("strict thinking provenance", moving, 'wireBody=dropped.body;log2(', 'wireBody=dropped.body;outboundCopyRewritten=true;invalidateSeparatorOwnership();log2(');
    replaceOnce("strict thinking before egress", THINKING_DEST, THINKING_MARK + guarded + THINKING_DEST);
  } else console.log("strict thinking before egress: official implementation retained");
}
console.log("retry plaintext header ownership: patched");

editFunction("additional forward send context", "forwardCaptured", body => {
  let next = body;
  next = editInside("mutable forward header ownership", next,
    'const{upstreamUrl,headers,proxyUrl,skippedProxy}=buildForwardTarget(req,opts,route,affinity,prepared!==null?instanceId:void 0);',
    'const{upstreamUrl,headers:initialForwardHeaders,proxyUrl,skippedProxy}=buildForwardTarget(req,opts,route,affinity,prepared!==null?instanceId:void 0);let headers=initialForwardHeaders;');
  if (!next.includes('body:await finalizeEgress(shrunkWire),headers')) {
    let count = 0;
    next = next.replace(/\{\.\.\.init,body:await finalizeEgress\(([^()]*)\)\}/g, (_, variant) => {
      count++;
      return '{...init,body:await finalizeEgress(' + variant + '),headers}';
    });
    if (count !== 6) { console.log("recovery headers: official send count changed; retaining official implementation"); return body; }
  }
  const oldHeaders = 'reqHeaders:buildForwardHeaders(headers),resign:applyResign';
  const newHeaders = 'reqHeaders:__biliPlaintextHeaders(headers,buildForwardHeaders(headers)),resign:applyResign';
  if (!next.includes(newHeaders)) {
    if (next.split(oldHeaders).length - 1 !== 8) { console.log("aux forward headers: official send count changed"); return next; }
    next = next.split(oldHeaders).join(newHeaders);
  }
  for (const name of ["reqHeaders", "requestHeaders", "anthropicReqHeaders"]) {
    next = editInside("loop header projection " + name, next, 'const ' + name + '=buildForwardHeaders(headers);',
      'const ' + name + '=__biliPlaintextHeaders(headers,buildForwardHeaders(headers));');
    next = editInside("loop egress actual headers " + name, next, 'egress:b2=>runEgress(b2,"loop",' + name + ')',
      'egress:(b2,h)=>runEgress(b2,"loop",h??' + name + ')');
  }
  return next;
});

// Every loop round is new plaintext. A prior round's compressed header belongs
// to its buffer only; transform and signature hooks use this round's copy.
const LOOP_HEADERS_OLD = 'let wireBodyStr=scrubLoneSurrogateEscapesOnJson(JSON.stringify(wireObj));let wireShedRewrote=false;';
const LOOP_HEADERS_NEW = 'requestOptions.headers=__biliPlaintextHeaders(requestOptions.headers);let wireBodyStr=scrubLoneSurrogateEscapesOnJson(JSON.stringify(wireObj));let wireShedRewrote=false;';
if (!text.includes(LOOP_HEADERS_NEW)) replaceOnce("loop plaintext headers", LOOP_HEADERS_OLD, LOOP_HEADERS_NEW);
const LOOP_TRANSFORM_OLD = 'requestOptions.egress(wireBodyStr)';
const LOOP_TRANSFORM_NEW = 'requestOptions.egress(wireBodyStr,requestOptions.headers)';
if (!text.includes(LOOP_TRANSFORM_NEW)) replaceOnce("loop transform header copy", LOOP_TRANSFORM_OLD, LOOP_TRANSFORM_NEW);
console.log("auxiliary plaintext header ownership: patched");

// Preserve the 413/code/stage contract while keeping English fuse diagnostics
// separate from the model-visible Chinese message.
editFunction("forward local errors", "forwardCaptured", body => {
  let next = body;
  // 8cdad29 dropped the fuseMessage arm (#7537: only evidence-based size refusals
  // survived), so only the two remaining forward 413 sites take the Chinese text.
  for (const [value, count] of [["err2.message", 1], ["countMessage", 1]]) {
    const old = 'stage:"forward",message:' + value;
    const replacement = 'stage:"forward",message:__biliPreflightError({status:413}).message,detail:' + value;
    if (next.includes(replacement)) continue;
    if (next.split(old).length - 1 !== count) { console.log("forward 413 " + value + ": official anchor count changed"); return next; }
    next = next.split(old).join(replacement);
  }
  return next;
});

// The receive and decode catches also terminate model requests before forward.
// Keep their guard, status and stage; expose the original limit in detail only.
for (const [label, stage] of [
  ["incremental receive 413", '"receive"'],
  ["ingress receive/decode/ingest 413", 'err2 instanceof IngestBodyTooLargeError?"ingest":err2 instanceof BodyTooLargeError?"receive":"decode"'],
]) {
  const prefix = '{error:{type:"request_too_large",stage:' + stage;
  const old = prefix + ',message:err2.message}}';
  const next = prefix + ',message:__biliPreflightError({status:413}).message,detail:err2.message}}';
  const splitOld = old.replaceAll("err2", "err"), splitNext = next.replaceAll("err2", "err");
  if (!text.includes(next) && !text.includes(splitNext)) replaceOnce(label, text.includes(old) ? old : splitOld, text.includes(old) ? next : splitNext);
}
const SIDE_TOO_LARGE_OLD = 'code:"side_request_payload_too_large",message:';
const SIDE_TOO_LARGE_NEW = 'code:"side_request_payload_too_large",message:__biliPreflightError({status:413}).message,detail:';
if (!text.includes(SIDE_TOO_LARGE_NEW)) replaceOnce("side request 413", SIDE_TOO_LARGE_OLD, SIDE_TOO_LARGE_NEW);
const TUNNEL_DENIAL_OLD = 'JSON.stringify({error:verdict.message,code:"tunnel_destination_denied",detail:verdict.code})';
const TUNNEL_DENIAL_NEW = 'JSON.stringify(verdict.code==="unresolvable"?{error:__biliFailureTextZh(verdict.message,{kind:"dns",host:new URL(route.upstream).hostname}),code:"tunnel_destination_denied",detail:verdict.code,upstreamFailure:{kind:"dns",host:new URL(route.upstream).hostname,hint:verdict.message}}:{error:verdict.message,code:"tunnel_destination_denied",detail:verdict.code})';
if (!text.includes(TUNNEL_DENIAL_NEW)) replaceOnce("model tunnel DNS failure", TUNNEL_DENIAL_OLD, TUNNEL_DENIAL_NEW);

// I1: inspect only the SQLite header, without opening a database lock or
// synchronously materializing the entire database. WAL uses 2 in both bytes.
editFunction("SQLite WAL header", "dbFileIsAlreadyWal", body => {
  const upstream = /^function dbFileIsAlreadyWal\(dbPath\)\{try\{const head=readFileSync\d*\(dbPath\);return head.length>=100&&head\[18\]===0&&head\[19\]===2\}catch\{return false\}\}$/;
  const patched = 'function dbFileIsAlreadyWal(dbPath){const fs=require("node:fs");let fd;try{fd=fs.openSync(dbPath,"r");const head=Buffer.alloc(100);return fs.readSync(fd,head,0,100,0)===100&&head[18]===2&&head[19]===2}catch{return false}finally{if(fd!==void 0)try{fs.closeSync(fd)}catch{}}}';
  if (body === patched) return body;
  if (!upstream.test(body)) throw new Error("SQLite WAL header: internal anchor moved");
  return patched;
});

// ── 22. host image offloads keep the wire prefix, an upload-limit 413 folds once ──
// DSH retires images inside dsh-compaction-image-offload before the adapter opens
// a socket: the request leaves with "[image omitted to fit request image limits; ...]"
// and every provider prefix starting at that image is rebuilt, so the prompt cache
// misses on the whole tail. The bytes of the pre-offload request version are still on
// the wire of earlier requests; remembering them lets the proxy put the exact same
// text+image parts back, which keeps the prefix byte-identical without touching the
// stored history. A provider-side 413 that names an upload size limit is not a
// context overflow, so it also gets one bounded compression round before giving up.
const IMAGE_RESTORE_BLOCK = readFileSync(join(here, "patches", "image-restore.block.js"), "latin1").replace(/\s+$/, "");
const IMAGE_RESTORE_BEGIN = "// <bili-image-restore>";
const IMAGE_RESTORE_END = "// </bili-image-restore>";
if (/[^\x00-\x7e]/.test(IMAGE_RESTORE_BLOCK)) throw new Error("image restore block: non-ASCII bytes would be mangled by the latin1 write; keep them escaped");
if (text.includes(IMAGE_RESTORE_BEGIN)) {
  const start = text.indexOf(IMAGE_RESTORE_BEGIN);
  const end = text.indexOf(IMAGE_RESTORE_END);
  if (end <= start) throw new Error("image restore block: markers are out of order");
  const current = text.slice(start, end + IMAGE_RESTORE_END.length);
  if (current === IMAGE_RESTORE_BLOCK) {
    console.log("image restore block: already patched");
  } else {
    text = text.slice(0, start) + IMAGE_RESTORE_BLOCK + text.slice(end + IMAGE_RESTORE_END.length);
    changed = true;
    console.log("image restore block: updated");
  }
} else {
  replaceOnce("image restore block", FETCH_ANCHOR, IMAGE_RESTORE_BLOCK + "\n" + FETCH_ANCHOR);
  console.log("image restore block: patched");
}
const RESTORE_SEND_OLD = 'typeof wireBody==="string"){const shed=await shedEgressIfOverBudget(';
const RESTORE_SEND_NEW = 'typeof wireBody==="string"){const restoredBody=__biliRestoreHostOffloads(wireBody,prepared,log2);if(restoredBody!==wireBody){outboundCopyRewritten=true;invalidateSeparatorOwnership();wireBody=restoredBody}const shed=await shedEgressIfOverBudget(';
if (text.includes(RESTORE_SEND_NEW)) {
  console.log("image restore send: already patched");
} else if (splitMode) {
  const initial = '}}applyResign(headers,wireBody)}const wireBytes=';
  const restored = '}}if(typeof wireBody==="string"){const restoredBody=__biliRestoreHostOffloads(wireBody,prepared,log2);if(restoredBody!==wireBody){outboundCopyRewritten=true;invalidateSeparatorOwnership();wireBody=restoredBody}}applyResign(headers,wireBody)}const wireBytes=';
  if (!text.includes(restored)) {
    if (text.split(initial).length !== 2) throw new Error("image restore send: official initial egress changed");
    replaceOnce("image restore send", initial, restored);
  }
} else {
  replaceOnce("image restore send", RESTORE_SEND_OLD, RESTORE_SEND_NEW);
  console.log("image restore send: patched");
}
const RESTORE_RETRY_OLD = 'const finalizeEgress=async variant=>{headers=__biliPlaintextHeaders(headers);const transformed=await runEgress(variant,"retry",headers);applyResign(headers,transformed);return v1Wrap(transformed)};';
const RESTORE_RETRY_NEW = 'const finalizeEgress=async variant=>{headers=__biliPlaintextHeaders(headers);const transformed=__biliRestoreHostOffloads(await runEgress(variant,"retry",headers),prepared,log2);applyResign(headers,transformed);return v1Wrap(transformed)};';
if (text.includes(RESTORE_RETRY_NEW)) {
  console.log("image restore retry send: already patched");
} else {
  replaceOnce("image restore retry send", RESTORE_RETRY_OLD, RESTORE_RETRY_NEW);
  console.log("image restore retry send: patched");
}
const UPLOAD_413_ANCHOR = "else if(overflowInfo.isOverflow){";
const OVERFLOW_REFOLD_RESET_ANCHOR = "pendingForward.prepared=next.prepared;return next}:void 0;";
const OVERFLOW_REFOLD_RESET = "if(overflowRefold)overflowRefold.reset=(body,nextPrepared)=>{pendingForward.body=body;pendingForward.prepared=nextPrepared};";
if (text.includes(OVERFLOW_REFOLD_RESET)) {
  console.log("upload-limit 413 rollback hook: already patched");
} else {
  replaceOnce("upload-limit 413 rollback hook", OVERFLOW_REFOLD_RESET_ANCHOR, OVERFLOW_REFOLD_RESET_ANCHOR + OVERFLOW_REFOLD_RESET);
  console.log("upload-limit 413 rollback hook: patched");
}
const UPLOAD_413_BRANCH = [
  'else if(overflowInfo.imageCountCap===void 0&&(__biliUploadLimitReject(upstreamResult.response.status,overflowText)||(overflowInfo.isOverflow===true&&overflowInfo.window===void 0&&/request_too_large/i.test(overflowText)))&&typeof wireBody==="string"&&prepared.protocol){',
  'const uploadSession=prepared.session;upstreamResult.clearTimer();let recovered=null;const uploadOriginalBody=wireBody,uploadOriginalPrepared=prepared,uploadRequests=uploadSession.stats.requests;',
  'for(const uploadRatio of [.6,.35]){',
  'const uploadWindow=config&&Number.isFinite(config.modelContextLimit)?config.modelContextLimit:0;',
  'const uploadTarget=__biliUploadRefoldTarget(wireBody,uploadWindow,uploadSession.stats&&uploadSession.stats.lastInputTokens,uploadRatio);',
  'let uploadRefolded=null;',
  'try{uploadRefolded=await overflowRefold(uploadTarget)}catch(error){log2("warn",`[${uploadSession.id}] [upload-413] the forced compression round failed: ${error&&error.message?error.message:String(error)}`);break}',
  'if(!uploadRefolded){log2("warn",`[${uploadSession.id}] [upload-413] upstream rejected the request body as too large (HTTP 413) but a forced compression to ~${uploadTarget} tokens produced no smaller body; passing the rejection through`);break}',
  'let uploadRetried=null;',
  'try{const uploadWire=await finalizeEgress(uploadRefolded.body);uploadRetried=await fetchWithTimeout(upstreamUrl,{...init,body:uploadWire,headers},void 0,clientAbort.signal)}catch(error){log2("warn",`[${uploadSession.id}] [upload-413] re-send failed: ${error&&error.message?error.message:String(error)}`);uploadRetried=null}',
  'if(uploadRetried===null)break;',
  'if(uploadRetried.response.ok){recovered={body:uploadRefolded.body,prepared:uploadRefolded.prepared,result:uploadRetried,target:uploadTarget};break}',
  'let uploadText="";',
  'try{uploadText=uploadRetried.response.body?await readStreamToBuffer(uploadRetried.response.body).then(chunk=>chunk.toString("utf8"),()=>""):""}catch{uploadText=""}',
  'upstreamResult={response:new Response(uploadText,{status:uploadRetried.response.status,statusText:uploadRetried.response.statusText,headers:new Headers(uploadRetried.response.headers)}),clearTimer:uploadRetried.clearTimer,stopIdleTimer:uploadRetried.stopIdleTimer};',
  'if(!(uploadRetried.response.status===413&&__biliUploadLimitReject(413,uploadText)))break;',
  '}',
  'if(recovered){wireBody=recovered.body;if(recovered.prepared)prepared=recovered.prepared;upstreamResult=recovered.result;',
  'log2("info",`[${uploadSession.id}] [upload-413] upstream rejected the request body as too large (HTTP 413, not a context overflow); folded once to ~${recovered.target} tokens and re-sent within the same request, upstream accepted`)}else{',
  'if(uploadSession.stats.requests!==uploadRequests){uploadSession.stats.requests=uploadRequests;markDirty(uploadSession)}',
  'if(overflowRefold&&overflowRefold.reset)overflowRefold.reset(uploadOriginalBody,uploadOriginalPrepared)',
  '}',
  '}',
].join("");
const uploadRetryOld = 'try{uploadRetried=await fetchWithTimeout(upstreamUrl,{...init,body:await finalizeEgress(uploadRefolded.body),headers},void 0,clientAbort.signal)}catch{uploadRetried=null}';
const uploadRetryNew = UPLOAD_413_BRANCH.match(/try\{const uploadWire=.*?uploadRetried=null\}/)[0];
if (text.includes(uploadRetryOld)) replaceOnce("upload-limit retry headers", uploadRetryOld, uploadRetryNew);
const UPLOAD_413_OLD_START = 'else if(overflowInfo.imageCountCap===void 0&&!overflowInfo.isOverflow&&__biliUploadLimitReject(';
if (text.includes(UPLOAD_413_BRANCH)) {
  console.log("upload-limit 413 refold: already patched");
} else if (text.includes(UPLOAD_413_OLD_START)) {
  const start = text.indexOf(UPLOAD_413_OLD_START);
  if (text.indexOf(UPLOAD_413_OLD_START, start + 1) !== -1) throw new Error("upload-limit 413 refold: duplicate legacy branch");
  const end = text.indexOf(UPLOAD_413_ANCHOR, start);
  if (end < 0) throw new Error("upload-limit 413 refold: legacy branch end moved");
  text = text.slice(0, start) + UPLOAD_413_BRANCH + text.slice(end);
  changed = true;
  console.log("upload-limit 413 refold: migrated from the pre-rollback branch");
} else if (splitMode) {
  const anchor = 'const overflowInfo=inspectContextOverflow(upstreamResult.response.status,overflowText);if(overflowInfo.isOverflow){';
  const branch = UPLOAD_413_BRANCH.replace(/^else if/, "if");
  const patched = anchor.replace("if(overflowInfo.isOverflow){", branch + "else if(overflowInfo.isOverflow){");
  if (!text.includes(patched)) {
    if (text.split(anchor).length !== 2) throw new Error("upload-limit 413 refold: official rejection seam changed");
    replaceOnce("upload-limit 413 refold", anchor, patched);
  }
} else {
  replaceOnce("upload-limit 413 refold", UPLOAD_413_ANCHOR, UPLOAD_413_BRANCH + UPLOAD_413_ANCHOR);
  console.log("upload-limit 413 refold: patched");
}
// 23. stream-writer trace (diagnostics only). The 2026-11-23 cache-seam
// investigation showed DSH giving up on a response that the gateway, new-api and
// Caddy had all finished in about 8s; the only trace was "client disconnected
// mid-stream", which cannot tell a stalled body from a missing terminal event.
// One line per request now records end()/finish/close with byte and idle totals,
// so a stream that never closes leaves its own evidence.
const STREAM_TRACE_MARK = "const __biliStreamT0=Date.now();";
const STREAM_TRACE_ANCHOR = 'res.on("close",()=>{if(!res.writableEnded){const ageMs=Date.now()-forwardStartedAt;';
const STREAM_TRACE_HELPER = [
  'const __biliStreamId=(prepared?.session?.id??"passthrough")+"#"+String(Date.now()).slice(-6);',
  'const __biliStreamT0=Date.now();',
  'let __biliStreamWrites=0,__biliStreamBytes=0,__biliStreamLast=__biliStreamT0,__biliStreamEnded=false;',
  'const __biliResWrite=res.write.bind(res),__biliResEnd=res.end.bind(res);',
  'res.write=function(c,...r){try{__biliStreamWrites++;__biliStreamBytes+=typeof c==="string"?Buffer.byteLength(c):(c&&c.length||0);__biliStreamLast=Date.now()}catch(e){}return __biliResWrite(c,...r)};',
  'res.end=function(...a){try{if(!__biliStreamEnded){__biliStreamEnded=true;log2("debug","[stream-trace] "+__biliStreamId+" end() after "+(Date.now()-__biliStreamT0)+"ms writes="+__biliStreamWrites+" bytes="+__biliStreamBytes)}}catch(e){}return __biliResEnd(...a)};',
  'res.on("finish",()=>{try{log2("debug","[stream-trace] "+__biliStreamId+" finished after "+(Date.now()-__biliStreamT0)+"ms writes="+__biliStreamWrites+" bytes="+__biliStreamBytes)}catch(e){}});',
  'res.on("close",()=>{try{const ok=__biliStreamEnded||res.writableFinished;log2(ok?"debug":"warn","[stream-trace] "+__biliStreamId+" closed after "+(Date.now()-__biliStreamT0)+"ms ended="+ok+" writes="+__biliStreamWrites+" bytes="+__biliStreamBytes+" idle="+(Date.now()-__biliStreamLast)+"ms")}catch(e){}});',
].join("");
if (text.includes(STREAM_TRACE_MARK)) {
  console.log("stream-trace: already patched");
} else {
  replaceOnce("stream-trace", STREAM_TRACE_ANCHOR, STREAM_TRACE_HELPER + STREAM_TRACE_ANCHOR);
  console.log("stream-trace: patched");
}
// 24. client-close truthfulness (B25; upstream master 3afa91562 still records
// every such close as an abort — see docs/SELF-FIXES.md). The DSH client closes
// the response socket the moment it holds the terminal frame; that close aborts
// the upstream read, so the catch saw res.destroyed on replies that had already
// finished and re-anchored the nudge reference (noteAbortedTurn) for them. The
// terminal event decides whether the turn completed — #5293 keeps applying to
// real aborts — and the close itself stays traceable through the B24 trace.
const ABORT_SITE = 'log2?.("client aborted mid-stream");if(session)noteAbortedTurn(session);';
const ABORT_SITE_PATCHED = 'if(sawTerminal){log("debug","client closed after terminal");}else{log2?.("client aborted mid-stream");if(session)noteAbortedTurn(session);}';
const ABORT_LOG_ONLY = 'log2?.("client aborted mid-stream");return}';
const ABORT_LOG_ONLY_PATCHED = 'if(sawTerminal){log("debug","client closed after terminal");}else{log2?.("client aborted mid-stream");}return}';
if (text.includes(ABORT_SITE_PATCHED)) {
  console.log("client-close truthfulness: already patched");
} else {
  const bookkeeping = text.split(ABORT_SITE).length - 1;
  const logOnly = text.split(ABORT_LOG_ONLY).length - 1;
  if (bookkeeping !== 2 || logOnly !== 1) {
    throw new Error("client-close truthfulness: expected two abort bookkeeping sites and one log-only site, found " + bookkeeping + " and " + logOnly);
  }
  text = text.split(ABORT_SITE).join(ABORT_SITE_PATCHED).split(ABORT_LOG_ONLY).join(ABORT_LOG_ONLY_PATCHED);
  changed = true;
  console.log("client-close truthfulness: patched");
}
// 25. failure-arm estimate in tokens (B26). outboundPayloadBreakdown priced its
// arm estimate with estimateCoreMessagesUpper, which returns a CHARACTER count,
// so a 217K-token session armed a 660K-token emergency shrink after one network
// failure. The char mass stays the bound, converted to token space: ~3
// chars/token is the densest non-CJK agent traffic, while CJK is priced exactly
// by defaultCountTokens and already carried by textEstimate.
const ARM_SITE = "const armEstimate=Math.max(textEstimate,estimateCoreMessagesUpper(msgs))+overheadEstimate+imageTokens;";
const ARM_SITE_PATCHED = "const armEstimate=Math.max(textEstimate,Math.ceil(estimateCoreMessagesUpper(msgs)/3))+overheadEstimate+imageTokens;";
if (text.includes(ARM_SITE_PATCHED)) {
  console.log("failure-arm estimate: already patched");
} else {
  replaceOnce("failure-arm estimate", ARM_SITE, ARM_SITE_PATCHED);
  console.log("failure-arm estimate: patched");
}
// 26. an OpenAI-style finish_reason is a terminal event (B25, second half).
// sawTerminal was only raised by [DONE], message_stop or a Google finishReason,
// so a chat.completions stream whose finish_reason chunk arrived without a
// following [DONE] — the frame DSH actually hangs up on — still looked open to
// both the truncation check and the client-close catch.
const OPENAI_TERMINAL_SITE = 'if(ch&&typeof ch["finish_reason"]==="string"&&ch["finish_reason"]!==""){finalFinishReason=ch["finish_reason"];isTerminal=true}';
const OPENAI_TERMINAL_PATCHED = 'if(ch&&typeof ch["finish_reason"]==="string"&&ch["finish_reason"]!==""){finalFinishReason=ch["finish_reason"];isTerminal=true;sawTerminal=true}';
if (text.includes(OPENAI_TERMINAL_PATCHED)) {
  console.log("openai terminal marker: already patched");
} else {
  replaceOnce("openai terminal marker", OPENAI_TERMINAL_SITE, OPENAI_TERMINAL_PATCHED);
  console.log("openai terminal marker: patched");
}

// B28: a watermark cannot vouch for a ref-bearing interior slot whose
// identity changed. Check it within the write transaction, then let the
// existing full planner preserve the original body and rebuild its pointers.
const deltaClaim = 'return{...finishPlan(session,byRawRef,log2,pluginSnapshotSeqs,tailSeqs),__biliRefPrefix:tail.slice(0,trustedLen).flatMap((message,i)=>{const ref=byRawRef[message.id];return ref&&ref!=="BLOCKED"?[[trustedTailSeqs[i],message.id,splitMediaContent(serializeForStore(message)).hash]]:[]})}';
editFunction("ref body delta evidence", "planIngestDelta", body => {
  // A build carrying the previous, presence-only evidence is migrated in place.
  const previousClaim = 'return{...finishPlan(session,byRawRef,log2,pluginSnapshotSeqs,tailSeqs),__biliRefPrefix:tail.slice(0,trustedLen).flatMap((message,i)=>{const ref=byRawRef[message.id];return ref&&ref!=="BLOCKED"?[[trustedTailSeqs[i],message.id]]:[]})}';
  if (body.includes(deltaClaim)) return body;
  if (body.includes(previousClaim)) return body.replace(previousClaim, deltaClaim);
  return editInside("ref body delta evidence", body,
    'return finishPlan(session,byRawRef,log2,pluginSnapshotSeqs,tailSeqs)', deltaClaim);
});

const ingestHead = 'ingestSession(input,delta,opts,reanchor){const s3=input.session;const ok=this.db.transaction(';
const guardedIngestHead = 'ingestSession(input,delta,opts,reanchor){const s3=input.session;let __biliRefGap;const ok=this.db.transaction(';
const deltaGuard = 'else if(delta){const probe=this.probeIngestBoundary(s3.sessionId,delta.trustedSeq);';
const guardedDelta = 'else if(delta){if(input.__biliRefPrefix?.length){const missing=__biliSkippedRefBody(this.db,s3.sessionId,input.__biliRefPrefix);if(missing!==void 0){log("warn",`[storage] ref-body delta refused session=${s3.sessionId} rawId=${missing} reason=trusted-prefix-body-mismatch; rebuilding full history`);return false}}const probe=this.probeIngestBoundary(s3.sessionId,delta.trustedSeq);';
const ingestEnd = 'return true});if(ok)this.maybeCheckpointWal();return ok}snapWitnessProbe(';
const guardedIngestEnd = '__biliRefGap=__biliCheckRefBodies(this.db,s3.sessionId);return true});if(ok){this.maybeCheckpointWal();if(__biliRefGap)log("warn",`[storage] ref-body gap session=${s3.sessionId} path=${delta?"delta":reanchor?"reanchor":"full"} plannedMessages=${input.messages.length} completeLog=${opts?.completeLog===true} refs=${JSON.stringify(__biliRefGap)}`)}return ok}snapWitnessProbe(';
const refIntegrity = readFileSync(join(here, "patches", "ref-integrity.block.js"), "latin1");
const freshSkipped = uniqueBlockSpan(refIntegrity, "ref body skipped probe", "function __biliSkippedRefBody(", { expression: true }).block;
if (!text.includes("function __biliCheckRefBodies(")) {
  replaceOnce("ref body helpers", "function planIngestDelta(", refIntegrity + "\nfunction planIngestDelta(");
  replaceOnce("ref body ingest entry", ingestHead, guardedIngestHead);
  replaceOnce("ref body trusted prefix guard", deltaGuard, guardedDelta);
  replaceOnce("ref body post-save check", ingestEnd, guardedIngestEnd);
} else {
  // An earlier candidate shipped a presence-only probe; migrate it in place.
  if (!text.includes(freshSkipped)) {
    const staleSkipped = uniqueBlockSpan(text, "existing ref body skipped probe", "function __biliSkippedRefBody(", { expression: true }).block;
    replaceOnce("ref body hash probe", staleSkipped, freshSkipped);
    console.log("ref body hash probe: migrated to content-hash evidence");
  }
  if (![guardedIngestHead, guardedDelta, guardedIngestEnd].every(anchor => text.includes(anchor))) {
    console.log("ref body integrity: official storage path changed; retaining official implementation");
  }
}
if (splitMode) {
  const head = 'ingestSession(input,delta,opts,reanchor){const s3=input.session;';
  const start = text.indexOf(head), end = text.indexOf('snapWitnessProbe(', start);
  if (start < 0 || end <= start || text.slice(start, end).includes(splitBoundary)) throw new Error("ref body integrity: split ingest method changed");
  let method = text.slice(start, end);
  if (!method.includes('let __biliRefGap;')) method = method.replace(head, head + 'let __biliRefGap;');
  const commit = 'return true});let ok=false;try{ok=runIngest()}';
  if (!method.includes('__biliRefGap=__biliCheckRefBodies')) {
    if (!method.includes(commit)) throw new Error("ref body integrity: split commit seam changed");
    method = method.replace(commit, '__biliRefGap=__biliCheckRefBodies(this.db,s3.sessionId);' + commit);
    method = method.replace('if(ok)this.maybeCheckpointWal();return ok}', 'if(ok){this.maybeCheckpointWal();if(__biliRefGap)log("warn",`[storage] ref-body gap session=${s3.sessionId} path=${delta?"delta":reanchor?"reanchor":"full"} plannedMessages=${input.messages.length} completeLog=${opts?.completeLog===true} refs=${JSON.stringify(__biliRefGap)}`)}return ok}');
  }
  if (method !== text.slice(start, end)) {
    text = text.slice(0, start) + method + text.slice(end);
    changed = true;
  }
}
// B30: correlate fold coverage and the final logical body at the transport.
const traceBlock = readFileSync(join(here, "patches", "fold-trace.block.js"), "latin1").trimEnd();
const traceStart = "// <bili-fold-trace>";
const traceEnd = "// </bili-fold-trace>";
const existingTrace = text.indexOf(traceStart);
if (existingTrace < 0) {
  replaceOnce("fold trace helpers", FETCH_ANCHOR, traceBlock + "\n" + FETCH_ANCHOR);
} else {
  const end = text.indexOf(traceEnd);
  if (end <= existingTrace || text.split(traceStart).length !== 2 || text.split(traceEnd).length !== 2) {
    throw new Error("fold trace helpers: invalid markers");
  }
  const old = text.slice(existingTrace, end + traceEnd.length);
  if (old !== traceBlock) replaceOnce("fold trace helpers update", old, traceBlock);
}

const traceAfter = (label, anchor, addition) => {
  const patched = anchor + addition;
  if (text.split(patched).length === 2) return;
  replaceOnce("fold trace " + label, anchor, patched);
};
const archiveBlock = readFileSync(join(here, "patches", "fold-archive.block.js"), "latin1").trimEnd();
// In the split 0.1.219 build, startServer lives in a different chunk from
// the fold archive module. ESM chunk scope is private, so keep the cleanup
// entrypoint next to its caller while retaining the same retention policy.
const splitArchiveBridge = `function __biliStartArchiveCleanup(server,write){const prune=()=>{try{const fs=require("node:fs"),path=require("node:path"),file=path.join(stateDir(),"fold-archive","requests.sqlite");if(!fs.existsSync(file))return;const{DatabaseSync}=require("node:sqlite"),db=new DatabaseSync(file);try{db.exec("PRAGMA busy_timeout=25;BEGIN IMMEDIATE");db.prepare("DELETE FROM capture WHERE created_at <= ?").run(Date.now()-72*60*60*1000);db.exec("COMMIT")}finally{db.close()}}catch{write("warn","[fold-archive] expired capture cleanup failed")}};prune();const timer=setInterval(prune,5*60*1000);timer.unref?.();server.once("close",()=>clearInterval(timer))}`;
const splitPckBridge = `const __biliPckChain=new Map();function __biliForkPck(session){try{var own=session&&session.id;var md=session&&session.metadata;var key=own;if(md&&typeof md.parentConversationId==="string"&&md.parentConversationId.length&&__biliPluginLaneSnapshot()){var up=__biliPckChain.get(md.parentConversationId);key=up||md.parentConversationId}if(own){__biliPckChain.delete(own);__biliPckChain.set(own,key)}while(__biliPckChain.size>512)__biliPckChain.delete(__biliPckChain.keys().next().value);return key}catch(e){return session&&session.id}}`;
const archiveStart = "// <bili-fold-archive>";
const archiveEnd = "// </bili-fold-archive>";
const existingArchive = text.indexOf(archiveStart);
if (existingArchive < 0) {
  replaceOnce("fold archive helpers", traceStart, archiveBlock + "\n" + traceStart);
} else {
  const end = text.indexOf(archiveEnd);
  if (end <= existingArchive || text.split(archiveStart).length !== 2 || text.split(archiveEnd).length !== 2) {
    throw new Error("fold archive helpers: invalid markers");
  }
  const old = text.slice(existingArchive, end + archiveEnd.length);
  if (old !== archiveBlock) replaceOnce("fold archive helpers update", old, archiveBlock);
}
// Builds patched before the typeof guard was added still carry the unguarded
// additions. Migrate them first: traceAfter only recognizes the exact new text
// and would otherwise insert a second declaration beside the old one.
const requestTraceOld = 'if(opts.debug&&!__biliFoldTraceContext.getStore())return __biliTraceScope(log2,"http",()=>handleRequest(...arguments));';
const requestTraceNew = 'if(opts.debug&&typeof __biliFoldTraceContext!=="undefined"&&!__biliFoldTraceContext.getStore())return __biliTraceScope(log2,"http",()=>handleRequest(...arguments));';
if (!text.includes(requestTraceNew) && text.includes(requestTraceOld)) {
  text = text.replaceAll(requestTraceOld, requestTraceNew);
  changed = true;
  console.log("fold trace request: migrated unguarded scope guard");
}
traceAfter("request",
  "async function handleRequest(req,res,opts,core,config,log2,instanceId,instanceStartedAt,proxyWatchers,initialWatcherPid,adminCtx,admission,decodingSignal){",
  requestTraceNew);
traceAfter("archive cleanup", 'server.on("close",removeProcessHandlers);',
  '__biliStartArchiveCleanup(server,log2);');
traceAfter("archive tool", 'if(req.method==="POST"&&req.url==="/__bili/plugin/tool"){try{const body=await readBody(req);',
  'const __biliTrace=typeof __biliFoldTraceContext!=="undefined"?__biliFoldTraceContext.getStore():void 0;if(__biliTrace&&opts.debug)__biliArchiveCapture(__biliTrace,"tool",0,body,req.headers,__biliArchiveEncoding(req.headers));');
traceAfter("archive inbound header", 'bodyBuffer=await readBody(req);inboundBytes=bodyBuffer.length;',
  '__biliOriginalEncoding=opts.debug?__biliArchiveEncoding(req.headers):"";');
traceAfter("archive inbound scope", 'let inboundBytes=0;', 'let __biliOriginalEncoding="";');
const archiveInboundAnchor = 'res.end(JSON.stringify({error:{type:"invalid_request",message:String(err2)}}));return}const compatDropPaths=resolveCompatDropFields(opts.routes,forwardUpstreamUrl(req,opts,route),opts.compat?.dropFields);';
const splitArchiveInboundAnchor = archiveInboundAnchor.replaceAll("err2", "err");
traceAfter("archive inbound", splitMode ? splitArchiveInboundAnchor : archiveInboundAnchor,
  'const __biliInboundTrace=opts.debug&&typeof __biliFoldTraceContext!=="undefined"?__biliFoldTraceContext.getStore():void 0;if(__biliInboundTrace)__biliArchiveCapture(__biliInboundTrace,"inbound",0,bodyBuffer,req.headers,__biliArchiveEncoding(req.headers),__biliOriginalEncoding);');
traceAfter("coverage", "if(wanted.has(rows[i].msgId)||__wantedBase.has(__biliBaseOfId(rows[i].msgId)))blockSeqs.add(rows[i].seq)}",
  'if(typeof __biliFoldTraceContext!=="undefined"){const trace=__biliFoldTraceContext.getStore();if(trace)__biliTraceCoverage(trace,session,block,rows,blockSeqs)}');
const traceViewAnchor = "const foldCoveredBefore=session.stats.pendingFoldUsage===true?coveredRealHistoryIds(session.state.blocks):null;";
const traceViewPatch = 'if(opts.debug){const trace=__biliFoldTraceContext.getStore();if(trace)__biliTraceView(trace,session,msgs,renderMsgs,reconcileOutcome,tokenCount,tokenCountSource)}';
if (text.split(traceViewAnchor + traceViewPatch).length !== 5) {
  if (text.includes(traceViewPatch) || text.split(traceViewAnchor).length !== 5) console.log("fold trace view: official entry point count changed");
  text = text.replaceAll(traceViewAnchor, traceViewAnchor + traceViewPatch);
  changed = true;
}
traceAfter("compress targets",
  'ctx.log(`[acp-proxy: compress requested ${ranges.length} range(s): ${ranges.map(r=>`${r.startRef}\\u2013${r.endRef}`).join(", ")}]`);',
  'if(typeof __biliFoldTraceContext!=="undefined"){const trace=__biliFoldTraceContext.getStore();if(trace)__biliTraceCompress(trace,ctx,ranges)}');
traceAfter("compress result", splitMode ? "function compressResult(text,outcome,blocksCreated,reason){" : "function compressResult(text2,outcome,blocksCreated,reason){",
  'if(typeof __biliFoldTraceContext!=="undefined")__biliFoldTraceContext.getStore()?.emit("compress-result",{outcome,blocksCreated,reason:__biliTraceToken(reason)});');
traceAfter("forward scope", "function forward(...args){",
  'if(args[2].debug&&!__biliFoldTraceContext.getStore())return __biliTraceScope(args[7],"forward",()=>forward(...args));');
const forwardDecisionTraceOld = 'const __biliTrace=opts.debug?__biliFoldTraceContext.getStore():void 0;if(__biliTrace){__biliTrace.session=sanitizeSessionTag(prepared?.session?.id??"passthrough");__biliTrace.forward=true;__biliTrace.emit("forward",{protocol:prepared?.protocol,lane:prepared?.sidePassthrough?"side":prepared?"main":"passthrough"});res.once("close",()=>__biliTrace.emit("downstream",{status:res.headersSent?res.statusCode:null,finished:res.writableFinished,attempts:__biliTrace.send}));}';
const forwardDecisionTrace = 'const __biliTrace=opts.debug&&typeof __biliFoldTraceContext!=="undefined"?__biliFoldTraceContext.getStore():void 0;if(__biliTrace){__biliTrace.session=sanitizeSessionTag(prepared?.session?.id??"passthrough");__biliTrace.forward=true;__biliTrace.emit("forward",{protocol:prepared?.protocol,lane:prepared?.sidePassthrough?"side":prepared?"main":"passthrough"});res.once("close",()=>__biliTrace.emit("downstream",{status:res.headersSent?res.statusCode:null,finished:res.writableFinished,attempts:__biliTrace.send}));}';
if (!text.includes(forwardDecisionTrace) && text.includes(forwardDecisionTraceOld)) {
  text = text.replaceAll(forwardDecisionTraceOld, forwardDecisionTrace);
  changed = true;
  console.log("fold trace forward decision: migrated unguarded trace declaration");
}
traceAfter("forward decision", "const forwardStartedAt=Date.now();", forwardDecisionTrace);
traceAfter("nudge",
  'const offTag=surfaceOff?`, ${surfaceOff}`:"";',
  'if(typeof __biliFoldTraceContext!=="undefined")__biliFoldTraceContext.getStore()?.emit("nudge",{decision:inject,tokenCount,limit,growth,floor,interval,pendingT1,reference:ref});');
traceAfter("outbound estimate", "const scaledText=applyEstimateCalibration(est.textOverhead,kFactor,prepared.session.stats.calibratedEstimateOrigin,normalizeUpstreamOrigin(upstreamUrl));",
  '__biliTrace?.emit("estimate",{upper:est.upperBound,scaledText,images:est.imageTokens,lastInput:prepared.session.stats.lastInputTokens});');
const oldTraceSend = 'const __biliTrace=typeof __biliFoldTraceContext!=="undefined"?__biliFoldTraceContext.getStore():void 0;const __biliAttempt=__biliTrace?.forward&&!externalSignal?.aborted?__biliTraceWire(__biliTrace,opts.body,!forceDirect&&currentFetchTransport()):void 0;';
if (text.includes(oldTraceSend)) replaceOnce("fold archive migrate send", oldTraceSend, "");
traceAfter("send", "async function fetchWithTimeout(url,opts,timeoutMs,externalSignal,forceDirect){checkOutboundBody(opts.body);",
  'const __biliTrace=typeof __biliFoldTraceContext!=="undefined"?__biliFoldTraceContext.getStore():void 0;const __biliLogicalBody=__biliTrace?.forward?opts.body:void 0;const __biliLogicalEncoding=__biliLogicalBody?__biliArchiveEncoding(opts.headers):"";let __biliAttempt;');
const traceSendCurrent = 'const __biliTrace=typeof __biliFoldTraceContext!=="undefined"?__biliFoldTraceContext.getStore():void 0;const __biliLogicalBody=__biliTrace?.forward?opts.body:void 0;const __biliLogicalEncoding=__biliLogicalBody?__biliArchiveEncoding(opts.headers):"";let __biliAttempt;';
const traceSendStale = traceSendCurrent + 'const __biliTrace=__biliFoldTraceContext.getStore();const __biliLogicalBody=__biliTrace?.forward?opts.body:void 0;const __biliLogicalEncoding=__biliLogicalBody?__biliArchiveEncoding(opts.headers):"";let __biliAttempt;';
text = text.replaceAll(traceSendStale, traceSendCurrent);
const staleTraceDeclaration = 'const __biliTrace=__biliFoldTraceContext.getStore();const __biliLogicalBody=__biliTrace?.forward?opts.body:void 0;const __biliLogicalEncoding=__biliLogicalBody?__biliArchiveEncoding(opts.headers):"";let __biliAttempt;';
text = text.replaceAll(staleTraceDeclaration, "");
text = text.replace(/const __biliTrace=__biliFoldTraceContext\.getStore\(\);const __biliLogicalBody=[^;]+;const __biliLogicalEncoding=[^;]+;let __biliAttempt;/g, "");
text = text.replaceAll('const __biliTrace=__biliFoldTraceContext.getStore();const __biliLogicalBody=__biliTrace?.forward?opts.body:void 0;const __biliLogicalEncoding=__biliLogicalBody?__biliArchiveEncoding(opts.headers):"";let __biliAttempt;', "");
traceAfter("archive send", "const transport=forceDirect?void 0:currentFetchTransport();",
  'if(__biliTrace?.forward&&!controller.signal.aborted){__biliAttempt=__biliTraceWire(__biliTrace,__biliLogicalBody,transport);if(__biliAttempt!==void 0)__biliArchiveCapture(__biliTrace,"outbound",__biliAttempt,__biliLogicalBody,finalOpts.headers,__biliLogicalEncoding,__biliArchiveEncoding(finalOpts.headers));}');
traceAfter("upstream status", "const raw=transport?await transport(url,finalOpts):await fetch(url,finalOpts);",
  'if(__biliAttempt!==void 0){if(raw.ok)__biliTrace.successAttempt=__biliAttempt;__biliTrace.emit("upstream",{attempt:__biliAttempt,status:raw.status});}');
traceAfter("upstream failure", "stopIdleTimer}}catch(e){cleanup();",
  'if(__biliAttempt!==void 0)__biliTrace.emit("upstream",{attempt:__biliAttempt,error:firstByteTripped?"first-byte-timeout":controller.signal.aborted?"aborted":"transport-error"});');
const oldTraceUsage = '__biliTrace?.emit("usage",{attempt:__biliTrace.successAttempt,input:total,cached,creation,context,output:out});';
if (text.includes(oldTraceUsage)) replaceOnce("move fold trace usage", oldTraceUsage, "");
traceAfter("usage", splitMode ? "function settleUsageReport(session,s,localTextEstimate){" : "function settleUsageReport(session,s3,localTextEstimate){",
  (splitMode ? 'if(typeof __biliFoldTraceContext!=="undefined"){const trace=__biliFoldTraceContext.getStore();if(trace?.forward){trace.usageReports=(trace.usageReports??0)+1;trace.emit("usage",{attempt:trace.successAttempt,input:s.total,cached:s.reportedCached,creation:s.creation,context:s.context,output:s.output});}}' :
  'if(typeof __biliFoldTraceContext!=="undefined"){const trace=__biliFoldTraceContext.getStore();if(trace?.forward){trace.usageReports=(trace.usageReports??0)+1;trace.emit("usage",{attempt:trace.successAttempt,input:s3.total,cached:s3.reportedCached,creation:s3.creation,context:s3.context,output:s3.output});}}'));
const traceStreamOld = 'const __biliStreamId=(prepared?.session?.id??"passthrough")+"#"+String(Date.now()).slice(-6);';
const traceStreamNew = 'const __biliStreamId=__biliTrace?.id??((prepared?.session?.id??"passthrough")+"#"+String(Date.now()).slice(-6));';
if (!text.includes(traceStreamNew)) replaceOnce("fold trace stream correlation", traceStreamOld, traceStreamNew);

if (splitMode) {
  editFunction("retry mutable forward headers", "forwardCaptured", body => {
    const original = 'const{upstreamUrl,headers,proxyUrl,skippedProxy}=buildForwardTarget(';
    const mutable = 'let{upstreamUrl,headers,proxyUrl,skippedProxy}=buildForwardTarget(';
    if (body.includes(mutable)) return body;
    if (body.split(original).length !== 2) throw new Error("retry headers: official target binding changed");
    return body.replace(original, mutable);
  });
}

// Run after all helper insertions, including reasoning replay.
const linkSplitHelpers = () => {
if (splitMode) {
  const parts = text.split(splitBoundary).map(part => part.includes(archiveStart) ? part : part.replace(splitArchiveBridge, ""));
  const shared = parts.findIndex(part => part.includes(traceStart));
  if (shared < 0) throw new Error("fold trace: missing helper owner");
  const names = ["__biliPlaintextHeaders", "__biliFoldTraceContext", ...[...traceBlock.matchAll(/function (__bili\w+)\(/g)].map(hit => hit[1]),
    ...[...archiveBlock.matchAll(/function (__bili\w+)\(/g)].map(hit => hit[1])];
  const addBindings = (owner, consumer, bindings) => {
    if (owner === consumer || !bindings.length) return;
    const exports = parts[owner].match(/export\{([^{}]+)\}/);
    if (!exports) throw new Error("fold trace: helper exports missing");
    const missingExports = bindings.filter(name => !exports[1].split(",").includes(name));
    if (missingExports.length) parts[owner] = parts[owner].replace("export{", "export{" + missingExports.join(",") + ",");
    const module = splitChunkModule(splitFiles[owner]);
    const imports = [...parts[consumer].matchAll(/import\{([^{}]+)\}from"([^"]+)";/g)].find(hit => hit[2] === module);
    const missingImports = bindings.filter(name => !imports?.[1].split(",").includes(name));
    if (!missingImports.length) return;
    if (imports) parts[consumer] = parts[consumer].replace(imports[0], imports[0].replace("import{", "import{" + missingImports.join(",") + ","));
    else parts[consumer] = `import{${missingImports.join(",")}}from"${module}";\n` + parts[consumer];
  };
  const encoder = parts.findIndex(part => part.includes("function __biliSendEncStats("));
  if (encoder < 0) throw new Error("encoding receipts: helper owner missing");
  for (let i = 0; i < parts.length; i++) {
    if (i !== encoder && /\b__biliSendEncStats\b/.test(parts[i])) addBindings(encoder, i, ["__biliSendEncStats"]);
  }
  const image = parts.findIndex(part => part.includes("function __biliRestoreHostOffloads("));
  if (image < 0) throw new Error("image restore: helper owner missing");
  const imageNames = ["__biliRestoreHostOffloads", "__biliUploadLimitReject", "__biliUploadRefoldTarget"];
  for (let i = 0; i < parts.length; i++) {
    if (i !== image) addBindings(image, i, imageNames.filter(name => new RegExp("\\b" + name + "\\b").test(parts[i])));
  }
  const metadata = parts.findIndex(part => /\b(?:var|const) METADATA_ORDER=/.test(part));
  const replay = parts.findIndex(part => part.includes("function __biliOpenaiReasoningReplay("));
  if (metadata < 0) throw new Error("replay: metadata owner missing");
  if (replay >= 0) addBindings(metadata, replay, ["METADATA_ORDER", "METADATA_ANCHORS", "MAX_ORDER"]);
  const sanitizer = parts.findIndex(part => part.includes("function sanitizeSessionTag("));
  if (sanitizer < 0) throw new Error("fold trace: sanitizer owner missing");
  addBindings(sanitizer, shared, ["sanitizeSessionTag"]);
  for (let i = 0; i < parts.length; i++) {
    if (i === shared) continue;
    addBindings(shared, i, names.filter(name => new RegExp("\\b" + name + "\\b").test(parts[i])));
    if (/\bsanitizeSessionTag\b/.test(parts[i]) && !parts[i].includes("function sanitizeSessionTag(")) addBindings(sanitizer, i, ["sanitizeSessionTag"]);
  }
  const linked = parts.join(splitBoundary);
  if (linked !== text) { text = linked; changed = true; }
}
};

// B31. Stage 0 returns a pinned copy of the parsed core list or null. The new
// cores are its suffix even when a wire message expands into multiple cores or
// the wire count includes the system prompt.
const watermarkWindowBefore = 'const ledgerWindow=wpHit!==void 0&&s0.pinned!==null&&s0.pinned.length===wpHit.totalT?s0.pinned.slice(s0.pinned.length-wpHit.windowCores.length):wpHit?.windowCores;';
const watermarkWindowAfter = `let ledgerWindow = wpHit?.windowCores;
if (ledgerWindow && s0.pinned !== null) {
  ledgerWindow = s0.pinned.slice(s0.pinned.length - ledgerWindow.length);
}
`;
if (!text.includes(watermarkWindowAfter)) {
  replaceOnce("B31 watermark storage keeps pinned message IDs", watermarkWindowBefore, watermarkWindowAfter);
}

// B32. An ordered OpenAI replay can omit old reasoning and remint core IDs.
const reasoningReplayStart = "// <bili-openai-reasoning-replay>";
const reasoningReplayEnd = "// </bili-openai-reasoning-replay>";
const reasoningReplayBlock = reasoningReplayStart + "\n" +
  readFileSync(join(here, "patches", "openai-reasoning-replay.block.js"), "latin1").trimEnd() +
  "\n" + reasoningReplayEnd;
if (!text.includes(reasoningReplayStart)) {
  replaceOnce("OpenAI reasoning replay helpers", "async function prepareOpenai(", reasoningReplayBlock + "\nasync function prepareOpenai(");
} else {
  const from = text.indexOf(reasoningReplayStart);
  const to = text.indexOf(reasoningReplayEnd, from);
  if (to < 0 || text.split(reasoningReplayStart).length !== 2 || text.split(reasoningReplayEnd).length !== 2) {
    throw new Error("OpenAI reasoning replay: ambiguous helper span");
  }
  const old = text.slice(from, to + reasoningReplayEnd.length);
  if (old !== reasoningReplayBlock) replaceOnce("OpenAI reasoning replay helpers", old, reasoningReplayBlock);
}
{
  const start = "async function prepareOpenai(";
  const end = "async function prepareGoogle(";
  const from = text.indexOf(start), to = text.indexOf(end, from);
  if (from < 0 || to <= from || text.split(start).length !== 2 || text.split(end).length !== 2) {
    throw new Error("OpenAI reasoning replay: unexpected prepare function boundaries");
  }
  const old = text.slice(from, to);
  let body = old;
  const reconcile = "const reconcileOutcome=reconcileFoldCoverage(session,msgs,{mode:foldMode,";
  // The fastpath may reuse the previous turn's verified replay rather than
  // downgrading to the id-hit ratio: the watermark hit rebuilds `msgs` from the
  // seed cores, so the host's re-minted ids are still visible to the proof.
  const oldProof = 'const __biliReplay=pluginMode&&!isTitleGen&&wpHit===void 0&&!egressSwapApplied&&!dshRebased&&!codexRebased&&foldMode==="repair"?__biliOpenaiReasoningReplay(session,msgs,renderMsgs,knownRefsBefore):null;';
  const proof = 'const __biliReplay=pluginMode&&!isTitleGen&&!egressSwapApplied&&!dshRebased&&!codexRebased&&foldMode==="repair"?__biliOpenaiReasoningReplay(session,msgs,renderMsgs,knownRefsBefore):null;';
  const replayOption = "reasoningReplay:__biliReplay,";
  const oldInjection = oldProof + reconcile + replayOption;
  const injection = proof + reconcile + replayOption;
  // A rebuild may start from a build that already carries 0.8.7's injection.
  // Replace it as a unit: dropping only the proof left a second reconcile
  // option behind, and dropping only the option would duplicate the proof.
  const doubledOption = reconcile + replayOption + replayOption;
  if (body.includes(doubledOption)) body = body.replace(doubledOption, reconcile + replayOption);
  if (!body.includes(injection)) {
    if (body.includes(oldInjection)) body = body.replace(oldInjection, injection);
    else {
      if (body.includes(oldProof)) body = body.replace(oldProof, "");
      if (body.includes(reconcile + replayOption)) body = body.replace(reconcile + replayOption, reconcile);
      body = editInside("OpenAI replay proof", body, reconcile, injection);
    }
  }
  body = editInside("OpenAI replay projection", body, CLIENT_FOLD_PROJECT,
    "if(__biliReplay&&__biliSnapshotAttempts.get(session)?.allowed)renderMsgs=__biliApplyOpenaiReasoningReplay(session,msgs,__biliReplay,log2);" + CLIENT_FOLD_PROJECT);
  const reconcileEnd = 'storedRowLookup:foldMode==="off"?void 0:storedRowLookupFor(sessionId)});';
  body = editInside("OpenAI replay ref adoption", body, reconcileEnd,
    reconcileEnd + "if(__biliReplay)__biliAdoptOpenaiReplayRefs(session,__biliReplay,log2);");
  body = editInside("OpenAI replay rewrite decision", body,
    "detectUnannouncedHistoryRewrite(session,knownRefsBefore,msgs.map(m2=>m2.id),reconcileOutcome)",
    "detectUnannouncedHistoryRewrite(session,knownRefsBefore,msgs.map(m2=>m2.id),reconcileOutcome,__biliReplay)");
  body = editInside("OpenAI replay adaptation detail", body,
    "known; fold-reconcile re-anchored every covered id (0 unmatched) \\u2014 bili-side id re-mint across builds (#3642), not a client rewrite \\u2014 no compaction boundary (#4131)",
    'known; ${rewrite.reasoningOnlyResidual?"reasoning-only replay verified every text/tool core (omitted reasoning tolerated)":"fold-reconcile re-anchored every covered id (0 unmatched)"} \\u2014 model/provider id re-mint or cross-build churn (#3642/#4131), not a client rewrite \\u2014 no compaction boundary');
  body = editInside("OpenAI replay adaptation log", body,
    "explained by fold-reconcile full re-anchor (0 unmatched) \\u2014 skipping compaction boundary (#4131/#3642)",
    '${rewrite.reasoningOnlyResidual?"explained by the verified reasoning-only replay":"explained by fold-reconcile full re-anchor (0 unmatched)"} \\u2014 skipping compaction boundary (#4131/#3642)');
  if (body !== old) replaceOnce("OpenAI reasoning replay", old, body);
}
// A replayed host id carries the stable message's ts so the persisted row keeps
// the ACP time tag; the watermark head check compares wire content, not bili
// bookkeeping stamps, or the next fastpath would call that a prefix drift.
editFunction("watermark head content ignores bili stamps", "headCoreContentDiffers", body =>
  editInside("watermark head content stamps", body,
    "const strip=c=>{const rest={...c};delete rest.id;return rest};",
    "const strip=c=>{const rest={...c};delete rest.id;delete rest.ts;delete rest.ledgerSeq;return rest};"));
editFunction("verified reasoning replay fold claims", "reconcileFoldCoverage", body => {
  const plan = "const plan=planReconciliation(oldOrder,anchors,msgs,covered,positions,new Set(Object.keys(expected)));";
  return editInside("verified reasoning replay fold claims", body, plan,
    "const plan=planReconciliation(oldOrder,anchors,msgs,covered,positions,new Set(Object.keys(expected)),opts.reasoningReplay);");
});
editFunction("verified reasoning replay plan", "planReconciliation", body => {
  body = editInside("verified reasoning replay plan parameter", body,
    "(oldOrder,anchors,msgs,covered,positions,expectedAbsent)", "(oldOrder,anchors,msgs,covered,positions,expectedAbsent,reasoningReplay)");
  const order = "plan.newOrder=newOrder;plan.nextCanon=canon2;";
  return editInside("verified reasoning replay plan", body, order, order + `
if (reasoningReplay) {
  for (const id of covered) {
    const claim = reasoningReplay.claims.get(id);
    if (claim) plan.claims.set(id, claim);
    else if (!byId2.has(id) && !expectedAbsent.has(id)) plan.unmatched.push(id);
  }
  plan.byPos = plan.claims.size;
  plan.absentEverywhere = plan.unmatched.filter(id => reasoningReplay.omitted.has(id));
  return plan;
}
`);
});
editFunction("verified reasoning replay rewrite classification", "detectUnannouncedHistoryRewrite", body => {
  body = editInside("reasoning replay proof parameter", body,
    "(session,knownRefsBefore,liveRawIds,reconcile)", "(session,knownRefsBefore,liveRawIds,reconcile,reasoningReplay)");
  const base = "return{detected:rawDetected&&!churnExplained,knownBefore,incomingTotal,knownIncoming,churnExplained}";
  // 0.8.7 inserted its replay return immediately before this base return. Keep
  // the new classified return alone: a rebuild from 0.8.7 would otherwise leave
  // the old unconditional return first, making the reasoningOnlyResidual fields
  // dead code.
  const oldReplayReturn = 'if(rawDetected&&reasoningReplay)return{detected:false,knownBefore,incomingTotal,knownIncoming,churnExplained:false};';
  if (body.includes(oldReplayReturn)) body = body.replace(oldReplayReturn, "");
  body = editInside("reasoning replay rewrite classification", body, base,
    'if(rawDetected&&reasoningReplay)return{detected:false,knownBefore,incomingTotal,knownIncoming,churnExplained:false,reasoningOnlyResidual:true,reasoningReplay:true};return{detected:rawDetected&&!churnExplained,knownBefore,incomingTotal,knownIncoming,churnExplained,reasoningOnlyResidual:reconcile!==void 0&&reconcile!==null&&reconcile.reasoningOnlyResidual===true,reasoningReplay:!!reasoningReplay}');
  return editInside("reasoning-only residual rewrite classification", body,
    'const churnExplained=rawDetected&&reconcile!==void 0&&reconcile!==null&&(reconcile.kind==="reanchored"||reconcile.kind==="resend")&&reconcile.unmatched===0;',
    'const churnExplained=rawDetected&&reconcile!==void 0&&reconcile!==null&&(((reconcile.kind==="reanchored"||reconcile.kind==="resend")&&reconcile.unmatched===0)||reconcile.reasoningOnlyResidual===true);');
});
editFunction("reasoning-only residual classification", "reconcileFoldCoverage", body => {
  const drop = 'const reasoningOnlyDrop=plan.claims.size===0&&realUnmatched.length>0&&realUnmatched.every(id=>anchors[id]?.c==="reasoning");';
  body = editInside("reasoning-only residual classification", body, drop,
    drop + '\nconst reasoningOnlyResidual=mode==="repair"&&realUnmatched.length>0&&realUnmatched.every(id=>anchors[id]?.c==="reasoning");');
  return editInside("reasoning-only residual outcome", body,
    "unmatched:realUnmatched.length,expectedRetired:expectedSize}}",
    "unmatched:realUnmatched.length,reasoningOnlyResidual,expectedRetired:expectedSize}}");
});
// The 0.8.7 incident pruned refs for still-active blocks even though the host
// had not compacted anything. Never drop a ref an active block still anchors.
editFunction("compaction archive active ref protection", "applyCompactionArchive", body => {
  const refs = "const{byRaw,byRef}=session.state.messageRefs;const droppedIds=new Set(Object.keys(byRaw).filter(id=>id!==REF_FLOOR_RAW_ID&&!liveRawIds.has(id)));";
  body = editInside("compaction archive protected ids", body, refs,
    "const{byRaw,byRef}=session.state.messageRefs;const protectedIds=new Set(liveRawIds);for(const block of session.state.blocks){if(!block.active||block.retired)continue;for(const id of [...(block.effectiveMessageIds??[]),...(block.directMessageIds??[])])protectedIds.add(id)}const droppedIds=new Set(Object.keys(byRaw).filter(id=>id!==REF_FLOOR_RAW_ID&&!protectedIds.has(id)));");
  body = editInside("compaction archive protected prune", body,
    "pruneRefsToLiveIds(session,liveRawIds,byRaw,byRef);",
    "pruneRefsToLiveIds(session,protectedIds,byRaw,byRef);const __biliLostActiveRefs=session.state.blocks.filter(block=>block.active&&!block.retired&&(block.effectiveMessageIds??[]).length>0&&block.effectiveMessageIds.every(id=>!session.state.messageRefs.byRaw[id])).map(block=>block.blockId);if(__biliLostActiveRefs.length>0)log2(\"warn\",`[${session.id}] native compaction boundary left active block(s) ${__biliLostActiveRefs.join(\", \")} without any ref entry`);");
  return editInside("compaction archive protected log", body,
    "pruned ref maps to ${liveRawIds.size} live raw id(s)${coverageNote}`",
    'pruned ref maps to ${liveRawIds.size} live raw id(s)${protectedIds.size>liveRawIds.size?` (${protectedIds.size-liveRawIds.size} active-block ref id(s) retained)`:""}${coverageNote}`');
});
// A model/provider switch replays the same conversation under new ids: keep the
// adoption event in the ledger but describe it as handled, not as a conflict.
editFunction("conflict adaptation classification", "formatConflictSection", body => {
  const meaningful = "const meaningful=events.filter(e=>!isNeutralEvent(e));";
  body = editInside("conflict adaptation events", body, meaningful,
    'const isAdaptationEvent=e=>e.kind==="id-churn-adoption"||e.kind==="model-switch-adapted";const meaningful=events.filter(e=>!isNeutralEvent(e)&&!isAdaptationEvent(e));const adaptationOnly=meaningful.length===0&&events.some(isAdaptationEvent);');
  return editInside("conflict adaptation advice", body, "let advice;if(meaningful.length===0){",
    'let advice;if(adaptationOnly){advice="The events above are model/provider switches or cross-build id re-mints that bili already adopted: the fold snapshot, refs and tool pairs were preserved and no history was rewritten. There is no second compressor to hunt for; no action needed."}else if(meaningful.length===0){');
});

const conflictAdaptation = patchConflictAdaptation(text);
text = conflictAdaptation.text;
changed ||= conflictAdaptation.changed;
console.log("recovered ID adaptation display: " + (conflictAdaptation.changed ? "patched" : "already patched"));

// B33. A deferred full-resend history is unread, not opaque. Keep the raw
// comparability proof and its version identical in the proxy and native bundle.
const forkWire = patchForkWire(text);
text = forkWire.text;
changed ||= forkWire.changed;
console.log("fork wire comparability: " + (forkWire.changed ? "patched" : "already patched"));

linkSplitHelpers();

// Split chunks may retain the pre-existing trace declaration after the new
// guarded declaration is inserted. Remove that stale duplicate before parse.
text = text.replaceAll(/const __biliTrace=__biliFoldTraceContext\.getStore\(\);const __biliLogicalBody=.*?let __biliAttempt;/g, "");

if (changed) {
  if (splitMode) {
    const parts = text.split(splitBoundary);
    if (parts.length !== splitFiles.length) throw new Error("split patch boundary count changed");
    const serverPart = parts.findIndex(part => part.includes("function startServer(") && part.includes("__biliStartArchiveCleanup(server"));
    if (serverPart >= 0 && !parts[serverPart].includes("function __biliStartArchiveCleanup(") &&
        !/import\{[^}]*\b__biliStartArchiveCleanup\b/.test(parts[serverPart])) {
      const at = parts[serverPart].indexOf("async function startServer(") >= 0
        ? parts[serverPart].indexOf("async function startServer(")
        : parts[serverPart].indexOf("function startServer(");
      parts[serverPart] = parts[serverPart].slice(0, at) + splitArchiveBridge + parts[serverPart].slice(at);
      console.log("split archive bridge: colocated cleanup helper with startServer");
    }
    const pckPart = parts.findIndex(part => part.includes("rebuilt.prompt_cache_key=__biliForkPck(session)"));
    if (pckPart >= 0 && !parts[pckPart].includes("function __biliForkPck(")) {
      const pckAt = parts[pckPart].indexOf("async function prepareOpenai(");
      if (pckAt >= 0) {
        parts[pckPart] = parts[pckPart].slice(0, pckAt) + splitPckBridge + parts[pckPart].slice(pckAt);
        console.log("split prompt-cache bridge: colocated fork key helper with caller");
      }
    }
    for (let index = 0; index < splitFiles.length; index += 1) {
      const file = splitFiles[index];
      const probe = join(tmpdir(), "bili-parse-check-" + process.pid + "-" + index + ".mjs");
      writeFileSync(probe, parts[index], "latin1");
      try {
        execFileSync(process.execPath, ["--check", probe], { stdio: "pipe" });
      } catch (error) {
        rmSync(probe, { force: true });
        const detail = String(error.stderr ?? error).split("\n").map(line => line.length > 500 ? line.slice(0, 500) + "…" : line).join("\n");
        console.error("patched split build does not parse; nothing written\n" + detail);
        process.exit(1);
      }
      rmSync(probe, { force: true });
    }
    for (let index = 0; index < splitFiles.length; index += 1) {
      writeFileSync(splitFiles[index], parts[index], "latin1");
    }
    console.log("written " + splitFiles.length + " split build files under " + target);
    process.exit(0);
  }
  // The harness loads this build as a module, and a script-mode check is not the
  // same grammar: an anchor that leaves an extra brace can pass one and fail the
  // other, and the smoke chain then dies far away with a raw V8 position. Check
  // it as a module before anything is written.
  const probe = join(tmpdir(), "bili-parse-check-" + process.pid + ".mjs");
  writeFileSync(probe, text, "latin1");
  try {
    execFileSync(process.execPath, ["--check", probe], { stdio: "pipe" });
  } catch (error) {
    rmSync(probe.replace(/\.mjs$/, ".keep.mjs"), { force: true });
    renameSync(probe, probe.replace(/\.mjs$/, ".keep.mjs"));
    const detail = String(error.stderr ?? error).split("\n").slice(0, 4).join("\n");
    console.error("patched build does not parse as a module; nothing written\n" + detail);
    process.exit(1);
  }
  rmSync(probe, { force: true });
  writeFileSync(target, text, "latin1");
  console.log("written " + target);
}
