# Device server

A device's server is a plugin with a `launch` server part. Read opensteer:plugins and its Writing a
plugin reference for the server part, secrets, `PLUGIN_DATA`, testing and updates; this page covers
only what is particular to devices.

## Choosing the computer

Place the server on a computer that reaches the device: on the same network, online most of the
time, and where you proved the device from the shell. Use that computer's `computerId` from
`computer_list` as `targetDeviceId`. A laptop that leaves home loses the device; prefer a desktop
or server and tell the person which computer runs it. Placing a server needs that computer in this
task's grant and Full access.

## Layout

A folder in Agent home, named for the device:

```text
main-bedroom-apple-tv/
  server.py
  skills/main-bedroom-apple-tv/SKILL.md
```

Publish it on that computer:

```json
{
  "name": "main-bedroom-apple-tv",
  "parts": {
    "server": {
      "kind": "launch",
      "targetDeviceId": "rnr_…",
      "source": "main-bedroom-apple-tv",
      "launch": {
        "command": "uvx",
        "args": [
          "--python",
          "3.13",
          "--with",
          "mcp>=2,<3",
          "--with",
          "pyatv",
          "--with",
          "srptools<1",
          "python",
          "${PLUGIN_ROOT}/server.py"
        ],
        "env": { "PATH": "/opt/homebrew/bin:/usr/bin:/bin", "DEVICE_ADDRESS": "192.168.1.10" }
      }
    }
  }
}
```

- Give each action its own plainly named tool, such as `pause` or `launch_app`, that returns the
  device's new state. Mark reads as read-only.
- Keep pairing credentials in `PLUGIN_DATA`; removing the plugin deletes them from that computer.
- If the shell reaches the device but the server can't, macOS may need Local Network access for
  Opensteer in System Settings › Privacy & Security › Local Network. Tell the person.

## Asking for a code

Pair from a tool that asks the person with MCP elicitation. With the Python MCP SDK 2.x, where
FastMCP is now `MCPServer`:

```python
from mcp.server.mcpserver import Context, MCPServer
from pydantic import BaseModel

mcp = MCPServer("apple-tv")

class Code(BaseModel):
    code: str

@mcp.tool()
async def pair(ctx: Context) -> str:
    pairing = await pyatv.pair(config, Protocol.Companion, asyncio.get_running_loop())
    await pairing.begin()
    answer = await ctx.elicit(message="Enter the code showing on the TV.", schema=Code)
    if answer.action != "accept":
        await pairing.close()
        return "Pairing didn't finish: the code wasn't entered."
    pairing.pin(int(answer.data.code))
    await pairing.finish()
    save_credentials(pairing.service.credentials)  # into PLUGIN_DATA
    return "Paired."
```

The card appears in the task that called the tool, and the code reaches only the server. Never
return or log the code. When the person can't answer in time, or the engine can't wait for a card,
the call reports that; tell the person and try again when they're ready.

Every elicitation field must be required.
