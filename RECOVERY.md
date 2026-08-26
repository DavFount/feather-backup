# Disaster recovery runbook

This procedure restores an authenticated feather-backup artifact into a new, empty MySQL or MariaDB database. It intentionally cannot overwrite a live or nonempty database.

## Before an incident

- Keep the encryption key outside the game server and test that an authorized operator can retrieve it.
- Keep R2 object history/retention long enough to recover from delayed corruption or operator error.
- Record the live database engine and version.
- Run `backup doctor`, scheduled remote verification, and scratch restore verification.
- Ensure a recovery workstation can run Node.js 22 and install the CLI dependencies.

## 1. Contain the incident

1. Stop FXServer or otherwise prevent application writes to the affected database.
2. Preserve the affected database for investigation; do not restore over it.
3. Record the incident time and select a backup created before the unwanted change.
4. Obtain the `.fthrbackup` artifact from R2 or protected local staging and the matching encryption key through separate secure channels.

## 2. Prepare the recovery workstation

Extract the matching feather-backup release, open a Node.js 22 shell in that directory, and install production dependencies:

```powershell
npm ci --omit=dev
$env:FEATHER_BACKUP_KEY = Get-Content -Raw C:\secure\feather-backup.key
```

Prefer `FEATHER_BACKUP_KEY` or `--key-file`; never put the encryption key directly in command history.

## 3. Authenticate the artifact before touching a database

```powershell
node .\cli\index.js inspect C:\recovery\selected.fthrbackup
node .\cli\index.js verify C:\recovery\selected.fthrbackup
```

Confirm the server ID, creation time, database identity, table count, row count, consistency mode, and SHA-256 against the incident record. Stop if authentication or verification fails.

## 4. Create an empty target

Use a new database on a compatible server, preferably the same engine family and version as the source. Grant the recovery account permission to create tables, indexes, and constraints in only that database.

Example SQL, executed by a database administrator after choosing a unique name and password:

```sql
CREATE DATABASE `feather_recovery_20260826` CHARACTER SET utf8mb4;
CREATE USER 'feather_recovery'@'127.0.0.1' IDENTIFIED BY 'replace-with-a-strong-password';
GRANT ALL PRIVILEGES ON `feather_recovery_20260826`.* TO 'feather_recovery'@'127.0.0.1';
```

The target must contain zero tables. Never point the restore command at the live database.

## 5. Restore and verify

```powershell
$env:FEATHER_BACKUP_CONNECTION = "mysql://feather_recovery:password@127.0.0.1:3306/feather_recovery_20260826"
node .\cli\index.js restore C:\recovery\selected.fthrbackup
```

Success means the CLI authenticated and decrypted the artifact, executed its records, and matched the restored schema fingerprint, table counts, row counts, and content digests. If execution fails, the partial target is deliberately preserved for diagnosis. Drop and recreate that recovery database before retrying; the CLI refuses a nonempty target.

## 6. Application validation and cutover

1. Keep the original server stopped.
2. Point a non-public test instance at the recovered database.
3. Validate representative accounts, inventories, ownership records, framework migrations, and server startup logs.
4. Remember that v1 backs up base tables only; views, triggers, routines, and events must be recreated separately when the application requires them.
5. Take a database-native snapshot of the verified recovery target before cutover.
6. Change the production connection setting to the recovered database, start the server in a controlled window, and monitor errors.
7. Run a fresh feather-backup job after service is stable.

## 7. Closeout

Clear secrets from the recovery shell:

```powershell
Remove-Item Env:FEATHER_BACKUP_KEY
Remove-Item Env:FEATHER_BACKUP_CONNECTION
```

Revoke or rotate the temporary recovery database credentials, retain incident evidence according to policy, and document the chosen artifact, its SHA-256, the validation performed, and the final cutover time.

## Independent walkthrough record

Before promoting the release candidate, an operator other than the implementer should complete this runbook against a disposable database and record:

- operator and date;
- release version and artifact SHA-256;
- source database engine/version;
- restored table and row counts;
- application checks performed; and
- any unclear or missing instruction.
