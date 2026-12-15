#!/usr/bin/env node
// The registry is optional, but when present must be consumed in an injected
// lifetime. Patch the actual shared owner (or the old complete single bundle),
// never just the forwarding gate entry. Unknown/partial patches fail closed.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const LEGACY_PRESET_LOOKUPS = [
  'function presetRegistryOf(ctx){if(ctx.agentPresets!==void 0)return ctx.agentPresets;if(typeof ctx.get!=="function")return void 0;const candidate=ctx.get("agentPresets");return candidate===null||typeof candidate!=="object"?void 0:candidate}',
  'function presetRegistryOf(ctx){try{if(ctx.agentPresets!==void 0)return ctx.agentPresets;if(typeof ctx.get!=="function")return void 0;const candidate=ctx.get("agentPresets");return candidate===null||typeof candidate!=="object"?void 0:candidate}catch{return void 0}}',
  'function presetRegistryOf(ctx){let direct;try{direct=ctx.agentPresets}catch{direct=void 0}if(direct!==void 0)return direct;if(typeof ctx.get!=="function")return void 0;const candidate=ctx.get("agentPresets");return candidate===null||typeof candidate!=="object"?void 0:candidate}',
];
const legacyStart = 'var PRESET_REGISTER_WRAP_MARK=Symbol.for("bili.dshPresetRegisterWrapped");';
const legacyEnd = 'function disableRuntimePresetCompaction(definition){if(definition===null||typeof definition!=="object")return definition;const def=definition;if(typeof def.id!=="string"||!Array.isArray(def.plugins))return definition;if(!isDshCompactionActive())return definition;const rows=countCompactionRows(def.plugins);if(rows===0)return definition;noteRuntimePresetCoverage(def.id.slice(0,120),rows);return{...def,plugins:disableBasicCompaction(def.plugins)}}function installRuntimePresetCoverage(ctx){const registry=presetRegistryOf(ctx);if(registry===void 0||typeof registry.register!=="function")return;if(registry[PRESET_REGISTER_WRAP_MARK]===true)return;const original=registry.register;registry.register=definition=>original.call(registry,disableRuntimePresetCompaction(definition));registry[PRESET_REGISTER_WRAP_MARK]=true;noteRuntimeWrapped()}';
export const LEGACY_RUNTIME_PRESET_BLOCKS = LEGACY_PRESET_LOOKUPS.map(lookup => legacyStart + lookup + legacyEnd);
export const LEGACY_REGISTER_COMPACTION_DISABLE = 'function registerCompactionDisable(ctx){if(typeof ctx.on==="function"){ctx.on("internal/config",function(fiber,next){const resolved=next();if(!isDshCompactionActive())return resolved;const config=resolved??{};if(!Array.isArray(config.plugins))return resolved;const compactionRows=countCompactionRows(config.plugins);if(compactionRows===0)return resolved;const rawName=entryNameOf(fiber);const entryName=typeof rawName==="string"?rawName:"unnamed-entry";noteGateCoverage(entryName.slice(0,120),compactionRows,entryName===DSH_AGENT_PRESET_PACKAGE);return{...config,plugins:disableBasicCompaction(config.plugins)}},{global:true})}ctx.reflect?.provide?.(BILI_COMPACTION_DISABLE_SERVICE,Object.freeze({owner:"billion-context",issue:"#3354"}));installRuntimePresetCoverage(ctx)}';
export const RUNTIME_PRESET_MARKERS = ["/* <bili-runtime-preset-coverage begin> */", "/* <bili-runtime-preset-coverage end> */"];
export const RUNTIME_PRESET_BLOCK = `${RUNTIME_PRESET_MARKERS[0]}
var PRESET_REGISTER_WRAP_MARK=Symbol.for("bili.dshPresetRegisterWrapped");
function presetRegistryOf(ctx){
  let candidate;
  try{candidate=ctx.agentPresets}catch{}
  if(candidate===void 0){try{if(typeof ctx.get==="function")candidate=ctx.get("agentPresets")}catch{}}
  if(candidate===null||typeof candidate!=="object")return void 0;
  // Cordis returns a fresh caller-tracing proxy on each access. Install on the
  // service itself, but let calls retain their caller's shadow context.
  return candidate[Symbol.for("cordis.original")]??candidate;
}
function disableRuntimePresetCompaction(definition){
  if(definition===null||typeof definition!=="object")return definition;
  if(typeof definition.id!=="string"||!Array.isArray(definition.plugins)||!isDshCompactionActive())return definition;
  const rows=countCompactionRows(definition.plugins);
  if(rows===0)return definition;
  noteRuntimePresetCoverage(definition.id.slice(0,120),rows);
  return{...definition,plugins:disableBasicCompaction(definition.plugins)};
}
function attachRuntimePresetCoverage(ctx){
  const registry=presetRegistryOf(ctx);
  if(registry===void 0||typeof registry.register!=="function")return()=>{};
  let record=registry[PRESET_REGISTER_WRAP_MARK];
  if(record===void 0){
    const descriptor=Object.getOwnPropertyDescriptor(registry,"register");
    const original=registry.register;
    const wrapped=function(definition,...args){return Reflect.apply(original,this,[disableRuntimePresetCompaction(definition),...args])};
    record={descriptor,original,wrapped,owners:new Set};
    Object.defineProperty(registry,"register",{configurable:true,writable:true,value:wrapped});
    Object.defineProperty(registry,PRESET_REGISTER_WRAP_MARK,{configurable:true,value:record});
    noteRuntimeWrapped();
  }
  // Do not take over someone else's guard (including a pre-existing old guard).
  if(record===null||typeof record!=="object"||!(record.owners instanceof Set)||registry.register!==record.wrapped)return()=>{};
  const owner={};record.owners.add(owner);
  return()=>{
    record.owners.delete(owner);
    if(record.owners.size!==0)return;
    if(registry.register===record.wrapped){
      if(record.descriptor===void 0)delete registry.register;
      else Object.defineProperty(registry,"register",record.descriptor);
    }
    if(registry[PRESET_REGISTER_WRAP_MARK]===record)delete registry[PRESET_REGISTER_WRAP_MARK];
  };
}
function installRuntimePresetCoverage(ctx){
  const attach=inner=>{
    if(typeof inner.effect==="function")inner.effect(()=>attachRuntimePresetCoverage(inner),"bili: runtime preset compaction coverage");
    else attachRuntimePresetCoverage(inner);
  };
  if(typeof ctx.inject==="function")ctx.inject(["agentPresets"],attach);
  else attach(ctx);
}
${RUNTIME_PRESET_MARKERS[1]}`;
export const REGISTER_COMPACTION_DISABLE = LEGACY_REGISTER_COMPACTION_DISABLE.replace(
  'ctx.reflect?.provide?.(BILI_COMPACTION_DISABLE_SERVICE,Object.freeze({owner:"billion-context",issue:"#3354"}));installRuntimePresetCoverage(ctx)',
  'installRuntimePresetCoverage(ctx);ctx.reflect?.provide?.(BILI_COMPACTION_DISABLE_SERVICE,Object.freeze({owner:"billion-context",issue:"#3354"}))',
);
const count = (source, needle) => source.split(needle).length - 1;
const requireOne = (source, needle) => {
  if (count(source, needle) !== 1) throw new Error("compaction gate: expected one complete " + needle.slice(0, 70));
};
const forwardingImport = 'import{hostPlaneOverrideLostWarning,hostPlaneRowsMissingAutoFalse,registerCompactionDisable}';
const forwardingApply = 'function apply(ctx){registerCompactionDisable(ctx);ctx.inject?.(["loader"],inner=>{const warning=hostPlaneWarningFor(inner);if(warning!==null)logHostEvent("warn","bili-compaction-gate",warning)})}';

