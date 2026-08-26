'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const mysql = require('mysql2');
const { parseConnectionString } = require('../server/connection-string');
const { mysqlOptions } = require('../server/doctor');
const { createPortableDump } = require('../server/dump/portable');
const { captureSchema } = require('../server/dump/schema');
const { createEncryptedArtifact } = require('../server/artifact/create');
const { verifyArtifact } = require('../server/artifact/verify');
const { readArtifactRecords } = require('../server/artifact/read');

async function main() {
  const sourceRaw = process.env.FEATHER_BACKUP_TEST_SOURCE;
  const targetRaw = process.env.FEATHER_BACKUP_TEST_TARGET;
  if (!sourceRaw || !targetRaw) throw new Error('FEATHER_BACKUP_TEST_SOURCE and FEATHER_BACKUP_TEST_TARGET are required');

  const sourceConfig = parseConnectionString(sourceRaw).config;
  const targetConfig = parseConnectionString(targetRaw).config;
  if (sameDatabase(sourceConfig, targetConfig)) throw new Error('source and target databases must differ');

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-backup-live-'));
  const artifact = path.join(directory, 'live.fthrbackup.partial');
  const key = crypto.randomBytes(32);
  const source = mysql.createConnection(mysqlOptions(sourceConfig));
  const target = mysql.createConnection(mysqlOptions(targetConfig));

  try {
    const [[server]] = await source.promise().query('SELECT VERSION() AS version');
    await createEncryptedArtifact(artifact, key, (writer) => createPortableDump({
      connection: source,
      database: sourceConfig.database,
      writer,
      metadata: {
        serverId: 'integration-test',
        requireTransactional: true,
        databaseServer: { family: /mariadb/i.test(server.version) ? 'mariadb' : 'mysql', version: server.version },
      },
    }));

    const { manifest, recordCount } = await verifyArtifact(artifact, key);
    await restoreArtifact(artifact, key, target.promise());
    const restoredSchema = await captureSchema(target.promise(), targetConfig.database);
    if (restoredSchema.fingerprint !== manifest.consistency.schemaFingerprint) throw new Error('restored schema fingerprint differs');

    for (const [tableName, expected] of Object.entries(manifest.tables)) {
      const [[actual]] = await target.promise().query(`SELECT COUNT(*) AS count FROM \`${tableName.replaceAll('`', '``')}\``);
      if (Number(actual.count) !== expected.rows) throw new Error(`${tableName}: expected ${expected.rows} rows, restored ${actual.count}`);
    }

    const stat = await fs.stat(artifact);
    console.log(JSON.stringify({
      ok: true,
      serverVersion: server.version,
      tables: Object.keys(manifest.tables).length,
      rows: Object.values(manifest.tables).reduce((sum, table) => sum + table.rows, 0),
      itemsRows: manifest.tables.items?.rows,
      artifactBytes: stat.size,
      recordCount,
      schemaFingerprint: manifest.consistency.schemaFingerprint,
    }));
  } finally {
    source.destroy();
    target.destroy();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function restoreArtifact(filePath, key, target) {
  let index = 0;
  let pending = null;
  for await (const record of readArtifactRecords(filePath, key)) {
    const text = record.toString('utf8');
    if (index === 0) {
      const format = JSON.parse(text);
      if (format.kind !== 'format' || format.version !== 1) throw new Error('unsupported portable format');
      index += 1;
      continue;
    } else if (pending !== null) {
      await target.query(pending);
    }
    pending = text;
    index += 1;
  }
  const manifest = JSON.parse(pending);
  if (manifest.kind !== 'manifest') throw new Error('final record is not a manifest');
}

function sameDatabase(left, right) {
  return (left.host || left.socketPath) === (right.host || right.socketPath)
    && left.port === right.port
    && left.database.toLowerCase() === right.database.toLowerCase();
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
