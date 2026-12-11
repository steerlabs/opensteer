# Connecting an agent

An agent reaches a person's Opensteer Home over MCP (Streamable HTTP) at:

```text
<home-origin>/mcp
```

`<home-origin>` is `http://127.0.0.1:<port>` for a Home on the person's Mac, or the `https://`
origin of a remote Home or an Opensteer Cloud Computer.

## Sign in with OAuth

A Home follows the MCP authorization flow, so an MCP SDK's OAuth client does this for you:

1. An unauthenticated `POST <home-origin>/mcp` answers `401` with a `WWW-Authenticate` header that
   names `<home-origin>/.well-known/oauth-protected-resource/mcp`.
2. That metadata names the authorization server, `<home-origin>/oauth/mcp`, with `/register`,
   `/authorize` and `/token`.
3. Register a public client (no secret) with `client_name` and `redirect_uris`. A redirect is
   `https://` or loopback `http://`.
4. Authorize with PKCE (`S256`). The person approves in Opensteer, where they choose what the agent
   may use and how often it must ask.
5. Exchange the code at `/token`. Send the access token as `Authorization: Bearer ost_mcp_...` on
   every request to `<home-origin>/mcp`.

Scopes are `opensteer` and `offline_access`; every connection gets both.

## Tokens

- An OAuth access token lasts one hour. Refresh at `/token` with `grant_type=refresh_token`.
- Each refresh rotates the refresh token. A retry by the same client for the same resource can
  recover the pair within 30 seconds while the successor is unused. Reuse of a retained retired token
  outside that retry window or after rotation of its successor disconnects the agent. Keep only the
  latest refresh token and keep it secret.
- A connection ends after 90 days unused, or when the person disconnects it.

## Without OAuth

For a client that cannot do OAuth, the person creates an access token in **Settings → Connected
agents** and gives it to the client. Send it the same way. It lasts until the connection ends.
Showing the token asks the person to confirm it's them first (see below).

## Changes only the person can make

Some changes to Opensteer need the person present, not only signed in: removing a device other
than the one in their hand, adding a computer or a phone, and showing an agent's access token.
The Home itself checks for one of two things:

- **A device proof.** The person's Mac (Touch ID) or phone (Face ID, fingerprint or the device
  passcode) prompts, then that device's key signs `opensteer-presence-v1`, the Opensteer, the
  sign-in, the command and a SHA-256 of its exact input, with the time. A proof lasts two minutes,
  is used once, and counts only from a device still in Devices whose sign-in is bound to it.
- **A recent sign-in.** A sign-in in the last five minutes counts in place of a device. A plain
  browser uses this: it says "Sign in again to continue."

Cancelling the prompt changes nothing and says nothing. Removing the device in your own hand
needs neither: you are holding it.

An agent never proves presence. `opensteer_commands` marks these commands `ask in person`, and
`opensteer_command` turns each into a request the person answers; approving it asks the person to
confirm it's them, and an approval without that is refused. Erase on the Mac app, for another
account's Opensteer, asks for Touch ID before anything is moved.

## After connecting

The Home's `initialize` answer carries instructions written for this connection; pass them to your
model. The tools describe themselves, and `discover` lists what the person shared. Anything the
person did not share reads as not found.

A device's own switch still applies after it is shared: while "Let agents use" is off on a device,
nothing there is usable, and `access_request` refuses rather than asks (the grant itself
is unchanged and works again when the switch is on). With it on, an agent may ask for a capability
the device reports but the person has not allowed yet (`browser`, `apps`, `files`, `commands`);
the person answers Allow or Not now. Apps on a device are asked for with the same tool.

## Stop and Resume

A connected agent is its own entry in Opensteer, beside the tasks. Its direct work (browser,
apps, devices, plugins) runs under the connection itself, and the person watches it on the
agent's own view; a `taskId` it still sends is ignored. After the agent has been quiet for 15
minutes, the Home lets go of the tabs and devices it was holding, unless a raw browser connection
is still open; a Home restart lets go of them at once. Its next call picks the work up again.

Only the person can press **Stop**. At once, the Home refuses what the agent had not yet sent,
withdraws its open asks (proposed commands too) and cuts what it is running: browser scripts and
raw browser connections, app and device work, and plugin runs. From then on, every call the
agent makes, including its own tasks' tools, is refused with `stopped_by_person`, until the
person presses **Resume**. An agent cannot stop or resume itself, and neither change asks the
agent anything. Stop does not disconnect the agent: its access is unchanged when it resumes.
