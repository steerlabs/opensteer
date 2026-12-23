# Known limits

What can surprise you, and the app doesn't say.

## Agents

- Agents from the ACP Registry, and local ACP commands, run as you with no sandbox. Install
  only ones you trust.
- When you approve a script that controls apps or a browser, you approve every change it makes.
- "Read-only" is what a plugin's author says about a tool. Opensteer can't check it.
- Agents that share a browser profile share its sign-ins.
- Stopping an agent doesn't undo what it did, and a plugin with its own connection can keep
  running. If an outcome is unknown, check it before you repeat the action.
- Updating an engine in Settings can also change the CLI your terminal uses.

## Passwords

- Logins and cards stay on the Mac that saved them (macOS 14 or later), with no sync or backup.
  Removing that Mac from Opensteer deletes them, and signing out can too. **Start fresh** doesn't.
- An agent working on a page can read the fields Opensteer fills there.

## Computers and phones

- Files stay on the computer where the task ran. It must be online to open them.
- An Ubuntu Cloud Computer has no screen, so agents can't control desktop apps on it. Anything left
  running there, even an open SSH session, can keep it awake and cost money.
- Updating the phone app can lose tabs you opened or closed while it couldn't reach your Home.
- If a custom interface won't load, open your Opensteer address with `/?safe-mode=1`.
