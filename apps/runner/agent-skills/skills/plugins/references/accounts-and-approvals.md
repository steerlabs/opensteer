# Accounts and approvals

Never ask for service secrets in chat, put them in tool arguments/source, or search files for tokens. Call access_request with `ask: { kind: "plugin-account", pluginId, requirement, scope }` and the task's reason; a blocked plugin's `next` gives the exact call. The person chooses a new account or an existing saved account in Needs you. Reusing the same provider's saved account for another plugin still needs their consent. Installing a plugin needs no approval; linking an account always does. An agent can ask to remove a link with the `plugins.account.unlink` command, subject to its grant and mode.

The account card names the plugin and its author, the declared credential destinations and whether code receives a real value or a sealed handle. Linking trusts plugin code: setup runs with the account before tool approval. A changed declaration requires a fresh consent snapshot. Decline means continue without it; don't ask again unless the person asks.

The owner can turn a plugin on or off and limit each user account to read or read and write. A connection can further restrict access. Read `opensteer_plugin_list` with the plugin ID before changing account access. Where available, `accountAccess` is the complete selection, with null allowing all current and future accounts. The `plugins.access.set` command replaces the selection when supplied. Copy the selection to `expectedAccountAccess` and preserve unrelated entries in `accountAccess`. Ask the person to choose hidden accounts in Plugins. Omitting the field leaves it unchanged.

Read-only access exposes tools labeled queries; an unlabeled tool counts as a write. The label is the plugin author's claim, not a guarantee about external effects.

Auto and full-access Runs accept tool approval rules automatically. Approval-required and auto-accept-edits Runs ask when a tool declares an approval rule; a write with no rule can run without asking. Tool input always goes to the person. Never fill a plugin.input form or approve a plugin.approval Request yourself.

A foreground call may stay held until the person answers, then return the tool's real result. Voice, background and Trigger/Watch programs get pending immediately. If a hold ends first, keep its executionId: the answer wakes the task and a later Run calls plugin_resume. Don't poll, repeat the call, or rerun a program. A different task/program cannot resume that id. Stop discards the execution; expiry or engine restart interrupts its wait. Earlier calls may have taken effect; inspect state before new work.
