import { setTimeout as delay } from "node:timers/promises";
import {
  OpensteerError,
  raisedBeforeEffect,
  TabIdSchema,
  type RunnerId,
  type AuthSessionId,
  type UserId,
} from "@opensteer/core";
import {
  HostedOpenResultSchema,
  hostedBrowserIdSchema,
  type HostedOpen,
} from "@opensteer/protocol";
import { systemClock, type Clock } from "@opensteer/shared/clock";
import { DeadlineDrain } from "@opensteer/shared/deadlineDrain";
import { outsideName } from "@opensteer/shared/outsideName";
import { sql } from "kysely";
import { z } from "zod";
import type { OpensteerStore, TabRecord, TabWrite } from "@opensteer/database";
import { homeKeepsBrowsersHeader } from "@opensteer/control-plane-protocol/browser-exit";
import type { BrowserPlacement } from "@opensteer/protocol";
import { confirmedCommandFailure } from "../commands/command-effect.js";
import { browserNotOpened } from "./browser-not-opened.js";
import { takeInOrderedBrowser, type HostedCatalog } from "./hosted-catalog.js";

/** The name a cloud profile gets from what somebody typed. */
export const profileName = (asked: string) => outsideName(asked, 120) || "Browser profile";

const unavailable = () =>
  new OpensteerError({ code: "runner_offline", message: "Cloud browser unavailable." });
