# feather-backup — Design & Implementation Plan

**Status:** Draft 1 — for review
**Date:** 2026-08-24
**Scope:** Standalone FiveM/RedM server resource. No Feather dependency; works on any server using `mysql_connection_string`.

---

## 1. Goals & non-goals

### Goals

1. Produce a **consistent, restorable** logical backup of the server's MySQL/MariaDB database without requiring privileges a shared-hosting customer doesn't have.
2. Work when `mysqldump` is **not installed** (the common case on Pterodactyl/panel containers).
3. Encrypt at rest before anything leaves the box (the dump contains player identifiers and possibly IPs).
4. Ship it off-box to durable storage — Cloudflare R2 primary, local always.
5. Make backup *failure* loud. The real-world failure mode is a job that silently stopped running weeks ago.
6. Verify as much as possible without a second database, and fully when one is available.

### Non-goals

- Physical/binary backups (xtrabackup, snapshots) — needs privileges and filesystem access we don't have.
- Point-in-time recovery via binlog — shared hosts don't expose it.
- Postgres/Mongo. MySQL and MariaDB only.
- Automated restore over live data. See §9.

### The privilege constraint

Everything below is designed for the worst realistic case: **one database, one user, `ALL PRIVILEGES` on that schema only, no `GRANT`, no global privileges, unknown server version.** Anything requiring more is optional and degrades gracefully with a warning, never a hard failure.

---

## 2. Resource layout

```
feather-backup/
  fxmanifest.lua
  README.md
  server/
    index.js            entry: scheduler, commands, exports
    config.js           convar reading + validation
    connection.js       connection-string parsing (§3)
    doctor.js           preflight diagnostics (§10)
    dump/
      detect.js         mysqldump probe + version-skew check
      native.js         child_process mysqldump path
      portable.js       pure-JS streaming dump
      format.js         statement writer + sentinel framing
    pipeline.js         gzip + aes-256-gcm stream assembly
    targets/
      local.js
      r2.js
      discord.js
    verify/
      integrity.js      tier 0
      manifest.js       tier 1
      restore.js        tier 2 (scratch DB)
    retention.js
    state.js            backup_state.json
```

**Build:** bundle to a single `dist/server.js` with esbuild, the way oxmysql does. FiveM does not run `npm install`, and bundling avoids shipping a `node_modules` tree.

**Dependencies:** `mysql2` (required), `aws4fetch` (~4 KB, for R2 SigV4 — far lighter than `@aws-sdk/client-s3`). Nothing else.

```lua
-- fxmanifest.lua
fx_version 'cerulean'
game 'common'
author 'DavFount'
version '0.1.0'

server_script 'dist/server.js'
```

Deliberately no `client_script`. Nothing here should exist on the client.

---

## 3. Consuming the connection string

### 3.1 Where it comes from

```js
const raw = GetConvar('backup_connection_string', '') || GetConvar('mysql_connection_string', '');
```

The override lets an owner point backups at a replica or use a second restricted user, without touching the main framework config.

**Read it with `set`, never `sets`.** `sets` replicates the convar to every connected client — that would broadcast the database password to the whole server. This belongs in the README in bold.

### 3.2 The three formats in the wild

Any parser has to handle all three, because oxmysql does and configs get copy-pasted for years.

**A. URI**
```
mysql://user:pass@host:3306/dbname?charset=utf8mb4
```

**B. Semicolon key/value** (legacy mysql-async format, still extremely common)
```
server=localhost;database=fivem;userid=root;password=;port=3306
```

**C. JSON**
```json
{"host":"localhost","user":"root","password":"","database":"fivem"}
```

### 3.3 Key aliases

Format B has no single canonical spelling. Normalize:

| Canonical | Accepted aliases |
|---|---|
| `host` | `server`, `hostname`, `data source`, `addr` |
| `user` | `userid`, `uid`, `username`, `user id` |
| `password` | `pwd`, `pass` |
| `database` | `db`, `initial catalog` |
| `port` | `port` |

