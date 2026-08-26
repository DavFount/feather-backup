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
const { verifyRestore, cleanScratchDatabase, assertDifferentDatabases } = require('../server/verify/restore');
const { captureSchema } = require('../server/dump/schema');
const { restoreArtifact } = require('../cli/operations');

async function main() {
  const sourceConfig = requiredMatrixConnection('FEATHER_BACKUP_TEST_SOURCE');
  const targetConfig = requiredMatrixConnection('FEATHER_BACKUP_TEST_TARGET');
  assertDifferentDatabases(sourceConfig, targetConfig);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-backup-schema-'));
  const artifact = path.join(directory, 'schema-matrix.fthrbackup');
  const key = crypto.randomBytes(32);
  const source = mysql.createConnection(mysqlOptions(sourceConfig));
  const target = mysql.createConnection(mysqlOptions(targetConfig));

  try {
    await cleanScratchDatabase(source.promise(), sourceConfig.database);
    await cleanScratchDatabase(target.promise(), targetConfig.database);
    await createFixtures(source.promise());
    const [[server]] = await source.promise().query('SELECT VERSION() AS version');
    const beforeMemory = process.memoryUsage().heapUsed;
    const manifest = await createEncryptedArtifact(artifact, key, (writer) => createPortableDump({
      connection: source,
      database: sourceConfig.database,
      writer,
      insertTargetBytes: 64 * 1024,
      metadata: {
        serverId: 'schema-matrix',
        requireTransactional: true,
        databaseServer: { family: /mariadb/i.test(server.version) ? 'mariadb' : 'mysql', version: server.version },
      },
    }));
    const heapGrowthBytes = Math.max(0, process.memoryUsage().heapUsed - beforeMemory);
    const verified = await verifyArtifact(artifact, key);
    let companionRestored;
    try {
      companionRestored = await restoreArtifact(artifact, key, targetConfig, 64 * 1024);
    } catch (error) {
      if (error.code === 'SCHEMA_MISMATCH') {
        const sourceSchema = await captureSchema(source.promise(), sourceConfig.database);
        const targetSchema = await captureSchema(target.promise(), targetConfig.database);
        const differences = differingTables(sourceSchema.tables, targetSchema.tables);
        error.message += `; differing tables: ${differences.join(', ') || 'unknown'}`;
        console.error(JSON.stringify(schemaDiagnostics(sourceSchema.tables, targetSchema.tables, differences), null, 2));
      }
      throw error;
    } finally {
      await cleanScratchDatabase(target.promise(), targetConfig.database);
    }
    const restored = await verifyRestore({
      artifactPath: artifact,
      key,
      liveConfig: sourceConfig,
      scratchConfig: targetConfig,
      insertTargetBytes: 64 * 1024,
    });
    const stat = await fs.stat(artifact);
    console.log(JSON.stringify({
      ok: true,
      serverVersion: server.version,
      tables: Object.keys(manifest.tables).length,
      rows: Object.values(manifest.tables).reduce((sum, table) => sum + table.rows, 0),
      largeRows: manifest.tables.large_stream?.rows,
      artifactBytes: stat.size,
      recordCount: verified.recordCount,
      heapGrowthBytes,
      schemaFingerprint: manifest.consistency.schemaFingerprint,
      schemaFingerprintVersion: manifest.consistency.schemaFingerprintVersion,
      companionRestoreVerified: companionRestored.schemaFingerprint === manifest.consistency.schemaFingerprint,
      restoreVerified: restored.ok,
      cases: [
        'signed and unsigned 64-bit bounds', 'decimal precision', 'all binary byte values',
        'JSON and escaped utf8mb4 text', 'zero and fractional temporal values', 'BIT, ENUM, and SET',
        'geometry', 'virtual and stored generated columns', 'mixed collations',
        'reserved and escaped identifiers', 'foreign-key cycle', 'empty table', 'streamed large table',
      ],
    }, null, 2));
  } finally {
    source.destroy();
    target.destroy();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

function schemaDiagnostics(sourceTables, targetTables, names) {
  const source = new Map(sourceTables.map((table) => [table.tableName, table]));
  const target = new Map(targetTables.map((table) => [table.tableName, table]));
  return names.map((name) => ({ name, source: source.get(name), target: target.get(name) }));
}

function differingTables(sourceTables, targetTables) {
  const targets = new Map(targetTables.map((table) => [table.tableName, table]));
  return sourceTables.filter((table) => {
    const target = targets.get(table.tableName);
    return !target || table.engine !== target.engine || table.createSql !== target.createSql
      || JSON.stringify(table.columns) !== JSON.stringify(target.columns);
  }).map((table) => table.tableName);
}

function requiredMatrixConnection(name) {
  const raw = process.env[name];
  if (!raw) throw new Error(`${name} is required`);
  const config = parseConnectionString(raw).config;
  if (!/^feather_backup_matrix_[a-z0-9_]+$/i.test(config.database)) {
    throw new Error(`${name} database must start with feather_backup_matrix_`);
  }
  return config;
}

async function createFixtures(connection) {
  await connection.query("SET SESSION SQL_MODE = 'NO_AUTO_VALUE_ON_ZERO'");
  await connection.query(`CREATE TABLE \`edge_types\` (
    \`id\` int NOT NULL,
    \`signed_min\` bigint NOT NULL,
    \`unsigned_max\` bigint unsigned NOT NULL,
    \`precise\` decimal(65,30) NOT NULL,
    \`all_bytes\` blob NOT NULL,
    \`document\` json NOT NULL,
    \`zero_date\` date NOT NULL,
    \`fractional_datetime\` datetime(6) NOT NULL,
    \`fractional_time\` time(6) NOT NULL,
    \`flags\` bit(16) NOT NULL,
    \`choice\` enum('alpha','quote''value','') NOT NULL,
    \`options\` set('one','two','three') NOT NULL,
    \`location\` point NOT NULL,
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB`);
  const bytes = Buffer.from(Array.from({ length: 256 }, (_, index) => index));
  await connection.query(
    `INSERT INTO \`edge_types\`
      (\`id\`, \`signed_min\`, \`unsigned_max\`, \`precise\`, \`all_bytes\`, \`document\`, \`zero_date\`, \`fractional_datetime\`, \`fractional_time\`, \`flags\`, \`choice\`, \`options\`, \`location\`)
     VALUES (?, ?, ?, ?, ?, ?, '0000-00-00', '2038-01-19 03:14:07.123456', '-838:59:59.999999', b'1010101010101010', ?, ?, ST_GeomFromText('POINT(-122.4194 37.7749)'))`,
    [1, '-9223372036854775808', '18446744073709551615', '12345678901234567890123456789012345.123456789012345678901234567890', bytes, JSON.stringify({ emoji: '🪶', quote: "'", slash: '\\', line: 'a\nb' }), "quote'value", 'one,three'],
  );

  await connection.query(`CREATE TABLE \`generated_values\` (
    \`base\` int NOT NULL,
    \`virtual_double\` int AS (\`base\` * 2) VIRTUAL,
    \`stored_triple\` int AS (\`base\` * 3) STORED
  ) ENGINE=InnoDB`);
  await connection.query('INSERT INTO `generated_values` (`base`) VALUES (7), (11)');

  await connection.query(`CREATE TABLE \`mixed_collations\` (
    \`id\` int NOT NULL,
    \`case_insensitive\` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci NOT NULL,
    \`binary_compare\` varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    PRIMARY KEY (\`id\`)
  ) ENGINE=InnoDB`);
  await connection.query('INSERT INTO `mixed_collations` VALUES (1, ?, ?)', ['Ångström 🪶', 'CaseSensitive']);

  await connection.query('CREATE TABLE `select` (`from` int NOT NULL, `tick``column` varchar(32) NOT NULL, PRIMARY KEY (`from`)) ENGINE=InnoDB');
  await connection.query('INSERT INTO `select` (`from`, `tick``column`) VALUES (1, ?)', ['identifier test']);

  await connection.query('CREATE TABLE `cycle_a` (`id` int NOT NULL, `b_id` int NULL, PRIMARY KEY (`id`), KEY (`b_id`)) ENGINE=InnoDB');
  await connection.query('CREATE TABLE `cycle_b` (`id` int NOT NULL, `a_id` int NULL, PRIMARY KEY (`id`), KEY (`a_id`), CONSTRAINT `fk_b_a` FOREIGN KEY (`a_id`) REFERENCES `cycle_a` (`id`)) ENGINE=InnoDB');
  await connection.query('ALTER TABLE `cycle_a` ADD CONSTRAINT `fk_a_b` FOREIGN KEY (`b_id`) REFERENCES `cycle_b` (`id`)');
  await connection.query('INSERT INTO `cycle_a` (`id`, `b_id`) VALUES (1, NULL)');
  await connection.query('INSERT INTO `cycle_b` (`id`, `a_id`) VALUES (1, 1)');
  await connection.query('UPDATE `cycle_a` SET `b_id` = 1 WHERE `id` = 1');

  await connection.query('CREATE TABLE `empty_table` (`id` bigint NOT NULL, PRIMARY KEY (`id`)) ENGINE=InnoDB');
  await connection.query('CREATE TABLE `large_stream` (`id` int NOT NULL, `payload` varbinary(512) NOT NULL, PRIMARY KEY (`id`)) ENGINE=InnoDB');
  for (let start = 1; start <= 5000; start += 250) {
    const rows = [];
    const parameters = [];
    for (let id = start; id < start + 250; id += 1) {
      rows.push('(?, ?)');
      parameters.push(id, crypto.createHash('sha512').update(String(id)).digest());
    }
    await connection.query(`INSERT INTO \`large_stream\` (\`id\`, \`payload\`) VALUES ${rows.join(',')}`, parameters);
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
