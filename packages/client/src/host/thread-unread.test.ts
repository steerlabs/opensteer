import { expect, it } from "vitest";
import { hasUnseenRunFailure, isThreadUnread } from "./thread-unread.js";
it("only the latest completed run or direct message after a visit is unread", () => {
  expect(isThreadUnread({ latestRunCompletedAt: null, lastVisitedAt: null })).toBe(false);
  expect(isThreadUnread({ latestRunCompletedAt: "2026-01-02", lastVisitedAt: null })).toBe(true);
  expect(isThreadUnread({ latestRunCompletedAt: "2026-01-02", lastVisitedAt: "2026-01-02" })).toBe(
    false,
  );
  expect(isThreadUnread({ latestRunCompletedAt: "2026-01-02", lastVisitedAt: "2026-01-01" })).toBe(
    true,
  );
  expect(
    isThreadUnread({
      latestRunCompletedAt: null,
      latestDirectMessageAt: "2026-01-02",
      lastVisitedAt: null,
    }),
  ).toBe(true);
  expect(
    isThreadUnread({
      latestRunCompletedAt: "2026-01-01",
      latestDirectMessageAt: "2026-01-03",
      lastVisitedAt: "2026-01-02",
    }),
  ).toBe(true);
  expect(
    isThreadUnread({
      latestRunCompletedAt: "2026-01-01",
      latestDirectMessageAt: "2026-01-03",
      lastVisitedAt: "2026-01-03",
    }),
  ).toBe(false);
});

it("treats a failed thread as unseen only when its failure postdates the reader's visit", () => {
  expect(
    hasUnseenRunFailure({
      status: "idle",
      latestRunCompletedAt: "2026-01-02T00:00:00.000Z",
      lastVisitedAt: null,
    }),
  ).toBe(false);
  expect(
    hasUnseenRunFailure({
      status: "failed",
      latestRunCompletedAt: "2026-01-02T00:00:00.000Z",
      lastVisitedAt: null,
    }),
  ).toBe(true);
  expect(
    hasUnseenRunFailure({
      status: "failed",
      latestRunCompletedAt: "2026-01-02T00:00:00.000Z",
      lastVisitedAt: "2026-01-01T23:59:59.000Z",
    }),
  ).toBe(true);
  expect(
    hasUnseenRunFailure({
      status: "failed",
      latestRunCompletedAt: "2026-01-02T00:00:00.000Z",
      lastVisitedAt: "2026-01-02T00:00:00Z",
    }),
  ).toBe(false);
  expect(
    hasUnseenRunFailure({
      status: "failed",
      latestRunCompletedAt: "2026-01-02T00:00:00.000Z",
      lastVisitedAt: "2026-01-03T00:00:00.000Z",
    }),
  ).toBe(false);
  expect(
    hasUnseenRunFailure({
      status: "failed",
      latestRunCompletedAt: null,
      lastVisitedAt: "2026-01-03T00:00:00.000Z",
    }),
  ).toBe(true);
  expect(
    hasUnseenRunFailure({
      status: "failed",
      latestRunCompletedAt: "not-a-date",
      lastVisitedAt: "2026-01-03T00:00:00.000Z",
    }),
  ).toBe(true);
});
