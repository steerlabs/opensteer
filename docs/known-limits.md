# Known limits

- **A filled value is readable in the page.** An agent that controls a page can read a field
  Opensteer just filled. Approval decides which login or card is released, to which site, each
  time. It does not hide the value afterwards.
- **Saved logins and cards belong to each Mac.** A website fills only from the vault of the Mac
  whose browser shows it; a login saved on one Mac is not available on another, and a Cloud
  Computer or Linux browser has none. A genuine Mac or phone app (no browser tab) uses the main
  computer's vault, so a Cloud Computer main computer fills no app. A login types into a Mac app
  only on the Mac whose vault released it, so an app on a device Mac fills none, and a login
  approved for a browser tab never types into an app on another computer or a phone.
- **A Run learns whether a Mac has a login or card saved.** A connected agent's own
  `saved_login_request` and `card_request` ask the person either way and read the same, but a
  Run's sign-in answers `no-saved-login` or `no-saved-card` at once so the person can be offered to
  add one; the agent in that Run, and anyone who can read its task, learns that nothing is saved.
- **Auto asks the person** before a connected agent's direct effect.
- **A repeat is recognised only with the same `operationKey` or `operationId`.** Without either,
  the key is the MCP call id, and a retried call is a new operation.
- **Disconnect can stay Stopping** for as long as a Runner cannot prove an end. A Runner too old to
  report stop state never proves one. Older CDP routes are closed without being tracked as
  attempts.
- **Disconnected can include an uncertain end.** "Check its last action" marks it.
- **A connected agent's server start requires an online Runner.** The Home does not queue an offline start for that agent.
- **Not every plugin page can be shared by link.** A sandbox plugin's page, and the pages of a
  plugin whose server is a launched or attached MCP server, get no share link; their detail
  shows no `share`. A cloud copy shipped from an earlier version keeps its links until the person
  turns them off or removes the copy, and the detail lists them.
- **A plugin page opened without its own address has no bridge.** When the Home cannot give the
  viewer the page's own origin (Safari on a loopback Home, for one), the page opens at its
  capability path and `opensteer.info()` reads unavailable: no own-tool or Home calls, no events.
- **A batch of direct plugin calls uses one runtime.** Call a composite plugin's sandbox tools
  and server tools in separate operations.
- **A plugin keeps its sandbox once it has one.** Publishing or activating a later version
  without a sandbox is refused, because the engine cannot switch a sandbox off while its
  schedules, webhooks and tools exist. Remove the plugin to drop its sandbox.
- **An approved ask to publish or install a sandbox is last checked as asked when the sandbox goes
  to the engine.** If the asking agent stops being able to ask for it while the sandbox builds, or
  the computer that holds Agent home goes to sleep, that build still commits. The commit checks
  that the asker still stands and that computer's Files switch.
- **An install and a publish onto an existing plugin under one idempotency key are refused late.**
  Whichever commits second is refused when it commits, not when it starts; an install refused
  there reads as a storage error. Nothing of it is kept.
- **Approving a workflow's start approves its run; narrowing the starter's access afterwards refuses its next step rather than asking.**
- **Disconnecting an agent does not end what a plugin does with its own connection.** What a
  plugin does with its own connection is ended by disconnecting the plugin, not the agent that
  called its tool.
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
- **A computer on an older Opensteer keeps running tasks, but its plugin servers wait.** Placing or
  starting one there says "Update this computer to run plugin servers."; a server that waited
  starts once that computer updates. A phone runs no plugin server.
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
- **A Cloud Computer is protected by a daily snapshot of its disk.** Snapshots are deleted with
  the computer. Bringing a Cloud Computer back from one is done by an operator and returns it to
  that day: what it did after the snapshot is lost.
- **The Linux Home verifier does not prove** public certificates, real IPv6, a pristine
  Ubuntu install, or a VM reboot during boot or restore. It proves AMD64 only when run on an
  AMD64 server in local mode.
- **A task does not move between computers.** Its environment is fixed when it is created. A task
  whose computer was removed cannot run again: the removal fails its Runs, and the predicate
  refuses a revoked Runner.
