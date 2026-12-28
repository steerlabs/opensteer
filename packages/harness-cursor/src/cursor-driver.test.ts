import { createHash } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { InteractionUpdate, ModelListItem } from "@cursor/sdk";
import {
  ModelIdSchema,
  ModelProviderIdSchema,
  ModelSelectionSchema,
  OpensteerError,
  attachmentImageMaxPixels,
  attachmentMaxBytes,
  createId,
  harnessUsageLimitFailureCode,
  type ModelSelection,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  Deferred,
  HarnessSteerDeliveryUnknownError,
  type HarnessEvent,
  type HarnessInput,
  type HarnessInspectionContext,
  type HarnessRunInput,
  type HarnessSession,
  type HarnessSessionContext,
} from "@opensteer/harness";
import { afterEach, describe, expect, it } from "vitest";
import {
  CursorHarnessDriver,
  cursorAuthenticationFailureCode,
  cursorRuntimeAgentPolicy,
  type CursorHarnessDependencies,
} from "./cursor-driver.js";
import {
  CursorSdkProcessRunner,
  CursorSdkWorkerProcess,
  type CursorSdkRunner,
  type CursorSdkSessionHandle,
} from "./cursor-sdk-client.js";
import {
  CursorAgentSdkRunnerError,
  CursorTransportFailure,
  blockedInlineMcpServers,
  deserializeWorkerError,
  serializeWorkerError,
  tagCursorSdkError,
} from "./cursor-sdk-worker-protocol.js";
import {
  CursorSdkCatalogError,
  createHttpCursorSdkCatalogClient,
  cursorContextWindowTokens,
  cursorModelDescriptorsFromSdk,
  cursorSdkModelSelection,
  defaultCursorApiEndpoint,
  parseCursorUsageResponse,
  readCursorWorkspaceMcpServers,
  sniffImageMimeType,
  type CursorSdkCatalogClient,
} from "./model-catalog.js";

const sampleSdkModels: readonly ModelListItem[] = [
  {
    aliases: ["default"],
    description: "Automatic model selection",
    displayName: "Auto",
    id: "auto",
    variants: [{ displayName: "Default", isDefault: true, params: [] }],
  },
  {
    aliases: ["opus-4-6"],
    displayName: "Claude Opus 4.6",
    id: "claude-4.6-opus",
    parameters: [
      {
        displayName: "Fast",
        id: "fast",
        values: [
          { displayName: "Standard", value: "false" },
          { displayName: "Fast", value: "true" },
        ],
      },
      {
        displayName: "Reasoning",
        id: "effort",
        values: [
          { displayName: "Medium", value: "medium" },
          { displayName: "High", value: "high" },
          { displayName: "Max", value: "max" },
        ],
      },
      {
        displayName: "Context",
        id: "context",
        values: [
          { displayName: "200K", value: "200k" },
          { displayName: "1M", value: "1m" },
        ],
      },
    ],
    variants: [
      {
        displayName: "Default",
        isDefault: true,
        params: [
          { id: "effort", value: "medium" },
          { id: "context", value: "200k" },
          { id: "fast", value: "false" },
        ],
      },
      {
        displayName: "Max Mode",
        isMaxMode: true,
        params: [
          { id: "effort", value: "max" },
          { id: "context", value: "1m" },
          { id: "fast", value: "false" },
        ],
      },
    ],
  },
  {
    displayName: "Composer 2.5",
    id: "composer-2.5",
    variants: [{ displayName: "Default", params: [] }],
  },
];

function createSelection(
  modelId: string,
  options: Record<string, string | boolean | number> = {},
  nativeModelId?: string,
): ModelSelection {
  return {
    modelId: ModelIdSchema.parse(modelId),
    ...(nativeModelId ? { nativeModelId } : {}),
    options,
    providerId: ModelProviderIdSchema.parse("anthropic"),
  };
}

function makeInspectionContext(
  root: string,
  overrides: Partial<HarnessInspectionContext> = {},
): HarnessInspectionContext {
  const providerHome = join(root, "profile-home");
  return {
    config: {},
    environment: { HOME: join(root, "ambient-home") },
    providerState: {
      continuationKey: "cont-cursor-test",
      kind: "isolated",
      privateStateRoot: root,
      providerHomeDirectory: providerHome,
      store: { directory: join(root, "store"), id: "store-cursor" },
    },
    signal: new AbortController().signal,
    sourceId: "cursor",
    workingDirectory: root,
    ...overrides,
  };
}

function makeTextInput(text: string): HarnessInput {
  return {
    author: { displayName: "Tim", kind: "human", principalId: "user-1" },
    content: [{ text, type: "text" }],
    createdAt: "2026-12-19T12:00:00.000Z",
    kind: "input",
    messageId: createId("message"),
  };
}

function makeSessionContext(
  root: string,
  overrides: Partial<HarnessSessionContext> = {},
): HarnessSessionContext {
  const workspace = join(root, "workspace");
  const providerHome = join(root, "profile-home");
  return {
    accessMode: "auto",
    agentTools: {
      instructions: "Use Opensteer tools when needed.",
      skills: [],
      token: "os_secret_test_token",
      tools: ["opensteer_task_read", "browser_use"],
      toolsRevision: "rev-1",
      url: "http://127.0.0.1:43123/mcp",
    },
    commandEnvironment: {},
    environment: {
      CURSOR_API_KEY: "key_test_cursor",
      HOME: join(root, "ambient-home"),
    },
    environmentId: createId("environment"),
    harnessInstanceId: createId("harnessInstance"),
    history: [],
    historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
    instructions: "Be concise.",
    machineAccessNotice: "No remote machines connected.",
    modelSelection: createSelection("claude-opus-4-6", { effort: "high" }, "claude-4.6-opus"),
    personalContext: true,
    personLineage: true,
    platformGuide: "Opensteer runtime guide.",
    protocolLogDirectory: join(root, "protocol-logs"),
    providerState: {
      continuationKey: "cont-cursor-test",
      kind: "isolated",
      privateStateRoot: root,
      providerHomeDirectory: providerHome,
      store: { directory: join(root, "store"), id: "store-cursor" },
    },
    signal: new AbortController().signal,
    skills: undefined,
    threadId: createId("thread"),
    threadStateDirectory: join(root, "thread-state"),
    workspacePath: workspace,
    wrapProcessLaunch: (launch) => launch,
    writableRoots: [workspace],
    ...overrides,
  };
}

