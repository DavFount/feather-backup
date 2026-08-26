/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const EMPTY_STATE = Object.freeze({
  version: 1,
  lastAttemptAt: null,
  lastLocalSuccessfulAt: null,
  lastSuccessfulAt: null,
  lastRemoteSuccessfulAt: null,
  lastRemoteVerifiedAt: null,
  lastRemoteVerification: null,
  lastRestoreVerifiedAt: null,
  lastRestoreVerification: null,
  lastAbandonedJob: null,
  successfulLocalBackups: 0,
  successfulRemoteBackups: 0,
  lastArtifact: null,
  currentJob: null,
  pendingUploads: [],
});

async function loadState(directory) {
  const file = path.join(directory, 'backup-state.json');
  try {
    const parsed = JSON.parse(await fs.readFile(file, 'utf8'));
    if (parsed.version !== 1) throw new Error('unsupported state version');
    return { ...EMPTY_STATE, ...parsed, pendingUploads: [...(parsed.pendingUploads || [])] };
  } catch (error) {
    if (error.code === 'ENOENT') return { ...EMPTY_STATE, pendingUploads: [] };
    throw new Error(`backup state is invalid: ${error.message}`);
  }
}

async function saveState(directory, state) {
  const file = path.join(directory, 'backup-state.json');
  const temporary = `${file}.${process.pid}.partial`;
  await fs.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { flag: 'w', mode: 0o600 });
  await fs.rename(temporary, file);
}

function sanitizedState(state) {
  return JSON.parse(JSON.stringify(state));
}

module.exports = { EMPTY_STATE, loadState, saveState, sanitizedState };
