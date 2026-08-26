#!/usr/bin/env node
/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const path = require('node:path');
const { parseConnectionString, safeConnectionSummary } = require('../server/connection-string');
const { verifyArtifact, hashFile } = require('../server/artifact/verify');
const { loadKey } = require('./key');
const { inspectArtifact, decryptArtifact, restoreArtifact } = require('./operations');

async function main(argv = process.argv.slice(2)) {
  const { command, artifact, options } = parseArguments(argv);
  if (!command || options.help) return printUsage(command ? 0 : 1);
  const artifactPath = path.resolve(artifact);
  const key = await loadKey({ keyFile: options.keyFile });

  if (command === 'inspect') {
    console.log(JSON.stringify(await inspectArtifact(artifactPath, key), null, 2));
    return;
  }
  if (command === 'verify') {
    const result = await verifyArtifact(artifactPath, key);
    console.log(JSON.stringify({ ok: true, artifactSha256: await hashFile(artifactPath), recordCount: result.recordCount, manifest: result.manifest }, null, 2));
    return;
  }
  if (command === 'decrypt') {
    if (!options.out) throw argumentError('decrypt requires --out <dump.sql>');
    console.log(JSON.stringify({ ok: true, ...await decryptArtifact(artifactPath, key, path.resolve(options.out)) }, null, 2));
    return;
  }
  if (command === 'restore') {
    const rawConnection = options.connection || process.env.FEATHER_BACKUP_CONNECTION;
    if (!rawConnection) throw argumentError('restore requires --connection <target> or FEATHER_BACKUP_CONNECTION');
    const parsed = parseConnectionString(rawConnection);
    console.error(`Restoring into ${JSON.stringify(safeConnectionSummary(parsed))}`);
    const result = await restoreArtifact(artifactPath, key, parsed.config);
    console.log(JSON.stringify({ ok: true, ...result }, null, 2));
  }
}

function parseArguments(argv) {
  if (argv[0] === '--help' || argv[0] === '-h') return { command: null, artifact: null, options: { help: true } };
  const command = argv[0];
  if (command && !['inspect', 'verify', 'decrypt', 'restore'].includes(command)) throw argumentError(`unknown command: ${command}`);
  const artifact = argv[1];
  const options = {};
  for (let index = 2; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--help' || flag === '-h') options.help = true;
    else if (flag === '--key-file' || flag === '--out' || flag === '--connection') {
      const name = { '--key-file': 'keyFile', '--out': 'out', '--connection': 'connection' }[flag];
      if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw argumentError(`${flag} requires a value`);
      if (options[name] != null) throw argumentError(`${flag} may only be provided once`);
      options[name] = argv[index + 1];
      index += 1;
    } else throw argumentError(`unknown option: ${flag}`);
  }
  if (command && !options.help && !artifact) throw argumentError(`${command} requires an artifact path`);
  return { command, artifact, options };
}

function printUsage(exitCode) {
  console.log(`Usage:
  feather-backup inspect <artifact> [--key-file <path>]
  feather-backup verify <artifact> [--key-file <path>]
  feather-backup decrypt <artifact> --out <dump.sql> [--key-file <path>]
  feather-backup restore <artifact> [--connection <target>] [--key-file <path>]

Use FEATHER_BACKUP_KEY instead of putting encryption keys on command lines.
Restore also accepts FEATHER_BACKUP_CONNECTION and refuses nonempty databases.`);
  if (exitCode) process.exitCode = exitCode;
}

function argumentError(message) {
  const error = new Error(message);
  error.code = 'ARGUMENT';
  return error;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[${error.code || 'ERROR'}] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { main, parseArguments };