Keys are case-insensitive and may contain spaces. Trim everything.

### 3.4 Parser sketch

```js
function parseConnectionString(raw) {
  const s = raw.trim();
  if (!s) throw new Error('no connection string configured');

  if (s.startsWith('{')) return normalize(JSON.parse(s));
  if (s.startsWith('mysql://') || s.startsWith('mariadb://')) {
    const u = new URL(s);
    return normalize({
      host: u.hostname,
      port: u.port || 3306,
      user: decodeURIComponent(u.username),
      password: decodeURIComponent(u.password),
      database: u.pathname.replace(/^\//, ''),
      ...Object.fromEntries(u.searchParams),
    });
  }

  const out = {};
  for (const pair of s.split(';')) {
    if (!pair.trim()) continue;
    const i = pair.indexOf('=');
    if (i === -1) continue;
    out[pair.slice(0, i).trim().toLowerCase()] = pair.slice(i + 1).trim();
  }
  return normalize(out);
}
```

`normalize()` maps aliases, coerces `port` to a number, defaults `charset` to `utf8mb4`, and **throws if `database` is absent** — a dump with no target schema is the single most dangerous misconfiguration here.

### 3.5 Connection policy

- **Own connection, never oxmysql's pool.** A dump can hold a connection for minutes; borrowing a pool slot starves gameplay queries.
- Single connection, not a pool. `connectionLimit` isn't relevant to a serial dump.
- `dateStrings: true` and a `typeCast` that leaves `BLOB`/`BINARY` as Buffers, so the escaper can hex them.
- `multipleStatements: false` on the dump connection. Only the *restore* connection (§9) enables it.

### 3.6 Never log it

One redaction helper, used everywhere config is printed:

```js
const redact = (c) => ({ ...c, password: c.password ? '***' : '(empty)' });
```

Applies to `doctor` output, Discord embeds, and error messages. An exception thrown by `mysql2` can contain the config object — catch and re-throw with a scrubbed message.

---

## 4. Dump engine

### 4.1 Path selection

On first run, probe:

1. Is `mysqldump` on `PATH`? (`spawn('mysqldump', ['--version'])`, 2s timeout.)
2. `SELECT VERSION()` on the live connection.
3. Compare families. **mysqldump 8.x against a MariaDB server produces subtly broken output** — if the client is MySQL 8 and the server reports MariaDB (or vice versa), refuse the native path and log why.

Result is cached in `backup_state.json` and re-probed on resource start.

Config: `backup_engine` = `auto` (default) | `native` | `portable`. Force `portable` if you want byte-identical output across every host, which is the sane default for a framework recommending this to strangers.

### 4.2 Native path flags

```
mysqldump
  --single-transaction      consistent InnoDB snapshot, no table locks
  --routines --triggers --events
  --hex-blob
  --default-character-set=utf8mb4
  --no-tablespaces          REQUIRED: since 8.0.21 tablespace info needs PROCESS,
                            which shared-hosting users do not have
  --skip-add-locks
  --set-gtid-purged=OFF     MySQL only; omit on MariaDB
```

`--no-tablespaces` is the flag whose absence causes the most "backups mysteriously stopped working" tickets. Include it unconditionally.

Credentials go via a temp `--defaults-extra-file` (mode `0600`, deleted in a `finally`), never `--password=` on the command line — that's visible in the process list.

### 4.3 Portable path

Streaming, constant memory, correct across engines.

**Preamble**
```sql
-- feather-backup 0.1.0 | <ISO timestamp> | server: <VERSION()>
SET NAMES utf8mb4;
SET @OLD_FK = @@FOREIGN_KEY_CHECKS; SET FOREIGN_KEY_CHECKS = 0;
SET @OLD_MODE = @@SQL_MODE; SET SQL_MODE = 'NO_AUTO_VALUE_ON_ZERO';
```

