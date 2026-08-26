/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { isRetryable, withRetry } = require('../server/targets/retry');

test('classifies transient target failures', () => {
  assert.equal(isRetryable({ $metadata: { httpStatusCode: 429 } }), true);
  assert.equal(isRetryable({ $metadata: { httpStatusCode: 503 } }), true);
  assert.equal(isRetryable({ code: 'ETIMEDOUT' }), true);
  assert.equal(isRetryable({ $metadata: { httpStatusCode: 403 } }), false);
});

test('retries transient operations but not authentication failures', async () => {
  let calls = 0;
  const value = await withRetry(async () => {
    calls += 1;
    if (calls < 3) throw Object.assign(new Error('temporary'), { code: 'ETIMEDOUT' });
    return 'ok';
  }, { attempts: 3, delays: [0], sleep: async () => {} });
  assert.equal(value, 'ok');
  assert.equal(calls, 3);

  calls = 0;
  await assert.rejects(() => withRetry(async () => {
    calls += 1;
    throw Object.assign(new Error('denied'), { $metadata: { httpStatusCode: 403 } });
  }, { attempts: 3, delays: [0], sleep: async () => {} }));
  assert.equal(calls, 1);
});

