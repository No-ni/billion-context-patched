// Execute the shipped classifiers against the reported ledger and real signals.
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { uniqueBlockSpan } from "../patch-bili-client.mjs";
import { patchConflictAdaptation } from "../patch-conflict-adaptation.mjs";

const fn = (text, name) => uniqueBlockSpan(text, name, "function " + name + "(", { expression: true }).block;

export function checkConflictAdaptation(text, conflictOwner) {
  const severity = runInNewContext("(" + fn(text, "bili_conflictSeverity") + ")", { t: key => key });
  const now = Date.UTC(2026, 11, 17, 3, 33, 42);
  const ledger = (kinds, extras = {}) => ({
    events: Object.values(kinds).reduce((sum, count) => sum + count, 0), kinds,
    active: Object.values(kinds).reduce((sum, count) => sum + count, 0),
    historical: 0, activeConfirmed: 0, sibling: 0, suspected: 0, displayOnly: 0, ...extras,
  });
  let cases = 0;
  for (const kinds of [
    { "id-churn-adoption": 20 }, { "model-switch-adapted": 2 },
    { "id-churn-adoption": 3, "native-compaction": 2 },
    { "id-churn-adoption": 3, "third-party-plugin": 2 },
  ]) {
    const result = severity(ledger(kinds, { sibling: kinds["third-party-plugin"] ?? 0 }));
    assert.equal(result.signalN, 0);
    assert.equal(result.landed, false);
    assert.equal(result.neutralOnly, true);
    assert.equal(result.showHints, false);
    cases++;
  }
  for (const [kind, extras] of [
    ["unannounced-rewrite", {}], ["orphan-reap", {}],
    ["native-compaction-inferred", { activeConfirmed: 1 }],
    ["third-party-plugin", { activeConfirmed: 1 }],
  ]) {
    const result = severity(ledger({ "id-churn-adoption": 20, [kind]: 1 }, extras));
    assert.equal(result.landed, true, kind + " must still alarm");
    assert.equal(result.showHints, true);
    assert.equal(result.signalN, kind === "unannounced-rewrite" || kind === "orphan-reap" ? 1 : 0);
    assert.equal(result.hasConfirmed, extras.activeConfirmed === 1);
    cases++;
  }
  const suspected = severity(ledger({ "id-churn-adoption": 20, "third-party-plugin": 1 }, { suspected: 1 }));
  assert.equal(suspected.landed, false);
  assert.equal(suspected.showHints, false);
  assert.equal(suspected.onKey, "conflict.on_suspected");
  const viewer = severity(ledger({ "id-churn-adoption": 20, "third-party-plugin": 1 }, { displayOnly: 1 }));
  assert.equal(viewer.neutralOnly, true);
  assert.equal(viewer.landed, false);
  cases += 2;

  const functions = ["formatConflictSection", "splitConflictEvents", "fmtTime", "isNeutralEvent",
    "isSuspectedEvent", "isConfirmedConflictEvent", "conflictRemediation"];
  const format = runInNewContext(functions.map(name => fn(conflictOwner, name)).join("\n") + "\nformatConflictSection;", {
    CONFLICT_ACTIVE_WINDOW_MS: 7 * 864e5, CONFLICT_DOCS_POINTER: "docs/configuration.md",
    // Plugin inventory is outside these ID-adaptation fixtures.
    isSiblingConflictDetail: () => false, isDisplayOnlyConflictDetail: () => false,
  });
  const event = kind => ({ at: now - 60000, kind, detail: kind === "id-churn-adoption"
    ? "961/1995 incoming carry pre-turn refs of 2107 known; re-anchored every covered id (0 unmatched)"
    : "test evidence" });
  for (const kind of ["id-churn-adoption", "model-switch-adapted"]) {
    const lines = format(Array.from({ length: 20 }, () => event(kind)), now, "dsh");
    assert.match(lines[0], /^COMPRESSION ADAPTATIONS/);
    assert.match(lines.at(-1), /No action is needed/);
    assert(!lines.some(line => /^Fix/.test(line)));
    assert(!lines[0].includes("outside bili"));
    cases++;
  }
  const mixed = format([event("id-churn-adoption"), event("unannounced-rewrite")], now, "dsh");
  assert.match(mixed[0], /^COMPRESSION CONFLICTS/);
  assert(mixed.some(line => line.includes("UNCONFIRMED")));
  assert(mixed.some(line => /^Fix/.test(line)));
  assert(!mixed.some(line => line.includes("No action is needed")));
  cases++;

  // A known pre-fix classifier must reproduce the reported false alarm. Use
  // the same shipped function and remove only the three adaptation decisions.
  const oldSeverity = fn(text, "bili_conflictSeverity")
    .replace(/        const handledAdaptationN = [^\n]+\n/, "")
    .replace(" - handledAdaptationN", "")
    .replace(" + handledAdaptationN", "");
  const before = runInNewContext("(" + oldSeverity + ")", { t: key => key })(ledger({ "id-churn-adoption": 20 }));
  assert.equal(before.signalN, 20);
  assert.equal(before.landed, true);
  assert.equal(before.onKey, "conflict.on_unconfirmed");
  cases++;

  // Exact old-build migration, complete idempotence, and partial/duplicate
  // rejection all run on the candidate's real functions.
  const oldAdvice = "The events above are model/provider switches or cross-build id re-mints that bili already adopted: the fold snapshot, refs and tool pairs were preserved and no history was rewritten. There is no second compressor to hunt for; no action needed.";
  const newAdvice = "These message-ID changes were fully reconciled. The fold snapshot, refs and tool pairs were preserved; no compaction boundary was created. No action is needed.";
  const oldText = text.replace(fn(text, "bili_conflictSeverity"), oldSeverity)
    .replace('lines.push(`${adaptationOnly?"COMPRESSION ADAPTATIONS":"COMPRESSION CONFLICTS"} \\u2014 ', 'lines.push(`COMPRESSION CONFLICTS \\u2014 ')
    .replace('${adaptationOnly?"Recovered message-ID adaptation; fold coverage and refs were reconciled:":foreignConfirmed||nativePresent?', '${foreignConfirmed||nativePresent?')
    .replace(newAdvice, oldAdvice);
  assert.equal(patchConflictAdaptation(oldText).text, text);
  assert.equal(patchConflictAdaptation(text).changed, false);
  assert.throws(() => patchConflictAdaptation(text.replace(" - handledAdaptationN", "")), /incomplete patch|changed internal/);
  assert.throws(() => patchConflictAdaptation(text + "\n" + fn(text, "bili_conflictSeverity")), /not unique/);
  assert.throws(() => patchConflictAdaptation(text.replace(newAdvice, oldAdvice)), /incomplete patch|changed internal/);
  cases += 5;
  return cases;
}