`NO_AUTO_VALUE_ON_ZERO` preserves a literal `0` in an AUTO_INCREMENT column, which otherwise silently becomes a new id on restore.

**Snapshot**
```sql
SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
START TRANSACTION WITH CONSISTENT SNAPSHOT;
```

All reads after this see one point in time — the equivalent of `--single-transaction`, without locking anything.

**Object order**

1. Base tables — `SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'`
2. Views — `Table_type = 'VIEW'`, emitted **after** all tables, since they reference them
3. Triggers — `SHOW TRIGGERS`
4. Routines — `SHOW PROCEDURE STATUS WHERE Db = ?` / `SHOW FUNCTION STATUS`, then `SHOW CREATE …`

Routines can fail on locked-down hosts. **Warn and continue; never abort the dump.** Record the skip in the manifest so verification doesn't expect them.

**Per-table**

```sql
SHOW CREATE TABLE `t`;
SHOW COLUMNS FROM `t`;
```

Then stream:

```js
for await (const row of conn.query({ sql: 'SELECT * FROM ??', values: [t] }).stream()) { … }
```

**Correctness details that are easy to get wrong:**

- **Generated columns must be excluded.** Filter `SHOW COLUMNS` for `Extra LIKE '%GENERATED%'` and omit them. An `INSERT` that supplies a value for a generated column fails outright.
- Therefore emit an **explicit column list**, not `INSERT INTO t VALUES (…)`. Also makes the dump resilient to column reordering.
- **Batch rows.** Multi-row `INSERT`, flushed at ~1 MB per statement. Well under the 16 MB `max_allowed_packet` default on MariaDB, and one to two orders of magnitude faster to restore than row-at-a-time.
- Escape with `mysql.escape()` — handles `NULL`, dates, and Buffers (as `0x…`) correctly.
- Zero dates (`0000-00-00`) survive because of `dateStrings: true` plus the `SQL_MODE` override.

**Statement framing.** Since we generate the dump, we control the format — so make it trivially splittable for verification and restore. Emit a sentinel between statements:

```sql
-- @@STMT@@
```

This removes any need for a SQL parser on the restore side (string literals, comments, and `DELIMITER` blocks around triggers all make naive splitting on `;` wrong). Native-path dumps don't have the sentinel, which is one reason tier-2 verification is only offered for portable dumps unless the `mysql` CLI is present.

**Epilogue**
```sql
SET FOREIGN_KEY_CHECKS = @OLD_FK;
SET SQL_MODE = @OLD_MODE;
-- @@MANIFEST@@ {json}
```

### 4.4 The manifest

Written as the final line of the dump *and* as a sidecar `.manifest.json`:

```json
{
  "version": 1,
  "resource": "feather-backup/0.1.0",
  "createdAt": "2026-08-24T03:00:00Z",
  "engine": "portable",
  "serverVersion": "10.11.6-MariaDB",
  "database": "s42_feather",
  "tables": { "inventory_items": { "rows": 184203, "bytes": 41284822 } },
  "views": ["v_active_chars"],
  "routines": { "skipped": true, "reason": "access denied" },
  "sha256": "…",
  "uncompressedBytes": 214880231
}
```

Row counts are recorded **as written**, not from `information_schema` (whose `TABLE_ROWS` is an estimate for InnoDB and routinely off by 20%). This is what tier-1 verification checks against.

---

## 5. Pipeline: compress, then encrypt

Order matters — encrypted bytes don't compress.

```js
const iv = crypto.randomBytes(12);
const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);

writer.pipe(zlib.createGzip({ level: 6 })).pipe(cipher).pipe(out);
// on 'finish': tag = cipher.getAuthTag()
```

**File format** — `.sql.gz.enc`:

```
magic   8 bytes   "FTHRBAK1"
version 1 byte    0x01
iv      12 bytes
tag     16 bytes  (written back into the header after finalize)
body    n bytes   gzip(sql) encrypted with aes-256-gcm
```

