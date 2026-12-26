# Opensteer Passwords

Each Mac stores its own logins, cards and iPhone passcodes. They stay on that Mac
without sync or backup. Removing a Mac from Opensteer erases its vault and its list of
recent sign-ins. If a Mac can't open its vault, **Start Fresh** in the Passwords window
does the same.

A website in Opensteer uses the vault on the Mac running its browser. Cloud Computer
and Linux browsers have no vault. Supported native app sign-ins use the main Mac's
vault. Saved cards work only on websites in a Mac's browser.

## Filling for people

Select a saved login for the active field. The Mac fills it immediately, even
when you choose the login from your phone. This gives agents no new permissions.

## Approving requests from agents

Review the site, the agent's reason and the account or card before you approve.
Opensteer doesn't ask for Touch ID, Face ID, a device passcode or another
sign-in to fill a login or approve a request.

- For a login in an Opensteer task, choose **Only this time** or **Allow**.
  **Allow** lets your agents use that account again for future tasks.
- A connected agent needs your approval for each login request.
- Every card request needs your approval. Allowing a card lets the agent fill
  it on the named site until the time shown. It doesn't approve a charge.

Opensteer Passwords fills the fields without returning the password or card
details to the agent. An agent working on that page can read the filled fields.

## Letting agents unlock an iPhone

Open **Passwords** in Opensteer on the Mac that drives the iPhone, and save its passcode.
Agents that may control this iPhone can then unlock it, also when you're away, without
asking you each time. Connected agents can't, and neither can the tasks and
automations they start.

The Mac types the passcode on the iPhone. It never goes to an agent or to your Opensteer,
also when that runs on a Cloud Computer. If the iPhone refuses the passcode, the Mac
doesn't try it again until you save it again. If the iPhone doesn't answer clearly three
times, the Mac waits until the iPhone is unlocked. To stop agents from unlocking the
iPhone, delete its passcode or turn off **Agents can use saved passwords and cards**.

## Saving for people

When you type a new login in a Mac's Opensteer browser, you can save it from the
same window or device. The offer adds a new login and leaves existing entries
unchanged. Agent-entered values do not trigger a save offer.
