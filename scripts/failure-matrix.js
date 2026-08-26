/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const mysql = require('mysql2');
const { parseConnectionString } = require('../server/connection-string');
const { mysqlOptions } = require('../server/connection-options');
const { createPortableDump } = require('../server/dump/portable');
const { createEncryptedArtifact } = require('../server/artifact/create');
const { verifyArtifact } = require('../server/artifact/verify');
const { assertDifferentDatabases, assertScratchEmpty } = require('../server/verify/restore');
const { restoreArtifact } = require('../cli/operations');

async function main() {
  const sourceRaw = process.env.FEATHER_BACKUP_TEST_SOURCE;
  const targetRaw = process.env.FEATHER_BACKUP_TEST_TARGET;
  if (!sourceRaw || !targetRaw) throw new Error('FEATHER_BACKUP_TEST_SOURCE and FEATHER_BACKUP_TEST_TARGET are required');
  const sourceConfig = parseConnectionString(sourceRaw).config;
  const targetConfig = parseConnectionString(targetRaw).config;
  assertDifferentDatabases(sourceConfig, targetConfig);

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-backup-failures-'));
  const artifact = path.join(directory, 'valid.fthrbackup');
  const truncated = path.join(directory, 'truncated.fthrbackup');
  const tampered = path.join(directory, 'tampered.fthrbackup');
  const key = crypto.randomBytes(32);
  const source = mysql.createConnection(mysqlOptions(sourceConfig));
  const target = mysql.createConnection(mysqlOptions(targetConfig));
  const results = [];

  try {
    await assertScratchEmpty(target.promise(), targetConfig.database);
    const [[server]] = await source.promise().query('SELECT VERSION() AS version');
    await createEncryptedArtifact(artifact, key, (writer) => createPortableDump({
      connection: source,
      database: sourceConfig.database,
      writer,
      metadata: {
        serverId: 'failure-matrix',
        requireTransactional: true,
        databaseServer: { family: /mariadb/i.test(server.version) ? 'mariadb' : 'mysql', version: server.version },
      },
    }));
    await verifyArtifact(artifact, key);

    await expectFailure('wrong encryption key', () => verifyArtifact(artifact, crypto.randomBytes(32)), 'ARTIFACT_INVALID', results);

    const bytes = await fs.readFile(artifact);
    await fs.writeFile(truncated, bytes.subarray(0, Math.max(1, bytes.length - 17)));
    await expectFailure('truncated artifact', () => verifyArtifact(truncated, key), 'ARTIFACT_INVALID', results);

    const changed = Buffer.from(bytes);
    changed[Math.floor(changed.length / 2)] ^= 0x01;
    await fs.writeFile(tampered, changed);
    await expectFailure('tampered ciphertext', () => verifyArtifact(tampered, key), 'ARTIFACT_INVALID', results);

    await target.promise().query('CREATE TABLE `feather_backup_guard_marker` (`value` int NOT NULL) ENGINE=InnoDB');
    await target.promise().query('INSERT INTO `feather_backup_guard_marker` (`value`) VALUES (42)');
    await expectFailure('nonempty restore target', () => restoreArtifact(artifact, key, targetConfig), 'SCRATCH_NOT_EMPTY', results);
    const [[marker]] = await target.promise().query('SELECT COUNT(*) AS count, MIN(`value`) AS value FROM `feather_backup_guard_marker`');
    if (Number(marker.count) !== 1 || Number(marker.value) !== 42) throw new Error('nonempty-target marker was altered');
    results.push({ case: 'nonempty target data preserved', ok: true });
    await target.promise().query('DROP TABLE `feather_backup_guard_marker`');

    const lockName = `feather-backup:restore:${targetConfig.database}`.slice(0, 64);
    const [[lock]] = await target.promise().query('SELECT GET_LOCK(?, 0) AS acquired', [lockName]);
    if (Number(lock.acquired) !== 1) throw new Error('could not acquire test restore lock');
    try {
      await expectFailure('restore lock contention', () => restoreArtifact(artifact, key, targetConfig), 'RESTORE_BUSY', results);
    } finally {
      await target.promise().query('SELECT RELEASE_LOCK(?)', [lockName]);
    }

    await assertScratchEmpty(target.promise(), targetConfig.database);
    console.log(JSON.stringify({ ok: true, serverVersion: server.version, cases: results }, null, 2));
  } finally {
    source.destroy();
    target.destroy();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function expectFailure(name, operation, expectedCode, results) {
  try {
    await operation();
  } catch (error) {
    if (expectedCode && error.code !== expectedCode) throw new Error(`${name}: expected ${expectedCode}, received ${error.code || error.message}`);
    results.push({ case: name, ok: true, rejectedWith: error.code || error.name });
    return;
  }
  throw new Error(`${name}: operation unexpectedly succeeded`);
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
