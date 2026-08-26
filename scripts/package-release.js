/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const RELEASE_ROOT = path.join(ROOT, 'release');
const PACKAGE_ROOT = path.join(RELEASE_ROOT, 'feather-backup');
const FILES = [
  'fxmanifest.lua',
  'package.json',
  'package-lock.json',
  'LICENSE',
  'THIRD_PARTY_NOTICES.txt',
  'README.md',
  'INSTALL.md',
  'RECOVERY.md',
  'RELEASE-CHECKLIST.md',
  'COMPATIBILITY.md',
  'DB-BACKUP-PLAN.md',
];
const DIRECTORIES = ['dist', 'cli', 'server', 'scripts', 'test'];

async function main() {
  const packageJson = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
  const manifest = await fs.readFile(path.join(ROOT, 'fxmanifest.lua'), 'utf8');
  const serverEntry = await fs.readFile(path.join(ROOT, 'server', 'index.js'), 'utf8');
  const manifestVersion = manifest.match(/^version\s+['"]([^'"]+)['"]\s*$/m)?.[1];
  const runtimeVersion = serverEntry.match(/^const RESOURCE_VERSION = ['"]([^'"]+)['"];\s*$/m)?.[1];
  if (manifestVersion !== packageJson.version || runtimeVersion !== packageJson.version) {
    throw new Error(`version mismatch: package.json=${packageJson.version}, fxmanifest.lua=${manifestVersion || 'missing'}, runtime=${runtimeVersion || 'missing'}`);
  }
  await fs.rm(RELEASE_ROOT, { recursive: true, force: true });
  await fs.mkdir(PACKAGE_ROOT, { recursive: true });
  for (const file of FILES) await fs.copyFile(path.join(ROOT, file), path.join(PACKAGE_ROOT, file));
  for (const directory of DIRECTORIES) {
    await fs.cp(path.join(ROOT, directory), path.join(PACKAGE_ROOT, directory), { recursive: true });
  }
  const included = [];
  await walk(PACKAGE_ROOT, included);
  await fs.writeFile(path.join(RELEASE_ROOT, 'MANIFEST.txt'), `${included.sort().join('\r\n')}\r\n`, 'utf8');
  console.log(`Staged feather-backup ${packageJson.version} with ${included.length} files in ${PACKAGE_ROOT}`);
}

async function walk(directory, included) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) await walk(absolute, included);
    else included.push(path.relative(RELEASE_ROOT, absolute).replaceAll(path.sep, '/'));
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
