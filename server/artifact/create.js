/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const zlib = require('node:zlib');
const { PassThrough } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { AAD_LENGTH, HEADER_LENGTH, createHeader } = require('./format');

async function createEncryptedArtifact(filePath, key, producer) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('artifact key must be 32 bytes');
  const handle = await fsp.open(filePath, 'wx', 0o600);
  const iv = crypto.randomBytes(12);
  const header = createHeader(iv);
  await handle.write(header, 0, header.length, 0);
  await handle.close();

  const input = new PassThrough();
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(header.subarray(0, AAD_LENGTH));
  const output = fs.createWriteStream(filePath, { flags: 'r+', start: HEADER_LENGTH });
  const streamPromise = pipeline(input, zlib.createGzip({ level: 6 }), cipher, output);

  let result;
  try {
    result = await producer(input);
    input.end();
    await streamPromise;
    const tag = cipher.getAuthTag();
    const patchHandle = await fsp.open(filePath, 'r+');
    try {
      await patchHandle.write(tag, 0, tag.length, AAD_LENGTH);
      await patchHandle.sync();
    } finally {
      await patchHandle.close();
    }
  } catch (error) {
    input.destroy(error);
    await streamPromise.catch(() => {});
    throw error;
  }
  return result;
}

module.exports = { createEncryptedArtifact };
