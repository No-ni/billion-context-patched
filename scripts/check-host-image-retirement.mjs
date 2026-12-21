#!/usr/bin/env node
// Actual shipped proof/view/wire functions; no host, profile or model access.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { readBiliBuild, importBiliBindings } from "./read-bili-build.mjs";
import { uniqueBlockSpan } from "./patch-bili-client.mjs";
import { removeImageRestoration, patchHostImageRetirement } from "./patch-host-image-retirement.mjs";
import { imageRestore093 } from "./fixtures/image-restore-093.mjs";

const path = process.argv[2] ?? new URL("../vendor/billion-context/dist/index.js", import.meta.url);
const source = readBiliBuild(path);
assert.doesNotMatch(source, /__biliRestoreHostOffloads|__biliImageRestore|BILI_IMAGE_RESTORE|"cfg\.image_restore"/);
const region = name => {
  const begin = "// <bili-" + name + ">", end = "// </bili-" + name + ">";
  assert.equal(source.split(begin).length, 2);
  assert.equal(source.split(end).length, 2);
  return source.slice(source.indexOf(begin), source.indexOf(end) + end.length);
};
const fn = name => uniqueBlockSpan(source, name, "function " + name + "(", { expression: true }).block;
const constant = name => {
  const value = source.match(new RegExp("(?<![\\w$])" + name + "=([^,;]+)"))?.[1];
  assert(value, name + " must come from the candidate");
  return value === "foldMaxOrder()" ? runInNewContext(fn("foldMaxOrder") + "\n" + value,
    { tNumLoose: () => NaN, loadConfigFile: () => ({}) }) : runInNewContext(value);
};
let savedRows = [], checks = 0;
const logs = [];
const api = runInNewContext(region("host-image-retirement") + "\n" + region("host-image-retirement-view") +
  "\n" + ["parseRow", "assembleView", "coreToOpenai", "coreToAnthropic", "coreToGoogle", "coreToResponses",
    "rawParts", "textPartsOf", "signatureField", "contentParts", "normalizeGoogleUserPartOrder",
    "healUnpairedServerToolBlocks", "isServerToolResultBlock", "healIllegalSystemPositions", "legacyFor", "maybeSnapshotView"].map(fn).join("\n") +
  "\n({proof:__biliHostImageRetirement, view:__biliHostImageRetirementView, snapshot:maybeSnapshotView, wire:coreToOpenai, anthropic:coreToAnthropic, google:coreToGoogle, responses:coreToResponses});", {
    MAX_ORDER: constant("MAX_ORDER"), METADATA_ORDER: constant("METADATA_ORDER"), BLOCKED_REF: constant("BLOCKED_REF"),
    CANONICAL_IMAGE_TEXT: constant("CANONICAL_IMAGE_TEXT"),
    getStore: () => ({ unifiedTailViewRows: () => savedRows }),
    markDirty: session => { session.dirty = true; },
    isSummaryMessageId: id => id.startsWith("acp_summary_"),
    __biliBeginSnapshotTurn: () => {}, __biliPluginLaneSnapshot: () => true, featureEnabled: () => true,
    __biliStickyView: () => null, noteRender: () => {}, __biliPinViewRecord: () => {},
  });
const check = (label, run) => { run(); checks++; console.log("  OK " + label); };
const hash = seed => "sha256:" + createHash("sha256").update(seed).digest("hex");
const token = hash("first"), other = hash("other");
const placeholder = value => "[image omitted to fit request image limits; " + value + ". No local normalized image path is available; ask the user to attach it again if needed.]";
const text = (id, value, wireIndex) => ({ id, role: "user", contentType: "text", text: value, wireIndex, ts: 1000 });
const handle = (id, value, wireIndex) => text(id, "Image " + value + "; request preview 1x1px. It may be resized or re-encoded; source dimensions, format, and byte size may differ.", wireIndex);
const image = (id, value, wireIndex) => ({ ...text(id, "[image]", wireIndex), imagePart: true, imageBase64: value, imageMediaType: "image/png",
  rawOpenaiContent: { type: "image_url", image_url: { url: "data:image/png;base64," + value } } });
const original = [text("description", "Inspect both screenshots.", 1), handle("h1", token, 1), image("i1", "AQ==", 1),
  handle("h2", other, 1), image("i2", "Ag==", 1), { id: "reply", role: "assistant", contentType: "text", text: "Seen.", wireIndex: 2 }];
const joined = (separator = "", suffix = []) => [text("joined-host", [original[0].text, placeholder(token), placeholder(other)].join(separator), 1), original.at(-1), ...suffix];
const session = (previous = original, blocks = []) => {
  const byRaw = {}, byRef = {};
  previous.forEach((message, index) => { const ref = "m" + String(index + 1).padStart(5, "0"); byRaw[message.id] = ref; byRef[ref] = message.id; });
  return { id: "isolated", lastMessages: structuredClone(previous), lastMessagesFolded: false,
    metadata: {}, state: { messageRefs: { byRaw, byRef }, blocks: structuredClone(blocks), tsStamps: {} } };
};
const prove = (owner, messages) => api.proof(owner, structuredClone(messages), (level, message) => logs.push([level, message]));
const wire = messages => JSON.parse(JSON.stringify(api.wire(messages)));
const fold = (id, ids) => ({ blockId: id, effectiveMessageIds: ids, directMessageIds: ids.slice(), summary: "SUMMARY_" + id, active: true });

