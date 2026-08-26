# Compatibility evidence

This file records completed tests; it is not a blanket compatibility claim. A version is listed only after an encrypted dump, artifact verification, restore, and digest/schema comparison have run successfully.

| Database | Environment | Node/runtime | Schema matrix | Failure matrix | Notes |
|---|---|---|---|---|---|
| MariaDB 10.4.34 | Official `mariadb:10.4` container, Ubuntu 20.04, x86-64 | Node.js 22.13.1 CLI on Windows | Pass: 8 tables, 5,007 rows | Pass | Includes geometry, JSON, generated columns, FK cycle, temporal extremes, and streamed table. |
| MariaDB 10.6.28 | Official `mariadb:10.6` container, Ubuntu 22.04, x86-64 | Node.js 22.13.1 CLI on Windows | Pass: 8 tables, 5,007 rows | Pass | Companion restore and resource Tier-2 restore both passed with schema fingerprint version 2. |
| MariaDB 11.4.13 | Official `mariadb:11.4` container, Ubuntu 24.04, x86-64 | Node.js 22.13.1 CLI on Windows | Pass: 8 tables, 5,007 rows | Pass | Companion restore and resource Tier-2 restore both passed with schema fingerprint version 2. |
| MariaDB 12.3.2 | Official `mariadb:lts` container, x86-64 | Node.js 22.13.1 CLI on Windows | Pass: 8 tables, 5,007 rows | Pass | Also passed a real Feather Framework dataset: 22 tables and 80 rows. |
| MariaDB 12.3.2 | Official `mariadb:lts` container, x86-64 | Windows FXServer Node.js 22.22.0 | Partial | Partial | Resource startup, doctor, local backup, Tier-2 scratch restore, R2 upload/download verification, Discord, and retention passed. |
| MySQL 8.0.46 | Official `mysql:8.0` container, x86-64 | Node.js 22.13.1 CLI on Windows | Pass: 8 tables, 5,007 rows | Pass | Companion restore and resource Tier-2 restore both passed with schema fingerprint version 2. |
| MySQL 8.4.11 | Official `mysql:8` container, x86-64 | Node.js 22.13.1 CLI on Windows | Pass: 8 tables, 5,007 rows | Pass | Companion restore and resource Tier-2 restore both passed; schema-equivalent charset spelling is normalized by fingerprint version 2. |

## Matrix coverage

The schema matrix covers signed and unsigned 64-bit bounds, maximum-precision decimals, every binary byte value, JSON, escaped utf8mb4 text, zero and fractional temporal values, BIT/ENUM/SET, geometry, virtual and stored generated columns, mixed collations, reserved and escaped identifiers, a foreign-key cycle, an empty table, and a 5,000-row streamed table.

The failure matrix covers wrong keys, truncated artifacts, modified ciphertext, nonempty restore refusal with data-preservation proof, restore-lock contention, R2 authentication/throttling/timeout/server failures, remote metadata and download mismatches, healthcheck cleanup, multipart cleanup configuration, and persistent upload-queue recovery.

The runtime-fault matrix alters the source schema immediately after a consistent snapshot begins and kills the database connection during a separate active backup. Both jobs must fail, and neither incomplete artifact may pass authentication and verification.

A real Cloudflare R2 multipart probe uploaded an 8,391,795-byte authenticated artifact using a 5 MiB threshold, confirmed its remote metadata, downloaded and fully verified all 10 records, and deleted the test object successfully.

A separate real R2 interruption probe started a 20,971,520-byte multipart upload with one-part concurrency, aborted after the first completed 5 MiB part, confirmed that no completed object existed, and confirmed that R2 retained zero orphaned multipart sessions.

Restart recovery tests persist a running job and pending upload, then construct a new manager instance. The old job is recorded as abandoned, `currentJob` is cleared, stale managed partials are removed, fresh and unrelated partials remain untouched, completed pending artifacts remain protected, and queued upload recovery succeeds.

Staging-capacity tests reject a configured free-space reserve before opening a database connection and inject `ENOSPC` after a partial artifact is created. Both paths report failure, clear the active job, leave success timestamps unchanged, and remove every managed incomplete artifact.

The sustained-memory matrix dumped and restored 50,000 rows containing 25.6 MB of incompressible binary payload. Continuous 5 ms sampling measured 16,308,712 bytes of peak heap growth and 24,371,200 bytes of RSS growth while producing and verifying a 28,088,256-byte artifact.

The complete 45-test suite and production bundle build pass inside the official `node:22-bookworm` Linux x86-64 container. This validates the portable Node layer, but not Cfx-specific resource behavior on a Linux FXServer host.

## Outstanding coverage

- Linux FXServer Node.js 22
- Independent recovery walkthrough by someone other than the implementer

Version 0.1.0-rc.2 should remain a release candidate until both items above pass. The portable Node layer, supported database matrix, Windows FXServer path, failure injection, real R2 multipart behavior, and measured-memory workload are complete as recorded above.
