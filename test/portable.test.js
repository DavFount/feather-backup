/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough, Readable } = require('node:stream');
const { createPortableDump } = require('../server/dump/portable');
const { decodeRecords } = require('../server/dump/framing');

test('portable dump emits DDL, explicit columns, rows, and a valid manifest', async () => {
  const columns = [
    { Field: 'id', Type: 'bigint unsigned', Null: 'NO', Key: 'PRI', Default: null, Extra: 'auto_increment', Collation: null },
    { Field: 'name', Type: 'varchar(64)', Null: 'NO', Key: '', Default: '', Extra: '', Collation: 'utf8mb4_general_ci' },
    { Field: 'slug', Type: 'varchar(64)', Null: 'YES', Key: '', Default: null, Extra: 'VIRTUAL GENERATED', Collation: 'utf8mb4_general_ci' },
  ];
  const promiseConnection = {
    async query(sql) {
      if (sql.includes('information_schema.TABLES')) return [[{ tableName: 'characters', engine: 'InnoDB' }]];
      if (sql.startsWith('SHOW CREATE TABLE')) return [[{ 'Create Table': 'CREATE TABLE `characters` (`id` bigint unsigned, `name` varchar(64), `slug` varchar(64) GENERATED ALWAYS AS (`name`) VIRTUAL) ENGINE=InnoDB' }]];
      if (sql.startsWith('SHOW FULL COLUMNS')) return [columns];
      return [[]];
    },
  };
  const connection = {
    promise: () => promiseConnection,
    query(sql) {
      assert.equal(sql, 'SELECT `id`,`name` FROM `characters`');
      return { stream: () => Readable.from([{ id: '1', name: "O'Brien" }, { id: '2', name: 'Ada' }], { objectMode: true }) };
    },
  };
  const output = new PassThrough();
  const recordsPromise = collectRecords(output);
  const manifest = await createPortableDump({
    connection,
    database: 'game',
    writer: output,
    insertTargetBytes: 128,
    metadata: { serverId: 'test', requireTransactional: true },
  });
  output.end();
  const records = await recordsPromise;

  assert.equal(manifest.tables.characters.rows, 2);
  assert.equal(manifest.consistency.level, 'transactional-snapshot');
  assert.ok(records.some((record) => record.includes("INSERT INTO `characters` (`id`,`name`) VALUES (1,'O\\'Brien')")));
  assert.equal(JSON.parse(records.at(-1)).kind, 'manifest');
});

async function collectRecords(stream) {
  const values = [];
  for await (const record of decodeRecords(stream)) values.push(record.toString('utf8'));
  return values;
}
