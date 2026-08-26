/* This Source Code Form is subject to the terms of the Mozilla Public License, v. 2.0. If a copy of the MPL was not distributed with this file, You can obtain one at https://mozilla.org/MPL/2.0/. */

'use strict';

async function pingHealthcheck(baseUrl, status, details = '') {
  if (!baseUrl) return { enabled: false };
  const url = statusUrl(baseUrl, status);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(url, {
      method: details ? 'POST' : 'GET',
      body: details ? details.slice(0, 10000) : undefined,
      headers: details ? { 'content-type': 'text/plain; charset=utf-8' } : undefined,
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`healthcheck returned HTTP ${response.status}`);
    return { enabled: true, ok: true };
  } finally {
    clearTimeout(timeout);
  }
}

function statusUrl(baseUrl, status) {
  const url = new URL(baseUrl);
  if (status === 'start' || status === 'fail') url.pathname = `${url.pathname.replace(/\/$/, '')}/${status}`;
  return url.toString();
}

module.exports = { pingHealthcheck, statusUrl };

