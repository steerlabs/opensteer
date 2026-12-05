---
name: desktop-builds
description: GitHub release workflow dispatch and Stable promotion (`.github/workflows/release.yml`), signing/operator boundaries, and consistent Personal database/plugin backup and restore.
---

# Desktop builds and releases

Local build, install, packaging, draft-certification, plugin-runtime, and snapshot-restore commands
live in `--help`:

- `pnpm desktop:build-release --help` and `bash scripts/desktop-trial.sh --help`
- `pnpm desktop:install-local --help`
- `pnpm desktop:public-release --help`
- `pnpm exec tsx scripts/public-download/eu-run.ts --help`
- `pnpm exec tsx scripts/plugin-engine/measure-service.ts --help` and `pnpm exec tsx scripts/plugin-engine/stage-runtime.ts --help`
- `pnpm exec tsx apps/desktop/scripts/personal-database-snapshot-journey.ts --help`

## Operator and signing boundaries

- Tim alone operates signing keys, Apple accounts, and release credentials. Signed local installs,
  draft certification, and release publication run only on his request with his prepared config.
- Release builders consume a green `main` SHA; there is no local release requalification.
- Releases run one at a time and the next run picks up `main`'s newest green commit; do not cancel
  an in-flight release run by hand to let a newer merge through.
- Never publish an older insider after a newer one (the updater selects the first eligible entry).

## GitHub release workflows

Workflows run on the default branch (`main`) in `steerlabs/opensteer` (`.github/workflows/release.yml`):

- **Automatic insider**: green `main` CI starts an insider release automatically. After red `main`
  CI, rerun CI instead of dispatching a release.
- **Practice insider**:
  `gh workflow run release.yml --repo steerlabs/opensteer --ref main -f channel=insider -f publish=false`
  (repeat with `-f publish=true` only when authorized). If discovery reused a draft, the build is
  skipped and has no new run artifact; download the draft release (`vX.Y.Z-insider`, or
  `desktop-vX.Y.Z` for Stable) and verify it against its `release.json`, `SHA256SUMS`, and source
  SHA. Publishing requires the release launch check and verified assets; VM update journeys are
  optional.
- **Stable promotion**: pick a published insider newer than published Stable, ensure full green
  `main` CI (`gh workflow run ci.yml --repo steerlabs/opensteer --ref main`), then run
  `gh workflow run release.yml --repo steerlabs/opensteer --ref main -f channel=stable -f insider_tag=vX.Y.Z-insider`.
  Verify Stable and immutable insider provenance name the same source SHA and inspect the rebuilt
  launch-check evidence and draft before repeating with `-f publish=true` (waits for Tim's `publish`
  environment approval).
- **Previous-release baseline**: Personal epoch 53 started fresh; Hosts and apps inside each other's
  personal API window attach from version 58 on. Once a public release on the current epoch ships,
  changes preserving compatibility need a released-client journey with CI fetching that commit in
  shallow checkouts.

## Consistent plugin backup vs database snapshots

- Automatic pre-migration PostgreSQL snapshots (`<deploymentRoot>/snapshots/<UTC>-<fromVersion>/`,
  complete only when `snapshot.json` is present; newest three retained) exclude native browser
  storage and are not a consistent plugin backup.
- A consistent plugin backup stops the Deployment first, backs up PostgreSQL (including
  `plugin_engine`), the entire Host `plugins` directory (repositories, builds, plugin SQLite files
  and journal sidecars), and the Host credential key together, and restores all three together while
  writers stay stopped.
