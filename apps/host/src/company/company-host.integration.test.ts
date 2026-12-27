import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { HarnessIdSchema } from "@opensteer/core";
import { hostLeasePath, HostLeaseRequestSchema } from "@opensteer/control-plane-protocol";
import { homeWorkWaiting, sealMainComputer, unsealMainComputer } from "@opensteer/database";
import { ScopedHostMessageSchema } from "@opensteer/protocol/personal-sync";
import { systemClock } from "@opensteer/shared/clock";
import { computerName } from "@opensteer/shared/computerName";
import type { SystemFolderContent } from "@opensteer/shared/systemFolder";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import { commandHome } from "../commands/command-home.test-support.js";
import { FollowingWork } from "../main-computer/following-work.js";
import { MainComputerLeaseKeeper } from "../main-computer/lease-keeper.js";
import {
  acceptCallerRun,
  createCallerThread,
  waitForExecute,
} from "../runtime/private-machine-host.test-support.js";
import { testRpcData, testRpcRequest } from "../server/test-host-api-request.js";
import { workAccount } from "./company-account.test-support.js";
import { answeringAtTheGate, systemFolder } from "./company-home.test-support.js";
import { CompanyService } from "./company-service.js";
import {
  copiedCompanyServer,
  realCompanyServer,
  type TestCompanyServer,
} from "./company-server.test-support.js";

/**
 * A whole Host and its company, over its own HTTP and WebSocket: a browser joins, an agent reads
 * and may not touch, held work goes on by itself, and a locked computer answers nobody.
 */
const ann = "ann@acme.example";
const settings = {
  name: "Acme",
  accounts: { ai: { name: "Acme AI", engine: "codex", source: "openai", secret: "acme-ai" } },
  limits: { access: "auto" },
};
type CommandHome = Awaited<ReturnType<typeof commandHome>>;

function person({ host }: CommandHome) {
  const headers = host.ownerHeaders;
  const command = async (type: string, more: object = {}) => {
    const response = await testRpcRequest(
      host.origin,
      "commands.dispatch",
      { type, idempotencyKey: randomUUID(), ...more } as never,
      { headers },
    );
    const answer = (await response.json()) as { data?: { launchUrl?: string }; error?: object };
    return { status: response.status, ...answer };
  };
  return {
    command,
    answer: () => testRpcData(host.origin, "company.get", {}, { headers }),
    state: async () => (await testRpcData(host.origin, "company.get", {}, { headers })).company,
    /** As the person's browser goes: the launch address, the company's page, and back here. */
    join: async (
      company: TestCompanyServer,
      email = ann,
      says: "yes" | "no" = "yes",
      meanwhile?: () => Promise<unknown>,
    ) => {
      const joining = await command("company.join", { server: company.url });
      expect(joining.status, JSON.stringify(joining)).toBe(200);
      const launch = await fetch(joining.data!.launchUrl!, { redirect: "manual" });
      expect(launch.status).toBe(303);
      const cookie = launch.headers.getSetCookie().map((one) => one.split(";")[0]!);
      const joinPage = new URL(launch.headers.get("location")!);
      // Nobody gave this computer a name, so IT sees the one its system has.
      expect(joinPage.searchParams.get("computer")).toBe(await computerName());
      const back = await company.visit(joinPage, email, says);
      await meanwhile?.();
      // Another browser has not the cookie, and earns nothing.
      const stranger = await fetch(back, { redirect: "manual" });
      expect(await stranger.text()).not.toContain("Joined");
      const page = await fetch(back, {
        redirect: "manual",
        headers: { cookie: cookie.join("; ") },
      });
      return page.text();
    },
  };
}

async function liveUpdates({ host }: CommandHome) {
  const url = new URL("/v1/realtime", host.origin);
  url.protocol = "ws:";
  const socket = new WebSocket(url, { headers: host.ownerHeaders });
  const settingsSent: unknown[] = [];
  socket.on("message", (raw) => {
    const message = ScopedHostMessageSchema.safeParse(JSON.parse(raw.toString()));
    if (message.success && JSON.stringify(message.data).includes('"settings"'))
      settingsSent.push(message.data);
  });
  const opened = await new Promise<number>((resolve) => {
    socket.once("open", () => resolve(101));
    socket.once("unexpected-response", (_request, response) => resolve(response.statusCode!));
    socket.on("error", () => undefined);
  });
  return { socket, opened, closed: once(socket, "close") };
}