Header is fixed-length, so the tag is patched in with a positional write once the stream finishes. Keeps everything in one file — no sidecar to lose.

**Key handling**

- `backup_encryption_key`: 64 hex characters (32 bytes). `backup keygen` prints a fresh one.
- Validate at startup: wrong length or non-hex is a hard startup failure, not a runtime surprise at 3am.
- **If no key is set:** allow local-only backups with a loud warning every run; **refuse all remote uploads.** Shipping unencrypted player identifiers to third-party storage should take a deliberate act, and there isn't one available.
- Losing the key means losing the backups. Say so in the README, twice.

---

## 6. Targets

Uniform interface so adding one is small:

```js
{
  name: 'r2',
  async put(readable, key, meta) {},
  async list(prefix) {},          // -> [{ key, size, modified }]
  async get(key) {},              // -> Readable
  async remove(key) {},
  async healthcheck() {}          // used by `backup doctor`
}
```

### 6.1 `local` — always enabled

- `backup_dir`, defaulting to `<resource>/../../db-backups`.
- **Never write inside the resource folder.** Panels re-sync or wipe `resources/` on deploy, and resource restarts are routine.
- Build the path from `GetResourcePath(GetCurrentResourceName())` — `process.cwd()` is the server root, not the resource.
- Free-space check before starting: estimate from `SUM(data_length + index_length)` in `information_schema.tables`, require 1.5× that free, abort with a clear message otherwise.

### 6.2 `r2` — Cloudflare R2

Free tier: **10 GB storage, 1M Class A / 10M Class B ops per month, and zero egress.** That last one is the reason to prefer it — restoring a 5 GB backup costs nothing.

**Default: direct S3 API via `aws4fetch`.**

```js
import { AwsClient } from 'aws4fetch';

const client = new AwsClient({
  accessKeyId: GetConvar('backup_r2_access_key_id', ''),
  secretAccessKey: GetConvar('backup_r2_secret_access_key', ''),
  service: 's3',
  region: 'auto',
});

await client.fetch(`https://${accountId}.r2.cloudflarestorage.com/${bucket}/${key}`, {
  method: 'PUT',
  body: fs.createReadStream(file),
  duplex: 'half',
  headers: { 'content-length': String(size) },
});
```

`duplex: 'half'` is required to stream a request body with `fetch`. `fetch` is global on Node 18+; recent FiveM artifacts run Node 22, older ones Node 16 — feature-detect and fall back to `https.request`.

**Alternative: Worker proxy.** For owners who'd rather hand out a rotatable bearer token than S3 keys:

```js
export default {
  async fetch(req, env) {
    if (req.headers.get('authorization') !== `Bearer ${env.TOKEN}`)
      return new Response('unauthorized', { status: 401 });
    await env.BUCKET.put(new URL(req.url).pathname.slice(1), req.body);
    return new Response('ok');
  }
};
```

Free tier covers 100k requests/day. Selected with `backup_r2_mode = s3 | worker`.

**Key layout**
```
{serverId}/{YYYY}/{MM}/{YYYY-MM-DDTHH-mm-ssZ}.sql.gz.enc
{serverId}/{YYYY}/{MM}/{YYYY-MM-DDTHH-mm-ssZ}.manifest.json
```

`serverId` from `backup_server_id`, so several servers can share one bucket.

**Limits:** single `PUT` caps at 5 GiB; beyond that needs multipart upload — out of scope for v1, but the size check should refuse with a clear message rather than a truncated object.

**Retention can be delegated** to an R2 lifecycle rule on the bucket, which is more reliable than client-side pruning. Offer both.

### 6.3 `discord` — notification, not storage

Webhook POST after every run. Embed with color coding: green success, amber degraded (e.g. routines skipped), red failure.

```
✅ Backup complete — s42_feather
   47.2 MB · 12.4s · 31 tables · 184,203 rows
   → r2://backups/s42/2026/08/2026-08-24T03-00-00Z.sql.gz.enc
