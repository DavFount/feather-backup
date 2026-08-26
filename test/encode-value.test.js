/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { quoteIdentifier, encodeValue, isGenerated } = require('../server/dump/encode-value');

test('quotes identifiers and string values safely', () => {
  assert.equal(quoteIdentifier('we`ird'), '`we``ird`');
  assert.equal(encodeValue("a'b\\c\n", { Type: 'varchar(20)', Field: 'name' }), "'a\\'b\\\\c\\n'");
});

test('preserves binary, null, and precise numerics', () => {
  assert.equal(encodeValue(null, { Type: 'int' }), 'NULL');
  assert.equal(encodeValue(Buffer.from([0, 255]), { Type: 'blob' }), '0x00ff');
  assert.equal(encodeValue('18446744073709551615', { Type: 'bigint unsigned' }), '18446744073709551615');
  assert.throws(() => encodeValue('1 nope', { Type: 'decimal(10,2)', Field: 'amount' }), /invalid numeric/);
});

test('detects stored and virtual generated columns', () => {
  assert.equal(isGenerated({ Extra: 'VIRTUAL GENERATED' }), true);
  assert.equal(isGenerated({ Extra: 'STORED GENERATED' }), true);
  assert.equal(isGenerated({ Extra: 'auto_increment' }), false);
});

