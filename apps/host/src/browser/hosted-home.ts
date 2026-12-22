import { setTimeout as delay } from "node:timers/promises";
import {
  OpensteerError,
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
import { sql } from "kysely";
import { z } from "zod";
import type { OpensteerStore } from "@opensteer/database";
import type { HostedCatalog } from "./hosted-catalog.js";

const unavailable = () =>
  new OpensteerError({ code: "runner_offline", message: "Cloud browser unavailable." });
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
      | "agent",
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
        },
        body: JSON.stringify(body),
      },
    );
    if (!response.ok) throw unavailable();
    return (await response.json()) as unknown;
  }
  deviceExit = false;
  async placement(runnerId: RunnerId, signal?: AbortSignal) {
    const answer = await this.call("placement", {}, signal).catch(() => undefined);
    const parsed = z
      .object({
        hosted: z.object({ browserId: hostedBrowserIdSchema }).nullable(),
        deviceExit: z.boolean().optional(),
      })
      .safeParse(answer);
    if (parsed.success && parsed.data.hosted) {
      this.deviceExit = parsed.data.deviceExit === true;
      return { browserId: parsed.data.hosted.browserId, confirmed: true };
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
      .executeTakeFirst();
    return saved?.hostedBrowserId
      ? { browserId: saved.hostedBrowserId, confirmed: false }
      : undefined;
  }
}
export class HostedHome {
  exits?: import("./browser-exit.js").BrowserExits;
  readonly abandonedContexts = new Set<string>();
  readonly catalog: HostedCatalog;
  readonly #account: HostedAccount;
  #timer?: ReturnType<typeof setTimeout>;
  #next = Infinity;
  readonly #sending = new Set<string>();
  readonly #ending = new AbortController();
  constructor(catalog: HostedCatalog, account: HostedAccount) {
    this.catalog = catalog;
    this.#account = account;
    this.wake();
  }
  // The deletion trigger also runs for removals outside IdentityService.
  // Keep the one-second bound while any session exists. An empty Home
  // only needs a slow recovery scan. An open or sign-out interrupts it.
  wake() {
    this.#schedule(1000);
  }
  #schedule(delayMs: number) {
    const due = Date.now() + delayMs;
    if (this.#ending.signal.aborted || this.#next <= due) return;
    clearTimeout(this.#timer);
    this.#next = due;
    this.#timer = setTimeout(() => {
      this.#next = Infinity;
      void this.#drain().catch(() => this.wake());
    }, delayMs);
    this.#timer.unref();
  }
  close() {
    this.exits?.close();
    clearTimeout(this.#timer);
    this.#ending.abort();
  }
  check(ownerId: UserId, browserId: string) {
    if (this.catalog.ownerId !== ownerId || this.catalog.browserId !== browserId)
      throw new OpensteerError({ code: "not_found", message: "Browser unavailable." });
  }
  async open(ownerId: UserId, sessionId: AuthSessionId, input: HostedOpen, signal?: AbortSignal) {
    this.check(ownerId, input.browserId);
    const watch = input.watch
      ? { watch: true, tab: await this.catalog.watch(TabIdSchema.parse(input.tabId)) }
      : {};
    const db = this.catalog.store.database;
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
        .where("authSessions.expiresAt", ">", new Date())
        .where("authSessions.absoluteExpiresAt", ">", new Date())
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
    const reply = await this.#account
      .call("open", { ...session, ...watch }, signal)
      .catch((error: unknown) => {
        signal?.throwIfAborted();
        if (error instanceof SyntaxError) return undefined;
        throw unavailable();
      });
    const current = await db
      .selectFrom("hostedBrowserSessions")
      .select("sessionId")
      .where("sessionId", "=", sessionId)
      .where("ended", "=", false)
      .where("expiresAt", ">", new Date())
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
  async agent() {
    const signal = AbortSignal.any([this.#ending.signal, AbortSignal.timeout(60000)]);
    while (!signal.aborted) {
      const answer = await this.#account.call("agent", {}, signal);
      const grant = z.object({ url: z.url({ protocol: /^wss$/ }) }).safeParse(answer);
      if (grant.success) return grant.data.url;
      if (!z.object({ waiting: z.string() }).safeParse(answer).success) break;
      await delay(1000, undefined, { signal });
    }
    throw unavailable();
  }
  async endAgents() {
    await this.catalog.store.database
      .insertInto("hostedBrowserSessions")
      .values({ sessionId: "agent", expiresAt: new Date(), ended: true })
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
    await this.#drain();
  }
  async #expire(sessionId: AuthSessionId, expiresAt: Date) {
    // An ordinary Home request can extend the sign-in without opening
    // the browser. Lock in the same order as open and the logout trigger.
    return this.catalog.store.database.transaction().execute(async (tx) => {
      const signedIn = await tx
        .selectFrom("authSessions")
        .select(["expiresAt", "absoluteExpiresAt"])
        .where("id", "=", sessionId)
        .where("userId", "=", this.catalog.ownerId)
        .forShare()
        .executeTakeFirst();
      const until =
        signedIn && new Date(Math.min(+signedIn.expiresAt, +signedIn.absoluteExpiresAt));
      const live = until !== undefined && until > new Date();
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
  async #drain() {
    const db = this.catalog.store.database;
    const now = new Date();
    const rows = await db
      .selectFrom("hostedBrowserSessions")
      .select(["sessionId", "expiresAt", "ended"])
      .orderBy("ended", "desc")
      .orderBy("expiresAt")
      .limit(32)
      .execute();
    // Re-arm before delivery. A slow Account reply must not hold up a
    // different sign-out or start a second send for the same session.
    this.#schedule(rows.length ? 1000 : 30_000);
    await Promise.all(
      rows.map(async ({ sessionId, expiresAt, ended }) => {
        if ((!ended && expiresAt > now) || this.#sending.has(sessionId)) return;
        this.#sending.add(sessionId);
        try {
          if (!ended && (sessionId === "agent" || !(await this.#expire(sessionId, expiresAt))))
            return;
          const answer = await this.#account.call(
            "end",
            { deviceSessionId: sessionId === "agent" ? null : sessionId },
            this.#ending.signal,
          );
          if (z.object({ queued: z.literal(true) }).safeParse(answer).success)
            await db
              .deleteFrom("hostedBrowserSessions")
              .where("sessionId", "=", sessionId)
              .where("ended", "=", true)
              .where("expiresAt", "=", expiresAt)
              .execute();
        } finally {
          this.#sending.delete(sessionId);
        }
      }),
    );
  }
}
