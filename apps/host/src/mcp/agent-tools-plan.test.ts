import { createHash } from "node:crypto";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import {
  agentToolAnnotations,
  agentTools,
  toolsFor,
  type AnyAgentToolSpec,
  type RunToolCapabilities,
} from "@opensteer/agent-tools";
import {
  type AgentGrant,
  type BrowserProfileId,
  createId,
  TaskPurposeSchema,
  ThreadAccessModeSchema,
} from "@opensteer/core";
import { RunAgentToolsPlanSchema } from "@opensteer/protocol";
import { advertisedToolInputSchema, agentToolsPlanForRun } from "../agents/agent-tools-plan.js";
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
  // A Runner from before the manager skill refuses a Run that names it.
  expect(agentToolsPlanForRun({ ...input, managerSkill: false }).skills).toEqual(
    ordinary.skills.filter((name) => name !== "opensteer:manager"),
  );
  expect(ordinary.skills).toContain("opensteer:manager");
  expect(agentToolsPlanForRun({ ...input }).toolsRevision).toBe(ordinary.toolsRevision);
  // A Runner from before this skill refuses a Run that names it.
  expect(ordinary.skills).toContain("opensteer:code");
  expect(agentToolsPlanForRun({ ...input, withoutCodeSkill: true }).skills).toEqual(
    ordinary.skills.filter((skill) => skill !== "opensteer:code"),
  );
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
  expect(live.instructions).toContain("on a live voice call");
  expect(live.instructions).not.toContain("Replies support Markdown");
  expect(live.instructions).not.toContain("![](");
  expect(followUp.instructions).toContain("Replies support Markdown");
  expect(followUp.instructions).not.toContain("![](");
  expect(followUp.instructions).not.toContain("on a live voice call");
  expect(followUp.toolsRevision).not.toBe(live.toolsRevision);
});

it("describes work beyond the turn only when the run can arrange it", () => {
  const input = {
    purpose: "task" as const,
    accessMode: "full-access" as const,
    capabilities: { tabs: false, pages: false, computerUse: false, apps: false },
  };
  const personal = agentToolsPlanForRun(input);
  const shared = agentToolsPlanForRun({ ...input, personalContext: false });
  const restricted = agentToolsPlanForRun({
    ...input,
    grant: { scope: "selected", tasks: false, resources: [] },
  });
  for (const plan of [personal, shared, restricted]) {
    expect(plan.instructions.includes("Automations")).toBe(
      plan.tools.includes("opensteer_automation_create"),
    );
    expect(plan.instructions.includes("Delegated tasks")).toBe(
      plan.tools.includes("opensteer_task_delegate"),
    );
    expect(plan.instructions).toContain("Pending or declined Requests grant nothing");
    expect(plan.instructions).toContain("webhook secrets");
  }
  // However they got it, a person can open what was made for them.
  for (const plan of [personal, shared, restricted])
    expect(plan.instructions).toContain("link a file you made for them as [name](/full/path)");
  expect(personal.instructions).toContain("show it here with html_render");
  for (const plan of [shared, restricted]) expect(plan.instructions).not.toContain("html_render");
  for (const tool of ["html_preview", "html_render"]) {
    expect(personal.tools).toContain(tool);
    expect(shared.tools).not.toContain(tool);
    expect(restricted.tools).not.toContain(tool);
  }
  expect(personal.skills).toContain("opensteer:interface");
  expect(shared.skills).not.toContain("opensteer:automations");
  expect(restricted.skills).not.toContain("opensteer:interface");
  expect(restricted.skills).not.toContain("opensteer:plugins");
  expect(personal.instructions).toContain("`memory/` (notes)");
  expect(shared.instructions).not.toMatch(/Agent home|AGENTS\.md|memory\//u);
});

it("keeps task targeting explicit for background jobs without a task tutorial in ordinary runs", () => {
  const input = {
    accessMode: "full-access" as const,
    capabilities: { tabs: true, pages: true, computerUse: true, apps: true },
  };
  const task = agentToolsPlanForRun({ ...input, purpose: "task" });
  const job = agentToolsPlanForRun({ ...input, purpose: "background-job" });
  expect(task.instructions).not.toContain("taskId");
  expect(job.instructions).toContain("Task history defaults to this job");
  expect(job.instructions).toContain("taskId");
  expect(job.toolsRevision).not.toBe(task.toolsRevision);
});

const { advertisedJsonSchema: actualAdvertisedJsonSchema } = await vi.importActual<
  typeof import("@opensteer/shared/advertisedJsonSchema")
>("@opensteer/shared/advertisedJsonSchema");
vi.mock("@opensteer/shared/advertisedJsonSchema", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@opensteer/shared/advertisedJsonSchema")>();
  return { ...actual, advertisedJsonSchema: vi.fn(actual.advertisedJsonSchema) };
});

