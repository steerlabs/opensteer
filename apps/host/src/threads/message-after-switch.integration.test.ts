import { randomUUID } from "node:crypto";
import {
  createId,
  ModelSelectionSchema,
  type EnvironmentId,
  type HarnessInstanceId,
  type RunnerId,
} from "@opensteer/core";
import {
  completeDeploymentAdoption,
  createDatabase,
  managedWorkspaceEnrollmentPrefix,
  personalComputerGrant,
} from "@opensteer/database";
import {
  describeStore,
  enrollTestRunner,
  testModelSelection,
  type StoreFixture,
} from "@opensteer/database/test-support/store";
import { CommandService, KeyedAdmissionQueue, RunnerRegistry } from "@opensteer/orchestration";
import { sql } from "kysely";
import { expect } from "vitest";
import { FollowingWork } from "../main-computer/following-work.js";
import { ThreadService } from "./thread-service.js";

/** A Home on one computer, with a laptop of the person's that it can be switched to. */
async function home(f: StoreFixture) {
  const task = await f.createRunFixture("after-switch");
  const { database, store } = f;
  await f.enablePersonalRemoteAccess();
  const { driverKind, sourceId } = task.harnessInstance;
  const laptop = { runnerId: createId("runner"), environmentId: createId("environment") };
  await enrollTestRunner(store, {
    ...laptop,
    allowedModules: personalComputerGrant,
    createdBy: task.userId,
    name: "Laptop",
    runnerKind: "local",
    tokenSuffix: "laptop",
  });
  const account = async (environmentId: EnvironmentId, name: string) => {
    const made = await store.createHarnessInstance({
      config: {},
      driverKind,
      environmentId,
      name,
      sourceId,
      stateKind: "isolated",
    });
    await f.recordReadyHarnessCatalog(environmentId, made);
    return made;
  };
  await f.recordReadyHarnessCatalog(task.environmentId, task.harnessInstance);

  const runners = new RunnerRegistry({
    hooks: {
      authorize: async () => undefined,
      onEvent: async (_identity, event) => event.ordinal,
    },
  });
  const connected = (runnerId: RunnerId, environmentId: EnvironmentId) =>
    runners.seedPersistedSleep([
      {
        runnerId,
        generation: 1,
        asleepSince: new Date(),
        platform: "linux",
        agents: {
          environmentIds: [environmentId],
          harnessDrivers: [
            {
              driverKind,
              accessModes: ["approval-required", "full-access"],
              readiness: "configured",
              sources: [],
            },
          ],
        },
      },
    ]);
  let accountsKnown = true;
  const work = new FollowingWork({
    store,
    connectedBoot: () => null,
    accountsKnown: () => accountsKnown,
    onAccountAdded: () => undefined,
    onTakenOver: () => undefined,
    onError: (error) => {
      throw error;
    },
  });
  const threads = new ThreadService({
    store,
    commands: new CommandService({
      store,
      admission: new KeyedAdmissionQueue({
        maxInFlight: 8,
        maxQueuedBytes: 1024 * 1024,
        maxQueuedCommands: 100,
      }),
      onExecutionQueued: () => {},
    }),
    runners,
    followingWork: work,
    placeContext: {} as never,
    browser: {} as never,
  });
  const person = { kind: "person", userId: task.userId } as const;
  return {
    account,
    connected,
    laptop,
    task,
    know: (known: boolean) => {
      accountsKnown = known;
    },
    /** A reply the person picked an account for, as their device sends it. */
    reply: (
      idempotencyKey: string,
      harnessInstanceId: HarnessInstanceId,
      picked: Partial<typeof testModelSelection> = {},
    ) =>
      threads.sendMessage(person, {
        type: "thread.sendMessage",
        delivery: "queue",
        threadId: task.threadId,
        content: [{ type: "text", text: idempotencyKey }],
        // A device has no say in what an engine itself calls the model.
        execution: {
          harnessInstanceId,
          modelSelection: { ...testModelSelection, nativeModelId: "another-model", ...picked },
        },
        idempotencyKey,
      }),
    start: (idempotencyKey: string, harnessInstanceId: HarnessInstanceId, folder?: string) =>
      threads.start(person, {
        type: "thread.start",
        content: [{ type: "text", text: idempotencyKey }],
        environmentId: task.environmentId,
        execution: {
          accessMode: "approval-required",
          harnessInstanceId,
          modelSelection: testModelSelection,
        },
        idempotencyKey,
        title: idempotencyKey,
        ...(folder ? { folder } : {}),
      }),
    /** The person switches to the laptop, and it takes over what was on this computer. */
    async switchToLaptop({ cloud }: { readonly cloud: boolean }) {
      const now = new Date();
      if (cloud)
        await database
          .insertInto("runnerEnrollments")
          .values({
            id: `ren_${randomUUID()}`,
            name: "Cloud Computer",
            tokenHash: randomUUID(),
            allowedModules: sql`${JSON.stringify(personalComputerGrant)}::jsonb`,
            createdBy: task.userId,
            ownerKind: "deployment",
            ownerUserId: null,
            idempotencyKey: `${managedWorkspaceEnrollmentPrefix}cc_1`,
            requestFingerprint: randomUUID(),
            runnerKind: "main",
            expiresAt: now,
            consumedAt: now,
            runnerId: task.runnerId,
            createdAt: now,
          })
          .execute();
      const deployment = await database
        .selectFrom("deployments")
        .selectAll()
        .executeTakeFirstOrThrow();
      await sql`create table deployment_adoption_in_progress (archive_id text not null, started_at timestamptz not null default now())`.execute(
        database,
      );
      await sql`insert into deployment_adoption_in_progress (archive_id) values (${`arc_${randomUUID()}`})`.execute(
        database,
      );
      const adopting = createDatabase({ connectionString: f.databaseUrl, maxConnections: 2 });
      try {
        await completeDeploymentAdoption(
          adopting,
          {
            deploymentId: deployment.id,
            source: {
              hostInstanceId: deployment.activeHostInstanceId,
              epoch: deployment.epoch,
              verificationKeys: [{ algorithm: "Ed25519", spki: "AAAA" }],
            },
            target: {
              hostInstanceId: createId("hostInstance"),
              canonicalOrigin: "http://target.example.invalid:4310",
              deploymentShape: { kind: "personal" },
              environmentId: laptop.environmentId,
            },
            promoteRunnerId: laptop.runnerId,
            links: { threadUrl: (id) => `/threads/${id}` },
          },
          now,
        );
      } finally {
        await adopting.destroy();
      }
      // As the laptop says where Agent home is.
      await database
        .updateTable("personalSettings")
        .set({ agentHomeComputerId: laptop.runnerId, agentHomeRebind: false })
        .execute();
      connected(laptop.runnerId, laptop.environmentId);
    },
    async takeOver() {
      work.wake();
      await work.idle();
      // Nobody has signed in to them there yet, as after a first switch.
      const accounts = await store.listHarnessInstances({ environmentIds: [laptop.environmentId] });
      return (named: HarnessInstanceId) => accounts.find(({ cameFrom }) => cameFrom === named)!.id;
    },
    work,
  };
}

