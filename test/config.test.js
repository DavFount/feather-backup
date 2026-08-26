'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig, parseBoolean, parseKey } = require('../server/config');

test('loads bounded defaults and permits doctor without a key', () => {
  const values = { mysql_connection_string: 'host=db;user=u;password=p;database=game' };
  const config = loadConfig((name, fallback) => values[name] ?? fallback);
  assert.equal(config.intervalMinutes, 360);
  assert.equal(config.encryptionKey, null);
  assert.equal(config.requireTransactional, true);
  assert.equal(config.restoreVerifyEvery, 7);
  assert.equal(config.remoteFullVerifyEvery, 7);
  assert.equal(config.stagingMinFreeBytes, 1073741824);
});

test('validates booleans and keys', () => {
  assert.equal(parseBoolean('YES', 'value'), true);
  assert.equal(parseBoolean('off', 'value'), false);
  assert.throws(() => parseBoolean('perhaps', 'value'), /true or false/);
  assert.equal(parseKey('ab'.repeat(32)).length, 32);
  assert.throws(() => parseKey('ab'), /64 hexadecimal/);
});

