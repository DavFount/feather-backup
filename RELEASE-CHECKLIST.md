# Release checklist

## Version and repository

- [ ] `package.json`, `package-lock.json`, and `fxmanifest.lua` contain the same version.
- [ ] The version has not already been released as `v<VERSION>`.
- [ ] The working tree contains no credentials, backup artifacts, partial files, staging state, or `node_modules`.
- [ ] A project license has been deliberately selected and included, or the release is intentionally private/internal.
- [ ] `README.md`, `INSTALL.md`, `RECOVERY.md`, and `COMPATIBILITY.md` match current behavior.

## Automated validation

- [ ] `npm ci` succeeds on Node.js 22.
- [ ] `npm test` passes.
- [ ] `npm run build` succeeds and does not leave an unexpected `dist/server.js` diff.
- [ ] `node --check dist/server.js` succeeds.
- [ ] `npm run package` succeeds and its manifest contains only intended files.
- [ ] The GitHub Actions run uploads the ZIP and SHA-256 checksum artifact.

## Live validation

- [ ] `backup doctor` reports all required systems healthy.
- [ ] A manual backup succeeds and `backup status` records it.
- [ ] The artifact passes local authentication and verification.
- [ ] R2 upload and `backup verify remote` succeed when R2 is enabled.
- [ ] Scratch restore verification succeeds when configured.
- [ ] Discord and dead-man success/failure signals reach their destinations when enabled.
- [ ] Local retention preserves the newest and pending artifacts.

## Release-candidate exit criteria

- [ ] Windows FXServer Node.js 22 validation is recorded in `COMPATIBILITY.md`.
- [ ] Linux FXServer Node.js 22 validation is recorded in `COMPATIBILITY.md`.
- [ ] An operator other than the implementer completes `RECOVERY.md` against a disposable database.
- [ ] Base-table-only and staging-durability limitations are prominent in the release notes.

## Promotion

- [ ] Bump the version with `npm version <VERSION> --no-git-tag-version` and update `fxmanifest.lua` to match.
- [ ] Commit the version and release changes without creating a local tag.
- [ ] Push or merge the commit to `main`.
- [ ] Confirm the `Release` workflow passes and creates the expected GitHub prerelease or release.
- [ ] Download the published ZIP, verify it with the published SHA-256 file, and inspect its contents.
- [ ] Install the published ZIP on a clean test resource and run `backup doctor`.

The workflow creates prereleases for semantic versions containing a hyphen, such as `0.1.0-rc.1`. A version without a hyphen, such as `0.1.0`, creates a normal release. If `v<VERSION>` already exists, the workflow validates and uploads its build artifact but does not replace the existing release.