- **An OpenCode child can start a shell before its session environment is applied.** Opensteer
  sets the Run's browser endpoint, workspace, browser harness and machine-access environment on
  the root session and existing children before prompting. A new child can run before its
  environment arrives. Its shell then inherits the server's base environment, including the
  process containment marker, OpenCode's loopback password and private XDG paths. The password
  allows access to the server's credential API. OpenCode has no per-command sandbox.
- **OpenCode's SQLite credential rows are cleaned up on the next credential sync.** Logout
  removes the key from Opensteer's credential file and removes any legacy `auth.json` copy.
  The next Opensteer-managed OpenCode startup deletes stale SQLite credential rows. SQLite
  deletion does not guarantee erasure of old database or journal bytes.
- **Packaged OpenCode on x64 requires AVX2.** Opensteer ships the standard x64 build. Older CPUs
  that lack AVX2 may require OpenCode's separate baseline build.
- **Engine sign-ins are per computer.** Engine accounts belong to an environment, so an engine
  signed in on the Home's own computer is not signed in on another one.
- **An away Run's files are on its computer.** What it writes stays in that computer's
  workspace folder unless the agent copies it to Agent home over `ssh`. Saved logins and cards
  fill only in a browser on a Mac, from that Mac's own vault.
- **A phone interface's screens run as the person.** They call any of the person's plugins'
  tools as the person, writes included, through their own bridge; the person's credential never
  reaches them. Publishing one is acting as the person, under the same rule as the web interface.
- **A phone interface's screens need an address of their own.** A networked Home without an app
  host suffix refuses them; its sidebar still shows, and a press there opens a task or a link or calls a tool.
- **A phone interface's sidebar calls only its own plugin.** Its tool actions call tools of the
  plugin that serves the tree, as the person, writes included, with the authority that plugin's
  own page already has. Combining plugins on the phone takes the interface's screens.
- **A phone sidebar's tree is checked once.** Publishing calls the sidebar tool once and refuses a
  tree with anything left out. A later answer is not checked: the phone leaves out what doesn't
  fit, silently, and draws the rest.
- **Only the phone's sidebar is a surface.** A phone interface changes the sidebar's body and adds
  its own screens; the Home screen, the thread and composer, and the rest of the frame stay the
  phone's own.
- **A web interface update finds its source by convention.** The Home records no source location:
  an update task looks for the clone at `<Agent home>/ui/opensteer` (branch `custom`), then
  elsewhere in Agent home, and asks the person with `ask_person` when it cannot find it.
- **An away Run may start with older instructions while the Home computer is offline.** The
  Run uses the latest reported Agent home `AGENTS.md` snapshot. A missing file or a Home that
  has yet to report a snapshot supplies no instructions. An unusable file report fails the Run.

## Chrome sign-ins

