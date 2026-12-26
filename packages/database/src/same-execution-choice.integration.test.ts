import {
  AllowedModelsSchema,
  createId,
  emptyExecutionPreferences,
  type ExecutionChoice,
  type ExecutionPreferences,
  type ExecutionSelection,
  HarnessIdSchema,
  ModelSelectionSchema,
  type ThreadAccessMode,
} from "@opensteer/core";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { expect, vi } from "vitest";
import { rememberExecutionChoice } from "./harness-store.js";
import { createDatabase } from "./index.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import {
  describeStore,
  type StoreFixture,
  testModelSelection,
} from "./store.integration.test-support.js";
import { ownTestDatabaseProducer } from "./test-database.test-support.js";
import { createThreadInTransaction } from "./thread-store.js";

const anotherModel = ModelSelectionSchema.parse({ ...testModelSelection, modelId: "another" });
const moreEffort = ModelSelectionSchema.parse({
  ...testModelSelection,
  options: { effort: "high" },
});

async function setup(storeFixture: StoreFixture) {
  const { store, database } = storeFixture;
  const f = await storeFixture.createRunFixture("same-choice");
  const { userId } = f;
  let announced: string[] = [];
  storeFixture.observePersonalReactions({
    notice: ({ resourceKinds }) => announced.push(...resourceKinds),
    reaction: () => undefined,
  });
  const stored = () => store.getExecutionPreferences(userId);
  /** What one action announced to every app, and whether it wrote the settings row. */
  const seen = async (action: () => Promise<unknown>) => {
    const row = () =>
      sql<{ version: string }>`select xmin::text || ctid::text as version from personal_settings`
        .execute(database)
        .then(({ rows }) => rows[0]!.version);
    const before = await row();
    announced = [];
    await action();
    return { announced: [...announced].sort(), wrote: (await row()) !== before };
  };
  const own: ExecutionSelection = {
    environmentId: f.environmentId,
    harnessInstanceId: f.harnessInstance.id,
    modelSelection: testModelSelection,
  };
  /** A new task as the web app and the phone send one: it always names its model. */
  const start = (
    choice: Partial<Omit<ExecutionSelection, "environmentId">> & {
      readonly accessMode?: ThreadAccessMode;
      readonly key?: string;
      readonly offeredModes?: readonly ThreadAccessMode[];
    } = {},
  ) => {
    const { key = randomUUID(), accessMode = "full-access", offeredModes, ...selection } = choice;
    const execution = {
      harnessInstanceId: own.harnessInstanceId,
      modelSelection: own.modelSelection,
      ...selection,
    };
    return store.startThread({
      createdBy: userId,
      idempotencyKey: key,
      payload: { type: "thread.start" },
      message: {
        source: { kind: "human" },
        content: [{ type: "text", text: "hello" }],
        execution: { ...execution, accessMode },
        ...(offeredModes
          ? {
              validateExecution: () => ({
                accessModes: offeredModes,
                modelSelection: execution.modelSelection,
              }),
            }
          : {}),
      },
      creation: {
        ...execution,
        accessMode,
        createdBy: userId,
        environmentId: f.environmentId,
        title: "hello",
        idempotencyKey: key,
      },
    });
  };
  /** Changes that commit together. */
  const together = (action: Parameters<typeof commitPersonalMutation<void>>[1]) => () =>
    commitPersonalMutation(database, action);
  return { f, userId, store, database, own, start, stored, seen, together };
}
const silent = { announced: [], wrote: false };
const settings = { announced: ["settings"], wrote: true };

