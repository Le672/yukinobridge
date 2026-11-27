import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ActionResponse, OneBotEvent, Params } from './protocol.js';

export interface StoredEvent { id: number; botId: string; receivedAt: number; event: OneBotEvent }
export interface Delivery {
  id: number; targetId: string; eventId: number; botId: string; attempts: number; body: string;
}

export class Store {
  private readonly db: DatabaseSync;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    const version = Number(this.db.prepare('PRAGMA user_version').get()!.user_version);
    if (version > 1) { this.db.close(); throw new Error('数据库版本高于当前程序支持范围，请升级程序'); }
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, bot_id TEXT NOT NULL, received_at INTEGER NOT NULL,
        post_type TEXT NOT NULL, message_id TEXT, event TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS events_bot_cursor ON events(bot_id, id);
      CREATE INDEX IF NOT EXISTS events_message ON events(bot_id, message_id);
      CREATE INDEX IF NOT EXISTS events_received ON events(received_at);
      CREATE TABLE IF NOT EXISTS audits (
        id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, bot_id TEXT NOT NULL,
        action TEXT NOT NULL, status TEXT NOT NULL, retcode INTEGER NOT NULL, duration_ms INTEGER NOT NULL, source TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS audits_time ON audits(time);
      CREATE TABLE IF NOT EXISTS plugin_kv (
        plugin TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(plugin,key));
      CREATE TABLE IF NOT EXISTS deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT, target_id TEXT NOT NULL, event_id INTEGER NOT NULL REFERENCES events(id),
        bot_id TEXT NOT NULL, body TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'pending', next_at INTEGER NOT NULL, last_error TEXT,
        UNIQUE(target_id,event_id));
      CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries(state,next_at);
      PRAGMA user_version=1;`);
  }
  append(botId: string, event: OneBotEvent, targets: string[]): StoredEvent {
    const now = Date.now(); const body = JSON.stringify(event);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db.prepare('INSERT INTO events(bot_id,received_at,post_type,message_id,event) VALUES(?,?,?,?,?)')
        .run(botId, now, event.post_type, event.message_id === undefined ? null : String(event.message_id), body);
      const id = Number(result.lastInsertRowid);
      const insert = this.db.prepare('INSERT INTO deliveries(target_id,event_id,bot_id,body,next_at) VALUES(?,?,?,?,?)');
      for (const target of targets) insert.run(target, id, botId, body, now);
      this.db.exec('COMMIT'); return { id, botId, receivedAt: now, event };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  events(options: { botId?: string; after?: number; limit?: number; postType?: string; descending?: boolean } = {}): StoredEvent[] {
    const conditions = ['id > ?']; const values: (number | string)[] = [options.after ?? 0];
    if (options.botId) { conditions.push('bot_id = ?'); values.push(options.botId); }
    if (options.postType) { conditions.push('post_type = ?'); values.push(options.postType); }
    values.push(Math.min(options.limit ?? 100, 500));
    const rows = this.db.prepare(`SELECT * FROM events WHERE ${conditions.join(' AND ')} ORDER BY id ${options.descending ? 'DESC' : 'ASC'} LIMIT ?`).all(...values);
    return rows.map(row => ({ id: Number(row.id), botId: String(row.bot_id), receivedAt: Number(row.received_at), event: JSON.parse(String(row.event)) as OneBotEvent }));
  }
  message(botId: string, id: number): OneBotEvent | undefined {
    const row = this.db.prepare('SELECT event FROM events WHERE bot_id=? AND message_id=? AND post_type=? ORDER BY id DESC LIMIT 1')
      .get(botId, String(id), 'message');
    return row ? JSON.parse(String(row.event)) as OneBotEvent : undefined;
  }
  audit(botId: string, action: string, response: ActionResponse, duration: number, source: string): void {
    this.db.prepare('INSERT INTO audits(time,bot_id,action,status,retcode,duration_ms,source) VALUES(?,?,?,?,?,?,?)')
      .run(Date.now(), botId, action, response.status, response.retcode, Math.round(duration), source);
  }
  audits(limit = 100): Params[] { return this.db.prepare('SELECT * FROM audits ORDER BY id DESC LIMIT ?').all(Math.min(limit, 500)) as Params[]; }
  stats(): Params {
    return {
      events: this.db.prepare('SELECT count(*) AS count FROM events').get()!.count,
      actions: this.db.prepare('SELECT count(*) AS count FROM audits').get()!.count,
      failures: this.db.prepare("SELECT count(*) AS count FROM audits WHERE status='failed'").get()!.count,
      pendingDeliveries: this.db.prepare("SELECT count(*) AS count FROM deliveries WHERE state='pending'").get()!.count,
      deadLetters: this.db.prepare("SELECT count(*) AS count FROM deliveries WHERE state='dead'").get()!.count,
    };
  }
  kvGet<T>(plugin: string, key: string, fallback: T): T {
    const row = this.db.prepare('SELECT value FROM plugin_kv WHERE plugin=? AND key=?').get(plugin, key);
    return row ? JSON.parse(String(row.value)) as T : fallback;
  }
  kvSet(plugin: string, key: string, value: unknown): void {
    this.db.prepare('INSERT INTO plugin_kv(plugin,key,value) VALUES(?,?,?) ON CONFLICT(plugin,key) DO UPDATE SET value=excluded.value')
      .run(plugin, key, JSON.stringify(value));
  }
  kvDelete(plugin: string, key: string): void { this.db.prepare('DELETE FROM plugin_kv WHERE plugin=? AND key=?').run(plugin, key); }
  dueDeliveries(limit = 16): Delivery[] {
    return this.db.prepare("SELECT * FROM deliveries WHERE state='pending' AND next_at<=? ORDER BY id LIMIT ?")
      .all(Date.now(), limit).map(row => ({ id: Number(row.id), targetId: String(row.target_id), eventId: Number(row.event_id),
        botId: String(row.bot_id), attempts: Number(row.attempts), body: String(row.body) }));
  }
  deliveryDone(id: number): void { this.db.prepare("UPDATE deliveries SET state='done',attempts=attempts+1,last_error=NULL WHERE id=?").run(id); }
  deliveryFailed(id: number, attempts: number, max: number, error: string, nextAt: number): void {
    this.db.prepare('UPDATE deliveries SET attempts=?,state=?,last_error=?,next_at=? WHERE id=?')
      .run(attempts, attempts >= max ? 'dead' : 'pending', error.slice(0, 300), nextAt, id);
  }
  deadLetters(limit = 100): Params[] {
    return this.db.prepare("SELECT id,target_id,event_id,bot_id,attempts,last_error,next_at FROM deliveries WHERE state='dead' ORDER BY id DESC LIMIT ?")
      .all(Math.min(limit, 500)) as Params[];
  }
  retryDelivery(id: number): boolean {
    return Number(this.db.prepare("UPDATE deliveries SET state='pending',attempts=0,next_at=? WHERE id=? AND state='dead'").run(Date.now(), id).changes) > 0;
  }
  prune(days: number): void {
    const before = Date.now() - days * 86400000;
    this.db.prepare("DELETE FROM deliveries WHERE state='done' AND event_id IN (SELECT id FROM events WHERE received_at<?)").run(before);
    this.db.prepare('DELETE FROM events WHERE received_at<? AND id NOT IN (SELECT event_id FROM deliveries)').run(before);
    this.db.prepare('DELETE FROM audits WHERE time<?').run(before);
  }
  close(): void { this.db.close(); }
}
