# feather-backup

[![Release](https://github.com/DavFount/feather-backup/actions/workflows/release.yml/badge.svg)](https://github.com/DavFount/feather-backup/actions/workflows/release.yml)

Standalone encrypted MySQL/MariaDB backups for FiveM and RedM servers.

> **Implementation status:** Version 0.1.0-rc.2 is a release candidate. The planned v1 backup, R2, monitoring, restore-verification, recovery CLI, retention, and operations work is implemented and has passed the documented Windows FXServer and cross-database tests. Linux Node tests pass, but the resource has not yet been validated inside a Linux FXServer host. Do not describe this version as generally production-ready until that test and an independent recovery-doc walkthrough pass.
> 

## Current requirements

- FXServer with Node.js 22 support
- MySQL or MariaDB
- A valid `mysql_connection_string` or `backup_connection_string`
- A 32-byte encryption key represented as 64 hexadecimal characters

The resource is framework-independent. It uses its own database connection and does not depend on oxmysql at runtime.

See [COMPATIBILITY.md](COMPATIBILITY.md) for the versions and failure cases that have actually been tested.

For deployment and recovery, see [INSTALL.md](INSTALL.md) and [RECOVERY.md](RECOVERY.md). Maintainers should complete [RELEASE-CHECKLIST.md](RELEASE-CHECKLIST.md) before promoting a release candidate.

## License

feather-backup is licensed under the [Mozilla Public License 2.0](LICENSE). Modifications to MPL-covered files must remain available under MPL-2.0 when distributed, while separate files may be combined with the project under other licenses. The production bundle's dependency licenses and required notices are reproduced in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).

## Build

The checked-in `dist/server.js` is the deployable resource bundle. To rebuild it:

```powershell
npm install
npm test
npm run build
```

## Automated releases

Every push to `main` runs the GitHub Actions release workflow on Node.js 22. It installs from the lockfile, runs all tests, rebuilds and checks the committed bundle, stages the distribution, creates a ZIP and SHA-256 file, and uploads both as a workflow artifact.

The version in `package.json`, `package-lock.json`, `fxmanifest.lua`, and the runtime must match. When the corresponding `v<VERSION>` GitHub Release does not exist, the workflow creates it and attaches the ZIP and checksum. Existing releases are left immutable, so bump the version before the next release. Hyphenated versions such as `0.1.0-rc.1` are automatically published as prereleases.

Repository Actions must permit the workflow `GITHUB_TOKEN` to write repository contents so it can create the tag and release. No custom release token or project secret is required.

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

## First-run encryption key generation

Generate the encryption key before enabling scheduled or manual backups. The `backup keygen` command is registered by the resource, so use this one-time bootstrap sequence:

1. In `server.cfg`, temporarily leave the key empty and make sure the resource is started:

   ```cfg
   # Use the server's existing valid mysql_connection_string if already set.
   set mysql_connection_string "mysql://user:password@127.0.0.1:3306/database"
   set backup_encryption_key ""
   ensure feather-backup
   ```

2. Start or restart FXServer, then run this command directly in the FXServer server console (not in a player’s F8 console):

   ```text
   backup keygen
   ```

3. Copy the generated 64-character hexadecimal key into `server.cfg`:

   ```cfg
   set backup_encryption_key "paste-the-generated-64-character-hex-key-here"
   ```

4. Save the same key in a secure location outside the game server, restrict access to `server.cfg`, and restart `feather-backup` or FXServer so the configured key is loaded.

Do not leave the example placeholder in `server.cfg`: it is not valid hexadecimal and the resource will reject the configuration. An empty key allows the resource to start only for key generation and diagnostics; backup jobs fail until a valid key is configured. Never post the generated key in Discord, commit it to source control, or lose it—existing artifacts cannot be decrypted without it.

Alternatively, generate a key without starting FXServer by using Node.js 22 in PowerShell:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

## Complete `server.cfg` configuration

All resource settings live in the FXServer `server.cfg`. Add the following block before `ensure feather-backup`, replace the example values you enable, and leave optional features disabled or commented out when you do not use them.

```cfg
# ============================================================================
# feather-backup: required database and encryption settings
# ============================================================================

# REQUIRED: feather-backup uses mysql_connection_string when the server already
# defines it. Alternatively, omit this line and set backup_connection_string.
set mysql_connection_string "mysql://user:password@127.0.0.1:3306/database"

# OPTIONAL: dedicated connection for feather-backup. When set, this overrides
# mysql_connection_string. Do not set both unless the override is intentional.
# set backup_connection_string "mysql://user:password@127.0.0.1:3306/database"

# REQUIRED: exactly 64 hexadecimal characters (32 bytes). Keep this key safe
# outside the game server; losing it makes existing backups unrecoverable.
set backup_encryption_key "replace-with-64-hex-characters"

# OPTIONAL: unique label used in artifact names and R2 paths.
# Default: server-01
set backup_server_id "server-01"

# ============================================================================
# feather-backup: schedule and consistency (optional)
# ============================================================================

# OPTIONAL: minutes between scheduled backups. Default: 360 (6 hours)
set backup_interval_minutes 360

# OPTIONAL: create a backup when the resource starts. Default: false
set backup_on_start false

# OPTIONAL: fail rather than claim a consistent backup when a base table uses a
# nontransactional storage engine. Default: true
set backup_require_transactional true

# OPTIONAL: maximum time allowed for a backup job and the age at which managed
# .partial files become eligible for cleanup. Default: 60 minutes
set backup_timeout_minutes 60

# OPTIONAL ADVANCED: approximate SQL INSERT record target. Default: 524288
set backup_insert_target_bytes 524288

# ============================================================================
# feather-backup: local staging and retention (optional)
# ============================================================================

# OPTIONAL: resource that owns the staging directory. Default: feather-backup
# Using another resource also requires add_filesystem_permission; see below.
set backup_staging_resource "feather-backup"

# OPTIONAL: maximum retained local artifacts. Default: 7
set backup_staging_max_files 7

# OPTIONAL: maximum total staged artifact bytes. Default: 5368709120 (5 GiB)
set backup_staging_max_bytes 5368709120

# OPTIONAL: refuse a new backup when staging has less free space than this
# reserve. Default: 1073741824 (1 GiB); set 0 to disable the reserve.
set backup_staging_min_free_bytes 1073741824

# ============================================================================
# feather-backup: scratch restore verification (optional, recommended)
# ============================================================================

# OPTIONAL: dedicated EMPTY scratch database used only to prove restores work.
# It must be different from the live database. Leave unset to disable restores.
set backup_verify_connection_string "mysql://user:password@127.0.0.1:3306/feather_backup_verify"

# OPTIONAL: restore every Nth successful local backup. Default: 7; 0 disables.
set backup_restore_verify_every 7

# ============================================================================
# feather-backup: Cloudflare R2 durable storage (optional, recommended)
# ============================================================================

# OPTIONAL: enable R2 uploads. Default: false
set backup_r2_enabled true

# OPTIONAL: require R2 upload for the overall job to succeed. Default: true
set backup_r2_required true

# REQUIRED ONLY WHEN R2 IS ENABLED: R2 API token credentials and bucket.
set backup_r2_account_id "your-32-character-account-id"
set backup_r2_bucket "your-bucket-name"
set backup_r2_access_key_id "your-access-key-id"
set backup_r2_secret_access_key "your-secret-access-key"

# OPTIONAL ADVANCED: switch to multipart at this size. Default: 67108864 (64 MiB)
set backup_r2_multipart_threshold_bytes 67108864

# OPTIONAL ADVANCED: multipart part size. Default: 16777216 (16 MiB)
set backup_r2_part_size_bytes 16777216

# OPTIONAL ADVANCED: simultaneous multipart uploads. Default: 2
set backup_r2_concurrency 2

# OPTIONAL: fully download and verify every Nth remote backup. Default: 7;
# 0 disables scheduled full remote verification.
set backup_remote_full_verify_every 7

# ============================================================================
# feather-backup: Discord notifications (optional)
# ============================================================================

# OPTIONAL: Discord webhook URL. Leave empty to disable Discord notifications.
set backup_discord_webhook ""

# OPTIONAL: role mention used on failures, formatted as <@&ROLE_ID>.
# Leave empty when no failure mention is wanted.
set backup_discord_failure_mention ""

# ============================================================================
# feather-backup: dead-man monitoring (optional, recommended)
# ============================================================================

# OPTIONAL: base ping URL from a Healthchecks-compatible monitor. Leave empty
# to disable. feather-backup sends start, success, and failure signals.
set backup_healthcheck_url ""

# ============================================================================
# feather-backup: optional ACE permissions for in-game administrators
# ============================================================================

# Console access does not need these. Grant only the commands players require.
add_ace group.admin feather-backup.run allow
add_ace group.admin feather-backup.status allow
add_ace group.admin feather-backup.list allow

# ============================================================================
# feather-backup: resource startup (required)
# ============================================================================

# Keep this after all feather-backup settings above.
ensure feather-backup
```

Always use `set`, never `sets`, for secrets. `sets` replicates values to clients. On supported FXServer versions, also restrict sensitive convars so unrelated server resources cannot read them.

## Staging

By default, artifacts are written to `backups/` inside this resource because Cfx sandboxing blocks arbitrary paths and `..` traversal. This is staging, not durable storage; replacing the resource can remove it.

To stage in a separate resource directory:

```cfg
add_filesystem_permission feather-backup write feather-backup-data
set backup_staging_resource "feather-backup-data"
```

The `feather-backup-data` directory must itself be a valid resource that FXServer can resolve.

## Durable storage and monitoring

R2 is optional during development but should be enabled and required for a production server. A local staged artifact is not a durable backup when the game server, disk, or resource directory can be lost.

### Production Cloudflare R2 setup

#### 1. Create a private bucket

1. Sign in to the [Cloudflare dashboard](https://dash.cloudflare.com/), select the account that owns the server infrastructure, and open **Storage & databases > R2 > Overview**.
2. Select **Create bucket**.
3. Enter a unique bucket name, such as `feather-production-backups`. Cloudflare bucket names use lowercase letters, numbers, and hyphens, must be 3–63 characters long, and cannot begin or end with a hyphen.
4. Select the location or jurisdiction appropriate for the server owner's data-residency requirements and choose the desired default storage class.
5. Create the bucket and leave public access disabled. feather-backup uses the private S3-compatible API and does not need a public development URL or custom domain.

Cloudflare's current dashboard and command-line bucket instructions are documented in [Create new buckets](https://developers.cloudflare.com/r2/buckets/create-buckets/) and [S3 setup](https://developers.cloudflare.com/r2/get-started/s3/).

#### 2. Obtain the Cloudflare account ID

The R2 account ID is the 32-character hexadecimal value used to build the private S3 endpoint. It is not a zone ID, bucket ID, API token, Access Key ID, or Secret Access Key.

From the R2 Overview page, look beside **Manage R2 API tokens** and copy the **Account ID**. It is also embedded in the S3 endpoint shown by Cloudflare:

```text
https://<ACCOUNT_ID>.r2.cloudflarestorage.com
```

If it is not visible there, open the dashboard search with `Ctrl+K`, run **Copy account ID**, or follow Cloudflare's [account ID instructions](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/).

#### 3. Create a bucket-scoped R2 API token

1. On **R2 > Overview**, select **Manage** under **API Tokens**.
2. Select **Create Account API token** (or **Create User API token** if account policy requires user-owned credentials).
3. Give it a recognizable production name, such as `feather-backup-server-01`.
4. Choose **Object Read & Write** permission. feather-backup needs to upload, inspect, download, verify, and clean up its test objects and multipart uploads.
5. Choose **Apply to specific buckets only** and select only the backup bucket created above. Do not grant access to every R2 bucket unless that is intentional.
6. Create the token, then immediately copy the generated **Access Key ID** and **Secret Access Key** into a password manager or secret store. Cloudflare does not show the secret again.

The generic Cloudflare API token value is not used in `server.cfg`. feather-backup needs the S3 **Access Key ID** and **Secret Access Key** shown on the R2 token confirmation page. Cloudflare documents these steps in [R2 S3 credentials](https://developers.cloudflare.com/r2/get-started/s3/#2-generate-api-credentials).

#### 4. Configure the production server

Put the following values in `server.cfg` before `ensure feather-backup`:

```cfg
# Production durable storage: keep R2 required so a failed upload cannot be
# reported as a completely successful backup job.
set backup_r2_enabled true
set backup_r2_required true

set backup_r2_account_id "your-32-character-cloudflare-account-id"
set backup_r2_bucket "feather-production-backups"
set backup_r2_access_key_id "your-r2-access-key-id"
set backup_r2_secret_access_key "your-r2-secret-access-key"

# Recommended default: fully download, authenticate, decrypt, and validate every
# seventh successful remote upload. Set the cadence to suit your operation.
set backup_remote_full_verify_every 7
```

Use `set`, never `sets`, for these credentials. Do not paste them into Discord, screenshots, issue reports, source control, or shell commands. Restart the resource after changing credentials, then run:

```text
backup doctor
backup now production-r2-verification
backup verify remote
backup status
```

Do not consider R2 ready until `backup doctor` reports that the test-object round trip succeeded and the manual backup and remote verification both succeed. Rotate the R2 token immediately if either credential is exposed.

#### 5. Configure bucket lifecycle rules

Lifecycle rules prevent an unattended production bucket from growing forever. The following values are sensible starting defaults for a server backing up every six hours, but they are operational policy—not feather-backup requirements. **Set the retention periods to whatever fits the server owner's backup frequency, recovery window, legal obligations, and R2 budget.** Shorter retention reduces recovery history; longer retention increases storage use.

In Cloudflare, open the bucket, select **Settings**, find **Object Lifecycle Rules**, and select **Add rule**. Create these rules:

| Suggested rule name | Prefix | Action | Suggested starting value | Purpose |
|---|---|---|---|---|
| `expire-server-01-backups` | `server-01/` | Delete objects after a period | 90 days | Retains roughly three months of artifacts for the server whose `backup_server_id` is `server-01`. |
| `expire-feather-healthchecks` | `_healthcheck/` | Delete objects after a period | 1 day | Removes any probe object left behind when immediate healthcheck cleanup could not complete. |

Replace `server-01/` with the exact value of `backup_server_id` followed by `/`. If multiple servers share one bucket, create a separate retention rule for each server prefix when they need different policies. R2 prefixes are case-sensitive object-key prefixes, not real folders.

Cloudflare buckets already include a default rule that aborts incomplete multipart uploads after seven days. Keep that rule enabled unless the server owner has deliberately selected another cleanup period. feather-backup also requests immediate multipart cleanup after failures, so the bucket rule is a final safety net.

Review every prefix carefully before saving: an empty prefix or a rule applying to all objects could delete unrelated data in a shared bucket. For the simplest and safest production layout, dedicate the bucket to feather-backup. Cloudflare documents dashboard lifecycle management, prefix filters, deletion timing, and the default multipart rule in [Object lifecycles](https://developers.cloudflare.com/r2/buckets/object-lifecycles/).

#### 6. Review retention periodically

After the first successful backup, confirm that objects appear under `<backup_server_id>/<year>/<month>/`. Check the bucket after the lifecycle rules take effect, review R2 storage usage, and periodically download an older retained artifact for an independent recovery exercise. A lifecycle rule is not a substitute for restore testing.

### Dead-man monitoring

`backup_healthcheck_url` is the optional dead-man setting. Create a check with [Healthchecks.io](https://healthchecks.io/), copy its base ping URL (for example, `https://hc-ping.com/<uuid>`), and use that as the value. The resource adds the appropriate start and failure paths automatically. Healthchecks.io documents this dead-man/heartbeat setup in its [cron monitoring guide](https://healthchecks.io/docs/monitoring_cron_jobs/) and supports the start, success, and failure signals used by this resource through its [Pinging API](https://healthchecks.io/docs/http_api/).

Artifacts below 64 MiB use a single R2 PUT by default. Larger artifacts use multipart upload with bounded concurrency. A failed upload remains in staging and is recorded for retry on resource start and every 15 minutes while the resource is idle.

Every seventh successful direct upload is downloaded again and fully verified by default. This checks the downloaded bytes against the local SHA-256 and then authenticates, decrypts, decompresses, and validates the artifact manifest. Set `backup_remote_full_verify_every` to `0` to disable scheduled remote verification. To verify the latest remotely recorded artifact immediately from the server console:

```text
backup verify remote
```

## Restore verification

Point restore verification at a dedicated, empty scratch database using the settings in the complete `server.cfg` example. Never reuse a schema containing data.

Every seventh locally valid backup is restored into the scratch database and compared with the manifest’s schema fingerprint, table counts, row counts, and content digests. The scratch schema is cleaned afterward. The verifier refuses a connection that identifies as the live database and refuses a nonempty scratch database without deleting anything.

Force verification of the latest locally recorded artifact from the server console:

```text
backup verify
```

## Local retention

Local staging retention uses the optional limits in the complete `server.cfg` example. It runs at resource startup, after successful backups, and after pending R2 uploads complete.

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
