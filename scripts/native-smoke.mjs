import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../dist/config.js';
import { YukinoBridgeServer } from '../dist/server.js';
import { Logger } from '../dist/log.js';

const temporaryRoot = process.platform === 'win32' ? join(tmpdir(), 'opencode') : tmpdir();
await mkdir(temporaryRoot, { recursive: true });
const directory = await mkdtemp(join(temporaryRoot, 'yukinobridge-native-smoke-'));
const variable = 'YUKINOBRIDGE_RELEASE_SMOKE_KEY', previous = process.env[variable];
process.env[variable] = randomBytes(32).toString('base64');
const server = new YukinoBridgeServer(configSchema.parse({ port: 0, database: join(directory, 'bridge.sqlite'),
  apiToken: randomBytes(24).toString('hex'), adminToken: randomBytes(24).toString('hex'),
  bots: [{ id: 'offline', selfId: 12345, type: 'qq', dataDirectory: join(directory, 'accounts'),
    sessionKeyEnv: variable, autoLogin: false, mediaRoots: [] }],
}), new Logger(true));
try {
  const { port } = await server.start();
  const pkg = await import('../package.json', { with: { type: 'json' } });
  const health = await (await fetch(`http://127.0.0.1:${port}/healthz`)).json();
  assert.equal(health.version, pkg.default.version);
  assert.deepEqual((await server.runtime.call('offline', { action: 'get_status' })).data, { online: false, good: false });
  const version = await server.runtime.call('offline', { action: 'get_version_info' });
  assert.equal(version.data.app_version, pkg.default.version);
  const driver = server.runtime.drivers.get('offline');
  assert.equal((await driver.manage('restart')).state, 'offline');
  assert.equal((await server.runtime.call('offline', { action: 'get_status' })).retcode, 0);
  assert.ok(!JSON.stringify(server.runtime.summary()).includes(process.env[variable]));
  console.log('Native release smoke passed: packaged assembly discovery, version, real offline IPC, SQLite and restart. No QQ login attempted.');
} finally {
  await server.close();
  if (previous === undefined) delete process.env[variable]; else process.env[variable] = previous;
  await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
