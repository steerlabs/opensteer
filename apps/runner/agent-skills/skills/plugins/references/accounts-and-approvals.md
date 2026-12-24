# Accounts and approvals

## Accounts

Never ask for service secrets in chat, put them in tool arguments or source, or search files for tokens. A plugin account is linked through `access_request` with `ask: { kind: "plugin-account", pluginId, requirement, scope }` and the task's reason; a blocked plugin's `next` gives the exact call. The person picks a new or existing saved account in Opensteer; reusing the same provider's saved account for another plugin still needs their consent. Installing a plugin needs no approval; linking an account always does. Asking to remove a link is the `plugins.account.unlink` command, subject to your grant and mode. A declined link means continue without it, and ask again only if the person asks.

The account card names the plugin and its author, the declared credential destinations, and whether code receives a real value or a sealed handle. Linking trusts the plugin's code: its setup runs with the account before any tool approval. A changed declaration needs fresh consent.

## Access and approval

The person sets each plugin, and each account and computer it works through, to Allow, Ask first or Don't allow, with all tools, read-only tools or specific ones. A computer set to Ask first makes its plugins ask too; a connected agent can be given less. `opensteer_state` area `access` shows the settings. Call a plugin normally: under Ask first the Home asks the person itself, and the same call carries on once they choose Always allow. Don't allow sends no request. To make a change the person asked for, use `opensteer_command` `access.set`, one thing at a time, with the `revision` you read as `expectedRevision`.

Read-only access exposes tools labeled as queries; an unlabeled tool counts as a write. The label is the plugin author's claim, not a guarantee about external effects.

Auto and Full access Runs accept tool approval rules automatically. Supervised and Auto-accept edits Runs ask the person before every plugin tool that isn't labeled a query, once per call. Tool input always goes to the person: never fill a `plugin.input` form or approve a `plugin.approval` Request yourself.

## Pending calls

A foreground call may be held until the person answers, then return the tool's real result. Voice, background, automation and watch programs get `pending` at once. If a hold ends first, the person's answer wakes the task and a later Run calls `plugin_resume` with the `executionId`; only the task or program that started it can. Stop discards the execution; expiry or an engine restart interrupts its wait. Calls before an error, cancellation or interruption may already have taken effect.
