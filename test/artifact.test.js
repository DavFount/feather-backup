/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { encodeRecord } = require('../server/dump/framing');
const { createEncryptedArtifact } = require('../server/artifact/create');
const { verifyArtifact, hashFile } = require('../server/artifact/verify');

test('creates and verifies an authenticated artifact', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-backup-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'test.partial');
  const key = crypto.randomBytes(32);
  const sql = encodeRecord('SELECT 1;');
  const manifest = {
    kind: 'manifest',
    formatVersion: 1,
    sqlRecordsSha256: crypto.createHash('sha256').update(sql).digest('hex'),
  };

  await createEncryptedArtifact(file, key, async (writer) => {
    if (!writer.write(sql)) await once(writer, 'drain');
    if (!writer.write(encodeRecord(JSON.stringify(manifest)))) await once(writer, 'drain');
  });

  const verified = await verifyArtifact(file, key);
  assert.equal(verified.recordCount, 2);
  assert.deepEqual(verified.manifest, manifest);
  assert.match(await hashFile(file), /^[a-f0-9]{64}$/);
  await assert.rejects(() => verifyArtifact(file, crypto.randomBytes(32)), { code: 'ARTIFACT_INVALID' });
});
