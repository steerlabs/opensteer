import { expect, it, vi } from "vitest";
import { createControlPlaneDatabase } from "../database/database.js";
import { BrowserOperations } from "./browser-operations.js";

it("bounds a slow checkout without releasing capacity or dispatching after the deadline", async () => {
  const db = createControlPlaneDatabase({ connectionString: "postgres://unused.invalid/unused" });
  const controller = vi.fn(async () => ({ url: "late" }));
  const operations = new BrowserOperations(db, controller);
  const checkedOut = Promise.withResolvers<void>();
  const waiting = { waiting: "opening" };
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  try {
    const opens = Array.from({ length: 4 }, () =>
      operations.open(async (operation) => {
        await checkedOut.promise;
        return operation.call({
          path: "/open",
          body: { browser: "b1", who: "session-1", order: "1" },
        });
      }),
    );
    await vi.advanceTimersByTimeAsync(9001);
    expect(await Promise.all(opens)).toEqual(Array(4).fill(waiting));
    const next = () => operations.open(async () => ({ ready: true }));
    expect(await next()).toEqual(waiting);
    checkedOut.resolve();
    await vi.advanceTimersByTimeAsync(1);
    expect(controller).not.toHaveBeenCalled();
    expect(await next()).toEqual({ ready: true });
  } finally {
    checkedOut.resolve();
    vi.useRealTimers();
    await db.destroy();
  }
});
