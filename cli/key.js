/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const fs = require('node:fs/promises');
const readline = require('node:readline');

async function loadKey({ keyFile, environment = process.env, input = process.stdin, output = process.stderr }) {
  let value;
  if (keyFile) value = await fs.readFile(keyFile, 'utf8');
  else if (environment.FEATHER_BACKUP_KEY) value = environment.FEATHER_BACKUP_KEY;
  else value = await promptHidden('Encryption key: ', input, output);
  const normalized = String(value).trim();
  if (!/^[a-f0-9]{64}$/i.test(normalized)) throw cliError('KEY_INVALID', 'encryption key must contain exactly 64 hexadecimal characters');
  return Buffer.from(normalized, 'hex');
}

async function promptHidden(prompt, input, output) {
  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== 'function') {
    throw cliError('KEY_REQUIRED', 'set FEATHER_BACKUP_KEY or provide --key-file when no interactive terminal is available');
  }
  output.write(prompt);
  readline.emitKeypressEvents(input);
  const wasRaw = Boolean(input.isRaw);
  input.setRawMode(true);
  input.resume();
  let value = '';
  try {
    return await new Promise((resolve, reject) => {
      const onKeypress = (character, key = {}) => {
        if (key.ctrl && key.name === 'c') {
          cleanup();
          reject(cliError('CANCELLED', 'cancelled'));
        } else if (key.name === 'return' || key.name === 'enter') {
          cleanup();
          output.write('\n');
          resolve(value);
        } else if (key.name === 'backspace') {
          if (value.length) {
            value = value.slice(0, -1);
            output.write('\b \b');
          }
        } else if (character && !key.ctrl && !key.meta) {
          value += character;
          output.write('*');
        }
      };
      const cleanup = () => input.off('keypress', onKeypress);
      input.on('keypress', onKeypress);
    });
  } finally {
    input.setRawMode(wasRaw);
    input.pause();
  }
}

function cliError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

module.exports = { loadKey, promptHidden };
