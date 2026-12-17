import { AuthSessionIdSchema, OpensteerError, type AuthSessionId } from "@opensteer/core";
import type { DatabaseSchema } from "@opensteer/database";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { sql, type Kysely } from "kysely";

/** A browser's tab, or request, by its session and the Account grant that session came from. */
export interface WebsiteSignInTab {
  readonly sessionId: AuthSessionId;
  readonly grantId: string;
}

/** A browser's session here as its row says, with the Account grant it was exchanged from. */
export interface WebsiteSignIn extends WebsiteSignInTab {
  /** When the Account last vouched for the grant, as its session's row records it. */
  readonly confirmedAt: Date;
}

export interface WebsiteSignInStore {
  /** These sessions' rows now, for those with a website sign-in (a deleted one is left out). */
  signIns(sessionIds: readonly AuthSessionId[]): Promise<readonly WebsiteSignIn[]>;
  /** The grant behind this session: null for an app's session, undefined once it is deleted. */
  grantOf(sessionId: AuthSessionId): Promise<string | null | undefined>;
  /** Records that the Account vouched for these sessions' grants then; says which still exist. */
  confirm(sessionIds: readonly AuthSessionId[], at: Date): Promise<ReadonlySet<AuthSessionId>>;
  /** Deletes these sessions (one already gone stays gone). */
  end(sessionIds: readonly AuthSessionId[]): Promise<void>;
}

/** The tabs open now that a browser signed in through the website: the realtime hub holds them. */
export interface WebsiteSignInTabs {
  accountGrants(): readonly WebsiteSignInTab[];
}

export function databaseWebsiteSignIns(database: Kysely<DatabaseSchema>): WebsiteSignInStore {
  return {
    async signIns(sessionIds) {
      if (!sessionIds.length) return [];
      const rows = await database
        .selectFrom("personalRemoteSessions")
        .select(["authSessionId", "accountGrantId", "accountGrantConfirmedAt"])
        .where("authSessionId", "in", [...sessionIds])
        .where("accountGrantId", "is not", null)
        .execute();
      return rows.flatMap(({ authSessionId, accountGrantId, accountGrantConfirmedAt }) =>
        accountGrantId && accountGrantConfirmedAt
          ? [
              {
                sessionId: AuthSessionIdSchema.parse(authSessionId),
                grantId: accountGrantId,
                confirmedAt: accountGrantConfirmedAt,
              },
            ]
          : [],
      );
    },
    async grantOf(sessionId) {
      const row = await database
        .selectFrom("personalRemoteSessions")
        .select("accountGrantId")
        .where("authSessionId", "=", sessionId)
        .executeTakeFirst();
      return row ? row.accountGrantId : undefined;
    },
    async confirm(sessionIds, at) {
      if (!sessionIds.length) return new Set();
      const rows = await database
        .updateTable("personalRemoteSessions")
        .set({ accountGrantConfirmedAt: sql<Date>`greatest(account_grant_confirmed_at, ${at})` })
        .where("authSessionId", "in", [...sessionIds])
        .returning("authSessionId")
        .execute();
      return new Set(rows.map(({ authSessionId }) => AuthSessionIdSchema.parse(authSessionId)));
    },
    async end(sessionIds) {
      if (!sessionIds.length) return;
      await database
        .deleteFrom("authSessions")
        .where("id", "in", [...sessionIds])
        .execute();
    },
  };
}

/** How long the Account's word on a browser's sign-in is taken before it is asked again. */
export const websiteSignInCheckMilliseconds = 30_000;
/**
 * How long a browser stays signed in while the Account can't answer: until an hour after the
 * Account last vouched for it, signed out at the first check after that. An Account that is down,
 * deploying, or can't be reached from this Home (an hour covers those), or that is too old to
 * answer, doesn't sign everyone out.
 */
export const websiteSignInUnconfirmedMilliseconds = 60 * 60_000;
/**
 * The Account, and the database, are each given this long at most for one step, and then count
 * as failing. So a question settles within three steps (read, ask, record) whatever stalls.
 */
