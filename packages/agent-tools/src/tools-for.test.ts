import { opensteerAgentSkillsFor } from "./skills.js";
import {
  AgentGrantSchema,
  createId,
  everythingAgentGrant,
  requestOperationCallsMaxLength,
} from "@opensteer/core";
import { connectionToolDescription } from "./connection-tools.js";
import { computer_use, plugin_call, plugin_execute } from "./tools/index.js";
import { expect, it } from "vitest";
import { connectionToolInput } from "./connection-tools.js";
import { ask_person } from "./tools/person.js";
import { toolsFor } from "./tools-for.js";

it("keeps the Home's review format out of an agent's question", () => {
  const words = { title: "Allow?", detail: "A draft", questions: [{ question: "Allow?" }] };
  const connected = connectionToolInput(ask_person, { scope: "everything" });
  for (const input of [ask_person.input, connected]) {
    expect(input.safeParse(words).success).toBe(true);
    expect(input.safeParse({ ...words, detailFormat: "plain" }).success).toBe(false);
  }
});

it("offers discovery for both browser grants and reserves saved fills for profiles", () => {
  const offered = (resource: unknown) =>
    toolsFor({
      kind: "connection",
      accessMode: "full-access",
      grant: AgentGrantSchema.parse({ scope: "selected", tasks: false, resources: [resource] }),
    })
      .map(({ name }) => name)
      .sort();
  expect(offered({ kind: "browser-profile", profileId: createId("browserProfile") })).toEqual([
    "ask_person",
    "browser_connect",
    "browser_use",
    "card_request",
    "discover",
    "opensteer_command",
    "opensteer_commands",
    "opensteer_plugin_catalog",
    "opensteer_request_read",
    "opensteer_state",
    "saved_login_request",
    "show_to_person",
  ]);
});

it.each(["run", "program"] as const)("describes only the hosted interface to a %s", (kind) => {
  const offered = toolsFor({ kind, accessMode: "approval-required" });
  for (const name of ["computer_use", "plugin_call", "plugin_execute"]) {
    const tool = offered.find((entry) => entry.name === name)!;
    expect(tool.description).not.toMatch(/connected agents|20,000|readOnly/iu);
    expect(tool.description).toContain(name === "computer_use" ? "tab(tabId)" : "plugin_resume");
  }
});

it("keeps the direct call limits and targets in the connected catalog", () => {
  const describe = (tool: Parameters<typeof connectionToolDescription>[0]) =>
    connectionToolDescription(tool, everythingAgentGrant);
  expect(describe(computer_use)).toContain("Pass computerId");
  expect(describe(computer_use)).toContain(requestOperationCallsMaxLength.toLocaleString("en-US"));
  expect(describe(plugin_call)).toContain("one plugin");
  expect(describe(plugin_execute)).toContain("one namespace");
});

it("offers no automation to work without the person's personal context", () => {
  const names = (personalContext: boolean) =>
    toolsFor({
      kind: "run",
      accessMode: "full-access",
      grant: { scope: "selected", tasks: true, resources: [] },
      personalContext,
    })
      .map(({ name }) => name)
      .filter((name) => name.startsWith("opensteer_automation_"));
  expect(names(true)).toContain("opensteer_automation_create");
  expect(names(false)).toEqual([]);
});

it("lists a skill only when the offered tools and capabilities meet its needs", () => {
  const capabilities = { pages: false, tabs: true, apps: true, computerUse: true };
  const skills = (tools: string[], ui = false) =>
    opensteerAgentSkillsFor({ tools, ui, capabilities, personalContext: false });
  expect(skills([])).toEqual(["opensteer:skills"]);
  // A computer alone is not network-device work: that skill publishes plugins.
  expect(skills(["computer_list"])).toEqual(["opensteer:computers", "opensteer:skills"]);
  expect(skills(["computer_use"])).toContain("opensteer:computer-use");
  for (const name of ["plugin_search", "plugin_call", "opensteer_plugin_publish"])
    expect(skills([name])).toContain("opensteer:plugins");
  expect(skills(["plugin_search"])).not.toContain("opensteer:devices");
  expect(skills(["opensteer_plugin_publish"])).toContain("opensteer:devices");
  const commands = ["opensteer_command", "opensteer_state"];
  expect(skills(commands)).not.toContain("opensteer:interface");
  expect(skills(commands, true)).toContain("opensteer:interface");
  expect(skills(["opensteer_automation_create"])).toContain("opensteer:automations");
});
