import { activeGrant } from "./cloud-browser-grant.js";
import { BrowserExitAction } from "@opensteer/control-plane-protocol/browser-exit";
import { BrowserOperations, type BrowserJob, type BrowserOperation } from "./browser-operations.js";
import { fleetExit, sameExit } from "./applied-exit.js";
import { DeviceExits } from "./device-exit.js";
import { createHash, randomUUID } from "node:crypto";
import { sql, type Kysely, type Transaction } from "kysely";
import { z } from "zod";
import type { CloudComputerId, ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";

type Db = Kysely<ControlPlaneDatabaseSchema>;
type Tx = Transaction<ControlPlaneDatabaseSchema>;
export const browserExit = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("proxy"), endpointId: z.string(), country: z.string() }),
  z.strictObject({ kind: z.literal("device"), deviceId: z.string() }),
]);
export type BrowserExit = z.infer<typeof browserExit>;

const login = z
  .strictObject({ proxy: z.string(), username: z.string(), password: z.string() })
  .optional();
const browser = z.string();
const device = z.string();
const allocation = z.string();
const who = z.string();
// An operation can be planned before its transaction assigns the order.
const order = z
  .string()
  .refine((value) => /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n)
  .optional();

export const controllerBodies = {
  "/first": z
    .strictObject({
      browser,
      allocation,
      who: who.optional(),
      agentWho: z.string().optional(),
      login,
      order,
    })
    .refine((body) => (body.who !== undefined) !== (body.agentWho !== undefined)),
  "/open": z.strictObject({
    browser,
    who,
    login,
    order,
    watch: z.literal(true).optional(),
    tab: z.string().optional(),
  }),
  "/agent": z.strictObject({ browser, who: who.optional(), login, order }),
  "/end": z.strictObject({ browser, who: who.nullable(), order }),
  "/close": z.strictObject({ browser, allocation }),
  "/device": z.strictObject({ device, owner: z.string(), publicKey: z.string() }),
  "/device/remove": z.strictObject({ device }),
  "/device/beat": z.strictObject({
    device,
    publicIp: z.string().optional(),
    ipv6: z.boolean().optional(),
    tz: z.string().optional(),
  }),
  "/endpoint/read": z.strictObject({ endpointId: z.string() }),
  "/exit/read": z.strictObject({ browser }),
  "/exit": z
    .strictObject({
      browser,
      exit: browserExit,
      applyNow: z.literal(true).optional(),
      ifVersion: z.int().nonnegative().optional(),
    })
    .refine((body) => !body.applyNow || body.ifVersion !== undefined),
};

type Bodies = typeof controllerBodies;
export type ControllerRequest = {
  [Path in keyof Bodies]: { path: Path; body: z.infer<Bodies[Path]> };
}[keyof Bodies];

