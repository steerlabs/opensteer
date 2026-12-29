// @vitest-environment happy-dom
import { act } from "react";
import { expect, it, vi } from "vitest";
import {
  mockAgentWorkAgents,
  mockConnectedAgents,
  mockIphoneScreenDeviceId,
  type MockAgentWorkLiveScene,
} from "@opensteer/client/mock";
import {
  click,
  client,
  element,
  history,
  mount,
  settle,
} from "./workspace.interaction.test-support.js";
import { agentHoldsNotes, computerPlace, tabPlace } from "./agent-watch.test-support.js";

/*
 * Watch on a connected agent working in a browser tab: the person's click lands on the place the
 * Home says the agent works in (`agentLive.place`), beside the agent's view. Only their click:
 * nothing else moves their tab. In the live scenes ChatGPT is the agent shopping in a tab.
 */
const chatgpt = mockAgentWorkAgents.quiet;
const agentView = `/agents/${encodeURIComponent(chatgpt)}`;
const button = (label: string, parent: ParentNode = document) =>
  [...parent.querySelectorAll("button")].find(
    (entry) => (entry.getAttribute("aria-label") ?? entry.textContent?.trim()) === label,
  );
/** The tab the address shows now, if any. */
const shownTab = () => new URLSearchParams(history.at(-1)?.search).get("tab");
const waitLine = () => document.querySelector('[aria-label="Watch"] .place-state')?.textContent;

async function watch(
  scene: MockAgentWorkLiveScene,
  prepare?: (source: typeof client) => void,
  beforeClick?: () => void,
) {
  await mount(agentView, {
    mock: mockConnectedAgents("seeded"),
    hostClient: (source) => {
      source.mockAgentWork({ livePanel: scene });
      prepare?.(source);
      return source;
    },
  });
  // Watch stands in the agent's dock only while it works somewhere.
  const dock = () => element(".agent-view .composer-dock");
  await vi.waitFor(() =>
    expect(button("Follow ChatGPT across tabs and apps", dock())).toBeDefined(),
  );
  const watching = button("Follow ChatGPT across tabs and apps", dock())!;
  beforeClick?.();
  await act(async () => watching.click());
}

it.each([
  ["a browser on a Mac", "one"],
  ["the Cloud Computer's own pooled browser", "cloud-tab"],
] as const)(
  "lands Watch on the live picture of the browser tab the agent works in, in %s",
  async (_, scene) => {
    await watch(scene);
    expect(history.at(-1)?.path).toBe(agentView);
    expect(shownTab()).toBe("mock-tab-1-0");
    await vi.waitFor(() =>
      expect(document.querySelector(".place--page, .place--launcher")).not.toBeNull(),
    );
    expect(document.querySelector(".place--launcher")).toBeNull();
    // The agent's view, with its dock, stays beside the picture.
    expect(document.querySelector(".agent-view .agent-dock")).not.toBeNull();
  },
);

it("lands Watch on the agent's page between its calls, while its work there stays open", async () => {
  await watch("one", (source) => source.mockAgentLive(chatgpt, { acting: false, operations: [] }));
  expect(element(".agent-view .agent-dock__toggle").getAttribute("aria-expanded")).toBe("false");
  expect(history.at(-1)?.path).toBe(agentView);
  expect(shownTab()).toBe("mock-tab-1-0");
});

it("offers no Watch while the agent works nowhere the Home has named", async () => {
  await mount(agentView, {
    mock: mockConnectedAgents("seeded"),
    hostClient: (source) => {
      source.mockAgentWork({ livePanel: "one" });
      source.mockAgentLive(chatgpt, { acting: true, place: null });
      return source;
    },
  });
  await vi.waitFor(() =>
    expect(document.querySelector(".agent-view .agent-dock__stop")).not.toBeNull(),
  );
  expect(document.querySelector(".agent-view .agent-dock__watch")).toBeNull();
  expect(shownTab()).toBeNull();
});

for (const place of ["tab", "computer"] as const)
  it(`lands Watch on ${place === "computer" ? "the Mac app the Home says it works in" : "the page the Home says it works in"} when the agent holds both a page and a Mac app`, async () => {
    // The Home's place decides: a Mac it works on shows the app it holds there, whether or not
    // the Mac has said yet which app it is acting in; a tab is that page.
    await watch("one", (source) => {
      source.mockComputerUseSession({ actingAppKeys: [] });
      const { machine } = agentHoldsNotes(source, chatgpt);
      if (place === "computer")
        source.mockAgentLive(chatgpt, {
          acting: true,
          place: computerPlace(machine.id, machine.name, {
            bundleId: "com.apple.Notes",
            displayName: "Notes",
          }),
        });
    });
    expect(history.at(-1)?.path).toBe(agentView);
    if (place === "computer") {
      expect(shownTab()).toBeNull();
      await vi.waitFor(() => expect(document.querySelector(".place--watch")).not.toBeNull());
      expect(document.querySelector(".place--watch")?.textContent).toContain("is using Notes");
    } else {
      expect(shownTab()).toBe("mock-tab-1-0");
      await vi.waitFor(() => expect(document.querySelector(".place")).not.toBeNull());
      expect(document.querySelector(".place--watch")).toBeNull();
    }
  });

it("lands Watch on the tab the Home says the agent works in, of the two it holds", async () => {
  await watch("two-tabs");
  expect(history.at(-1)?.path).toBe(agentView);
  expect(shownTab()).toBe("mock-tab-1-0");
});

