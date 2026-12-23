import type { PlaceAgent } from "@opensteer/client/host";
import { mockAgentWorkAgents } from "@opensteer/client/mock";
import { ThreadIdSchema, workOwnerKey } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { rankPlaceAgents, standingSentence, standingWords } from "./place-agents.js";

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
 * Whom a tab speaks for. What can go wrong: the place's own order (acting, then most recent) is
 * lost, or an agent that only holds the tab is said to work in it.
 */
describe("ranking a tab's agents", () => {
  const place = {
    agents: [
      task("acting", true, "2026-10-13T00:01:00.000Z"),
      agent("Grok", false, "2026-10-13T00:05:00.000Z"),
    ],
    unnamedActing: false,
  };

  it("keeps the place's order, whoever waits for the person", () => {
    expect(rankPlaceAgents(place).agents.map(({ title, standing }) => [title, standing])).toEqual([
      ["acting", "acting"],
      ["Grok", "holding"],
    ]);
  });

  it("says each standing in words, and only acting as a sentence", () => {
    const [first, second] = rankPlaceAgents(place).agents;
    expect([first, second].map((each) => standingWords(each!.standing))).toEqual([
      "Working here",
      "Holds this tab",
    ]);
    expect(standingSentence(first!)).toBe("acting is working here");
    expect(standingSentence(second!)).toBeNull();
  });
});
