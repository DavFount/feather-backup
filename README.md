# feather-backup

Standalone encrypted MySQL/MariaDB backups for FiveM and RedM servers.

> **Implementation status:** Release candidate. The planned v1 backup, R2, monitoring, restore-verification, recovery CLI, retention, and operations work is implemented and has passed the documented Windows FXServer and cross-database tests. Linux Node tests pass, but the resource has not yet been validated inside a Linux FXServer host. Do not describe version 0.1.0 as generally production-ready until that test and an independent recovery-doc walkthrough pass.

## Current requirements

- FXServer with Node.js 22 support
- MySQL or MariaDB
- A valid `mysql_connection_string` or `backup_connection_string`
- A 32-byte encryption key represented as 64 hexadecimal characters

The resource is framework-independent. It uses its own database connection and does not depend on oxmysql at runtime.

See [COMPATIBILITY.md](COMPATIBILITY.md) for the versions and failure cases that have actually been tested.

## Build

The checked-in `dist/server.js` is the deployable resource bundle. To rebuild it:

```powershell
npm install
npm test
npm run build
```

Run the live guard/failure matrix against an empty scratch database:

```powershell
$env:FEATHER_BACKUP_TEST_SOURCE = "mysql://user:password@127.0.0.1:3306/live_database"
$env:FEATHER_BACKUP_TEST_TARGET = "mysql://user:password@127.0.0.1:3306/empty_scratch_database"
npm run test:failures
```

The matrix creates temporary artifacts and briefly creates a uniquely named marker table in the scratch database. It refuses identical source/target databases, preserves the marker during the nonempty-target test, removes it afterward, and requires the scratch database to be empty when finished.

Run the difficult-schema matrix only against two disposable databases whose names begin with `feather_backup_matrix_`:

```powershell
$env:FEATHER_BACKUP_TEST_SOURCE = "mysql://user:password@127.0.0.1:3306/feather_backup_matrix_source"
$env:FEATHER_BACKUP_TEST_TARGET = "mysql://user:password@127.0.0.1:3306/feather_backup_matrix_target"
npm run test:schema
```

This matrix clears both named databases before creating fixtures. It covers numeric bounds, decimals, every binary byte, JSON, utf8mb4, temporal edge cases, BIT/ENUM/SET, geometry, generated columns, mixed collations, hostile identifiers, foreign-key cycles, empty tables, and a streamed large table. The target is cleaned after successful restore verification; the source fixtures remain available for inspection and are recreated on the next run.

Run deterministic concurrent-DDL and forced-disconnection tests against a disposable matrix database:

```powershell
$env:FEATHER_BACKUP_TEST_SOURCE = "mysql://user:password@127.0.0.1:3306/feather_backup_matrix_source"
npm run test:runtime-faults
```

This test clears the named matrix database. It proves that a schema change after snapshot creation invalidates the job, a killed database connection terminates the row stream promptly, and neither failure leaves an artifact that can pass authentication and verification.

Test required/optional R2 failure semantics and persisted retry recovery without contacting R2:

```powershell
$env:FEATHER_BACKUP_TEST_SOURCE = "mysql://user:password@127.0.0.1:3306/feather_backup_matrix_source"
npm run test:r2-queue
```

Run a real multipart upload/download verification against a configured R2 bucket. The probe uses an `_integration/` object, exceeds the 5 MiB multipart threshold, and deletes the remote object afterward:

```powershell
$env:FEATHER_BACKUP_R2_ACCOUNT_ID = "..."
$env:FEATHER_BACKUP_R2_BUCKET = "..."
$env:FEATHER_BACKUP_R2_ACCESS_KEY_ID = "..."
$env:FEATHER_BACKUP_R2_SECRET_ACCESS_KEY = "..."
npm run test:r2-multipart
```

Clear those four environment variables after the test. Do not commit them or paste them into test output.

With the same temporary R2 variables still set, interrupt a real 20 MiB multipart upload after its first completed part and prove that no completed object or orphaned multipart session remains:

```powershell
npm run test:r2-interruption
```

This probe requires permission to list multipart uploads. Its `finally` cleanup aborts any matching `_integration/` upload and deletes the test object even when an assertion fails.

Run the sustained-memory matrix against two disposable databases. It creates 50,000 rows containing 25.6 MB of incompressible binary data, samples memory every 5 ms during the dump, verifies and restores the artifact, enforces heap/RSS growth ceilings, and cleans both databases afterward:

```powershell
$env:FEATHER_BACKUP_TEST_SOURCE = "mysql://user:password@127.0.0.1:3306/feather_backup_matrix_source"
$env:FEATHER_BACKUP_TEST_TARGET = "mysql://user:password@127.0.0.1:3306/feather_backup_matrix_target"
npm run test:memory
```

## Minimal configuration

```cfg
set mysql_connection_string "mysql://user:password@127.0.0.1:3306/database"
set backup_server_id "server-01"
set backup_encryption_key "replace-with-64-hex-characters"

ensure feather-backup
```

Always use `set`, never `sets`, for secrets. `sets` replicates values to clients. On supported FXServer versions, also restrict sensitive convars so unrelated server resources cannot read them.

