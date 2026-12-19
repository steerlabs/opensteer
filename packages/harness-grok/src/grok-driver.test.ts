import {
  ModelIdSchema,
  ModelProviderIdSchema,
  ModelSelectionSchema,
  harnessUsageLimitFailureCode,
} from "@opensteer/core";
import { readFile } from "node:fs/promises";
import type {
  HarnessModelDescriptor,
  HarnessSessionContext,
  SupervisedProcess,
} from "@opensteer/harness";
import { describe, expect, it, vi } from "vitest";
import {
  createGrokUpdateNormalizer,
  defaultGrokCancelGraceMs,
  grokAcpError,
  grokAuthenticationMethod,
  grokLaunchArguments,
  grokPermissionChoices,
  grokPermissionDisposition,
  normalizeGrokUpdate,
  parseGrokDeviceChallenge,
  resolveGrokEffortFromLiveSession,
  grokToolIdentity,
  rewriteGrokSkillInvocation,
  withGrokCancelGrace,
  withResolvedGrokEffort,
} from "./grok-driver.js";
import {
  completeGrokModelCatalog,
  grokModelsFromInitializeMetadata,
  parseGrokModelsOutput,
} from "./model-catalog.js";

const fixture = (name: string) =>
  readFile(new URL(`./test-fixtures/${name}`, import.meta.url), "utf8");

describe("Grok's qualified CLI contract", () => {
  it("uses the exact access-mode launch arguments", () => {
    expect(grokLaunchArguments("approval-required")).toEqual([
      "--permission-mode",
      "default",
      "agent",
      "stdio",
    ]);
    expect(grokLaunchArguments("auto")).toEqual(["--permission-mode", "auto", "agent", "stdio"]);
    expect(grokLaunchArguments("full-access")).toEqual(["agent", "--always-approve", "stdio"]);
    expect(() => grokLaunchArguments("auto-accept-edits")).toThrow(/does not support/u);
  });

  it("parses the real signed-out model listing without publishing aliases", async () => {
    const output = `${await fixture("grok-1.0.70-models-signed-out.txt")}  - grok-build\n`;
    expect(
      parseGrokModelsOutput(output).map(({ isDefault, modelId }) => ({ isDefault, modelId })),
    ).toEqual([
      { isDefault: true, modelId: "grok-4.6" },
      { isDefault: false, modelId: "grok-4.5" },
    ]);
  });

  it("publishes complete initialize metadata with effort", async () => {
    const response = JSON.parse(await fixture("grok-1.0.70-initialize.json")) as {
      readonly _meta: Readonly<Record<string, unknown>>;
    };
    const models = grokModelsFromInitializeMetadata(response._meta);
    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      contextWindow: 500_000,
      isDefault: true,
      modelId: "grok-4.6",
      options: [{ defaultValue: "high", id: "effort" }],
      providerId: "xai",
    });
    const effort = models[0]?.options[0];
    expect(effort?.type).toBe("select");
    if (effort?.type !== "select") throw new Error("Grok effort option was not a select");
    expect(effort.values.map((value) => value.value)).toEqual(["xhigh", "high", "medium", "low"]);
  });

  it("parses the real device-code challenge", async () => {
    expect(parseGrokDeviceChallenge(await fixture("grok-1.0.70-device-auth.txt"))).toEqual({
      userCode: "2G4V-A592",
      verificationUrl: "https://accounts.x.ai/oauth2/device?user_code=2G4V-A592",
    });
    expect(
      parseGrokDeviceChallenge("https://attacker.example/oauth2/device?user_code=2G4V-A592"),
    ).toBeUndefined();
  });
});

