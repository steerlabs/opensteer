import type { MockHostClient } from "@opensteer/client/mock";
import {
  DeviceIdSchema,
  TabIdSchema,
  ThreadIdSchema,
  sameOwner,
  type AgentConnectionId,
  type AgentLivePlace,
  type DeviceId,
  type WorkOwner,
} from "@opensteer/core";

/** The preview Home's task "Build the new architecture", which holds Notes on the Home's Mac. */
export const usingNotes = "thr_00000000-0000-4000-8000-000000000001";

/** A Mac session in the preview by who holds it, and the Mac it is on. */
function sessionHeldBy(source: Pick<MockHostClient, "getSnapshot">, owner: WorkOwner) {
  for (const machine of source.getSnapshot().machines)
    for (const session of machine.computerUse?.sessions ?? [])
      if (sameOwner(session.owner, owner)) return { machine, session };
  return null;
}

/** A task's Mac session in the preview, and the Mac it is on. */
export function taskSessionOf(source: Pick<MockHostClient, "getSnapshot">, threadId: string) {
  return sessionHeldBy(source, { kind: "task", threadId: ThreadIdSchema.parse(threadId) });
}

/** Where the Home says an agent works now: a page tab by its ID. */
export function tabPlace(tabId: string): AgentLivePlace {
  return { kind: "tab", tabId: TabIdSchema.parse(tabId) };
}

/** Where the Home says an agent works now: a computer, Mac or phone, by its ID. */
export function computerPlace(
  computerId: string,
  name: string,
  app?: { readonly bundleId: string; readonly displayName: string },
): AgentLivePlace {
  const id: DeviceId = DeviceIdSchema.parse(computerId);
  return {
    kind: "computer",
    computerId: id,
    target: {
      grant: app
        ? {
            kind: "computer-app",
            approvalId: `approval-${app.bundleId}`,
            deviceId: id,
            app: { kind: "mac-app", bundleId: app.bundleId, teamId: null },
          }
        : { kind: "device" },
      name: app?.displayName ?? name,
      device: { id, name },
    },
  };
}

/** The preview's Notes session handed to a connected agent, as the Home lists it: no Run, no task. */
export function agentHoldsNotes(source: MockHostClient, connectionId: AgentConnectionId) {
  const owner = { kind: "agent", connectionId } as const;
  source.mockComputerUseSession({ owner });
  const found = sessionHeldBy(source, owner);
  if (!found) throw new Error("The preview has no Notes session");
  return found;
}
