/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { loadState } = require('../server/state');

test('new staging directories receive independent pending-upload queues', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-state-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const firstDirectory = path.join(root, 'first');
  const secondDirectory = path.join(root, 'second');
  await fs.mkdir(firstDirectory);
  await fs.mkdir(secondDirectory);
  const first = await loadState(firstDirectory);
  const second = await loadState(secondDirectory);
  first.pendingUploads.push({ jobId: 'first' });
  assert.deepEqual(second.pendingUploads, []);
});
