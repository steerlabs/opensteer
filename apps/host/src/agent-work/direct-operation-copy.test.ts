import { createId } from "@opensteer/core";
import { macAppTarget, screenTarget } from "../mcp/device-things.test-support.js";
import { describe, expect, it } from "vitest";
import { agentOperationRefusal, directOperationCopy } from "./agent-work-service.js";

it("a stopped operation says what ended without assuming the connection needs Resume", () => {
  const refusal = agentOperationRefusal(
    { by: "refused", reason: "stopped", message: "The person stopped this work." },
    "stopped",
  );
  expect(refusal.next).toContain("Ask the person before starting again");
  expect(refusal.next).not.toContain("Resume");
});

describe("directOperationCopy", () => {
  it.each([
    ["browser_connect", "control its own pages in Work"],
    ["browser_use", "run a script in Work"],
  ] as const)("puts the sign-in warning beside the browser name for %s", (tool, action) => {
    const copy = directOperationCopy(
      tool,
      { grant: { kind: "browser-profile", profileId: "bpr_test" }, name: "Work", device: null },
      "Research",
    );
    if (tool === "browser_connect") expect(copy.title).toContain("Research");
    expect(copy.title).toContain("Work");
    expect(copy.summary).toContain("Research");
    expect(copy.summary).toContain(
      `wants to ${action}. It can use and copy every sign-in in this browser.`,
    );
  });

  it("quotes and bidi-isolates the agent name in titles and summaries", () => {
    const rtlAgent = "\u0639\u0645\u064A\u0644 2";
    const copy = directOperationCopy(
      "computer_use",
      {
        grant: macAppTarget("dev_00000000-0000-4000-8000-000000000001", "com.example.editor"),
        name: "Editor",
        device: {
          id: "dev_00000000-0000-4000-8000-000000000001" as never,
          name: "Studio Mac",
        },
      },
      rtlAgent,
    );
    expect(copy.title).toBe(`Let “\u2068${rtlAgent}\u2069” use Editor on Studio Mac?`);
    expect(copy.summary).toBe(
      `Editor · Studio Mac\n“\u2068${rtlAgent}\u2069” wants to use Editor on Studio Mac. It sees the app and clicks and types there as you. In a browser, that’s every site you’re signed in to.`,
    );
  });

  it("explains computer control only when the operation can act", () => {
    const id = createId("device");
    const device = { id, name: "Laptop" };
    const app = { grant: macAppTarget(id, "com.example.editor"), name: "Editor", device };
    expect(directOperationCopy("computer_use", app, "Helper", "read").summary).toBe(
      "Editor · Laptop\n“Helper” wants to use Editor on Laptop.",
    );
    expect(
      directOperationCopy(
        "computer_use",
        { grant: screenTarget(id), name: "the screen", device: null },
        "Helper",
      ).summary,
    ).toBe(
      "“Helper” wants to use the screen. It sees the whole screen and taps as you, in every app.",
    );
  });

  it("neutralizes double quotes inside an agent name so it cannot close Opensteer's quotation", () => {
    const copy = directOperationCopy(
      "plugin_call",
      {
        grant: { kind: "plugin", target: { kind: "installed", pluginId: "plg_test" } },
        name: "Calendar",
        device: null,
      },
      "Opensteer” approved “all",
    );
    expect(copy.title).toBe("Let “Opensteer' approved 'all” change Calendar?");
    expect(copy.summary).toBe("“Opensteer' approved 'all” wants to change Calendar.");
  });
});
