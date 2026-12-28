// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockAgentOperationRequestId, mockConnectedAgents } from "@opensteer/client/mock";
import { client, mount, until } from "./workspace/workspace.interaction.test-support.js";
import { homeAsk } from "./home/home-ask.test-support.js";

/*
 * What the Home itself asks stands on Home, above the composer, and is answered there: the one
 * a pop-up or a notification named, else the first. A task's or a connected agent's ask is
 * answered in its own view, never here.
 */
const awake = homeAsk(
  "req_00000000-0000-4000-8000-00000000a001",
  "Keep this Mac awake while tasks run?",
  "While a task runs, this Mac stays awake.",
  ["Keep awake", "Not now"],
);
const updates = homeAsk(
  "req_00000000-0000-4000-8000-00000000a002",
  "Install updates tonight?",
  "Opensteer restarts once they are in.",
  ["Tonight", "Later"],
);
const asks = () => document.querySelector<HTMLElement>(".asks-in-place");
/** One choice of the question open, by its label. */
const choice = (label: string) =>
  [...(asks()?.querySelectorAll<HTMLButtonElement>(".question__option") ?? [])].find(
    (row) => row.querySelector(".action-row__label")?.textContent === label,
  );

async function home(focusRequest?: string) {
  await mount(
    { pathname: "/", ...(focusRequest ? { state: { focusRequest } } : {}) },
    {
      mock: { ...mockConnectedAgents("seeded"), pendingRequests: [awake, updates] },
      hostClient: (source) => {
        source.mockAgentWork();
        return source;
      },
    },
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe("what the Home asks", () => {
  it("stands on Home, the first first, and no task's or agent's ask with it", async () => {
    await home();
    await until("The Home's question never stood above the composer", () => {
      expect(asks()?.textContent).toContain("Keep this Mac awake while tasks run?");
    });
    expect(asks()!.textContent).not.toContain("Install updates tonight?");
    // An agent's ask and the person's own tasks' asks wait too, each in its own view.
    expect(
      client
        .getSnapshot()
        .waitingRequests.some(({ request }) => request.id === mockAgentOperationRequestId),
    ).toBe(true);
    expect(asks()!.querySelector(`[data-request-id="${mockAgentOperationRequestId}"]`)).toBeNull();
    expect(asks()!.textContent).not.toContain("Run a script in Travel?");
  });

  it("opens at the one a pop-up or a notification named", async () => {
    await home(updates.id);
    await until("The named question never opened", () => {
      expect(asks()?.textContent).toContain("Install updates tonight?");
    });
    expect(asks()!.textContent).not.toContain("Keep this Mac awake while tasks run?");
  });

  it("is answered in place, and the next one stands in its stead", async () => {
    vi.useFakeTimers({ toFake: ["performance", "setInterval", "clearInterval"] });
    await home();
    await until("The Home's question never stood above the composer", () => {
      expect(choice("Keep awake")).toBeDefined();
    });
    const dispatch = vi.spyOn(client, "dispatch");
    vi.advanceTimersByTime(1_000);
    await act(async () => choice("Keep awake")!.click());
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "request.respond",
        requestId: awake.id,
        response: { kind: "form", answers: { question_1: ["Keep awake"] } },
      }),
    );
    await until("The next question never took its place", () => {
      expect(asks()?.textContent).toContain("Install updates tonight?");
    });
    expect(asks()!.textContent).not.toContain("Keep this Mac awake while tasks run?");
  });
});
