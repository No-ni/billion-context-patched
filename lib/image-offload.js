import { piImageCountBudget } from "./defaults.js";

const PI_BUDGET_FAILURE = "pi-ai request images exceed the route image budget;";
const positiveInt = value => Number.isSafeInteger(value) && value > 0;

/** Select occurrences in the failed request's source order, as the host does. */
function imageOffloadTargets(session, sourceEventSeqs, minimum, quantum) {
  if (!Array.isArray(sourceEventSeqs) || typeof session?.eventAt !== "function" ||
      typeof session.deriveEventMessage !== "function" || typeof session.append !== "function") return [];
  const occurrences = [];
  const seen = new Set();
  for (const seq of sourceEventSeqs) {
    if (!Number.isSafeInteger(seq) || seq < 0 || seen.has(seq)) return [];
    seen.add(seq);
    const event = session.eventAt(seq);
    if (!event || (event.seq !== undefined && event.seq !== seq)) return [];
    if (event.type !== "user/message" && event.type !== "tool/result") continue;
    const message = session.deriveEventMessage(event);
    if (!Array.isArray(message?.content)) return [];
    let imageIndex = 0;
    for (const block of message.content) {
      if (block?.type !== "image") continue;
      if (block.offloaded !== true) occurrences.push({ seq, imageIndex });
      imageIndex++;
    }
  }
  // Cap before multiplication so huge valid failure counts cannot overflow.
  const count = minimum >= occurrences.length ? occurrences.length
    : Math.min(occurrences.length, Math.ceil(minimum / quantum) * quantum);
  const targets = [];
  for (const { seq, imageIndex } of occurrences.slice(0, count)) {
    let target = targets.at(-1);
    if (target?.seq !== seq) { target = { seq, imageIndexes: [] }; targets.push(target); }
    target.imageIndexes.push(imageIndex);
  }
  return targets;
}

/** Own a PI image-budget repair before the host's minimum-count fallback. */
export function installImageOffloadBatching(ctx, { ready, configPath, readConfig }) {
  let allowed = false, closed = false, path, lastWarning;
  const warn = error => {
    const message = String(error?.message ?? error);
    if (message === lastWarning) return;
    lastWarning = message;
    try { ctx.logger?.warn?.("bili-context-patch: could not prepare a PI image offload batch: " + message); } catch {}
  };
  const recover = (session, sourceEventSeqs, failure, signal) => {
    if (!allowed || closed || signal?.aborted || failure?.code !== "IMAGE_OFFLOAD_REQUIRED" ||
        !positiveInt(failure.offloadImages) || typeof failure.message !== "string" ||
        !failure.message.startsWith(PI_BUDGET_FAILURE)) return false;
    let targets, quantum;
    try {
      const budget = piImageCountBudget(readConfig(path));
      if (!budget) return false;
      quantum = budget.imageOffloadCountQuantum;
      targets = imageOffloadTargets(session, sourceEventSeqs, failure.offloadImages, quantum);
      lastWarning = undefined;
    } catch (error) { warn(error); return false; }
    if (targets.length === 0 || signal?.aborted) return false;
    // The durable host projection applies this one decision on retry/replay.
    // Do not edit the frozen failure or call next() after committing a repair.
    // An append failure propagates: delegating then could write a second repair.
    session.append("image/offload", { targets });
    try {
      ctx.logger?.info?.("bili-context-patch: [image-offload-batch] minimum=" + failure.offloadImages +
        " quantum=" + quantum + " offloaded=" + targets.reduce((sum, target) => sum + target.imageIndexes.length, 0));
    } catch {} // Diagnostics must not turn a committed recovery into a failure.
    return true;
  };
  ctx.on("agent/request-error", ({ agent, failure, signal }, next) => {
    if (!recover(agent?.session, agent?.session?.surface?.nodes, failure, signal)) return next();
    return Promise.resolve({ kind: "retry" });
  }, { prepend: true });
  ctx.on("compaction/summary-error", ({ session, sourceEventSeqs, error, signal }, next) => {
    if (!recover(session, sourceEventSeqs, error?.failure, signal)) return next();
    return true;
  }, { prepend: true });
  ctx.effect(() => () => { closed = true; allowed = false; });
  void ready.then(available => {
    if (closed || available === false) return;
    path = configPath();
    allowed = true;
  }).catch(warn);
}
