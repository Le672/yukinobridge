import { safeError } from './util.js';
export type LogLevel = 'info' | 'warn' | 'error';
export interface LogEntry { time: string; level: LogLevel; message: string; details?: unknown }
export class Logger {
  private readonly buffer: LogEntry[] = [];
  constructor(private readonly silent = false) {}
  log(level: LogLevel, message: string, details?: unknown): void {
    const entry: LogEntry = { time: new Date().toISOString(), level, message };
    if (details !== undefined) entry.details = details instanceof Error ? safeError(details) : details;
    this.buffer.push(entry); if (this.buffer.length > 300) this.buffer.shift();
    if (!this.silent) (level === 'info' ? console.log : console.error)(JSON.stringify(entry));
  }
  entries(): LogEntry[] { return [...this.buffer]; }
}
