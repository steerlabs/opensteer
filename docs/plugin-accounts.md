# Plugin accounts

A plugin can use an account you connect. Connect one from the plugin's page, right after
installing it, or when an agent asks for it in a task. The window says who wrote the plugin,
where your sign-in can go, and which account it would use, before you agree.

If you've saved an account for that service already, pick it instead of signing in again.
Saved accounts are in **Settings → Plugins → Connected accounts**.

## Your own app

Most services sign in with Opensteer's app. To use one you registered yourself, choose **Use my
own app** in the window, or add it in **Connected accounts → Your own apps**. A service Opensteer
has no app for asks for yours the first time.

Register the address the window shows as the app's redirect URI. Once a sign-in with the app works,
it is kept and used for every plugin that signs in to the same address at that service, until you
remove it. Removing it doesn't sign out the accounts that used it.

A plugin names the addresses it signs in at. When another site would finish the sign-in, the window
says which one, before you agree.

A sign-in to Opensteer Account changes that address, since the service then returns through it.

## Provider setup

For Opensteer's own apps, see the [provider registry](../deploy/account/oauth-providers.json)
and [Account deployment guide](../deploy/account/oauth.md). The registered callback
URL must match the one used by the connection. Managed providers use the Account
origin. For MCP servers, the callback depends on whether the Home is linked to Account.
