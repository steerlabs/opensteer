# Hosted app publishing

A share link opens a hosted copy with its own data. The Home sends the archive
to R2. The publisher deploys it, and the edge serves static files or routes
requests to the app's server. A new version can keep the same address when
switching between static and server hosting.

## Deployment

The [configuration schema](../../apps/hosted-apps/src/config.ts) lists required
settings by role. [Account](../account/account.env) authorizes publishing.
For a migration, finish the import below before starting the publisher.

- Build the `hosted-apps` and `hosted-apps-worker` targets in the
  [Containerfile](../container/Containerfile). Deploy them using [edge.toml](edge.toml)
  and [publisher.toml](publisher.toml), respectively. Set `HOSTED_APPS_PROXY_IMAGE`
  to the digest of the [proxy](../../apps/hosted-apps/proxy) image.
- The edge runs on the tenant organization's `opensteer-edge` network. The
  publisher and PostgreSQL run in the infrastructure organization. Allocate
  a private Flycast address for PostgreSQL on the edge network. The edge uses
  a direct session for `LISTEN`, reads `published_apps`, `published_app_access`
  and `published_app_deploys`, and updates visit and last-use timestamps.
- [BuildKit](buildkit.toml) runs on a separate network with a private Flycast
  endpoint for the publisher. The edge reads the static bucket. The publisher
  writes both buckets. Set a one-day expiration on the archive bucket's `uploads/` prefix.
- Point the publish hostname at the publisher and the wildcard at the edge.
  Verify TLS and the app domain's Public Suffix List entry before opening publishing.

By default, unshared servers have a seven-day grace period and idle shared
servers archive after 30 days. Archived apps retain mounted data. The owner
can republish to bring an archived app back online.

## Existing hosted apps

Before Account migration 0045, pause legacy changes and stop the new publisher.
Restore each existing volume to its own `os-app-v2-<appKey>` app on `net-<appKey>`.
Keep the original until the restored copy is verified.

Supply the publisher's database, encryption and Fly settings plus
`LEGACY_ACCOUNT_DATABASE_URL` and `LEGACY_HOSTED_APPS_SECRET_KEY`.
Pass a JSON map from legacy app IDs to restored volume IDs to the
[importer](../../apps/hosted-apps/src/migrate-legacy.ts).

```sh
pnpm --filter @opensteer/hosted-apps exec tsx src/migrate-legacy.ts /path/to/restored-volumes.json
```

Imported servers start archived. Confirm ownership, links, app settings and
data before retiring old resources. Local Home links need a new hosted link.

## Verify before cutover

Check a static publish and a server build, link revocation across replicas,
idle builder shutdown and archive recovery. A cancelled replacement should
leave the previous release available on the same link.
