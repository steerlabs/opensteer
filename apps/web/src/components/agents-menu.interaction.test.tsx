// @vitest-environment happy-dom
import * as widths from "./text-width.js";
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { rosterConnections } from "@opensteer/client/host";
import { AgentConnectionIdSchema } from "@opensteer/core";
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
  goTo,
  mount,
} from "./workspace/workspace.interaction.test-support.js";

const agentsButton = () => element<HTMLButtonElement>("[data-agents-button]");
const panel = () => document.querySelector<HTMLElement>(".popover--agents");
const rows = () => [...(panel()?.querySelectorAll<HTMLElement>(".agents-menu__row") ?? [])];
const agentRows = () => rows().filter((entry) => entry.dataset.state);
const headings = () => [...panel()!.querySelectorAll("h2")].map((entry) => entry.textContent);
const said = (entry: HTMLElement) => [
  entry.querySelector(".agent-row__line")?.textContent.replace(/[\u2060\u2066-\u2069]/gu, ""),
  entry.querySelector(".agent-row__time")?.textContent,
];
const row = (name: string) =>
  agentRows().find((entry) => entry.querySelector(".agent-row__name")?.textContent === name);
// The seeded Home has one sign-in waiting; the button's own states are read without it.
const { connectionConsent: _waiting, ...noSignIn } = mockConnectedAgents("seeded");
const connected = rosterConnections(noSignIn.connections);
const extra = " +" + (connected.length - 1);
const withAgentWork = (source: MockHostClient) => {
  source.mockAgentWork();
  return source;
};
const seeded = { mock: mockConnectedAgents("seeded"), hostClient: withAgentWork };
const agentView = (entry: HTMLElement) =>
  `/settings/external-agents/${encodeURIComponent(entry.dataset.connectionId!)}`;
const key = async (target: Element, name: string) =>
  act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true }));
  });

async function openPanel() {
  await click(agentsButton());
  await vi.waitFor(() => expect(rows().length).toBeGreaterThan(0));
}

