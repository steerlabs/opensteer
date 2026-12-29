// @vitest-environment happy-dom
import {
  MockHostClient,
  mockAgentOperationRequestId,
  mockAgentQuestionRequestId,
  mockAgentWorkAgents,
  mockConnectedAgents,
} from "@opensteer/client/mock";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ShellContext } from "./app-shell.js";
import type { SettingsView } from "./settings/primitives.js";
import { ExternalAgentsSection } from "./settings/sections/external-agents.js";
import { placeList } from "@opensteer/client/host";
import {
  client,
  goTo,
  history,
  mount,
  tabSearch,
} from "./workspace/workspace.interaction.test-support.js";

const withAgentWork = (source: MockHostClient) => {
  source.mockAgentWork();
  return source;
};
const options = { mock: mockConnectedAgents("seeded"), hostClient: withAgentWork };
const { working: claude, waiting: grok } = mockAgentWorkAgents;
/** A connected agent's view, where what it asks is answered. */
const agentView = (connectionId: string) => `/agents/${encodeURIComponent(connectionId)}`;
/** A button by its words, or by its accessible name where its words are shorter. */
const button = (name: string | RegExp, parent: ParentNode = document) =>
  [...parent.querySelectorAll("button")].find((entry) =>
    [entry.textContent?.trim() ?? "", entry.getAttribute("aria-label") ?? ""].some((said) =>
      typeof name === "string" ? said === name : name.test(said),
    ),
  );
const dock = () => document.querySelector<HTMLElement>(".agent-view .composer-dock");

afterEach(() => {
  vi.useRealTimers();
});

describe("a tab a connected agent uses", () => {
  const tabOf = (connectionId: string) => {
    const place = placeList(client.getSnapshot()).find(
      (item) =>
        item.kind === "page" &&
        item.occupants.some(
          ({ owner }) => owner.kind === "agent" && owner.connectionId === connectionId,
        ),
    );
    if (!place) throw new Error("No tab for this agent");
    return place;
  };
  const marks = (connectionId: string) => [
    ...document.querySelectorAll<HTMLButtonElement>(
      `.occupant-mark--agent[data-connection-id="${connectionId}"]`,
    ),
  ];

  it("wears the agent's own mark, ringed while it acts, and opens its view from it", async () => {
    await mount("/", options);
    const tab = tabOf(claude);
    await vi.waitFor(() => expect(marks(claude).length).toBeGreaterThan(0));
    const mark = marks(claude)[0]!;
    // Its mark, not a task's: the agent's glyph, ringed while it acts, named for the person.
    expect(mark.querySelector(".agent-mark")).not.toBeNull();
    expect(mark.querySelector(".task-mark")).toBeNull();
    expect(mark.querySelector(".working-ring")).not.toBeNull();
    await vi.waitFor(() =>
      expect(mark.getAttribute("aria-label")).toMatch(
        new RegExp(`^Open Claude at ${tab.title}`, "u"),
      ),
    );
    await act(async () => mark.click());
    // That place and the agent's view, as one entry.
    expect(history.at(-1)?.path).toBe(agentView(claude));
    expect(history.at(-1)?.search).toContain(`tab=${tab.key}`);
    await vi.waitFor(() => expect(dock()?.querySelector(".agent-dock")).not.toBeNull());
  });

  it("draws nothing over the page; its mark on the tab opens its view at what it asks", async () => {
    await mount("/", options);
    await act(async () => goTo!(`/${tabSearch(tabOf(grok))}`));
    await vi.waitFor(() => expect(document.querySelector(".place")).not.toBeNull());
    expect(document.querySelector(".place [role=status] button")).toBeNull();
    expect(document.querySelector(".place")!.textContent).not.toContain("Answer");
    await vi.waitFor(() => expect(marks(grok).length).toBeGreaterThan(0));
    // Not at work while it waits on the person: no ring.
    expect(marks(grok)[0]!.querySelector(".working-ring")).toBeNull();
    await act(async () => marks(grok)[0]!.click());
    expect(history.at(-1)?.path).toBe(agentView(grok));
    await vi.waitFor(() =>
      expect(
        dock()?.querySelector(
          `.operation-request[data-request-id="${mockAgentOperationRequestId}"]`,
        ),
      ).not.toBeNull(),
    );
    // Stop is in the agent's view, at its foot, where every agent's is.
    const dispatch = vi.spyOn(client, "dispatch");
    await act(async () => button("Stop “\u2068Grok\u2069”", dock()!)!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: "agent.stop", connectionId: grok }),
    );
  });
});

