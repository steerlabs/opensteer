# Plugin catalog snapshots

See `pnpm catalog:snapshot --help`, `pnpm catalog:publish --help` and
`pnpm catalog:verify --help`. The publish lock is local to one machine.
Coordinate releases to the same site across machines.

## First-party overlay and catalog invariants

`pnpm catalog:snapshot` applies `scripts/catalog-snapshot/first-party.json` by
default (pass `--first-party <file>` to override or `--no-first-party` to omit):

- `apps`: first-party connector packages in this repository (`index.ts` and
  `package.json`). Entries with `replaces` take the replaced upstream entry's
  slot, category and icons (unless overridden). Entries without `replaces` are
  placed at the top of the feed. Every first-party entry must resolve at least
  one valid light or unthemed icon (for example from `replaces` or `iconsFrom`).
- `remove`: upstream entries removed with a documented `reason` and optional
  `keep` counterpart id.

Every snapshot build enforces unique normalized display names and unique package
names across the entire `index.json`.

## Firebase Hosting

Create the `opensteer-catalog` site in the target project. Publish the first
snapshot with `--first` and verify `https://opensteer-catalog.web.app/index.json`.
Add `catalog.opensteer.com` in Firebase Hosting, apply the supplied DNS records
and keep the ownership TXT record. Once the certificate is active, verify
`https://catalog.opensteer.com/index.json`.

## Rollback

Use the site's release history in Firebase Hosting. Cached indexes may still
refer to files from the newer release. Wait 65 minutes before publishing again
and pass the restored snapshot as `--previous`.
