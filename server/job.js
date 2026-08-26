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

class BackupManager {
  constructor({ config, stagingDirectory, resourceVersion = '0.1.0', logger = console }) {
    this.config = config;
    this.stagingDirectory = stagingDirectory;
    this.resourceVersion = resourceVersion;
    this.logger = logger;
    this.running = null;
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
      const status = manifest.warnings.length ? 'DEGRADED' : 'SUCCESS';
      this.state.lastSuccessfulAt = new Date().toISOString();
      this.state.currentJob = null;
      await saveState(this.stagingDirectory, this.state);
      return { ok: true, status, jobId: id, path: paths.completed, bytes: stat.size, artifactSha256, manifest: verification.manifest };
    } catch (error) {
      await fs.unlink(paths.partial).catch(() => {});
      this.state.currentJob = null;
      await saveState(this.stagingDirectory, this.state).catch(() => {});
      const safeMessage = sanitizeError(error);
      this.logger.error(`[feather-backup] backup ${id} failed: ${safeMessage}`);
      return { ok: false, status: 'FAILED', jobId: id, error: { code: error.code || 'ERROR', message: safeMessage } };
    } finally {
      connection?.destroy();
    }
  }
}

module.exports = { BackupManager };
