import { expect, it, vi } from "vitest";
import { RunAgentToolsPlanSchema } from "@opensteer/protocol";
import { agentToolsPlanForRun } from "../agents/agent-tools-plan.js";
import { runToolCapabilitiesFor } from "../agents/browser-capability.js";
it("keeps the plan stable across tasks and invalidates a warm plan when instructions or inventory change", () => {
  const input = {
    capabilities: { tabs: true, pages: true, computerUse: true, apps: true },
    purpose: "task" as const,
    accessMode: "full-access" as const,
  };
  const ordinary = agentToolsPlanForRun(input);
  expect(RunAgentToolsPlanSchema.parse(ordinary)).toEqual(ordinary);
  expect(ordinary.skills).toContain("opensteer:memory");
  expect(ordinary.skills).toContain("opensteer:home-setup");
  expect(agentToolsPlanForRun({ ...input }).toolsRevision).toBe(ordinary.toolsRevision);
  expect(agentToolsPlanForRun({ ...input, voiceCall: true }).toolsRevision).not.toBe(
    ordinary.toolsRevision,
  );
  // A broken settings.json reaches the agent's next Run, and a warm engine must not hide it.
  const broken = agentToolsPlanForRun({
    ...input,
    settingsError: {
      path: "/home/settings.json",
      line: 3,
      column: 5,
      message: "Unexpected token ','",
    },
  });
  expect(broken.instructions).toContain(
    "/home/settings.json line 3, column 5: Unexpected token ','",
  );
  expect(broken.toolsRevision).not.toBe(ordinary.toolsRevision);
});

it("offers reviewed browser scripts in Supervised Voice without raw control or computer access", () => {
  const accessMode = "approval-required";
  const capabilities = runToolCapabilitiesFor({
    accessMode,
    driverKind: "codex",
    personalContext: true,
    computerTool: false,
  });
  const plan = agentToolsPlanForRun({
    accessMode,
    capabilities,
    purpose: "voice",
    voiceCall: true,
  });
  expect(plan.tools).toContain("opensteer_state");
  expect(plan.tools).toContain("show_to_person");
  expect(plan.instructions).toContain("on the calling device");
  expect(plan.tools).toContain("browser_use");
  expect(plan.tools).not.toContain("browser_connect");
  expect(capabilities.pages).toBe(false);
  expect(plan.tools).not.toContain("computer_use");
});

it("keeps Voice's task tools while separating live speech from written follow-ups", () => {
  const input = {
    capabilities: { tabs: true, pages: true, computerUse: true, apps: true },
    purpose: "voice" as const,
    accessMode: "full-access" as const,
  };
  const live = agentToolsPlanForRun({ ...input, voiceCall: true });
  const followUp = agentToolsPlanForRun(input);
  const task = agentToolsPlanForRun({ ...input, purpose: "task" });
  expect(live.tools).toEqual(task.tools);
  expect(live.skills).toEqual(task.skills);
  expect(live.instructions).toContain("There is no current task");
  expect(followUp.instructions).toContain("There is no current task");
  expect(live.instructions).toContain('opensteer_state({area:"view"})');
  expect(live.instructions).not.toContain("Replies render Markdown");
  expect(followUp.instructions).toContain("Replies render Markdown");
  expect(followUp.instructions).not.toContain("on a live voice call");
  expect(followUp.toolsRevision).not.toBe(live.toolsRevision);
});

vi.mock("@opensteer/shared/advertisedJsonSchema", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@opensteer/shared/advertisedJsonSchema")>();
  return { ...actual, advertisedJsonSchema: vi.fn(actual.advertisedJsonSchema) };
});

it("revises a warm plan when the schema engines see changes", async () => {
  const { advertisedJsonSchema } = await import("@opensteer/shared/advertisedJsonSchema");
  const input = {
    capabilities: { tabs: true, pages: true, computerUse: true, apps: true },
    purpose: "task" as const,
    accessMode: "auto" as const,
  };
  const before = agentToolsPlanForRun(input);
  vi.mocked(advertisedJsonSchema).mockReturnValueOnce({
    type: "object",
    properties: { added: { type: "string" } },
  });
  expect(agentToolsPlanForRun(input).toolsRevision).not.toBe(before.toolsRevision);
});

it("filters capability tools and invalidates a plan when driver reach changes", () => {
  const input = {
    purpose: "task" as const,
    accessMode: "full-access" as const,
    capabilities: { tabs: true, pages: true, computerUse: true, apps: true },
  };
  const ordinary = agentToolsPlanForRun(input);
  const none = agentToolsPlanForRun({
    ...input,
    capabilities: { tabs: false, pages: false, computerUse: false, apps: false },
  });
  expect(ordinary.tools).toContain("tab_list");
  expect(ordinary.tools).toContain("opensteer_plugin_publish");
  for (const name of [
    "tab_list",
    "tab_open",
    "show_to_person",
    "opensteer_plugin_publish",
    "opensteer_plugin_start",
    "computer_use",
  ])
    expect(none.tools).not.toContain(name);
  expect(
    agentToolsPlanForRun({ ...input, capabilities: { ...input.capabilities, pages: false } })
      .toolsRevision,
  ).not.toBe(ordinary.toolsRevision);
});

it("includes deferred-proxy instructions and revises warm plans while keeping full callable tool names", () => {
  const input = {
    purpose: "task" as const,
    accessMode: "full-access" as const,
    capabilities: { tabs: true, pages: true, computerUse: true, apps: true },
  };
  const ordinary = agentToolsPlanForRun(input);
  const proxy = agentToolsPlanForRun({ ...input, toolExposure: "deferred-proxy" });
  expect(proxy.tools).toEqual(ordinary.tools);
  expect(proxy.toolsRevision).not.toBe(ordinary.toolsRevision);
  expect(proxy.instructions).toContain("Only core Opensteer tools are declared directly.");
  expect(proxy.instructions).toContain("`tool_search`");
  expect(proxy.instructions).toContain("`tool_call({ name, arguments })`");
  expect(ordinary.instructions).not.toContain("Only core Opensteer tools are declared directly.");
});
