# Gmail OAuth review build

This prototype requests only the sensitive `https://www.googleapis.com/auth/gmail.send` scope. It supports sending messages while leaving Gmail inbox reads, search, and draft management outside the grant. The scope requires sensitive-scope verification for public use and avoids restricted-scope security assessment (CASA). A future `gmail.modify` integration would need a separate restricted-scope review because it adds mailbox reads and changes. [Gmail scope guidance](https://developers.google.com/workspace/gmail/api/auth/scopes)

## Demo checklist

1. Install this folder as a plugin in a separate test deployment using a review Host with MCP `2026-07-28` support. Enable Gmail API and Gmail MCP API in the review Google Cloud project. Register a Web application OAuth client for an AI-powered agent with the exact redirect shown by the Host. Connect a dedicated test account and record the English consent screen. [Gmail MCP setup](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server)
2. Run **Check connection** and confirm that the catalog exposes only `send_message`. The check queries the MCP catalog using the account's bearer. Google returns `401 invalid_token` when the request includes an invalid bearer, even though it publishes the catalog to anonymous callers. The check verifies bearer acceptance and endpoint reachability without reading the mailbox or sending a message.
3. Compose a new message addressed to a second test account with subject **Opensteer Gmail review** and a synthetic text body. Confirm that Opensteer displays the recipient, subject, and body before sending. Decline and verify in Gmail that no message arrived. The prototype requires inline message content that fits the Host's 4,000-character argument preview. Draft IDs and automatic signature insertion are disabled. [Gmail send reference](https://developers.google.com/workspace/gmail/api/reference/mcp/tools_list/send_message)
4. Ask again and approve the Opensteer request. If Google presents a form, choose **Don't allow** and verify that no message arrived. Try again and approve each prompt, then verify that the test recipient received exactly one message with the reviewed subject and body. [Google form approvals](https://developers.google.com/workspace/guides/mcp-elicitation)
5. Remove the account in **Plugins → Connected accounts**. Verify that the grant was revoked at Google and that sending again requires reconnecting.

The plugin discovers tool metadata as needed and omits the Workerd SQLite cache.
