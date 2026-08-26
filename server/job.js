/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const mysql = require('mysql2');
const { createPortableDump } = require('./dump/portable');
const { createEncryptedArtifact } = require('./artifact/create');
const { verifyArtifact, hashFile } = require('./artifact/verify');
const { sanitizeError } = require('./doctor');
const { mysqlOptions, observeConnectionErrors } = require('./connection-options');
const { artifactPaths, prepareStaging, assertFreeSpace } = require('./targets/staging');
const { loadState, saveState } = require('./state');
const { R2Target } = require('./targets/r2');
const { notifyDiscord } = require('./targets/discord');
const { pingHealthcheck } = require('./targets/healthchecks');
const { verifyRestore } = require('./verify/restore');
const { verifyRemoteArtifact } = require('./verify/remote');
const { applyRetention, listArtifacts } = require('./retention');

class BackupManager {
  constructor({ config, stagingDirectory, resourceVersion = '0.1.0', logger = console, r2Target, mysqlFactory = mysql.createConnection, artifactCreator = createEncryptedArtifact, freeSpaceCheck = assertFreeSpace }) {
    this.config = config;
    this.stagingDirectory = stagingDirectory;
    this.resourceVersion = resourceVersion;
    this.logger = logger;
    this.r2Target = r2Target || (config.r2.enabled ? new R2Target(config.r2) : null);
    this.mysqlFactory = mysqlFactory;
    this.artifactCreator = artifactCreator;
    this.freeSpaceCheck = freeSpaceCheck;
    this.running = null;
    this.retrying = null;
    this.verifying = null;
    this.state = null;
  }

  async initialize() {
    await prepareStaging(this.stagingDirectory);
    this.state = await loadState(this.stagingDirectory);
    if (this.state.currentJob?.status === 'RUNNING') {
      this.state.lastAbandonedJob = {
        ...this.state.currentJob,
        status: 'ABANDONED',
        abandonedAt: new Date().toISOString(),
      };
      this.state.currentJob = null;
      await saveState(this.stagingDirectory, this.state);
    }
    await this.enforceRetention();
  }

  async run(reason = 'manual') {
    if (this.running || this.verifying) return { ok: false, code: 'BUSY', jobId: this.state.currentJob?.id };
    this.running = this.#run(reason);
    try { return await this.running; } finally { this.running = null; }
  }

  async retryPendingUploads() {
    if (!this.r2Target || this.running || this.retrying || this.verifying || !this.state.pendingUploads.length) return;
    this.retrying = this.#retryPendingUploads();
    try { await this.retrying; } finally { this.retrying = null; }
  }

  async verifyLatest() {
    if (this.running || this.retrying || this.verifying) return { ok: false, code: 'BUSY' };
    this.verifying = this.#verifyLatest();
    try { return await this.verifying; } finally { this.verifying = null; }
  }

  async verifyLatestRemote() {
    if (this.running || this.retrying || this.verifying) return { ok: false, code: 'BUSY' };
    this.verifying = this.#verifyLatestRemote();
    try { return await this.verifying; } finally { this.verifying = null; }
  }

  async list() {
    const { artifacts, unknown } = await listArtifacts(this.stagingDirectory, this.state);
    return {
      artifacts: artifacts.map(({ name, bytes, modifiedAt, protected: isProtected, protection }) => ({
        name, bytes, modifiedAt, protected: isProtected, protection,
      })),
      unknown: unknown.map(({ name, bytes, modifiedAt, reason }) => ({ name, bytes, modifiedAt, reason })),
    };
  }

  async enforceRetention() {
    const result = await applyRetention({
      directory: this.stagingDirectory,
      state: this.state,
      maxFiles: this.config.stagingMaxFiles,
      maxBytes: this.config.stagingMaxBytes,
      partialMaxAgeMinutes: this.config.timeoutMinutes,
    });
    for (const artifact of result.deleted) this.logger.log(`[feather-backup] retention removed ${artifact.name} (${artifact.bytes} bytes; ${artifact.reason})`);
    for (const partial of result.partialsDeleted) this.logger.warn(`[feather-backup] removed stale partial file ${partial}`);
    for (const unknown of result.unknown) this.logger.warn(`[feather-backup] retention left unknown file untouched: ${unknown.name} (${unknown.reason})`);
    for (const error of result.errors) this.logger.warn(`[feather-backup] retention could not remove ${error.name}: ${error.message}`);
    if (!result.limitsSatisfied) this.logger.warn(`[feather-backup] retention limits cannot be met because protected artifacts occupy ${result.remainingFiles} files / ${result.remainingBytes} bytes`);
    return result;
  }

