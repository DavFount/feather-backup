# feather-backup

Standalone encrypted MySQL/MariaDB backups for FiveM and RedM servers.

> **Implementation status:** early Phase 1. Local encrypted base-table backups and artifact verification are implemented. R2, notifications, retention, restore CLI, and the full database compatibility matrix are not implemented yet. Do not treat this version as production-ready.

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

## Commands

```text
backup doctor
backup now [reason]
backup status
backup keygen
```

`doctor` and `keygen` are console-only. `now` and `status` may be granted with ACE:

```cfg
add_ace group.admin feather-backup.run allow
add_ace group.admin feather-backup.status allow
```

## Current consistency behavior

The dumper takes one repeatable-read snapshot and streams all base tables serially through it. Strict mode is enabled by default and refuses nontransactional tables. It captures schema metadata before and after the dump and rejects the artifact if the schema changed.

Views, triggers, stored routines, and events are not included yet. See [DB-BACKUP-PLAN.md](DB-BACKUP-PLAN.md) for the implementation and release plan.
