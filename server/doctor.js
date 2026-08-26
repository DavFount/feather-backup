/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const { safeConnectionSummary } = require('./connection-string');
const { prepareStaging, freeBytes } = require('./targets/staging');
const { assertDifferentDatabases, assertScratchEmpty } = require('./verify/restore');
const { mysqlOptions, observeConnectionErrors } = require('./connection-options');

async function runDoctor({ config, stagingDirectory, mysql, r2Target }) {
  const checks = [];
  checks.push(check(Number(process.versions.node.split('.')[0]) >= 22, 'Node runtime', process.version, 'Node 22 is required'));
  checks.push({ status: 'OK', name: 'Database configuration', detail: JSON.stringify(safeConnectionSummary(config.connection)) });
  checks.push(check(config.encryptionKey?.length === 32, 'Encryption key', 'configured', 'missing or invalid'));

  try {
    await prepareStaging(stagingDirectory);
    const available = await freeBytes(stagingDirectory);
    checks.push({
      status: available >= config.stagingMinFreeBytes ? 'OK' : 'FAIL',
      name: 'Staging',
      detail: `${stagingDirectory} (${available} bytes free; reserve ${config.stagingMinFreeBytes}; limits ${config.stagingMaxFiles} files / ${config.stagingMaxBytes} bytes)`,
    });
  } catch (error) {
    checks.push({ status: 'FAIL', name: 'Staging', detail: sanitizeError(error) });
  }

  let connection;
  try {
    connection = observeConnectionErrors(mysql.createConnection(mysqlOptions(config.connection.config)));
    const promiseConnection = connection.promise();
    const [[version]] = await promiseConnection.query('SELECT VERSION() AS version');
    const [[counts]] = await promiseConnection.query(
      `SELECT COUNT(*) AS tableCount,
              SUM(CASE WHEN ENGINE NOT IN ('InnoDB', 'NDBCLUSTER') THEN 1 ELSE 0 END) AS nontransactionalCount
         FROM information_schema.TABLES
        WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'`,
      [config.connection.config.database],
    );
    const nontransactional = Number(counts.nontransactionalCount || 0);
    checks.push({ status: 'OK', name: 'Database', detail: `${version.version}; ${counts.tableCount} base tables` });
    checks.push({
      status: nontransactional ? (config.requireTransactional ? 'FAIL' : 'WARN') : 'OK',
      name: 'Storage engines',
      detail: nontransactional ? `${nontransactional} nontransactional table(s)` : 'all base tables transactional',
    });
  } catch (error) {
    checks.push({ status: 'FAIL', name: 'Database', detail: sanitizeError(error) });
  } finally {
    connection?.destroy();
  }

  if (config.verifyConnection) {
    let scratch;
    try {
      assertDifferentDatabases(config.connection.config, config.verifyConnection.config);
      scratch = observeConnectionErrors(mysql.createConnection(mysqlOptions(config.verifyConnection.config)));
      await assertScratchEmpty(scratch.promise(), config.verifyConnection.config.database);
      checks.push({ status: 'OK', name: 'Restore scratch database', detail: 'reachable, distinct from live, and empty' });
    } catch (error) {
      checks.push({ status: 'FAIL', name: 'Restore scratch database', detail: sanitizeError(error) });
    } finally {
      scratch?.destroy();
    }
  } else {
    checks.push({ status: 'WARN', name: 'Restore scratch database', detail: 'not configured' });
  }

  if (r2Target) {
    try {
      await r2Target.healthcheck();
      checks.push({ status: 'OK', name: 'Cloudflare R2', detail: 'test object round trip succeeded' });
    } catch (error) {
      checks.push({ status: 'FAIL', name: 'Cloudflare R2', detail: sanitizeError(error) });
    }
  } else {
    checks.push({ status: 'WARN', name: 'Cloudflare R2', detail: 'disabled; staged artifacts are not durable off-box backups' });
  }
  checks.push({ status: config.discord.webhook ? 'OK' : 'WARN', name: 'Discord', detail: config.discord.webhook ? 'configured' : 'disabled' });
  checks.push({ status: config.healthcheckUrl ? 'OK' : 'WARN', name: 'Dead-man monitor', detail: config.healthcheckUrl ? 'configured' : 'disabled' });
  return checks;
}

function check(condition, name, success, failure) {
  return { status: condition ? 'OK' : 'FAIL', name, detail: condition ? success : failure };
}

function sanitizeError(error) {
  const code = error?.code ? `${error.code}: ` : '';
  return `${code}${String(error?.message || error).replace(/mysql:\/\/[^\s]+/gi, 'mysql://***')}`;
}

module.exports = { runDoctor, sanitizeError };
