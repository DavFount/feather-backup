/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Upload } = require('@aws-sdk/lib-storage');
const { ListMultipartUploadsCommand, AbortMultipartUploadCommand } = require('@aws-sdk/client-s3');
const { R2Target } = require('../server/targets/r2');

async function main() {
  const config = loadR2Config();
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'feather-r2-interrupt-'));
  const filePath = path.join(directory, 'multipart-interrupt.bin');
  const objectKey = `_integration/feather-backup-interrupt-${new Date().toISOString().replaceAll(':', '-')}-${crypto.randomUUID()}.bin`;
  const target = new R2Target(config);
  let upload;
  let completedParts = 0;
  let aborted = false;
  try {
    await createRandomFile(filePath, 20 * 1024 * 1024);
    target.client.middlewareStack.add((next, context) => async (args) => {
      const result = await next(args);
      if (context.commandName === 'UploadPartCommand') {
        completedParts += 1;
        if (completedParts === 1) setImmediate(() => { Promise.resolve(upload.abort()).catch(() => {}); });
      }
      return result;
    }, { step: 'initialize', name: 'featherBackupAbortAfterFirstPart' });
    upload = new Upload({
      client: target.client,
      params: {
        Bucket: config.bucket,
        Key: objectKey,
        Body: fs.createReadStream(filePath),
        ContentLength: 20 * 1024 * 1024,
        ContentType: 'application/octet-stream',
      },
      queueSize: 1,
      partSize: 5 * 1024 * 1024,
      leavePartsOnError: false,
    });
    try {
      await upload.done();
      throw new Error('multipart upload completed before interruption could be applied');
    } catch (error) {
      if (/completed before interruption/.test(error.message)) throw error;
      aborted = true;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const uploads = await listMatchingUploads(target, config.bucket, objectKey);
    if (uploads.length) throw new Error(`R2 retained ${uploads.length} orphaned multipart upload(s)`);
    let objectExists = true;
    try { await target.head(objectKey); } catch (error) {
      if (Number(error?.$metadata?.httpStatusCode) === 404 || error?.name === 'NotFound' || error?.Code === 'NoSuchKey') objectExists = false;
      else throw error;
    }
    if (objectExists) throw new Error('interrupted multipart upload produced a completed object');
    console.log(JSON.stringify({
      ok: true, objectKey, sourceBytes: 20 * 1024 * 1024,
      completedPartsBeforeAbort: completedParts,
      uploadAborted: aborted, completedObjectAbsent: true, orphanedMultipartUploads: 0,
    }, null, 2));
  } finally {
    await cleanupUploads(target, config.bucket, objectKey).catch((error) => console.error(`[multipart cleanup] ${error.message}`));
    await target.delete(objectKey).catch(() => {});
    target.destroy();
    await fsp.rm(directory, { recursive: true, force: true });
  }
}

async function createRandomFile(filePath, bytes) {
  const handle = await fsp.open(filePath, 'wx', 0o600);
  try {
    for (let written = 0; written < bytes; written += 1024 * 1024) {
      await handle.write(crypto.randomBytes(Math.min(1024 * 1024, bytes - written)));
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function listMatchingUploads(target, bucket, objectKey) {
  const result = await target.client.send(new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: objectKey }));
  return (result.Uploads || []).filter((item) => item.Key === objectKey);
}

async function cleanupUploads(target, bucket, objectKey) {
  for (const item of await listMatchingUploads(target, bucket, objectKey)) {
    await target.client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: objectKey, UploadId: item.UploadId }));
  }
}

function loadR2Config() {
  const required = (name) => {
    const value = process.env[name];
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  const accountId = required('FEATHER_BACKUP_R2_ACCOUNT_ID');
  if (!/^[a-f0-9]{32}$/i.test(accountId)) throw new Error('FEATHER_BACKUP_R2_ACCOUNT_ID is invalid');
  return {
    accountId, bucket: required('FEATHER_BACKUP_R2_BUCKET'),
    accessKeyId: required('FEATHER_BACKUP_R2_ACCESS_KEY_ID'),
    secretAccessKey: required('FEATHER_BACKUP_R2_SECRET_ACCESS_KEY'),
    multipartThresholdBytes: 5 * 1024 * 1024,
    partSizeBytes: 5 * 1024 * 1024,
    concurrency: 1,
  };
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