it("lands Watch on the tab the Home names, even one the agent holds no record of", async () => {
  await watch("two-tabs", (source) =>
    source.mockAgentLive(chatgpt, { place: tabPlace("mock-tab-0-1") }),
  );
  expect(history.at(-1)?.path).toBe(agentView);
  expect(shownTab()).toBe("mock-tab-0-1");
});

it("follows the agent from one tab to the next while the person chooses nothing else, and never after they do", async () => {
  await watch("two-tabs");
  expect(shownTab()).toBe("mock-tab-1-0");
  await act(async () => client.mockAgentLive(chatgpt, { place: tabPlace("mock-tab-2-0") }));
  await vi.waitFor(() => expect(shownTab()).toBe("mock-tab-2-0"));
  // The person chooses a tab themselves: from now on the agent's work moves nothing.
  await click(element('.side-tab[data-place-key="mock-tab-0-1"] .side-tab__main'));
  const chosen = shownTab();
  expect(chosen).not.toBe("mock-tab-2-0");
  await act(async () => client.mockAgentLive(chatgpt, { place: tabPlace("mock-tab-1-0") }));
  await settle();
  expect(shownTab()).toBe(chosen);
});

it("falls back as with no tab named when the Home names one this client does not have, and never opens an empty pane", async () => {
  // A tab whose row is gone: Watch lands on the page the agent holds, its work's latest.
  await watch("two-tabs", (source) =>
    source.mockAgentLive(chatgpt, { place: tabPlace("mock-tab-gone") }),
  );
  expect(history.at(-1)?.path).toBe(agentView);
  expect(shownTab()).toBe("mock-tab-1-0");
  await vi.waitFor(() => expect(document.querySelector(".place")).not.toBeNull());
});

it("keeps a cold Watch waiting longer than five seconds and opens the page when the Home names it", async () => {
  try {
    // It works in a tab this client does not have, and holds no page: nothing to land on yet.
    await watch(
      "cold-tab",
      (source) => source.mockAgentLive(chatgpt, { place: tabPlace("mock-tab-gone") }),
      () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      },
    );
    expect(shownTab()).toBeNull();
    expect.soft(waitLine()).toContain("Waiting for the agent’s page");
    await act(async () => vi.advanceTimersByTimeAsync(6_000));
    await act(async () => client.mockAgentLive(chatgpt, { place: tabPlace("mock-tab-0-1") }));
    expect(shownTab()).toBe("mock-tab-0-1");
  } finally {
    vi.useRealTimers();
  }
});

it("says when the agent's work ends before it reached a page", async () => {
  await watch("cold-tab", (source) =>
    source.mockAgentLive(chatgpt, { place: tabPlace("mock-tab-gone") }),
  );
  expect(waitLine()).toContain("Waiting for the agent’s page");
  await act(async () => client.mockAgentLive(chatgpt, null));
  expect(waitLine()).toContain("The agent’s work ended before anything was available to watch.");
  expect(shownTab()).toBeNull();
});

it("says so when the person stops the agent while Watch waits", async () => {
  await watch("cold-tab", (source) =>
    source.mockAgentLive(chatgpt, { place: tabPlace("mock-tab-gone") }),
  );
  await act(async () => {
    await client.agentStop(chatgpt);
  });
  await vi.waitFor(() =>
    expect(waitLine()).toContain("The agent’s work ended before anything was available to watch."),
  );
});

it("follows the agent to a phone's screen once its tab reaches this client", async () => {
  await watch("cold-tab", (source) =>
    source.mockAgentLive(chatgpt, {
      place: computerPlace(mockIphoneScreenDeviceId, "iPhone"),
    }),
  );
  await settle();
  expect(waitLine()).toContain("Waiting for the agent’s page");
  expect(shownTab()).toBeNull();
  let tabId: string | undefined;
  await act(async () => {
    tabId = (await client.openTab({ kind: "phone", computerId: mockIphoneScreenDeviceId })).tabId;
  });
  expect(shownTab()).toBe(tabId);
});

it("follows a step from an open tab into Notes even before the computer supplies a window", async () => {
  await watch("one");
  expect(shownTab()).toBe("mock-tab-1-0");
  const machine = client.getSnapshot().machines.find((m) => m.kind === "home")!;
  const place = computerPlace(machine.id, machine.name, {
    bundleId: "com.apple.Notes",
    displayName: "Notes",
  });
  if (place.kind !== "computer") throw new Error("No computer");
  const previous = client.getSnapshot().agentLive![chatgpt]!.operations.at(-1)!;
  await act(async () => {
    client.mockAgentLive(chatgpt, {
      acting: true,
      operations: [
        previous,
        {
          ...previous,
          tool: "computer_use",
          target: place.target,
          agentReason: "Read the trip notes",
        },
      ],
      place,
    });
  });
  await vi.waitFor(() => expect(waitLine()).toContain("Read the trip notes"));
  expect(document.querySelector('[aria-label="Watch"] .place-state > p')?.textContent).toContain(
    "Notes · " + machine.name,
  );
  expect(waitLine()).not.toContain("Waiting");
  expect(shownTab()).toBeNull();
  await act(async () =>
    client.mockAgentLive(chatgpt, { operations: [previous], place: tabPlace("mock-tab-1-0") }),
  );
  await vi.waitFor(() => expect(shownTab()).toBe("mock-tab-1-0"));
});
