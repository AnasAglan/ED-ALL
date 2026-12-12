'use strict';

const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT'
]);

function errorStatus(error) {
  const value = Number(error && (error.status || error.statusCode));
  return Number.isInteger(value) && value >= 100 && value <= 599 ? value : 0;
}

function isRetryableMediaError(error, control = null) {
  if (control && control.signal && control.signal.aborted) return false;
  if (!error || error.code === 'DOWNLOAD_CANCELLED' || error.name === 'AbortError') return false;
  if (error.name === 'TimeoutError') return true;
  const status = errorStatus(error);
  if (status) return RETRYABLE_HTTP_STATUSES.has(status);
  if (error.code && RETRYABLE_NETWORK_CODES.has(String(error.code))) return true;
  const causeCode = error.cause && error.cause.code;
  return Boolean(causeCode && RETRYABLE_NETWORK_CODES.has(String(causeCode)));
}

function retryDelayMs(attempt, retryAfter = null, now = Date.now()) {
  const ordinal = Math.max(1, Math.min(8, Math.floor(Number(attempt) || 1)));
  if (retryAfter != null && String(retryAfter).trim()) {
    const raw = String(retryAfter).trim();
    const seconds = Number(raw);
    const retryAt = Number.isFinite(seconds)
      ? now + Math.max(0, seconds) * 1000
      : Date.parse(raw);
    if (Number.isFinite(retryAt)) {
      return Math.max(250, Math.min(15000, retryAt - now));
    }
  }
  return Math.min(12000, 750 * (2 ** (ordinal - 1)));
}

function delay(milliseconds, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(Object.assign(new Error('Download cancelled.'), { code: 'DOWNLOAD_CANCELLED' }));
      return;
    }
    const timer = setTimeout(finish, milliseconds);
    function finish() {
      if (signal) signal.removeEventListener('abort', abort);
      resolve();
    }
    function abort() {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      reject(Object.assign(new Error('Download cancelled.'), { code: 'DOWNLOAD_CANCELLED' }));
    }
    if (signal) signal.addEventListener('abort', abort, { once: true });
  });
}

async function retryMediaOperation(operation, options = {}) {
  if (typeof operation !== 'function') throw new TypeError('A media operation is required.');
  const maxAttempts = Math.max(1, Math.min(8, Math.floor(Number(options.maxAttempts) || 5)));
  const control = options.control || null;
  const sleep = typeof options.sleep === 'function' ? options.sleep : delay;
  const onRetry = typeof options.onRetry === 'function' ? options.onRetry : null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (control && typeof control.checkpoint === 'function') await control.checkpoint();
    try {
      return await operation(attempt);
    } catch (error) {
      if (attempt >= maxAttempts || !isRetryableMediaError(error, control)) throw error;
      if (onRetry) onRetry({ attempt, nextAttempt: attempt + 1, error });
      await sleep(retryDelayMs(attempt, error.retryAfter), control && control.signal);
      if (control && typeof control.checkpoint === 'function') await control.checkpoint();
    }
  }
  throw new Error('Media transfer retry budget exhausted.');
}

module.exports = {
  RETRYABLE_HTTP_STATUSES,
  RETRYABLE_NETWORK_CODES,
  errorStatus,
  isRetryableMediaError,
  retryDelayMs,
  retryMediaOperation
};