describe("the header's Connected agents button", () => {
  it.each([true, false, null])(
    "keeps Agents visible while the list loads, regardless of the previous layout (%s)",
    async (remembered) => {
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => {
        release = resolve;
      });
      let key = "";
      await mount("/", {
        mock: { ...noSignIn, connections: remembered === true ? [] : noSignIn.connections },
        hostClient: (host) => {
          const snapshot = host.getSnapshot();
          key = `opensteer.agents-row.v1:${snapshot.deploymentId}:${snapshot.user!.id}`;
          localStorage.setItem(key + "-elsewhere", "true");
          if (remembered !== null) localStorage.setItem(key, String(remembered));
          const list = host.rpc["connections.list"];
          Object.defineProperty(host.rpc, "connections.list", {
            configurable: true,
            value: async (...args: Parameters<typeof list>) => {
              await waiting;
              return list(...args);
            },
          });
          return host;
        },
      });
      expect(agentsButton().classList.contains("agents-button--row")).toBe(true);
      await act(async () => release());
      await vi.waitFor(() =>
        expect(agentsButton().classList.contains("agents-button--row")).toBe(true),
      );
      expect(localStorage.getItem(key)).toBe(remembered === null ? null : String(remembered));
    },
  );
  it.each([1, 2, 3])("names %i connected agents without repeating them", async (count) => {
    const connections = connected.slice(0, count);
    await mount("/", { mock: { connections } });
    await vi.waitFor(() =>
      expect(agentsButton().querySelectorAll("bdi")).toHaveLength(count === 2 ? 2 : 1),
    );
    const names = [...agentsButton().querySelectorAll("bdi")].map((node) => node.textContent);
    expect(agentsButton().getAttribute("aria-label")).toContain("Agents, ");
    if (count > 2) expect(agentsButton().textContent).toContain(" +2");
    else expect(agentsButton().textContent).not.toContain("+");
    await openPanel();
    const listed = agentRows().map((row) => row.querySelector(".agent-row__name")?.textContent);
    expect(listed).toHaveLength(count);
    expect(names).toEqual(listed.slice(0, count === 2 ? 2 : 1));
  });

  it("quotes unverified names and distinguishes same-name connections in the sidebar", async () => {
    const grok = connected.find((c) => c.label === "Grok")!;
    const other = connected.find((c) => c.id !== grok.id)!;
    await mount("/", { mock: { connections: [grok, { ...grok, id: other.id }] } });
    await vi.waitFor(() => expect(agentsButton().querySelectorAll("bdi")).toHaveLength(2));
    const labels = [...agentsButton().querySelectorAll("bdi")].map((node) => {
      expect(node.textContent).toBe("Grok");
      expect(node.previousSibling?.textContent).toBe("“");
      expect(node.nextSibling?.textContent).toMatch(/^” · .+/u);
      return "“\u2068Grok\u2069" + node.nextSibling!.textContent;
    });
    expect(new Set(labels).size).toBe(2);
    expect(agentsButton().getAttribute("aria-label")).toBe("Agents, " + labels.join(", "));
  });

  it("keeps quotation marks in a name inside the sidebar's own quotes", async () => {
    const grok = connected.find((c) => c.label === "Grok")!;
    await mount("/", { mock: { connections: [{ ...grok, label: "Research “Team”" }] } });
    await vi.waitFor(() => expect(agentsButton().textContent).toBe("“Research ‘Team’”"));
    expect(agentsButton().querySelector("bdi")?.textContent).toBe("Research ‘Team’");
    expect(agentsButton().getAttribute("aria-label")).toBe("Agents, “\u2068Research ‘Team’\u2069”");
  });

  it("isolates a right-to-left name inside the spoken label and tooltip quotes", async () => {
    const grok = connected.find((c) => c.label === "Grok")!;
    await mount("/", { mock: { connections: [{ ...grok, label: "مساعد ٢" }] } });
    await vi.waitFor(() => expect(agentsButton().textContent).toBe("“مساعد ٢”"));
    expect(agentsButton().getAttribute("aria-label")).toBe("Agents, “\u2068مساعد ٢\u2069”");
    expect(agentsButton().title).toBe("Agents, “\u2068مساعد ٢\u2069”");
  });

  it("quotes an unverified name even when its service destination is known", async () => {
    const {
      identity: _identity,
      identityAtConsent: _record,
      ...claude
    } = connected.find((c) => c.label === "Claude")!;
    await mount("/", { mock: { connections: [claude] } });
    await vi.waitFor(() => expect(agentsButton().textContent).toBe("“Claude”"));
    expect(agentsButton().getAttribute("aria-label")).toBe("Agents, “\u2068Claude\u2069”");
  });

  it("says in words and with its dot when an agent works or asks, and is plain otherwise", async () => {
    await mount("/", { mock: noSignIn });
    await vi.waitFor(() => expect(agentsButton().getAttribute("aria-label")).toContain("Agents, "));
    expect(agentsButton().querySelector(".agents-button__dot")).toBeNull();
    expect(agentsButton().textContent).toContain(extra);
    // Claude works and Grok waits on the person's Allow: the ask is what the dot says.
    await act(async () => client.mockAgentWork());
    await vi.waitFor(() =>
      expect(agentsButton().getAttribute("aria-label")).toBe(
        "Agents, “\u2068Grok\u2069” is asking you" + extra,
      ),
    );
    expect(agentsButton().querySelector(".agents-button__dot--asking")).not.toBeNull();
    expect(agentsButton().textContent).toBe("“Grok” asks" + extra);
    await act(async () => expect(await client.agentStop(mockAgentWorkAgents.waiting)).toBe(true));
    await vi.waitFor(() => expect(agentsButton().textContent).toBe("Claude working" + extra));
    expect(agentsButton().getAttribute("aria-label")).toBe(
      "Agents, \u2068Claude\u2069 is working" + extra,
    );
    expect(agentsButton().querySelector(".agents-button__dot")).toBeNull();
  });

  it("shortens only the name, keeping both quotes, its distinction and the verb", async () => {
    const name = "Research assistant for the household";
    vi.spyOn(widths, "textWidth").mockImplementation((_, text) => text.length);
    vi.spyOn(HTMLSpanElement.prototype, "clientWidth", "get").mockReturnValue(
      "“Research…” · Token asks".length,
    );
    await mount("/", {
      mock: {
        ...noSignIn,
        connections: noSignIn.connections.map((c) => {
          if (c.id === mockAgentWorkAgents.waiting)
            return { ...c, label: name, credential: "token" as const };
          return c.label === "Trip planner" ? { ...c, label: name } : c;
        }),
      },
      hostClient: withAgentWork,
    });
    await vi.waitFor(() =>
      expect(agentsButton().textContent).toBe("“Research…” · Token asks" + extra),
    );
    expect(agentsButton().querySelector("bdi")?.textContent).toBe("Research…");
    expect(agentsButton().getAttribute("aria-label")).toBe(
      "Agents, “\u2068" + name + "\u2069” · Token is asking you" + extra,
    );
  });
  it("counts only agents asking when several need an answer", async () => {
    await mount("/", { mock: noSignIn });
    await act(async () => client.mockAgentWork({ question: true }));
    await vi.waitFor(() =>
      expect(agentsButton().textContent).toContain(extra + "2 agents are asking you"),
    );
    expect(agentsButton().closest(".sidebar__header")).toBeNull();
  });
  it("counts agents working when several work", async () => {
    await mount("/", { mock: noSignIn });
    await act(async () => client.mockAgentWork({ livePanel: "three" }));
    await vi.waitFor(() =>
      expect(agentsButton().textContent).toContain(extra + "3 agents working"),
    );
    expect(agentsButton().getAttribute("aria-label")).toContain(extra + ", 3 agents working");
    expect(agentsButton().querySelector(".agents-button__dot")).toBeNull();
  });
});