  async #verifyLatest() {
    if (!this.config.verifyConnection) return { ok: false, code: 'VERIFY_NOT_CONFIGURED', error: { message: 'backup_verify_connection_string is not configured' } };
    if (!this.state.lastArtifact?.path) return { ok: false, code: 'NO_ARTIFACT', error: { message: 'no local artifact is recorded' } };
    const startedAt = Date.now();
    try {
      const verification = await verifyRestore({
        artifactPath: this.state.lastArtifact.path,
        key: this.config.encryptionKey,
        liveConfig: this.config.connection.config,
        scratchConfig: this.config.verifyConnection.config,
        insertTargetBytes: this.config.insertTargetBytes,
      });
      this.state.lastRestoreVerifiedAt = new Date().toISOString();
      this.state.lastRestoreVerification = { status: 'SUCCESS', at: this.state.lastRestoreVerifiedAt, jobId: this.state.lastArtifact.jobId };
      this.state.lastArtifact.restoreVerifiedAt = this.state.lastRestoreVerifiedAt;
      await saveState(this.stagingDirectory, this.state);
      const result = {
        ok: true, status: 'SUCCESS', jobId: this.state.lastArtifact.jobId,
        reason: 'manual restore verification',
        restoreStatus: `verified (${verification.tables} tables / ${verification.rows} rows)`,
        durationMs: Date.now() - startedAt, ...verification,
      };
      await safeSideEffect(() => notifyDiscord(this.config.discord, result), this.logger, 'Discord verification notification');
      return result;
    } catch (error) {
      const safeError = { code: error.code || 'VERIFY_FAILED', message: sanitizeError(error) };
      this.state.lastRestoreVerification = { status: 'FAILED', at: new Date().toISOString(), jobId: this.state.lastArtifact.jobId, error: safeError };
      await saveState(this.stagingDirectory, this.state).catch(() => {});
      const result = {
        ok: false, status: 'FAILED', jobId: this.state.lastArtifact.jobId,
        reason: 'manual restore verification', restoreStatus: 'failed',
        durationMs: Date.now() - startedAt, error: safeError,
      };
      await safeSideEffect(() => notifyDiscord(this.config.discord, result), this.logger, 'Discord verification notification');
      return result;
    }
  }

  async #verifyLatestRemote() {
    if (!this.r2Target) return { ok: false, code: 'R2_NOT_CONFIGURED', error: { message: 'Cloudflare R2 is not configured' } };
    const artifact = this.state.lastArtifact;
    if (!artifact?.remoteObjectKey) return { ok: false, code: 'NO_REMOTE_ARTIFACT', error: { message: 'no remote artifact is recorded; run a new backup first' } };
    const startedAt = Date.now();
    try {
      const verification = await this.#verifyRemote(artifact);
      const result = {
        ok: true, status: 'SUCCESS', jobId: artifact.jobId,
        reason: 'manual remote verification', remoteStatus: 'downloaded and verified',
        remoteVerificationStatus: 'verified', bytes: artifact.bytes,
        artifactSha256: verification.artifactSha256,
        durationMs: Date.now() - startedAt,
      };
      await safeSideEffect(() => notifyDiscord(this.config.discord, result), this.logger, 'Discord remote verification notification');
      return result;
    } catch (error) {
      const safeError = { code: error.code || 'REMOTE_VERIFY_FAILED', message: sanitizeError(error) };
      this.state.lastRemoteVerification = { status: 'FAILED', at: new Date().toISOString(), jobId: artifact.jobId, error: safeError };
      await saveState(this.stagingDirectory, this.state).catch(() => {});
      const result = {
        ok: false, status: 'FAILED', jobId: artifact.jobId,
        reason: 'manual remote verification', remoteStatus: 'verification failed',
        remoteVerificationStatus: 'failed', durationMs: Date.now() - startedAt, error: safeError,
      };
      await safeSideEffect(() => notifyDiscord(this.config.discord, result), this.logger, 'Discord remote verification notification');
      return result;
    }
  }

  async #verifyRemote(artifact) {
    const identifier = crypto.createHash('sha256').update(`${artifact.jobId}:${artifact.remoteObjectKey}`).digest('hex').slice(0, 24);
    const destination = path.join(this.stagingDirectory, `.remote-verify-${identifier}.fthrbackup.partial`);
    const verification = await verifyRemoteArtifact({
      r2Target: this.r2Target,
      objectKey: artifact.remoteObjectKey,
      destination,
      expectedBytes: artifact.bytes,
      expectedSha256: artifact.artifactSha256,
      key: this.config.encryptionKey,
    });
    this.state.lastRemoteVerifiedAt = new Date().toISOString();
    this.state.lastRemoteVerification = { status: 'SUCCESS', at: this.state.lastRemoteVerifiedAt, jobId: artifact.jobId };
    artifact.remoteVerifiedAt = this.state.lastRemoteVerifiedAt;
    await saveState(this.stagingDirectory, this.state);
    return verification;
  }

  async #retryPendingUploads() {
    const pending = [...this.state.pendingUploads];
    for (const upload of pending) {
      try {
        await this.r2Target.put(upload);
        this.state.pendingUploads = this.state.pendingUploads.filter((item) => item.jobId !== upload.jobId);
        this.state.lastRemoteSuccessfulAt = new Date().toISOString();
        this.state.successfulRemoteBackups = Number(this.state.successfulRemoteBackups || 0) + 1;
        if (this.state.lastArtifact?.jobId === upload.jobId) this.state.lastArtifact.remoteObjectKey = upload.objectKey;
        this.state.lastSuccessfulAt = new Date().toISOString();
        await saveState(this.stagingDirectory, this.state);
        await this.enforceRetention();
        this.logger.log(`[feather-backup] uploaded pending artifact for job ${upload.jobId}`);
      } catch (error) {
        upload.attempts = Number(upload.attempts || 0) + 1;
        upload.lastAttemptAt = new Date().toISOString();
        upload.lastError = sanitizeError(error);
        await saveState(this.stagingDirectory, this.state);
        this.logger.warn(`[feather-backup] pending upload ${upload.jobId} still failing: ${upload.lastError}`);
      }
    }
  }

  shutdown() {
    this.r2Target?.destroy?.();
  }

  async #run(reason) {
    if (!this.config.encryptionKey) {
      return { ok: false, status: 'FAILED', code: 'CONFIGURATION', error: { message: 'backup_encryption_key is not configured' } };
    }
    const id = crypto.randomUUID();
    const startedAt = new Date();
    const paths = artifactPaths(this.stagingDirectory, this.config.serverId, startedAt, id);
    this.state.lastAttemptAt = startedAt.toISOString();
    this.state.currentJob = { id, reason, status: 'RUNNING', startedAt: startedAt.toISOString() };
    await saveState(this.stagingDirectory, this.state);
    await safeSideEffect(() => pingHealthcheck(this.config.healthcheckUrl, 'start'), this.logger, 'healthcheck start ping');

    let connection;
    try {
      await this.freeSpaceCheck(this.stagingDirectory, this.config.stagingMinFreeBytes);
      connection = observeConnectionErrors(
        this.mysqlFactory(mysqlOptions(this.config.connection.config)),
        (error) => this.logger.warn(`[feather-backup] database connection error: ${sanitizeError(error)}`),
      );
      const [[server]] = await connection.promise().query('SELECT VERSION() AS version');
      const family = /mariadb/i.test(server.version) ? 'mariadb' : 'mysql';
      const manifest = await this.artifactCreator(paths.partial, this.config.encryptionKey, (writer) => createPortableDump({
        connection,
        database: this.config.connection.config.database,
        writer,
        insertTargetBytes: this.config.insertTargetBytes,
        metadata: {
          serverId: this.config.serverId,
          resourceVersion: this.resourceVersion,
          createdAt: startedAt.toISOString(),
          databaseServer: { family, version: server.version },
          requireTransactional: this.config.requireTransactional,
        },
      }));
      const verification = await verifyArtifact(paths.partial, this.config.encryptionKey);
      await fs.rename(paths.partial, paths.completed);
      const stat = await fs.stat(paths.completed);
      const artifactSha256 = await hashFile(paths.completed);
      this.state.lastLocalSuccessfulAt = new Date().toISOString();
      this.state.successfulLocalBackups = Number(this.state.successfulLocalBackups || 0) + 1;
      this.state.lastArtifact = {
        jobId: id,
        path: paths.completed,
        bytes: stat.size,
        artifactSha256,
        createdAt: startedAt.toISOString(),
        restoreVerifiedAt: null,
      };
      let restoreStatus = this.config.verifyConnection ? 'not scheduled' : 'disabled';
      let restoreError = null;
      const restoreDue = this.config.verifyConnection
        && this.config.restoreVerifyEvery > 0
        && this.state.successfulLocalBackups % this.config.restoreVerifyEvery === 0;
      if (restoreDue) {
        try {
          const restored = await verifyRestore({
            artifactPath: paths.completed,
            key: this.config.encryptionKey,
            liveConfig: this.config.connection.config,
            scratchConfig: this.config.verifyConnection.config,
            insertTargetBytes: this.config.insertTargetBytes,
          });
          restoreStatus = `verified (${restored.tables} tables / ${restored.rows} rows)`;
          this.state.lastRestoreVerifiedAt = new Date().toISOString();
          this.state.lastRestoreVerification = { status: 'SUCCESS', at: this.state.lastRestoreVerifiedAt, jobId: id };
          this.state.lastArtifact.restoreVerifiedAt = this.state.lastRestoreVerifiedAt;
        } catch (error) {
          restoreStatus = 'failed';
          restoreError = { code: error.code || 'VERIFY_FAILED', message: sanitizeError(error) };
          this.state.lastRestoreVerification = { status: 'FAILED', at: new Date().toISOString(), jobId: id, error: restoreError };
        }
      }
      let remoteStatus = this.r2Target ? 'pending' : 'disabled';
      let remoteError = null;
      let remoteVerificationStatus = this.r2Target ? 'not scheduled' : 'disabled';
      if (this.r2Target) {
        const objectKey = this.r2Target.objectKey(this.config.serverId, startedAt, id);
        const upload = {
          filePath: paths.completed,
          objectKey,
          bytes: stat.size,
          artifactSha256,
          serverId: this.config.serverId,
          jobId: id,
          createdAt: startedAt.toISOString(),
          attempts: 0,
        };
        try {
          await this.r2Target.put(upload);
          remoteStatus = 'uploaded';
          this.state.lastRemoteSuccessfulAt = new Date().toISOString();
          this.state.successfulRemoteBackups = Number(this.state.successfulRemoteBackups || 0) + 1;
          this.state.lastArtifact.remoteObjectKey = objectKey;
          const remoteVerifyDue = this.config.remoteFullVerifyEvery > 0
            && this.state.successfulRemoteBackups % this.config.remoteFullVerifyEvery === 0;
          if (remoteVerifyDue) {
            try {
              await this.#verifyRemote(this.state.lastArtifact);
              remoteVerificationStatus = 'verified';
            } catch (error) {
              remoteVerificationStatus = 'failed';
              remoteError = { code: error.code || 'REMOTE_VERIFY_FAILED', message: sanitizeError(error) };
              this.state.lastRemoteVerification = { status: 'FAILED', at: new Date().toISOString(), jobId: id, error: remoteError };
            }
          }
        } catch (error) {
          remoteError = { code: error.code || 'UPLOAD_FAILED', message: sanitizeError(error) };
          remoteStatus = 'failed; queued for retry';
          upload.attempts = 1;
          upload.lastAttemptAt = new Date().toISOString();
          upload.lastError = remoteError.message;
          this.state.pendingUploads.push(upload);
        }
      }

      let status = manifest.warnings.length ? 'DEGRADED' : 'SUCCESS';
      if (remoteError) status = this.config.r2.required ? 'FAILED' : 'DEGRADED';
      if (restoreError) status = 'FAILED';
      if (status !== 'FAILED') this.state.lastSuccessfulAt = new Date().toISOString();
      this.state.currentJob = null;
      await saveState(this.stagingDirectory, this.state);
      const retention = await this.enforceRetention();
      const result = {
        ok: status !== 'FAILED', status, jobId: id, reason, path: paths.completed,
        bytes: stat.size, artifactSha256, manifest: verification.manifest,
        tables: Object.keys(manifest.tables).length,
        rows: Object.values(manifest.tables).reduce((sum, table) => sum + table.rows, 0),
        localStatus: 'verified', remoteStatus, remoteVerificationStatus, error: remoteError,
        restoreStatus,
        retentionDeleted: retention.deleted.length,
        durationMs: Date.now() - startedAt.getTime(),
      };
      if (restoreError) result.error = restoreError;
      await this.#signalResult(result);
      return result;
    } catch (error) {
      await fs.unlink(paths.partial).catch(() => {});
      this.state.currentJob = null;
      await saveState(this.stagingDirectory, this.state).catch(() => {});
      const safeMessage = sanitizeError(error);
      this.logger.error(`[feather-backup] backup ${id} failed: ${safeMessage}`);
      const result = {
        ok: false, status: 'FAILED', jobId: id, reason,
        localStatus: 'failed', remoteStatus: this.r2Target ? 'not attempted' : 'disabled',
        durationMs: Date.now() - startedAt.getTime(),
        error: { code: error.code || 'ERROR', message: safeMessage },
      };
      await this.#signalResult(result);
      return result;
    } finally {
      connection?.destroy();
    }
  }

  async #signalResult(result) {
    await safeSideEffect(() => notifyDiscord(this.config.discord, result), this.logger, 'Discord notification');
    const healthStatus = result.status === 'FAILED' ? 'fail' : 'success';
    const detail = `${result.status} job=${result.jobId} durationMs=${result.durationMs}`;
    await safeSideEffect(() => pingHealthcheck(this.config.healthcheckUrl, healthStatus, detail), this.logger, 'healthcheck result ping');
  }
}

async function safeSideEffect(operation, logger, label) {
  try { return await operation(); } catch (error) {
    logger.warn(`[feather-backup] ${label} failed: ${sanitizeError(error)}`);
    return null;
  }
}

module.exports = { BackupManager };
