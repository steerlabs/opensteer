// @vitest-environment happy-dom
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { productIconPaths } from "@opensteer/shared/productIcons";
import {
  mockAgentOperationRequestId,
  mockAgentWorkAgents,
  mockConnectedAgents,
  type MockHostClient,
} from "@opensteer/client/mock";
import {
  click,
  client,
  element,
  history,
  mount,
} from "./workspace/workspace.interaction.test-support.js";

const agentsButton = () => element<HTMLButtonElement>(".sidebar__header [data-agents-button]");
const panel = () => document.querySelector<HTMLElement>(".popover--agents");
const rows = () => [...(panel()?.querySelectorAll<HTMLElement>(".agents-menu__row") ?? [])];
const agentRows = () => rows().filter((entry) => entry.dataset.state);
const row = (name: string) =>
  agentRows().find((entry) => entry.querySelector(".agent-row__name")?.textContent === name);
// The seeded Home has one sign-in waiting; the button's own states are read without it.
const { connectionConsent: _waiting, ...noSignIn } = mockConnectedAgents("seeded");
const withAgentWork = (source: MockHostClient) => {
  source.mockAgentWork();
  return source;
};
const seeded = { mock: mockConnectedAgents("seeded"), hostClient: withAgentWork };
const agentView = (entry: HTMLElement) =>
  `/agents/${encodeURIComponent(entry.dataset.connectionId!)}`;
const key = async (target: Element, name: string) =>
  act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
  });

async function openPanel() {
  await click(agentsButton());
  await vi.waitFor(() => expect(rows().length).toBeGreaterThan(0));
}

describe("the header's Connected agents button", () => {
  it("says in words and with its dot when an agent works or asks, and is plain otherwise", async () => {
    await mount("/", { mock: noSignIn });
    expect(agentsButton().getAttribute("aria-label")).toBe("Connected agents");
    expect(agentsButton().querySelector(".agents-button__dot")).toBeNull();
    // Claude works and Grok waits on the person's Allow: the ask is what the dot says.
    await act(async () => client.mockAgentWork());
    await vi.waitFor(() =>
      expect(agentsButton().getAttribute("aria-label")).toMatch(
        /^Connected agents, \d+ working, 1 asking$/u,
      ),
    );
    expect(agentsButton().querySelector(".agents-button__dot--asking")).not.toBeNull();
    // Once nobody asks (Grok stopped, its ask closed with it), the dot is the green of work.
    await act(async () => expect(await client.agentStop(mockAgentWorkAgents.waiting)).toBe(true));
    await vi.waitFor(() =>
      expect(agentsButton().getAttribute("aria-label")).toMatch(/^Connected agents, \d+ working$/u),
    );
    expect(agentsButton().querySelector(".agents-button__dot--working")).not.toBeNull();
  });
});

