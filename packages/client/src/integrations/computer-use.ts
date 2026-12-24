import type { ComputerUseSessionSummary, MachineSummary } from "@opensteer/protocol";
import { computerAppIdentityKey } from "@opensteer/integration-core";
import { sameOwner, type WorkOwner } from "@opensteer/core";
import { computerUseSessionAppKey, computerUseSessionApps } from "@opensteer/protocol";
import { turnComputer, type TranscriptGroup, type Turn } from "../host/agent-activity-model.js";
import type { HostClient } from "../host/client.js";
import { mutationIdempotencyKey } from "../host/rpc-result.js";
import { canWatchComputer } from "./computer-reasons.js";

export {
  canWatchComputer,
  canWatchComputer as canStreamComputerDisplay,
} from "./computer-reasons.js";

/** What agents are doing now in a computer's apps and on a phone's screen, and stopping it. */

/** `Notes`, `Notes and Calendar`, `Notes, Calendar and 2 more`. */
export function computerUseAppsPhrase(apps: readonly { readonly displayName: string }[]): string {
  const names = apps.map((app) => app.displayName);
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}

/**
 * `Using Notes`, `Using Notes and Calendar`: one live session, by what it
 * holds. A phone's session holds its whole screen rather than apps.
 */
export function computerUseSessionTitle(session: ComputerUseSessionSummary): string {
  return session.display
    ? "Using the whole screen"
    : `Using ${computerUseAppsPhrase(computerUseSessionApps(session))}`;
}

/** A phone's screen as its page shows it: the one task using it, and whether it can be opened here. */
export function phoneScreenUse(machine: MachineSummary, hostConnected: boolean) {
  const display = machine.phoneDisplay;
  if (!display || !hostConnected) return { session: null, canView: false, canInput: false };
  return {
    // A disconnected phone cannot have a confirmed live session.
    session:
      display.control.state === "ready"
        ? (machine.computerUse?.sessions.find((session) => session.display) ?? null)
        : null,
    canView: display.view.state === "ready",
    canInput: display.input.state === "ready",
  };
}

export async function stopComputerUseSession(
  hostClient: Pick<HostClient, "dispatch">,
  sessionId: ComputerUseSessionSummary["sessionId"],
): Promise<void> {
  // The person's command, through the one door (AD10).
  await hostClient.dispatch({
    idempotencyKey: mutationIdempotencyKey(`computer-use:stop:${sessionId}`),
    sessionId,
    type: "computer.session.stop",
  });
}

/** One owner-visible computer session that can show a live picture. */
export interface WatchableComputerSession {
  readonly machine: MachineSummary;
  readonly session: ComputerUseSessionSummary;
}

/**
 * A task's or a connected agent's computer use that can be watched now, newest first: a session
 * naming this owner is its work in progress (the Host ends a Run's sessions when the Run ends).
 */
export function ownerComputerSessions(input: {
  readonly hostConnected: boolean;
  readonly machines: readonly MachineSummary[];
  readonly owner: WorkOwner | null;
}): WatchableComputerSession[] {
  const { owner } = input;
  if (!input.hostConnected || owner === null) return [];
  return input.machines
    .filter(canWatchComputer)
    .flatMap((machine) =>
      (machine.computerUse?.sessions ?? [])
        .filter((session) => sameOwner(session.owner, owner))
        .map((session) => ({ machine, session })),
    )
    .sort((left, right) => right.session.openedAt.localeCompare(left.session.openedAt));
}

/**
 * A live turn at work on one of the reader's computers, and the session its Stop
 * ends. The turn's status line says it — what the agent is doing, then where —
 * in place of "Working", so it is read where the reply is being written and
 * never beside the composer, whose Stop ends the whole reply.
 *
 * It needs the session as well as the step. The Host shows a Mac's sessions
 * to its owner alone, who is the one the agent acts for there and the only
 * one who can stop it; everyone else reads the turn's ordinary status. And a
 * session that has ended — stopped, swept, its Mac gone — takes the line with
 * it at once, while the step that last happened there still stands in the
 * transcript.
 */
interface ComputerUseNowBase {
  /** What the agent is doing there now: `Typing in Notes`, `Using Notes`. */
  readonly action: string;
  /** Where, and what else it holds there: `On Mac mini · also using Calendar`. */
  readonly place: string;
  readonly machine: MachineSummary;
  readonly session: ComputerUseSessionSummary;
}

export type ComputerUseNow = ComputerUseNowBase &
  ({ readonly kind: "app"; readonly app: string } | { readonly kind: "phone" });

export function computerUseNow(
  turn: Turn,
  machines: readonly MachineSummary[],
): ComputerUseNow | null {
  const at = turnComputer(turn);
  if (at === null) return null;
  const machine = machines.find(({ id }) => id === at.runnerId);
  // An offline computer's last report is not a session anybody can see or stop.
  const session =
    machine?.status === "online"
      ? machine.computerUse?.sessions.find(({ runId }) => runId === turn.runId)
      : undefined;
  if (!machine || !session) return null;
  if (at.kind === "phone") {
    return {
      action: at.action,
      kind: "phone",
      machine,
      place: `On ${machine.name}`,
      session,
    };
  }
  const currentKeys = new Set([
    at.bundleId,
    computerAppIdentityKey({
      bundleId: at.bundleId,
      displayName: at.app,
      teamId: null,
    }),
  ]);
  const others = computerUseSessionApps(session).filter(
    (app) =>
      !currentKeys.has(computerUseSessionAppKey(app)) &&
      !currentKeys.has(computerAppIdentityKey(app)),
  );
  return {
    action: at.action,
    app: at.app,
    kind: "app",
    machine,
    place: `On ${machine.name}${others.length > 0 ? ` · also using ${computerUseAppsPhrase(others)}` : ""}`,
    session,
  };
}

/**
 * The same, for a Thread's transcript as a whole: its latest turn is the only
 * one that can be live. The jump button asks it while the reader is scrolled
 * away from the line, because that is where the Stop is.
 */
export function threadComputerUseNow(
  groups: readonly TranscriptGroup[],
  machines: readonly MachineSummary[],
): ComputerUseNow | null {
  const latest = groups.findLast((group) => group.kind === "turn");
  return latest?.kind === "turn" ? computerUseNow(latest.turn, machines) : null;
}

/**
 * `Using Notes on Mac mini`: the jump button's words while the line is out of
 * view — the app, not each step, so a floating button holds its size.
 */
export function computerUseNowSummary(now: ComputerUseNow): string {
  return now.kind === "phone"
    ? `Using ${now.machine.name}`
    : `Using ${now.app} on ${now.machine.name}`;
}

/**
 * The line's one control. It ends this Run's use of that Mac and nothing
 * else: the reply carries on without it, which is what sets it apart from
 * the composer's Stop.
 */
export const computerUseStop = { busyLabel: "Stopping…", label: "Stop using Mac" } as const;

/**
 * The Stop's spoken name: its visible words, then which Mac, so a person
 * saying what they see can press it and a listener hears where it acts.
 */
export function computerUseStopLabel(machineName: string): string {
  return `${computerUseStop.label}, ${machineName}`;
}
