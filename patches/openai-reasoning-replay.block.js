const SIDE_REQUEST_MAX_MSGS = 10;
const REWRITE_MAX_KNOWN_RATIO = 0.5;

function __biliOpenaiReplayMatch(previous, incoming) {
  return incoming !== undefined &&
    previous.wireIndex === incoming.wireIndex &&
    previous.role === incoming.role && previous.contentType === incoming.contentType &&
    previous.text === incoming.text && previous.toolCallId === incoming.toolCallId &&
    previous.toolName === incoming.toolName &&
    previous.reasoningContent === incoming.reasoningContent &&
    previous.originalRole === incoming.originalRole &&
    JSON.stringify(previous.rawOpenaiMessage) === JSON.stringify(incoming.rawOpenaiMessage) &&
    JSON.stringify(previous.rawOpenaiContent) === JSON.stringify(incoming.rawOpenaiContent) &&
    JSON.stringify(previous.rawOpenaiContentParts) === JSON.stringify(incoming.rawOpenaiContentParts);
}

function __biliOpenaiReasoningReplay(session, incoming, rendered, knownRefs) {
  const active = session.state.blocks.filter(block => block.active && !block.retired);
  if (active.length === 0 || incoming.length < SIDE_REQUEST_MAX_MSGS) return null;
  const known = incoming.filter(message => knownRefs.has(message.id)).length;
  if (known >= incoming.length * REWRITE_MAX_KNOWN_RATIO) {
    const reasoning = new Set(incoming.filter(message => message.contentType === "reasoning").map(identitySig));
    if (!rendered.some(message => message.contentType === "reasoning" && !reasoning.has(identitySig(message)))) return null;
  }
  const stored = getStore()?.unifiedTailViewRows(session.id);
  if (!stored?.length) return null;

  const summaryIds = new Set(active.map(block => "acp_summary_" + block.blockId));
  // The first request after a fold may precede the first reconciliation.
  const order = (session.metadata[METADATA_ORDER]?.length ? session.metadata[METADATA_ORDER]
    : stored.map(row => row.msgId)).filter(id => !summaryIds.has(id));
  if (!order.length || order.length >= MAX_ORDER) return null;
  const wanted = new Set(order);
  if (wanted.size !== order.length) return null;
  const byId = new Map();
  for (const row of stored) {
    if (!wanted.has(row.msgId)) continue;
    const previous = parseRow(row.content, row.seq, row.ts);
    if (!previous || byId.has(previous.id)) return null;
    const stamp = session.state.tsStamps?.[previous.id];
    if (typeof stamp === "number" && Number.isFinite(stamp)) previous.ts = stamp;
    byId.set(previous.id, previous);
  }
  const rows = [];
  const claims = new Map();
  const omitted = new Set();
  const unchanged = new Set();
  let removed = 0;
  let position = 0;
  for (const id of order) {
    const previous = byId.get(id);
    if (!Number.isInteger(previous?.wireIndex)) return null;
    const seq = rows.length;
    const current = incoming[position];
    if (__biliOpenaiReplayMatch(previous, current)) {
      if (current.id !== previous.id) claims.set(previous.id, [current.id]);
      else unchanged.add(current.id);
      // The stored host id must carry the stable message's timestamp: the next
      // fastpath rebuilds its prefix from these rows, and a fresh stamp would
      // move the ACP time tag and break the byte-identical prefix.
      if (previous.ts !== undefined) current.ts = previous.ts;
      rows.push({
        seq, msgId: previous.id,
        msg: { ...current, ledgerSeq: previous.ledgerSeq, ts: previous.ts },
      });
      position++;
    } else if (previous.role === "assistant" && previous.contentType === "reasoning" &&
               !(current?.wireIndex === previous.wireIndex && current.contentType === "reasoning")) {
      removed++;
      omitted.add(previous.id);
      rows.push({ seq, msgId: previous.id, msg: null });
    } else {
      return null;
    }
  }
  if (position < SIDE_REQUEST_MAX_MSGS || incoming[position]?.wireIndex <= incoming[position - 1].wireIndex) return null;
  // Covered reasoning can remain in the block for retrieval on later resends.
  const anchors = session.metadata[METADATA_ANCHORS];
  const incomingIds = new Set(incoming.map(message => message.id));
  for (const block of active) {
    for (const id of block.effectiveMessageIds) {
      if (!wanted.has(id) && !incomingIds.has(id) && anchors?.[id]?.c === "reasoning") omitted.add(id);
    }
  }
  if (omitted.size === 0) return null;
  // An authoritative ID reused for a different core cannot prove continuity.
  if (incomingIds.size !== incoming.length ||
      incoming.some(message => wanted.has(message.id) && !unchanged.has(message.id))) return null;
  const seqById = new Map(rows.map(row => [row.msgId, row.seq]));
  if (seqById.size !== rows.length) return null;
  const coveredSeqs = new Set();
  const seeds = [];
  for (const block of active) {
    const seqs = new Set();
    for (const id of block.effectiveMessageIds) {
      const seq = seqById.get(id);
      if (seq !== undefined) seqs.add(seq);
      else if (!omitted.has(id)) return null;
    }
    if (!seqs.size) return null;
    for (const seq of seqs) coveredSeqs.add(seq);
    seeds.push({ blockId: block.blockId, seqs, retired: false });
  }
  const retainedRows = rows.filter(row => row.msg !== null || coveredSeqs.has(row.seq));
  const assembled = assembleView(retainedRows, seeds, coveredSeqs, retainedRows.length, incoming.slice(position));
  if (assembled === null) return null;
  return { removed, claims, omitted, view: assembled.merged, tailStart: assembled.tailStart };
}

function __biliApplyOpenaiReasoningReplay(session, clientMsgs, replay, log) {
  delete session.metadata.snapshotRenderDegradeReason;
  session.metadata.snapshotRenderTailStart = replay.tailStart;
  __biliPinViewRecord(session, clientMsgs, replay.view);
  if (replay.removed > 0) log("info", `[${session.id}] [snapshot-render] full replay removed ${replay.removed} historical reasoning core(s)`);
  return replay.view;
}

// The host re-mints raw ids while the replay keeps the stored ones on the wire.
// Known-ref accounting must still recognise the host ids next turn, so the
// stable id's ref becomes visible under every replayed alias. byRef stays on
// the stable id: that is the id the rendered prefix and block seeds use.
function __biliAdoptOpenaiReplayRefs(session, replay, log) {
  const refs = session.state?.messageRefs;
  if (!refs?.byRaw || !refs?.byRef) return 0;
  let adopted = 0;
  for (const [stableId, targets] of replay.claims) {
    const ref = refs.byRaw[stableId];
    if (typeof ref !== "string" || ref === BLOCKED_REF) continue;
    for (const target of targets) {
      if (typeof target !== "string" || target === stableId || refs.byRaw[target] !== undefined) continue;
      refs.byRaw[target] = ref;
      adopted++;
    }
  }
  if (adopted > 0) {
    log("info", `[${session.id}] [snapshot-render] replayed host id(s) adopted into the ref map: ${adopted} alias(es) for ${replay.claims.size} claimed core(s)`);
    markDirty(session);
  }
  return adopted;
}
