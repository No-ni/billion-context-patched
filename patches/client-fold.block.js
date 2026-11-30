function __biliClientFoldRef(value) {
  if (typeof value === "string" && /^m0*\d{1,7}$/i.test(value)) value = Number(value.slice(1));
  return Number.isSafeInteger(value) && value > 0 && value <= 9999999 ? value : null;
}

function __biliClientRefIndex(refs) {
  const byId = new Map();
  const byNumber = new Map();
  const add = (id, ref) => {
    const number = __biliClientFoldRef(ref);
    if (number === null) return true;
    if (!id || (byId.has(id) && byId.get(id) !== number) ||
        (byNumber.has(number) && byNumber.get(number) !== id)) return false;
    byId.set(id, number);
    byNumber.set(number, id);
    return true;
  };
  for (const [ref, id] of Object.entries(refs?.byRef ?? {})) {
    if (typeof id !== "string" || !add(id, ref)) return null;
  }
  for (const [id, ref] of Object.entries(refs?.byRaw ?? {})) {
    if (!add(id, ref)) return null;
  }
  return { byId, byNumber };
}

function __biliClientFoldView(session, clientMsgs, log, reconciled) {
  const blocks = session.state.blocks.filter(block => block.active && !block.retired);
  if (!blocks.length || !clientMsgs.length) return null;
  const refs = __biliClientRefIndex(session.state.messageRefs);
  if (!refs) return null;
  const index = new Map();
  const carrierIds = new Set(blocks.map(block => "acp_summary_" + block.blockId));
  if (carrierIds.size !== blocks.length) return null;
  for (let i = 0; i < clientMsgs.length; i++) {
    const msg = clientMsgs[i];
    if (carrierIds.has(msg.id)) {
      if (msg.role !== "system" || msg.contentType !== "text") return null;
      continue;
    }
    index.set(msg.id, index.has(msg.id) ? -1 : i);
  }
  const covered = new Set();
  const anchors = [];
  for (const block of blocks) {
    const start = __biliClientFoldRef(block.startRef);
    const end = __biliClientFoldRef(block.endRef);
    if (!block.blockId || typeof block.summary !== "string" || !block.summary.trim() ||
        start === null || end === null || start > end || !Array.isArray(block.effectiveMessageIds)) return null;
    const firstId = refs.byNumber.get(start);
    const lastId = refs.byNumber.get(end);
    if (!firstId || !lastId) return null;
    const wanted = new Set(block.effectiveMessageIds);
    let first = clientMsgs.length;
    let last = -1;
    let moved = false;
    for (const id of wanted) {
      const at = index.get(id);
      if (at === undefined) continue;
      const ref = refs.byId.get(id);
      if (at < 0 || (ref === undefined && !reconciled)) return null;
      moved ||= ref === undefined || ref < start || ref > end;
      first = Math.min(first, at);
      last = Math.max(last, at);
      covered.add(at);
    }
    if (last < 0) return null;
    if (!moved) {
      if (!wanted.has(firstId) || !wanted.has(lastId) ||
          index.get(firstId) !== first || index.get(lastId) !== last) return null;
      for (let i = first; i <= last; i++) {
        const id = clientMsgs[i].id;
        if (carrierIds.has(id)) continue;
        const ref = refs.byId.get(id);
        if (ref === undefined || ref < start || ref > end) return null;
      }
    }
    // A moved ID means the named refs no longer describe the layout. The
    // exact covered IDs remain usable, including IDs from a complete re-anchor.
    anchors.push({ last, msg: { id: "acp_summary_" + block.blockId, role: "system", contentType: "text", text: "" } });
  }
  anchors.sort((a, b) => a.last - b.last);
  const view = [];
  let next = 0;
  let tailStart = 0;
  for (let i = 0; i < clientMsgs.length; i++) {
    if (!covered.has(i) && !carrierIds.has(clientMsgs[i].id)) view.push(clientMsgs[i]);
    while (next < anchors.length && anchors[next].last === i) {
      view.push(anchors[next++].msg);
      tailStart = view.length;
    }
  }
  if (covered.size <= anchors.length) return null;
  delete session.metadata.snapshotRenderDegradeReason;
  session.metadata.snapshotRenderTailStart = tailStart;
  log?.("info", "[snapshot-render] client-fold fallback: carried=" + anchors.length + " dropped=" + covered.size + " of " + clientMsgs.length);
  return view;
}

function __biliClientFoldAfterReconcile(session, renderMsgs, clientMsgs, log, outcome) {
  if (renderMsgs !== clientMsgs || typeof session.metadata.snapshotRenderTailStart === "number" ||
      session.metadata.snapshotRenderDegradeReason !== "block-unanchored") return renderMsgs;
  const view = typeof resolveStorageModeSafe === "function" && resolveStorageModeSafe() === "legacy"
    ? null : __biliClientFoldView(session, clientMsgs, log, outcome?.kind === "reanchored" && outcome.unmatched === 0);
  if (view) {
    // The transcript path carries timestamps from the saved rows. Apply the
    // same timestamps to exact, unambiguous IDs in the client's retained view.
    const store = typeof getStore === "function" ? getStore() : null;
    const rows = store?.unifiedMessageIdRows(__biliForkTranscriptSource(session, store));
    const stamps = new Map();
    for (const row of rows ?? []) {
      stamps.set(row.msgId, stamps.has(row.msgId) ? null : row.ts);
    }
    return view.map(message => {
      const ts = stamps.get(message.id);
      return message.ts === undefined && Number.isFinite(ts) ? { ...message, ts } : message;
    });
  }
  log?.("debug", "[snapshot-render] legacy fallback (block-unanchored)");
  return renderMsgs;
}
