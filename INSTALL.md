# Installation and upgrades

## Install a release

1. Download the `feather-backup-v<VERSION>.zip` asset from the GitHub Release. Do not use an automatically generated GitHub source archive as the deployable resource because it may not contain the validated production bundle.
2. Extract the enclosed `feather-backup` directory into the server's resources directory, for example `resources/[standalone]/feather-backup`.
3. Do not copy `node_modules` to FXServer. The checked-in `dist/server.js` contains the resource's runtime dependencies.
4. Add the settings from the complete `server.cfg` example in [README.md](README.md). Settings and secrets live in `server.cfg`, not in this resource directory.
5. Start FXServer and run `backup doctor` in the server console.
6. Resolve every failed doctor check. The dead-man check may remain disabled during development, but R2 and scratch restore verification are recommended before production use.
7. Run `backup now install-verification`, then `backup status` and `backup verify remote` when R2 is enabled.

The resource is framework-agnostic. It needs a MySQL/MariaDB connection but does not need Feather Framework, oxmysql, or another gameplay framework at runtime.

The release includes source code under MPL-2.0 as well as `THIRD_PARTY_NOTICES.txt`. Preserve both files when redistributing the resource or a modified build.

## Durable staging

The default staging directory is `backups/` inside `feather-backup`. Replacing or deleting the resource directory can therefore delete local artifacts and `backup-state.json`. R2 should be the durable copy in production.

For staging that survives replacement of the application resource, create a separate valid resource directory such as `feather-backup-data`, grant access in `server.cfg`, and select it:

```cfg
add_filesystem_permission feather-backup write feather-backup-data
set backup_staging_resource "feather-backup-data"
```

Protect this directory as operational data. Do not publish it, package it, or commit it.

## Upgrade

1. Confirm `backup status` has no `currentJob` and no unexpected pending uploads.
2. Keep at least one verified remote artifact and a separately stored copy of its encryption key.
3. Stop `feather-backup`.
4. Back up the active staging directory, including `backup-state.json`, before replacing files.
5. Replace the application files with the contents of the new release ZIP. Never delete the separate staging resource.
6. Review release notes and the current `server.cfg` example for new settings. Defaults preserve omitted optional settings unless the release notes say otherwise.
7. Start the resource and run `backup doctor`, `backup status`, and a manual backup.

Do not rotate `backup_encryption_key` merely as part of an upgrade. Old artifacts require the key that encrypted them. If a key must change, retain the old key securely and label which artifact dates use it.

## Recovery CLI installation

The release ZIP also contains the companion recovery CLI source. It is not needed by FXServer. On a trusted recovery workstation with Node.js 22:

```powershell
npm ci --omit=dev
node .\cli\index.js --help
```

Installing production dependencies is required for CLI restore operations. Follow [RECOVERY.md](RECOVERY.md); never copy the recovered dependencies into the FXServer deployment.
