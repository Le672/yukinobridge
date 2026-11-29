import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { nativeRequest, QqDriver } from '../src/drivers/qq.js';
import { QqProcess } from '../src/drivers/qq-process.js';
import { configSchema, qqProtectionDefaults } from '../src/config.js';
import { YukinoBridgeServer } from '../src/server.js';
import { Logger } from '../src/log.js';
import { ADMIN, API, configuration, eventually, temporaryDirectory } from './helpers.js';
import type { ActionResponse, Params } from '../src/protocol.js';

test('native messages decode CQ exactly once and preserve escaped literal text', () => {
  const request = nativeRequest({ action: 'send_group_msg', params: { group_id: 1, message: '&#91;CQ:at,qq=all&#93;[CQ:at,qq=42]' } });
  assert.deepEqual(request.params?.message, [{ type: 'text', data: { text: '[CQ:at,qq=all]' } }, { type: 'at', data: { qq: '42' } }]);
  const escaped = nativeRequest({ action: 'send_private_msg', params: { auto_escape: true, message: '[CQ:at,qq=all]' } });
  assert.deepEqual(escaped.params?.message, [{ type: 'text', data: { text: '[CQ:at,qq=all]' } }]);
});
test('native forward normalization handles nested CQ without mutating caller data', () => {
  const input = { action: 'send_group_forward_msg', params: { messages: [{ type: 'node', data: { user_id: 42, nickname: 'Alice', content: 'hello[CQ:face,id=1]' } }] } };
  const original = JSON.stringify(input), request = nativeRequest(input);
  assert.equal(JSON.stringify(input), original);
  assert.deepEqual((request.params!.messages as { data: Params }[])[0]!.data.content,
    [{ type: 'text', data: { text: 'hello' } }, { type: 'face', data: { id: '1' } }]);
});
test('native message normalization rejects malformed and unbounded nested segments', () => {
  assert.throws(() => nativeRequest({ action: 'send_msg', params: { message: [{ type: 'text', data: 'invalid' }] } }));
  let message: unknown = 'hello';
  for (let depth = 0; depth < 10; depth++) message = [{ type: 'node', data: { content: message } }];
  assert.throws(() => nativeRequest({ action: 'send_group_msg', params: { message } }), /8/);
});
test('native QQ configuration has explicit private key environment and manual login defaults', () => {
  const config = configuration({ bots: [{ id: 'native', type: 'qq', selfId: 12345 }] });
  const bot = config.bots[0]!; assert.equal(bot.type, 'qq');
  if (bot.type !== 'qq') return;
  assert.equal(bot.autoLogin, false); assert.equal(bot.sessionKeyEnv, 'YUKINOBRIDGE_SESSION_KEY');
  assert.deepEqual(bot.mediaRoots, ['./data/media']);
  assert.deepEqual(bot.protection, qqProtectionDefaults);
  const partial = configuration({ bots: [{ id: 'native', type: 'qq', selfId: 12345, protection: { maxActionsPerMinute: 10 } }] }).bots[0]!;
  if (partial.type === 'qq') assert.deepEqual(partial.protection, { ...qqProtectionDefaults, maxActionsPerMinute: 10 });
  assert.equal(configSchema.safeParse({ ...config, bots: [{ ...bot, protection: { loginCooldownMs: 0 } }] }).success, false);
  assert.equal(configSchema.safeParse({ ...config, bots: [{ ...bot, protection: { maxActionsPerMinute: 0 } }] }).success, false);
  assert.equal(configSchema.safeParse({ ...config, bots: [{ ...bot, sessionKeyEnv: 'bad-env-name' }] }).success, false);
});

