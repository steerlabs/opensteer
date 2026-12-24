# Plugin catalog snapshots

A release is four commands. Each one's `--help` has its options.

```sh
pnpm catalog:snapshot --out <dir> --feed <index.json URL> --artifacts <built Mac plugins> \
  --previous <live snapshot>
pnpm catalog:sign --dir <dir> --key <private key file>
pnpm catalog:publish --dir <dir> --site <site id> --previous <live snapshot>
pnpm catalog:verify --feed https://catalog.opensteer.com/index.json --manifest <dir>/manifest.json
```

Publish before you release a Host that carries the same `plugins/defaults.lock.json`: a new Home's
Macs download those apps from the catalog. The publish lock is local to one machine. Coordinate releases to the same site across machines.

## What a Host accepts

A Host takes an index only when a key in `plugins/catalog-keys.json` signed it (`index.json.sig`)
and its `epoch` is higher than the last one that Host read. Each snapshot gets a new epoch from the
clock. Every document, icon and Mac app is at the path its SHA-256 names. A release keeps the
documents and icons the previous index named, and every Mac app any release had: a person can go back
to an old version. `manifest.json` lists them all, so each snapshot takes them over from the live one,
and a publish refuses one that lacks any.

## Signing key

Make it once with `pnpm catalog:key --out <file>`, outside this repository. Back the file up and
commit `plugins/catalog-keys.json`. Hosts built before that commit refuse the catalog. To replace a
key, make the next one, release a Host that pins both, then sign with the new one.

## Our own plugins

`pnpm catalog:snapshot` lists plugins from [`plugins/`](../../plugins/README.md):

- `first-party.json` (`--first-party <file>` to override, `--no-first-party` to omit):
  - `apps`: plugins the Home runs. Entries with `replaces` take the replaced upstream entry's slot,
    category and icons (unless overridden). Entries without `replaces` are placed at the top of the
    feed. Every one must resolve at least one valid light or unthemed icon (for example from
    `replaces` or `iconsFrom`).
  - `rename`: upstream entries listed under another ID and name, because one of ours has theirs.
  - `remove`: upstream entries removed with a documented `reason` and optional `keep` counterpart id.
- `plugins/defaults.lock.json` (`--local <file>` to override, `--no-local` to omit): the plugins a Mac
  runs, each with its document as the Host carries it. `--artifacts` holds their apps. Refresh the
  lock with `pnpm plugins:lock --artifacts <dir>` first.

Every snapshot build enforces unique IDs, unique normalized display names and unique package names
across the entire `index.json`.

## A development catalog

A Host started with `OPENSTEER_PLUGIN_CATALOG_URL` set to a loopback address reads its index there,
unsigned. To try built Mac plugins alone, write a lock whose apps are served from the same place, take
a snapshot of it over an empty upstream index and serve the directory:

```sh
pnpm plugins:lock --artifacts <built Mac plugins> --out <lock> --site http://127.0.0.1:8080/
mkdir <cache> && echo '{"version":1,"apps":[]}' > <cache>/index.json
pnpm catalog:snapshot --out <dir> --offline --cache <cache> --no-first-party --local <lock> \
  --artifacts <built Mac plugins>
```

## Firebase Hosting

Create the `opensteer-catalog` site in the target project. Publish the first snapshot with `--first`
and verify `https://opensteer-catalog.web.app/index.json`. Add `catalog.opensteer.com` in Firebase
Hosting, apply the supplied DNS records and keep the ownership TXT record. Once the certificate is
active, verify `https://catalog.opensteer.com/index.json`.

## Rollback

Hosts refuse an older epoch, so never roll back in Firebase Hosting. Rebuild the earlier snapshot
from its download cache (`--offline`) with the live one as `--previous`, which gives it a new epoch,
then sign and publish it. A Mac
plugin's app is never updated to a lower build: withdraw a bad one by building the good code again
with a higher build number.

`pnpm plugins:lock` records an epoch as well, and a Host takes no index older than its own lock.
After changing the lock, publish a new snapshot before the Host that carries it is released.
