/**
 * Ring buffer of inbound requests, kept in D1.
 *
 * `wrangler tail` shows this too, but only while someone is watching. When a
 * checkout fails intermittently, or the person who can read the logs is not
 * the person who can reproduce it, a durable log is the difference between
 * knowing and guessing. The single most valuable fact it records is a
 * negative one: HighLevel never called us at all.
 *
 * Keeps the most recent LIMIT rows. Records no request bodies, so nothing
 * sensitive is stored.
 */

const LIMIT = 200;

const DDL = `CREATE TABLE IF NOT EXISTS request_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  query TEXT,
  status INTEGER,
  note TEXT
)`;

export async function record(db, entry) {
  try {
    await db.prepare(DDL).run();
    await db
      .prepare(
        `INSERT INTO request_log (at, method, path, query, status, note)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)`
      )
      .bind(Date.now(), entry.method, entry.path, entry.query || '', entry.status || 0, entry.note || '')
      .run();
    // Trim so the table cannot grow without bound.
    await db
      .prepare(
        `DELETE FROM request_log WHERE id <= (
           SELECT MAX(id) FROM request_log
         ) - ?1`
      )
      .bind(LIMIT)
      .run();
  } catch (err) {
    console.error('[requestLog] could not record:', err.message);
  }
}

export async function recent(db, limit = 60) {
  try {
    await db.prepare(DDL).run();
    const { results } = await db
      .prepare('SELECT * FROM request_log ORDER BY id DESC LIMIT ?1')
      .bind(limit)
      .all();
    return (results || []).map((r) => ({
      at: new Date(r.at).toISOString(),
      method: r.method,
      path: r.path,
      query: r.query || undefined,
      status: r.status,
      note: r.note || undefined,
    }));
  } catch (err) {
    return [{ error: err.message }];
  }
}
