# Opensteer

Opensteer is the operating system for AI agents. Bring any agent onto a person's devices and work
alongside them from anywhere—using their real browser, apps, phone and files, with explicit access
controls and live steering from desktop, web or phone. Two product names exist: Opensteer and
Opensteer Cloud Computer. Read [docs/architecture.md](docs/architecture.md) before changing
authority, sessions, Stop or Disconnect.

- **Home**: where a person's browser profiles, apps, plugins, tasks and rules live. The Host
  (`apps/host`) with its own PostgreSQL, on their Mac (loopback), a Linux server (`deploy/home`)
  or an Opensteer Cloud Computer (a VM Opensteer runs: `apps/control-plane` is the Opensteer
  account service, `apps/home-provisioner` its reconciler). Its own computer holds Agent home.
- **Device**: a Mac, a Linux server, a phone or a Cloud Computer, connected once. Every computer
  among them runs tasks. Runners (`apps/runner`), the Android Agent Phone app and the Chrome tab
  sharing extension serve devices; they always dial the Home.
- **Agent**: a **connected agent** signs in over MCP with OAuth and consent — or a person-created
  access token (`connection.token.create`) — and holds an `AgentGrant` (`everything`, or selected
  tasks, browser profiles, Mac apps and phone screens, plugins, shared Chrome tabs, and the covering
  kinds: everything on a device, all apps on a computer, its Guest browser). **Your own agents** are
  the engines Opensteer runs as Runs of a task (Claude Code, Codex, Grok, Antigravity, Muse Code,
  Cursor, OpenCode, Pi).
- **You**: the person, on the web, desktop (Electron) and mobile (Expo) clients. They grant,
  answer Requests (Needs you), watch, Stop and Disconnect.

## What you would get wrong here

1. **One authority rule, one place.** Ownership ∩ grant ∩ task mode ∩ device switch ∩ target
   approval, resolved in `packages/database/src/resource-access.ts` (`admitExecution`,
   `authorizeTarget`). Never decide authority anywhere else, never default to `full-access`, and
   read where a connection stands (its grant, mode and state) only through
   `readConnectionStanding`, in one statement. A task runs on its environment's computer, admitted
   only by `executionEnvironmentAdmitted` there (`lineageHoldsComputer` for a connection's
   lineage); Agent home is only on the Home's own computer.
2. **Direct tools of a connected agent go through `AgentSessionService.run()`**
   (`apps/host/src/agent-sessions/agent-session-service.ts`): one recorded operation, the witness
   re-checked before each command, the person asked when the mode says so. **A change to the Home
   is one command through one door**, `dispatchCommand` (`apps/host/src/commands/dispatch.ts`),
   admitted by `admitCommand` in rule 1's file, whoever sends it: the person's app, a Run, an
   automation or a connected agent. A route that changes the Home calls the door, or is a step of
   a command the door admitted and is refused without that operation unless it can only take
   authority away (`apps/host/src/commands/command-tools.integration.test.ts`). A connected
   agent's `opensteer_command` is that connection at the door, never a `run()` operation.
3. **Nothing leaves the Home before it is in the Disconnect set**
   (`packages/database/src/connection-disconnect.ts`). Write the attempt row before the frame,
   the IPC call or the ticket. Disconnect shows an end only with evidence.
4. **Unknown stays unknown.** An effect that may have happened is `unknown`
   (`OperationOutcomeUnknown`): never `failed`, never `completed`, never retried by the Home.
5. **Outside a grant reads exactly like non-existent** (`not_found`, same message, no advice;
   `apps/host/src/mcp/agent-tool-failure.ts`). A connection's tool list, descriptions and server
   instructions name only what it holds (`apps/host/src/mcp/connection-contract.test.ts`).
6. **Nothing before this release has to keep working.** No earlier app, Home, Runner or database
   schema is supported: until this branch's first release, wire shapes may change, migrations may
   alter and drop, and nothing is negotiated or kept for an older side. A person's existing data
   still moves forward by a migration, never a wipe. When a shape that
   `packages/protocol/src/personal-wire.test.ts` pins changes, update its baseline in the same
   commit and say why. From the first release on, wire changes that released apps read are
   additive and optional and migrations are expand-only.
7. **Your own agents' hot paths stay as cheap as before**
   (`apps/host/src/runtime/personal-hot-paths.integration.test.ts`).
8. **Words.** "connected agent", "Opensteer", "Opensteer account", "device" in sentences (avoid
   "your own agents" in user-facing UI — say "Opensteer", "tasks", or "agents" instead).
   Never write that an agent cannot see a password or card: Opensteer fills it into the page and
   does not return it; an agent working in that page can read it.

## Checks

```sh
pnpm lint
pnpm typecheck          # every package and the root tests
pnpm test
pnpm format:check
OPENSTEER_LOCK_ORDER_MODE=enforce pnpm test:integration [files]
```

Procedures for builds, VMs, phones, browsers and passwords, setup and tests are skills in
`.agents/skills` (also `.claude/skills`).
