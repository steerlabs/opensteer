# Opensteer

- **Home**: the Host (`apps/host`) and its PostgreSQL, on a Mac (loopback), a Linux server
  (`deploy/home`), or an Opensteer Cloud Computer (`apps/control-plane`, `apps/home-provisioner`).
  Agent home lives only on the Home's own computer.
- **Device**: a Mac, Linux server, Android Agent Phone, or Chrome extension; devices always dial
  the Home, never the reverse. Runners (`apps/runner`) serve computers and run tasks.
- **Agent**: a **connected agent** signs in over MCP (OAuth or access token) with an `AgentGrant`;
  **Runs** execute engines inside Opensteer tasks.
- **You**: the person on web (`apps/web`), desktop (`apps/desktop`), or mobile (`apps/mobile`).

## Cross-cutting invariants

- **One authority module.** Ownership ∩ grant ∩ task mode ∩ device switch ∩ target approval is
  resolved in `packages/database/src/resource-access.ts` (`admitExecution`, `authorizeTarget`,
  `admitCommand`, `readConnectionStanding`, `executionEnvironmentAdmitted`, `lineageHoldsComputer`,
  `admitAppVisitor`).
- **Two doors.** Connected-agent direct tools go through `AgentSessionService.run()`
  (`apps/host/src/agent-sessions/agent-session-service.ts`). Changes to the Home go through
  `dispatchCommand` (`apps/host/src/commands/dispatch.ts`) unless they can only narrow or remove
  authority; `opensteer_command` uses the command door, never `run()`.
- **Disconnect set before handoff.** Write the attempt row under the connection row lock before any
  frame, IPC call, ticket, or external request leaves the Home
  (`packages/database/src/connection-disconnect.ts`). Confirm Disconnect only on terminal evidence.
- **Unknown stays unknown.** An effect that may have happened settles as `unknown`
  (`OperationOutcomeUnknown`), never `failed`, never `completed`, and is never retried by the Home.
- **Outside a grant reads like non-existent.** Any tool, route, or refusal for an ungranted target
  returns `not_found` with the same message and no advice (`apps/host/src/mcp/agent-tool-failure.ts`).
- **Pre-release compatibility.** Until this branch's first release, earlier apps, Homes, Runners,
  and database schemas are unsupported: wire shapes may change and migrations may alter or drop
  (existing user data still moves forward by migration, never a wipe). From the first release on,
  wire changes released apps read are additive and optional and migrations are expand-only.

What Opensteer does not guarantee, and what is deliberately not built, is in
[docs/known-limits.md](docs/known-limits.md).

## Checks

```sh
pnpm lint
pnpm typecheck          # every package and the root tests
pnpm test
pnpm format:check
OPENSTEER_LOCK_ORDER_MODE=enforce pnpm test:integration [files]
```

Most scripts in `scripts/` explain themselves with `--help`. What no script can hold (physical
phones, releases, macOS permissions, outside consoles) is in `.agents/skills` (also `.claude/skills`).