it("revises a warm plan when the schema engines see changes", async () => {
  const input = {
    capabilities: { tabs: true, pages: true, computerUse: true, apps: true },
    purpose: "task" as const,
    accessMode: "auto" as const,
  };
  const before = agentToolsPlanForRun(input);
  // Advertised schemas are derived once per process, so a schema change arrives as new code:
  // a fresh module whose derivation yields a different schema must revise the plan.
  vi.resetModules();
  const { advertisedJsonSchema } = await import("@opensteer/shared/advertisedJsonSchema");
  vi.mocked(advertisedJsonSchema).mockReturnValueOnce({
    type: "object",
    properties: { added: { type: "string" } },
  });
  const changed = await import("../agents/agent-tools-plan.js");
  expect(changed.agentToolsPlanForRun(input).toolsRevision).not.toBe(before.toolsRevision);
  vi.resetModules();
  const unchanged = await import("../agents/agent-tools-plan.js");
  expect(unchanged.agentToolsPlanForRun(input).toolsRevision).toBe(before.toolsRevision);
});

/** The derivation as it was before schemas were kept per source object; the revision must not move. */
function uncachedInputSchema(tool: AnyAgentToolSpec): Record<string, unknown> {
  if (tool.advertisedInputSchema) return actualAdvertisedJsonSchema(tool.advertisedInputSchema);
  const schema = actualAdvertisedJsonSchema(
    toJsonSchemaCompat(tool.input, { strictUnions: true, pipeStrategy: "input" }),
  );
  const properties = schema.properties;
  if (properties && typeof properties === "object" && "operationId" in properties) {
    const { operationId: _operationId, ...remaining } = properties;
    return { ...schema, properties: remaining };
  }
  return schema;
}

it.each(TaskPurposeSchema.options)(
  "hashes exactly the revision the uncached derivation hashed, for every tool set a Run can get (%s)",
  (purpose) => {
    const capabilityKeys = ["tabs", "pages", "computerUse", "apps"] as const;
    const grants: (AgentGrant | undefined)[] = [
      undefined,
      { scope: "everything" },
      { scope: "selected", tasks: true, resources: [] },
      {
        scope: "selected",
        tasks: false,
        resources: [
          { kind: "browser-profile", profileId: createId("browserProfile") as BrowserProfileId },
        ],
      },
    ];
    const seen = new Set<string>();
    let compared = 0;
    // The uncached derivation is deterministic per tool; derive each once so the matrix stays fast.
    const derived = new Map<object, Record<string, unknown>>();
    const expectedSchema = (tool: AnyAgentToolSpec) => {
      const source = tool.advertisedInputSchema ?? tool.input;
      let schema = derived.get(source);
      if (!schema) derived.set(source, (schema = uncachedInputSchema(tool)));
      return schema;
    };
    for (let bits = 0; bits < 16; bits++)
      for (const accessMode of ThreadAccessModeSchema.options)
        for (const personalContext of [true, false])
          for (const grant of grants)
            for (const toolExposure of [undefined, "deferred-proxy" as const]) {
              const capabilities = Object.fromEntries(
                capabilityKeys.map((key, index) => [key, (bits & (1 << index)) !== 0]),
              ) as unknown as RunToolCapabilities;
              const input = {
                capabilities,
                purpose,
                accessMode,
                personalContext,
                voiceCall: purpose === "voice",
                ...(grant ? { grant } : {}),
                ...(toolExposure ? { toolExposure } : {}),
              };
              const plan = agentToolsPlanForRun(input);
              const runTools = toolsFor({
                kind: "run",
                ...(grant ? { grant } : {}),
                capabilities,
                accessMode,
                personalContext,
              });
              const expected = createHash("sha256")
                .update(
                  JSON.stringify({
                    catalog: runTools.map((tool) => ({
                      name: tool.name,
                      description: tool.description,
                      annotations: agentToolAnnotations(tool),
                      input: expectedSchema(tool),
                    })),
                    instructions: plan.instructions,
                    skills: plan.skills,
                    capabilities,
                    ...(toolExposure ? { toolExposure } : {}),
                  }),
                )
                .digest("hex");
              expect(plan.toolsRevision).toBe(expected);
              seen.add(runTools.map(({ name }) => name).join(","));
              compared++;
            }
    // Filtered subsets, not one inventory: the matrix reaches many distinct tool sets.
    expect(compared).toBe(16 * 4 * 2 * 4 * 2);
    expect(seen.size).toBeGreaterThan(20);
  },
);

