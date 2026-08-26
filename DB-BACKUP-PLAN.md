# feather-backup — Design and Implementation Plan

**Status:** Implemented release candidate — Linux FXServer and independent recovery walkthrough pending

**Date:** 2026-08-26

**Scope:** Standalone Cfx.re server resource for FiveM and RedM. No gameplay-framework dependency. MySQL and MariaDB only.

---

## 1. Product definition

`feather-backup` is a server-only Cfx.re resource that creates encrypted logical backups of a FiveM or RedM server database and sends them to durable off-box storage.

It is framework-agnostic, not environment-agnostic. It does not depend on Feather, VORP, RedEM, QBCore, ESX, or another gameplay framework, but it requires FXServer Node.js 22, a reachable MySQL/MariaDB database, schema read access, and outbound HTTPS for remote storage.

### Goals

1. Produce a logical backup whose consistency level is detected and reported honestly.
2. Work without `mysqldump`, shell access, or global database privileges.
3. Keep memory bounded while dumping large tables.
4. Encrypt backup contents before remote upload.
5. Keep a durable off-box copy, with Cloudflare R2 as the first target.
6. Make failures and missed schedules visible.
7. Verify artifact integrity on every run and support real restore tests with a scratch database.
8. Provide useful diagnostics on restrictive game-hosting panels.

### Non-goals for v1

- Physical backups, snapshots, xtrabackup, or binlog/PITR.
- PostgreSQL, SQLite, or MongoDB.
- Automated restore over live production data.
- Automatic use of `mysqldump`.
- Stable support for views, triggers, routines, or events.
- Arbitrary filesystem writes outside the Cfx resource sandbox.
- Claiming consistency for nontransactional tables or concurrent schema changes.

---

## 2. Trust model and guarantees

Every job reports one outcome:

| Result | Meaning |
|---|---|
| `SUCCESS` | All selected objects were captured, the schema stayed stable, all tables were transactional, artifact checks passed, and every required target succeeded. |
| `DEGRADED` | A usable artifact was created, but a declared limitation applies or a non-required target failed. |
| `FAILED` | No completed artifact from this run should be trusted. |

Verification terms are deliberately separate:

- **Artifact verified:** encrypted bytes authenticate, decompress, and parse completely.
- **Manifest verified:** captured content agrees with dump-time facts.
- **Restore verified:** the artifact was restored into a scratch database and compared with dump-time facts.

### Consistency boundary

`START TRANSACTION WITH CONSISTENT SNAPSHOT` provides a consistent data snapshot for transactional tables such as InnoDB. It does not make MyISAM consistent and does not freeze DDL.

Before dumping, record table names, storage engines, `SHOW CREATE TABLE`, column metadata, and a deterministic schema fingerprint. Capture them again after the dump using a fresh connection. A changed fingerprint fails the job. A nontransactional table makes the job `DEGRADED`, or fails before dumping when strict mode is enabled.

---

## 3. Cfx.re constraints

### Manifest

```lua
fx_version 'cerulean'
game 'common'
node_version '22'

author 'DavFount'
description 'Standalone encrypted MySQL/MariaDB backups for FiveM and RedM'
version '0.1.0'

server_only 'yes'
server_script 'dist/server.js'
```

There is no client script and no network event accepting a backup path, SQL, key, or restore instruction.

### Filesystem

Cfx blocks writes outside resource directories and rejects `..` traversal. The default staging directory is therefore:

```text
@feather-backup/backups/
```

This is staging, not durable storage. Replacing the resource may remove it.

Owners may create a separate `feather-backup-data` resource and grant:

```cfg
add_filesystem_permission feather-backup write feather-backup-data
set backup_staging_resource "feather-backup-data"
```

Only the resource itself or the explicitly named staging resource may be written. Arbitrary absolute paths are unsupported in v1.

### Child processes

Portable mode uses no child process. Native `mysqldump` is deferred. If later added, it requires an explicit opt-in plus:

```cfg
add_unsafe_child_process_permission "feather-backup"
```

An `auto` mode must never silently opt into unsafe process access.

Node callbacks run off the Cfx main thread. Calls to Cfx natives from database, filesystem, stream, or HTTP callbacks must be scheduled with `setImmediate`.

---

## 4. Layout and build

