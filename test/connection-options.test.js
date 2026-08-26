'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { mysqlOptions, observeConnectionErrors } = require('../server/connection-options');

test('requests raw geometry bytes while preserving default decoding for other fields', () => {
  const options = mysqlOptions({ host: 'localhost' });
  assert.equal(options.jsonStrings, true);
  const geometry = Buffer.from('geometry');
  assert.equal(options.typeCast({ type: 'GEOMETRY', buffer: () => geometry }, () => null), geometry);
  assert.equal(options.typeCast({ type: 'VAR_STRING' }, () => 'default'), 'default');
});

test('observes connection errors so EventEmitter does not treat them as uncaught', () => {
  const connection = new EventEmitter();
  let observed;
  assert.equal(observeConnectionErrors(connection, (error) => { observed = error; }), connection);
  const error = new Error('connection lost');
  connection.emit('error', error);
  assert.equal(observed, error);
});
