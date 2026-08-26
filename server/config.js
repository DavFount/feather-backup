/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const { parseConnectionString } = require('./connection-string');

function loadConfig(getConvar = global.GetConvar) {
  if (typeof getConvar !== 'function') throw new Error('GetConvar is unavailable');
  const get = (name, fallback = '') => String(getConvar(name, String(fallback)) ?? fallback);
  const connectionRaw = get('backup_connection_string') || get('mysql_connection_string');
  const verifyConnectionRaw = get('backup_verify_connection_string');

  const r2Enabled = parseBoolean(get('backup_r2_enabled', 'false'), 'backup_r2_enabled');
  const r2 = {
    enabled: r2Enabled,
    required: parseBoolean(get('backup_r2_required', 'true'), 'backup_r2_required'),
    accountId: get('backup_r2_account_id'),
    bucket: get('backup_r2_bucket'),
    accessKeyId: get('backup_r2_access_key_id'),
    secretAccessKey: get('backup_r2_secret_access_key'),
    multipartThresholdBytes: parseInteger(get('backup_r2_multipart_threshold_bytes', '67108864'), 'backup_r2_multipart_threshold_bytes', 5 * 1024 * 1024, 5 * 1024 * 1024 * 1024),
    partSizeBytes: parseInteger(get('backup_r2_part_size_bytes', '16777216'), 'backup_r2_part_size_bytes', 5 * 1024 * 1024, 5 * 1024 * 1024 * 1024),
    concurrency: parseInteger(get('backup_r2_concurrency', '2'), 'backup_r2_concurrency', 1, 16),
  };
  if (r2.enabled) validateR2(r2);

  return {
    serverId: requireIdentifier(get('backup_server_id', 'server-01'), 'backup_server_id'),
    connection: parseConnectionString(connectionRaw),
    verifyConnection: verifyConnectionRaw ? parseConnectionString(verifyConnectionRaw) : null,
    encryptionKey: parseKey(get('backup_encryption_key')),
    requireTransactional: parseBoolean(get('backup_require_transactional', 'true'), 'backup_require_transactional'),
    stagingResource: requireIdentifier(get('backup_staging_resource', 'feather-backup'), 'backup_staging_resource'),
    stagingMaxFiles: parseInteger(get('backup_staging_max_files', '7'), 'backup_staging_max_files', 1, 10000),
    stagingMaxBytes: parseInteger(get('backup_staging_max_bytes', '5368709120'), 'backup_staging_max_bytes', 1048576, Number.MAX_SAFE_INTEGER),
    stagingMinFreeBytes: parseInteger(get('backup_staging_min_free_bytes', '1073741824'), 'backup_staging_min_free_bytes', 0, Number.MAX_SAFE_INTEGER),
    intervalMinutes: parseInteger(get('backup_interval_minutes', '360'), 'backup_interval_minutes', 1, 10080),
    onStart: parseBoolean(get('backup_on_start', 'false'), 'backup_on_start'),
    timeoutMinutes: parseInteger(get('backup_timeout_minutes', '60'), 'backup_timeout_minutes', 1, 1440),
    insertTargetBytes: parseInteger(get('backup_insert_target_bytes', '524288'), 'backup_insert_target_bytes', 16384, 4 * 1024 * 1024),
    restoreVerifyEvery: parseInteger(get('backup_restore_verify_every', '7'), 'backup_restore_verify_every', 0, 10000),
    remoteFullVerifyEvery: parseInteger(get('backup_remote_full_verify_every', '7'), 'backup_remote_full_verify_every', 0, 10000),
    r2,
    discord: {
      webhook: optionalUrl(get('backup_discord_webhook'), 'backup_discord_webhook'),
      failureMention: parseMention(get('backup_discord_failure_mention')),
    },
    healthcheckUrl: optionalUrl(get('backup_healthcheck_url'), 'backup_healthcheck_url'),
  };
}

function validateR2(r2) {
  for (const [field, value] of Object.entries({
    backup_r2_account_id: r2.accountId,
    backup_r2_bucket: r2.bucket,
    backup_r2_access_key_id: r2.accessKeyId,
    backup_r2_secret_access_key: r2.secretAccessKey,
  })) {
    if (!value) throw new Error(`${field} is required when R2 is enabled`);
  }
  if (!/^[a-f0-9]{32}$/i.test(r2.accountId)) throw new Error('backup_r2_account_id must be a 32-character hexadecimal account ID');
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(r2.bucket)) throw new Error('backup_r2_bucket is invalid');
}

function optionalUrl(value, name) {
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} must be a valid URL`); }
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error(`${name} must use HTTP or HTTPS`);
  return url.toString();
}

function parseMention(value) {
  if (!value) return '';
  if (!/^<@&\d+>$/.test(value)) throw new Error('backup_discord_failure_mention must be a Discord role mention');
  return value;
}

function parseBoolean(value, name) {
  if (/^(true|1|yes|on)$/i.test(value)) return true;
  if (/^(false|0|no|off)$/i.test(value)) return false;
  throw new Error(`${name} must be true or false`);
}

function parseInteger(value, name, minimum, maximum) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return number;
}

function parseKey(value) {
  if (!value) return null;
  if (!/^[a-f0-9]{64}$/i.test(value)) throw new Error('backup_encryption_key must contain exactly 64 hexadecimal characters');
  return Buffer.from(value, 'hex');
}

function requireIdentifier(value, name) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) throw new Error(`${name} contains unsupported characters`);
  return value;
}

module.exports = { loadConfig, parseBoolean, parseInteger, parseKey, requireIdentifier, optionalUrl, parseMention, validateR2 };