describe("Grok normalization", () => {
  it("never presents persistent grants as run-only grants", () => {
    expect(
      grokPermissionChoices({
        options: [
          { id: "allow_once", kind: "allow_once", label: "Allow" },
          { id: "allow_always", kind: "allow_always", label: "Always allow" },
          {
            id: "allow-edits-session",
            kind: "allow-edits-session",
            label: "Allow edits for this Run",
          },
        ],
        toolCall: { id: "call" },
      }),
    ).toEqual([
      { hint: "allow-once", label: "Allow", optionId: "allow_once" },
      {
        hint: "allow-for-run",
        label: "Allow edits for this Run",
        optionId: "allow-edits-session",
      },
    ]);
  });

  it("maps native subagent lifecycle updates", () => {
    expect(
      normalizeGrokUpdate({
        child_session_id: "child-session",
        description: "Check tests",
        sessionUpdate: "subagent_spawned",
        subagent_id: "child",
      }),
    ).toEqual([
      {
        key: "child",
        kind: "subagent",
        prompt: "Check tests",
        sessionReference: "child-session",
        state: "started",
        title: "Check tests",
      },
    ]);
    expect(
      normalizeGrokUpdate({
        sessionUpdate: "subagent_finished",
        status: "cancelled",
        subagent_id: "child",
      }),
    ).toEqual([{ key: "child", kind: "subagent", state: "interrupted" }]);
  });

  it("reads end notices after balanced titles and keeps cancellation interrupted", () => {
    const child = "11111111-1111-4111-8111-111111111111";
    for (const [tail, state] of [
      ["(Review (failed drafts)) completed successfully", "completed"],
      ["(Review) cancelled", "interrupted"],
    ]) {
      expect(
        normalizeGrokUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `Background subagent ${child} ${tail}` },
        })?.at(-1),
      ).toEqual({ key: child, kind: "subagent", state });
    }
  });

  it("rewrites only enabled leading skill invocations", () => {
    const context = {
      skills: {
        skills: ["alpha", "beta", "alpha.tools", null].map((plugin) => ({
          plugin,
          localName: "review",
          fullName: plugin ? `${plugin}:review` : "review",
          path: "/skills/review",
        })),
      },
    };
    expect(
      rewriteGrokSkillInvocation("$alpha:review a\n\n$beta:review b\n\n$review c", context),
    ).toBe("/alpha:review a\n\n/beta:review b\n\n/review c");
    expect(rewriteGrokSkillInvocation("$review this\n\n$missing that", context)).toBe(
      "/review this\n\n$missing that",
    );
    expect(rewriteGrokSkillInvocation("$alpha.tools:review", context)).toBe("/alpha.tools:review");
    expect(rewriteGrokSkillInvocation("mention $review here", context)).toBe(
      "mention $review here",
    );
  });

  it("classifies quota errors with the stable run failure code", () => {
    expect(grokAcpError(new Error("rate limit reached"), { stderrTail: "" })).toMatchObject({
      details: { acpFailureCode: harnessUsageLimitFailureCode },
    });
  });

  it("does not truncate provider errors mid-secret across character 2,000 before ACP redaction (Y2)", () => {
    const marker = "synthetic-grok-secret-7W3Q";
    const message = `${"x".repeat(1_990)}${marker} trailing detail`;
    const classified = grokAcpError(new Error(message), { stderrTail: "" });
    expect(classified.message).toContain(marker);
  });

  it("sends a listed effort and leaves an unlisted one to Grok's default", () => {
    const catalog = new Map([
      ["grok-4.6", { defaultValue: "high", values: ["low", "high", "xhigh"] }],
    ]);
    const resolved = (effort: string) =>
      withResolvedGrokEffort(
        {
          modelSelection: ModelSelectionSchema.parse({
            modelId: "grok-4.6",
            options: { effort },
            providerId: "xai",
          }),
        } as HarnessSessionContext,
        catalog,
      ).modelSelection.options.effort;
    expect(resolved("xhigh")).toBe("xhigh");
    expect(resolved("ultra")).toBeUndefined();
  });
});

describe("Grok tool identity", () => {
  it("names a call by an identifier title unless MCP fields name it", () => {
    expect(grokToolIdentity({ id: "1", title: "spawn_subagent" })).toEqual({
      name: "spawn_subagent",
      namespace: "acp",
    });
    expect(grokToolIdentity({ id: "2", title: "Inspect files" })).toBeUndefined();
    expect(
      grokToolIdentity({
        id: "3",
        meta: { mcp: { server: "opensteer", tool: "opensteer_task_read" } },
        title: "opensteer_task_read",
      }),
    ).toBeUndefined();
    expect(
      grokToolIdentity(
        { id: "4", title: "opensteer_command" },
        { agentTools: { tools: ["opensteer_command"] } as HarnessSessionContext["agentTools"] },
      ),
    ).toEqual({
      name: "opensteer_command",
      namespace: "opensteer",
    });
  });

  it("does not map context usage_update to reply-ended for Grok", () => {
    expect(
      normalizeGrokUpdate({ sessionUpdate: "usage_update", used: 9_000, size: 1_048_576 }),
    ).toBeUndefined();
  });
});

