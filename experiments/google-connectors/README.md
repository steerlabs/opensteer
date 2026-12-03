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
- Both Chat profiles expose `list_memberships` as requested. Google requires `chat.memberships.readonly` for this tool and for participant filters in conversation search. The bundled grants preserve their reviewed scope sets, so Google can reject those operations. Chat sending requires the Cloud Chat app setup. [Google Chat tool scopes](https://developers.google.com/workspace/chat/api/reference/mcp/tools_list/list_memberships)
- Drive Picker requests a per-file grant through OAuth. The Host and broker handle file selection and completion. Photos Picker exposes the session and selected-media APIs. Browser handoff, user-driven polling, and media import belong to the Host workflow. [Drive Picker redirect flow](https://developers.google.com/workspace/drive/picker/guides/desktop-mobile-picker) · [Photos Picker sessions](https://developers.google.com/photos/picker/guides/sessions)
- BigQuery dry-runs one GoogleSQL SELECT and requires Google to confirm its statement type. It returns one bounded result page, with a 1 GiB default and a 10 GiB hard ceiling on billed bytes per query. Cloud IAM controls which projects and datasets are accessible. The tool can return a job reference when execution is still in progress. [BigQuery query contract](https://docs.cloud.google.com/bigquery/docs/reference/rest/v2/jobs/query)

## Stage a catalog update

Use a new output directory outside the checkout. Select `2a`, `2b`, or `3` for an approved track, or `all` for qualification.

```sh
pnpm exec tsx scripts/google-connectors/export-catalog-entries.ts \
  --track 2a --out /tmp/google-connectors-2a \
  --base-index /tmp/current-catalog-index.json
```

With `--base-index`, the exporter appends entries to that index and stages the new content-addressed source files. The existing entries continue to refer to the source files and icons already in the catalog. A duplicate ID fails the export. Without `--base-index`, the output is a standalone feed for testing. Upload new source files before replacing the published index.
