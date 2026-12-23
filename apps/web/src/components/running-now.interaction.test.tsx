// @vitest-environment happy-dom

import type { HostClient, TranscriptFixtureSnapshot } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { scopedTranscriptFixture, testHostConnection } from "@opensteer/client/test-support";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

const shell = vi.hoisted(() => ({ hostClient: null as HostClient | null }));
vi.mock("./app-shell.js", () => ({ useShell: () => shell }));

const { RunningNow } = await import("./running-now.js");

const roots: Root[] = [];
const clients: MockHostClient[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const client of clients.splice(0)) client.dispose();
  document.body.replaceChildren();
});

it.each([
  ["three", "2 subagents"],
  ["folded-one-running", "1 subagent working"],
] as const)(
  "shows only live children from the scoped transcript for %s",
  async (subagents, expected) => {
    const client = new MockHostClient({ latencyMs: 0, places: "absent", subagents });
    clients.push(client);
    await client.load();
    const fixture: TranscriptFixtureSnapshot = { ...client.getSnapshot(), connection: "connected" };
    const thread = fixture.threads.find(({ title }) => title === "Fix checkout on mobile")!;
    // A real client's snapshot holds no transcripts; the detail store does.
    const { transcripts: _transcripts, requests: _requests, ...snapshot } = fixture;
    const subscribe = () => () => undefined;
    const hostClient = {
      ...client,
      ...scopedTranscriptFixture(() => fixture, subscribe),
      getSnapshot: () => snapshot,
      subscribe,
    } as unknown as HostClient;
    Object.assign(hostClient, { connection: testHostConnection(hostClient) });
    shell.hostClient = hostClient;
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    roots.push(root);
    act(() =>
      root.render(
        <RunningNow
          live
          onOpenChange={() => undefined}
          open={false}
          scroller={{ current: null }}
          threadId={thread.id}
        />,
      ),
    );
    expect(container.querySelector('[aria-label="Running now"]')).not.toBeNull();
    expect(container.textContent).toContain(expected);
  },
);

it("shows what outlived a reply, its latest output on request, and stops all of it", async () => {
  const client = new MockHostClient({ latencyMs: 0, places: "absent" });
  clients.push(client);
  await client.load();
  const threadId = client.getSnapshot().threads[0]!.id;
  client.leaveRunning(threadId, [
    { id: "server", kind: "command", label: "npm run dev" },
    { id: "alarm", kind: "scheduled", label: "Check the deploy" },
  ]);
  shell.hostClient = client;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <RunningNow
        live
        onOpenChange={() => undefined}
        open
        scroller={{ current: null }}
        threadId={threadId}
      />,
    ),
  );
  expect(container.querySelector(".running-now__bar")?.getAttribute("aria-label")).toContain(
    "1 command, 1 wake-up",
  );
  const button = (name: string) =>
    [...container.querySelectorAll("button")].find(
      (candidate) =>
        candidate.getAttribute("aria-label") === name || candidate.textContent === name,
    );
  expect(button("Output of Check the deploy")).toBeUndefined();
  await act(async () => button("Output of npm run dev")!.click());
  await vi.waitFor(() =>
    expect(container.querySelector(".running-now__output")?.textContent).toBe(
      "ready on http://localhost:3000",
    ),
  );
  await act(async () => button("Stop all 2")!.click());
  await vi.waitFor(() =>
    expect(client.getSnapshot().threads.find(({ id }) => id === threadId)?.backgroundWork).toBe(
      null,
    ),
  );
});
