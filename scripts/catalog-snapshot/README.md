# Plugin catalog snapshot

Commands: `pnpm catalog:snapshot --help`, `pnpm catalog:publish --help`, `pnpm catalog:verify --help`.
Snapshots run ~290 MB; keep them and rule files outside this repository.

## Operational rules

- **One operator, one machine at a time.** `catalog:publish` locks per site on the local machine and
  re-reads live `manifest.json` before deploying, but cannot lock across machines.
- **Rollback (Firebase Console only; pinned CLI has no rollback command):** open Hosting -> site ->
  release history -> Roll back on the target release. A rolled-back release drops the newer release's
  files, so in-flight installs from the rolled-back index can fail. Because `catalog:publish` cannot
  detect when a rollback happened, wait 65 minutes after rolling back before publishing again, and
  pass the rolled-back release's snapshot as `--previous`.

## One-time Firebase Hosting setup

Pass `--project "$PROJECT"` (or set `OPENSTEER_CATALOG_GCP_PROJECT`):

1. `pnpm dlx firebase-tools@15.34.2 projects:addfirebase "$PROJECT"`
2. `pnpm dlx firebase-tools@15.34.2 hosting:sites:create opensteer-catalog --project "$PROJECT"`
3. Create a dedicated service account with **Firebase Hosting Admin** on the project and deploy via
   Application Default Credentials (do not deploy as a personal account).
4. Run `pnpm catalog:publish --first ...` and verify with `pnpm catalog:verify` against
   `https://opensteer-catalog.web.app/index.json`.
5. In Firebase Console -> Hosting -> `opensteer-catalog`, add custom domain `catalog.opensteer.com`
   and copy the wizard's exact DNS records into Porkbun (`opensteer.com`). Keep the ownership TXT
   record permanently; add no other A/AAAA/CNAME for `catalog`. Use Advanced setup (`_acme-challenge`)
   if moving a name that already serves traffic.
6. Once the certificate is active, run `pnpm catalog:verify` against
   `https://catalog.opensteer.com/index.json`.
