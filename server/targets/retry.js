/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

async function withRetry(operation, options = {}) {
  const attempts = options.attempts ?? 3;
  const delays = options.delays ?? [2000, 8000, 32000];
  const sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (!isRetryable(error) || attempt === attempts) throw error;
      const base = delays[Math.min(attempt - 1, delays.length - 1)] ?? 1000;
      const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(base * 0.25)));
      await sleep(base + jitter);
    }
  }
  throw lastError;
}

function isRetryable(error) {
  const status = Number(error?.$metadata?.httpStatusCode || error?.statusCode || 0);
  if (status === 408 || status === 429 || status >= 500) return true;
  return new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']).has(error?.code);
}

module.exports = { withRetry, isRetryable };

