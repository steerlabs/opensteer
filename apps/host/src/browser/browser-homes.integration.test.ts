import {
  DeviceIdSchema,
  TabIdSchema,
  createId,
  type RunnerId,
  type ThreadId,
  type UserId,
  workOwnerKey,
} from "@opensteer/core";
import {
  TabStore,
  agentWorkBinding,
  advanceBrowserPoolSlot,
  closeBrowserPoolSessions,
  installBrowserPoolSlot,
} from "@opensteer/database";
import {
  describeStore,
  enrollTestRunner,
  pendingEvent,
  testContinuationIdentity,
  testModelSelection,
  type StoreFixture,
} from "@opensteer/database/test-support/store";
import { RealtimeHub } from "@opensteer/orchestration";
import { createBrowserSessionId, type HostToClientMessage } from "@opensteer/protocol";
import { sql } from "kysely";
import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { AdministrationService } from "../administration/administration-service.js";
import { AgentLiveWork } from "../agent-work/agent-live-work.js";
import {
  knowWork,
  placeChanges,
  type AgentPlaceChange,
} from "../agent-work/agent-live-work.test-support.js";
import {
  authorizeTabActor,
  authorizeTabTarget,
  canReadTab,
  tabComputer,
  tabReadAuthority,
} from "../tabs/tab-authority.js";
import { TabService } from "../tabs/tab-service.js";
import { BrowserService, type BrowserRuntimePlacement } from "./browser-service.js";
import { BrowserLocalProfiles } from "./browser-local-profiles.js";
import { browserAccessResponse } from "@opensteer/client/host";

async function setup(fixture: StoreFixture) {
  const run = await fixture.createRunFixture("host-homes");
  await fixture.database
    .updateTable("runners")
    .set({ allowedModules: sql`'["agents","browser","messaging"]'::jsonb` })
    .where("id", "=", run.runnerId)
    .execute();
  await fixture.enablePersonalRemoteAccess();
  return run;
}

async function computer(fixture: StoreFixture, ownerId: UserId) {
  const runnerId = createId("runner");
  await enrollTestRunner(fixture.store, {
    createdBy: ownerId,
    environmentId: createId("environment"),
    runnerId,
    runnerKind: "local",
    name: "Mac mini",
    tokenSuffix: runnerId,
    allowedModules: ["agents", "browser", "integrations", "messaging", "shell"],
    modules: { browser: { runtimeId: runnerId, wireVersion: 2 } },
  });
  return runnerId;
}

function service(
  fixture: StoreFixture,
  options: {
    personal?: boolean;
    runnerId?: RunnerId;
    onProfilesChanged?: (ownerId: UserId) => void;
  } = {},
) {
  const placements: BrowserRuntimePlacement[] = [];
  const browser = new BrowserService({
    deploymentId: createId("deployment"),
    hostOrigin: new URL("https://host.test"),
    repository: fixture.store,
    signer: {} as never,
    personal: options.personal === true,
    localProfiles: new BrowserLocalProfiles({
      deploymentId: createId("deployment"),
      baseUrl: new URL("https://host.test"),
      repository: fixture.store,
    }),
    profileRequestRunner: async () => options.runnerId ?? null,
    onSessionsChanged: () => undefined,
    ...(options.onProfilesChanged ? { onProfilesChanged: options.onProfilesChanged } : {}),
    targetResolver: { placements: () => placements, resolve: () => undefined },
  });
  return { browser, placements };
}

