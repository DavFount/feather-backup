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
const { hashFile } = require('../server/artifact/verify');
const { verifyRemoteArtifact } = require('../server/verify/remote');

test('downloads and fully verifies a remote artifact, then removes the temporary file', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-backup-remote-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const source = path.join(directory, 'source.fthrbackup');
  const destination = path.join(directory, 'download.fthrbackup.partial');
  const key = crypto.randomBytes(32);
  const sql = encodeRecord('SELECT 1;');
  const manifest = {
    kind: 'manifest',
    formatVersion: 1,
    sqlRecordsSha256: crypto.createHash('sha256').update(sql).digest('hex'),
  };
  await createEncryptedArtifact(source, key, async (writer) => {
    if (!writer.write(sql)) await once(writer, 'drain');
    if (!writer.write(encodeRecord(JSON.stringify(manifest)))) await once(writer, 'drain');
  });
  const expectedSha256 = await hashFile(source);
  const expectedBytes = (await fs.stat(source)).size;
  const r2Target = {
    async downloadToFile(options) {
      assert.equal(options.objectKey, 'server-01/test.fthrbackup');
      assert.equal(options.expectedBytes, expectedBytes);
      assert.equal(options.expectedSha256, expectedSha256);
      await fs.copyFile(source, options.destination);
    },
  };

  const result = await verifyRemoteArtifact({
    r2Target,
    objectKey: 'server-01/test.fthrbackup',
    destination,
    expectedBytes,
    expectedSha256,
    key,
  });

  assert.equal(result.artifactSha256, expectedSha256);
  assert.deepEqual(result.manifest, manifest);
  await assert.rejects(() => fs.stat(destination), { code: 'ENOENT' });
});

test('rejects changed downloaded bytes and removes the temporary file', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-backup-remote-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const destination = path.join(directory, 'download.fthrbackup.partial');
  const r2Target = {
    async downloadToFile(options) { await fs.writeFile(options.destination, 'changed'); },
  };

  await assert.rejects(() => verifyRemoteArtifact({
    r2Target,
    objectKey: 'server-01/test.fthrbackup',
    destination,
    expectedBytes: 7,
    expectedSha256: '0'.repeat(64),
    key: crypto.randomBytes(32),
  }), { code: 'REMOTE_MISMATCH' });
  await assert.rejects(() => fs.stat(destination), { code: 'ENOENT' });
});
