/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createEncryptedArtifact } = require('../server/artifact/create');
const { hashFile } = require('../server/artifact/verify');
const { encodeRecord } = require('../server/dump/framing');
const { verifyRemoteArtifact } = require('../server/verify/remote');
const { R2Target } = require('../server/targets/r2');

async function main() {
  const config = loadR2Config();
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'feather-r2-multipart-'));
  const artifact = path.join(directory, 'multipart.fthrbackup');
  const downloaded = path.join(directory, 'multipart.download.partial');
  const key = crypto.randomBytes(32);
  const jobId = crypto.randomUUID();
  const objectKey = `_integration/feather-backup-multipart-${new Date().toISOString().replaceAll(':', '-')}-${jobId}.fthrbackup`;
  const target = new R2Target(config);
  let uploadAttempted = false;
  try {
    await createTestArtifact(artifact, key);
    const stat = await fs.stat(artifact);
    if (stat.size <= config.multipartThresholdBytes) throw new Error(`test artifact ${stat.size} bytes did not exceed multipart threshold ${config.multipartThresholdBytes}`);
    const artifactSha256 = await hashFile(artifact);
    const upload = {
      filePath: artifact, objectKey, bytes: stat.size, artifactSha256,
      serverId: 'multipart-integration', jobId,
    };
    uploadAttempted = true;
    await target.put(upload);
    const verification = await verifyRemoteArtifact({
      r2Target: target, objectKey, destination: downloaded,
      expectedBytes: stat.size, expectedSha256: artifactSha256, key,
    });
    await target.delete(objectKey);
    uploadAttempted = false;
    console.log(JSON.stringify({
      ok: true, objectKey, bytes: stat.size, artifactSha256,
      multipartThresholdBytes: config.multipartThresholdBytes,
      recordCount: verification.recordCount,
      remoteVerified: true,
      remoteObjectDeleted: true,
    }, null, 2));
  } finally {
    if (uploadAttempted) await target.delete(objectKey).catch((error) => console.error(`[cleanup] ${error.message}`));
    target.destroy();
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function createTestArtifact(filePath, key) {
  const format = encodeRecord(JSON.stringify({ kind: 'format', name: 'feather-backup-portable', version: 1 }));
  const records = [format];
  for (let index = 0; index < 8; index += 1) records.push(encodeRecord(crypto.randomBytes(1024 * 1024)));
  const hash = crypto.createHash('sha256');
  for (const record of records) hash.update(record);
  const manifest = {
    kind: 'manifest', formatVersion: 1, resourceVersion: 'integration-test',
    createdAt: new Date().toISOString(), serverId: 'multipart-integration',
    consistency: { level: 'test', nontransactionalTables: [], schemaFingerprint: 'integration-test', schemaFingerprintVersion: 2 },
    tables: {}, sqlRecordsSha256: hash.digest('hex'), warnings: [],
  };
  await createEncryptedArtifact(filePath, key, async (writer) => {
    for (const record of records) if (!writer.write(record)) await once(writer, 'drain');
    if (!writer.write(encodeRecord(JSON.stringify(manifest)))) await once(writer, 'drain');
  });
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
    accountId,
    bucket: required('FEATHER_BACKUP_R2_BUCKET'),
    accessKeyId: required('FEATHER_BACKUP_R2_ACCESS_KEY_ID'),
    secretAccessKey: required('FEATHER_BACKUP_R2_SECRET_ACCESS_KEY'),
    multipartThresholdBytes: 5 * 1024 * 1024,
    partSizeBytes: 5 * 1024 * 1024,
    concurrency: 2,
  };
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
