'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mysqlOptions } = require('../server/connection-options');

test('requests raw geometry bytes while preserving default decoding for other fields', () => {
  const options = mysqlOptions({ host: 'localhost' });
  assert.equal(options.jsonStrings, true);
  const geometry = Buffer.from('geometry');
  assert.equal(options.typeCast({ type: 'GEOMETRY', buffer: () => geometry }, () => null), geometry);
  assert.equal(options.typeCast({ type: 'VAR_STRING' }, () => 'default'), 'default');
});
