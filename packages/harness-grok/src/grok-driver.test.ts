import { ModelSelectionSchema, harnessUsageLimitFailureCode } from "@opensteer/core";
import { readFile } from "node:fs/promises";
import type { HarnessSessionContext } from "@opensteer/harness";
import { describe, expect, it } from "vitest";
import {
  grokAcpError,
  grokLaunchArguments,
  grokPermissionChoices,
  normalizeGrokUpdate,
  parseGrokDeviceChallenge,
  grokToolIdentity,
  rewriteGrokSkillInvocation,
  withResolvedGrokEffort,
} from "./grok-driver.js";
import { grokModelsFromInitializeMetadata, parseGrokModelsOutput } from "./model-catalog.js";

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
