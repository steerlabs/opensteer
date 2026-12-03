# Google connector packages

Each package contains the same two source files as the official Calendar MCP bundle. Connectors select a saved account per call. Workspace MCP tools use protocol `2026-07-28`. Opensteer approval precedes every mutation, and Google's form-based approvals stay in the provider's call flow.

| Track | Google Cloud project       | Contents                                                                                                          |
| ----- | -------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 2A    | `opensteer-apps-prod`      | Docs, Sheets, Slides, Tasks, People, Chat send, Gmail send, Search Console, Analytics, BigQuery, YouTube, and Ads |
| 2B    | `opensteer-apps-prod`      | Drive per-file access and Photos Picker sessions                                                                  |
| 3     | `opensteer-workspace-prod` | Gmail inbox, Drive read, Drive read/write, and Chat history                                                       |

The hosted OAuth registry and Host Picker handoffs are separate rollout changes. Before publishing a track, qualify the exact provider, OAuth scopes, connected account, and refresh behavior end to end. Track 3 also requires Google's applicable restricted-scope verification and assessment.

- Docs, Sheets, and Slides use known document, spreadsheet, or presentation IDs. Their read-only scope variants would expose only the corresponding read tools.
- People uses Google's `initialize` handshake with the pinned version. Release depends on qualification with the production OAuth project. Directory search requires its own `directory.readonly` grant.
- Both Chat profiles can search conversations with the space grant. Participant filters require an additional membership scope. Chat sending requires the Cloud Chat app setup. [Google Chat conversation search](https://developers.google.com/workspace/chat/api/reference/mcp/tools_list/search_conversations)
- Drive Picker requests a per-file grant through OAuth. The Host and broker handle file selection and completion. Photos Picker exposes the session and selected-media APIs. Browser handoff, user-driven polling, and media import belong to the Host workflow. [Drive Picker redirect flow](https://developers.google.com/workspace/drive/picker/guides/desktop-mobile-picker) · [Photos Picker sessions](https://developers.google.com/photos/picker/guides/sessions)
- BigQuery uses the `bigquery` OAuth scope because Google requires it for the `jobs.insert` dry run. Keep Cloud IAM permissions limited to creating query jobs and reading the intended datasets. The connector runs one GoogleSQL SELECT after the dry run confirms its statement type and byte estimate. Execution returns one bounded result page or an unfinished job reference, with a 1 GiB default and a 10 GiB ceiling on billed bytes. [BigQuery job insertion](https://docs.cloud.google.com/bigquery/docs/reference/rest/v2/jobs/insert)
- Google Ads API access comes from the OAuth client's Cloud project. An app manager can link one **Google Ads Legacy Developer Token** secret account to send the `developer-token` header on tool requests for compatibility with legacy configurations. Google accepts and ignores that header after the migration. The OAuth health probe uses Cloud project access. [Google Ads developer token sunset](https://developers.google.com/google-ads/api/docs/api-policy/developer-token)
- Ads search returns 50 rows by default and accepts a page size of up to 100. Pass its `nextPageToken` with the same customer, manager, and GAQL query. The connector reads one fixed Google Ads page per call, rejects provider pages larger than 16 MiB, and returns only the requested slice. [Google Ads paging](https://developers.google.com/google-ads/api/docs/reporting/paging)

## Stage a catalog update

Use a new output directory outside the checkout. Select `2a`, `2b`, or `3` for an approved track, or `all` for qualification.

```sh
pnpm exec tsx scripts/google-connectors/export-catalog-entries.ts \
  --track 2a --out /tmp/google-connectors-2a \
  --base-index /tmp/current-catalog-index.json
```

With `--base-index`, the exporter appends entries to that index and stages the new content-addressed source files. The existing entries continue to refer to the source files and icons already in the catalog. A duplicate ID fails the export. Without `--base-index`, the output is a standalone feed for testing. Upload new source files before replacing the published index.
