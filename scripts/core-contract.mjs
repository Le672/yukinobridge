import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { configSchema } from '../dist/config.js';
import { YukinoBridgeServer } from '../dist/server.js';
import { Logger } from '../dist/log.js';

const core = resolve(process.argv[2] ?? '');
await readFile(join(core, 'yukino_core/transport.py'));
const directory = await mkdtemp(join(tmpdir(), 'yukinobridge-core-contract-'));
const api = randomBytes(24).toString('hex'), admin = randomBytes(24).toString('hex');
const server = new YukinoBridgeServer(configSchema.parse({ port: 0, database: ':memory:', apiToken: api, adminToken: admin,
  bots: [{ id: 'main', type: 'mock', selfId: 12345 }] }), new Logger(true));
const driver = server.runtime.drivers.get('main'), original = driver.call.bind(driver), forwards = new Map();
let sequence = 100000, delayed = false, unknown = 0;
const accepted = [];
async function mediaHash(file) {
  assert.equal(typeof file, 'string');
  const path = resolve(file);
  assert.ok(path.startsWith(directory + (process.platform === 'win32' ? '\\' : '/')));
  return createHash('sha256').update(await readFile(path)).digest('hex');
}
// A simulated QQ boundary. The actual HTTP/WS server and Python client remain real.
driver.call = async request => {
  const p = request.params ?? {}, label = p.message?.[0]?.data?.text;
  if (label === 'step-1' && !delayed) { delayed = true; return { status: 'failed', retcode: 1429, data: null,
    execution: 'rejected', retryable: true, retry_after_ms: 25, reason: 'peer_interval' }; }
  if (label?.startsWith('step-')) accepted.push(label);
  if (label === 'unknown-result') { unknown++; return { status: 'failed', retcode: 1504, data: null, execution: 'unknown', retryable: false }; }
  if (request.action === 'send_group_forward_msg') {
    const nodes = p.messages;
    const video = nodes[1].data.content[0].data;
    const hashes = await Promise.all([nodes[0].data.content[1].data.file, video.file, video.thumb].map(mediaHash));
    const id = String(++sequence); forwards.set(id, nodes);
    return { status: 'ok', retcode: 0, data: { message_id: sequence, forward_id: id, hashes } };
  }
  if (request.action === 'get_forward_msg') return { status: 'ok', retcode: 0, data: { messages: forwards.get(String(p.id ?? p.message_id)) } };
  if (request.action.startsWith('upload_')) return { status: 'ok', retcode: 0,
    data: { ...(request.action === 'upload_group_file' ? { file_id: 'group-file' } : { message_id: ++sequence }), sha256: await mediaHash(p.file) } };
  const result = await original(request);
  if (Array.isArray(p.message) && p.message.some(segment => segment.type === 'image'))
    result.data.sha256 = await mediaHash(p.message.find(segment => segment.type === 'image').data.file);
  return result;
};
try {
  const { port } = await server.start();
  const { stdout } = await promisify(execFile)(process.argv[3] ?? 'python', [fileURLToPath(new URL('./core-contract.py', import.meta.url))], {
    env: { ...process.env, PYTHONPATH: core, CHECK_BASE: `http://127.0.0.1:${port}`, CHECK_API: api, CHECK_ADMIN: admin,
      CHECK_DIRECTORY: directory, YUKINO_BRIDGE_MEDIA_DIRECTORY: directory, YUKINO_BRIDGE_MEDIA_PATH: directory },
    timeout: 45000, maxBuffer: 1024 * 1024,
  });
  assert.deepEqual(accepted, ['step-1', 'step-2', 'step-3']); assert.equal(unknown, 1);
  console.log(stdout.trim());
  console.log('Core contract passed against a simulated QQ boundary; no real QQ login or delivery was tested.');
} finally { await server.close(); await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
