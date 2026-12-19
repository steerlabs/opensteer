import { ThreadAccessModeSchema, createId, type Message } from "@opensteer/core";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AgentBrowserSessionSummarySchema,
  BrowserAttachTicketClaimsSchema,
  BrowserAttachTicketIdentitySchema,
  BrowserClientMessageSchema,
  BrowserServerMessageSchema,
  BrowserSurfaceSchema,
  BrowserTabRecordSchema,
  BrowserViewerSurfaceSchema,
  TabCommandSchema,
  TargetedBrowserClientMessageSchema,
  browserHistoryMenuMaxEntries,
  DesktopAccountAuthStateSchema,
  HarnessInstanceCatalogSchema,
  HarnessInstanceCatalogViewSchema,
  HostIntegrationsMcpOpenSchema,
  HostToRunnerMessageSchema,
  HostedBrowserSessionSchema,
  PendingAgentEventSchema,
  PersonalRemoteAccessStatusSchema,
  PublishPersonalConnectProjectionRequestSchema,
  RunAttachmentPlanSchema,
  RunnerCommandSchema,
  agentInstructionsMaxBytes,
  RunnerDescriptorSchema,
  RunnerHarnessDriverSchema,
  RunnerHarnessDriverViewSchema,
  RunnerOperationalMessageSchema,
  RunnerToHostMessageSchema,
  StartHostedBrowserBodySchema,
  TriggerCapabilityPlanSchema,
  advertisedRunnerModules,
  maxHarnessInstancesPerEnvironment,
  maxHarnessModelsPerCatalog,
  runAttachmentInventoryMaxEntries,
  runExecuteRequiredCapabilities,
  runnerEnvironmentIds,
} from "./index.js";

/** The fence every post-authentication frame repeats in both directions. */
const wireFence = {
  bootId: `rbt_00000000-0000-4000-8000-000000000001`,
  connectionGeneration: 1,
  connectionId: `rcn_00000000-0000-4000-8000-000000000001`,
  connectionLeaseId: `rls_00000000-0000-4000-8000-000000000001`,
  runnerId: createId("runner"),
} as const;

