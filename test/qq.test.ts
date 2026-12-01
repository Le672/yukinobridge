import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { nativeRequest, QqDriver } from '../src/drivers/qq.js';
import { QqProcess } from '../src/drivers/qq-process.js';
import type { QqProcessOptions } from '../src/drivers/qq-process.js';
import { QqProtection } from '../src/drivers/qq-protection.js';
import { ok } from '../src/protocol.js';
import { configSchema, qqProtectionDefaults } from '../src/config.js';
import { YukinoBridgeServer } from '../src/server.js';
import { Logger } from '../src/log.js';
import { ADMIN, API, configuration, eventually, temporaryDirectory } from './helpers.js';
import type { ActionResponse, Params } from '../src/protocol.js';
import { QQ_DIAGNOSTIC_PREFIX } from '../src/drivers/qq-diagnostics.js';
import type { QqLoginDiagnostic } from '../src/drivers/qq-diagnostics.js';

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
  assert.equal(bot.signServerProtocol, 'legacy'); assert.equal(bot.signServerTimeoutMs, 10000); assert.equal(bot.signServerUrl, undefined);
  const partial = configuration({ bots: [{ id: 'native', type: 'qq', selfId: 12345, protection: { maxActionsPerMinute: 10 } }] }).bots[0]!;
  if (partial.type === 'qq') assert.deepEqual(partial.protection, { ...qqProtectionDefaults, maxActionsPerMinute: 10 });
  assert.equal(configSchema.safeParse({ ...config, bots: [{ ...bot, protection: { loginCooldownMs: 0 } }] }).success, false);
  assert.equal(configSchema.safeParse({ ...config, bots: [{ ...bot, protection: { maxActionsPerMinute: 0 } }] }).success, false);
  assert.equal(configSchema.safeParse({ ...config, bots: [{ ...bot, sessionKeyEnv: 'bad-env-name' }] }).success, false);
});

test('native signing configuration validates endpoint, credentials and bounded timeouts', () => {
  const base = configuration({ bots: [{ id: 'native', type: 'qq', selfId: 12345 }] });
  const bot = base.bots[0]!;
  for (const options of [
    { signServerUrl: 'file:///private' }, { signServerUrl: 'https://user:secret@example.invalid/sign' },
    { signServerUrl: 'https://example.invalid/sign#secret' }, { signServerTokenEnv: 'PRIVATE_TOKEN' },
    { signServerUrl: 'https://example.invalid/sign', signServerTokenEnv: 'YUKINOBRIDGE_SESSION_KEY' },
    { signServerTimeoutMs: 0 }, { signServerTimeoutMs: 60001 },
    { signServerProtocol: 'other' }, { signServerProtocol: 'lagrange-v2', signServerUrl: 'https://example.invalid/sign' },
    { signServerProtocol: 'lagrange-v2', signServerUrl: 'http://example.invalid/sign', signServerTokenEnv: 'PRIVATE_TOKEN' },
  ]) assert.equal(configSchema.safeParse({ ...base, bots: [{ ...bot, ...options }] }).success, false);
  assert.equal(configSchema.safeParse({ ...base, bots: [{ ...bot, signServerUrl: 'http://127.0.0.1:8080/sign',
    signServerTokenEnv: 'PRIVATE_SIGNER_TOKEN', signServerTimeoutMs: 5000 }] }).success, true);
  assert.equal(configSchema.safeParse({ ...base, bots: [{ ...bot, signServerProtocol: 'lagrange-v2',
    signServerUrl: 'https://example.invalid/api/sign/sec-sign', signServerTokenEnv: 'PRIVATE_SIGNER_TOKEN' }] }).success, true);
});

