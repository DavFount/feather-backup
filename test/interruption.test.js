/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHeader } = require('../server/artifact/format');
const { BackupManager } = require('../server/job');
const { saveState } = require('../server/state');

test('restart abandons interrupted jobs, prunes stale partials, and resumes pending uploads', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-interruption-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const completed = path.join(directory, 'server-01-completed.fthrbackup');
  const stalePartial = path.join(directory, 'server-01-stale.fthrbackup.partial');
  const freshPartial = path.join(directory, 'server-01-fresh.fthrbackup.partial');
  const unrelatedPartial = path.join(directory, 'operator-notes.partial');
  const header = createHeader(crypto.randomBytes(12));
  await fs.writeFile(completed, header);
  await fs.writeFile(stalePartial, header);
  await fs.writeFile(freshPartial, header);
  await fs.writeFile(unrelatedPartial, 'do not delete');
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  await fs.utimes(stalePartial, old, old);
  await saveState(directory, {
    version: 1,
    currentJob: { id: 'interrupted-job', reason: 'scheduled', status: 'RUNNING', startedAt: old.toISOString() },
    pendingUploads: [{
      jobId: 'pending-job', filePath: completed, objectKey: 'server-01/pending.fthrbackup',
      bytes: header.length, artifactSha256: 'a'.repeat(64), attempts: 1,
    }],
    lastArtifact: { jobId: 'pending-job', path: completed, bytes: header.length, artifactSha256: 'a'.repeat(64) },
  });
  const uploads = [];
  const r2Target = { async put(upload) { uploads.push(upload); }, destroy() {} };
  const manager = new BackupManager({
    config: {
      stagingMaxFiles: 7, stagingMaxBytes: 64 * 1024 * 1024, timeoutMinutes: 60,
      r2: { enabled: true, required: true },
    },
    stagingDirectory: directory,
    r2Target,
    logger: { log() {}, warn() {}, error() {} },
  });

  await manager.initialize();
  assert.equal(manager.state.currentJob, null);
  assert.equal(manager.state.lastAbandonedJob.id, 'interrupted-job');
  assert.equal(manager.state.lastAbandonedJob.status, 'ABANDONED');
  await assert.rejects(() => fs.stat(stalePartial), { code: 'ENOENT' });
  await fs.stat(freshPartial);
  assert.equal(await fs.readFile(unrelatedPartial, 'utf8'), 'do not delete');
  await fs.stat(completed);
  assert.equal(manager.state.pendingUploads.length, 1);

  await manager.retryPendingUploads();
  assert.equal(uploads.length, 1);
  assert.equal(manager.state.pendingUploads.length, 0);
  assert.equal(manager.state.lastArtifact.remoteObjectKey, 'server-01/pending.fthrbackup');
  await fs.stat(completed);
});
