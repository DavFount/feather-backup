'use strict';

const { parseConnectionString } = require('./connection-string');

function loadConfig(getConvar = global.GetConvar) {
  if (typeof getConvar !== 'function') throw new Error('GetConvar is unavailable');
  const get = (name, fallback = '') => String(getConvar(name, String(fallback)) ?? fallback);
  const connectionRaw = get('backup_connection_string') || get('mysql_connection_string');

  return {
    serverId: requireIdentifier(get('backup_server_id', 'server-01'), 'backup_server_id'),
    connection: parseConnectionString(connectionRaw),
    encryptionKey: parseKey(get('backup_encryption_key')),
    requireTransactional: parseBoolean(get('backup_require_transactional', 'true'), 'backup_require_transactional'),
    stagingResource: requireIdentifier(get('backup_staging_resource', 'feather-backup'), 'backup_staging_resource'),
    intervalMinutes: parseInteger(get('backup_interval_minutes', '360'), 'backup_interval_minutes', 1, 10080),
    onStart: parseBoolean(get('backup_on_start', 'false'), 'backup_on_start'),
    timeoutMinutes: parseInteger(get('backup_timeout_minutes', '60'), 'backup_timeout_minutes', 1, 1440),
    insertTargetBytes: parseInteger(get('backup_insert_target_bytes', '524288'), 'backup_insert_target_bytes', 16384, 4 * 1024 * 1024),
  };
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

module.exports = { loadConfig, parseBoolean, parseInteger, parseKey, requireIdentifier };
