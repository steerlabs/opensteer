import { withoutCompany } from "@opensteer/database/test-support/company";
import { standInModelAccess } from "@opensteer/database/test-support/model-access";
import {
  AllowedModelsSchema,
  createId,
  DelegationModelChoiceSchema,
  HarnessIdSchema,
  ModelSelectionSchema,
  parseCompanyRules,
  type Thread,
} from "@opensteer/core";
import {
  companyInForce,
  type HarnessInstanceRecord,
  type OpensteerStore,
} from "@opensteer/database";
import { HarnessInstanceCatalogSchema, type HarnessInstanceCatalog } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { delegationPlacement } from "./delegation-placement.js";
const now = "2026-09-12T12:00:00.000Z";
const environmentId = createId("environment");
const parentHarnessId = createId("harnessInstance");
const modelSelection = ModelSelectionSchema.parse({
  modelId: "gpt-5.6-sol",
  options: {
    effort: "low",
  },
  providerId: "openai",
});
describe("delegationPlacement between the person's AI accounts and their company's", () => {
  const environment = { id: environmentId, name: "This Mac" };
  /** One account of each owner, the other's offering the wanted model too, or alone. */
  const accounts = (ownModels: string, givenModels: string) => {
    const own = harness("My ChatGPT", { id: parentHarnessId, isDefault: true });
    const given = harness("Acme AI", { providedBy: "ai" });
    const company = withoutCompany();
    const parsed = parseCompanyRules({
      revision: "r1",
      files: {
        "settings.json": JSON.stringify({
          name: "Acme",
          accounts: {
            ai: { name: "Acme AI", engine: "native", source: "native", secret: "acme-ai" },
          },
        }),
      },
    });
    if (!parsed.ok) throw new Error(parsed.problem);
    company.set(companyInForce({ rules: parsed.rules, secrets: new Map([["acme-ai", "sk-1"]]) }));
    const store: Parameters<typeof delegationPlacement>[0] = {
      ...placementStore(
        [own, given],
        new Map([
          [own.id, catalog(own.id, ownModels)],
          [given.id, catalog(given.id, givenModels)],
        ]),
      ),
      ...standInModelAccess(null, company, [own, given]),
      getHarnessInstance: async (id) => [own, given].find((account) => account.id === id) ?? null,
    };
    const on = (account: HarnessInstanceRecord) => ({ ...thread(), harnessInstanceId: account.id });
    const wanted = (modelId: string) =>
      DelegationModelChoiceSchema.parse({ providerId: "openai", modelId });
    return { given, on, own, store, wanted };
  };

  it("hands work on only to accounts of the chat's own owner, both ways round", async () => {
    const { given, on, own, store, wanted } = accounts("gpt-5.6-sol", "gpt-5.6-sol");
    for (const chat of [own, given])
      expect(
        await delegationPlacement(store, {
          environment,
          existingThread: null,
          model: wanted("gpt-5.6-sol"),
          parent: on(chat),
        }),
      ).toMatchObject({ harnessInstanceId: chat.id });
  });

  it("answers as if nobody offered a model that only the other owner's account has", async () => {
    const { given, on, own, store, wanted } = accounts("gpt-5.6-sol", "gpt-6-luna");
    const answer = async (chat: HarnessInstanceRecord, modelId: string) =>
      JSON.stringify(
        await delegationPlacement(store, {
          environment,
          existingThread: null,
          model: wanted(modelId),
          parent: on(chat),
        }).catch((error: Error) => error.message),
      ).replaceAll(modelId, "the model");
    for (const [chat, other, onlyTheirs] of [
      [own, given, "gpt-6-luna"],
      [given, own, "gpt-5.6-sol"],
    ] as const) {
      const said = await answer(chat, onlyTheirs);
      expect(said).toBe(await answer(chat, "gpt-nobody-has"));
      expect(said).not.toContain(other.id);
      expect(said).not.toContain(other.name);
    }
  });

  it("refuses an account, and a task on one, of the other owner, and says who may do it", async () => {
    const { given, on, own, store } = accounts("gpt-5.6-sol", "gpt-5.6-sol");
    const words = {
      [given.id]:
        "Acme AI is from Acme, and this work is on an AI account that is the person's own. Only the person can take it from one to the other.",
      [own.id]:
        "My ChatGPT is the person's own, and this work is on an AI account from Acme. Only the person can take it from one to the other.",
    };
    for (const [chat, other] of [
      [own, given],
      [given, own],
    ] as const) {
      const from = { environment, parent: on(chat) };
      await expect(
        delegationPlacement(store, {
          ...from,
          existingThread: null,
          harnessInstanceId: other.id,
        }),
      ).rejects.toMatchObject({ code: "bad_request", message: words[other.id] });
      await expect(
        delegationPlacement(store, { ...from, existingThread: on(other) }),
      ).rejects.toMatchObject({ message: words[other.id] });
      expect(await delegationPlacement(store, { ...from, existingThread: on(chat) })).toMatchObject(
        { harnessInstanceId: chat.id },
      );
    }
  });
});
describe("delegationPlacement on another machine", () => {
  it("prefers a working account over a refused default, and honors an explicit retry", async () => {
    const refused = { ...harness("Default", { isDefault: true }), reportedSignedOut: true };
    const other = harness("Other");
    const store = placementStore(
      [refused, other],
      new Map([refused, other].map((item) => [item.id, catalog(item.id, modelSelection.modelId)])),
    );
    const environment = { id: environmentId, name: "Other Mac" };
    expect((await place(store, environment, thread())).harnessInstanceId).toBe(other.id);
    expect((await place(store, environment, thread(), refused.id)).harnessInstanceId).toBe(
      refused.id,
    );
    await expect(
      place(
        placementStore(
          [refused],
          new Map([[refused.id, catalog(refused.id, modelSelection.modelId)]]),
        ),
        environment,
        thread(),
      ),
    ).rejects.toThrow(/sign in/i);
  });

  it("requires an explicit compatible endpoint even when there is one default candidate", async () => {
    const parent = harness("Parent endpoint", {
      id: parentHarnessId,
      sourceId: "openai-compatible",
    });
    const target = harness("Other endpoint", {
      sourceId: "openai-compatible",
      isDefault: true,
    });
    const store = placementStore(
      [target],
      new Map([[target.id, catalog(target.id, modelSelection.modelId)]]),
    );
    store.getHarnessInstance = vi.fn(async () => parent);
    await expect(
      place(
        store,
        {
          id: environmentId,
          name: "Other Mac",
        },
        thread(),
      ),
    ).rejects.toMatchObject({
      code: "bad_request",
      message: expect.stringContaining("aiAccountId"),
    });
    await expect(
      place(
        store,
        {
          id: environmentId,
          name: "Other Mac",
        },
        thread(),
        target.id,
      ),
    ).resolves.toMatchObject({
      harnessInstanceId: target.id,
    });
  });
  it("selects the sole compatible profile after filtering older profiles", async () => {
    const incompatible = harness("Older native");
    const compatible = harness("Compatible native");
    const store = placementStore(
      [incompatible, compatible],
      new Map([
        [incompatible.id, catalog(incompatible.id, "gpt-5.6-mini")],
        [compatible.id, catalog(compatible.id, modelSelection.modelId)],
      ]),
    );
    await expect(
      place(
        store,
        {
          id: environmentId,
          name: "Build machine",
        },
        thread(),
      ),
    ).resolves.toEqual({
      harnessInstanceId: compatible.id,
      modelSelection,
    });
  });
  it("takes the native model id from the target account's catalog, never the parent's", async () => {
    // A native id names what one endpoint answers to. The parent's endpoint
    // spelled the model one way; the target's descriptor is the only authority
    // on what the target's endpoint expects.
    const target = harness("Gateway");
    const store = placementStore(
      [target],
      new Map([[target.id, catalog(target.id, modelSelection.modelId, "openai/gpt-5.6-sol")]]),
    );
    const parent = {
      ...thread(),
      modelSelection: {
        ...modelSelection,
        nativeModelId: "parent-spelling",
      },
    };
    await expect(
      place(
        store,
        {
          id: environmentId,
          name: "Build machine",
        },
        parent,
      ),
    ).resolves.toEqual({
      harnessInstanceId: target.id,
      modelSelection: {
        ...modelSelection,
        nativeModelId: "openai/gpt-5.6-sol",
      },
    });
  });
  it("carries a saved option id the destination no longer lists", async () => {
    const target = harness("First party");
    const store = placementStore(
      [target],
      new Map([[target.id, catalog(target.id, modelSelection.modelId)]]),
    );
    const parent = {
      ...thread(),
      modelSelection: {
        ...modelSelection,
        options: {
          effort: "low",
          thinking: true,
        },
      },
    };
    await expect(
      place(
        store,
        {
          id: environmentId,
          name: "Build machine",
        },
        parent,
      ),
    ).resolves.toEqual({
      harnessInstanceId: target.id,
      modelSelection: parent.modelSelection,
    });
  });
  it("runs at the target's default when it does not have the parent's option value", async () => {
    const target = harness("First party");
    const store = placementStore(
      [target],
      new Map([[target.id, catalog(target.id, modelSelection.modelId)]]),
    );
    const parent = {
      ...thread(),
      modelSelection: {
        ...modelSelection,
        options: {
          effort: "high",
        },
      },
    };
    await expect(
      place(
        store,
        {
          id: environmentId,
          name: "Build machine",
        },
        parent,
      ),
    ).resolves.toEqual({
      harnessInstanceId: target.id,
      modelSelection: { ...modelSelection, options: {} },
    });
  });
  it("passes a model no account lists to the parent's engine, within the person's limits", async () => {
    const target = harness("First party");
    const store = placementStore(
      [target],
      new Map([[target.id, catalog(target.id, "gpt-5.6-mini")]]),
    );
    const environment = { id: environmentId, name: "Build machine" };
    await expect(place(store, environment, thread())).resolves.toEqual({
      harnessInstanceId: target.id,
      modelSelection,
    });
    Object.assign(
      store,
      standInModelAccess(
        AllowedModelsSchema.parse([{ providerId: "openai", modelId: "gpt-5.6-mini" }]),
      ),
    );
    await expect(place(store, environment, thread())).rejects.toThrow(
      /does not offer openai\/gpt-5\.6-sol \(This model is disabled in AI settings\.\)/u,
    );
  });
  it("says what an account offers when a named model is another lab's", async () => {
    const target = harness("First party");
    const store = placementStore(
      [target],
      new Map([[target.id, catalog(target.id, modelSelection.modelId)]]),
    );
    await expect(
      delegationPlacement(store, {
        environment: { id: environmentId, name: "Build machine" },
        existingThread: null,
        harnessInstanceId: target.id,
        model: DelegationModelChoiceSchema.parse({
          modelId: "claude-opus-5-6",
          providerId: "anthropic",
        }),
        parent: thread(),
      }),
    ).rejects.toThrow(/no anthropic models\); it offers openai\/gpt-5\.6-sol/u);
  });
  it("keeps a delegation on the parent's own account when that account qualifies", async () => {
    // The work continues where it started: an account that is already running
    // this Thread beats the pair's default, which is only the answer for a
    // caller that has no account in mind.
    const parent = harness("Parent", {
      id: parentHarnessId,
    });
    const fallback = harness("Native default", {
      isDefault: true,
    });
    const store = placementStore(
      [fallback, parent],
      new Map([
        [fallback.id, catalog(fallback.id, modelSelection.modelId)],
        [parent.id, catalog(parent.id, modelSelection.modelId)],
      ]),
    );
    await expect(
      place(
        store,
        {
          id: environmentId,
          name: "Build machine",
        },
        thread(),
      ),
    ).resolves.toEqual({
      harnessInstanceId: parentHarnessId,
      modelSelection,
    });
  });
  it("falls to the pair's default rather than whichever account was made first", async () => {
    const oldest = harness("Native spare");
    const chosen = harness("Native default", {
      isDefault: true,
    });
    const store = placementStore(
      [oldest, chosen],
      new Map([
        [oldest.id, catalog(oldest.id, modelSelection.modelId)],
        [chosen.id, catalog(chosen.id, modelSelection.modelId)],
      ]),
    );
    await expect(
      place(
        store,
        {
          id: environmentId,
          name: "Build machine",
        },
        thread(),
      ),
    ).resolves.toEqual({
      harnessInstanceId: chosen.id,
      modelSelection,
    });
  });
  it("refuses an account of the same engine that talks to another source", async () => {
    // Same engine, same model, somebody else's bill and somebody else's
    // sign-in: not a substitute for the source the work started on.
    const elsewhere = harness("Native via a compatible endpoint", {
      isDefault: true,
      sourceId: "native-compatible",
    });
    const store = placementStore(
      [elsewhere],
      new Map([[elsewhere.id, catalog(elsewhere.id, modelSelection.modelId)]]),
    );
    await expect(
      place(
        store,
        {
          id: environmentId,
          name: "Build machine",
        },
        thread(),
      ),
    ).rejects.toMatchObject({
      code: "bad_request",
      message:
        "Build machine has no enabled native AI account on native. Choose another eligible account or ask the person to enable one.",
    });
  });
  it("names every compatible choice and requires an explicit profile when several qualify", async () => {
    const first = harness("Native primary");
    const second = harness("Native isolated");
    const catalogs = new Map([
      [first.id, catalog(first.id, modelSelection.modelId)],
      [second.id, catalog(second.id, modelSelection.modelId)],
    ]);
    const store = placementStore([first, second], catalogs);
    await expect(
      place(
        store,
        {
          id: environmentId,
          name: "Build machine",
        },
        thread(),
      ),
    ).rejects.toMatchObject({
      code: "bad_request",
      message: expect.stringContaining(`Native primary (${first.id})`),
    });
    await expect(
      place(
        store,
        {
          id: environmentId,
          name: "Build machine",
        },
        thread(),
      ),
    ).rejects.toMatchObject({
      message: expect.stringContaining(`Native isolated (${second.id})`),
    });
    await expect(
      place(
        store,
        {
          id: environmentId,
          name: "Build machine",
        },
        thread(),
        second.id,
      ),
    ).resolves.toEqual({
      harnessInstanceId: second.id,
      modelSelection,
    });
  });
  it("prefers a non-usage-limited account when another matching account is exhausted", async () => {
    const exhausted = harness("Exhausted default", { isDefault: true });
    const healthy = harness("Spare healthy");
    const futureReset = new Date(Date.now() + 60 * 60_000).toISOString();
    const exhaustedCatalog = HarnessInstanceCatalogSchema.parse({
      ...catalog(exhausted.id, modelSelection.modelId),
      connections: [
        {
          authKind: "subscription",
          connectionSlot: "primary",
          label: "Primary",
          status: "connected",
          usage: {
            limitReached: true,
            observedAt: new Date().toISOString(),
            windows: [
              {
                label: "5h",
                usedPercent: 100,
                resetsAt: futureReset,
              },
            ],
          },
        },
      ],
    });
    const store = placementStore(
      [exhausted, healthy],
      new Map([
        [exhausted.id, exhaustedCatalog],
        [healthy.id, catalog(healthy.id, modelSelection.modelId)],
      ]),
    );
    await expect(
      place(
        store,
        {
          id: environmentId,
          name: "Build machine",
        },
        thread(),
      ),
    ).resolves.toEqual({
      harnessInstanceId: healthy.id,
      modelSelection,
    });
  });
});
function place(
  store: Parameters<typeof delegationPlacement>[0],
  environment: {
    readonly id: ReturnType<typeof createId<"environment">>;
    readonly name: string;
  },
  parent: Thread,
  harnessInstanceId?: HarnessInstanceRecord["id"],
) {
  return delegationPlacement(store, {
    environment,
    existingThread: null,
    harnessInstanceId,
    parent,
  });
}
function placementStore(
  harnesses: readonly HarnessInstanceRecord[],
  catalogs: ReadonlyMap<HarnessInstanceRecord["id"], HarnessInstanceCatalog>,
): Pick<
  OpensteerStore,
  | "accountOwnerRefusal"
  | "companyModelRefusal"
  | "getModelAccess"
  | "getHarnessCatalog"
  | "getHarnessInstance"
  | "listHarnessInstances"
