/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const mysql = require('mysql2');
const { verifyArtifact } = require('../artifact/verify');
const { readArtifactRecords } = require('../artifact/read');
const { captureSchema, fingerprintForManifest } = require('../dump/schema');
const { dumpTable } = require('../dump/portable');
const { quoteIdentifier } = require('../dump/encode-value');
const { mysqlOptions, observeConnectionErrors } = require('../connection-options');

async function verifyRestore({ artifactPath, key, liveConfig, scratchConfig, insertTargetBytes = 512 * 1024 }) {
  assertDifferentDatabases(liveConfig, scratchConfig);
  const { manifest } = await verifyArtifact(artifactPath, key);
  const scratch = observeConnectionErrors(mysql.createConnection(mysqlOptions(scratchConfig)));
  const promiseScratch = scratch.promise();
  const lockName = `feather-backup:${scratchConfig.database}`.slice(0, 64);
  let locked = false;
  let safeToClean = false;

  try {
    await assertServerIdentityIsSafe(liveConfig, scratchConfig);
    const [[lock]] = await promiseScratch.query('SELECT GET_LOCK(?, 0) AS acquired', [lockName]);
    if (Number(lock.acquired) !== 1) throw restoreError('VERIFY_BUSY', 'scratch database is already being verified');
    locked = true;
    await assertScratchEmpty(promiseScratch, scratchConfig.database);
    safeToClean = true;
    await restoreStatements(artifactPath, key, promiseScratch);

    const schema = await captureSchema(promiseScratch, scratchConfig.database);
    const restoredFingerprint = fingerprintForManifest(schema, manifest);
    if (restoredFingerprint !== manifest.consistency.schemaFingerprint) {
      throw restoreError('SCHEMA_MISMATCH', 'restored schema fingerprint differs from the backup manifest');
    }

    let rows = 0;
    for (const table of schema.tables) {
      const expected = manifest.tables[table.tableName];
      if (!expected) throw restoreError('TABLE_MISMATCH', `restored table ${table.tableName} is absent from the manifest`);
      const actual = await dumpTable({
        connection: scratch,
        table,
        writer: async () => {},
        insertTargetBytes,
      });
      if (actual.rows !== expected.rows) {
        throw restoreError('ROW_COUNT_MISMATCH', `${table.tableName}: expected ${expected.rows} rows, restored ${actual.rows}`);
      }
      if (actual.contentSha256 !== expected.contentSha256) {
        throw restoreError('CONTENT_MISMATCH', `${table.tableName}: restored content digest differs`);
      }
      rows += actual.rows;
    }
    if (schema.tables.length !== Object.keys(manifest.tables).length) {
      throw restoreError('TABLE_MISMATCH', 'restored table count differs from the manifest');
    }
    return { ok: true, tables: schema.tables.length, rows, schemaFingerprint: schema.fingerprint };
  } finally {
    try {
      if (safeToClean) await cleanScratchDatabase(promiseScratch, scratchConfig.database);
    } finally {
      if (locked) await promiseScratch.query('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {});
      scratch.destroy();
    }
  }
}

async function restoreStatements(artifactPath, key, connection) {
  let index = 0;
  let pending = null;
  for await (const record of readArtifactRecords(artifactPath, key)) {
    const text = record.toString('utf8');
    if (index === 0) {
      let format;
      try { format = JSON.parse(text); } catch { throw restoreError('FORMAT_INVALID', 'portable format record is invalid'); }
      if (format.kind !== 'format' || format.version !== 1) throw restoreError('FORMAT_UNSUPPORTED', 'portable backup format is unsupported');
      index += 1;
      continue;
    }
    if (pending !== null) await connection.query(pending);
    pending = text;
    index += 1;
  }
  if (!pending) throw restoreError('MANIFEST_INVALID', 'backup contains no manifest');
  let manifest;
  try { manifest = JSON.parse(pending); } catch { throw restoreError('MANIFEST_INVALID', 'final record is not a manifest'); }
  if (manifest.kind !== 'manifest') throw restoreError('MANIFEST_INVALID', 'final record is not a manifest');
}

async function assertScratchEmpty(connection, database) {
  const [[result]] = await connection.query(
    `SELECT COUNT(*) AS objectCount
       FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ?`,
    [database],
  );
  if (Number(result.objectCount) !== 0) throw restoreError('SCRATCH_NOT_EMPTY', 'scratch database must be empty');
}

async function cleanScratchDatabase(connection, database) {
  const [objects] = await connection.query(
    `SELECT TABLE_NAME AS tableName, TABLE_TYPE AS tableType
       FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ?
      ORDER BY CASE WHEN TABLE_TYPE = 'VIEW' THEN 0 ELSE 1 END`,
    [database],
  );
  await connection.query('SET FOREIGN_KEY_CHECKS = 0');
  try {
    for (const object of objects) {
      const kind = object.tableType === 'VIEW' ? 'VIEW' : 'TABLE';
      await connection.query(`DROP ${kind} IF EXISTS ${quoteIdentifier(object.tableName)}`);
    }
  } finally {
    await connection.query('SET FOREIGN_KEY_CHECKS = 1').catch(() => {});
  }
  await assertScratchEmpty(connection, database);
}

function assertDifferentDatabases(live, scratch) {
  if (!live?.database || !scratch?.database) throw restoreError('VERIFY_CONFIG', 'both database names are required');
  if (canonicalEndpoint(live) === canonicalEndpoint(scratch)
    && live.database.toLowerCase() === scratch.database.toLowerCase()) {
    throw restoreError('LIVE_DATABASE_GUARD', 'scratch connection resolves to the live database');
  }
}

async function assertServerIdentityIsSafe(liveConfig, scratchConfig) {
  const live = observeConnectionErrors(mysql.createConnection(mysqlOptions(liveConfig)));
  const scratch = observeConnectionErrors(mysql.createConnection(mysqlOptions(scratchConfig)));
  try {
    const [[liveIdentity]] = await live.promise().query('SELECT @@hostname AS hostname, @@port AS port, DATABASE() AS databaseName');
    const [[scratchIdentity]] = await scratch.promise().query('SELECT @@hostname AS hostname, @@port AS port, DATABASE() AS databaseName');
    if (String(liveIdentity.hostname).toLowerCase() === String(scratchIdentity.hostname).toLowerCase()
      && Number(liveIdentity.port) === Number(scratchIdentity.port)
      && String(liveIdentity.databaseName).toLowerCase() === String(scratchIdentity.databaseName).toLowerCase()) {
      throw restoreError('LIVE_DATABASE_GUARD', 'scratch connection identifies itself as the live database');
    }
  } finally {
    live.destroy();
    scratch.destroy();
  }
}

function canonicalEndpoint(config) {
  if (config.socketPath) return `socket:${String(config.socketPath).toLowerCase()}`;
  let host = String(config.host || '').toLowerCase();
  if (['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) host = 'loopback';
  return `${host}:${Number(config.port || 3306)}`;
}

function restoreError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

module.exports = {
  verifyRestore,
  restoreStatements,
  assertScratchEmpty,
  cleanScratchDatabase,
  assertDifferentDatabases,
  canonicalEndpoint,
};