export function patchBiliCompactionGate(source) {
  if (typeof source !== "string") throw new TypeError("compaction gate: source must be a string");
  if (!source.includes("function presetRegistryOf(")) {
    requireOne(source, forwardingImport);
    requireOne(source, forwardingApply);
    if (RUNTIME_PRESET_MARKERS.some(marker => source.includes(marker))) throw new Error("compaction gate: partial runtime patch in forwarding entry");
    return { text: source, step: "preset lookup belongs to the checked shared chunk" };
  }
  for (const anchor of ["function presetRegistryOf(", "function installRuntimePresetCoverage(", "function registerCompactionDisable(", "function countCompactionRows(", "function disableBasicCompaction(", "function noteRuntimeWrapped(", "function noteRuntimePresetCoverage("]) requireOne(source, anchor);
  const counts = RUNTIME_PRESET_MARKERS.map(marker => count(source, marker));
  if (counts.some(n => n !== 0)) {
    if (counts.some(n => n !== 1)) throw new Error("compaction gate: incomplete or duplicate runtime patch markers");
    requireOne(source, RUNTIME_PRESET_BLOCK);
    requireOne(source, REGISTER_COMPACTION_DISABLE);
    return { text: source, step: "runtime preset coverage already patched" };
  }
  const matches = LEGACY_RUNTIME_PRESET_BLOCKS.filter(block => count(source, block) === 1);
  if (matches.length !== 1) throw new Error("compaction gate: unknown or incomplete legacy runtime coverage; re-derive the patch");
  requireOne(source, LEGACY_REGISTER_COMPACTION_DISABLE);
  return {
    text: source.replace(matches[0], RUNTIME_PRESET_BLOCK).replace(LEGACY_REGISTER_COMPACTION_DISABLE, REGISTER_COMPACTION_DISABLE),
    step: "runtime presets covered through injected service lifetime and caller-preserving register",
  };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const target = resolve(process.argv[2] ?? fileURLToPath(new URL("../vendor/billion-context/dist/agent/dsh-compaction-gate.js", import.meta.url)));
  const source = readFileSync(target, "utf8");
  const candidate = patchBiliCompactionGate(source);
  let owner = target, original = source, patched = candidate;
  if (candidate.step === "preset lookup belongs to the checked shared chunk") {
    const chunks = join(dirname(target), "../chunks");
    const owners = readdirSync(chunks).filter(name => name.endsWith(".js")).map(name => join(chunks, name))
      .filter(file => readFileSync(file, "utf8").includes("function presetRegistryOf("));
    if (owners.length !== 1) throw new Error("compaction gate: expected one actual shared registry owner");
    owner = owners[0]; original = readFileSync(owner, "utf8"); patched = patchBiliCompactionGate(original);
  }
  console.log(patched.step);
  if (patched.text !== original) { writeFileSync(owner, patched.text); console.log("wrote " + owner); }
}