function processHarness(t: { after(fn: () => Promise<void>): void }, body: string, extra: Partial<{ maxFrameBytes: number; timeoutMs: number }> = {}) {
  const exits: Error[] = [], frames: Params[] = [];
  const child = new QqProcess({ executable: process.execPath, args: ['--input-type=module', '-e', body],
    maxFrameBytes: extra.maxFrameBytes ?? 4096, timeoutMs: extra.timeoutMs ?? 2000,
    onFrame: frame => frames.push(frame), onExit: error => exits.push(error) });
  child.start(); t.after(() => child.stop()); return { child, frames, exits };
}
const fixture = `import {createInterface} from 'node:readline';
const lines=createInterface({input:process.stdin});
lines.on('line',line=>{ const frame=JSON.parse(line); HANDLER });`;
test('native IPC correlates concurrent replies even when they arrive out of order', async t => {
  const { child } = processHarness(t, fixture.replace('HANDLER', `setTimeout(()=>console.log(JSON.stringify({type:'response',id:frame.id,response:{status:'ok',retcode:0,data:frame.params.value}})),frame.params.delay);`));
  const responses = await Promise.all([child.request('test', { value: 'first', delay: 80 }), child.request('test', { value: 'second', delay: 0 })]);
  assert.deepEqual(responses.map(response => response.data), ['first', 'second']); assert.equal(child.size, 0);
});
test('native IPC preserves UTF-8 across partial frames and separates adjacent responses', async t => {
  const { child } = processHarness(t, fixture.replace('HANDLER', `const b=Buffer.from(JSON.stringify({type:'response',id:frame.id,response:{status:'ok',retcode:0,data:'你好'}})+'\\n'); const at=b.indexOf(Buffer.from('你'))+1;process.stdout.write(b.subarray(0,at));setTimeout(()=>process.stdout.write(b.subarray(at)),10);`));
  assert.equal((await child.request('test')).data, '你好');
});
test('native IPC fails all pending operations on malformed output', async t => {
  const { child, exits } = processHarness(t, fixture.replace('HANDLER', "process.stdout.write('not-json\\n');"));
  const requests = await Promise.allSettled([child.request('test'), child.request('test')]);
  assert.ok(requests.every(result => result.status === 'rejected')); assert.equal(child.size, 0); assert.equal(exits.length, 1);
});
test('native IPC bounds output lines and rejects oversized input before writing', async t => {
  const { child } = processHarness(t, fixture.replace('HANDLER', "process.stdout.write('x'.repeat(2048));"), { maxFrameBytes: 1024 });
  await assert.rejects(child.request('test', { body: 'x'.repeat(2000) }), /过大/);
  await assert.rejects(child.request('test'), /无效或过大/); assert.equal(child.size, 0);
});
test('native IPC timeouts and cancellation release pending slots without replay', async t => {
  const { child } = processHarness(t, fixture.replace('HANDLER', ''), { timeoutMs: 150 });
  await assert.rejects(child.request('test'), /超时/);
  const cancellation = new AbortController(); const request = child.request('test', {}, cancellation.signal); cancellation.abort();
  await assert.rejects(request, /取消/); assert.equal(child.size, 0);
});

test('native IPC accepts a per-request media budget independent of the default', async t => {
  const { child } = processHarness(t, fixture.replace('HANDLER', `setTimeout(()=>console.log(JSON.stringify({type:'response',id:frame.id,response:{status:'ok',retcode:0,data:true}})),80);`), { timeoutMs: 20 });
  assert.equal((await child.request('media', {}, undefined, 2000)).data, true);
});

