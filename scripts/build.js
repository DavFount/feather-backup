'use strict';

const fs = require('node:fs/promises');
const esbuild = require('esbuild');

async function main() {
  const output = 'dist/server.js';
  await esbuild.build({
    entryPoints: ['server/index.js'],
    bundle: true,
    platform: 'node',
    target: 'node22',
    outfile: output,
  });
  const bundled = await fs.readFile(output, 'utf8');
  await fs.writeFile(output, bundled.replace(/[ \t]+$/gm, ''));
  const stats = await fs.stat(output);
  console.log(`Built ${output} (${stats.size} bytes)`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
