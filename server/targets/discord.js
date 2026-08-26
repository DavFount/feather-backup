/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

const COLORS = { SUCCESS: 0x2ecc71, DEGRADED: 0xf1c40f, FAILED: 0xe74c3c };

async function notifyDiscord(config, result) {
  if (!config.webhook) return { enabled: false };
  const failed = result.status === 'FAILED';
  const payload = {
    content: failed ? config.failureMention : '',
    allowed_mentions: failed && config.failureMention
      ? { parse: [], roles: [config.failureMention.slice(3, -1)] }
      : { parse: [] },
    embeds: [{
      title: `${icon(result.status)} feather-backup: ${result.status}`,
      color: COLORS[result.status] || COLORS.FAILED,
      timestamp: new Date().toISOString(),
      fields: fields(result),
      footer: { text: `Job ${result.jobId || 'unknown'}` },
    }],
  };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(config.webhook, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`Discord webhook returned HTTP ${response.status}`);
    return { enabled: true, ok: true };
  } finally {
    clearTimeout(timeout);
  }
}

function fields(result) {
  const values = [
    ['Reason', result.reason || 'unspecified'],
    ['Duration', result.durationMs == null ? 'n/a' : `${result.durationMs} ms`],
    ['Artifact', result.bytes == null ? 'not created' : `${result.bytes} bytes`],
    ['Tables / rows', result.tables == null ? 'n/a' : `${result.tables} / ${result.rows}`],
    ['Local', result.localStatus || 'n/a'],
    ['R2', result.remoteStatus || 'disabled'],
    ['Remote verification', result.remoteVerificationStatus || 'not run'],
    ['Restore verification', result.restoreStatus || 'not run'],
  ];
  if (result.error?.message) values.push(['Error', result.error.message.slice(0, 1000)]);
  return values.map(([name, value]) => ({ name, value: String(value).slice(0, 1024), inline: true }));
}

function icon(status) {
  if (status === 'SUCCESS') return '✅';
  if (status === 'DEGRADED') return '⚠️';
  return '❌';
}

module.exports = { notifyDiscord, fields };
