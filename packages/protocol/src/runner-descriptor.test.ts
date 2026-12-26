import { slackChannelProviderManifest } from "@opensteer/channel-core";
import { createId } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import {
  HarnessInstanceCatalogSchema,
  HarnessInstanceCatalogViewSchema,
  RunnerBrowserModuleSchema,
  RunnerCommandSchema,
  RunnerDescriptorSchema,
  RunnerHarnessDriverSchema,
  RunnerHarnessDriverViewSchema,
  RunnerWireProofSchema,
} from "./runner.js";

it("recognizes only version one of the person transport reattach capability", () => {
  const browser = { runtimeId: "phone" };
  expect(RunnerBrowserModuleSchema.parse(browser)).not.toHaveProperty("personTransportReattach");
  expect(
    RunnerBrowserModuleSchema.parse({ ...browser, actorClaim: 1, personTransportReattach: 1 }),
  ).toMatchObject({ actorClaim: 1, personTransportReattach: 1 });
  expect(
    RunnerBrowserModuleSchema.parse({ ...browser, personTransportReattach: 2 })
      .personTransportReattach,
  ).toBeUndefined();
  for (const version of [0, -1, 1.5, "1"])
    expect(
      RunnerBrowserModuleSchema.safeParse({ ...browser, personTransportReattach: version }).success,
    ).toBe(false);
});

const source = {
  sourceId: "openai",
  kind: "first-party",
  label: "OpenAI",
  quota: "none",
  stateKinds: ["isolated"],
  fields: [
    {
      id: "region",
      kind: "select",
      label: "Region",
      options: [{ label: "US", value: "us", future: true }],
      future: true,
    },
  ],
  future: true,
};
const driver = {
  driverKind: "codex",
  readiness: "configured",
  accessModes: ["full-access"],
  sources: [source],
  messageAttachments: {
    nativeImages: {
      maxBytes: 100,
      maxPixels: 100,
      mediaTypes: ["image/png"],
      steering: true,
      future: true,
    },
    future: true,
  },
  future: true,
};
function descriptor() {
  return {
    bootId: "rbt_11111111-1111-4111-8111-111111111111",
    runnerId: createId("runner"),
    runnerKind: "local",
    runtimeVersion: "test",
    name: " Runner ",
    capabilities: ["future-capability"],
    future: true,
    device: { form: "laptop", platform: "linux", future: true },
    modules: {
      agents: {
        environmentIds: [createId("environment")],
        harnessDrivers: [driver],

        future: true,
      },
      browser: {
        runtimeId: "browser",
        signIn: { version: 2, future: true },
        future: true,
      },
      integrations: {
        platform: "darwin",
        protocolVersion: 5,
        ownerViewVersion: 2,
        macWindowVideoVersion: 1,
        future: true,
      },
      messaging: {
        capabilities: [
          {
            provider: "slack",
            transportKinds: ["socket", "future-transport"],
            manifest: {
              ...slackChannelProviderManifest,
              transportKinds: ["socket", "future-transport"],
              connectionMethods: [
                ...slackChannelProviderManifest.connectionMethods,
                "future-connection",
              ],
              credentialFields: slackChannelProviderManifest.credentialFields.map((field) => ({
                ...field,
                future: true,
              })),
              setupArtifact: {
                content: "setup",
                filename: "setup.txt",
                mediaType: "text/plain",
                future: true,
              },
              future: true,
            },
            future: true,
          },
        ],
        future: true,
      },
      futureModule: { required: true },
      future: true,
    },
  };
}

