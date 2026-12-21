// <bili-host-image-retirement-view>
function __biliHostImageRetirementView(session, clientMsgs) {
  const blocks = session.state.blocks.filter(block => block.active && !block.retired);
  const summaryIds = new Set(blocks.map(block => "acp_summary_" + block.blockId));
  if (summaryIds.size !== blocks.length) return null;
  const messages = clientMsgs.filter(message => !summaryIds.has(message.id));
  const rows = messages.map((msg, seq) => ({ seq, msgId: msg.id, msg }));
  const byId = new Map(rows.map(row => [row.msgId, row.seq]));
  if (byId.size !== rows.length) return null;
  const covered = new Set(), seeds = [];
  for (const block of blocks) {
    if (typeof block.summary !== "string" || !block.summary.trim() || !block.effectiveMessageIds?.length) return null;
    const seqs = new Set();
    for (const id of block.effectiveMessageIds) {
      const seq = byId.get(id);
      if (seq === undefined) return null;
      seqs.add(seq); covered.add(seq);
    }
    seeds.push({ blockId: block.blockId, seqs, retired: false });
  }
  return assembleView(rows, seeds, covered, rows.length, []);
}
// </bili-host-image-retirement-view>
