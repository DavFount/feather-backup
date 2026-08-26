/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { assertFreeSpace } = require('../server/targets/staging');
const { BackupManager } = require('../server/job');

test('staging preflight reports a stable capacity error', async () => {
  await assert.rejects(() => assertFreeSpace('unused', 1024, async () => ({ bavail: 1, bsize: 512 })), {
    code: 'STAGING_SPACE',
    message: 'staging has 512 bytes free; 1024 bytes are required',
  });
  assert.equal(await assertFreeSpace('unused', 512, async () => ({ bavail: 1, bsize: 512 })), 512);
});

test('preflight capacity failure happens before opening the database', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-capacity-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  let databaseOpened = false;
  const manager = new BackupManager({
    config: config(), stagingDirectory: directory,
    mysqlFactory() { databaseOpened = true; throw new Error('database should not open'); },
    freeSpaceCheck: async () => { throw Object.assign(new Error('reserve unavailable'), { code: 'STAGING_SPACE' }); },
    logger: quietLogger(),
  });
  await manager.initialize();
  const result = await manager.run('capacity preflight');
  assert.equal(result.status, 'FAILED');
  assert.equal(result.error.code, 'STAGING_SPACE');
  assert.equal(databaseOpened, false);
  assert.equal(manager.state.currentJob, null);
  assert.equal(manager.state.lastSuccessfulAt, null);
  assert.deepEqual((await fs.readdir(directory)).filter((name) => name.endsWith('.fthrbackup')), []);
});

test('ENOSPC during artifact creation removes the incomplete file and fails the job', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-enospc-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const connection = new EventEmitter();
  connection.promise = () => ({ query: async () => [[{ version: 'test-database' }]] });
  connection.destroy = () => {};
  const manager = new BackupManager({
    config: config(), stagingDirectory: directory,
    mysqlFactory: () => connection,
    freeSpaceCheck: async () => Number.MAX_SAFE_INTEGER,
    artifactCreator: async (partialPath) => {
      await fs.writeFile(partialPath, 'incomplete');
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    },
    logger: quietLogger(),
  });
  await manager.initialize();
  const result = await manager.run('simulated disk full');
  assert.equal(result.status, 'FAILED');
  assert.equal(result.error.code, 'ENOSPC');
  assert.equal(manager.state.currentJob, null);
  assert.equal(manager.state.lastLocalSuccessfulAt, null);
  const files = await fs.readdir(directory);
  assert.equal(files.some((name) => name.endsWith('.fthrbackup') || name.endsWith('.fthrbackup.partial')), false);
});

function config() {
  return {
    serverId: 'capacity-test', connection: { config: { host: 'unused', user: 'test', database: 'test' } },
    verifyConnection: null, encryptionKey: Buffer.alloc(32, 1), requireTransactional: true,
    stagingMaxFiles: 7, stagingMaxBytes: 64 * 1024 * 1024, stagingMinFreeBytes: 1024,
    timeoutMinutes: 60, insertTargetBytes: 64 * 1024,
    restoreVerifyEvery: 0, remoteFullVerifyEvery: 0,
    r2: { enabled: false, required: false },
    discord: { webhook: null, failureMention: '' }, healthcheckUrl: null,
  };
}

function quietLogger() {
  return { log() {}, warn() {}, error() {} };
}
