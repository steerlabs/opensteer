// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import type { RunEntry, ToolEntry, TranscriptEntry } from "@opensteer/client/host";
import { withToolStep } from "@opensteer/client/mock";
import { AgentTranscript } from "./agent-activity.js";

// The line reads the shell for the person's Devices; here it only needs to say where it stands.
vi.mock("./asleep-moment.js", async (original) => ({
  ...(await original<typeof import("./asleep-moment.js")>()),
  AsleepStepLine: ({ tool }: { readonly tool: ToolEntry }) => (
    <p className="asleep-moment">{`Asleep: ${tool.callId}`}</p>
  ),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
});

const run: RunEntry = {
  createdAt: "2026-08-16T10:00:00.000Z",
  error: null,
  id: "run:run-a",
  kind: "run",
  replyMessageId: null,
  runId: "run-a",
  status: "running",
};

function tool(callId: string, asleep = false): ToolEntry {
  return withToolStep({
    arguments: { computerId: "computer-1" },
    callId,
    completedAt: "2026-08-16T10:00:04.000Z",
    createdAt: "2026-08-16T10:00:01.000Z",
    id: `tool:run-a:${callId}`,
    integration: null,
    isError: asleep,
    kind: "tool",
    output: {
      text: asleep
        ? JSON.stringify({ error: { code: "computer_asleep", device: { name: "Studio Mac" } } })
        : "ok",
    },
    runId: "run-a",
    state: asleep ? "failed" : "done",
    streamText: "",
    tool: { name: "computer_use", namespace: "opensteer" },
  });
}

function mount(entries: TranscriptEntry[]): HTMLElement {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <MemoryRouter initialEntries={["/tasks/thread-1"]}>
        <AgentTranscript entries={entries} />
      </MemoryRouter>,
    ),
  );
  return container;
}

// A step refused because its Device sleeps says so where the reader can see it: under its group's
// line while the group is closed, live or not, and under its own row once the group is open.
it("says a sleeping Device under a closed group's line, and under its row once open", () => {
  const settled = mount([{ ...run, status: "completed" }, tool("a"), tool("b", true)]);
  const head = settled.querySelector<HTMLElement>(".work__head")!;
  act(() => head.click());
  const group = settled.querySelector(".trace-group")!;
  expect(group.querySelector(":scope > .asleep-moment")?.textContent).toBe("Asleep: b");
  act(() => group.querySelector<HTMLElement>(".trace-line__head")!.click());
  expect(group.querySelector(":scope > .asleep-moment")).toBeNull();
  expect(group.querySelectorAll(".trace-list .asleep-moment")).toHaveLength(1);

  // The stretch under way is drawn as its live row; the line stands under it all the same.
  const live = mount([run, tool("c", true), tool("d")]);
  const liveGroup = live.querySelector(".trace-group")!;
  expect(liveGroup.querySelector(".trace-live")).not.toBeNull();
  expect(liveGroup.querySelector(":scope > .asleep-moment")?.textContent).toBe("Asleep: c");
});
