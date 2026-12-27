import { HostedUpdateReplySchema, HostedUpdateRequestSchema } from "@opensteer/protocol/browser";
import { desktopHomeUiDeploymentId, desktopHostRouteOrigin } from "@opensteer/protocol/desktop";
import { activeGrant } from "./cloud-browser-grant.js";
import {
  BrowserExitAction,
  furtherBrowserMark,
  mainBrowserName,
} from "@opensteer/control-plane-protocol/browser-exit";
import { outsideName } from "@opensteer/shared/outsideName";
import { browserColours } from "./browser-colour.js";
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

/** What a person may call a browser's profile. */
const nameLimit = 120;
const browserName = z
  .string()
  .trim()
  .min(1)
  .max(nameLimit)
  .regex(/^\P{Cc}*$/u);
export const makeBrowserInput = z.strictObject({
  key: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/u),
  name: browserName,
});
export const nameBrowserInput = z.strictObject({
  browserId: z.string().min(1).max(255),
  name: browserName,
});
export const eraseBrowserInput = z.strictObject({ browserId: z.string().min(1).max(255) });
/** One of a computer's browsers, as its Home and the person's own apps are told of it. */
interface ToldBrowser {
  readonly browserId: string;
  readonly main: boolean;
  readonly name?: string;
  /** It never opens again: the person deleted it, or its computer is being deleted. */
  readonly erased?: true;
}
/** As the whole list says it. */
export interface ListedBrowser extends ToldBrowser {
  /** Which colour every app draws it in (`browserColours`). */
  readonly colour: number;
  /** It was the person, who still has the computer. Said to the Home, whose profile of it goes too. */
  readonly erasedByPerson?: true;
}

const login = z
  .strictObject({ proxy: z.string(), username: z.string(), password: z.string() })
  .optional();
