# Google connector packages

Staging CLI: `pnpm exec tsx scripts/google-connectors/export-catalog-entries.ts --help`.

| Track | Google Cloud project       | External prerequisites                                                                                      |
| ----- | -------------------------- | ----------------------------------------------------------------------------------------------------------- |
| 2A    | `opensteer-apps-prod`      | Chat space search only; People directory search needs `directory.readonly`.                                 |
| 2B    | `opensteer-apps-prod`      | BigQuery IAM limited to query jobs + target datasets; Ads is staged for qualification (`--track all`) only. |
| 3     | `opensteer-workspace-prod` | Requires Google restricted-scope verification and CASA assessment before publishing.                        |

Qualify OAuth scopes, connected account, and token refresh end to end on the target Cloud project
before publishing a track. Upload new source files before replacing the published catalog `index.json`.
