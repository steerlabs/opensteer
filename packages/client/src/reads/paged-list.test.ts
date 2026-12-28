import { describe, expect, it, vi } from "vitest";
import { controlledClientSession } from "../test-support/client-connection.js";
import { PagedList, type KeysetPage } from "./paged-list.js";

describe("PagedList", () => {
  it("reloads from the first page on invalidation after Show more fails", async () => {
    const session = controlledClientSession();
    const cursors: (string | null)[] = [];
    let invalidate = () => {};
    let attempt = 0;
    const list = new PagedList<string>(
      session,
      async (cursor) => {
        cursors.push(cursor);
        attempt += 1;
        if (attempt === 1) return { items: ["google-calendar:install"], nextCursor: "page-2" };
        if (attempt === 2)
          throw new Error("Catalog changed or cursor is invalid; restart the listing");
        if (cursor !== null)
          throw new Error("Catalog changed or cursor is invalid; restart the listing");
        return { items: ["google-calendar:installed"], nextCursor: null };
      },
      undefined,
      (listener) => {
        invalidate = listener;
        return () => {};
      },
    );

    const stop = list.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(list.getState().loading).toBe(false));
      expect(list.getState().items).toEqual(["google-calendar:install"]);

      await list.more();
      expect(list.getState().error).not.toBeNull();
      expect(list.getState().items).toEqual(["google-calendar:install"]);

      invalidate();
      await vi.waitFor(() => expect(list.getState().items).toEqual(["google-calendar:installed"]));
      expect(list.getState().error).toBeNull();
      expect(cursors).toEqual([null, "page-2", null]);
    } finally {
      stop();
      list.dispose();
    }
  });

  it("reloads from the first page on reconnect after Show more is pressed offline", async () => {
    const session = controlledClientSession();
    const cursors: (string | null)[] = [];
    let attempt = 0;
    const list = new PagedList<string>(session, async (cursor) => {
      cursors.push(cursor);
      attempt += 1;
      if (attempt === 1) return { items: ["one"], nextCursor: "page-2" };
      return { items: ["one-fresh"], nextCursor: "page-2-fresh" };
    });

    const stop = list.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(list.getState().loading).toBe(false));
      session.change({ network: "offline" });
      await list.more();
      expect(list.getState().error?.code).toBe("refresh-failed");

      session.change({ network: "online" });
      await vi.waitFor(() => expect(list.getState().items).toEqual(["one-fresh"]));
      expect(cursors).toEqual([null, null]);
    } finally {
      stop();
      list.dispose();
    }
  });

  it("keeps loaded pages when returning to the window, and resets to one page on reload", async () => {
    const session = controlledClientSession();
    const cursors: (string | null)[] = [];
    let generation = 0;
    const list = new PagedList<string>(session, async (cursor) => {
      cursors.push(cursor);
      if (cursor === null) {
        generation += 1;
        return {
          items: [`g${generation}-1`, `g${generation}-2`],
          nextCursor: `g${generation}-c2`,
        };
      }
      if (cursor === `g${generation}-c2`) {
        return {
          items: [`g${generation}-3`, `g${generation}-4`],
          nextCursor: `g${generation}-c3`,
        };
      }
      throw new Error(`Unexpected cursor: ${cursor}`);
    });

    const stop = list.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(list.getState().loading).toBe(false));
      expect(list.getState().items).toEqual(["g1-1", "g1-2"]);

      await list.more();
      expect(list.getState().items).toEqual(["g1-1", "g1-2", "g1-3", "g1-4"]);
      expect(list.getState().nextCursor).toBe("g1-c3");

      session.change({ visibility: "background" });
      session.change({ visibility: "foreground" });
      await vi.waitFor(() =>
        expect(list.getState().items).toEqual(["g2-1", "g2-2", "g2-3", "g2-4"]),
      );
      expect(list.getState().nextCursor).toBe("g2-c3");

      await list.reload();
      expect(list.getState().items).toEqual(["g3-1", "g3-2"]);
      expect(list.getState().nextCursor).toBe("g3-c2");
      expect(cursors).toEqual([null, "g1-c2", null, "g2-c2", null]);
    } finally {
      stop();
      list.dispose();
    }
  });

  it("keeps a Show more request pressed during an in-flight refresh", async () => {
    const session = controlledClientSession();
    const cursors: (string | null)[] = [];
    let invalidate = () => {};
    let attempt = 0;
    let releaseRefresh: ((page: KeysetPage<string>) => void) | undefined;
    const list = new PagedList<string>(
      session,
      async (cursor) => {
        cursors.push(cursor);
        attempt += 1;
        if (attempt === 1) return { items: ["p1-initial"], nextCursor: "c2-old" };
        if (attempt === 2) {
          return new Promise<KeysetPage<string>>((resolve) => {
            releaseRefresh = resolve;
          });
        }
        return { items: [`after:${cursor}`], nextCursor: null };
      },
      undefined,
      (listener) => {
        invalidate = listener;
        return () => {};
      },
    );

    const stop = list.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(list.getState().loading).toBe(false));
      invalidate();
      await vi.waitFor(() => expect(releaseRefresh).toBeDefined());

      const morePromise = list.more();
      releaseRefresh!({ items: ["p1-fresh"], nextCursor: "c2-fresh" });
      await morePromise;

      expect(list.getState().items).toEqual(["p1-fresh", "after:c2-fresh"]);
      expect(list.getState().nextCursor).toBeNull();
      expect(list.getState().loadingMore).toBe(false);
      expect(cursors).toEqual([null, null, "c2-fresh"]);
    } finally {
      stop();
      list.dispose();
    }
  });

  it("does not duplicate page one if a refresh reaches the end before a queued Show more runs", async () => {
    const session = controlledClientSession();
    const cursors: (string | null)[] = [];
    let invalidate = () => {};
    let attempt = 0;
    let releaseRefresh: ((page: KeysetPage<string>) => void) | undefined;
    const list = new PagedList<string>(
      session,
      async (cursor) => {
        cursors.push(cursor);
        attempt += 1;
        if (attempt === 1) return { items: ["p1-initial"], nextCursor: "c2-old" };
        if (attempt === 2) {
          return new Promise<KeysetPage<string>>((resolve) => {
            releaseRefresh = resolve;
          });
        }
        throw new Error("Should not read again when the refreshed list has no nextCursor");
      },
      undefined,
      (listener) => {
        invalidate = listener;
        return () => {};
      },
    );

    const stop = list.subscribe(() => {});
    try {
      await vi.waitFor(() => expect(list.getState().loading).toBe(false));
      invalidate();
      await vi.waitFor(() => expect(releaseRefresh).toBeDefined());

      const morePromise = list.more();
      releaseRefresh!({ items: ["only-one"], nextCursor: null });
      await morePromise;

      expect(list.getState().items).toEqual(["only-one"]);
      expect(list.getState().nextCursor).toBeNull();
      expect(cursors).toEqual([null, null]);
    } finally {
      stop();
      list.dispose();
    }
  });
});