describe("wire protocol", () => {
  it("exposes safe Host-owned Personal link metadata without accepting credential couriers", () => {
    const status = {
      accountLink: {
        generation: "g".repeat(43),
        issuer: "https://accounts.opensteer.test",
        state: "active",
        subject: `acct_${randomUUID()}`,
      },
      generation: 1,
      mode: "off",
      route: null,
      schemaVersion: 2,
    } as const;
    expect(PersonalRemoteAccessStatusSchema.parse(status)).toEqual(status);
    expect(
      PersonalRemoteAccessStatusSchema.safeParse({
        accountLinked: true,
        generation: 1,
        mode: "off",
        route: null,
        schemaVersion: 1,
      }).success,
    ).toBe(false);
    expect(
      PublishPersonalConnectProjectionRequestSchema.safeParse({
        controlApiOrigin: "https://accounts.opensteer.test",
        expectedAccessRoute: null,
        hostCredential: `osc_${"h".repeat(43)}`,
        schemaVersion: 2,
        state: "disabled",
      }).success,
    ).toBe(false);
  });

  it("allows a runtime size holder and limits viewer metadata to relative ownership", () => {
    const holder = randomUUID();
    const surface = { id: "page-1", title: "Example", url: "about:blank" };
    expect(
      BrowserSurfaceSchema.parse({ ...surface, active: true, sizeHolder: holder }).sizeHolder,
    ).toBe(holder);
    const facts = {
      ...surface,
      state: "live",
      documentId: "document",
      geometryRevision: 0,
      loading: false,
      navigationFailed: false,
      canGoBack: false,
      canGoForward: false,
      sizedByAgent: false,
    };
    expect(
      BrowserTabRecordSchema.parse({
        ...facts,
        order: 0,
        openerId: null,
        icon: null,
        sizeHolder: holder,
      }).sizeHolder,
    ).toBe(holder);
    for (const sizeOwner of ["none", "self", "other"]) {
      const viewed = { ...facts, favicon: null, sizeOwner };
      expect(BrowserViewerSurfaceSchema.parse(viewed).sizeOwner).toBe(sizeOwner);
      expect(BrowserViewerSurfaceSchema.safeParse({ ...viewed, sizeHolder: holder }).success).toBe(
        false,
      );
    }
  });

  it("publishes Desktop Account lifecycle and identity as one atomic snapshot", () => {
    const signedIn = {
      account: {
        available: true,
        detail: null,
        identity: {
          email: "alex@work.example",
          issuer: "https://accounts.opensteer.com",
          subject: `acct_${randomUUID()}`,
        },
        status: "signed-in",
      },
      schemaVersion: 2,
    } as const;

    expect(DesktopAccountAuthStateSchema.parse(signedIn)).toEqual(signedIn);
    expect(
      DesktopAccountAuthStateSchema.safeParse({
        account: { available: true, detail: null, status: "signed-in" },
        schemaVersion: 1,
      }).success,
    ).toBe(false);
  });

  it("keeps provider state and setup methods explicit", () => {
    const catalog = {
      connections: [],
      detail: "Sign in to Codex",
      driverKind: "codex",
      harnessInstanceId: createId("harnessInstance"),
      models: [],
      setupMethods: [
        {
          connectionSlot: "primary",
          kind: "device-code",
          label: "Subscription",
          methodId: "subscription",
        },
      ],
      status: "authentication-required",
      subProviders: [],
    } as const;
    expect(HarnessInstanceCatalogSchema.parse(catalog)).toEqual(catalog);
    expect(
      HarnessInstanceCatalogSchema.safeParse({
        ...catalog,
        status: "setup-required",
      }).success,
    ).toBe(false);

    const message = {
      ...wireFence,
      request: {
        action: "start",
        harness: {
          config: {},
          driverKind: "codex",
          id: catalog.harnessInstanceId,
          name: "Codex",
          runtimeRevision: 1,
          sourceId: "openai",
          stateKind: "isolated",
        },
        methodId: "codex-subscription",
      },
      requestId: "authentication-test",
      type: "host.harness-authentication",
    } as const;
    expect(HostToRunnerMessageSchema.parse(message)).toEqual(message);
    expect(
      HostToRunnerMessageSchema.safeParse({
        ...message,
        request: { ...message.request, method: "chatgpt-device-code" },
      }).success,
    ).toBe(false);
  });

  it("carries complete large model catalogs and bounds pathological counts", () => {
    const model = (index: number) => ({
      displayName: `Model ${index}`,
      isDefault: index === 0,
      modelId: `model-${index}`,
      nativeModelId: `model-${index}`,
      options: [],
      providerId: "test",
    });
    const catalog = {
      continuationIdentity: {
        continuationKey: `runner:v1:${"a".repeat(43)}`,
        driverKind: "opencode",
      },
      driverKind: "opencode",
      harnessInstanceId: createId("harnessInstance"),
      models: Array.from({ length: 300 }, (_, index) => model(index)),
      status: "ready",
    } as const;
    expect(HarnessInstanceCatalogSchema.parse(catalog).models).toHaveLength(300);
    expect(
      HarnessInstanceCatalogSchema.safeParse({
        ...catalog,
        models: Array.from({ length: maxHarnessModelsPerCatalog + 1 }, (_, index) => model(index)),
      }).success,
    ).toBe(false);

    const capturedAt = "2026-09-17T12:00:00.000Z";
    expect(HarnessInstanceCatalogViewSchema.parse({ ...catalog, capturedAt }).capturedAt).toBe(
      capturedAt,
    );
    expect(HarnessInstanceCatalogSchema.safeParse({ ...catalog, capturedAt }).success).toBe(false);
  });

  it("separates a full-set harness reconciliation from a read-only inspection", () => {
    const harnesses = [
      {
        config: {},
        driverKind: "codex",
        id: createId("harnessInstance"),
        name: "Codex",
        runtimeRevision: 1,
        sourceId: "openai",
        stateKind: "isolated",
      },
    ] as const;
    for (const type of ["host.reconcile-harnesses", "host.inspect-harnesses"] as const) {
      const message = { ...wireFence, harnesses, requestId: "catalog-test", type } as const;
      expect(HostToRunnerMessageSchema.parse(message)).toEqual(message);
      // Authority is carried by the message type, never by a flag on it: a
      // partial list could otherwise be sent as a complete desired set.
      expect(HostToRunnerMessageSchema.safeParse({ ...message, authoritative: true }).success).toBe(
        false,
      );
    }

    const reconciliation = {
      ...wireFence,
      harnesses,
      requestId: "targeted-reconcile",
      type: "host.reconcile-harnesses",
    } as const;
    for (const inspect of [[], [harnesses[0].id]]) {
      expect(HostToRunnerMessageSchema.parse({ ...reconciliation, inspect })).toEqual({
        ...reconciliation,
        inspect,
      });
    }
    expect(
      HostToRunnerMessageSchema.safeParse({
        ...reconciliation,
        inspect: [createId("harnessInstance")],
      }).success,
    ).toBe(false);
    expect(
      HostToRunnerMessageSchema.safeParse({
        ...reconciliation,
        type: "host.inspect-harnesses",
        inspect: [],
      }).success,
    ).toBe(false);

    const tooManyHarnesses = Array.from(
      { length: maxHarnessInstancesPerEnvironment + 1 },
      (_, index) => ({
        ...harnesses[0],
        id: createId("harnessInstance"),
        name: `Codex ${index}`,
      }),
    );
    expect(
      HostToRunnerMessageSchema.safeParse({
        ...wireFence,
        harnesses: tooManyHarnesses,
        requestId: "oversized-reconcile",
        type: "host.reconcile-harnesses",
      }).success,
    ).toBe(false);
    expect(
      RunnerToHostMessageSchema.safeParse({
        catalogs: tooManyHarnesses.map((harness) => ({
          connections: [],
          detail: "Unavailable",
          driverKind: harness.driverKind,
          harnessInstanceId: harness.id,
          models: [],
          setupMethods: [],
          status: "unavailable",
        })),
        requestId: "oversized-catalog",
        type: "runner.harness-catalog",
      }).success,
    ).toBe(false);
  });

  it("carries the access modes an engine can enforce, and refuses a driver that names none", () => {
    const driver = {
      accessModes: ["approval-required", "full-access"],
      driverKind: "codex",
      readiness: "configured",
      sources: harnessSources("openai", "OpenAI"),
    } as const;

    expect(RunnerHarnessDriverSchema.parse(driver)).toEqual(driver);
    // A view of the same advertisement tolerates keys it has not heard of, so a
    // newer Host can add one without stopping an older client.
    expect(
      RunnerHarnessDriverViewSchema.parse({ ...driver, futureField: "ignored" }),
    ).toMatchObject({ accessModes: ["approval-required", "full-access"] });
    // A runnable engine that enforces nothing could run no Thread at all.
    expect(RunnerHarnessDriverSchema.safeParse({ ...driver, accessModes: [] }).success).toBe(false);
    expect(
      RunnerHarnessDriverSchema.safeParse({ ...driver, accessModes: ["unsupervised"] }).success,
    ).toBe(false);
    // An unavailable driver enforces nothing because it runs nothing.
    expect(
      RunnerHarnessDriverSchema.safeParse({
        driverKind: "codex",
        readiness: "unavailable",
        reason: "Not installed",
      }).success,
    ).toBe(true);
  });

  it("advertises exactly one environment per agents Runner", () => {
    const agents = {
      environmentIds: [createId("environment")],
      harnessDrivers: [
        {
          accessModes: [...ThreadAccessModeSchema.options],
          driverKind: "codex",
          readiness: "configured",
          sources: harnessSources("openai", "OpenAI"),
        },
      ],
    } as const;
    const descriptor = {
      bootId: `rbt_${randomUUID()}`,
      capabilities: ["filesystem"],
      modules: { agents },
      name: "Runner",
      runnerId: createId("runner"),
      runnerKind: "local",
      runtimeVersion: "test",
    } as const;
    expect(RunnerDescriptorSchema.parse(descriptor)).toMatchObject({
      modules: { agents: { environmentIds: agents.environmentIds } },
    });
    for (const reconcileHarnessInspection of [undefined, 1, 2]) {
      const parsed = RunnerDescriptorSchema.parse({
        ...descriptor,
        modules: { agents: { ...agents, reconcileHarnessInspection } },
      });
      expect(parsed.modules.agents?.reconcileHarnessInspection).toBe(
        reconcileHarnessInspection === 1 ? 1 : undefined,
      );
    }
    // A Runner holds one unscoped harness registry, so a second environment is
    // a shape the reconciler could never honor.
    for (const environmentIds of [[], [createId("environment"), createId("environment")]]) {
      expect(
        RunnerDescriptorSchema.safeParse({
          ...descriptor,
          modules: { agents: { ...agents, environmentIds } },
        }).success,
      ).toBe(false);
    }
  });

  it("refuses a Runner that advertises no module at all", () => {
    expect(
      RunnerDescriptorSchema.safeParse({
        bootId: `rbt_${randomUUID()}`,
        capabilities: [],
        modules: {},
        name: "Nothing",
        runnerId: createId("runner"),
        runnerKind: "managed",
        runtimeVersion: "test",
      }).success,
    ).toBe(false);
  });

  it("retains every baseline Run capability in a Runner descriptor", () => {
    const baseline = [
      "execution-plane-v2",
      "native-session-continuation-v1",
      "assignments-v1",
      "thread-state-v1",
      "agent-tools-plan-v1",
      "settings-plugin-policy-v1",
      "message-origin-v1",
      "steer-answer-v1",
      "thread-folders-v1",
      "plugin-sync-v1",
    ];
    expect(runExecuteRequiredCapabilities).toEqual(baseline);
    const descriptor = RunnerDescriptorSchema.parse({
      bootId: wireFence.bootId,
      capabilities: [...baseline, "filesystem", "future-capability"],
      modules: { browser: { wireVersion: 2, runtimeId: "chromium" } },
      name: "Runner",
      runnerId: wireFence.runnerId,
      runnerKind: "local",
      runtimeVersion: "test",
    });
    expect(descriptor.capabilities).toEqual([...baseline, "filesystem"]);
  });

  it("carries bounded Agent home instructions over the fenced Runner connection", () => {
    const report = {
      ...wireFence,
      type: "runner.agent-instructions.report",
      environmentId: createId("environment"),
      readSequence: 1,
      readAt: "2026-12-06T12:00:00.000Z",
    } as const;
    for (const result of [
      { status: "present", text: "é".repeat(agentInstructionsMaxBytes / 2) },
      { status: "present", text: "" },
      { status: "missing" },
      { status: "unusable", message: "Agent home instructions are not valid UTF-8" },
    ]) {
      expect(RunnerToHostMessageSchema.parse({ ...report, result })).toEqual({ ...report, result });
    }
    const missing = { ...report, result: { status: "missing" } };
    for (const invalid of [
      { ...missing, connectionLeaseId: undefined },
      { ...missing, readSequence: 0 },
      { ...missing, readAt: "yesterday" },
      { ...missing, result: { status: "missing", text: "outdated" } },
      {
        ...missing,
        result: { status: "present", text: "é".repeat(agentInstructionsMaxBytes / 2 + 1) },
      },
      { ...missing, result: { status: "unusable", message: "" } },
      { ...missing, result: { status: "unusable", message: "x".repeat(501) } },
    ]) {
      expect(RunnerOperationalMessageSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("exchanges bounded plugin sync frames on the fenced primary connection", () => {
    const request = { ...wireFence, type: "runner.plugins.sync-request" } as const;
    expect(RunnerToHostMessageSchema.parse(request)).toEqual(request);
    expect(RunnerOperationalMessageSchema.parse(request)).toEqual(request);
    expect(
      RunnerToHostMessageSchema.safeParse({ ...request, connectionLeaseId: undefined }).success,
    ).toBe(false);

    const plugin = { digest: "a".repeat(64), name: "example", pluginId: "plugin-1" };
    const versions = Array.from({ length: 128 }, (_, index) => ({
      ...plugin,
      pluginId: `plugin-${index + 1}`,
    }));
    const sync = {
      ...wireFence,
      manifestId: randomUUID(),
      chunkIndex: 0,
      chunkCount: 1,
      token: "plugin-sync-token",
      tokenExpiresAt: "2026-12-06T12:00:00Z",
      type: "host.plugins.sync",
      versions,
    } as const;
    expect(HostToRunnerMessageSchema.parse(sync)).toEqual(sync);
    expect(HostToRunnerMessageSchema.parse({ ...sync, versions: [] }).type).toBe(
      "host.plugins.sync",
    );
    for (const invalid of [
      { connectionId: undefined },
      { manifestId: undefined },
      { chunkIndex: 1 },
      { chunkCount: 0 },
      { runId: createId("run") },
      { token: "" },
      { token: "x".repeat(4_097) },
      { tokenExpiresAt: "tomorrow" },
      { versions: [...versions, plugin] },
      { versions: [{ ...plugin, digest: "invalid" }] },
    ]) {
      expect(HostToRunnerMessageSchema.safeParse({ ...sync, ...invalid }).success).toBe(false);
    }
  });

  it("renews the Run credential as a single token", () => {
    const frame = {
      ...wireFence,
      requestId: "refresh-1",
      result: { credentials: { run: "renewed-run-token" }, status: "issued" },
      runId: createId("run"),
      type: "host.grants.credentials",
    } as const;
    expect(HostToRunnerMessageSchema.parse(frame)).toEqual(frame);
    for (const credentials of [
      {},
      { run: "" },
      { agentTools: "tools-token", attachments: "attachment-token" },
      { ...frame.result.credentials, plugins: "plugin-token" },
    ]) {
      expect(
        HostToRunnerMessageSchema.safeParse({ ...frame, result: { ...frame.result, credentials } })
          .success,
      ).toBe(false);
    }
  });

  it("carries a bounded inventory of ready attachments", () => {
    expect(runAttachmentInventoryMaxEntries).toBe(100);
    const attachment = {
      createdAt: "2026-12-06T12:00:00Z",
      expiresAt: "2026-12-07T12:00:00Z",
      height: null,
      id: createId("attachment"),
      kind: "file",
      mediaType: "text/plain",
      messageId: createId("message"),
      name: "notes.txt",
      sha256: "a".repeat(64),
      sizeBytes: 12,
      state: "ready",
      threadId: createId("thread"),
      uploaderId: createId("user"),
      width: null,
    } as const;
    const inventory = Array.from({ length: runAttachmentInventoryMaxEntries }, () => ({
      ...attachment,
      id: createId("attachment"),
    }));
    const plan = { inventory, complete: false };
    expect(RunAttachmentPlanSchema.parse(plan)).toEqual(plan);
    expect(RunAttachmentPlanSchema.parse({ inventory: [], complete: true })).toEqual({
      inventory: [],
      complete: true,
    });
    for (const invalid of [
      { inventory: [...inventory, attachment] },
      { inventory: [{ ...attachment, state: "uploading" }] },
      { complete: undefined },
      { token: "attachment-token" },
    ]) {
      expect(RunAttachmentPlanSchema.safeParse({ ...plan, ...invalid }).success).toBe(false);
    }
  });

  it("lets a browser-only Runner exist without a work location", () => {
    const descriptor = RunnerDescriptorSchema.parse({
      bootId: `rbt_${randomUUID()}`,
      capabilities: [],
      modules: { browser: { wireVersion: 2, runtimeId: "chromium" } },
      name: "Hosted browser",
      runnerId: createId("runner"),
      runnerKind: "managed",
      runtimeVersion: "test",
    });
    expect(runnerEnvironmentIds(descriptor)).toEqual([]);
    expect(advertisedRunnerModules(descriptor.modules)).toEqual(["browser"]);
    for (const browser of [
      { runtimeId: "chromium" },
      { wireVersion: 2, runtimeId: "chromium" },
      { wireVersion: 3, runtimeId: "chromium" },
    ]) {
      expect(
        RunnerDescriptorSchema.parse({ ...descriptor, modules: { browser } }).modules.browser,
      ).toEqual(browser);
    }
    for (const wireVersion of [0, -1, 1.5]) {
      expect(
        RunnerDescriptorSchema.safeParse({
          ...descriptor,
          modules: { browser: { wireVersion, runtimeId: "chromium" } },
        }).success,
      ).toBe(false);
    }
  });

  it("rejects unknown fields at trust boundaries", () => {
    expect(() =>
      RunnerToHostMessageSchema.parse({
        type: "runner.heartbeat",
        activeRunIds: [],
        sentAt: new Date().toISOString(),
        surprise: true,
      }),
    ).toThrow();
  });

  it("keeps viewer subscriptions separate from bounded session viewport commands", () => {
    expect(
      BrowserClientMessageSchema.safeParse({
        type: "stream.subscribe",
      }).success,
    ).toBe(true);
    // Pictures travel only over the media link: the control socket names no picture options.
    for (const legacy of [
      { type: "stream.subscribe", surfaceId: "page-1", frames: false },
      { type: "stream.subscribe", surfaceId: "page-1", frameWindow: 1 },
      { type: "stream.subscribe", surfaceId: "page-1", captureRegion: true },
      { type: "stream.subscribe", surfaceId: "page-1", video: "h264" },
      { type: "stream.ack", surfaceId: "page-1", token: randomUUID() },
      { type: "stream.demand", surfaceId: "page-1", density: 1 },
      { type: "stream.keyframe", surfaceId: "page-1" },
      { type: "stream.consumed", surfaceId: "page-1", frameId: 1 },
    ])
      expect(BrowserClientMessageSchema.safeParse(legacy).success).toBe(false);
    expect(
      BrowserClientMessageSchema.parse({
        height: 900,
        surfaceId: "page-1",
        type: "viewport.set",
        width: 1_440,
      }),
    ).toEqual({ height: 900, surfaceId: "page-1", type: "viewport.set", width: 1_440 });
    for (const invalid of [
      { height: 900, width: 1_440 },
      { height: 900.5, surfaceId: "page-1", width: 1_440 },
      { height: 4_320, surfaceId: "page-1", width: 7_680 },
      { devicePixelRatio: 2, height: 900, surfaceId: "page-1", width: 1_440 },
    ]) {
      expect(
        BrowserClientMessageSchema.safeParse({
          ...invalid,
          type: "viewport.set",
        }).success,
      ).toBe(false);
    }
    expect(
      BrowserClientMessageSchema.safeParse({
        devicePixelRatio: 2,
        height: 600,
        type: "stream.resize",
        width: 800,
      }).success,
    ).toBe(false);
    expect(
      BrowserClientMessageSchema.safeParse({
        action: "down",
        button: "left",
        surfaceId: "page-1",
        type: "input.pointer",
        x: 0.5,
        y: 0.5,
      }).success,
    ).toBe(false);
    expect(
      BrowserClientMessageSchema.parse({
        action: "down",
        button: "left",
        surfaceId: "page-1",
        type: "input.pointer",
        viewportHeight: 900,
        viewportWidth: 1_440,
        x: 0.5,
        y: 0.5,
      }),
    ).toMatchObject({ viewportHeight: 900, viewportWidth: 1_440 });
    expect(
      BrowserClientMessageSchema.safeParse({
        deltaX: 0,
        deltaY: 100,
        surfaceId: "page-1",
        type: "input.wheel",
        viewportHeight: 900,
        viewportWidth: 20_000,
        x: 0.5,
        y: 0.5,
      }).success,
    ).toBe(false);
  });

  it("requires one ready browser snapshot before terminal lifecycle events", () => {
    const snapshot = {
      access: "read-write",
      dialog: null,
      sessionId: `bsn_${randomUUID()}`,
      state: "ready",
      surfaces: [],
      type: "browser.snapshot",
    } as const;
    expect(BrowserServerMessageSchema.parse(snapshot)).toEqual(snapshot);
    expect(BrowserServerMessageSchema.safeParse({ ...snapshot, state: "starting" }).success).toBe(
      false,
    );
    expect(
      BrowserServerMessageSchema.safeParse({
        state: "ready",
        type: "browser.status",
      }).success,
    ).toBe(false);
    expect(
      BrowserServerMessageSchema.safeParse({
        state: "closing",
        type: "browser.status",
      }).success,
    ).toBe(true);
    const surface = {
      active: true,
      id: `surface_${randomUUID()}`,
      title: "Example",
      url: "https://example.com/",
    } as const;
    expect(
      BrowserServerMessageSchema.safeParse({ ...snapshot, surfaces: [surface, surface] }).success,
    ).toBe(false);
    expect(
      BrowserServerMessageSchema.safeParse({
        ...snapshot,
        surfaces: [{ ...surface, active: false }],
      }).success,
    ).toBe(false);
    expect(
      BrowserServerMessageSchema.safeParse({
        ...snapshot,
        surfaces: [surface, { ...surface, id: `surface_${randomUUID()}` }],
      }).success,
    ).toBe(false);
    const dialog = { id: randomUUID(), message: "Continue?", type: "confirm" } as const;
    expect(
      BrowserServerMessageSchema.safeParse({
        ...snapshot,
        dialog: { ...dialog, surfaceId: surface.id },
        surfaces: [surface],
      }).success,
    ).toBe(true);
    expect(
      BrowserServerMessageSchema.safeParse({
        ...snapshot,
        dialog: { ...dialog, surfaceId: "surface_missing" },
        surfaces: [surface],
      }).success,
    ).toBe(false);
  });

  it("keeps raw CDP commands and responses correlated and bounded", () => {
    const requestId = "00000000-0000-4000-8000-000000000301";
    expect(
      BrowserClientMessageSchema.parse({
        command: { method: "Browser.getVersion" },
        requestId,
        type: "cdp.command",
      }),
    ).toMatchObject({ requestId, type: "cdp.command" });
    expect(
      BrowserServerMessageSchema.parse({
        requestId,
        result: { product: "Chrome/151" },
        type: "cdp.result",
      }),
    ).toMatchObject({ requestId, type: "cdp.result" });
    expect(
      BrowserServerMessageSchema.parse({
        event: {
          method: "Page.loadEventFired",
          parameters: { timestamp: 1 },
          sequence: 1,
        },
        type: "cdp.event",
      }),
    ).toMatchObject({ type: "cdp.event" });
  });

  it("parses bounded watch reconciliation and status messages", () => {
    const activationId = createId("triggerWatchActivation");
    const environmentId = createId("environment");

    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const command = {
      commandId: createId("command"),
      correlationId: createId("command"),
      desired: [
        {
          activationId,
          workspace: {
            kind: "agent-home",
            folder: { computerId: createId("runner"), path: "/tmp/home" },
          },
          anchorThreadId: createId("thread"),
          capabilities: {
            browserCdp: null,
            mcp: { expiresAt, token: "control-token" },
          },
          executionGeneration: 2,
          revisionId: createId("triggerRevision"),
          triggerId: createId("trigger"),
        },
      ],
      environmentId,
      reconcileGeneration: 7,
      type: "watch.reconcile",
    } as const;
    expect(RunnerCommandSchema.parse(command)).toEqual(command);
    expect(
      RunnerCommandSchema.safeParse({
        ...command,
        desired: command.desired.map(({ ...item }) => ({ ...item, program: "inline" })),
      }).success,
    ).toBe(false);

    const status = {
      ...wireFence,
      activationId,
      executionGeneration: 2,
      healthySince: new Date().toISOString(),
      lastError: null,
      lastExitCode: null,
      observed: "running",
      restartCount: 0,
      stderrTail: "",
      stdoutTail: "ready\n",
      type: "runner.watch-status",
    } as const;
    expect(RunnerToHostMessageSchema.parse(status)).toEqual(status);
    expect(
      RunnerToHostMessageSchema.safeParse({
        ...status,
        stdoutTail: "x".repeat(16 * 1_024 + 1),
      }).success,
    ).toBe(false);
  });

  it("carries token-only trigger capabilities and renews watch capabilities with their expiry", () => {
    const trigger = { token: "trigger-token" };
    const url = "https://host.test/mcp";
    expect(TriggerCapabilityPlanSchema.parse(trigger)).toEqual(trigger);
    expect(TriggerCapabilityPlanSchema.safeParse({ ...trigger, url }).success).toBe(false);

    const renewed = {
      ...wireFence,
      browserCdp: null,
      mcp: { token: "watch-token", expiresAt: "2026-12-06T12:00:00Z" },
      requestId: "renew-1",
      type: "host.proxy-token.renewed",
    } as const;
    expect(HostToRunnerMessageSchema.parse(renewed)).toEqual(renewed);
    for (const mcp of [{ ...renewed.mcp, url }, { token: renewed.mcp.token }]) {
      expect(HostToRunnerMessageSchema.safeParse({ ...renewed, mcp }).success).toBe(false);
    }
  });

  it("carries a token for the computer plugin package source", () => {
    const frame = {
      ...wireFence,
      auxiliaryStreamId: `rax_${randomUUID()}`,
      launch: { headers: {}, type: "streamable-http", url: "http://127.0.0.1:8042/mcp" },
      module: "integrations",
      serverId: `isv_${randomUUID()}`,
      sessionId: randomUUID(),
      type: "host.integrations.mcp.open",
    } as const;
    expect(HostIntegrationsMcpOpenSchema.parse(frame)).toEqual(frame);
    const message = { ...frame, packageSource: { token: "package-token" } };
    expect(HostIntegrationsMcpOpenSchema.parse(message)).toEqual(message);
    expect(
      HostIntegrationsMcpOpenSchema.safeParse({
        ...message,
        packageSource: { ...message.packageSource, url: "https://host.test/packages" },
      }).success,
    ).toBe(false);
  });

  it("fits a largest practical current message and bounded history in one Runner frame", () => {
    const threadId = createId("thread");

    const history: Message[] = [
      {
        author: {
          displayName: "User",
          kind: "human",
          principalId: "principal:test",
        },
        content: [{ text: "h".repeat(240 * 1_024), type: "text" }],
        createdAt: new Date().toISOString(),
        id: createId("message"),
        kind: "input",
        runId: createId("run"),
        sequence: "0" as Message["sequence"],
        threadId,
      },
    ];
    const base = {
      commandId: createId("command"),
      context: {
        personalContext: true,
        personLineage: true,
        accessMode: "full-access",
        assignment: null,
        taskPurpose: "task",
        threadState: { previousAssignment: null, previousRun: null },
        attachments: { inventory: [], complete: true },
        agentTools: {
          tools: ["opensteer_task_read", "opensteer_task_send"],
          toolsRevision: "test-tools-v1",
          instructions: "Host Opensteer instructions",
          skills: ["opensteer:plugins"],
        },
        runToken: "run-token",
        plugins: { versions: [] },
        bindingGeneration: 1,
        executionLeaseMs: 90_000,
        environmentId: createId("environment"),
        harness: {
          config: {},
          driverKind: "native",
          name: "Native",
          runtimeRevision: 1,
          sourceId: "native",
          stateKind: "isolated",
        },
        harnessInstanceId: createId("harnessInstance"),
        history,
        historyWindow: {
          byteCount: new TextEncoder().encode(JSON.stringify(history)).byteLength,
          hasEarlier: true,
          itemCount: 1,
        },
        modelSelection: {
          modelId: "gpt-5.6-sol",
          options: { effort: "low" },
          providerId: "openai",
        },
        machineAccess: { callerMachineName: "Alex's Mac", machines: [], omittedMachines: 0 },
        initialContext: null,
        providerSessionId: createId("providerSession"),
        providerSessionReference: null,
        providerSessionStateLayout: "session",
        requestedBy: createId("user"),
        runId: createId("run"),
        threadId,
      },
      correlationId: createId("command"),
      environmentId: createId("environment"),
      inputs: [
        {
          author: {
            displayName: "User",
            kind: "human",
            principalId: "principal:test",
          },
          content: [{ text: "c".repeat(240 * 1_024), type: "text" }],
          createdAt: new Date().toISOString(),
          kind: "input",
          messageId: createId("message"),
        },
      ],
      reports: { messages: [], omittedCount: 0, throughSequence: null },
      type: "run.execute" as const,
      workspace: {
        kind: "agent-home" as const,
        folder: { computerId: createId("runner"), path: "/tmp/agent-home" },
      },
    };

    const parsed = RunnerCommandSchema.safeParse(base);
    expect(parsed.success, parsed.success ? undefined : JSON.stringify(parsed.error.issues)).toBe(
      true,
    );
    // Away from the Agent home computer, the Home's AGENTS.md text travels with the Run, bounded.
    for (const instructions of [null, "Home rules", "x".repeat(agentInstructionsMaxBytes)])
      expect(
        RunnerCommandSchema.safeParse({ ...base, workspace: { kind: "away", instructions } })
          .success,
      ).toBe(true);
    expect(
      RunnerCommandSchema.safeParse({
        ...base,
        workspace: { kind: "away", instructions: "x".repeat(agentInstructionsMaxBytes + 1) },
      }).success,
    ).toBe(false);
    // The bound is UTF-8 bytes, not UTF-16 code units: "é" is one unit and two bytes.
    expect(
      RunnerCommandSchema.safeParse({
        ...base,
        workspace: { kind: "away", instructions: "é".repeat(agentInstructionsMaxBytes / 2) },
      }).success,
    ).toBe(true);
    expect(
      RunnerCommandSchema.safeParse({
        ...base,
        workspace: { kind: "away", instructions: "é".repeat(agentInstructionsMaxBytes / 2 + 1) },
      }).success,
    ).toBe(false);
    expect(
      RunnerCommandSchema.safeParse({
        ...base,
        workspace: { kind: "away", instructions: null, folder: base.workspace.folder },
      }).success,
    ).toBe(false);
    expect(RunnerCommandSchema.safeParse({ ...base, inputs: [] }).success).toBe(false);
    for (const staleContext of [
      { runToken: undefined },
      { runToken: "" },
      { runToken: "x".repeat(4_097) },
      { agentTools: { ...base.context.agentTools, token: "agent-token" } },
      { agentTools: { ...base.context.agentTools, url: "https://host.example.test/mcp" } },
      { plugins: { ...base.context.plugins, token: "plugin-token" } },
      { plugins: { ...base.context.plugins, url: "https://host.example.test/plugins" } },
      { attachments: { token: "attachment-token" } },
      { browserCdp: { url: "https://host.example.test/internal/v1/browser-cdp" } },
      { egress: {} },
      { agentControl: { token: "agent-token", url: "https://host.example.test/mcp" } },
    ]) {
      expect(
        RunnerCommandSchema.safeParse({ ...base, context: { ...base.context, ...staleContext } })
          .success,
      ).toBe(false);
    }
    expect(
      RunnerCommandSchema.safeParse({
        ...base,
        inputs: [base.inputs[0], base.inputs[0]],
      }).success,
    ).toBe(false);
    expect(
      RunnerCommandSchema.safeParse({
        ...base,
        inputs: [{ ...base.inputs[0], kind: "assistant" }],
      }).success,
    ).toBe(false);
    const agentAuthor = {
      displayName: "Research agent",
      kind: "agent" as const,
      runId: createId("run"),
      threadId: createId("thread"),
    };
    expect(
      RunnerCommandSchema.safeParse({
        ...base,
        reports: {
          messages: [{ ...base.inputs[0], author: agentAuthor, kind: "run-result" as const }],
          omittedCount: 1,
          throughSequence: "42",
        },
      }).success,
    ).toBe(true);
    expect(
      RunnerCommandSchema.safeParse({
        ...base,
        reports: { messages: [base.inputs[0]], omittedCount: 0, throughSequence: "42" },
      }).success,
    ).toBe(true);
    for (const invalid of [
      { ...base.inputs[0], kind: "run-result" as const },
      { ...base.inputs[0], author: agentAuthor, kind: "continuation" as const },
      {
        ...base.inputs[0],
        author: { cause: "test", kind: "platform" as const },
        kind: "input" as const,
      },
    ]) {
      expect(RunnerCommandSchema.safeParse({ ...base, inputs: [invalid] }).success).toBe(false);
    }
    expect(
      RunnerCommandSchema.safeParse({
        ...base,
        context: {
          ...base.context,
          harness: { ...base.context.harness, config: { padding: "x".repeat(600 * 1_024) } },
        },
      }).success,
    ).toBe(false);
  });

  it("rejects Host-authored place entries from runners", () => {
    expect(
      PendingAgentEventSchema.safeParse({
        type: "place.entered",
        bindingGeneration: 1,
        emittedAt: new Date().toISOString(),
        environmentId: createId("environment"),
        ordinal: 0,
        runId: createId("run"),
        threadId: createId("thread"),

        data: {
          place: {
            kind: "browser",
            sessionId: "bsn_11111111-1111-4111-8111-111111111111",
            surfaceId: "A",
          },
          title: "Page",
          site: null,
        },
      }).success,
    ).toBe(false);
  });

  it("accepts bounded canonical tool output and rejects provider-native or oversized output", () => {
    const base = {
      bindingGeneration: 1,
      emittedAt: new Date().toISOString(),
      environmentId: createId("environment"),
      ordinal: 0,
      runId: createId("run"),
      threadId: createId("thread"),
      type: "tool.completed" as const,
    };
    expect(
      PendingAgentEventSchema.safeParse({
        ...base,
        data: { callId: "call-1", isError: false, output: { text: "x".repeat(50 * 1_024) } },
      }).success,
    ).toBe(true);
    expect(
      PendingAgentEventSchema.safeParse({
        ...base,
        data: { callId: "call-1", isError: false, output: { text: "x".repeat(50 * 1_024 + 1) } },
      }).success,
    ).toBe(false);
    expect(
      PendingAgentEventSchema.safeParse({
        ...base,
        data: { callId: "call-1", isError: false, output: { stdout: "provider envelope" } },
      }).success,
    ).toBe(false);
  });

  it("rejects duplicate and unbounded Runner harness advertisements", () => {
    const base = {
      challengeId: `rch_${randomUUID()}`,
      descriptor: {
        bootId: `rbt_${randomUUID()}`,
        capabilities: ["filesystem"],
        modules: {
          agents: {
            environmentIds: [createId("environment")],
          },
        },
        name: "Main runner",
        runnerId: createId("runner"),
        runnerKind: "main",
        runtimeVersion: "0.0.0",
      },
      credential: { enrollmentToken: "e".repeat(32), kind: "host-enrollment-token" },
      publicKeyPem: `-----BEGIN PUBLIC KEY-----\n${"a".repeat(64)}\n-----END PUBLIC KEY-----\n`,
      signature: "s".repeat(86),
      proofFormatVersion: 2,
      type: "runner.enroll",
    };
    expect(() =>
      RunnerToHostMessageSchema.parse({
        ...base,
        descriptor: {
          ...base.descriptor,
          modules: {
            agents: {
              ...base.descriptor.modules.agents,
              harnessDrivers: [
                {
                  accessModes: [...ThreadAccessModeSchema.options],
                  driverKind: "native",
                  readiness: "configured",
                  sources: harnessSources("native", "Native"),
                },
                {
                  accessModes: [...ThreadAccessModeSchema.options],
                  driverKind: "native",
                  readiness: "runtime-check",
                  sources: harnessSources("native", "Native"),
                },
              ],
            },
          },
        },
      }),
    ).toThrow(/advertised more than once/);
    expect(() =>
      RunnerToHostMessageSchema.parse({
        ...base,
        descriptor: {
          ...base.descriptor,
          modules: {
            agents: {
              ...base.descriptor.modules.agents,
              harnessDrivers: Array.from({ length: 101 }, (_, index) => ({
                accessModes: [...ThreadAccessModeSchema.options],
                driverKind: `driver-${index}`,
                readiness: "configured",
                sources: harnessSources("native", "Native"),
              })),
            },
          },
        },
      }),
    ).toThrow();
  });

  it("binds a Browser Session to exactly one immutable identity", () => {
    const profileIdentity = {
      kind: "profile-local",
      initialized: true,
      readyUrl: "https://host.example.test/ready",
      binding: {
        version: 1,
        deploymentId: createId("deployment"),
        profileId: createId("browserProfile"),
        runnerId: createId("runner"),
        storageInstanceId: randomUUID(),
        bindingId: randomUUID(),
        engine: "chromium",
      },
    } as const;
    expect(BrowserAttachTicketIdentitySchema.parse(profileIdentity)).toEqual(profileIdentity);
    expect(BrowserAttachTicketIdentitySchema.parse({ kind: "fresh" })).toEqual({ kind: "fresh" });
    for (const invalid of [
      { ...profileIdentity, kind: "fresh" },
      { kind: "fresh", profileId: createId("browserProfile") },
      { ...profileIdentity, profileLeaseToken: "a".repeat(42) },
      { kind: "profile", profileId: createId("browserProfile") },
      {},
    ]) {
      expect(BrowserAttachTicketIdentitySchema.safeParse(invalid).success).toBe(false);
    }

    const claims = {
      operationExpiresAt: new Date(Date.now() + 18_000).toISOString(),
      remainingBudgetMs: 18_000,
      wireVersion: 2,
      access: "read-write",
      audience: "opensteer-browser-runtime",
      creationOrigin: "person",
      expiresAt: new Date().toISOString(),
      identity: { kind: "fresh" },
      issuedAt: new Date().toISOString(),
      nonce: "n".repeat(16),
      runtimeId: "hosted-browser-1",
      sessionId: `bsn_${randomUUID()}`,
      subject: "usr_browser-subject",
    } as const;
    expect(BrowserAttachTicketClaimsSchema.parse(claims)).toEqual(claims);
    expect(
      BrowserAttachTicketClaimsSchema.safeParse({
        ...claims,
        identity: undefined,
        profileId: createId("browserProfile"),
      }).success,
    ).toBe(false);
  });

  it("names a fresh Browser Session by the absence of a profile", () => {
    const session = {
      access: "read-write",
      createdAt: new Date().toISOString(),
      id: `bsn_${randomUUID()}`,
      origin: "agent",
      placement: { kind: "runner", runnerId: createId("runner") },
      profileId: null,
      runtimeId: "hosted-browser-1",
      state: "ready",
      updatedAt: new Date().toISOString(),
    } as const;
    expect(HostedBrowserSessionSchema.parse(session)).toEqual(session);
    const summary = {
      ...session,
      activeAttachmentCount: 0,
      attached: true,
      profileName: null,
    } as const;
    expect(AgentBrowserSessionSummarySchema.parse(summary)).toEqual(summary);
    expect(
      AgentBrowserSessionSummarySchema.safeParse({ ...summary, profileName: "" }).success,
    ).toBe(false);
  });

  it("requires an explicit identity when a task opens a Browser Session", () => {
    const runnerId = createId("runner");
    expect(
      StartHostedBrowserBodySchema.parse({
        fresh: true,
        placement: { kind: "runner", runnerId },
      }),
    ).toEqual({ fresh: true, placement: { kind: "runner", runnerId }, reuseExisting: false });
    const profileId = createId("browserProfile");
    expect(StartHostedBrowserBodySchema.parse({ profileId })).toEqual({
      profileId,
      reuseExisting: false,
    });
    for (const invalid of [
      {},
      { profileId, fresh: true },
      { fresh: false },
      { placement: { kind: "runner", runnerId } },
    ]) {
      expect(StartHostedBrowserBodySchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("validates unified navigation error, residency, security, history, and goToHistory contracts", () => {
    const baseRecord = {
      id: "page-1",
      state: "live" as const,
      title: "Example",
      url: "https://example.com/",
      icon: null,
      order: 0,
      openerId: null,
      documentId: "doc-1",
      geometryRevision: 1,
      loading: false,
      navigationFailed: true,
      pendingUrl: null,
      progress: 1,
      navigationError: {
        kind: "dns" as const,
        code: "ERR_NAME_NOT_RESOLVED",
        failedUrl: "https://missing.example/",
        detail: "Host not found",
      },
      residency: "live" as const,
      security: "error" as const,
      history: {
        index: 1,
        entries: [
          { index: 0, url: "https://start.example/", title: "Start" },
          { index: 1, url: "https://example.com/", title: "Example" },
        ],
      },
      canGoBack: true,
      canGoForward: false,
      sizedByAgent: false,
    };
    expect(BrowserTabRecordSchema.parse(baseRecord).navigationError?.kind).toBe("dns");
    expect(
      BrowserTabRecordSchema.safeParse({ ...baseRecord, navigationFailed: false }).success,
    ).toBe(false);

    const viewerSurface = {
      id: "page-1",
      state: "live" as const,
      title: "Example",
      url: "https://example.com/",
      favicon: null,
      documentId: "doc-1",
      geometryRevision: 1,
      loading: true,
      navigationFailed: false,
      pendingUrl: "https://next.example/",
      progress: 0.4,
      navigationError: null,
      residency: "starting" as const,
      security: "https" as const,
      canGoBack: false,
      canGoForward: false,
      sizedByAgent: false,
    };
    expect(BrowserViewerSurfaceSchema.parse(viewerSurface).pendingUrl).toBe(
      "https://next.example/",
    );
    expect(
      BrowserViewerSurfaceSchema.safeParse({
        ...viewerSurface,
        navigationFailed: false,
        navigationError: baseRecord.navigationError,
      }).success,
    ).toBe(false);

    // Bounded history (max 50 entries)
    expect(
      BrowserTabRecordSchema.safeParse({
        ...baseRecord,
        history: {
          index: 0,
          entries: Array.from({ length: browserHistoryMenuMaxEntries + 1 }, (_, index) => ({
            index,
            url: `https://example.com/${index}`,
            title: `Page ${index}`,
          })),
        },
      }).success,
    ).toBe(false);

    expect(
      BrowserSurfaceSchema.safeParse({
        id: "page-1",
        active: true,
        title: "Err",
        url: "https://bad.example/",
        navigationFailed: false,
        navigationError: baseRecord.navigationError,
      }).success,
    ).toBe(false);

    expect(BrowserClientMessageSchema.parse({ type: "navigation.goToHistory", index: 2 })).toEqual({
      type: "navigation.goToHistory",
      index: 2,
    });
    expect(
      TargetedBrowserClientMessageSchema.parse({
        type: "navigation.goToHistory",
        surfaceId: "page-1",
        index: 0,
      }),
    ).toEqual({ type: "navigation.goToHistory", surfaceId: "page-1", index: 0 });
    expect(
      BrowserClientMessageSchema.safeParse({ type: "navigation.goToHistory", index: -1 }).success,
    ).toBe(false);

    const runnerId = createId("runner");
    const tabId = `bsf_${randomUUID()}`;
    expect(
      TabCommandSchema.parse({
        type: "tab.registerLocal",
        idempotencyKey: "k-reg",
        runnerId,
        tabId,
        profileId: null,
        guestContextId: "guest-ctx-1",
        url: "https://example.com/",
        title: "Example",
        residency: "live",
      }),
    ).toMatchObject({ type: "tab.registerLocal", tabId, profileId: null });
    expect(
      TabCommandSchema.parse({
        type: "tab.syncLocal",
        idempotencyKey: "k-sync",
        runnerId,
        tabs: [
          {
            tabId,
            profileId: null,
            url: "https://example.com/",
            title: "Example",
            progress: 0.75,
          },
        ],
        closedTabIds: [`bsf_${randomUUID()}`],
      }),
    ).toMatchObject({ type: "tab.syncLocal", runnerId });
  });
});

/** One minimal first-party source, shaped exactly as a driver declares it. */
function harnessSources(sourceId: string, label: string) {
  return [
    {
      fields: [],
      kind: "first-party",
      label,
      quota: "none",
      sourceId,
      stateKinds: ["ambient", "isolated"],
    },
  ];
}
