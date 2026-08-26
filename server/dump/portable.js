/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const crypto = require('node:crypto');
const { once } = require('node:events');
const { captureSchema } = require('./schema');
const { encodeRecord } = require('./framing');
const { encodeValue, isGenerated, quoteIdentifier } = require('./encode-value');

async function createPortableDump({ connection, database, writer, insertTargetBytes = 512 * 1024, metadata = {} }) {
  const promiseConnection = connection.promise();
  const before = await captureSchema(promiseConnection, database);
  const nontransactionalTables = before.tables
    .filter((table) => !isTransactional(table.engine))
    .map((table) => table.tableName);

  if (metadata.requireTransactional && nontransactionalTables.length) {
    throw new Error(`nontransactional tables are not allowed: ${nontransactionalTables.join(', ')}`);
  }

  const sqlHash = crypto.createHash('sha256');
  let plaintextBytesBeforeManifest = 0;
  const writeSql = async (sql) => {
    const record = encodeRecord(sql);
    sqlHash.update(record);
    plaintextBytesBeforeManifest += record.length;
    await writeBuffer(writer, record);
  };

  await writeSql(JSON.stringify({ kind: 'format', name: 'feather-backup-portable', version: 1 }));
  await writeSql('SET NAMES utf8mb4;');
  await writeSql('SET @FTHR_OLD_FK = @@FOREIGN_KEY_CHECKS;');
  await writeSql('SET @FTHR_OLD_MODE = @@SQL_MODE;');
  await writeSql('SET FOREIGN_KEY_CHECKS = 0;');
  await writeSql("SET SQL_MODE = 'NO_AUTO_VALUE_ON_ZERO';");

  await promiseConnection.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  await promiseConnection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT');

  const tableManifest = {};
  try {
    for (const table of before.tables) {
      await writeSql(`${table.createSql};`);
      tableManifest[table.tableName] = await dumpTable({
        connection,
        table,
        writer: writeSql,
        insertTargetBytes,
      });
    }
    await promiseConnection.query('COMMIT');
  } catch (error) {
    await promiseConnection.query('ROLLBACK').catch(() => {});
    throw error;
  }

  await writeSql('SET FOREIGN_KEY_CHECKS = @FTHR_OLD_FK;');
  await writeSql('SET SQL_MODE = @FTHR_OLD_MODE;');

  const after = await captureSchema(promiseConnection, database);
  if (before.fingerprint !== after.fingerprint) throw new Error('database schema changed during backup');

  const manifest = {
    kind: 'manifest',
    formatVersion: 1,
    resourceVersion: metadata.resourceVersion || '0.1.0',
    createdAt: metadata.createdAt || new Date().toISOString(),
    serverId: metadata.serverId,
    databaseServer: metadata.databaseServer,
    consistency: {
      level: nontransactionalTables.length ? 'mixed-engine-best-effort' : 'transactional-snapshot',
      nontransactionalTables,
      schemaFingerprint: before.fingerprint,
      schemaFingerprintVersion: 2,
    },
    tables: tableManifest,
    sqlRecordsSha256: sqlHash.digest('hex'),
    plaintextBytesBeforeManifest,
    warnings: nontransactionalTables.length ? ['Nontransactional tables cannot be snapshot-consistent.'] : [],
  };
  await writeBuffer(writer, encodeRecord(JSON.stringify(manifest)));
  return manifest;
}

async function dumpTable({ connection, table, writer, insertTargetBytes }) {
  const columns = table.columns.filter((column) => !isGenerated(column));
  const names = columns.map((column) => quoteIdentifier(column.Field));
  const prefix = `INSERT INTO ${quoteIdentifier(table.tableName)} (${names.join(',')}) VALUES `;
  const contentHash = crypto.createHash('sha256');
  let batch = [];
  let batchBytes = Buffer.byteLength(prefix) + 1;
  let rows = 0;
  let encodedBytes = 0;

  const flush = async () => {
    if (!batch.length) return;
    const sql = `${prefix}${batch.join(',')};`;
    contentHash.update(sql);
    encodedBytes += Buffer.byteLength(sql);
    await writer(sql);
    batch = [];
    batchBytes = Buffer.byteLength(prefix) + 1;
  };

  const stream = connection.query(`SELECT ${names.join(',')} FROM ${quoteIdentifier(table.tableName)}`).stream({ highWaterMark: 64 });
  const onConnectionError = (error) => stream.destroy(error);
  connection.once?.('error', onConnectionError);
  try {
    for await (const row of stream) {
      const tuple = `(${columns.map((column) => encodeValue(row[column.Field], column)).join(',')})`;
      const tupleBytes = Buffer.byteLength(tuple) + (batch.length ? 1 : 0);
      if (batch.length && batchBytes + tupleBytes > insertTargetBytes) await flush();
      batch.push(tuple);
      batchBytes += tupleBytes;
      rows += 1;
    }
  } finally {
    connection.off?.('error', onConnectionError);
  }
  await flush();
  return { rows, encodedBytes, contentSha256: contentHash.digest('hex') };
}

function isTransactional(engine) {
  return /^(innodb|ndbcluster)$/i.test(engine || '');
}

async function writeBuffer(writer, buffer) {
  if (!writer.write(buffer)) await once(writer, 'drain');
}

module.exports = { createPortableDump, dumpTable, isTransactional };