const placeOf = (f: StoreFixture, runId: string) =>
  f.database
    .selectFrom("runs")
    .select(["environmentId", "harnessInstanceId"])
    .where("id", "=", runId as never)
    .executeTakeFirstOrThrow();

describeStore("what a person wrote before the main computer changed, and sent after", (it) => {
  it("a reply with an AI picked for it goes on with that one's counterpart", async ({
    storeFixture: f,
  }) => {
    const h = await home(f);
    const work = await h.account(h.task.environmentId, "Work");
    const other = await h.account(h.task.environmentId, "Other");
    // The former Home took this one; its device never heard so.
    const before = await h.reply("accepted before", work.id);
    await h.switchToLaptop({ cloud: false });
    const counterpart = await h.takeOver();

    const sent = await h.reply("waited", work.id);
    const waited = await f.database
      .selectFrom("threadInputs")
      .select("execution")
      .where("messageId", "=", sent.message.id)
      .executeTakeFirstOrThrow();
    expect(waited.execution).toEqual({
      harnessInstanceId: counterpart(work.id),
      modelSelection: testModelSelection,
    });
    expect(counterpart(work.id)).not.toBe(counterpart(other.id));
    // Also while the main computer sleeps: which account took its place is kept.
    h.know(false);
    expect(await h.reply("while it sleeps", work.id)).toMatchObject({ wasDuplicate: false });

    // Its device sends each again as it was, and neither becomes another message.
    for (const [key, message] of [
      ["accepted before", before.message],
      ["waited", sent.message],
    ] as const)
      expect(await h.reply(key, work.id)).toMatchObject({
        wasDuplicate: true,
        message: { id: message.id },
      });
  });

  it("a reply is refused, with the reason, where the main computer has no such AI", async ({
    storeFixture: f,
  }) => {
    const h = await home(f);
    await h.switchToLaptop({ cloud: false });
    await h.takeOver();
    const later = await h.account(h.task.environmentId, "Made there since");
    // It may have one, as long as it hasn't said so.
    h.know(false);
    await expect(h.reply("nobody there", later.id)).rejects.toMatchObject({ retryable: true });
    h.know(true);
    await expect(h.reply("nobody there", later.id)).rejects.toMatchObject({
      code: "conflict",
      reason: "ai-not-on-main-computer",
      retryable: false,
    });
  });

  it("a reply's model is checked as far as its account can say, and never less than that", async ({
    storeFixture: f,
  }) => {
    const h = await home(f);
    const work = await h.account(h.task.environmentId, "Work");
    await h.switchToLaptop({ cloud: false });
    const counterpart = await h.takeOver();
    const elsewhere = {
      providerId: ModelSelectionSchema.shape.providerId.parse("elsewhere"),
    };
    // Before its sign-in the account has named no model, and the person's own list holds already.
    await h.reply("before the sign-in", work.id, elsewhere);
    await f.store.rememberExecutionChoice(h.task.userId, {
      allowedModels: [elsewhere],
    });
    await expect(h.reply("not allowed", work.id)).rejects.toMatchObject({
      message: "This model is disabled in AI settings.",
    });
    await f.store.rememberExecutionChoice(h.task.userId, { allowedModels: null });
    // Once the person has signed in, it is checked like any other reply.
    const signedIn = await f.store.getHarnessInstance(counterpart(work.id));
    await f.recordReadyHarnessCatalog(h.laptop.environmentId, signedIn!);
    await h.reply("after the sign-in", work.id);
    await expect(h.reply("no such model", work.id, elsewhere)).rejects.toMatchObject({
      message: "This account has no elsewhere models",
    });
  });

  it("a new task written for a Cloud Computer starts on the main computer", async ({
    storeFixture: f,
  }) => {
    const h = await home(f);
    const work = await h.account(h.task.environmentId, "Work");
    await h.switchToLaptop({ cloud: true });
    // Until the laptop has said which accounts it has, the task goes on waiting on its device.
    h.know(false);
    await expect(h.start("new task", work.id)).rejects.toMatchObject({ retryable: true });
    h.know(true);
    const counterpart = await h.takeOver();

    const started = await h.start("new task", work.id);
    const there = {
      environmentId: h.laptop.environmentId,
      harnessInstanceId: counterpart(work.id),
    };
    expect(started.thread).toMatchObject(there);
    expect(await placeOf(f, started.run!.id)).toEqual(there);
    expect(await h.start("new task", work.id)).toMatchObject({
      wasDuplicate: true,
      thread: { id: started.thread.id },
    });
    // Its files are not here.
    await expect(h.start("in a folder", work.id, "/srv/project")).rejects.toMatchObject({
      reason: "folder-left-in-cloud",
      retryable: false,
    });
  });

  it("a new task stays on the computer the person can still choose", async ({
    storeFixture: f,
  }) => {
    const h = await home(f);
    await h.switchToLaptop({ cloud: false });
    await h.takeOver();
    await expect(h.start("waits", h.task.harnessInstance.id)).rejects.toMatchObject({
      message: "The computer chosen for this work isn’t connected",
      retryable: true,
    });
    h.connected(h.task.runnerId, h.task.environmentId);
    expect((await h.start("there", h.task.harnessInstance.id)).thread).toMatchObject({
      environmentId: h.task.environmentId,
      harnessInstanceId: h.task.harnessInstance.id,
    });
  });
});
