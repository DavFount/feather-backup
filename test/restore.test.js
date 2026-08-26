/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assertDifferentDatabases, canonicalEndpoint, assertScratchEmpty } = require('../server/verify/restore');

test('normalizes loopback endpoints for the live database guard', () => {
  assert.equal(canonicalEndpoint({ host: 'localhost', port: 3306 }), 'loopback:3306');
  assert.equal(canonicalEndpoint({ host: '127.0.0.1', port: 3306 }), 'loopback:3306');
  assert.throws(() => assertDifferentDatabases(
    { host: 'localhost', port: 3306, database: 'feather' },
    { host: '127.0.0.1', port: 3306, database: 'FEATHER' },
  ), (error) => error.code === 'LIVE_DATABASE_GUARD');
});

test('permits different schemas on the same server', () => {
  assert.doesNotThrow(() => assertDifferentDatabases(
    { host: 'localhost', port: 3306, database: 'feather' },
    { host: '127.0.0.1', port: 3306, database: 'feather_backup_verify' },
  ));
});

test('refuses a nonempty scratch database', async () => {
  const connection = { query: async () => [[{ objectCount: 1 }]] };
  await assert.rejects(() => assertScratchEmpty(connection, 'scratch'), (error) => error.code === 'SCRATCH_NOT_EMPTY');
});
