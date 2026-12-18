// Recovered ID adaptation stays in the ledger without becoming a rewrite alarm.
import { uniqueBlockSpan } from "./patch-bili-client.mjs";

const signalBefore = 'const signalN = Math.max(0, c.events - pluginN - confirmedNativeN - handledNativeN);';
const signalAfter = 'const handledAdaptationN = (kinds["id-churn-adoption"] || 0) + (kinds["model-switch-adapted"] || 0);\n        const signalN = Math.max(0, c.events - pluginN - confirmedNativeN - handledNativeN - handledAdaptationN);';
const neutralBefore = '(siblingN + displayOnlyN + handledNativeN) > 0;';
const neutralAfter = '(siblingN + displayOnlyN + handledNativeN + handledAdaptationN) > 0;';
const headerBefore = 'lines.push(`COMPRESSION CONFLICTS \\u2014 ';
const headerAfter = 'lines.push(`${adaptationOnly?"COMPRESSION ADAPTATIONS":"COMPRESSION CONFLICTS"} \\u2014 ';
const descriptionBefore = '${foreignConfirmed||nativePresent?';
const descriptionAfter = '${adaptationOnly?"Recovered message-ID adaptation; fold coverage and refs were reconciled:":foreignConfirmed||nativePresent?';
const adviceBefore = 'The events above are model/provider switches or cross-build id re-mints that bili already adopted: the fold snapshot, refs and tool pairs were preserved and no history was rewritten. There is no second compressor to hunt for; no action needed.';
const adviceAfter = 'These message-ID changes were fully reconciled. The fold snapshot, refs and tool pairs were preserved; no compaction boundary was created. No action is needed.';

function migrate(body, label, changes) {
  const count = needle => body.split(needle).length - 1;
  const current = changes.every(([before, after]) => count(after) === 1 && count(before) === 0);
  if (current) return body;
  if (!changes.every(([before, after]) => count(before) === 1 && count(after) === 0)) {
    throw new Error(label + ": incomplete patch or changed internal anchors");
  }
  return changes.reduce((text, [before, after]) => text.replace(before, after), body);
}

export function patchConflictAdaptation(source) {
  let text = source;
  const change = (name, changes) => {
    const span = uniqueBlockSpan(text, "conflict adaptation " + name,
      "function " + name + "(", { expression: true });
    const next = migrate(span.block, "conflict adaptation " + name, changes);
    text = text.slice(0, span.start) + next + text.slice(span.end);
  };
  change("bili_conflictSeverity", [[signalBefore, signalAfter], [neutralBefore, neutralAfter]]);
  change("formatConflictSection", [[headerBefore, headerAfter], [descriptionBefore, descriptionAfter], [adviceBefore, adviceAfter]]);
  return { text, changed: text !== source };
}
