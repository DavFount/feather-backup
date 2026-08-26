/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { statusUrl } = require('../server/targets/healthchecks');
const { fields } = require('../server/targets/discord');
const { R2Target } = require('../server/targets/r2');

test('builds stable R2 keys using UTC dates', () => {
  const target = new R2Target({
    accountId: 'a'.repeat(32), bucket: 'backup-test', accessKeyId: 'key', secretAccessKey: 'secret',
    concurrency: 2, partSizeBytes: 5 * 1024 * 1024, multipartThresholdBytes: 64 * 1024 * 1024,
  });
  try {
    assert.equal(
      target.objectKey('server-01', new Date('2026-08-26T07:08:09.000Z'), 'job-id'),
      'server-01/2026/08/2026-08-26T07-08-09.000Z-job-id.fthrbackup',
    );
  } finally { target.destroy(); }
});

test('builds healthcheck status URLs without losing query strings', () => {
  assert.equal(statusUrl('https://hc.example/ping/id?x=1', 'start'), 'https://hc.example/ping/id/start?x=1');
  assert.equal(statusUrl('https://hc.example/ping/id?x=1', 'success'), 'https://hc.example/ping/id?x=1');
});

test('Discord fields never exceed embed field limits', () => {
  const result = fields({ status: 'FAILED', error: { message: 'x'.repeat(5000) } });
  assert.ok(result.every((field) => field.value.length <= 1024));
});
