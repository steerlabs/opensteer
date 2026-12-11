import type { AgentCommandActivity, AgentOperationView } from "@opensteer/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentHistoryReader, layNewestPage } from "./agent-history-reader.js";
import type { AgentActivityPage } from "./agent-view.js";

/*
 * One reader per connected agent: one read in flight, a move during it reads once more when it
 * lands, and every result is laid over what is held when it lands. Reads are answered by hand.
 */

// Fake time, so answering a read runs everything it settles and nothing waits on the clock.
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const minute = (n: number) => new Date(Date.UTC(2026, 11, 10, 10, n)).toISOString();

function operation(n: number): AgentOperationView {
  return {
    id: `aop_${n}`,
    tool: "browser_use",
    target: { grant: { kind: "browser-profile", profileId: "bpr_1" }, name: "Work", device: null },
    mode: "auto",
    effect: "write",
    state: "completed",
    decision: { by: "full-access" },
    outcome: "completed",
    requestId: null,
    createdAt: minute(n),
    handedOffAt: minute(n),
    completedAt: minute(n),
  } as AgentOperationView;
}

function command(n: number): AgentCommandActivity {
  return {
    id: `cmd_${n}`,
    type: "thread.rename",
    sentence: `Renamed ${n}`,
    status: "done",
    outcome: null,
    requestId: null,
    createdAt: minute(n),
  } as AgentCommandActivity;
}

/** Operations `from`..`to` (inclusive) as one page, newest first, as the Home lists them. */
function page(
  from: number,
  to: number,
  nextBefore: string | null,
  commands: readonly AgentCommandActivity[] = [],
): AgentActivityPage {
  const operations: AgentOperationView[] = [];
  for (let n = to; n >= from; n--) operations.push(operation(n));
  return { operations, commands, nextBefore };
}

interface PendingRead {
  readonly before: string | null;
  readonly signal: AbortSignal;
  resolve(page: AgentActivityPage): void;
  reject(error: unknown): void;
}

function harness() {
  const pending: PendingRead[] = [];
  const reader = new AgentHistoryReader(
    (before, signal) =>
      new Promise<AgentActivityPage>((resolve, reject) =>
        pending.push({ before, signal, resolve, reject }),
      ),
  );
  /** Answers the read in flight, and lets what it settles run. */
  const answer = async (result: AgentActivityPage | Error) => {
    const read = pending.shift();
    if (!read) throw new Error("No read is in flight.");
    if (result instanceof Error) read.reject(result);
    else read.resolve(result);
    await vi.advanceTimersByTimeAsync(0);
    return read;
  };
  const ids = () => reader.getSnapshot().page?.operations.map(({ id }) => id) ?? [];
  return { reader, pending, answer, ids };
}

