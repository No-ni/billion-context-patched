// Fixed-build migration and the host projection/coverage bridge. All edits are
// checked in memory; the caller parses the complete candidate before writing.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { uniqueBlockSpan } from "./patch-bili-client.mjs";

const block = name => readFileSync(new URL("../patches/" + name + ".block.js", import.meta.url), "latin1").trimEnd();
const replace = (source, before, after, label) => {
  if (source.split(before).length !== 2) throw new Error(label + ": expected one complete anchor");
  return source.replace(before, after);
};
const region = (source, name, replacement, anchor) => {
  const begin = "// <bili-" + name + ">", end = "// </bili-" + name + ">";
  const counts = [begin, end].map(mark => source.split(mark).length - 1);
  if (counts.every(count => count === 0)) return replace(source, anchor, replacement + "\n" + anchor, name);
  if (counts.some(count => count !== 1)) throw new Error(name + ": partial or duplicate markers");
  const from = source.indexOf(begin), to = source.indexOf(end, from);
  if (to < from) throw new Error(name + ": reversed markers");
  return replace(source, source.slice(from, to + end.length), replacement, name);
};

export function removeImageRestoration(source, fetchAnchor) {
  const begin = "// <bili-image-restore>", end = "// </bili-image-restore>";
  const counts = [begin, end].map(mark => source.split(mark).length - 1);
  if (counts.some(Boolean)) {
    if (counts.some(count => count !== 1)) throw new Error("image restore removal: partial or duplicate markers");
    const from = source.indexOf(begin), to = source.indexOf(end, from);
    if (to < from) throw new Error("image restore removal: reversed markers");
    const old = source.slice(from, to + end.length);
    const digest = createHash("sha256").update(old, "latin1").digest("hex");
    // IMG-12 from the fixed 0.9.3 candidate. Unknown legacy implementations
    // must be reviewed rather than deleting an unchecked helper region.
    if (digest !== "d714da7e9e716ab997b9657402ebd629040c1b5f73f1e5919ce1bc750e163247") {
      throw new Error("image restore removal: unknown legacy helper " + digest);
    }
    source = replace(source, old, block("upload-limit"), "image restore removal");
  }
  const send = 'const restoredBody=__biliRestoreHostOffloads(wireBody,prepared,log2);if(restoredBody!==wireBody){outboundCopyRewritten=true;invalidateSeparatorOwnership();wireBody=restoredBody}';
  const joined = 'if(typeof wireBody==="string"){' + send + '}';
  if (source.includes(joined)) source = replace(source, joined, "", "image restore initial send removal");
  else if (source.includes(send)) source = replace(source, send, "", "image restore legacy send removal");
  const retry = '__biliRestoreHostOffloads(await runEgress(variant,"retry",headers),prepared,log2)';
  if (source.includes(retry)) source = replace(source, retry, 'await runEgress(variant,"retry",headers)', "image restore retry removal");
  source = source.replace(/(import|export)\{([^{}]+)\}/g, (whole, kind, names) => {
    const kept = names.split(",").filter(name => name.trim() !== "__biliRestoreHostOffloads");
    return kept.length === names.split(",").length ? whole : kind + "{" + kept.join(",") + "}";
  });
  if (/__biliRestoreHostOffloads|__biliImageRestore|BILI_IMAGE_RESTORE/.test(source)) {
    throw new Error("image restore removal: unhandled runtime reference");
  }
  return region(source, "upload-limit", block("upload-limit"), fetchAnchor);
}