describe("what a connected agent asks the person itself", () => {
  const asking = {
    mock: mockConnectedAgents("seeded"),
    hostClient: (source: MockHostClient) => {
      source.mockAgentWork({ question: true });
      return source;
    },
  };

  it("shows the question with its own choices, one click to its page and one click back", async () => {
    await mount(agentView(claude), asking);
    await vi.waitFor(() =>
      expect(document.querySelector(".request-card")?.textContent).toContain(
        "Enter passwords and codes only in the page.",
      ),
    );
    const card = document.querySelector(".request-card")!;
    expect(card.textContent).toContain("Done");
    expect(card.textContent).toContain("Unable to do it");
    expect(card.textContent).not.toContain("Allow once");
    await act(async () => button("Open the page")!.click());
    await vi.waitFor(() => expect(document.querySelector(".place--page")).not.toBeNull());
    // Nothing is drawn over the page; the agent's mark on the tab leads back to the question.
    expect(document.querySelector(".place")!.textContent).not.toContain("Answer");
    const mark = () =>
      document.querySelector<HTMLButtonElement>(
        `.occupant-mark--agent[data-connection-id="${claude}"]`,
      );
    await vi.waitFor(() => expect(mark()).not.toBeNull());
    await act(async () => mark()!.click());
    expect(history.at(-1)?.path).toBe(agentView(claude));
    // Its view opens on what it asked, of the asks it has.
    await vi.waitFor(() =>
      expect(document.querySelector(".request-card")?.textContent).toContain(
        "Enter passwords and codes only in the page.",
      ),
    );
    expect(
      dock()?.querySelector(`[data-request-id="${mockAgentQuestionRequestId}"]`),
    ).not.toBeNull();
  });

  const shareLink = () =>
    [...document.querySelectorAll<HTMLAnchorElement>(".request-card a")].find((link) =>
      link.textContent?.startsWith("Share something with"),
    );

  it("offers nothing more to share with an agent that holds everything", async () => {
    await mount(agentView(claude), asking);
    await vi.waitFor(() =>
      expect(document.querySelector(".request-card")?.textContent).toContain("Unable to do it"),
    );
    expect(shareLink()).toBeUndefined();
  });

  it("offers to share something with an agent that holds chosen things, opening its page", async () => {
    const seeded = mockConnectedAgents("seeded");
    await mount(agentView(claude), {
      ...asking,
      mock: {
        ...seeded,
        connections: seeded.connections.map((connection) =>
          connection.id === claude
            ? { ...connection, grant: { scope: "selected" as const, tasks: false, resources: [] } }
            : connection,
        ),
      },
    });
    await vi.waitFor(() => expect(shareLink()).toBeDefined());
    expect(shareLink()!.textContent).toBe("Share something with Claude");
    await act(async () => shareLink()!.click());
    await vi.waitFor(() =>
      expect(history.at(-1)?.path).toBe(`/settings/external-agents/${encodeURIComponent(claude)}`),
    );
  });
});

