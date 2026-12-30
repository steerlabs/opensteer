import { z } from "zod";
import { sql, type Kysely, type Selectable, type Transaction } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import type { BrowserJob, BrowserOperation, BrowserPlan } from "./browser-operations.js";
import type { BrowserExit } from "./cloud-browser.js";
import type { CloudBrowserTable } from "./tables.js";

export const fleetExit = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("device"), deviceId: z.string().min(1) }),
  z.object({
    kind: z.literal("proxy"),
    endpointId: z.string().min(1),
    country: z.string().regex(/^[A-Z]{2}$/),
  }),
]);
const version = z.int().nonnegative();
const observation = z.object({
  exit: fleetExit.nullable(),
  version,
  applied: fleetExit.nullable(),
  appliedVersion: version.nullable(),
  generation: z.string().min(1).max(256).nullable(),
  unconfirmed: z.boolean(),
  switching: z.boolean(),
  verified: z.boolean(),
  expiresAt: version.nullable(),
  waiting: z.string().nullable(),
});
type Observation = z.infer<typeof observation>;

export function sameExit(a: BrowserExit | null, b: BrowserExit | null) {
  if (!a || !b) return false;
  return a.kind === "device"
    ? b.kind === "device" && a.deviceId === b.deviceId
    : b.kind === "proxy" && a.endpointId === b.endpointId && a.country === b.country;
}

// A handshake needs a target before it can pass its first signed check.
// Binding, generation and version must already be established in either case.
export function pinned(view: Observation | undefined, binding: BrowserExit) {
  return (
    !!view?.generation &&
    !view.unconfirmed &&
    !view.switching &&
    !view.waiting &&
    view.appliedVersion === view.version &&
    sameExit(view.exit, binding) &&
    sameExit(view.applied, binding)
  );
}

export function verified(view: Observation, now: number) {
  return (
    view.verified &&
    !!view.generation &&
    !!view.applied &&
    view.appliedVersion !== null &&
    !view.unconfirmed &&
    !!view.expiresAt &&
    view.expiresAt > now &&
    view.expiresAt <= now + 90_000
  );
}

type Database = Kysely<ControlPlaneDatabaseSchema>;
type Tx = Transaction<ControlPlaneDatabaseSchema>;
/** The computer's own registered exit. `take` gives it a free one when it has none. */
export type Managed = (
  tx: Tx,
  row: Selectable<CloudBrowserTable>,
  take?: boolean,
) => Promise<BrowserExit | undefined>;
const accepted = z.object({ exit: fleetExit, version, applies: z.literal("next-start") });

export class AppliedExits {
  private readonly db: Database;
  private readonly managed: Managed;
  constructor(db: Database, managed: Managed) {
    this.db = db;
    this.managed = managed;
  }

  async read(operation: BrowserOperation, browser: string) {
    const result = await operation
      .call({ path: "/exit/read", body: { browser } })
      .catch(() => undefined);
    // A legacy read only reports intent. It can prove neither a live route nor
    // support for the conditional stop order.
    return observation.safeParse(result).data;
  }

