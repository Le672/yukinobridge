import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { qqProtectionDefaults } from '../src/config.js';
import type { QqProtectionConfig } from '../src/config.js';
import type { ProtectionState } from '../src/drivers/qq-protection.js';
import { QqProtection } from '../src/drivers/qq-protection.js';
import { nativeRequest, QqDriver } from '../src/drivers/qq.js';
import { QqProcess } from '../src/drivers/qq-process.js';
import type { QqProcessOptions } from '../src/drivers/qq-process.js';
import { BotError, failed, ok } from '../src/protocol.js';
import type { ActionRequest, Params } from '../src/protocol.js';
import { configuration } from './helpers.js';

const send = (peer = 1, text = 'hello'): ActionRequest => nativeRequest({ action: 'send_group_msg', params: { group_id: peer, message: text } });
const limited = (error: unknown) => error instanceof BotError && error.code === 1429;
function protection(extra: Partial<QqProtectionConfig> = {}) {
  let now = 0;
  const guard = new QqProtection({ ...qqProtectionDefaults, ...extra }, () => now);
  return { guard, at: (time: number) => { now = time; } };
}

test('native protection serializes writes while keeping read operations available', () => {
  const { guard } = protection();
  const pending = guard.begin(send())!;
  assert.throws(() => guard.begin(send(2)), limited);
  assert.equal(guard.begin({ action: 'get_status' }), undefined);
  assert.equal(guard.begin({ action: 'get_group_list' }), undefined);
  assert.equal(guard.status().inFlight, true);
  pending.finish('success'); assert.equal(guard.status().inFlight, false);
});

test('native protection enforces account and conversation intervals independently', () => {
  const { guard, at } = protection();
  guard.begin(send())!.finish('success');
  at(999); assert.throws(() => guard.begin(send(2)), limited);
  at(1000); guard.begin(send(2))!.finish('success');
  at(2000); assert.throws(() => guard.begin(send(1, 'different')), /同一会话/);
  at(3000); guard.begin(send(1, 'different'))!.finish('success');
});

test('native protection uses a rolling minute quota and rejected calls do not consume it', () => {
  const { guard, at } = protection({ actionIntervalMs: 0, peerIntervalMs: 0, duplicateWindowMs: 0, maxActionsPerMinute: 2 });
  guard.begin(send())!.finish('success');
  at(1); guard.begin(send(2))!.finish('success');
  at(2); assert.throws(() => guard.begin(send(3)), /每分钟/);
  at(59999); assert.throws(() => guard.begin(send(4)), limited);
  at(60000); guard.begin(send(3))!.finish('success');
  assert.throws(() => guard.begin(send(4)), limited);
  at(60001); guard.begin(send(4))!.finish('success');
});

test('native duplicate protection covers send aliases, CQ normalization and numeric recipient strings', () => {
  const { guard, at } = protection({ actionIntervalMs: 0, peerIntervalMs: 0 });
  guard.begin(send())!.finish('success');
  const alias = nativeRequest({ action: 'send_msg', params: { message_type: 'group', group_id: '1',
    message: [{ data: { text: 'hello' }, type: 'text' }], auto_escape: false } });
  at(100); assert.throws(() => guard.begin(alias), /重复/);
  const ignored = nativeRequest({ ...alias, params: { ...alias.params, messages: 'ignored by ordinary send actions' } });
  assert.throws(() => guard.begin(ignored), /重复/);
  guard.begin(send(2))!.finish('success');
  guard.begin(nativeRequest({ action: 'send_private_msg', params: { user_id: 5, message: 'hello' } }))!.finish('success');
  assert.throws(() => guard.begin(nativeRequest({ action: 'send_msg', params: { group_id: null, user_id: '5', message: 'hello' } })), /重复/);
  at(60000); guard.begin(alias)!.finish('success');
});

test('native uncertain outcomes trigger cooldown and retain duplicate protection', () => {
  const { guard, at } = protection({ actionIntervalMs: 0, peerIntervalMs: 0 });
  const first = guard.begin(send())!;
  first.finish('uncertain');
  assert.equal(guard.status().cooldownRemainingMs, 30000);
  at(29999); assert.throws(() => guard.begin(send(2)), /冷却/);
  at(30000); const second = guard.begin(send(2))!;
  first.finish('success'); assert.equal(guard.status().inFlight, true);
  second.finish('success');
  assert.throws(() => guard.begin(send()), /重复/);
});

test('native definite rejection releases the duplicate reservation without sharing account state', () => {
  const { guard } = protection({ actionIntervalMs: 0, peerIntervalMs: 0 });
  guard.begin(send())!.finish('rejected');
  guard.begin(send())!.finish('success');
  const other = protection(); other.guard.begin(send())!.finish('success');
  assert.equal(other.guard.status().blocked, 0);
});

test('native login cooldown skips automatic attempts without extending their deadline', () => {
  const { guard, at } = protection();
  assert.equal(guard.login(), true);
  at(1000); assert.equal(guard.login(true), false);
  assert.throws(() => guard.login(), limited);
  assert.equal(guard.status().loginCooldownRemainingMs, 59000);
  at(60000); assert.equal(guard.login(true), true);
});

test('native protection refuses excess tracking entries instead of evicting active duplicates', () => {
  const { guard, at } = protection({ actionIntervalMs: 0, peerIntervalMs: 0, duplicateWindowMs: 600000, maxActionsPerMinute: 6000 });
  for (let peer = 1; peer <= 4096; peer++) guard.begin(send(peer))!.finish('success');
  assert.throws(() => guard.begin(send(4097)), /记录已满/);
  assert.throws(() => guard.begin(send()), /重复/);
  at(600000); guard.begin(send(4097))!.finish('success');
});

