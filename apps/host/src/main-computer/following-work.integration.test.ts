import { randomUUID } from "node:crypto";
import { createId, type HarnessInstanceId, type ThreadId } from "@opensteer/core";
import { personalComputerGrant, removeProvidedAccount } from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { putCompanyInForce } from "@opensteer/database/test-support/company";
import {
  describeStore,
  testRunnerDescriptor,
  type StoreFixture,
} from "@opensteer/database/test-support/store";
import { expect } from "vitest";
import { FollowingWork } from "./following-work.js";

/** A Home whose main computer was another one before, with an AI account of each owner on both. */
async function movedHome(f: StoreFixture, suffix: string) {
  const own = await f.createRunFixture(suffix);
  await f.enablePersonalRemoteAccess();
  const former = createId("environment");
  const runnerId = createId("runner");
  const id = `ren_${randomUUID()}`;
  await f.store.createRunnerEnrollment({
    allowedModules: personalComputerGrant,
    createdBy: own.userId,
    initialAccess: { use: true, browser: true, apps: true, files: true, agents: true },
    expiresAt: new Date(Date.now() + 600_000),
    id,
    idempotencyKey: id,
    name: "Former computer",
    requestFingerprint: id,
    runnerKind: "local",
    tokenHash: `sha256:${id}`,
  });
  await f.store.enrollRunnerConnection({
    descriptor: testRunnerDescriptor({
      environmentId: former,
      name: "Former computer",
      runnerId,
      runnerKind: "local",
    }),
    enrollmentTokenHash: `sha256:${id}`,
    publicKeyFingerprint: `sha256:${id}`,
    publicKeyPem: `-----BEGIN PUBLIC KEY-----\n${id}\n-----END PUBLIC KEY-----\n`,
  });
  putCompanyInForce(
    f.database,
    {
      name: "Acme",
      accounts: { ai: { name: "Acme AI", engine: "native", source: "openai", secret: "ai" } },
    },
    { secrets: { ai: "sk-acme" } },
  );
  const { driverKind, sourceId } = own.harnessInstance;
  const turnOff = (id: HarnessInstanceId) => f.store.updateHarnessInstance({ id, enabled: false });
  const add = async (environmentId: typeof former, providedBy?: string) => {
    const row = await f.store.createHarnessInstance({
      config: {},
      driverKind,
      environmentId,
      name: providedBy ? "Acme AI" : "Own",
      sourceId,
      stateKind: "isolated",
      ...(providedBy ? { providedBy } : {}),
    });
    await f.recordReadyHarnessCatalog(environmentId, row);
    return row.id;
  };
  await f.recordReadyHarnessCatalog(own.environmentId, own.harnessInstance);
  const there = { own: await add(former), company: await add(former, "ai") };
  const here = { own: own.harnessInstance.id, company: await add(own.environmentId, "ai") };
  /** A task of the former main computer on an account, as the change of it leaves one. */
  const task = async (name: string, account: HarnessInstanceId, picked?: HarnessInstanceId) => {
    const { threadId, thread, harnessInstance } = await f.createRunFixture(`${suffix}-${name}`);
    await commitPersonalMutation(f.database, (tx) =>
      tx
        .updateTable("threads")
        .set({ environmentId: former, harnessInstanceId: account, followsMainComputer: true })
        .where("id", "=", threadId)
        .execute(),
    );
    await turnOff(harnessInstance.id);
    if (picked)
      await f.store.enqueueThreadInput({
        requestedBy: own.userId,
        threadId,
        content: [{ type: "text", text: name }],
        idempotencyKey: `${suffix}-${name}`,
        policy: "queue",
        source: { kind: "human" },
        execution: { harnessInstanceId: picked, modelSelection: thread.modelSelection },
      });
    return threadId;
  };
  const at = async (threadId: ThreadId) => {
    const { environmentId, harnessInstanceId, followsMainComputer } = await f.database
      .selectFrom("threads")
      .select(["environmentId", "harnessInstanceId", "followsMainComputer"])
      .where("id", "=", threadId)
      .executeTakeFirstOrThrow();
    expect(followsMainComputer).toBe(false);
    return environmentId === own.environmentId ? harnessInstanceId : "stayed";
  };
  /** All that a move of a task changes, its waiting messages and what is queued of them included. */
  const everything = async (threadId: ThreadId) => {
    const rows = (table: "threads" | "runs" | "threadInputs" | "commands") =>
      f.database
        .selectFrom(table)
        .selectAll()
        .where(table === "threads" ? "id" : "threadId", "=", threadId)
        .execute();
    return Promise.all([rows("threads"), rows("runs"), rows("threadInputs"), rows("commands")]);
  };
  const errors: unknown[] = [];
  const work = new FollowingWork({
    store: f.store,
    connectedBoot: () => null,
    companyAccounts: async () => undefined,
    onError: (error) => errors.push(error),
  });
  const place = async () => {
    work.wake();
    await work.idle();
    expect(errors).toEqual([]);
  };
  return { ...own, add, at, everything, here, place, task, there, turnOff, work };
}

