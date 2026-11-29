import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse, Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { WebSocketServer, WebSocket } from 'ws';
import type { RawData } from 'ws';
import type { Duplex } from 'node:stream';
import type { Config } from './config.js';
import { Runtime } from './runtime.js';
import { MockDriver } from './drivers/mock.js';
import { WebSocketDriver } from './drivers/websocket.js';
import { QqDriver, QQ_AUTH_OPERATIONS } from './drivers/qq.js';
import { bearer, boundedInteger, RateLimiter, safeError, secureEqual, signature } from './util.js';
import { BotError, coerceParams, failed, ok, requestSchema } from './protocol.js';
import type { Params, OneBotEvent } from './protocol.js';
import type { StoredEvent } from './store.js';
import { Logger } from './log.js';

class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }
type ApiPrincipal = { source: string; botIds?: string[]; receiveEvents: boolean };
type Peer = { socket: WebSocket; botId: string; role: 'Universal' | 'API' | 'Event'; alive: boolean; pending: number; connectedAt: number; principal: ApiPrincipal };
const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/utils.js': { file: 'utils.js', type: 'text/javascript; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/favicon.svg': { file: 'favicon.svg', type: 'image/svg+xml' },
};

export class YukinoBridgeServer {
  readonly runtime: Runtime; readonly server: Server;
  private readonly wss: WebSocketServer;
  private readonly peers = new Set<Peer>();
  private readonly reverseSockets = new Map<string, WebSocket>();
  private readonly reconnects = new Set<NodeJS.Timeout>();
  private readonly streams = new Set<ServerResponse>();
  private readonly limiter: RateLimiter;
  private readonly authLimiter = new RateLimiter(30);
  private keepAlive?: NodeJS.Timeout;
  private stopping = false;
  private closePromise?: Promise<void>;
  private unsubscribe?: () => void;
  constructor(readonly config: Config, logger = new Logger()) {
    this.runtime = new Runtime(config, logger); this.limiter = new RateLimiter(config.rateLimitPerMinute);
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch(error => {
        if (!res.headersSent) this.json(res, error instanceof HttpError ? error.status : error instanceof BotError ? 400 : 500,
          failed(error instanceof BotError ? error.code : 1500, error instanceof HttpError || error instanceof BotError ? error.message : '内部错误'));
        else res.end();
        if (!(error instanceof HttpError) && !(error instanceof BotError)) this.runtime.logger.log('error', 'HTTP 处理异常', error);
      });
    });
    this.server.requestTimeout = 30000; this.server.headersTimeout = 15000; this.server.keepAliveTimeout = 5000;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: config.maxBodyBytes, perMessageDeflate: false });
    this.server.on('upgrade', (req, socket, head) => {
      try { this.upgrade(req, socket, head); }
      catch { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); }
    });
    this.server.on('clientError', (error, socket) => {
      this.runtime.logger.log('warn', 'HTTP 请求解析失败', { code: (error as NodeJS.ErrnoException).code });
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    });
  }
  async start(): Promise<{ host: string; port: number }> {
    try {
      await this.runtime.start();
      this.unsubscribe = this.runtime.onEvent(entry => this.broadcast(entry));
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error); this.server.once('error', onError);
        this.server.listen(this.config.port, this.config.host, () => { this.server.removeListener('error', onError); resolve(); });
      });
      this.keepAlive = setInterval(() => this.heartbeat(), this.config.heartbeatMs); this.keepAlive.unref();
      for (const client of this.config.reverseClients) this.connectReverse(client);
      const address = this.server.address();
      if (!address || typeof address === 'string') throw new Error('监听地址无效');
      return { host: address.address, port: address.port };
    } catch (error) { await this.close(); throw error; }
  }
  private headers(res: ServerResponse): void {
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  }
  private json(res: ServerResponse, status: number, value: unknown): void {
    if (res.destroyed) return;
    this.headers(res); res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value));
  }
  private originAllowed(req: IncomingMessage): boolean {
    if (!req.headers.origin) return true;
    try { const url = new URL(req.headers.origin); return ['http:', 'https:'].includes(url.protocol) && url.host === req.headers.host; }
    catch { return false; }
  }
  private authenticate(req: IncomingMessage, token: string, url?: URL): void {
    if (!this.originAllowed(req)) throw new HttpError(403, '跨域访问被拒绝');
    if (!secureEqual(bearer(req, url), token)) {
      const ip = req.socket.remoteAddress ?? 'unknown';
      if (!this.authLimiter.allow(ip)) throw new HttpError(429, '鉴权失败次数过多');
      throw new HttpError(401, '令牌无效');
    }
  }
  private rate(req: IncomingMessage, scope: string): void {
    if (!this.limiter.allow(`${req.socket.remoteAddress ?? 'unknown'}:${scope}`)) throw new HttpError(429, '请求频率超过限制');
  }
  private authenticateApi(req: IncomingMessage, url: URL): ApiPrincipal {
    const token = bearer(req, url);
    const client = this.config.apiClients.find(item => secureEqual(token, item.token));
    this.authenticate(req, client?.token ?? this.config.apiToken, url);
    return client ? { source: `client:${client.id}`, botIds: client.botIds, receiveEvents: client.receiveEvents }
      : { source: 'api', receiveEvents: true };
  }
  private async body(req: IncomingMessage): Promise<Buffer> {
    const declared = Number(req.headers['content-length']);
    if (declared > this.config.maxBodyBytes) { req.resume(); throw new HttpError(413, '请求体过大'); }
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []; let bytes = 0; let tooLarge = false;
      req.on('data', (chunk: Buffer) => {
        if (tooLarge) return;
        bytes += chunk.length;
        if (bytes > this.config.maxBodyBytes) { tooLarge = true; chunks.length = 0; reject(new HttpError(413, '请求体过大')); return; }
        chunks.push(chunk);
      });
      req.on('end', () => { if (!tooLarge) resolve(Buffer.concat(chunks)); });
      req.on('error', reject); req.on('aborted', () => reject(new HttpError(400, '请求已中止')));
    });
  }
  private parseJson(body: Buffer): unknown {
    try { return body.length ? JSON.parse(body.toString('utf8')) : {}; }
    catch { throw new HttpError(400, 'JSON 无效'); }
  }
  private requireObject(value: unknown): Params {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, '需要 JSON 对象');
    return value as Params;
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.headers(res);
    if (this.stopping) throw new HttpError(503, '正在关闭');
    const url = new URL(req.url ?? '/', 'http://localhost'); const path = url.pathname;
    if (req.method === 'GET' && path === '/healthz') { this.json(res, 200, { status: 'ok', service: 'yukinobridge', version: '0.2.0' }); return; }
    if (req.method === 'GET' && STATIC[path]) {
      const entry = STATIC[path]; const data = await readFile(new URL(`../web/${entry.file}`, import.meta.url));
      res.writeHead(200, { 'Content-Type': entry.type }); res.end(data); return;
    }
    if (path.startsWith('/admin/')) { await this.admin(req, res, url); return; }
    const upstream = /^\/upstream\/([\w-]+)\/events$/.exec(path);
    if (upstream) {
      if (req.method !== 'POST') throw new HttpError(405, '仅支持 POST');
      const bot = this.config.bots.find(b => b.id === upstream[1]);
      if (!bot || bot.type !== 'http') throw new HttpError(404, 'HTTP 上游不存在');
      this.authenticate(req, bot.eventToken, url); this.rate(req, `upstream:${bot.id}`);
      const body = await this.body(req);
      if (bot.secret && !secureEqual(typeof req.headers['x-signature'] === 'string' ? req.headers['x-signature'] : undefined, signature(body, bot.secret)))
        throw new HttpError(403, '事件签名无效');
      this.runtime.ingest(bot.id, this.parseJson(body) as OneBotEvent); this.json(res, 200, {}); return;
    }
    const target = this.protocolTarget(path);
    if (!target) throw new HttpError(404, '路由不存在');
    const principal = this.authenticateApi(req, url); this.rate(req, `api:${principal.source}`);
    if (principal.botIds && !principal.botIds.includes(target.botId)) throw new HttpError(403, '调用方未获此账号授权');
    if (!['GET', 'POST'].includes(req.method ?? '')) throw new HttpError(405, '仅支持 GET/POST');
    let input: unknown;
    if (req.method === 'GET') {
      if (!target.action) throw new HttpError(400, 'GET 必须指定动作');
      input = { action: target.action, params: coerceParams(Object.fromEntries([...url.searchParams].filter(([k]) => k !== 'access_token'))) };
    } else {
      const body = await this.body(req); const contentType = req.headers['content-type']?.split(';')[0]?.trim();
      if (contentType === 'application/x-www-form-urlencoded') {
        const params = Object.fromEntries(new URLSearchParams(body.toString('utf8')));
        if (!target.action) throw new HttpError(400, '表单请求必须指定动作');
        input = { action: target.action, params: coerceParams(params) };
      } else if (contentType === 'application/json' || body.length === 0) {
        const value = this.requireObject(this.parseJson(body));
        input = target.action ? { action: target.action, params: value } : value;
      } else throw new HttpError(415, '仅支持 JSON 或表单');
    }
    this.json(res, 200, await this.runtime.call(target.botId, input, principal.source));
  }
  private protocolTarget(path: string): { botId: string; action?: string } | undefined {
    const specific = /^\/onebot\/([\w-]+)(?:\/([\w.-]+))?\/?$/.exec(path);
    if (specific) return { botId: specific[1]!, action: specific[2] };
    const first = this.config.bots[0]!.id;
    if (path === '/' || path === '/api') return { botId: first };
    const alias = /^(?:\/api)?\/([\w.-]+)\/?$/.exec(path);
    return alias ? { botId: first, action: alias[1] } : undefined;
  }
  private async admin(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    this.authenticate(req, this.config.adminToken); this.rate(req, 'admin');
    const path = url.pathname;
    if (req.method === 'GET') {
       if (path === '/admin/summary') { this.json(res, 200, this.runtime.summary()); return; }
       if (path === '/admin/readiness') {
         const bots = await Promise.all(this.config.bots.map(async bot => {
           const [status, login] = await Promise.all([
             this.runtime.call(bot.id, { action: 'get_status' }, 'admin'),
             this.runtime.call(bot.id, { action: 'get_login_info' }, 'admin'),
           ]);
           const online = status.status === 'ok' && (status.data as Params | null)?.online === true;
           const identityMatches = login.status === 'ok' && String((login.data as Params | null)?.user_id) === String(bot.selfId);
           return { id: bot.id, online, identityMatches, ready: online && identityMatches };
         }));
         const ready = bots.every(bot => bot.ready); this.json(res, ready ? 200 : 503, { ready, bots }); return;
       }
      const auth = /^\/admin\/bots\/([\w-]+)\/auth$/.exec(path);
      if (auth) {
        const driver = this.runtime.drivers.get(auth[1]!);
        if (!(driver instanceof QqDriver)) throw new HttpError(400, '该账号不是 QQ 原生驱动');
        this.json(res, 200, await driver.manage('status')); return;
      }
      if (path === '/admin/events') {
        const botId = url.searchParams.get('botId') ?? undefined;
        this.json(res, 200, this.runtime.store.events({ botId, after: boundedInteger(url.searchParams.get('after'), 0, Number.MAX_SAFE_INTEGER),
          limit: boundedInteger(url.searchParams.get('limit'), 100, 500), postType: url.searchParams.get('postType') ?? undefined,
          descending: url.searchParams.get('order') !== 'asc' })); return;
      }
      if (path === '/admin/audits') { this.json(res, 200, this.runtime.store.audits()); return; }
      if (path === '/admin/logs') { this.json(res, 200, this.runtime.logger.entries()); return; }
      if (path === '/admin/dead-letters') { this.json(res, 200, this.runtime.store.deadLetters()); return; }
      if (path === '/admin/stream') {
        if (this.streams.size >= 16) throw new HttpError(429, '管理事件流数量已达上限');
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
        res.write(': connected\n\n'); this.streams.add(res); res.on('close', () => this.streams.delete(res)); return;
      }
    }
    if (req.method === 'POST') {
      const body = this.requireObject(this.parseJson(await this.body(req)));
      const auth = /^\/admin\/bots\/([\w-]+)\/auth\/(login|logout|captcha|sms|restart)$/.exec(path);
      if (auth) {
        const driver = this.runtime.drivers.get(auth[1]!);
        if (!(driver instanceof QqDriver)) throw new HttpError(400, '该账号不是 QQ 原生驱动');
        const operation = QQ_AUTH_OPERATIONS.find(value => value === auth[2])!;
        // Authentication inputs never pass through action auditing or event persistence.
        this.json(res, 200, await driver.manage(operation, body)); return;
      }
      if (path === '/admin/action') {
        if (typeof body.botId !== 'string') throw new HttpError(400, '缺少 botId');
        this.json(res, 200, await this.runtime.call(body.botId, body.request, 'admin')); return;
      }
      if (path === '/admin/demo-message') {
        const driver = this.runtime.drivers.get(String(body.botId));
        if (!(driver instanceof MockDriver)) throw new HttpError(400, '仅演示账号支持注入');
        if (typeof body.text !== 'string' || body.text.length > 10000) throw new HttpError(400, 'text 必须为不超过 10000 字的字符串');
        for (const key of ['userId', 'groupId']) if (body[key] !== undefined && (!Number.isSafeInteger(body[key]) || Number(body[key]) <= 0)) throw new HttpError(400, `${key} 必须为正整数`);
        this.json(res, 200, driver.inject(body.text, Number(body.userId ?? 20001), body.groupId === undefined ? undefined : Number(body.groupId))); return;
      }
      const plugin = /^\/admin\/plugins\/([\w-]+)\/(enable|disable|reload)$/.exec(path);
      if (plugin) {
        if (plugin[2] === 'enable') await this.runtime.plugins.enable(plugin[1]!);
        if (plugin[2] === 'disable') await this.runtime.plugins.disable(plugin[1]!);
        if (plugin[2] === 'reload') await this.runtime.plugins.reload(plugin[1]!);
        this.json(res, 200, this.runtime.plugins.list()); return;
      }
      const retry = /^\/admin\/dead-letters\/(\d+)\/retry$/.exec(path);
      if (retry) { this.json(res, 200, { retried: this.runtime.retryDelivery(Number(retry[1])) }); return; }
    }
    throw new HttpError(404, '管理路由不存在');
  }
  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const reject = (status: number) => socket.end(`HTTP/1.1 ${status} ${status === 401 ? 'Unauthorized' : 'Rejected'}\r\nConnection: close\r\n\r\n`);
    if (this.stopping) { reject(503); return; }
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!this.originAllowed(req)) { reject(403); return; }
    const upstream = /^\/upstream\/([\w-]+)$/.exec(url.pathname);
    if (upstream) {
      const bot = this.config.bots.find(b => b.id === upstream[1]);
      if (!bot || bot.type !== 'reverse-ws') { reject(404); return; }
      try { this.authenticate(req, bot.token, url); this.rate(req, 'upgrade'); } catch (error) { reject(error instanceof HttpError ? error.status : 400); return; }
      const role = req.headers['x-client-role'];
      if (req.headers['x-self-id'] !== String(bot.selfId) || role && String(role).toLowerCase() !== 'universal') { reject(400); return; }
      this.wss.handleUpgrade(req, socket, head, ws => (this.runtime.drivers.get(bot.id) as WebSocketDriver).accept(ws)); return;
    }
    let principal: ApiPrincipal;
    try { principal = this.authenticateApi(req, url); this.rate(req, `upgrade:${principal.source}`); }
    catch (error) { reject(error instanceof HttpError ? error.status : 400); return; }
    const match = /^\/onebot\/([\w-]+)(?:\/(ws|api|event))?$/.exec(url.pathname);
    const roleName = match?.[2] ?? (url.pathname === '/api' ? 'api' : url.pathname === '/event' ? 'event' : 'ws');
    const botId = match?.[1] ?? this.config.bots[0]!.id;
    if ((!match && !['/', '/api', '/event'].includes(url.pathname)) || !this.runtime.drivers.has(botId)) { reject(404); return; }
    if (principal.botIds && !principal.botIds.includes(botId) || roleName === 'event' && !principal.receiveEvents) { reject(403); return; }
    if (this.peers.size >= 128) { reject(429); return; }
    this.wss.handleUpgrade(req, socket, head, ws => this.addPeer(ws, botId,
      roleName === 'api' || !principal.receiveEvents ? 'API' : roleName === 'event' ? 'Event' : 'Universal', principal));
  }
  private addPeer(socket: WebSocket, botId: string, role: Peer['role'], principal: ApiPrincipal = { source: 'websocket', receiveEvents: true }): void {
    const peer: Peer = { socket, botId, role, alive: true, pending: 0, connectedAt: Date.now(), principal }; this.peers.add(peer);
    socket.on('error', error => this.runtime.logger.log('warn', '下游 WebSocket 错误', error));
    socket.on('pong', () => { peer.alive = true; }); socket.on('close', () => this.peers.delete(peer));
    socket.on('message', (data, binary) => this.peerMessage(peer, data, binary));
    if (role !== 'API') this.send(peer, { time: Math.floor(Date.now() / 1000), self_id: this.runtime.drivers.get(botId)!.selfId,
      post_type: 'meta_event', meta_event_type: 'lifecycle', sub_type: 'connect' });
  }
  private peerMessage(peer: Peer, data: RawData, binary: boolean): void {
    if (peer.role === 'Event') return;
    if (binary) { peer.socket.close(1003, 'JSON text required'); return; }
    let input: unknown;
    try { input = JSON.parse(data.toString()); } catch { this.send(peer, failed(1400, 'JSON 无效')); return; }
    if (!this.limiter.allow(`ws:${peer.botId}:${peer.connectedAt}:${peer.principal.source}`) || peer.pending >= 32) {
      this.send(peer, { ...failed(1429, 'WebSocket 动作频率或并发超过限制', { execution: 'rejected', phase: 'admission', retryable: true, retry_after_ms: 1000, reason: 'websocket_capacity' }),
        ...(input && typeof input === 'object' && Object.hasOwn(input, 'echo') ? { echo: (input as Params).echo } : {}) }); return;
    }
    peer.pending++;
    void this.runtime.call(peer.botId, input, peer.principal.source).then(response => this.send(peer, response))
      .catch(error => this.runtime.logger.log('warn', 'WebSocket 动作处理失败', error)).finally(() => { peer.pending--; });
  }
  private send(peer: Peer, value: unknown): void {
    if (peer.socket.readyState !== WebSocket.OPEN) return;
    if (peer.socket.bufferedAmount > this.config.maxBodyBytes * 4) { peer.socket.close(1013, 'slow consumer; use event replay'); return; }
    peer.socket.send(JSON.stringify(value), error => { if (error) peer.socket.terminate(); });
  }
  private broadcast(entry: StoredEvent): void {
    for (const peer of this.peers) if (peer.botId === entry.botId && peer.role !== 'API') this.send(peer, entry.event);
    const frame = `id: ${entry.id}\nevent: onebot\ndata: ${JSON.stringify(entry)}\n\n`;
    for (const res of this.streams) {
      if (res.writableLength > this.config.maxBodyBytes) { res.destroy(); continue; }
      res.write(frame);
    }
  }
  private heartbeat(): void {
    for (const peer of this.peers) {
      if (!peer.alive) { peer.socket.terminate(); continue; }
      peer.alive = false; peer.socket.ping();
      if (peer.role !== 'API') this.send(peer, { time: Math.floor(Date.now() / 1000), self_id: this.runtime.drivers.get(peer.botId)!.selfId,
        post_type: 'meta_event', meta_event_type: 'heartbeat', interval: this.config.heartbeatMs,
        status: { good: true, yukinobridge_transport_connected: this.runtime.drivers.get(peer.botId)!.status().connected } });
    }
    for (const res of this.streams) res.write(': heartbeat\n\n');
  }
  private connectReverse(client: Config['reverseClients'][number], attempt = 0): void {
    if (this.stopping) return;
    const ws = new WebSocket(client.url, { headers: { Authorization: `Bearer ${client.token}`,
      'X-Self-ID': String(this.runtime.drivers.get(client.botId)!.selfId), 'X-Client-Role': client.role,
      'User-Agent': 'OneBot/11 YukinoBridge/0.2.0' }, maxPayload: this.config.maxBodyBytes,
      handshakeTimeout: this.config.actionTimeoutMs, perMessageDeflate: false });
    this.reverseSockets.set(client.id, ws);
    ws.on('open', () => { attempt = 0; this.addPeer(ws, client.botId, client.role); });
    ws.on('error', error => this.runtime.logger.log('warn', `下游反向连接失败: ${client.id}`, safeError(error)));
    ws.on('close', () => {
      if (this.reverseSockets.get(client.id) === ws) this.reverseSockets.delete(client.id);
      if (this.stopping) return;
      const delay = Math.min(1000 * 2 ** Math.min(attempt, 6), 30000);
      const timer = setTimeout(() => { this.reconnects.delete(timer); this.connectReverse(client, attempt + 1); }, delay + Math.random() * delay * 0.2);
      timer.unref(); this.reconnects.add(timer);
    });
  }
  close(): Promise<void> { return this.closePromise ??= this.shutdown(); }
  private async shutdown(): Promise<void> {
    this.stopping = true; clearInterval(this.keepAlive); this.unsubscribe?.();
    for (const timer of this.reconnects) clearTimeout(timer); this.reconnects.clear();
    for (const socket of this.reverseSockets.values()) socket.terminate(); this.reverseSockets.clear();
    for (const peer of this.peers) peer.socket.terminate(); this.peers.clear();
    for (const stream of this.streams) stream.end(); this.streams.clear();
    const closed = new Promise<void>(resolve => this.server.close(() => resolve()));
    this.server.closeIdleConnections();
    await this.runtime.stop(); this.server.closeAllConnections(); await closed;
    await new Promise<void>(resolve => this.wss.close(() => resolve()));
  }
}