describe("the Connected agents popover", () => {
  it("lists every agent on one row, where it stands whatever it does, names plain and never a key", async () => {
    await mount("/", seeded);
    await openPanel();
    const states = agentRows().map((entry) => entry.dataset.state);
    expect(states).toContain("asking");
    expect(states).toContain("working");
    // No section labels: one row shape for every agent.
    expect(panel()!.querySelector("h2, h3, .eyebrow")).toBeNull();
    for (const entry of agentRows()) {
      expect(entry.querySelector(".agent-row__name")?.textContent).not.toMatch(/[“”]/u);
      expect(entry.querySelector(".agent-mark svg.icon")).toBeNull();
    }
    // Claude works: its mark wears the working ring, its step shimmers, a green dot at its end.
    const claude = row("Claude")!;
    expect(claude.querySelector(".agent-row__mark .working-ring")).not.toBeNull();
    expect(claude.querySelector(".agent-row__line--working")?.textContent).toBeTruthy();
    expect(claude.querySelector(".agent-row__end .agent-row__dot--working")).not.toBeNull();
    // Grok asks: in amber words, an amber dot.
    const grok = row("Grok")!;
    expect(grok.querySelector(".agent-row__line--asking")).not.toBeNull();
    expect(grok.querySelector(".agent-row__end .agent-row__dot--asking")).not.toBeNull();
    // AgentPay was stopped by the person: it says so, with no dot, and offers no Stop.
    const stopped = row("AgentPay")!;
    expect(stopped.dataset.state).toBe("stopped");
    expect(stopped.querySelector(".agent-row__line--stopped")?.textContent).toBe("Stopped by you");
    expect(stopped.querySelector(".agent-row__dot")).toBeNull();
    expect(stopped.parentElement!.querySelector(".agents-menu__stop")).toBeNull();
    // Stopped comes after those at work and before the quiet ones.
    expect(states.indexOf("stopped")).toBeGreaterThan(states.lastIndexOf("working"));
  });

  it("keeps Connect off with the reason while the company lets no agents connect", async () => {
    await mount("/", seeded);
    await act(async () => client.mockCompany("limited"));
    await openPanel();
    const connect = panel()!.querySelector<HTMLButtonElement>(".agents-menu__connect")!;
    expect(connect.disabled).toBe(true);
    expect(connect.parentElement!.textContent).toBe("ConnectNot allowed by Acme.");
    // The arrows go on past it.
    const manage = panel()!.querySelector(".agents-menu__manage")!;
    rows().at(-1)!.focus();
    await key(document.activeElement!, "ArrowDown");
    expect(document.activeElement).toBe(manage);
  });

  it("opens a working agent's view in the thread pane and closes itself", async () => {
    await mount("/", seeded);
    await openPanel();
    const claude = row("Claude")!;
    await click(claude);
    expect(history.at(-1)?.path).toBe(agentView(claude));
    expect(panel()).toBeNull();
    await vi.waitFor(() =>
      expect(document.querySelector(".agent-view .agent-view__day .trace-line")).not.toBeNull(),
    );
    // Its dock, with Stop, stands at the view's foot.
    expect(document.querySelector(".agent-view .composer-dock .agent-dock__stop")).not.toBeNull();
  });

  it("opens an asking agent's view at what it asks", async () => {
    await mount("/", seeded);
    await openPanel();
    const grok = row("Grok")!;
    await click(grok);
    expect(history.at(-1)?.path).toBe(agentView(grok));
    await vi.waitFor(() =>
      expect(
        document.querySelector(
          `.agent-view .composer-dock .operation-request[data-request-id="${mockAgentOperationRequestId}"]`,
        ),
      ).not.toBeNull(),
    );
  });

  it("opens the view of a quiet agent, never Settings", async () => {
    await mount("/", { mock: mockConnectedAgents("seeded") });
    await openPanel();
    const quiet = agentRows().find((entry) => entry.dataset.state === "quiet")!;
    await click(quiet);
    expect(history.at(-1)?.path).toBe(agentView(quiet));
    expect(panel()).toBeNull();
    await vi.waitFor(() =>
      expect(document.querySelector(".agent-view .agent-dock__status")?.textContent).toMatch(
        /is idle$/u,
      ),
    );
  });

  it("opens a stopped agent's view, where it is resumed", async () => {
    await mount("/", seeded);
    await openPanel();
    const stopped = row("AgentPay")!;
    await click(stopped);
    expect(history.at(-1)?.path).toBe(agentView(stopped));
    await vi.waitFor(() =>
      expect(document.querySelector(".agent-view .agent-dock__resume")).not.toBeNull(),
    );
  });

  it("stops a working agent from its row, with the Stop its view's dock has", async () => {
    await mount("/", seeded);
    await openPanel();
    const stop =
      row("Claude")!.parentElement!.querySelector<HTMLButtonElement>(".agents-menu__stop")!;
    expect(stop.getAttribute("aria-label")).toBe("Stop Claude");
    const dispatch = vi.spyOn(client, "dispatch");
    await click(stop);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent.stop", connectionId: mockAgentWorkAgents.working }),
    );
    await vi.waitFor(() => expect(row("Claude")?.dataset.state).toBe("stopped"));
  });

  it("opens Connect right over the workspace, without leaving it", async () => {
    await mount("/", seeded);
    await openPanel();
    const before = history.at(-1);
    const connect = [...panel()!.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Connect",
    )!;
    await click(connect);
    expect(panel()).toBeNull();
    expect(history.at(-1)).toEqual(before);
    await vi.waitFor(() =>
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Connect"),
    );
    expect(document.querySelector(".sidebar__header")).not.toBeNull();
  });

  it("goes to Manage agents in Settings with the same icon and closes itself", async () => {
    await mount("/", seeded);
    const icon = agentsButton().querySelector('svg[aria-hidden="true"] path');
    expect(icon?.getAttribute("d")).toBe(productIconPaths.agents);
    await openPanel();
    await click(element<HTMLAnchorElement>('.popover--agents [aria-label="Manage agents"]'));
    expect(history.at(-1)?.path).toBe("/settings/external-agents");
    expect(panel()).toBeNull();
    expect(element('a[href="/settings/external-agents"] svg path').getAttribute("d")).toBe(
      productIconPaths.agents,
    );
  });

  it("moves between rows with the arrow keys, each a native button or link, and closes on Escape", async () => {
    await mount("/", seeded);
    await openPanel();
    const [first, second] = rows();
    // Enter opens a row as it does any button or link.
    for (const entry of rows()) expect(["A", "BUTTON"]).toContain(entry.tagName);
    expect(document.activeElement).toBe(first);
    await key(first!, "ArrowDown");
    expect(document.activeElement).toBe(second);
    await key(second!, "ArrowUp");
    expect(document.activeElement).toBe(first);
    // A row's Stop is not an arrow stop: Up from the first row reaches the foot's last control.
    await key(first!, "ArrowUp");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Manage agents");
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(agentsButton());
  });

  it("lists a sign-in waiting first, in the same row, and reviews it on its page", async () => {
    await mount("/", seeded);
    expect(agentsButton().getAttribute("aria-label")).toContain("1 asking to connect");
    await openPanel();
    const waiting = rows()[0]!;
    expect(waiting.dataset.state).toBeUndefined();
    expect(waiting.querySelector(".agents-menu__review")?.textContent).toBe("Review");
    const requestId = mockConnectedAgents("seeded").connectionConsent!.requestId;
    await click(waiting);
    expect(history.at(-1)?.path).toBe(
      `/settings/external-agents/waiting/${encodeURIComponent(requestId)}`,
    );
  });

  it("says so in one calm line when no agent is connected, and still offers Connect", async () => {
    await mount("/", { mock: { connections: [] } });
    await click(agentsButton());
    await vi.waitFor(() =>
      expect(panel()?.textContent).toContain("Connect an agent to see its work here."),
    );
    expect(
      [...panel()!.querySelectorAll("button")].some(
        (button) => button.textContent?.trim() === "Connect",
      ),
    ).toBe(true);
  });
});
