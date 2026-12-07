# Desktop

Electron app bundling a Personal Host, PostgreSQL, Node, cloudflared, Runner, and signed macOS
helpers. Use `pnpm dev` for day-to-day work.

## Contributor package (unsigned)

Requires Node, pnpm, Go, Xcode command line tools, `pnpm install --frozen-lockfile`, and:

- `OPENSTEER_PERSONAL_RUNTIME_POSTGRES_SOURCE`: relocatable PostgreSQL 18 (`bin/postgres`,
  `bin/initdb`, `bin/pg_isready`, `bin/pg_dump`, `bin/pg_restore`, `bin/psql`, `lib/` with
  `dict_snowball` and `plpgsql`, `share/`, relative `@loader_path` libs). Optional
  `OPENSTEER_PERSONAL_RUNTIME_LEGACY_POSTGRES_17_SOURCE` supplies minimal PostgreSQL 17
  (`bin/postgres`, `lib/`, `share/`) for automatic 17 → 18 data upgrades.
- `OPENSTEER_PERSONAL_RUNTIME_NODE_SOURCE`: Node distribution with `bin/node`.
- `OPENSTEER_CLOUDFLARED_BINARY_SOURCE`, `OPENSTEER_CLOUDFLARED_RELEASE_VERSION` (>= 2025.4.0),
  `OPENSTEER_CLOUDFLARED_BINARY_SHA256` (lowercase).

```sh
pnpm --filter @opensteer/desktop package:mac:contributor
```

Output: `apps/desktop/release/contributor/mac-arm64/` (or `mac/`). Ad-hoc signed (refuses signing
inputs); computer use and Passwords require signed helpers (`pnpm dev` or `package:mac` — see
[Signing](../../docs/releases.md#signing)). Agent Phone is bundled only if `pnpm build:agent-phone`
ran first.

On arm64 macOS with Android SDK and JDK, fetch pinned inputs and package in one step:

```sh
pnpm desktop:build-release --unsigned --out /absolute/directory/outside/the/checkout
```
