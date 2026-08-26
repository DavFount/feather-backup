/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const zlib = require('node:zlib');
const { PassThrough } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { decodeRecords } = require('../dump/framing');
const { HEADER_LENGTH, parseHeader } = require('./format');

async function* readArtifactRecords(filePath, key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('artifact key must be 32 bytes');
  const handle = await fsp.open(filePath, 'r');
  const headerBuffer = Buffer.alloc(HEADER_LENGTH);
  try {
    const { bytesRead } = await handle.read(headerBuffer, 0, HEADER_LENGTH, 0);
    if (bytesRead !== HEADER_LENGTH) throw artifactInvalid();
  } finally {
    await handle.close();
  }

  let header;
  try { header = parseHeader(headerBuffer); } catch { throw artifactInvalid(); }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, header.iv);
  decipher.setAAD(header.aad);
  decipher.setAuthTag(header.tag);
  const plaintext = new PassThrough();
  const streamPromise = pipeline(
    fs.createReadStream(filePath, { start: HEADER_LENGTH }),
    decipher,
    zlib.createGunzip(),
    plaintext,
  );
  streamPromise.catch(() => {});

  try {
    for await (const record of decodeRecords(plaintext)) yield record;
    await streamPromise;
  } catch (error) {
    await streamPromise.catch(() => {});
    throw artifactInvalid();
  }
}

function artifactInvalid() {
  const error = new Error('artifact authentication or content validation failed');
  error.code = 'ARTIFACT_INVALID';
  return error;
}

module.exports = { readArtifactRecords };

