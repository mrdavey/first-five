# Source releases

Source releases use a Git revision and its npm lockfile. Registry publication stays disabled. The supported verification environment is Node 24.7 or later on 24.x and desktop Chrome 158 or later. Automated Linux browser checks run under Xvfb. On-device readiness depends on the installed browser and model. Headless adapters have their own capability limits.

Build a local candidate into a fresh output directory from the repository root:

```sh
node scripts/source-release.mjs /tmp/first-five-release HEAD
```

The revision directory contains a prefixed source archive, SHA256SUMS and source.json with the full commit, file count, packaging tool versions and checks performed. A repeat build needs a new output directory. Verify the checksum with `shasum -a 256 -c SHA256SUMS` from the revision directory. Extract into a clean directory and install using `npm ci`. The versioned portable validators and examples travel with the source. Profiles, live configuration, recordings, local builds and credentials must stay outside the archive.

Before tagging, run the following in the extracted directory. Use Xvfb on Linux.

```sh
npx playwright install ffmpeg
npm run verify
node bin/first-five.ts capabilities
node bin/first-five.ts validate examples/beacon.test.json examples/beacon.request.json
```

Record the exact archive checksum, commit, Chrome version, npm version, test counts and observed limitations with the release. A generated archive receipt records packaging checks only. Review the deterministic export, retest and legacy storage checks in the verification output. The headed test checks how setup handles Chrome’s reported capabilities. Use the [device-only probe](setup.md#verify-your-setup) to verify live screenshot decisions on a compatible machine. Live promotion requires separate paired measurements. Create tags or publish artifacts only when authorized.

## Migration and rollback

Stop the runner before copying its entire run data directory and local configuration to a private backup. Keep the original release archive and checksum. Older runs retain their recorded settings. Missing frame permission keeps frames local. Older checkpoints with no decision interval use the original player. Durable request, test and evidence versions are independent of storage revisions.

To roll back, stop the new runner, install the previous archive and lockfile in a clean directory, and restore the backup into a separate run data directory. Verify that release can read its original history and replay an existing attempt before switching back. Keep any newer runs intact for later inspection.
