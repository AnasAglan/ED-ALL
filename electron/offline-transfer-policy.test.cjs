'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isRetryableMediaError,
  retryDelayMs,
  retryMediaOperation
} = require('./offline-transfer-policy.cjs');

test('retries a transient interrupted media stream and returns the recovered result', async () => {
  let calls = 0;
  const value = await retryMediaOperation(async () => {
    calls++;
    if (calls < 3) {
      const error = new Error('socket closed while reading media');
      error.code = 'ECONNRESET';
      throw error;
    }
    return 'encrypted-track-ready';
  }, { maxAttempts: 4, sleep: async () => {} });

  assert.equal(value, 'encrypted-track-ready');
  assert.equal(calls, 3);
});

test('does not retry expired signed media URLs', async () => {
  const expired = new Error('provider rejected signed URL');
  expired.status = 403;
  assert.equal(isRetryableMediaError(expired), false);
  const gone = new Error('provider URL expired');
  gone.status = 410;
  assert.equal(isRetryableMediaError(gone), false);
});

test('retries throttling and transient provider failures only', () => {
  for (const status of [408, 425, 429, 500, 502, 503, 504]) {
    assert.equal(isRetryableMediaError({ status }), true, 'HTTP ' + status);
  }
  assert.equal(isRetryableMediaError({ status: 404 }), false);
  assert.equal(isRetryableMediaError({ status: 401 }), false);
  assert.equal(isRetryableMediaError({ name: 'TimeoutError' }), true);
  assert.equal(isRetryableMediaError({ name: 'AbortError' }), false);
});

test('does not retry a transfer after the user cancels it', async () => {
  let calls = 0;
  const control = {
    signal: { aborted: false },
    async checkpoint() {
      if (this.signal.aborted) {
        throw Object.assign(new Error('cancelled'), { code: 'DOWNLOAD_CANCELLED' });
      }
    }
  };
  await assert.rejects(() => retryMediaOperation(async () => {
    calls++;
    control.signal.aborted = true;
    throw Object.assign(new Error('socket reset while cancelling'), { code: 'ECONNRESET' });
  }, { control, maxAttempts: 5, sleep: async () => {} }));
  assert.equal(calls, 1);
});

test('caps Retry-After values and falls back to exponential delays', () => {
  assert.equal(retryDelayMs(1, '2'), 2000);
  assert.equal(retryDelayMs(2, '999'), 15000);
  assert.equal(retryDelayMs(1, null), 750);
  assert.equal(retryDelayMs(4, null), 6000);
});

test('retries only up to the configured number of attempts', async () => {
  let calls = 0;
  await assert.rejects(() => retryMediaOperation(async () => {
    calls++;
    throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
  }, { maxAttempts: 3, sleep: async () => {} }));
  assert.equal(calls, 3);
});