type Login = NonNullable<z.infer<typeof login>>;
/** Adapters return `{ exitVersionChanged: true }` when /exit replies 409 with "exit version changed". */
export type BrowserControllerPort = (
  request: ControllerRequest,
  signal?: AbortSignal,
) => Promise<unknown>;
const person = z.strictObject({
  deviceSessionId: z.string().min(1).max(255),
  grantId: z.string().min(1).max(255).nullable(),
  /** When the app signed in at its Home, which says so for one without a grant. */
  signedInAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export const browserOpenInput = z.union([
  person,
  person.extend({ watch: z.literal(true), tab: z.string().min(1).max(256) }),
]);
type Person = z.infer<typeof browserOpenInput>;
const response = z.object({
  url: z.string().optional(),
  waiting: z.string().optional(),
  asleep: z.literal(true).optional(),
  stopped: z.literal(true).optional(),
  provisioned: z.literal(true).optional(),
  ended: z.literal(true).optional(),
  closed: z.literal(true).optional(),
  ms: z.number().int().nonnegative().optional(),
  terminal: z.literal(true).optional(),
  exit: fleetExit.nullish(),
  exitVersionChanged: z.literal(true).optional(),
  version: z.int().nonnegative().optional(),
});
const wait = { waiting: "opening" } as const;
const noExit = { waiting: "exit not configured" } as const;
const signedOut = { signedOut: true } as const;
const closed = { closed: true } as const;
type OpenAnswer =
  | typeof wait
  | typeof noExit
  | typeof signedOut
  | typeof closed
  | { url: string }
  | { asleep: true };
const decode = (reply: unknown): z.infer<typeof response> =>
  response.safeParse(reply).data ?? { waiting: "opening" };

const endpoint = z.object({
  endpoint: z.object({ requiresCleartextAuth: z.boolean() }).nullable(),
});
/**
 * The only way an exit's login leaves the Account. Just the browser service knows how each exit
 * takes it, so it is asked every time. A login that would travel unencrypted, or for an exit the
 * service does not know, stays here.
 */
function encryptedLogins(controller: BrowserControllerPort): BrowserControllerPort {
  return async (request, signal) => {
    if ("login" in request.body && request.body.login) {
      const { proxy } = request.body.login;
      const known = endpoint.safeParse(
        await controller({ path: "/endpoint/read", body: { endpointId: proxy } }, signal),
      ).data;
      if (!known) return wait;
      if (known.endpoint?.requiresCleartextAuth !== false)
        return { waiting: "no exit: unencrypted login" };
    }
    return controller(request, signal);
  };
}

/**
 * The browser of a computer that has just become `deploymentId`'s, made in the transaction that
 * says so, with its row locked. The same Opensteer coming back finds its own; another Opensteer's
 * was retired by the same change (`cloud_browser_retire`).
 */
export async function issueCloudBrowser(tx: Tx, computerId: CloudComputerId, deploymentId: string) {
  await tx
    .insertInto("cloudComputerBrowsers")
    .values({
      browser: randomUUID(),
      allocation: randomUUID(),
      computerId,
      deploymentId,
      state: "first",
    })
    // Without naming the index: which one says so changes when a computer may have a second browser.
    .onConflict((conflict) => conflict.doNothing())
    .execute();
}

export async function browserErased(tx: Tx, computerId: CloudComputerId) {
  return !(await tx
    .selectFrom("cloudComputerBrowsers")
    .select("browser")
    .where("computerId", "=", computerId)
    .where("state", "!=", "closed")
    .executeTakeFirst());
}

/** What the browser service keeps of an allocation, and tells its owner by: `digestOf` there. */
export const allocationKey = (allocation: string) =>
  createHash("sha256").update(JSON.stringify(allocation)).digest("hex").slice(0, 32);

interface Options {
  deviceExit?: boolean;
  now: () => Date;
  who: (id: string) => string;
  proxy: (
    tx: Tx,
    id: CloudComputerId,
    checkOnly?: boolean,
  ) => Promise<{ country: string; login: Login } | undefined>;
  controller: BrowserControllerPort | undefined;
}
export class CloudBrowsers {
  readonly #operations: BrowserOperations;
  private readonly db: Db;
  private readonly options: Options;
  readonly devices: DeviceExits | undefined;
  async exit(deploymentId: string, input: unknown) {
    if (!this.devices) throw new ControlPlaneError("unavailable", "Exit unavailable");
    const action = BrowserExitAction.parse(input);
    const devices = this.devices;
    return this.#operations.exit((operation) =>
      devices.command(operation, action, (db) =>
        action.type === "device/remove"
          ? db
              .selectFrom("cloudComputerBrowsers")
              .where("deploymentId", "=", deploymentId)
              .where("browser", "=", action.browserId)
              .selectAll()
              .executeTakeFirst()
          : this.#current(db, deploymentId, action.browserId).selectAll("b").executeTakeFirst(),
      ),
    );
  }
  constructor(db: Db, options: Options) {
    this.#operations = new BrowserOperations(
      db,
      options.controller && encryptedLogins(options.controller),
    );
    if (options.deviceExit && options.controller)
      this.devices = new DeviceExits(db, options.now, async (tx, row, take) => {
        if (
          !(await this.#current(tx, row.deploymentId, row.browser)
            .select("c.id")
            .forNoKeyUpdate("c")
            .executeTakeFirst())
        )
          return;
        const proxy = await options.proxy(tx, row.computerId, !take);
        if (proxy) return { kind: "proxy", endpointId: proxy.login.proxy, country: proxy.country };
        return undefined;
      });
    this.db = db;
    this.options = options;
  }

  /** The Home's browser of this id, or its main one. An id that is not its own finds nothing. */
  #current(db: Db, deploymentId: string, browserId?: string) {
    return db
      .selectFrom("cloudComputerBrowsers as b")
      .innerJoin("cloudComputers as c", "c.id", "b.computerId")
      .where("b.deploymentId", "=", deploymentId)
      .whereRef("c.deploymentId", "=", "b.deploymentId")
      .where("c.accountId", "is not", null)
      .where("c.state", "=", "active")
      .where("c.bootstrapReceiptAt", "is not", null)
      .where("c.deletionRequestedAt", "is", null)
      .where("c.billingStatus", "=", "active")
      .where("b.state", "in", ["first", "open"])
      .where((eb) =>
        browserId === undefined ? eb("b.main", "=", true) : eb("b.browser", "=", browserId),
      );
  }
  /**
   * Gives a suspended computer a browser that exists already, in place of its main one that nobody
   * has opened: one whose disk another browser service hands over, under the id written on that
   * disk. It keeps the allocation of the one it replaces, which no browser service has seen. In two
   * steps, because the browser service takes that disk only while nothing has asked it for the id.
   * Without `key` it checks, writes nothing and answers the one the disk is restored under. With
   * it, once the disk is there, the browser becomes the computer's, known as open, so nothing ever
   * makes an empty one of its name. Repeating that answers the same; another key changes nothing.
   */
  async takeOver(computerId: CloudComputerId, browser: string, key?: string) {
    return this.db.transaction().execute(async (tx) => {
      const computer = await tx
        .selectFrom("cloudComputers")
        .select(["state", "operatorSuspension"])
        .where("id", "=", computerId)
        .where("accountId", "is not", null)
        .where("deletionRequestedAt", "is", null)
        .where("tombstonedAt", "is", null)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!computer) throw new ControlPlaneError("not_found", "Cloud Computer not found");
      // Nobody opens a browser of it, or changes where one goes out, until the last step is done.
      if (computer.state !== "suspended" || computer.operatorSuspension === null)
        throw new ControlPlaneError("conflict", "Suspend this Cloud Computer first");
      // The sign-ins before the browser, in key order, as a sign-out takes them.
      await tx
        .selectFrom("cloudBrowserSignIns as s")
        .innerJoin("cloudComputerBrowsers as b", "b.browser", "s.browser")
        .select("s.who")
        .where("b.computerId", "=", computerId)
        .where("b.main", "=", true)
        .where("b.state", "in", ["first", "open"])
        .orderBy("s.browser")
        .orderBy("s.who")
        // FOR UPDATE: they get the other browser's id, which is part of their key.
        .forUpdate("s")
        .execute();
      const rows = await tx
        .selectFrom("cloudComputerBrowsers")
        .selectAll()
        .where((eb) =>
          eb.or([
            eb("browser", "=", browser),
            eb.and([
              eb("computerId", "=", computerId),
              eb("main", "=", true),
              eb("state", "in", ["first", "open"]),
            ]),
          ]),
        )
        .orderBy("browser")
        // FOR UPDATE: its own unopened row is replaced.
        .forUpdate()
        .execute();
      const known = rows.find((row) => row.browser === browser);
      if (
        key &&
        known?.computerId === computerId &&
        known.state === "open" &&
        allocationKey(known.allocation) === key
      )
        return { browser, key, taken: true };
      if (known) throw new ControlPlaneError("conflict", "This Account already knows that browser");
      const [own] = rows;
      if (!own) throw new ControlPlaneError("conflict", "This computer has no browser yet");
      const device = await tx
        .selectFrom("cloudBrowserExitDevices")
        .select("browser")
        .where("browser", "=", own.browser)
        .executeTakeFirst();
      if (own.state !== "first" || own.startAttempted || device || own.claimId)
        throw new ControlPlaneError("conflict", "This computer's own browser is in use");
      const expected = allocationKey(own.allocation);
      if (!key) return { browser, key: expected, taken: false };
      if (key !== expected)
        throw new ControlPlaneError("conflict", "That is not the key the first step answered");
      await tx
        .updateTable("cloudComputerBrowsers")
        .set({ state: "closing", allocation: randomUUID() })
        .where("browser", "=", own.browser)
        .execute();
      await tx
        .insertInto("cloudComputerBrowsers")
        .values({
          browser,
          allocation: own.allocation,
          // The stops that move over are numbered by it: every later open must come after them.
          operationNumber: own.operationNumber,
          computerId,
          deploymentId: own.deploymentId,
          state: "open",
          startAttempted: true,
        })
        .execute();
      // Who signed out before stays signed out.
      await tx
        .updateTable("cloudBrowserSignIns")
        .set({ browser })
        .where("browser", "=", own.browser)
        .execute();
      await tx.deleteFrom("cloudComputerBrowsers").where("browser", "=", own.browser).execute();
      return { browser, key, taken: true };
    });
  }
  /** The Home's main browser, or null while there is none or nothing runs browsers yet. A suspended
   * computer keeps its own: only opening it is refused. */
  async placement(deploymentId: string) {
    const [main] = await this.list(deploymentId);
    return main?.main ? { browserId: main.browserId } : null;
  }
  /** Every browser of the Home, the main one first. For a Home that keeps a list. */
  async list(deploymentId: string) {
    return this.options.controller ? this.#placed(deploymentId) : [];
  }
  #placed(deploymentId: string) {
    return this.db
      .selectFrom("cloudComputerBrowsers as b")
      .innerJoin("cloudComputers as c", "c.id", "b.computerId")
      .select(["b.browser as browserId", "b.main"])
      .where("b.deploymentId", "=", deploymentId)
      .whereRef("c.deploymentId", "=", "b.deploymentId")
      .where("c.bootstrapReceiptAt", "is not", null)
      .where("b.state", "in", ["first", "open"])
      .orderBy("b.main", "desc")
      .orderBy("b.browser")
      .execute();
  }
  /** For an app of the person's own, which comes without their Home: the computer they have now,
   * or the last one they had, and whether its browser can be opened. */
  async ofAccount(accountId: ControlPlaneAccountId) {
    const row = await this.db
      .selectFrom("cloudComputers as c")
      .innerJoin("users as u", "u.id", "c.accountId")
      .leftJoin("cloudComputerBrowsers as b", (join) =>
        join
          .onRef("b.computerId", "=", "c.id")
          .onRef("b.deploymentId", "=", "c.deploymentId")
          .on("b.main", "=", true)
          .on("b.state", "in", ["first", "open"]),
      )
      .where("c.accountId", "=", accountId)
      .select(["u.email", "c.deploymentId", "b.state", "b.exitDeviceId", "b.exitRevision"])
      .select(
        sql<boolean>`c.deletion_requested_at is null and c.tombstoned_at is null`.as("current"),
      )
      .orderBy("current", "desc")
      .limit(1)
      .executeTakeFirst();
    if (!row) return;
    const { email, deploymentId, current, state, exitDeviceId, exitRevision } = row;
    const usable =
      current && deploymentId
        ? await this.#current(this.db, deploymentId).select("b.browser").executeTakeFirst()
        : undefined;
    return {
      email,
      deploymentId,
      current,
      usable: !!usable,
      opened: current && state === "open",
      exitDevice:
        exitDeviceId && exitRevision !== null
          ? { deviceId: exitDeviceId, revision: exitRevision }
          : undefined,
    };
  }
  /** Ends a sign-in, or the agents', in every browser of the Home. */
  async end(deploymentId: string, id: string | null) {
    // One statement each: it locks its browser, and never holds two.
    for (const { browserId } of await this.#placed(deploymentId)) await this.#end(browserId, id);
  }
  async #end(browser: string, id: string | null) {
    const who = id === null ? "agent" : this.options.who(id);
    const now = this.options.now();
    // A tombstone also fences a first open that hasn't reached Account yet.
    await this.db
      .insertInto("cloudBrowserSignIns")
      .values({
        browser,
        who,
        grantId: null,
        expiresAt: id === null ? new Date("9999-01-01") : now,
        revokedAt: now,
        endDueAt: now,
        resumeAfterEnd: id === null,
      })
      .onConflict((o) =>
        o
          .columns(["browser", "who"])
          .doUpdateSet({ revokedAt: now, endDueAt: now, resumeAfterEnd: id === null }),
      )
      .execute();
  }

  async open(deploymentId: string, input: Person | null, browserId?: string) {
    return this.#operations.open(
      (operation) => this.#open(operation, deploymentId, input, browserId),
      "home:" + deploymentId,
      !!input,
    );
  }
  async #open(
    operation: BrowserOperation,
    deploymentId: string,
    input: Person | null,
    browserId?: string,
  ) {
    const watch = input && "watch" in input ? input : undefined;
    const who = input ? this.options.who(input.deviceSessionId) : "agent";
    const current = await this.#current(this.db, deploymentId, browserId)
      .selectAll("b")
      .executeTakeFirst();
    if (!current) return closed;
    if (watch && current.state === "first") return { asleep: true };
    const { browser, computerId, allocation } = current;
    const grantId = input?.grantId ?? null;
    const expiresAt = input ? new Date(input.expiresAt) : new Date("9999-01-01");
    const associate = (tx: Tx) =>
      tx
        .insertInto("cloudBrowserSignIns")
        .values({ browser, who, expiresAt, grantId })
        .onConflict((o) =>
          o
            .columns(["browser", "who"])
            .doUpdateSet({ expiresAt })
            .where("cloudBrowserSignIns.revokedAt", "is", null),
        )
        .execute();

    const authorized = (tx: Tx) =>
      this.#current(tx, deploymentId, browser)
        .innerJoin("cloudBrowserSignIns as s", "s.browser", "b.browser")
        .where("s.who", "=", who)
        .where("s.revokedAt", "is", null)
        .where("s.expiresAt", ">", this.options.now())
        .where(
          grantId === null
            ? sql<boolean>`s.grant_id is null and not exists (select from account_sign_outs o
                where o.account_id=c.account_id and o.at>=${input?.signedInAt ?? null}::timestamptz)`
            : sql<boolean>`s.grant_id=${grantId} and ${activeGrant}`,
        )
        .selectAll("b")
        .executeTakeFirst();

    const proxyFor = (tx: Tx, checkOnly: boolean) => this.options.proxy(tx, computerId, checkOnly);
    const deviceFor = async (tx: Tx) => {
      if (!current.exitDeviceId || !this.devices) return;
      return tx
        .selectFrom("cloudBrowserExitDevices")
        .where("browser", "=", browser)
        .where("deviceId", "=", current.exitDeviceId)
        .where("revision", "=", current.exitRevision!)
        .where("state", "=", "enabled")
        .where("seenAt", ">", new Date(+this.options.now() - 60000))
        .select("registration")
        .executeTakeFirst();
    };
    // At most one exit, one first and one agent call. Every stage checks
    // the sign-in and re-derives the route, even after a successful first.
    let refreshVersion = false;
    for (let stage = 0; stage < 3; stage++) {
      // An endpoint writer may need this browser next. Resolve the route
      // before claiming the identity and lock it afresh before publication.
      let candidate: Awaited<ReturnType<typeof proxyFor>>;
      const beforeClaim = async (tx: Tx) => {
        // Keep a new person sign-in on one side of a bulk logout's ordered
        // scan. This lock ends at the claim, before any call to the fleet.
        if (input && stage === 0)
          await tx
            .selectFrom("cloudComputers")
            .select("id")
            .where("id", "=", computerId)
            .forKeyShare()
            .executeTakeFirstOrThrow();
        if (!current.exitDeviceId) candidate = await proxyFor(tx, !!watch);
        if (stage === 0) await associate(tx);
      };
      const result = await operation.dispatch<OpenAnswer | undefined>(
        browser,
        async (tx) => {
          const row = await authorized(tx);
          if (!row) return { done: signedOut };
          if (
            row.allocation !== allocation ||
            row.exitVersion !== current.exitVersion ||
            row.exitChange
          )
            return { done: wait };
          const proxy = row.exitDeviceId ? undefined : candidate;
          const device = await deviceFor(tx);
          if (!device && !proxy) return { done: noExit };
          const endpointId = proxy?.login.proxy ?? null,
            country = proxy?.country ?? null;
          const credentials = proxy ? { login: proxy.login } : {};
          const binding: BrowserExit = device
            ? { kind: "device", deviceId: device.registration }
            : { kind: "proxy", endpointId: endpointId!, country: country! };
          const changed = row.endpointId !== endpointId || row.country !== country;
          const needsExit = changed || row.appliedVersion !== row.exitVersion;
          // Even a sleeping browser can still hold the previous proxy. An operator
          // reassignment needs a conditional restart before it can use the new one.
          const replaceProxy = changed && row.endpointId !== null && !!proxy;
          if (!watch && !row.startAttempted)
            await tx
              .updateTable("cloudComputerBrowsers")
              .set({ startAttempted: true })
              .where("browser", "=", browser)
              .execute();
          const request: ControllerRequest = refreshVersion
            ? { path: "/exit/read", body: { browser } }
            : watch
              ? { path: "/open", body: { browser, who, watch: true, tab: watch.tab } }
              : needsExit
                ? {
                    path: "/exit",
                    body: {
                      browser,
                      exit: binding,
                      ifVersion: row.fleetAcknowledgedVersion ?? 0,
                      ...(replaceProxy ? { applyNow: true as const } : {}),
                    },
                  }
                : row.state === "first"
                  ? {
                      path: "/first",
                      body: {
                        browser,
                        allocation,
                        ...(input ? { who } : { agentWho: who }),
                        ...credentials,
                      },
                    }
                  : input
                    ? { path: "/open", body: { browser, who, ...credentials } }
                    : { path: "/agent", body: { browser, ...credentials } };
          let still: Awaited<ReturnType<typeof proxyFor>>;
          return {
            request,
            lockOwner: async (tx) => {
              if (proxy) still = await proxyFor(tx, true);
            },
            commit: async (tx, reply, superseded) => {
              const latest = await authorized(tx);
              if (!latest) return signedOut;
              if (
                superseded ||
                latest.allocation !== allocation ||
                latest.exitVersion !== row.exitVersion ||
                latest.fleetAcknowledgedVersion !== row.fleetAcknowledgedVersion ||
                latest.exitChange ||
                latest.state !== row.state ||
                latest.exitDeviceId !== row.exitDeviceId ||
                latest.exitRevision !== row.exitRevision
              )
                return wait;
              if (proxy) {
                if (!still) return noExit;
                if (
                  still.country !== proxy.country ||
                  still.login.proxy !== proxy.login.proxy ||
                  still.login.username !== proxy.login.username ||
                  still.login.password !== proxy.login.password
                )
                  return wait;
              } else if ((await deviceFor(tx))?.registration !== device?.registration)
                return noExit;
              const answer = decode(reply);
              if (answer.stopped) return wait;
              if (answer.waiting) return answer.waiting.startsWith("no exit:") ? noExit : wait;
              if (answer.closed || answer.terminal) return closed;
              if (request.path === "/exit/read") {
                if (answer.version !== undefined)
                  await tx
                    .updateTable("cloudComputerBrowsers")
                    .where("browser", "=", browser)
                    .set({ fleetAcknowledgedVersion: answer.version })
                    .execute();
                return wait;
              }
              if (request.path === "/exit") {
                if (answer.exitVersionChanged) {
                  refreshVersion = true;
                  return;
                }

                if (answer.version === undefined) return wait;
                if (!answer.exit || !sameExit(answer.exit, binding)) return noExit;
                await tx
                  .updateTable("cloudComputerBrowsers")
                  .where("browser", "=", browser)
                  .set({
                    endpointId,
                    country,
                    appliedVersion: row.exitVersion,
                    fleetAcknowledgedVersion: answer.version,
                  })
                  .execute();
                return;
              }
              if (watch && answer.asleep) return { asleep: true };
              if (request.path === "/first") {
                if (input ? !answer.url : !answer.provisioned || !!answer.url) return wait;
                await tx
                  .updateTable("cloudComputerBrowsers")
                  .where("browser", "=", browser)
                  .set({ state: "open" })
                  .execute();
                if (!input) return;
              }
              return answer.url ? { url: answer.url } : wait;
            },
          };
        },
        { beforeClaim },
      );
      if (result) return result;
    }
    return wait;
  }

  async drain() {
    let failed = false;
    await this.poll(() => {
      failed = true;
    });
    await this.#operations.finish();
    if (failed) throw new Error("Browser erasure or sign-out pending");
  }
  async shutdown() {
    await this.#operations.finish(true);
  }
  async poll(report: () => void) {
    const queue: BrowserJob[] = [];
    const now = this.options.now();
    await this.#endSignIns(now);
    await this.#jobs(queue, now);
    await this.devices?.jobs(queue);
    this.#operations.schedule(queue, report);
  }
  /** Ends the sign-ins that ran out or lost their grant. One browser at a time: its sign-ins in key
   * order, then the browser, whose stop number they take. What a sign-out holds, it ends itself. */
  async #endSignIns(now: Date) {
    const over = (db: Db) =>
      db
        .selectFrom("cloudBrowserSignIns as s")
        .innerJoin("cloudComputerBrowsers as b", "b.browser", "s.browser")
        .innerJoin("cloudComputers as c", "c.id", "b.computerId")
        .where("b.state", "in", ["first", "open"])
        .where("s.revokedAt", "is", null)
        .where((eb) =>
          eb.or([
            eb("s.expiresAt", "<=", now),
            sql<boolean>`(s.grant_id is not null and not ${activeGrant})`,
          ]),
        );
    const browsers = await over(this.db)
      .select("b.browser")
      .distinct()
      .orderBy("b.browser")
      .execute();
    for (const { browser } of browsers)
      await this.db.transaction().execute(async (tx) => {
        const ending = await over(tx)
          .where("s.browser", "=", browser)
          .select("s.who")
          .orderBy("s.browser")
          .orderBy("s.who")
          .forNoKeyUpdate("s")
          .skipLocked()
          .execute();
        if (!ending.length) return;
        await tx
          .updateTable("cloudBrowserSignIns")
          .where("browser", "=", browser)
          .where(
            "who",
            "in",
            ending.map(({ who }) => who),
          )
          .set({ revokedAt: now, endDueAt: now })
          .execute();
      });
  }
  async #jobs(queue: BrowserJob[], now: Date) {
    const retry = () => new Date(+this.options.now() + 1000);
    const jobs = await this.db
      .selectFrom("cloudComputerBrowsers")
      .selectAll()
      .where("closeDueAt", "<=", now)
      .orderBy("closeDueAt")
      .limit(16)
      .execute();
    for (const { browser, allocation, computerId } of jobs) {
      queue.push({
        lane: "stop",
        browser,
        run: (op) =>
          op.dispatch<void>(browser, async (tx) => {
            const due = (tx: Tx) =>
              tx
                .selectFrom("cloudComputerBrowsers")
                .select("browser")
                .where("browser", "=", browser)
                .where("allocation", "=", allocation)
                .where("state", "=", "closing")
                .where("closeDueAt", "<=", now)
                .executeTakeFirst();
            if (!(await due(tx))) return { done: undefined };
            return {
              request: { path: "/close", body: { browser, allocation } },
              lockOwner: (tx) =>
                tx
                  .selectFrom("cloudComputers")
                  .select("id")
                  .where("id", "=", computerId)
                  .forNoKeyUpdate()
                  .executeTakeFirstOrThrow(),
              commit: async (tx, reply) => {
                if (!(await due(tx))) return;
                const receipt = decode(reply);
                if (!receipt.closed || receipt.ms === undefined) {
                  await tx
                    .updateTable("cloudComputerBrowsers")
                    .set({ closeDueAt: retry() })
                    .where("browser", "=", browser)
                    .execute();
                  return;
                }
                const c = await tx
                  .selectFrom("cloudComputers")
                  .selectAll()
                  .where("id", "=", computerId)
                  .executeTakeFirstOrThrow();
                await tx
                  .updateTable("cloudComputerBrowsers")
                  .set({
                    closeDueAt: null,
                    closedAt: this.options.now(),
                    closeMs: receipt.ms,
                    state: "closed",
                  })
                  .where("browser", "=", browser)
                  .execute();
                if (
                  c.vmDestroyedAt &&
                  c.backupsUnreadableAt &&
                  !c.tombstonedAt &&
                  (await browserErased(tx, computerId))
                )
                  await tx
                    .updateTable("cloudComputers")
                    .set({ phase: "deleted", tombstonedAt: now, updatedAt: now })
                    .where("id", "=", computerId)
                    .execute();
              },
            };
          }),
      });
    }
    const ends = await this.db
      .selectFrom("cloudBrowserSignIns as s")
      .innerJoin("cloudComputerBrowsers as b", "b.browser", "s.browser")
      .selectAll("s")
      .where("b.state", "in", ["open", "first"])
      .where("s.endDueAt", "<=", now)
      // An unresponsive browser with many revoked sessions gets one
      // position in each round, never the whole scan.
      .orderBy(sql`row_number() over (partition by s.browser order by s.end_due_at)`)
      .orderBy("s.endDueAt")
      .limit(32)
      .execute();
    for (const { browser, who, endOrder } of ends) {
      if (!endOrder) throw new Error("Browser stop without an order");
      queue.push({
        lane: "stop",
        browser,
        run: (op) =>
          op.dispatch<void>(browser, async (tx) => {
            const due = (tx: Tx) =>
              tx
                .selectFrom("cloudBrowserSignIns")
                .where("browser", "=", browser)
                .where("who", "=", who)
                .where("endOrder", "=", endOrder)
                .where("endDueAt", "<=", now)
                .select("who");
            if (!(await due(tx).executeTakeFirst())) return { done: undefined };
            return {
              request: { path: "/end", body: { browser, who, order: endOrder } },
              lockOwner: (tx) => due(tx).forNoKeyUpdate().executeTakeFirst(),
              commit: async (tx, reply) => {
                const done = decode(reply).ended;
                await tx
                  .updateTable("cloudBrowserSignIns")
                  .where("browser", "=", browser)
                  .where("who", "=", who)
                  .where("endOrder", "=", endOrder)
                  .set(
                    done
                      ? {
                          endDueAt: null,
                          endOrder: null,
                          revokedAt: sql<Date | null>`case when resume_after_end then null else revoked_at end`,
                          resumeAfterEnd: false,
                        }
                      : { endDueAt: retry() },
                  )
                  .execute();
              },
            };
          }),
      });
    }
  }
}
