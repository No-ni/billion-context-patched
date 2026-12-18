// Verification restores the separate timestamp column. Rendering keeps the
// existing stamp proofs: a first-seen storage timestamp is not a message clock.
import { uniqueBlockSpan } from "./patch-bili-client.mjs";

const changes = [
  ["LegacyViewBuilder",
    'addMessages(rows){for(const m2 of rows)this.messagesBySeq.set(m2.seq,JSON.parse(m2.content))}',
    'addMessages(rows){for(const m2 of rows){const message=JSON.parse(m2.content);if(Number.isFinite(m2.ts))message.ts=m2.ts;this.messagesBySeq.set(m2.seq,message)}}'],
  ["BatchedViewVerification",
    'addMessages(rows){for(const row of rows){const raw=JSON.parse(row.content);this.messages.set(row.seq,{sig:messageSignature(raw),raw})}}',
    'addMessages(rows){for(const row of rows){const raw=JSON.parse(row.content);if(Number.isFinite(row.ts))raw.ts=row.ts;this.messages.set(row.seq,{sig:messageSignature(raw),raw})}}'],
];

const compareBefore = 'const want=expected!==void 0&&wantIndex>=0&&wantIndex<expected.length?messageSignature(expected[wantIndex]):void 0;';
const compareAfter = 'const expectedMessage=expected!==void 0&&wantIndex>=0&&wantIndex<expected.length?expected[wantIndex]:void 0;const comparable=expectedMessage&&expectedMessage.ts===void 0&&Number.isFinite(rec.raw.ts)?{...expectedMessage,ts:rec.raw.ts}:expectedMessage;const want=comparable===void 0?void 0:messageSignature(comparable);';
const fieldsBefore = 'const fields=diffFieldNames(expected[wantIndex],rec.raw);';
const fieldsAfter = 'const fields=diffFieldNames(comparable,rec.raw);';

export function patchStorageTimestamps(source) {
  const spans = changes.map(([name, before, after]) => {
    const span = uniqueBlockSpan(source, "storage timestamps " + name, "var " + name + "=class");
    const count = needle => span.block.split(needle).length - 1;
    if (count(after) === 1 && count(before) === 0) return { ...span, current: true };
    if (count(before) !== 1 || count(after) !== 0) {
      throw new Error("storage timestamps " + name + ": changed internal anchor");
    }
    return { ...span, current: false, next: span.block.replace(before, after) };
  });
  const [legacy, verifier] = spans;
  const body = verifier.next ?? verifier.block;
  const comparison = [[compareBefore, compareAfter], [fieldsBefore, fieldsAfter]];
  const count = needle => body.split(needle).length - 1;
  const oldCompare = comparison.every(([before, after]) => count(before) === 1 && count(after) === 0);
  const newCompare = comparison.every(([before, after]) => count(after) === 1 && count(before) === 0);
  if (!oldCompare && !newCompare) {
    throw new Error("storage timestamps: changed comparison anchor");
  }
  if (!verifier.current && (newCompare || legacy.current)) {
    throw new Error("storage timestamps: incomplete reader patch");
  }
  if (!legacy.current && verifier.current && newCompare) return { text: source, changed: false };
  // Recognize the earlier local candidates, but leave production hydration
  // unchanged so disabled/unproven clocks never inherit the writer's fallback.
  legacy.next = legacy.current ? legacy.block.replace(changes[0][2], changes[0][1]) : legacy.block;
  verifier.next = body.replace(compareBefore, compareAfter).replace(fieldsBefore, fieldsAfter);
  let text = source;
  for (const span of spans.toSorted((a, b) => b.start - a.start)) {
    text = text.slice(0, span.start) + (span.next ?? span.block) + text.slice(span.end);
  }
  return { text, changed: true };
}