```text
feather-backup/
  fxmanifest.lua
  package.json
  README.md
  server/
    index.js
    config.js
    connection-string.js
    doctor.js
    scheduler.js
    job.js
    state.js
    security.js
    dump/{schema,portable,encode-value,statement-writer}.js
    artifact/{format,create,inspect}.js
    targets/{staging,r2,discord,healthchecks}.js
    verify/{artifact,manifest,restore}.js
    retention.js
  cli/{index,decrypt,inspect,restore}.js
  test/{unit,integration,fixtures}/
  dist/server.js
```

Bundle the resource into one Node 22 file with esbuild. Build the companion CLI separately. Do not rely on `npm install` on the game server.

Phase 0 must prove that `mysql2`, filesystem staging, stream pipelines, and the selected R2 client work inside FXServer Node 22 before full implementation.

---

## 5. Configuration and secrets

### Database connection

```js
const raw = GetConvar('backup_connection_string', '')
  || GetConvar('mysql_connection_string', '');
```

Support MySQL/MariaDB URIs, legacy semicolon key/value strings, and JSON objects. The parser must decode URI components, support IPv4/IPv6 and supported sockets, normalize documented aliases, validate database/host/user/port, reject contradictory security options, and never include the original value in errors.

Use one dedicated connection per backup, never the gameplay pool. Required options include:

- `dateStrings: true` for all temporal types;
- `supportBigNumbers: true`;
- `bigNumberStrings: true`;
- `multipleStatements: false`;
- explicit TLS policy; and
- binary/precision-preserving type handling.

### Secret handling

`set` prevents client replication but does not inherently hide a convar from other server resources. Documentation must recommend Cfx convar permissions for the database override, encryption key, R2 secrets, Worker tokens, and Discord webhook.

Diagnostics construct allowlisted safe objects. They never clone configuration and redact known fields afterward. No command, state file, notification, or exception may contain secrets.

```cfg
set backup_server_id "server-01"
set backup_encryption_key "" # exactly 64 hex characters
```

Without a valid key, `backup doctor` works but backup jobs fail. v1 never creates unencrypted artifacts. `backup keygen` prints only to the server console. Documentation must emphasize that losing the key makes old artifacts unrecoverable.

---

## 6. Portable dump

### Stable v1 scope

The stable format contains base-table definitions, base-table rows, required session settings, and a dump-time manifest.

Views, triggers, routines, and events are deferred until dependency ordering, cross-version restore, and `DEFINER` normalization pass the database matrix. Experimental support must be opt-in and marks jobs `DEGRADED`.

### Capture sequence

1. Connect and record server capabilities.
2. Enumerate base tables and engines.
3. Capture table DDL and column metadata.
4. Compute `schemaFingerprintBefore`.
5. Enforce the nontransactional-table policy.
6. Begin a repeatable-read consistent snapshot.
7. Stream tables serially over that connection.
8. Commit the read transaction.
9. Re-capture schema metadata using a fresh connection.
10. Fail if the fingerprint changed.
11. Finalize the manifest and artifact.

### Framing

The plaintext is a sequence of length-framed records, not SQL split by semicolons or magic comments:

```text
FTHRSTMT1 <decimal-byte-length>\n
<exact UTF-8 record bytes>
```

The first record is format metadata, middle records are SQL statements, and the final record is the manifest. A companion CLI can export readable `.sql`.

### Data rules

For each table:

- exclude virtual and stored generated columns;
- emit explicit quoted column lists;
- stream rows without buffering the full result;
- batch multi-row inserts by encoded byte count, default 512 KiB;
- record emitted row count and bytes; and
- update a streaming table-content digest.

Explicit encoders and tests are required for nulls, empty strings, signed/unsigned `BIGINT`, `DECIMAL`, `BIT`, binary types, JSON, temporal values and zero dates, utf8mb4, geometry, enum, and set. Binary values use hex literals. Numeric strings are unquoted only when source type plus strict validation prove lossless emission.

Schema fingerprints include table names, normalized DDL, relevant column metadata, and engines. A mismatch leaves only a diagnostic `.partial` file, removed at startup unless debug preservation is enabled.

---

## 7. Manifest and hashes

The manifest cannot contain a hash of bytes that include itself. Hash domains are explicit:

