// Patch the same fork metadata helpers in the proxy and complete native bundle.
import { readFileSync } from "node:fs";
import { uniqueBlockSpan } from "./patch-bili-client.mjs";

const begin = "// <bili-fork-wire-comparability>";
const end = "// </bili-fork-wire-comparability>";
const helper = readFileSync(new URL("../patches/fork-wire-comparability.block.js", import.meta.url), "utf8").trimEnd();

export function patchForkWire(source) {
  let text = source;
  const spanOf = name => uniqueBlockSpan(text, "fork wire " + name, "function " + name + "(", { expression: true });
  const change = (name, transform) => {
    const span = spanOf(name), next = transform(span.block);
    text = text.slice(0, span.start) + next + text.slice(span.end);
  };
  const replace = (body, before, after) => {
    if (body.includes(after)) return body;
    if (body.split(before).length !== 2) throw new Error("fork wire: internal anchor changed: " + before);
    return body.replace(before, after);
  };
  const counts = [begin, end].map(marker => text.split(marker).length - 1);
  if (counts.every(count => count === 0)) {
    const at = spanOf("preparePluginWireMetadata").start;
    text = text.slice(0, at) + helper + "\n" + text.slice(at);
  } else {
    if (counts.some(count => count !== 1)) throw new Error("fork wire: incomplete or duplicate helper block");
    const from = text.indexOf(begin), to = text.indexOf(end) + end.length;
    if (text.slice(from, to) !== helper) throw new Error("fork wire: helper differs; migrate or rebuild from clean upstream");
  }
  change("preparePluginWireMetadata", body => {
    body = replace(body,
      'if(parsedWire!==null&&typeof parsedWire==="object"){const wire=parsedWire;textComparable=comparableHistory(wire.messages??wire.input??wire.contents)}',
      "textComparable=__biliForkWireComparable(rawWire,parsedWire)");
    return replace(body, ",textComparable}}", ",textComparable,comparabilityVersion:__biliForkWireVersion}}");
  });
  change("rememberPluginMessages", body => {
    const match = body.match(/const (wireHash\d*)=Buffer\.isBuffer\(rawWire\)\?(createHash\d*)\("sha256"\)\.update\(rawWire\)\.digest\("hex"\):rawWire\.wireHash;/);
    if (!match) throw new Error("fork wire: snapshot hash anchor changed");
    const hash = match[1];
    body = replace(body, `if(session.metadata.publicSnapshotWireHash!==${hash}){let comparable2;`,
      `if(session.metadata.publicSnapshotWireHash!==${hash}||session.metadata.publicSnapshotComparabilityVersion!==__biliForkWireVersion){let comparable2;`);
    body = replace(body,
      'const wire=JSON.parse(rawWire.toString("utf8"));comparable2=comparableHistory(wire.messages??wire.input??wire.contents)',
      'comparable2=preparePluginWireMetadata(rawWire,JSON.parse(rawWire.toString("utf8"))).textComparable');
    return replace(body, `session.metadata.publicSnapshotWireHash=${hash};if(session.metadata.publicSnapshotTextComparable!==comparable2)`,
      `session.metadata.publicSnapshotWireHash=${hash};session.metadata.publicSnapshotComparabilityVersion=__biliForkWireVersion;changed=true;if(session.metadata.publicSnapshotTextComparable!==comparable2)`);
  });
  return { text, changed: text !== source };
}
