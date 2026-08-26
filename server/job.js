'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const mysql = require('mysql2');
const { createPortableDump } = require('./dump/portable');
const { createEncryptedArtifact } = require('./artifact/create');
const { verifyArtifact, hashFile } = require('./artifact/verify');
const { mysqlOptions, sanitizeError } = require('./doctor');
const { artifactPaths, prepareStaging } = require('./targets/staging');
const { loadState, saveState } = require('./state');
const { R2Target } = require('./targets/r2');
const { notifyDiscord } = require('./targets/discord');
const { pingHealthcheck } = require('./targets/healthchecks');

class BackupManager {
  constructor({ config, stagingDirectory, resourceVersion = '0.1.0', logger = console, r2Target }) {
    this.config = config;
    this.stagingDirectory = stagingDirectory;
    this.resourceVersion = resourceVersion;
    this.logger = logger;
    this.r2Target = r2Target || (config.r2.enabled ? new R2Target(config.r2) : null);
    this.running = null;
    this.retrying = null;
    this.state = null;
  }

  async initialize() {
    await prepareStaging(this.stagingDirectory);
    this.state = await loadState(this.stagingDirectory);
    if (this.state.currentJob?.status === 'RUNNING') {
      this.state.currentJob.status = 'ABANDONED';
      this.state.currentJob.abandonedAt = new Date().toISOString();
      await saveState(this.stagingDirectory, this.state);
    }
  }

  async run(reason = 'manual') {
    if (this.running) return { ok: false, code: 'BUSY', jobId: this.state.currentJob?.id };
    this.running = this.#run(reason);
    try { return await this.running; } finally { this.running = null; }
  }

  async retryPendingUploads() {
    if (!this.r2Target || this.running || this.retrying || !this.state.pendingUploads.length) return;
    this.retrying = this.#retryPendingUploads();
    try { await this.retrying; } finally { this.retrying = null; }
  }

  async #retryPendingUploads() {
    const pending = [...this.state.pendingUploads];
    for (const upload of pending) {
      try {
        await this.r2Target.put(upload);
        this.state.pendingUploads = this.state.pendingUploads.filter((item) => item.jobId !== upload.jobId);
        this.state.lastRemoteSuccessfulAt = new Date().toISOString();
        this.state.lastSuccessfulAt = new Date().toISOString();
        await saveState(this.stagingDirectory, this.state);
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
      connection = mysql.createConnection(mysqlOptions(this.config.connection.config));
      const [[server]] = await connection.promise().query('SELECT VERSION() AS version');
      const family = /mariadb/i.test(server.version) ? 'mariadb' : 'mysql';
      const manifest = await createEncryptedArtifact(paths.partial, this.config.encryptionKey, (writer) => createPortableDump({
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
      let remoteStatus = this.r2Target ? 'pending' : 'disabled';
      let remoteError = null;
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
      if (status !== 'FAILED') this.state.lastSuccessfulAt = new Date().toISOString();
      this.state.currentJob = null;
      await saveState(this.stagingDirectory, this.state);
      const result = {
        ok: status !== 'FAILED', status, jobId: id, reason, path: paths.completed,
        bytes: stat.size, artifactSha256, manifest: verification.manifest,
        tables: Object.keys(manifest.tables).length,
        rows: Object.values(manifest.tables).reduce((sum, table) => sum + table.rows, 0),
        localStatus: 'verified', remoteStatus, error: remoteError,
        durationMs: Date.now() - startedAt.getTime(),
      };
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
