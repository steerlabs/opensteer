import { randomUUID } from "node:crypto";
import {
  CloudComputerIdSchema,
  ControlPlaneAccountIdSchema,
  type CloudComputerId,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import { normalizeIdentityEmail, type AccountSignInProvider } from "@opensteer/core";
import {
  sql,
  type Generated,
  type Insertable,
  type Kysely,
  type Selectable,
  type Transaction,
} from "kysely";
import { lockBrowserWaitingList } from "../database/advisory-locks.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import {
  newBrowserOnlyDeployment,
  secondFleet,
  publicFleet,
  publicDeploymentPrefix,
} from "./browser-fleet.js";
import { z } from "zod";
import { cleanBrowserSignup } from "./browser-signup-cleanup.js";
import { issueCloudBrowser, type CloudBrowsers } from "./cloud-browser.js";
import { givenBilling, isGiven } from "./given.js";
import type { BillingStatus, CloudComputerTable } from "./tables.js";

/**
 * People who have a cloud browser and no Opensteer. A browser belongs to a Cloud Computer's row, so
 * each has one of those, marked `browser_only`. No computer is ever made for it: the row counts as
 * one that is gone (`tombstoned_at`) from its first moment, so everything that builds, counts,
 * bills, watches or shows computers passes it by, an earlier Account included (the migration says
 * why that matters). Only the browser's own code looks at the mark.
 *
 * Where a plan is sold (`BrowserOrders`) the row holds its subscription, and everybody new pays.
 * Anywhere else, and for whoever came in before, nobody pays for one.
 *
 * Who gets in stands in `admissions`, a row for each address: waiting, invited, in. Whoever is in
 * `stopped_people` doesn't, whatever else is said of them.
 */
type Db = Kysely<ControlPlaneDatabaseSchema>;
type Tx = Transaction<ControlPlaneDatabaseSchema>;

export interface AdmissionTable {
  email: string;
  what: "browser" | "computer";
  accountId: ControlPlaneAccountId | null;
  waitingSince: Date | null;
  invitedAt: Date | null;
  /** An invitation is good until then, once. */
  invitedUntil: Date | null;
  /** When the invitation was used. */
  enteredAt: Date | null;
  /** The version of the terms they agreed to at that moment. */
  agreedTo: string | null;
  /** Until when they may stay. */
  endsAt: Date | null;
  /** Of a computer; nothing reads it yet. */
  size: string | null;
}
/** Lasting, also when they delete their Account and come back, until an operator ends it. */
export interface StoppedPersonTable {
  id: Generated<string>;
  accountId: ControlPlaneAccountId | null;
  /** Keyed digests of what we know them by; see `#knownBy`. */
  knownBy: string[];
  stoppedAt: Generated<Date>;
}
export interface AdmissionSettingsTable {
  what: AdmissionTable["what"];
  /** How many people may have one, all together. */
  places: Generated<number>;
  /** How many browsers somebody who comes in may have. `browser-limit` changes it for one person. */
  browsersEach: Generated<number>;
  /** How long somebody who comes in may stay. */
  days: Generated<number>;
  /** The version of the terms they agree to. Without one nobody comes in. */
  terms: string | null;
  /** Nobody comes in and nobody's opens, until an operator ends it. */
  paused: Generated<boolean>;
}
/** What everybody who signs up affirms. */
export interface BrowserConsent {
  readonly terms: string;
  readonly adult: true;
  readonly usResident: true;
}
type PaidFor = Pick<
  Insertable<CloudComputerTable>,
  | "stripeCheckoutId"
  | "stripeCustomerId"
  | "stripeSubscriptionId"
  | "stripePriceId"
  | "billingCurrency"
  | "renewsAt"
>;
type Person = Selectable<AdmissionTable>;
/** Somebody by their address, and by their Account once they have one. */
interface Named {
  readonly id: ControlPlaneAccountId | null;
  readonly email: string;
}
type What = AdmissionTable["what"];
/** The only door that leads anywhere here so far. The line in front of the other is kept as well. */
const what = "browser";
/** Where people have addresses of their own. The first invitations go to these. */
const personalDomains = new Set(["gmail.com", "googlemail.com", "icloud.com", "me.com", "mac.com"]);
/** A personal Gmail or iCloud address: the first invitations go to these. */
export const isPersonalAddress = (email: string) =>
  personalDomains.has(email.slice(email.lastIndexOf("@") + 1).toLowerCase());

/** The version of a text, as it stands on it. */
export const BrowserTermsSchema = z.string().regex(/^[\w.-]{1,40}$/u);

/** What an app says to the person. One it does not know, it takes for `unavailable`. */
export type BrowserAccess =
  "ready" | "invited" | "full" | "invitation" | "stopped" | "deleting" | "unavailable";

/** One person shown on the owner's `/stop` page — nothing beyond what that page may display. */
export interface BrowserStopEntry {
  readonly accountId: ControlPlaneAccountId;
  readonly address: string;
  readonly since: Date;
  readonly stopped: boolean;
  readonly stillRunning: boolean;
  readonly hasComputer?: boolean;
}

export type StopByAccountResult =
  | {
      readonly status: "stopped" | "already_stopped";
      readonly accountId: ControlPlaneAccountId;
      readonly stillRunning: boolean;
      readonly deleting: boolean;
    }
  | {
      readonly status:
        "not_found" | "address_mismatch" | "cloud_computer" | "never_in" | "rate_limited" | "busy";
    };

const hourMs = 60 * 60_000;
const defaultStopLockTimeoutMs = 350;
type SignupSettings = Selectable<ControlPlaneDatabaseSchema["browserSignupSettings"]>;
const dayMs = 24 * 60 * 60_000;
/** A process has ten connections for everything: people who join get two of them. */
const joinsAtOnce = 2;
const joinQueueMs = 5_000;
const joinLockMs = 350;
const tryAgain = (cause?: Error) =>
  new ControlPlaneError("unavailable", "Please try again in a moment.", cause && { cause });
/** From when the list names somebody whose time is ending: they are written to by hand. */
const endsSoonMs = 14 * dayMs;
/** How long the address of somebody who never came is kept after their invitation ended. */
const forgottenAfterMs = 30 * dayMs;
/** What a stopped row says of itself (`operator_suspension`). */
const pausedWord = "paused";
const stoppedWord = "stopped";

const conflict = (message: string) => new ControlPlaneError("conflict", message);

class StopRefusal extends Error {
  readonly status: "cloud_computer";
  constructor(status: "cloud_computer") {
    super(status);
    this.status = status;
  }
}
/**
 * Whether somebody's turn in the line still counts. It is over once they have got what they waited
 * for, also when they gave it back since: then they ask again. Somebody can get a Cloud Computer
 * without this door (`give`), which knows nothing of the line, so it is asked of the computers.
 */
const stillWaits = (door: What) => sql<boolean>`not exists (
  select from cloud_computers c
  where c.account_id = admissions.account_id
    and ${door === "computer" ? sql`not c.browser_only` : sql`true`}
    and (c.created_at >= admissions.waiting_since or (c.deletion_requested_at is null
      and (c.browser_only or c.tombstoned_at is null))))`;
/** Invited, in time and not in yet. */
const invited = (person: Pick<Person, "invitedUntil" | "enteredAt"> | undefined, now: Date) =>
  !!person?.invitedUntil && !person.enteredAt && person.invitedUntil > now;

type Browsers = Pick<
  CloudBrowsers,
  "hasSecondFleet" | "hasPublicFleet" | "hold" | "lockToEnd" | "ofAccount" | "unreturned"
>;

export class BrowserOnly {
  readonly #db: Db;
  readonly #browsers: Browsers;
  readonly #waitingLimit: number;
  readonly legacyPage: boolean;
  /** A browser is sold here, so nobody new gets one without paying, also while sales are stopped. */
  readonly sold: boolean;
  readonly #now: () => Date;
  readonly #keyed: (text: string) => string;
  #joining = 0;
  readonly #joiners: (() => void)[] = [];
  constructor(
    db: Db,
    options: {
      readonly browsers: Browsers;
      readonly waitingLimit: number | undefined;
      readonly sold: boolean;
      readonly now: () => Date;
      /** A digest made with the Account's key. */
      readonly keyed: (text: string) => string;
    },
  ) {
    this.#db = db;
    this.#browsers = options.browsers;
    this.#waitingLimit = options.waitingLimit ?? 5_000;
    this.sold = options.sold;
    this.legacyPage = options.waitingLimit !== undefined;
    this.#now = options.now;
    this.#keyed = options.keyed;
  }

