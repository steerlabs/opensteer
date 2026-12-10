// @vitest-environment happy-dom

import { MockHostClient, mockAgentWorkThreads, mockConnectedAgents } from "@opensteer/client/mock";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StandingAgent } from "./place-agents.js";

vi.mock("react-native", async () => {
  const { reactNative } = await import("../../test-support/tab-screen-mocks.js");
  return reactNative;
});
vi.mock(
  "../ui/primitives.js",
  async () => (await import("../../test-support/tab-screen-mocks.js")).primitives,
);
vi.mock("expo-haptics", () => ({
  ImpactFeedbackStyle: { Heavy: "heavy" },
  impactAsync: vi.fn(async () => undefined),
}));
vi.mock("./agent-marks.js", () => ({ AgentMarks: () => null }));
vi.mock("../ui/composer-action.js", () => ({
  ComposerAction: (props: { label: string; onPress: () => void }) => (
    <button aria-label={props.label} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock(
  "../ui/action-line.js",
  async () => (await import("../../test-support/action-line-mocks.js")).actionLine,
);

const { PlaceAgentRow } = await import("./place-agent-row.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let host: MockHostClient | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.dispose();
  document.body.replaceChildren();
});

async function draw(client: MockHostClient, agent: StandingAgent): Promise<HTMLElement> {
  host = client;
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () =>
    root!.render(
      <PlaceAgentRow agent={agent} hostClient={client} onOpen={() => undefined} tabId="tab" />,
    ),
  );
  return container;
}

describe("a connected agent in a tab's list", () => {
  it("is told apart from a same-named agent by the word the list of agents uses", async () => {
    const seeded = mockConnectedAgents("seeded").connections;
    // Claude connected twice: the one at work here signed in with a token.
    const claude = seeded.find(({ label }) => label === "Claude")!;
    const twin = { ...claude, id: "mcn_00000000-0000-4000-8000-0000000000f1" };
    const connections = seeded.map((connection) =>
      connection.id === claude.id ? { ...connection, credential: "token" as const } : connection,
    );
    const client = new MockHostClient({ latencyMs: 0, connections: [...connections, twin] });
    client.mockAgentWork();
    const row = await draw(client, {
      threadId: mockAgentWorkThreads.working,
      acting: true,
      connectedAgentName: "Claude",
      title: "Find flights to Lisbon",
      mark: null,
      lastActiveAt: new Date().toISOString(),
      standing: "acting",
    });
    await vi.waitFor(() => expect(row.textContent).toContain("Claude · Token · "));
    expect(
      [...row.querySelectorAll("button")].some((button) =>
        button.getAttribute("aria-label")?.endsWith(" — Token"),
      ),
    ).toBe(true);
  });
});
