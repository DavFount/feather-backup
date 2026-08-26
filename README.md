# feather-backup

Standalone encrypted MySQL/MariaDB backups for FiveM and RedM servers.

> **Implementation status:** Phase 3 in progress. Local encrypted base-table backups, artifact verification, R2 upload/retry, notifications, and scratch-database restore verification are implemented. Retention, restore CLI, and the full compatibility matrix are not complete. Do not treat this version as production-ready.

## Current requirements

- FXServer with Node.js 22 support
- MySQL or MariaDB
- A valid `mysql_connection_string` or `backup_connection_string`
- A 32-byte encryption key represented as 64 hexadecimal characters

The resource is framework-independent. It uses its own database connection and does not depend on oxmysql at runtime.

## Build

The checked-in `dist/server.js` is the deployable resource bundle. To rebuild it:

```powershell
npm install
npm test
npm run build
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

set backup_discord_webhook ""
set backup_discord_failure_mention "" # optional: <@&role-id>
set backup_healthcheck_url ""
```

Artifacts below 64 MiB use a single R2 PUT by default. Larger artifacts use multipart upload with bounded concurrency. A failed upload remains in staging and is recorded for retry on resource start and every 15 minutes while the resource is idle.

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
backup keygen
```

`doctor` and `keygen` are console-only. `now`, `status`, and `list` may be granted with ACE:

```cfg
add_ace group.admin feather-backup.run allow
add_ace group.admin feather-backup.status allow
add_ace group.admin feather-backup.list allow
```

## Current consistency behavior

The dumper takes one repeatable-read snapshot and streams all base tables serially through it. Strict mode is enabled by default and refuses nontransactional tables. It captures schema metadata before and after the dump and rejects the artifact if the schema changed.

Views, triggers, stored routines, and events are not included yet. See [DB-BACKUP-PLAN.md](DB-BACKUP-PLAN.md) for the implementation and release plan.
