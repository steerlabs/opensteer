import { agentTools } from "@opensteer/agent-tools";
import { retiredNameMessage, retiredNames } from "@opensteer/protocol";
import { commandTable } from "@opensteer/protocol/command-table";
import { describe, expect, it } from "vitest";

// Kept for 0.1.808: the retired names table stays true to this tree.
describe("the names 0.1.808 has that this tree retired", () => {
  const tools = new Set<string>(agentTools.map(({ name }) => name));
  const isCommand = (name: string) => Object.hasOwn(commandTable, name);

  it("names only what this tree no longer answers, each with a replacement it does", () => {
    for (const [name, { now }] of Object.entries(retiredNames)) {
      expect(isCommand(name) || tools.has(name), `${name} is still answered`).toBe(false);
      if (now === "a Request") continue;
      // A command type is replaced by a command type, and a tool by a tool.
      const replaced = name.includes(".") ? isCommand(now) : tools.has(now);
      expect(replaced, `${name} is now ${now}`).toBe(true);
    }
  });

  it("says nothing for any other name", () => {
    expect(retiredNameMessage("app_open")).toBeUndefined();
    expect(retiredNameMessage("plugins.remove")).toBeUndefined();
    expect(retiredNameMessage("toString")).toBeUndefined();
    expect(retiredNameMessage("app.host.deploy")).toBe(
      "app.host.deploy is now plugins.hosted.deploy. An app is now a plugin, and its ID is the same: pass it as pluginId.",
    );
  });
});
