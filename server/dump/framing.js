/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const PREFIX = Buffer.from('FTHRSTMT1 ');

function encodeRecord(value) {
  const body = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8');
  return Buffer.concat([PREFIX, Buffer.from(String(body.length)), Buffer.from('\n'), body]);
}

async function* decodeRecords(source) {
  let buffered = Buffer.alloc(0);
  for await (const chunk of source) {
    buffered = Buffer.concat([buffered, Buffer.from(chunk)]);
    while (true) {
      const newline = buffered.indexOf(0x0a);
      if (newline < 0) break;
      const header = buffered.subarray(0, newline).toString('ascii');
      const match = /^FTHRSTMT1 ([0-9]+)$/.exec(header);
      if (!match) throw new Error('invalid statement record header');
      const length = Number(match[1]);
      if (!Number.isSafeInteger(length)) throw new Error('statement record is too large');
      const end = newline + 1 + length;
      if (buffered.length < end) break;
      yield buffered.subarray(newline + 1, end);
      buffered = buffered.subarray(end);
    }
  }
  if (buffered.length) throw new Error('truncated statement record');
}

module.exports = { encodeRecord, decodeRecords };

