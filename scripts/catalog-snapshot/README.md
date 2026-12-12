# Plugin catalog snapshots

See `pnpm catalog:snapshot --help`, `pnpm catalog:publish --help` and
`pnpm catalog:verify --help`. The publish lock is local to one machine.
Coordinate releases to the same site across machines.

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
