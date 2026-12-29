# Connecting an agent

Choose **Connect an agent** on the first page or in **Settings → Agents**, then
Claude, ChatGPT or another agent. Opensteer copies the address your agent needs
and says where it goes. For manual setup, use the MCP address shown there. It
ends in `/mcp` and uses Streamable HTTP. A local address works on the Mac
running your Home.

- **OAuth** opens Opensteer so you can choose what to share and when the agent
  needs to ask. MCP clients can use OAuth discovery and PKCE (`S256`).
- **Access token** is available for clients without OAuth. Copy the token when
  it appears and configure it as a bearer token in the client.

The MCP `initialize` response includes instructions for this connection.
`discover` lists shared resources. You can change what you share in
**Settings → Agents**. When an agent proposes a change to its grant, you
review the change before it takes effect.

Once you're signed in, you can change permissions and answer approval requests
without Touch ID, Face ID or signing in again. Connected agents must still ask
each time they want to use a [saved login or card](passwords.md).

The agent has its own page with what it may use, its tabs and tasks, and what it
did. **Stop** interrupts its work and blocks new calls until you select
**Resume**. It ends the agent's work in its own tasks, and in yours only the
agent's part. Its automations and the plugins it made rest too. A message you
write to one of its tasks meanwhile waits until you resume the agent.
**Disconnect** ends the connection.

You can give an agent a browser of its own. It starts signed out, and other agents
can't use it unless you give it to them.

## How an agent follows a request

1. Use `opensteer_commands` to find an operation. Pass its `type` to get the
   input schema and the sources for IDs. Use `opensteer_state` or the named
   read to get current values.
2. Send the command with `opensteer_command`. If the result is `pending`,
   keep the `requestId`. The agent can share the returned Opensteer link,
   explain the request or keep working. You can also open it on the agent’s own page.
3. Check `waitingFor`. With `approval`, you can allow or decline the proposed
   change. With `person-action`, you complete a step such as signing in to
   the named account. An answer to `ask_person` never grants permission.
4. Call `opensteer_request_read` with the ID to check the result. Optional
   `waitMs` waits up to 25 seconds. A timeout leaves the request open.
   Check the outcome before reporting success.

Connected agents get the pending result immediately. Inside an Opensteer
task, `onPending` defaults to `hold` to wait in the call. Choose `notify` to
continue working and resume the task when the request settles, or `return`
to handle follow-up yourself. When several calls share a request, the
receipt tells each caller how it will receive the answer.

For a command that needed approval, a held call returns `answered` with an
`outcome`. Check `outcome.status` before reporting success. A separate
request read can still show `approved-running` while the change is underway.

### Example of an agent requesting sign-in

An agent with access to AI accounts reads `opensteer_state` with
`area: "engines"`. To request sign-in to Muse Code, it sends
`harness.authentication.begin` with the account's `environmentId` and
`harnessInstanceId`. If the account has several connections, the agent
also specifies the `connectionSlot`.

If the account is already ready, the command returns `done`. Otherwise,
when sign-in is available, the agent gets a request link. You open it and
follow the steps on your device. The code and provider link stay out of
the agent's response. Once the Home verifies the account, the request
reads `done-by-person`. Finishing in **Settings → AI** works too.
