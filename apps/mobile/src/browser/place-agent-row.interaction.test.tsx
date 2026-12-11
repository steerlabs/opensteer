// @vitest-environment happy-dom

import { MockHostClient, mockAgentWorkAgents, mockConnectedAgents } from "@opensteer/client/mock";
import { workOwnerKey, type AgentConnectionId, type WorkOwner } from "@opensteer/core";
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

async function draw(
  client: MockHostClient,
  agent: StandingAgent,
  onOpen: (owner: WorkOwner) => void = () => undefined,
): Promise<HTMLElement> {
  host = client;
  const container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () =>
    root!.render(<PlaceAgentRow agent={agent} hostClient={client} onOpen={onOpen} tabId="tab" />),
  );
  return container;
}

/** A connected agent in the tab, as `placeAgents` names it. */
function standing(
  connectionId: AgentConnectionId,
  name: string,
  state: StandingAgent["standing"],
): StandingAgent {
  const owner = { kind: "agent", connectionId } as const;
  return {
    kind: "agent",
    key: workOwnerKey(owner),
    owner,
    agent: { name, initial: name[0]!, providerId: null, who: null },
    title: name,
    acting: state === "acting",
    lastActiveAt: new Date().toISOString(),
    standing: state,
  };
}

describe("a connected agent in a tab's list", () => {
  it("is told apart from a same-named agent by the word the list of agents uses", async () => {
    const seeded = mockConnectedAgents("seeded").connections;
    // Claude connected twice: the one at work here signed in with a token.
    const claude = seeded.find(({ label }) => label === "Claude")!;
    const twin = { ...claude, id: "mcn_00000000-0000-4000-8000-0000000000f1" as AgentConnectionId };
    const connections = seeded.map((connection) =>
      connection.id === claude.id ? { ...connection, credential: "token" as const } : connection,
    );
    const client = new MockHostClient({ latencyMs: 0, connections: [...connections, twin] });
    client.mockAgentWork();
    const row = await draw(client, standing(mockAgentWorkAgents.working, "Claude", "acting"));
    await vi.waitFor(() => expect(row.textContent).toContain("Claude · Token"));
    expect(
      [...row.querySelectorAll("button")].some((button) =>
        button.getAttribute("aria-label")?.endsWith(" — Token"),
      ),
    ).toBe(true);
  });

  it("opens the agent's own view, never a task", async () => {
    const client = new MockHostClient({ ...mockConnectedAgents("seeded"), latencyMs: 0 });
    client.mockAgentWork();
    const opened: WorkOwner[] = [];
    const row = await draw(
      client,
      standing(mockAgentWorkAgents.working, "Claude", "acting"),
      (owner) => opened.push(owner),
    );
    const open = [...row.querySelectorAll("button")].find((button) =>
      button.getAttribute("aria-label")?.startsWith("Claude, "),
    )!;
    await act(async () => open.click());
    expect(opened).toEqual([{ kind: "agent", connectionId: mockAgentWorkAgents.working }]);
  });

  it("stops the agent itself with its Stop, so it does nothing until resumed", async () => {
    const client = new MockHostClient({ ...mockConnectedAgents("seeded"), latencyMs: 0 });
    client.mockAgentWork();
    const row = await draw(client, standing(mockAgentWorkAgents.working, "Claude", "acting"));
    const stop = await vi.waitFor(() => {
      const found = [...row.querySelectorAll("button")].find(
        (button) => button.getAttribute("aria-label") === "Stop Claude",
      );
      expect(found).toBeDefined();
      return found!;
    });
    await act(async () => stop.click());
    await vi.waitFor(async () => {
      const read = await client.rpc["connections.list"]({});
      if (!read.ok) throw new Error("connections.list failed");
      const claude = read.data.connections.find(({ id }) => id === mockAgentWorkAgents.working);
      expect(claude?.stoppedAt).toBeTruthy();
    });
    // Stopped, it has no Stop left here.
    await vi.waitFor(() =>
      expect(
        [...row.querySelectorAll("button")].some(
          (button) => button.getAttribute("aria-label") === "Stop Claude",
        ),
      ).toBe(false),
    );
  });

  it("has no Stop while it only holds the tab", async () => {
    const client = new MockHostClient({ ...mockConnectedAgents("seeded"), latencyMs: 0 });
    client.mockAgentWork();
    const row = await draw(client, standing(mockAgentWorkAgents.quiet, "ChatGPT", "holding"));
    await vi.waitFor(() => expect(row.textContent).toContain("Holds this tab"));
    expect(row.querySelector('button[aria-label^="Stop"]')).toBeNull();
  });
});