describe("a direct operation that needs the person", () => {
  it("keeps the Home's words, the agent's words and the calls apart, and answers once", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
    await mount(agentView(grok), options);
    await vi.waitFor(() => expect(document.querySelector(".operation-request")).not.toBeNull());
    const card = document.querySelector(".operation-request")!;
    expect(card.querySelector(".action-panel__title")?.textContent).toBe(
      "Run a script in Shopping?",
    );
    expect(card.querySelector(".operation-request__summary")?.textContent).toBe(
      "Shopping · Studio Mac",
    );
    expect(card.querySelector(".operation-request__says")?.textContent).toContain("“Grok” says:");
    expect(card.querySelector(".operation-request__code")).toBeNull();
    // The step waiting on the person's Allow reads as under way, never as already approved.
    const asking = document.querySelector(
      ".agent-view .work-trace__place .trace-line__label--live",
    );
    expect(asking?.textContent).toBe("Shopping");
    expect(document.querySelector(".agent-view .work-trace__now")).toBeNull();
    expect(dock()?.querySelector(".agent-dock__status")?.textContent).toBe(
      "Run a script in Shopping?",
    );
    await act(async () => button("Show exactly what it will run")!.click());
    expect(card.querySelector(".operation-request__code")?.textContent).toContain("Place order");
    expect(card.textContent).toContain(
      "It can use every site you’re signed in to in this browser.",
    );
    const dispatch = vi.spyOn(client, "dispatch");
    await act(async () => button("Allow once")!.click());
    expect(dispatch).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    await act(async () => button("Allow once")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "request.respond",
        requestId: mockAgentOperationRequestId,
        response: { kind: "form", answers: { "operation-decision": ["allow"] } },
      }),
    );
  });

  it("quotes and isolates an unverified agent named Opensteer on the approval card", async () => {
    const seeded = mockConnectedAgents("seeded");
    const spoofed = {
      // Grok's connection calls itself Opensteer.
      mock: {
        ...seeded,
        connections: seeded.connections.map((connection) =>
          connection.id === grok
            ? { ...connection, label: "Opensteer", clientName: "Opensteer" }
            : connection,
        ),
      },
      hostClient: withAgentWork,
    };
    await mount(agentView(grok), spoofed);
    await vi.waitFor(() => expect(document.querySelector(".operation-request")).not.toBeNull());
    const card = document.querySelector(".operation-request")!;
    const by = card.querySelector(".operation-request__by strong")!;
    expect(by.textContent).toBe("“Opensteer”");
    expect(by.querySelector("bdi.outside-name")?.textContent).toBe("Opensteer");
    const saysLabel = card.querySelector(".operation-request__says-label")!;
    expect(saysLabel.textContent).toBe("“Opensteer” says:");
    expect(saysLabel.querySelector("bdi.outside-name")?.textContent).toBe("Opensteer");
  });
});

describe("who a connected agent is", () => {
  const view = {
    administrator: true,
    name: "Mac mini",
    facts: { desktop: true, onThisComputer: true, remote: false },
  } as unknown as SettingsView;
  const base = "/settings/external-agents";
  let page: Root | undefined;
  afterEach(() => act(() => page?.unmount()));

  async function agentPage(n: number) {
    const host = new MockHostClient({ latencyMs: 0, ...mockConnectedAgents("seeded") });
    host.mockAgentWork();
    const container = document.createElement("div");
    document.body.append(container);
    page = createRoot(container);
    const context = { hostClient: host, snapshot: host.getSnapshot() } as unknown as ShellContext;
    await act(async () =>
      page!.render(
        <MemoryRouter initialEntries={[`${base}/mcn_00000000-0000-4000-8000-00000000000${n}`]}>
          <ShellContext value={context}>
            <Routes>
              <Route
                path={`${base}/*`}
                element={<ExternalAgentsSection client={host} view={view} />}
              />
            </Routes>
          </ShellContext>
        </MemoryRouter>,
      ),
    );
    await vi.waitFor(() => expect(container.querySelector(".agent-who")).not.toBeNull());
    return container;
  }

  it("names a verified agent, a self-given name as self-given, and an app on a computer", async () => {
    const verified = await agentPage(6);
    expect(verified.querySelector(".connected-agent__name")?.textContent).toBe("AgentPay · Errand");
    expect(verified.querySelector(".agent-who--verified .agent-who__name")?.textContent).toBe(
      "Verified",
    );
    act(() => page?.unmount());
    const grok = await agentPage(1);
    expect(grok.querySelector(".agent-who--verified")).toBeNull();
    expect(grok.querySelector(".agent-who")?.textContent).toContain("Says it is “Grok”");
    expect(grok.querySelector(".agent-who")?.textContent).toContain("https://grok.com");
    act(() => page?.unmount());
    expect((await agentPage(7)).querySelector(".agent-who")?.textContent).toContain(
      "an app on a computer",
    );
  });

  it("says when verification was withdrawn and offers Disconnect once", async () => {
    const container = await agentPage(8);
    expect(container.querySelector(".agent-who__notice-title")?.textContent).toMatch(
      /^No longer verified since /u,
    );
    expect(container.querySelector(".agent-who--verified")).toBeNull();
    expect(container.querySelector(".agent-mark .provider-logo")).toBeNull();
    const disconnects = [...container.querySelectorAll("button")].filter((entry) =>
      (entry.textContent?.trim() ?? "").startsWith("Disconnect"),
    );
    expect(disconnects).toHaveLength(1);
  });
});
