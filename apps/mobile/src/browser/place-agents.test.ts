import type { PlaceAgent } from "@opensteer/client/host";
import { describe, expect, it } from "vitest";
import { rankPlaceAgents, standingSentence, standingWords } from "./place-agents.js";

const agent = (threadId: string, acting: boolean, lastActiveAt: string): PlaceAgent => ({
  acting,
  lastActiveAt,
  mark: null,
  threadId,
  title: threadId,
});

/*
 * Whom a tab speaks for. What can go wrong: an agent waiting on the person is ranked under one
 * that only acts, so the person never sees the question; the place's own order (acting, then
 * most recent) is lost for everyone else.
 */
describe("ranking a tab's agents", () => {
  const place = {
    // The place's own order: acting first, then the most recent.
    agents: [
      agent("acting", true, "2026-10-13T00:01:00.000Z"),
      agent("recent", false, "2026-10-13T00:05:00.000Z"),
      agent("waiting", false, "2026-10-13T00:00:00.000Z"),
    ],
    unnamedActing: false,
  };

  it("puts whoever waits on the person first, then keeps the place's order", () => {
    const ranked = rankPlaceAgents(place, new Set(["waiting"]));
    expect(ranked.agents.map(({ threadId, standing }) => [threadId, standing])).toEqual([
      ["waiting", "needs-you"],
      ["acting", "acting"],
      ["recent", "holding"],
    ]);
  });

  it("keeps the place's order when nobody waits", () => {
    const ranked = rankPlaceAgents(place, new Set());
    expect(ranked.agents.map(({ threadId }) => threadId)).toEqual(["acting", "recent", "waiting"]);
  });

  it("says each standing in words, and only acting or waiting as a sentence", () => {
    const [waiting, acting, holding] = rankPlaceAgents(place, new Set(["waiting"])).agents;
    expect([waiting, acting, holding].map((each) => standingWords(each!.standing))).toEqual([
      "Needs you",
      "Working here",
      "Holds this tab",
    ]);
    expect(standingSentence(waiting!)).toBe("waiting needs you");
    expect(standingSentence(acting!)).toBe("acting is working here");
    expect(standingSentence(holding!)).toBeNull();
  });
});
