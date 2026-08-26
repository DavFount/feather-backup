/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const fs = require('node:fs/promises');
const { verifyArtifact, hashFile } = require('../artifact/verify');

async function verifyRemoteArtifact({ r2Target, objectKey, destination, expectedBytes, expectedSha256, key }) {
  try {
    await r2Target.downloadToFile({ objectKey, destination, expectedBytes, expectedSha256 });
    const actualSha256 = await hashFile(destination);
    if (actualSha256 !== expectedSha256) {
      const error = new Error('downloaded artifact SHA-256 does not match the uploaded artifact');
      error.code = 'REMOTE_MISMATCH';
      throw error;
    }
    const verification = await verifyArtifact(destination, key);
    return { ...verification, artifactSha256: actualSha256 };
  } finally {
    await fs.unlink(destination).catch(() => {});
  }
}

module.exports = { verifyRemoteArtifact };
