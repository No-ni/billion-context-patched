// Real SQLite round trips and sampled verification; all files belong to the caller.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { patchStorageTimestamps } from "../patch-storage-timestamps.mjs";

export function checkStorageTimestamps(runtime, root, source) {
  const { UnifiedStore, planIngest, loadLegacyView, BatchedViewVerification, UnifiedShadow, createStampTimestampsNode } = runtime;
  let cases = 0;
  const message = (id, ts) => ({ id, role: "user", contentType: "text", text: "body " + id,
    ...(ts === undefined ? {} : { ts }) });
  const legacy = (id, items, extra = {}) => ({
    id, createdAt: 1, lastSeen: 2, meta: {}, stats: {}, metadata: {},
    state: { blocks: [], nextBlockId: 1, nextRunId: 1,
      ...(items.some(item => Number.isFinite(item.ts)) ? {
        tsStamps: Object.fromEntries(items.filter(item => Number.isFinite(item.ts)).map(item => [item.id, item.ts])),
        timestampsHighWaterRefSeq: items.length,
        __biliForkTsVisible: items.filter(item => Number.isFinite(item.ts)).map(item => item.id),
      } : {}), messageRefs: {
      byRaw: Object.fromEntries(items.map((item, i) => [item.id, "m" + String(i + 1).padStart(5, "0")])),
      byRef: Object.fromEntries(items.map((item, i) => ["m" + String(i + 1).padStart(5, "0"), item.id])),
    } }, blockContents: new Map(), lastMessages: items, lastMessagesFolded: false, ...extra,
  });
  const index = join(root, "timestamp-roundtrip.db");
  let store = UnifiedStore.open(index, "node:sqlite");
  const rowsFor = id => ({ session: store.getSessionRow(id), messages: store.getMessages(id),
    refs: store.getRefs(id), deadRefs: store.getDeadRefs(id), blocks: store.getBlocks(id) });
  const load = (id, rows = rowsFor(id)) => loadLegacyView(rows, store.getCcrEntries(id),
    store.getStateFields(id), store.getOrphanViews(id) ?? {});
  const displayed = view => createStampTimestampsNode(true).run({ state: view.state, messages: view.lastMessages }).messages;
  const verify = expected => {
    const rows = rowsFor(expected.id);
    const verifier = new BatchedViewVerification(expected, rows.session, rows.refs, rows.deadRefs,
      store.getCcrEntries(expected.id), store.getStateFields(expected.id), store.getOrphanViews(expected.id) ?? {});
    verifier.addBlocks(rows.blocks);
    verifier.addMessages(rows.messages);
    return verifier.finish();
  };
  try {
    const items = [message("zero", 0), message("stamped", 1797439527176), message("unstamped")];
    const original = legacy("timestamp-roundtrip", items, { pluginSnapshot: items });
    assert.equal(store.ingestSession(planIngest(original), undefined, { completeLog: true }), true);
    const stored = rowsFor(original.id);
    assert.deepEqual(stored.messages.slice(0, 2).map(row => row.ts), [0, 1797439527176]);
    assert(Number.isFinite(stored.messages[2].ts), "the existing writer records a first-seen time for unstamped input");
    const bodies = items.map(({ ts, ...item }) => item);
    assert(stored.messages.every(row => !Object.hasOwn(JSON.parse(row.content), "ts")),
      "timestamps must stay outside content-addressed JSON");
    const contentHashes = stored.messages.map(row => row.contentHash);
    const restored = load(original.id);
    assert.deepEqual(restored.lastMessages, bodies, "hydration must keep storage-only times out of the message clock");
    assert.deepEqual(restored.pluginSnapshot, bodies);
    assert.deepEqual(displayed(restored), items, "only the persisted stamp proof may restore displayed times");
    assert.equal(verify(original).matches, true, "saved ts must be part of verification");
    const snapshotWithoutTimestamp = { ...original, pluginSnapshot: items.map(({ ts, ...item }) => item) };
    assert.equal(verify(snapshotWithoutTimestamp).matches, true, "first-seen metadata also normalizes an unstamped plugin snapshot");
    cases += 2;

    store.close();
    store = UnifiedStore.open(index, "node:sqlite");
    assert.deepEqual(displayed(load(original.id)), items, "cold reload must retain proven timestamps and leave the unstamped message alone");
    assert.deepEqual(rowsFor(original.id).messages.map(row => row.contentHash), contentHashes);
    assert.equal(verify(original).matches, true);
    cases++;

    const connection = new DatabaseSync(index);
    try {
      connection.prepare("UPDATE messages SET ts = ts + 1 WHERE session_id = ? AND msg_id = ?")
        .run(original.id, "zero");
      const mismatch = verify(original);
      assert.equal(mismatch.matches, false, "a real timestamp difference must not be ignored");
      assert.deepEqual(mismatch.diagnostics.tailSlot.fields, ["ts"]);
      connection.prepare("UPDATE messages SET ts = 0 WHERE session_id = ? AND msg_id = ?")
        .run(original.id, "zero");
    } finally {
      connection.close();
    }
    assert.equal(verify(original).matches, true);
    const changedBody = { ...original, lastMessages: items.map((item, i) => i === 1 ? { ...item, text: "changed body" } : item) };
    assert.equal(verify(changedBody).matches, false, "body differences must still be detected");
    const changedUnstampedBody = { ...original, lastMessages: items.map((item, i) => i === 2 ? { ...item, text: "changed unstamped body" } : item) };
    assert.equal(verify(changedUnstampedBody).matches, false, "first-seen normalization must not hide body differences");
    cases += 3;

    const invalidRows = { ...rowsFor(original.id), messages: rowsFor(original.id).messages.map((row, i) =>
      i === 0 ? { ...row, ts: Infinity } : row) };
    assert.equal(Object.hasOwn(load(original.id, invalidRows).lastMessages[0], "ts"), false);
    const missingRows = { ...stored, messages: stored.messages.map((row, i) => i === 2 ? { ...row, ts: null } : row) };
    assert.equal(Object.hasOwn(load(original.id, missingRows).lastMessages[2], "ts"), false,
      "a missing column must not fabricate a timestamp");
    const embeddedRows = { ...rowsFor(original.id), messages: rowsFor(original.id).messages.map((row, i) =>
      i === 0 ? { ...row, ts: null, content: JSON.stringify({ ...items[0], ts: 123 }) } : row) };
    assert.equal(load(original.id, embeddedRows).lastMessages[0].ts, 123, "old embedded timestamps remain readable");
    embeddedRows.messages[0].ts = 0;
    assert.equal(load(original.id, embeddedRows).lastMessages[0].ts, 123, "storage-only columns must not rewrite old embedded message clocks");
    cases += 4;

    const shadow = new UnifiedShadow("full", store, record => record);
    const id = "timestamp-continuation";
    shadow.driftedSessions.add(id);
    shadow.driftStreaks.set(id, 3);
    shadow.frozenEnvelopeIds.add(id);
    shadow.frozenEnvelopeSince.set(id, 1);
    for (let i = 1; i <= 50; i++) {
      const tail = Array.from({ length: i }, (_, n) => message("continuation-" + n, 1797439527176 + n));
      const current = legacy(id, tail);
      shadow.record(current, { lastMessages: tail, lastMessagesFolded: false });
    }
    assert.equal(shadow.stats.ingests, 50);
    assert.equal(shadow.stats.verifyDrift, 0, "continued stamped turns must converge");
    assert.equal(shadow.stats.verifySamples, 3);
    assert.equal(shadow.stats.verifyOk, 3);
    assert(shadow.stats.deltaIngests >= 48, "a clean sample must restore the delta path");
    assert.equal(shadow.frozenEnvelopeIds.size, 0, "a historical drift freeze must clear");
    assert.equal(shadow.driftedSessions.size, 0);
    assert.equal(load(id).lastMessages.length, 50);
    assert.equal(displayed(load(id))[0].ts, 1797439527176);
    cases++;

    const unstampedShadow = new UnifiedShadow("full", store, record => record);
    const unstampedId = "timestamp-optional-continuation";
    for (let i = 1; i <= 25; i++) {
      const tail = Array.from({ length: i }, (_, n) => message("optional-" + n));
      unstampedShadow.record(legacy(unstampedId, tail), { lastMessages: tail, lastMessagesFolded: false });
    }
    assert.equal(unstampedShadow.stats.ingests, 25);
    assert.equal(unstampedShadow.stats.verifySamples, 2);
    assert.equal(unstampedShadow.stats.verifyOk, 2);
    assert.equal(unstampedShadow.stats.verifyDrift, 0, "optional input timestamps must not create new drift");
    assert(unstampedShadow.stats.deltaIngests >= 24);
    assert.equal(unstampedShadow.frozenEnvelopeIds.size, 0);
    assert.equal(load(unstampedId).lastMessages.length, 25);
    const unstampedView = load(unstampedId);
    assert(unstampedView.lastMessages.every(item => !Object.hasOwn(item, "ts")));
    assert(displayed(unstampedView).every(item => !Object.hasOwn(item, "ts")),
      "enabling timestamps after cold reload must not expose first-seen storage times");
    cases++;
  } finally {
    store.close();
  }

  // Verification migration is atomic and leaves production hydration unchanged.
  const oldReader = 'addMessages(rows){for(const m2 of rows)this.messagesBySeq.set(m2.seq,JSON.parse(m2.content))}';
  const oldVerifier = 'addMessages(rows){for(const row of rows){const raw=JSON.parse(row.content);this.messages.set(row.seq,{sig:messageSignature(raw),raw})}}';
  const oldCompare = 'const want=expected!==void 0&&wantIndex>=0&&wantIndex<expected.length?messageSignature(expected[wantIndex]):void 0;';
  const oldFields = 'const fields=diffFieldNames(expected[wantIndex],rec.raw);';
  const old = "var LegacyViewBuilder=class{" + oldReader + "};var BatchedViewVerification=class{" + oldVerifier
    + 'compareMessages(key,seqs){' + oldCompare + oldFields + '}};';
  const migrated = patchStorageTimestamps(old);
  assert.equal(migrated.changed, true);
  assert.equal(patchStorageTimestamps(migrated.text).changed, false);
  assert.equal(patchStorageTimestamps(source).changed, false);
  assert.throws(() => patchStorageTimestamps(migrated.text.replace("if(Number.isFinite(row.ts))raw.ts=row.ts;", "")), /incomplete reader patch/);
  assert.throws(() => patchStorageTimestamps(old + "var LegacyViewBuilder=class{};"), /not unique/);
  assert.throws(() => patchStorageTimestamps(old.replace("m2.content", "m2.changedContent")), /changed internal anchor/);
  assert.throws(() => patchStorageTimestamps(old.replace("messageSignature(expected[wantIndex])", "changedSignature(expected[wantIndex])")), /changed comparison anchor/);
  const previousCandidate = migrated.text
    .replace('const expectedMessage=expected!==void 0&&wantIndex>=0&&wantIndex<expected.length?expected[wantIndex]:void 0;const comparable=expectedMessage&&expectedMessage.ts===void 0&&Number.isFinite(rec.raw.ts)?{...expectedMessage,ts:rec.raw.ts}:expectedMessage;const want=comparable===void 0?void 0:messageSignature(comparable);', oldCompare)
    .replace('const fields=diffFieldNames(comparable,rec.raw);', oldFields);
  assert.equal(patchStorageTimestamps(previousCandidate).text, migrated.text);
  const previousHydrationCandidate = previousCandidate.replace(oldReader,
    'addMessages(rows){for(const m2 of rows){const message=JSON.parse(m2.content);if(Number.isFinite(m2.ts))message.ts=m2.ts;this.messagesBySeq.set(m2.seq,message)}}');
  assert.equal(patchStorageTimestamps(previousHydrationCandidate).text, migrated.text,
    "the earlier local hydration candidate must migrate back to proven clock handling");
  const oldSource = source
    .replace('addMessages(rows){for(const m2 of rows){const message=JSON.parse(m2.content);if(Number.isFinite(m2.ts))message.ts=m2.ts;this.messagesBySeq.set(m2.seq,message)}}', oldReader)
    .replace('addMessages(rows){for(const row of rows){const raw=JSON.parse(row.content);if(Number.isFinite(row.ts))raw.ts=row.ts;this.messages.set(row.seq,{sig:messageSignature(raw),raw})}}', oldVerifier)
    .replace('const expectedMessage=expected!==void 0&&wantIndex>=0&&wantIndex<expected.length?expected[wantIndex]:void 0;const comparable=expectedMessage&&expectedMessage.ts===void 0&&Number.isFinite(rec.raw.ts)?{...expectedMessage,ts:rec.raw.ts}:expectedMessage;const want=comparable===void 0?void 0:messageSignature(comparable);', oldCompare)
    .replace('const fields=diffFieldNames(comparable,rec.raw);', oldFields);
  assert.equal(patchStorageTimestamps(oldSource).text, source, "old full artifact migration must reproduce the candidate bytes");
  cases += 10;
  return cases;
}