describe("AgentHistoryReader", () => {
  it("lands every read while the agent keeps moving: one in flight, then once more", async () => {
    const { reader, pending, answer, ids } = harness();
    reader.open();
    reader.moved("e:1");
    await answer(page(1, 3, null));
    expect(ids()).toEqual(["aop_3", "aop_2", "aop_1"]);

    // A burst of moves while a slow read flies: no new read starts, none is aborted.
    reader.moved("e:2");
    for (let n = 3; n <= 10; n++) reader.moved(`e:${n}`);
    expect(pending).toHaveLength(1);
    const first = await answer(page(1, 4, null));
    expect(first.signal.aborted).toBe(false);
    // It landed, though the agent moved while it flew; one more read covers the rest.
    expect(ids()[0]).toBe("aop_4");
    expect(pending).toHaveLength(1);
    await answer(page(1, 6, null));
    expect(ids()[0]).toBe("aop_6");
    expect(pending).toHaveLength(0);
  });

  it("reads nothing for a revision that went away and came back unchanged", async () => {
    const { reader, pending, answer } = harness();
    reader.open();
    reader.moved("e:1");
    await answer(page(1, 1, null));
    reader.moved(null);
    reader.moved(undefined);
    reader.moved("e:1");
    expect(pending).toHaveLength(0);
    // A first revision the Home had not yet said (null) is where reading began, too.
    const late = harness();
    late.reader.open();
    late.reader.moved(null);
    await late.answer(page(1, 1, null));
    late.reader.moved("e:1");
    expect(late.pending).toHaveLength(1);
  });

  it("lets the newest page stand alone when more than a page of work came meanwhile", async () => {
    const { reader, pending, answer, ids } = harness();
    reader.open();
    reader.moved("e:1");
    await answer(page(1, 3, null));
    // Away for a while: sixty new operations, more than one page holds.
    reader.moved("e:2");
    await answer(page(14, 63, "cursor-14"));
    // Nothing between operation 3 and 14 was read: the newest page stands alone, its own cursor
    // reaching back to them, rather than over a hole Show earlier would never fill.
    expect(ids()).toHaveLength(50);
    expect(ids().at(-1)).toBe("aop_14");
    expect(reader.getSnapshot().page?.nextBefore).toBe("cursor-14");
    reader.showEarlier();
    expect(pending[0]?.before).toBe("cursor-14");
    await answer(page(1, 13, null));
    expect(ids()).toHaveLength(63);
    expect(reader.getSnapshot().page?.nextBefore).toBeNull();
  });

  it("joins a newest page that reaches what is held, keeping the earlier pages read", () => {
    const held = page(1, 10, "cursor-1", [command(2)]);
    const newest = page(9, 12, "cursor-9", [command(11), command(2)]);
    const laid = layNewestPage(held, newest);
    expect(laid.operations.map(({ id }) => id)).toEqual(
      Array.from({ length: 12 }, (_, index) => `aop_${12 - index}`),
    );
    expect(laid.commands.map(({ id }) => id)).toEqual(["cmd_11", "cmd_2"]);
    expect(laid.nextBefore).toBe("cursor-1");
    // The whole history read again reaches everything, whatever it holds.
    expect(layNewestPage(page(1, 1, null), page(2, 2, null)).operations).toHaveLength(2);
    // A history held empty, then more than a page: the newest page and its cursor.
    expect(layNewestPage(page(1, 0, null), page(2, 51, "cursor-2")).nextBefore).toBe("cursor-2");
  });

  it("queues Show earlier behind a reread in flight, and a reread behind Show earlier", async () => {
    const { reader, pending, answer, ids } = harness();
    reader.open();
    reader.moved("e:1");
    await answer(page(10, 20, "cursor-10"));

    // A reread flies; the person asks for earlier work meanwhile.
    reader.moved("e:2");
    reader.showEarlier();
    expect(reader.getSnapshot()).toMatchObject({ loadingMore: true });
    expect(pending).toHaveLength(1);
    await answer(page(11, 21, "cursor-11"));
    // The reread is laid over what is held, then the earlier read starts from the cursor held now.
    expect(ids()[0]).toBe("aop_21");
    expect(pending[0]?.before).toBe("cursor-10");
    await answer(page(1, 9, null));
    expect(ids()).toHaveLength(21);
    expect(reader.getSnapshot()).toMatchObject({ loadingMore: false, failed: false });

    // Now the other way: Show earlier flies, then the agent moves.
    const other = harness();
    other.reader.open();
    other.reader.moved("e:1");
    await other.answer(page(10, 20, "cursor-10"));
    other.reader.showEarlier();
    other.reader.moved("e:2");
    expect(other.pending).toHaveLength(1);
    await other.answer(page(1, 9, null));
    await other.answer(page(12, 22, "cursor-12"));
    // Both landed, neither over the other: every operation, once, and no cursor left.
    expect(other.ids()).toHaveLength(22);
    expect(other.reader.getSnapshot().page?.nextBefore).toBeNull();
  });

  it("keeps what it has when a reread fails, and reads again on the next move", async () => {
    const { reader, pending, answer, ids } = harness();
    reader.open();
    reader.moved("e:1");
    await answer(page(1, 2, null));
    reader.moved("e:2");
    await answer(new Error("offline"));
    expect(reader.getSnapshot()).toMatchObject({ failed: false, loadingMore: false });
    expect(ids()).toEqual(["aop_2", "aop_1"]);
    reader.moved("e:3");
    expect(pending).toHaveLength(1);
    await answer(page(1, 3, null));
    expect(ids()[0]).toBe("aop_3");
  });

  it("says a failed first read, loads again on Try again, and says a failed earlier page", async () => {
    const { reader, answer } = harness();
    reader.open();
    await answer(new Error("offline"));
    expect(reader.getSnapshot()).toEqual({ page: null, loadingMore: false, failed: true });
    reader.retry();
    // Trying again reads as loading, not as a history read and empty.
    expect(reader.getSnapshot()).toEqual({ page: undefined, loadingMore: false, failed: false });
    await answer(page(5, 6, "cursor-5"));
    reader.showEarlier();
    await answer(new Error("offline"));
    expect(reader.getSnapshot()).toMatchObject({ loadingMore: false, failed: true });
    expect(reader.getSnapshot().page?.operations).toHaveLength(2);
  });

  it("installs nothing once closed, and reads afresh when opened again", async () => {
    const { reader, pending, answer } = harness();
    const close = reader.open();
    close();
    expect(pending[0]?.signal.aborted).toBe(true);
    await answer(page(1, 1, null));
    expect(reader.getSnapshot().page).toBeUndefined();
    reader.open();
    expect(pending).toHaveLength(1);
    await answer(page(1, 1, null));
    expect(reader.getSnapshot().page?.operations).toHaveLength(1);
  });
});
