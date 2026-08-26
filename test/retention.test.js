/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHeader } = require('../server/artifact/format');
const { applyRetention, listArtifacts, isManagedPartial } = require('../server/retention');

test('retention deletes oldest eligible artifacts and protects newest and pending uploads', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-retention-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const oldest = await writeArtifact(directory, 'oldest.fthrbackup', 100, 1);
  const middle = await writeArtifact(directory, 'middle.fthrbackup', 100, 2);
  const newest = await writeArtifact(directory, 'newest.fthrbackup', 100, 3);

  const result = await applyRetention({
    directory,
    state: { lastArtifact: { path: newest }, pendingUploads: [{ filePath: oldest }] },
    maxFiles: 2,
    maxBytes: 1000,
    partialMaxAgeMinutes: 60,
    now: 10_000,
  });

  assert.deepEqual(result.deleted.map((item) => item.name), ['middle.fthrbackup']);
  assert.equal(await exists(oldest), true);
  assert.equal(await exists(middle), false);
  assert.equal(await exists(newest), true);
  assert.equal(result.limitsSatisfied, true);
});

test('retention leaves unknown artifacts untouched and reports unsatisfied protected limits', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-retention-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const pending = await writeArtifact(directory, 'pending.fthrbackup', 100, 1);
  const newest = await writeArtifact(directory, 'newest.fthrbackup', 100, 2);
  await fs.writeFile(path.join(directory, 'unknown.fthrbackup'), 'not an artifact');

  const result = await applyRetention({
    directory,
    state: { lastArtifact: { path: newest }, pendingUploads: [{ filePath: pending }] },
    maxFiles: 1,
    maxBytes: 1000,
    partialMaxAgeMinutes: 60,
    now: 10_000,
  });

  assert.equal(result.deleted.length, 0);
  assert.equal(result.limitsSatisfied, false);
  assert.equal(result.unknown[0].name, 'unknown.fthrbackup');
  assert.equal(await exists(path.join(directory, 'unknown.fthrbackup')), true);
});

test('stale managed partials are removed without touching unrelated partial files', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-retention-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const managed = path.join(directory, 'backup.fthrbackup.partial');
  const unrelated = path.join(directory, 'notes.partial');
  await fs.writeFile(managed, 'partial');
  await fs.writeFile(unrelated, 'keep');
  await fs.utimes(managed, new Date(0), new Date(0));

  const result = await applyRetention({
    directory,
    state: {},
    maxFiles: 7,
    maxBytes: 1000,
    partialMaxAgeMinutes: 1,
    now: 120_000,
  });
  assert.deepEqual(result.partialsDeleted, ['backup.fthrbackup.partial']);
  assert.equal(await exists(unrelated), true);
  assert.equal(isManagedPartial('notes.partial'), false);
});

test('artifact listing exposes protection without filesystem paths', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-retention-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const artifact = await writeArtifact(directory, 'only.fthrbackup', 10, 1);
  const result = await listArtifacts(directory, { lastArtifact: { path: artifact }, pendingUploads: [] });
  assert.equal(result.artifacts[0].protected, true);
  assert.equal(result.artifacts[0].protection, 'latest recorded artifact');
});

async function writeArtifact(directory, name, padding, modifiedSeconds) {
  const filePath = path.join(directory, name);
  await fs.writeFile(filePath, Buffer.concat([createHeader(crypto.randomBytes(12)), Buffer.alloc(padding)]));
  const modified = new Date(modifiedSeconds * 1000);
  await fs.utimes(filePath, modified, modified);
  return filePath;
}

async function exists(filePath) {
  try { await fs.stat(filePath); return true; } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}