const browser = z.string();
const device = z.string();
const allocation = z.string();
const who = z.string();
const parent = z.string().min(1).max(270).optional();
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
      parent,
      agentWho: z.string().optional(),
      login,
      order,
    })
    .refine((body) => (body.who !== undefined) !== (body.agentWho !== undefined))
    .refine((body) => body.agentWho === undefined || body.parent === undefined),
  "/open": z
    .strictObject({
      browser,
      parent,
      who,
      login,
      order,
      watch: z.literal(true).optional(),
      tab: z.string().optional(),
      update: HostedUpdateRequestSchema.optional(),
    })
    .refine(
      ({ update, watch, tab, parent, login }) =>
        !update ||
        (!watch && tab === undefined && parent === undefined && (!login || update === "follow")),
    ),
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
  parent,
  deviceSessionId: z.string().min(1).max(255),
  grantId: z.string().min(1).max(255).nullable(),
  /** When the app signed in at its Home, which says so for one without a grant. */
  signedInAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export const browserOpenInput = z.union([
  person.extend({ update: HostedUpdateRequestSchema.optional() }),
  person.extend({ watch: z.literal(true), tab: z.string().min(1).max(256) }),
]);
type Person = z.infer<typeof browserOpenInput>;
const response = z.object({
  update: HostedUpdateReplySchema.optional(),
  url: z.string().optional(),
  // Null in every exit record that waits for nothing.
  waiting: z.string().nullish(),
  reason: z.string().optional(),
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
/** Every host that could take the browser is full. It opens when it is asked for once there is room. */
const full = { waiting: "full" } as const;
const noExit = { waiting: "exit not configured" } as const;
const signedOut = { signedOut: true } as const;
const closed = { closed: true } as const;
type OpenAnswer =
  | typeof wait
  | typeof full
  | typeof noExit
  | typeof signedOut
  | typeof closed
  | { waiting: "update"; update: string }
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

const listed = (row: {
  browser: string;
  main: boolean;
  name: string | null;
  state: string;
}): ToldBrowser => ({
  browserId: row.browser,
  main: row.main,
  ...(row.name === null ? {} : { name: row.name }),
  ...(row.state === "first" || row.state === "open" ? {} : { erased: true }),
});

/** Use the spelling the Home displays and compares. Reserve explicit names in list order before
 * numbering doubles or naming the main browser. Never write a temporary name back to the Account. */
function browserNames(browsers: readonly ToldBrowser[]) {
  const taken = new Set<string>();
  const pending: number[] = [];
  const names = browsers.map(({ name, main, erased }, at) => {
    if (erased || (!main && name === undefined)) return name;
    const base =
      name === undefined ? mainBrowserName : outsideName(name, nameLimit) || "Browser profile";
    if (name === undefined || taken.has(base.toLowerCase())) pending.push(at);
    else taken.add(base.toLowerCase());
    return base;
  });
  for (const at of pending) {
    const base = names[at]!;
    let name = base;
    for (let next = 2; taken.has(name.toLowerCase()); next++) {
      const suffix = ` ${next}`;
      name = (outsideName(base, nameLimit - suffix.length) || "Browser profile") + suffix;
    }
    names[at] = name;
    taken.add(name.toLowerCase());
  }
  return names;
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
  portalOrigin?: string | undefined;
  deviceExit?: boolean;
  now: () => Date;
  who: (id: string) => string;
  proxy: (
    tx: Tx,
    id: CloudComputerId,
    checkOnly?: boolean,
  ) => Promise<{ country: string; login: Login } | undefined>;
  hasWayOut: (tx: Tx, id: CloudComputerId) => Promise<boolean>;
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
    // The browser service lets a person's computer carry one browser: the main one.
    if (
      action.browserId.startsWith(furtherBrowserMark) &&
      (action.type === "device" || (action.type === "exit/set" && action.setting.kind === "device"))
    )
      throw new ControlPlaneError(
        "conflict",
        "Only the main browser can use a computer’s connection",
      );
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
   * Gives a computer a browser that exists already, in place of its main one that nobody has
   * opened: one whose disk another browser service hands over, under the id written on that disk.
   * The computer is suspended meanwhile, or it runs and its browsers have no way out: either way
   * nobody can open one. Suspending turns its Opensteer off. It keeps the allocation of the one it replaces, which no browser service has seen. In two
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
      // Nobody opens a browser of it, or changes where one goes out, until the last step is done.
      // A person can choose a device of theirs as the way out, so where there are any it must wait.
      const waits = computer.state === "suspended" && computer.operatorSuspension !== null;
      if (
        !waits &&
        (computer.state !== "active" ||
          this.devices ||
          (await this.options.hasWayOut(tx, computerId)))
      )
        throw new ControlPlaneError(
          "conflict",
          "Suspend this Cloud Computer first, or give it an exit only after the last step",
        );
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
  /** Every browser of the Home, the main one first, then as they were made. The further ones stay
   * on it when they are erased. Always name the main one: a Home reads omission as no change. */
  async list(deploymentId: string): Promise<ListedBrowser[]> {
    if (!this.options.controller) return [];
    const rows = await this.#kept(this.db, deploymentId)
      .select(["b.browser", "b.main", "b.name", "b.state"])
      // Two things end a further browser: the person's word (`erase`), and losing the computer.
      .select(
        sql<boolean>`c.deletion_requested_at is null and c.tombstoned_at is null
          and c.state <> 'deleted' and c.account_id is not null`.as("kept"),
      )
      .where((eb) => eb.or([eb("b.state", "in", ["first", "open"]), eb("b.main", "=", false)]))
      .orderBy("b.main", "desc")
      .orderBy("b.createdAt")
      .orderBy("b.browser")
      .execute();
    const browsers = rows.map(({ kept, ...row }) => ({ ...listed(row), kept }));
    const names = browserNames(browsers);
    const colours = browserColours(browsers);
    return browsers.map(({ kept, ...browser }, at) => ({
      ...browser,
      ...(names[at] === undefined ? {} : { name: names[at] }),
      colour: colours[at]!,
      ...(browser.erased && kept ? { erasedByPerson: true } : {}),
    }));
  }
  /** How many browsers the Home's computer may have, and how many more can be made now. */
  async room(deploymentId: string) {
    const computer = await this.#current(this.db, deploymentId)
      .select(["c.id", "c.browserLimit as limit"])
      .executeTakeFirst();
    if (!computer) return { limit: 1, room: 0 };
    const { id, limit } = computer;
    return { limit, room: Math.max(0, limit - (await this.#used(this.db, id))) };
  }
  async #used(db: Db, computerId: CloudComputerId) {
    const rows = await db
      .selectFrom("cloudComputerBrowsers")
      .select("browser")
      .where("computerId", "=", computerId)
      .where("state", "in", ["first", "open"])
      .execute();
    return rows.length;
  }
  /** The operator's word on how many browsers a computer may have. It erases none. */
  async setLimit(computerId: CloudComputerId, browserLimit: number) {
    const row = await this.db
      .updateTable("cloudComputers")
      .set({ browserLimit })
      .where("id", "=", computerId)
      .where("deletionRequestedAt", "is", null)
      .returning("browserLimit as limit")
      .executeTakeFirst();
    if (!row) throw new ControlPlaneError("not_found", "Cloud Computer not found");
    return row;
  }
  /**
   * Makes a further browser, once for each key, and says so (`made`) only to the request that made
   * it. Its disk is made when it is opened first.
   */
  async make(deploymentId: string, input: z.infer<typeof makeBrowserInput>) {
    const { key, name } = input;
    return this.db.transaction().execute(async (tx) => {
      // The computer's row holds two requests apart.
      const held = await this.#current(tx, deploymentId)
        .select(["c.id", "c.browserLimit as limit"])
        .forNoKeyUpdate("c")
        .executeTakeFirst();
      if (!held) return closed;
      const known = await tx
        .selectFrom("cloudComputerBrowsers")
        .select(["browser", "main", "name", "state"])
        .where("computerId", "=", held.id)
        .where("deploymentId", "=", deploymentId)
        .where("requestKey", "=", key)
        .executeTakeFirst();
      if (known) return { browser: listed(known) };
      const { limit } = held;
      if ((await this.#used(tx, held.id)) >= limit) return { noRoom: true as const, limit };
      const made = await tx
        .insertInto("cloudComputerBrowsers")
        .values({
          browser: furtherBrowserMark + randomUUID(),
          allocation: randomUUID(),
          computerId: held.id,
          deploymentId,
          state: "first",
          main: false,
          name,
          requestKey: key,
        })
        .returning(["browser", "main", "name", "state"])
        .executeTakeFirstOrThrow();
      return { browser: listed(made), made: true as const };
    });
  }
  /** Gives one of the Home's browsers the person's name for it. */
  async rename(deploymentId: string, input: z.infer<typeof nameBrowserInput>) {
    const row = await this.db
      .updateTable("cloudComputerBrowsers")
      .set({ name: input.name })
      .where("browser", "=", input.browserId)
      .where("state", "in", ["first", "open"])
      .where("browser", "in", this.#kept(this.db, deploymentId).select("b.browser"))
      .returning(["browser", "main", "name", "state"])
      .executeTakeFirst();
    return row ? { browser: listed(row) } : closed;
  }
  /**
   * Erases a further browser with everything in it, and says whether nothing of it is left. Never
   * the main one, which goes with its computer. It closes like the browser of a deleted computer.
   */
  async erase(deploymentId: string, browserId: string) {
    return this.db.transaction().execute(async (tx) => {
      const now = this.options.now();
      await tx
        .updateTable("cloudComputerBrowsers")
        .set({
          state: sql`case when start_attempted then 'closing' else 'closed' end`,
          closeDueAt: sql`case when start_attempted then ${now}::timestamptz end`,
          closedAt: sql`case when start_attempted then null else ${now}::timestamptz end`,
          closeMs: sql`case when start_attempted then null else 0 end`,
        })
        .where("browser", "=", browserId)
        .where("main", "=", false)
        .where("state", "in", ["first", "open"])
        .where("browser", "in", this.#kept(tx, deploymentId).select("b.browser"))
        .execute();
      const row = await this.#kept(tx, deploymentId)
        .select(["b.main", "b.state"])
        .where("b.browser", "=", browserId)
        .executeTakeFirst();
      if (!row) return closed;
      if (row.main)
        throw new ControlPlaneError("conflict", "The main browser goes with its Cloud Computer");
      return row.state === "closed" ? { erased: true as const } : { erasing: true as const };
    });
  }
  /** The browsers of the Home's computer, also while that is suspended. */
  #kept(db: Db, deploymentId: string) {
    return db
      .selectFrom("cloudComputerBrowsers as b")
      .innerJoin("cloudComputers as c", "c.id", "b.computerId")
      .where("b.deploymentId", "=", deploymentId)
      .whereRef("c.deploymentId", "=", "b.deploymentId")
      .where("c.bootstrapReceiptAt", "is not", null);
  }
  /** For an app of the person's own, which comes without their Home: the computer they have now,
   * or the last one they had, and whether its browser of this ID, or its main one, can be opened. */
  async ofAccount(accountId: ControlPlaneAccountId, browserId?: string) {
    const row = await this.db
      .selectFrom("cloudComputers as c")
      .innerJoin("users as u", "u.id", "c.accountId")
      .leftJoin("cloudComputerBrowsers as b", (join) =>
        join
          .onRef("b.computerId", "=", "c.id")
          .onRef("b.deploymentId", "=", "c.deploymentId")
          .on((on) =>
            browserId === undefined
              ? on.eb("b.main", "=", true)
              : on.eb("b.browser", "=", browserId),
          )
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
        ? await this.#current(this.db, deploymentId, browserId)
            .select("b.browser")
            .executeTakeFirst()
        : undefined;
    return {
      email,
      deploymentId,
      // One that was asked for and is not there is closed, whatever else the computer has.
      current: current && (browserId === undefined || state !== null),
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
    const browsers = await this.#kept(this.db, deploymentId)
      .select("b.browser")
      .where("b.state", "in", ["first", "open"])
      .orderBy("b.browser")
      .execute();
    for (const { browser } of browsers) await this.#end(browser, id);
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

  /**
   * Whether a page of this origin is this computer's own, and so may show its browser. What the
   * Home sends is only compared, whole, with what the Account itself knows of exactly that Home.
   */
  async #ownPage(parent: string, deploymentId: string, hostname: string) {
    if (
      parent === "https://" + hostname ||
      parent === this.options.portalOrigin ||
      parent === desktopHostRouteOrigin ||
      desktopHomeUiDeploymentId(parent) === deploymentId
    )
      return true;
    // People reach the Home at its connection address, which is not the computer's. One it had
    // before counts for as long as it still leads there.
    const reached = await this.db
      .selectFrom("deploymentConnectResources")
      .select(["hostname", "legacyHostname", "legacyUntil"])
      .where("deploymentId", "=", deploymentId as never)
      .where("state", "in", ["ready", "rotating"])
      .executeTakeFirst();
    if (!reached) return false;
    const { legacyHostname, legacyUntil } = reached;
    return (
      parent === "https://" + reached.hostname ||
      (legacyHostname !== null &&
        legacyUntil !== null &&
        legacyUntil > this.options.now() &&
        parent === "https://" + legacyHostname)
    );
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
    const update = input && "update" in input ? input.update : undefined;
    if (update && !browserId) return closed;
    const who = input ? this.options.who(input.deviceSessionId) : "agent";
    const current = await this.#current(this.db, deploymentId, browserId)
      .select("c.hostname")
      .selectAll("b")
      .executeTakeFirst();
    if (!current) return closed;
    // The authenticated Home selects a page. Account decides whether it is one of
    // this computer's pages. A native top-level view and an agent select none.
    const parent = input?.parent;
    if (parent !== undefined && !(await this.#ownPage(parent, deploymentId, current.hostname)))
      throw new ControlPlaneError("bad_request", "Invalid browser parent");
    const frame = parent === undefined ? {} : { parent };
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
        .where("c.hostname", "=", current.hostname)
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
        if (!current.exitDeviceId) candidate = await proxyFor(tx, !!watch || !!update);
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
          // A check must never take the first-open path, replace an exit or wake a profile.
          if (update && (row.state !== "open" || !row.startAttempted || needsExit))
            return { done: { waiting: "update", update: "none" } };
          // Even a sleeping browser can still hold the previous proxy. An operator
          // reassignment needs a conditional restart before it can use the new one.
          const replaceProxy = changed && row.endpointId !== null && !!proxy;
          if (!watch && !row.startAttempted)
            await tx
              .updateTable("cloudComputerBrowsers")
              .set({ startAttempted: true })
              .where("browser", "=", browser)
              .execute();
          // Updates return status only. The page gets its own ticket on a separate open.
          const view = update
            ? { update, ...(update === "follow" && credentials) }
            : { ...frame, ...credentials };
          const request: ControllerRequest = refreshVersion
            ? { path: "/exit/read", body: { browser } }
            : watch
              ? { path: "/open", body: { browser, who, ...frame, watch: true, tab: watch.tab } }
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
                        ...(input ? { who, ...frame } : { agentWho: who }),
                        ...credentials,
                      },
                    }
                  : input
                    ? { path: "/open", body: { browser, who, ...view } }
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
              if (answer.closed || answer.terminal) return closed;
              if (update) {
                // A ticket from an earlier controller is never proof of an update.
                if (!answer.update || answer.url !== undefined || answer.waiting != null)
                  return wait;
                return { waiting: "update", update: answer.update };
              }
              // Its version counts also while the exit it names waits for something.
              if (request.path === "/exit/read") {
                if (answer.version !== undefined)
                  await tx
                    .updateTable("cloudComputerBrowsers")
                    .where("browser", "=", browser)
                    .set({ fleetAcknowledgedVersion: answer.version })
                    .execute();
                return wait;
              }
              if (answer.waiting) {
                if (answer.reason === "full" || answer.reason === "kept") return full;
                return answer.waiting.startsWith("no exit:") ? noExit : wait;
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
  /**
   * Every second, in every replica: a sign-out committed through another one, or a grant that just
   * ran out, tells nobody here, and must close its connections within that second.
   */
  async poll(report: () => void) {
    const queue: BrowserJob[] = [];
    const now = this.options.now();
    await this.#endSignIns(now);
    if (await this.#owed(now)) {
      await this.#jobs(queue, now);
      await this.devices?.jobs(queue);
    }
    this.#operations.schedule(queue, report);
  }
  /** Whether any read for jobs would find one: the same conditions, in one statement. */
  async #owed(now: Date) {
    const { owed } = await this.db
      .selectNoFrom((eb) =>
        eb
          .or([
            eb.exists(this.#closing(this.db, now).select("browser")),
            eb.exists(this.#ending(this.db, now).select("s.browser")),
            ...(this.devices?.owed().map((work) => eb.exists(work)) ?? []),
          ])
          .as("owed"),
      )
      .executeTakeFirstOrThrow();
    return owed;
  }
  /** Browsers to close. */
  #closing(db: Db, now: Date) {
    return db.selectFrom("cloudComputerBrowsers").where("closeDueAt", "<=", now);
  }
  /** Ended sign-ins the browser service is still to be told of. */
  #ending(db: Db, now: Date) {
    return db
      .selectFrom("cloudBrowserSignIns as s")
      .innerJoin("cloudComputerBrowsers as b", "b.browser", "s.browser")
      .where("b.state", "in", ["open", "first"])
      .where("s.endDueAt", "<=", now);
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
    const jobs = await this.#closing(this.db, now)
      .selectAll()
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
    const ends = await this.#ending(this.db, now)
      .selectAll("s")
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