const assembly = fileURLToPath(new URL('../native/YukinoBridge.QQ/bin/Release/net10.0/YukinoBridge.QQ.dll', import.meta.url));
test('native driver keeps recovering after consecutive restart initialization failures', { skip: !existsSync(assembly), timeout: 15000 }, async t => {
  const directory = await temporaryDirectory('yukinobridge-native-recovery-');
  const variable = 'YUKINOBRIDGE_NATIVE_RECOVERY_KEY', previous = process.env[variable];
  process.env[variable] = randomBytes(32).toString('base64');
  const bot = configuration({ bots: [{ id: 'native', type: 'qq', selfId: 12345, sessionKeyEnv: variable,
    dataDirectory: directory, autoLogin: false, reconnectMs: 1000 }] }).bots[0]!;
  assert.equal(bot.type, 'qq'); if (bot.type !== 'qq') return;
  const errors: unknown[] = [];
  const driver = new QqDriver(bot, { onEvent() {}, onState() {}, onError: error => errors.push(error) }, 5000, 2 * 1024 * 1024);
  t.after(async () => {
    await driver.stop();
    if (previous === undefined) delete process.env[variable]; else process.env[variable] = previous;
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let attempts = 0, initialized = 0;
  const request = QqProcess.prototype.request;
  t.mock.method(QqProcess.prototype, 'request', async function(this: QqProcess, method: string, params: Params = {}, signal?: AbortSignal) {
    if (method === 'initialize' && ++attempts >= 2 && attempts <= 3) throw new Error('transient native initialization failure');
    const result = await request.call(this, method, params, signal);
    if (method === 'initialize' && result.status === 'ok') initialized++;
    return result;
  });
  await driver.start();
  await assert.rejects(driver.manage('restart'), /transient native initialization failure/);
  await eventually(() => initialized === 2, 7000);
  assert.equal(attempts, 4); assert.equal(errors.length, 1);
  assert.equal(driver.status().loginState, 'offline'); assert.equal(driver.status().lastError, undefined);
  assert.deepEqual((await driver.call({ action: 'get_status' })).data, { online: false, good: false });
});

test('real native SDK process integrates with runtime, private auth, restart and offline failures', { skip: !existsSync(assembly), timeout: 30000 }, async t => {
  const directory = await temporaryDirectory('yukinobridge-native-integration-');
  const variable = 'YUKINOBRIDGE_NATIVE_INTEGRATION_KEY', previous = process.env[variable];
  process.env[variable] = randomBytes(32).toString('base64');
  const server = new YukinoBridgeServer(configuration({ actionTimeoutMs: 10000,
    bots: [{ id: 'native', type: 'qq', selfId: 12345, sessionKeyEnv: variable, dataDirectory: directory, autoLogin: false }] }), new Logger(true));
  t.after(async () => {
    await server.close();
    if (previous === undefined) delete process.env[variable]; else process.env[variable] = previous;
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const address = await server.start(), base = `http://127.0.0.1:${address.port}`;
  const http = (path: string, body?: unknown, token = ADMIN) => fetch(base + path, { method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const status = await (await http('/admin/bots/native/auth')).json() as Params;
  assert.equal(status.state, 'offline'); assert.equal(status.qrImage, undefined);
  assert.equal((await http('/admin/bots/native/auth', undefined, API)).status, 401);
  assert.equal((await http('/admin/bots/native/auth/login', {}, API)).status, 401);
  const state = await server.runtime.call('native', { action: 'get_status', echo: { nested: [1, null] } });
  assert.deepEqual(state.data, { online: false, good: false }); assert.deepEqual(state.echo, { nested: [1, null] });
  const capabilities = (await server.runtime.call('native', { action: 'yukinobridge.get_capabilities' })).data as Params;
  assert.equal(capabilities.passthrough, false); assert.equal(capabilities.realAccountVerified, false);
  assert.ok((capabilities.implementedActions as string[]).includes('send_group_msg'));
  assert.ok((capabilities.implementedActions as string[]).includes('set_group_admin'));
  assert.ok(!(capabilities.implementedActions as string[]).includes('ocr_image'));
  assert.equal((await server.runtime.call('native', { action: 'send_group_msg', params: { group_id: 1, message: 'test' } })).retcode, 1503);
  assert.equal((await server.runtime.call('native', { action: 'ocr_image', params: { image: 'test' } })).retcode, 1404);
  assert.equal((await http('/admin/bots/native/auth/captcha', { ticket: 'private-ticket', randstr: 'private-randstr' })).status, 400);
  const audits = server.runtime.store.audits().length;
  assert.equal((await http('/admin/bots/native/auth/restart', {})).status, 200);
  assert.equal(server.runtime.store.audits().length, audits, 'auth requests must not enter action auditing');
  const serialized = JSON.stringify(await (await http('/admin/summary')).json());
  assert.ok(!serialized.includes(process.env[variable]!)); assert.ok(!serialized.includes('qrImage'));
  const result = await server.runtime.call('native', { action: 'get_status' }) as ActionResponse;
  assert.equal(result.status, 'ok');
});