describe("the owning Runner descriptor reader", () => {
  it("preserves released browser descriptors exactly", () => {
    const wire = descriptor();
    const browser = {
      runtimeId: "browser",
      wireVersion: 1,
      stateImport: true,
    };
    expect(
      RunnerDescriptorSchema.parse({ ...wire, modules: { ...wire.modules, browser } }).modules
        .browser,
    ).toEqual(browser);
  });

  it("keeps exact native storage and browser wire version without legacy feature gates", () => {
    const wire = descriptor();
    const browser = {
      runtimeId: "browser",
      wireVersion: 1,
      localProfileStorage: {
        storageInstanceId: "11111111-1111-4111-8111-111111111111",
        engine: "electron",
      },
    };
    expect(
      RunnerDescriptorSchema.parse({ ...wire, modules: { ...wire.modules, browser } }).modules
        .browser,
    ).toEqual(browser);
    const old = RunnerDescriptorSchema.parse({
      ...wire,
      modules: { ...wire.modules, browser: { runtimeId: "old" } },
    });
    expect(old.modules.browser).toEqual({ runtimeId: "old" });
    expect(old.modules.agents).toBeDefined();
  });
  it("accepts the computer tool and ignores unknown future Mac computer-use versions", () => {
    const wire = descriptor();
    const current = RunnerDescriptorSchema.parse({
      ...wire,
      modules: {
        ...wire.modules,
        agents: { ...wire.modules.agents, computerTool: 1 },
        integrations: { platform: "darwin", protocolVersion: 5, computerUseVersion: 2 },
      },
    });
    expect(current.modules.agents?.computerTool).toBe(1);
    expect(current.modules.integrations?.computerUseVersion).toBe(2);
    const future = RunnerDescriptorSchema.parse({
      ...wire,
      modules: {
        ...wire.modules,
        integrations: { platform: "darwin", protocolVersion: 5, computerUseVersion: 3 },
      },
    });
    expect(future.modules.integrations?.computerUseVersion).toBeUndefined();
  });

  it("strips nested extensions once and keeps understood alternatives and environment identity", () => {
    const wire = descriptor();
    const parsed = RunnerDescriptorSchema.parse({
      ...wire,
      capabilities: [...wire.capabilities, "agent-home-files-v1"],
    });
    expect(parsed.capabilities).toEqual(["agent-home-files-v1"]);
    expect(JSON.stringify(parsed)).not.toContain("future");
    expect(parsed.name).toBe("Runner");
    expect(parsed.modules.agents?.environmentIds).toEqual(wire.modules.agents.environmentIds);
    expect(parsed.modules.messaging?.capabilities[0]?.transportKinds).toEqual(["socket"]);
    expect(RunnerHarnessDriverViewSchema.parse(driver)).toEqual(
      RunnerHarnessDriverSchema.parse(driver),
    );
  });

  it.each([true, undefined])(
    "omits sources with unknown required field kinds (required=%s)",
    (required) => {
      const wire = descriptor();
      const unsupported = {
        ...source,
        sourceId: "unsupported",
        fields: [
          {
            id: "future",
            label: "Future",
            kind: "future-field",
            ...(required === undefined ? {} : { required }),
          },
        ],
      };
      const parsed = RunnerDescriptorSchema.parse({
        ...wire,
        modules: {
          ...wire.modules,
          agents: {
            ...wire.modules.agents,
            harnessDrivers: [
              {
                ...driver,
                sources: [
                  source,
                  unsupported,
                  { ...source, sourceId: "future-source", kind: "future-kind" },
                ],
              },
              { driverKind: "future-driver", readiness: "future-readiness" },
            ],
          },
        },
      });
      const known = parsed.modules.agents?.harnessDrivers[0];
      expect(known?.readiness).toBe("configured");
      if (!known || known.readiness === "unavailable") throw new Error("Expected supported driver");
      expect(known.sources.map(({ sourceId }) => sourceId)).toEqual(["openai"]);
      expect(parsed.modules.agents?.harnessDrivers).toHaveLength(1);
    },
  );

  it("skips only independently optional unknown source fields", () => {
    const parsed = RunnerHarnessDriverSchema.parse({
      ...driver,
      accessModes: ["full-access", "future-access"],
      sources: [
        {
          ...source,
          stateKinds: ["isolated", "future-state"],
          fields: [
            ...source.fields,
            { id: "future", kind: "future-field", label: "Future", required: false },
          ],
        },
      ],
    });
    if (parsed.readiness === "unavailable") throw new Error("Expected supported driver");
    expect(parsed.accessModes).toEqual(["full-access"]);
    expect(parsed.sources[0]?.fields).toHaveLength(1);
  });

  it("disables unsupported optional feature versions", () => {
    const wire = descriptor();
    const parsed = RunnerDescriptorSchema.parse({
      ...wire,
      modules: {
        ...wire.modules,
        browser: {
          ...wire.modules.browser,
          signIn: { version: 9 },
          cdpBoundary: 9,
          sharedControl: 9,
          mobileViewport: 9,
          tabPreview: 9,
        },
        integrations: { ...wire.modules.integrations, macWindowVideoVersion: 9 },
        messaging: { ...wire.modules.messaging, deliveryWake: 9 },
      },
    });
    expect(parsed.modules.messaging).toBeDefined();
    expect(parsed.modules.messaging?.deliveryWake).toBeUndefined();
    expect(parsed.modules.browser?.signIn).toBeUndefined();
    expect(parsed.modules.browser?.cdpBoundary).toBeUndefined();
    expect(parsed.modules.browser?.sharedControl).toBeUndefined();
    expect(parsed.modules.browser?.mobileViewport).toBeUndefined();
    expect(parsed.modules.browser?.tabPreview).toBeUndefined();
    expect(parsed.modules.integrations?.macWindowVideoVersion).toBeUndefined();
  });

  it("keeps known semantic refinements and required semantics validated", () => {
    const wire = descriptor();
    const invalid = [
      { ...wire, runnerKind: "future-kind" },
      { ...wire, device: { form: "future-form", platform: "linux" } },
      {
        ...wire,
        modules: { ...wire.modules, agents: { ...wire.modules.agents, environmentIds: [] } },
      },
      {
        ...wire,
        modules: {
          ...wire.modules,
          agents: { ...wire.modules.agents, harnessDrivers: [driver, driver] },
        },
      },
      {
        ...wire,
        modules: {
          ...wire.modules,
          agents: {
            ...wire.modules.agents,
            harnessDrivers: [{ ...driver, sources: [source, source] }],
          },
        },
      },
      { ...wire, modules: { ...wire.modules, integrations: { platform: "future-platform" } } },
      {
        ...wire,
        modules: {
          ...wire.modules,
          messaging: {
            capabilities: [
              {
                provider: "slack",
                transportKinds: ["socket"],
                manifest: { ...slackChannelProviderManifest, actorDelivery: "future-delivery" },
              },
            ],
          },
        },
      },
    ];
    for (const value of invalid)
      expect(RunnerDescriptorSchema.safeParse(value).success).toBe(false);
  });

  it("keeps raw proof envelopes and operational commands strict", () => {
    expect(
      RunnerWireProofSchema.safeParse({
        type: "runner.authenticate",
        challengeId: "rch_11111111-1111-4111-8111-111111111111",
        proofFormatVersion: 2,
        descriptor: descriptor(),
        signature: "a".repeat(86),
        future: true,
      }).success,
    ).toBe(false);
    expect(
      RunnerCommandSchema.safeParse({
        type: "run.interrupt",
        commandId: createId("command"),
        correlationId: "correlation",
        environmentId: createId("environment"),
        runId: createId("run"),
        threadId: createId("thread"),
        future: true,
      }).success,
    ).toBe(false);
  });
});

