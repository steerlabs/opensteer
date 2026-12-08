# Known limits

- **A filled value is readable in the page.** An agent that controls a page can read a field
  Opensteer just filled. Approval decides which login or card is released, to which site, each
  time. It does not hide the value afterwards.
- **Cards and browser sign-ins with saved logins require the Home Mac's main browser.** Runs can
  also request saved logins for genuine Mac or phone apps without a browser tab.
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
  stay in the browser of the Home's own Mac.
- **A phone leaves a custom interface one launch after it hears.** The app asks the Home natively
  at each launch without waiting for it, and what the Home says (the standard interface, or that
  it no longer knows this phone) applies from the next launch; that launch first waits for one
  answer from the Home. Choosing the standard interface in the phone's Settings opens it at once.
  A phone that can no longer reach the Home it got a build from keeps that build until the person
  signs out of that Home, removes it or switches to another Home there. If the build no longer
  offers those, delete and reinstall Opensteer on an iPhone, or clear its storage on Android
  (Settings → Apps → Opensteer → Storage → Clear storage). Both also sign the phone out.
- **A custom mobile interface runs as the whole app.** Its JavaScript can use every sign-in the
  phone holds, including other Homes'. Switching to another Home reopens the standard interface
  before that Home is opened (should the reload not come, it stays unopened, shown as offline,
  until Opensteer is reopened), but a build written to skip that step keeps running. Keep the standard interface on a phone
  signed in to Homes that must stay apart.
- **Choosing the standard interface on the phone may need a reopen.** Settings opens it at once by
  reloading the app. After Opensteer was updated from the App Store or Play Store while a custom
  interface was set, or while the launch's own check of the Home is still out (up to a minute),
  the reload can fail or never come; Settings then says to reopen Opensteer, and the next launch
  opens the standard interface.
- **A mobile build reaches the phones of one app version per platform.** It is made for one
  runtime version on iOS and one on Android; phones on any other version keep the standard
  interface until their app is updated to it. The Home lists the last eight versions phones
  reported per platform.
- **An interface update finds its source by convention.** The Home records no source location:
  an update task looks for the clone at `<Agent home>/ui/opensteer` (branch `custom` or
  `custom-mobile`), then elsewhere in Agent home, and asks the person with `ask_person` when it
  cannot find it. The Home reads the runtime of the phones of each OS that reported most recently,
  so an older second phone that checks in last starts an update as a store update would; the
  task's agent judges which runtime to build for.
- **An app update can open a custom interface one launch late.** When an update from the store
  keeps the runtime version but carries a newer standard interface than the active build,
  expo-updates passes over the older build at that launch; the next launch waits for it to
  download from the Home and opens it.
- **An away Run may start with older instructions while the Home computer is offline.** The
  Run uses the latest reported Agent home `AGENTS.md` snapshot. A missing file or a Home that
  has yet to report a snapshot supplies no instructions. An unusable file report fails the Run.

## Not built, on purpose

Fleets of micro-VMs, a broker across server providers, throwaway CI sandboxes, model or Git
proxies, cookie or event blocklists on the browser protocol, per-site allowlists, per-app tools,
"take over and give back" modes, a Home shared by several people, an organization above a person
that caps what they may grant, a builder for custom roles, and card filling on another device.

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