test('rate rejections contain bounded retry hints and duplicates never authorize retries', () => {
  const { guard, at } = protection();
  guard.begin(send())!.finish('success');
  assert.throws(() => guard.begin(send(2)), error => error instanceof BotError && error.details.execution === 'rejected'
    && error.details.reason === 'account_interval' && error.details.retry_after_ms === 1000 && error.details.retryable === true);
  at(3000);
  assert.throws(() => guard.begin(send()), error => error instanceof BotError && error.details.reason === 'duplicate' && error.details.retryable === false);
});

test('unfinished reservations survive a whole runtime restart without storing message content', () => {
  let saved: ProtectionState | undefined, now = 1000;
  const persistence = { load: () => saved, save: (state: ProtectionState) => { saved = JSON.parse(JSON.stringify(state)) as ProtectionState; } };
  const config = { ...qqProtectionDefaults, actionIntervalMs: 0, peerIntervalMs: 0 };
  new QqProtection(config, () => now, persistence).begin(send(1, 'private message content'));
  assert.ok(!JSON.stringify(saved).includes('private message content'));
  const restarted = new QqProtection(config, () => now, persistence);
  assert.equal(restarted.status().inFlight, false);
  assert.throws(() => restarted.begin(send(2)), /冷却/);
  now += config.failureCooldownMs;
  assert.throws(() => restarted.begin(send(1, 'private message content')), /重复/);
  now += config.uncertainWindowMs;
  restarted.begin(send(1, 'private message content'))!.finish('success');
});

test('a slow uncertain send keeps its digest beyond the ordinary duplicate window', () => {
  const { guard, at } = protection({ actionIntervalMs: 0, peerIntervalMs: 0 });
  const pending = guard.begin(send())!;
  at(120000); pending.finish('uncertain');
  at(200000); assert.throws(() => guard.begin(send()), /重复/);
  at(720000); guard.begin(send())!.finish('success');
});

test('native driver applies protection before IPC and retains it across bridge restart', async t => {
  const variable = 'YUKINOBRIDGE_NATIVE_PROTECTION_TEST_KEY', previous = process.env[variable];
  process.env[variable] = randomBytes(32).toString('base64');
  const frames: Params[] = [], channels: QqProcessOptions[] = [];
  let rejectWrites = false;
  // Simulate SDK frames at the IPC boundary; no process or QQ connection is opened.
  t.mock.method(QqProcess.prototype, 'start', function(this: QqProcess) { channels.push(Reflect.get(this, 'options') as QqProcessOptions); });
  t.mock.method(QqProcess.prototype, 'stop', async () => {});
  t.mock.method(QqProcess.prototype, 'request', async function(this: QqProcess, method: string, params: Params = {}) {
    frames.push({ method, params });
    if (method === 'initialize') {
      channels.at(-1)!.onFrame({ type: 'state', state: 'online', connected: true });
      return ok({ protocol: 'YukinoBridge.QQ/1', actions: ['send_group_msg', 'get_status'], messageSegments: ['text'] });
    }
    if (method === 'auth.status') return ok({ state: 'online' });
    if (method === 'action' && params.action === 'send_group_msg' && rejectWrites) return failed(1502, 'QQ operation rejected');
    return ok({ message_id: 1 });
  });
  const bot = configuration({ bots: [{ id: 'protected', type: 'qq', selfId: 12345, sessionKeyEnv: variable,
    assemblyPath: fileURLToPath(import.meta.url), autoLogin: true, protection: { actionIntervalMs: 0, peerIntervalMs: 0 } }] }).bots[0]!;
  assert.equal(bot.type, 'qq'); if (bot.type !== 'qq') return;
  const driver = new QqDriver(bot, { onEvent() {}, onState() {}, onError() {} }, 5000, 2 * 1024 * 1024);
  t.after(async () => {
    await driver.stop();
    if (previous === undefined) delete process.env[variable]; else process.env[variable] = previous;
  });
  await driver.start(); await driver.call(send());
  assert.equal((frames.find(frame => frame.method === 'initialize')!.params as Params).autoLogin, true);
  await driver.manage('restart');
  await assert.rejects(driver.call(send()), limited);
  assert.equal(frames.filter(frame => frame.method === 'action').length, 1);
  assert.equal(driver.status().protection?.blocked, 1);
  assert.equal((await driver.call({ action: 'get_status' })).status, 'ok');
  const cancellation = new AbortController(); cancellation.abort();
  await assert.rejects(driver.call(send(2), cancellation.signal), error => error instanceof BotError && error.code === 1503);
  rejectWrites = true;
  assert.equal((await driver.call(send(2))).retcode, 1502);
  await assert.rejects(driver.call(send(3)), /冷却/);
  assert.equal(frames.filter(frame => frame.method === 'action' && (frame.params as Params).action === 'send_group_msg').length, 2);
  channels.at(-1)!.onFrame({ type: 'state', state: 'captcha', connected: false });
  await assert.rejects(driver.call(send(2)), error => error instanceof BotError && error.code === 1503);
  await assert.rejects(driver.manage('login'), error => error instanceof BotError && error.code === 1409);
  // Make the cooldown eligible so this assertion specifically checks the verification pause.
  t.mock.method(QqProtection.prototype, 'login', () => true);
  await driver.manage('restart');
  assert.equal((frames.filter(frame => frame.method === 'initialize').at(-1)!.params as Params).autoLogin, false);
});
