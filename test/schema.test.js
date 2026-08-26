/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeCreateSql, schemaFingerprint, fingerprintForManifest } = require('../server/dump/schema');

test('schema fingerprint v2 treats an implied character set as equivalent', () => {
  const implied = 'CREATE TABLE `t` (`v` varchar(32) COLLATE utf8mb4_unicode_ci) ENGINE=InnoDB';
  const explicit = 'CREATE TABLE `t` (`v` varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci) ENGINE=InnoDB';
  assert.equal(normalizeCreateSql(explicit, 2), implied);
  const table = (createSql) => [{ tableName: 't', engine: 'InnoDB', createSql, columns: [] }];
  assert.equal(schemaFingerprint(table(implied), 2), schemaFingerprint(table(explicit), 2));
  assert.notEqual(schemaFingerprint(table(implied), 1), schemaFingerprint(table(explicit), 1));
});

test('legacy artifacts retain their original fingerprint algorithm', () => {
  const schema = { fingerprint: 'version-two', legacyFingerprint: 'version-one' };
  assert.equal(fingerprintForManifest(schema, { consistency: {} }), 'version-one');
  assert.equal(fingerprintForManifest(schema, { consistency: { schemaFingerprintVersion: 2 } }), 'version-two');
});
