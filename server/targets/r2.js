/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { S3Client, HeadObjectCommand, GetObjectCommand, PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');
const { withRetry } = require('./retry');

class R2Target {
  constructor(config, dependencies = {}) {
    this.config = config;
    this.retryOptions = dependencies.retryOptions;
    this.uploadFactory = dependencies.uploadFactory || ((options) => new Upload(options));
    this.client = dependencies.client || new S3Client({
      region: 'auto',
      endpoint: `https://${config.accountId}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
      forcePathStyle: true,
      maxAttempts: 1,
    });
  }

  objectKey(serverId, createdAt, jobId) {
    const date = new Date(createdAt);
    const year = String(date.getUTCFullYear());
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const timestamp = date.toISOString().replaceAll(':', '-');
    return `${serverId}/${year}/${month}/${timestamp}-${jobId}.fthrbackup`;
  }

  async put({ filePath, objectKey, bytes, artifactSha256, serverId, jobId }) {
    await withRetry(async () => {
      const params = {
        Bucket: this.config.bucket,
        Key: objectKey,
        Body: fs.createReadStream(filePath),
        ContentLength: bytes,
        ContentType: 'application/octet-stream',
        Metadata: {
          'artifact-sha256': artifactSha256,
          'server-id': serverId,
          'job-id': jobId,
          'format-version': '1',
        },
      };
      if (bytes < this.config.multipartThresholdBytes) {
        await this.client.send(new PutObjectCommand(params));
      } else {
        const upload = this.uploadFactory({
          client: this.client,
          params,
          queueSize: this.config.concurrency,
          partSize: this.config.partSizeBytes,
          leavePartsOnError: false,
        });
        await upload.done();
      }
    }, this.retryOptions);
    return this.head(objectKey, { expectedBytes: bytes, expectedSha256: artifactSha256 });
  }

  async head(objectKey, expected = {}) {
    const result = await withRetry(() => this.client.send(new HeadObjectCommand({ Bucket: this.config.bucket, Key: objectKey })), this.retryOptions);
    const size = Number(result.ContentLength);
    const artifactSha256 = result.Metadata?.['artifact-sha256'];
    if (expected.expectedBytes != null && size !== expected.expectedBytes) throw remoteMismatch('remote object size does not match local artifact');
    if (expected.expectedSha256 && artifactSha256 !== expected.expectedSha256) throw remoteMismatch('remote artifact hash metadata does not match');
    return { objectKey, bytes: size, artifactSha256, etag: result.ETag };
  }

  async downloadToFile({ objectKey, destination, expectedBytes, expectedSha256 }) {
    try {
      await withRetry(async () => {
        await fsp.unlink(destination).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
        const result = await this.client.send(new GetObjectCommand({ Bucket: this.config.bucket, Key: objectKey }));
        const bytes = Number(result.ContentLength);
        const artifactSha256 = result.Metadata?.['artifact-sha256'];
        if (expectedBytes != null && bytes !== expectedBytes) throw remoteMismatch('downloaded object size metadata does not match');
        if (expectedSha256 && artifactSha256 !== expectedSha256) throw remoteMismatch('downloaded object hash metadata does not match');
        if (!result.Body) throw remoteMismatch('R2 returned no object body');
        await pipeline(result.Body, fs.createWriteStream(destination, { flags: 'wx', mode: 0o600 }));
        const stat = await fsp.stat(destination);
        if (stat.size !== bytes) throw remoteMismatch('downloaded byte count does not match R2 metadata');
      }, this.retryOptions);
      return { destination, objectKey, bytes: expectedBytes, artifactSha256: expectedSha256 };
    } catch (error) {
      await fsp.unlink(destination).catch(() => {});
      throw error;
    }
  }

  async delete(objectKey) {
    await withRetry(() => this.client.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: objectKey })), this.retryOptions);
  }

  async healthcheck() {
    const key = `_healthcheck/feather-backup-${crypto.randomUUID()}`;
    try {
      await this.client.send(new PutObjectCommand({ Bucket: this.config.bucket, Key: key, Body: Buffer.from([0]) }));
      const result = await this.client.send(new HeadObjectCommand({ Bucket: this.config.bucket, Key: key }));
      if (Number(result.ContentLength) !== 1) throw remoteMismatch('R2 healthcheck object size differs');
      return true;
    } finally {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.config.bucket, Key: key })).catch(() => {});
    }
  }

  destroy() {
    this.client.destroy?.();
  }
}

function remoteMismatch(message) {
  const error = new Error(message);
  error.code = 'REMOTE_MISMATCH';
  return error;
}

module.exports = { R2Target };