check("joined multi-image retirement preserves every old core/ref and sends no retired pixels", () => {
  const owner = session(), before = JSON.stringify(owner.state.messageRefs);
  const proof = prove(owner, joined());
  assert.equal(proof.verified, true); assert.equal(proof.retired, 2);
  assert.deepEqual(Array.from(proof.messages, message => message.id), original.map(message => message.id));
  assert.equal(JSON.stringify(owner.state.messageRefs), before, "canonical core continuity must not manufacture bodyless aliases");
  assert.equal(JSON.stringify(wire(proof.messages)).includes("image_url"), false);
  assert.equal(wire(proof.messages)[0].content.map(part => part.text).join(""), joined()[0].text);
  assert(proof.messages.filter(message => message.__biliHostRetirementTombstone).every(message => message.text === ""));
});
check("PI newline joining is accepted exactly once and preserves the current text", () => {
  const proof = prove(session(), joined("\n"));
  assert.equal(proof.verified, true); assert.equal(proof.retired, 2);
  assert.equal(wire(proof.messages)[0].content.map(part => part.text).join(""), joined("\n")[0].text);
});
check("all four shipped serializers send the current placeholders and omit internal tombstones", () => {
  for (const protocol of ["wire", "anthropic", "google", "responses"]) {
    const previous = structuredClone(original), current = joined();
    for (const message of previous) {
      if (message.imagePart) {
        const raw = message.rawOpenaiContent; delete message.rawOpenaiContent;
        if (protocol === "wire") message.rawOpenaiContent = raw;
        if (protocol === "anthropic") message.rawAnthropicBlock = { type: "image", source: { type: "base64", media_type: message.imageMediaType, data: message.imageBase64 } };
        if (protocol === "google") message.rawGoogleParts = [{ inlineData: { mimeType: message.imageMediaType, data: message.imageBase64 } }];
        if (protocol === "responses") {
          message.rawResponseImagePart = { type: "input_image", image_url: raw.image_url.url };
          message.rawResponsesItem = { type: "message", role: "user", content: [message.rawResponseImagePart] };
        }
      } else if (protocol === "google") message.rawGoogleParts = [{ text: message.text }];
    }
    if (protocol === "google") current[1] = previous.at(-1);
    if (protocol === "responses") current[0].rawResponsesItem = { type: "message", role: "user", content: current[0].text };
    const proof = prove(session(previous), current);
    assert.equal(proof.verified, true, protocol);
    const output = JSON.parse(JSON.stringify(api[protocol](proof.messages)));
    const parts = protocol === "google" ? output[0].parts : output[0].content;
    assert.equal(typeof parts === "string" ? parts : parts.map(part => part.text).join(""), current[0].text, protocol);
    assert(!JSON.stringify(output).includes("__biliHostRetirementTombstone"));
    assert.doesNotMatch(JSON.stringify(output), /data:image|inlineData|"type":"image"|"type":"input_image"/);
  }
});
check("partial retirement retains only the still-live image with its actual bytes", () => {
  const current = [original[0], text("offloaded-first", placeholder(token), 1), original[3], original[4], original[5]];
  const proof = prove(session(), current);
  assert.equal(proof.verified, true); assert.equal(proof.retired, 1);
  const parts = wire(proof.messages)[0].content;
  assert.deepEqual(parts.filter(part => part.type === "image_url"), [original[4].rawOpenaiContent]);
  assert(parts.some(part => part.text?.includes(placeholder(token))));
});
check("reused host IDs retain their old owners for image-only messages and duplicate partial retirement", () => {
  const only = [handle("host-message", token, 1), image("first-image", "AQ==", 1), original.at(-1)];
  const owner = session(only), before = JSON.stringify(owner.state.messageRefs);
  const proof = prove(owner, [text("host-message", placeholder(token), 1), original.at(-1)]);
  assert.equal(proof.verified, true, "the pinned host ID may still belong to the now-empty handle");
  assert.equal(JSON.stringify(owner.state.messageRefs), before);
  assert.deepEqual(Array.from(proof.messages, message => message.id), only.map(message => message.id));
  const repeated = [handle("h1", token, 1), image("i1", "AQ==", 1), handle("h2", token, 1), image("i2", "AQ==", 1), original.at(-1)];
  const repeatedOwner = session(repeated), oldRefs = JSON.stringify(repeatedOwner.state.messageRefs);
  const current = [text("h1", placeholder(token), 1), repeated[2], { ...repeated[3], id: "i1" }, original.at(-1)];
  const partial = prove(repeatedOwner, current);
  assert.equal(partial.verified, true, "removing the first duplicate may reuse its canonical image ID for the later live occurrence");
  assert.equal(partial.retired, 1); assert.equal(JSON.stringify(repeatedOwner.state.messageRefs), oldRefs);
  assert.deepEqual(Array.from(partial.messages, message => message.id), repeated.map(message => message.id));
  assert.equal(wire(partial.messages)[0].content.filter(part => part.type === "image_url").length, 1);
});
check("duplicate attachment occurrences match by message and position without a shared SHA cache", () => {
  const previous = [...original, text("other-description", "Different screenshot context.", 3), handle("other-h", token, 3), image("other-i", "AQ==", 3)];
  const current = [...joined(), text("other-joined", "Different screenshot context." + placeholder(token), 3)];
  const proof = prove(session(previous), current);
  assert.equal(proof.verified, true); assert.equal(proof.retired, 3);
  assert.equal(proof.messages.find(message => message.id === "other-i").text, placeholder(token));
  assert.equal(JSON.stringify(wire(proof.messages)).includes("image_url"), false);
  const namedIdentity = '"capture.png" (' + token + ')';
  const namedPrevious = structuredClone(original);
  namedPrevious[1].text = namedPrevious[1].text.replace(token, namedIdentity);
  const namedCurrent = joined();
  namedCurrent[0].text = namedCurrent[0].text.replace(placeholder(token), placeholder(namedIdentity));
  assert.equal(prove(session(namedPrevious), namedCurrent).verified, true);
  namedCurrent[0].text = namedCurrent[0].text.replace('"capture.png"', '"different.png"');
  assert.equal(prove(session(namedPrevious), namedCurrent).verified, false, "the same SHA cannot hide a changed attachment identity");
});
check("blocks including a partial image pair keep their IDs, summaries and exact coverage", () => {
  const blocks = [fold("handle-only", ["h1"]), fold("rest", ["i1", "h2", "i2"]), fold("inactive", ["description"])];
  blocks[2].active = false;
  const owner = session(original, blocks), before = JSON.stringify(owner.state.blocks);
  const proof = prove(owner, joined());
  assert.equal(proof.verified, true); assert.equal(JSON.stringify(owner.state.blocks), before);
  const view = api.view(owner, proof.messages);
  assert(view); assert.deepEqual(Array.from(view.merged.filter(message => message.id.startsWith("acp_summary_")), message => message.id), ["acp_summary_handle-only", "acp_summary_rest"]);
  assert(view.merged.some(message => message.id === "description"));
});

