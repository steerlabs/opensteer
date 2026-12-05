# Gmail OAuth review build

Scope: sensitive `https://www.googleapis.com/auth/gmail.send` (sensitive verification only; avoids
CASA restricted-scope assessment).

## Demo checklist

1. In the review Cloud project, enable Gmail API and Gmail MCP API; create a Web OAuth client for an
   AI-powered agent with the Host's redirect. Install this folder in a review Host, connect a
   dedicated test account, and record the English consent screen.
2. Run **Check connection** and confirm only `send_message` is exposed.
3. Compose a message to a second test account with subject **Opensteer Gmail review** and synthetic
   body. Confirm recipient, subject, and body are shown in approval, decline, and verify nothing arrived.
4. Repeat: approve Opensteer, decline any Google form (verify nothing arrived), then approve all
   prompts and verify exactly one message arrived.
5. Remove the account in **Plugins → Connected accounts** and verify Google revocation.

[Gmail scope guidance](https://developers.google.com/workspace/gmail/api/auth/scopes) · [Gmail MCP setup](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server) · [Google form approvals](https://developers.google.com/workspace/guides/mcp-elicitation)
