// <bili-fork-wire-comparability>
const __biliForkWireVersion = 1;
function __biliForkWireComparable(rawWire, parsedWire) {
  if (parsedWire === null || typeof parsedWire !== "object") return false;
  const history = parsedWire.messages ?? parsedWire.input ?? parsedWire.contents;
  if (history !== undefined) return comparableHistory(history);
  // The full-resend scanner deliberately leaves messages=null. Inspect its
  // actual spans, not that placeholder, without materializing the whole list.
  if (parsedWire.messages !== null || !Buffer.isBuffer(rawWire)) return false;
  const bodyText = rawWire.toString("utf8");
  const scan = scanMessagesSpans(bodyText, "all");
  if (scan === null) return false;
  return scan.messageSpans.every(span =>
    comparableHistory(JSON.parse(bodyText.slice(span.start, span.end))));
}
// </bili-fork-wire-comparability>
