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
const { verifyRestore } = require('../server/verify/restore');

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
    const restored = await verifyRestore({
      artifactPath: artifact,
      key,
      liveConfig: sourceConfig,
      scratchConfig: targetConfig,
    });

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
      restoreVerified: restored.ok,
    }));
  } finally {
    source.destroy();
    await fs.rm(directory, { recursive: true, force: true });
  }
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