const toolHistory = () => {
  const firstHandle = handle("unused", token, 1).text, secondHandle = handle("unused", other, 2).text;
  return [{ id: "tool-a", role: "tool", contentType: "tool-result", text: "Tool A\n" + firstHandle, toolCallId: "call-a", toolName: "inspect", wireIndex: 1 },
    { id: "tool-b", role: "tool", contentType: "tool-result", text: "Tool B\n" + secondHandle, toolCallId: "call-b", toolName: "inspect", wireIndex: 2 },
    text("tool-carrier", "Attached image(s) from tool result:", 3), image("tool-image-a", "AQ==", 3), image("tool-image-b", "Ag==", 3),
    { ...original.at(-1), wireIndex: 4 }];
};
const retiredTools = previous => [{ ...previous[0], id: "current-tool-a", text: "Tool A\n" + placeholder(token) },
  { ...previous[1], id: "current-tool-b", text: "Tool B\n" + placeholder(other) }, { ...previous.at(-1), wireIndex: 3 }];
check("PI tool images retire into tool text while their separate user carrier disappears", () => {
  const previous = toolHistory(), owner = session(previous, [fold("tools", previous.slice(0, 5).map(message => message.id))]);
  const refs = JSON.stringify(owner.state.messageRefs), blocks = JSON.stringify(owner.state.blocks);
  const proof = prove(owner, retiredTools(previous));
  assert.equal(proof.verified, true); assert.equal(proof.retired, 2);
  assert.deepEqual(Array.from(proof.messages, message => message.id), previous.map(message => message.id));
  assert.equal(JSON.stringify(owner.state.messageRefs.byRef), JSON.stringify(JSON.parse(refs).byRef));
  assert.equal(JSON.stringify(owner.state.blocks), blocks);
  const output = wire(proof.messages);
  assert.equal(output.length, 3); assert.equal(output[0].content, "Tool A\n" + placeholder(token));
  assert(!JSON.stringify(output).includes("image_url")); assert(api.view(owner, proof.messages));
});
check("PI partial tool retirement keeps the exact remaining carrier image and every old ref", () => {
  const previous = toolHistory(), current = retiredTools(previous);
  current[1] = previous[1]; current.splice(2, 0, previous[2], previous[4]); current.at(-1).wireIndex = 4;
  const proof = prove(session(previous), current);
  assert.equal(proof.verified, true); assert.equal(proof.retired, 1);
  const output = wire(proof.messages);
  assert.deepEqual(output[2].content.filter(part => part.type === "image_url"), [previous[4].rawOpenaiContent]);
  assert.equal(output[0].content, "Tool A\n" + placeholder(token));
});
const bridgedToolHistory = () => {
  const previous = toolHistory();
  return [...previous.slice(0, 2), { id: "tool-bridge", role: "assistant", contentType: "text",
    text: "I have processed the tool results.", wireIndex: 3 },
    ...previous.slice(2).map(message => ({ ...message, wireIndex: message.wireIndex + 1 }))];
};
check("PI partial tool retirement proves its fixed assistant bridge with the remaining image", () => {
  const previous = bridgedToolHistory(), owner = session(previous), refs = JSON.stringify(owner.state.messageRefs);
  const current = previous.filter(message => message.id !== "tool-image-a").map(message => message.id === "tool-a"
    ? { ...message, text: "Tool A\n" + placeholder(token) } : message);
  const proof = prove(owner, current);
  assert.equal(proof.verified, true); assert.equal(proof.retired, 1);
  assert.equal(JSON.stringify(owner.state.messageRefs), refs);
  assert.deepEqual(wire(proof.messages), wire(current));
  assert.equal(proof.messages.find(message => message.id === "tool-bridge").text, previous[2].text);
});
check("PI all-image retirement can remove its fixed bridge and carrier, including cold continuation", () => {
  const previous = bridgedToolHistory(), owner = session(previous, [fold("bridge", previous.slice(0, -1).map(message => message.id))]);
  const refs = JSON.stringify(owner.state.messageRefs), blocks = JSON.stringify(owner.state.blocks), current = retiredTools(previous);
  const proof = prove(owner, current);
  assert.equal(proof.verified, true); assert.equal(proof.retired, 2);
  assert.deepEqual(Array.from(proof.messages, message => message.id), previous.map(message => message.id));
  assert.equal(JSON.stringify(owner.state.messageRefs), refs); assert.equal(JSON.stringify(owner.state.blocks), blocks);
  assert.deepEqual(wire(proof.messages), wire(current)); assert(api.view(owner, proof.messages));
  assert.equal(proof.messages.find(message => message.id === "tool-bridge").__biliHostRetirementTombstone, true);
  const continued = [...current, text("bridge-tail", "Continue.", 4)], coldOwner = session(proof.messages);
  coldOwner.lastMessages = []; coldOwner.lastMessagesFolded = true;
  savedRows = proof.messages.map((message, seq) => ({ msgId: message.id, seq, ts: 1000, content: JSON.stringify(message) }));
  try {
    const cold = prove(coldOwner, continued);
    assert.equal(cold.verified, true); assert.equal(cold.retired, 0);
    assert.deepEqual(wire(cold.messages).slice(0, wire(current).length), wire(current));
  } finally { savedRows = []; }
});
check("PI keeps or reuses the fixed bridge when a user follows fully retired tool results", () => {
  const previous = bridgedToolHistory().slice(0, -1), tools = retiredTools([...previous, original.at(-1)]).slice(0, 2);
  const first = prove(session(previous), tools);
  assert.equal(first.verified, true);
  const current = [...tools, previous[2], text("bridge-user", "Continue.", 4)];
  for (const prior of [previous, first.messages]) {
    const owner = session(prior), refs = JSON.stringify(owner.state.messageRefs), proof = prove(owner, current);
    assert.equal(proof.verified, true); assert.deepEqual(wire(proof.messages), wire(current));
    assert.equal(JSON.stringify(owner.state.messageRefs), refs);
  }
});
check("PI bridge handling never omits an ordinary assistant or accepts an edited remaining bridge", () => {
  const previous = bridgedToolHistory(), current = previous.filter(message => message.id !== "tool-image-a")
    .map(message => message.id === "tool-a" ? { ...message, text: "Tool A\n" + placeholder(token) } : message);
  const edited = structuredClone(current); edited.find(message => message.id === "tool-bridge").text += " Edited.";
  const ordinary = structuredClone(previous); ordinary[2].text = "An actual assistant answer.";
  const opaque = structuredClone(previous); opaque[2].rawOpenaiMessage = { role: "assistant", content: opaque[2].text, name: "actual-author" };
  for (const [prior, incoming] of [[previous, edited], [ordinary, retiredTools(ordinary)], [opaque, retiredTools(opaque)]]) {
    const owner = session(prior), refs = JSON.stringify(owner.state.messageRefs);
    assert.equal(prove(owner, incoming).verified, false); assert.equal(JSON.stringify(owner.state.messageRefs), refs);
  }
});
check("native placeholders with brackets and escaped quotes in the access path preserve user and tool refs", () => {
  const path = '/Users/review]images/截图"\\folder/image.png';
  const suffix = " Normalized copy (read-only; may be resized or re-encoded): " + JSON.stringify(path) +
    " (1x1px, image/png). Source dimensions, format, and byte size may differ. Copy to a writable path ending in .png before editing.";
  const omitted = "[image omitted to fit request image limits; " + token + "." + suffix + "]";
  const userPrevious = [handle("path-h", token, 1), image("path-i", "AQ==", 1), original.at(-1)];
  const userCurrent = [text("path-current", omitted, 1), original.at(-1)];
  const toolPrevious = [{ id: "path-tool", role: "tool", contentType: "tool-result", text: "Image " + token +
    "; request preview 1x1px." + suffix, toolCallId: "path-call", wireIndex: 1 },
    text("path-carrier", "Attached image(s) from tool result:", 2), image("path-image", "AQ==", 2),
    { ...original.at(-1), wireIndex: 3 }];
  const toolCurrent = [{ ...toolPrevious[0], text: omitted }, { ...original.at(-1), wireIndex: 2 }];
  for (const [previous, current] of [[userPrevious, userCurrent], [toolPrevious, toolCurrent]]) {
    const owner = session(previous), refs = JSON.stringify(owner.state.messageRefs), proof = prove(owner, current);
    assert.equal(proof.verified, true); assert.equal(proof.retired, 1); assert.deepEqual(wire(proof.messages), wire(current));
    assert.equal(JSON.stringify(owner.state.messageRefs), refs);
  }
});
check("matching attachment identities cannot admit non-native or truncated placeholder bodies", () => {
  for (const omitted of ["[image omitted to fit request image limits; " + token + ". An edited body.]",
    placeholder(token).slice(0, -1), "[image omitted to fit request image limits; " + token +
      '. Normalized copy (read-only; may be resized or re-encoded): "unterminated]']) {
    const userPrevious = [handle("h", token, 1), image("i", "AQ==", 1), original.at(-1)];
    const toolPrevious = [{ id: "t", role: "tool", contentType: "tool-result", text: handle("unused", token, 1).text,
      toolCallId: "call", wireIndex: 1 }, text("c", "Attached image(s) from tool result:", 2), image("i", "AQ==", 2),
      { ...original.at(-1), wireIndex: 3 }];
    for (const [previous, current] of [[userPrevious, [text("new", omitted, 1), original.at(-1)]],
      [toolPrevious, [{ ...toolPrevious[0], text: omitted }, { ...original.at(-1), wireIndex: 2 }]]]) {
      const owner = session(previous), refs = JSON.stringify(owner.state.messageRefs);
      assert.equal(prove(owner, current).verified, false); assert.equal(JSON.stringify(owner.state.messageRefs), refs);
    }
  }
});
check("retirement requires the complete original native handle and never deletes authored suffix text", () => {
  for (const value of ["Image " + token + "; request preview 1x1px.",
    handle("unused", token, 1).text + " AUTHORED_INSTRUCTION_MUST_NOT_DISAPPEAR",
    handle("unused", token, 1).text.replace("It may be resized", "An edited instruction may be resized")]) {
    const previous = [text("strict-h", value, 1), image("strict-i", "AQ==", 1), original.at(-1)];
    const current = [text("strict-new", placeholder(token), 1), original.at(-1)], owner = session(previous);
    const before = JSON.stringify(owner.state);
    const proof = prove(owner, current);
    assert.equal(proof.verified, false); assert.equal(JSON.stringify(owner.state), before);
    assert.deepEqual(JSON.parse(JSON.stringify(proof.messages)), current);
  }
});
check("native quoted names can contain SHA strings and preview-like text without losing user or tool continuity", () => {
  const identity = JSON.stringify('截图 ' + other + '; request preview 3x3px. "name"') + " (" + token + ")";
  const suffix = ' Normalized copy (read-only; may be resized or re-encoded): ' +
    JSON.stringify('/tmp/path; request preview 4x4px. ]图片.png') +
    ' (1x1px, image/png). Source dimensions, format, and byte size may differ. Copy to a writable path ending in .png before editing.';
  const nativeHandle = "Image " + identity + "; request preview 1x1px." + suffix;
  const omitted = "[image omitted to fit request image limits; " + identity + "." + suffix + "]";
  const userPrevious = [text("name-h", nativeHandle, 1), image("name-i", "AQ==", 1), original.at(-1)];
  const toolPrevious = [{ id: "name-t", role: "tool", contentType: "tool-result", text: "TOOL_BODY\n" + nativeHandle,
    toolCallId: "name-call", wireIndex: 1 }, text("name-c", "Attached image(s) from tool result:", 2),
    image("name-i", "AQ==", 2), { ...original.at(-1), wireIndex: 3 }];
  for (const [previous, current] of [[userPrevious, [text("name-new", omitted, 1), original.at(-1)]],
    [toolPrevious, [{ ...toolPrevious[0], text: "TOOL_BODY\n" + omitted }, { ...original.at(-1), wireIndex: 2 }]]]) {
    const owner = session(previous), before = JSON.stringify(owner.state.messageRefs), proof = prove(owner, current);
    assert.equal(proof.verified, true); assert.equal(proof.retired, 1);
    assert.equal(JSON.stringify(owner.state.messageRefs), before); assert.deepEqual(wire(proof.messages), wire(current));
  }
});
check("unknown Responses item or text sidecars cannot be discarded by a retirement proof", () => {
  for (const old of [true, false]) for (const mutate of [
    item => { item.status = "in_progress"; },
    item => { item.type = "unknown_message"; },
    item => { item.content[0].annotations = [{ text: "VISIBLE_ANNOTATION" }]; },
    item => { item.content[0].type = "input_file"; },
  ]) {
    const previous = structuredClone(original), current = joined(), message = old ? previous[0] : current[0];
    message.rawResponsesItem = { type: "message", role: "user", content: [{ type: "input_text", text: message.text }] };
    mutate(message.rawResponsesItem);
    const owner = session(previous), before = JSON.stringify(owner.state);
    assert.equal(prove(owner, current).verified, false); assert.equal(JSON.stringify(owner.state), before);
  }
  const previous = structuredClone(original), current = joined();
  previous[2].rawOpenaiContentParts = [{ type: "input_audio", input_audio: { data: "AQ==", format: "wav" } }];
  assert.equal(prove(session(previous), current).verified, false, "retiring pixels cannot retire an opaque audio sidecar");
});
check("successive partial and full retirements preserve every original user and bridged-tool occurrence", () => {
  const userPartial = [original[0], text("partial", placeholder(token), 1), original[3], original[4], original[5]];
  const toolPrevious = bridgedToolHistory(), toolPartial = toolPrevious.filter(message => message.id !== "tool-image-a")
    .map(message => message.id === "tool-a" ? { ...message, text: "Tool A\n" + placeholder(token) } : message);
  for (const [previous, partial, current] of [[original, userPartial, joined("\n")],
    [toolPrevious, toolPartial, retiredTools(toolPrevious)]]) {
    const first = prove(session(previous), partial), second = prove(session(first.messages), current);
    assert.equal(first.verified, true); assert.equal(first.retired, 1);
    assert.equal(second.verified, true); assert.equal(second.retired, 1);
    assert.deepEqual(Array.from(second.messages, message => message.id), previous.map(message => message.id));
    const normalizeText = rows => rows.map(row => ({ ...row, content: Array.isArray(row.content) && row.content.every(part => part.type === "text")
      ? row.content.map(part => part.text).join("") : row.content }));
    const output = wire(second.messages);
    assert.deepEqual(normalizeText(output), normalizeText(wire(current)));
    const third = prove(session(second.messages), [...current, text("successive-tail", "Continue.", current.at(-1).wireIndex + 1)]);
    assert.equal(third.verified, true); assert.deepEqual(wire(third.messages).slice(0, output.length), output);
  }
});
check("all ordered four-image user retirement subsets survive successive batches and cold recovery", () => {
  const identities = Array.from({ length: 4 }, (_, index) => hash("user-matrix-" + index));
  const previous = [text("matrix-empty", "", 1), text("matrix-intro", "Inspect.", 1)];
  for (let index = 0; index < 4; index++) previous.push(handle("matrix-h" + index, identities[index], 1),
    image("matrix-i" + index, index + "A==", 1), text("matrix-gap" + index, index % 2 ? "" : " ", 1));
  previous.push(original.at(-1));
  const project = mask => {
    const rows = previous.slice(0, 2);
    for (let index = 0; index < 4; index++) rows.push(...(mask & (1 << index)
      ? [text("matrix-off" + index, placeholder(identities[index]), 1)] : previous.slice(2 + index * 3, 4 + index * 3)), previous[4 + index * 3]);
    return mask === 15 ? [text("matrix-all", rows.map(message => message.text).join("\n"), 1), previous.at(-1)] : [...rows, previous.at(-1)];
  };
  for (let firstMask = 1; firstMask < 16; firstMask++) {
    const first = prove(session(previous), project(firstMask));
    assert.equal(first.verified, true, "first mask " + firstMask);
    for (let nextMask = firstMask; nextMask < 16; nextMask++) if ((firstMask & nextMask) === firstMask) {
      const owner = session(first.messages, [fold("user-matrix", previous.slice(0, -1).map(message => message.id))]);
      const before = JSON.stringify(owner.state), second = prove(owner, project(nextMask));
      assert.equal(second.verified, true, "user masks " + firstMask + " -> " + nextMask);
      assert.equal(JSON.stringify(owner.state), before); assert(api.view(owner, second.messages));
      assert.deepEqual(Array.from(second.messages, message => message.id), previous.map(message => message.id));
      const expectedText = project(nextMask)[0].text;
      if (nextMask === 15) assert.equal(wire(second.messages)[0].content.map(part => part.text).join(""), expectedText);
      const current = [...project(nextMask), text("matrix-tail", "Continue.", 3)];
      owner.lastMessages = []; owner.lastMessagesFolded = true;
      savedRows = second.messages.map((message, seq) => ({ seq, msgId: message.id, ts: message.ts, content: JSON.stringify(message) }));
      try {
        const cold = prove(owner, current); assert.equal(cold.verified, true);
        assert.deepEqual(wire(cold.messages).slice(0, 2), wire(second.messages));
      } finally { savedRows = []; }
    }
  }
});
check("multiple PI tool runs retain every occurrence through all ordered retirement subsets", () => {
  for (const bridge of [false, true]) {
    const identities = Array.from({ length: 4 }, (_, index) => hash("tool-matrix-" + index)), previous = [];
    const append = rows => {
      const wireIndex = new Set(previous.map(message => message.wireIndex)).size + 1;
      previous.push(...rows.map(message => ({ ...message, wireIndex })));
    };
    for (let run = 0; run < 2; run++) {
      for (let index = run * 2; index < run * 2 + 2; index++) append([{ id: "matrix-tool" + index, role: "tool", contentType: "tool-result",
        text: "Tool " + index + "\n" + handle("unused", identities[index], 0).text, toolCallId: "matrix-call" + index, toolName: "inspect" }]);
      if (bridge) append([{ id: "matrix-bridge" + run, role: "assistant", contentType: "text", text: "I have processed the tool results." }]);
      append([text("matrix-carrier" + run, "Attached image(s) from tool result:", 0),
        ...Array.from({ length: 2 }, (_, index) => image("matrix-image" + (run * 2 + index), index + "A==", 0))]);
      append([{ ...original.at(-1), id: "matrix-reply" + run }]);
    }
    const project = mask => {
      const current = []; let wireIndex = 1;
      for (let run = 0; run < 2; run++) {
        for (let index = run * 2; index < run * 2 + 2; index++) current.push({ ...previous.find(message => message.id === "matrix-tool" + index), wireIndex: wireIndex++,
          text: "Tool " + index + "\n" + (mask & (1 << index) ? placeholder(identities[index]) : handle("unused", identities[index], 0).text) });
        const live = [run * 2, run * 2 + 1].filter(index => !(mask & (1 << index)));
        if (live.length) {
          if (bridge) current.push({ ...previous.find(message => message.id === "matrix-bridge" + run), wireIndex: wireIndex++ });
          current.push({ ...previous.find(message => message.id === "matrix-carrier" + run), wireIndex },
            ...live.map(index => ({ ...previous.find(message => message.id === "matrix-image" + index), wireIndex })));
          wireIndex++;
        }
        current.push({ ...previous.find(message => message.id === "matrix-reply" + run), wireIndex: wireIndex++ });
      }
      return current;
    };
    for (let firstMask = 1; firstMask < 16; firstMask++) {
      const first = prove(session(previous), project(firstMask)); assert.equal(first.verified, true);
      for (let nextMask = firstMask; nextMask < 16; nextMask++) if ((firstMask & nextMask) === firstMask) {
        const owner = session(first.messages, [fold("tool-matrix", previous.map(message => message.id))]), before = JSON.stringify(owner.state);
        const second = prove(owner, project(nextMask));
        assert.equal(second.verified, true, "tool masks " + firstMask + " -> " + nextMask + "; bridge=" + bridge);
        assert.equal(JSON.stringify(owner.state), before); assert(api.view(owner, second.messages));
        assert.deepEqual(Array.from(second.messages, message => message.id), previous.map(message => message.id));
        assert.deepEqual(wire(second.messages), wire(project(nextMask)));
        const next = prove(session(second.messages), [...project(nextMask), text("matrix-tail", "Continue.", project(nextMask).at(-1).wireIndex + 1)]);
        assert.equal(next.verified, true); assert.deepEqual(wire(next.messages).slice(0, wire(second.messages).length), wire(second.messages));
      }
    }
  }
});
check("PI retired tool carriers stay absent on pure append and persisted cold continuation", () => {
  const previous = toolHistory(), current = retiredTools(previous), first = prove(session(previous), current);
  assert.equal(first.verified, true);
  const appended = [...current, text("tool-tail", "Continue.", 4)];
  const next = prove(session(first.messages), appended);
  assert.equal(next.verified, true); assert.equal(next.retired, 0);
  assert.deepEqual(wire(next.messages).slice(0, 3), wire(first.messages));
  const owner = session(first.messages); owner.lastMessages = []; owner.lastMessagesFolded = true;
  savedRows = first.messages.map((message, seq) => ({ msgId: message.id, seq, ts: 1000, content: JSON.stringify(message) }));
  try { const cold = prove(owner, appended); assert.equal(cold.verified, true); assert.deepEqual(wire(cold.messages), wire(next.messages)); }
  finally { savedRows = []; }
});
check("an appended PI carrier receives a fresh generated occurrence id when retirement reissues an older id", () => {
  const previous = toolHistory();
  previous[2].id = "h_aaaaaaaaaaaaaaaa";
  previous[3].id = "h_bbbbbbbbbbbbbbbb";
  const current = [...retiredTools(previous),
    { ...previous[0], id: "new-tool", text: "Tool A\n" + handle("unused", token, 4).text, toolCallId: "new-call", wireIndex: 4 },
    { ...previous[2], wireIndex: 5 }, { ...previous[3], wireIndex: 5 }];
  const owner = session(previous), oldRefs = JSON.stringify(owner.state.messageRefs.byRef);
  const proof = prove(owner, current);
  assert.equal(proof.verified, true); assert.equal(proof.retired, 2);
  assert.equal(JSON.stringify(owner.state.messageRefs.byRef), oldRefs);
  assert.equal(proof.messages.find(message => message.id === previous[2].id).text, "");
  assert.equal(proof.messages.at(-2).id, "h_aaaaaaaaaaaaaaaa_1");
  assert.equal(proof.messages.at(-1).id, "h_bbbbbbbbbbbbbbbb_1");
  const next = prove(session(proof.messages), [...current, text("later", "Keep going.", 6)]);
  assert.equal(next.verified, true);
  assert.deepEqual(wire(next.messages).slice(0, 5), wire(proof.messages));
  const collision = structuredClone(current); collision.at(-2).id = "tool-a";
  assert.equal(prove(session(previous), collision).verified, false, "an explicit host id cannot silently borrow an old owner");
});
check("unsafe generated occurrence suffixes fail closed instead of stalling ID allocation", () => {
  for (const suffix of ["9007199254740991", "9007199254740992", "9".repeat(400)]) {
    const previous = toolHistory(), reused = "h_aaaaaaaaaaaaaaaa_" + suffix;
    previous[2].id = reused;
    const current = [...retiredTools(previous), { ...previous[2], wireIndex: 4 }], owner = session(previous);
    const before = JSON.stringify(owner.state), proof = prove(owner, current);
    assert.equal(proof.verified, false); assert.equal(JSON.stringify(owner.state), before);
    assert.deepEqual(JSON.parse(JSON.stringify(proof.messages)), current);
  }
});
check("PI tool retirement rejects real text/call edits, wrong attachments and unproved carrier deletion", () => {
  const previous = toolHistory();
  for (const mutate of [current => { current[0].text = "Edited\n" + placeholder(token); },
    current => { current[0].toolCallId = "different-call"; },
    current => { current[0].text = "Tool A\n" + placeholder(other); },
    current => { current[0].text = previous[0].text; }]) {
    const owner = session(previous), refs = JSON.stringify(owner.state.messageRefs), current = retiredTools(previous); mutate(current);
    assert.equal(prove(owner, current).verified, false); assert.equal(JSON.stringify(owner.state.messageRefs), refs);
  }
  const current = retiredTools(previous); current[1] = previous[1]; current.splice(2, 0, previous[2], { ...previous[4], imageBase64: "Aw==" }); current.at(-1).wireIndex = 4;
  assert.equal(prove(session(previous), current).verified, false);
});
check("the same projection and appended rounds keep an identical wire prefix", () => {
  const first = prove(session(), joined("\n"));
  const nextOwner = session(first.messages);
  const appended = [text("tail", "Continue.", 3)];
  const next = prove(nextOwner, joined("\n", appended));
  assert.equal(next.verified, true); assert.equal(next.retired, 0);
  assert.deepEqual(wire(next.messages).slice(0, 2), wire(first.messages));
});
check("cold recovery uses persisted core rows and keeps the same projection without an image cache", () => {
  const first = prove(session(), joined("\n"));
  const owner = session(first.messages); owner.lastMessages = []; owner.lastMessagesFolded = true;
  owner.metadata[constant("METADATA_ORDER")] = first.messages.map(message => message.id);
  savedRows = first.messages.map((message, seq) => ({ seq, msgId: message.id, content: JSON.stringify(message), ts: message.ts }));
  const cold = prove(owner, joined("\n"));
  assert.equal(cold.verified, true); assert.equal(cold.retired, 0);
  assert.deepEqual(wire(cold.messages), wire(first.messages));
});
check("short post-fold histories and cold recovery can prove complete persisted rows without a fold-order hint", () => {
  const owner = session(original, [fold("short", original.slice(0, 5).map(message => message.id))]);
  owner.lastMessages = []; owner.lastMessagesFolded = true;
  savedRows = original.map((message, seq) => ({ seq, msgId: message.id, content: JSON.stringify(message), ts: message.ts }));
  savedRows.push({ seq: 6, msgId: "acp_summary_short", content: JSON.stringify({ id: "acp_summary_short", role: "system", contentType: "text", text: "SUMMARY_short" }) });
  const proof = prove(owner, joined());
  assert.equal(proof.verified, true); assert.equal(proof.retired, 2);
  assert(api.view(owner, proof.messages));
  owner.metadata[constant("METADATA_ORDER")] = "invalid-order";
  assert.equal(prove(owner, joined()).verified, false);
});
check("verified omission of old reasoning preserves its ref without replaying its body", () => {
  const reasoning = { id: "thinking", role: "assistant", contentType: "reasoning", text: "PRIVATE_OLD_REASONING", reasoningContent: "PRIVATE_OLD_REASONING", wireIndex: 2 };
  const previous = [...original.slice(0, -1), reasoning, original.at(-1)];
  const proof = prove(session(previous), joined());
  assert.equal(proof.verified, true); assert.equal(proof.messages.find(message => message.id === "thinking").text, "");
  assert(!JSON.stringify(wire(proof.messages)).includes("PRIVATE_OLD_REASONING"));
});
check("real text/attachment/order/tool/history changes cannot borrow the old refs", () => {
  const call = { id: "call", role: "assistant", contentType: "tool-call", text: "{}", toolName: "inspect", toolCallId: "call-one", wireIndex: 3 };
  const result = { id: "result", role: "tool", contentType: "tool-result", text: "result", toolName: "inspect", toolCallId: "call-one", wireIndex: 4 };
  const previous = [...original, call, result];
  const candidates = [
    [text("joined-host", "Changed context." + placeholder(token) + placeholder(other), 1), original[5], call, result],
    [text("joined-host", original[0].text + placeholder(other) + placeholder(token), 1), original[5], call, result],
    [...joined(), { ...call, toolCallId: "different" }, result],
    [...joined(), call],
    [...joined().reverse(), call, result],
    [text("joined-host", original[0].text + placeholder(hash("foreign")) + placeholder(other), 1), original[5], call, result],
  ];
  for (const current of candidates) {
    const owner = session(previous), before = JSON.stringify(owner.state);
    const proof = prove(owner, current);
    assert.equal(proof.verified, false); assert.equal(JSON.stringify(owner.state), before);
    assert.deepEqual(JSON.parse(JSON.stringify(proof.messages)), current);
  }
});
check("missing store evidence and unmatched block coverage fail closed on the current host content", () => {
  savedRows = [];
  const owner = session([], [fold("missing", ["not-proved"])]); owner.lastMessagesFolded = true;
  const proof = prove(owner, joined());
  assert.equal(proof.verified, false); assert.equal(api.view(owner, proof.messages), null);
  assert(!JSON.stringify(wire(proof.messages)).includes("image_url"));
});
check("unproved retirement cannot render stale summaries even when covered core IDs still match", () => {
  const owner = session(original, [fold("stale", ["description", "h1", "i1"])]);
  const current = [text("description", "A real covered edit.", 1), text("i1", placeholder(token), 1), ...original.slice(3)];
  const proof = prove(owner, current), before = JSON.stringify(owner.state.blocks);
  assert.equal(proof.verified, false);
  const view = api.snapshot(owner, proof.messages, { pluginMode: true, hostImageRetirement: proof });
  assert.equal(view, proof.messages); assert.equal(owner.metadata.snapshotRenderDegradeReason, "host-image-retirement-proof");
  assert.equal(JSON.stringify(owner.state.blocks), before);
  assert(!JSON.stringify(view).includes("SUMMARY_stale"));
});
const responsesRuntime = mkdtempSync(join(tmpdir(), "bili-retirement-responses-check-"));
try {
  const runtime = await importBiliBindings(path, responsesRuntime, ["responsesToCore", "coreToResponses", "patchTextParts",
    "responsesToCoreWithToolImages", "patchResponsesInputWithToolImages"]);
  check("the shipped Responses converter retains split item/part evidence before retirement proof", () => {
    const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "Inspect." },
      { type: "input_text", text: handle("unused", token, 0).text }, { type: "input_image", image_url: "data:image/png;base64,AQ==" }] }];
    const current = [{ type: "message", role: "user", content: [{ type: "input_text", text: "Inspect." },
      { type: "input_text", text: placeholder(token) }] }];
    const convert = input => runtime.responsesToCore({ input: structuredClone(input) }).msgs;
    assert.equal(convert(input).length, 3); assert.equal(convert(current).length, 2);
    assert.equal(prove(session(convert(input)), convert(current)).verified, true, "plain native splitting remains supported");
    for (const old of [false, true]) for (const mutate of [item => { item.status = "VISIBLE_ITEM"; },
      item => { item.content[0].annotations = [{ text: "VISIBLE_FIRST_PART" }]; },
      item => { item.content[1].annotations = [{ text: "VISIBLE_SECOND_PART" }]; },
      item => { item.content.push({ type: "input_text", text: "", annotations: [{ text: "VISIBLE_EMPTY_PART" }] }); }]) {
      const previous = structuredClone(input), incoming = structuredClone(current), item = (old ? previous : incoming)[0];
      mutate(item);
      const opaque = convert(old ? previous : incoming);
      assert.equal(opaque.length, 1); assert.deepEqual(opaque[0].rawResponsesItem, item);
      assert.deepEqual(runtime.coreToResponses(opaque), [item], "whole-item serialization keeps every field");
      const owner = session(convert(previous)), before = JSON.stringify(owner.state);
      assert.equal(prove(owner, convert(incoming)).verified, false); assert.equal(JSON.stringify(owner.state), before);
    }
  });
  check("Responses text rewriting keeps all annotated parts intact and rejects unmappable rewrites", () => {
    for (const at of [0, 1]) {
      const parts = [{ type: "input_text", text: "alpha" }, { type: "output_text", text: "beta" }];
      parts[at].annotations = [{ text: "VISIBLE_ANNOTATION", start_index: 0, end_index: 4 }];
      const before = JSON.stringify(parts), rewritten = runtime.patchTextParts(parts, "PREFIX\nalpha\nbeta\nSUFFIX");
      assert.deepEqual(rewritten.slice(1, 3), parts); assert.equal(JSON.stringify(parts), before);
      assert.equal(rewritten[0].text, "PREFIX\n"); assert.equal(rewritten.at(-1).text, "\nSUFFIX");
      assert.throws(() => runtime.patchTextParts(parts, "a true text replacement"), /refusing to discard/);
      assert.throws(() => runtime.patchTextParts(parts, "alpha\nbeta\nalpha\nbeta"), /refusing to discard/);
    }
  });
  check("Responses part binding cannot shift annotated text or discard whole-item fields", () => {
    for (const count of [1, 2]) for (const at of new Set([0, count - 1])) for (const status of [undefined, "completed"]) {
      const content = Array.from({ length: count }, (_, index) => ({ type: "input_text", text: "segment-" + index }));
      content[at].annotations = [{ text: "ANNOTATED_SEGMENT", start_index: 0, end_index: 7 }];
      const input = [{ type: "message", role: "user", content, ...(status ? { status } : {}) }];
      const projection = runtime.responsesToCoreWithToolImages({ input: structuredClone(input) });
      const next = projection.msgs.map(message => ({ ...message, text: "PREFIX\n" + message.text + "\nSUFFIX" }));
      const output = runtime.patchResponsesInputWithToolImages(projection, next);
      assert.equal(output[0].status, status); assert.deepEqual(output[0].content.slice(1, count + 1), content);
    }
    const projection = runtime.responsesToCoreWithToolImages({ input: [{ type: "message", role: "user", status: "completed",
      content: [{ type: "input_text", text: "plain" }] }] });
    const output = runtime.patchResponsesInputWithToolImages(projection, projection.msgs.map(message => ({ ...message, text: "PREFIX\n" + message.text })));
    assert.equal(output[0].status, "completed");
  });
} finally { rmSync(responsesRuntime, { recursive: true, force: true }); }

