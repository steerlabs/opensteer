import { randomUUID } from "node:crypto";
import {
  CloudComputerIdSchema,
  ControlPlaneAccountIdSchema,
  type CloudComputerId,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import { normalizeIdentityEmail } from "@opensteer/core";
import { sql, type Generated, type Kysely, type Selectable, type Transaction } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import { newBrowserOnlyDeployment, secondFleet } from "./browser-fleet.js";
import { z } from "zod";
import { issueCloudBrowser, type CloudBrowsers } from "./cloud-browser.js";
import { givenBilling, isGiven } from "./given.js";

/**
 * People who have a cloud browser and no Opensteer. A browser belongs to a Cloud Computer's row, so
 * each has one of those, marked `browser_only`. No computer is ever made for it: the row counts as
 * one that is gone (`tombstoned_at`) from its first moment, so everything that builds, counts,
 * bills, watches or shows computers passes it by, an earlier Account included (the migration says
 * why that matters). Only the browser's own code looks at the mark.
 *
 * Nobody pays for one: the billing pass goes by these rows too.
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

const personalAddress = (email: string) =>
  personalDomains.has(email.slice(email.lastIndexOf("@") + 1));

/** The version of a text, as it stands on it. */
export const BrowserTermsSchema = z.string().regex(/^[\w.-]{1,40}$/u);

/** What an app says to the person. One it does not know, it takes for `unavailable`. */
export type BrowserAccess =
  "ready" | "invited" | "full" | "invitation" | "stopped" | "deleting" | "unavailable";

const dayMs = 24 * 60 * 60_000;
/** From when the list names somebody whose time is ending: they are written to by hand. */
const endsSoonMs = 14 * dayMs;
/** How long the address of somebody who never came is kept after their invitation ended. */
const forgottenAfterMs = 30 * dayMs;
/** What a stopped row says of itself (`operator_suspension`). */
const pausedWord = "paused";
const stoppedWord = "stopped";

const conflict = (message: string) => new ControlPlaneError("conflict", message);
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
const invited = (person: Person | undefined, now: Date) =>
  !!person?.invitedUntil && !person.enteredAt && person.invitedUntil > now;

type Browsers = Pick<
  CloudBrowsers,
  "hasSecondFleet" | "hold" | "lockToEnd" | "ofAccount" | "unreturned"
>;

export class BrowserOnly {
  readonly #db: Db;
  readonly #browsers: Browsers;
  readonly #now: () => Date;
  readonly #keyed: (text: string) => string;
  constructor(
    db: Db,
    options: {
      readonly browsers: Browsers;
      readonly now: () => Date;
      /** A digest made with the Account's key. */
      readonly keyed: (text: string) => string;
    },
  ) {
    this.#db = db;
    this.#browsers = options.browsers;
    this.#now = options.now;
    this.#keyed = options.keyed;
  }

  /** Where this person stands. Asking changes nothing. */
  async access(accountId: ControlPlaneAccountId) {
    const account = await this.#account(this.#db, accountId);
    if (!account) throw new ControlPlaneError("not_found", "Account was not found");
    const [computer, person] = await Promise.all([
      this.#browsers.ofAccount(accountId),
      this.#person(this.#db, account),
    ]);
    const access = await this.#word(account, computer, person);
    const waits =
      access === "invitation" && person?.waitingSince && person.stillWaits ? person : undefined;
    const own = computer?.browserOnly === true && computer.current;
    return {
      access,
      label: account.email,
      waiting: waits !== undefined,
      // Their number in the line, from 1.
      ...(waits ? { number: await this.#number(waits) } : {}),
      // What they have to agree to, as `enter` wants it back.
      ...(access === "invited" ? { terms: (await this.#settings(this.#db)).terms } : {}),
      canDelete: own,
      ...(own && person?.endsAt ? { endsAt: person.endsAt } : {}),
    };
  }
  async #word(
    account: Named & { id: ControlPlaneAccountId },
    computer: Awaited<ReturnType<CloudBrowsers["ofAccount"]>>,
    person: Person | undefined,
  ): Promise<BrowserAccess> {
    // A Cloud Computer's browser follows its computer, whatever is written here.
    const theirs = computer?.current ? computer : undefined;
    if (!theirs && (await this.#closing(account.id))) return "deleting";
    if ((!theirs || theirs.browserOnly) && (await this.#stopped(this.#db, account)))
      return "stopped";
    if (theirs) return theirs.usable ? "ready" : "unavailable";
    if (!invited(person, this.#now())) return "invitation";
    const settings = await this.#settings(this.#db);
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
      if (!this.#open(settings) || settings.terms !== terms) return;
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

  async #create(tx: Tx, accountId: ControlPlaneAccountId, browserLimit: number, now: Date) {
    const id = CloudComputerIdSchema.parse(`cc_${randomUUID()}`);
    // No Home can have this one: it is not a Deployment's ID.
    const deploymentId = newBrowserOnlyDeployment();
    await tx
      .insertInto("cloudComputers")
      .values({
        ...givenBilling(),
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
        billingSettledAt: now,
        generation: 1,
        // Never resolves (RFC 2606), so no page can say it is this computer's.
        hostname: `${id.replace("_", "-")}.invalid`,
        region: "none",
        serverType: "none",
        release: "{}",
        billingCurrency: "usd",
        readinessStartedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .execute();
    // On the second service from birth, also while there is none: then it waits.
    await issueCloudBrowser(tx, id, deploymentId, secondFleet);
  }

  /** "Tell me when there is room", with the address their sign-in proved. */
  async wait(accountId: ControlPlaneAccountId, join: boolean) {
    await this.line(accountId, what, join);
    return this.access(accountId);
  }

  /** Puts somebody into the line for one of the two, or takes them out. Whoever is in it keeps
   * their turn; whoever has what they would wait for, or is stopped, doesn't get into it. */
  async line(accountId: ControlPlaneAccountId, door: What, join: boolean) {
    await this.#db.transaction().execute(async (tx) => {
      const account = await this.#account(tx, accountId, true);
      if (!account) return;
      const person = await this.#person(tx, account, true, door);
      if (join) {
        if (person?.waitingSince && person.stillWaits) return;
        if (await this.#stopped(tx, account)) return;
        const has = await this.#computer(tx, accountId, false, door === "computer");
        if (has) return;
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
    const [person, stopped, ways, browsers, apps] = await Promise.all([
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
    ]);
    return {
      madeAt: this.#now().toISOString(),
      account: {
        address: account.email,
        name: account.displayName,
        since: account.createdAt,
        signsInWith: ways.map((way) => way.providerId),
      },
      place: person
        ? {
            waitingSince: person.waitingSince,
            invitedAt: person.invitedAt,
            invitedUntil: person.invitedUntil,
            cameInAt: person.enteredAt,
            agreedToTerms: person.agreedTo,
            endsAt: person.endsAt,
          }
        : null,
      stoppedAt: stopped?.stoppedAt ?? null,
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
        "What is in the browser itself: bookmarks, history, passwords, sign-ins and downloads.",
    };
  }

  // ---- The operator ----

  async settings() {
    return { ...(await this.#settings(this.#db)), taken: await this.#taken(this.#db) };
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
        ...(personalAddress(email)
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
    if (!personalAddress(email))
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

  /**
   * After a browser is closed for good: its exit is free once it has a new password, and the
   * person's names for it go. Also forgets the address of somebody who never came.
   */
  async sweep(db: Db = this.#db) {
    const closed = await db
      .selectFrom("cloudComputers as c")
      .select("c.id")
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
    for (const { id } of closed)
      await db.transaction().execute(async (tx) => {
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
        .select(["email", "what", "accountId"])
        .where("enteredAt", "is", null)
        .where("agreedTo", "is", null)
        .where("endsAt", "is", null)
        .where("waitingSince", "is", null)
        .where("invitedUntil", "<", new Date(+this.#now() - forgottenAfterMs))
        .orderBy("email")
        .orderBy("what")
        // FOR UPDATE: each is deleted below.
        .forUpdate()
        .skipLocked()
        .execute();
      for (const { email, what: door, accountId } of over) {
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
        await tx
          .deleteFrom("admissions")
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
      .select(["places", "browsersEach", "days", "terms", "paused"])
      .where("what", "=", what)
      .$if(lock, (query) => query.forNoKeyUpdate())
      .executeTakeFirstOrThrow();
  }
  /** How many people have one. A place is free again when the browser is closed for good. */
  async #taken(db: Db) {
    const { n } = await db
      .selectFrom("cloudComputers as c")
      .select((eb) => eb.fn.countAll<string>().as("n"))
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
  async #closing(accountId: ControlPlaneAccountId) {
    const row = await this.#db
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