```json
{
  "formatVersion": 1,
  "resourceVersion": "0.1.0",
  "createdAt": "2026-08-26T07:00:00.000Z",
  "serverId": "server-01",
  "databaseLabel": "operator-supplied-label",
  "databaseServer": { "family": "mariadb", "version": "11.4.3" },
  "consistency": {
    "level": "transactional-snapshot",
    "nontransactionalTables": [],
    "schemaFingerprint": "sha256:..."
  },
  "tables": {
    "characters": {
      "rows": 184203,
      "encodedBytes": 41284822,
      "contentSha256": "..."
    }
  },
  "sqlRecordsSha256": "...",
  "plaintextBytesBeforeManifest": 214880231,
  "warnings": []
}
```

- `contentSha256` hashes canonical table rows as written.
- `sqlRecordsSha256` hashes every framed record before the manifest.
- `artifactSha256` hashes the final encrypted file and lives in safe local state and remote metadata, not inside the artifact.

The database name is omitted by default. The manifest remains encrypted. An optional remote index contains only server ID, timestamp, status, size, format version, job ID, and artifact hash.

---

## 8. Artifact creation

Pipeline:

```text
framed plaintext -> gzip -> AES-256-GCM -> staging file
```

Format:

```text
magic        8 bytes  "FTHRBAK1"
version      1 byte   0x01
flags        1 byte
iv           12 bytes
auth tag     16 bytes
ciphertext   remaining bytes
```

- Generate a new 96-bit IV per artifact.
- Supply magic, version, flags, and IV as GCM authenticated additional data.
- Patch the tag only after encryption finalizes.
- Write `.partial`, flush, close, verify, then atomically rename in the same resource filesystem.
- Use `stream.pipeline()` and propagate every stage’s errors; `finish` alone is insufficient.

---

## 9. Targets

```js
{
  name: 'r2',
  required: true,
  async put(localArtifact, objectKey, metadata) {},
  async head(objectKey) {},
  async get(objectKey) {},
  async list(prefix, cursor) {},
  async remove(objectKey) {},
  async healthcheck() {}
}
```

Finalize and verify staging before upload. Targets read a completed file; the dump pipeline does not fan out to simultaneous local/remote streams.

### Staging

- Always enabled inside an allowed resource.
- Uses `.partial` and atomic rename.
- Has configurable free-space and retention limits.
- Is documented as nondurable unless the operator protects that resource.

Database size estimates are advisory. Actual `ENOSPC` failures must remain safe.

### Cloudflare R2

R2 is the durable v1 target. Use the official AWS S3 client plus multipart support unless Phase 0 proves a smaller client equally reliable. Correct signing, streaming, retries, and cleanup matter more than bundle size.

Requirements:

- multipart threshold, default 64 MiB;
- parts at least 5 MiB;
- bounded concurrency;
- abort on terminal failure;
- resumable or diagnosable persisted upload state;
- remote size and artifact-hash confirmation;
- retry with exponential backoff and jitter only for transient failures; and
- no blind retries for authentication/configuration errors.

```text
{serverId}/{YYYY}/{MM}/{timestamp}-{jobId}.fthrbackup
{serverId}/index/{timestamp}-{jobId}.json
```

Prefer R2 lifecycle policies for remote retention. Client-side R2 pruning is off by default. Worker proxy mode is deferred until it supports multipart or enforces a clear size cap.

### Notifications

Discord is notification only; v1 never attaches backup files. Report outcome, job ID/reason, duration, size, table/row counts, target status, consistency warnings, last restore-verification date, and sanitized errors.

Support healthchecks-compatible start, success, and failure pings. Success is sent only after every required target succeeds. A missing success ping detects a stopped resource or server.

---

## 10. Scheduling, locking, and state

Support intervals, optional fixed UTC hours, `backup_on_start` (default false), jitter, and manual execution. UTC avoids daylight-saving ambiguity. Startup compares the last success with expected cadence and warns about missed runs.

Use an in-memory mutex and persisted job record. A state file is not a cross-process lock. Unique job IDs and exclusive artifact creation prevent overwrites. Multiple resource copies sharing staging are reported by doctor.

Stale `RUNNING` jobs become `ABANDONED` at startup. Partial files expire after a grace period.

```json
{
  "version": 1,
  "lastAttemptAt": "...",
  "lastSuccessfulAt": "...",
  "lastRemoteSuccessfulAt": "...",
  "lastRestoreVerifiedAt": "...",
  "currentJob": null,
  "pendingUploads": []
}
```