  async reconcile(operation: BrowserOperation, browser: string) {
    const current = (tx: Database) =>
      tx
        .selectFrom("cloudComputerBrowsers as b")
        .innerJoin("cloudComputers as c", "c.id", "b.computerId")
        .selectAll("b")
        .where("b.browser", "=", browser)
        .whereRef("b.deploymentId", "=", "c.deploymentId")
        .where("b.state", "in", ["open", "first"])
        .where("c.state", "=", "active")
        .where("c.billingStatus", "=", "active")
        .where("c.deletionRequestedAt", "is", null)
        .executeTakeFirst();
    // Only a version conflict requests a refresh. The comparison
    // remains fixed until the original intent is confirmed or superseded.
    for (const observe of [false, true]) {
      let assigned: BrowserExit | undefined;
      let selection: number | undefined;
      const lockAssignment = async (tx: Tx) => {
        const row = await current(tx);
        selection = row?.exitVersion;
        assigned =
          row?.exitChange?.binding.kind === "proxy" ? await this.managed(tx, row) : undefined;
      };
      const prepare = async (tx: Tx): Promise<BrowserPlan<boolean>> => {
        const row = await current(tx);
        if (!row?.exitChange || row.exitChange.conflict || row.exitVersion !== selection)
          return { done: false };
        const change = row.exitChange;
        const { binding, ifVersion } = change;
        const stillAssigned = async (tx: Tx) => {
          if (binding.kind !== "proxy" || sameExit(binding, assigned ?? null)) return true;
          // Losing the assignment or its approval must never turn a pending
          // change into an acknowledged one, including after a lost response.
          await tx
            .updateTable("cloudComputerBrowsers")
            .where("browser", "=", browser)
            .set({ exitChange: { ...change, conflict: true } })
            .execute();
          return false;
        };
        if (!(await stillAssigned(tx))) return { done: false };
        const send = !observe && change.acceptedVersion === undefined;
        return {
          request: send
            ? { path: "/exit", body: { browser, exit: binding, applyNow: true, ifVersion } }
            : { path: "/exit/read", body: { browser } },
          lockOwner: lockAssignment,
          commit: async (tx, raw, superseded) => {
            const latest = await current(tx);
            if (
              superseded ||
              !latest?.exitChange ||
              latest.exitChange.conflict ||
              latest.exitVersion !== row.exitVersion ||
              latest.fleetAcknowledgedVersion !== row.fleetAcknowledgedVersion ||
              latest.exitChange.ifVersion !== ifVersion ||
              !sameExit(latest.exitChange.binding, binding) ||
              !(await stillAssigned(tx))
            )
              return false;
            const write = tx
              .updateTable("cloudComputerBrowsers")
              .where("browser", "=", browser)
              .where("exitVersion", "=", row.exitVersion);
            const accept = (version: number, settled: boolean) =>
              write
                .set({
                  exitChange: settled ? null : { ...change, acceptedVersion: version },
                  appliedVersion: row.exitVersion,
                  fleetAcknowledgedVersion: version,
                  endpointId: binding.kind === "proxy" ? binding.endpointId : null,
                  country: binding.kind === "proxy" ? binding.country : null,
                })
                .execute();
            if (send) {
              const ack = accepted.safeParse(raw).data;
              if (
                !ack ||
                !sameExit(ack.exit, binding) ||
                (ack.version !== ifVersion && ack.version !== ifVersion + 1)
              )
                return (
                  typeof raw === "object" &&
                  raw !== null &&
                  "exitVersionChanged" in raw &&
                  raw.exitVersionChanged === true
                );
              await accept(ack.version, false);
              return false;
            }
            const observed = observation.safeParse(raw).data;
            if (!observed) return false;
            const settled = !observed.switching && !observed.unconfirmed;
            const complete = settled && (!observed.generation || pinned(observed, binding));
            if (change.acceptedVersion === undefined) {
              // A lost reply can be recovered only from the exact successor and binding.
              if (observed.version === ifVersion + 1 && sameExit(observed.exit, binding)) {
                await accept(observed.version, complete);
              } else {
                await write
                  .set({
                    fleetAcknowledgedVersion: observed.version,
                    ...(observed.version !== ifVersion
                      ? { exitChange: { ...change, conflict: true as const } }
                      : {}),
                  })
                  .execute();
              }
            } else if (settled) {
              if (observed.version === change.acceptedVersion && sameExit(observed.exit, binding)) {
                if (complete) await write.set({ exitChange: null }).execute();
              } else await write.set({ exitChange: { ...change, conflict: true } }).execute();
            }
            return false;
          },
        };
      };
      const readAgain = await operation.dispatch<boolean>(browser, prepare, {
        beforeClaim: lockAssignment,
      });
      if (!readAgain) return;
    }
  }

  /** Browsers whose change of exit is not confirmed yet. */
  changing() {
    return this.db
      .selectFrom("cloudComputerBrowsers as b")
      .innerJoin("cloudComputers as c", "c.id", "b.computerId")
      .select("b.browser")
      .where("b.exitChange", "is not", null)
      .where(sql<boolean>`b.exit_change->>'conflict' is null`)
      .where("b.state", "in", ["first", "open"])
      .where("c.state", "=", "active")
      .where("c.billingStatus", "=", "active");
  }

  async jobs(queue: BrowserJob[]) {
    const changes = await this.changing()
      // Bound the worker batch without letting stuck holders monopolize it.
      .orderBy(sql`random()`)
      .limit(16)
      .execute();
    for (const { browser } of changes)
      queue.push({ lane: "exit", browser, run: (operation) => this.reconcile(operation, browser) });
  }
}
