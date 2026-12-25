import { opensteerAgentSkillsFor } from "./skills.js";
import { AgentGrantSchema, createId } from "@opensteer/core";
import { expect, it } from "vitest";
import { toolsFor } from "./tools-for.js";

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
