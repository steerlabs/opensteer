# Known limits

- **A filled value is readable in the page.** An agent that controls a page can read a field
  Opensteer just filled. Approval decides which login or card is released, to which site, each
  time. It does not hide the value afterwards.
- **Saved logins and cards belong to each Mac.** A website fills only from the vault of the Mac
  whose browser shows it; a login saved on one Mac is not available on another, and a Cloud
  Computer or Linux browser has none. A genuine Mac or phone app (no browser tab) uses the main
  computer's vault, so a Cloud Computer main computer fills no app.
- **Auto asks the person** before a connected agent's direct effect.
- **A repeat is recognised only with the same `operationKey` or `operationId`.** Without either,
  the key is the MCP call id, and a retried call is a new operation.
- **Disconnect can stay Stopping** for as long as a Runner cannot prove an end. A Runner too old to
  report stop state never proves one. Older CDP routes are closed without being tracked as
  attempts.
- **Disconnected can include an uncertain end.** "Check its last action" marks it.
- **Opensteer can stop what happens next, not undo what was done.** That includes everything the
  person's own agents did for a connected agent with `tasks`, and anything an agent copied out.
- **What ends a Run.** Opensteer does not cap a Run by turn count, wall-clock duration, or event
  volume. Aside from the engine finishing or failing on its own, or a local Runner I/O failure,
  Opensteer ends a Run only on person intent (Stop or Interrupt), lost authority (lease or grant),
  proven engine death, or silence (background inactivity or a provider retry that goes silent past
  its backoff window).