export const websiteSignInStepMilliseconds = 3_000;
const askedAtOnce = 100;

/**
 * What was learned of a grant: "gone" is a session deleted meanwhile, whatever the Account said;
 * "unread" is a row that couldn't be read, so nothing was asked; "unknown" is an Account that
 * couldn't say, within the hour.
 */
type Answer = "holds" | "ended" | "gone" | "unknown" | "unread";

/** The Account's word on a batch: the grants it says ended, and when it was asked. */
interface Said {
  readonly at: Date;
  readonly ended: ReadonlySet<string>;
}

/**
 * A browser signed in to this Home through the Opensteer website stays signed in only while that
 * website sign-in does. Signing out there (from any page, or by another account signing in in the
 * same browser) ends the Account's session behind the browser's grant.
 *
 * Every request such a browser makes is admitted here (Identity asks, HTTP and realtime alike).
 * Its session's row says when the Account last vouched for its grant; past 30 seconds the Account
 * is asked again, once per grant, whatever requests and open tabs are waiting on it, and the row is
 * read again first: a session deleted meanwhile admits nothing. Ended (or unknown to the Account):
 * the grant ends here at once, its tabs close, and its session is deleted (a deletion that fails is
 * tried again, the browser refused meanwhile). Every step is bounded: one that stalls counts as
 * failing, and no grant waits on another's. One write at a time records each session's time, and
 * one deletion at a time ends it, however long either stalls.
 *
 * When the Account can't answer, a browser stays signed in until an hour after the Account last
 * vouched for it, and is signed out at the first check after that: at most one check interval
 * (30s) plus the Account cap (3s) later. Its requests are refused from the hour on. A slow
 * database adds its own cap (3s) for each slow step: reading the row, and, for a tab opened just
 * before the hour, finding its grant.
 *
 * The realtime hub holds the open tabs, each with its grant; every 30 seconds while it holds any,
 * all of them are asked about, so a signed-out tab closes though it makes no request. A tab whose
 * row can't be read then closes too, and comes back through admission. Nothing else is kept: the
 * question in flight for each grant, the writes and deletions under way, and the ended grants whose
 * sessions aren't deleted yet. With no browser using this Home, nothing here runs at all.
 */
