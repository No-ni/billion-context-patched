// <bili-fold-archive>
const __biliArchiveAgeMs = 72 * 60 * 60 * 1000;
const __biliArchiveRecordBytes = 16 * 1024 * 1024;
const __biliArchivePayloadBytes = 240 * 1024 * 1024;
const __biliArchiveRows = 4096;
const __biliArchivePages = 65536; // 256 MiB at 4096 bytes per page.
const __biliArchiveHeader = /^(?:accept(?:-encoding|-language)?|anthropic-(?:version|beta)|content-(?:type|length|encoding)|host|openai-beta|user-agent|x-request-id|x-accel-(?:compress|rid)|x-bili-plugin(?:-(?:agent|bypass|compression|context-window|conversation|instructions-mutable|max-output|model|purpose|turn))?)$/i;

function __biliArchiveDb(create, run) {
  const fs = require("node:fs");
  const path = require("node:path");
  const dir = path.join(stateDir(), "fold-archive");
  const file = path.join(dir, "requests.sqlite");
  if (create) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(file, "a", 0o600));
  } else if (!fs.existsSync(file)) {
    return;
  }
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=25; PRAGMA page_size=4096; PRAGMA auto_vacuum=FULL; PRAGMA secure_delete=ON");
    const { max_page_count } = db.prepare("PRAGMA max_page_count=" + __biliArchivePages).get();
    if (max_page_count !== __biliArchivePages) throw new Error("archive page cap rejected");
    db.exec("BEGIN IMMEDIATE");
    db.exec(`CREATE TABLE IF NOT EXISTS capture (
      id INTEGER PRIMARY KEY, created_at INTEGER NOT NULL, rid TEXT NOT NULL,
      stage TEXT NOT NULL, attempt INTEGER NOT NULL, headers TEXT NOT NULL,
      body_encoding TEXT NOT NULL, body BLOB NOT NULL, bytes INTEGER NOT NULL
    )`);
    const now = Date.now();
    db.prepare("DELETE FROM capture WHERE created_at <= ?").run(now - __biliArchiveAgeMs);
    run?.(db, now);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

function __biliStartArchiveCleanup(server, write) {
  const prune = () => {
    try {
      __biliArchiveDb(false);
    } catch {
      write("warn", "[fold-archive] expired capture cleanup failed");
    }
  };
  prune();
  const timer = setInterval(prune, 5 * 60 * 1000).unref();
  server.once("close", () => clearInterval(timer));
}

function __biliArchiveEncoding(headers) {
  try {
    return new Headers(headers).get("content-encoding") ?? "";
  } catch {
    return "";
  }
}

function __biliArchiveCapture(trace, stage, attempt, body, headers, encoding, originalEncoding = encoding) {
  if (!trace || (!Buffer.isBuffer(body) && typeof body !== "string") || body.length === 0) return;
  const payloadBytes = Buffer.byteLength(body);
  let reason = "record-too-large";
  try {
    if (payloadBytes <= __biliArchiveRecordBytes) {
      const savedHeaders = Object.fromEntries(Array.from(new Headers(headers), ([name, value]) =>
        [name, __biliArchiveHeader.test(name) ? value : null]));
      if (originalEncoding) savedHeaders["content-encoding"] = originalEncoding;
      const headerJson = JSON.stringify(savedHeaders);
      const bytes = payloadBytes + Buffer.byteLength(headerJson) + Buffer.byteLength(encoding);
      if (bytes <= __biliArchiveRecordBytes) {
        // Serialize expiry, oldest-first eviction, and insertion across proxy processes.
        __biliArchiveDb(true, (db, now) => {
          db.prepare(`DELETE FROM capture WHERE id IN (
            SELECT id FROM (
              SELECT id, SUM(bytes) OVER (ORDER BY id DESC) AS retained_bytes,
                ROW_NUMBER() OVER (ORDER BY id DESC) AS retained_rows FROM capture
            ) WHERE retained_bytes > ? OR retained_rows >= ?
          )`).run(__biliArchivePayloadBytes - bytes, __biliArchiveRows);
          db.prepare(`INSERT INTO capture
            (created_at, rid, stage, attempt, headers, body_encoding, body, bytes)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
            now, trace.id, stage, attempt, headerJson, encoding,
            typeof body === "string" ? Buffer.from(body) : body, bytes);
        });
        reason = undefined;
      }
    }
  } catch {
    reason = "storage-unavailable";
  }
  trace.emit("archive", { stage, attempt, bytes: payloadBytes, status: reason ? "skipped" : "saved", reason });
}
// </bili-fold-archive>