it("gives every caller its own copy of the schema and keeps the shared one unwritable", () => {
  for (const tool of agentTools) {
    const first = advertisedToolInputSchema(tool);
    const second = advertisedToolInputSchema(tool);
    expect(JSON.stringify(first)).toBe(JSON.stringify(uncachedInputSchema(tool)));
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    expect(Object.isFrozen(first)).toBe(false);
    // A caller's write stays in its copy.
    (first as { type?: unknown }).type = "changed";
    expect(advertisedToolInputSchema(tool)).toEqual(second);
  }
  // Tool specs are frozen constants: no code can swap a tool's schema after first use.
  for (const tool of agentTools) expect(Object.isFrozen(tool)).toBe(true);
});

it("derives each source object's schema once, for the plan's hash and for every caller's copy", async () => {
  // A fresh module starts with an empty cache; the shared module's conversion is counted.
  vi.resetModules();
  const { advertisedJsonSchema } = await import("@opensteer/shared/advertisedJsonSchema");
  const fresh = await import("../agents/agent-tools-plan.js");
  // The tools as the fresh module sees them: a reset graph holds new tool objects.
  const { toolsFor: freshToolsFor } = await import("@opensteer/agent-tools");
  const conversions = vi.mocked(advertisedJsonSchema);
  conversions.mockClear();
  const input = {
    capabilities: { tabs: true, pages: true, computerUse: true, apps: true },
    purpose: "task" as const,
    accessMode: "full-access" as const,
  };
  const offered = freshToolsFor({ kind: "run", ...input, personalContext: true });
  const sources = new Set(offered.map((tool) => tool.advertisedInputSchema ?? tool.input));
  const first = fresh.agentToolsPlanForRun(input);
  expect(conversions).toHaveBeenCalledTimes(sources.size);
  // Repeated plans and repeated caller copies of the same tools convert nothing again.
  expect(fresh.agentToolsPlanForRun(input).toolsRevision).toBe(first.toolsRevision);
  for (const tool of offered) {
    fresh.advertisedToolInputSchema(tool);
    fresh.advertisedToolInputSchema(tool);
  }
  expect(conversions).toHaveBeenCalledTimes(sources.size);
  // A different source object is converted once of its own, then reused.
  const other = { input: z.object({ query: z.string() }) };
  fresh.advertisedToolInputSchema(other);
  fresh.advertisedToolInputSchema(other);
  expect(conversions).toHaveBeenCalledTimes(sources.size + 1);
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

it("advertises only meaningful inputs while retaining legacy decoding", () => {
  for (const tool of agentTools) {
    const properties = advertisedToolInputSchema(tool).properties;
    if ("operationId" in tool.input.shape || tool.name === "opensteer_command") {
      expect(properties, tool.name).not.toHaveProperty("taskId");
      expect(properties, tool.name).not.toHaveProperty("operationId");
      expect(tool.input.shape).toHaveProperty("taskId");
    }
    if (tool.name === "opensteer_subagent_read") expect(properties).not.toHaveProperty("runLimit");
  }
  const program = toolsFor({ kind: "program", accessMode: "full-access" });
  expect(
    advertisedToolInputSchema(program.find((t) => t.name === "opensteer_task_delegate")!)
      .properties,
  ).not.toHaveProperty("places");
});
