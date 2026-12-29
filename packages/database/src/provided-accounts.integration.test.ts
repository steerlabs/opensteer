import { randomUUID } from "node:crypto";
import {
  AllowedModelsSchema,
  isRaisedBeforeEffect,
  ModelSelectionSchema,
  type HarnessInstanceId,
  type RunId,
} from "@opensteer/core";
import { HarnessInstanceCatalogSchema, type HarnessInstanceCatalog } from "@opensteer/protocol";
import { expect, vi } from "vitest";
import { ofNoCompany, putCompanyInForce } from "./company.test-support.js";
import { hasWorkUnderWay, readHarnessCatalogModelPage } from "./harness-store.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { readPersonalSettings } from "./personal-settings-store.js";
import {
  listProvidedAccounts,
  removeProvidedAccount,
  setProvidedState,
  updateProvidedAccount,
} from "./provided-accounts.js";
import { drainRunFinish, finalizeRunTransaction } from "./run-finalization.js";
import { jsonValue } from "./store-primitives.js";
import {
  describeStore,
  pendingEvent,
  testContinuationIdentity,
  type StoreFixture,
} from "./store.integration.test-support.js";

const links = { threadUrl: () => "http://localhost" };
const models = ["gpt-6-sol", "gpt-6-luna", "acme-large"];
const rules = {
  name: "Acme",
  accounts: {
    ai: {
      name: "Acme AI",
      engine: "native",
      source: "openai",
      secret: "acme-ai",
      models: { "not-offered": {}, "acme-large": {}, "gpt-6-luna": {} },
    },
  },
};
const secrets = { "acme-ai": "sk-acme" };
const pick = (modelId: string) =>
  ModelSelectionSchema.parse({ modelId, options: {}, providerId: "openai" });

/** The person's own account of the fixture, and one the company gave, on the same models. */
async function twoAccounts({ store, createRunFixture }: StoreFixture, suffix: string) {
  const own = await createRunFixture(suffix);
  const { driverKind, id } = own.harnessInstance;
  const given = await store.createHarnessInstance({
    config: {},
    driverKind,
    environmentId: own.environmentId,
    name: "Acme AI",
    providedBy: "ai",
    sourceId: "openai",
    stateKind: "isolated",
  });
  const catalog = (harnessInstanceId: HarnessInstanceId) =>
    HarnessInstanceCatalogSchema.parse({
      continuationIdentity: testContinuationIdentity,
      driverKind,
      harnessInstanceId,
      status: "ready",
      models: models.map((modelId, index) => ({
        displayName: modelId,
        isDefault: index === 0,
        modelId,
        options: [],
        providerId: "openai",
      })),
    });
  await store.recordHarnessCatalogs({
    catalogs: [catalog(id), catalog(given.id)],
    environmentId: own.environmentId,
    expectedRevisions: new Map([
      [id, own.harnessInstance.runtimeRevision],
      [given.id, given.runtimeRevision],
    ]),
  });
  return { ...own, given };
}

