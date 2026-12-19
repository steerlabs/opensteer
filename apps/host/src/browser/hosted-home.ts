import { setTimeout as delay } from "node:timers/promises";
import { OpensteerError, TabIdSchema, type AuthSessionId, type UserId } from "@opensteer/core";
import {
  HostedOpenResultSchema,
  hostedBrowserIdSchema,
  type HostedOpen,
} from "@opensteer/protocol";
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
      if (action.startsWith("device") || action.startsWith("exit/")) throw unavailable();
      return null;
    }
    const timeout = AbortSignal.timeout(12000);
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
    if (action === "placement" && response.status === 404) return null;
    if (!response.ok) throw unavailable();
    return (await response.json()) as unknown;
  }
  deviceExit = false;
  async placement() {
    const answer = await this.call("placement", {});
    if (!answer) return null;
    this.deviceExit =
      z.object({ deviceExit: z.boolean().optional() }).parse(answer).deviceExit === true;
    return z
      .object({ hosted: z.object({ browserId: hostedBrowserIdSchema }).nullable() })
      .parse(answer).hosted;
  }
}
export class HostedHome {
  exits?: import("./browser-exit.js").BrowserExits;
  readonly abandonedContexts = new Set<string>();
  readonly catalog: HostedCatalog;
  readonly #account: HostedAccount;
  readonly #timer: ReturnType<typeof setInterval>;
  readonly #ending = new AbortController();
  constructor(catalog: HostedCatalog, account: HostedAccount) {
    this.catalog = catalog;
    this.#account = account;
    let pending = false;
    this.#timer = setInterval(() => {
      if (!pending) {
        pending = true;
        void this.#drain()
          .catch(() => {})
          .finally(() => {
            pending = false;
          });
      }
    }, 1000);
    this.#timer.unref();
  }
  close() {
    this.exits?.close();
    clearInterval(this.#timer);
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
        .select(["expiresAt", "absoluteExpiresAt", "grantId"])
        .where("id", "=", sessionId)
        .where("userId", "=", ownerId)
        .where("expiresAt", ">", new Date())
        .where("absoluteExpiresAt", ">", new Date())
        .forShare()
        .executeTakeFirst();
      if (!current) return;
      const expiresAt = new Date(Math.min(+current.expiresAt, +current.absoluteExpiresAt));
      await tx
        .insertInto("hostedBrowserSessions")
        .values({ sessionId, expiresAt })
        .onConflict((o) => o.column("sessionId").doUpdateSet({ expiresAt }))
        .execute();
      return {
        deviceSessionId: sessionId,
        expiresAt: expiresAt.toISOString(),
        grantId: current.grantId,
      };
    });
    if (!session) return { signedOut: true } as const;
    try {
      const result = HostedOpenResultSchema.parse(
        await this.#account.call("open", { ...session, ...watch }, signal),
      );
      if (
        !(await db
          .selectFrom("hostedBrowserSessions")
          .select("sessionId")
          .where("sessionId", "=", sessionId)
          .where("ended", "=", false)
          .where("expiresAt", ">", new Date())
          .executeTakeFirst())
      )
        return { signedOut: true } as const;
      return result;
    } catch {
      return { waiting: "opening" } as const;
    }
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
      .onConflict((o) => o.doNothing())
      .execute();
    await this.#drain();
  }
  async #drain() {
    const db = this.catalog.store.database;
    const rows = await db
      .selectFrom("hostedBrowserSessions")
      .select("sessionId")
      .where((eb) => eb.or([eb("ended", "=", true), eb("expiresAt", "<=", new Date())]))
      .limit(32)
      .execute();
    for (const { sessionId } of rows) {
      const answer = await this.#account.call(
        "end",
        { deviceSessionId: sessionId === "agent" ? null : sessionId },
        this.#ending.signal,
      );
      if (z.object({ queued: z.literal(true) }).safeParse(answer).success)
        await db.deleteFrom("hostedBrowserSessions").where("sessionId", "=", sessionId).execute();
    }
  }
}