describeStore("Host browser homes", (it) => {
  it("announces only newly inserted profiles and refuses agent access by sign-in profile or session ID", async ({
    storeFixture: fixture,
  }) => {
    const run = await fixture.startRunFixture("engine-profiles");
    const { userId: ownerId, runnerId } = run;
    await fixture.enrollBrowserRunner(ownerId, "Browser");
    const changed: UserId[] = [];
    const { browser } = service(fixture, {
      personal: true,
      onProfilesChanged: (owner) => changed.push(owner),
    });
    try {
      const ensure = () =>
        browser.ensureEngineSignInProfile({ ownerId, runnerId, name: "Sign in" });
      const engine = await ensure();
      expect(await ensure()).toEqual(engine);
      expect(changed).toEqual([ownerId]);
      expect(await browser.hasBrowserProfiles(ownerId)).toBe(false);
      const agent = { ownerId, agentBindingId: `run:${run.runId}` };
      await expect(
        browser.openAgentSession({ ...agent, profileId: engine.id }),
      ).rejects.toMatchObject({ code: "forbidden" });
      const sessionId = createBrowserSessionId();
      await sql`insert into browser_sessions(id, tab_group_id, origin, profile_id, placement_key, runner_id, runtime_id, state)
        values(${sessionId},${sessionId},'person',${engine.id},'ephemeral',${runnerId},'browser','ready')`.execute(
        fixture.database,
      );
      expect(await fixture.store.getBrowserSessionForOwner(sessionId, ownerId)).toBeTruthy();
      await expect(browser.openAgentSession({ ...agent, sessionId })).rejects.toMatchObject({
        code: "forbidden",
      });
      expect((await browser.agentReachableSavedSessions(agent)).has(sessionId)).toBe(false);
      expect(await browser.seedPersonalBrowserProfile("Personal")).toBe("settled");
      expect(await browser.seedPersonalBrowserProfile("Personal")).toBe("settled");
      expect(changed).toEqual([ownerId, ownerId]);
      expect(await browser.hasBrowserProfiles(ownerId)).toBe(true);
    } finally {
      await browser.close();
    }
  });

  it("replays an unplaced Personal profile before and after its first binding", async ({
    storeFixture: fixture,
  }) => {
    const run = await setup(fixture);
    await fixture.database
      .updateTable("runners")
      .set({ allowedModules: sql`'["agents","integrations","messaging","shell"]'::jsonb` })
      .where("id", "=", run.runnerId)
      .execute();
    const home = await computer(fixture, run.userId);
    await computer(fixture, run.userId);
    const { browser } = service(fixture, { personal: true });
    const input = { ownerId: run.userId, name: "Legacy", idempotencyKey: "legacy-personal" };
    try {
      const profile = await browser.createProfile(input);
      expect(profile.homeRunnerId).toBeNull();
      expect(await browser.createProfile(input)).toEqual(profile);
      await expect(
        browser.createProfile({ ...input, homeRunnerId: null, idempotencyKey: "aware-personal" }),
      ).rejects.toMatchObject({ reason: "browser-placement-ambiguous" });
      await fixture.store.bindBrowserProfile({
        version: 1,
        deploymentId: (await fixture.store.getDeployment())!.id,
        runnerId: home,
        profileId: profile.id,
        storageInstanceId: randomUUID(),
        bindingId: randomUUID(),
        engine: "chromium",
      });
      expect(await browser.createProfile(input)).toEqual({ ...profile, homeRunnerId: home });
    } finally {
      await browser.close();
    }
  });
  it.for(
    [0, 1, 2].flatMap((count) =>
      (["absent", "null", "id"] as const).flatMap((presence) =>
        (["create", "approve"] as const).map((mode) => ({ count, presence, mode })),
      ),
    ),
  )(
    "resolves $mode with $count homes and $presence",
    async ({ count, presence, mode }, { storeFixture: fixture }) => {
      const run = await setup(fixture);
      await fixture.database
        .updateTable("runners")
        .set({ allowedModules: sql`'["agents"]'::jsonb` })
        .where("id", "=", run.runnerId)
        .execute();
      const homes: RunnerId[] = [];
      for (let index = 0; index < count; index++) homes.push(await computer(fixture, run.userId));
      const { browser } = service(fixture, { runnerId: run.runnerId });
      const selection =
        presence === "absent"
          ? {}
          : { homeRunnerId: presence === "null" ? null : (homes[0] ?? run.runnerId) };
      const expected = presence === "id" ? homes[0] : count === 1 ? homes[0] : null;
      const verify = async (result: Promise<{ homeRunnerId: RunnerId | null } | null>) => {
        if (count === 0)
          await expect(result).rejects.toMatchObject({
            code: presence === "id" ? "forbidden" : "runner_offline",
          });
        else if (count === 2 && presence === "null")
          await expect(result).rejects.toMatchObject({ reason: "browser-placement-ambiguous" });
        else await expect(result).resolves.toMatchObject({ homeRunnerId: expected });
      };
      try {
        if (mode === "create") {
          await verify(
            browser.createProfile({
              ...selection,
              ownerId: run.userId,
              name: "Created",
              idempotencyKey: "presence",
            }),
          );
          return;
        }
        const turn = await fixture.enqueueHumanTrigger({
          content: [{ type: "text", text: "Start work" }],
          idempotencyKey: "presence-run",
          requestedBy: run.userId,
          threadId: run.thread.id,
        });
        await fixture.store.claimCommand(turn.command.id, "presence-dispatcher");
        const binding = await fixture.store.acquireExecutionBinding({
          bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
          continuationIdentity: testContinuationIdentity,
          harnessInstanceId: run.harnessInstance.id,
          leaseTokenHash: "presence-lease",

          runnerBootId: "presence-boot",
          runnerId: run.runnerId,
          runId: turn.run.id,
          threadId: run.thread.id,
        });
        await fixture.store.commitRunnerEvent({
          environmentId: run.environmentId,
          event: pendingEvent({
            bindingGeneration: binding.bindingGeneration,
            data: { status: "running" },
            environmentId: run.environmentId,
            ordinal: 0,
            runId: turn.run.id,
            threadId: run.thread.id,
            type: "run.started",
          }),
          runnerBootId: "presence-boot",
          runnerId: run.runnerId,
        });
        const request = await browser.requestAccess({
          callId: "presence",
          ownerId: run.userId,
          runId: turn.run.id,
          threadId: run.thread.id,

          reason: "Separate work identity",
          suggestion: { kind: "new", suggestedName: "Approved" },
        });
        await verify(
          browser
            .resolveRequest({
              requestId: request.requestId,
              expectedRevision: (await fixture.store.requests.revision(request.requestId))!,
              resolvedBy: run.userId,
              response: {
                kind: "external",
                value: { decision: "fulfilled", createProfile: { name: "Approved", ...selection } },
              },
            })
            .then(({ profile }) =>
              profile ? { homeRunnerId: profile.homeRunnerId ?? null } : null,
            ),
        );
      } finally {
        await browser.close();
      }
    },
  );

  it.for([true])(
    "defaults older profile creation and preserves the first home on replay (Personal=%s)",
    async (personal, { storeFixture: fixture }) => {
      const run = await setup(fixture);
      const { browser } = service(fixture, { personal });
      try {
        const input = { ownerId: run.userId, name: "Work", idempotencyKey: "older-client" };
        const profile = await browser.createProfile(input);
        expect(profile.homeRunnerId).toBe(run.runnerId);
        const second = await computer(fixture, run.userId);
        expect(await browser.createProfile(input)).toEqual(profile);
        await expect(
          browser.createProfile({ ...input, homeRunnerId: second }),
        ).rejects.toMatchObject({ code: "conflict" });
        if (personal) {
          expect(
            (await browser.createProfile({ ...input, idempotencyKey: "new" })).homeRunnerId,
          ).toBe(run.runnerId);
        } else {
          await expect(
            browser.createProfile({ ...input, homeRunnerId: null, idempotencyKey: "new" }),
          ).rejects.toMatchObject({ reason: "browser-placement-ambiguous" });
        }
        expect(
          (
            await browser.createProfile({
              ...input,
              idempotencyKey: "explicit",
              homeRunnerId: second,
            })
          ).homeRunnerId,
        ).toBe(second);
      } finally {
        await browser.close();
      }
    },
  );

  it("lists offline eligible homes, excludes an unenrolled computer, and follows removal", async ({
    storeFixture: fixture,
  }) => {
    const run = await fixture.startRunFixture("host-homes");
    await fixture.database
      .updateTable("runners")
      .set({ allowedModules: sql`'["agents","browser","messaging"]'::jsonb` })
      .where("id", "=", run.runnerId)
      .execute();
    await fixture.enablePersonalRemoteAccess();

    const { browser, placements } = service(fixture);
    try {
      expect((await browser.workspaceBootstrap(run.userId)).profileHomes).toEqual([run.runnerId]);
      const home = await computer(fixture, run.userId);
      const foreign = createId("runner");
      placements.push({
        available: true,
        agents: true,
        kind: "runner",
        runnerId: foreign,
        runtimeId: "foreign",
        label: "Other member's Mac",
        environmentIds: [run.environmentId],
      });
      const bootstrap = await browser.workspaceBootstrap(run.userId);
      expect(bootstrap.profileHomes?.sort()).toEqual([run.runnerId, home].sort());
      expect(bootstrap.placements).toEqual([]);
      expect(bootstrap.available).toBe(false);
      const profile = await browser.createProfile({
        ownerId: run.userId,
        name: "Work",
        homeRunnerId: home,
        idempotencyKey: "home",
      });
      await fixture.store.bindBrowserProfile({
        version: 1,
        deploymentId: (await fixture.store.getDeployment())!.id,
        runnerId: home,
        profileId: profile.id,
        storageInstanceId: randomUUID(),
        bindingId: randomUUID(),
        engine: "chromium",
      });
      await expect(
        browser.openTab(run.userId, {
          type: "browser.tab.open",
          identity: { kind: "profile", profileId: profile.id },
          idempotencyKey: "offline",
        }),
      ).rejects.toMatchObject({
        reason: "browser-profile-home-unavailable",
        details: { runnerId: home, name: "Mac mini" },
      });
      await expect(
        browser.openTab(run.userId, {
          type: "browser.tab.open",
          identity: { kind: "guest" },
          placement: { kind: "runner", runnerId: foreign },
          idempotencyKey: "foreign",
        }),
      ).rejects.toMatchObject({
        reason: "browser-placement-unavailable",
        details: { placements: [] },
      });
      await expect(
        browser.openAgentSession({
          agentBindingId: `run:${run.runId}`,
          ownerId: run.userId,

          fresh: true,
        }),
      ).rejects.toMatchObject({ code: "runner_offline" });
      await fixture.store.revokeRunner(home, run.userId);
      expect(
        await fixture.database
          .selectFrom("browserProfileDeletions")
          .select(["state", "deletedAt"])
          .where("profileId", "=", profile.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ state: "unconfirmed", deletedAt: null });
      const removed = await browser.workspaceBootstrap(run.userId);
      expect(removed.profileHomes).toEqual([run.runnerId]);
      expect(removed.profiles).toEqual([]);
      expect(removed.profileDeletions ?? []).toEqual([]);
    } finally {
      await browser.close();
    }
  });

  it.for(["run", "main", "explicit", "ambiguous", "unavailable-run", "no-home"] as const)(
    "places an approved profile using %s",
    async (choice, { storeFixture: fixture }) => {
      const personal = choice === "main";
      const run = await setup(fixture);
      const turn = await fixture.enqueueHumanTrigger({
        content: [{ type: "text", text: "Start work" }],
        idempotencyKey: "approval-run",
        requestedBy: run.userId,
        threadId: run.thread.id,
      });
      await fixture.store.claimCommand(turn.command.id, "approval-dispatcher");
      const binding = await fixture.store.acquireExecutionBinding({
        bindingLeaseExpiresAt: new Date(Date.now() + 60_000),
        continuationIdentity: testContinuationIdentity,
        harnessInstanceId: run.harnessInstance.id,
        leaseTokenHash: "approval-lease",

        runnerBootId: "approval-boot",
        runnerId: run.runnerId,
        runId: turn.run.id,
        threadId: run.thread.id,
      });
      await fixture.store.commitRunnerEvent({
        environmentId: run.environmentId,
        event: pendingEvent({
          bindingGeneration: binding.bindingGeneration,
          data: { status: "running" },
          environmentId: run.environmentId,
          ordinal: 0,
          runId: turn.run.id,
          threadId: run.thread.id,
          type: "run.started",
        }),
        runnerBootId: "approval-boot",
        runnerId: run.runnerId,
      });
      const home = await computer(fixture, run.userId);
      if (choice === "unavailable-run" || choice === "no-home")
        await fixture.database
          .updateTable("runners")
          .set({ allowedModules: sql`'["agents"]'::jsonb` })
          .where("id", "=", run.runnerId)
          .execute();
      if (choice === "no-home")
        await fixture.database
          .updateTable("runners")
          .set({ allowedModules: sql`'["agents"]'::jsonb` })
          .where("id", "=", home)
          .execute();
      const { browser } = service(fixture, {
        personal,
        ...(choice === "run"
          ? { runnerId: home }
          : choice === "unavailable-run"
            ? { runnerId: run.runnerId }
            : {}),
      });
      try {
        const request = await browser.requestAccess({
          callId: "profile",
          ownerId: run.userId,
          runId: turn.run.id,
          threadId: run.thread.id,

          reason: "Separate work identity",
          suggestion: { kind: "new", suggestedName: "Work" },
        });
        const response = browserAccessResponse(
          { kind: "new" },
          "Work",
          choice === "explicit" ? home : null,
        );
        const resolution = browser.resolveRequest({
          requestId: request.requestId,
          expectedRevision: (await fixture.store.requests.revision(request.requestId))!,
          resolvedBy: run.userId,
          response,
        });
        if (choice === "ambiguous" || choice === "no-home") {
          await expect(resolution).rejects.toMatchObject({
            reason:
              choice === "no-home"
                ? "browser-placement-unavailable"
                : "browser-placement-ambiguous",
          });
          expect((await fixture.store.requests.get(request.requestId))?.status).toBe("pending");
        } else {
          expect((await resolution).profile?.homeRunnerId).toBe(
            choice === "main" ? run.runnerId : home,
          );
          if (choice === "unavailable-run")
            expect(
              (
                await browser.createProfile({
                  ownerId: run.userId,
                  name: "Ordinary",
                  idempotencyKey: "ordinary",
                })
              ).homeRunnerId,
            ).toBe(home);
        }
      } finally {
        await browser.close();
      }
    },
  );

  it("lists the owner's agent profiles and reports the home independently of the Run's computer", async ({
    storeFixture: fixture,
  }) => {
    const run = await setup(fixture);
    await fixture.database
      .updateTable("runners")
      .set({ allowedModules: sql`'["agents","browser"]'::jsonb` })
      .where("id", "=", run.runnerId)
      .execute();
    const home = await computer(fixture, run.userId);
    const { browser, placements } = service(fixture);
    try {
      const profile = await browser.createProfile({
        ownerId: run.userId,
        name: "Work",
        homeRunnerId: home,
        idempotencyKey: "work",
      });
      await browser.createProfile({
        ownerId: run.userId,
        name: "Private",
        homeRunnerId: run.runnerId,
        idempotencyKey: "private",
      });
      expect(await browser.listAgentProfiles(run.userId)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: profile.id,
            home: { runnerId: home, name: "Mac mini", reachable: false },
          }),
        ]),
      );
      placements.push({
        available: true,
        agents: false,
        kind: "runner",
        runnerId: home,
        runtimeId: "home",
        label: "Mac mini",
        environmentIds: [],
      });
      expect(await browser.listAgentProfiles(run.userId)).toEqual([
        expect.objectContaining({
          name: "Work",
          home: { runnerId: home, name: "Mac mini", reachable: true },
        }),
        expect.objectContaining({
          name: "Private",
          home: { runnerId: run.runnerId, name: "Hosting computer", reachable: false },
        }),
      ]);
      await browser.deleteProfile({ ownerId: run.userId, profileId: profile.id });
      expect(await browser.listAgentProfiles(run.userId)).toEqual([
        expect.objectContaining({
          name: "Private",
          home: expect.objectContaining({ runnerId: run.runnerId }),
        }),
      ]);
    } finally {
      await browser.close();
    }
  });

  it("deleting a profile has every socket reread the browser usage of its open tasks, which no longer list the profile's sessions", async ({
    storeFixture: fixture,
  }) => {
    const run = await setup(fixture);
    const realtime = new RealtimeHub();
    const browser = new BrowserService({
      deploymentId: createId("deployment"),
      hostOrigin: new URL("https://host.test"),
      repository: fixture.store,
      signer: {} as never,
      personal: true,
      localProfiles: new BrowserLocalProfiles({
        deploymentId: createId("deployment"),
        baseUrl: new URL("https://host.test"),
        repository: fixture.store,
      }),
      onSessionsChanged: () => undefined,
      onProfileArchived: () => realtime.refreshObservedBrowserUsage(),
      targetResolver: { placements: () => [], resolve: () => undefined },
    });
    const makeThread = async (title: string) =>
      (
        await fixture.store.createThread({
          createdBy: run.userId,
          environmentId: run.environmentId,
          harnessInstanceId: run.harnessInstance.id,
          idempotencyKey: `archive-notice-${title}-${randomUUID()}`,
          modelSelection: testModelSelection,
          title,
        })
      ).thread.id;
    const archivedOnly = await makeThread("Archived only");
    const mixed = await makeThread("Archived and kept");
    const keptOnly = await makeThread("Kept only");
    const observe = (threadIds: readonly ThreadId[]) => {
      const messages: HostToClientMessage[] = [];
      const unregister = realtime.registerConnection({
        userId: run.userId,
        sessionId: createId("authSession"),
        sync: { wake: () => undefined, observedThreadIds: () => threadIds } as never,
        sink: {
          id: randomUUID(),
          send: async (message) => {
            messages.push(message);
          },
          close: () => undefined,
        },
      });
      return { messages, unregister };
    };
    const affectedViewer = observe([archivedOnly, mixed]);
    const keptViewer = observe([keptOnly]);
    const idle = observe([]);
    const usage = async (threadId: ThreadId) =>
      (await fixture.store.getThreadBrowserUsage({ ownerId: run.userId, threadId, runIds: [] }))
        .map((use) => use.sessionId)
        .sort();
    try {
      const archivedProfile = await fixture.store.createBrowserProfile({
        ownerId: run.userId,
        name: "Work",
        homeRunnerId: run.runnerId,
        idempotencyKey: "archive-notice-work",
      });
      const keptProfile = await fixture.store.createBrowserProfile({
        ownerId: run.userId,
        name: "Personal",
        homeRunnerId: run.runnerId,
        idempotencyKey: "archive-notice-personal",
      });
      const insertSession = async (
        profileId: typeof archivedProfile.id,
        state: "ready" | "closed",
      ) => {
        const sessionId = createBrowserSessionId();
        await sql`insert into browser_sessions(id,tab_group_id,origin,profile_id,placement_key,runner_id,runtime_id,state)
          values(${sessionId},${sessionId},'person',${profileId},'personal',${run.runnerId},'browser',${state})`.execute(
          fixture.database,
        );
        return sessionId;
      };
      const archivedClosed = await insertSession(archivedProfile.id, "closed");
      const archivedReady = await insertSession(archivedProfile.id, "ready");
      const kept = await insertSession(keptProfile.id, "ready");
      for (const [sessionId, threadId] of [
        [archivedClosed, archivedOnly],
        [archivedReady, mixed],
        [kept, mixed],
        [kept, keptOnly],
      ] as const)
        await fixture.store.recordBrowserSessionUse({
          ownerId: run.userId,
          sessionId,
          owner: { kind: "task", threadId },
          page: { site: "https://example.com", title: "Example" },
        });
      expect(await usage(archivedOnly)).toEqual([archivedClosed]);
      expect(await usage(mixed)).toEqual([archivedReady, kept].sort());

      await browser.deleteProfile({ ownerId: run.userId, profileId: archivedProfile.id });

      expect(affectedViewer.messages).toEqual([
        { type: "host.browser-usage-changed", threadIds: [archivedOnly, mixed] },
      ]);
      expect(keptViewer.messages).toEqual([
        { type: "host.browser-usage-changed", threadIds: [keptOnly] },
      ]);
      expect(idle.messages).toEqual([]);
      expect(await usage(archivedOnly)).toEqual([]);
      expect(await usage(mixed)).toEqual([kept]);
      expect(await usage(keptOnly)).toEqual([kept]);
    } finally {
      affectedViewer.unregister();
      keptViewer.unregister();
      idle.unregister();
      await browser.close();
    }
  });

  it("retires a deleted profile's tabs and emptied groups, stops its live sessions, and clears agent holds through browser.profile.delete", async ({
    storeFixture: fixture,
  }) => {
    const run = await setup(fixture);
    const tabStore = new TabStore(fixture.database);
    const unused = async () => {
      throw new Error("unused");
    };
    const tabs = new TabService({
      store: tabStore,
      devices: fixture.store,
      pages: {
        open: unused,
        state: async () => ({ state: "asleep", usedBy: [] }),
        activate: unused,
        bind: unused,
        closeViewers: async () => undefined,
      },
      nativeTargets: {
        resolveWindow: unused,
        windowState: async () => ({ state: "asleep", usedBy: [] }),
        phoneState: async () => ({ state: "asleep", usedBy: [] }),
        openOwnerView: unused,
        closeOwnerViews: async () => undefined,
        onTargetAcquired: () => () => undefined,
      },
      plugins: { page: unused },
      computer: async (owner, id, db) => ({
        ...(await tabComputer(owner, id, db)),
        connected: true,
      }),
      canRead: canReadTab,
      readAuthority: tabReadAuthority,
      readableWork: async (_actor, owners) => new Set(owners.map(workOwnerKey)),
      authorize: authorizeTabTarget,
      authorizeMembership: authorizeTabActor,
      onError: (error) => {
        throw error;
      },
    });
    const workingNotices: AgentPlaceChange[] = [];
    const liveWork = new AgentLiveWork(
      placeChanges((_owner, notice) => workingNotices.push(notice)),
    );
    const placesAtSessionPublish: ReturnType<AgentLiveWork["places"]>[] = [];
    const errors: unknown[] = [];
    const browser = new BrowserService({
      deploymentId: createId("deployment"),
      hostOrigin: new URL("https://host.test"),
      repository: fixture.store,
      signer: {} as never,
      personal: true,
      localProfiles: new BrowserLocalProfiles({
        deploymentId: createId("deployment"),
        baseUrl: new URL("https://host.test"),
        repository: fixture.store,
      }),
      profileRequestRunner: async () => run.runnerId,
      onSessionsChanged: () => placesAtSessionPublish.push(liveWork.places(run.userId)),
      onHoldsDropped: (ownerId, tabIds) => {
        for (const tabId of tabIds) liveWork.forgetTab(ownerId, tabId);
      },
      onTabsChanged: (ownerId, tabIds) => {
        tabs.changed(ownerId, tabIds);
      },
      onError: (error) => errors.push(error),
      targetResolver: { placements: () => [], resolve: () => undefined },
    });
    const admin = new AdministrationService(
      {
        store: fixture.store,
        browser,
      } as never,
      () => undefined,
    );
    const person = { kind: "person", ownerId: run.userId } as const;
    try {
      const deletedProfile = await fixture.store.createBrowserProfile({
        ownerId: run.userId,
        name: "Shopping",
        homeRunnerId: run.runnerId,
        idempotencyKey: "delete-retires-shopping",
      });
      const keptProfile = await fixture.store.createBrowserProfile({
        ownerId: run.userId,
        name: "Personal",
        homeRunnerId: run.runnerId,
        idempotencyKey: "delete-retires-personal",
      });
      const deletedSessionId = createBrowserSessionId();
      const keptSessionId = createBrowserSessionId();
      for (const [sessionId, profileId] of [
        [deletedSessionId, deletedProfile.id],
        [keptSessionId, keptProfile.id],
      ] as const) {
        await sql`insert into browser_sessions(id,tab_group_id,origin,profile_id,placement_key,runner_id,runtime_id,state)
          values(${sessionId},${sessionId},'person',${profileId},'personal',${run.runnerId},'browser','ready')`.execute(
          fixture.database,
        );
      }
      await fixture.database
        .insertInto("browserSessionAttachments")
        .values({
          sessionId: deletedSessionId,
          agentBindingId: `thread:${run.threadId}`,
          ownerId: run.userId,
        })
        .execute();

      const computerId = DeviceIdSchema.parse(run.runnerId);
      const openPage = async (
        sessionId: typeof deletedSessionId,
        profileId: typeof deletedProfile.id,
        profileName: string,
        suffix: string,
      ) => {
        const id = TabIdSchema.parse(`${sessionId}-${suffix}`);
        await tabStore.recordPage({
          id,
          ownerId: run.userId,
          computerId,
          kind: "page",
          title: suffix,
          url: `https://example.test/${suffix}`,
          profileId,
          profileName,
          openedBy: "person",
          pageBinding: { lineageId: sessionId, sessionId, surfaceId: id },
        });
        return id;
      };
      const standaloneTab = await openPage(deletedSessionId, deletedProfile.id, "Shopping", "solo");
      const groupedTab = await openPage(deletedSessionId, deletedProfile.id, "Shopping", "grouped");
      const mixedDeletedTab = await openPage(
        deletedSessionId,
        deletedProfile.id,
        "Shopping",
        "mixed-del",
      );
      const closedTab = await openPage(deletedSessionId, deletedProfile.id, "Shopping", "closed");
      const keptTab = await openPage(keptSessionId, keptProfile.id, "Personal", "kept");
      await tabStore.close(run.userId, [closedTab], "close-before-delete");
      const onlyDeletedGroup = await tabStore.organize(
        run.userId,
        { tabIds: [groupedTab], group: { name: "Shopping only", color: "blue" } },
        "group-shopping-only",
      );
      const mixedGroup = await tabStore.organize(
        run.userId,
        { tabIds: [mixedDeletedTab, keptTab], group: { name: "Mixed", color: "green" } },
        "group-mixed",
      );
      const onlyDeletedGroupId = onlyDeletedGroup.layout.items.find(
        (item) => item.kind === "group" && item.group.name === "Shopping only",
      );
      const mixedGroupId = mixedGroup.layout.items.find(
        (item) => item.kind === "group" && item.group.name === "Mixed",
      );
      expect(onlyDeletedGroupId?.kind).toBe("group");
      expect(mixedGroupId?.kind).toBe("group");

      // Connected agent holds a Watch record on the deleted profile's tab.
      const connectionId = createId("agentConnection");
      knowWork(liveWork, { connectionId, generation: 1 }, run.userId);
      liveWork.note(agentWorkBinding(connectionId, 1), standaloneTab);
      expect(liveWork.places(run.userId)).toEqual([
        { connectionId, place: { kind: "tab", tabId: standaloneTab } },
      ]);
      // Warm TabService catalog before deletion.
      expect((await tabs.list(person, {})).tabs.map((tab) => tab.tabId)).toEqual(
        expect.arrayContaining([standaloneTab, groupedTab, mixedDeletedTab, keptTab]),
      );

      // Delete through the administration door (`browser.profile.delete`).
      placesAtSessionPublish.length = 0;
      await admin.execute(
        { kind: "person", userId: run.userId },
        {
          type: "browser.profile.delete",
          idempotencyKey: "delete-shopping-profile",
          profileId: deletedProfile.id,
        },
      );

      // No stop errors (previously getBrowserSessionForOwner threw not_found on archived profiles).
      expect(errors).toEqual([]);
      // Person's tab list no longer shows the deleted profile's tabs or its emptied group, while
      // preserving the other profile's tab and the mixed group's surviving member.
      const listed = await tabs.list(person, {});
      expect(listed.tabs.map((tab) => tab.tabId)).toEqual([keptTab]);
      expect(listed.groups).toEqual([
        expect.objectContaining({
          name: "Mixed",
          tabIds: [keptTab],
        }),
      ]);
      // Closed tabs of the deleted profile are also retired (cannot be reopened).
      for (const retiredId of [standaloneTab, groupedTab, mixedDeletedTab, closedTab])
        expect(await tabStore.get(run.userId, retiredId, true)).toBeNull();
      // Live session was stopped and its attachment cleared; the other profile's session stays ready.
      expect(
        (
          await fixture.database
            .selectFrom("browserSessions")
            .select("state")
            .where("id", "=", deletedSessionId)
            .executeTakeFirstOrThrow()
        ).state,
      ).toBe("closed");
      expect(
        await fixture.database
          .selectFrom("browserSessionAttachments")
          .select("sessionId")
          .where("sessionId", "=", deletedSessionId)
          .execute(),
      ).toEqual([]);
      expect(
        (
          await fixture.database
            .selectFrom("browserSessions")
            .select("state")
            .where("id", "=", keptSessionId)
            .executeTakeFirstOrThrow()
        ).state,
      ).toBe("ready");
      // Connected agent's Watch record on the deleted profile's tab was cleared.
      expect(placesAtSessionPublish).toContainEqual([]);
      expect(placesAtSessionPublish.flat()).toEqual([]);
      expect(liveWork.places(run.userId)).toEqual([]);
      expect(workingNotices.at(-1)).toEqual({ connectionId, place: null });
    } finally {
      tabs.dispose();
      await browser.close();
    }
  });

  it("publishes exactly one tab-removal notice after invalidating the warm catalog on profile deletion while keeping session notices", async ({
    storeFixture: fixture,
  }) => {
    const run = await setup(fixture);
    const tabStore = new TabStore(fixture.database);
    const unused = async () => {
      throw new Error("unused");
    };
    const tabs = new TabService({
      store: tabStore,
      devices: fixture.store,
      pages: {
        open: unused,
        state: async () => ({ state: "asleep", usedBy: [] }),
        activate: unused,
        bind: unused,
        closeViewers: async () => undefined,
      },
      nativeTargets: {
        resolveWindow: unused,
        windowState: async () => ({ state: "asleep", usedBy: [] }),
        phoneState: async () => ({ state: "asleep", usedBy: [] }),
        openOwnerView: unused,
        closeOwnerViews: async () => undefined,
        onTargetAcquired: () => () => undefined,
      },
      plugins: { page: unused },
      computer: async (owner, id, db) => ({
        ...(await tabComputer(owner, id, db)),
        connected: true,
      }),
      canRead: canReadTab,
      readAuthority: tabReadAuthority,
      readableWork: async (_actor, owners) => new Set(owners.map(workOwnerKey)),
      authorize: authorizeTabTarget,
      authorizeMembership: authorizeTabActor,
      onError: (error) => {
        throw error;
      },
    });
    const announcements: string[] = [];
    const person = { kind: "person", ownerId: run.userId } as const;
    let tabListAtNotice: Promise<string[]> | null = null;
    let changedTabsAtNotice: string[] = [];
    let recording = false;
    const removeHooks = fixture.observePersonalReactions({
      notice: (notice) => {
        if (!recording) return;
        // Mirrors runtime.ts wake(): invalidate the warm catalog before publishing the durable revision.
        if (notice.changedTabs.size > 0)
          tabs.changed(
            undefined,
            [...notice.changedTabs].map((id) => TabIdSchema.parse(id)),
          );
        else if (notice.resourceKinds.has("tab-layout")) tabs.changed();
        for (const kind of notice.resourceKinds) announcements.push(`durable:${kind}`);
        if (notice.resourceKinds.has("tab") && !tabListAtNotice) {
          changedTabsAtNotice = [...notice.changedTabs];
          tabListAtNotice = tabs.list(person, {}).then((view) => view.tabs.map((t) => t.tabId));
        }
      },
      reaction: () => undefined,
    });
    const browser = new BrowserService({
      deploymentId: createId("deployment"),
      hostOrigin: new URL("https://host.test"),
      repository: fixture.store,
      signer: {} as never,
      personal: true,
      localProfiles: new BrowserLocalProfiles({
        deploymentId: createId("deployment"),
        baseUrl: new URL("https://host.test"),
        repository: fixture.store,
      }),
      profileRequestRunner: async () => run.runnerId,
      onSessionsChanged: (_ids, options) => {
        if (!recording) return;
        announcements.push(
          "announce:browser-placement",
          "announce:browser-availability",
          ...(options?.tabs === false ? [] : ["announce:tab"]),
        );
      },
      onTabsChanged: (ownerId, tabIds, stateChanged) => {
        tabs.changed(ownerId, tabIds);
        if (recording && stateChanged) announcements.push("announce:tab");
      },
      onError: (error) => {
        throw error;
      },
      targetResolver: { placements: () => [], resolve: () => undefined },
    });
    const admin = new AdministrationService(
      { store: fixture.store, browser } as never,
      () => undefined,
    );
    try {
      const profile = await fixture.store.createBrowserProfile({
        ownerId: run.userId,
        name: "Ephemeral",
        homeRunnerId: run.runnerId,
        idempotencyKey: "one-notice-profile",
      });
      const sessionId = createBrowserSessionId();
      await sql`insert into browser_sessions(id,tab_group_id,origin,profile_id,placement_key,runner_id,runtime_id,state)
        values(${sessionId},${sessionId},'person',${profile.id},'ephemeral',${run.runnerId},'browser','ready')`.execute(
        fixture.database,
      );
      const tabId = TabIdSchema.parse(`${sessionId}-tab`);
      await tabStore.recordPage({
        id: tabId,
        ownerId: run.userId,
        computerId: DeviceIdSchema.parse(run.runnerId),
        kind: "page",
        title: "One Notice Tab",
        url: "https://example.test/one",
        profileId: profile.id,
        profileName: "Ephemeral",
        openedBy: "person",
        pageBinding: { lineageId: sessionId, sessionId, surfaceId: tabId },
      });
      // Warm the person's tab catalog before deletion.
      expect((await tabs.list(person, {})).tabs.map((t) => t.tabId)).toEqual([tabId]);

      recording = true;
      await admin.execute(
        { kind: "person", userId: run.userId },
        {
          type: "browser.profile.delete",
          idempotencyKey: "one-notice-delete",
          profileId: profile.id,
        },
      );
      recording = false;

      const tabNotices = announcements.filter(
        (entry) => entry === "durable:tab" || entry === "announce:tab",
      );
      expect(tabNotices, JSON.stringify(announcements)).toEqual(["durable:tab"]);
      expect(changedTabsAtNotice).toEqual([tabId]);
      expect(await tabListAtNotice).toEqual([]);
      expect(
        announcements.some((entry) => entry.endsWith(":browser-placement")),
        JSON.stringify(announcements),
      ).toBe(true);
      expect(
        announcements.some((entry) => entry.endsWith(":browser-availability")),
        JSON.stringify(announcements),
      ).toBe(true);
    } finally {
      removeHooks();
      tabs.dispose();
      await browser.close();
    }
  });

  it("suppresses durable tab bumps when a pooled session of an archived profile closes asynchronously via advanceBrowserPoolSlot or closeBrowserPoolSessions", async ({
    storeFixture: fixture,
  }) => {
    const run = await setup(fixture);
    const archivedProfile = await fixture.store.createBrowserProfile({
      ownerId: run.userId,
      name: "Archived Pooled",
      homeRunnerId: run.runnerId,
      idempotencyKey: "archived-pooled-late-stop",
    });
    const activeProfile = await fixture.store.createBrowserProfile({
      ownerId: run.userId,
      name: "Active Pooled",
      homeRunnerId: run.runnerId,
      idempotencyKey: "active-pooled-late-stop",
    });
    const slotId = `bps_${randomUUID()}`;
    const runtimeId = "pool-runtime";
    const slot = await installBrowserPoolSlot(fixture.database, {
      runnerId: run.runnerId,
      slotId,
      term: 1,
      runtimeId,
      instanceId: randomUUID(),
      epoch: 1,
    });
    const archivedParkSession = createBrowserSessionId();
    const archivedEndSession = createBrowserSessionId();
    const activeSession = createBrowserSessionId();
    const guestSession = createBrowserSessionId();
    const insertClosingPoolSession = async (
      sessionId: ReturnType<typeof createBrowserSessionId>,
      profileId: typeof archivedProfile.id | null,
    ) => {
      await fixture.database
        .insertInto("browserSessions")
        .values({
          id: sessionId,
          tabGroupId: sessionId,
          origin: "person",
          profileId,
          placementKey: `runner:${run.runnerId}`,
          runnerId: run.runnerId,
          runtimeId,
          state: "closing",
          opener: null,
          createdAt: new Date(),
          updatedAt: new Date(),
          closedAt: null,
        })
        .execute();
      await fixture.database
        .insertInto("browserPoolSessions")
        .values({
          sessionId,
          runnerId: run.runnerId,
          slotId,
          term: 1,
        })
        .execute();
    };
    await insertClosingPoolSession(archivedParkSession, archivedProfile.id);
    await fixture.database
      .updateTable("browserProfiles")
      .set({ archivedAt: new Date() })
      .where("id", "=", archivedProfile.id)
      .execute();

    const bumped: string[] = [];
    const unhook = fixture.observePersonalReactions({
      notice: (notice) => {
        for (const kind of notice.resourceKinds) bumped.push(kind);
      },
      reaction: () => undefined,
    });
    try {
      // 1. A late park closing an archived profile's closing session via advanceBrowserPoolSlot
      // must suppress `tab` from durable archive state while keeping placement & availability.
      await advanceBrowserPoolSlot(
        fixture.database,
        slot,
        { phase: "parked" },
        {
          losses: [{ sessionId: archivedParkSession, reason: "paused", surfaces: [] }],
          closing: { kind: "guest-paused" },
        },
      );
      expect(bumped).not.toContain("tab");
      expect(bumped).toContain("browser-placement");
      expect(bumped).toContain("browser-availability");

      // 2. Direct closeBrowserPoolSessions (without any caller flag) on an archived profile's
      // session also suppresses `tab` from durable archive state.
      await insertClosingPoolSession(archivedEndSession, archivedProfile.id);
      bumped.length = 0;
      await closeBrowserPoolSessions(fixture.database, slot, [archivedEndSession], {
        kind: "runtime-ended",
      });
      expect(bumped).not.toContain("tab");
      expect(bumped).toContain("browser-placement");
      expect(bumped).toContain("browser-availability");

      // 3. Active profile and Guest sessions still bump `tab` on close.
      await insertClosingPoolSession(activeSession, activeProfile.id);
      bumped.length = 0;
      await closeBrowserPoolSessions(fixture.database, slot, [activeSession], {
        kind: "runtime-ended",
      });
      expect(bumped).toContain("tab");

      await insertClosingPoolSession(guestSession, null);
      bumped.length = 0;
      await closeBrowserPoolSessions(fixture.database, slot, [guestSession], {
        kind: "runtime-ended",
      });
      expect(bumped).toContain("tab");
    } finally {
      unhook();
    }
  });
});