it("preserves supported passkey module readiness and ignores future versions", () => {
  const wire = descriptor();
  const withVersion = (passkeys: number) =>
    RunnerDescriptorSchema.parse({
      ...wire,
      modules: { ...wire.modules, browser: { ...wire.modules.browser, passkeys } },
    });
  expect(withVersion(1).modules.browser).toHaveProperty("passkeys", 1);
  expect(withVersion(9).modules.browser).not.toHaveProperty("passkeys", 9);
});

it("carries a delegation-shaped light selection only on ready catalogs", () => {
  const lightModel = { modelId: "gpt-6-luna", providerId: "openai", options: { effort: "low" } };
  const catalog = {
    status: "ready",
    driverKind: "codex",
    harnessInstanceId: createId("harnessInstance"),
    continuationIdentity: {
      driverKind: "codex",
      continuationKey: "runner:v1:gloDaTsWIkNBQ7kNDmrhYJ4LgXV9NgDqGfcuVjZ08-Y",
    },
    lightModel,
    models: [{ ...lightModel, displayName: "Luna", isDefault: false, options: [] }],
  };
  const stored = JSON.parse(JSON.stringify(HarnessInstanceCatalogSchema.parse(catalog)));
  expect(HarnessInstanceCatalogViewSchema.parse(stored)).toMatchObject({ lightModel });
  expect(
    HarnessInstanceCatalogSchema.safeParse({
      ...catalog,
      lightModel: { ...lightModel, nativeModelId: "untrusted" },
    }).success,
  ).toBe(false);
  expect(
    HarnessInstanceCatalogSchema.safeParse({
      ...catalog,
      status: "unavailable",
      models: [],
      detail: "Offline",
    }).success,
  ).toBe(false);
});