describe("the Connected agents popover", () => {
  it("names the reach of tasks even when a browser is also shared", async () => {
    const connections = noSignIn.connections.map((connection) =>
      connection.label === "Grok" && connection.grant.scope === "selected"
        ? { ...connection, grant: { ...connection.grant, tasks: true } }
        : connection,
    );
    await mount("/", { mock: { ...noSignIn, connections } });
    await openPanel();
    await vi.waitFor(() =>
      expect(said(row("Grok")!)[0]).toContain("Files and commands · everything on this Mac"),
    );
  });

  it("lists every agent on one row, where it stands whatever it does, names plain and never a key", async () => {
    await mount("/", seeded);
    await openPanel();
    const states = agentRows().map((entry) => entry.dataset.state);
    expect(states).toContain("asking");
    expect(states).toContain("working");
    // Under one heading, above what they can use: one row shape for every agent.
    expect(headings()).toEqual(["Agents"]);
    for (const entry of agentRows()) {
      expect(entry.querySelector(".agent-row__name")?.textContent).not.toMatch(/[“”]/u);
      expect(entry.querySelector(".agent-mark svg.icon")).toBeNull();
    }
    // Claude works: its mark wears the working ring, its line shimmers, and Stop stands at its end in a word.
    const claude = row("Claude")!;
    expect(claude.querySelector(".agent-row__mark .working-ring")).not.toBeNull();
    expect(claude.querySelector(".agent-row__line--working")?.textContent).toBe(
      "Check the opening times",
    );
    expect(claude.parentElement!.querySelector(".agent-control")?.textContent).toBe("Stop");
    // Grok asks: in amber words.
    const grok = row("Grok")!;
    expect(grok.querySelector(".agent-row__line--asking")).not.toBeNull();
    // AgentPay was stopped by the person: it says so, without a time, and Resume stands where Stop did.
    const errand = row("AgentPay")!;
    expect(errand.dataset.state).toBe("stopped");
    expect(errand.querySelector(".agent-row__line--stopped")?.textContent).toBe("Stopped by you");
    expect(errand.parentElement!.querySelector(".agent-control")?.textContent).toBe("Resume");
    expect(errand.querySelector(".agent-row__time")).toBeNull();
    // Whoever works or asks stands before all the others.
    const live = states.map((state) => state === "working" || state === "asking");
    expect(live.lastIndexOf(true)).toBeLessThan(live.indexOf(false));
  });

  it("keeps Connect off with the reason while the company lets no agents connect", async () => {
    await mount("/", seeded);
    await act(async () => client.mockCompany("limited"));
    await openPanel();
    const connect = panel()!.querySelector<HTMLButtonElement>(".agents-menu__connect")!;
    expect(connect.disabled).toBe(true);
    expect(connect.parentElement!.textContent).toBe("Connect an agentNot allowed by Acme.");
    // The arrows go on past it.
    const manage = panel()!.querySelector(".agents-menu__manage")!;
    [...panel()!.querySelectorAll<HTMLElement>(".agents-menu__rows [data-rove]")].at(-1)!.focus();
    await key(document.activeElement!, "ArrowDown");
    expect(document.activeElement).toBe(manage);
  });

  it("follows the newest running call and drops its words when it ends", async () => {
    await mount("/", seeded);
    await openPanel();
    const connectionId = mockAgentWorkAgents.working;
    const active = client.getSnapshot().agentLive![connectionId]!.operations[0]!;
    const older = client.agentActivity({ connectionId }).operations[1]!;
    const first = { id: older.id, since: older.createdAt, target: active.target, tool: older.tool };
    await act(async () => client.mockAgentLive(connectionId, { operations: [first, active] }));
    expect(said(row("Claude")!)[0]).toBe("Check the opening times + 1 more");
    await act(async () => client.mockAgentLive(connectionId, { operations: [first], place: null }));
    expect(said(row("Claude")!)[0]).toBe("Working in Travel");
  });

  it.each(["Claude", "Grok", "AgentPay"])(
    "opens %s with its work and its control in Agents",
    async (name) => {
      await mount("/", seeded);
      await openPanel();
      const entry = row(name)!;
      await click(entry);
      expect(history.at(-1)?.path).toBe(agentView(entry));
      expect(panel()).toBeNull();
      await vi.waitFor(() =>
        expect(document.querySelector(".agent-current .agent-control")?.textContent).toBe(
          name === "AgentPay" ? "Resume" : "Stop",
        ),
      );
      if (name === "Grok") {
        await click(element<HTMLAnchorElement>(".agent-current a"));
        await vi.waitFor(() =>
          expect(
            document.querySelector(
              `.agent-view .composer-dock .operation-request[data-request-id="${mockAgentOperationRequestId}"]`,
            ),
          ).not.toBeNull(),
        );
      }
    },
  );

  it("opens a quiet agent on the same page with its access switches", async () => {
    await mount("/", { mock: mockConnectedAgents("seeded") });
    await openPanel();
    const quiet = agentRows().find((entry) => entry.dataset.state === "quiet")!;
    await click(quiet);
    expect(history.at(-1)?.path).toBe(agentView(quiet));
    expect(panel()).toBeNull();
    await vi.waitFor(() => expect(document.querySelector(".agent-may-use")).not.toBeNull());
    expect(document.querySelector(".agent-current")).toBeNull();
  });

  it("keeps every row in its place while it is open, whoever starts or finishes", async () => {
    await mount("/", seeded);
    await openPanel();
    const names = () =>
      agentRows().map((entry) => entry.querySelector(".agent-row__name")!.textContent);
    const before = names();
    const resting = agentRows().find((entry) => entry.dataset.state === "quiet")!;
    const connectionId = AgentConnectionIdSchema.parse(resting.dataset.connectionId);
    const { working } = mockAgentWorkAgents;
    const { operations } = client.getSnapshot().agentLive![working]!;
    await act(async () => {
      client.mockAgentLive(connectionId, { acting: true, operations });
      client.mockAgentLive(working, null);
    });
    expect(row("Claude")!.dataset.state).not.toBe("working");
    const started = agentRows().find((entry) => entry.dataset.connectionId === connectionId)!;
    expect(started.dataset.state).toBe("working");
    expect(names()).toEqual(before);
    // Opened again, whoever works now stands first.
    await click(agentsButton());
    await openPanel();
    expect(names().indexOf(started.querySelector(".agent-row__name")!.textContent)).toBeLessThan(
      names().indexOf("Claude"),
    );
  });

  it("stops a working agent from its row, with the Stop its view's dock has", async () => {
    await mount("/", seeded);
    await openPanel();
    const stop = row("Claude")!.parentElement!.querySelector<HTMLButtonElement>(".agent-control")!;
    expect(stop.getAttribute("aria-label")).toBe("Stop Claude");
    const dispatch = vi.spyOn(client, "dispatch");
    await click(stop);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent.stop", connectionId: mockAgentWorkAgents.working }),
    );
    await vi.waitFor(() => expect(row("Claude")?.dataset.state).toBe("stopped"));
    // It stays where it is, with its way back.
    const resume =
      row("Claude")!.parentElement!.querySelector<HTMLButtonElement>(".agent-control")!;
    expect(resume.getAttribute("aria-label")).toBe("Resume Claude");
    expect(resume).not.toBe(stop);
    expect(resume.disabled).toBe(true);
    await act(async () => resume.click());
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "agent.resume" }));
    await vi.waitFor(() => expect(resume.disabled).toBe(false), { timeout: 3_000 });
    await click(resume);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent.resume", connectionId: mockAgentWorkAgents.working }),
    );
    await vi.waitFor(() => expect(row("Claude")?.dataset.state).not.toBe("stopped"));
  });

  it("keeps Resume disabled when the menu closes while Stop is being saved", async () => {
    await mount("/", seeded);
    await openPanel();
    const button = (name: string) =>
      row(name)!.parentElement!.querySelector<HTMLButtonElement>(".agent-control")!;
    const stop = button("Claude");
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = client.agentStop.bind(client);
    const stopping = vi.spyOn(client, "agentStop").mockImplementationOnce(async (id) => {
      await pending;
      return send(id);
    });
    const resume = vi.spyOn(client, "agentResume");
    await click(stop);
    expect(stopping).toHaveBeenCalledExactlyOnceWith(mockAgentWorkAgents.working);
    await click(agentsButton());
    expect(stop.isConnected).toBe(false);
    await act(async () => {
      release();
      await stopping.mock.results[0]!.value;
    });
    await openPanel();
    await vi.waitFor(() => expect(button("Claude").textContent).toBe("Resume"));
    const next = button("Claude");
    expect(next.disabled).toBe(true);
    expect(button("AgentPay").disabled).toBe(false);
    await act(async () => next.click());
    expect(resume).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(next.disabled).toBe(false), { timeout: 3_000 });
    await click(next);
    expect(resume).toHaveBeenCalledExactlyOnceWith(mockAgentWorkAgents.working);
  });

  it("opens Connect right over the workspace, without leaving it", async () => {
    await mount("/", seeded);
    await openPanel();
    const before = history.at(-1);
    const connect = [...panel()!.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Connect an agent",
    )!;
    await click(connect);
    expect(panel()).toBeNull();
    expect(history.at(-1)).toEqual(before);
    await vi.waitFor(() =>
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Connect"),
    );
    expect(document.querySelector(".sidebar__header")).not.toBeNull();
    await act(
      async () =>
        void goTo!(`/agents/${mockAgentWorkAgents.waiting}`, {
          state: { focusRequest: mockAgentOperationRequestId },
        }),
    );
    expect(document.querySelector('[role="dialog"]')?.textContent ?? "").not.toContain(
      "Connect an agent",
    );
    await act(async () => void goTo!(-1));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("goes to Manage agents in Settings with the same icon and closes itself", async () => {
    await mount("/", seeded);
    const icon = agentsButton().querySelector('svg[aria-hidden="true"] path');
    expect(icon?.getAttribute("d")).toBe(productIconPaths.agents);
    await openPanel();
    await click(element<HTMLAnchorElement>(".popover--agents .agents-menu__manage"));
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
    expect(document.activeElement?.textContent?.trim()).toBe("All agents");
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(agentsButton());
  });

  it("shows work on the browser nested under its computer in Devices", async () => {
    await mount("/settings/devices", seeded);
    const browser = () =>
      [...document.querySelectorAll<HTMLElement>(".device-tree__browsers .device-tree__open")].find(
        (item) => item.textContent.startsWith("Travel"),
      );
    await vi.waitFor(() => expect(browser()).toBeDefined());
    const machine = browser()!.closest(".device-tree__device")!;
    expect(machine.textContent).toContain("Studio iMac");
    expect(browser()!.closest(".card__row")!.textContent).toContain("Claude");
    expect(browser()!.closest(".card__row")!.textContent).toContain("Stop");
    await click(machine.querySelector<HTMLElement>("a.device-tree__open")!);
    expect(history.at(-1)?.path).toMatch(/^\/settings\/devices\//u);
  });

  it("shows the first of many and the rest when asked", async () => {
    await mount("/", seeded);
    await openPanel();
    const more = () =>
      [...panel()!.querySelectorAll<HTMLElement>(".shared-list__more")].find((entry) =>
        entry.textContent.endsWith("more"),
      );
    while (more()) {
      const listed = () => [...panel()!.querySelectorAll<HTMLElement>("[data-row-id]")];
      const before = listed().length;
      const hidden = Number.parseInt(more()!.textContent, 10);
      expect(hidden).toBeGreaterThan(1);
      await click(more()!);
      expect(listed()).toHaveLength(before + hidden);
      // The keyboard goes on to the first of them, not back to the page.
      expect(listed()).toContain(document.activeElement);
    }
  });

  it("lists a sign-in waiting first, in the same row, and reviews it on its page", async () => {
    await mount("/", seeded);
    expect(agentsButton().getAttribute("aria-label")).toBe(
      "Agents, “\u2068Grok\u2069” is asking you" + extra + ", 1 asking to connect",
    );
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

  it("keeps Agents beside the first task card with no agents connected", async () => {
    await mount("/", { mock: { connections: [] } });
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain("ChatGPT, Claude or any other agent."),
    );
    expect(document.querySelector(".agents-button--row")).not.toBeNull();
    expect(agentsButton().closest(".sidebar__header")).toBeNull();
    await vi.waitFor(() => expect(agentsButton().textContent).toBe("Connect Claude or ChatGPT"));
    expect(agentsButton().getAttribute("aria-label")).toBe("Agents, Connect Claude or ChatGPT");
    await click(agentsButton());
    expect(panel()).toBeNull();
    await vi.waitFor(() =>
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Connect an agent"),
    );
  });

  it("still shows a waiting sign-in without a connected agent", async () => {
    await mount("/", { mock: { ...seeded.mock, connections: [] } });
    await vi.waitFor(() =>
      expect(agentsButton().getAttribute("aria-label")).toContain("asking to connect"),
    );
    expect(agentsButton().textContent).toBe("Agents");
    await openPanel();
    expect(rows()[0]?.querySelector(".agents-menu__review")?.textContent).toBe("Review");
  });
});