State is secret-free and atomically replaced. A failed upload retains the verified staged artifact and queues a bounded retry. Never delete the newest valid artifact.

---

## 11. Verification and restore

### Tier 0: artifact integrity

For every completed local artifact:

1. Validate the header/version.
2. Decrypt the complete ciphertext and authenticate the GCM tag.
3. Gunzip completely.
4. Parse every framed record.
5. Recompute `sqlRecordsSha256`.
6. Validate the manifest schema.

Remote verification must download the complete object to authenticate AES-GCM. Routine jobs may compare remote size and independently stored artifact hash; periodically download the full object for Tier 0.

### Tier 1: manifest consistency

During creation, require schema records for all selected tables, each selected column exactly once, finalized row/byte counters and table hashes, identical before/after schema fingerprints, and the manifest as the final record.

Historical row-count drops are advisory warnings using configurable thresholds. They do not independently prove corruption.

### Tier 2: restore verification

Requires a scratch connection string.

1. Normalize and compare live and scratch host/port-or-socket/database.
2. Refuse the same target.
3. Require an empty scratch database; v1 has no bypass.
4. Acquire a marker in the scratch schema to prevent concurrent verification.
5. Fully Tier-0 verify the artifact.
6. Execute records serially with `multipleStatements: false`.
7. Compare restored counts, canonical table digests, and schema fingerprint to dump-time facts.
8. Record the result.
9. Remove verifier-created objects and confirm the scratch DB is empty.

Never compare restored data with the live database after the dump; it may have legitimately changed.

### Companion CLI

```text
feather-backup inspect <artifact>
feather-backup verify <artifact>
feather-backup decrypt <artifact> --out dump.sql
feather-backup restore <artifact> --connection <target>
```

Accept keys via protected environment variable, interactive prompt, or key file. Discourage keys on command lines. No v1 resource command restores production data.

---

## 12. Commands and exports

| Command | Location | Purpose |
|---|---|---|
| `backup doctor` | console | Sanitized configuration and capability checks. |
| `backup now [reason]` | console or ACE | Queue a backup when idle. |
| `backup status` | console or ACE | Show sanitized state. |
| `backup list` | console or ACE | List known artifacts. |
| `backup verify <id>` | console | Run applicable verification tiers. |
| `backup keygen` | console only | Generate a 32-byte hex key. |

```cfg
add_ace group.admin feather-backup.run allow
add_ace group.admin feather-backup.status allow
add_ace group.admin feather-backup.list allow
```

Use a callback export for predictable Lua/JS interoperability:

```js
exports('RunBackup', (reason, callback) => {
  // callback receives one sanitized result exactly once
});
```

Document the result schema and `BUSY` behavior. Never return connection strings, keys, or unrestricted paths.

---

## 13. Doctor

`backup doctor` reports `OK`, `WARN`, or `FAIL` for:

- Node 22 active;
- connection parsed without echoing it;
- DB reachability, family/version, TLS, schema, and privileges;
- table count, storage engines, and difficult column types;
- staging resource existence, permissions, containment, and free space;
- key presence/shape without exposing it;
- R2 scoped credentials via test-object round trip and cleanup;
- Discord and healthcheck reachability without printing URLs;
- scratch DB distinct, reachable, and empty;
- last successful backup age; and
- last restore-verification age.

Doctor cleans up test objects even when later checks fail.

---

## 14. Retention and failure handling

Staging defaults:

- keep the newest successful artifact unconditionally;
- keep artifacts with required uploads pending;
- keep the last seven successful artifacts;
- cap total bytes; and
- remove expired partial files.

Pruning uses validated state and headers. Unknown files are reported and untouched. Resolve every deletion target and prove it remains inside staging before removal. Prefer R2 lifecycle rules remotely. Grandfather-father-son retention is deferred.

Failure rules:

- promote only after dump completion, schema checks, encryption finalization, and Tier 0;
- use `stream.pipeline()` for stream chains;
- classify errors as configuration, authentication, database, staging, artifact, upload, verification, or internal;
- scrub errors before state or notification;
- retain verified artifacts after remote failures;
- never send success healthchecks after required-target failure;
- leave only `.partial` after disk/write interruption;
- stop accepting jobs on resource shutdown and persist abandonment; and
- report uncaught failures, without assuming the process is safe to continue.

---

## 15. Configuration reference

