# Google connector packages

Staging CLI: `pnpm exec tsx scripts/google-connectors/export-catalog-entries.ts --help`.

| Track | Google Cloud project       | External prerequisites                                                                                      |
| ----- | -------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 2A    | `opensteer-apps-prod`      | Chat space search only; People directory search needs `directory.readonly`.                                 |
| 2B    | `opensteer-apps-prod`      | BigQuery IAM limited to query jobs + target datasets; Ads is staged for qualification (`--track all`) only. |
| 3     | `opensteer-workspace-prod` | Requires Google restricted-scope verification and CASA assessment before publishing.                        |

Qualify OAuth scopes, connected account, and token refresh end to end on the target Cloud project
before publishing a track. To ship a qualified connector to `catalog.opensteer.com`, add it to
`scripts/catalog-snapshot/first-party.json` (with `replaces` when superseding a legacy entry) and
publish through `pnpm catalog:snapshot`, `pnpm catalog:publish --previous <live-snapshot>`, and
`pnpm catalog:verify`.