  #publicSettings(db: Db, lock = false) {
    return db
      .selectFrom("browserSignupSettings")
      .selectAll()
      .where("what", "=", what)
      .$if(lock, (query) => query.forNoKeyUpdate())
      .executeTakeFirstOrThrow();
  }

  #offer(settings: SignupSettings, paused: boolean) {
    if (settings.publicOpen === null) return undefined;
    return settings.publicOpen && !paused && settings.terms
      ? { open: true as const, terms: settings.terms }
      : { open: false as const };
  }

  async configureSignup(
    publicOpen: boolean,
    places: number,
    perHour: number,
    terms: string,
    dropWaiting?: number,
    legacy?: string,
  ) {
    if (places > 0 && !this.#browsers.hasPublicFleet)
      throw conflict("The public browser service is not configured");
    return this.#db.transaction().execute(async (tx) => {
      await this.#bound(tx);
      await this.#settings(tx, true);
      const settings = await this.#publicSettings(tx, true);
      if (settings.publicOpen === null) {
        await lockBrowserWaitingList(tx);
        const now = this.#now();
        const rows = await tx
          .selectFrom("admissions")
          .where("what", "=", what)
          .where((eb) => eb.or([eb("waitingSince", "is not", null), eb("invitedUntil", ">", now)]))
          .select(["waitingSince", "invitedUntil", "enteredAt"])
          .select(stillWaits(what).as("stillWaits"))
          .orderBy("email")
          .forNoKeyUpdate()
          .execute();
        let invitations = 0;
        let waiting = 0;
        for (const row of rows) {
          if (invited(row, now)) invitations++;
          else if (row.waitingSince && row.stillWaits) waiting++;
        }
        const counts = `${invitations},${waiting}`;
        if ((legacy ?? "0,0") !== counts)
          throw conflict(
            `First signup will end ${invitations} open invitation(s) and remove ${waiting} from the old waiting list. Check both counts before confirming with --drop-legacy=${counts}.`,
          );
      } else if (legacy !== undefined) {
        throw conflict("Signup is already configured. Omit --drop-legacy.");
      }
      if (settings.terms !== terms) {
        const previous = tx.deleteFrom("browserSignupLine").where("terms", "!=", terms);
        const { n } = await tx
          .selectFrom("browserSignupLine")
          .where("terms", "!=", terms)
          .select((eb) => eb.fn.countAll<string>().as("n"))
          .executeTakeFirstOrThrow();
        if (dropWaiting && Number(n) === 0)
          throw conflict("Nobody is waiting. Omit --drop-waiting.");
        if (Number(n) !== (dropWaiting ?? 0))
          throw conflict(
            `Changing the terms would remove ${n} from the line. Check the count before confirming with --drop-waiting=${n}.`,
          );
        if (
          dropWaiting &&
          Number((await previous.executeTakeFirst()).numDeletedRows) !== dropWaiting
        )
          throw conflict("The line changed. Check it again.");
      } else if (dropWaiting !== undefined) {
        throw conflict("Only confirm removal when the terms change.");
      }
      return tx
        .updateTable("browserSignupSettings")
        .set({ publicOpen, places, perHour, terms })
        .where("what", "=", what)
        .returningAll()
        .executeTakeFirstOrThrow();
    });
  }

  async signupOffer() {
    return this.#offer(
      await this.#publicSettings(this.#db),
      (await this.#settings(this.#db)).paused,
    );
  }

  #lineFor(db: Db, terms: string) {
    return db.selectFrom("browserSignupLine").where("terms", "=", terms);
  }

  async #position(accountId: ControlPlaneAccountId) {
    const row = await this.#db
      .selectFrom("browserSignupLine")
      .where(
        "terms",
        "=",
        this.#db.selectFrom("browserSignupSettings").select("terms").where("what", "=", what),
      )
      .select(["joinedAt", "terms"])
      .where("accountId", "=", accountId)
      .select(
        sql<string>`(select count(*) from browser_signup_line q
        where q.terms = browser_signup_line.terms and q.ticket <= browser_signup_line.ticket)`.as(
          "n",
        ),
      )
      .executeTakeFirst();
    return row
      ? { number: Number(row.n), waitingSince: row.joinedAt, agreedToTerms: row.terms }
      : undefined;
  }

  // A deleted browser still counts for its first hour, even after Account deletion.
  async #recent(db: Db, now: Date) {
    const { n } = await db
      .selectFrom("cloudComputers")
      .where("browserOnly", "=", true)
      .where("deploymentId", "like", publicDeploymentPrefix + "%")
      .where("createdAt", ">", new Date(+now - 3_600_000))
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .executeTakeFirstOrThrow();
    return Number(n);
  }

  async #room(db: Db, settings: SignupSettings, now: Date) {
    if (!this.#browsers.hasPublicFleet || settings.perHour <= 0 || settings.places <= 0)
      return false;
    // An order holds its place from before its card page on.
    const { n } = await db
      .selectFrom("billingOrders")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("status", "=", "open")
      .executeTakeFirstOrThrow();
    const ordered = Number(n);
    return (
      (await this.#recent(db, now)) + ordered < settings.perHour &&
      (await this.#taken(db, publicFleet)) + ordered < settings.places
    );
  }

  /** Whether the Account has a browser with us, its own or its computer's. */
  async #hasBrowser(db: Db, accountId: ControlPlaneAccountId) {
    const row = await db
      .selectFrom("cloudComputers")
      .select("id")
      .where("accountId", "=", accountId)
      .where("deletionRequestedAt", "is", null)
      .where((eb) =>
        eb.or([
          eb("browserOnly", "=", true),
          eb.and([
            eb("tombstonedAt", "is", null),
            eb("ownBrowser", "=", false),
            eb("noHostedBrowser", "=", false),
          ]),
        ]),
      )
      .limit(1)
      .executeTakeFirst();
    return row !== undefined;
  }

  // ---- Selling ----

  /** Whether people may come in at all. What is sold and whether sales are stopped is `Billing`'s. */
  async selling(db: Db = this.#db) {
    if (!this.sold || !this.#browsers.hasPublicFleet) return false;
    return (
      this.#offer(await this.#publicSettings(db), (await this.#settings(db)).paused)?.open === true
    );
  }

  /** Whether there is a place. Certain only in a transaction that came by `mayBuy`. */
  async hasRoom(db: Db = this.#db) {
    return this.#room(db, await this.#publicSettings(db), this.#now());
  }

  /** Holds everybody who comes in apart until the order is stored: the last place is sold once. */
  async mayBuy(
    tx: Tx,
    accountId: ControlPlaneAccountId,
    provider: AccountSignInProvider,
    consent: BrowserConsent,
  ) {
    if (!this.sold || consent.adult !== true || consent.usResident !== true) return false;
    const { paused } = await this.#settings(tx, true);
    const offer = this.#offer(await this.#publicSettings(tx, true), paused);
    return (
      offer?.open === true &&
      offer.terms === consent.terms &&
      (await this.#eligible(tx, accountId, this.#now())) !== undefined &&
      (await this.#identity(tx, accountId, provider)) !== undefined
    );
  }

  /** Whoever has paid, if they can still have it. Their order kept the place. */
  async mayReceive(tx: Tx, accountId: ControlPlaneAccountId) {
    const { paused } = await this.#settings(tx, true);
    await this.#publicSettings(tx, true);
    const account = await this.#eligible(tx, accountId, this.#now());
    return paused || !this.#browsers.hasPublicFleet ? undefined : account;
  }

  async admitPaid(
    tx: Tx,
    account: Named & { id: ControlPlaneAccountId },
    terms: string,
    paid: PaidFor,
  ) {
    await this.#leave(tx, account.id);
    await this.#admit(tx, account, terms, this.#now(), paid);
  }

  async paidSubscriptions(db: Db) {
    const rows = await db
      .selectFrom("cloudComputers")
      .select("stripeSubscriptionId as id")
      .where("browserOnly", "=", true)
      .where("deletionRequestedAt", "is", null)
      .orderBy("id")
      .execute();
    return rows.flatMap(({ id }) => (isGiven(id) ? [] : id));
  }

  /** The browser that this subscription pays for, held. */
  paidFor(tx: Tx, subscriptionId: string) {
    return tx
      .selectFrom("cloudComputers")
      .selectAll()
      .where("stripeSubscriptionId", "=", subscriptionId)
      .where("browserOnly", "=", true)
      .where("deletionRequestedAt", "is", null)
      .forNoKeyUpdate()
      .executeTakeFirst();
  }

  /**
   * What the subscription says now. While Stripe still tries the card the browser works as before;
   * once it isn't paid for it stops, with everything in it, and goes on when it is again. A stop by
   * an operator stands either way.
   */
  async billed(
    tx: Tx,
    row: Selectable<CloudComputerTable>,
    status: BillingStatus,
    renewsAt: Date | null,
  ) {
    const billing = status === "past_due" ? "active" : status;
    const lapsedAt = status === "active" ? null : (row.billingLapsedAt ?? this.#now());
    if (
      billing === row.billingStatus &&
      renewsAt?.getTime() === row.renewsAt?.getTime() &&
      lapsedAt?.getTime() === row.billingLapsedAt?.getTime()
    )
      return;
    const ends = billing !== "active" && row.billingStatus === "active";
    if (ends) await this.#browsers.lockToEnd(tx, row.id);
    await tx
      .updateTable("cloudComputers")
      .set({ billingStatus: billing, billingLapsedAt: lapsedAt, renewsAt, updatedAt: this.#now() })
      .where("id", "=", row.id)
      .execute();
    if (ends) await this.#browsers.hold(tx, row.id, true);
    else if (billing === "active" && row.billingStatus !== "active" && row.state === "active")
      await this.#browsers.hold(tx, row.id, false);
  }

  /** The provider account this session came by, if it is the only one of its kind. */
  async #identity(tx: Tx, accountId: ControlPlaneAccountId, provider: AccountSignInProvider) {
    const identities = await tx
      .selectFrom("authAccounts")
      .select("id")
      .where("userId", "=", accountId)
      .where("providerId", "=", provider)
      .where("providerId", "in", ["apple", "google"])
      .limit(2)
      .execute();
    return identities.length === 1 ? identities[0]!.id : undefined;
  }

  async #eligible(tx: Tx, id: ControlPlaneAccountId, now: Date) {
    const account = await this.#account(tx, id, true);
    if (
      !account ||
      account.cloudStopped ||
      (account.deletionFencedUntil && account.deletionFencedUntil > now) ||
      (await this.#stopped(tx, account)) ||
      (this.sold ? await this.#hasBrowser(tx, id) : await this.#computer(tx, id)) ||
      (await this.#closing(id, tx))
    )
      return;
    // The prior holder of a changed address keeps their own admission.
    if (
      await tx
        .selectFrom("admissions")
        .select("email")
        .where("what", "=", what)
        .where("email", "=", account.email)
        .where("accountId", "!=", id)
        .executeTakeFirst()
    )
      return;
    return account;
  }

  async #admit(
    tx: Tx,
    account: Named & { id: ControlPlaneAccountId },
    terms: string,
    now: Date,
    paid?: PaidFor,
  ) {
    const accountId = account.id;
    const person = await this.#person(tx, account, true);
    const email = person?.email ?? account.email;
    // Keep the existing admission invariant. The offer is made and consumed together.
    await this.#write(tx, email, {
      accountId,
      invitedAt: now,
      invitedUntil: now,
      enteredAt: now,
      agreedTo: terms,
      endsAt: null,
      waitingSince: null,
    });
    await this.#create(tx, accountId, 1, now, publicFleet, paid);
  }

  /** The caller must prove a provider session and collect all three affirmations. */
  async signup(
    accountId: ControlPlaneAccountId,
    provider: AccountSignInProvider,
    consent: BrowserConsent,
  ) {
    if (this.sold || consent.adult !== true || consent.usResident !== true) return false;
    return this.inTurn(async (tx) => {
      const { paused } = await this.#settings(tx, true);
      const settings = await this.#publicSettings(tx, true);
      const offer = this.#offer(settings, paused);
      if (!offer?.open || offer.terms !== consent.terms) return false;
      const now = this.#now();
      const account = await this.#eligible(tx, accountId, now);
      if (!account) return false;
      const identityId = await this.#identity(tx, accountId, provider);
      if (!identityId) return false;
      const previous = await tx
        .selectFrom("browserSignupLine")
        .selectAll()
        .where("accountId", "=", accountId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (previous?.terms === offer.terms && previous.identityId === identityId)
        return true;
      if (previous) await this.#leave(tx, accountId);
      const ahead = await this.#lineFor(tx, offer.terms)
        .select("ticket")
        .limit(1)
        .executeTakeFirst();
      if (!ahead && (await this.#room(tx, settings, now))) {
        await this.#admit(tx, account, offer.terms, now);
      } else {
        await tx
          .insertInto("browserSignupLine")
          .values({
            accountId,
            terms: offer.terms,
            identityId,
            joinedAt: now,
          })
          .execute();
      }
      return true;
    });
  }

  /** One short transaction of somebody who comes in, a few at a time. */
  async inTurn<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.#inTurn(async () => {
      try {
        return await this.#db.transaction().execute(async (tx) => {
          await this.#bound(tx);
          return work(tx);
        });
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          ["55P03", "57014"].includes(String(error.code))
        )
          throw tryAgain(error);
        throw error;
      }
    });
  }

  async #bound(tx: Tx) {
    await sql`set local lock_timeout = '150ms'; set local statement_timeout = '400ms'`.execute(tx);
  }

  /** Never keep the settings lock between people. The next billing pass resumes a long line. */
  async promote(db: Db = this.#db) {
    if (this.sold || !(await this.#publicSettings(db)).publicOpen) return;
    const until = performance.now() + 2_000;
    for (let n = 0; n < 100 && performance.now() < until; n++) {
      const more = await db.transaction().execute(async (tx) => {
        await this.#bound(tx);
        const { paused } = await this.#settings(tx, true);
        const settings = await this.#publicSettings(tx, true);
        const offer = this.#offer(settings, paused);
        if (!offer?.open) return false;
        const head = await this.#lineFor(tx, offer.terms)
          .selectAll()
          .orderBy("ticket")
          .limit(1)
          .executeTakeFirst();
        if (!head?.accountId) return false;
        const now = this.#now();
        const account = await this.#eligible(tx, head.accountId, now);
        const identity = await tx
          .selectFrom("authAccounts")
          .select("id")
          .where("id", "=", head.identityId)
          .where("userId", "=", head.accountId)
          .where("providerId", "in", ["apple", "google"])
          .executeTakeFirst();
        // A concurrent Leave or Account deletion wins if it committed before this lock.
        const current = await tx
          .selectFrom("browserSignupLine")
          .select("ticket")
          .where("ticket", "=", head.ticket)
          .forNoKeyUpdate()
          .executeTakeFirst();
        if (!current) return true;
        if (!account || !identity) {
          await this.#leave(tx, head.accountId);
          return true;
        }
        if (!(await this.#room(tx, settings, now))) return false;
        await this.#leave(tx, head.accountId);
        await this.#admit(tx, account, offer.terms, now);
        return true;
      });
      if (!more) break;
    }
  }

  #leave(db: Db, accountId: ControlPlaneAccountId) {
    return db.deleteFrom("browserSignupLine").where("accountId", "=", accountId).execute();
  }

  #refused = 0;
  refuseSignup() {
    this.#refused++;
  }
  takeRefusals() {
    const refused = this.#refused;
    this.#refused = 0;
    return refused;
  }

  async counts(db: Db = this.#db) {
    const settings = await this.#publicSettings(db);
    if (settings.publicOpen === null) return;
    const now = this.#now();
    const line = await this.#lineFor(db, settings.terms ?? "")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .executeTakeFirstOrThrow();
    const stops = await db
      .selectFrom("stoppedPeople")
      .where("stoppedAt", ">", new Date(+now - 3_600_000))
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .executeTakeFirstOrThrow();
    return {
      newLastHour: await this.#recent(db, now),
      peopleIn: await this.#taken(db, publicFleet),
      waiting: Number(line.n),
      stopsLastHour: Number(stops.n),
    };
  }

  /** Where this person stands. Asking changes nothing. */
  async access(accountId: ControlPlaneAccountId) {
    const account = await this.#account(this.#db, accountId);
    if (!account) throw new ControlPlaneError("not_found", "Account was not found");
    const [theirs, person, settings, signupSettings] = await Promise.all([
      this.#browsers.ofAccount(accountId),
      this.#person(this.#db, account),
      this.#settings(this.#db),
      this.#publicSettings(this.#db),
    ]);
    // A computer without a browser doesn't stand in the way of buying one.
    const computer =
      this.sold && theirs && !theirs.browserOnly && !(await this.#hasBrowser(this.#db, accountId))
        ? undefined
        : theirs;
    const offer = this.#offer(signupSettings, settings.paused);
    // An app that knows nothing of paying is told that sign-up is closed.
    const signup = offer && this.sold ? { open: false as const } : offer;
    const access = await this.#word(account, computer, person, settings, signup !== undefined);
    const number =
      access !== "invitation" || this.sold
        ? undefined
        : signup
          ? (await this.#position(accountId))?.number
          : person?.waitingSince && person.stillWaits
            ? await this.#number(person)
            : undefined;
    const own = computer?.browserOnly === true && computer.current;
    return {
      access,
      label: account.email,
      waiting: number !== undefined,
      // Their number in the line, from 1.
      ...(number !== undefined ? { number } : {}),
      ...(signup && access === "invitation" ? { signup } : {}),
      // Where a browser is sold, it is bought on the page that an app opens.
      ...(this.sold && access === "invitation"
        ? { buy: offer?.open ? offer : { open: false as const } }
        : {}),
      // What they have to agree to, as `enter` wants it back.
      ...(access === "invited" ? { terms: settings.terms } : {}),
      canDelete: own,
      ...(own && person?.endsAt ? { endsAt: person.endsAt } : {}),
    };
  }
  async #word(
    account: Named & { id: ControlPlaneAccountId },
    computer: Awaited<ReturnType<CloudBrowsers["ofAccount"]>>,
    person: Person | undefined,
    settings: Selectable<AdmissionSettingsTable>,
    isPublic: boolean,
  ): Promise<BrowserAccess> {
    // A Cloud Computer's browser follows its computer, whatever is written here.
    const theirs = computer?.current ? computer : undefined;
    if (!theirs && (await this.#closing(account.id))) return "deleting";
    if ((!theirs || theirs.browserOnly) && (await this.#stopped(this.#db, account)))
      return "stopped";
    if (theirs) return theirs.usable ? "ready" : "unavailable";
    if (isPublic || !invited(person, this.#now())) return "invitation";
    return this.#open(settings) && (await this.#taken(this.#db)) < settings.places
      ? "invited"
      : "full";
  }
  /** Whether anybody may come in at all. Never before there is a fleet for them. */
  #open(settings: { paused: boolean; terms: string | null }) {
    return this.#browsers.hasSecondFleet && !settings.paused && settings.terms !== null;
  }

  /** Lets an invited person in who agrees to these terms: their row and its main browser, once.
   * Its disk is made when they open it. Whoever may not come in is told where they stand instead. */
  async enter(accountId: ControlPlaneAccountId, terms: string) {
    // Whoever isn't invited holds up nobody who is.
    const before = await this.access(accountId);
    if (before.access !== "invited" || before.terms !== terms) return before;
    await this.#db.transaction().execute(async (tx) => {
      const now = this.#now();
      // Holds everybody who comes in, and every stop, apart: the last place is given once.
      const settings = await this.#settings(tx, true);
      // As its deletion takes it: nobody comes in while it is being deleted.
      const account = await this.#account(tx, accountId, true);
      if (!account || (account.deletionFencedUntil && account.deletionFencedUntil > now)) return;
      const person = await this.#person(tx, account, true);
      if (!person || !invited(person, now)) return;
      if (
        (await this.#publicSettings(tx)).publicOpen !== null ||
        !this.#open(settings) ||
        settings.terms !== terms
      )
        return;
      if ((await this.#stopped(tx, account)) || (await this.#computer(tx, accountId))) return;
      if ((await this.#taken(tx)) >= settings.places) return;
      await tx
        .updateTable("admissions")
        .set({
          accountId,
          enteredAt: now,
          agreedTo: terms,
          endsAt: new Date(+now + settings.days * dayMs),
          waitingSince: null,
        })
        .where("email", "=", person.email)
        .where("what", "=", what)
        .execute();
      await this.#create(tx, accountId, settings.browsersEach, now);
    });
    return this.access(accountId);
  }

  async #create(
    tx: Tx,
    accountId: ControlPlaneAccountId,
    browserLimit: number,
    now: Date,
    fleet: typeof secondFleet | typeof publicFleet = secondFleet,
    paid?: PaidFor,
  ) {
    const id = CloudComputerIdSchema.parse(`cc_${randomUUID()}`);
    // No Home can have this one: it is not a Deployment's ID.
    const deploymentId = newBrowserOnlyDeployment(fleet);
    await tx
      .insertInto("cloudComputers")
      .values({
        ...(paid ?? { ...givenBilling(), billingCurrency: "usd" }),
        id,
        accountId,
        browserOnly: true,
        browserLimit,
        // What a browser asks of its computer: that it runs, is paid for and took its owner.
        state: "active",
        billingStatus: "active",
        bootstrapReceiptAt: now,
        deploymentId,
        // And what everybody else asks: that there is none, and nothing owed for it.
        phase: "deleted",
        tombstonedAt: now,
        // Once it is deleted, its subscription and its customer still are to be, at Stripe.
        billingSettledAt: paid ? null : now,
        generation: 1,
        // Never resolves (RFC 2606), so no page can say it is this computer's.
        hostname: `${id.replace("_", "-")}.invalid`,
        region: "none",
        serverType: "none",
        release: "{}",
        readinessStartedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .execute();
    await issueCloudBrowser(tx, id, deploymentId, fleet);
  }

  /** An invitation keeps a place until used. If it expires, the person keeps their turn. */
  async waitingFull(db: Db = this.#db) {
    const { n } = await db
      .selectFrom("admissions")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("what", "=", what)
      .where("waitingSince", "is not", null)
      .where(stillWaits(what))
      .executeTakeFirstOrThrow();
    return Number(n) >= this.#waitingLimit;
  }

  /** "Tell me when there is room", with the address their sign-in proved. */
  async wait(accountId: ControlPlaneAccountId, join: boolean) {
    await this.line(accountId, what, join);
    return this.access(accountId);
  }

  /** Puts somebody into the line for one of the two, or takes them out. Whoever is in it keeps
   * their turn; whoever has what they would wait for, or is stopped, doesn't get into it. */
  async line(accountId: ControlPlaneAccountId, door: What, join: boolean) {
    if (door === what && !join) await this.#leave(this.#db, accountId);
    const move = () => this.#line(accountId, door, join);
    return join && door === what ? this.#inTurn(move) : move();
  }
  async #line(accountId: ControlPlaneAccountId, door: What, join: boolean) {
    // Most who ask again change nothing. They hold up nobody, however often they ask.
    const known = await this.#account(this.#db, accountId);
    const before = known && (await this.#person(this.#db, known, false, door));
    if (!known) return;
    if (join ? !(await this.#mayWait(this.#db, known, before, door)) : !before?.waitingSince)
      return;
    try {
      await this.#db.transaction().execute(async (tx) => {
        // The app and the page share one last place, also when served by different processes.
        if (join && door === what) {
          await sql`select set_config('lock_timeout', ${String(joinLockMs)}, true)`.execute(tx);
          await lockBrowserWaitingList(tx);
        }
        const account = await this.#account(tx, accountId, true);
        if (!account) return;
        const person = await this.#person(tx, account, true, door);
        if (join) {
          if (!(await this.#mayWait(tx, account, person, door))) return;
          await this.#write(
            tx,
            person?.email ?? account.email,
            { accountId, waitingSince: this.#now() },
            door,
          );
        } else if (person) {
          await this.#write(tx, person.email, { waitingSince: null }, door);
          await this.#forgetEmpty(tx, person.email, door);
        }
      });
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "55P03")
        throw tryAgain(error);
      throw error;
    }
  }
  /** Whether joining would give them a place. Asked before anything is held, and again under it. */
  async #mayWait(
    db: Db,
    account: Named & { id: ControlPlaneAccountId },
    person: (Person & { stillWaits: boolean }) | undefined,
    door: What,
  ) {
    if (person?.waitingSince && person.stillWaits) return false;
    if (
      door === what &&
      (this.#waitingLimit <= 0 ||
        invited(person, this.#now()) ||
        (await this.#publicSettings(db)).publicOpen !== null)
    )
      return false;
    if (await this.#stopped(db, account)) return false;
    if (await this.#computer(db, account.id, false, door === "computer")) return false;
    return (
      door !== what || !((await this.#closing(account.id, db)) || (await this.waitingFull(db)))
    );
  }
  /** Lets a few join at a time. The others wait here, not on a connection everybody needs. */
  async #inTurn<T>(work: () => Promise<T>) {
    if (this.#joining < joinsAtOnce) this.#joining++;
    else {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      this.#joiners.push(resolve);
      const late = setTimeout(() => {
        this.#joiners.splice(this.#joiners.indexOf(resolve), 1);
        reject(tryAgain());
      }, joinQueueMs);
      // Whoever was before them hands their turn on.
      await promise.finally(() => clearTimeout(late));
    }
    try {
      return await work();
    } finally {
      const next = this.#joiners.shift();
      if (next) next();
      else this.#joining--;
    }
  }

  /** Somebody's number in that line, from 1, and since when; null when they aren't in it. */
  async place(accountId: ControlPlaneAccountId, door: What) {
    const account = await this.#account(this.#db, accountId);
    const person = account && (await this.#person(this.#db, account, false, door));
    return person?.waitingSince && person.stillWaits && !invited(person, this.#now())
      ? { number: await this.#number(person), since: person.waitingSince }
      : null;
  }

  /** Until when somebody's Cloud Computer is theirs; null where nobody said a day. */
  async computerEndsAt(accountId: ControlPlaneAccountId) {
    const account = await this.#account(this.#db, accountId);
    const person = account && (await this.#person(this.#db, account, false, "computer"));
    return person?.endsAt ?? null;
  }
  /** What they agreed to last in front of a Cloud Computer, and when; null for nothing. */
  async agreed(accountId: ControlPlaneAccountId) {
    const account = await this.#account(this.#db, accountId);
    const person = account && (await this.#person(this.#db, account, false, "computer"));
    return person?.agreedTo && person.enteredAt
      ? { terms: person.agreedTo, at: person.enteredAt }
      : null;
  }
  /** They agree to that version now, to go into the computer that was given to them then. */
  async agree(accountId: ControlPlaneAccountId, terms: string, given: Date) {
    await this.#db.transaction().execute(async (tx) => {
      const account = await this.#account(tx, accountId, true);
      if (!account) return;
      const now = this.#now();
      const person = await this.#person(tx, account, true, "computer");
      await this.#write(
        tx,
        person?.email ?? account.email,
        {
          accountId,
          agreedTo: BrowserTermsSchema.parse(terms),
          // When they agreed. Being given the computer was the invitation, and this uses it.
          enteredAt: now,
          // Both always, their own where they have one: PostgreSQL checks the row as a new one
          // before it finds theirs, and refuses one that came in without an invitation.
          invitedAt: person?.invitedAt ?? given,
          invitedUntil: person?.invitedUntil ?? now,
          waitingSince: null,
        },
        "computer",
      );
    });
  }

  /** The person's word: their browsers and everything in them, for good. */
  async delete(accountId: ControlPlaneAccountId) {
    return (await this.#erase(accountId)) === "computer"
      ? ({ refused: "computer" } as const)
      : this.access(accountId);
  }
  /** Whether a browser of this kind goes with the person's Account, also while they are stopped. */
  async has(accountId: ControlPlaneAccountId) {
    const row = await this.#db
      .selectFrom("cloudComputers")
      .select("id")
      .where("accountId", "=", accountId)
      .where("browserOnly", "=", true)
      .where("deletionRequestedAt", "is", null)
      .executeTakeFirst();
    return row !== undefined;
  }
  #erase(accountId: ControlPlaneAccountId) {
    return this.#db.transaction().execute(async (tx) => {
      const computer = await this.#computer(tx, accountId, true);
      if (!computer) return "none" as const;
      if (!computer.browserOnly) return "computer" as const;
      const now = this.#now();
      // The browsers close with it (`cloud_browser_retire`).
      await tx
        .updateTable("cloudComputers")
        .set({ state: "deleted", deletionRequestedAt: now, deletedAt: now, updatedAt: now })
        .where("id", "=", computer.id)
        .execute();
      return "erased" as const;
    });
  }

  /** What the Account knows of the person and their browsers. */
  async data(accountId: ControlPlaneAccountId) {
    const account = await this.#account(this.#db, accountId);
    if (!account) throw new ControlPlaneError("not_found", "Account was not found");
    const [person, stopped, ways, browsers, apps, position, orders] = await Promise.all([
      this.#person(this.#db, account),
      this.#stopped(this.#db, account),
      this.#db
        .selectFrom("authAccounts")
        .select("providerId")
        .distinct()
        .where("userId", "=", accountId)
        .orderBy("providerId")
        .execute(),
      this.#db
        .selectFrom("cloudComputerBrowsers as b")
        .innerJoin("cloudComputers as c", "c.id", "b.computerId")
        .where("c.accountId", "=", accountId)
        .select(["b.browser", "b.main", "b.name", "b.createdAt", "b.state", "b.closedAt"])
        .select("b.country")
        .orderBy("b.createdAt")
        .orderBy("b.browser")
        .execute(),
      this.#db
        .selectFrom("oauthRefreshToken as r")
        .innerJoin("oauthClients as o", "o.clientId", "r.clientId")
        .where("r.userId", "=", accountId)
        .where("r.revoked", "is", null)
        .where("r.expiresAt", ">", this.#now())
        .select(["o.name", "r.createdAt", "r.expiresAt"])
        .orderBy("r.createdAt")
        .execute(),
      this.#position(accountId),
      this.#db
        .selectFrom("billingOrders")
        .select(["createdAt", "paidAt", "status", "terms"])
        .where("accountId", "=", accountId)
        .orderBy("createdAt")
        .execute(),
    ]);
    return {
      madeAt: this.#now().toISOString(),
      account: {
        address: account.email,
        name: account.displayName,
        since: account.createdAt,
        signsInWith: ways.map((way) => way.providerId),
      },
      place:
        person || position
          ? {
              waitingSince: person?.waitingSince ?? null,
              invitedAt: person?.invitedAt ?? null,
              invitedUntil: person?.invitedUntil ?? null,
              cameInAt: person?.enteredAt ?? null,
              agreedToTerms: person?.agreedTo ?? null,
              endsAt: person?.endsAt ?? null,
              ...position,
            }
          : null,
      stoppedAt: stopped?.stoppedAt ?? null,
      orders: orders.map(({ createdAt, paidAt, status, terms }) => ({
        orderedAt: createdAt,
        paidAt,
        state: status,
        agreedToTerms: terms,
      })),
      browsers: browsers.map(({ browser, main, name, createdAt, state, closedAt, country }) => ({
        id: browser,
        main,
        name,
        createdAt,
        connectsFrom: country,
        deleted: state === "closing" || state === "closed",
        deletedAt: closedAt,
      })),
      signedInApps: apps.map(({ name, createdAt, expiresAt }) => ({
        name,
        since: createdAt,
        until: expiresAt,
      })),
      notInThisFile:
        "What is in the browser itself: bookmarks, history, passwords, sign-ins and downloads. What you paid, and your card, are with Stripe.",
    };
  }

  // ---- The operator ----

  async settings() {
    const { places, browsersEach, days, terms, paused } = await this.#settings(this.#db);
    return { places, browsersEach, days, terms, paused, taken: await this.#taken(this.#db) };
  }
  /** Fewer places than people takes nobody's away: it only lets nobody else in. `browsersEach` and
   * `days` hold for whoever comes in from now on. */
  async set(places: number, browsersEach: number, days: number) {
    if (places > 0) {
      if (!this.#browsers.hasSecondFleet)
        throw conflict("There is no browser fleet for people without a Cloud Computer yet");
      if ((await this.#settings(this.#db)).terms === null)
        throw conflict("Say first which terms they agree to: browser-only terms <version>");
    }
    await this.#db
      .updateTable("admissionSettings")
      .set({ places, browsersEach, days })
      .where("what", "=", what)
      .execute();
    return this.settings();
  }
  /** From now on nobody comes in who was shown another version. */
  async terms(version: string) {
    await this.#db
      .updateTable("admissionSettings")
      .set({ terms: version })
      .where("what", "=", what)
      .execute();
    return this.settings();
  }

  /** Who stands where, whoever is in first. */
  async list() {
    const now = this.#now();
    const people = await this.#db
      .selectFrom("admissions")
      .selectAll()
      .select(stillWaits(what).as("stillWaits"))
      .where("what", "=", what)
      .orderBy("waitingSince")
      .orderBy("email")
      .execute();
    // The address on the page can change. Keep the original tie-break even then.
    const waitingForComputer = await this.#waiting("computer", now)
      .leftJoin("users as u", (join) =>
        join.onRef("u.id", "=", "admissions.accountId").on("u.emailVerified", "=", true),
      )
      .select(["u.email as address", "waitingSince as since", "invitedAt"])
      .orderBy("waitingSince")
      .orderBy("admissions.email")
      .execute();
    const stops = await this.#db
      .selectFrom("stoppedPeople as s")
      .leftJoin("users as u", "u.id", "s.accountId")
      .select(["u.email", "s.knownBy", "s.stoppedAt"])
      .orderBy("s.stoppedAt")
      .orderBy("s.id")
      .execute();
    // Somebody who never signed in is known by the address they were invited with. Of an Account
    // that is gone there is nothing to read, and `resume` still finds it by its address.
    const byAddress = new Map(people.map((one) => [this.#keyed(`email:${one.email}`), one.email]));
    const stopped = stops.map(({ email, knownBy, stoppedAt }) => ({
      address: email ?? knownBy.map((key) => byAddress.get(key)).find(Boolean) ?? null,
      since: stoppedAt,
    }));
    const ends = new Map(people.map((one) => [one.accountId, one.endsAt]));
    const computers = await this.#db
      .selectFrom("cloudComputers as c")
      .leftJoin("users as u", "u.id", "c.accountId")
      .where("c.browserOnly", "=", true)
      .select(["c.id", "c.accountId", "u.email", "c.state", "c.browserLimit", "c.createdAt"])
      .select("c.deletionRequestedAt")
      .select((eb) => [
        eb
          .selectFrom("cloudComputerBrowsers as b")
          .whereRef("b.computerId", "=", "c.id")
          .where("b.state", "in", ["first", "open"])
          .select((count) => count.fn.countAll<string>().as("n"))
          .as("browsers"),
        eb
          .selectFrom("cloudComputerBrowsers as b")
          .whereRef("b.computerId", "=", "c.id")
          .where("b.state", "=", "closing")
          .select((count) => count.fn.countAll<string>().as("n"))
          .as("closing"),
      ])
      .orderBy("c.createdAt")
      .orderBy("c.id")
      .execute();
    const has = computers
      .filter((row) => !row.deletionRequestedAt)
      .map(({ id, accountId, email, state, browserLimit, createdAt, browsers }) => ({
        address: email,
        accountId,
        computerId: id,
        since: createdAt,
        browsers: Number(browsers),
        browserLimit,
        state: state === "active" ? "in" : "off",
        endsAt: ends.get(accountId) ?? null,
      }));
    // A taken-back gift can predate computer admissions.
    const computersWithDates = await this.#db
      .selectFrom("cloudComputers as c")
      .innerJoin("users as u", "u.id", "c.accountId")
      .leftJoin("admissions as a", (join) =>
        join.onRef("a.accountId", "=", "c.accountId").on("a.what", "=", "computer"),
      )
      .select([
        "u.email as address",
        "a.endsAt",
        "c.id as computerId",
        "c.stripeSubscriptionId",
        "c.state",
        "c.takenBackAt",
        "c.billingLapsedAt",
        "c.leftAt",
        "c.operatorSuspension",
        "c.ownerSuspended",
        "c.accountStopped",
      ])
      .where("c.browserOnly", "=", false)
      .where("c.state", "!=", "deleted")
      .where("c.tombstonedAt", "is", null)
      .where("c.deletionRequestedAt", "is", null)
      .orderBy("a.endsAt")
      .orderBy("c.id")
      .execute();
    const gifts = computersWithDates.filter((row) => isGiven(row.stripeSubscriptionId));
    const open = people.filter((one) => invited(one, now));
    return {
      settings: await this.settings(),
      in: has,
      asOf: now,
      // A separate hold prevents action but the operator still needs dates for letters.
      gifts: gifts.map((row) => ({
        address: row.address,
        computerId: row.computerId,
        endsAt: row.endsAt,
        state: row.state,
        takenBackAt: row.takenBackAt,
        billingLapsedAt: row.billingLapsedAt,
        held: row.operatorSuspension !== null || row.accountStopped,
        // The owner can undo a pause or a move until take-back.
        canTakeBack: row.state === "active" || row.ownerSuspended || row.leftAt !== null,
      })),
      endingSoon: [
        ...has
          .filter((one) => one.endsAt && +one.endsAt - +now <= endsSoonMs)
          .map(({ address, endsAt }) => ({ what: "browser", address, endsAt })),
        ...gifts
          .filter((row) => !row.takenBackAt && row.endsAt && +row.endsAt - +now <= endsSoonMs)
          .map(({ address, endsAt }) => ({ what: "computer", address, endsAt })),
      ],
      stopped,
      invited: open.map((one) => ({ address: one.email, until: one.invitedUntil })),
      waiting: people
        .filter((one) => one.waitingSince !== null && one.stillWaits && !open.includes(one))
        .map((one) => ({ address: one.email, since: one.waitingSince })),
      waitingForComputer,
      deleting: computers.filter((row) => Number(row.closing) > 0).map((row) => row.id),
      // Nobody can open these any more. One that stays here for minutes needs a look.
      stillRunning: await this.#browsers.unreturned(),
    };
  }

  /**
   * Invites addresses, or Accounts. One use each, until `days` from now; again for one that is
   * used up or over. Never more than there are places, so that who is invited does get in. An
   * address nobody has signed in with yet is named twice, against a slip.
   */
  async invite(people: readonly string[], days: number) {
    return this.#db.transaction().execute(async (tx) => {
      const now = this.#now();
      const invitedUntil = new Date(+now + days * dayMs);
      const settings = await this.#settings(tx, true);
      const all = new Map<string, Named & { times: number }>();
      for (const person of people) {
        const named = await this.#named(tx, person);
        all.set(named.email, { ...named, times: (all.get(named.email)?.times ?? 0) + 1 });
      }
      const invitees = [...all.values()];
      const held = await this.#holdAccounts(tx, invitees);
      const gone = invitees.find(({ id }) => id && !held.has(id));
      if (gone) throw conflict(`${gone.email} is deleting their Account. Nobody was invited`);
      const rows = [];
      for (const named of invitees) {
        const { id, email, times } = named;
        if (!id && times < 2)
          throw new ControlPlaneError(
            "bad_request",
            `Nobody has signed in as ${email} yet. Name it twice. Nobody was invited`,
          );
        if (await this.#stopped(tx, named))
          throw conflict(`${email} is stopped. Resume them first`);
        if (id && (await this.#computer(tx, id))) throw conflict(`${email} has a browser already`);
        // Of before, under the address they had then.
        rows.push({ id, email: (await this.#person(tx, named))?.email ?? email });
      }
      for (const { id, email } of rows.sort((a, b) => (a.email < b.email ? -1 : 1)))
        await this.#write(tx, email, {
          ...(id ? { accountId: id } : {}),
          invitedAt: now,
          invitedUntil,
          enteredAt: null,
          agreedTo: null,
          endsAt: null,
        });
      const { promised } = await tx
        .selectFrom("admissions")
        .select((eb) => eb.fn.countAll<string>().as("promised"))
        .where("what", "=", what)
        .where("enteredAt", "is", null)
        .where("invitedUntil", ">", now)
        .executeTakeFirstOrThrow();
      const taken = await this.#taken(tx);
      if (taken + Number(promised) > settings.places)
        throw conflict(
          `There are ${settings.places} places: ${taken} taken, and ${promised} would be promised. Nobody was invited`,
        );
      return rows.map(({ id, email }) => ({
        address: email,
        until: invitedUntil,
        hasAccount: id !== null,
        ...(isPersonalAddress(email)
          ? {}
          : { careful: "The first invitations go to personal Gmail and iCloud addresses" }),
      }));
    });
  }

  /** Until when somebody who is in may stay; null for without an end. Nothing ends by itself. */
  async until(person: string, endsAt: Date | null) {
    return this.#db.transaction().execute(async (tx) => {
      const named = await this.#named(tx, person);
      const row = await this.#person(tx, named, true);
      if (!row?.enteredAt) throw new ControlPlaneError("not_found", `${named.email} isn't in`);
      await this.#write(tx, row.email, { endsAt });
      return { address: named.email, endsAt };
    });
  }

  /** Takes an invitation back that nobody has used. */
  async uninvite(person: string) {
    return this.#db.transaction().execute(async (tx) => {
      const named = await this.#named(tx, person);
      const { email } = named;
      const row = await this.#person(tx, named, true);
      if (!row?.invitedAt) throw new ControlPlaneError("not_found", `${email} is not invited`);
      if (row.enteredAt) throw conflict(`${email} came in already. Stop them, or delete theirs`);
      await this.#write(tx, row.email, { invitedAt: null, invitedUntil: null });
      await this.#forgetEmpty(tx, row.email);
      return { address: email, invited: false };
    });
  }

  /**
   * Stops one person, or lets them go on. Every page of theirs ends and none opens, however they
   * sign in; nothing is deleted. It holds until it is ended, also for an invitation they get later.
   * Somebody can have deleted their Account by then, with everything that was known of them here:
   * such an address is named `again`, against a slip.
   */
  async stop(person: string, stop: boolean, again?: string, wholeAccount?: Tx) {
    const apply = async (tx: Tx) => {
      // A whole-Account stop holds settings and user already, and locks all their computers
      // together after recording this decision, before it ends the browser sign-ins.
      const settings = wholeAccount ? undefined : await this.#settings(tx, true);
      const found = await this.#named(tx, person);
      const { email } = found;
      if (again !== undefined && (await this.#named(tx, again)).email !== email)
        throw new ControlPlaneError("bad_request", "The two email addresses differ");
      // Read before their Account is held: if it is being deleted, this is the last that is known.
      const before = await this.#knownBy(tx, found);
      const id =
        found.id && (wholeAccount || (await this.#holdAccounts(tx, [found])).has(found.id))
          ? found.id
          : null;
      if (!wholeAccount && id && (await this.#account(tx, id))?.cloudStopped)
        throw conflict(`Use unstop ${id} to release the whole Account`);
      const named = { id, email };
      const knownBy = [...new Set([...before, ...(await this.#knownBy(tx, named))])];
      const already = await tx
        .selectFrom("stoppedPeople")
        .select("id")
        .where(this.#meant(id, knownBy))
        .executeTakeFirst();
      if (!found.id && !already && again === undefined && !(await this.#person(tx, named)))
        throw new ControlPlaneError(
          "not_found",
          `Nobody is known as ${email}. If they have deleted their Account, name the address twice`,
        );
      if (stop && already) await this.#learn(tx, id, knownBy);
      else if (stop)
        await tx
          .insertInto("stoppedPeople")
          .values({ accountId: id, knownBy, stoppedAt: this.#now() })
          .execute();
      else if (already)
        await tx
          .deleteFrom("stoppedPeople")
          .where(this.#meant(id, knownBy))
          .$if(wholeAccount !== undefined, (query) => query.where("accountId", "=", id))
          .execute();
      if (!settings) return { address: email, stopped: stop, browsers: [] };
      const computer = id ? await this.#computer(tx, id, true) : undefined;
      if (stop && computer && !computer.browserOnly)
        throw conflict(`${email} has a Cloud Computer: use stop ${id} or suspend ${computer.id}`);
      if (computer?.browserOnly)
        await this.#hold(tx, computer.id, stop ? stoppedWord : settings.paused && pausedWord);
      // Also those of one they are deleting at this moment: it may still run.
      const theirs = id
        ? await tx
            .selectFrom("cloudComputers")
            .select("id")
            .where("accountId", "=", id)
            .where("browserOnly", "=", true)
            .execute()
        : [];
      const browsers = await this.#started(
        tx,
        theirs.map((row) => row.id),
      );
      return { address: email, stopped: stop, browsers };
    };
    return wholeAccount ? apply(wholeAccount) : this.#db.transaction().execute(apply);
  }

  /** A whole-Account stop takes this same lock before the Account and its sessions. */
  async holdStops(tx: Tx) {
    return this.#settings(tx, true);
  }

  async holdBrowser(
    tx: Tx,
    row: { id: CloudComputerId; operatorSuspension: string | null; accountStopped: boolean },
    stop: boolean,
    paused: boolean,
  ) {
    if (stop && row.operatorSuspension && row.operatorSuspension !== pausedWord) return;
    if (!stop && (!row.accountStopped || row.operatorSuspension !== stoppedWord)) return;
    await this.#hold(tx, row.id, stop ? stoppedWord : paused && pausedWord, stop);
  }

  async giftWarning(person: string) {
    const { email } = await this.#named(this.#db, person);
    if (!isPersonalAddress(email))
      return "Opensteer's first invitations go to personal Gmail and iCloud addresses";
    return undefined;
  }

  /** A gift uses its invitation immediately. It makes no statement about agreement to terms. */
  async recordGift(tx: Tx, accountId: ControlPlaneAccountId, now: Date, includedUntil?: Date) {
    const account = await this.#account(tx, accountId);
    if (!account) throw new ControlPlaneError("not_found", "Account was not found");
    const { days } = await tx
      .selectFrom("admissionSettings")
      .select("days")
      .where("what", "=", "computer")
      .executeTakeFirstOrThrow();
    const endsAt = new Date(+now + days * dayMs);
    if (includedUntil) {
      endsAt.setUTCHours(18, 0, 0, 0);
      if (endsAt > includedUntil)
        throw new ControlPlaneError(
          "conflict",
          "Shorten the computer invitation in days or change the common included AI end in both the Account and relay before giving this computer.",
        );
    }
    const person = await this.#person(tx, account, true, "computer");
    await this.#write(
      tx,
      person?.email ?? account.email,
      {
        accountId,
        waitingSince: null,
        invitedAt: now,
        invitedUntil: now,
        endsAt,
      },
      "computer",
    );
  }

  /** People currently with a cloud browser, for the owner's `/stop` page and nothing else. */
  async stopList(): Promise<readonly BrowserStopEntry[]> {
    const [rows, unreturned, stops] = await Promise.all([
      this.#db
        .selectFrom("cloudComputers as c")
        .innerJoin("users as u", "u.id", "c.accountId")
        .where("c.browserOnly", "=", true)
        .where("c.deletionRequestedAt", "is", null)
        .where("u.emailVerified", "=", true)
        .select([
          "c.id as computerId",
          "c.accountId",
          "u.email",
          "c.operatorSuspension",
          "c.createdAt",
        ])
        .orderBy("c.createdAt")
        .orderBy("c.id")
        .execute(),
      this.#browsers.unreturned(),
      this.#db.selectFrom("stoppedPeople").select(["accountId", "knownBy"]).execute(),
    ]);
    const accountIds = rows.flatMap((row) => (row.accountId ? [row.accountId] : []));
    const providerRows =
      accountIds.length > 0 && stops.length > 0
        ? await this.#db
            .selectFrom("authAccounts")
            .select(["userId", "providerId", "accountId"])
            .where("userId", "in", accountIds)
            .execute()
        : [];
    const waysByUser = new Map<ControlPlaneAccountId, string[]>();
    for (const way of providerRows) {
      const list = waysByUser.get(way.userId) ?? [];
      list.push(this.#keyed(`${way.providerId}:${way.accountId}`));
      waysByUser.set(way.userId, list);
    }
    const stoppedIds = new Set(stops.flatMap((row) => (row.accountId ? [row.accountId] : [])));
    const stoppedKeys = new Set(stops.flatMap((row) => row.knownBy));
    const running = new Set(unreturned.map((row) => row.computerId));
    return rows.flatMap((row) => {
      if (!row.accountId) return [];
      const emailKey = this.#keyed(`email:${normalizeIdentityEmail(row.email)}`);
      const stopped =
        row.operatorSuspension === stoppedWord ||
        stoppedIds.has(row.accountId) ||
        stoppedKeys.has(emailKey) ||
        (waysByUser.get(row.accountId)?.some((key) => stoppedKeys.has(key)) ?? false);
      return [
        {
          accountId: row.accountId,
          address: row.email,
          since: row.createdAt,
          stopped,
          stillRunning: running.has(row.computerId),
        },
      ];
    });
  }

  /** One person on `/stop`, or null if they are not in the cloud-browser list. */
  async stopTarget(accountId: ControlPlaneAccountId): Promise<BrowserStopEntry | null> {
    const [row, unreturned] = await Promise.all([
      this.#db
        .selectFrom("cloudComputers as c")
        .innerJoin("users as u", "u.id", "c.accountId")
        .where("c.accountId", "=", accountId)
        .where("c.browserOnly", "=", true)
        .where("c.deletionRequestedAt", "is", null)
        .where("u.emailVerified", "=", true)
        .select([
          "c.id as computerId",
          "c.accountId",
          "u.email",
          "c.operatorSuspension",
          "c.createdAt",
        ])
        .orderBy("c.createdAt", "desc")
        .orderBy("c.id")
        .limit(1)
        .executeTakeFirst(),
      this.#browsers.unreturned(),
    ]);
    if (!row?.accountId) return null;
    const stopped =
      row.operatorSuspension === stoppedWord ||
      (await this.#stopped(this.#db, {
        id: row.accountId,
        email: normalizeIdentityEmail(row.email),
      })) !== undefined;
    return {
      accountId: row.accountId,
      address: row.email,
      since: row.createdAt,
      stopped,
      stillRunning: unreturned.some((item) => item.computerId === row.computerId),
      hasComputer: !!(await this.#computer(this.#db, accountId, false, true)),
    };
  }

  /**
   * Stops one cloud-browser person by their Account ID, verifying their exact lowercase address
   * under the row lock (no dot or `+word` folding) and enforcing an optional per-hour cap under
   * one advisory lock. Never puts the address into an error or log.
   */
  async stopByAccountId(
    accountId: ControlPlaneAccountId,
    typedAddress: string,
    options: { readonly maxPerHour?: number; readonly lockTimeoutMs?: number } = {},
  ): Promise<StopByAccountResult> {
    const lockTimeoutMs = options.lockTimeoutMs ?? defaultStopLockTimeoutMs;
    const typed = typedAddress.trim().toLowerCase();
    let outcome:
      | {
          readonly status: "stopped" | "already_stopped";
          readonly computerId: CloudComputerId | null;
          readonly deleting: boolean;
        }
      | {
          readonly status:
            "not_found" | "address_mismatch" | "cloud_computer" | "never_in" | "rate_limited";
        };
    try {
      outcome = await this.#db.transaction().execute(async (tx) => {
        await sql`select set_config('lock_timeout', ${String(lockTimeoutMs)}, true)`.execute(tx);
        await sql`select pg_advisory_xact_lock(hashtextextended('browser-owner-stop', 0))`.execute(
          tx,
        );
        const now = this.#now();
        await this.#settings(tx, true);
        // Read before locking users so a concurrent Account deletion still leaves us knownBy.
        const beforeAccount = await tx
          .selectFrom("users")
          .select(["id", "email"])
          .where("id", "=", accountId)
          .where("emailVerified", "=", true)
          .executeTakeFirst();
        const beforeKnownBy = beforeAccount
          ? await this.#knownBy(tx, {
              id: accountId,
              email: normalizeIdentityEmail(beforeAccount.email),
            })
          : [];
        const beforeBrowserOnly =
          beforeAccount !== undefined &&
          (await tx
            .selectFrom("cloudComputers as c")
            .select("c.id")
            .where("c.accountId", "=", accountId)
            .where("c.browserOnly", "=", true)
            .where((eb) =>
              eb.or([
                eb("c.deletionRequestedAt", "is", null),
                eb.exists(
                  eb
                    .selectFrom("cloudComputerBrowsers as b")
                    .select("b.browser")
                    .whereRef("b.computerId", "=", "c.id")
                    .where("b.state", "=", "closing"),
                ),
              ]),
            )
            .limit(1)
            .executeTakeFirst()) !== undefined;
        const locked = await tx
          .selectFrom("users")
          .select(["id", "email", "emailVerified"])
          .where("id", "=", accountId)
          .forKeyShare()
          .executeTakeFirst();
        if (locked && !locked.emailVerified) return { status: "not_found" as const };
        if (!locked && !beforeAccount) return { status: "not_found" as const };
        const currentEmail = (locked ?? beforeAccount)!.email;
        if (typed !== currentEmail.trim().toLowerCase()) {
          return { status: "address_mismatch" as const };
        }
        const id = locked ? locked.id : null;
        const currentComputer = id ? await this.#computer(tx, id, false) : undefined;
        const closingBrowser =
          id !== null &&
          (await tx
            .selectFrom("cloudComputerBrowsers as b")
            .innerJoin("cloudComputers as c", "c.id", "b.computerId")
            .select("b.browser")
            .where("c.accountId", "=", id)
            .where("c.browserOnly", "=", true)
            .where("b.state", "=", "closing")
            .limit(1)
            .executeTakeFirst()) !== undefined;
        if (id && (await this.#computer(tx, id, false, true))) {
          return { status: "cloud_computer" as const };
        }
        const hasBrowserOnly = Boolean(
          currentComputer?.browserOnly || closingBrowser || (!locked && beforeBrowserOnly),
        );
        if (!hasBrowserOnly) return { status: "never_in" as const };
        const knownBy = locked
          ? [
              ...new Set([
                ...beforeKnownBy,
                ...(await this.#knownBy(tx, {
                  id: locked.id,
                  email: normalizeIdentityEmail(locked.email),
                })),
              ]),
            ]
          : beforeKnownBy;
        const already = await tx
          .selectFrom("stoppedPeople")
          .select("id")
          .where(this.#meant(id, knownBy))
          .executeTakeFirst();
        if (!already && options.maxPerHour !== undefined) {
          const { n } = await tx
            .selectFrom("stoppedPeople")
            .select((eb) => eb.fn.countAll<string>().as("n"))
            .where("stoppedAt", ">", new Date(+now - hourMs))
            .executeTakeFirstOrThrow();
          if (Number(n) >= options.maxPerHour) return { status: "rate_limited" as const };
        }
        if (already) await this.#learn(tx, id, knownBy);
        else
          await tx
            .insertInto("stoppedPeople")
            .values({ accountId: id, knownBy, stoppedAt: now })
            .execute();
        const heldComputer = id ? await this.#computer(tx, id, true) : undefined;
        if (id && (await this.#computer(tx, id, false, true)))
          throw new StopRefusal("cloud_computer");
        if (heldComputer?.browserOnly) await this.#hold(tx, heldComputer.id, stoppedWord);
        return {
          status: already ? ("already_stopped" as const) : ("stopped" as const),
          computerId: heldComputer?.id ?? null,
          deleting: heldComputer === undefined,
        };
      });
    } catch (error) {
      if (error instanceof StopRefusal) return { status: error.status };
      if (error instanceof Error && "code" in error && String(error.code) === "55P03") {
        return { status: "busy" };
      }
      throw error;
    }
    if (!("computerId" in outcome)) return outcome;
    const stillRunning =
      outcome.computerId !== null &&
      (await this.#browsers.unreturned()).some((row) => row.computerId === outcome.computerId);
    return {
      status: outcome.status,
      accountId,
      stillRunning,
      deleting: outcome.deleting,
    };
  }

  /** Whether an operator stopped this person, for whoever gives out anything else. */
  async isStopped(accountId: ControlPlaneAccountId, db: Db = this.#db) {
    const account = await this.#account(db, accountId);
    return account !== undefined && (await this.#stopped(db, account)) !== undefined;
  }

  /**
   * While an Account is being deleted, in its transaction: reads what a stopped person is known by
   * before that goes, and answers what writes it down once the Account is held. So they stay
   * stopped by a sign-in they added later, too.
   */
  async deleting(tx: Tx, accountId: ControlPlaneAccountId) {
    const account = await this.#account(tx, accountId);
    const knownBy = account && (await this.#knownBy(tx, account));
    return async () => {
      await this.#leave(tx, accountId);
      await tx.deleteFrom("browserStopActors").where("accountId", "=", accountId).execute();
      if (knownBy) await this.#learn(tx, accountId, knownBy);
    };
  }

  /** The brake: ends everybody's pages and lets nobody in, until it is ended. It goes through
   * everybody, whoever fails on the way, and then says who is left. Saying it again is harmless. */
  async pause(pause: boolean) {
    // Nobody comes in from here on, and whoever is stopped or resumed meanwhile reads it.
    await this.#db
      .updateTable("admissionSettings")
      .set({ paused: pause })
      .where("what", "=", what)
      .execute();
    const rows = await this.#db
      .selectFrom("cloudComputers")
      .select(["id", "accountId"])
      .where("browserOnly", "=", true)
      .where("deletionRequestedAt", "is", null)
      .orderBy("id")
      .execute();
    const left: string[] = [];
    // One transaction each: it holds one person's sign-ins and browsers, never everybody's.
    for (const { id, accountId } of rows)
      try {
        await this.#db.transaction().execute(async (tx) => {
          if ((await this.#settings(tx, true)).paused !== pause) return;
          const row = await tx
            .selectFrom("cloudComputers")
            .select("operatorSuspension")
            .where("id", "=", id)
            .where("deletionRequestedAt", "is", null)
            .forNoKeyUpdate()
            .executeTakeFirst();
          if (row && row.operatorSuspension !== stoppedWord)
            await this.#hold(tx, id, pause && pausedWord);
        });
      } catch {
        left.push(accountId ?? id);
      }
    if (left.length)
      throw new ControlPlaneError(
        "unavailable",
        `NOT DONE for ${left.length} of ${rows.length}: ${left.join(", ")}. Say it again${pause ? ", or stop each of them" : ""}`,
      );
    return {
      ...(await this.settings()),
      browsers: await this.#started(
        this.#db,
        rows.map(({ id }) => id),
      ),
    };
  }
  /** Their browsers that may be running, by the ID the browser service knows them by, for its
   * operator, should one not come to rest by itself. */
  async #started(db: Db, computers: readonly CloudComputerId[]) {
    if (!computers.length) return [];
    const rows = await db
      .selectFrom("cloudComputerBrowsers")
      .select("browser")
      .where("computerId", "in", computers)
      .where("startAttempted", "=", true)
      .where("state", "in", ["first", "open", "closing"])
      .orderBy("browser")
      .execute();
    return rows.map(({ browser }) => browser);
  }

  /** The operator's word for `delete`. */
  async deleteFor(person: string) {
    const { id, email } = await this.#named(this.#db, person);
    const answer = id ? await this.#erase(id) : "none";
    if (answer === "none") throw new ControlPlaneError("not_found", `${email} has no browser`);
    if (answer === "computer")
      throw conflict(`${email} has a Cloud Computer: its browser goes with that`);
    return { address: email, deleting: true };
  }

  #cleanAfter = 0;
  async sweepSignup(db: Db = this.#db) {
    if (+this.#now() >= this.#cleanAfter) {
      await cleanBrowserSignup(db);
      this.#cleanAfter = +this.#now() + dayMs;
    }
  }

  /**
   * After a browser is closed for good: its exit is free once it has a new password, and the
   * person's names for it go. Also forgets unused invitations, keeping any place in line.
   */
  async sweep(db: Db = this.#db) {
    const closed = await db
      .selectFrom("cloudComputers as c")
      .select(["c.id", "c.deploymentId"])
      .where("c.browserOnly", "=", true)
      .where("c.deletionRequestedAt", "is not", null)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom("cloudComputerBrowsers as b")
              .select("b.browser")
              .whereRef("b.computerId", "=", "c.id")
              .where("b.state", "!=", "closed"),
          ),
        ),
      )
      .where((eb) =>
        eb.or([
          eb.exists(
            eb
              .selectFrom("cloudBrowserSecondExits as e")
              .select("e.id")
              .whereRef("e.computerId", "=", "c.id"),
          ),
          eb.exists(
            eb
              .selectFrom("cloudComputerBrowsers as b")
              .select("b.browser")
              .whereRef("b.computerId", "=", "c.id")
              .where("b.name", "is not", null),
          ),
        ]),
      )
      .orderBy("c.id")
      .execute();
    for (const { id, deploymentId } of closed)
      await db.transaction().execute(async (tx) => {
        if (!deploymentId?.startsWith(publicDeploymentPrefix))
          await tx
            .updateTable("cloudBrowserSecondExits")
            .set({ computerId: null, needsRotation: true })
            .where("computerId", "=", id)
            .execute();
        const named = await tx
          .selectFrom("cloudComputerBrowsers")
          .select("browser")
          .where("computerId", "=", id)
          .where("name", "is not", null)
          .orderBy("browser")
          .forNoKeyUpdate()
          .execute();
        for (const { browser } of named)
          await tx
            .updateTable("cloudComputerBrowsers")
            .set({ name: null })
            .where("browser", "=", browser)
            .execute();
      });
    await db.transaction().execute(async (tx) => {
      const over = await tx
        .selectFrom("admissions")
        .select(["email", "what", "accountId", "waitingSince"])
        .where("enteredAt", "is", null)
        .where("agreedTo", "is", null)
        .where("endsAt", "is", null)
        .where((eb) => {
          const cutoff = new Date(+this.#now() - forgottenAfterMs);
          return eb.or([
            eb.and([eb("what", "=", "browser"), eb("invitedUntil", "<=", cutoff)]),
            eb.and([
              eb("what", "=", "computer"),
              eb("waitingSince", "is", null),
              eb("invitedUntil", "<", cutoff),
            ]),
          ]);
        })
        .orderBy("email")
        .orderBy("what")
        // FOR UPDATE: rows without a place in line are deleted below.
        .forUpdate()
        .skipLocked()
        .execute();
      for (const { email, what: door, accountId, waitingSince } of over) {
        // An invitation can predate the person's first sign-in.
        const named = accountId ? { id: accountId, email } : await this.#named(tx, email);
        if (await this.#stopped(tx, named)) continue;
        if (named.id) {
          if (await this.#computer(tx, named.id)) continue;
          const buying = await tx
            .selectFrom("cloudComputerCheckouts")
            .select("requestId")
            .where("accountId", "=", named.id)
            .where("status", "=", "open")
            .executeTakeFirst();
          if (buying) continue;
        }
        if (waitingSince === null)
          await tx
            .deleteFrom("admissions")
            .where("email", "=", email)
            .where("what", "=", door)
            .execute();
        else
          await tx
            .updateTable("admissions")
            .set({ invitedAt: null, invitedUntil: null })
            .where("email", "=", email)
            .where("what", "=", door)
            .execute();
      }
    });
  }

  // ---- Rows ----

  async #settings(db: Db, lock = false) {
    return db
      .selectFrom("admissionSettings")
      .selectAll()
      .where("what", "=", what)
      .$if(lock, (query) => query.forNoKeyUpdate())
      .executeTakeFirstOrThrow();
  }
  /** How many people have one. A place is free again when the browser is closed for good. */
  async #taken(db: Db, fleet: typeof secondFleet | typeof publicFleet = secondFleet) {
    const { n } = await db
      .selectFrom("cloudComputers as c")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("c.browserOnly", "=", true)
      .where(
        "c.deploymentId",
        fleet === publicFleet ? "like" : "not like",
        publicDeploymentPrefix + "%",
      )
      .where((eb) =>
        eb.or([
          eb("c.deletionRequestedAt", "is", null),
          eb.exists(
            eb
              .selectFrom("cloudComputerBrowsers as b")
              .select("b.browser")
              .whereRef("b.computerId", "=", "c.id")
              .where("b.state", "=", "closing"),
          ),
        ]),
      )
      .executeTakeFirstOrThrow();
    return Number(n);
  }
  async #account(db: Db, accountId: ControlPlaneAccountId, lock = false) {
    const row = await db
      .selectFrom("users")
      .select(["id", "email", "displayName", "createdAt", "deletionFencedUntil", "cloudStopped"])
      .where("id", "=", accountId)
      // An address nobody has proven is nobody's invitation.
      .where("emailVerified", "=", true)
      .$if(lock, (query) => query.forNoKeyUpdate())
      .executeTakeFirst();
    return row && { ...row, email: normalizeIdentityEmail(row.email) as string };
  }
  /** Before a row that names them is written: an Account that is being deleted takes them so.
   * Answers which are still there. */
  async #holdAccounts(tx: Tx, people: readonly Named[]) {
    const ids = people.flatMap(({ id }) => id ?? []);
    if (!ids.length) return new Set<ControlPlaneAccountId>();
    const rows = await tx
      .selectFrom("users")
      .select("id")
      .where("id", "in", ids)
      .orderBy("id")
      .forKeyShare()
      .execute();
    return new Set(rows.map(({ id }) => id));
  }
  /** Their row, or the one of their address that nobody has signed in with yet. */
  #person(db: Db, { id, email }: Named, lock = false, door: What = what) {
    return (
      db
        .selectFrom("admissions")
        .selectAll()
        .select(stillWaits(door).as("stillWaits"))
        .where("what", "=", door)
        .where((eb) =>
          eb.or([
            ...(id ? [eb("accountId", "=", id)] : []),
            eb.and([eb("accountId", "is", null), eb("email", "=", email)]),
          ]),
        )
        // Their own first, should their address have changed.
        .orderBy("accountId")
        .limit(1)
        .$if(lock, (query) => query.forNoKeyUpdate())
        .executeTakeFirst()
    );
  }
  async #stopped(db: Db, named: Named) {
    return db
      .selectFrom("stoppedPeople")
      .select("stoppedAt")
      .where(this.#meant(named.id, await this.#knownBy(db, named)))
      .executeTakeFirst();
  }
  /** By their Account; and when they come back with another one, by their address or their sign-in. */
  #meant(id: ControlPlaneAccountId | null, knownBy: readonly string[]) {
    return sql<boolean>`(account_id = ${id} or known_by && ${knownBy}::text[])`;
  }
  /** Their address, and the number Google or Apple gives them, which stays when the address
   * changes. */
  async #knownBy(db: Db, { id, email }: Named) {
    const ways = id
      ? await db
          .selectFrom("authAccounts")
          .select(["providerId", "accountId"])
          .where("userId", "=", id)
          .orderBy("id")
          .execute()
      : [];
    return [`email:${email}`, ...ways.map((way) => `${way.providerId}:${way.accountId}`)].map(
      this.#keyed,
    );
  }
  /** Adds to what a stopped person is known by. */
  #learn(tx: Tx, id: ControlPlaneAccountId | null, knownBy: readonly string[]) {
    return tx
      .updateTable("stoppedPeople")
      .set({
        ...(id ? { accountId: id } : {}),
        knownBy: sql<
          string[]
        >`array(select distinct one from unnest(known_by || ${knownBy}::text[]) one order by one)`,
      })
      .where(this.#meant(id, knownBy))
      .execute();
  }
  /** The same people count towards a place on the page and appear on the operator's list. */
  #waiting(door: What, now: Date) {
    return this.#db
      .selectFrom("admissions")
      .where("what", "=", door)
      .where("waitingSince", "is not", null)
      .where(stillWaits(door))
      .where((eb) =>
        eb.or([
          eb("invitedUntil", "is", null),
          eb("invitedUntil", "<=", now),
          eb("enteredAt", "is not", null),
        ]),
      );
  }
  /** How many have waited at least as long, they themselves among them. */
  async #number({ email, waitingSince, what: door }: Person) {
    const { n } = await this.#waiting(door, this.#now())
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where((eb) =>
        eb.or([
          eb("waitingSince", "<", waitingSince),
          eb.and([eb("waitingSince", "=", waitingSince), eb("email", "<=", email)]),
        ]),
      )
      .executeTakeFirstOrThrow();
    return Number(n);
  }
  #write(
    tx: Tx,
    email: string,
    change: Partial<Omit<AdmissionTable, "email" | "what">>,
    door: What = what,
  ) {
    return tx
      .insertInto("admissions")
      .values({ email, what: door, ...change })
      .onConflict((o) => o.columns(["email", "what"]).doUpdateSet(change))
      .execute();
  }
  /** Nothing is kept of somebody about whom there is nothing left to say. */
  #forgetEmpty(tx: Tx, email: string, door: What = what) {
    return tx
      .deleteFrom("admissions")
      .where("email", "=", email)
      .where("what", "=", door)
      .where("waitingSince", "is", null)
      .where("invitedAt", "is", null)
      .execute();
  }
  /** Whom an operator means: an address, or the ID of an Account. */
  async #named(db: Db, person: string): Promise<Named> {
    const id = ControlPlaneAccountIdSchema.safeParse(person).data;
    if (id) {
      const account = await this.#account(db, id);
      if (!account) throw new ControlPlaneError("not_found", `No Account ${id}`);
      return { id: account.id, email: account.email };
    }
    let email: string;
    try {
      email = normalizeIdentityEmail(person);
    } catch {
      throw new ControlPlaneError("bad_request", `${person} is no email address`);
    }
    const account = await db
      .selectFrom("users")
      .select("id")
      .where(sql<string>`lower(email)`, "=", email)
      .where("emailVerified", "=", true)
      .executeTakeFirst();
    return { id: account?.id ?? null, email };
  }
  /** What the person has now: a Cloud Computer, or a row of ours. Never one that is being deleted. */
  #computer(db: Db, accountId: ControlPlaneAccountId, lock = false, onlyReal = false) {
    return (
      db
        .selectFrom("cloudComputers")
        .select(["id", "browserOnly"])
        .where("accountId", "=", accountId)
        .where("deletionRequestedAt", "is", null)
        .where((eb) => eb.or([eb("browserOnly", "=", true), eb("tombstonedAt", "is", null)]))
        .$if(onlyReal, (query) => query.where("browserOnly", "=", false))
        // Ours first: it holds the browser that this person uses (`CloudBrowsers.ofAccount`).
        .orderBy("browserOnly", "desc")
        .orderBy("id")
        .limit(1)
        .$if(lock, (query) => query.forNoKeyUpdate())
        .executeTakeFirst()
    );
  }
  async #closing(accountId: ControlPlaneAccountId, db: Db = this.#db) {
    const row = await db
      .selectFrom("cloudComputerBrowsers as b")
      .innerJoin("cloudComputers as c", "c.id", "b.computerId")
      .select("b.browser")
      .where("c.accountId", "=", accountId)
      .where("c.browserOnly", "=", true)
      .where("b.state", "=", "closing")
      .executeTakeFirst();
    return row !== undefined;
  }
  /** Turns a row off with this word, or on. Turning it off ends every page (`cloud_browser_retire`),
   * and the browsers themselves with whatever runs in them. */
  async #hold(tx: Tx, id: CloudComputerId, word: string | false, accountStopped = false) {
    if (word) await this.#browsers.lockToEnd(tx, id);
    await tx
      .updateTable("cloudComputers")
      .set({
        state: word ? "suspended" : "active",
        operatorSuspension: word || null,
        accountStopped,
        updatedAt: this.#now(),
      })
      .where("id", "=", id)
      .execute();
    await this.#browsers.hold(tx, id, word !== false);
  }
}
