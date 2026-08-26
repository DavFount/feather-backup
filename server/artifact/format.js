/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const MAGIC = Buffer.from('FTHRBAK1');
const VERSION = 1;
const AAD_LENGTH = 22;
const TAG_LENGTH = 16;
const HEADER_LENGTH = AAD_LENGTH + TAG_LENGTH;

function createHeader(iv, flags = 0) {
  if (!Buffer.isBuffer(iv) || iv.length !== 12) throw new Error('artifact IV must be 12 bytes');
  return Buffer.concat([MAGIC, Buffer.from([VERSION, flags]), iv, Buffer.alloc(TAG_LENGTH)]);
}

function parseHeader(buffer) {
  if (buffer.length < HEADER_LENGTH) throw new Error('artifact header is truncated');
  if (!buffer.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('artifact magic is invalid');
  if (buffer[MAGIC.length] !== VERSION) throw new Error(`unsupported artifact version ${buffer[MAGIC.length]}`);
  return {
    aad: buffer.subarray(0, AAD_LENGTH),
    iv: buffer.subarray(10, 22),
    tag: buffer.subarray(AAD_LENGTH, HEADER_LENGTH),
    flags: buffer[9],
  };
}

module.exports = { MAGIC, VERSION, AAD_LENGTH, TAG_LENGTH, HEADER_LENGTH, createHeader, parseHeader };

