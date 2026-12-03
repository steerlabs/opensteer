# Google Calendar OAuth review build

This plugin requests `https://www.googleapis.com/auth/calendar.events` and connects to the official Google Calendar MCP server. It exposes event listing, creation, rescheduling, and deletion. Opensteer asks the user before writes and forwards any approval Google requests.

## Catalog installation for review

In the review Host's catalog feed, use the entry ID `google-calendar-mcp` with display name **Google Calendar**. Use `@opensteer-plugins/google-calendar-mcp` as the entry package, the source document's package, and the bundled `package.json` name. Serve the source document below the feed URL and set the entry's `sha256` to the SHA-256 of its exact bytes.

Select **Install** on that catalog entry. The Web sends `plugins.install` with `source: { kind: "catalog", catalogId: "google-calendar-mcp" }`. The Host resolves the source from the feed and records `author: "catalog"` for the installed version. Connect uses the active version's author and names the provider **Google Calendar**. Approval cards use the author of the version that requested the approval. A folder or custom URL install creates an agent-authored version.

## Run the review workflow

1. Build the workspace `apps` framework and the review Host. Install **Google Calendar** through its review catalog entry. The Host links its bundled framework when it builds the plugin. Reinstall the catalog version whenever the review Host's framework changes.
2. Use a review deployment whose linked Opensteer Account advertises `google-calendar-mcp` with placement host `calendarmcp.googleapis.com` and scope `https://www.googleapis.com/auth/calendar.events`. Open **Connect Google Calendar**, use the Opensteer OAuth option, and connect a dedicated Google test account.
3. In a clean browser, start connection from Opensteer. Record the complete Google consent screen in English, including the expanded Calendar event permission.
4. Run the Calendar demo below. In **Plugins → Connected accounts**, remove the test account to delete its local credentials and request revocation from Google. Verify that a later call requires a new connection. Document the model, data retention, and deletion behavior of the build before requesting production data access.

## Loopback testing with a custom OAuth client

In the Google Cloud test project, enable Calendar and Calendar MCP. Register a Web application OAuth client with **Use this client for an AI-powered agent** selected and the exact loopback callback shown by the review Host. In Opensteer, choose **Connect** and **Use your app** to enter that client's credentials. Sign in with the dedicated Google test account and answer any review prompts in **Needs you**.

Once connected, **Check connection** runs an authenticated `list_events` read with a page size of one and discards the response. The plugin fetches MCP tool metadata without caching it.

## Calendar demo

Seed the test account's primary calendar with a private event named **Sample planning session**. Use a future date and show the calendar's time zone.

1. In Opensteer, list events for that day and identify **Sample planning session**.
2. Ask to create a private event named **Opensteer review demo** on that day from 10 to 10:30 a.m., without guests. Approve each displayed request. Refresh Google Calendar and open the new event to show its title and time.
3. Ask to move the event to 11 a.m. Decline the Opensteer approval and refresh Google Calendar to show the event still starts at 10 a.m. If a later test shows a Google approval form, use **Don't allow** to verify the same behavior at Google.
4. Ask again, approve the change, and show the 11 a.m. start in Google Calendar.
5. Ask to delete **Opensteer review demo**. Approve the request, refresh Google Calendar, and show the original sample event is still present.

**Scope justification.** Opensteer needs event access to find an event the user can view and create, change, or delete an event the user has asked it to manage. The Google Calendar MCP setup documents `calendar.events` for event writes. The read-only scope cannot perform those changes. The prototype does not request calendar management, sharing, settings, Gmail, or Drive permissions.

[Calendar MCP setup](https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server) · [Google approval prompts](https://developers.google.com/workspace/guides/mcp-elicitation) · [OAuth submission](https://support.google.com/cloud/answer/13461325?hl=en)
