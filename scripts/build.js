/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const esbuild = require('esbuild');

const ROOT = path.resolve(__dirname, '..');
const LICENSE_NOTICE = 'This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/.';

async function main() {
  const output = 'dist/server.js';
  const result = await esbuild.build({
    entryPoints: ['server/index.js'],
    bundle: true,
    platform: 'node',
    format: 'iife',
    target: 'node22',
    outfile: output,
    banner: { js: `/* ${LICENSE_NOTICE} */` },
    metafile: true,
  });
  const bundled = await fs.readFile(output, 'utf8');
  const normalized = bundled
    .replace(/[ \t]+$/gm, '')
    .replace(/\r?\n/g, '\r\n');
  await fs.writeFile(output, normalized);
  await writeThirdPartyNotices(result.metafile);
  const stats = await fs.stat(output);
  console.log(`Built ${output} (${stats.size} bytes)`);
}

async function writeThirdPartyNotices(metafile) {
  const packageDirectories = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const normalized = input.replaceAll('\\', '/');
    const marker = 'node_modules/';
    const index = normalized.lastIndexOf(marker);
    if (index === -1) continue;
    const remainder = normalized.slice(index + marker.length).split('/');
    const length = remainder[0].startsWith('@') ? 2 : 1;
    packageDirectories.add(path.resolve(normalized.slice(0, index + marker.length), ...remainder.slice(0, length)));
  }

  const packages = [];
  for (const directory of packageDirectories) {
    const metadata = JSON.parse(await fs.readFile(path.join(directory, 'package.json'), 'utf8'));
    const names = (await fs.readdir(directory)).filter((name) => /^(licen[cs]e|copying|notice)(\..*)?$/i.test(name)).sort();
    const documents = [];
    for (const name of names) {
      documents.push({ name, text: (await fs.readFile(path.join(directory, name), 'utf8')).trim() });
    }
    if (!documents.some((document) => /^(licen[cs]e|copying)/i.test(document.name))) {
      if (metadata.license !== 'Apache-2.0') throw new Error(`bundled package ${metadata.name} has no license file`);
      documents.unshift({
        name: 'LICENSE (shared Apache-2.0 text)',
        text: (await fs.readFile(path.join(ROOT, 'node_modules', '@aws-sdk', 'client-s3', 'LICENSE'), 'utf8')).trim(),
      });
    }
    packages.push({ name: metadata.name, version: metadata.version, license: metadata.license || 'SEE INCLUDED TEXT', documents });
  }
  packages.sort((left, right) => left.name.localeCompare(right.name));

  const lines = [
    'feather-backup third-party notices',
    '==================================',
    '',
    'The production bundle contains the packages listed below. feather-backup itself is licensed under MPL-2.0; see LICENSE.',
    '',
  ];
  for (const item of packages) {
    lines.push('='.repeat(80), `${item.name} ${item.version} (${item.license})`, '='.repeat(80), '');
    for (const document of item.documents) lines.push(`--- ${document.name} ---`, '', document.text, '');
  }
  await fs.writeFile('THIRD_PARTY_NOTICES.txt', `${lines.join('\r\n')}\r\n`, 'utf8');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
