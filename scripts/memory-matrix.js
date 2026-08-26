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
const { verifyRestore, cleanScratchDatabase, assertDifferentDatabases } = require('../server/verify/restore');

const ROWS = 50000;
const PAYLOAD_BYTES = 512;
const MAX_HEAP_GROWTH = 64 * 1024 * 1024;
const MAX_RSS_GROWTH = 160 * 1024 * 1024;

async function main() {
  const sourceConfig = requiredMatrixConnection('FEATHER_BACKUP_TEST_SOURCE');
  const targetConfig = requiredMatrixConnection('FEATHER_BACKUP_TEST_TARGET');
  assertDifferentDatabases(sourceConfig, targetConfig);
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-backup-memory-'));
  const artifact = path.join(directory, 'memory-matrix.fthrbackup');
  const key = crypto.randomBytes(32);
  const source = observeConnectionErrors(mysql.createConnection(mysqlOptions(sourceConfig)));
  const target = observeConnectionErrors(mysql.createConnection(mysqlOptions(targetConfig)));
  try {
    await cleanScratchDatabase(source.promise(), sourceConfig.database);
    await cleanScratchDatabase(target.promise(), targetConfig.database);
    await createFixture(source.promise());
    global.gc?.();
    const baseline = process.memoryUsage();
    const peak = { ...baseline };
    const sampler = setInterval(() => samplePeak(peak), 5);
    let manifest;
    try {
      manifest = await createEncryptedArtifact(artifact, key, (writer) => createPortableDump({
        connection: source,
        database: sourceConfig.database,
        writer,
        insertTargetBytes: 64 * 1024,
        metadata: { serverId: 'memory-matrix', requireTransactional: true },
      }));
    } finally {
      samplePeak(peak);
      clearInterval(sampler);
    }
    const heapGrowthBytes = Math.max(0, peak.heapUsed - baseline.heapUsed);
    const rssGrowthBytes = Math.max(0, peak.rss - baseline.rss);
    if (heapGrowthBytes > MAX_HEAP_GROWTH) throw new Error(`heap growth ${heapGrowthBytes} exceeds ${MAX_HEAP_GROWTH}`);
    if (rssGrowthBytes > MAX_RSS_GROWTH) throw new Error(`RSS growth ${rssGrowthBytes} exceeds ${MAX_RSS_GROWTH}`);
    const verified = await verifyArtifact(artifact, key);
    const restored = await verifyRestore({
      artifactPath: artifact, key, liveConfig: sourceConfig, scratchConfig: targetConfig,
      insertTargetBytes: 64 * 1024,
    });
    const stat = await fs.stat(artifact);
    console.log(JSON.stringify({
      ok: true, rows: manifest.tables.memory_rows.rows,
      sourcePayloadBytes: ROWS * PAYLOAD_BYTES,
      artifactBytes: stat.size, recordCount: verified.recordCount,
      heapGrowthBytes, maxHeapGrowthBytes: MAX_HEAP_GROWTH,
      rssGrowthBytes, maxRssGrowthBytes: MAX_RSS_GROWTH,
      restoreVerified: restored.ok,
    }, null, 2));
  } finally {
    await cleanScratchDatabase(source.promise(), sourceConfig.database).catch(() => {});
    await cleanScratchDatabase(target.promise(), targetConfig.database).catch(() => {});
    source.destroy();
    target.destroy();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function createFixture(connection) {
  await connection.query('CREATE TABLE `memory_rows` (`id` int NOT NULL, `payload` varbinary(512) NOT NULL, PRIMARY KEY (`id`)) ENGINE=InnoDB');
  for (let start = 1; start <= ROWS; start += 100) {
    const rows = [];
    const parameters = [];
    for (let id = start; id < start + 100; id += 1) {
      rows.push('(?, ?)');
      parameters.push(id, payloadFor(id));
    }
    await connection.query(`INSERT INTO \`memory_rows\` (\`id\`, \`payload\`) VALUES ${rows.join(',')}`, parameters);
  }
}

function payloadFor(id) {
  const blocks = [];
  for (let index = 0; index < PAYLOAD_BYTES / 64; index += 1) {
    blocks.push(crypto.createHash('sha512').update(`${id}:${index}`).digest());
  }
  return Buffer.concat(blocks);
}

function samplePeak(peak) {
  const current = process.memoryUsage();
  for (const name of ['rss', 'heapTotal', 'heapUsed', 'external', 'arrayBuffers']) peak[name] = Math.max(peak[name] || 0, current[name] || 0);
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
