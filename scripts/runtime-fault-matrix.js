/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const mysql = require('mysql2');
const { parseConnectionString } = require('../server/connection-string');
const { mysqlOptions, observeConnectionErrors } = require('../server/connection-options');
const { createPortableDump } = require('../server/dump/portable');
const { createEncryptedArtifact } = require('../server/artifact/create');
const { verifyArtifact } = require('../server/artifact/verify');
const { cleanScratchDatabase } = require('../server/verify/restore');

async function main() {
  const config = requiredMatrixConnection('FEATHER_BACKUP_TEST_SOURCE');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-backup-runtime-faults-'));
  const results = [];
  try {
    console.error('[runtime-faults] concurrent DDL');
    await concurrentDdlCase(config, path.join(directory, 'concurrent-ddl.fthrbackup'), results);
    console.error('[runtime-faults] database disconnect');
    await disconnectCase(config, path.join(directory, 'disconnect.fthrbackup'), results);
    console.log(JSON.stringify({ ok: true, cases: results }, null, 2));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function concurrentDdlCase(config, artifact, results) {
  const source = observeConnectionErrors(mysql.createConnection(mysqlOptions(config)));
  const control = observeConnectionErrors(mysql.createConnection(mysqlOptions(config)));
  const key = crypto.randomBytes(32);
  try {
    await prepareFixture(control.promise(), config.database);
    const instrumented = instrumentConnection(source, async () => {
      await control.promise().query('ALTER TABLE `runtime_fault_rows` ADD COLUMN `changed_during_backup` int NULL');
    });
    await expectFailure('concurrent DDL invalidates backup', () => createEncryptedArtifact(artifact, key, (writer) => createPortableDump({
      connection: instrumented,
      database: config.database,
      writer,
      metadata: { serverId: 'runtime-faults', requireTransactional: true },
    })), (error) => /schema changed during backup/.test(error.message), results);
    await expectInvalidPartial(artifact, key, results, 'concurrent DDL leaves no valid artifact');
  } finally {
    source.destroy();
    await cleanScratchDatabase(control.promise(), config.database).catch(() => {});
    control.destroy();
    await fs.unlink(artifact).catch(() => {});
  }
}

async function disconnectCase(config, artifact, results) {
  const source = observeConnectionErrors(mysql.createConnection(mysqlOptions(config)));
  const control = observeConnectionErrors(mysql.createConnection(mysqlOptions(config)));
  const key = crypto.randomBytes(32);
  try {
    await prepareFixture(control.promise(), config.database);
    const [[identity]] = await source.promise().query('SELECT CONNECTION_ID() AS connectionId');
    const connectionId = Number(identity.connectionId);
    if (!Number.isSafeInteger(connectionId) || connectionId < 1) throw new Error('invalid source connection ID');
    const instrumented = instrumentConnection(source, async () => {
      await control.promise().query(`KILL CONNECTION ${connectionId}`);
    });
    await expectFailure('database disconnect aborts backup', () => createEncryptedArtifact(artifact, key, (writer) => createPortableDump({
      connection: instrumented,
      database: config.database,
      writer,
      metadata: { serverId: 'runtime-faults', requireTransactional: true },
    })), (error) => !/timed out/.test(error.message), results);
    await expectInvalidPartial(artifact, key, results, 'disconnect leaves no valid artifact');
  } finally {
    source.destroy();
    await cleanScratchDatabase(control.promise(), config.database).catch(() => {});
    control.destroy();
    await fs.unlink(artifact).catch(() => {});
  }
}

function instrumentConnection(connection, afterSnapshotStarted) {
  let hookRun = false;
  return {
    query: (...args) => connection.query(...args),
    once: (...args) => connection.once(...args),
    off: (...args) => connection.off(...args),
    promise() {
      const promised = connection.promise();
      return {
        async query(...args) {
          const result = await promised.query(...args);
          if (!hookRun && /^START TRANSACTION WITH CONSISTENT SNAPSHOT$/i.test(String(args[0]).trim())) {
            hookRun = true;
            await afterSnapshotStarted();
          }
          return result;
        },
      };
    },
  };
}

async function prepareFixture(connection, database) {
  await cleanScratchDatabase(connection, database);
  await connection.query('CREATE TABLE `runtime_fault_rows` (`id` int NOT NULL, `payload` varbinary(256) NOT NULL, PRIMARY KEY (`id`)) ENGINE=InnoDB');
  const rows = [];
  const parameters = [];
  for (let id = 1; id <= 1000; id += 1) {
    rows.push('(?, ?)');
    parameters.push(id, crypto.createHash('sha256').update(String(id)).digest());
  }
  await connection.query(`INSERT INTO \`runtime_fault_rows\` (\`id\`, \`payload\`) VALUES ${rows.join(',')}`, parameters);
}

async function expectInvalidPartial(artifact, key, results, name) {
  try {
    await verifyArtifact(artifact, key);
  } catch {
    results.push({ case: name, ok: true });
    return;
  }
  throw new Error(`${name}: incomplete artifact unexpectedly verified`);
}

async function expectFailure(name, operation, predicate, results) {
  try {
    await withTimeout(operation(), 10000, name);
  } catch (error) {
    if (!predicate(error)) throw error;
    results.push({ case: name, ok: true, rejectedWith: error.code || error.message });
    return;
  }
  throw new Error(`${name}: operation unexpectedly succeeded`);
}

async function withTimeout(operation, milliseconds, name) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${name}: timed out after ${milliseconds} ms`)), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function requiredMatrixConnection(name) {
  const raw = process.env[name];
  if (!raw) throw new Error(`${name} is required`);
  const config = parseConnectionString(raw).config;
  if (!/^feather_backup_matrix_[a-z0-9_]+$/i.test(config.database)) throw new Error(`${name} database must start with feather_backup_matrix_`);
  return config;
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