describeStore("The AI accounts of a company", (it) => {
  it("reads the whole catalogs behind a page once, however many accounts it lists", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const { environmentId, given, userId } = await twoAccounts(storeFixture, "company-page");
    const statements = async () => {
      let count = 0;
      const counting = database.withPlugin({
        transformQuery: ({ node }) => (count++, node),
        transformResult: async ({ result }) => result,
      });
      const page = await readHarnessCatalogModelPage(counting, userId, {
        accounts: 100,
        limit: 50,
      });
      return { count, page };
    };
    putCompanyInForce(database, rules, { secrets });
    const one = await statements();
    const second = await store.createHarnessInstance({
      config: {},
      driverKind: given.driverKind,
      environmentId,
      name: "Acme AI 2",
      providedBy: "more",
      sourceId: "openai",
      stateKind: "isolated",
    });
    await store.recordHarnessCatalogs({
      catalogs: [
        HarnessInstanceCatalogSchema.parse({
          continuationIdentity: testContinuationIdentity,
          driverKind: second.driverKind,
          harnessInstanceId: second.id,
          status: "ready",
          models: [
            {
              displayName: "Luna",
              isDefault: true,
              modelId: "gpt-6-luna",
              options: [],
              providerId: "openai",
            },
          ],
        }),
      ],
      environmentId,
      expectedRevisions: new Map([[second.id, second.runtimeRevision]]),
    });
    const { ai } = rules.accounts;
    putCompanyInForce(database, { ...rules, accounts: { ai, more: ai } }, { secrets });
    const both = await statements();
    expect(both.page.some(({ harnessInstanceId }) => harnessInstanceId === second.id)).toBe(true);
    expect(both.count).toBe(one.count);
  });

  it("says of every model whether it may run now, in each read of a catalog", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const { environmentId, given, harnessInstance, userId } = await twoAccounts(
      storeFixture,
      "company-catalogs",
    );
    // What each read says: the models that run, the one the account starts on first, and with a
    // minus those the company withholds. One the person turned off is in neither.
    const runs = (listed: HarnessInstanceCatalog["models"] = []) => [
      ...listed
        .filter((model) => !model.unavailableReason)
        .toSorted((left, right) => Number(right.isDefault) - Number(left.isDefault))
        .map(({ modelId, isDefault }) => (isDefault ? `${modelId}*` : modelId)),
      ...listed.filter((model) => model.withheld).map(({ modelId }) => `-${modelId}`),
    ];
    const reads = async (id: HarnessInstanceId) => {
      const one = await store.getHarnessCatalog(environmentId, id);
      const list = await store.listHarnessCatalogs([environmentId]);
      const page = await readHarnessCatalogModelPage(database, userId, {
        accounts: 100,
        limit: 50,
      });
      const answers = [
        runs(one?.models),
        runs(list.find((row) => row.harnessInstanceId === id)?.catalog.models),
        runs(
          page.filter((row) => row.harnessInstanceId === id).flatMap((row) => row.catalog.models),
        ),
      ];
      expect(answers[1]).toEqual(answers[0]);
      expect(answers[2]).toEqual(answers[0]);
      return answers[0];
    };
    putCompanyInForce(database, rules, { secrets });
    expect(await reads(given.id)).toEqual(["acme-large*", "gpt-6-luna", "-gpt-6-sol"]);
    expect(await reads(harnessInstance.id)).toEqual(["gpt-6-sol*", "gpt-6-luna", "acme-large"]);

    // A page that starts in the middle of the catalog knows the same start.
    const [first] = await readHarnessCatalogModelPage(database, userId, {
      after: [environmentId, given.id, 2],
      accounts: 100,
      limit: 1,
    });
    expect(first?.catalog.models).toMatchObject([{ modelId: "acme-large", isDefault: true }]);

    // The person's own limit is one more reason on both.
    await store.rememberExecutionChoice(userId, {
      allowedModels: AllowedModelsSchema.parse([{ providerId: "openai", modelId: "gpt-6-luna" }]),
    });
    expect(await reads(given.id)).toEqual(["gpt-6-luna*", "-gpt-6-sol"]);
    expect(await reads(harnessInstance.id)).toEqual(["gpt-6-luna"]);
    await store.rememberExecutionChoice(userId, { allowedModels: null });

    putCompanyInForce(database, { ...rules, limits: { companyOnly: ["accounts"] } }, { secrets });
    const none = ["-gpt-6-sol", "-gpt-6-luna", "-acme-large"];
    expect(await reads(harnessInstance.id)).toEqual(none);
    expect(await store.companyModelRefusal(harnessInstance.id, pick("gpt-6-sol"))).toBe(
      "Not allowed by Acme.",
    );
    expect(await store.companyModelRefusal(given.id, pick("acme-large"))).toBeNull();
    expect(await store.companyModelRefusal(given.id, pick("gpt-6-sol"))).toBe(
      "Not allowed by Acme.",
    );

    // It ended: the person's own work again as before, and the company's do nothing any more.
    putCompanyInForce(database, null);
    expect(await reads(harnessInstance.id)).toEqual(["gpt-6-sol*", "gpt-6-luna", "acme-large"]);
    expect(await reads(given.id)).toEqual(none);
  });

  it("lets nobody but the person start work of a chat on an account of the other owner", async ({
    storeFixture,
  }) => {
    const { database, startRunFixture, store } = storeFixture;
    const f = await startRunFixture("company-owner");
    const { driverKind, id: own } = f.harnessInstance;
    const { environmentId, userId } = f;
    const { id: given } = await store.createHarnessInstance({
      config: {},
      driverKind,
      environmentId,
      name: "Acme AI",
      providedBy: "ai",
      sourceId: "openai",
      stateKind: "isolated",
    });
    putCompanyInForce(database, rules, { secrets });
    const { accessMode } = f.thread;
    const run = {
      runId: f.run.id,
      threadId: f.thread.id,
      environmentId,
      requestedBy: userId,
      runnerId: f.runnerId,
      runnerBootId: f.runnerBootId,
      bindingGeneration: f.bindingGeneration,
    };
    const byAgent = { authority: { kind: "run", userId, accessMode, scope: run } } as const;
    const work = (harnessInstanceId: HarnessInstanceId) => ({
      accessMode,
      createdBy: userId,
      environmentId,
      harnessInstanceId,
      idempotencyKey: randomUUID(),
      modelSelection: pick("gpt-6-luna"),
      title: "Help",
    });
    const start = async (account: HarnessInstanceId, by: Partial<typeof byAgent> = byAgent) =>
      (await store.createThread({ ...work(account), ...by })).thread.harnessInstanceId;
    const delegate = async (account: HarnessInstanceId) =>
      (
        await store.delegateThread({
          ...work(account),
          origin: { kind: "run", parentRunId: f.run.id, parentThreadId: f.thread.id },
          task: [{ type: "text", text: "Help" }],
        })
      ).thread.harnessInstanceId;
    // Whoever calls the store, and whatever they looked at before.
    const refusal =
      "Acme AI is from Acme, and this work is on an AI account that is the person's own. Only the person can take it from one to the other.";
    for (const asks of [start, delegate]) {
      const refused = await asks(given).then(String, (error: unknown) => error);
      expect(refused).toMatchObject({ code: "forbidden", message: refusal });
      // Nothing was written, so an agent hears a refusal and not that it may have happened.
      expect(isRaisedBeforeEffect(refused)).toBe(true);
      expect(await asks(own)).toBe(own);
    }
    expect(await start(given, {})).toBe(given);
    ofNoCompany(database);
    expect(await delegate(given)).toBe(given);
  });

  it("lets the person turn one off, and nobody edit or remove it", async ({ storeFixture }) => {
    const { database, store } = storeFixture;
    const { environmentId, given } = await twoAccounts(storeFixture, "company-edits");
    putCompanyInForce(database, rules, { secrets });
    const refused = { code: "forbidden", message: "Acme manages this AI account." };
    for (const change of [{ name: "Mine" }, { config: { a: 1 } }, { extraModels: [] }])
      await expect(store.updateHarnessInstance({ id: given.id, ...change })).rejects.toMatchObject(
        refused,
      );
    await expect(store.removeHarnessInstance(environmentId, given.id)).rejects.toMatchObject(
      refused,
    );
    const config = { baseUrl: "https://ai.acme.com/v1" };
    expect(await updateProvidedAccount(database, { id: given.id, name: "Acme", config })).toEqual({
      ...given,
      config,
      name: "Acme",
      runtimeRevision: 2,
    });
    expect(await store.updateHarnessInstance({ id: given.id, enabled: false })).toMatchObject({
      enabled: false,
      name: "Acme",
      providedBy: "ai",
    });
  });

  it("never keeps what the company's gateway answered, which may repeat the key", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const { environmentId, given, harnessInstance } = await twoAccounts(
      storeFixture,
      "company-detail",
    );
    putCompanyInForce(database, rules, { secrets });
    const working = await store.getHarnessCatalog(environmentId, given.id);
    const detail = "HTTP 401: Incorrect API key provided: sk-secret";
    for (const { id, driverKind, runtimeRevision } of [given, harnessInstance])
      for (const status of ["error", "unavailable", "authentication-required"] as const)
        await store.recordHarnessCatalogs({
          catalogs: [
            HarnessInstanceCatalogSchema.parse({
              detail,
              driverKind,
              harnessInstanceId: id,
              models: [],
              status,
            }),
          ],
          environmentId,
          expectedRevisions: new Map([[id, runtimeRevision]]),
        });
    const said = async (id: HarnessInstanceId) =>
      (await store.getHarnessCatalog(environmentId, id))?.detail;
    expect(await said(harnessInstance.id)).toBe(detail);
    expect(await said(given.id)).toBe("The key for Acme AI was refused.");
    // Nor beside the models it keeps when one that worked stops answering.
    await store.recordHarnessCatalogs({
      catalogs: [{ ...working!, detail }],
      environmentId,
      expectedRevisions: new Map([[given.id, given.runtimeRevision]]),
      retention: new Map([[given.id, { retained: true }]]),
    });
    expect(await said(given.id)).toBe("Acme AI can't be reached from this computer right now.");
  });

  it("is all that counts of what the person chose only while their own may not work", async ({
    storeFixture,
  }) => {
    const { database, store } = storeFixture;
    const { environmentId, given, harnessInstance, userId } = await twoAccounts(
      storeFixture,
      "company-choices",
    );
    const own = harnessInstance.id;
    const choose = (harnessInstanceId: HarnessInstanceId) =>
      store.rememberExecutionChoice(userId, {
        selection: { environmentId, harnessInstanceId, modelSelection: pick("gpt-6-luna") },
      });
    const limited = { ...rules, limits: { companyOnly: ["accounts"] } };
    const chosen = async () => {
      const { history } = await store.getExecutionPreferences(userId);
      const settings = await readPersonalSettings(database, userId);
      expect(settings.executionPreferences.history).toEqual(history);
      return history.map(({ harnessInstanceId }) => harnessInstanceId);
    };
    // With nothing else chosen it stays, and the app says why it can't run.
    await choose(own);
    putCompanyInForce(database, limited, { secrets });
    expect(await chosen()).toEqual([own]);
    await choose(given.id);
    await choose(own);
    putCompanyInForce(database, rules, { secrets });
    expect(await chosen()).toEqual([own, given.id]);
    // One of theirs must not hold back new tasks for a sign-in nobody can make.
    putCompanyInForce(database, limited, { secrets });
    expect(await chosen()).toEqual([given.id]);
    putCompanyInForce(database, rules, { secrets });
    expect(await chosen()).toEqual([own, given.id]);
  });

  it("is kept until the computer holds nothing of it any more", async ({ storeFixture }) => {
    const { database } = storeFixture;
    const { environmentId, given } = await twoAccounts(storeFixture, "company-withdrawal");
    const keys = async () =>
      (await listProvidedAccounts(database)).map(({ removedAt, providedDigest }) => [
        removedAt !== null,
        providedDigest,
      ]);
    expect(await keys()).toEqual([[false, null]]);
    await setProvidedState(database, given.id, { providedDigest: "d1" });
    await removeProvidedAccount(database, environmentId, given.id);
    expect(await keys()).toEqual([[true, "d1"]]);
    await setProvidedState(database, given.id, { providedDigest: null });
    expect(await keys()).toEqual([]);
  });

  it("is never waited for as an account the person signs in to is", async ({ storeFixture }) => {
    const { given, harnessInstance, threadId, userId } = await twoAccounts(
      storeFixture,
      "nobody-signs-in",
    );
    const { database, enqueueHumanTrigger, store } = storeFixture;
    const { command } = await enqueueHumanTrigger({
      content: [{ type: "text", text: "Go on" }],
      idempotencyKey: "nobody-signs-in",
      requestedBy: userId,
      threadId,
    });
    const cannotWait = async (harnessInstanceId: HarnessInstanceId) => {
      await database
        .updateTable("threads")
        .set({ harnessInstanceId })
        .where("id", "=", threadId)
        .execute();
      const listed = await store.listPendingCommands();
      return listed.find(({ id }) => id === command.id)?.runCannotWait;
    };
    putCompanyInForce(database, rules, { secrets });
    expect(await cannotWait(given.id)).toBe(true);
    expect(await cannotWait(harnessInstance.id)).toBe(false);
  });

  it("ends its work as failed, with the reason to read", async ({ storeFixture }) => {
    const { createRunFixture, database, enqueueHumanTrigger, startRunFixture, store } =
      storeFixture;
    const reason = "Acme no longer provides this AI account.";
    const ended = (runId: RunId) =>
      database
        .selectFrom("runs")
        .select(["failure", "interruptedCause", "status"])
        .where("id", "=", runId)
        .executeTakeFirstOrThrow();
    const failed = {
      failure: { code: "account-withdrawn", message: reason, retryable: false, status: "failed" },
      interruptedCause: null,
      status: "failed",
    };
    const stopped = vi.fn();
    const task = await createRunFixture("withdrawn-queued");
    const waiting = await enqueueHumanTrigger({
      content: [{ type: "text", text: "Not started yet" }],
      idempotencyKey: "withdrawn-queued",
      requestedBy: task.userId,
      threadId: task.threadId,
    });
    await store.stopRunsOnWithdrawnAccount(task.harnessInstance.id, reason, stopped);
    await drainRunFinish(database, links, waiting.run.id);
    expect(await ended(waiting.run.id)).toEqual(failed);

    // On its computer it ends once the computer says so, and its tools stop at once.
    const running = await startRunFixture("withdrawn-running");
    await store.stopRunsOnWithdrawnAccount(running.harnessInstance.id, reason, stopped);
    await store.stopRunsOnWithdrawnAccount(running.harnessInstance.id, reason, stopped);
    expect(stopped).toHaveBeenCalledTimes(2);
    expect(await hasWorkUnderWay(database, running.harnessInstance.id)).toBe(true);
    await commitPersonalMutation(database, (transaction) =>
      finalizeRunTransaction(transaction, {
        completedAt: new Date(),
        links,
        queuedInputCancellation: "seed-input",
        runId: running.run.id,
        source: "runner",
        status: "interrupted",
      }),
    );
    await drainRunFinish(database, links, running.run.id);
    expect(await ended(running.run.id)).toEqual(failed);
    expect(await hasWorkUnderWay(database, running.harnessInstance.id)).toBe(false);
  });

  for (const openTools of [0, 129]) {
    it(`finishes a withdrawn-account Run on interrupt with ${openTools} open tool calls`, async ({
      storeFixture,
    }) => {
      const { database, enqueueHumanTrigger, startRunFixture, store } = storeFixture;
      const reason = "Acme no longer provides this AI account.";
      const running = await startRunFixture(`withdrawn-open-${openTools}`);
      if (openTools > 0) {
        const startedAt = new Date();
        await database
          .insertInto("toolCalls")
          .values(
            Array.from({ length: openTools }, (_, index) => ({
              id: `tc_withdrawn_${openTools}_${index + 1}`,
              threadId: running.threadId,
              runId: running.run.id,
              attemptId: null,
              bindingGeneration: running.bindingGeneration,
              nodeId: null,
              callId: `call_${index + 1}`,
              origin: "host-harness" as const,
              tool: jsonValue({ namespace: "codex", name: "shell" }),
              integration: null,
              step: jsonValue({
                kind: "command" as const,
                effect: "write" as const,
                target: `echo ${index + 1}`,
              }),
              arguments: jsonValue({ command: `echo ${index + 1}` }),
              argumentDigest: null,
              provisional: false,
              status: "open" as const,
              output: null,
              isError: null,
              startedAt,
              completedAt: null,
              completionOrder: null,
            })),
          )
          .execute();
      }

      await store.stopRunsOnWithdrawnAccount(running.harnessInstance.id, reason, vi.fn());
      const current = await database
        .selectFrom("runs")
        .select("nextRunnerOrdinal")
        .where("id", "=", running.run.id)
        .executeTakeFirstOrThrow();
      await store.commitRunnerEvent({
        environmentId: running.environmentId,
        runnerBootId: running.runnerBootId,
        runnerId: running.runnerId,
        event: pendingEvent({
          bindingGeneration: running.bindingGeneration,
          data: { status: "interrupted" },
          environmentId: running.environmentId,
          ordinal: current.nextRunnerOrdinal,
          runId: running.run.id,
          threadId: running.threadId,
          type: "run.interrupted",
        }),
      });

      const finished = await database
        .selectFrom("runs")
        .select(["failure", "finishIntent", "status"])
        .where("id", "=", running.run.id)
        .executeTakeFirstOrThrow();
      expect(finished).toEqual({
        failure: {
          code: "account-withdrawn",
          message: reason,
          retryable: false,
          status: "failed",
        },
        finishIntent: null,
        status: "failed",
      });
      expect(
        await database
          .selectFrom("toolCalls")
          .select("id")
          .where("runId", "=", running.run.id)
          .where("status", "=", "open")
          .execute(),
      ).toEqual([]);

      const next = await enqueueHumanTrigger({
        content: [{ type: "text", text: "Continue after withdrawal" }],
        idempotencyKey: `after-withdrawn-${openTools}`,
        requestedBy: running.userId,
        threadId: running.threadId,
      });
      expect(next.run.id).not.toBe(running.run.id);
      expect(next.run.status).toBe("queued");
    });
  }
});
