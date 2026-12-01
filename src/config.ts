import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { z } from 'zod';

const credential = z.string().min(16, '令牌至少 16 个字符');
const remoteUrl = (protocols: string[]) => z.string().url().refine(v => {
  const u = new URL(v); return protocols.includes(u.protocol) && !u.username && !u.password && !u.hash;
}, 'URL 协议不受支持，或包含凭据/片段');
const common = { id: z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/), selfId: z.number().int().positive().safe() };
export const qqProtectionDefaults = {
  actionIntervalMs: 1000, peerIntervalMs: 3000, maxActionsPerMinute: 30,
  duplicateWindowMs: 60000, failureCooldownMs: 30000, loginCooldownMs: 60000,
  uncertainWindowMs: 600000,
};
const qqProtectionSchema = z.object({
  actionIntervalMs: z.number().int().min(0).max(60000).default(qqProtectionDefaults.actionIntervalMs),
  peerIntervalMs: z.number().int().min(0).max(60000).default(qqProtectionDefaults.peerIntervalMs),
  maxActionsPerMinute: z.number().int().min(1).max(6000).default(qqProtectionDefaults.maxActionsPerMinute),
  duplicateWindowMs: z.number().int().min(0).max(600000).default(qqProtectionDefaults.duplicateWindowMs),
  failureCooldownMs: z.number().int().min(0).max(600000).default(qqProtectionDefaults.failureCooldownMs),
  loginCooldownMs: z.number().int().min(1000).max(600000).default(qqProtectionDefaults.loginCooldownMs),
  uncertainWindowMs: z.number().int().min(60000).max(86400000).default(qqProtectionDefaults.uncertainWindowMs),
}).strict();
export type QqProtectionConfig = z.infer<typeof qqProtectionSchema>;
const botSchema = z.discriminatedUnion('type', [
  z.object({ ...common, type: z.literal('mock'), nickname: z.string().default('YukinoBridge 演示账号') }).strict(),
  z.object({ ...common, type: z.literal('qq'), assemblyPath: z.string().min(1).optional(),
    dataDirectory: z.string().min(1).default('./data/accounts'), sessionKeyEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).default('YUKINOBRIDGE_SESSION_KEY'),
     signServerUrl: remoteUrl(['http:', 'https:']).optional(),
     signServerProtocol: z.enum(['legacy', 'lagrange-v2']).default('legacy'),
     signServerTokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
     signServerTimeoutMs: z.number().int().min(1000).max(60000).default(10000),
     autoLogin: z.boolean().default(false), mediaRoots: z.array(z.string().min(1)).max(32).default(['./data/media']),
     mediaUrlOrigins: z.array(remoteUrl(['http:', 'https:']).refine(value => new URL(value).pathname === '/' && !new URL(value).search, '媒体来源必须为 origin')).max(64).optional(),
     maxMediaBytes: z.number().int().min(1024).max(512 * 1024 * 1024).default(64 * 1024 * 1024),
     maxActionMediaBytes: z.number().int().min(1024).max(1024 * 1024 * 1024).default(256 * 1024 * 1024),
    reconnectMs: z.number().int().min(1000).max(60000).default(5000),
    protection: qqProtectionSchema.default(qqProtectionDefaults) }).strict(),
  z.object({ ...common, type: z.literal('ws'), url: remoteUrl(['ws:', 'wss:']), token: credential,
    reconnectMs: z.number().int().min(100).max(60000).default(1000) }).strict(),
  z.object({ ...common, type: z.literal('reverse-ws'), token: credential }).strict(),
  z.object({ ...common, type: z.literal('http'), url: remoteUrl(['http:', 'https:']), token: credential,
    eventToken: credential, secret: z.string().min(16).optional() }).strict(),
  z.object({ ...common, type: z.literal('custom'), module: z.string().min(1),
    options: z.record(z.string(), z.unknown()).default({}) }).strict(),
]);
export const configSchema = z.object({
  host: z.string().default('127.0.0.1'), port: z.number().int().min(0).max(65535).default(5700),
  apiToken: credential, adminToken: credential,
  apiAllowActions: z.array(z.string().min(1)).default(['*']),
  apiClients: z.array(z.object({ id: z.string().regex(/^[\w-]{1,48}$/), token: credential,
    botIds: z.array(z.string()).min(1), allowActions: z.array(z.string().min(1)), receiveEvents: z.boolean().default(false),
  }).strict()).max(64).default([]),
  allowRemote: z.boolean().default(false),
  database: z.string().default('./data/yukinobridge.sqlite'),
  actionTimeoutMs: z.number().int().min(50).max(300000).default(15000),
  mediaActionTimeoutMs: z.number().int().min(50).max(300000).default(80000),
  forwardActionTimeoutMs: z.number().int().min(50).max(300000).default(110000),
  actionQueueTimeoutMs: z.number().int().min(50).max(60000).default(5000),
  maxBodyBytes: z.number().int().min(1024).max(64 * 1024 * 1024).default(2 * 1024 * 1024),
  maxConcurrentActions: z.number().int().min(1).max(512).default(16),
  maxQueuedActions: z.number().int().min(0).max(10000).default(256),
  rateLimitPerMinute: z.number().int().min(1).default(600),
  heartbeatMs: z.number().int().min(1000).default(15000),
  retentionDays: z.number().int().min(1).max(3650).default(7),
  owners: z.array(z.number().int().positive().safe()).default([]),
  bots: z.array(botSchema).min(1).max(64),
  webhooks: z.array(z.object({
    id: z.string().regex(/^[\w-]{1,48}$/), botId: z.string(), url: remoteUrl(['http:', 'https:']),
    secret: z.string().min(16).optional(), maxAttempts: z.number().int().min(1).max(10).default(5),
  }).strict()).default([]),
  reverseClients: z.array(z.object({
    id: z.string().regex(/^[\w-]{1,48}$/), botId: z.string(), url: remoteUrl(['ws:', 'wss:']),
    token: credential, role: z.enum(['Universal', 'API', 'Event']).default('Universal'),
  }).strict()).default([]),
  plugins: z.array(z.object({ path: z.string().min(1), enabled: z.boolean().default(true),
    allowActions: z.array(z.string()).default([]) }).strict()).default([]),
}).strict().superRefine((c, ctx) => {
  const ids = new Set(c.bots.map(b => b.id));
  if (new Set(c.apiClients.map(client => client.id)).size !== c.apiClients.length) ctx.addIssue({ code: 'custom', message: 'apiClients id 必须唯一' });
  const tokens = [c.apiToken, c.adminToken, ...c.apiClients.map(client => client.token)];
  if (new Set(tokens).size !== tokens.length) ctx.addIssue({ code: 'custom', message: '所有调用方和管理令牌必须不同' });
  for (const client of c.apiClients) for (const id of client.botIds)
    if (!ids.has(id)) ctx.addIssue({ code: 'custom', message: `apiClients: 未知 botId ${id}` });
  if (ids.size !== c.bots.length) ctx.addIssue({ code: 'custom', message: 'bot id 必须唯一' });
  if (new Set(c.bots.map(b => b.selfId)).size !== c.bots.length) ctx.addIssue({ code: 'custom', message: 'selfId 必须唯一' });
  for (const [name, list] of [['webhooks', c.webhooks], ['reverseClients', c.reverseClients]] as const) {
    if (new Set(list.map(v => v.id)).size !== list.length) ctx.addIssue({ code: 'custom', message: `${name} id 必须唯一` });
    for (const v of list) if (!ids.has(v.botId)) ctx.addIssue({ code: 'custom', message: `${name}: 未知 botId ${v.botId}` });
  }
  if (c.apiToken === c.adminToken) ctx.addIssue({ code: 'custom', message: '管理令牌和 API 令牌必须不同' });
  for (const [index, bot] of c.bots.entries()) if (bot.type === 'qq') {
    const path = ['bots', index];
    if (bot.signServerTokenEnv && !bot.signServerUrl) ctx.addIssue({ code: 'custom', path: [...path, 'signServerTokenEnv'], message: '签名服务令牌必须配合显式 signServerUrl 使用' });
    if (bot.signServerTokenEnv === bot.sessionKeyEnv) ctx.addIssue({ code: 'custom', path: [...path, 'signServerTokenEnv'], message: '签名服务令牌不能使用会话加密密钥' });
    if (bot.signServerProtocol === 'lagrange-v2') {
      if (!bot.signServerTokenEnv) ctx.addIssue({ code: 'custom', path: [...path, 'signServerTokenEnv'], message: 'Lagrange V2 需要已绑定账号的签名令牌' });
      const uri = URL.parse(bot.signServerUrl ?? '');
      if (!uri || (uri.protocol !== 'https:' && !['127.0.0.1', '[::1]'].includes(uri.hostname)))
        ctx.addIssue({ code: 'custom', path: [...path, 'signServerUrl'], message: 'Lagrange V2 需要完整的 HTTPS 签名地址' });
    }
  }
  const loopback = ['127.0.0.1', '::1', 'localhost'].includes(c.host);
  if (!loopback && !c.allowRemote) ctx.addIssue({ code: 'custom', message: '远程监听必须显式设置 allowRemote=true' });
  if (!loopback && !isIP(c.host)) ctx.addIssue({ code: 'custom', message: '远程监听 host 必须使用明确的 IP 地址' });
});
export type Config = z.infer<typeof configSchema>;
export type BotConfig = Config['bots'][number];

function resolveEnv(value: unknown): unknown {
  if (typeof value === 'string' && value.startsWith('env:')) {
    const name = value.slice(4); const resolved = process.env[name];
    if (!resolved) throw new Error(`缺少环境变量 ${name}`);
    return resolved;
  }
  if (Array.isArray(value)) return value.map(resolveEnv);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveEnv(v)]));
  return value;
}
export async function loadConfig(path: string): Promise<Config> {
  return configSchema.parse(resolveEnv(JSON.parse(await readFile(path, 'utf8'))));
}
