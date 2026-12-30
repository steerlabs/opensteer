import { zoneWords } from "@opensteer/control-plane-protocol";
import {
  automaticallyRunnable,
  includedAiModel,
  includedAiProvider,
  isFreeModel,
  resolveHostHomeKind,
} from "@opensteer/core";
import type { HostSnapshot, ThreadSummary } from "../host/client.js";
import type { TaskStarter } from "../host/task-starters.js";
import type { ThreadPlacementOption } from "../host/thread-placement.js";
import { noPlanSignsIn } from "../host/setup-ai.js";
import { cloudWords } from "./cloud-computer-copy.js";
import { hostsDeployment, isServiceMachine } from "./computers.js";
import { isPhoneMachine } from "./devices-screen.js";

/** The words of somebody's first minutes on a Cloud Computer, in one place. */
export const cloudFirstMinutes = {
  title: cloudWords("cloud.first.title"),
  leave: "You can shut your laptop now.",
  leavePhone: "You can lock your phone now.",
  leaveDetail: "It goes on until it's done or needs an answer from you.",
  /** Of a page in a browser: once closed it can tell nobody anything. */
  leaveQuestion: "A closed page can't call you, so look in again.",
  ownAi: "Use your own AI from here on",
  ownAiDetail: "The included one did this task. Yours can take on more.",
  ownAiAction: "Choose your AI",
} as const;

/**
 * What a new Cloud Computer can do first. Each ends where the person says what about, so choosing
 * one leaves the cursor at the only words still missing.
 */
export const cloudFirstStarters: readonly TaskStarter[] = [
  {
    title: cloudWords("cloud.first.follow"),
    detail: cloudWords("cloud.first.followDetail"),
    // A card can stay open across a change of zone. Read the person's clock when chosen.
    get text() {
      return cloudWords("cloud.first.followText", {
        zone: zoneWords(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"),
      });
    },
  },
  {
    title: cloudWords("cloud.first.project"),
    detail: cloudWords("cloud.first.projectDetail"),
    text: cloudWords("cloud.first.projectText"),
  },
];

/**
 * What the person wrote on the website while their computer was made, from the address it opened
 * at; null when the address carries none. It stays behind the `#`, so no server ever sees it.
 */
export function firstTaskIn(hash: string): string | null {
  if (!hash.startsWith("#job=")) return null;
  try {
    return decodeURIComponent(hash.slice("#job=".length)).slice(0, 2_000);
  } catch {
    return "";
  }
}

/** Whether Opensteer runs on a Cloud Computer, rather than on a computer of the person's. */
export function runsOnCloudComputer(snapshot: Pick<HostSnapshot, "identityConfig">): boolean {
  return resolveHostHomeKind(snapshot.identityConfig) === "cloud-computer";
}

type Cloud = Pick<HostSnapshot, "environments" | "identityConfig" | "machines">;

/** Whether the task runs on the Cloud Computer that Opensteer itself runs on. */
function onCloudComputer(snapshot: Cloud, thread: Pick<ThreadSummary, "environmentId">): boolean {
  return (
    runsOnCloudComputer(snapshot) &&
    snapshot.environments.some(
      ({ id, managedWorkspace }) => id === thread.environmentId && managedWorkspace === true,
    )
  );
}

/**
 * Whether the person's laptop can be shut under a task: it is at work on the Cloud Computer, asks
 * nothing, and no other computer is joined that it could be using. A phone or a service doesn't
 * count, as neither is what they would shut.
 */
export function laptopCanBeShut(
  snapshot: Cloud,
  thread: Pick<ThreadSummary, "environmentId" | "pendingRequests" | "status">,
): boolean {
  return (
    thread.status === "running" &&
    thread.pendingRequests === 0 &&
    onCloudComputer(snapshot, thread) &&
    snapshot.machines.every(
      (machine) => hostsDeployment(machine) || isPhoneMachine(machine) || isServiceMachine(machine),
    )
  );
}

/**
 * Whether to offer the person their own AI after the included one finished a task on
 * the Cloud Computer, no account of theirs could have, and there is a plan they can sign in to.
 */
export function offersOwnAi(
  snapshot: Cloud,
  thread: Pick<
    ThreadSummary,
    "environmentId" | "latestRunCompletedAt" | "latestRunStatus" | "modelSelection" | "status"
  >,
  placements: readonly ThreadPlacementOption[],
): boolean {
  return (
    thread.status === "idle" &&
    thread.latestRunCompletedAt !== null &&
    thread.latestRunStatus === "completed" &&
    thread.modelSelection.providerId === includedAiProvider &&
    thread.modelSelection.modelId === includedAiModel &&
    onCloudComputer(snapshot, thread) &&
    !snapshot.environments.some(
      (environment) => environment.id === thread.environmentId && noPlanSignsIn(environment),
    ) &&
    !placements.some(
      (placement) =>
        placement.environmentId === thread.environmentId &&
        automaticallyRunnable(placement) &&
        placement.modelSelection.providerId !== includedAiProvider &&
        !isFreeModel(placement.modelSelection),
    )
  );
}
