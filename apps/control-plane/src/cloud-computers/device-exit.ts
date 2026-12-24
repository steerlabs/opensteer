import type { z } from "zod";
import { randomUUID } from "node:crypto";
import {
  BrowserExitAction,
  BrowserExitViewSchema,
  BrowserExitTargetSchema,
} from "@opensteer/control-plane-protocol/browser-exit";
import { sql, type Kysely, type Selectable } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import type { BrowserJob, BrowserOperation } from "./browser-operations.js";
import type { BrowserExit } from "./cloud-browser.js";
import { AppliedExits, pinned, verified, type Managed } from "./applied-exit.js";
import type { CloudBrowserTable } from "./tables.js";

const stale = () => new ControlPlaneError("conflict", "Browser exit changed or unavailable");
/** How many devices of closed browsers one pass marks for removal. */
const orphanBatch = 100;
type Database = Kysely<ControlPlaneDatabaseSchema>;
type Browser = Selectable<CloudBrowserTable>;

export class DeviceExits {
  private readonly db: Database;
  private readonly now: () => Date;
  private readonly live: AppliedExits;
  private readonly managed: Managed;
  constructor(db: Database, now: () => Date, managed: Managed) {
    this.live = new AppliedExits(db, managed);
    this.managed = managed;
    this.db = db;
    this.now = now;
  }
  async read(operation: BrowserOperation, row: Browser) {
    const fleet = await this.live.read(operation, row.browser);
    const records = await this.db
      .selectFrom("cloudBrowserExitDevices")
      .where("browser", "=", row.browser)
      .selectAll()
      .orderBy("deviceId")
      .execute();
    // Never expose fleet IDs, endpoint IDs, keys or peer information to a client.
    const present = (exit: BrowserExit | null) => {
      if (!exit) return null;
      if (exit.kind === "proxy") return { kind: "proxy", source: "managed" };
      const d = records.find((d) => d.registration === exit.deviceId);
      return d ? { kind: "device", deviceId: d.deviceId, revision: d.revision } : null;
    };
    const devices = records.map((d) => {
      const enabled = d.state === "enabled";
      const online = enabled && !!d.seenAt && +this.now() - +d.seenAt < 60_000;
      return {
        deviceId: d.deviceId,
        revision: d.revision,
        enabled,
        ...(d.state === "pending" ? { enrolling: true } : {}),
        online,
        up: online && d.up,
      };
    });
    const selected = devices.find(
      (d) => d.deviceId === row.exitDeviceId && d.revision === row.exitRevision,
    );
    const registration = records.find(
      (d) => d.deviceId === row.exitDeviceId && d.revision === row.exitRevision,
    );
    const switching = !!fleet?.switching || !!(row.exitChange && !row.exitChange.conflict);
    const binding: BrowserExit | undefined = row.exitDeviceId
      ? registration?.state === "enabled"
        ? { kind: "device", deviceId: registration.registration }
        : undefined
      : row.endpointId && row.country
        ? { kind: "proxy", endpointId: row.endpointId, country: row.country }
        : undefined;
    const carrying =
      fleet &&
      binding &&
      !row.exitChange &&
      row.appliedVersion === row.exitVersion &&
      pinned(fleet, binding) &&
      verified(fleet, +this.now()) &&
      !!selected?.up;
    return BrowserExitViewSchema.parse({
      browserId: row.browser,
      version: row.exitVersion,
      acknowledgedVersion: row.appliedVersion,
      appliedVersion: fleet?.appliedVersion ?? null,
      ...(row.exitChange?.conflict ? { conflict: true } : {}),
      ...(fleet || row.exitChange ? { switching } : {}),
      ...(fleet
        ? {
            ...(row.startAttempted && !switching ? { restartRequired: true } : {}),
            observation: {
              intended: present(fleet.exit),
              version: fleet.version,
              applied: present(fleet.applied),
              generation: fleet.generation,
              unconfirmed: fleet.unconfirmed,
              verified: verified(fleet, +this.now()),
              expiresAt: fleet.expiresAt,
              removed: fleet.waiting === "no exit: device removed",
            },
          }
        : {}),
      selected: row.exitDeviceId
        ? { kind: "device", deviceId: row.exitDeviceId, revision: row.exitRevision }
        : { kind: "proxy", source: "managed" },
      devices,
      mutable: !row.startAttempted,
      // A heartbeat or successful open alone cannot attest a live path.
      health: !row.exitDeviceId
        ? "managed"
        : !selected?.enabled
          ? "approval"
          : !selected.online
            ? "offline"
            : carrying
              ? "carrying"
              : "waiting",
    });
  }
  async command(
    operation: BrowserOperation,
    action: z.infer<typeof BrowserExitAction>,
    current: (db: Database) => Promise<Browser | undefined>,
  ) {
    const browser = action.browserId;
    const get = async (db: Database) => {
      const row = await current(db);
      if (!row || row.browser !== browser) throw stale();
      return row;
    };
    const read = async (row: Browser) => {
      const view = await this.read(operation, row);
      const latest = await get(this.db);
      if (latest.exitVersion !== row.exitVersion || latest.startAttempted !== row.startAttempted)
        throw stale();
      return view;
    };
    const before = await get(this.db);
    if (action.type === "exit/read") return read(before);
    if (action.type === "exit/set") {
      // Read outside SQL. The write below compares the local intent and
      // records the fleet version for the controller's conditional change.
      const status =
        before.startAttempted && action.applyNow
          ? await this.live.read(operation, browser)
          : undefined;
      await operation.transaction(async (tx) => {
        // Assignment and approval precede the identity lock, including
        // when a live device route switches back to the managed endpoint.
        const managed =
          action.setting.kind === "proxy" && before.startAttempted
            ? await this.managed(tx, before, true)
            : undefined;
        await operation.available(tx, browser);
        const row = await get(tx);
        const d = action.setting.kind === "device" ? action.setting : null;
        const record = d
          ? await tx
              .selectFrom("cloudBrowserExitDevices")
              .where("browser", "=", browser)
              .where("deviceId", "=", d.deviceId)
              .where("revision", "=", d.revision)
              .where("state", "=", "enabled")
              .select("registration")
              .forShare()
              .executeTakeFirst()
          : undefined;
        if (d && !record) throw stale();
        const same =
          row.exitDeviceId === (d?.deviceId ?? null) && row.exitRevision === (d?.revision ?? null);
        if (
          same &&
          !row.exitChange?.conflict &&
          (action.expectedVersion + 1 === row.exitVersion ||
            (action.expectedVersion === row.exitVersion && (!action.applyNow || !!row.exitChange)))
        )
          return;
        if (
          row.exitVersion !== action.expectedVersion ||
          (row.exitChange && !row.exitChange.conflict)
        )
          throw stale();
        if (d) {
          // Until the old holder stops, its device remains reserved too.
          await sql`select pg_advisory_xact_lock(hashtextextended(${"browser-exit-device:" + d.deviceId},0))`.execute(
            tx,
          );
          const held = await tx
            .selectFrom("cloudComputerBrowsers")
            .where("state", "!=", "closed")
            .where("browser", "!=", browser)
            .where(sql<boolean>`exit_change->>'previousDeviceId'=${d.deviceId}`)
            .select("browser")
            .executeTakeFirst();
          if (held) throw stale();
        }
        let exitChange: Browser["exitChange"] = null;
        if (row.startAttempted) {
          if (!action.applyNow || !status || status.switching) throw stale();
          // Reapplying a legacy, unpinned run is an explicit recovery action.
          if (same && !row.exitChange?.conflict && !status.unconfirmed) return;
          const binding: BrowserExit | undefined = record
            ? { kind: "device", deviceId: record.registration }
            : managed;
          if (!binding) throw stale();
          const previous = row.exitChange?.previousDeviceId ?? row.exitDeviceId;
          exitChange = {
            binding,
            ifVersion: status.version,
            ...(previous ? { previousDeviceId: previous } : {}),
          };
        }
        await tx
          .updateTable("cloudComputerBrowsers")
          .where("browser", "=", browser)
          .set({
            exitDeviceId: d?.deviceId ?? null,
            exitRevision: d?.revision ?? null,
            exitVersion: row.exitVersion + 1,
            exitChange,
          })
          .execute();
      });
      if ((await get(this.db)).exitChange) await this.live.reconcile(operation, browser);
      return read(await get(this.db));
    }
    const { deviceId } = action;
    const device = (db: Database) =>
      db
        .selectFrom("cloudBrowserExitDevices")
        .where("browser", "=", browser)
        .where("deviceId", "=", deviceId)
        .selectAll();
    if (action.type === "device/beat") {
      // Independent of the browser lock. A /first waiting for its peer must not starve that peer.
      const d = await device(this.db).executeTakeFirst();
      if (!d || d.state !== "enabled" || d.revision !== action.revision) throw stale();
      const answer = await operation.call({
        path: "/device/beat",
        body: { device: d.registration },
      });
      const result = BrowserExitTargetSchema.safeParse(
        (answer as { target?: unknown } | null)?.target,
      );
      if (!result.success) throw stale();
      const fleet = result.data.active ? await this.live.read(operation, browser) : undefined;
      const row = await get(this.db);
      const active =
        !row.exitChange &&
        row.appliedVersion === row.exitVersion &&
        pinned(fleet, { kind: "device", deviceId: d.registration }) &&
        row.exitDeviceId === deviceId &&
        row.exitRevision === d.revision &&
        result.data.active &&
        result.data.browserId === browser;
      const ok = await this.db
        .updateTable("cloudBrowserExitDevices")
        .where("registration", "=", d.registration)
        .where("state", "=", "enabled")
        .set({ seenAt: this.now(), up: active && action.up })
        .returning("revision")
        .executeTakeFirst();
      if (!ok) throw stale();
      return { target: active ? result.data : { active: false } };
    }
    // Commit the opaque identifier before I/O so losing an enrolment reply is safe.
    await operation.transaction(async (tx) => {
      await operation.available(tx, browser);
      const row = await get(tx);
      // FOR UPDATE: re-enrollment replaces the unique registration of a removed device.
      const d = await device(tx).forUpdate().executeTakeFirst();
      if (action.type === "device/remove") {
        // Offline removal may overtake the very first enrolment. Fence that consent
        // generation so a late message cannot create it after local key erasure.
        if ((!d || d.state === "removed") && action.expectedRevision === (d?.revision ?? 0) + 1) {
          await tx
            .insertInto("cloudBrowserExitDevices")
            .values({
              browser,
              deviceId,
              revision: action.expectedRevision,
              registration: randomUUID(),
              publicKey: null,
              state: "removed",
              seenAt: null,
              up: false,
            })
            .onConflict((o) =>
              o.columns(["browser", "deviceId"]).doUpdateSet({ revision: action.expectedRevision }),
            )
            .execute();
          return;
        }
        if (!d || d.revision !== action.expectedRevision) throw stale();
        // A lost change acknowledgement must never rebind a revoked device.
        const pending = row.exitChange?.binding;
        if (row.exitChange && pending?.kind === "device" && pending.deviceId === d.registration)
          await tx
            .updateTable("cloudComputerBrowsers")
            .where("browser", "=", browser)
            .set({ exitChange: { ...row.exitChange, conflict: true } })
            .execute();
        if (d.state !== "removed")
          await tx
            .updateTable("cloudBrowserExitDevices")
            .where("registration", "=", d.registration)
            .set({ state: "removing", up: false })
            .execute();
        return;
      }
      if (
        d &&
        d.revision === action.expectedRevision + 1 &&
        d.publicKey === action.publicKey &&
        ["pending", "enabled"].includes(d.state)
      )
        return;
      if ((d?.revision ?? 0) !== action.expectedRevision || (d && d.state !== "removed"))
        throw stale();
      const values = {
        browser,
        deviceId,
        revision: action.expectedRevision + 1,
        registration: randomUUID(),
        publicKey: action.publicKey,
        state: "pending" as const,
        seenAt: null,
        up: false,
      };
      await tx
        .insertInto("cloudBrowserExitDevices")
        .values(values)
        .onConflict((o) => o.columns(["browser", "deviceId"]).doUpdateSet(values))
        .execute();
    });
    await this.reconcile(operation, browser, deviceId);
    return read(await get(this.db));
  }
  async reconcile(operation: BrowserOperation, browser: string, deviceId: string) {
    return operation.dispatch<void>(browser, async (tx) => {
      const d = await tx
        .selectFrom("cloudBrowserExitDevices as d")
        .innerJoin("cloudComputerBrowsers as b", "b.browser", "d.browser")
        .where("d.browser", "=", browser)
        .where("d.deviceId", "=", deviceId)
        .selectAll("d")
        .select("b.state as browserState")
        .executeTakeFirst();
      if (!d || d.state === "enabled" || d.state === "removed") return { done: undefined };
      const device = d.registration;
      // The browser may have closed since this was asked for. It is locked now, and a closed one
      // takes no device: one still pending is taken back, for an earlier try may have reached the
      // browser service with its answer lost.
      const gone = d.browserState === "closing" || d.browserState === "closed";
      const remove = gone || d.state === "removing";
      const state = remove ? ("removing" as const) : d.state;
      if (state !== d.state)
        await tx
          .updateTable("cloudBrowserExitDevices")
          .where("registration", "=", device)
          .set({ state, up: false })
          .execute();
      return {
        request: remove
          ? { path: "/device/remove", body: { device } }
          : { path: "/device", body: { device, owner: browser, publicKey: d.publicKey! } },
        commit: async (tx, answer) => {
          if (
            !answer ||
            typeof answer !== "object" ||
            (remove
              ? !("removed" in answer && answer.removed === true)
              : !("device" in answer && answer.device === device))
          )
            throw stale();
          await tx
            .updateTable("cloudBrowserExitDevices")
            .where("registration", "=", device)
            .where("state", "=", state)
            .where("revision", "=", d.revision)
            .set(
              remove ? { state: "removed", publicKey: null, seenAt: null } : { state: "enabled" },
            )
            .execute();
        },
      };
    });
  }
  /** What `jobs` looks for, each as a query that finds a row while there is some. */
  owed() {
    return [this.live.changing(), this.#unsettled(), this.#orphaned()];
  }
  /** Devices the browser service is still to be told of. */
  #unsettled() {
    return this.db
      .selectFrom("cloudBrowserExitDevices")
      .where("state", "in", ["removing", "pending"])
      .select(["browser", "deviceId"]);
  }
  /** Devices of a browser that is gone. */
  #orphaned() {
    return this.db
      .selectFrom("cloudBrowserExitDevices as d")
      .innerJoin("cloudComputerBrowsers as b", "b.browser", "d.browser")
      .where("d.state", "in", ["enabled", "pending"])
      .where("b.state", "in", ["closing", "closed"])
      .select("d.registration");
  }
  async jobs(queue: BrowserJob[]) {
    // A local change may briefly lock a device row. Pick that one up on
    // the next scan rather than delaying unrelated stops. What is over a
    // batch waits for the next scans, and leaves in this order.
    await this.db
      .updateTable("cloudBrowserExitDevices")
      .set({ state: "removing", up: false })
      .where(
        "registration",
        "in",
        this.#orphaned()
          .orderBy("d.browser")
          .orderBy("d.deviceId")
          .limit(orphanBatch)
          .forNoKeyUpdate("d")
          .skipLocked(),
      )
      .execute();
    // All this lane owes, in one list: a change of exit has no device. The first of each browser
    // comes before the second of any, and chance decides between equals. A pass forgets what the
    // last one listed and did not come to, so under a rule of its own the one whose browser is
    // busy at each of its turns would never have one, however often it was listed.
    const jobs = await this.db
      .selectFrom(
        this.live
          .changing()
          .select(sql<string | null>`null`.as("deviceId"))
          .unionAll(this.#unsettled())
          .as("owed"),
      )
      .select(["browser", "deviceId"])
      .orderBy(sql`row_number() over (partition by browser order by random())`)
      .orderBy(sql`random()`)
      .limit(32)
      .execute();
    for (const { browser, deviceId } of jobs)
      queue.push({
        lane: "exit",
        browser,
        run: async (operation) => {
          if (deviceId === null) return this.live.reconcile(operation, browser);
          await this.reconcile(operation, browser, deviceId).catch(() => undefined);
        },
      });
  }
}
