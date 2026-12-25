import type { RunnerId, UserId } from "@opensteer/core";
import type { OpensteerStore } from "@opensteer/database";
import type { RealtimeHub } from "@opensteer/orchestration";
import type {
  ComputerUseSessionId,
  ShellCloseReason,
  ShellSessionSummary,
} from "@opensteer/protocol";
import type { ResourceRevisions } from "../runtime/personal-resource-revisions.js";

/**
 * Which apps on a Mac an agent is acting in now, for each changed session.
 * Unlike the list notice, it carries facts about one machine, so it goes only
 * to the Mac's owner, whose machines list is where those sessions are shown,
 * and shows them at once.
 *
 * The list moves as well. While the agent goes on in an app nothing more is said
 * of it, so an answer read before this change would keep showing the app it left:
 * every client reads the list again. Once all is quiet only a client that was
 * away does, when it attaches.
 */
export function notifyComputerPresence(
  realtime: Pick<RealtimeHub, "sendToUsers">,
  revisions: Pick<ResourceRevisions, "advance" | "bump">,
  ownerUserId: UserId,
  sessions: readonly {
    readonly actingAppKeys: readonly string[];
    readonly actingDisplay?: boolean;
    readonly sessionId: ComputerUseSessionId;
  }[],
): void {
  if (sessions.length === 0) return;
  realtime.sendToUsers([ownerUserId], {
    sessions: sessions.map((session) => ({
      actingAppKeys: [...session.actingAppKeys],
      ...(session.actingDisplay === undefined ? {} : { actingDisplay: session.actingDisplay }),
      sessionId: session.sessionId,
    })),
    type: "host.computer-presence",
  });
  if (
    sessions.some(({ actingAppKeys, actingDisplay }) => actingDisplay || actingAppKeys.length > 0)
  )
    revisions.bump("machine");
  else revisions.advance("machine");
}

export interface MachineAccessNotifier {
  ended(input: {
    readonly endReason: ShellCloseReason;
    readonly runnerId: RunnerId;
    readonly session: ShellSessionSummary;
  }): Promise<void>;
  started(input: {
    readonly runnerId: RunnerId;
    readonly session: ShellSessionSummary;
  }): Promise<void>;
}

export function machineAccessNotifier(options: {
  readonly onError: (error: unknown) => void;
  readonly realtime: Pick<RealtimeHub, "connectedUserIds" | "sendToUsers">;
  readonly store: Pick<OpensteerStore, "effectiveMachineOwner" | "userById">;
}): MachineAccessNotifier {
  const deliver = async (
    runnerId: RunnerId,
    message: Parameters<RealtimeHub["sendToUsers"]>[1],
  ): Promise<void> => {
    try {
      const recipients = await machineOwners(options, runnerId);
      if (recipients.length) options.realtime.sendToUsers(recipients, message);
    } catch (error) {
      options.onError(error);
    }
  };
  return {
    ended: ({ endReason, runnerId, session }) =>
      deliver(runnerId, {
        endReason,
        runnerId,
        session,
        type: "host.machine.access.session.ended",
      }),
    started: ({ runnerId, session }) =>
      deliver(runnerId, { runnerId, session, type: "host.machine.access.session.started" }),
  };
}

async function machineOwners(
  options: {
    realtime: Pick<RealtimeHub, "connectedUserIds">;
    store: Pick<OpensteerStore, "effectiveMachineOwner" | "userById">;
  },
  runnerId: RunnerId,
): Promise<readonly UserId[]> {
  const ownership = await options.store.effectiveMachineOwner(runnerId);
  const ownerId = ownership?.effectiveOwner;
  if (!ownerId || !options.realtime.connectedUserIds().includes(ownerId)) return [];
  const owner = await options.store.userById(ownerId);
  return owner && !owner.disabledAt ? [ownerId] : [];
}
