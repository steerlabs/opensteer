import { expect, it } from "vitest";
import { createClientAction, createClientActionFamily } from "./client-action.js";
import { controlledClientSession } from "../test-support/client-connection.js";
import { HostTransportError } from "../connections/host-transport-error.js";
import { HostClientRequestError } from "../host/client.js";

it("decides not-sent synchronously and keeps lost acknowledgement uncertain after recovery", async () => {
  const session = controlledClientSession();
  let calls = 0;
  const action = createClientAction(session, {
    key: "tab:close:1",
    label: "close this tab",
    done: "closed",
    happened: "this tab closed",
    execute: async () => {
      calls++;
      throw new HostTransportError("timed-out");
    },
  });
  session.change({ phase: "recovering", network: "offline" });
  expect(action.preflight()?.kind).toBe("not-sent");
  expect((await action.run(undefined)).kind).toBe("not-sent");
  expect(calls).toBe(0);
  session.change({ phase: "ready", network: "online", readyRevision: 2 });
  expect((await action.run(undefined)).kind).toBe("unconfirmed");
  session.change({ phase: "recovering", epoch: 2 });
  session.change({ phase: "ready", readyRevision: 3 });
  expect(action.getSnapshot().outcome?.kind).toBe("unconfirmed");
  expect(calls).toBe(1);
  action.dispose();
});
it("keeps an entity's outcome in its family until authoritative reconciliation", async () => {
  const session = controlledClientSession();
  let accepted = false;
  const family = createClientActionFamily(session, {
    label: "close",
    execute: async () => {
      throw new HostTransportError("timed-out");
    },
    reconcile: async () => (accepted ? { kind: "confirmed", value: undefined } : null),
  });
  await family.for("one").run(undefined);
  expect(family.for("one").getSnapshot().outcome?.kind).toBe("unconfirmed");
  expect(family.for("two").getSnapshot().outcome).toBeNull();
  accepted = true;
  await family.for("one").reconcile();
  expect(family.for("one").getSnapshot().outcome?.kind).toBe("confirmed");
  family.dispose();
});

it.each([
  [
    "invalid-response",
    new HostClientRequestError({
      code: "internal",
      status: 502,
      reason: "invalid-response",
      message: "The response could not be read.",
      retryable: false,
    }),
  ],
  ["response-too-large", new HostTransportError("response-too-large")],
] as const)("reconciles an action whose acknowledgement is %s", async (_reason, error) => {
  const session = controlledClientSession();
  const action = createClientAction(session, {
    key: "tab:open",
    label: "open this tab",
    execute: async () => {
      throw error;
    },
    reconcile: async () => ({ kind: "confirmed", value: "tab" }),
  });
  expect(await action.run(undefined)).toMatchObject({
    kind: "unconfirmed",
    issue: { code: "unconfirmed" },
  });
  await action.reconcile();
  expect(action.getSnapshot().outcome).toEqual({ kind: "confirmed", value: "tab" });
  action.dispose();
});

it.each(["scope revoked", "connection lost"] as const)(
  "does not begin a mutation when %s before dispatch",
  async (change) => {
    const session = controlledClientSession();
    let dispatched = false;
    const action = createClientAction(session, {
      key: "close",
      label: "close",
      execute: async () => {
        dispatched = true;
      },
    });
    const pending = action.run(undefined);
    queueMicrotask(() =>
      session.change(
        change === "scope revoked" ? { scope: null } : { phase: "recovering", network: "offline" },
      ),
    );
    if (change === "scope revoked")
      expect(await pending).toEqual({ kind: "not-sent", issue: null });
    else expect((await pending).kind).toBe("not-sent");
    expect(dispatched).toBe(false);
    action.dispose();
  },
);

it("leaves the outcome unconfirmed when dispatch has begun before cancellation", async () => {
  const session = controlledClientSession();
  const started = Promise.withResolvers<void>();
  const action = createClientAction(session, {
    key: "close",
    label: "close",
    execute: async (_, signal) => {
      const request = new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      started.resolve();
      return request;
    },
  });
  const pending = action.run(undefined);
  await started.promise;
  session.change({ scope: null });
  expect(await pending).toEqual({ kind: "unconfirmed", issue: null });
  action.dispose();
});

it("treats definite runner_offline as rejected/action-failed and explicit outcome-unknown 409 as unconfirmed", async () => {
  const session = controlledClientSession();
  const offlineAction = createClientAction(session, {
    key: "tab:open:offline",
    label: "open this tab",
    execute: async () => {
      throw Object.assign(new Error("Offline"), {
        code: "runner_offline",
        status: 503,
        retryable: true,
      });
    },
  });
  const offlineOutcome = await offlineAction.run(undefined);
  expect(offlineOutcome.kind).toBe("rejected");
  expect(offlineOutcome.kind === "confirmed" ? null : offlineOutcome.issue?.code).toBe(
    "action-failed",
  );
  offlineAction.dispose();

  const unknownAction = createClientAction(session, {
    key: "tab:open:unknown",
    label: "open this tab",
    execute: async () => {
      throw Object.assign(new Error("Unknown"), {
        code: "outcome-unknown",
        reason: "outcome-unknown",
        status: 409,
        retryable: false,
      });
    },
  });
  const unknownOutcome = await unknownAction.run(undefined);
  expect(unknownOutcome.kind).toBe("unconfirmed");
  expect(unknownOutcome.kind === "confirmed" ? null : unknownOutcome.issue?.code).toBe(
    "unconfirmed",
  );
  unknownAction.dispose();

  // Generic service failures (503 unavailable, 429 timeout) stay fail-closed unconfirmed.
  for (const error of [
    Object.assign(new Error("Service unavailable"), {
      code: "unavailable",
      reason: "unavailable",
      status: 503,
      retryable: true,
    }),
    Object.assign(new Error("Request timed out"), {
      code: "timeout",
      reason: "timeout",
      status: 429,
      retryable: true,
    }),
  ]) {
    const genericServiceAction = createClientAction(session, {
      key: `tab:open:${error.code}`,
      label: "open this tab",
      execute: async () => {
        throw error;
      },
    });
    const outcome = await genericServiceAction.run(undefined);
    expect(outcome.kind).toBe("unconfirmed");
    expect(outcome.kind === "confirmed" ? null : outcome.issue?.code).toBe("unconfirmed");
    genericServiceAction.dispose();
  }
});
it("says nothing when the person cancels confirming it's them, and Sign in again when the device cannot", async () => {
  const { PresenceCancelledError, signInAgainToContinue } = await import("../host/presence.js");
  const { presentClientIssue } = await import("../feedback/client-issue.js");
  const session = controlledClientSession();
  session.change({ phase: "ready", network: "online", readyRevision: 1 });
  const run = async (error: Error) => {
    const action = createClientAction(session, {
      key: "device:remove",
      label: "remove this device",
      done: "removed",
      execute: async () => {
        throw error;
      },
    });
    const outcome = await action.run(undefined);
    action.dispose();
    return outcome;
  };
  expect(await run(new PresenceCancelledError())).toEqual({ kind: "not-sent", issue: null });
  const refused = await run(signInAgainToContinue());
  expect(refused.kind).toBe("rejected");
  expect(refused.kind !== "confirmed" && presentClientIssue(refused.issue!).title).toBe(
    "Not removed. Sign in again to continue.",
  );
});
