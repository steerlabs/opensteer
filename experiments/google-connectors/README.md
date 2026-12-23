# Google connector packages

Staging CLI: `pnpm exec tsx scripts/google-connectors/export-catalog-entries.ts --help`.

The 16 connectors are grouped by Google Cloud project and track.

| Track | Google Cloud project       | Connectors                                                                      |
| ----- | -------------------------- | ------------------------------------------------------------------------------- |
| 2A    | `opensteer-apps-prod`      | Drive Picker, Gmail Send, Docs, Sheets, Slides, Tasks, Contacts and Chat spaces |
| 2B    | `opensteer-apps-prod`      | Photos Picker, Search Console, Analytics and BigQuery                           |
| 3     | `opensteer-workspace-prod` | Gmail mailbox, Drive read, Drive read and write, and Chat history               |

Limit BigQuery IAM to query jobs and the target datasets. Track 3 requires Google restricted
scope verification and a CASA assessment before publication.

Qualify OAuth scopes, connected account, and token refresh end to end on the target Cloud project
before publishing a track. To ship a qualified connector to `catalog.opensteer.com`, add it to
`scripts/catalog-snapshot/first-party.json` (with `replaces` when superseding a legacy entry) and
publish through `pnpm catalog:snapshot`, `pnpm catalog:publish --previous <live-snapshot>`, and
`pnpm catalog:verify`.
