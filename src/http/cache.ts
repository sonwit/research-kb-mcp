import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

/** Simple key/value cache for API responses, stored in a separate SQLite file that can safely be deleted. */
export interface ResponseCache {
  get(key: string): string | undefined;
  set(key: string, value: string, ttlMs: number): void;
  close(): void;
}

export class SqliteResponseCache implements ResponseCache {
  private db: Database.Database;
  private getStmt: Database.Statement<[string, number], { value: string }>;
  private setStmt: Database.Statement<[string, string, number, number]>;

  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`CREATE TABLE IF NOT EXISTS http_cache (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      stored_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )`);
    this.db.prepare('DELETE FROM http_cache WHERE expires_at < ?').run(Date.now());
    this.getStmt = this.db.prepare('SELECT value FROM http_cache WHERE key = ? AND expires_at >= ?');
    this.setStmt = this.db.prepare(
      'INSERT OR REPLACE INTO http_cache (key, value, stored_at, expires_at) VALUES (?, ?, ?, ?)',
    );
  }

  get(key: string): string | undefined {
    return this.getStmt.get(key, Date.now())?.value;
  }

  set(key: string, value: string, ttlMs: number): void {
    const now = Date.now();
    this.setStmt.run(key, value, now, now + ttlMs);
  }

  close(): void {
    this.db.close();
  }
}

export class MemoryResponseCache implements ResponseCache {
  private map = new Map<string, { value: string; expiresAt: number }>();
  get(key: string): string | undefined {
    const hit = this.map.get(key);
    if (!hit || hit.expiresAt < Date.now()) return undefined;
    return hit.value;
  }
  set(key: string, value: string, ttlMs: number): void {
    this.map.set(key, { value, expiresAt: Date.now() + ttlMs });
  }
  close(): void {
    this.map.clear();
  }
}