const checkout = process.env.OPENSTEER_COMPANY_SERVER;
it.for<readonly [string, () => Promise<TestCompanyServer>]>([
  ["the copy", copiedCompanyServer],
  ...(checkout ? [["the server itself", () => realCompanyServer(checkout)] as const] : []),
])(
  "joins through a browser, holds and lets go, and closes for everybody when locked, with %s",
  { timeout: 300_000 },
  async ([, open]) => {
    const close: (() => Promise<unknown>)[] = [];
    let folder: SystemFolderContent = { kind: "none" };
    let requests = 0;
    const account = workAccount();
    let ruleless = false;
    try {
      const company = await open();
      close.unshift(() => company.close());
      const home = await commandHome(close, {
        start: {
          ...account.options,
          company: {
            folder: { read: async () => folder },
            fetch: async (input, init) => {
              requests += 1;
              const known = new Headers(init?.headers).has("authorization");
              return ruleless && known && init?.method === "POST"
                ? Response.json({ code: "no-rules" }, { status: 503 })
                : fetch(input, init);
            },
          },
        },
      });
      const { host, machine } = home;
      const { command, answer, state, join } = person(home);
      const { database } = host.store;
      const settingsSeen = async (client: Awaited<ReturnType<typeof home.runFor>>) =>
        (await home.call(client, "opensteer_state", { area: "settings" })).structuredContent!
          .view as Record<string, unknown>;

      // A Home without a company says nothing of one, to nobody, and asks nobody.
      const agent = await home.runFor("full-access", "company-agent");
      expect(await state()).toBeNull();
      expect(await settingsSeen(agent)).not.toHaveProperty("company");
      expect(requests).toBe(0);
      expect(
        (await fetch(new URL("/v1/company/callback?code=a&state=b", host.origin))).status,
      ).toBeGreaterThanOrEqual(400);

      await company.rules(settings);
      await company.secret(ann, "acme-ai", "sk-1");
      // A no in the browser reaches the app at once.
      expect(await answer()).toEqual({ company: null, joining: null, finishOn: null });
      expect(await join(company, ann, "no")).toContain("Not joined");
      expect(await answer()).toEqual({
        company: null,
        finishOn: null,
        joining: {
          server: company.url,
          state: "failed",
          problem: "You chose not to join. Nothing changed.",
        },
      });

      // The company has no rules for this person yet: what they start waits.
      ruleless = true;
      expect(await join(company)).toContain("Joined Acme");
      await vi.waitFor(async () => expect(await state()).toMatchObject({ status: "waiting" }));
      const threadId = await createCallerThread(host, machine, { key: "held", title: "Held" });
      const text = [{ type: "text", text: "Go on when you may." }];
      const message = { threadId, delivery: "queue", content: text };
      expect(await command("thread.sendMessage", message)).toMatchObject({
        status: 200,
        data: { run: { status: "queued" } },
      });
      expect((await homeWorkWaiting(database))?.message).toMatch(/^Acme has sent no rules yet/u);
      expect(await command("company.check")).toMatchObject({ status: 200 });
      const queued = () =>
        database.selectFrom("runs").select("status").where("threadId", "=", threadId).execute();
      expect(await queued()).toEqual([{ status: "queued" }]);

      // They are here, and it goes on by itself.
      const executed = waitForExecute(machine.primary.socket, undefined, threadId);
      ruleless = false;
      expect(await command("company.check")).toMatchObject({ status: 200 });
      expect(await state()).toMatchObject({
        status: "active",
        name: "Acme",
        person: { email: ann },
        limits: { says: ["Agents get “Auto” access at most."] },
        canLeave: true,
        problem: null,
      });
      await (await acceptCallerRun(host, machine, await executed)).complete();

      // X6: an agent with full access sees it, and cannot join, leave, check or find the way there.
      const seen = await settingsSeen(agent);
      expect(seen.company).toEqual(await state());
      expect(JSON.stringify(seen)).not.toMatch(/ose_|sk-1/u);
      for (const type of ["company.join", "company.cancel", "company.leave", "company.check"]) {
        const tried = await home.call(agent, "opensteer_command", {
          command: { type, ...(type === "company.join" ? { server: company.url } : {}) },
          onPending: "return",
        });
        expect(tried.structuredContent, type).toMatchObject({ error: expect.any(Object) });
      }
      const listed = await home.call(agent, "opensteer_commands", { query: "company" });
      expect(JSON.stringify(listed.structuredContent)).not.toContain("company.");
      expect(await state()).toMatchObject({ status: "active" });

      // The person's own apps answer as ever.
      const live = await liveUpdates(home);
      expect(live.opened).toBe(101);

      // Now the computer belongs to the company, and this Home's Account to nobody it knows.
      const closing = live.closed;
      folder = systemFolder({ company: company.url });
      await command("company.check");
      await closing;
      expect(await state()).toMatchObject({ locked: true, status: "not-joined" });
      const refused = {
        code: "conflict",
        reason: "company-gate",
        retryable: false,
        message: expect.stringContaining("Sign in with your work account to join it"),
      };
      expect((await liveUpdates(home)).opened).toBe(409);
      for (const type of ["company.leave", "company.check"])
        expect(await command(type)).toMatchObject({ status: 409, error: refused });
      expect(await command("thread.sendMessage", message)).toMatchObject({
        status: 409,
        error: refused,
      });
      await expect(home.call(agent, "opensteer_state", { area: "settings" })).rejects.toThrow(
        /company-gate/u,
      );
      await expect(home.connect({ scope: "everything" })).rejects.toThrow(/company-gate/u);
      // Every route there is refuses, but the few that are needed to join and to sign out.
      expect(await answeringAtTheGate(host.runtime.app)).toMatchInlineSnapshot(`
        [
          "DELETE /v1/personal-remote-access/connect-resource",
          "DELETE /v1/personal-remote-access/executor/main-computer-lease",
          "GET /.well-known/opensteer",
          "GET /.well-known/opensteer/personal-access-route",
          "GET /healthz",
          "GET /internal/v1/runners",
          "GET /internal/v1/runners/auxiliary/:module",
          "GET /maintenance/v1/desktop-update",
          "GET /ready",
          "GET /v1/auth/oidc/callback",
          "GET /v1/auth/session",
          "GET /v1/company/callback",
          "GET /v1/desktop-supervisor",
          "GET /v1/integration-authorizations/:attemptId/launch",
          "GET /v1/local-bootstrap",
          "GET /v1/personal-remote-access",
          "GET /v1/rpc/auth.config",
          "GET /v1/rpc/company.get",
          "GET /v1/rpc/personal.accountLink.get",
          "GET /v1/rpc/personal.readiness.get",
          "GET /v1/ui/builds/:buildId/files/*",
          "GET /v1/ui/builds/:buildId/manifest",
          "POST /v1/auth/session-exchange",
          "POST /v1/personal-remote-access/account-link/consume",
          "POST /v1/personal-remote-access/account-link/proof",
          "POST /v1/personal-remote-access/account-link/resume",
          "POST /v1/personal-remote-access/account-unlink/remove-link",
          "POST /v1/personal-remote-access/account-unlink/revoke-sessions",
          "POST /v1/personal-remote-access/executor/main-computer-lease/renew",
          "POST /v1/rpc/auth.native.complete",
          "POST /v1/rpc/auth.oidc.begin",
          "POST /v1/rpc/auth.password.recover",
          "POST /v1/rpc/auth.password.signIn",
          "POST /v1/rpc/auth.password.signUp",
          "POST /v1/rpc/auth.setup.claim",
          "POST /v1/rpc/auth.setup.exchange",
          "POST /v1/rpc/auth.signOut",
          "POST /v1/rpc/commands.dispatch",
          "POST /v1/runner/leave",
          "PUT /v1/personal-remote-access",
          "PUT /v1/personal-remote-access/connect-projection",
        ]
      `);

      // Its Account's person joins, from the Home's own page, and everything answers again.
      // Ending an attempt is answered here too. There is none, and a lock is no company to leave.
      expect(await command("company.cancel")).toMatchObject({ status: 200 });
      expect(await command("company.join", { server: company.url })).toMatchObject({
        status: 409,
        error: { message: "Sign in to Opensteer with your work account first." },
      });
      await account.link(database);
      expect(await join(company)).toContain("Joined Acme");
      await vi.waitFor(async () =>
        expect(await state()).toMatchObject({ status: "active", locked: true, canLeave: false }),
      );
      const again = await liveUpdates(home);
      expect(again.opened).toBe(101);
      expect(await settingsSeen(agent)).toHaveProperty("company.locked", true);

      // The company ends it, and it closes for good, wherever somebody asks from.
      await company.end(ann);
      await command("company.check");
      await again.closed;
      expect(await state()).toMatchObject({ status: "ended", locked: true });
      expect((await liveUpdates(home)).opened).toBe(409);
      expect(
        (await testRpcRequest(host.origin, "auth.signOut", {}, { headers: host.ownerHeaders }))
          .status,
      ).toBe(200);
    } finally {
      for (const step of close) await step().catch(() => undefined);
    }
  },
);

