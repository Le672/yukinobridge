import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCQ, toCQ, plainText, segment, coerceParams, requestSchema } from '../src/protocol.js';
import { configSchema } from '../src/config.js';
import { configuration } from './helpers.js';
import { secureEqual, signature, RateLimiter } from '../src/util.js';

test('CQ escapes round trip without double decoding or segment injection', () => {
  const message = [segment.text('hello [CQ:at,qq=1] & &#91;'), segment.at(123), segment.image('https://a.invalid/a,b.png?x=1&y=2')];
  const encoded = toCQ(message); assert.deepEqual(parseCQ(encoded), message);
  assert.equal(plainText(encoded), 'hello [CQ:at,qq=1] & &#91;');
  assert.deepEqual(parseCQ('&#91;CQ:at,qq=1&#93;'), [segment.text('[CQ:at,qq=1]')]);
});
test('unknown message segments remain usable and empty messages parse', () => {
  assert.deepEqual(parseCQ('[CQ:custom,k=a=b&#44;c]'), [{ type: 'custom', data: { k: 'a=b,c' } }]);
  assert.deepEqual(parseCQ(''), []); assert.equal(toCQ('raw'), 'raw');
});
test('HTTP coercion preserves text, parses selected structures and flags', () => {
  assert.deepEqual(coerceParams({ group_id: '123', duration: '0', no_cache: 'true', approve: '0', message: '00123',
    nickname: 'true', file: '001', user_id: '9007199254740992' }), {
    group_id: 123, duration: 0, no_cache: true, approve: false, message: '00123', nickname: 'true', file: '001', user_id: '9007199254740992',
  });
  assert.deepEqual(coerceParams({ message: '[{"type":"text","data":{"text":"123"}}]' }).message, [segment.text('123')]);
});
test('action validation permits arbitrary JSON echo and rejects invalid params', () => {
  assert.ok(requestSchema.safeParse({ action: 'set_msg_emoji_like', params: {}, echo: { nested: [1, null] } }).success);
  assert.ok(!requestSchema.safeParse({ action: '../escape' }).success);
  assert.ok(!requestSchema.safeParse({ action: 'x', params: [] }).success);
});
test('configuration rejects insecure and ambiguous accounts', () => {
  assert.throws(() => configuration({ host: '0.0.0.0' }));
  assert.throws(() => configuration({ apiToken: 'short' }));
  assert.throws(() => configuration({ adminToken: configuration().apiToken }));
  assert.throws(() => configuration({ bots: [{ id: 'x', selfId: 1, type: 'mock' }, { id: 'x', selfId: 2, type: 'mock' }] }));
  assert.throws(() => configuration({ webhooks: [{ id: 'x', botId: 'missing', url: 'http://localhost' }] }));
  assert.throws(() => configuration({ bots: [{ id: 'x', selfId: 1, type: 'ws', url: 'http://localhost', token: '1234567890123456' }] }));
  assert.throws(() => configSchema.parse({ ...configuration(), accidentalTypo: true }));
});
test('constant-time credential comparison and OneBot HMAC are deterministic', () => {
  assert.ok(secureEqual('secret', 'secret')); assert.ok(!secureEqual(undefined, 'secret')); assert.ok(!secureEqual('s', 'secret'));
  assert.equal(signature('The quick brown fox jumps over the lazy dog', 'key'), 'sha1=de7c9b85b8b78aa6bc8a7a36f70a90701c9db4d9');
});
test('rate limiter bounds requests per key', () => {
  const limiter = new RateLimiter(2); assert.ok(limiter.allow('x')); assert.ok(limiter.allow('x')); assert.ok(!limiter.allow('x')); assert.ok(limiter.allow('y'));
});
