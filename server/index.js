/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const crypto = require('node:crypto');
const mysql = require('mysql2');
const { loadConfig } = require('./config');
const { runDoctor } = require('./doctor');
const { BackupManager } = require('./job');
const { resolveStagingDirectory } = require('./targets/staging');
const { sanitizedState } = require('./state');

const RESOURCE_VERSION = '0.1.0-rc.2';

async function start() {
  const resourceName = GetCurrentResourceName();
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    console.error(`[feather-backup] configuration error: ${error.message}`);
    return;
  }

  let staging;
  try {
    staging = resolveStagingDirectory({ currentResource: resourceName, stagingResource: config.stagingResource });
  } catch (error) {
    console.error(`[feather-backup] staging error: ${error.message}`);
    return;
  }

  const manager = new BackupManager({ config, stagingDirectory: staging.directory, resourceVersion: RESOURCE_VERSION });
  try { await manager.initialize(); } catch (error) {
    console.error(`[feather-backup] initialization failed: ${error.message}`);
    return;
  }
  manager.retryPendingUploads().catch((error) => console.warn(`[feather-backup] pending upload retry failed: ${error.message}`));

  RegisterCommand('backup', (source, args) => {
    const command = String(args[0] || 'status').toLowerCase();
    if (command === 'doctor') {
      if (source !== 0) return deny(source, 'doctor is console-only');
      runDoctor({ config, stagingDirectory: staging.directory, mysql, r2Target: manager.r2Target })
        .then((checks) => checks.forEach((item) => console.log(`[feather-backup] ${item.status.padEnd(4)} ${item.name}: ${item.detail}`)))
        .catch((error) => console.error(`[feather-backup] doctor failed: ${error.message}`));
      return;
    }
    if (command === 'now') {
      if (!allowed(source, 'feather-backup.run')) return deny(source);
      const reason = args.slice(1).join(' ').slice(0, 120) || 'manual';
      manager.run(reason).then((result) => console.log(`[feather-backup] ${JSON.stringify(publicResult(result))}`));
      return;
    }
    if (command === 'keygen') {
      if (source !== 0) return deny(source, 'keygen is console-only');
      console.log(`[feather-backup] encryption key: ${crypto.randomBytes(32).toString('hex')}`);
      return;
    }
    if (command === 'status') {
      if (!allowed(source, 'feather-backup.status')) return deny(source);
      console.log(`[feather-backup] ${JSON.stringify(sanitizedState(manager.state))}`);
      return;
    }
    if (command === 'verify') {
      if (source !== 0) return deny(source, 'verification is console-only');
      const remote = String(args[1] || '').toLowerCase() === 'remote';
      const operation = remote ? manager.verifyLatestRemote() : manager.verifyLatest();
      operation.then((result) => console.log(`[feather-backup] ${JSON.stringify(publicResult(result))}`));
      return;
    }
    if (command === 'list') {
      if (!allowed(source, 'feather-backup.list')) return deny(source);
      manager.list()
        .then((result) => console.log(`[feather-backup] ${JSON.stringify(result)}`))
        .catch((error) => console.error(`[feather-backup] list failed: ${error.message}`));
      return;
    }
    console.log('[feather-backup] commands: backup doctor | now [reason] | status | list | verify [remote] | keygen');
  }, false);

  global.exports('RunBackup', (reason, callback) => {
    if (typeof callback !== 'function') return;
    manager.run(String(reason || 'export').slice(0, 120)).then((result) => setImmediate(() => callback(publicResult(result))));
  });

  const interval = setInterval(() => manager.run('scheduled'), config.intervalMinutes * 60 * 1000);
  interval.unref?.();
  const retryInterval = setInterval(() => manager.retryPendingUploads(), 15 * 60 * 1000);
  retryInterval.unref?.();
  if (config.onStart) setTimeout(() => manager.run('resource-start'), 1000);
  on('onResourceStop', (stoppedResource) => {
    if (stoppedResource === resourceName) {
      clearInterval(interval);
      clearInterval(retryInterval);
      manager.shutdown();
    }
  });
  console.log(`[feather-backup] ready; staging=${staging.directory}; interval=${config.intervalMinutes}m`);
}

function allowed(source, permission) {
  return source === 0 || IsPlayerAceAllowed(String(source), permission);
}

function deny(source, message = 'permission denied') {
  console.warn(`[feather-backup] source ${source}: ${message}`);
}

function publicResult(result) {
  return {
    ok: result.ok,
    status: result.status,
    code: result.code,
    jobId: result.jobId,
    bytes: result.bytes,
    artifactSha256: result.artifactSha256,
    tables: result.tables,
    rows: result.rows,
    restoreStatus: result.restoreStatus,
    remoteVerificationStatus: result.remoteVerificationStatus,
    retentionDeleted: result.retentionDeleted,
    durationMs: result.durationMs,
    error: result.error,
  };
}

start().catch((error) => console.error(`[feather-backup] fatal startup error: ${error.message}`));
