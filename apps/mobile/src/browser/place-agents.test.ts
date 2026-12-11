import type { PlaceAgent } from "@opensteer/client/host";
import { mockAgentWorkAgents } from "@opensteer/client/mock";
import { ThreadIdSchema, workOwnerKey, type Request } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import {
  placeAgentWaits,
  rankPlaceAgents,
  standingSentence,
  standingWords,
} from "./place-agents.js";

const task = (title: string, acting: boolean, lastActiveAt: string): PlaceAgent => {
  const owner = {
    kind: "task",
    threadId: ThreadIdSchema.parse(`thr_00000000-0000-4000-8000-00000000000${title.length % 10}`),
  } as const;
  return { kind: "task", key: workOwnerKey(owner), owner, acting, lastActiveAt, mark: null, title };
};
const agent = (title: string, acting: boolean, lastActiveAt: string): PlaceAgent => {
  const owner = { kind: "agent", connectionId: mockAgentWorkAgents.waiting } as const;
  return {
    kind: "agent",
    key: workOwnerKey(owner),
    owner,
    acting,
    lastActiveAt,
    agent: { initial: title[0]!, providerId: null, name: title, who: null },
    title,
  };
};

/*
 * Whom a tab speaks for. What can go wrong: an agent waiting on the person is ranked under one
 * that only acts, so the person never sees the question; the place's own order (acting, then
 * most recent) is lost for everyone else.
 */
describe("ranking a tab's agents", () => {
  const acting = task("acting", true, "2026-10-13T00:01:00.000Z");
  const recent = task("recent task", false, "2026-10-13T00:05:00.000Z");
  const waiting = agent("Grok", false, "2026-10-13T00:00:00.000Z");
  // The place's own order: acting first, then the most recent.
  const place = { agents: [acting, recent, waiting], unnamedActing: false };

  it("puts whoever waits on the person first, then keeps the place's order", () => {
    const ranked = rankPlaceAgents(place, new Set([waiting.key]));
    expect(ranked.agents.map(({ title, standing }) => [title, standing])).toEqual([
      ["Grok", "needs-you"],
      ["acting", "acting"],
      ["recent task", "holding"],
    ]);
  });

  it("keeps the place's order when nobody waits", () => {
    const ranked = rankPlaceAgents(place, new Set());
    expect(ranked.agents.map(({ title }) => title)).toEqual(["acting", "recent task", "Grok"]);
  });

  it("says each standing in words, and only acting or waiting as a sentence", () => {
    const [first, second, third] = rankPlaceAgents(place, new Set([waiting.key])).agents;
    expect([first, second, third].map((each) => standingWords(each!.standing))).toEqual([
      "Asking",
      "Working here",
      "Holds this tab",
    ]);
    expect(standingSentence(first!)).toBe("Grok is asking");
    expect(standingSentence(second!)).toBe("acting is working here");
    expect(standingSentence(third!)).toBeNull();
  });
});

/*
 * Who a question waits on. What can go wrong: a connected agent's ask, which names no task, is
 * never found for the agent in the tab, or a task is said to ask because an agent does.
 */
describe("whether a tab's agent waits on the person", () => {
  const ask = (fields: Partial<Request>) =>
    ({ request: fields as Request, assignments: [], presentation: null }) as never;

  it("finds a connected agent's ask by the agent, and a task's by the task", () => {
    const grok = agent("Grok", false, "2026-10-13T00:00:00.000Z");
    const own = task("Buy", false, "2026-10-13T00:00:00.000Z");
    const ownThread = own.kind === "task" ? own.owner.threadId : null;
    const agentAsk = ask({
      id: "req_a" as never,
      originatingThreadId: null,
      originatingConnectionId: mockAgentWorkAgents.waiting,
    });
    expect(placeAgentWaits({ waitingRequests: [agentAsk] }, grok)).toBe(true);
    expect(placeAgentWaits({ waitingRequests: [agentAsk] }, own)).toBe(false);
    expect(placeAgentWaits({ waitingRequests: [] }, grok)).toBe(false);
    const taskAsk = ask({
      id: "req_t" as never,
      originatingThreadId: ownThread,
      originatingConnectionId: null,
    });
    expect(placeAgentWaits({ waitingRequests: [taskAsk] }, own)).toBe(true);
    expect(placeAgentWaits({ waitingRequests: [taskAsk] }, grok)).toBe(false);
  });
});
