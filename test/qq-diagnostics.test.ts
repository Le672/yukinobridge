import test from 'node:test';
import assert from 'node:assert/strict';
import { parseQqDiagnostic, QqDiagnosticHistory, QQ_DIAGNOSTIC_LIMIT, QQ_DIAGNOSTIC_RETENTION_MS } from '../src/drivers/qq-diagnostics.js';
import type { QqLoginDiagnostic } from '../src/drivers/qq-diagnostics.js';

function loginDiagnostic(extra: Partial<QqLoginDiagnostic> = {}): QqLoginDiagnostic {
  return { attemptId: '012345abcdef', sequence: 1, startedAt: 1000, time: 1000, elapsedMs: 0,
    stage: 'connecting', source: 'attempt', code: null, exceptionType: null,
    sdkVersion: 'Lagrange.Core/2.1.3', bridgeVersion: '0.2.2', buildCommit: null, os: 'linux', ...extra };
}

test('login diagnostic allowlist removes secrets and rejects unbounded or unknown fields', () => {
  const entry = loginDiagnostic();
  assert.deepEqual(parseQqDiagnostic({ ...entry, url: 'https://private.invalid/ticket', qrImage: 'private QR',
    device: { secret: 'device' }, message: 'SDK credentials', stack: 'private stack' }), entry);
  assert.equal(parseQqDiagnostic({ ...entry, exceptionType: 'IOException: private credentials' }), undefined);
  assert.equal(parseQqDiagnostic({ ...entry, stage: 'arbitrary SDK text' }), undefined);
  assert.equal(parseQqDiagnostic({ ...entry, code: 'raw SDK message' }), undefined);
  assert.equal(parseQqDiagnostic({ ...entry, buildCommit: 'not-a-commit' }), undefined);
});

test('login history preserves explicit rejection through expiry, errors, offline and out-of-order delivery', () => {
  const history = new QqDiagnosticHistory(() => 2000);
  const rejected = loginDiagnostic({ sequence: 3, time: 1300, elapsedMs: 300, stage: 'login_rejected', source: 'login', code: 123 });
  history.record(loginDiagnostic()); history.record(rejected);
  history.record(loginDiagnostic({ sequence: 5, time: 1500, elapsedMs: 500, stage: 'sdk_error', source: 'sdk', exceptionType: 'IOException' }));
  history.record(loginDiagnostic({ sequence: 4, time: 1400, elapsedMs: 400, stage: 'timeout', source: 'qr_query', code: 17 }));
  history.record(loginDiagnostic({ sequence: 6, time: 1600, elapsedMs: 600, stage: 'unknown', source: 'offline', code: 1 }));
  assert.equal(history.snapshot()!.stage, 'unknown');
  assert.deepEqual(history.snapshot()!.lastFailure, rejected);
  assert.deepEqual(history.snapshot()!.events.map(entry => entry.sequence), [1, 3, 4, 5, 6]);
  const snapshot = history.snapshot()!; snapshot.lastFailure!.code = 999;
  assert.equal(history.snapshot()!.lastFailure!.code, 123);
});

test('login history bounds events, retains failure outside the window, and expires after thirty minutes', () => {
  let time = 2000;
  const history = new QqDiagnosticHistory(() => time);
  history.record(loginDiagnostic({ stage: 'login_rejected', source: 'login', code: 123 }));
  for (let sequence = 2; sequence < 100; sequence++) history.record(loginDiagnostic({ sequence, stage: 'unknown', source: 'offline' }));
  assert.equal(history.snapshot()!.events.length, QQ_DIAGNOSTIC_LIMIT);
  assert.equal(history.snapshot()!.truncated, true); assert.equal(history.snapshot()!.lastFailure!.code, 123);
  time = 1000 + QQ_DIAGNOSTIC_RETENTION_MS;
  assert.equal(history.snapshot(), null);
  history.record(loginDiagnostic()); assert.equal(history.snapshot(), null);
});

test('signer HTTP failure remains distinct from QQ rejection and survives QR expiry', () => {
  const history = new QqDiagnosticHistory(() => 2000);
  const failure = loginDiagnostic({ sequence: 2, stage: 'signing_error', source: 'signer', code: 404, exceptionType: 'QqSigningException' });
  history.record(loginDiagnostic()); history.record(failure);
  history.record(loginDiagnostic({ sequence: 3, stage: 'timeout', source: 'qr_query', code: 17 }));
  assert.deepEqual(history.snapshot()!.lastFailure, failure);
  history.record(loginDiagnostic({ sequence: 4, stage: 'login_rejected', source: 'login', code: 123 }));
  assert.equal(history.snapshot()!.lastFailure!.stage, 'login_rejected');
});

test('authoritative IPC snapshot fills in stderr races without duplicate events or cross-attempt failures', () => {
  const history = new QqDiagnosticHistory(() => 2000);
  const first = loginDiagnostic(), expired = loginDiagnostic({ sequence: 2, stage: 'timeout', source: 'qr_query', code: 17 });
  history.record(expired); history.sync({ events: [first, expired], lastFailure: expired }); history.record(expired);
  assert.equal(history.snapshot()!.events.length, 2);
  assert.equal(history.snapshot()!.lastFailure!.stage, 'timeout');
  const next = loginDiagnostic({ attemptId: 'abcdef012345', startedAt: 1500, time: 1500 });
  history.record(next); history.record(expired);
  assert.equal(history.snapshot()!.attemptId, next.attemptId);
  assert.equal(history.snapshot()!.events.length, 1); assert.equal(history.snapshot()!.lastFailure, null);
});

test('interrupted confirmation records an unknown process failure without inventing an SDK code', () => {
  const history = new QqDiagnosticHistory(() => 2000);
  history.record(loginDiagnostic({ stage: 'confirmation_pending', source: 'qr_query', code: 53 }));
  history.interrupt('unknown', 'process');
  assert.equal(history.snapshot()!.lastFailure!.stage, 'unknown');
  assert.equal(history.snapshot()!.lastFailure!.source, 'process');
  assert.equal(history.snapshot()!.lastFailure!.code, null);
  assert.equal(history.snapshot()!.elapsedMs, 1000);
  history.interrupt('canceled', 'attempt');
  assert.equal(history.snapshot()!.events.length, 2, 'completed attempts are not interrupted twice');
});