export class WebsiteSignIns {
  readonly #store: WebsiteSignInStore;
  readonly #tabs: WebsiteSignInTabs;
  readonly #ended: (
    grantIds: readonly string[],
    timeoutMs: number,
  ) => Promise<readonly string[] | null>;
  readonly #announce: (sessionIds: readonly AuthSessionId[]) => void;
  readonly #report: (error: unknown) => void;
  readonly #intervalMs: number;
  readonly #unconfirmedMs: number;
  readonly #now: () => number;
  /** The one question in flight about each grant: requests and the open-tab check share it. */
  readonly #deciding = new Map<string, Promise<Answer>>();
  /**
   * Ended grants whose sessions aren't deleted yet, refused until they are. Once a session is
   * deleted its grant is forgotten: no row is left for Identity to admit it by, and a question
   * about it finds the row gone.
   */
  readonly #endedGrants = new Map<string, AuthSessionId>();
  /** Sessions whose deletion is under way, so a stalled one isn't sent again and again. */
  readonly #deleting = new Set<AuthSessionId>();
  /**
   * Sessions whose confirmation write is under way, each with the newest time vouched for since
   * (null for none), written once when that write settles: a stalled write isn't sent again.
   */
  readonly #confirming = new Map<AuthSessionId, Date | null>();
  #timer: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  constructor(options: {
    readonly store: WebsiteSignInStore;
    readonly tabs: WebsiteSignInTabs;
    /** The grants among these the Account says ended; null when it can't say now. */
    readonly ended: (
      grantIds: readonly string[],
      timeoutMs: number,
    ) => Promise<readonly string[] | null>;
    /** Closes what ended sessions have open, their tabs first. */
    readonly announce: (sessionIds: readonly AuthSessionId[]) => void;
    readonly report?: (error: unknown) => void;
    readonly intervalMs?: number;
    readonly unconfirmedMs?: number;
    readonly now?: () => number;
  }) {
    this.#store = options.store;
    this.#tabs = options.tabs;
    this.#ended = options.ended;
    this.#announce = options.announce;
    this.#report = options.report ?? (() => undefined);
    this.#intervalMs = options.intervalMs ?? websiteSignInCheckMilliseconds;
    this.#unconfirmedMs = options.unconfirmedMs ?? websiteSignInUnconfirmedMilliseconds;
    this.#now = options.now ?? Date.now;
  }

  /**
   * The grant a tab opening on this session is held with: null for an app's session. A session
   * deleted since its request was let in is refused, so no tab of it opens unchecked.
   */
  async tabGrant(sessionId: AuthSessionId): Promise<string | null> {
    const grantId = await bounded(() => this.#store.grantOf(sessionId), "find a tab's grant");
    if (grantId === undefined)
      throw new OpensteerError({ code: "unauthorized", message: "Authentication required" });
    return grantId;
  }

  /**
   * Whether a browser's request is let in: true while the Account vouched for its grant lately,
   * or can't say (or its row can't be read) and it vouched within the hour by the request's own
   * row. False once the grant ended, and from then on.
   */
  async holds(signIn: WebsiteSignIn): Promise<boolean> {
    if (this.#endedGrants.has(signIn.grantId)) return false;
    if (this.#now() - signIn.confirmedAt.getTime() < this.#intervalMs) return true;
    const [answer] = this.#decide([signIn]);
    const said = await answer!;
    // The final word, after the wait: a grant that ended meanwhile is refused, whatever was said.
    if (this.#endedGrants.has(signIn.grantId)) return false;
    return (
      said === "holds" ||
      ((said === "unknown" || said === "unread") &&
        this.#now() - signIn.confirmedAt.getTime() < this.#unconfirmedMs)
    );
  }

  /**
   * A tab of a browser signed in through the website is open now, held by the hub: from now on
   * it is asked about with the others, and one whose sign-in ended as it opened closes at once.
   */
  attached(tab: WebsiteSignInTab): void {
    if (this.#endedGrants.has(tab.grantId)) this.#close([tab.sessionId]);
    this.#schedule();
  }

  close(): void {
    this.#closed = true;
    this.#schedule();
  }

  /**
   * Asks about every tab the hub holds now (sharing a question already in flight), closes the
   * tabs whose sign-in ended, whose session is gone, or whose row can't be read, and deletes
   * ended sessions left. Each check reads the hub afresh and every step is bounded, so none keeps
   * a tab from the next.
   */
  async sweep(): Promise<void> {
    const open = this.#tabs.accountGrants();
    // Still open though their sign-in ended (closing them failed, or they opened as it ended).
    const lingering = open.filter(({ grantId }) => this.#endedGrants.has(grantId));
    if (lingering.length) this.#close(lingering.map(({ sessionId }) => sessionId));
    const undeleted = [...this.#endedGrants].map(([grantId, sessionId]) => ({
      grantId,
      sessionId,
    }));
    const checking = open.filter(({ grantId }) => !this.#endedGrants.has(grantId));
    await Promise.all([
      ...this.#decide(checking).map(async (decision, index) => {
        // Whether this may stay open couldn't be learned: it closes as soon as that is known,
        // waiting on no other tab, and comes back through admission, which lets it in again once
        // its row can be read and it may.
        if ((await decision) === "unread") this.#close([checking[index]!.sessionId]);
      }),
      undeleted.length ? this.#delete(undeleted) : undefined,
    ]);
    this.#schedule();
  }

  /**
   * One question per grant at a time: one in flight is shared, the rest are asked together. A
   * batch shares one read, one Account call and one record of what was vouched for; each grant
   * settles as soon as its own answer is known, waiting on no other's.
   */
  #decide(tabs: readonly WebsiteSignInTab[]): Promise<Answer>[] {
    const asking = new Map<string, WebsiteSignInTab>();
    for (const tab of tabs)
      if (!this.#endedGrants.has(tab.grantId) && !this.#deciding.has(tab.grantId))
        asking.set(tab.grantId, { sessionId: tab.sessionId, grantId: tab.grantId });
    const fresh = [...asking.values()];
    for (let start = 0; start < fresh.length; start += askedAtOnce) {
      const batch = fresh.slice(start, start + askedAtOnce);
      // In place before anything is read or asked, so whatever those do, even throw at once,
      // settles this question.
      const read = bounded(
        () => this.#store.signIns(batch.map(({ sessionId }) => sessionId)),
        "read website sign-ins",
      ).catch((error: unknown) => {
        this.#report(error);
        return null;
      });
      const asked = read.then((rows) => (rows?.length ? this.#ask(rows) : null));
      const recorded = Promise.all([read, asked]).then(([rows, said]) =>
        rows && said ? this.#confirm(rows, said) : new Set<AuthSessionId>(),
      );
      for (const tab of batch) {
        const decision = this.#settle(tab, read, asked, recorded).catch((error: unknown) => {
          this.#report(error);
          return "unread" as const;
        });
        this.#deciding.set(tab.grantId, decision);
        void decision.then(() => {
          if (this.#deciding.get(tab.grantId) === decision) this.#deciding.delete(tab.grantId);
        });
      }
    }
    // Every grant still signed in is being asked about now; the rest ended.
    return tabs.map(
      ({ grantId }) => this.#deciding.get(grantId) ?? Promise.resolve<Answer>("ended"),
    );
  }

  /**
   * One grant's answer, from its batch's read, Account call and record. A session deleted
   * meanwhile is gone, whatever the Account said; one the Account says ended, or hasn't vouched
   * for within the hour, ends here at once, its tabs closing and its deletion left running.
   *
   * An Account "yes" admits even if saving it fails or stalls (it is only asked again sooner). An
   * Account "ended" always refuses: the grant stays refused until its session is deleted.
   */
  async #settle(
    tab: WebsiteSignInTab,
    read: Promise<readonly WebsiteSignIn[] | null>,
    asked: Promise<Said | null>,
    recorded: Promise<ReadonlySet<AuthSessionId>>,
  ): Promise<Answer> {
    const rows = await read;
    if (!rows) return "unread";
    const row = rows.find(({ sessionId }) => sessionId === tab.sessionId);
    if (!row) {
      this.#close([tab.sessionId]);
      return "gone";
    }
    const said = await asked;
    if (
      said?.ended.has(row.grantId) ||
      (!said && this.#now() - row.confirmedAt.getTime() >= this.#unconfirmedMs)
    ) {
      this.#end(row);
      return "ended";
    }
    if (!said) return "unknown";
    if ((await recorded).has(row.sessionId)) {
      this.#close([row.sessionId]);
      return "gone";
    }
    return "holds";
  }

  /** Asks the Account which of these grants ended; null when it can't say in time. */
  async #ask(rows: readonly WebsiteSignIn[]): Promise<Said | null> {
    const at = new Date(this.#now());
    try {
      const ended = await bounded(
        () =>
          this.#ended(
            rows.map(({ grantId }) => grantId),
            websiteSignInStepMilliseconds,
          ),
        "say whether sign-ins ended",
        "The Account",
      );
      return ended && { at, ended: new Set(ended) };
    } catch (error) {
      this.#report(error);
      return null;
    }
  }

  /**
   * Records what the Account vouched for, and says which of these sessions the write found
   * deleted (none if it failed). A session whose write is under way isn't written again now:
   * the newest time is written once that write settles.
   */
  async #confirm(rows: readonly WebsiteSignIn[], said: Said): Promise<ReadonlySet<AuthSessionId>> {
    const due: AuthSessionId[] = [];
    for (const { sessionId, grantId } of rows) {
      if (said.ended.has(grantId)) continue;
      if (!this.#confirming.has(sessionId)) due.push(sessionId);
      else if ((this.#confirming.get(sessionId)?.getTime() ?? -Infinity) < said.at.getTime())
        this.#confirming.set(sessionId, said.at);
    }
    if (!due.length) return new Set();
    try {
      const present = await this.#write(due, said.at);
      return new Set(due.filter((sessionId) => !present.has(sessionId)));
    } catch (error) {
      this.#report(error);
      return new Set();
    }
  }

  /**
   * Writes when the Account last vouched for these sessions, waiting a bounded time. Once the
   * write settles, a newer time vouched for meanwhile is written once.
   */
  #write(sessionIds: readonly AuthSessionId[], at: Date): Promise<ReadonlySet<AuthSessionId>> {
    for (const sessionId of sessionIds) this.#confirming.set(sessionId, null);
    const writing = Promise.resolve().then(() => this.#store.confirm(sessionIds, at));
    void writing
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        const later = new Map<number, AuthSessionId[]>();
        for (const sessionId of sessionIds) {
          const newer = this.#confirming.get(sessionId);
          this.#confirming.delete(sessionId);
          if (!newer || newer.getTime() <= at.getTime() || this.#closed) continue;
          later.set(newer.getTime(), [...(later.get(newer.getTime()) ?? []), sessionId]);
        }
        for (const [time, waiting] of later)
          void this.#write(waiting, new Date(time)).catch((error: unknown) => this.#report(error));
      });
    return bounded(() => writing, "record website sign-ins");
  }

  /**
   * Ends this grant here at once and closes its tabs; its session's deletion runs on its own. A
   * time it was vouched for that waits on a write under way is dropped: nothing more is written.
   */
  #end(signIn: WebsiteSignIn): void {
    this.#endedGrants.set(signIn.grantId, signIn.sessionId);
    if (this.#confirming.has(signIn.sessionId)) this.#confirming.set(signIn.sessionId, null);
    this.#close([signIn.sessionId]);
    this.#schedule();
    void this.#delete([signIn]);
  }

  /** Closes what these sessions have open; a tab left open is closed again by the next check. */
  #close(sessionIds: readonly AuthSessionId[]): void {
    try {
      this.#announce(sessionIds);
    } catch (error) {
      this.#report(error);
    }
  }

  /**
   * Deletes ended sessions and forgets their grants, waiting a bounded time. A deletion still
   * under way is not sent again; one that failed is tried again at the next check.
   */
  async #delete(ended: readonly WebsiteSignInTab[]): Promise<void> {
    const due = ended.filter(({ sessionId }) => !this.#deleting.has(sessionId));
    if (!due.length) return;
    for (const { sessionId } of due) this.#deleting.add(sessionId);
    const deletion = Promise.resolve().then(() =>
      this.#store.end(due.map(({ sessionId }) => sessionId)),
    );
    void deletion
      .then(
        () => {
          for (const { grantId, sessionId } of due)
            if (this.#endedGrants.get(grantId) === sessionId) this.#endedGrants.delete(grantId);
        },
        () => undefined,
      )
      .finally(() => {
        for (const { sessionId } of due) this.#deleting.delete(sessionId);
        this.#schedule();
      });
    try {
      await bounded(() => deletion, "delete ended sessions");
    } catch (error) {
      this.#report(error);
    }
  }

  /** The check runs every 30 seconds while the hub holds a tab or an ended session is left. */
  #schedule(): void {
    const needed =
      !this.#closed && (this.#tabs.accountGrants().length > 0 || this.#endedGrants.size > 0);
    if (needed && !this.#timer) {
      this.#timer = setInterval(() => void this.sweep(), this.#intervalMs);
      this.#timer.unref?.();
    } else if (!needed && this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }
}

/** One step, given a bounded time: one that throws at once, fails, or stalls is a failure. */
function bounded<T>(step: () => Promise<T>, doing: string, who = "The database"): Promise<T> {
  return withTimeout(Promise.resolve().then(step), websiteSignInStepMilliseconds, {
    timeoutError: () => new Error(`${who} didn't ${doing} in time`),
  });
}