```cfg
## Identity
set backup_server_id "server-01"

## Database
set backup_connection_string ""        # fallback: mysql_connection_string
set backup_require_transactional true
set backup_tls_mode "preferred"        # disabled | preferred | required

## Schedule
set backup_interval_minutes 360
set backup_at_utc_hours ""
set backup_on_start false
set backup_jitter_seconds 120
set backup_timeout_minutes 60

## Staging
set backup_staging_resource "feather-backup"
set backup_staging_max_files 7
set backup_staging_max_bytes 5368709120
set backup_staging_min_free_bytes 1073741824

## Dump
set backup_insert_target_bytes 524288
set backup_row_batch_delay_ms 0

## Encryption
set backup_encryption_key ""

## Cloudflare R2
set backup_r2_enabled true
set backup_r2_required true
set backup_r2_account_id ""
set backup_r2_bucket ""
set backup_r2_access_key_id ""
set backup_r2_secret_access_key ""
set backup_r2_multipart_threshold_bytes 67108864
set backup_r2_part_size_bytes 16777216
set backup_r2_concurrency 2

## Notifications
set backup_discord_webhook ""
set backup_discord_failure_mention ""
set backup_healthcheck_url ""

## Verification
set backup_remote_full_verify_every 7
set backup_restore_verify_every 7
set backup_verify_connection_string ""
```

The loader distinguishes missing, malformed, unsupported, and unsafe values. Configuration errors fail before scheduling starts.

---

## 16. Testing

### Unit coverage

- connection strings and redaction;
- configuration bounds;
- identifier quoting and value encoding;
- length framing and truncation;
- canonical manifest serialization;
- authenticated headers;
- retention containment;
- retry classification; and
- secret leakage across logs, state, notifications, and errors.

### Database fixture

Cover virtual/stored generated columns, 64-bit bounds, decimals, JSON, every binary byte, utf8mb4/mixed collations, zero/fractional dates, BIT/enum/set, geometry, FK cycles, reserved identifiers, empty tables, a large table proving bounded memory, and a nontransactional table.

### Matrix

- MySQL 8.0 and 8.4
- MariaDB 10.6 and a supported 11.x
- Linux FXServer Node 22
- Windows FXServer Node 22 where practical

For every DB version: dump, Tier 0, upload with injected failures, download, Tier 0 again, restore fresh, compare counts/digests/schema, and prove scratch guards cannot target production.

Inject resource stops, disk full, truncation, wrong/rotated keys, concurrent DDL, DB disconnects, R2 401/403/429/500/timeouts, multipart orphaning, duplicate requests, stale state, and notification failures.

No release is called restore-capable until the complete matrix passes.

---

## 17. Milestones

| Phase | Deliverable | Exit criterion |
|---|---|---|
| 0 | Runtime spikes | Bundled DB client, streams, sandbox staging, and R2 multipart proven inside FXServer Node 22. |
| 1 | Portable backup | InnoDB base tables produce an encrypted staged artifact that passes Tier 0. |
| 2 | Durable upload | R2 multipart, retry queue, remote checks, Discord, and healthchecks pass fault tests. |
| 3 | Restore tooling | Companion CLI restores artifacts and the DB matrix passes. |
| 4 | Operations | Scheduler, doctor, retention, ACE commands, export, and documentation complete. |
| 5 | Extended objects | Views/triggers/routines/events added only after dependency and definer tests pass. |
| 6 | Native engine | Optional explicit unsafe permission plus independent restore verification. |

Phase 1 is useful for development. Do not recommend the resource to server owners until Phases 0–4 pass.

---

## 18. v1 release criteria

v1 is ready only when:

- it never writes outside its permitted resource filesystem;
- it requires no child-process permission;
- every supported DB/runtime pair passes dump-download-restore comparison;
- concurrent schema changes invalidate jobs;
- nontransactional tables are never silently labeled consistent;
- tested failures leak no configured secret;
- interrupted jobs cannot look complete;
- required-target failures are visible and block success pings;
- the newest valid artifact survives all retention tests;
- someone other than the implementer successfully follows restore documentation; and
- staging durability and base-table-only limitations are prominent.

Deferred decisions include extended schema objects, native dumping, additional storage providers, client-side GFS retention, multi-key rotation, and large-deployment snapshot/binlog integrations.

The project favors a narrow backup proven restorable over a broad dump that merely finishes without errors.
