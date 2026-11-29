function __biliSkippedRefBody(db, sessionId, prefix) {
    return db.prepare(`
        SELECT json_extract(slot.value, '$[1]') AS rawId
        FROM json_each(?) AS slot
        WHERE NOT EXISTS (
            SELECT 1 FROM messages AS m JOIN content AS c ON c.hash = m.content_hash
            WHERE m.session_id = ? AND m.seq = json_extract(slot.value, '$[0]')
              AND m.msg_id = json_extract(slot.value, '$[1]')
              AND m.content_hash = json_extract(slot.value, '$[2]')
              AND m.retired_at IS NULL
        ) LIMIT 1
    `).get(JSON.stringify(prefix), sessionId)?.rawId;
}

function __biliCheckRefBodies(db, sessionId) {
    db.exec(`CREATE VIEW IF NOT EXISTS bili_ref_body_status AS
        SELECT r.session_id, r.raw_id, r.ref, r.ord,
            CASE
                WHEN r.ref = 'BLOCKED' THEN 'blocked'
                WHEN EXISTS (
                    SELECT 1 FROM messages AS m JOIN content AS c ON c.hash = m.content_hash
                    WHERE m.session_id = r.session_id AND m.msg_id = r.raw_id AND m.retired_at IS NULL
                ) THEN 'stored'
                WHEN EXISTS (
                    SELECT 1 FROM blocks AS b JOIN content AS c ON c.hash = b.summary_hash,
                        json_each(CASE WHEN json_valid(b.payload_json) THEN b.payload_json END, '$.effectiveMessageIds') AS covered
                    WHERE b.session_id = r.session_id AND b.active = 1 AND covered.value = r.raw_id
                ) THEN 'summarized'
                WHEN EXISTS (
                    SELECT 1 FROM dead_refs AS d WHERE d.session_id = r.session_id AND d.ref = r.ref
                ) THEN 'client_history_removed'
                WHEN EXISTS (
                    SELECT 1 FROM messages AS m
                    WHERE m.session_id = r.session_id AND m.msg_id = r.raw_id AND m.retired_at IS NOT NULL
                ) THEN 'retired_from_history'
                ELSE 'missing'
            END AS body_status
        FROM refs AS r`);
    const gaps = db.prepare(`SELECT raw_id, ref FROM bili_ref_body_status
        WHERE session_id = ? AND body_status = 'missing' ORDER BY ord`).all(sessionId);
    const evidence = JSON.stringify(gaps);
    db.exec(`CREATE TABLE IF NOT EXISTS bili_ref_integrity_alert (
        session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
        evidence TEXT NOT NULL
    )`);
    const previous = db.prepare('SELECT evidence FROM bili_ref_integrity_alert WHERE session_id = ?').get(sessionId);
    if (gaps.length === 0) {
        if (previous) db.prepare('DELETE FROM bili_ref_integrity_alert WHERE session_id = ?').run(sessionId);
        return null;
    }
    if (previous?.evidence === evidence) return null;
    db.prepare(`INSERT INTO bili_ref_integrity_alert(session_id, evidence) VALUES (?, ?)
        ON CONFLICT(session_id) DO UPDATE SET evidence = excluded.evidence`).run(sessionId, evidence);
    const known = new Map(previous ? JSON.parse(previous.evidence).map(row => [row.raw_id, row.ref]) : []);
    const newGaps = gaps.filter(row => known.get(row.raw_id) !== row.ref);
    return newGaps.length > 0 ? { missing: gaps.length, newMissing: newGaps.length, refs: newGaps.slice(0, 10) } : null;
}