test('native signer receives its configured secret only through the child environment', async t => {
  const keyVariable = 'YUKINOBRIDGE_SIGN_CONFIG_TEST_KEY', tokenVariable = 'YUKINOBRIDGE_SIGN_CONFIG_TEST_TOKEN';
  const previousKey = process.env[keyVariable], previousToken = process.env[tokenVariable];
  process.env[keyVariable] = randomBytes(32).toString('base64'); process.env[tokenVariable] = 'private-signer-token';
  t.after(() => {
    if (previousKey === undefined) delete process.env[keyVariable]; else process.env[keyVariable] = previousKey;
    if (previousToken === undefined) delete process.env[tokenVariable]; else process.env[tokenVariable] = previousToken;
  });
  let childOptions: QqProcessOptions | undefined, initialization: Params | undefined;
  t.mock.method(QqProcess.prototype, 'start', function(this: QqProcess) { childOptions = Reflect.get(this, 'options') as QqProcessOptions; });
  t.mock.method(QqProcess.prototype, 'stop', async () => {});
  t.mock.method(QqProcess.prototype, 'request', async (method: string, params: Params = {}) => {
    if (method === 'initialize') { initialization = params; return ok({ protocol: 'YukinoBridge.QQ/1', actions: [], messageSegments: [] }); }
    return ok({});
  });
  const bot = configuration({ bots: [{ id: 'native', type: 'qq', selfId: 12345, sessionKeyEnv: keyVariable,
    assemblyPath: fileURLToPath(import.meta.url), signServerUrl: 'http://127.0.0.1:8080/sign',
    signServerProtocol: 'lagrange-v2', signServerTokenEnv: tokenVariable, signServerTimeoutMs: 5000 }] }).bots[0]!;
  if (bot.type !== 'qq') throw new Error('Expected native driver');
  const driver = new QqDriver(bot, { onEvent() {}, onState() {}, onError(error) { throw error; } }, 5000, 2 * 1024 * 1024);
  t.after(() => driver.stop()); await driver.start();
  assert.equal(childOptions!.env![tokenVariable], 'private-signer-token');
  assert.equal(initialization!.signServerUrl, bot.signServerUrl); assert.equal(initialization!.signServerTokenEnv, tokenVariable);
  assert.equal(initialization!.signServerProtocol, 'lagrange-v2');
  assert.equal(initialization!.signServerTimeoutMs, 5000);
  assert.ok(!JSON.stringify(initialization).includes('private-signer-token'));
  assert.ok(!JSON.stringify(driver.status()).includes('private-signer-token'));
  const now = Date.now();
  childOptions!.onDiagnostic!({ attemptId: '012345abcdef', sequence: 1, startedAt: now, time: now, elapsedMs: 0,
    stage: 'signing_error', source: 'signer', code: 404, exceptionType: 'QqSigningException', sdkVersion: 'Lagrange.Core/2.1.3',
    bridgeVersion: '0.2.3', buildCommit: null, os: 'linux' });
  assert.equal(driver.status().protection!.autoLoginPaused, true);
  delete process.env[tokenVariable];
  await assert.rejects(driver.manage('restart'), /签名服务令牌环境变量缺失或无效/);
});

