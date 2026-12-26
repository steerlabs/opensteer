import { readFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import {
  OpensteerAgentSkillNameSchema,
  opensteerAgentSkillNames,
} from "../packages/agent-tools/src/skills.js";
import { AgentGrantSchema } from "../packages/core/src/agent-grants.js";
import { deviceThingKey } from "../packages/core/src/device-thing.js";
import { createId } from "../packages/core/src/ids.js";
import type { RunToolCapabilities } from "../packages/agent-tools/src/registry.js";
import { renderHarnessSkillCatalog } from "../packages/harness/src/skill-catalog.js";
import { loadAgentSkillBundle, planAgentSkills } from "../apps/runner/src/skills/agent-skills.js";
import { expect, it } from "vitest";
import {
  platformGuideForRun,
  platformGuideSectionsForRun,
} from "../packages/agent-tools/src/guides.js";
import { agentTools } from "../packages/agent-tools/src/tools/index.js";
import { toolsFor } from "../packages/agent-tools/src/tools-for.js";
import { agentToolsPlanForRun } from "../apps/host/src/agents/agent-tools-plan.js";
import { measureMcpContext } from "../apps/host/src/agents/agent-context-budget.test-support.js";

const all: RunToolCapabilities = { tabs: true, pages: true, computerUse: true, apps: true };
const none: RunToolCapabilities = { tabs: false, pages: false, computerUse: false, apps: false };
// Each mirrors a Run the Host plans: a limited Codex Run cannot run Browser Harness.
const runPlans = {
  "full-access": { accessMode: "full-access", capabilities: all, personalContext: true },
  limited: { accessMode: "auto", capabilities: all, personalContext: true },
  "limited-codex": {
    accessMode: "auto",
    capabilities: { ...all, pages: false },
    personalContext: true,
  },
  "voice-call": {
    purpose: "voice",
    voiceCall: true,
    accessMode: "approval-required",
    capabilities: { ...all, pages: false },
    personalContext: true,
  },
  "no-personal-context": { accessMode: "full-access", capabilities: none, personalContext: false },
} as const;
// Codex middle-truncates an entry beyond about 4,000 bytes; leave margin so no section is cut.
const codexEntryBytes = 3_500;
const capabilityTools = {
  tabs: ["tab_list", "tab_open", "tab_close", "tab_organize", "tab_group_update", "show_to_person"],
  computerUse: ["computer_use"],
  apps: ["opensteer_plugin_publish", "opensteer_plugin_start", "opensteer_plugin_stop"],
} as const;
// Browser Harness is a shell program with no tool to describe it, so the guide names it.
const pagesGuideMarker = "$OPENSTEER_BROWSER_HARNESS";

it("matches the caller-visible MCP context byte budget", async () => {
  const metrics: Record<string, number> = {};
  const bytes = (text: string) => Buffer.byteLength(text, "utf8");
  for (const kind of ["run", "program", "connection"] as const) {
    const context = await measureMcpContext(kind);
    metrics[`opensteer.${kind}.toolsJsonBytes`] = bytes(context.toolsJson);
    metrics[`opensteer.${kind}.instructionsBytes`] = bytes(context.instructions);
    if (kind === "connection") {
      metrics["opensteer.connection.toolCount"] = context.tools.length;
      expect(bytes(context.toolsJson)).toBeLessThan(25_000);
    }
  }
  const deferredProxy = await measureMcpContext("run", { toolExposure: "deferred-proxy" });
  metrics["opensteer.run.deferredProxy.toolsJsonBytes"] = bytes(deferredProxy.toolsJson);
  metrics["opensteer.run.deferredProxy.toolCount"] = deferredProxy.tools.length;
  // Antigravity gets this list whole with every conversation, and everything else is one
  // `tool_call` away: a tool added here has to take the place of one agents use less.
  expect(bytes(deferredProxy.toolsJson)).toBeLessThan(25_000);
  const notes = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null };
  const resourcesByCase = {
    tasksOnly: null,
    oneReadWritePlugin: {
      kind: "plugin",
      target: { kind: "installed", pluginId: "fixture" },
      access: "read-write",
    },
    onePhone: {
      kind: "device-thing",
      deviceId: createId("device"),
      thing: "screen",
      access: "read-write",
    },
    oneProfile: { kind: "browser-profile", profileId: createId("browserProfile") },
    oneReadOnlyPlugin: {
      kind: "plugin",
      target: { kind: "installed", pluginId: "plg_9ff5456a-1a0a-4f3a-8624-ad2e56604518" },
      access: "read",
    },
    oneMacApp: {
      kind: "device-thing",
      deviceId: createId("device"),
      thing: deviceThingKey(notes),
      app: notes,
      access: "read-write",
    },
  };
  for (const [name, resource] of Object.entries(resourcesByCase)) {
    const grant = AgentGrantSchema.parse({
      scope: "selected",
      tasks: resource === null,
      resources: resource ? [resource] : [],
    });
    const narrow = await measureMcpContext("connection", { grant });
    metrics[`opensteer.connection.${name}.toolsJsonBytes`] = bytes(narrow.toolsJson);
    metrics[`opensteer.connection.${name}.toolCount`] = narrow.tools.length;
    metrics[`opensteer.connection.${name}.instructionsBytes`] = bytes(narrow.instructions);
  }
  for (const purpose of ["task", "background-job", "voice"] as const) {
    for (const personalContext of [true, false])
      metrics[`runGuide.${purpose}.personalContext.${personalContext}.bytes`] = bytes(
        platformGuideForRun({
          purpose,
          capabilities: all,
          personalContext,
          tools: toolsFor({
            kind: "run",
            capabilities: all,
            accessMode: "full-access",
            personalContext,
          }).map(({ name }) => name),
        }),
      );
  }
  const bundle = await loadAgentSkillBundle(
    fileURLToPath(new URL("../apps/runner/agent-skills", import.meta.url)),
  );
  const skillCatalog = async (names: readonly (typeof opensteerAgentSkillNames)[number][]) =>
    (await renderHarnessSkillCatalog({ skills: planAgentSkills(bundle, names) }))!.replaceAll(
      bundle.rootPath,
      "<bundled-skills>",
    );
  // What one Run is actually sent: its plan's guide and skills, and the
  // production listTools entries its engine is told to enable.
  for (const [name, run] of Object.entries(runPlans)) {
    const input = { purpose: "task" as const, ...run };
    const plan = agentToolsPlanForRun(input);
    // A mode that asks first lists a browser script in place of raw page control.
    const { toolsJson } = await measureMcpContext("run", { accessMode: run.accessMode });
    const advertised = (JSON.parse(toolsJson) as { name: string }[]).filter((tool) =>
      plan.tools.includes(tool.name),
    );
    expect(advertised.map((tool) => tool.name)).toEqual(plan.tools);
    metrics[`runPlan.${name}.injectedTextBytes`] =
      bytes(plan.instructions) +
      bytes(
        await skillCatalog(plan.skills.map((skill) => OpensteerAgentSkillNameSchema.parse(skill))),
      );
    metrics[`runPlan.${name}.advertisedSchemaBytes`] = bytes(JSON.stringify(advertised));

    const sections = platformGuideSectionsForRun({ ...input, tools: plan.tools });
    expect(sections.join("\n\n")).toBe(plan.instructions);
    for (const section of sections) expect(bytes(section)).toBeLessThan(codexEntryBytes);
    expect(plan.instructions.includes(pagesGuideMarker)).toBe(run.capabilities.pages);
    // The guide names a tool only to a Run that has it.
    const everyTool = new Set<string>(agentTools.map((tool) => tool.name));
    for (const [, name] of plan.instructions.matchAll(/`([a-z_]+)`/gu))
      if (everyTool.has(name!)) expect(plan.tools, name).toContain(name);
    for (const capability of Object.keys(capabilityTools) as (keyof typeof capabilityTools)[]) {
      for (const tool of capabilityTools[capability])
        expect(plan.tools.includes(tool)).toBe(run.capabilities[capability]);
    }
    expect(plan.skills.includes("opensteer:browser")).toBe(run.capabilities.pages);
    expect(plan.skills.includes("opensteer:computer-use")).toBe(run.capabilities.computerUse);
    expect(plan.skills.includes("opensteer:memory")).toBe(run.personalContext);
    expect(plan.skills.includes("opensteer:home-setup")).toBe(run.personalContext);
  }
  const deferredProxyPlan = agentToolsPlanForRun({
    purpose: "task",
    ...runPlans["full-access"],
    toolExposure: "deferred-proxy",
  });
  metrics["runPlan.deferredProxy.injectedTextBytes"] =
    bytes(deferredProxyPlan.instructions) +
    bytes(
      await skillCatalog(
        deferredProxyPlan.skills.map((skill) => OpensteerAgentSkillNameSchema.parse(skill)),
      ),
    );
  metrics["bundledSkills.catalogBytes"] = bytes(await skillCatalog(opensteerAgentSkillNames));
  metrics["bundledSkills.bodyBytes"] = 0;
  metrics["bundledSkills.referenceBytes"] = 0;
  metrics["bundledSkills.openaiMetadataBytes"] = 0;
  for (const path of Object.values(bundle.paths)) {
    metrics["bundledSkills.bodyBytes"] += bytes(await readFile(join(path, "SKILL.md"), "utf8"));
    metrics["bundledSkills.openaiMetadataBytes"] += bytes(
      await readFile(join(path, "agents/openai.yaml"), "utf8"),
    );
    if (!(await readdir(path)).includes("references")) continue;
    for (const file of await readdir(join(path, "references"))) {
      if (file.endsWith(".md"))
        metrics["bundledSkills.referenceBytes"] += bytes(
          await readFile(join(path, "references", file), "utf8"),
        );
    }
  }
  await expect(`${JSON.stringify(metrics, null, 2)}\n`).toMatchFileSnapshot(
    "./agent-context-budget.json",
  );
});