Generate a key from the server console:

```text
backup keygen
```

Store that key somewhere outside the game server. Losing it makes existing backup artifacts unrecoverable.

## Staging

By default, artifacts are written to `backups/` inside this resource because Cfx sandboxing blocks arbitrary paths and `..` traversal. This is staging, not durable storage; replacing the resource can remove it.

To stage in a separate resource directory:

```cfg
add_filesystem_permission feather-backup write feather-backup-data
set backup_staging_resource "feather-backup-data"
```

The `feather-backup-data` directory must itself be a valid resource that FXServer can resolve.

## Durable storage and monitoring

R2 is optional during development but should be required in production:

```cfg
set backup_r2_enabled true
set backup_r2_required true
set backup_r2_account_id "your-32-character-account-id"
set backup_r2_bucket "your-bucket"
set backup_r2_access_key_id "your-access-key-id"
set backup_r2_secret_access_key "your-secret-access-key"
set backup_remote_full_verify_every 7

set backup_discord_webhook ""
set backup_discord_failure_mention "" # optional: <@&role-id>
set backup_healthcheck_url ""
```

`backup_healthcheck_url` is the dead-man setting. Give it the ping URL from a Healthchecks-compatible monitor; the resource sends start, success, and failure signals. Leave it empty to disable dead-man monitoring.

Artifacts below 64 MiB use a single R2 PUT by default. Larger artifacts use multipart upload with bounded concurrency. A failed upload remains in staging and is recorded for retry on resource start and every 15 minutes while the resource is idle.

Every seventh successful direct upload is downloaded again and fully verified by default. This checks the downloaded bytes against the local SHA-256 and then authenticates, decrypts, decompresses, and validates the artifact manifest. Set `backup_remote_full_verify_every` to `0` to disable scheduled remote verification. To verify the latest remotely recorded artifact immediately from the server console:

```text
backup verify remote
```

## Restore verification

Point restore verification at a dedicated, empty scratch database. Never reuse a schema containing data:

```cfg
set backup_verify_connection_string "mysql://feather:password@127.0.0.1:3306/feather_backup_verify"
set backup_restore_verify_every 7
```

Every seventh locally valid backup is restored into the scratch database and compared with the manifest’s schema fingerprint, table counts, row counts, and content digests. The scratch schema is cleaned afterward. The verifier refuses a connection that identifies as the live database and refuses a nonempty scratch database without deleting anything.

Force verification of the latest locally recorded artifact from the server console:

```text
backup verify
```

## Local retention

Local staging retention runs at resource startup, after successful backups, and after pending R2 uploads complete:

```cfg
set backup_staging_max_files 7
set backup_staging_max_bytes 5368709120
set backup_staging_min_free_bytes 1073741824
set backup_timeout_minutes 60
```

The newest valid artifact and every artifact awaiting R2 upload are always protected, even when that means the configured limit cannot be met. Files with invalid or unknown artifact headers are reported and left untouched. Managed `.partial` files older than `backup_timeout_minutes` are removed.

List staged artifacts and their protection status:

```text
backup list
```

## Commands

```text
backup doctor
backup now [reason]
backup status
backup list
backup verify
backup verify remote
backup keygen
```

`doctor`, `verify`, and `keygen` are console-only. `now`, `status`, and `list` may be granted with ACE:

```cfg
add_ace group.admin feather-backup.run allow
add_ace group.admin feather-backup.status allow
add_ace group.admin feather-backup.list allow
```

## Companion recovery CLI

Run recovery operations from a normal Node.js 22 shell, outside FXServer:

```powershell
$env:FEATHER_BACKUP_KEY = Get-Content -Raw C:\secure\feather-backup.key
node .\cli\index.js inspect C:\backups\backup.fthrbackup
node .\cli\index.js verify C:\backups\backup.fthrbackup
node .\cli\index.js decrypt C:\backups\backup.fthrbackup --out C:\restore\dump.sql
```

You can use `--key-file <path>` instead of the environment variable. If neither is supplied, the CLI prompts for the key without echoing it. Do not put the encryption key directly on a command line.

Restore accepts the target connection through `FEATHER_BACKUP_CONNECTION` or `--connection`. Prefer the environment variable because command-line connection strings can be visible to other processes:

```powershell
$env:FEATHER_BACKUP_CONNECTION = "mysql://user:password@127.0.0.1:3306/empty_restore_target"
node .\cli\index.js restore C:\backups\backup.fthrbackup
```

The restore command authenticates and verifies the artifact before connecting, requires the target database to be completely empty, takes a database restore lock, executes one statement at a time, and compares the restored schema, row counts, and content digests with the manifest. It never restores through an FXServer command. If execution fails after creating objects, it leaves the partial target intact for diagnosis; inspect it and recreate an empty target before retrying.

## Current consistency behavior

The dumper takes one repeatable-read snapshot and streams all base tables serially through it. Strict mode is enabled by default and refuses nontransactional tables. It captures schema metadata before and after the dump and rejects the artifact if the schema changed.

Views, triggers, stored routines, and events are not included yet. See [DB-BACKUP-PLAN.md](DB-BACKUP-PLAN.md) for the implementation and release plan.
