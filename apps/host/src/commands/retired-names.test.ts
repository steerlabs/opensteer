import { agentTools } from "@opensteer/agent-tools";
import {
  retiredCommand,
  retiredCommandNames,
  retiredTool,
  retiredToolNames,
} from "@opensteer/protocol";
import { commandTable } from "@opensteer/protocol/command-table";
import { describe, expect, it } from "vitest";

// Kept for 0.1.808: the retired names tables stay true to this tree.
describe("the names 0.1.808 has that this tree retired", () => {
  const tools = new Set<string>(agentTools.map(({ name }) => name));
  const isCommand = (name: string) => Object.hasOwn(commandTable, name);

  it("names only retired command types, each replaced by a command type or heldWith commands", () => {
    for (const [name, entry] of Object.entries(retiredCommandNames)) {
      expect(isCommand(name) || tools.has(name), `${name} is still answered`).toBe(false);
      expect(retiredTool(name), `${name} must not match as a tool`).toBeUndefined();
      const heldWith = "heldWith" in entry ? entry.heldWith : undefined;
      if (heldWith) {
        expect(heldWith.length, `${name} must declare heldWith commands`).toBeGreaterThan(0);
        for (const required of heldWith)
          expect(isCommand(required), `${name} -> ${required}`).toBe(true);
      } else {
        expect(isCommand(entry.now), `${name} is now ${entry.now}`).toBe(true);
      }
    }
  });

  it("names only retired agent tools, each replaced by a live tool", () => {
    for (const [name, { now }] of Object.entries(retiredToolNames)) {
      expect(isCommand(name) || tools.has(name), `${name} is still answered`).toBe(false);
      expect(retiredCommand(name), `${name} must not match as a command`).toBeUndefined();
      expect(tools.has(now), `${name} is now ${now}`).toBe(true);
    }
  });

  it("says nothing for any other name", () => {
    expect(retiredTool("app_open")).toBeUndefined();
    expect(retiredTool("plugins.remove")).toBeUndefined();
    expect(retiredTool("toString")).toBeUndefined();
    expect(retiredCommand("app_open")).toBeUndefined();
    expect(retiredCommand("plugins.remove")).toBeUndefined();
    expect(retiredCommand("toString")).toBeUndefined();
    expect(retiredCommand("app.host.deploy")?.message).toBe(
      "app.host.deploy is now plugins.hosted.deploy. An app is now a plugin, and its ID is the same: pass it as pluginId.",
    );
  });
});
