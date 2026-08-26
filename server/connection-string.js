/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const ALIASES = new Map([
  ['host', 'host'], ['server', 'host'], ['hostname', 'host'], ['data source', 'host'], ['addr', 'host'],
  ['user', 'user'], ['userid', 'user'], ['uid', 'user'], ['username', 'user'], ['user id', 'user'],
  ['password', 'password'], ['pwd', 'password'], ['pass', 'password'],
  ['database', 'database'], ['db', 'database'], ['initial catalog', 'database'],
  ['port', 'port'], ['socketpath', 'socketPath'], ['socket path', 'socketPath'],
  ['charset', 'charset'], ['ssl', 'ssl'],
]);

function parseConnectionString(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('no database connection string configured');
  const value = raw.trim();
  let parsed;
  let format;

  try {
    if (value.startsWith('{')) {
      parsed = JSON.parse(value);
      format = 'json';
    } else if (/^(mysql|mariadb):\/\//i.test(value)) {
      parsed = parseUri(value);
      format = 'uri';
    } else {
      parsed = parseKeyValue(value);
      format = 'key-value';
    }
  } catch {
    throw new Error('database connection string is malformed');
  }

  return { format, config: normalize(parsed) };
}

function parseUri(value) {
  const uri = new URL(value);
  const database = decodeURIComponent(uri.pathname.replace(/^\//, ''));
  const result = {
    host: uri.hostname,
    port: uri.port || undefined,
    user: decodeURIComponent(uri.username),
    password: decodeURIComponent(uri.password),
    database,
  };
  for (const [key, val] of uri.searchParams) result[key] = val;
  return result;
}

function parseKeyValue(value) {
  const result = {};
  for (const segment of value.split(';')) {
    if (!segment.trim()) continue;
    const equals = segment.indexOf('=');
    if (equals < 1) throw new Error('invalid key/value segment');
    result[segment.slice(0, equals).trim()] = segment.slice(equals + 1).trim();
  }
  return result;
}

function normalize(input) {
  if (!input || Array.isArray(input) || typeof input !== 'object') throw new Error('invalid connection object');
  const output = {};
  for (const [rawKey, value] of Object.entries(input)) {
    const key = ALIASES.get(rawKey.trim().toLowerCase());
    if (key) output[key] = value;
  }

  output.host = stringOrUndefined(output.host);
  output.socketPath = stringOrUndefined(output.socketPath);
  output.user = stringOrUndefined(output.user);
  output.password = output.password == null ? '' : String(output.password);
  output.database = stringOrUndefined(output.database);
  output.charset = stringOrUndefined(output.charset) || 'utf8mb4';
  output.port = output.port == null || output.port === '' ? 3306 : Number(output.port);

  if (!output.host && !output.socketPath) throw new Error('database host or socket path is required');
  if (!output.user) throw new Error('database user is required');
  if (!output.database) throw new Error('database name is required');
  if (!Number.isInteger(output.port) || output.port < 1 || output.port > 65535) throw new Error('database port is invalid');

  return output;
}

function stringOrUndefined(value) {
  if (value == null) return undefined;
  const result = String(value).trim();
  return result || undefined;
}

function safeConnectionSummary(parsed) {
  return {
    format: parsed.format,
    host: parsed.config.host || '(socket)',
    port: parsed.config.port,
    database: parsed.config.database,
    userConfigured: Boolean(parsed.config.user),
    passwordConfigured: Boolean(parsed.config.password),
    charset: parsed.config.charset,
  };
}

module.exports = { parseConnectionString, safeConnectionSummary };