it("keeps a locked Home in the Account it joined with, and lets it go before and after", async ({
  onTestFinished,
}) => {
  const close: (() => Promise<unknown>)[] = [];
  onTestFinished(async () => {
    for (const step of close) await step().catch(() => undefined);
  });
  const company = await copiedCompanyServer();
  close.unshift(() => company.close());
  await company.rules(settings);
  const account = workAccount();
  let folder: SystemFolderContent = { kind: "none" };
  const looked = vi.fn(async () => folder);
  const timers = vi.spyOn(systemClock, "schedule");
  const loads = vi.spyOn(CompanyService.prototype, "load");
  onTestFinished(() => loads.mockRestore());
  const home = await commandHome(close, {
    start: { ...account.options, company: { folder: { read: looked } } },
  });
  const { command, state, join } = person(home);
  const { database } = home.host.store;
  const link = () =>
    database
      .selectFrom("personalRemoteAccountLink")
      .select(["accountOperation", "subject"])
      .executeTakeFirst();
  const signInFirst = "Sign in to Opensteer with your work account first.";

  // The computer is the company's now. A Home that nobody uses sees it with its own next look, a
  // minute after the last one, whether there was something before or not.
  const nextMinute = async () => {
    // Everything else that waits a minute or more looks at its clock then, and goes on waiting.
    const due = timers.mock.calls.filter(([, wait]) => wait >= 54_000 && wait <= 66_000);
    const before = looked.mock.calls.length;
    timers.mockClear();
    for (const [run] of due) run();
    // Its own look comes up to six seconds after the minute.
    await vi.waitFor(() => expect(looked.mock.calls.length).toBeGreaterThan(before), 10_000);
    await (loads.mock.contexts.at(-1) as CompanyService).settled();
  };
  const quiet = looked.mock.calls.length;
  await nextMinute();
  expect(looked.mock.calls.length).toBe(quiet + 1);
  expect(await state()).toBeNull();
  folder = systemFolder({ company: company.url });
  await nextMinute();
  timers.mockRestore();
  expect(await state()).toMatchObject({ status: "not-joined", locked: true });

  // Behind the gate it may go. One that is on its way out is none to join with.
  await account.link(database);
  account.letsGo = false;
  await command("personal.accountLink.unlink");
  expect(await link()).toMatchObject({ accountOperation: { kind: "unlink" } });
  expect(await command("company.join", { server: company.url })).toMatchObject({
    status: 409,
    error: { message: signInFirst },
  });
  account.letsGo = true;
  expect(await command("personal.accountLink.unlink")).toMatchObject({ status: 200 });
  expect(await link()).toBeUndefined();

  // Nor one that goes while the company's page is still open, not even at the last moment.
  await account.link(database);
  const gone = Promise.withResolvers<void>();
  let going = Promise.resolve();
  const joining = join(company, ann, "yes", async () => {
    const began = Promise.withResolvers<void>();
    going = database.transaction().execute(async (transaction) => {
      await transaction
        .updateTable("personalRemoteAccountLink")
        .set({ accountOperation: { id: randomUUID(), kind: "unlink" } })
        .execute();
      began.resolve();
      await gone.promise;
    });
    await began.promise;
  });
  await vi.waitFor(async () => {
    const { rows } = await sql`select 1 from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`.execute(database);
    expect(rows).not.toHaveLength(0);
  }, 30_000);
  gone.resolve();
  await going;
  expect(await joining).toContain(signInFirst);
  expect(await state()).toMatchObject({ status: "not-joined" });
  expect(await command("personal.accountLink.unlink")).toMatchObject({ status: 200 });

  // Joined, it stays in that Account, whichever way somebody would end the link.
  await account.link(database);
  expect(await join(company)).toContain("Joined Acme");
  const before = await link();
  const stays = {
    status: 403,
    error: {
      reason: "company-managed",
      message:
        "This Opensteer belongs to Acme, so it stays in the Opensteer account you joined with.",
    },
  };
  for (const step of [{ step: "revoke-sessions" }, { step: "remove-link" }, {}])
    expect(await command("personal.accountLink.unlink", step)).toMatchObject(stays);
  expect(
    await command("personal.remoteAccess.request", { intent: { action: "unlink" } }),
  ).toMatchObject(stays);
  expect(await link()).toEqual(before);

  // Once the company ended it, it may go again.
  await company.end(ann);
  await command("company.check");
  expect(await state()).toMatchObject({ status: "ended", locked: true });
  expect(await command("personal.accountLink.unlink")).toMatchObject({ status: 200 });
  expect(await link()).toBeUndefined();
}, 300_000);

