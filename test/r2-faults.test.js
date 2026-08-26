/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { PutObjectCommand, HeadObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { R2Target } = require('../server/targets/r2');

const config = {
  accountId: 'a'.repeat(32), bucket: 'backup-test', accessKeyId: 'key', secretAccessKey: 'secret',
  concurrency: 2, partSizeBytes: 5 * 1024 * 1024, multipartThresholdBytes: 64 * 1024 * 1024,
};
const retryOptions = { attempts: 3, delays: [0], sleep: async () => {} };

test('R2 authentication failure is not retried', async (t) => {
  const fixture = await createFixture(t);
  let calls = 0;
  const client = fakeClient(async () => {
    calls += 1;
    throw Object.assign(new Error('denied'), { $metadata: { httpStatusCode: 403 } });
  });
  const target = new R2Target(config, { client, retryOptions });
  await assert.rejects(() => target.put(fixture), /denied/);
  assert.equal(calls, 1);
});

test('R2 retries throttling and timeout failures before confirming metadata', async (t) => {
  const fixture = await createFixture(t);
  let putCalls = 0;
  const client = fakeClient(async (command) => {
    if (command instanceof PutObjectCommand) {
      putCalls += 1;
      if (putCalls === 1) throw Object.assign(new Error('throttled'), { $metadata: { httpStatusCode: 429 } });
      if (putCalls === 2) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
      return {};
    }
    if (command instanceof HeadObjectCommand) return { ContentLength: fixture.bytes, Metadata: { 'artifact-sha256': fixture.artifactSha256 }, ETag: 'etag' };
    throw new Error('unexpected command');
  });
  const target = new R2Target(config, { client, retryOptions });
  const result = await target.put(fixture);
  assert.equal(putCalls, 3);
  assert.equal(result.artifactSha256, fixture.artifactSha256);
});

test('R2 rejects mismatched metadata without retrying', async () => {
  let calls = 0;
  const client = fakeClient(async () => {
    calls += 1;
    return { ContentLength: 9, Metadata: { 'artifact-sha256': 'wrong' } };
  });
  const target = new R2Target(config, { client, retryOptions });
  await assert.rejects(() => target.head('object', { expectedBytes: 10, expectedSha256: 'expected' }), { code: 'REMOTE_MISMATCH' });
  assert.equal(calls, 1);
});

test('R2 download validates bytes and removes a failed temporary file', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-r2-download-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const destination = path.join(directory, 'download.partial');
  const body = Buffer.from('short');
  const client = fakeClient(async (command) => {
    assert.ok(command instanceof GetObjectCommand);
    return { ContentLength: body.length + 1, Metadata: { 'artifact-sha256': 'hash' }, Body: Readable.from(body) };
  });
  const target = new R2Target(config, { client, retryOptions });
  await assert.rejects(() => target.downloadToFile({ objectKey: 'object', destination, expectedBytes: body.length + 1, expectedSha256: 'hash' }), { code: 'REMOTE_MISMATCH' });
  await assert.rejects(() => fs.stat(destination), { code: 'ENOENT' });
});

test('multipart retries always request failed-upload cleanup', async (t) => {
  const fixture = await createFixture(t);
  const multipartConfig = { ...config, multipartThresholdBytes: 1 };
  const optionsSeen = [];
  let attempts = 0;
  const uploadFactory = (options) => ({
    async done() {
      optionsSeen.push(options);
      attempts += 1;
      if (attempts < 3) throw Object.assign(new Error('server error'), { $metadata: { httpStatusCode: 503 } });
    },
  });
  const client = fakeClient(async (command) => {
    if (command instanceof HeadObjectCommand) return { ContentLength: fixture.bytes, Metadata: { 'artifact-sha256': fixture.artifactSha256 } };
    throw new Error('unexpected command');
  });
  const target = new R2Target(multipartConfig, { client, retryOptions, uploadFactory });
  await target.put(fixture);
  assert.equal(attempts, 3);
  assert.ok(optionsSeen.every((options) => options.leavePartsOnError === false));
});

test('R2 healthcheck attempts cleanup after a failed probe', async () => {
  const commands = [];
  const client = fakeClient(async (command) => {
    commands.push(command);
    if (command instanceof PutObjectCommand) return {};
    if (command instanceof HeadObjectCommand) throw Object.assign(new Error('denied'), { $metadata: { httpStatusCode: 403 } });
    if (command instanceof DeleteObjectCommand) return {};
    throw new Error('unexpected command');
  });
  const target = new R2Target(config, { client, retryOptions });
  await assert.rejects(() => target.healthcheck(), /denied/);
  assert.ok(commands.some((command) => command instanceof DeleteObjectCommand));
});

test('R2 object deletion retries transient failures', async () => {
  let calls = 0;
  const client = fakeClient(async (command) => {
    assert.ok(command instanceof DeleteObjectCommand);
    calls += 1;
    if (calls < 3) throw Object.assign(new Error('temporary'), { $metadata: { httpStatusCode: 503 } });
    return {};
  });
  const target = new R2Target(config, { client, retryOptions });
  await target.delete('_integration/object');
  assert.equal(calls, 3);
});

async function createFixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-r2-fault-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, 'artifact.fthrbackup');
  const bytes = Buffer.from('encrypted artifact');
  await fs.writeFile(filePath, bytes);
  return {
    filePath, objectKey: 'server-01/test.fthrbackup', bytes: bytes.length,
    artifactSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    serverId: 'server-01', jobId: 'job-id',
  };
}

function fakeClient(send) {
  return { send, destroy() {} };
}