check("fixed legacy restoration migrates completely and unknown/partial helpers are rejected", () => {
  const send = 'if(typeof wireBody==="string"){const restoredBody=__biliRestoreHostOffloads(wireBody,prepared,log2);if(restoredBody!==wireBody){outboundCopyRewritten=true;invalidateSeparatorOwnership();wireBody=restoredBody}}';
  const legacy = imageRestore093 + '\nimport{__biliRestoreHostOffloads,__biliUploadLimitReject}from"./shared.js";\n' + send + '\nasync function fetchWithTimeout(){}';
  const migrated = removeImageRestoration(legacy, "async function fetchWithTimeout(");
  assert.doesNotMatch(migrated, /__biliRestoreHostOffloads|__biliImageRestore|BILI_IMAGE_RESTORE/);
  assert(migrated.includes("function __biliUploadLimitReject("));
  assert.equal(removeImageRestoration(migrated, "async function fetchWithTimeout("), migrated);
  assert.throws(() => removeImageRestoration(legacy.replace("const __BILI_IMAGE_RESTORE_PARTS = 96", "const __BILI_IMAGE_RESTORE_PARTS = 97"), "async function fetchWithTimeout("));
  assert.throws(() => removeImageRestoration(legacy.replace("// </bili-image-restore>", ""), "async function fetchWithTimeout("));
  assert.throws(() => removeImageRestoration(legacy + imageRestore093, "async function fetchWithTimeout("));
});
check("bridge patch is byte-idempotent on the final build and rejects missing prepare seams", () => {
  assert.equal(patchHostImageRetirement(source), source);
  assert.throws(() => patchHostImageRetirement(source.replace("// <bili-host-image-retirement>", "// removed marker")));
  assert.throws(() => patchHostImageRetirement(source.replace("async function prepareGoogle(", "async function unknownPrepareGoogle(")));
  assert.throws(() => patchHostImageRetirement(source.replace("// </bili-retirement-snapshot>", "")));
  assert.throws(() => patchHostImageRetirement(source.replace("// </bili-retirement-prepare>", "")));
  assert.throws(() => patchHostImageRetirement(source.replace("// </bili-retirement-responses-split>", "")));
  assert.throws(() => patchHostImageRetirement(source.replace("// </bili-retirement-responses-text>", "")));
  assert.throws(() => patchHostImageRetirement(source.replace("// </bili-retirement-responses-bind>", "")));
});
console.log("host image retirement: " + checks + " checks passed; actual DSH/model validation is separate");