describeStore("the same execution choice again", (it) => {
  it("announces a new task's model once, and again only when something about it changed", async ({
    storeFixture,
  }) => {
    const { f, userId, store, own, start, stored, seen } = await setup(storeFixture);
    expect(await seen(() => start())).toEqual(settings);
    expect(await stored()).toEqual({ ...emptyExecutionPreferences, history: [own] });
    expect(await seen(() => start())).toEqual(silent);

    const account = await store.createHarnessInstance({
      config: {},
      driverKind: HarnessIdSchema.parse("native"),
      environmentId: f.environmentId,
      name: "Another account",
      stateKind: "isolated",
    });
    await storeFixture.recordReadyHarnessCatalog(f.environmentId, account);
    const high = { ...own, modelSelection: moreEffort };
    const elsewhere = { ...own, harnessInstanceId: account.id };
    const away = { ...own, environmentId: createId("environment") };
    const picked = { ...away, picked: true as const };
    const other = { ...own, modelSelection: anotherModel };
    const { driverKind } = f.harnessInstance;
    const { modelId, providerId } = testModelSelection;
    const entry = { driverKind, modelId, providerId };
    const defaultModel = { driverKind, modelSelection: moreEffort };
    const remember = (choice: ExecutionChoice) => () =>
      store.rememberExecutionChoice(userId, choice);
    const elsewhereTask = () => start({ harnessInstanceId: account.id });
    // Each step differs from what is stored in this one thing.
    const steps: [string, () => Promise<unknown>, Partial<ExecutionPreferences>][] = [
      ["effort", () => start({ modelSelection: moreEffort }), { history: [high] }],
      ["account", elsewhereTask, { history: [elsewhere, high] }],
      ["computer", remember({ selection: away }), { history: [away, elsewhere, high] }],
      [
        "picked",
        remember({ selection: away, picked: true }),
        { history: [picked, elsewhere, high] },
      ],
      ["order", elsewhereTask, { history: [elsewhere, picked, high] }],
      ["model", remember({ selection: other }), { history: [other, elsewhere, picked, high] }],
      ["mode", remember({ accessMode: "auto" }), { accessMode: "auto" }],
      ["default", remember({ defaultModel }), { defaultModel }],
      ["favorite", remember({ favorite: { entry, pinned: true } }), { favorites: [entry] }],
      [
        "hidden",
        remember({ hiddenModel: { entry, hidden: true } }),
        { favorites: [], hiddenModels: [entry] },
      ],
    ];
    let before = await stored();
    for (const [what, step, change] of steps) {
      expect(await seen(step), what).toEqual(settings);
      const after = await stored();
      expect(after, what).toEqual({ ...before, ...change });
      expect(await seen(step), `${what}, again`).toEqual(silent);
      expect(await stored(), `${what}, again`).toEqual(after);
      before = after;
    }
  });

  it("stores a mode the person changed, and says nothing of one the engine forced", async ({
    storeFixture,
  }) => {
    const { start, stored, seen } = await setup(storeFixture);
    await start();
    const before = await stored();
    const forced = () =>
      start({ accessMode: "approval-required", offeredModes: ["approval-required"] });
    expect(await seen(forced)).toEqual(silent);
    expect(await stored()).toEqual(before);
    const chosen = () =>
      start({
        accessMode: "approval-required",
        offeredModes: ["approval-required", "full-access"],
      });
    expect(await seen(chosen)).toEqual(settings);
    expect(await stored()).toEqual({ ...before, accessMode: "approval-required" });
    expect(await seen(chosen)).toEqual(silent);
  });

  it("completes a row from before favorites and hidden models once", async ({ storeFixture }) => {
    const { database, own, start, seen } = await setup(storeFixture);
    await start();
    await sql`update personal_settings
      set execution_preferences = execution_preferences - 'favorites' - 'hiddenModels'`.execute(
      database,
    );
    expect(await seen(() => start())).toEqual(settings);
    const { executionPreferences } = await database
      .selectFrom("personalSettings")
      .select("executionPreferences")
      .executeTakeFirstOrThrow();
    expect(executionPreferences).toEqual({ ...emptyExecutionPreferences, history: [own] });
    expect(await seen(() => start())).toEqual(silent);
  });

  it("leaves what else the commit announced alone", async ({ storeFixture }) => {
    const { userId, own, start, seen, stored, together } = await setup(storeFixture);
    await start();
    const allowedModels = AllowedModelsSchema.parse([{ providerId: "openai" }]);
    const rules = { announced: ["environment", "harness-catalog", "settings"], wrote: true };
    const same = { selection: own };
    const ruleFirst = together(async (tx) => {
      await rememberExecutionChoice(tx, userId, { allowedModels });
      await rememberExecutionChoice(tx, userId, same);
    });
    expect(await seen(ruleFirst)).toEqual(rules);
    expect((await stored()).allowedModels).toEqual(allowedModels);
    const ruleLast = together(async (tx) => {
      await rememberExecutionChoice(tx, userId, same);
      await rememberExecutionChoice(tx, userId, { allowedModels: null });
    });
    expect(await seen(ruleLast)).toEqual(rules);
    expect(await stored()).not.toHaveProperty("allowedModels");
    const voice = together(async (tx) => {
      await createThreadInTransaction(tx, {
        ...own,
        createdBy: userId,
        idempotencyKey: "voice",
        purpose: "voice",
        title: "Voice",
      });
      await rememberExecutionChoice(tx, userId, same);
    });
    expect((await seen(voice)).announced).toContain("settings");
  });

  it("writes and announces every rule and every settings command, equal or not", async ({
    storeFixture,
  }) => {
    const { userId, store, database, own, start, seen } = await setup(storeFixture);
    await start();
    const rules = { announced: ["environment", "harness-catalog", "settings"], wrote: true };
    const allowedModels = AllowedModelsSchema.parse([{ providerId: "openai" }]);
    for (const rule of [allowedModels, allowedModels, null, null])
      expect(
        await seen(() => store.rememberExecutionChoice(userId, { allowedModels: rule })),
      ).toEqual(rules);
    const command = {
      requestedBy: userId,
      idempotencyKey: "same-choice",
      type: "execution.preferences.remember",
      request: { accessMode: "full-access" },
      authoritySource: { kind: "user-session", userId },
    };
    const send = () =>
      store.rememberExecutionChoice(userId, { selection: own, accessMode: "full-access" }, command);
    expect(await seen(send)).toEqual(settings);
    expect(await seen(send)).toEqual(silent);
    const recorded = await database
      .selectFrom("commands")
      .select("payload")
      .where("idempotencyKey", "=", command.idempotencyKey)
      .execute();
    expect(recorded).toMatchObject([
      { payload: { result: { ...emptyExecutionPreferences, history: [own] } } },
    ]);
  });

  it("answers a repeated start without bringing its older choice back", async ({
    storeFixture,
  }) => {
    const { own, start, stored, seen } = await setup(storeFixture);
    const first = await start({ key: "once" });
    await start({ modelSelection: anotherModel });
    const newer = await stored();
    let again: Awaited<ReturnType<typeof start>> | undefined;
    expect(await seen(async () => (again = await start({ key: "once" })))).toEqual(silent);
    expect(again).toMatchObject({ wasDuplicate: true, thread: { id: first.thread.id } });
    expect(await stored()).toEqual(newer);
    // The same choice under a new key is a new task's: it leads again.
    expect(await seen(() => start())).toEqual(settings);
    expect((await stored()).history[0]).toEqual(own);
  });

  it("compares with what another device just chose, not with what it saw before", async ({
    storeFixture,
  }) => {
    const { userId, database, own, start, stored, seen } = await setup(storeFixture);
    await start();
    const other = { ...own, modelSelection: anotherModel };
    const phone = await ownTestDatabaseProducer(storeFixture.databaseUrl, async () => {
      const home = createDatabase({ connectionString: storeFixture.databaseUrl });
      return { home, close: () => home.destroy() };
    });
    const chose = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    const onPhone = commitPersonalMutation(phone.home, async (tx) => {
      await rememberExecutionChoice(tx, userId, { selection: other });
      chose.resolve();
      await commit.promise;
    });
    await Promise.race([chose.promise, onPhone]);
    // The computer still shows `own`, and starts on it while the phone's choice commits.
    const onComputer = seen(() => start());
    try {
      await vi.waitFor(async () => {
        const { rows } = await sql`select 1 from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`.execute(database);
        expect(rows).toHaveLength(1);
      });
    } finally {
      commit.resolve();
      await onPhone;
    }
    expect(await onComputer).toEqual(settings);
    expect((await stored()).history).toEqual([own, other]);
  });
});
