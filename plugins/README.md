# Plugins

Each folder is one of our plugins, named by its catalog ID. The catalog's other plugins come from
upstream.

- **A plugin the Home runs** is a package: `index.ts`, `package.json` and any other file the plugin
  engine accepts (`migrations/`, `ui/`, more source). `README.md` and dotfiles stay here.
- **A plugin a Mac runs** has a `catalog.json`: its name, description, oldest macOS, the macOS
  permissions it asks for and its app's name. The rest is that app: a Swift package on
  `packages/mac-plugin-kit`, the tools it serves (`Sources/App/tools.json`), and `app.json`, its build
  number and what macOS shows as it asks for a permission. Raise the build number to ship a change.
  `pnpm build:mac-plugins` builds it.
- `icon.svg` or `icon.png` is its catalog icon. A connector that replaces an upstream entry keeps
  that entry's icon.

`defaults.lock.json` holds the exact documents every Host build carries for the plugins a new Home
gets: Suggestions and the four Mac plugins. `pnpm plugins:lock` writes it, and CI checks it is
current. An entry marked `fixture` has no built app yet. `catalog-keys.json` holds the public keys
that may sign the catalog. The release workflow stops while a `fixture` or an empty key list remains.

To ship a plugin the Home runs, qualify it, add it to `scripts/catalog-snapshot/first-party.json`
(with `replaces` when it supersedes an upstream entry) and publish the catalog as
[scripts/catalog-snapshot/README.md](../scripts/catalog-snapshot/README.md) says.

## Google connectors waiting for qualification

Qualify OAuth scopes, connected account, and token refresh end to end on the target Cloud project
before shipping a track. The 16 connectors are grouped by Google Cloud project and track.

| Track | Google Cloud project       | Connectors                                                                      |
| ----- | -------------------------- | ------------------------------------------------------------------------------- |
| 2A    | `opensteer-apps-prod`      | Drive Picker, Gmail Send, Docs, Sheets, Slides, Tasks, Contacts and Chat spaces |
| 2B    | `opensteer-apps-prod`      | Photos Picker, Search Console, Analytics and BigQuery                           |
| 3     | `opensteer-workspace-prod` | Gmail mailbox, Drive read, Drive read and write, and Chat history               |

Limit BigQuery IAM to query jobs and the target datasets. Track 3 requires Google restricted scope
verification and a CASA assessment before publication.

In the catalog, Drive, Docs, Sheets, Slides and Tasks are `productivity`; Gmail, Chat and Contacts
`communication`; Photos Picker `media`; Search Console, Analytics and BigQuery `analytics`.
