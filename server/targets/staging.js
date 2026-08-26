/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

function resolveStagingDirectory({ currentResource, stagingResource, getResourcePath = global.GetResourcePath }) {
  if (typeof getResourcePath !== 'function') throw new Error('GetResourcePath is unavailable');
  const resourcePath = getResourcePath(stagingResource);
  if (!resourcePath) throw new Error(`staging resource ${stagingResource} is not available`);
  const resolved = path.resolve(resourcePath, 'backups');
  const root = path.resolve(resourcePath);
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) throw new Error('staging path escapes its resource');
  return { directory: resolved, external: stagingResource !== currentResource };
}

async function prepareStaging(directory) {
  await fs.mkdir(directory, { recursive: true });
  const probe = path.join(directory, `.write-test-${process.pid}-${Date.now()}`);
  await fs.writeFile(probe, '', { flag: 'wx', mode: 0o600 });
  await fs.unlink(probe);
}

async function freeBytes(directory, statfs = fs.statfs) {
  const stats = await statfs(directory);
  return Number(stats.bavail) * Number(stats.bsize);
}

async function assertFreeSpace(directory, minimumFreeBytes, statfs = fs.statfs) {
  const available = await freeBytes(directory, statfs);
  if (available < Number(minimumFreeBytes || 0)) {
    const error = new Error(`staging has ${available} bytes free; ${minimumFreeBytes} bytes are required`);
    error.code = 'STAGING_SPACE';
    throw error;
  }
  return available;
}

function artifactPaths(directory, serverId, createdAt, jobId) {
  const timestamp = createdAt.toISOString().replaceAll(':', '-');
  const base = `${serverId}-${timestamp}-${jobId}.fthrbackup`;
  const completed = path.resolve(directory, base);
  const partial = `${completed}.partial`;
  assertContained(directory, completed);
  assertContained(directory, partial);
  return { completed, partial };
}

function assertContained(directory, target) {
  const root = path.resolve(directory);
  const resolved = path.resolve(target);
  if (!resolved.startsWith(`${root}${path.sep}`)) throw new Error('path escapes staging directory');
}

module.exports = { resolveStagingDirectory, prepareStaging, freeBytes, assertFreeSpace, artifactPaths, assertContained };

