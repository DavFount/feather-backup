/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { parseConnectionString } = require('../server/connection-string');
const { BackupManager } = require('../server/job');

async function main() {
  const raw = process.env.FEATHER_BACKUP_TEST_SOURCE;
  if (!raw) throw new Error('FEATHER_BACKUP_TEST_SOURCE is required');
  const connection = parseConnectionString(raw);
  if (!/^feather_backup_matrix_[a-z0-9_]+$/i.test(connection.config.database)) throw new Error('test database must start with feather_backup_matrix_');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-r2-queue-'));
  const results = [];
  try {
    await requiredQueueCase(connection, path.join(root, 'required'), results);
    await optionalFailureCase(connection, path.join(root, 'optional'), results);
    console.log(JSON.stringify({ ok: true, cases: results }, null, 2));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

async function requiredQueueCase(connection, stagingDirectory, results) {
  const failingTarget = fakeTarget(true);
  const first = new BackupManager({ config: createConfig(connection, true), stagingDirectory, r2Target: failingTarget, logger: quietLogger() });
  await first.initialize();
  const failed = await first.run('required R2 failure');
  if (failed.status !== 'FAILED' || failed.ok !== false) throw new Error('required R2 failure was not reported as FAILED');
  if (first.state.pendingUploads.length !== 1) throw new Error('failed required upload was not queued');
  const queued = { ...first.state.pendingUploads[0] };
  await fs.stat(queued.filePath);
  first.shutdown();
  results.push({ case: 'required R2 failure blocks success and queues artifact', ok: true });

  const successfulTarget = fakeTarget(false);
  const restarted = new BackupManager({ config: createConfig(connection, true), stagingDirectory, r2Target: successfulTarget, logger: quietLogger() });
  await restarted.initialize();
  if (restarted.state.pendingUploads.length !== 1) throw new Error('pending upload did not survive manager restart');
  await restarted.retryPendingUploads();
  if (restarted.state.pendingUploads.length !== 0) throw new Error('successful retry did not clear pending upload');
  if (!restarted.state.lastRemoteSuccessfulAt || restarted.state.lastArtifact.remoteObjectKey !== queued.objectKey) throw new Error('successful retry state was not recorded');
  restarted.shutdown();
  results.push({ case: 'pending queue survives restart and clears after upload', ok: true });
}

async function optionalFailureCase(connection, stagingDirectory, results) {
  const manager = new BackupManager({ config: createConfig(connection, false), stagingDirectory, r2Target: fakeTarget(true), logger: quietLogger() });
  await manager.initialize();
  const result = await manager.run('optional R2 failure');
  if (result.status !== 'DEGRADED' || result.ok !== true) throw new Error('optional R2 failure was not reported as DEGRADED');
  if (manager.state.pendingUploads.length !== 1) throw new Error(`optional failed upload was not queued: ${JSON.stringify(manager.state.pendingUploads)}`);
  manager.shutdown();
  results.push({ case: 'optional R2 failure is degraded and remains queued', ok: true });
}

function createConfig(connection, required) {
  return {
    serverId: 'r2-queue-matrix', connection, verifyConnection: null,
    encryptionKey: Buffer.alloc(32, 7), requireTransactional: true,
    stagingMaxFiles: 7, stagingMaxBytes: 64 * 1024 * 1024,
    timeoutMinutes: 1, insertTargetBytes: 64 * 1024,
    restoreVerifyEvery: 0, remoteFullVerifyEvery: 0,
    r2: { enabled: true, required },
    discord: { webhook: null, failureMention: '' }, healthcheckUrl: null,
  };
}

function fakeTarget(failing) {
  return {
    objectKey(serverId, createdAt, jobId) { return `${serverId}/${new Date(createdAt).toISOString()}-${jobId}.fthrbackup`; },
    async put() {
      if (failing) throw Object.assign(new Error('simulated R2 access denied'), { $metadata: { httpStatusCode: 403 } });
      return { ok: true };
    },
    destroy() {},
  };
}

function quietLogger() {
  return { log() {}, warn() {}, error() {} };
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
