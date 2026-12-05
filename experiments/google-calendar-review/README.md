# Google Calendar OAuth review build

Scope: `https://www.googleapis.com/auth/calendar.events` (required by Google Calendar MCP for event
writes; read-only scope cannot create, move, or delete events).

## Review checklist

1. Serve catalog entry `google-calendar-mcp` (`@opensteer-plugins/google-calendar-mcp`) with exact
   `sha256` and install it via **Install** (catalog-authored). Link an Account advertising
   `google-calendar-mcp` (`calendarmcp.googleapis.com`). For custom loopback testing, enable
   Calendar + Calendar MCP in the test Cloud project and create a Web OAuth client with **Use this
   client for an AI-powered agent** and the Host's loopback redirect.
2. In a clean browser, connect a dedicated Google test account and record the full English consent
   screen (expanded Calendar permission).
3. Seed the test primary calendar with a future private event **Sample planning session**:
   - List events and identify **Sample planning session**.
   - Create **Opensteer review demo** (10:00–10:30, no guests), approve, and verify in Google Calendar.
   - Ask to move to 11:00, decline Opensteer approval (and Google approval form if shown), verify
     still 10:00; repeat and approve, verify 11:00.
   - Delete **Opensteer review demo**, approve, verify removed while **Sample planning session** remains.
4. Remove the account in **Plugins → Connected accounts**, verify Google revocation, and confirm a
   subsequent call requires reconnecting.

[Calendar MCP setup](https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server) · [Google approval prompts](https://developers.google.com/workspace/guides/mcp-elicitation) · [OAuth submission](https://support.google.com/cloud/answer/13461325?hl=en)