> {
  return {
    ...standInModelAccess(),
    getHarnessCatalog: vi.fn(async (_environmentId, harnessInstanceId) => {
      return catalogs.get(harnessInstanceId) ?? null;
    }),
    getHarnessInstance: vi.fn(async (harnessInstanceId) => {
      if (harnessInstanceId === parentHarnessId) {
        return harness("Parent", {
          id: parentHarnessId,
          isDefault: true,
        });
      }
      return harnesses.find(({ id }) => id === harnessInstanceId) ?? null;
    }),
    listHarnessInstances: vi.fn(async () => harnesses),
  };
}
function harness(
  name: string,
  options: {
    readonly id?: HarnessInstanceRecord["id"];
    readonly isDefault?: boolean;
    readonly providedBy?: string;
    readonly sourceId?: string;
  } = {},
): HarnessInstanceRecord {
  return {
    config: {},
    driverKind: HarnessIdSchema.parse("native"),
    enabled: true,
    environmentId,
    id: options.id ?? createId("harnessInstance"),
    isDefault: options.isDefault ?? false,
    name,
    providedBy: options.providedBy ?? null,
    removedAt: null,
    runtimeRevision: 1,
    sourceId: options.sourceId ?? "native",
    stateKind: "ambient",
  };
}
function catalog(
  harnessInstanceId: HarnessInstanceRecord["id"],
  modelId: string,
  nativeModelId?: string,
) {
  return HarnessInstanceCatalogSchema.parse({
    continuationIdentity: {
      continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
      driverKind: "native",
    },
    driverKind: "native",
    harnessInstanceId,
    models: [
      {
        displayName: modelId,
        isDefault: true,
        modelId,
        ...(nativeModelId === undefined
          ? {}
          : {
              nativeModelId,
            }),
        options: [
          {
            id: "effort",
            label: "Reasoning",
            type: "select",
            values: [
              {
                label: "Low",
                value: "low",
              },
            ],
          },
        ],
        providerId: "openai",
      },
    ],
    status: "ready",
  });
}
function thread(): Thread {
  const threadId = createId("thread");
  return {
    lastVisitedAt: null,
    latestRunCompletedAt: null,
    accessMode: "full-access",
    continuationIdentity: null,
    doneAt: null,
    doneReason: null,
    icon: null,
    purpose: "task",
    createdAt: now,
    createdBy: createId("user"),
    environmentId: createId("environment"),
    harnessInstanceId: parentHarnessId,
    inputQueuePaused: false,
    id: threadId,
    lineageRootThreadId: threadId,
    listed: true,
    modelSelection,
    parentThreadId: null,
    pendingRequests: 0,
    providerSessionId: null,
    status: "idle",
    title: "Parent",
    updatedAt: now,
  };
}
