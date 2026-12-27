import { randomUUID } from "node:crypto";
import {
  createId,
  harnessDriverLabel,
  type HarnessInstanceId,
  type ThreadId,
} from "@opensteer/core";
import { personalComputerGrant, removeProvidedAccount } from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { putCompanyInForce } from "@opensteer/database/test-support/company";
import {
  describeStore,
  pendingEvent,
  testRunnerDescriptor,
  type StoreFixture,
} from "@opensteer/database/test-support/store";
import { expect, vi } from "vitest";
import { FollowingWork } from "./following-work.js";

/** A task whose agent was at work when the change of the main computer stopped it. */
async function cutOff(f: StoreFixture, suffix: string) {
  const task = await f.startRunFixture(suffix);
  await f.store.enqueueRunnerControl({
    type: "run.interrupt",
    idempotencyKey: suffix,
    keepQueueRunning: true,
    forMove: true,
    requestedBy: task.userId,
    runId: task.run.id,
    threadId: task.threadId,
  });
  await f.store.commitRunnerEvent({
    environmentId: task.environmentId,
    runnerBootId: task.runnerBootId,
    runnerId: task.runnerId,
    event: pendingEvent({
      environmentId: task.environmentId,
      bindingGeneration: task.bindingGeneration,
      runId: task.run.id,
      threadId: task.threadId,
      ordinal: 1,
      type: "run.interrupted",
      data: { status: "interrupted" },
    }),
  });
  return task;
}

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
  // The person's first account of this engine on each: the one goes on as the other.
  const first = harnessDriverLabel(driverKind);
  await f.store.updateHarnessInstance({ id: own.harnessInstance.id, name: first });
  const add = async (environmentId: typeof former, providedBy?: string) => {
    const row = await f.store.createHarnessInstance({
      config: {},
      driverKind,
      environmentId,
      name: providedBy ? "Acme AI" : first,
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
  const task = async (
    name: string,
    account: HarnessInstanceId,
    picked?: HarnessInstanceId,
    /** The account an agent of it was working with when the change cut it off. */
    cutOffOn?: HarnessInstanceId,
  ) => {
    const { threadId, thread, harnessInstance } = cutOffOn
      ? await cutOff(f, `${suffix}-${name}`)
      : await f.createRunFixture(`${suffix}-${name}`);
    await commitPersonalMutation(f.database, async (tx) => {
      if (cutOffOn)
        await tx
          .updateTable("runs")
          .set({ environmentId: former, harnessInstanceId: cutOffOn })
          .where("threadId", "=", threadId)
          .execute();
      await tx
        .updateTable("threads")
        .set({ environmentId: former, harnessInstanceId: account, followsMainComputer: true })
        .where("id", "=", threadId)
        .execute();
    });
    // The account it was made with is not one of this Home's.
    await f.store.removeHarnessInstance(harnessInstance.environmentId, harnessInstance.id);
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
  /** The person writes in a task, with this account picked for the message. */
  const write = async (threadId: ThreadId, picked: HarnessInstanceId) => {
    await f.store.enqueueThreadInput({
      requestedBy: own.userId,
      threadId,
      content: [{ type: "text", text: "Go on" }],
      idempotencyKey: `${suffix}-${threadId}`,
      policy: "queue",
      source: { kind: "human" },
      execution: { harnessInstanceId: picked, modelSelection: own.thread.modelSelection },
    });
  };
  /** The accounts its waiting messages are for. */
  const messages = async (threadId: ThreadId) =>
    (
      await f.database
        .selectFrom("threadInputs")
        .select("execution")
        .where("threadId", "=", threadId)
        .where("state", "=", "pending")
        .execute()
    ).map(({ execution }) => execution?.harnessInstanceId);
  const at = async (threadId: ThreadId) => {
    const { environmentId, harnessInstanceId, followsMainComputer } = await f.database
      .selectFrom("threads")
      .select(["environmentId", "harnessInstanceId", "followsMainComputer"])
      .where("id", "=", threadId)
      .executeTakeFirstOrThrow();
    if (followsMainComputer) expect(environmentId).toBe(former);
    return followsMainComputer ? "waits" : harnessInstanceId;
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
  /** The accounts here now, each with whose it is. */
  const accounts = async () =>
    (await f.store.listHarnessInstances({ environmentIds: [own.environmentId] })).map(
      ({ id, providedBy }) => [id, providedBy],
    );
  const errors: unknown[] = [];
  const added = vi.fn();
  /** Whether the new main computer has said which engines it has. */
  const known = vi.fn(() => true);
  /** What happens while it waits for the company's accounts. */
  const companyAccounts = vi.fn(async () => undefined as unknown);
  const work = new FollowingWork({
    store: f.store,
    connectedBoot: () => null,
    accountsKnown: known,
    onAccountAdded: added,
    companyAccounts,
    onTakenOver: () => undefined,
    onError: (error) => errors.push(error),
  });
  const place = async () => {
    work.wake();
    await work.idle();
    expect(errors).toEqual([]);
  };
  return {
    ...own,
    accounts,
    companyAccounts,
    add,
    added,
    at,
    everything,
    here,
    known,
    messages,
    place,
    task,
    there,
    work,
    write,
  };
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

  it("adds one like the person's own where there is none, and never takes the company's for it", async ({
    storeFixture: f,
    onTestFinished,
  }) => {
    const home = await movedHome(f, "follow-own");
    onTestFinished(() => home.work.close());
    // Of the same engine and provider only the company's is here.
    await commitPersonalMutation(f.database, (tx) =>
      tx
        .updateTable("threads")
        .set({ status: "archived" })
        .where("id", "=", home.threadId)
        .execute(),
    );
    await f.store.removeHarnessInstance(home.environmentId, home.here.own);
    const task = await home.task("own", home.there.own);
    await home.place();
    const on = await home.at(task);
    expect(on).not.toBe(home.here.company);
    expect(await home.accounts()).toContainEqual([on, null]);
    expect(home.added).toHaveBeenCalledExactlyOnceWith(home.environmentId);
  });

  it("waits for the company where its account is not here, and makes none in its place", async ({
    storeFixture: f,
    onTestFinished,
  }) => {
    const home = await movedHome(f, "follow-company");
    onTestFinished(() => home.work.close());
    const { here, there, userId, work } = home;
    await removeProvidedAccount(f.database, home.environmentId, here.company);
    const company = await home.task("company", there.company);
    // One message in it was meant for the company's account.
    const picked = await home.task("picked", there.own, there.company);
    const before = await home.accounts();
    const all = async () => [await home.everything(company), await home.everything(picked)];
    const left = await all();
    await home.place();
    for (const task of [company, picked])
      await expect(work.continueTask(userId, task)).rejects.toMatchObject({
        code: "conflict",
        message: "Your main computer has no AI account that can run this task yet.",
      });
    expect([await home.at(company), await home.at(picked)]).toEqual(["waits", "waits"]);
    expect(await all()).toEqual(left);
    expect(await home.accounts()).toEqual(before);
    expect(home.added).not.toHaveBeenCalled();

    // The company gives it to this computer: they go on with it.
    const given = await home.add(home.environmentId, "ai");
    await home.place();
    expect([await home.at(company), await home.at(picked)]).toEqual([given, here.own]);
    const [, , [input]] = await home.everything(picked);
    expect(input).toMatchObject({ execution: { harnessInstanceId: given } });
  });

  it("lets no message change its owner that comes between the matching and the placing", async ({
    storeFixture: f,
    onTestFinished,
  }) => {
    const home = await movedHome(f, "follow-late");
    onTestFinished(() => home.work.close());
    const { here, there, userId, work } = home;
    /** The person writes when the accounts to match are read already. */
    const later = (task: ThreadId, picked: HarnessInstanceId) => {
      const read = f.store.listHarnessCatalogs.bind(f.store);
      return vi.spyOn(f.store, "listHarnessCatalogs").mockImplementationOnce(async (ids) => {
        await home.write(task, picked);
        return read(ids);
      });
    };
    // Nothing names the company's account of the former computer yet.
    const placed = await home.task("placed", there.own);
    const looking = later(placed, there.company);
    onTestFinished(() => looking.mockRestore());
    await home.place();
    expect([await home.at(placed), await home.messages(placed)]).toEqual([
      "waits",
      [there.company],
    ]);
    expect(work.takingOver).toBe(true);
    // The next round comes by itself.
    await expect.poll(() => home.at(placed), { timeout: 15_000 }).toBe(here.own);
    // The task is there before the round has ended.
    await work.idle();
    expect(await home.messages(placed)).toEqual([here.company]);
    expect(work.takingOver).toBe(false);

    // One that comes while it waits for the company's accounts is matched with the rest.
    const waited = await home.task("waited", there.own);
    home.companyAccounts.mockImplementationOnce(() => home.write(waited, there.company));
    await home.place();
    expect([await home.at(waited), await home.messages(waited)]).toEqual([
      here.own,
      [here.company],
    ]);

    // The same at the person's word for one task, the other way round.
    const continued = await home.task("continued", there.company);
    later(continued, there.own);
    await expect(work.continueTask(userId, continued)).rejects.toMatchObject({
      code: "conflict",
      retryable: true,
      message: "This task got a message just now. Try again.",
    });
    expect([await home.at(continued), await home.messages(continued)]).toEqual([
      "waits",
      [there.own],
    ]);
    await work.continueTask(userId, continued);
    expect([await home.at(continued), await home.messages(continued)]).toEqual([
      here.company,
      [here.own],
    ]);
  });

  it("lets an agent that was cut off go on with the account it was working on, or wait for it", async ({
    storeFixture: f,
    onTestFinished,
  }) => {
    const home = await movedHome(f, "follow-cut-off");
    onTestFinished(() => home.work.close());
    const { here, there, userId, work } = home;
    const runOf = async (task: ThreadId) => {
      const [, [run]] = await home.everything(task);
      return (run as { readonly harnessInstanceId: HarnessInstanceId }).harnessInstanceId;
    };
    // The person chose another account for the task while the agent was at work.
    const own = await home.task("own", there.company, undefined, there.own);
    await removeProvidedAccount(f.database, home.environmentId, here.company);
    const company = await home.task("company", there.own, undefined, there.company);
    expect(work.takingOver).toBe(true);
    await home.place();
    // Every task had its chance: from here on the person is asked.
    expect(work.takingOver).toBe(false);
    expect([await home.at(own), await home.at(company)]).toEqual(["waits", "waits"]);
    expect([await runOf(own), await runOf(company)]).toEqual([there.own, there.company]);
    await expect(work.continueTask(userId, company)).rejects.toMatchObject({ code: "conflict" });

    const given = await home.add(home.environmentId, "ai");
    await home.place();
    expect([await home.at(own), await runOf(own)]).toEqual([given, here.own]);
    expect([await home.at(company), await runOf(company)]).toEqual([here.own, given]);
  });

  it("never gives a message for the person's own account to the company's", async ({
    storeFixture: f,
    onTestFinished,
  }) => {
    const home = await movedHome(f, "follow-message");
    onTestFinished(() => home.work.close());
    const { here, there, userId, work } = home;
    // One like it can be added here only once this computer has said which engines it has.
    await commitPersonalMutation(f.database, (tx) =>
      tx
        .updateTable("threads")
        .set({ status: "archived" })
        .where("id", "=", home.threadId)
        .execute(),
    );
    await f.store.removeHarnessInstance(home.environmentId, here.own);
    home.known.mockReturnValue(false);
    const task = await home.task("message", there.company, there.own);
    const left = await home.everything(task);
    await home.place();
    expect(await home.everything(task)).toEqual(left);
    await expect(work.continueTask(userId, task)).rejects.toMatchObject({ code: "conflict" });
    expect(await home.everything(task)).toEqual(left);

    home.known.mockReturnValue(true);
    await home.place();
    expect(await home.at(task)).toBe(here.company);
    const [own] = (await home.accounts()).filter(([, providedBy]) => providedBy === null);
    const [, , [input]] = await home.everything(task);
    expect(input).toMatchObject({ execution: { harnessInstanceId: own![0] } });
  });
});