- **A Chrome connection belongs to the Mac it was connected on.** The Home takes that Mac from
  the sign-in that asked (bound to its device by the device's key), or, for a sign-in bound to
  none, the main computer when the request came over the loopback address of a Home on that same
  Mac. Anything else is refused: an already-released extension connected from a plain browser
  works only on the main computer's own Mac. Removing the Mac ends its connections, and its
  "Let agents use this device" switch decides whether an agent gets its sign-ins (the person's
  own sign-in does not ask the switch). Connections made before this rule had no Mac and were
  ended; Chrome connects again through the app on its Mac by itself.
- **The Chrome helper trusts only its own app and a browser it knows.** It relays nothing unless
  the process that started it is the main executable of a supported Chromium browser signed with
  a Developer ID (Google's and Microsoft's team pinned), and the process serving the desktop
  socket runs as this macOS user, is the main executable of the very app the helper ships in,
  and, for a signed helper, is signed by the same team. The desktop answers only that helper,
  which runs only for the Opensteer extension. An unsigned or ad hoc signed Chromium cannot
  connect through the app's helper. A development helper (unsigned, outside an app) checks only
  the socket's user and accepts any validly signed supported browser, ad hoc included.
- **None of this stops a process running as the same macOS user.** It can drive Chrome itself
  (load its own extension, or read Chrome's own cookie store with the person's keychain consent),
  debug or inject into Opensteer, read files Opensteer keeps for that user, or write its own
  native messaging manifest. The checks keep a process from simply impersonating Opensteer or
  Chrome over the socket; they are not a boundary against code that already runs as the person.
- **Disconnect holds until Connect.** Disconnecting in Chrome, Disconnect in Opensteer, or
  removing the Mac stops Chrome from connecting again by itself, across restarts, until the person
  chooses Connect. The extension cannot know which Opensteer the app would connect before asking,
  so one held Disconnect withholds every automatic connection in that Chrome profile.
- **Native messaging manifests outlive the app.** macOS has no uninstall hook; the app rewrites
  them at each launch (so an update or a move is picked up then) and removes them when its helper
  is missing or unusable. A deleted app leaves a manifest naming a helper that no longer exists.

## Confirming it's you

- **Presence is a device key and a local prompt**, not a hardware-bound biometric. The Home checks
  a signature by a device still in Devices, for that sign-in, command and input. It cannot see
  whether the device's prompt was Touch ID, Face ID, a fingerprint or the device passcode.
- **A plain browser relies on signing in again.** Any sign-in of the last five minutes counts as
  presence, on any device.
- **A Mac without Touch ID confirms by signing in to its Opensteer account again.** Electron's
  prompt is Touch ID only and cannot fall back to the Mac's password, and no native code shipped
  in every build can ask with the password instead. So on a Mac mini or Mac Studio the Mac app
  opens a fresh sign-in to the person's account (it must be signed in to one on that Mac); once
  it finishes, the Mac app tells the Home this window's session signed in just now, which counts
  for five minutes. The Home takes that from the Mac app on its word (the app holds the
  computer's owner claim, which can already sign the owner in): it does not check the Account's
  sign-in itself. Erase on such a Mac goes ahead without a prompt.
- **The Mac's own window has no password prompt.** Asking with the Mac's login password
  (`deviceOwnerAuthentication`) needs native code built into every release in the Mac app's own
  process; the only such code today is the passkeys addon, which ships only in builds signed with
  the passkey entitlement.
- **A used proof is remembered in memory.** A Home that restarts inside the two minutes a proof
  lasts may accept that proof once more, for the same command and input.
- **Approving an agent's ask always asks.** Signing out a session, changing what agents may use
  on a device, editing a connected agent, setting a device app's access or a plugin's access for
  agents, and allowing an agent's ask for an app's data on its card ask you only when they remove
  a device or let agents do more; approving an agent's proposal of one of these asks you whatever
  it changes. Approving an agent's sign-in and starting a chat
  others can write in always ask; declining, renaming and narrowing never do.

## iPhone screens

- **Opensteer cannot tell which signed-in iPhone a plugged-in screen is.** The Mac reads the
  phone's hardware identity; the Opensteer app on the phone cannot read it. A screen added from
  Add a device is its own device until you add it from that iPhone's own page, or until the
  same screen was added there before.
- **Joining a screen to its iPhone never gives agents more.** What agents were allowed on the
  screen moves to the iPhone only when it allows no more there than it did: a screen whose "Let
  agents use this device" was off, or one allowed less than the iPhone's own, is not carried
  over, and an agent asks again.

## One account, one Opensteer

- **One account has one Opensteer, on one main computer** (a Mac or a Cloud Computer), and
  reaches only the Opensteer it owns. For new apps, the Account refuses a second one by any path,
  counting the Opensteer the account owns, a link in progress, and a Cloud Computer being bought or
  set up. Nobody else's account can open it. While Stable `0.1.808` is still served, `0.1.808` apps
  on an account that has not yet moved onto the main-computer model can keep linking Macs (up to
  the legacy limit).
- **The main computer changes only by moving Opensteer.** Change main computer moves it, with its
  work, to one of the account's Macs or to its Cloud Computer; there is never a second one.
- **Existing multi-Deployment accounts stay intact until after the next Stable promotion.** The
  cleanup migration (`oneOpensteerPerAccountMigration`) stays held while `0.1.808` is still served;
  when it runs after promotion, each account keeps one Opensteer (among those its list can show,
  its paid, running Cloud Computer, else the most recently active) and unlinks the others as Unlink
  would. Their computers keep every file on disk and learn of it when the Account stops accepting
  them.
- **Signing out on the main computer stops Opensteer there** until someone signs in again:
  agents, automations and other devices stop, and nothing is deleted. A sign-in that ends on its
  own does not stop it.
- **A Mac that can't read its own record of Sign out keeps Opensteer stopped** until the
  account that owns it signs in with the Account reachable. Another account is shown "another
  account's Opensteer" without the owner's name.
- **A Mac's earlier Opensteer stays on its disk, unshown,** once the Mac is added to the
  account's Opensteer as a device. Nothing imports its tasks or files.
- **Every main computer is reached at one address, `connect-<id>`, through the Account.** A
  Cloud Computer's apps signed in at its own name before this release are signed out once and
  sign in again at that address; an MCP client registered at its own name keeps working there.
  The connector a Cloud Computer runs and the address carried across a Change are tested against
  a stand-in for Cloudflare only, never against Cloudflare itself or a real Cloud Computer.
- **A phone or a Mac reaches Opensteer through the Account.** Pairing codes are gone; adding by
  address and setting up a private network from the Mac app are no longer offered. A main
  computer an earlier app set up on a private network is moved to the Account once it is
  signed in and online, which ends sessions made at the private address; those devices sign
  in again.

## Moving Opensteer, and starting new

- **A move needs both computers on until the copy arrives, and gives up after a day.** Opensteer
  keeps no copy in the account. The computer it leaves writes one sealed copy on its own disk, and
  the new computer downloads it straight from there over that computer's address. If either one
  sleeps, goes offline or quits Opensteer, the download waits and continues from where it stopped
  once both are back. A move not finished within a day of the copy being written is cancelled, and
  Opensteer carries on where it was.
- **A main computer not heard from for about an hour can be replaced by starting new.** Once it
  hasn't renewed its lease in time, a Mac signed in to the account offers "Start new on this Mac":
  a new, empty Opensteer. A computer that has been asleep or off that long qualifies, so the Mac
  app says first that opening Opensteer on that computer brings everything back, and asks for a
  confirmation before starting new. Starting new deletes the account's Opensteer at the account:
  its tasks, automations and files do not come along, and it can never be opened with the account
  again. A Mac keeps them on its disk, unshown. A Cloud Computer is not deleted and its
  subscription goes on until its owner deletes it. Export, on that computer while it still runs,
  is the only way to keep a copy. Until the lease runs out, Start new answers with when it can be
  asked again.
- **What was in flight when Opensteer moved is unknown, not failed.** A Run that was running, a
  command a Runner was sent, an automation firing, a chat message whose sending had started and an
  agent's direct effect all settle as unknown and never run again. A Run's unknown end is an
  unconfirmed stop: its task stays held until its computer proves the stop, even when someone had
  stopped it before the move. A delegated task whose Run ends this way stays open to whoever
  delegated it, never failed: it may have finished.
- **While Opensteer is moving, it changes only to take authority away.** Every other change (a
  message, a rename, an approval, an upload, an agent's call, a viewer's click or key, a connected
  agent's token refresh) is refused with "Opensteer is moving to {name}. Try again in a moment."
  (an OAuth client is told `temporarily_unavailable`). Signing a device out, removing it, revoking
  an agent or turning a switch off first stops the move, and is answered only once the account
  confirms it stopped; it starts again with a new copy by itself when it was the automatic move
  to a bought Cloud Computer, and otherwise waits for the person to start it again. If the other
  computer already finished, the change is refused as from a computer Opensteer moved away from,
  and the app makes it again where Opensteer is now. If the account can't be reached, the change
  is refused with "Couldn't reach Opensteer to stop the move. Try again in a moment." and the move
  keeps stopping. A restart between recording the stop and making the change can stop the move
  without making it; that change was never answered.
- **Agents read nothing while Opensteer is moving.** Each agent call, a read's included, records
  a task and an operation the other computer would not have, so every call waits for the move to
  finish or stop. Signing in during a move makes a session the other computer does not have: it
  asks to sign in again.
- **Things outside Opensteer are not frozen by a move.** An outside service's event (a webhook)
  is answered 503 and is lost if that service does not deliver it again. An app's or plugin's
  page still loads during a move; anything else sent to it waits, but what its own code does
  when a page loads is not held. What the Mac app and each computer report about themselves (how
  the Mac is reached, an app update's progress, a computer's own state) still lands during a move
  and may be missing on the other computer until that computer reports it again.
- **Chats wait while Opensteer moves or is paused.** No reply leaves while Opensteer is moving or
  can't reach the account; it is sent when Opensteer continues, or by the new computer. A message
  sent to a chat during a move is left with the chat's provider, which hands it to the computer
  Opensteer runs on next, for as long as that provider keeps an undelivered message.
- **A move does not catch up schedules.** A run due before the archive was made does not fire on
  the new computer; the automation continues from its next time and says once what it skipped.
- **One move onto a Mac at a time, for whichever account began it.** While a move onto a Mac is
  unfinished, it goes on only while the account that began it is signed in there.
- **The old computer's messaging service is removed** by a move; the new computer's Host enrolls
  its own.
- **A move's copy is not a filesystem snapshot of every folder.** The database dump is one
  consistent PostgreSQL snapshot, Host deletions of database-referenced files (`host/attachments`,
  `host/apps`, `host/media-blobs`) wait until the archive walk finishes, and a file whose size
  changes while it is being read fails the copy (a file removed before the walker opens it is
  simply omitted). Browser profiles are not archived and stay on each computer. Concurrent writes
  to `agent-home` (by running tasks or the person) or to `host/plugins` (such as a plugin install
  or removal in progress) are not frozen against the database snapshot, so files across those trees
  can come from different moments during the walk. A Change seals Opensteer's own work before
  exporting, which stops tasks and automations from writing, though external processes on the
  computer and person-initiated plugin or file writes outside the seal are not locked out.
- **A main computer whose Opensteer was removed is not told so; it waits.** After "Start new"
  (possible only once it hasn't renewed its lease in time) or account deletion, the Account refuses its credential
  like any credential it does not know. A Host never stops for good on a refused credential (that
  can also be a race with its own first registration), so it keeps asking and starts nothing; the
  Mac app learns of the removal from the account's own listing.
- **A move to a bought Cloud Computer restarted because access was taken away mid-move can still
  stop.** The Cloud Computer keeps waiting when the move that replaced the cancelled one has
  begun. If it reports the cancelled move before the main computer begins the new one (the main
  computer could not reach the account right after cancelling), it stops waiting and says the move
  was cancelled: delete it, or contact support.
- **A paid Cloud Computer waiting for an Opensteer its owner abandoned is rebuilt as a new
  Opensteer.** If that rebuild fails after the old Opensteer is gone, the computer keeps waiting
  until an operator reissues it.
- **A main computer started while it can't reach the Opensteer account starts no tasks** until it
  reaches the account; until then its screens say it is paused and waiting to reach the account.
- **After Sign out, Opensteer on that Mac waits until it is started again.** If stopping it fails
  and it keeps running, it stays paused until the app is quit and reopened.
- **A copy of the main computer's whole disk started while the original still runs can both act**
  until the original's next check with the account, at most until the lease it already held runs
  out. After that only the one started last works; the other says it is paused because Opensteer
  was started on a copy of this computer, and works again only once it is started again (which
  pauses the copy in turn).
- **A restart can be paused by its own earlier start's first request.** The account tells an
  earlier start it has already answered that its lease ended. A first request it has never seen,
  sent by a Host that then ended and delivered only after the restarted Host's own, reads as a
  newer start: the restarted Host says it is paused because Opensteer was started on a copy, and
  works again once it is started again.
- **A Home on your own Linux server keeps no lease,** so the Account never starts it new elsewhere
  or moves it. A Mac counts the same until its first lease renewal right after it links: buying a
  Cloud Computer in those seconds is refused.

## Moving Opensteer onto a Mac, and away from it

- **A Mac that stops being the main computer carries on as the same device.** Its own Opensteer
  stops and is set aside beside where it was (`….moved-<instance>`), never deleted; its Runner's
  identity is copied out of it and keeps its name, switches and access. A Mac that becomes the main
  computer keeps its device identity aside (`….main-<id>`), never deleted.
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
