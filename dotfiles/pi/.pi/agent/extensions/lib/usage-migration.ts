import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, statSync } from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

function counts(db: DatabaseSync) {
  return {
    requests: Number(db.prepare("SELECT count(*) AS n FROM requests").get()?.n),
    quota: Number(db.prepare("SELECT count(*) AS n FROM quota").get()?.n),
  };
}

export async function mergeUsageHistory(target: DatabaseSync, legacyPath: string, backupDir: string): Promise<void> {
  if (!existsSync(legacyPath)) return;
  target.exec(`CREATE TABLE IF NOT EXISTS usage_history_imports (
    source_path TEXT PRIMARY KEY, request_rows INTEGER NOT NULL, quota_rows INTEGER NOT NULL,
    imported_at INTEGER NOT NULL, backup_path TEXT NOT NULL
  )`);
  const source = new DatabaseSync(legacyPath, { readOnly: true, timeout: 5000 });
  let snapshot: DatabaseSync | undefined;
  try {
    if (!source.prepare("SELECT version FROM usage_history_meta WHERE version = 1").get()) {
      throw new Error("Unsupported legacy usage history schema");
    }
    const observed = counts(source);
    const previous = target.prepare("SELECT request_rows, quota_rows FROM usage_history_imports WHERE source_path = ?").get(legacyPath);
    if (previous?.request_rows === observed.requests && previous?.quota_rows === observed.quota) return;

    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    if ((statSync(backupDir).mode & 0o777) !== 0o700) throw new Error("Usage backups require a private directory");
    const prefix = join(backupDir, `${Date.now()}-${randomUUID()}`);
    const statsBackup = `${prefix}-stats.db`;
    const historyBackup = `${prefix}-history.db`;
    for (const path of [statsBackup, historyBackup]) closeSync(openSync(path, "wx", 0o600));
    // SQLite backup includes committed WAL data; a plain file copy can miss it.
    await backup(target, statsBackup);
    await backup(source, historyBackup);
    chmodSync(statsBackup, 0o600);
    chmodSync(historyBackup, 0o600);
    snapshot = new DatabaseSync(historyBackup);
    // Rollback journal keeps the backup self-contained, with no -wal/-shm side files.
    snapshot.exec("PRAGMA journal_mode = DELETE");
    const imported = counts(snapshot);

    target.exec("BEGIN IMMEDIATE");
    try {
      const request = target.prepare(`INSERT OR IGNORE INTO requests
        (id,timestamp,session_id,parent_session_id,cwd,source,provider,model,thinking,stop_reason,error_kind,
         input,output,cache_read,cache_write,cost,reasoning) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      for (const row of snapshot.prepare("SELECT * FROM requests").iterate()) {
        request.run(row.id, row.timestamp, row.session_id, row.parent_session_id, row.cwd, row.source,
          row.provider, row.model, row.thinking, row.stop_reason, row.error_kind,
          row.input, row.output, row.cache_read, row.cache_write, row.cost, row.reasoning);
      }
      const quota = target.prepare("INSERT OR IGNORE INTO quota (provider,fetched_at,window,remaining) VALUES (?,?,?,?)");
      for (const row of snapshot.prepare("SELECT * FROM quota").iterate()) {
        quota.run(row.provider, row.fetched_at, row.window, row.remaining);
      }
      target.prepare(`INSERT INTO usage_history_imports VALUES (?,?,?,?,?)
        ON CONFLICT(source_path) DO UPDATE SET request_rows=excluded.request_rows, quota_rows=excluded.quota_rows,
        imported_at=excluded.imported_at, backup_path=excluded.backup_path`).run(
        legacyPath, imported.requests, imported.quota, Date.now(), prefix,
      );
      target.exec("COMMIT");
    } catch (error) {
      target.exec("ROLLBACK");
      throw error;
    }
  } finally {
    snapshot?.close();
    source.close();
  }
}