it("changes and asks nothing for its company while it moves to another computer, nor ever after", async ({
  onTestFinished,
}) => {
  const close: (() => Promise<unknown>)[] = [];
  onTestFinished(async () => {
    for (const step of close) await step().catch(() => undefined);
  });
  const company = await copiedCompanyServer();
  close.unshift(() => company.close());
  await company.rules(settings);
  await company.secret(ann, "acme-ai", "sk-1");
  let folder: SystemFolderContent = { kind: "none" };
  const looked = vi.fn(async () => folder);
  let requests = 0;
  let account: "away" | "leases" | "moved" = "away";
  const keepers = vi.spyOn(MainComputerLeaseKeeper.prototype, "start");
  const loads = vi.spyOn(CompanyService.prototype, "load");
  const reports = vi.spyOn(CompanyService.prototype, "reportAccounts");
  onTestFinished(() => [keepers, loads, reports].forEach((spy) => spy.mockRestore()));
  const work = workAccount();
  const home = await commandHome(close, {
    start: {
      ...work.options,
      mainComputer: "mac",
      accountControlFetch: async (input, init) => {
        if (account === "away" || new URL(String(input)).pathname !== hostLeasePath)
          return new Response(null, { status: 503 });
        const { epoch, leaseGeneration } = HostLeaseRequestSchema.parse(
          JSON.parse(String(init?.body)),
        );
        return Response.json(
          account === "moved"
            ? { status: "superseded", epoch: epoch + 1 }
            : {
                status: "current",
                epoch,
                leaseGeneration: leaseGeneration ?? 1,
                leaseSeconds: 3600,
                transfer: null,
              },
        );
      },
      company: {
        folder: { read: looked },
        fetch: (input, init) => {
          requests += 1;
          return fetch(input, init);
        },
      },
    },
  });
  const { state, join } = person(home);
  const { sealedHome, store } = home.host.runtime;
  const keeper = keepers.mock.contexts.at(-1) as MainComputerLeaseKeeper;
  const service = loads.mock.contexts.at(-1) as CompanyService;
  /** What the minute does: its looks at the folder and its questions since the last time. */
  const minute = async () => {
    const before = [looked.mock.calls.length, requests] as const;
    service.start();
    await service.settled();
    return [looked.mock.calls.length - before[0], requests - before[1]];
  };

  // While its Account is away nobody knows whether this is still the main computer: the company
  // answers, and its AI account waits.
  await work.link(store.database);
  await keeper.renewNow();
  expect(await join(company)).toContain("Joined Acme");
  await vi.waitFor(async () => expect(await state()).toMatchObject({ status: "active" }));
  expect(await minute()).toEqual([1, 1]);
  expect(reports).not.toHaveBeenCalled();
  account = "leases";
  await keeper.renewNow();
  await vi.waitFor(() => expect(reports).toHaveBeenCalled(), 10_000);

  // What follows this main computer is looked at again for an account it has only now, also for one
  // that is turned off and never answers.
  const placed = vi.spyOn(FollowingWork.prototype, "wake");
  onTestFinished(() => placed.mockRestore());
  await store.createHarnessInstance({
    config: {},
    driverKind: HarnessIdSchema.parse("codex"),
    enabled: false,
    environmentId: home.machine.environmentId,
    name: "Acme AI",
    providedBy: "ai",
    sourceId: "openai",
    stateKind: "isolated",
  });
  await vi.waitFor(() => expect(placed).toHaveBeenCalled());

  // While it is copied for a move.
  await sealMainComputer(store.database, { transferId: "trf_company", at: new Date() });
  sealedHome.fence(true);
  folder = systemFolder({ name: "Works" });
  expect(await minute()).toEqual([0, 0]);
  await unsealMainComputer(store.database, "trf_company");
  sealedHome.fence(false);
  folder = { kind: "none" };
  expect(await minute()).toEqual([1, 1]);

  // It moved. The key is the other computer's now, whatever happens to this one's folder.
  account = "moved";
  await keeper.renewNow();
  expect(keeper.superseded).toBe(true);
  folder = systemFolder({ name: "Works" });
  expect(await minute()).toEqual([0, 0]);
  expect(await company.live(ann)).toBe(1);
}, 300_000);
