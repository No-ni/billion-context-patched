import { createRequire as __biliCreateRequire } from 'node:module';
const require = __biliCreateRequire(import.meta.url);
var DSH_COMPACTION_BASIC_PACKAGE="@deepseek-ai/dsh-compaction-basic";var DSH_COMMAND_COMPACT_PACKAGE="@deepseek-ai/dsh-command-compact";var DSH_AGENT_PRESET_PACKAGE="@deepseek-ai/dsh-agent-preset";var BILI_COMPACTION_DISABLE_SERVICE="biliBasicCompactionPolicy";var DSH_WEB_PRESET_IDS=["preset-standard","preset-ptc","preset-minimal","preset-cordis"];function compactionDisablePatchRows(){return DSH_WEB_PRESET_IDS.map(id=>`- id: ${id}
  inject: [${BILI_COMPACTION_DISABLE_SERVICE}]
`).join("")}var DSH_COMPACTION_VERDICT_KEY="__BILI_DSH_COMPACTION_VERDICT__";function declareDshCompactionActive(){globalThis[DSH_COMPACTION_VERDICT_KEY]="active"}function isDshCompactionActive(){return globalThis[DSH_COMPACTION_VERDICT_KEY]==="active"}var DSH_COMPACTION_GATE_TELEMETRY_KEY="__BILI_DSH_COMPACTION_GATE_TELEMETRY__";function noteGateCoverage(entryName,rows,isFactory){const store=globalThis;const current=store[DSH_COMPACTION_GATE_TELEMETRY_KEY];const telemetry=current??{covered:[],sawFactoryPreset:false};const existing=telemetry.covered.find(c=>c.entry===entryName);if(existing===void 0){telemetry.covered=[...telemetry.covered,{entry:entryName,rows}]}else if(rows>existing.rows){existing.rows=rows}if(isFactory)telemetry.sawFactoryPreset=true;store[DSH_COMPACTION_GATE_TELEMETRY_KEY]=telemetry}function noteRuntimePresetCoverage(entry,rows){if(rows===0)return;const store=globalThis;const current=store[DSH_COMPACTION_GATE_TELEMETRY_KEY];const telemetry=current??{covered:[],sawFactoryPreset:false};const runtime=telemetry.runtime??[];const existing=runtime.find(r=>r.entry===entry);if(existing===void 0)telemetry.runtime=[...runtime,{entry,rows}];else if(rows>existing.rows)existing.rows=rows;store[DSH_COMPACTION_GATE_TELEMETRY_KEY]=telemetry}function noteRuntimeWrapped(){const store=globalThis;const current=store[DSH_COMPACTION_GATE_TELEMETRY_KEY];const telemetry=current??{covered:[],sawFactoryPreset:false};if(telemetry.runtime===void 0)telemetry.runtime=[];telemetry.runtimeWrapped=true;store[DSH_COMPACTION_GATE_TELEMETRY_KEY]=telemetry}function dshCompactionGateTelemetry(){const record=globalThis[DSH_COMPACTION_GATE_TELEMETRY_KEY];return record===void 0?null:record}function compactionCoverageText(telemetry=dshCompactionGateTelemetry()){let base;if(telemetry===null||telemetry.covered.length===0){base="no preset entry rewritten in this process (preset configs resolve lazily \u2014 zero at this point does not mean zero later)"}else{const entries=telemetry.covered.map(c=>`${c.entry}\xD7${c.rows}`).join(", ");base=`${telemetry.covered.length} preset ${telemetry.covered.length===1?"entry":"entries"} rewritten (${entries})`}if(telemetry?.runtimeWrapped){const runtime=telemetry.runtime??[];const fragment=runtime.length===0?"register() covered \u2014 no runtime preset registrations so far":`${runtime.length} runtime preset ${runtime.length===1?"registration":"registrations"} rewritten (${runtime.map(r=>`${r.entry}\xD7${r.rows}`).join(", ")})`;base=`${base}; ${fragment}`}return base}function countCompactionRows(rows){let n=0;for(const row of rows){if(row===null||typeof row!=="object")continue;const r=row;if(r.name===DSH_COMPACTION_BASIC_PACKAGE||r.name===DSH_COMMAND_COMPACT_PACKAGE)n+=1;else if(r.group&&Array.isArray(r.config))n+=countCompactionRows(r.config)}return n}function disableBasicCompaction(rows){return rows.map(row=>{if(row===null||typeof row!=="object")return row;const r=row;if(r.name===DSH_COMPACTION_BASIC_PACKAGE||r.name===DSH_COMMAND_COMPACT_PACKAGE){return{...r,disabled:true}}if(r.group&&Array.isArray(r.config)){return{...r,config:disableBasicCompaction(r.config)}}return row})}/* <bili-runtime-preset-coverage begin> */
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
/* <bili-runtime-preset-coverage end> */function entryNameOf(fiber){const name=fiber?.entry?.options?.name;return typeof name==="string"&&name.length>0?name:void 0}function registerCompactionDisable(ctx){if(typeof ctx.on==="function"){ctx.on("internal/config",function(fiber,next){const resolved=next();if(!isDshCompactionActive())return resolved;const config=resolved??{};if(!Array.isArray(config.plugins))return resolved;const compactionRows=countCompactionRows(config.plugins);if(compactionRows===0)return resolved;const rawName=entryNameOf(fiber);const entryName=typeof rawName==="string"?rawName:"unnamed-entry";noteGateCoverage(entryName.slice(0,120),compactionRows,entryName===DSH_AGENT_PRESET_PACKAGE);return{...config,plugins:disableBasicCompaction(config.plugins)}},{global:true})}installRuntimePresetCoverage(ctx);ctx.reflect?.provide?.(BILI_COMPACTION_DISABLE_SERVICE,Object.freeze({owner:"billion-context",issue:"#3354"}))}function detectCompactionOverlayGap(ctx){if(typeof ctx.on!=="function")return"no-config-hook";if(typeof ctx.reflect?.provide!=="function")return"no-service-provide";return null}function hostPlaneRowsMissingAutoFalse(entries){const lost=[];for(const raw of entries){if(raw===null||typeof raw!=="object")continue;const options=raw.options;if(options===void 0||options.name!==DSH_COMPACTION_BASIC_PACKAGE)continue;if(options.disabled===true)continue;const config=options.config;const auto=config!==null&&typeof config==="object"&&!Array.isArray(config)?config.auto:void 0;if(auto===false)continue;lost.push(typeof options.id==="string"&&options.id.length>0?options.id:DSH_COMPACTION_BASIC_PACKAGE)}return lost}function hostPlaneOverrideLostWarning(entryIds){const rows=entryIds.map(id=>JSON.stringify(id)).join(", ");return`bili: the host-plane compaction-basic override is GONE (entry ${rows}): a later patch layer replaced that row's whole config, so "auto" fell back to its default true and dsh native auto-compaction is ARMED again. Restate "auto: false" in the LAST patch row that touches id compaction-basic, or remove that override (a landed checkpoint destroys the fold base).`}export{compactionDisablePatchRows,declareDshCompactionActive,compactionCoverageText,registerCompactionDisable,detectCompactionOverlayGap,hostPlaneRowsMissingAutoFalse,hostPlaneOverrideLostWarning};