describe("Grok catalog merge, effort resolution, auth, device login & subagent chunks", () => {
  it("merges completeGrokModelCatalog by modelId without dropping initialize metadata when CLI lists more models", () => {
    const providerId = ModelProviderIdSchema.parse("xai");
    const initialized: readonly HarnessModelDescriptor[] = [
      {
        acceptsImages: true,
        contextWindow: 500_000,
        description: "SpaceXAI frontier model",
        displayName: "Grok 4.6",
        isDefault: true,
        maxOutputTokens: 64_000,
        modelId: ModelIdSchema.parse("grok-4.6"),
        options: [
          {
            defaultValue: "high",
            id: "effort",
            label: "Effort",
            type: "select",
            values: [
              { label: "Extra High", value: "xhigh" },
              { label: "High", value: "high" },
            ],
          },
        ],
        providerId,
      },
    ];
    const listed: readonly HarnessModelDescriptor[] = [
      {
        displayName: "grok-4.6",
        isDefault: false,
        modelId: ModelIdSchema.parse("grok-4.6"),
        options: [],
        providerId,
      },
      {
        displayName: "grok-4.5",
        isDefault: true,
        modelId: ModelIdSchema.parse("grok-4.5"),
        options: [],
        providerId,
      },
      {
        displayName: "grok-4.5-fast",
        isDefault: false,
        modelId: ModelIdSchema.parse("grok-4.5-fast"),
        options: [],
        providerId,
      },
    ];

    const merged = completeGrokModelCatalog(initialized, listed);
    expect(merged.map((m) => m.modelId)).toEqual(["grok-4.6", "grok-4.5", "grok-4.5-fast"]);
    expect(merged[0]).toMatchObject({
      acceptsImages: true,
      contextWindow: 500_000,
      description: "SpaceXAI frontier model",
      displayName: "Grok 4.6",
      isDefault: true,
      maxOutputTokens: 64_000,
      modelId: "grok-4.6",
      options: [{ defaultValue: "high", id: "effort" }],
    });
    // Only one default should remain when initialize already designated a default.
    expect(merged[1]).toMatchObject({ isDefault: false, modelId: "grok-4.5" });
    expect(merged[2]).toMatchObject({ isDefault: false, modelId: "grok-4.5-fast" });
  });

  it("extracts maxOutputTokens from initialize metadata and strips ANSI from grok models output", () => {
    const models = grokModelsFromInitializeMetadata({
      modelState: {
        currentModelId: "grok-4.6",
        availableModels: [
          {
            modelId: "grok-4.6",
            name: "Grok 4.6",
            _meta: { maxOutputTokens: 32_768, totalContextTokens: 500_000 },
          },
        ],
      },
    });
    expect(models[0]).toMatchObject({
      acceptsImages: true,
      contextWindow: 500_000,
      maxOutputTokens: 32_768,
      modelId: "grok-4.6",
    });

    const coloredListing =
      "\u001b[32mYou are logged in.\u001b[0m\n" +
      "Default model: \u001b[1mgrok-4.6\u001b[0m\n" +
      "Available models:\n" +
      "  \u001b[36m* grok-4.6 (default)\u001b[0m\n" +
      "  - grok-4.5\n";
    expect(
      parseGrokModelsOutput(coloredListing).map(({ isDefault, modelId }) => ({
        isDefault,
        modelId,
      })),
    ).toEqual([
      { isDefault: true, modelId: "grok-4.6" },
      { isDefault: false, modelId: "grok-4.5" },
    ]);
  });

  it("resolves effort against live initialize metadata and session config options without a warm cache", async () => {
    const response = JSON.parse(await fixture("grok-1.0.70-initialize.json")) as {
      readonly _meta: Readonly<Record<string, unknown>>;
    };
    const inspection = {
      agentCapabilities: {},
      authMethods: [],
      metadata: response._meta,
      protocolVersion: 1,
    };
    const emptySnapshot = { configOptions: [], metadata: {}, sessionId: "s-1" };
    const selection = (modelId: string, effort: string) =>
      ModelSelectionSchema.parse({ modelId, options: { effort }, providerId: "xai" });

    // Valid effort advertised in live initialize modelState is preserved.
    expect(
      resolveGrokEffortFromLiveSession(selection("grok-4.6", "xhigh"), inspection, emptySnapshot),
    ).toBe("xhigh");
    // Unlisted effort or effort unsupported by grok-4.5 is dropped to Grok's default.
    expect(
      resolveGrokEffortFromLiveSession(selection("grok-4.6", "ultra"), inspection, emptySnapshot),
    ).toBeUndefined();
    expect(
      resolveGrokEffortFromLiveSession(selection("grok-4.5", "xhigh"), inspection, emptySnapshot),
    ).toBeUndefined();

    // When model is absent from initialize modelState, validate against live snapshot configOptions.
    const configSnapshot = {
      configOptions: [
        {
          category: "thought_level",
          currentValue: "medium",
          id: "reasoning_effort",
          name: "Reasoning Effort",
          options: [
            { label: "Low", value: "low" },
            { label: "Medium", value: "medium" },
            { label: "High", value: "high" },
          ],
          type: "select" as const,
        },
      ],
      metadata: {},
      sessionId: "s-2",
    };
    expect(
      resolveGrokEffortFromLiveSession(selection("grok-future", "high"), undefined, configSnapshot),
    ).toBe("high");
    expect(
      resolveGrokEffortFromLiveSession(
        selection("grok-future", "xhigh"),
        undefined,
        configSnapshot,
      ),
    ).toBeUndefined();

    // When neither initialize nor configOptions advertise constraints, preserve the user's choice.
    expect(
      resolveGrokEffortFromLiveSession(selection("grok-future", "high"), undefined, emptySnapshot),
    ).toBe("high");
  });

  it("never selects interactive grok.com or terminal auth methods when XAI_API_KEY is set", () => {
    const grokComOnly = {
      agentCapabilities: {},
      authMethods: [{ id: "grok.com", name: "Grok" }],
      metadata: {},
      protocolVersion: 1,
    };
    expect(grokAuthenticationMethod(grokComOnly, true)).toBeUndefined();
    expect(grokAuthenticationMethod(grokComOnly, false)).toBe("grok.com");

    const apiKeyAndGrokCom = {
      agentCapabilities: {},
      authMethods: [
        { id: "grok.com", name: "Grok" },
        { id: "xai.api_key", name: "xAI API Key", environment: true },
      ],
      metadata: {},
      protocolVersion: 1,
    };
    expect(grokAuthenticationMethod(apiKeyAndGrokCom, true)).toBe("xai.api_key");
    expect(grokAuthenticationMethod(apiKeyAndGrokCom, false)).toBe("grok.com");

    const terminalOnly = {
      agentCapabilities: {},
      authMethods: [{ id: "grok.com", name: "Grok", terminal: true }],
      metadata: {},
      protocolVersion: 1,
    };
    expect(grokAuthenticationMethod(terminalOnly, false)).toBeUndefined();
    expect(grokAuthenticationMethod(terminalOnly, true)).toBeUndefined();
  });

  it("accumulates chunk-split background subagent completion notices across chunks", () => {
    const normalize = createGrokUpdateNormalizer();
    const child = "11111111-1111-4111-8111-111111111111";
    const secondChild = "22222222-2222-4222-8222-222222222222";
    const chunk = (text: string) =>
      normalize(
        {
          content: { text, type: "text" },
          sessionUpdate: "agent_message_chunk",
        },
        "root",
      );

    // Split across header, UUID, nested parens containing "failed", and status word.
    expect(chunk("Background sub")).toBeUndefined();
    expect(chunk(`agent ${child.slice(0, 14)}`)).toBeUndefined();
    expect(chunk(`${child.slice(14)} (Review (failed`)).toBeUndefined();
    expect(chunk(" drafts)) ")).toBeUndefined();
    expect(chunk("completed")).toEqual([
      { kind: "assistant", text: "completed" },
      { key: child, kind: "subagent", state: "completed" },
    ]);
    // Trailing continuation of the same notice must not double-emit.
    expect(chunk(" successfully\n")).toBeUndefined();

    // Second notice split across "timed" + " out".
    expect(chunk(`Background subagent "${secondChild}" (Lint) timed`)).toBeUndefined();
    expect(chunk(" out\n")).toEqual([
      { kind: "assistant", text: " out\n" },
      { key: secondChild, kind: "subagent", state: "failed" },
    ]);
  });

  it("strips ANSI CSI and OSC 8 escape sequences when parsing device login challenges", () => {
    const csiWrapped =
      "To sign in, open:\n  \u001b[36;4mhttps://accounts.x.ai/oauth2/device?user_code=2G4V-A592\u001b[0m\n";
    expect(parseGrokDeviceChallenge(csiWrapped)).toEqual({
      userCode: "2G4V-A592",
      verificationUrl: "https://accounts.x.ai/oauth2/device?user_code=2G4V-A592",
    });

    const osc8Bel =
      "\u001b]8;;https://accounts.x.ai/oauth2/device?user_code=9K8M-B123\u0007https://accounts.x.ai/oauth2/device?user_code=9K8M-B123\u001b]8;;\u0007";
    expect(parseGrokDeviceChallenge(osc8Bel)).toEqual({
      userCode: "9K8M-B123",
      verificationUrl: "https://accounts.x.ai/oauth2/device?user_code=9K8M-B123",
    });

    const osc8St =
      "\u001b]8;;https://accounts.x.ai/oauth2/device?user_code=7C6D-E456\u001b\\https://accounts.x.ai/oauth2/device?user_code=7C6D-E456\u001b]8;;\u001b\\";
    expect(parseGrokDeviceChallenge(osc8St)).toEqual({
      userCode: "7C6D-E456",
      verificationUrl: "https://accounts.x.ai/oauth2/device?user_code=7C6D-E456",
    });

    const bareUrlAndAnsiCode =
      "Open \u001b[4mhttps://accounts.x.ai/oauth2/device\u001b[0m\n\n  \u001b[1;33m4F5G-H678\u001b[0m\n";
    expect(parseGrokDeviceChallenge(bareUrlAndAnsiCode)).toEqual({
      userCode: "4F5G-H678",
      verificationUrl: "https://accounts.x.ai/oauth2/device",
    });

    // Partial chunk mid-code waits for the remaining bytes; lookalike paths are rejected.
    expect(
      parseGrokDeviceChallenge("https://accounts.x.ai/oauth2/device?user_code=2G4V-"),
    ).toBeUndefined();
    expect(
      parseGrokDeviceChallenge("https://accounts.x.ai/oauth2/device-evil?user_code=2G4V-A592"),
    ).toBeUndefined();
  });

  it("maps full-access to allow and other modes to ask for permissionDisposition", () => {
    const request = {
      options: [{ id: "allow_once", kind: "allow_once", label: "Allow" }],
      toolCall: { id: "call-1", title: "bash" },
    };
    expect(grokPermissionDisposition(request, { accessMode: "full-access" })).toBe("allow");
    expect(grokPermissionDisposition(request, { accessMode: "auto" })).toBe("ask");
    expect(grokPermissionDisposition(request, { accessMode: "approval-required" })).toBe("ask");
  });

  it("enforces a minimum grace period on cancel-and-kill terminate(0)", async () => {
    const terminate = vi.fn(async (_graceMs?: number) => undefined);
    const wrapped = withGrokCancelGrace({
      child: {} as SupervisedProcess["child"],
      exited: Promise.resolve({ code: 0, signal: null }),
      stderr: (async function* () {})(),
      stdout: (async function* () {})(),
      terminate,
    });
    await wrapped.terminate(0);
    await wrapped.terminate(500);
    await wrapped.terminate(5_000);
    await wrapped.terminate();
    expect(terminate.mock.calls).toEqual([
      [defaultGrokCancelGraceMs],
      [defaultGrokCancelGraceMs],
      [5_000],
      [undefined],
    ]);
  });
});
