'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const zlib = require('node:zlib');
const { pipeline } = require('node:stream/promises');
const { PassThrough } = require('node:stream');
const { decodeRecords, encodeRecord } = require('../dump/framing');
const { HEADER_LENGTH, parseHeader } = require('./format');

async function verifyArtifact(filePath, key) {
  const handle = await fsp.open(filePath, 'r');
  const headerBuffer = Buffer.alloc(HEADER_LENGTH);
  try {
    const { bytesRead } = await handle.read(headerBuffer, 0, HEADER_LENGTH, 0);
    if (bytesRead !== HEADER_LENGTH) throw new Error('artifact header is truncated');
  } finally {
    await handle.close();
  }

  const header = parseHeader(headerBuffer);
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
  // Attach a handler immediately; malformed ciphertext can fail before the
  // async record consumer observes the destination error.
  streamPromise.catch(() => {});

  const hash = crypto.createHash('sha256');
  let previous = null;
  let recordCount = 0;
  try {
    for await (const record of decodeRecords(plaintext)) {
      if (previous !== null) hash.update(encodeRecord(previous));
      previous = Buffer.from(record);
      recordCount += 1;
    }
    await streamPromise;
  } catch (error) {
    await streamPromise.catch(() => {});
    throw error;
  }
  if (!previous) throw new Error('artifact contains no records');

  let manifest;
  try { manifest = JSON.parse(previous.toString('utf8')); } catch { throw new Error('artifact manifest is invalid'); }
  if (manifest.kind !== 'manifest') throw new Error('artifact final record is not a manifest');
  if (hash.digest('hex') !== manifest.sqlRecordsSha256) throw new Error('artifact SQL record hash does not match manifest');
  return { manifest, recordCount };
}

async function hashFile(filePath) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest('hex');
}

module.exports = { verifyArtifact, hashFile };
