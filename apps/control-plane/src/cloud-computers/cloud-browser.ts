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
import {
  firstFleet,
  fleetOf,
  fleetOfMain,
  isOfFleet,
  newBrowserId,
  secondFleet,
  publicFleet,
  type BrowserFleet,
} from "./browser-fleet.js";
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
/** The same for all browsers of one person and for nobody else's, so that a machine can be one
 * person's alone. Nothing outside this database says whose it is. */
const personId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/)
  .optional();
/**
 * Binds an address to the copy of an app that asks for it: base64url of the SHA-256 of a secret the
 * copy keeps to itself and shows only the browser's own door.
 */
export const openingProof = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/)
  .optional();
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
      proof: openingProof,
      person: personId,
      agentWho: z.string().optional(),
      login,
      order,
    })
    .refine((body) => (body.who !== undefined) !== (body.agentWho !== undefined))
    .refine((body) => body.agentWho === undefined || body.parent === undefined)
    .refine((body) => body.proof === undefined || (body.agentWho ?? body.parent) === undefined),
  "/open": z
    .strictObject({
      browser,
      parent,
      proof: openingProof,
      person: personId,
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
    )
    .refine((body) => body.proof === undefined || !(body.update ?? body.watch ?? body.parent)),
  "/agent": z.strictObject({ browser, who: who.optional(), person: personId, login, order }),
  "/end": z.strictObject({ browser, who: who.nullable(), order }),
  "/stop": z.strictObject({ browser, order, stopped: z.boolean() }),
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
  proof: openingProof,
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
  /** The word that the door which serves the address reads its proof. */
  bound: z.literal(true).optional(),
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
/** What the browser service says of an order to stop one: the word that holds, and how long it took
 * until its last session had ended and until no machine ran it. */
const stopAnswer = z.union([
  z.object({ stopped: z.literal(true), handedBackMs: z.int().nonnegative().nullable() }),
  z.object({ stopped: z.literal(false) }),
  z.object({ closed: z.literal(true) }),
]);
/** From then on a stopped browser that no machine has handed back is the operator's to look at. */
const handBackMs = 60_000;
const wait = { waiting: "opening" } as const;
const growing = { waiting: "growing" } as const;
/** Every host that could take the browser is full. It opens when it is asked for once there is room. */
const full = { waiting: "full" } as const;
const noExit = { waiting: "exit not configured" } as const;
const signedOut = { signedOut: true } as const;
const closed = { closed: true } as const;
type OpenAnswer =
  | typeof wait
  | typeof growing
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
 * The way to one browser service, and the last look before a request leaves: it is about a browser
 * of that service, or about a person's own computer as a way out, which only the first one has.
 * Whether a login may travel is asked on the same way, for each service knows its own exits only.
 */
export function wayTo(
  fleet: BrowserFleet,
  controller: BrowserControllerPort,
): BrowserControllerPort {
  const send = encryptedLogins(controller);
  return async (request, signal) => {
    const theirs = "browser" in request.body ? fleetOf(request.body.browser) : firstFleet;
    if (theirs !== fleet) return wait;
    if (fleet === publicFleet) {
      if (request.path === "/exit" || request.path === "/exit/read" || "login" in request.body)
        return wait;
      return controller(request, signal);
    }
    return send(request, signal);
  };
}

/**
 * The browser of a computer that has just become `deploymentId`'s, made in the transaction that
 * says so, with its row locked. The same Opensteer coming back finds its own; another Opensteer's
 * was retired by the same change (`cloud_browser_retire`). None is made for a computer that runs its
 * own (`ownBrowser`), or that is never to have one here (`noHostedBrowser`). Without this first one
 * it can't get a further one (`make`) or another's (`take-over`) either.
 */
export async function issueCloudBrowser(
  tx: Tx,
  computerId: CloudComputerId,
  deploymentId: string,
  fleet: BrowserFleet = firstFleet,
) {
  const computer = await tx
    .selectFrom("cloudComputers")
    .select(["ownBrowser", "noHostedBrowser"])
    .where("id", "=", computerId)
    .executeTakeFirst();
  if (computer?.ownBrowser || computer?.noHostedBrowser) return;
  await tx
    .insertInto("cloudComputerBrowsers")
    .values({
      browser: newBrowserId(fleet, true),
      allocation: randomUUID(),
      computerId,
      deploymentId,
      state: "first",
    })
    // Without naming the index: which one says so changes when a computer may have a second browser.
    .onConflict((conflict) => conflict.doNothing())
    .execute();
}

/** Whether this computer ever had a browser at the browser service, which would hold its sign-ins. */
export async function hadCloudBrowser(db: Db, computerId: CloudComputerId) {
  const had = await db
    .selectFrom("cloudComputerBrowsers")
    .select("browser")
    .where("computerId", "=", computerId)
    .executeTakeFirst();
  return !!had;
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
  heldDeployment: (accountId: ControlPlaneAccountId) => Promise<string | null>;
  portalOrigin?: string | undefined;
  deviceExit?: boolean;
  now: () => Date;
  who: (id: string) => string;
  proxy: (
    tx: Tx,
    id: CloudComputerId,
    checkOnly?: boolean,
    fleet?: BrowserFleet,
  ) => Promise<{ country: string; login: Login } | undefined>;
  hasWayOut: (tx: Tx, id: CloudComputerId) => Promise<boolean>;
  controller: BrowserControllerPort | undefined;
  /** Of people without a Cloud Computer (`browser-fleet.ts`). */
  secondController?: BrowserControllerPort | undefined;
  browserSourceOwner?: import("./workspace-provider.js").WorkspaceProvider["browserSourceOwner"];
  secondDatabase?: Db | undefined;
  publicController?: BrowserControllerPort | undefined;
  publicDatabase?: Db | undefined;
}
/** Everything the calls to one browser service need, and share with no other. */
interface Road {
  readonly fleet: BrowserFleet;
  readonly db: Db;
  readonly operations: BrowserOperations;
  pass?: Promise<void> | undefined;
}
export class CloudBrowsers {
  readonly #operations: BrowserOperations;
  readonly #marked = new Map<BrowserFleet, Road>();
  private readonly db: Db;
  private readonly options: Options;
  readonly devices: DeviceExits | undefined;
  async exit(deploymentId: string, input: unknown) {
    if (!this.devices) throw new ControlPlaneError("unavailable", "Exit unavailable");
    const action = BrowserExitAction.parse(input);
    if (fleetOf(action.browserId) !== firstFleet)
      throw new ControlPlaneError("unavailable", "Exit unavailable");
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
      options.controller && wayTo(firstFleet, options.controller),
    );
    for (const [fleet, controller, own] of [
      [secondFleet, options.secondController, options.secondDatabase ?? db],
      [publicFleet, options.publicController, options.publicDatabase ?? db],
    ] as const) {
      if (typeof controller === "function")
        this.#marked.set(fleet, {
          fleet,
          db: own,
          operations: new BrowserOperations(own, wayTo(fleet, controller), fleet),
        });
    }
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

  /** Whether there is a service for people without a Cloud Computer. Until then nobody is one. */
  get hasSecondFleet() {
    return this.#marked.has(secondFleet);
  }
  get hasPublicFleet() {
    return this.#marked.has(publicFleet);
  }
  /** The Home's browser of this id, or its main one. An id that is not its own finds nothing. */
  #current(db: Db, deploymentId: string, browserId?: string) {
    // The brake counts from the moment it is said, also for whoever it has yet to go through.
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
      .where((eb) =>
        eb.or([
          eb("c.browserOnly", "=", false),
          eb.not(
            eb.exists(
              eb
                .selectFrom("admissionSettings as door")
                .select("door.what")
                .where("door.what", "=", "browser")
                .where("door.paused", "=", true),
            ),
          ),
        ]),
      )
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
    // Ask the source independently at both steps, outside the target's transaction.
    const source = await this.options.browserSourceOwner?.(browser);
    return this.db.transaction().execute(async (tx) => {
      // Take the listing first. Compare it again under the computer lock.
      const listed = await tx
        .selectFrom("deployments as d")
        .innerJoin("cloudComputers as c", "c.deploymentId", "d.id")
        .select(["d.id", "d.ownerAccountId"])
        .where("c.id", "=", computerId)
        .forShare("d")
        .executeTakeFirst();
      const computer = await tx
        .selectFrom("cloudComputers")
        .select(["state", "operatorSuspension", "accountId", "deploymentId", "bootstrapReceiptAt"])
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
      const requireSource = (deploymentId: string) => {
        if (
          !source ||
          !listed ||
          listed.ownerAccountId !== computer.accountId ||
          listed.id !== computer.deploymentId ||
          !computer.bootstrapReceiptAt ||
          !computer.deploymentId ||
          source.accountId !== computer.accountId ||
          source.deploymentId !== computer.deploymentId ||
          deploymentId !== computer.deploymentId
        )
          throw new ControlPlaneError("conflict", "The browser copy has no matching owner");
      };
      const known = rows.find((row) => row.browser === browser);
      if (
        key &&
        known?.computerId === computerId &&
        known.state === "open" &&
        allocationKey(known.allocation) === key
      ) {
        requireSource(known.deploymentId);
        return { browser, key, taken: true };
      }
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
      requireSource(own.deploymentId);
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
        sql<boolean>`c.deletion_requested_at is null and (c.tombstoned_at is null or c.browser_only)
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
  /** Which service this computer's browsers are at, and so whose exits it can be given. */
  async fleetOfComputer(id: CloudComputerId): Promise<BrowserFleet> {
    const row = await this.db
      .selectFrom("cloudComputers")
      .select(["browserOnly", "deploymentId"])
      .where("id", "=", id)
      .executeTakeFirst();
    return row?.browserOnly && row.deploymentId ? fleetOfMain(row.deploymentId) : firstFleet;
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
        .select(["c.id", "c.browserLimit as limit", "c.browserOnly"])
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
          browser: newBrowserId(held.browserOnly ? fleetOfMain(deploymentId) : firstFleet, false),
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
  /**
   * Has the browser service stop every browser of this computer for good, or let them go on, in the
   * transaction that says so, with the computer's row held. It ends the sign-ins and whatever runs
   * in the browser, and keeps the disk.
   */
  async hold(tx: Tx, computerId: CloudComputerId, stopped: boolean) {
    const rows = await tx
      .selectFrom("cloudComputerBrowsers")
      .select("browser")
      .where("computerId", "=", computerId)
      .where("state", "in", ["first", "open"])
      .where("stopped", "!=", stopped)
      .orderBy("browser")
      .forNoKeyUpdate()
      .execute();
    const now = this.options.now();
    for (const { browser } of rows)
      await tx
        .updateTable("cloudComputerBrowsers")
        .set({
          stopped,
          operationNumber: sql<string>`operation_number+1`,
          stopOrder: sql<string>`operation_number+1`,
          stopAskedAt: now,
          stopDueAt: now,
          handedBackMs: null,
        })
        .where("browser", "=", browser)
        .execute();
  }
  /**
   * Before the computer's row, which is held, is turned off and its browsers are stopped: the open
   * sign-ins, then the browsers, each in key order, as every writer of both takes them. Turning it
   * off locks only the browsers that somebody is signed in to (`cloud_browser_retire`), and an
   * earlier one after those could wait for whoever waits for them.
   */
  async lockToEnd(tx: Tx, computerId: CloudComputerId) {
    await tx
      .selectFrom("cloudBrowserSignIns as s")
      .innerJoin("cloudComputerBrowsers as b", "b.browser", "s.browser")
      .select("s.who")
      .where("b.computerId", "=", computerId)
      .where("b.state", "in", ["first", "open"])
      .where("s.revokedAt", "is", null)
      .orderBy("s.browser")
      .orderBy("s.who")
      .forNoKeyUpdate("s")
      .execute();
    await tx
      .selectFrom("cloudComputerBrowsers")
      .select("browser")
      .where("computerId", "=", computerId)
      .where("state", "in", ["first", "open"])
      .orderBy("browser")
      .forNoKeyUpdate()
      .execute();
  }
  /** Stopped ones that may still run somewhere, though nobody can open them. */
  async unreturned() {
    return this.db
      .selectFrom("cloudComputerBrowsers")
      .select(["browser", "computerId", "stopAskedAt as since"])
      .where("stopped", "=", true)
      .where("handedBackMs", "is", null)
      .where("state", "in", ["first", "open"])
      .orderBy("stopAskedAt")
      .orderBy("browser")
      .execute();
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
   * or the last one they had, and whether its browser of this ID, or its main one, can be opened.
   * Somebody whose browser came before their computer goes on with that browser. */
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
      .select("c.browserOnly")
      .select(
        sql<boolean>`c.deletion_requested_at is null
          and (c.tombstoned_at is null or c.browser_only)`.as("current"),
      )
      .orderBy("current", "desc")
      .orderBy("c.browserOnly", "desc")
      .limit(1)
      .executeTakeFirst();
    if (!row) return;
    const { email, deploymentId, browserOnly, current, state, exitDeviceId, exitRevision } = row;
    // A browser app comes without the Home. A gift that uses the browser service still
    // waits for the same agreement as the Home. A browser-only invitation has its own terms.
    const usable =
      current &&
      deploymentId &&
      (browserOnly || (await this.options.heldDeployment(accountId)) !== deploymentId)
        ? await this.#current(this.db, deploymentId, browserId)
            .select("b.browser")
            .executeTakeFirst()
        : undefined;
    return {
      email,
      deploymentId,
      browserOnly,
      // One that was asked for and is not there is closed, whatever else the computer has.
      current: current && (browserId === undefined || state !== null),
      usable: !!usable && (fleetOf(usable.browser) !== publicFleet || this.hasPublicFleet),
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
    const fleet = browserId === undefined ? fleetOfMain(deploymentId) : fleetOf(browserId);
    const operations =
      fleet === firstFleet ? this.#operations : this.#marked.get(fleet)?.operations;
    // Only the service that this browser is at.
    if (!operations) return wait;
    return operations.open(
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
    const current = await this.#current(operation.db, deploymentId, browserId)
      .select(["c.hostname", "c.browserOnly"])
      .selectAll("b")
      .executeTakeFirst();
    if (!current) return closed;
    const fleet = fleetOf(current.browser);
    if (current.browserOnly !== (fleet !== firstFleet) || fleet !== fleetOfMain(deploymentId))
      return wait;
    const managedExit = fleet === publicFleet;
    if (managedExit && (current.exitDeviceId || current.endpointId)) return wait;
    // The authenticated Home selects a page. Account decides whether it is one of
    // this computer's pages. A native top-level view and an agent select none.
    const parent = input?.parent;
    if (parent !== undefined && !(await this.#ownPage(parent, deploymentId, current.hostname)))
      throw new ControlPlaneError("bad_request", "Invalid browser parent");
    const proof = input?.proof;
    if (proof !== undefined && (parent !== undefined || watch || update))
      throw new ControlPlaneError("bad_request", "A proof is for a browser opened by itself");
    // It hangs on the row, not on the app that asks.
    const bound = current.browserOnly;
    if (bound && input && !update && proof === undefined)
      throw new ControlPlaneError("bad_request", "This browser opens only with a proof");
    const frame = {
      ...(parent === undefined ? {} : { parent }),
      ...(proof === undefined ? {} : { proof }),
    };
    if (watch && current.state === "first") return { asleep: true };
    const { browser, computerId, allocation } = current;
    // For people without a computer only: everybody else's requests stay as they are.
    const whose = current.browserOnly ? { person: computerId } : {};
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

    const proxyFor = (tx: Tx, checkOnly: boolean) =>
      this.options.proxy(tx, computerId, checkOnly, fleetOf(browser));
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
        if (!managedExit && !current.exitDeviceId)
          candidate = await proxyFor(tx, !!watch || !!update);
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
          if (!managedExit && !device && !proxy) return { done: noExit };
          const endpointId = proxy?.login.proxy ?? null,
            country = proxy?.country ?? null;
          const credentials = proxy ? { login: proxy.login } : {};
          const binding: BrowserExit | undefined = managedExit
            ? undefined
            : device
              ? { kind: "device", deviceId: device.registration }
              : { kind: "proxy", endpointId: endpointId!, country: country! };
          const changed = row.endpointId !== endpointId || row.country !== country;
          const needsExit = binding && (changed || row.appliedVersion !== row.exitVersion);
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
            : { ...frame, ...whose, ...credentials };
          const request: ControllerRequest = refreshVersion
            ? { path: "/exit/read", body: { browser } }
            : watch
              ? {
                  path: "/open",
                  body: { browser, who, ...frame, ...whose, watch: true, tab: watch.tab },
                }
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
                        ...whose,
                        ...credentials,
                      },
                    }
                  : input
                    ? { path: "/open", body: { browser, who, ...view } }
                    : { path: "/agent", body: { browser, ...whose, ...credentials } };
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
                if (
                  (managedExit && answer.waiting === "full") ||
                  answer.reason === "full" ||
                  answer.reason === "kept"
                )
                  return full;
                if (answer.waiting === "opening" && answer.reason === "growing") return growing;
                return answer.waiting.startsWith("no exit:") ? noExit : wait;
              }
              if (request.path === "/exit") {
                if (answer.exitVersionChanged) {
                  refreshVersion = true;
                  return;
                }

                if (answer.version === undefined) return wait;
                if (!answer.exit || !binding || !sameExit(answer.exit, binding)) return noExit;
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
              // Only an answer that confirms the proof is passed on.
              if (bound && proof !== undefined && !answer.bound) return wait;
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
    await this.#finish();
    if (failed) throw new Error("Browser erasure or sign-out pending");
  }
  async shutdown() {
    await this.#finish(true);
  }
  /** Neither waits for the other's calls or passes. */
  async #finish(shutdown = false) {
    await Promise.all([
      this.#operations.finish(shutdown),
      ...Array.from(this.#marked.values(), async (road) => {
        await road.pass;
        await road.operations.finish(shutdown);
      }),
    ]);
  }
  /**
   * Every second, in every replica: a sign-out committed through another one, or a grant that just
   * ran out, tells nobody here, and must close its connections within that second.
   */
  async poll(report: () => void) {
    try {
      await this.#poll({ fleet: firstFleet, db: this.db, operations: this.#operations }, report);
    } finally {
      // After it and apart from it: however much is owed there, the next pass over the first
      // service's browsers starts in its second.
      for (const road of this.#marked.values())
        road.pass ??= this.#poll(road, report)
          .catch(report)
          .finally(() => {
            road.pass = undefined;
          });
    }
  }
  async #poll(road: Road, report: () => void) {
    const queue: BrowserJob[] = [];
    const now = this.options.now();
    const devices = road.fleet === firstFleet ? this.devices : undefined;
    await this.#endSignIns(now, road);
    if (await this.#owed(now, road, devices)) {
      await this.#jobs(queue, now, road);
      await devices?.jobs(queue);
    }
    road.operations.schedule(queue, report);
  }
  /** Whether any read for jobs would find one: the same conditions, in one statement. */
  async #owed(now: Date, { fleet, db }: Road, devices: DeviceExits | undefined) {
    const { owed } = await db
      .selectNoFrom((eb) =>
        eb
          .or([
            eb.exists(this.#closing(db, now, fleet).select("browser")),
            eb.exists(this.#ending(db, now, fleet).select("s.browser")),
            eb.exists(this.#stopping(db, now, fleet).select("browser")),
            ...(devices?.owed().map((work) => eb.exists(work)) ?? []),
          ])
          .as("owed"),
      )
      .executeTakeFirstOrThrow();
    return owed;
  }
  /** Browsers to close. */
  #closing(db: Db, now: Date, fleet: BrowserFleet) {
    return db
      .selectFrom("cloudComputerBrowsers")
      .where("closeDueAt", "<=", now)
      .where(isOfFleet("browser", fleet));
  }
  /** Browsers whose service is still to be told that they are stopped, or go on. */
  #stopping(db: Db, now: Date, fleet: BrowserFleet) {
    return db
      .selectFrom("cloudComputerBrowsers")
      .where("stopDueAt", "<=", now)
      .where("state", "in", ["first", "open"])
      .where(isOfFleet("browser", fleet));
  }
  /** Ended sign-ins the browser service is still to be told of. */
  #ending(db: Db, now: Date, fleet: BrowserFleet) {
    return db
      .selectFrom("cloudBrowserSignIns as s")
      .innerJoin("cloudComputerBrowsers as b", "b.browser", "s.browser")
      .where("b.state", "in", ["open", "first"])
      .where("s.endDueAt", "<=", now)
      .where(isOfFleet("s.browser", fleet));
  }
  /** Ends the sign-ins that ran out or lost their grant. One browser at a time: its sign-ins in key
   * order, then the browser, whose stop number they take. What a sign-out holds, it ends itself. */
  async #endSignIns(now: Date, { fleet, db: own }: Road) {
    const over = (db: Db) =>
      db
        .selectFrom("cloudBrowserSignIns as s")
        .innerJoin("cloudComputerBrowsers as b", "b.browser", "s.browser")
        .innerJoin("cloudComputers as c", "c.id", "b.computerId")
        .where("b.state", "in", ["first", "open"])
        .where("s.revokedAt", "is", null)
        .where(isOfFleet("s.browser", fleet))
        .where((eb) =>
          eb.or([
            eb("s.expiresAt", "<=", now),
            sql<boolean>`(s.grant_id is not null and not ${activeGrant})`,
          ]),
        );
    const browsers = await over(own).select("b.browser").distinct().orderBy("b.browser").execute();
    for (const { browser } of browsers)
      await own.transaction().execute(async (tx) => {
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
  async #jobs(queue: BrowserJob[], now: Date, { fleet, db }: Road) {
    const retry = () => new Date(+this.options.now() + 1000);
    // First: this is somebody who has to be out within seconds.
    const stops = await this.#stopping(db, now, fleet)
      .select(["browser", "stopOrder"])
      .orderBy("stopDueAt")
      .orderBy("browser")
      .limit(16)
      .execute();
    for (const { browser, stopOrder } of stops) {
      if (!stopOrder) throw new Error("Browser stop without an order");
      queue.push({
        lane: "stop",
        browser,
        run: (op) =>
          op.dispatch<void>(browser, async (tx) => {
            const due = (tx: Tx) =>
              tx
                .selectFrom("cloudComputerBrowsers")
                .select(["stopped", "stopAskedAt"])
                .where("browser", "=", browser)
                // A later word has a later number, and is its own job.
                .where("stopOrder", "=", stopOrder)
                .where("stopDueAt", "<=", now)
                .where("state", "in", ["first", "open"])
                .executeTakeFirst();
            const word = await due(tx);
            if (!word) return { done: undefined };
            const { stopped } = word;
            return {
              request: { path: "/stop", body: { browser, order: stopOrder, stopped } },
              commit: async (tx, reply) => {
                const asked = await due(tx);
                if (!asked) return;
                const answer = stopAnswer.safeParse(reply).data;
                const over =
                  answer !== undefined &&
                  ("closed" in answer ||
                    (answer.stopped ? stopped && answer.handedBackMs !== null : !stopped));
                // A service from before this order, or a machine that doesn't answer: the sign-ins
                // are ended all the same, and it is asked again for as long as the word stands.
                const late = +this.options.now() - +asked.stopAskedAt! >= handBackMs;
                await tx
                  .updateTable("cloudComputerBrowsers")
                  .set(
                    over
                      ? {
                          stopDueAt: null,
                          // One that is being deleted runs nowhere any more, or soon won't.
                          handedBackMs: stopped
                            ? String("handedBackMs" in answer ? answer.handedBackMs : 0)
                            : null,
                        }
                      : { stopDueAt: late ? new Date(+retry() + 29_000) : retry() },
                  )
                  .where("browser", "=", browser)
                  .execute();
              },
            };
          }),
      });
    }
    const jobs = await this.#closing(db, now, fleet)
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
    const ends = await this.#ending(db, now, fleet)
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