- **What a confirmed Stop proves.** A confirmed Stop proves that the engine and every process of
  it that this device can attribute to the task have ended (on Linux, the process supervisor also
  acts as a child subreaper; on Windows, it uses a Job Object; on macOS, detached `setsid`
  descendants can stay alive after a Runner crash until the Runner's next boot reaps earlier boots).
  If the device cannot complete a clean process scan, Stop stays unconfirmed and holds the task. A
  program an agent asked the system to start outside its own process tree — such as an app opened
  through the system, a launch agent, a container, or work on a remote machine — is not ended by
  Stop and is not part of the proof.
- **Two agents granted the same profile share its signed-in state.** Each sees only its own pages
  over `browser_connect`, but cookies and sign-ins belong to the profile. Give each agent its own
  profile to keep accounts apart.
- **An older runtime refuses a connected agent's `browser_connect`** until Opensteer on that
  device is updated. `browser_use` is not affected.
- **The egress proxy is a browser setting**, not a boundary against an agent that controls the
  browser.
- **A connection ends after 90 days unused** and then needs a new sign-in. A connection made
  before refresh tokens keeps its one bearer until the end it had.
- **An `everything` connection lists up to 18 tools.** The person’s own agents can administer the Home.
- **Stop while watching** interrupts the picture until the viewer reconnects.
- **A Mac's sleep notice** reaches the device Runners it serves, not the Runner of a Home on the
  same Mac, and ends only connected agents' computer-use scripts.
- **Phone browser local offline standing lasts up to 30 minutes.** An already-open tab on the
  phone's native browser can keep browsing locally for up to 30 minutes after losing contact with
  the Home; a Home-side revocation that cannot reach the phone takes effect once the phone
  reconnects or local standing expires. Explicit device removal, sign-out, or profile erasure on
  the phone ends local standing immediately.
- **Backups and the old VM.** "Last backup" is what the Cloud Computer reported. A replaced VM is
  deleted once the account issued the owner a sign-in to the new one, not once a session there is
  proved.
- **The Linux Home verifier does not prove** public certificates, real IPv6, a pristine
  Ubuntu install, or a VM reboot during boot or restore. It proves AMD64 only when run on an
  AMD64 server in local mode.
- **A task does not move between computers.** Its environment is fixed when it is created. A task
  whose computer was removed cannot run again: the removal fails its Runs, and the predicate
  refuses a revoked Runner.
- **Engine sign-ins are per computer.** Engine accounts belong to an environment, so an engine
  signed in on the Home's own computer is not signed in on another one.
- **An away Run's files are on its computer.** What it writes stays in that computer's
  workspace folder unless the agent copies it to Agent home over `ssh`. Saved logins and cards
  fill only in a browser on a Mac, from that Mac's own vault.
- **An away Run may start with older instructions while the Home computer is offline.** The
  Run uses the latest reported Agent home `AGENTS.md` snapshot. A missing file or a Home that
  has yet to report a snapshot supplies no instructions. An unusable file report fails the Run.

## Confirming it's you

- **Presence is a device key and a local prompt**, not a hardware-bound biometric. The Home checks
  a signature by a device still in Devices, for that sign-in, command and input. It cannot see
  whether the device's prompt was Touch ID, Face ID, a fingerprint or the device passcode.
- **A plain browser relies on signing in again.** Any sign-in of the last five minutes counts as
  presence, on any device.
- **A Mac without Touch ID** cannot prompt from the Mac app, so it signs in again too, and Erase
  there goes ahead without a prompt.
- **The main computer's own Mac app is not a device of itself yet**, so it signs in again too.
- **A used proof is remembered in memory.** A Home that restarts inside the two minutes a proof
  lasts may accept that proof once more, for the same command and input.

## One account, one Opensteer

- **One account has one Opensteer, on one main computer** (a Mac or a Cloud Computer), and
  reaches only the Opensteer it owns. The Account refuses a second one by any path, counting the
  Opensteer the account owns, a link in progress, and a Cloud Computer being bought or set up.
  Nobody else's account can open it.
- **The main computer cannot be changed.** Moving Opensteer to another Mac or to a Cloud
  Computer is not built, so an account that has Opensteer on a Mac cannot buy a Cloud Computer.
  The choice exists once, for an account that has none.
- **An account that had several before this rule keeps one.** Its live Cloud Computer, else the
  most recently active, stays; the others are unlinked as Unlink would. Their computers keep
  every file on disk and learn of it when the Account stops accepting them.
- **Signing out on the main computer stops Opensteer there** until someone signs in again:
  agents, automations and other devices stop, and nothing is deleted. A sign-in that ends on its
  own does not stop it.
- **A Mac that can't read its own record of Sign out keeps Opensteer stopped** until the
  account that owns it signs in with the Account reachable. Another account is shown "another
  account's Opensteer" without the owner's name.
- **A Mac's earlier Opensteer stays on its disk, unshown,** once the Mac is added to the
  account's Opensteer as a device. Nothing imports its tasks or files.
- **A Mac is not backed up, and nothing restores Opensteer onto a new computer.** "Last backup"
  exists only for a Cloud Computer.
- **A phone or a Mac reaches Opensteer through the Account.** Pairing codes are gone; adding by
  address and setting up a private network from the Mac app are no longer offered. Sessions
  created earlier on a private network keep working.

## Moving Opensteer onto a Mac, and away from it

- **A Mac that stops being the main computer isn't reconnected as the same device.** Its own
  Opensteer stops and is set aside beside where it was (`….moved-<instance>`), never deleted, and the person sees "Add this Mac to Opensteer" again: adding it
  enrolls a new device, and the old one stays listed under Devices until removed. Taking over the
  Home's own Runner identity as a device needs a Runner operation that isn't built.
- **A Mac's earlier Opensteer is set aside before another is adopted onto it**, beside where it
  was (`….before-<instance>`), and put back if that move stops. A non-empty `~/Opensteer` is
  renamed to `~/Opensteer.before-<instance>` the same way, because adoption needs it empty.
- **Moving onto a Mac may ask for a fresh sign-in.** The Account wants a recent one to claim the
  move, so unless this Mac signed in within the last 15 minutes the move stops at "Sign in again
  to keep going".
- **Setting up the moved Opensteer is cut off after 10 minutes**, the longest one process may
  run on a Mac; a larger Opensteer stops there, retries, and may need an update to finish.
- **A move whose outcome isn't known is not retried by guessing.** It goes on only from the
  step its record names; claiming again after setup began would replace the move's completion
  token, so a move past that point is finished or stopped, never claimed twice.

## Not built, on purpose

Sharing live Chrome tabs with agents (the Chrome extension only copies one site's sign-in after
approval), fleets of micro-VMs, a broker across server providers, throwaway CI sandboxes, model or Git
proxies, cookie or event blocklists on the browser protocol, per-site allowlists, per-app tools,
"take over and give back" modes, a Home shared by several people, an organization above a person
that caps what they may grant, a builder for custom roles, syncing saved logins or cards between Macs, and card filling outside a
Mac's browser.

For computers that run tasks, a temporary computer is the one lifecycle the Home knows; whatever
boots a Runner with a temporary enrollment token is outside the Home. There is no scheduler, no
placement policy, no model gateway, no forwarding of engine credentials between computers, and
no filesystem shared between them.

## A Home on your own Linux server

- **`--source-stopped` is an acknowledgement, not a fence.** Nothing stops a manual restore from
  running the same Home on two machines.
- **The firewall does not contain DNS.** Private and link-local destinations and outbound SMTP are
  blocked; Docker's embedded DNS still forwards external queries.
- **Firewall drift is repaired at maintenance time, not continuously.** A manual root-level rule
  change can briefly leave a running pod unprotected.
- **Some secrets are readable by the service that receives them.** The task sandbox, separate
  mounts and PID isolation keep them out of task shells, not out of the receiving service.
