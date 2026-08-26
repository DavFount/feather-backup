/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { encodeRecord } = require('../dump/framing');
const { readArtifactRecords } = require('./read');

async function verifyArtifact(filePath, key) {
  const hash = crypto.createHash('sha256');
  let previous = null;
  let recordCount = 0;
  for await (const record of readArtifactRecords(filePath, key)) {
    if (previous !== null) hash.update(encodeRecord(previous));
    previous = Buffer.from(record);
    recordCount += 1;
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
