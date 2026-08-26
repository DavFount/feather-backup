'use strict';

const fs = require('node:fs/promises');
const esbuild = require('esbuild');

async function main() {
  const output = 'dist/server.js';
  await esbuild.build({
    entryPoints: ['server/index.js'],
    bundle: true,
    platform: 'node',
    format: 'iife',
    target: 'node22',
    outfile: output,
  });
  const bundled = await fs.readFile(output, 'utf8');
  const normalized = bundled
    .replace(/[ \t]+$/gm, '')
    .replace(/\r?\n/g, '\r\n');
  await fs.writeFile(output, normalized);
  const stats = await fs.stat(output);
  console.log(`Built ${output} (${stats.size} bytes)`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
