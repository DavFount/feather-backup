/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createEncryptedArtifact } = require('../server/artifact/create');
const { encodeRecord } = require('../server/dump/framing');
const { decryptArtifact } = require('../cli/operations');
const { parseArguments } = require('../cli');

test('parses companion CLI commands without accepting unknown options', () => {
  assert.deepEqual(parseArguments(['decrypt', 'backup.fthrbackup', '--out', 'dump.sql', '--key-file', 'key.txt']), {
    command: 'decrypt',
    artifact: 'backup.fthrbackup',
    options: { out: 'dump.sql', keyFile: 'key.txt' },
  });
  assert.throws(() => parseArguments(['verify', 'backup.fthrbackup', '--key', 'secret']), /unknown option/);
});

test('decrypt writes only SQL records and refuses to overwrite output', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-backup-cli-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const artifact = path.join(directory, 'backup.fthrbackup');
  const output = path.join(directory, 'dump.sql');
  const key = crypto.randomBytes(32);
  const records = [
    JSON.stringify({ kind: 'format', name: 'feather-backup-portable', version: 1 }),
    'SET NAMES utf8mb4;',
    'CREATE TABLE `test` (`id` int);',
  ];
  const hash = crypto.createHash('sha256');
  for (const record of records) hash.update(encodeRecord(record));
  const manifest = JSON.stringify({ kind: 'manifest', formatVersion: 1, sqlRecordsSha256: hash.digest('hex') });
  await createEncryptedArtifact(artifact, key, async (writer) => {
    for (const record of [...records, manifest]) {
      if (!writer.write(encodeRecord(record))) await once(writer, 'drain');
    }
  });

  const result = await decryptArtifact(artifact, key, output);
  assert.equal(result.statements, 2);
  assert.equal(await fs.readFile(output, 'utf8'), 'SET NAMES utf8mb4;\nCREATE TABLE `test` (`id` int);\n');
  await assert.rejects(() => decryptArtifact(artifact, key, output), { code: 'EEXIST' });
});
