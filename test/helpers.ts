import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import WebSocket from 'ws';
import { configSchema } from '../src/config.js';
import type { Config } from '../src/config.js';
import { YukinoBridgeServer } from '../src/server.js';
import { Logger } from '../src/log.js';
import type { ActionResponse, OneBotEvent } from '../src/protocol.js';

export const API = 'test-api-token-at-least-32-characters';
export const ADMIN = 'test-admin-token-at-least-32-characters';
export const UPSTREAM = 'test-upstream-token-at-least-32-characters';
export async function temporaryDirectory(prefix: string): Promise<string> {
  const root = process.platform === 'win32' ? join(tmpdir(), 'opencode') : tmpdir();
  await mkdir(root, { recursive: true }); return mkdtemp(join(root, prefix));
}
export function configuration(extra: Record<string, unknown> = {}): Config {
  return configSchema.parse({ port: 0, database: ':memory:', apiToken: API, adminToken: ADMIN,
    bots: [{ id: 'alpha', selfId: 10000, type: 'mock' }], ...extra });
}
export async function setup(t: TestContext, extra: Record<string, unknown> = {}) {
  const server = new YukinoBridgeServer(configuration(extra), new Logger(true));
  const address = await server.start(); t.after(() => server.close());
  const base = `http://127.0.0.1:${address.port}`;
  const api = async (path: string, body?: unknown, token: string = API) => fetch(`${base}${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { server, base, api, wsBase: base.replace('http:', 'ws:') };
}
export function sample(overrides: Partial<OneBotEvent> = {}): OneBotEvent {
  return { time: Math.floor(Date.now() / 1000), self_id: 10000, post_type: 'message', message_type: 'private',
    message_id: 1, user_id: 20001, message: [{ type: 'text', data: { text: 'hello' } }], ...overrides };
}
export async function eventually(check: () => boolean, timeout = 2000): Promise<void> {
  const start = Date.now();
  while (!check()) { if (Date.now() - start > timeout) throw new Error('condition timed out'); await delay(10); }
}
export async function connect(url: string, token = API, headers: Record<string, string> = {}): Promise<WebSocket> {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}`, ...headers } });
  await once(ws, 'open'); return ws;
}
export function action(ws: WebSocket, request: Record<string, unknown>, timeout = 2000): Promise<ActionResponse> {
  return new Promise((resolve, reject) => {
    const done = () => { clearTimeout(timer); ws.off('message', onMessage); ws.off('close', onClose); };
    const onClose = () => { done(); reject(new Error('socket closed')); };
    const onMessage = (data: WebSocket.RawData) => {
      const value = JSON.parse(data.toString()) as ActionResponse;
      if (value.status && JSON.stringify(value.echo) === JSON.stringify(request.echo)) { done(); resolve(value); }
    };
    const timer = setTimeout(() => { done(); reject(new Error('action timeout')); }, timeout);
    ws.on('message', onMessage); ws.on('close', onClose); ws.send(JSON.stringify(request));
  });
}
