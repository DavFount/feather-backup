/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseConnectionString, safeConnectionSummary } = require('../server/connection-string');

test('parses and decodes URI connection strings', () => {
  const parsed = parseConnectionString('mysql://user%40host:p%40ss@localhost:3308/my%20db?charset=utf8mb4');
  assert.equal(parsed.format, 'uri');
  assert.deepEqual(parsed.config, {
    host: 'localhost', port: 3308, user: 'user@host', password: 'p@ss', database: 'my db', charset: 'utf8mb4', socketPath: undefined,
  });
});

test('normalizes legacy aliases and preserves equals in passwords', () => {
  const parsed = parseConnectionString('Server=127.0.0.1;Initial Catalog=feather;User ID=root;Pwd=a=b=c;Port=3306');
  assert.equal(parsed.config.host, '127.0.0.1');
  assert.equal(parsed.config.database, 'feather');
  assert.equal(parsed.config.password, 'a=b=c');
});

test('safe summary contains no password', () => {
  const parsed = parseConnectionString('{"host":"db","user":"u","password":"secret","database":"game"}');
  const summary = safeConnectionSummary(parsed);
  assert.equal(JSON.stringify(summary).includes('secret'), false);
  assert.equal(summary.passwordConfigured, true);
});

test('rejects missing database and invalid port', () => {
  assert.throws(() => parseConnectionString('host=db;user=u'), /database name/);
  assert.throws(() => parseConnectionString('host=db;user=u;database=x;port=70000'), /port/);
});