```

**Optionally attach the file when it fits** the server's boost tier limit (10 MB unboosted / 50 MB L2 / 100 MB L3 — the *server's* tier, not anyone's Nitro). Off by default, and worth being honest in the README about why it isn't the primary target:

- CDN attachment URLs expire after ~24h (signed `ex`/`is`/`hm` params), so a stored link is not a stored backup.
- Using the API as general file storage is against Discord's ToS.

Discord's job here is telling you the backup happened. R2's job is having it.

### 6.4 `healthchecks` — dead man's switch

Optional `GET` to a healthchecks.io ping URL on success. Free tier, and it solves the failure mode a webhook can't: it alerts when backups **stop**, rather than when they fail. A Discord channel that's gone quiet doesn't page anyone.

---

## 7. Retention

Grandfather-father-son, applied per target:

| Class | Default kept |
|---|---|
| Hourly | 6 |
| Daily | 7 |
| Weekly | 4 |
| Monthly | 6 |

Plus hard caps: `backup_local_max_bytes` and `backup_local_max_files`.

Rules:
- **Never prune the most recent successful backup**, regardless of policy.
- Never prune a backup that has not been confirmed uploaded, if a remote target is configured.
- Pruning is by manifest, not by filename parsing — an orphaned file with no manifest is reported, not deleted.

---

## 8. Scheduling & concurrency

- `backup_interval_minutes` (default 360), optional `backup_at_hours` for fixed wall-clock times.
- `backup_on_start` (default false) — useful, but a restart loop shouldn't dump the DB ten times.
- Small random jitter (0–120s) so a hundred servers don't hit R2 on the same second.
- **In-progress lock** in `backup_state.json` with a pid and timestamp. A stale lock older than `backup_timeout_minutes` is cleared with a warning.
- `backup_skip_if_players_above` (default off). Consistent-snapshot dumps don't lock, so this is about I/O, not correctness.
- `backup_row_batch_delay_ms` (default 0) — yields between batches on servers where dump I/O measurably affects tick time.

**Note on long snapshots:** a multi-minute `REPEATABLE READ` transaction holds undo log history, which on a very large, very busy database causes purge lag. Fine at RedM scale; worth a README paragraph so nobody's surprised on a 50 GB database.

---

## 9. Verification

This is where your instinct is right and also slightly pessimistic — **most of what's worth checking needs no second database.**

### Tier 0 — Artifact integrity (always, every run, ~seconds)

Stream the finished file back through decrypt → gunzip → discard.

Catches: truncation, disk corruption, a wrong or rotated encryption key, an interrupted upload. The GCM auth tag and the gzip CRC together make this a genuinely strong check — if it passes, the bytes are exactly what was written.

Run against the **local** copy and, on a schedule, against the **remote** copy by ranged-fetching it back (R2 egress is free, so this costs nothing).

### Tier 1 — Manifest consistency (always, every run, ~milliseconds)

- Every table in `SHOW FULL TABLES` has a `CREATE` in the dump.
- Rows written per table equal rows read per table.
- SHA-256 of the plaintext matches the manifest.
- No table has 0 rows where the previous manifest had > 0 — the "something wiped it and we faithfully backed up the wipe" alarm. This one has caught real incidents.

Together, tiers 0 and 1 answer "is this file complete and does it contain what we think it does" without touching a second database.

### Tier 2 — Full restore verification (opt-in, needs a scratch DB)

**Can hosted platforms give you a second database?** Depends on the panel:

| Panel | Additional databases |
|---|---|
| cPanel | Yes — usually generous or unlimited per plan |
| Pterodactyl | Configurable per server; often 1–2, sometimes 0 spare |
| Plesk / DirectAdmin | Usually yes |

So: make it opt-in and explicit. `backup_verify_connection_string` — if the owner can create a scratch database, they paste its connection string and get real verification. If not, tiers 0 and 1 still run and the README is honest that a manual restore test is on them.

**Procedure**

1. Refuse to start if the scratch database name or host+db pair **matches the live one**. Non-negotiable guard.
2. Refuse if the scratch DB is non-empty unless `backup_verify_allow_nonempty` is set.
3. Decrypt → gunzip → split on the `-- @@STMT@@` sentinel → execute serially against the scratch connection.
4. Per table, compare `COUNT(*)` against the manifest.
5. Where available, compare `CHECKSUM TABLE` between live and scratch. Caveat: not guaranteed stable across engine versions, so treat a mismatch as a warning and a match as a strong pass.
6. Spot-check: `SELECT * FROM t ORDER BY <pk> LIMIT 5` on both, deep-compare.
7. Drop everything in the scratch DB, leaving it clean.

**Frequency:** every Nth backup, `backup_verify_every` (default 7 — roughly weekly). A full restore is the most expensive thing this resource does.

**Availability:** tier 2 requires either a portable-path dump (sentinel framing) or the `mysql` CLI on `PATH` for a native dump. `doctor` reports which.

Result goes to Discord with counts, and to `backup_state.json` as `lastVerifiedAt`.

### Restore to live

**Not shipped as an automated command in v1.** The README documents the manual procedure, and the resource provides `backup decrypt <file>` to produce a plain `.sql` for the owner to load however they normally would.

If it's added later: console-only, refuse with players connected, require a confirmation token echoed from a warning line. Nothing that can be triggered from in-game chat.

---

## 10. Commands, exports, permissions

| Command | Where | Description |
|---|---|---|
| `backup doctor` | console | Preflight — see below |
| `backup now [reason]` | console + ACE | Run immediately |
| `backup list [target]` | console + ACE | List backups with size/age/verify status |
| `backup verify [file]` | console | Force tier 0–2 on a specific file |
| `backup decrypt <file> <out>` | console | Produce plaintext `.sql` |
| `backup keygen` | console | Print a fresh 32-byte hex key |
| `backup state` | console | Dump `backup_state.json` |

ACE: `add_ace group.admin backup.run allow`, `backup.list`, `backup.verify`.

**Export** for other resources — e.g. run a backup before a schema migration:

```lua
local ok, path = exports['feather-backup']:RunBackup('pre-migration'):await()
```

### `backup doctor`

The single highest-value UX feature, given the hosting landscape. One command that reports:

- Connection string parses; which format was detected; redacted config
- DB reachable; `SELECT VERSION()`; MySQL vs MariaDB
- Feature probes relevant to the dump (JSON type, generated columns, `CHECKSUM TABLE`)
- Effective privileges via `SHOW GRANTS` — flags if the user has `DROP` and suggests a restricted user where the panel allows one
- `mysqldump` present? version? family match?
- `backup_dir` exists and is writable; free space vs estimated dump size
- Encryption key present and valid length
- R2 credentials: round-trip a 1-byte test object and delete it
- Discord webhook: reachable
- Scratch DB configured, reachable, empty, and **not** the live DB
- Estimated dump size and duration from `information_schema`

Every line is `OK` / `WARN` / `FAIL` with a one-sentence remedy. This is what an owner runs when a reseller has done something exotic.

---

## 11. Configuration reference

```cfg
## Connection ------------------------------------------------------------
set backup_connection_string ""          # optional; falls back to mysql_connection_string

