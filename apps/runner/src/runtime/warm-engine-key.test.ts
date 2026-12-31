import { expect, it } from "vitest";
import { createId, ModelIdSchema, ModelSelectionSchema } from "@opensteer/core";
import { warmEngineKey } from "./warm-engine-pool.js";
it("invalidates warm reuse for tool inventory, instructions, roots and discovered skills while preserving per-Run credential rebinding", () => {
  const context = {
    threadId: createId("thread"),
    requestedBy: createId("user"),
    harnessInstanceId: createId("harnessInstance"),
    harness: { driverKind: "codex" },
    providerSessionId: createId("providerSession"),
    providerSessionStateLayout: "thread",
    accessMode: "full-access",
    taskPurpose: "task",
    modelSelection: { modelId: "test", providerId: "test", options: {} },
    plugins: { versions: [] },
    agentTools: {
      toolsRevision: "v1",
      tools: ["opensteer_task_read"],
      instructions: "Task guide",
      skills: ["opensteer:memory"],
    },
    runToken: "first",
  } as unknown as Parameters<typeof warmEngineKey>[0]["context"];
  const input = {
    context,
    attachmentDirectory: null,
    baseEnvironment: {},
    instructions: "Agent home instructions",
    machineAccessLaunch: "",
    mcpServersRevision: 0,
    signInRevision: 0,
    providerSessionReference: null,
    skills: undefined,
    homeSkillsDigest: "home:folder",
    pluginsDigest: "[]",
    workspacePath: "/task",
    writableRoots: ["/task", "/agent-home"],
  };
  const before = warmEngineKey(input);
  const selectionChanged = {
    ...input,
    context: {
      ...context,
      modelSelection: ModelSelectionSchema.parse({
        ...context.modelSelection,
        modelId: "another",
        options: { effort: "low" },
      }),
    },
  };
  expect(warmEngineKey(selectionChanged)).not.toBe(before);
  expect(
    warmEngineKey({
      ...selectionChanged,
      warmSelection: { model: true, options: ["effort", "fast"] },
    }),
  ).toBe(warmEngineKey({ ...input, warmSelection: { model: true, options: ["effort", "fast"] } }));
  expect(
    warmEngineKey({
      ...selectionChanged,
      warmSelection: { model: true, options: ["effort", "fast"] },
      context: {
        ...selectionChanged.context,
        modelSelection: ModelSelectionSchema.parse({
          ...selectionChanged.context.modelSelection,
          options: { effort: "low", thinking: false },
        }),
      },
    }),
  ).not.toBe(
    warmEngineKey({ ...input, warmSelection: { model: true, options: ["effort", "fast"] } }),
  );
  context.runToken = "rotated";
  expect(warmEngineKey(input)).toBe(before);
  for (const change of [
    { ...input, pluginsDigest: "[available]" },
    // One of the person's own MCP servers was turned on or off, or signed in to.
    { ...input, mcpServersRevision: 1 },
    // The account was signed in to again.
    { ...input, signInRevision: 1 },
    { ...input, baseEnvironment: { MODE: "changed" } },
    { ...input, providerSessionReference: "different-thread" },
    { ...input, context: { ...context, harnessInstanceId: createId("harnessInstance") } },
    {
      ...input,
      context: {
        ...context,
        modelSelection: {
          ...context.modelSelection,
          modelId: ModelIdSchema.parse("different-model"),
        },
      },
    },
    { ...input, instructions: "Changed home instructions" },
    { ...input, homeSkillsDigest: "home:changed" },
    { ...input, writableRoots: ["/task", "/another-home"] },
    {
      ...input,
      context: {
        ...context,
        agentTools: { ...context.agentTools, instructions: "Changed channel instructions" },
      },
    },
    {
      ...input,
      context: {
        ...context,
        agentTools: {
          ...context.agentTools,
          tools: [...context.agentTools.tools, "opensteer_team_read"],
        },
      },
    },
  ])
    expect(warmEngineKey(change)).not.toBe(before);
});