function processHarness(t: { after(fn: () => Promise<void>): void }, body: string, extra: Partial<{ maxFrameBytes: number; timeoutMs: number }> = {}) {
  const exits: Error[] = [], frames: Params[] = [], diagnostics: QqLoginDiagnostic[] = [];
  const child = new QqProcess({ executable: process.execPath, args: ['--input-type=module', '-e', body],
    maxFrameBytes: extra.maxFrameBytes ?? 4096, timeoutMs: extra.timeoutMs ?? 2000,
    onFrame: frame => frames.push(frame), onExit: error => exits.push(error), onDiagnostic: event => diagnostics.push(event) });
  child.start(); t.after(() => child.stop()); return { child, frames, exits, diagnostics };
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

test('native stderr discards raw and oversized SDK logs while accepting split allowlisted diagnostics', async t => {
  const entry = { attemptId: '012345abcdef', sequence: 1, startedAt: 1000, time: 1000, elapsedMs: 0,
    stage: 'login_rejected', source: 'login', code: 123, exceptionType: null, sdkVersion: 'Lagrange.Core/2.1.3',
    bridgeVersion: '0.2.3', buildCommit: null, os: 'linux' };
  const line = QQ_DIAGNOSTIC_PREFIX + JSON.stringify({ ...entry, message: 'private SDK token', url: 'private verification URL' });
  const { child, diagnostics, exits } = processHarness(t, fixture.replace('HANDLER', `
    process.stderr.write('private SDK credentials\\n');
    process.stderr.write(${JSON.stringify(QQ_DIAGNOSTIC_PREFIX)}+'not-json\\n');
    process.stderr.write('x'.repeat(8192)+${JSON.stringify(line)}+'\\n');
    const safe=${JSON.stringify(line)}+'\\r\\n';
    process.stderr.write(safe.slice(0,15));
    setTimeout(()=>{process.stderr.write(safe.slice(15));console.log(JSON.stringify({type:'response',id:frame.id,response:{status:'ok',retcode:0,data:true}}));},10);
  `));
  assert.equal((await child.request('test')).data, true);
  await eventually(() => diagnostics.length === 1);
  assert.deepEqual(diagnostics, [entry]); assert.equal(exits.length, 0);
});

test('login diagnostics stay admin-only, preserve SDK rejection after expiry and pause automatic recovery', async t => {
  const variable = 'YUKINOBRIDGE_DIAGNOSTICS_TEST_KEY', previous = process.env[variable];
  process.env[variable] = randomBytes(32).toString('base64');
  const channels: QqProcessOptions[] = [], automatic: unknown[] = [];
  let nativeDiagnostics: unknown = null;
  t.mock.method(QqProcess.prototype, 'start', function(this: QqProcess) { channels.push(Reflect.get(this, 'options') as QqProcessOptions); });
  t.mock.method(QqProcess.prototype, 'stop', async () => {});
  t.mock.method(QqProtection.prototype, 'login', () => true);
  t.mock.method(QqProcess.prototype, 'request', async (method: string, params: Params = {}) => {
    if (method === 'initialize') {
      automatic.push(params.autoLogin); nativeDiagnostics = null;
      channels.at(-1)!.onFrame({ type: 'state', state: 'offline', connected: false });
      return ok({ protocol: 'YukinoBridge.QQ/1', actions: ['get_status'], messageSegments: ['text'] });
    }
    if (method === 'auth.status') return ok({ state: nativeDiagnostics ? 'expired' : 'offline', diagnostics: nativeDiagnostics });
    return ok({});
  });
  const server = new YukinoBridgeServer(configuration({ bots: [{ id: 'native', type: 'qq', selfId: 12345, sessionKeyEnv: variable,
    assemblyPath: fileURLToPath(import.meta.url), autoLogin: true }] }), new Logger(true));
  t.after(async () => { await server.close(); if (previous === undefined) delete process.env[variable]; else process.env[variable] = previous; });
  const { port } = await server.start(), base = `http://127.0.0.1:${port}`;
  const now = Date.now();
  const start: QqLoginDiagnostic = { attemptId: '012345abcdef', sequence: 1, startedAt: now, time: now, elapsedMs: 0,
    stage: 'connecting', source: 'attempt', code: null, exceptionType: null, sdkVersion: 'Lagrange.Core/2.1.3',
    bridgeVersion: '0.2.3', buildCommit: null, os: 'linux' };
  const rejected: QqLoginDiagnostic = { ...start, sequence: 2, stage: 'login_rejected', source: 'login', code: 123 };
  const expired = { ...start, sequence: 3, stage: 'timeout', source: 'qr_query', code: 17 };
  channels[0]!.onDiagnostic!(start);
  channels[0]!.onDiagnostic!(rejected);
  assert.equal(server.runtime.drivers.get('native')!.status().protection!.autoLoginPaused, true);
  // The stdout snapshot must fill in a stderr event that has not arrived yet.
  nativeDiagnostics = { ...expired, events: [start, rejected, expired], lastFailure: rejected };
  channels[0]!.onFrame({ type: 'state', state: 'expired', connected: false });
  const statusUrl = base + '/admin/bots/native/auth';
  assert.equal((await fetch(statusUrl)).status, 401);
  assert.equal((await fetch(statusUrl, { headers: { Authorization: `Bearer ${API}` } })).status, 401);
  const status = await (await fetch(statusUrl, { headers: { Authorization: `Bearer ${ADMIN}` } })).json() as Params;
  const diagnostic = status.diagnostics as { lastFailure: QqLoginDiagnostic; events: QqLoginDiagnostic[] };
  assert.equal(diagnostic.lastFailure.code, 123); assert.equal(diagnostic.lastFailure.stage, 'login_rejected');
  assert.equal(diagnostic.events.length, 3); assert.equal(status.qrImage, undefined);
  assert.equal(server.runtime.store.events().length, 0); assert.equal(server.runtime.store.audits().length, 0);
  assert.ok(!JSON.stringify(server.runtime.summary()).includes('attemptId'));
  assert.ok(!JSON.stringify(server.runtime.logger.entries()).includes('attemptId'));
  const driver = server.runtime.drivers.get('native') as QqDriver;
  const restarted = await driver.manage('restart') as Params;
  assert.deepEqual(automatic, [true, false]);
  assert.equal((restarted.diagnostics as { lastFailure: QqLoginDiagnostic }).lastFailure.code, 123);
  channels.at(-1)!.onFrame({ type: 'state', state: 'confirm', connected: false });
  channels.at(-1)!.onExit(new Error('simulated process exit during confirmation'));
  const crashed = await driver.manage('status') as Params;
  assert.equal(crashed.state, 'crashed'); assert.equal(crashed.qrImage, undefined);
  await driver.manage('restart'); assert.deepEqual(automatic, [true, false, false]);
  await driver.manage('login');
  const confirmation: QqLoginDiagnostic = { ...start, attemptId: 'abcdef012345', startedAt: Date.now(), time: Date.now(),
    stage: 'confirmation_pending', source: 'qr_query', code: 53 };
  channels.at(-1)!.onDiagnostic!(confirmation);
  channels.at(-1)!.onFrame({ type: 'state', state: 'confirm', connected: false });
  assert.equal(driver.status().protection!.autoLoginPaused, false);
  const interrupted = await driver.manage('restart') as Params;
  assert.deepEqual(automatic, [true, false, false, false], 'manual restart during confirmation must not start another login');
  assert.equal((interrupted.diagnostics as { lastFailure: QqLoginDiagnostic }).lastFailure.stage, 'canceled');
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