## Engine ---------------------------------------------------------------
set backup_engine "auto"                 # auto | native | portable
set backup_server_id "server-01"

## Schedule -------------------------------------------------------------
set backup_interval_minutes 360
set backup_on_start false
set backup_timeout_minutes 60
set backup_row_batch_delay_ms 0

## Local ----------------------------------------------------------------
set backup_dir ""                        # default: <server root>/db-backups
set backup_local_max_files 30
set backup_local_max_bytes 5368709120

## Encryption -----------------------------------------------------------
set backup_encryption_key ""             # 64 hex chars; `backup keygen`

## Cloudflare R2 --------------------------------------------------------
set backup_r2_enabled false
set backup_r2_mode "s3"                  # s3 | worker
set backup_r2_account_id ""
set backup_r2_bucket ""
set backup_r2_access_key_id ""
set backup_r2_secret_access_key ""
set backup_r2_worker_url ""
set backup_r2_worker_token ""

## Discord --------------------------------------------------------------
set backup_discord_webhook ""
set backup_discord_attach false
set backup_discord_mention ""            # e.g. <@&roleid> on failure

## Healthchecks ---------------------------------------------------------
set backup_healthcheck_url ""

## Verification ---------------------------------------------------------
set backup_verify_every 7
set backup_verify_connection_string ""   # scratch DB; enables tier 2
set backup_verify_allow_nonempty false
```

**Every one of these uses `set`, not `sets`.** Repeat in the README.

---

## 12. Failure handling

- **Upload retry** with exponential backoff (3 attempts, 2s/8s/32s).
- **Never delete the local copy** until a configured remote target confirms. A failed upload is queued and retried on the next cycle.
- **Partial dump** → write to `.partial`, rename atomically on success. A crashed run leaves a `.partial` that's cleaned up at startup, never a truncated file that looks valid.
- **Disk full** → detected up front by the space check, not by a write failing at 80%.
- **Unhandled rejections** → a top-level handler; an unhandled rejection can take the resource down, and a backup job that silently died is exactly the thing this resource exists to prevent.
- Every failure path posts to Discord and skips the healthcheck ping, so both alarms fire.

---

## 13. Testing

Fixture database covering the cases that break naive dumpers:

- Generated / virtual columns
- `JSON` columns (native on MySQL, `LONGTEXT` alias on MariaDB)
- `BLOB` / `VARBINARY` with real binary content
- utf8mb4 4-byte characters (emoji) and mixed collations
- `NULL` vs empty string vs `0`
- Zero dates `0000-00-00 00:00:00`
- Foreign key cycles between two tables
- A view depending on two tables
- A trigger and a stored procedure
- A table with 500k rows for batching/memory behaviour
- A table named with a reserved word, and a column named `order`

**Matrix:** MySQL 8.0, MySQL 8.4, MariaDB 10.6, MariaDB 11.x. Round-trip each: dump → restore to scratch → compare counts and checksums.

---

## 14. Milestones

| Phase | Contents |
|---|---|
| 1 | Connection parsing, portable dump, local target, `backup doctor`, `backup now` |
| 2 | Compression + encryption pipeline, retention, state file |
| 3 | R2 target (s3 mode), Discord notifications, healthchecks |
| 4 | Tier 0 + tier 1 verification |
| 5 | Tier 2 scratch-DB verification, `backup verify` |
| 6 | Native mysqldump path, R2 worker mode, exports, README |

Phase 1 alone is already useful and is roughly a weekend. Phases 1–3 are the point at which it's worth recommending to other server owners.

---

## 15. Open questions

1. **Bundle or vendor `mysql2`?** Bundling is cleaner but means the resource carries its own copy alongside oxmysql's. ~1.5 MB. Probably fine.
2. **Should this ship inside Feather or standalone?** Standalone is more useful to the wider community and has no Feather coupling. Recommend standalone, listed in Feather's docs.
3. **Databases over 10 GB** exceed R2's free tier. Add a size warning and a documented paid path, or support a `sftp` target for owners with a VPS?
4. **Multipart upload** for objects > 5 GiB — defer, but decide whether v1 refuses or truncates. (It must refuse.)
5. **Node version floor.** Does the project require Node 18+ artifacts, or carry an `https.request` fallback for Node 16? Fallback is ~40 lines.
