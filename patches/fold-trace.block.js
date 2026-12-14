// <bili-fold-trace>
const __biliFoldTraceContext = new (require("node:async_hooks").AsyncLocalStorage)();

function __biliTraceScope(write, transport, run) {
  const { randomUUID, createHash } = require("node:crypto");
  const trace = {
    id: randomUUID(),
    send: 0,
    hash: text => createHash("sha256").update(text).digest("hex"),
    emit(event, fields) {
      try {
        write("debug", "[fold-trace] " + JSON.stringify({
          v: 1, rid: trace.id, session: trace.session, transport, event, ...fields,
        }));
      } catch {}
    },
  };
  return __biliFoldTraceContext.run(trace, run);
}

function __biliTraceLabel(value) {
  return typeof value === "string" && /^[mb]\d{1,9}$/.test(value) ? value
    : Number.isSafeInteger(value) ? value : undefined;
}

function __biliTraceToken(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,160}$/.test(value) ? value : undefined;
}

function __biliTraceText(trace, text) {
  return typeof text === "string" ? [Buffer.byteLength(text), trace.hash(text)] : undefined;
}

function __biliTraceCore(trace, state, stage, messages) {
  if (!Array.isArray(messages)) return;
  trace.emit("view", { stage, count: messages.length });
  messages.forEach((msg, index) => {
    const id = typeof msg.id === "string" ? msg.id : "";
    const block = id.startsWith("acp_summary_") ? __biliTraceLabel(id.slice(12)) : undefined;
    trace.emit("message", {
      stage, index, id: id ? trace.hash(id) : undefined,
      ref: __biliTraceLabel(state?.messageRefs?.byRaw?.[id]), block,
      ledgerSeq: Number.isSafeInteger(msg.ledgerSeq) ? msg.ledgerSeq : undefined,
      role: __biliTraceToken(msg.role), kind: __biliTraceToken(msg.contentType),
      text: __biliTraceText(trace, msg.text),
      call: typeof msg.toolCallId === "string" ? trace.hash(msg.toolCallId) : undefined,
    });
  });
}

function __biliTraceCoverage(trace, session, block, rows, matchedSeqs) {
  trace.session = sanitizeSessionTag(session.id);
  const ids = new Set(block.effectiveMessageIds);
  const exact = new Map();
  const base = new Map();
  const baseOfId = id => { const value = String(id); const hash = value.indexOf("#"); return hash > 0 ? value.slice(0, hash) : value; };
  for (const row of rows) {
    exact.set(row.msgId, row);
    base.set(baseOfId(row.msgId), row);
  }
  const label = __biliTraceLabel(block.blockId);
  const fields = { block: label, start: __biliTraceLabel(block.startRef), end: __biliTraceLabel(block.endRef) };
  trace.emit("coverage", { ...fields, expected: ids.size, matchedRows: matchedSeqs.size, transcriptRows: rows.length });
  for (const id of ids) {
    const exactRow = exact.get(id);
    const baseRow = base.get(baseOfId(id));
    trace.emit("coverage-message", {
      block: label, id: trace.hash(id), ref: __biliTraceLabel(session.state?.messageRefs?.byRaw?.[id]),
      match: exactRow ? "exact" : baseRow ? "base" : "missing",
      seq: (exactRow ?? baseRow)?.seq, rowId: baseRow && !exactRow ? trace.hash(baseRow.msgId) : undefined,
    });
  }
}

function __biliTraceView(trace, session, inbound, view, outcome, tokens, source) {
  trace.session = sanitizeSessionTag(session.id);
  trace.emit("render", {
    clientView: inbound === view, fallback: __biliTraceToken(session.metadata.snapshotRenderDegradeReason),
    tailStart: session.metadata.snapshotRenderTailStart, tokens, source: __biliTraceToken(source),
    reconcile: outcome?.kind, claimed: outcome?.claims, unmatched: outcome?.unmatched,
  });
  __biliTraceCore(trace, session.state, "inbound", inbound);
  __biliTraceCore(trace, session.state, "render", view);
}

function __biliTraceCompress(trace, ctx, ranges) {
  trace.session = sanitizeSessionTag(ctx.session.id);
  const refs = ctx.session.state.messageRefs?.byRef;
  const visible = new Set(ctx.messages.map(msg => msg.id));
  const endpoint = ref => {
    const id = refs?.[ref];
    return { ref: __biliTraceLabel(ref), id: typeof id === "string" ? trace.hash(id) : undefined, visible: visible.has(id) };
  };
  trace.emit("compress", {
    ranges: ranges.map(range => [endpoint(range.startRef), endpoint(range.endRef)]),
    visible: visible.size,
  });
}

function __biliTraceWire(trace, body, transport) {
  if (typeof body !== "string" && !Buffer.isBuffer(body)) return;
  const attempt = ++trace.send;
  trace.emit("send", { attempt, route: transport ? "transport" : "http", bytes: Buffer.byteLength(body), sha256: trace.hash(body) });
  try {
    const root = JSON.parse(body);
    const parsed = root?.request ?? root;
    const groups = ["messages", "input", "contents", "system", "instructions", "systemInstruction", "system_instruction"];
    let items = 0;
    for (const group of groups) {
      const value = parsed?.[group];
      if (value == null) continue;
      const list = Array.isArray(value) ? value : [value];
      for (const [index, item] of list.entries()) {
        const json = JSON.stringify(item);
        const parts = Array.isArray(item?.content) ? item.content : Array.isArray(item?.parts) ? item.parts : [item];
        const texts = parts.map(part => __biliTraceText(trace, typeof part === "string" ? part : part?.text ?? part?.content));
        const calls = [
          item?.type === "function_call" || item?.type === "function_call_output" ? item.call_id : undefined,
          item?.tool_call_id,
          ...(Array.isArray(item?.tool_calls) ? item.tool_calls.map(call => call?.id) : []),
          ...parts.flatMap(part => [
            part?.type === "tool_use" ? part.id : part?.tool_use_id,
            part?.functionCall?.id ?? part?.functionResponse?.id,
          ]),
        ].filter(id => typeof id === "string");
        trace.emit("wire-message", {
          attempt, group, index, bytes: Buffer.byteLength(json), sha256: trace.hash(json),
          role: __biliTraceToken(item?.role), kind: __biliTraceToken(item?.type),
          parts: parts.length, texts: texts.filter(Boolean),
          calls: calls.map(id => trace.hash(id)),
          reasoning: __biliTraceText(trace, item?.reasoning_content ?? item?.reasoning),
        });
        items++;
      }
    }
    trace.emit("wire-end", { attempt, items });
  } catch {
    trace.emit("wire-unavailable", { attempt, reason: "not-inspectable" });
  }
  return attempt;
}
// </bili-fold-trace>
