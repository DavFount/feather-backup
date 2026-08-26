/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const mysql = require('mysql2');
const { readArtifactRecords } = require('../server/artifact/read');
const { verifyArtifact, hashFile } = require('../server/artifact/verify');
const { captureSchema, fingerprintForManifest } = require('../server/dump/schema');
const { dumpTable } = require('../server/dump/portable');
const { assertScratchEmpty, restoreStatements } = require('../server/verify/restore');
const { mysqlOptions, observeConnectionErrors } = require('../server/connection-options');

async function inspectArtifact(artifactPath, key) {
  const stat = await fs.stat(artifactPath);
  const verification = await verifyArtifact(artifactPath, key);
  return {
    artifact: path.basename(artifactPath),
    encryptedBytes: stat.size,
    artifactSha256: await hashFile(artifactPath),
    recordCount: verification.recordCount,
    manifest: verification.manifest,
  };
}

async function decryptArtifact(artifactPath, key, outputPath) {
  const temporary = `${outputPath}.partial`;
  let handle;
  try {
    handle = await fs.open(temporary, 'wx', 0o600);
    let index = 0;
    let pending = null;
    for await (const record of readArtifactRecords(artifactPath, key)) {
      const text = record.toString('utf8');
      if (index === 0) {
        assertFormat(text);
        index += 1;
        continue;
      }
      if (pending !== null) await handle.write(`${pending}\n`);
      pending = text;
      index += 1;
    }
    assertManifest(pending);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.link(temporary, outputPath);
    await fs.unlink(temporary);
    return { output: outputPath, statements: Math.max(0, index - 2) };
  } catch (error) {
    await handle?.close().catch(() => {});
    await fs.unlink(temporary).catch(() => {});
    throw error;
  }
}

async function restoreArtifact(artifactPath, key, targetConfig, insertTargetBytes = 512 * 1024) {
  const { manifest } = await verifyArtifact(artifactPath, key);
  const connection = observeConnectionErrors(mysql.createConnection(mysqlOptions(targetConfig)));
  const promiseConnection = connection.promise();
  const lockName = `feather-backup:restore:${targetConfig.database}`.slice(0, 64);
  let locked = false;
  try {
    const [[lock]] = await promiseConnection.query('SELECT GET_LOCK(?, 0) AS acquired', [lockName]);
    if (Number(lock.acquired) !== 1) throw operationError('RESTORE_BUSY', 'target database is already being restored');
    locked = true;
    await assertScratchEmpty(promiseConnection, targetConfig.database);
    await restoreStatements(artifactPath, key, promiseConnection);
    const schema = await captureSchema(promiseConnection, targetConfig.database);
    const restoredFingerprint = fingerprintForManifest(schema, manifest);
    if (restoredFingerprint !== manifest.consistency.schemaFingerprint) throw operationError('SCHEMA_MISMATCH', 'restored schema fingerprint differs from the backup manifest');
    let rows = 0;
    for (const table of schema.tables) {
      const expected = manifest.tables[table.tableName];
      if (!expected) throw operationError('TABLE_MISMATCH', `restored table ${table.tableName} is absent from the manifest`);
      const actual = await dumpTable({ connection, table, writer: async () => {}, insertTargetBytes });
      if (actual.rows !== expected.rows) throw operationError('ROW_COUNT_MISMATCH', `${table.tableName}: expected ${expected.rows} rows, restored ${actual.rows}`);
      if (actual.contentSha256 !== expected.contentSha256) throw operationError('CONTENT_MISMATCH', `${table.tableName}: restored content digest differs`);
      rows += actual.rows;
    }
    if (schema.tables.length !== Object.keys(manifest.tables).length) throw operationError('TABLE_MISMATCH', 'restored table count differs from the manifest');
    return { tables: schema.tables.length, rows, schemaFingerprint: schema.fingerprint };
  } catch (error) {
    if (!error.code) error.code = 'RESTORE_FAILED';
    throw error;
  } finally {
    if (locked) await promiseConnection.query('SELECT RELEASE_LOCK(?)', [lockName]).catch(() => {});
    connection.destroy();
  }
}

function assertFormat(text) {
  let format;
  try { format = JSON.parse(text); } catch { throw operationError('FORMAT_INVALID', 'portable format record is invalid'); }
  if (format.kind !== 'format' || format.version !== 1) throw operationError('FORMAT_UNSUPPORTED', 'portable backup format is unsupported');
}

function assertManifest(text) {
  let manifest;
  try { manifest = JSON.parse(text); } catch { throw operationError('MANIFEST_INVALID', 'final record is not a manifest'); }
  if (manifest.kind !== 'manifest') throw operationError('MANIFEST_INVALID', 'final record is not a manifest');
}

function operationError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

module.exports = { inspectArtifact, decryptArtifact, restoreArtifact };
