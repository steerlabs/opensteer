---
name: home-setup
description: Set up the person's Opensteer Home, connect chosen tools and suggest first tasks.
---

# Set up Home

1. **Mark setup started.** Search `plugin_search` for `"suggestions"` and use `plugin_call` at
   the returned `setSetup` path with `{ state: "started" }`. If the plugin is missing or disabled,
   skip its calls quietly and continue setup.
2. **Check what's ready without prompting.** Run `uname` on the Home computer. If the task runs
   elsewhere, use its Home SSH route if available. Skip local checks if you can't reach the Home.
   - **Mac Home:** The read-only allowlist is `sw_vers`, `scutil --get ComputerName`, `id -F`,
     `readlink /etc/localtime`, `defaults read -g AppleLocale`, `ls /Applications` (names only),
     `opensteer_ai_account_list`, `opensteer_plugin_list` and `plugin_search`. Keep recon within
     this list to avoid macOS permission prompts. Never inspect `~/Desktop`, `~/Documents`,
     `~/Downloads`, `~/Library`, Mail, Messages, Contacts, Photos, browser data, Keychain,
     Spotlight, shell history or SSH keys during recon.
   - **Linux Home or Cloud Computer:** Check only `uname` and the system timezone (for example,
     `readlink /etc/localtime`). Ask for context and which cloud tools to connect.
3. **Ask once.** In one `ask_person` call, show what's already ready in two or three short lines,
   then ask:
   - What should Opensteer help with most? Offer a few choices such as work and coding,
     email and calendar, personal errands, or phone and browser.
   - Which one to three tools or accounts should we connect now? Offer relevant choices, such as
     catalog plugins or Calendar, Reminders and Messages on a Mac. Let them skip connections.
   - What timezone are they in, if the Home is a Cloud Computer or uses UTC? Ask also for any
     standing preference they'd like remembered.

   If the answer is pending, continue when it arrives. If they dismiss the question, stop setup.

4. **Connect their choices and save confirmed facts.** For chosen cloud tools, find the catalog ID
   with `opensteer_plugin_catalog`, install with `opensteer_plugin_install` if needed, and use
   `access_request` (`ask` kind `plugin-account`) for accounts that need linking. Plugins that come
   with a Mac or iPhone (Calendar, Contacts, Reminders, Messages) follow that device's setting: to ask ahead, use
   `access_request` (kind `data-app`). The person answers in Needs you, or changes it in Devices or Plugins. Describe verified
   access and mark pending requests as pending.

   Follow `opensteer:memory` to save only facts the person confirmed in `AGENTS.md` under
   `## Memory` or in linked notes. Keep the message time, task and any scope or audience with
   each fact, using `(said YYYY-MM-DD HH:MM, …)`.

5. **Set the memory pass timezone if needed.** On a Cloud Computer or UTC Home, use
   `opensteer_automation_list` for `systemRole` `memory-light` and `memory-nightly` once the
   person confirms their timezone. For each existing pass in a different timezone, call
   `opensteer_automation_update` with its ID as `automationId`, its current revision ID as
   `expectedRevisionId`, and `source: { kind: "schedule", cron, timezone }`. Copy the existing
   `expression` into `cron` and use the person's IANA `timezone`. Skip unprovisioned passes.
6. **Seed Home and finish.** If `suggestions` is available, call `upsert` with `{ items }` for two
   or three concrete next tasks grounded in what the person told you and what is ready. Give each
   a stable `id`, a short `title`, `detail`, task `text`, and an ISO `expiresAt` for when it goes
   stale. Respect `skipped` IDs as dismissals and keep those ideas out under any ID. Then call
   `setSetup` with `{ state: "done" }`. End with a short, warm summary of what's ready and one
   concrete thing they can ask next.
