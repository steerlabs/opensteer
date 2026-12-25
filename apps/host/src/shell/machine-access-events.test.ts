import { createId, type UserId } from "@opensteer/core";
import {
  mintComputerUseSessionId,
  type HostToClientMessage,
  type ShellSessionSummary,
} from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { ResourceRevisions } from "../runtime/personal-resource-revisions.js";
import { machineAccessNotifier, notifyComputerPresence } from "./machine-access-events.js";

function summary(): ShellSessionSummary {
  return {
    bytesIn: 12,
    bytesOut: 34,
    callerMachineName: "cloud-1",
    id: `shs_${globalThis.crypto.randomUUID()}` as ShellSessionSummary["id"],
    requestedBy: createId("user"),
    runId: createId("run"),
    startedAt: "2026-09-13T12:00:00.000Z",
    threadId: createId("thread"),
    threadTitle: "Fix the deploy",
  };
}

function notifierFor(input: {
  readonly connected: readonly UserId[];
  readonly ownerKind: "deployment" | "user";
  readonly effectiveOwner: UserId | null;
  readonly disabled?: boolean;
}) {
  const delivered: { readonly message: HostToClientMessage; readonly userIds: UserId[] }[] = [];
  const notifier = machineAccessNotifier({
    onError: vi.fn(),
    realtime: {
      connectedUserIds: () => input.connected,
      sendToUsers: (userIds, message) => delivered.push({ message, userIds: [...userIds] }),
    },
    store: {
      effectiveMachineOwner: async () => ({
        effectiveOwner: input.effectiveOwner,
        ownerKind: input.ownerKind,
      }),
      userById: async () => ({ disabledAt: input.disabled ? new Date() : null }),
    } as never,
  });
  return { delivered, notifier };
}

describe("machine access session notifications", () => {
  it.each(["deployment", "user"] as const)(
    "notifies only the personal owner for a %s computer",
    async (ownerKind) => {
      const owner = createId("user"),
        other = createId("user"),
        runnerId = createId("runner");
      const fixture = notifierFor({ connected: [owner, other], effectiveOwner: owner, ownerKind });
      const session = summary();
      await fixture.notifier.ended({ endReason: "run-ended", runnerId, session });
      expect(fixture.delivered).toEqual([
        {
          userIds: [owner],
          message: {
            endReason: "run-ended",
            runnerId,
            session,
            type: "host.machine.access.session.ended",
          },
        },
      ]);
    },
  );
  it("does not disclose a machine session after the owner is disabled", async () => {
    const owner = createId("user");
    const fixture = notifierFor({
      connected: [owner],
      effectiveOwner: owner,
      ownerKind: "user",
      disabled: true,
    });
    await fixture.notifier.started({ runnerId: createId("runner"), session: summary() });
    expect(fixture.delivered).toEqual([]);
  });
  it("sends nothing when a revoked machine has no ownership left to check", async () => {
    const sendToUsers = vi.fn();
    const notifier = machineAccessNotifier({
      onError: vi.fn(),
      realtime: { connectedUserIds: () => [createId("user")], sendToUsers },
      store: { effectiveMachineOwner: async () => null, userById: async () => null } as never,
    });

    await notifier.started({ runnerId: createId("runner"), session: summary() });

    expect(sendToUsers).not.toHaveBeenCalled();
  });
});

// Failure mode: an app reads the machines list while an agent moves to another app, the answer comes
// last, and Watch shows the app it left for as long as it goes on in the other.
it("moves the machines list with who acts where, and wakes every client only while someone acts", () => {
  const told: HostToClientMessage[] = [];
  const woken = vi.fn();
  const revisions = new ResourceRevisions(woken);
  const owner = createId("user");
  const notify = (actingAppKeys: string[], actingDisplay?: boolean) => {
    const before = revisions.get("machine");
    woken.mockClear();
    notifyComputerPresence(
      { sendToUsers: (_users, message) => void told.push(message) },
      revisions,
      owner,
      [
        {
          actingAppKeys,
          ...(actingDisplay === undefined ? {} : { actingDisplay }),
          sessionId: mintComputerUseSessionId(),
        },
      ],
    );
    return { moved: revisions.get("machine") !== before, woke: woken.mock.calls.length > 0 };
  };
  expect(notify(["com.apple.ical", "com.apple.notes"])).toEqual({ moved: true, woke: true });
  expect(notify(["com.apple.ical"])).toEqual({ moved: true, woke: true });
  expect(notify([], true)).toEqual({ moved: true, woke: true });
  expect(notify([])).toEqual({ moved: true, woke: false });
  expect(told).toHaveLength(4);
});
