# Connecting an agent

Open **Settings → Connected agents** and choose a setup method for your client.
For manual setup, use the MCP address shown there. It ends in `/mcp` and uses
Streamable HTTP. A local address works on the Mac running your Home.

- **OAuth** opens Opensteer so you can choose what to share and when the agent
  needs to ask. MCP clients can use OAuth discovery and PKCE (`S256`).
- **Access token** is available for clients without OAuth. Copy the token when
  it appears and configure it as a bearer token in the client.

The MCP `initialize` response includes instructions for this connection.
`discover` lists shared resources. An agent can use `access_request` to ask
for additional access on a device where **Let agents use** is on.

The agent has its own activity view. **Stop** interrupts its work and blocks
new calls until you select **Resume**. **Disconnect** ends the connection.
