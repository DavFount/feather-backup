/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { HEADER_LENGTH, parseHeader } = require('./artifact/format');
const { assertContained } = require('./targets/staging');

async function listArtifacts(directory, state = {}) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const protectedPaths = protectedArtifactPaths(state);
  const artifacts = [];
  const unknown = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.fthrbackup')) continue;
    const filePath = path.resolve(directory, entry.name);
    assertContained(directory, filePath);
    const stat = await fs.stat(filePath);
    if (!await hasValidArtifactHeader(filePath)) {
      unknown.push({ name: entry.name, path: filePath, bytes: stat.size, modifiedAt: stat.mtime.toISOString(), reason: 'invalid artifact header' });
      continue;
    }
    artifacts.push({
      name: entry.name,
      path: filePath,
      bytes: stat.size,
      modifiedAt: stat.mtime.toISOString(),
      modifiedMs: stat.mtimeMs,
      protected: protectedPaths.has(normalizePath(filePath)),
      protection: protectionReason(filePath, state),
    });
  }
  artifacts.sort((left, right) => right.modifiedMs - left.modifiedMs || right.name.localeCompare(left.name));
  if (artifacts[0]) {
    artifacts[0].protected = true;
    artifacts[0].protection ||= 'newest artifact';
  }
  return { artifacts, unknown };
}

async function applyRetention({ directory, state, maxFiles, maxBytes, partialMaxAgeMinutes, now = Date.now() }) {
  const listing = await listArtifacts(directory, state);
  let totalFiles = listing.artifacts.length;
  let totalBytes = listing.artifacts.reduce((sum, artifact) => sum + artifact.bytes, 0);
  const deleted = [];
  const errors = [];

  const candidates = [...listing.artifacts].reverse();
  for (const artifact of candidates) {
    if (totalFiles <= maxFiles && totalBytes <= maxBytes) break;
    if (artifact.protected) continue;
    try {
      assertContained(directory, artifact.path);
      await fs.unlink(artifact.path);
      totalFiles -= 1;
      totalBytes -= artifact.bytes;
      deleted.push({ name: artifact.name, bytes: artifact.bytes, reason: totalFiles >= maxFiles ? 'file cap' : 'byte cap' });
    } catch (error) {
      errors.push({ name: artifact.name, message: error.message });
    }
  }

  const partialsDeleted = await removeStalePartials(directory, partialMaxAgeMinutes, now, errors);
  return {
    ...listing,
    deleted,
    partialsDeleted,
    errors,
    remainingFiles: totalFiles,
    remainingBytes: totalBytes,
    limitsSatisfied: totalFiles <= maxFiles && totalBytes <= maxBytes,
  };
}

async function removeStalePartials(directory, maxAgeMinutes, now, errors = []) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const deleted = [];
  const cutoff = now - maxAgeMinutes * 60 * 1000;
  for (const entry of entries) {
    if (!entry.isFile() || !isManagedPartial(entry.name)) continue;
    const filePath = path.resolve(directory, entry.name);
    assertContained(directory, filePath);
    try {
      const stat = await fs.stat(filePath);
      if (stat.mtimeMs >= cutoff) continue;
      await fs.unlink(filePath);
      deleted.push(entry.name);
    } catch (error) {
      errors.push({ name: entry.name, message: error.message });
    }
  }
  return deleted;
}

function isManagedPartial(name) {
  return name.endsWith('.fthrbackup.partial') || /^backup-state\.json\.\d+\.partial$/.test(name);
}

async function hasValidArtifactHeader(filePath) {
  let handle;
  try {
    handle = await fs.open(filePath, 'r');
    const buffer = Buffer.alloc(HEADER_LENGTH);
    const { bytesRead } = await handle.read(buffer, 0, HEADER_LENGTH, 0);
    if (bytesRead !== HEADER_LENGTH) return false;
    parseHeader(buffer);
    return true;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function protectedArtifactPaths(state) {
  const paths = [];
  if (state.lastArtifact?.path) paths.push(state.lastArtifact.path);
  for (const upload of state.pendingUploads || []) if (upload.filePath) paths.push(upload.filePath);
  return new Set(paths.map(normalizePath));
}

function protectionReason(filePath, state) {
  const normalized = normalizePath(filePath);
  if (state.lastArtifact?.path && normalizePath(state.lastArtifact.path) === normalized) return 'latest recorded artifact';
  if ((state.pendingUploads || []).some((upload) => upload.filePath && normalizePath(upload.filePath) === normalized)) return 'remote upload pending';
  return null;
}

function normalizePath(filePath) {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

module.exports = { listArtifacts, applyRetention, removeStalePartials, isManagedPartial, hasValidArtifactHeader };
