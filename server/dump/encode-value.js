/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

function quoteIdentifier(identifier) {
  return `\`${String(identifier).replaceAll('`', '``')}\``;
}

function encodeValue(value, column) {
  if (value === null || value === undefined) return 'NULL';
  if (Buffer.isBuffer(value)) return `0x${value.toString('hex')}`;

  const type = String(column.Type || column.type || '').toLowerCase();
  if (/^(tinyint|smallint|mediumint|int|integer|bigint|decimal|numeric|float|double|real|year)\b/.test(type)) {
    const text = String(value);
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) throw new Error(`invalid numeric value for ${column.Field || column.name}`);
    return text;
  }
  if (/^bit\b/.test(type)) {
    const buffer = Buffer.isBuffer(value) ? value : Buffer.from([Number(value)]);
    return `0x${buffer.toString('hex')}`;
  }
  if (/^(binary|varbinary|tinyblob|blob|mediumblob|longblob|geometry|point|linestring|polygon|multi)/.test(type)) {
    const buffer = Buffer.isBuffer(value) ? value : Buffer.from(value);
    return `0x${buffer.toString('hex')}`;
  }
  return `'${escapeString(String(value))}'`;
}

function escapeString(value) {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('\0', '\\0')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\x1a', '\\Z')
    .replaceAll("'", "\\'")
    .replaceAll('"', '\\"');
}

function isGenerated(column) {
  return /generated/i.test(String(column.Extra || column.extra || ''));
}

module.exports = { quoteIdentifier, encodeValue, escapeString, isGenerated };