/** A cloud browser as the Account names it, or as this Home remembers it. */
export interface PlacedBrowser {
  readonly browserId: string;
  readonly main: boolean;
  readonly name?: string | undefined;
  readonly colour?: number | undefined;
  /** The Account's own word that nothing of it is left. That it is not listed says less. */
  readonly erased?: true | undefined;
  /** And that it was the person who erased it. Without this word its profile stays, marked. */
  readonly erasedByPerson?: true | undefined;
}
export interface HostedPlacement {
  readonly browsers: readonly PlacedBrowser[];
  /** The Account answered just now. Otherwise this is what the Home had, and says nothing about it. */
  readonly confirmed: boolean;
  /** It answered as before it kept a list. Such a one refuses a request that names a browser. */
  readonly earlier?: boolean;
  /** How many more browsers it makes for this computer. Not said by one that makes none. */
  readonly room?: number | undefined;
}
const placementAnswer = z.object({
  hosted: z.object({ browserId: hostedBrowserIdSchema }).nullable(),
  deviceExit: z.boolean().optional(),
  /** Every browser, from an Account that keeps a list. */
  browsers: z
    .array(
      z.object({
        browserId: hostedBrowserIdSchema,
        main: z.boolean(),
        name: z.string().optional(),
        colour: z.int().nonnegative().optional().catch(undefined),
        erased: z.literal(true).optional(),
        erasedByPerson: z.literal(true).optional(),
      }),
    )
    .optional(),
  room: z.number().int().nonnegative().optional(),
});
const madeAnswer = z.union([
  z.object({
    made: z.boolean().optional(),
    browser: z.object({ browserId: hostedBrowserIdSchema, erased: z.boolean().optional() }),
  }),
  z.object({ noRoom: z.literal(true), limit: z.number().int().positive() }),
]);
export class HostedAccount {
  readonly #store: OpensteerStore;
  readonly #origin: URL;
  readonly #fetch: typeof fetch;
  constructor(store: OpensteerStore, origin: URL, send: typeof fetch = fetch) {
    this.#store = store;
    this.#origin = origin;
    this.#fetch = send;
  }
  async call(
    action:
      | "device"
      | "device/beat"
      | "device/remove"
      | "exit/set"
      | "exit/read"
      | "placement"
      | "open"
      | "end"
      | "agent"
      | "make"
      | "name"
      | "erase",
    body: object,
    signal?: AbortSignal,
  ) {
    const link = await this.#store.database
      .selectFrom("personalRemoteAccountLink")
      .select("hostCredential")
      .where("singletonKey", "=", "opensteer-account")
      .where("state", "=", "active")
      .executeTakeFirst();
    if (!link?.hostCredential) {
      if (action === "open" || action.startsWith("device") || action.startsWith("exit/"))
        throw unavailable();
      return action === "placement" ? undefined : null;
    }
    // Placement runs before the Home can listen. It has a saved-profile
    // fallback, unlike calls that may need to start a browser.
    const timeout = AbortSignal.timeout(action === "placement" && !signal ? 2_000 : 12_000);
    const response = await this.#fetch(
      new URL("/v1/cloud-computers/browser/" + action, this.#origin),
      {
        method: "POST",
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: {
          authorization: "Bearer " + link.hostCredential,
          "content-type": "application/json",
          ...(action === "placement" ? { [homeKeepsBrowsersHeader]: "1" } : {}),
        },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) throw unavailable();
    return (await response.json()) as unknown;
  }
  deviceExit = false;
  async placement(runnerId: RunnerId, signal?: AbortSignal): Promise<HostedPlacement | undefined> {
    const answer = await this.call("placement", {}, signal).catch(() => undefined);
    const parsed = placementAnswer.safeParse(answer);
    if (parsed.success && parsed.data.hosted) {
      const { hosted, browsers = [], deviceExit } = parsed.data;
      this.deviceExit = deviceExit === true;
      const main = { ...browsers.find((b) => b.browserId === hosted.browserId), ...hosted };
      return {
        browsers: [
          { ...main, main: true, erased: undefined, erasedByPerson: undefined },
          ...browsers
            .filter((b) => b.browserId !== hosted.browserId)
            .map((b) => ({ ...b, main: false })),
        ],
        confirmed: true,
        earlier: parsed.data.browsers === undefined,
        room: parsed.data.room,
      };
    }
    if (signal?.aborted) return;
    // A saved catalog is usable while Account is unavailable. Opening it still
    // goes through Account, and only a fresh assignment ends the retry loop.
    const saved = await this.#store.database
      .selectFrom("browserProfiles")
      .select("hostedBrowserId")
      .where("homeRunnerId", "=", runnerId)
      .where("hostedBrowserId", "is not", null)
      .where("archivedAt", "is", null)
      // The first one stands for the main one until the Account says which it is.
      .orderBy("createdAt")
      .orderBy("id")
      .execute();
    if (!saved.length) return;
    return {
      browsers: saved.map((row, i) => ({ browserId: row.hostedBrowserId!, main: i === 0 })),
      confirmed: false,
    };
  }
}

const pauses = [5_000, 30_000, 300_000] as const;
/**
 * When the Home asks the Account which browsers it has: one question at a time, the next one after
 * 5 s, then 30 s, then every 5 min, however many need it. The pauses start afresh when an answer
 * changed something, and when a person opens a browser.
 */
export class PlacementQuestions {
  /** Answers undefined while there is no computer to ask for. `now()` tells when there is one. */
  readonly #ask: () => Promise<{ changed: boolean; settled: boolean } | undefined>;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #work: Promise<void> | undefined;
  #wanted = false;
  #now = false;
  #asked = 0;
  #earliest = Infinity;
  #closed = false;
  #waiting: (() => void)[] = [];
  constructor(ask: () => Promise<{ changed: boolean; settled: boolean } | undefined>) {
    this.#ask = ask;
  }
  /** Asks, at the next time allowed, until an answer settles it. */
  want() {
    this.#wanted = true;
    this.#plan();
  }
  /** If there is a question, it need not wait for its time. */
  now() {
    this.#now = true;
    this.#asked = 0;
    this.#earliest = 0;
    this.#plan();
  }
  /** Asks now, and waits for the answer to that question, whatever it says. */
  async fresh() {
    if (this.#closed) return;
    // One under way may have been asked before the change that this is about.
    await this.#work;
    if (this.#closed) return;
    const answered = new Promise<void>((resolve) => {
      this.#waiting.push(resolve);
    });
    this.now();
    this.want();
    await answered;
  }
  /** One was asked just now. */
  asked() {
    this.#earliest = Date.now() + pauses[Math.min(this.#asked++, pauses.length - 1)]!;
  }
  async close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    await this.#work;
    for (const answered of this.#waiting.splice(0)) answered();
  }
  #plan() {
    clearTimeout(this.#timer);
    if (this.#closed || !this.#wanted || this.#work || this.#earliest === Infinity) return;
    const run = () => {
      this.#work = this.#run();
    };
    this.#timer = setTimeout(run, Math.max(0, this.#earliest - Date.now()));
    this.#timer.unref();
  }
  async #run() {
    this.#now = false;
    const waiting = this.#waiting.splice(0);
    const answer = await this.#ask().catch((error: unknown) => {
      if (!this.#closed) console.warn("Cloud browser placement failed", error);
      return { changed: false, settled: false };
    });
    if (answer?.changed) this.#asked = 0;
    if (answer?.settled) this.#wanted = false;
    if (!this.#now) {
      if (answer) this.asked();
      else this.#earliest = Infinity;
    }
    this.#work = undefined;
    for (const answered of waiting) answered();
    this.#plan();
  }
}

/** One cloud browser of this Home: its pages, and the connection its agents work through. */
export class HostedBrowser {
  readonly abandonedContexts = new Set<string>();
  readonly catalog: HostedCatalog;
  colour: number | undefined;
  /** What the Account's own answer says against it. Its silence is no answer. */
  missing: "unlisted" | "erased" | undefined;
  readonly #ticket: (signal: AbortSignal) => Promise<unknown>;
  readonly #refused: (person: boolean) => void;
  readonly #ending = new AbortController();
  constructor(
    catalog: HostedCatalog,
    ticket: (signal: AbortSignal) => Promise<unknown>,
    refused: (person: boolean) => void,
  ) {
    this.catalog = catalog;
    this.#ticket = ticket;
    this.#refused = refused;
  }
  close() {
    this.#ending.abort();
  }
  /** Every road into this browser asks here first. Nobody is let into one that is missing or gone. */
  admit(person = false) {
    if (this.missing === "unlisted") this.#refused(person);
    if (this.missing || this.#ending.signal.aborted) throw unavailable();
  }
  async agent(caller?: AbortSignal) {
    const patience = AbortSignal.timeout(60000);
    const signal = AbortSignal.any([this.#ending.signal, patience, ...(caller ? [caller] : [])]);
    let full = false;
    try {
      while (!signal.aborted) {
        const answer = await this.#ticket(signal);
        const grant = z.object({ url: z.url({ protocol: /^wss$/ }) }).safeParse(answer);
        if (grant.success) return grant.data.url;
        const wait = z.object({ waiting: z.string() }).safeParse(answer);
        if (!wait.success) throw unavailable();
        full = wait.data.waiting === "full";
        await delay(1000, undefined, { signal });
      }
    } catch (error) {
      if (!patience.aborted || this.#ending.signal.aborted) throw error;
    }
    throw patience.aborted ? browserNotOpened(full) : unavailable();
  }
}

/**
 * The Home's cloud browsers and their shared sign-outs. Each has sign-ins and grants of its own, so
 * there is no "the" cloud browser: ask by the session, profile or tab at hand, or say `main`.
 */
export class HostedHome {
  exits?: import("./browser-exit.js").BrowserExits;
  /** Called when a browser did not open: the Account may have others now, or be another version. */
  onRefused?: (person: boolean) => void;
  /** Whether the Account last answered as before it kept a list. */
  earlier = false;
  /** How many more browsers the Account makes here. Undefined: it neither makes nor erases any. */
  room: number | undefined;
  /** Asks the Account for the browsers again, and waits until its answer is taken in. */
  refresh?: () => Promise<void>;
  /** The same without waiting, and no more often than anything else asks. */
  refreshSoon?: () => void;
  readonly #account: HostedAccount;
  readonly #browsers = new Map<string, HostedBrowser>();
  readonly #clock: Clock;
  readonly #drain: DeadlineDrain;
  #main: HostedBrowser;
  #batchFull = false;
  /** The end now on its way for each session, by the time written with it. */
  readonly #sending = new Map<AuthSessionId | "agent", { at: number; sent: Promise<void> }>();
  #lastDeliveries: readonly Promise<void>[] = [];
  readonly #ending = new AbortController();
  constructor(
    main: HostedCatalog,
    account: HostedAccount,
    clock: Clock = { ...systemClock, now: Date.now },
  ) {
    this.#account = account;
    this.#main = this.keep(main);
    this.#clock = clock;
    this.#drain = new DeadlineDrain({
      clock,
      drain: () =>
        this.#drainPass().catch((error: unknown) => {
          // Whoever waits for an end hears of it. It cannot show that nothing waits, so look again.
          const failed = Promise.reject(error);
          failed.catch(() => undefined);
          this.#lastDeliveries = [failed];
          return new Date(this.#clock.now() + 1_000);
        }),
    });
    this.#drain.start();
  }
  /** The one meant where nothing names a profile. */
  get main() {
    return this.#main;
  }
  /** Adds a browser, or finds the one there is. */
  keep(catalog: HostedCatalog, main = false) {
    const { browserId } = catalog;
    let browser = this.#browsers.get(browserId);
    if (!browser) {
      const made: HostedBrowser = new HostedBrowser(
        catalog,
        (signal) => this.#ask(made, "agent", {}, signal),
        (person) => this.onRefused?.(person),
      );
      this.#browsers.set(browserId, (browser = made));
    }
    if (main) this.#main = browser;
    return browser;
  }
  /** Lets go of one that held nothing. Never the main one. */
  drop(browserId: string) {
    const browser = this.#browsers.get(browserId);
    if (!browser || browser === this.#main) return;
    this.#browsers.delete(browserId);
    browser.close();
  }
  ofBrowser(browserId: string) {
    return this.#browsers.get(browserId);
  }
  ofSession(sessionId: string | null | undefined) {
    return this.#find((catalog) => catalog.sessionId === sessionId);
  }
  ofProfile(profileId: string | null | undefined) {
    return this.#find((catalog) => catalog.profileId === profileId);
  }
  ofTab(row: TabRecord | TabWrite) {
    return this.#find((catalog) => catalog.owns(row));
  }
  /** Whether this computer's browsers are cloud browsers. */
  runs(runnerId: RunnerId | null | undefined) {
    return this.#main.catalog.runnerId === runnerId;
  }
  #find(test: (catalog: HostedCatalog) => boolean) {
    for (const browser of this.#browsers.values()) if (test(browser.catalog)) return browser;
    return undefined;
  }
  /** One row for the computer, as apps hold them. */
  get placement(): BrowserPlacement {
    const others = [...this.#browsers.values()].filter((browser) => browser !== this.#main);
    return {
      ...this.#main.catalog.placement,
      available: !this.#main.missing,
      ...(this.room === undefined ? {} : { hostedRoom: this.room }),
      ...(others.length
        ? {
            hostedOthers: others.map(({ catalog, missing }) => ({
              ...catalog.placement.hosted!,
              ...(missing ? { missing } : {}),
            })),
          }
        : {}),
    };
  }
  /**
   * Has the Account make a further browser, once for each key, and takes it in like every other: with
   * the next list. So one whose answer is lost is not lost. It appears when the Account names it.
   */
  async make(key: string, name: string, replacementKey?: (erased: string) => string) {
    const unconfirmed = () =>
      new OpensteerError({
        code: "runner_offline",
        reason: "outcome-unknown",
        message: "Couldn’t confirm the new profile. It appears here if it was made.",
      });
    const refused = (message: string) => new OpensteerError({ code: "conflict", message });
    if (this.room === undefined)
      throw raisedBeforeEffect(refused("This cloud browser has one profile."));
    const known = new Set(this.#browsers.keys());
    const order = async (key: string) => {
      const answer = madeAnswer.safeParse(
        await this.#account.call("make", { key, name }).catch(() => {
          void this.refresh?.();
          throw unconfirmed();
        }),
      ).data;
      if (!answer) throw unavailable();
      return answer;
    };
    let answer = await order(key);
    // The Account remembers erased orders even when the Home lost their first answer.
    const erased = new Set<string>();
    while (replacementKey && "browser" in answer && answer.browser.erased) {
      const id = answer.browser.browserId;
      if (erased.size >= 8 || erased.has(id))
        throw confirmedCommandFailure(
          refused(
            "Too many deleted profiles. Opensteer couldn’t make a new browser for this agent.",
          ),
        );
      erased.add(id);
      answer = await order(replacementKey(id));
    }
    if ("noRoom" in answer) {
      void this.refresh?.();
      throw confirmedCommandFailure(
        refused(
          answer.limit === 1
            ? "This cloud browser has one profile."
            : `This Cloud Computer has room for ${answer.limit} browser profiles.`,
        ),
      );
    }
    if (answer.browser.erased) throw confirmedCommandFailure(refused("This profile was deleted."));
    // Consent orders stay private until recordHostedConsent commits the dedication.
    if (key.startsWith("consent_")) await this.refresh?.();
    else if (this.refresh)
      await takeInOrderedBrowser(this.#main.catalog, answer.browser.browserId, this.refresh);
    const made = this.#browsers.get(answer.browser.browserId);
    if (!made) throw unconfirmed();
    return {
      catalog: made.catalog,
      made: answer.made === true && !known.has(answer.browser.browserId),
    };
  }
  /** Tells the Account the person's name for a browser. */
  async name(browserId: string, name: string) {
    const answer = await this.#account.call("name", { browserId, name });
    return z.object({ browser: z.object({}) }).safeParse(answer).success;
  }
  /** Has the Account erase what is in a browser. Undefined: it knows no such browser of this Home. */
  async erase(browserId: string): Promise<"erasing" | "erased" | undefined> {
    const answer = z
      .object({ erasing: z.literal(true).optional(), erased: z.literal(true).optional() })
      .parse(await this.#account.call("erase", { browserId }));
    return answer.erased ? "erased" : answer.erasing ? "erasing" : undefined;
  }
  /**
   * Asks the Account to open this browser, by name: without one it would open its main browser,
   * whichever this Home takes for that. Only one that has answered as an earlier version is asked
   * without a name, and only for the browser that answer named.
   */
  async #ask(
    browser: HostedBrowser,
    action: "open" | "agent",
    body: object,
    signal?: AbortSignal,
    person = false,
  ) {
    browser.admit(person);
    const { browserId } = browser.catalog;
    if (this.earlier && browser !== this.#main) throw unavailable();
    const answer = await this.#account
      .call(action, { ...body, ...(this.earlier ? {} : { browserId }) }, signal)
      .catch((error: unknown) => {
        if (!signal?.aborted && !(error instanceof SyntaxError)) this.onRefused?.(person);
        throw error;
      });
    if (z.object({ closed: z.literal(true) }).safeParse(answer).success) this.onRefused?.(person);
    return answer;
  }
  /** Something may have ended or been opened. The database says so of every end, whoever wrote it. */
  wake() {
    if (this.#ending.signal.aborted) return;
    this.#drain.wake();
  }
  settled() {
    return this.#drain.settled();
  }
  close() {
    this.exits?.close();
    this.#ending.abort();
    this.#lastDeliveries = [];
    void this.#drain.close();
    for (const browser of this.#browsers.values()) browser.close();
  }
  check(ownerId: UserId, browserId: string) {
    const browser = this.#browsers.get(browserId);
    if (browser?.catalog.ownerId !== ownerId)
      throw new OpensteerError({ code: "not_found", message: "Browser unavailable." });
    return browser;
  }
  async open(
    ownerId: UserId,
    sessionId: AuthSessionId,
    input: HostedOpen,
    signal?: AbortSignal,
    parent?: string,
  ) {
    const browser = this.check(ownerId, input.browserId);
    const { catalog } = browser;
    if (!input.watch && input.update && this.earlier) throw unavailable();
    const request = input.watch
      ? { watch: true, tab: await catalog.watch(TabIdSchema.parse(input.tabId)) }
      : input.update
        ? { update: input.update }
        : {};
    const db = catalog.store.database;
    const session = await db.transaction().execute(async (tx) => {
      const current = await tx
        .selectFrom("authSessions")
        // A website's sign-in has its Account grant here too, also from before this Home moved.
        .leftJoin("personalRemoteSessions as remote", "remote.authSessionId", "authSessions.id")
        .select([
          "authSessions.createdAt",
          "authSessions.expiresAt",
          "authSessions.absoluteExpiresAt",
          "authSessions.grantId",
          "remote.accountGrantId",
        ])
        .where("authSessions.id", "=", sessionId)
        .where("authSessions.userId", "=", ownerId)
        .where("authSessions.expiresAt", ">", new Date(this.#clock.now()))
        .where("authSessions.absoluteExpiresAt", ">", new Date(this.#clock.now()))
        .forShare("authSessions")
        .executeTakeFirst();
      if (!current) return;
      const expiresAt = new Date(Math.min(+current.expiresAt, +current.absoluteExpiresAt));
      const saved = await tx
        .insertInto("hostedBrowserSessions")
        .values({ sessionId, expiresAt })
        .onConflict((o) =>
          o
            .column("sessionId")
            .doUpdateSet({ expiresAt })
            .where("hostedBrowserSessions.ended", "=", false),
        )
        .returning("sessionId")
        .executeTakeFirst();
      if (!saved) return;
      return {
        deviceSessionId: sessionId,
        signedInAt: current.createdAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
        grantId: current.grantId ?? current.accountGrantId,
      };
    });
    if (!session) return { signedOut: true } as const;
    this.wake();
    // A Watch asks by itself, again and again. Any other opening is a person's.
    const reply = await this.#ask(
      browser,
      "open",
      { ...session, ...request, ...(parent !== undefined && { parent }) },
      signal,
      !input.watch,
    ).catch((error: unknown) => {
      signal?.throwIfAborted();
      if (error instanceof SyntaxError) return undefined;
      throw unavailable();
    });
    const current = await db
      .selectFrom("hostedBrowserSessions")
      .select("sessionId")
      .where("sessionId", "=", sessionId)
      .where("ended", "=", false)
      .where("expiresAt", ">", new Date(this.#clock.now()))
      .executeTakeFirst();
    if (!current) return { signedOut: true } as const;
    const result = HostedOpenResultSchema.safeParse(reply);
    if (!result.success)
      throw new OpensteerError({
        code: "runner_offline",
        reason: "incompatible-browser-reply",
        message: "Account sent an incompatible browser reply. Check for updates and try again.",
      });
    return result.data;
  }
  async endAgents() {
    await this.#main.catalog.store.database
      .insertInto("hostedBrowserSessions")
      .values({ sessionId: "agent", expiresAt: new Date(this.#clock.now()), ended: true })
      // A second end can arrive before the first acknowledgement. Give it
      // a distinct delivery stamp even if both were queued in one millisecond.
      .onConflict((o) =>
        o.column("sessionId").doUpdateSet({
          ended: true,
          expiresAt: sql<Date>`greatest(excluded.expires_at, hosted_browser_sessions.expires_at + interval '1 millisecond')`,
        }),
      )
      .execute();
    this.wake();
    await this.#drain.settled();
    await Promise.all(this.#lastDeliveries);
  }
  async #expire(sessionId: AuthSessionId, expiresAt: Date) {
    // An ordinary Home request can extend the sign-in without opening
    // the browser. Lock in the same order as open and the logout trigger.
    return this.#main.catalog.store.database.transaction().execute(async (tx) => {
      const signedIn = await tx
        .selectFrom("authSessions")
        .select(["expiresAt", "absoluteExpiresAt"])
        .where("id", "=", sessionId)
        .where("userId", "=", this.#main.catalog.ownerId)
        .forShare()
        .executeTakeFirst();
      const until =
        signedIn && new Date(Math.min(+signedIn.expiresAt, +signedIn.absoluteExpiresAt));
      const live = until !== undefined && +until > this.#clock.now();
      const row = await tx
        .updateTable("hostedBrowserSessions")
        .set(live ? { expiresAt: until } : { ended: true })
        .where("sessionId", "=", sessionId)
        .where("ended", "=", false)
        .where("expiresAt", "=", expiresAt)
        .returning("ended")
        .executeTakeFirst();
      return row?.ended;
    });
  }
  async #drainPass(): Promise<Date | null> {
    if (this.#ending.signal.aborted) return null;
    const db = this.#main.catalog.store.database;
    const now = this.#clock.now();
    // A send that ends during the read may have settled a row the read still returns.
    const before = new Map(this.#sending);
    const rows = await db
      .selectFrom("hostedBrowserSessions")
      .select(["sessionId", "expiresAt", "ended"])
      .orderBy("ended", "desc")
      .orderBy("expiresAt")
      .limit(32)
      .execute();
    this.#batchFull = rows.length === 32;
    // The database's word of an end can be lost with a connection that died silently.
    let nextWake = now + 30_000;
    const deliveries: Promise<void>[] = [];
    for (const { sessionId, expiresAt, ended } of rows) {
      if (!ended && +expiresAt > now) {
        nextWake = Math.min(nextWake, +expiresAt);
        continue;
      }
      // An undelivered sign-out is tried again every second.
      nextWake = Math.min(nextWake, now + 1_000);
      const under = this.#sending.get(sessionId);
      const last = under ?? before.get(sessionId);
      // One at a time, and never the same end twice. A later one goes as soon as it is read.
      if (last && (under || last.at === +expiresAt)) {
        deliveries.push(last.sent);
        continue;
      }
      // Deliver asynchronously so a slow Account reply cannot delay another sign-out.
      const sent = this.#deliver(sessionId, expiresAt, ended).finally(() =>
        this.#sending.delete(sessionId),
      );
      void sent.catch(() => undefined);
      this.#sending.set(sessionId, { at: +expiresAt, sent });
      deliveries.push(sent);
    }
    this.#lastDeliveries = deliveries;
    return new Date(nextWake);
  }
  async #deliver(sessionId: AuthSessionId | "agent", expiresAt: Date, ended: boolean) {
    if (this.#ending.signal.aborted) return;
    const db = this.#main.catalog.store.database;
    if (!ended) {
      // Extended meanwhile. The pass that found it due has armed the next look.
      if (sessionId === "agent" || !(await this.#expire(sessionId, expiresAt))) return;
    }
    const answer = await this.#account.call(
      "end",
      { deviceSessionId: sessionId === "agent" ? null : sessionId },
      this.#ending.signal,
    );
    if (z.object({ queued: z.literal(true) }).safeParse(answer).success) {
      const deleted = await db
        .deleteFrom("hostedBrowserSessions")
        .where("sessionId", "=", sessionId)
        .where("ended", "=", true)
        .where("expiresAt", "=", expiresAt)
        .returning("sessionId")
        .executeTakeFirst();
      if (deleted && this.#batchFull) this.wake();
    }
  }
}