function makeRunInput(text: string, overrides: Partial<HarnessRunInput> = {}): HarnessRunInput {
  return {
    context: {
      assignment: null,
      startedAt: "2026-12-19T12:00:00.000Z",
      threadState: { previousAssignment: null, previousRun: null },
    },
    environment: { CURSOR_API_KEY: "key_test_cursor" },
    inputs: [makeTextInput(text)],
    reports: { messages: [], omittedCount: 0, throughSequence: null },
    requestedBy: createId("user"),
    runId: createId("run"),
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function collectSessionEvents(
  session: HarnessSession,
  runWork: () => Promise<void>,
): Promise<HarnessEvent[]> {
  const events: HarnessEvent[] = [];
  const reader = (async () => {
    for await (const event of session.events) {
      events.push(event);
    }
  })();
  try {
    await runWork();
  } finally {
    await session.stop();
    await reader;
  }
  return events;
}

function blankPng(width: number, height: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.byteLength);
    const check = Buffer.alloc(4);
    check.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.writeUInt8(8, 8); // Bits per sample; the color type after it is 0, gray.
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.alloc((width + 1) * height))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("cursorRuntimeAgentPolicy", () => {
  it("strips 'project' from settingSources outside full-access and sets autoReview/sandbox correctly", () => {
    const posixCases: ReadonlyArray<
      readonly [
        ThreadAccessMode,
        { autoReview: boolean; includeProjectSettings: boolean; sandboxEnabled: boolean },
      ]
    > = [
      [
        "approval-required",
        { autoReview: true, includeProjectSettings: false, sandboxEnabled: true },
      ],
      ["auto", { autoReview: true, includeProjectSettings: false, sandboxEnabled: true }],
      [
        "auto-accept-edits",
        { autoReview: false, includeProjectSettings: false, sandboxEnabled: true },
      ],
      ["full-access", { autoReview: false, includeProjectSettings: true, sandboxEnabled: false }],
    ];
    for (const [mode, expected] of posixCases) {
      const policy = cursorRuntimeAgentPolicy(mode, "darwin");
      expect(policy).toMatchObject(expected);
      expect(policy.settingSources.includes("project")).toBe(expected.includeProjectSettings);
    }

    // Windows cannot combine sandbox with autoReview; still strips "project".
    const winAuto = cursorRuntimeAgentPolicy("auto", "win32");
    expect(winAuto).toMatchObject({
      autoReview: true,
      includeProjectSettings: false,
      sandboxEnabled: false,
    });
    expect(winAuto.settingSources).not.toContain("project");
  });
});

describe("model catalog & workspace MCP helpers", () => {
  it("maps SDK models with parameter priority, maxMode, canonical IDs, and lab sub-providers", () => {
    const grouped = cursorModelDescriptorsFromSdk(sampleSdkModels, "cursor");
    expect(grouped.models.filter((m) => m.isDefault)).toHaveLength(1);
    expect(grouped.models.find((m) => m.isDefault)?.nativeModelId).toBe("auto");
    const opus = grouped.models.find((m) => m.nativeModelId === "claude-4.6-opus");
    expect(opus).toBeDefined();
    expect(opus?.modelId).toBe("claude-opus-4-6");
    expect(opus?.providerId).toBe("anthropic");
    expect(opus?.acceptsImages).toBe(true);
    expect(opus?.contextWindow).toBe(200_000);
    // Priority order: effort (0) -> context (1) -> fast (2)
    expect(opus?.options.map((o) => o.id)).toEqual(["effort", "context", "fast"]);
    expect(grouped.subProviders.map((s) => s.id)).toContain("anthropic");

    // Every emitted option id must satisfy Opensteer's ModelSelectionSchema contract.
    for (const model of grouped.models) {
      const options = Object.fromEntries(
        model.options.map((option) => [
          option.id,
          option.type === "toggle"
            ? option.defaultValue
            : (option.defaultValue ?? option.values[0]!.value),
        ]),
      );
      expect(() =>
        ModelSelectionSchema.parse({
          modelId: model.modelId,
          nativeModelId: model.nativeModelId,
          options,
          providerId: model.providerId,
        }),
      ).not.toThrow();
    }

    // Auto maps to "default"; maxMode is inferred when matching variants all require maxMode.
    expect(
      cursorSdkModelSelection(createSelection("auto", {}, "auto"), grouped.models, sampleSdkModels),
    ).toEqual({ id: "default" });

    const maxSelection = cursorSdkModelSelection(
      createSelection("claude-opus-4-6", { context: "1m", effort: "max" }, "claude-4.6-opus"),
      grouped.models,
      sampleSdkModels,
    );
    expect(maxSelection).toEqual({
      id: "claude-4.6-opus",
      maxMode: true,
      params: [
        { id: "context", value: "1m" },
        { id: "effort", value: "max" },
        { id: "fast", value: "false" },
      ],
    });
    expect(
      cursorContextWindowTokens(
        createSelection("claude-opus-4-6", { context: "1m" }, "claude-4.6-opus"),
        grouped.models,
      ),
    ).toBe(1_000_000);
  });

  it("keeps Fast off by default even when the SDK default variant enables it, and preserves maxMode on parameterless variants", () => {
    const sdkModels: readonly ModelListItem[] = [
      {
        displayName: "Grok 4.7",
        id: "grok-4.7",
        parameters: [
          {
            displayName: "Fast",
            id: "fast",
            values: [
              { displayName: "Off", value: "false" },
              { displayName: "On", value: "true" },
            ],
          },
        ],
        variants: [
          {
            displayName: "Default",
            isDefault: true,
            params: [{ id: "fast", value: "true" }],
          },
        ],
      },
      {
        displayName: "Kimi K2.7 Code",
        id: "kimi-k2.7-code",
        variants: [{ displayName: "Max", isDefault: true, isMaxMode: true, params: [] }],
      },
    ];
    const grouped = cursorModelDescriptorsFromSdk(sdkModels, "cursor");
    const grok = grouped.models.find((m) => m.nativeModelId === "grok-4.7")!;
    expect(grok.options.find((o) => o.id === "fast")).toMatchObject({
      defaultValue: false,
      id: "fast",
      type: "toggle",
    });
    expect(
      cursorSdkModelSelection(
        createSelection(grok.modelId, { retired: "old", fast: "removed" }, grok.nativeModelId),
        grouped.models,
        sdkModels,
      ),
    ).toEqual({
      id: "grok-4.7",
      params: [{ id: "fast", value: "false" }],
    });
    expect(
      cursorSdkModelSelection(
        createSelection(grok.modelId, { fast: true }, grok.nativeModelId),
        grouped.models,
        sdkModels,
      ),
    ).toEqual({
      id: "grok-4.7",
      params: [{ id: "fast", value: "true" }],
    });

    const kimi = grouped.models.find((m) => m.nativeModelId === "kimi-k2.7-code")!;
    expect(
      cursorSdkModelSelection(
        createSelection(kimi.modelId, {}, kimi.nativeModelId),
        grouped.models,
        sdkModels,
      ),
    ).toEqual({
      id: "kimi-k2.7-code",
      maxMode: true,
    });
  });

  it("preserves reasoning_effort and normalizes future camelCase SDK parameter ids with round-trip mapping", () => {
    const sdkModels: readonly ModelListItem[] = [
      {
        displayName: "Future Model",
        id: "future-model",
        parameters: [
          {
            displayName: "Custom Depth",
            id: "reasoningDepth",
            values: [
              { displayName: "Normal", value: "normal" },
              { displayName: "Deep", value: "deep" },
            ],
          },
          {
            displayName: "Reasoning Effort",
            id: "reasoning_effort",
            values: [{ value: "low" }, { value: "high" }],
          },
        ],
        variants: [
          {
            displayName: "Default",
            isDefault: true,
            params: [
              { id: "reasoning_effort", value: "high" },
              { id: "reasoningDepth", value: "normal" },
            ],
          },
        ],
      },
    ];
    const grouped = cursorModelDescriptorsFromSdk(sdkModels, "cursor");
    const model = grouped.models[0]!;
    expect(model.options.map((o) => o.id)).toEqual(["reasoning_effort", "reasoning-depth"]);
    expect(
      ModelSelectionSchema.parse({
        modelId: model.modelId,
        nativeModelId: model.nativeModelId,
        options: { reasoning_effort: "low", "reasoning-depth": "deep" },
        providerId: model.providerId,
      }),
    ).toBeDefined();
    expect(
      cursorSdkModelSelection(
        createSelection(
          model.modelId,
          { reasoning_effort: "low", "reasoning-depth": "deep" },
          model.nativeModelId,
        ),
        grouped.models,
        sdkModels,
      ),
    ).toEqual({
      id: "future-model",
      params: [
        { id: "reasoning_effort", value: "low" },
        { id: "reasoningDepth", value: "deep" },
      ],
    });
  });

  it("parses usage limits and sniffs image magic bytes", () => {
    const usage = parseCursorUsageResponse(
      {
        billingCycleEnd: Date.UTC(2026, 11, 31),
        planUsage: { apiPercentUsed: 12.4, autoPercentUsed: 48.6, totalPercentUsed: 30 },
      },
      "2026-12-19T12:00:00.000Z",
    );
    expect(usage).toEqual({
      limitReached: false,
      observedAt: "2026-12-19T12:00:00.000Z",
      windows: [
        { label: "Total", resetsAt: "2026-12-31T00:00:00.000Z", usedPercent: 30 },
        { label: "Auto", resetsAt: "2026-12-31T00:00:00.000Z", usedPercent: 49 },
        { label: "API", resetsAt: "2026-12-31T00:00:00.000Z", usedPercent: 12 },
      ],
    });
    expect(
      sniffImageMimeType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    ).toBe("image/png");
    expect(sniffImageMimeType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffImageMimeType(new Uint8Array([0x00, 0x01, 0x02]))).toBeUndefined();
  });

  it("expands JSONC workspace MCP servers and gates project .cursor/mcp.json on includeProject", async () => {
    const root = await mkdtemp(join(tmpdir(), "opensteer-cursor-mcp-"));
    try {
      const workspace = join(root, "repo");
      const home = join(root, "home");
      await mkdir(join(workspace, ".cursor"), { recursive: true });
      await mkdir(join(home, ".cursor"), { recursive: true });
      await writeFile(
        join(workspace, ".cursor", "mcp.json"),
        `{
          // JSONC comment
          "mcpServers": {
            "proj-tool": {
              "command": "node",
              "args": ["\${workspaceFolder}/bin/tool.mjs"],
              "env": { "TOKEN": "\${env:MY_TOKEN}" },
            },
          },
        }`,
      );
      await writeFile(
        join(home, ".cursor", "mcp.json"),
        JSON.stringify({
          mcpServers: {
            "user-tool": { command: "${userHome}/bin/user-mcp" },
          },
        }),
      );

      const restricted = await readCursorWorkspaceMcpServers(
        workspace,
        { HOME: home, MY_TOKEN: "abc" },
        { includeProject: false },
      );
      expect(Object.keys(restricted)).toEqual(["user-tool"]);

      const fullAccess = await readCursorWorkspaceMcpServers(
        workspace,
        { HOME: home, MY_TOKEN: "abc" },
        { includeProject: true },
      );
      expect(fullAccess["proj-tool"]).toEqual({
        args: [join(workspace, "bin/tool.mjs")],
        command: "node",
        cwd: workspace,
        env: { TOKEN: "abc" },
        type: "stdio",
      });
      expect(fullAccess["user-tool"]).toBeDefined();
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});

describe("CursorHarnessDriver inspection, auth, and worker lifecycle", () => {
  const roots: string[] = [];

  afterEach(async () => {
    for (const dir of roots.splice(0)) {
      await rm(dir, { force: true, recursive: true });
    }
  });

  async function makeRoot(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "opensteer-cursor-test-"));
    roots.push(dir);
    await mkdir(join(dir, "workspace"), { recursive: true });
    await mkdir(join(dir, "profile-home"), { recursive: true });
    await mkdir(join(dir, "ambient-home"), { recursive: true });
    return dir;
  }

  it("inspects authentication-required, browser login, api-key login, plan-required, and logout", async () => {
    const root = await makeRoot();
    const catalogClient: CursorSdkCatalogClient = {
      async readCatalog({ apiKey }) {
        if (apiKey === "key_expired") {
          throw new CursorSdkCatalogError({ authenticationFailure: true, status: 401 });
        }
        if (apiKey === "key_free_tier") {
          throw new CursorSdkCatalogError({
            authenticationFailure: false,
            code: "plan_required",
            status: 403,
          });
        }
        return {
          models: sampleSdkModels,
          user: { userEmail: "tim@example.test" },
        };
      },
      async readUsageLimits() {
        return {
          limitReached: false,
          observedAt: "2026-12-19T12:00:00.000Z",
          windows: [{ label: "Total", resetsAt: null, usedPercent: 25 }],
        };
      },
    };

    const loginGate = new Deferred<{ apiKey: string; email: string }>();
    const receivedBackendUrls: Array<string | undefined> = [];
    const driver = new CursorHarnessDriver({
      catalogClient,
      login: async ({ backendUrl, onLoginUrl }) => {
        receivedBackendUrls.push(backendUrl);
        onLoginUrl("https://cursor.com/loginDeepControl?uuid=test-uuid");
        return loginGate.promise;
      },
      nodeExecutable: process.execPath,
    });

    const ctx = makeInspectionContext(root);
    const initial = await driver.inspect(ctx);
    expect(initial.status).toBe("authentication-required");
    if (initial.status === "authentication-required") {
      expect(initial.setupMethods?.map((m) => m.methodId)).toEqual(["browser", "api-key"]);
    }

    // Browser OAuth login omits backendUrl when CURSOR_BACKEND_URL is unset so @cursor/sdk
    // polls https://api2.cursor.sh/auth/poll instead of https://api.cursor.com.
    const started = await driver.authenticate(ctx, { methodId: "browser" });
    expect(started.status).toBe("pending");
    if (started.status === "pending") {
      expect(started.challenge).toMatchObject({
        authorizationUrl: "https://cursor.com/loginDeepControl?uuid=test-uuid",
        kind: "browser-code",
      });
      loginGate.resolve({ apiKey: "key_browser_ok", email: "tim@example.test" });
      expect(await started.result).toEqual({ status: "ready" });
    }
    expect(receivedBackendUrls).toEqual([undefined]);
    const storedAfterBrowser = JSON.parse(
      await readFile(join(ctx.providerState.providerHomeDirectory!, "cursor-auth.json"), "utf8"),
    ) as { backendUrl: string };
    expect(storedAfterBrowser.backendUrl).toBe(defaultCursorApiEndpoint);

    // Explicit CURSOR_BACKEND_URL is still forwarded to browser login.
    const customLoginGate = new Deferred<{ apiKey: string; email: string }>();
    const customDriver = new CursorHarnessDriver({
      catalogClient,
      login: async ({ backendUrl, onLoginUrl }) => {
        receivedBackendUrls.push(backendUrl);
        onLoginUrl("https://cursor.example/loginDeepControl?uuid=custom");
        return customLoginGate.promise;
      },
      nodeExecutable: process.execPath,
    });
    const customStarted = await customDriver.authenticate(
      makeInspectionContext(root, {
        environment: { CURSOR_BACKEND_URL: "https://staging.cursor.sh" },
      }),
      { methodId: "browser" },
    );
    expect(customStarted.status).toBe("pending");
    if (customStarted.status === "pending") {
      customLoginGate.resolve({ apiKey: "key_browser_ok", email: "tim@example.test" });
      expect(await customStarted.result).toEqual({ status: "ready" });
    }
    expect(receivedBackendUrls).toEqual([undefined, "https://staging.cursor.sh"]);

    const ready = await driver.inspect(ctx);
    expect(ready.status).toBe("ready");
    if (ready.status === "ready") {
      expect(ready.models.length).toBe(3);
      expect(ready.connections?.[0]).toMatchObject({
        accountLabel: "tim@example.test",
        logoutSupported: true,
        status: "connected",
      });
      expect(ready.connections?.[0]?.usage?.windows[0]?.usedPercent).toBe(25);
      // A signed-in account can be signed in again.
      expect(ready.setupMethods?.map(({ methodId }) => methodId)).toEqual(["browser", "api-key"]);
    }

    // Plan required reports clear unavailable message.
    await driver.logout(ctx, {});
    const planReq = await driver.inspect(
      makeInspectionContext(root, { environment: { CURSOR_API_KEY: "key_free_tier" } }),
    );
    expect(planReq.status).toBe("unavailable");
    if (planReq.status === "unavailable") {
      expect(planReq.detail).toContain("paid plan");
    }

    // API-key setup method validates and stores key.
    const keyFlow = await driver.authenticate(ctx, { methodId: "api-key" });
    expect(keyFlow.status).toBe("pending");
    if (keyFlow.status === "pending") {
      await keyFlow.submit?.("key_manual_valid");
      expect(await keyFlow.result).toEqual({ status: "ready" });
    }
    const readyAfterKey = await driver.inspect(ctx);
    expect(readyAfterKey.status).toBe("ready");
  });

  it("exchanges the Cursor API key for an access token before fetching usage limits", async () => {
    const calls: Array<{ auth: string | null; url: string }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      calls.push({ auth: headers.get("authorization"), url });
      if (url === `${defaultCursorApiEndpoint}/auth/exchange_user_api_key`) {
        return new Response(JSON.stringify({ accessToken: "jwt_exchanged_token" }), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      }
      if (
        url === `${defaultCursorApiEndpoint}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`
      ) {
        return new Response(
          JSON.stringify({
            billingCycleEnd: "1798761600000",
            planUsage: { apiPercentUsed: 12, autoPercentUsed: 4, totalPercentUsed: 18 },
          }),
          { headers: { "content-type": "application/json" }, status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const client = createHttpCursorSdkCatalogClient(fetchMock);
    const usage = await client.readUsageLimits?.({
      apiKey: "key_cursor_user",
      signal: new AbortController().signal,
    });
    expect(calls).toEqual([
      {
        auth: "Bearer key_cursor_user",
        url: `${defaultCursorApiEndpoint}/auth/exchange_user_api_key`,
      },
      {
        auth: "Bearer jwt_exchanged_token",
        url: `${defaultCursorApiEndpoint}/aiserver.v1.DashboardService/GetCurrentPeriodUsage`,
      },
    ]);
    expect(usage?.windows).toEqual([
      { label: "Total", resetsAt: "2027-01-01T00:00:00.000Z", usedPercent: 18 },
      { label: "Auto", resetsAt: "2027-01-01T00:00:00.000Z", usedPercent: 4 },
      { label: "API", resetsAt: "2027-01-01T00:00:00.000Z", usedPercent: 12 },
    ]);

    // Non-default custom endpoints do not exchange API keys.
    const customUsage = await client.readUsageLimits?.({
      apiEndpoint: "https://custom.cursor.example",
      apiKey: "key_cursor_user",
      signal: new AbortController().signal,
    });
    expect(customUsage).toBeUndefined();
    expect(calls).toHaveLength(2);
  });

  it("does not send custom-backend credentials to the default Cursor usage endpoint and preserves existing credentials on cancelled sign-in", async () => {
    const root = await makeRoot();
    const ctx = makeInspectionContext(root);
    const credentialPath = join(ctx.providerState.providerHomeDirectory!, "cursor-auth.json");
    const usageCalls: string[] = [];

    const fetchMock: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/me")) {
        return new Response(JSON.stringify({ userEmail: "staging@example.test" }), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      }
      if (url.endsWith("/v1/models")) {
        return new Response(JSON.stringify({ items: sampleSdkModels }), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      }
      usageCalls.push(url);
      return new Response("unexpected usage call", { status: 500 });
    };

    const lateLoginGate = new Deferred<{ apiKey: string; email: string }>();
    const driver = new CursorHarnessDriver({
      catalogClient: createHttpCursorSdkCatalogClient(fetchMock),
      login: async ({ onLoginUrl }) => {
        onLoginUrl("https://cursor.com/loginDeepControl?uuid=late");
        return lateLoginGate.promise;
      },
      nodeExecutable: process.execPath,
    });

    // Store credentials bound to a custom backend URL.
    await writeFile(
      credentialPath,
      JSON.stringify({
        apiKey: "key_staging_only",
        backendUrl: "https://staging.cursor.sh",
        createdAtMs: Date.now(),
        email: "staging@example.test",
        version: 1,
      }),
      "utf8",
    );

    const inspected = await driver.inspect(ctx);
    expect(inspected.status).toBe("ready");
    expect(usageCalls).toEqual([]);

    // Cancelling a browser re-login before it resolves must not overwrite existing credentials.
    const started = await driver.authenticate(ctx, { methodId: "browser" });
    expect(started.status).toBe("pending");
    if (started.status === "pending") {
      const cancelPromise = started.cancel?.();
      lateLoginGate.resolve({ apiKey: "key_late_overwrite", email: "other@example.test" });
      await cancelPromise;
      expect(await started.result).toEqual({
        detail: "Cursor sign-in was cancelled.",
        status: "failed",
      });
    }
    const stored = JSON.parse(await readFile(credentialPath, "utf8")) as {
      apiKey: string;
      backendUrl: string;
    };
    expect(stored.apiKey).toBe("key_staging_only");
    expect(stored.backendUrl).toBe("https://staging.cursor.sh");

    // Cancelling an API-key replacement while catalog verification is in flight must not
    // overwrite existing credentials, and concurrent submissions are rejected.
    const catalogGate = new Deferred<Awaited<ReturnType<CursorSdkCatalogClient["readCatalog"]>>>();
    let observedAbortSignal: AbortSignal | undefined;
    const apiKeyDriver = new CursorHarnessDriver({
      catalogClient: {
        readCatalog: async ({ signal }) => {
          observedAbortSignal = signal;
          return catalogGate.promise;
        },
      },
      nodeExecutable: process.execPath,
    });
    const keyFlow = await apiKeyDriver.authenticate(ctx, { methodId: "api-key" });
    expect(keyFlow.status).toBe("pending");
    if (keyFlow.status === "pending") {
      const firstSubmit = keyFlow.submit?.("key_replacement_aborted");
      await expect(keyFlow.submit?.("key_concurrent_second")).rejects.toThrow(/no longer pending/u);
      await keyFlow.cancel?.();
      expect(observedAbortSignal?.aborted).toBe(true);
      catalogGate.resolve({
        models: [],
        user: { userEmail: "late@example.test" },
      });
      await firstSubmit;
      expect(await keyFlow.result).toEqual({
        detail: "Cursor API key setup was cancelled.",
        status: "failed",
      });
    }
    const storedAfterKeyCancel = JSON.parse(await readFile(credentialPath, "utf8")) as {
      apiKey: string;
      backendUrl: string;
    };
    expect(storedAfterKeyCancel.apiKey).toBe("key_staging_only");
    expect(storedAfterKeyCancel.backendUrl).toBe("https://staging.cursor.sh");
  });

  it("runs a real NDJSON child worker process for streaming, tools, subagents, steering, compaction, and protocol logging", async () => {
    const root = await makeRoot();
    const fakeWorkerPath = join(root, "fake-cursor-worker.mjs");
    await writeFile(
      fakeWorkerPath,
      `#!/usr/bin/env node
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");

let openCount = 0;
let activeRunWait = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.type === "open") {
    openCount += 1;
    write({ type: "response", id: req.id, ok: true, result: { agentId: req.agentId ?? "agent-ipc-1" } });
    return;
  }
  if (req.type === "send") {
    write({ type: "response", id: req.id, ok: true, result: { runId: "run-ipc-" + req.id, agentId: "agent-ipc-1" } });
    if (req.summarize) {
      write({ type: "delta", sendId: req.id, update: { type: "summary-started" } });
      write({ type: "delta", sendId: req.id, update: { type: "summary-completed", failed: false } });
      write({ type: "runDone", sendId: req.id, ok: true, result: { status: "finished", result: "Compacted." } });
      return;
    }
    write({ type: "delta", sendId: req.id, update: { type: "thinking-delta", text: "Checking repo..." } });
    write({ type: "delta", sendId: req.id, update: { type: "thinking-completed", thinkingDurationMs: 12 } });
    write({
      type: "delta",
      sendId: req.id,
      update: {
        type: "tool-call-started",
        callId: "call-mcp-1",
        modelCallId: "mc-1",
        toolCall: {
          type: "mcp",
          args: { providerIdentifier: "opensteer", toolName: "opensteer_task_read", args: { id: "t1" } },
        },
      },
    });
    write({
      type: "delta",
      sendId: req.id,
      update: {
        type: "tool-call-completed",
        callId: "call-mcp-1",
        modelCallId: "mc-1",
        toolCall: {
          type: "mcp",
          args: { providerIdentifier: "opensteer", toolName: "opensteer_task_read", args: { id: "t1" } },
          result: {
            status: "success",
            value: {
              content: [{ text: { text: "task-ok" } }],
              isError: false,
            },
          },
        },
      },
    });
    write({
      type: "delta",
      sendId: req.id,
      update: {
        type: "tool-call-started",
        callId: "call-task-1",
        modelCallId: "mc-1",
        toolCall: {
          type: "task",
          args: { description: "Inspect tests", prompt: "Check tests", model: "composer-2.5" },
        },
      },
    });
    write({
      type: "delta",
      sendId: req.id,
      update: {
        type: "tool-call-delta",
        callId: "call-task-1",
        modelCallId: "mc-1",
        taskUpdate: { type: "text-delta", text: "Scanning unit tests..." },
      },
    });
    write({
      type: "delta",
      sendId: req.id,
      update: {
        type: "tool-call-completed",
        callId: "call-task-1",
        modelCallId: "mc-1",
        toolCall: {
          type: "task",
          args: { description: "Inspect tests", prompt: "Check tests", model: "composer-2.5" },
          result: {
            status: "success",
            value: {
              conversationSteps: [{ type: "assistantMessage", message: { text: "All tests green." } }],
            },
          },
        },
      },
    });
    for (const [type, result] of [
      ["tool-call-started"],
      [
        "tool-call-completed",
        { status: "success", value: { linesAdded: 1, linesRemoved: 1, diffString: "@@ -1 +1 @@\\n-old\\n+new" } },
      ],
    ])
      write({
        type: "delta",
        sendId: req.id,
        update: {
          type,
          callId: "call-edit-1",
          modelCallId: "mc-1",
          toolCall: { type: "edit", args: { path: "src/a.ts" }, ...(result ? { result } : {}) },
        },
      });
    write({ type: "delta", sendId: req.id, update: { type: "text-delta", text: "Done via real IPC!" } });
    write({
      type: "delta",
      sendId: req.id,
      update: {
        type: "turn-ended",
        usage: { inputTokens: 120, outputTokens: 45, cacheReadTokens: 20, cacheWriteTokens: 10 },
      },
    });
    activeRunWait = req.id;
    setTimeout(() => {
      if (activeRunWait === req.id) {
        activeRunWait = null;
        write({ type: "runDone", sendId: req.id, ok: true, result: { status: "finished", result: "Done via real IPC!" } });
      }
    }, 80);
    return;
  }
  if (req.type === "steer") {
    write({ type: "response", id: req.id, ok: true, result: "complete_delivered" });
    return;
  }
  if (req.type === "readContextUsage") {
    write({ type: "response", id: req.id, ok: true, result: { usedTokens: 2500, maxTokens: 200000 } });
    return;
  }
  if (req.type === "closeSession") {
    write({ type: "response", id: req.id, ok: true, result: null });
    return;
  }
  if (req.type === "close") {
    write({ type: "response", id: req.id, ok: true, result: null });
    process.exit(0);
  }
  if (req.type === "textGenerate") {
    write({ type: "response", id: req.id, ok: true, result: { status: "finished", result: "Generated title" } });
    return;
  }
});
`,
    );
    await chmod(fakeWorkerPath, 0o700);

    const driver = new CursorHarnessDriver({
      nodeExecutable: process.execPath,
      sdkRunner: new CursorSdkProcessRunner({
        nodeExecutable: process.execPath,
        workerScriptPath: fakeWorkerPath,
      }),
    });
    const adapter = await driver.create({
      config: {},
      instanceId: createId("harnessInstance"),
      sourceId: "cursor",
    });

    const sessionCtx = makeSessionContext(root);
    const session = await adapter.startSession(sessionCtx);
    expect(session.providerSessionReference).toBe("agent-ipc-1");

    const events = await collectSessionEvents(session, async () => {
      const working = new Deferred<void>();
      const turnPromise = session.execute(
        makeRunInput("Inspect the repo", { onWorking: () => working.resolve() }),
      );
      await working.promise;
      await session.steer?.({
        input: makeTextInput("Also summarize"),
      });
      await turnPromise;
      expect(await session.releaseForReuse?.()).toBe(true);
      await session.execute(makeRunInput("/compress"));
    });

    expect(
      events.some((e) => e.type === "reasoning.completed" && e.data.text === "Checking repo..."),
    ).toBe(true);
    expect(
      events.some(
        (e) =>
          e.type === "tool.started" &&
          e.data.tool.namespace === "opensteer" &&
          e.data.tool.name === "opensteer_task_read",
      ),
    ).toBe(true);
    // The edit call names only its file; what it changed comes with the result.
    expect(
      events.some(
        (e) =>
          e.type === "tool.completed" &&
          JSON.stringify(e.data.output).includes("@@ -1 +1 @@\\n-old\\n+new"),
      ),
    ).toBe(true);
    expect(events.some((e) => e.type === "node.started" && e.data.title === "Inspect tests")).toBe(
      true,
    );
    expect(events.some((e) => e.type === "node.completed" && e.data.status === "completed")).toBe(
      true,
    );
    expect(
      events.some((e) => e.type === "run.context-measured" && e.data.usedTokens === 2500),
    ).toBe(true);
    expect(events.some((e) => e.type === "run.usage" && e.data.inputTokens === 120)).toBe(true);
    expect(events.some((e) => e.type === "run.compaction" && e.data.status === "created")).toBe(
      true,
    );
    expect(events.filter((e) => e.type === "run.completed")).toHaveLength(2);

    // Verify rotating protocol log file was written for this Cursor session.
    const logFiles = await readdir(join(root, "protocol-logs"));
    expect(logFiles.some((name) => name.startsWith("events.cursor."))).toBe(true);

    // Verify worker textGenerate.
    const textResult = await adapter.generateText?.({
      context: {
        environment: { CURSOR_API_KEY: "key_test_cursor" },
        providerState: sessionCtx.providerState,
        scratchDirectory: join(root, "scratch"),
        wrapProcessLaunch: (launch) => launch,
      },
      modelSelection: createSelection("composer-2.5", {}, "composer-2.5"),
      prompt: "Title this thread",
      signal: new AbortController().signal,
    });
    expect(textResult).toEqual({ ok: true, text: "Generated title" });

    await adapter.close();
  });

  it("takes any picture the Home takes and fits it to what Cursor accepts", async () => {
    const root = await makeRoot();
    const sent = Promise.withResolvers<unknown>();
    const adapter = await new CursorHarnessDriver({
      nodeExecutable: process.execPath,
      sdkRunner: {
        open: async () => ({
          agentId: "agent-picture",
          exited: new Promise(() => undefined),
          close: async () => undefined,
          isAlive: () => true,
          readContextUsage: async () => undefined,
          rewindAfterRun: async () => undefined,
          send: async ({ message }: { message: unknown }) => {
            sent.resolve(message);
            throw new CursorAgentSdkRunnerError("run.start", new Error("Seen enough"));
          },
        }),
      } as unknown as CursorSdkRunner,
    }).create({ config: {}, instanceId: createId("harnessInstance"), sourceId: "cursor" });
    expect(adapter.capabilities.messageAttachments?.nativeImages).toMatchObject({
      maxBytes: attachmentMaxBytes,
      maxPixels: attachmentImageMaxPixels,
    });
    const bytes = blankPng(9_000, 500);
    const path = join(root, "wide.png");
    await writeFile(path, bytes);
    const picture = {
      id: createId("attachment"),
      kind: "image" as const,
      mediaType: "image/png",
      name: "wide.png",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      sizeBytes: bytes.byteLength,
    };
    const session = await adapter.startSession(makeSessionContext(root));
    await collectSessionEvents(session, () =>
      session.execute(
        makeRunInput("Look", {
          attachments: new Map([[picture.id, { attachment: picture, path }]]),
          inputs: [
            {
              ...makeTextInput("Look"),
              content: [
                {
                  type: "artifact",
                  artifactId: picture.id,
                  mediaType: picture.mediaType,
                  name: picture.name,
                  sizeBytes: picture.sizeBytes,
                },
              ],
            },
          ],
        } as Partial<HarnessRunInput>),
      ),
    );
    const { images } = (await sent.promise) as { images: { data: string }[] };
    // A PNG's width is the first field of its header.
    expect(Buffer.from(images[0]!.data, "base64").readUInt32BE(16)).toBe(8_000);
    await adapter.close();
  });

  it("retries without blocked inline MCP servers, surfaces notice, handles steer decline, interrupt, broken resume, and transport failures", async () => {
    const root = await makeRoot();
    const sentMcpKeys: Array<readonly string[]> = [];
    let sendAttempt = 0;
    let shell: Parameters<CursorSdkSessionHandle["send"]>[0]["onBackgroundShell"];
    const work: unknown[] = [];
    const exited = Promise.withResolvers<string>();
    let cancelled = false;

    let theirsBlocked = false;
    const createMockRunner = (
      mode: "blocked-mcp" | "blocked-theirs" | "transport-text" | "resume-broken" | "usage-limit",
    ): CursorSdkRunner => ({
      async open(input) {
        if (mode === "resume-broken" && input.operation === "resume") {
          const err = Object.assign(new Error("Agent missing-1 not found"), {
            name: "AgentNotFoundError",
          });
          throw new CursorAgentSdkRunnerError("agent.resume", err);
        }
        const handle: CursorSdkSessionHandle = {
          agentId: input.agentId ?? "agent-mock-1",
          exited: exited.promise,
          close: async () => undefined,
          isAlive: () => true,
          listMessages: async () => [],
          readContextUsage: async () => undefined,
          rewindAfterRun: async () => undefined,
          runCheckpointed: async () => true,
          stopBackgroundShell: async () => undefined,
          async send(sendInput) {
            sendAttempt += 1;
            sentMcpKeys.push(Object.keys(sendInput.options?.mcpServers ?? {}).sort());
            if (
              (mode === "blocked-mcp" && sendAttempt === 1) ||
              (mode === "blocked-theirs" && !theirsBlocked)
            ) {
              theirsBlocked = true;
              const blocked = Object.assign(new Error("Inline MCP blocked by team policy"), {
                name: "InlineMcpServersBlockedError",
                servers: [{ name: mode === "blocked-theirs" ? "github" : "opensteer" }],
              });
              throw new CursorAgentSdkRunnerError("run.start", blocked);
            }
            if (mode === "usage-limit") {
              const rateErr = Object.assign(new Error("Monthly usage limit exceeded"), {
                code: "usage_limit",
                name: "RateLimitError",
                status: 429,
              });
              throw new CursorAgentSdkRunnerError("run.start", rateErr);
            }
            const waitDeferred = new Deferred<{
              status: "finished" | "cancelled";
              result?: string;
            }>();
            if (mode === "transport-text") {
              sendInput.onDelta?.({
                text: "Error: ConnectError: [unavailable] upstream down",
                type: "text-delta",
              } satisfies InteractionUpdate);
              waitDeferred.resolve({ status: "finished" });
            } else {
              sendInput.onDelta?.({ text: "Proceeded without MCP.", type: "text-delta" });
              shell = sendInput.onBackgroundShell;
              shell?.({ type: "started", id: "1", command: "build" });
              shell?.({ type: "started", id: "2", command: "serve" });
              for (const type of [
                "step-completed",
                "step-started",
                "step-completed",
                "step-started",
              ]) {
                sendInput.onDelta?.({ type } as InteractionUpdate);
              }
              sendInput.onDelta?.({ type: "text-delta", text: "repeated" });
            }
            return {
              agentId: "agent-mock-1",
              cancel: async () => {
                cancelled = true;
                waitDeferred.resolve({ status: "cancelled" });
              },
              runId: `run-${sendAttempt}`,
              steer: async () => "revert_to_followup",
              wait: waitDeferred.promise,
            };
          },
        };
        return handle;
      },
      async textGenerate() {
        return { result: "ok", status: "finished" };
      },
    });

    // 1. InlineMcpServersBlockedError automatic retry + notice.
    const driver = new CursorHarnessDriver({
      nodeExecutable: process.execPath,
      sdkRunner: createMockRunner("blocked-mcp"),
    });
    const adapter = await driver.create({
      config: {},
      instanceId: createId("harnessInstance"),
      sourceId: "cursor",
    });
    const session = await adapter.startSession(
      makeSessionContext(root, { onBackgroundWork: (event) => work.push(event) }),
    );
    const events = await collectSessionEvents(session, async () => {
      await session.execute(makeRunInput("Hello"));
      shell?.({ type: "ended", id: "1", command: "build", exitCode: 1 });
      exited.resolve("worker exited");
      await exited.promise;
    });
    expect(sentMcpKeys).toEqual([["opensteer"], []]);
    expect(cancelled).toBe(true);
    expect(JSON.stringify(events)).not.toContain("repeated");
    shell?.({ type: "ended", id: "1", command: "build", exitCode: 1 });
    expect(work).toHaveLength(4);
    expect(work.at(-1)).toMatchObject({
      id: "2",
      outcome: "failed",
      wake: expect.stringContaining("worker exited"),
    });
    expect(work.at(-2)).toMatchObject({
      id: "1",
      outcome: "failed",
      wake: expect.stringContaining("exit 1"),
    });
    expect(
      events.some(
        (e) =>
          e.type === "assistant.message" &&
          e.data.content[0]?.type === "text" &&
          e.data.content[0].text.includes("blocks Opensteer's MCP server"),
      ),
    ).toBe(true);
    expect(events.some((e) => e.type === "run.completed")).toBe(true);
    await adapter.close();

    shell?.({ type: "ended", id: "2", command: "serve", exitCode: 0 });
    expect(work).toHaveLength(4);

    // A team that blocks one of the person's own servers is not the task's business.
    const theirsAdapter = await new CursorHarnessDriver({
      nodeExecutable: process.execPath,
      sdkRunner: createMockRunner("blocked-theirs"),
    }).create({ config: {}, instanceId: createId("harnessInstance"), sourceId: "cursor" });
    const theirs = await theirsAdapter.startSession(makeSessionContext(root));
    const theirsEvents = await collectSessionEvents(theirs, () =>
      theirs.execute(makeRunInput("Hello")),
    );
    expect(theirsBlocked).toBe(true);
    expect(JSON.stringify(theirsEvents)).not.toContain("policy");
    expect(theirsEvents.some((event) => event.type === "run.completed")).toBe(true);
    await theirsAdapter.close();

    // 2. Transport error text emitted as assistant reply fails cleanly as retryable.
    const transportDriver = new CursorHarnessDriver({
      nodeExecutable: process.execPath,
      sdkRunner: createMockRunner("transport-text"),
    });
    const transportAdapter = await transportDriver.create({
      config: {},
      instanceId: createId("harnessInstance"),
      sourceId: "cursor",
    });
    const transportSession = await transportAdapter.startSession(makeSessionContext(root));
    const transportEvents = await collectSessionEvents(transportSession, () =>
      transportSession.execute(makeRunInput("Hello")),
    );
    expect(
      transportEvents.some(
        (e) =>
          e.type === "run.failed" &&
          e.data.retryable === true &&
          e.data.message.includes("ConnectError: [unavailable]"),
      ),
    ).toBe(true);
    await transportAdapter.close();

    // 3. Usage limit maps to harnessUsageLimitFailureCode.
    const limitDriver = new CursorHarnessDriver({
      nodeExecutable: process.execPath,
      sdkRunner: createMockRunner("usage-limit"),
    });
    const limitAdapter = await limitDriver.create({
      config: {},
      instanceId: createId("harnessInstance"),
      sourceId: "cursor",
    });
    const limitSession = await limitAdapter.startSession(makeSessionContext(root));
    const limitEvents = await collectSessionEvents(limitSession, () =>
      limitSession.execute(makeRunInput("Hello")),
    );
    expect(
      limitEvents.some(
        (e) => e.type === "run.failed" && e.data.code === harnessUsageLimitFailureCode,
      ),
    ).toBe(true);
    await limitAdapter.close();

    // 4. Missing agent on resume throws harness_session_broken (retryable).
    const brokenDriver = new CursorHarnessDriver({
      nodeExecutable: process.execPath,
      sdkRunner: createMockRunner("resume-broken"),
    });
    const brokenAdapter = await brokenDriver.create({
      config: {},
      instanceId: createId("harnessInstance"),
      sourceId: "cursor",
    });
    await expect(
      brokenAdapter.resumeSession("missing-1", makeSessionContext(root)),
    ).rejects.toMatchObject({
      code: "harness_session_broken",
      retryable: true,
    });
    await brokenAdapter.close();
  });

  it("serializes and deserializes worker errors including InlineMcpServersBlockedError and SDK error kinds", () => {
    const inner = tagCursorSdkError(
      Object.assign(new Error("Invalid key"), { code: "unauthenticated", status: 401 }),
      "AuthenticationError",
    );
    const outer = Object.assign(new Error("Blocked MCP", { cause: inner }), {
      name: "InlineMcpServersBlockedError",
      servers: [{ name: "opensteer" }, { name: "custom" }],
    });
    const roundTripped = deserializeWorkerError(serializeWorkerError(outer));
    expect(blockedInlineMcpServers(roundTripped)).toEqual(["opensteer", "custom"]);
    expect(roundTripped.cause).toBeInstanceOf(Error);
    expect((roundTripped.cause as Error).message).toBe("Invalid key");
    expect(cursorAuthenticationFailureCode).toBe("cursor_authentication");

    const tf = new CursorTransportFailure();
    tf.push("Error: RetriableError: socket hang up\n  at foo (bar.js:1:1)\n");
    expect(tf.failure).toBe("Error: RetriableError: socket hang up");

    const normal = new CursorTransportFailure();
    normal.push("Error: RetriableError: socket hang up\nActually here is my answer.");
    expect(normal.failure).toBeUndefined();
  });

  it("verifies worker auth error on session open when no credentials exist", async () => {
    const root = await makeRoot();
    const driver = new CursorHarnessDriver({
      nodeExecutable: process.execPath,
      sdkRunner: {} as CursorSdkRunner,
    });
    const adapter = await driver.create({
      config: {},
      instanceId: createId("harnessInstance"),
      sourceId: "cursor",
    });
    await expect(
      adapter.startSession(
        makeSessionContext(root, { environment: { HOME: join(root, "ambient-home") } }),
      ),
    ).rejects.toMatchObject({
      code: "unauthorized",
    });
    await adapter.close();
  });

  it("boots the real materialized CURSOR_SDK_WORKER_SOURCE worker cleanly and shuts down on close", async () => {
    const root = await makeRoot();
    const worker = await CursorSdkWorkerProcess.spawn({
      cwd: root,
      environment: { ...process.env } as Record<string, string>,
      nodeExecutable: process.execPath,
      runtimeCacheDirectory: join(root, "cache"),
    });
    try {
      expect(worker.isAlive()).toBe(true);
      await expect(
        worker.request(
          { id: worker.nextId(), sessionId: "nonexistent", type: "listMessages" },
          "agent.messages.list",
          5_000,
        ),
      ).rejects.toThrow("Cursor SDK session is not open");
    } finally {
      await worker.close();
    }
    expect(worker.isAlive()).toBe(false);
  });

  it("handles mid-turn interrupt, steer decline conflict, and worker crash stderr tail", async () => {
    const root = await makeRoot();
    const crashedWorkerPath = join(root, "crash-worker.mjs");
    await writeFile(
      crashedWorkerPath,
      `#!/usr/bin/env node
process.stderr.write("fatal-cursor-crash: boom\\n");
process.exit(42);
`,
    );
    await chmod(crashedWorkerPath, 0o700);
    const crashRunner = new CursorSdkProcessRunner({
      nodeExecutable: process.execPath,
      workerScriptPath: crashedWorkerPath,
    });
    await expect(
      crashRunner.open({
        cwd: root,
        environment: {},
        operation: "create",
        options: { apiKey: "k", mode: "agent" },
        providerSessionId: "ps-1",
        threadId: "th-1",
      }),
    ).rejects.toThrow(/fatal-cursor-crash: boom/);

    // Steer decline (revert_to_followup) rejects with conflict, and interrupt ends turn cleanly.
    const cancelDeferred = new Deferred<{ status: "cancelled" }>();
    const runner: CursorSdkRunner = {
      async open() {
        return {
          agentId: "agent-steer-1",
          close: async () => undefined,
          isAlive: () => true,
          listMessages: async () => [],
          readContextUsage: async () => undefined,
          rewindAfterRun: async () => undefined,
          runCheckpointed: async () => false,
          stopBackgroundShell: async () => undefined,
          async send() {
            return {
              agentId: "agent-steer-1",
              cancel: async () => {
                cancelDeferred.resolve({ status: "cancelled" });
              },
              runId: "run-steer-1",
              steer: async () => "revert_to_followup",
              wait: cancelDeferred.promise,
            };
          },
        };
      },
      async textGenerate() {
        return { result: "ok", status: "finished" };
      },
    };
    const driver = new CursorHarnessDriver({
      nodeExecutable: process.execPath,
      sdkRunner: runner,
    });
    const adapter = await driver.create({
      config: {},
      instanceId: createId("harnessInstance"),
      sourceId: "cursor",
    });
    const session = await adapter.startSession(makeSessionContext(root));
    const events = await collectSessionEvents(session, async () => {
      const working = new Deferred<void>();
      const turn = session.execute(
        makeRunInput("Long running task", { onWorking: () => working.resolve() }),
      );
      await working.promise;
      await expect(
        session.steer?.({ input: makeTextInput("Change direction") }),
      ).rejects.toMatchObject({ code: "conflict" });
      await session.interrupt();
      await turn;
    });
    expect(events.some((e) => e.type === "run.interrupted")).toBe(true);
    await adapter.close();
  });

  it("keeps unclear steer outcomes unknown and follow-up declines refused", async () => {
    for (const mode of ["sdk-error", "exit", "timeout", "refused"] as const) {
      const root = await makeRoot();
      const fakeWorkerPath = join(root, `fake-cursor-steer-${mode}.mjs`);
      await writeFile(
        fakeWorkerPath,
        `#!/usr/bin/env node
import { createInterface } from "node:readline";
const mode = ${JSON.stringify(mode)};
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
const write = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
let activeSendId = null;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.type === "open") {
    write({ type: "response", id: req.id, ok: true, result: { agentId: "agent-steer-ipc" } });
    return;
  }
  if (req.type === "send") {
    activeSendId = req.id;
    write({
      type: "response",
      id: req.id,
      ok: true,
      result: { agentId: "agent-steer-ipc", runId: "run-steer-ipc" },
    });
    write({
      type: "delta",
      sendId: req.id,
      update: { type: "thinking-delta", text: "Working..." },
    });
    return;
  }
  if (req.type === "steer") {
    if (mode === "timeout") return;
    if (mode === "exit") process.exit(1);
    if (mode === "sdk-error") {
      write({
        type: "response",
        id: req.id,
        ok: false,
        error: { method: "run.steer", cause: { name: "Error", message: "stream dropped" } },
      });
      return;
    }
    write({ type: "response", id: req.id, ok: true, result: "revert_to_followup" });
    return;
  }
  if (req.type === "cancel") {
    write({ type: "response", id: req.id, ok: true, result: null });
    if (activeSendId === req.sendId) {
      activeSendId = null;
      write({ type: "runDone", sendId: req.sendId, ok: true, result: { status: "cancelled" } });
    }
    return;
  }
  if (req.type === "closeSession") {
    write({ type: "response", id: req.id, ok: true, result: null });
    return;
  }
  if (req.type === "close") {
    write({ type: "response", id: req.id, ok: true, result: null });
    process.exit(0);
  }
});
`,
      );
      await chmod(fakeWorkerPath, 0o700);
      const driver = new CursorHarnessDriver({
        nodeExecutable: process.execPath,
        sdkRunner: new CursorSdkProcessRunner({
          controlRpcTimeoutMs: 120,
          nodeExecutable: process.execPath,
          workerScriptPath: fakeWorkerPath,
        }),
      });
      const adapter = await driver.create({
        config: {},
        instanceId: createId("harnessInstance"),
        sourceId: "cursor",
      });
      const session = await adapter.startSession(makeSessionContext(root));
      try {
        await collectSessionEvents(session, async () => {
          const working = new Deferred<void>();
          const turn = session.execute(
            makeRunInput("Long running task", { onWorking: () => working.resolve() }),
          );
          await working.promise;
          const rejection = await session.steer!({
            input: makeTextInput("Change direction"),
          }).then(
            () => undefined,
            (error: unknown) => error,
          );
          if (mode === "refused") {
            expect(rejection).toBeInstanceOf(OpensteerError);
            expect(rejection).not.toBeInstanceOf(HarnessSteerDeliveryUnknownError);
            expect(rejection).toMatchObject({ code: "conflict" });
          } else {
            expect(rejection).toBeInstanceOf(HarnessSteerDeliveryUnknownError);
          }
          if (mode !== "exit") await session.interrupt();
          await turn;
        });
      } finally {
        await adapter.close();
      }
    }
  });

  it("honors dependencies typing cleanly", () => {
    const deps: CursorHarnessDependencies = {
      nodeExecutable: process.execPath,
    };
    expect(deps.nodeExecutable).toBe(process.execPath);
  });
});
