/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { encodeRecord, decodeRecords } = require('../server/dump/framing');

test('round trips records split across arbitrary chunks', async () => {
  const bytes = Buffer.concat([encodeRecord('SELECT 1;'), encodeRecord("value with ; and\nFTHRSTMT1 4\ntest")]);
  const chunks = [];
  for (let index = 0; index < bytes.length; index += 3) chunks.push(bytes.subarray(index, index + 3));
  const records = [];
  for await (const record of decodeRecords(Readable.from(chunks))) records.push(record.toString());
  assert.deepEqual(records, ['SELECT 1;', "value with ; and\nFTHRSTMT1 4\ntest"]);
});

test('rejects truncated records', async () => {
  await assert.rejects(async () => {
    for await (const _record of decodeRecords(Readable.from([Buffer.from('FTHRSTMT1 5\nabc')]))) { /* consume */ }
  }, /truncated/);
});