export function patchHostImageRetirement(source) {
  source = region(source, "host-image-retirement", block("host-image-retirement"), "async function prepareOpenai(");
  source = region(source, "host-image-retirement-view", block("host-image-retirement-view"), "function maybeSnapshotView(");
  const edit = (name, transform) => {
    let opener = "function " + name + "(";
    if (source.includes("async " + opener)) opener = "async " + opener;
    const { block: old } = uniqueBlockSpan(source, name, opener, { expression: true });
    const next = transform(old);
    if (old !== next) source = replace(source, old, next, name);
  };
  edit("responsesToCore", body => {
    const call = "if(splittable){for(const rawPart of message.content){";
    const nextCall = "if(splittable&&__biliRetirementPlainResponses){for(const rawPart of message.content){";
    // The upstream split path only retains text/type. Unknown item/part fields
    // must use its whole-item path, where rawResponsesItem keeps the evidence
    // for both strict retirement proof and faithful wire serialization.
    const gate = `// <bili-retirement-responses-split>
const __biliRetirementPlainResponses = splittable &&
  Object.keys(item).every(key => ["type", "role", "content"].includes(key)) &&
  message.content.every(part => part.type === "input_image"
    ? typeof part.image_url === "string" && Object.keys(part).every(key => ["type", "image_url", "detail"].includes(key))
    : typeof part.text === "string" && Object.keys(part).every(key => ["type", "text"].includes(key)));
// </bili-retirement-responses-split>`;
    body = region(body, "retirement-responses-split", gate, call);
    if (body.includes(call)) return replace(body, call, nextCall, "Responses retirement split");
    if (body.split(nextCall).length !== 2) throw new Error("Responses retirement split: missing split call");
    return body;
  });
  edit("patchTextParts", body => {
    const preserve = `// <bili-retirement-responses-text>
if (parts.some(part => ["input_text", "output_text"].includes(part?.type) &&
    Object.keys(part).some(key => !["type", "text"].includes(key)))) {
  const original = parts.map(partText).join("\\n");
  const at = original ? text.indexOf(original) : -1;
  if (at < 0 || text.indexOf(original, at + 1) >= 0) {
    throw new Error("Responses text sidecars cannot be mapped to rewritten text; refusing to discard them");
  }
  const prefix = text.slice(0, at), suffix = text.slice(at + original.length);
  return [...(prefix ? [{ type: "input_text", text: prefix }] : []), ...parts,
    ...(suffix ? [{ type: "input_text", text: suffix }] : [])];
}
// </bili-retirement-responses-text>`;
    return region(body, "retirement-responses-text", preserve, "const textIndexes=");
  });
  edit("responsesToCoreWithToolImages", body => {
    const gate = `// <bili-retirement-responses-bind>
if (Object.keys(source).some(key => !["type", "role", "content"].includes(key)) ||
    parts.some(part => part.type === "input_image"
      ? typeof part.image_url !== "string" || Object.keys(part).some(key => !["type", "image_url", "detail"].includes(key))
      : typeof part.text !== "string" || Object.keys(part).some(key => !["type", "text"].includes(key)))) continue;
// </bili-retirement-responses-bind>`;
    return region(body, "retirement-responses-bind", gate, "const emitted=parts.filter(");
  });
  for (const name of ["prepareOpenai", "prepareGoogle", "prepareAnthropic", "prepareResponses"]) {
    edit(name, body => {
      const marker = "// <bili-retirement-prepare>";
      const call = "maybeSnapshotView(session,msgs,{sessionId,pluginMode,log:log2})";
      const nextCall = "maybeSnapshotView(session,msgs,{sessionId,pluginMode,log:log2,hostImageRetirement:__biliRetirement})";
      const proof = marker + '\nconst __biliRetirement=pluginMode?__biliHostImageRetirement(session,msgs,log2):null;if(__biliRetirement){msgs=__biliRetirement.messages;originalMessages=msgs}\n// </bili-retirement-prepare>';
      const anchor = name === "prepareResponses" ? "const wsAnchored=" : "let renderMsgs=" + call;
      body = region(body, "retirement-prepare", proof, anchor);
      if (body.includes(call)) return replace(body, call, nextCall, name + " retirement view");
      if (body.split(nextCall).length !== 2) throw new Error(name + ": missing retirement view call");
      return body;
    });
  }
  edit("maybeSnapshotView", body => {
    const marker = "// <bili-retirement-snapshot>";
    const anchor = "if(live){const __biliPinHit=";
    const insert = marker + `
if (live && deps.hostImageRetirement) {
  if (!deps.hostImageRetirement.verified) return legacyFor(session, deps, clientMsgs, "host-image-retirement-proof");
  const retiredView = __biliHostImageRetirementView(session, clientMsgs);
  if (!retiredView) return legacyFor(session, deps, clientMsgs, "host-image-retirement-coverage");
  delete session.metadata.snapshotRenderDegradeReason;
  session.metadata.snapshotRenderTailStart = retiredView.tailStart;
  noteRender(session, deps);
  __biliPinViewRecord(session, clientMsgs, retiredView.merged);
  return retiredView.merged;
}
// </bili-retirement-snapshot>
`;
    return region(body, "retirement-snapshot", insert.trimEnd(), anchor);
  });
  for (const name of ["coreToOpenai", "coreToAnthropic", "coreToGoogle", "coreToResponses"]) {
    edit(name, body => {
      const marker = "// <bili-retirement-wire>";
      const signature = /^function \w+\(messages[^)]*\)\{/.exec(body)?.[0];
      if (!signature) throw new Error(name + ": unknown core list signature");
      const wire = marker + '\nif(messages.some(message=>message.__biliHostRetirementTombstone===true))messages=messages.filter(message=>message.__biliHostRetirementTombstone!==true);\n// </bili-retirement-wire>';
      if (body.includes(marker) || body.includes("// </bili-retirement-wire>")) return region(body, "retirement-wire", wire, "");
      return signature + wire + '\n' + body.slice(signature.length);
    });
  }
  return source;
}