describeStore("The work that follows a main computer, under a company", (it) => {
  it("takes each task to an account of the same owner", async ({
    storeFixture: f,
    onTestFinished,
  }) => {
    const home = await movedHome(f, "follow-owners");
    onTestFinished(() => home.work.close());
    const own = await home.task("own", home.there.own);
    const company = await home.task("company", home.there.company);
    await home.place();
    expect(await home.at(own)).toBe(home.here.own);
    expect(await home.at(company)).toBe(home.here.company);
  });

  it("leaves a task that only the other owner's account could take, until the person says so", async ({
    storeFixture: f,
    onTestFinished,
  }) => {
    const home = await movedHome(f, "follow-crossing");
    onTestFinished(() => home.work.close());
    await home.turnOff(home.here.own);
    const own = await home.task("own", home.there.own);
    const picked = await home.task("picked", home.there.company, home.there.own);
    const company = await home.task("company", home.there.company);
    await home.place();
    expect(await home.at(own)).toBe("stayed");
    // One message in it was meant for the person's own account.
    expect(await home.at(picked)).toBe("stayed");
    expect(await home.at(company)).toBe(home.here.company);
  });

  it("says which account of the other owner a chat goes on with, and moves nothing before that is named", async ({
    storeFixture: f,
    onTestFinished,
  }) => {
    const home = await movedHome(f, "follow-told");
    onTestFinished(() => home.work.close());
    const { here, there, userId, work } = home;
    await home.turnOff(here.own);
    const task = await home.task("own", there.own, there.own);
    const before = await home.everything(task);
    expect(before.every((rows) => rows.length > 0)).toBe(true);
    const refused = async (account: HarnessInstanceId, named?: HarnessInstanceId) => {
      await expect(work.continueTask(userId, task, named)).rejects.toMatchObject({
        code: "conflict",
        reason: "company-account-changes",
        account,
        message:
          "This chat and its waiting messages would go on with Acme AI, your company's account.",
      });
      expect(await home.everything(task)).toEqual(before);
    };
    await refused(here.company);
    await refused(here.company, there.own);
    // The company set its account up again meanwhile: the one that was read of is not this one.
    await removeProvidedAccount(f.database, home.environmentId, here.company);
    const next = await home.add(home.environmentId, "ai");
    await refused(next, here.company);

    await work.continueTask(userId, task, next);
    expect(await home.at(task)).toBe(next);
    const [, [run], [input], commands] = await home.everything(task);
    expect(run).toMatchObject({ environmentId: home.environmentId, harnessInstanceId: next });
    for (const command of commands)
      expect(command).toMatchObject({ environmentId: home.environmentId });
    expect(input).toMatchObject({ execution: { harnessInstanceId: next } });
  });

  it("says it as well of the company's chat that the person's own account would take", async ({
    storeFixture: f,
    onTestFinished,
  }) => {
    const home = await movedHome(f, "follow-back");
    onTestFinished(() => home.work.close());
    await home.turnOff(home.here.company);
    const task = await home.task("company", home.there.company);
    const go = (named?: HarnessInstanceId) => home.work.continueTask(home.userId, task, named);
    await expect(go()).rejects.toMatchObject({
      account: home.here.own,
      message: `This chat would go on with your own account, ${home.harnessInstance.name}.`,
    });
    await go(home.here.own);
    expect(await home.at(task)).toBe(home.here.own);
  });

  it("asks nothing where the owner stays the same, nor without a company", async ({
    storeFixture: f,
    onTestFinished,
  }) => {
    const home = await movedHome(f, "follow-same");
    onTestFinished(() => home.work.close());
    const company = await home.task("company", home.there.company);
    await home.work.continueTask(home.userId, company);
    expect(await home.at(company)).toBe(home.here.company);
    putCompanyInForce(f.database, null);
    const own = await home.task("own", home.there.own, home.there.own);
    await home.work.continueTask(home.userId, own);
    expect(await home.at(own)).toBe(home.here.own);
  });
});
