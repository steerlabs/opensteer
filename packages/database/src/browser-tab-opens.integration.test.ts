import { createId } from "@opensteer/core";
import {
  BrowserSurfaceIdSchema,
  createBrowserSessionId,
  type BrowserTabOpenBinding,
} from "@opensteer/protocol";
import { sql } from "kysely";
import { expect, it, vi } from "vitest";
import {
  bindBrowserTabOpen,
  getBrowserTabOpen,
  interruptPendingBrowserTabOpens,
  settleBrowserTabOpen,
} from "./browser-session-store.js";
import { createDatabase } from "./connection.js";

it("settles each open once and interrupts pending operations before a new Host admits work", async () => {
  const database = createDatabase({ connectionString: process.env.OPENSTEER_TEST_DATABASE_URL! });
  try {
    await database.transaction().execute(async (tx) => {
      await sql`create schema tab_open_settlement;
        set local search_path = tab_open_settlement, public;
        create table browser_tab_opens (owner_id text not null, idempotency_key text not null, binding jsonb not null, runner_id text, identity_key text, primary key (owner_id, idempotency_key));`.execute(
        tx,
      );
      const binding: BrowserTabOpenBinding = {
        callerUserId: createId("user"),
        idempotencyKey: "retained-key",
        requestFingerprint: "a".repeat(64),
        chosenSessionId: createBrowserSessionId(),
        browserStarted: false,
        initialPageOperationKey: "opaque-operation",
        outcome: { kind: "pending" },
      };
      await tx
        .insertInto("browserTabOpens")
        .values({
          ownerId: binding.callerUserId,
          idempotencyKey: binding.idempotencyKey,
          binding,
          runnerId: createId("runner"),
          identityKey: null,
        })
        .execute();
      const read = () => getBrowserTabOpen(tx, binding.callerUserId, binding.idempotencyKey);
      await settleBrowserTabOpen(tx, {
        ...binding,
        requestFingerprint: "b".repeat(64),
        outcome: { kind: "failed", reason: "failed" },
      });
      expect((await read())?.outcome.kind).toBe("pending");
      const failed = await settleBrowserTabOpen(tx, {
        ...binding,
        outcome: { kind: "failed", reason: "failed" },
      });
      expect(failed?.outcome).toEqual({ kind: "failed", reason: "failed" });
      expect(
        await settleBrowserTabOpen(tx, {
          ...binding,
          outcome: { kind: "opened", tabId: BrowserSurfaceIdSchema.parse("late-page") },
        }),
      ).toEqual(failed);
      expect((await read())?.outcome).toEqual({ kind: "failed", reason: "failed" });
      await tx.updateTable("browserTabOpens").set({ binding }).execute();
      await interruptPendingBrowserTabOpens(tx);
      expect((await read())?.outcome).toEqual({ kind: "failed", reason: "interrupted" });
      await settleBrowserTabOpen(tx, {
        ...binding,
        outcome: { kind: "opened", tabId: BrowserSurfaceIdSchema.parse("old-runtime") },
      });
      expect((await read())?.outcome).toEqual({ kind: "failed", reason: "interrupted" });
      const opened = {
        ...binding,
        outcome: { kind: "opened" as const, tabId: BrowserSurfaceIdSchema.parse("recorded-page") },
      };
      await tx.updateTable("browserTabOpens").set({ binding: opened }).execute();
      await interruptPendingBrowserTabOpens(tx);
      await settleBrowserTabOpen(tx, { ...binding, outcome: { kind: "failed", reason: "failed" } });
      expect((await read())?.outcome).toEqual(opened.outcome);
      await sql`drop schema tab_open_settlement cascade`.execute(tx);
    });
  } finally {
    await database.destroy();
  }
});

it("admits a pending operation while bounded pruning waits and keeps the latest successful placement", async () => {
  const database = createDatabase({ connectionString: process.env.OPENSTEER_TEST_DATABASE_URL! });
  const blocker = createDatabase({ connectionString: process.env.OPENSTEER_TEST_DATABASE_URL! });
  const ownerId = createId("user");
  const runnerId = createId("runner");
  const identityKey = "guest";
  const binding: BrowserTabOpenBinding = {
    callerUserId: ownerId,
    idempotencyKey: "new",
    requestFingerprint: "b".repeat(64),
    chosenSessionId: createBrowserSessionId(),
    browserStarted: false,
    initialPageOperationKey: "opaque",
    outcome: { kind: "pending" },
  };
  try {
    for (const [idempotencyKey, days] of [
      ["older", 4],
      ["remembered", 3],
    ] as const)
      await database
        .insertInto("browserTabOpens")
        .values({
          ownerId,
          runnerId,
          identityKey,
          idempotencyKey,
          createdAt: new Date(Date.now() - days * 86_400_000),
          binding: {
            ...binding,
            idempotencyKey,
            outcome: { kind: "opened", tabId: BrowserSurfaceIdSchema.parse(idempotencyKey) },
          },
        })
        .execute();
    await blocker.transaction().execute(async (tx) => {
      await tx
        .selectFrom("browserTabOpens")
        .select("idempotencyKey")
        .where("ownerId", "=", ownerId)
        .where("idempotencyKey", "=", "older")
        .forUpdate()
        .execute();
      await bindBrowserTabOpen(database, { binding, identityKey, runnerId });
      expect(await getBrowserTabOpen(database, ownerId, "new")).toEqual(binding);
      expect(await getBrowserTabOpen(database, ownerId, "older")).not.toBeNull();
    });
    await vi.waitFor(async () =>
      expect(await getBrowserTabOpen(database, ownerId, "older")).toBeNull(),
    );
    expect(await getBrowserTabOpen(database, ownerId, "remembered")).not.toBeNull();
  } finally {
    await database.deleteFrom("browserTabOpens").where("ownerId", "=", ownerId).execute();
    await blocker.destroy();
    await database.destroy();
  }
});
