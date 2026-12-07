// @vitest-environment happy-dom
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { mockConnectedAgents } from "@opensteer/client/mock";
import {
  click,
  client,
  element,
  history,
  mount,
} from "./workspace/workspace.interaction.test-support.js";

const agentsButton = () =>
  element<HTMLButtonElement>('.sidebar__header button[aria-label="Agents"]');
const panel = () => document.querySelector<HTMLElement>(".popover--agents");

describe("the header's Agents door", () => {
  it("reads nothing until opened, then lists each agent with what it last did", async () => {
    const reads: string[] = [];
    await mount("/", {
      mock: mockConnectedAgents("seeded"),
      hostClient: (source) => {
        source.mockAgentWork();
        for (const name of ["connections.list", "connections.activity"] as const) {
          const read = source.rpc[name].bind(source.rpc) as (...args: unknown[]) => unknown;
          Object.defineProperty(source.rpc, name, {
            configurable: true,
            value: (...args: unknown[]) => {
              reads.push(name);
              return read(...args);
            },
          });
        }
        return source;
      },
    });
    expect(panel()).toBeNull();
    expect(reads).toEqual([]);

    await click(agentsButton());
    expect(agentsButton().getAttribute("aria-expanded")).toBe("true");
    await vi.waitFor(() =>
      expect(panel()?.querySelectorAll(".agents-menu__agent").length).toBeGreaterThan(0),
    );
    expect(reads).toContain("connections.list");
    // Every standing agent is listed, each linking to its own page; only the four most recently
    // used have their activity read, and each shows at most its three newest entries.
    const agents = [...panel()!.querySelectorAll<HTMLAnchorElement>(".agents-menu__who")];
    expect(agents.length).toBeGreaterThan(4);
    for (const agent of agents)
      expect(agent.getAttribute("href")).toMatch(/^\/settings\/external-agents\/mcn_/u);
    await vi.waitFor(() =>
      expect(panel()!.querySelectorAll(".agents-menu__event").length).toBeGreaterThan(0),
    );
    expect(reads.filter((name) => name === "connections.activity").length).toBeLessThanOrEqual(4);
    for (const group of panel()!.querySelectorAll(".agents-menu__activity"))
      expect(group.querySelectorAll(".agents-menu__event").length).toBeLessThanOrEqual(3);
    // Nothing here acts on an agent: no Stop, no Disconnect, no answer.
    expect(
      [...panel()!.querySelectorAll("button")].map((button) => button.textContent?.trim()),
    ).toEqual([]);
  });

  it("opens Settings from Manage and closes itself", async () => {
    await mount("/", { mock: mockConnectedAgents("seeded") });
    await click(agentsButton());
    const manage = await vi.waitFor(() => element<HTMLAnchorElement>(".agents-menu__manage"));
    await click(manage);
    expect(history.at(-1)?.path).toBe("/settings/external-agents");
    expect(panel()).toBeNull();
  });

  it("closes on Escape and returns focus to the button", async () => {
    await mount("/", { mock: mockConnectedAgents("seeded") });
    await click(agentsButton());
    expect(panel()).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(agentsButton());
  });

  it("offers a way to connect one when none is connected", async () => {
    await mount("/", { mock: { connections: [] } });
    await click(agentsButton());
    await vi.waitFor(() => expect(panel()?.textContent).toContain("No agents connected."));
    const connect = [...panel()!.querySelectorAll("a")].find(
      (link) => link.textContent === "Connect one",
    );
    expect(connect?.getAttribute("href")).toBe("/settings/external-agents");
  });
});

describe("the Needs you strip above Tasks", () => {
  const strip = () => document.querySelector<HTMLButtonElement>(".side-needs-strip");

  it("says the one thing waiting, or how many and who asks, and opens Needs you", async () => {
    await mount("/", {
      mock: mockConnectedAgents("seeded"),
      hostClient: (source) => {
        source.mockAgentWork({ livePanel: "needs-you" });
        return source;
      },
    });
    const count = client.getSnapshot().needsYou!.count;
    expect(count).toBeGreaterThan(0);
    const label = strip()!.getAttribute("aria-label")!;
    if (count === 1) expect(label).toMatch(/^Needs you: /u);
    else {
      expect(label).toBe(`${count} need you. Open Needs you`);
      expect(strip()!.querySelectorAll(".side-needs-strip__marks > *").length).toBe(
        Math.min(3, client.getSnapshot().needsYou!.entries.length),
      );
    }
    // It sits above Tasks, outside the Tasks list.
    const tasks = element(".side-section--tasks");
    expect(strip()!.compareDocumentPosition(tasks) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await click(strip()!);
    expect(element('[role="dialog"]').textContent).toContain("Needs you");
  });
});
