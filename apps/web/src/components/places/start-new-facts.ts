import type { CloudComputerId, CloudComputerView } from "@opensteer/control-plane-protocol";
import type { DesktopMainComputerStanding } from "@opensteer/protocol/desktop";

/** The place the person is about to leave when choosing "Start new". */
export type StartNewOffer = Pick<
  NonNullable<DesktopMainComputerStanding["startNew"]>,
  "deploymentId" | "computerKind"
>;

/** One freshest snapshot of the account's Cloud Computer list, whichever road delivered it. */
export type StartNewListState =
  | { readonly kind: "checking" }
  | { readonly kind: "failed" }
  | { readonly kind: "ready"; readonly computers: readonly CloudComputerView[] };

export type StartNewDialogRead = StartNewListState;

/** Live read state kept while StartNewDialog stays open. */
export interface StartNewReadState {
  readonly dialogRead: StartNewDialogRead;
  readonly newerWindowList: readonly CloudComputerView[] | null;
  readonly trackedComputerId: CloudComputerId | null;
}

export const startNewDialogStates = [
  "cloud-checking",
  "cloud-unavailable",
  "cloud-paid",
  "cloud-paid-own-browser",
  "cloud-given",
  "cloud-ended",
  "cloud-ended-own-browser",
  "cloud-left",
  "cloud-left-own-browser",
  "cloud-waiting-paid",
  "cloud-waiting-paid-own-browser",
  "cloud-waiting-given",
  "cloud-waiting-suspended-paid",
  "cloud-waiting-suspended-ended",
  "cloud-deleting",
  "cloud-already-deleted",
  "cloud-none",
  "mac-checking",
  "mac-unavailable",
  "mac-paid",
  "mac-paid-own-browser",
  "mac-given",
  "mac-ended",
  "mac-ended-own-browser",
  "mac-left",
  "mac-left-own-browser",
  "mac-waiting-paid",
  "mac-waiting-paid-own-browser",
  "mac-waiting-given",
  "mac-waiting-suspended-paid",
  "mac-waiting-suspended-ended",
  "mac-deleting",
  "mac-already-deleted",
  "mac-none",
] as const;

export type StartNewDialogState = (typeof startNewDialogStates)[number];

export interface StartNewDialogFact {
  readonly danger?: boolean;
  readonly icon: "trash" | "download" | "folder";
  readonly text: string;
}

export interface StartNewDialogRow {
  readonly target: "cloud" | "mac";
  readonly confirmDisabled: boolean;
  readonly checkingNotice: string | null;
  readonly browserWarning: string | null;
  readonly cloudStatus: string | null;
}

const checkingText = "Checking Cloud Computer settings…";
const laterSwitchBrowserWarning =
  "If you start new and later switch to your Cloud Computer, the browser on it is deleted, with its sign-ins.";
const waitingBrowserWarning = "Any browser and sign-ins on your Cloud Computer will be deleted.";
const suspendedWaitingBrowserWarning =
  "Any browser and sign-ins on your Cloud Computer will be deleted if you turn it back on or switch to it.";
const cloudUnavailableBrowserWarning =
  "If you start new and later switch to your Cloud Computer, its browser and sign-ins could be deleted.";
const macUnavailableBrowserWarning =
  "If you have a Cloud Computer, starting new could delete its browser and sign-ins.";

const paidCloudStatus =
  "The Cloud Computer itself isn’t deleted, and its subscription goes on until you delete it in Cloud Computer settings.";
const givenCloudStatus = "The Cloud Computer itself isn’t deleted.";
const endedCloudStatus =
  "Your subscription ended. Starting new won’t restart it or delete the Cloud Computer itself.";
const deletingCloudStatus =
  "This Cloud Computer is already marked for deletion. Starting new won’t change that.";
const alreadyDeletedCloudStatus = "This Cloud Computer is already deleted.";
const noneCloudStatus = "No Cloud Computer is on your account.";
const waitingPaidCloudStatus =
  "Your Cloud Computer isn’t deleted, and its subscription goes on until you delete it in Cloud Computer settings.";
const waitingGivenCloudStatus = "Your Cloud Computer isn’t deleted.";
const cloudUnavailableStatus =
  "We couldn’t check billing or whether this Cloud Computer is deleted. Check Cloud Computer settings before you continue.";
const macUnavailableStatus =
  "We couldn’t check whether you have a Cloud Computer. Check Cloud Computer settings before you continue.";

/** Exhaustive table of every Start new dialog state to its button state and facts. */
export const startNewDialogTable: Readonly<Record<StartNewDialogState, StartNewDialogRow>> = {
  "cloud-checking": {
    target: "cloud",
    confirmDisabled: true,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: checkingText,
  },
  "cloud-unavailable": {
    target: "cloud",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: cloudUnavailableBrowserWarning,
    cloudStatus: cloudUnavailableStatus,
  },
  "cloud-paid": {
    target: "cloud",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: laterSwitchBrowserWarning,
    cloudStatus: paidCloudStatus,
  },
  "cloud-paid-own-browser": {
    target: "cloud",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: paidCloudStatus,
  },
  "cloud-given": {
    target: "cloud",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: givenCloudStatus,
  },
  "cloud-ended": {
    target: "cloud",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: laterSwitchBrowserWarning,
    cloudStatus: endedCloudStatus,
  },
  "cloud-ended-own-browser": {
    target: "cloud",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: endedCloudStatus,
  },
  "cloud-left": {
    target: "cloud",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: laterSwitchBrowserWarning,
    cloudStatus: endedCloudStatus,
  },
  "cloud-left-own-browser": {
    target: "cloud",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: endedCloudStatus,
  },
  "cloud-waiting-paid": {
    target: "cloud",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: waitingBrowserWarning,
    cloudStatus: waitingPaidCloudStatus,
  },
  "cloud-waiting-paid-own-browser": {
    target: "cloud",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: waitingPaidCloudStatus,
  },
  "cloud-waiting-given": {
    target: "cloud",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: waitingGivenCloudStatus,
  },
  "cloud-waiting-suspended-paid": {
    target: "cloud",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: suspendedWaitingBrowserWarning,
    cloudStatus: waitingPaidCloudStatus,
  },
  "cloud-waiting-suspended-ended": {
    target: "cloud",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: suspendedWaitingBrowserWarning,
    cloudStatus: endedCloudStatus,
  },
  "cloud-deleting": {
    target: "cloud",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: deletingCloudStatus,
  },
  "cloud-already-deleted": {
    target: "cloud",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: alreadyDeletedCloudStatus,
  },
  "cloud-none": {
    target: "cloud",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: noneCloudStatus,
  },
  "mac-checking": {
    target: "mac",
    confirmDisabled: true,
    checkingNotice: checkingText,
    browserWarning: null,
    cloudStatus: null,
  },
  "mac-unavailable": {
    target: "mac",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: macUnavailableBrowserWarning,
    cloudStatus: macUnavailableStatus,
  },
  "mac-paid": {
    target: "mac",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: laterSwitchBrowserWarning,
    cloudStatus: paidCloudStatus,
  },
  "mac-paid-own-browser": {
    target: "mac",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: paidCloudStatus,
  },
  "mac-given": {
    target: "mac",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: null,
  },
  "mac-ended": {
    target: "mac",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: laterSwitchBrowserWarning,
    cloudStatus: null,
  },
  "mac-ended-own-browser": {
    target: "mac",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: null,
  },
  "mac-left": {
    target: "mac",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: laterSwitchBrowserWarning,
    cloudStatus: null,
  },
  "mac-left-own-browser": {
    target: "mac",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: null,
  },
  "mac-waiting-paid": {
    target: "mac",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: waitingBrowserWarning,
    cloudStatus: waitingPaidCloudStatus,
  },
  "mac-waiting-paid-own-browser": {
    target: "mac",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: waitingPaidCloudStatus,
  },
  "mac-waiting-given": {
    target: "mac",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: waitingGivenCloudStatus,
  },
  "mac-waiting-suspended-paid": {
    target: "mac",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: suspendedWaitingBrowserWarning,
    cloudStatus: waitingPaidCloudStatus,
  },
  "mac-waiting-suspended-ended": {
    target: "mac",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: suspendedWaitingBrowserWarning,
    cloudStatus: null,
  },
  "mac-deleting": {
    target: "mac",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: null,
  },
  "mac-already-deleted": {
    target: "mac",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: null,
  },
  "mac-none": {
    target: "mac",
    confirmDisabled: false,
    checkingNotice: null,
    browserWarning: null,
    cloudStatus: null,
  },
};

function isDeletionPending(view: CloudComputerView): boolean {
  return (
    view.status !== "deleted" &&
    (view.deletion !== undefined ||
      (view.status === "needs_attention" && view.reasonCode === "cloud-computer-deletion-pending"))
  );
}

function findCloudComputer(
  offer: StartNewOffer,
  computers: readonly CloudComputerView[],
  trackedComputerId: CloudComputerId | null | undefined,
): CloudComputerView | null {
  const cloud = offer.computerKind === "cloud-computer";
  if (cloud) {
    if (trackedComputerId) {
      const tracked = computers.find(
        (view) => view.id === trackedComputerId && view.status !== "deleted",
      );
      if (tracked) return tracked;
    }
    const byDeployment = computers.find(
      (view) => view.status !== "deleted" && view.deploymentId === offer.deploymentId,
    );
    if (byDeployment) return byDeployment;
    const byAdopt = computers.find(
      (view) => view.status !== "deleted" && view.adoptsDeploymentId === offer.deploymentId,
    );
    if (byAdopt) return byAdopt;
    const current = computers.find((view) => view.status !== "deleted");
    if (current) {
      if (current.deploymentId === undefined && (isDeletionPending(current) || current.left)) {
        return current;
      }
      return null;
    }
    if (trackedComputerId) {
      const deletedTracked = computers.find((view) => view.id === trackedComputerId);
      if (deletedTracked) return deletedTracked;
    }
    return computers.find((view) => view.status === "deleted") ?? null;
  }

  if (trackedComputerId) {
    const tracked = computers.find(
      (view) => view.id === trackedComputerId && view.status !== "deleted",
    );
    if (tracked) return tracked;
  }
  const byAdopt = computers.find(
    (view) => view.status !== "deleted" && view.adoptsDeploymentId === offer.deploymentId,
  );
  if (byAdopt) return byAdopt;
  const byLeft = computers.find((view) => view.status !== "deleted" && view.left);
  if (byLeft) return byLeft;
  if (computers.some((view) => view.status !== "deleted" && !isDeletionPending(view))) {
    return null;
  }
  if (trackedComputerId) {
    const deleted = computers.find((view) => view.id === trackedComputerId);
    if (deleted) return deleted;
  }
  return null;
}

function nextTrackedCloudComputerId(
  offer: StartNewOffer,
  computers: readonly CloudComputerView[],
  trackedComputerId: CloudComputerId | null,
): CloudComputerId | null {
  const matched = findCloudComputer(offer, computers, trackedComputerId);
  if (matched && matched.status !== "deleted") return matched.id;
  return trackedComputerId;
}

type CloudStanding =
  | "already-deleted"
  | "deleting"
  | "waiting-paid"
  | "waiting-paid-own-browser"
  | "waiting-given"
  | "waiting-suspended-paid"
  | "waiting-suspended-ended"
  | "given"
  | "left"
  | "left-own-browser"
  | "ended"
  | "ended-own-browser"
  | "paid"
  | "paid-own-browser";

function classifyCloudComputer(offer: StartNewOffer, computer: CloudComputerView): CloudStanding {
  if (computer.status === "deleted") return "already-deleted";
  if (isDeletionPending(computer)) return "deleting";
  if (computer.adoptsDeploymentId === offer.deploymentId) {
    if (computer.given) return "waiting-given";
    if (computer.status === "suspended") {
      if (computer.canResubscribe) {
        return computer.ownBrowser ? "ended-own-browser" : "waiting-suspended-ended";
      }
      return computer.ownBrowser ? "waiting-paid-own-browser" : "waiting-suspended-paid";
    }
    return computer.ownBrowser ? "waiting-paid-own-browser" : "waiting-paid";
  }
  if (computer.given) return "given";
  if (computer.left) return computer.ownBrowser ? "left-own-browser" : "left";
  if (computer.canResubscribe) return computer.ownBrowser ? "ended-own-browser" : "ended";
  return computer.ownBrowser ? "paid-own-browser" : "paid";
}

export function initialStartNewReadState(hasAccount: boolean): StartNewReadState {
  return {
    dialogRead: hasAccount ? { kind: "checking" } : { kind: "failed" },
    newerWindowList: null,
    trackedComputerId: null,
  };
}

export function applyStartNewDialogRead(
  previous: StartNewReadState,
  offer: StartNewOffer,
  result: Exclude<StartNewDialogRead, { readonly kind: "checking" }>,
): StartNewReadState {
  // If a newer window list arrived first after deploymentId was cleared, the slower dialog read
  // can still pin which Cloud Computer id belonged to this Opensteer without overriding a newer id.
  const trackedComputerId =
    previous.trackedComputerId === null && result.kind === "ready"
      ? nextTrackedCloudComputerId(offer, result.computers, null)
      : previous.trackedComputerId;
  return { ...previous, dialogRead: result, trackedComputerId };
}

export function applyStartNewWindowList(
  previous: StartNewReadState,
  offer: StartNewOffer,
  computers: readonly CloudComputerView[],
  startedAfterSubscribe: boolean,
): StartNewReadState {
  if (!startedAfterSubscribe) return previous;
  return {
    ...previous,
    newerWindowList: computers,
    trackedComputerId: nextTrackedCloudComputerId(offer, computers, previous.trackedComputerId),
  };
}

export function resolveStartNewList(state: StartNewReadState): StartNewListState {
  if (state.dialogRead.kind === "checking") return { kind: "checking" };
  if (state.newerWindowList !== null) return { kind: "ready", computers: state.newerWindowList };
  return state.dialogRead;
}

export function startNewDialogState(
  offer: StartNewOffer,
  listState: StartNewListState,
  trackedComputerId: CloudComputerId | null | undefined = null,
): StartNewDialogState {
  const cloud = offer.computerKind === "cloud-computer";
  if (listState.kind === "checking") return cloud ? "cloud-checking" : "mac-checking";
  if (listState.kind === "failed") return cloud ? "cloud-unavailable" : "mac-unavailable";
  const computer = findCloudComputer(offer, listState.computers, trackedComputerId);
  if (!computer) {
    if (cloud) {
      return listState.computers.some((view) => view.status !== "deleted")
        ? "cloud-unavailable"
        : "cloud-none";
    }
    return listState.computers.some((view) => view.status !== "deleted" && !isDeletionPending(view))
      ? "mac-unavailable"
      : "mac-none";
  }
  const standing = classifyCloudComputer(offer, computer);
  return cloud ? `cloud-${standing}` : `mac-${standing}`;
}

export function startNewDialogFacts(
  state: StartNewDialogState,
  computerName: string,
): { readonly confirmDisabled: boolean; readonly facts: readonly StartNewDialogFact[] } {
  const row = startNewDialogTable[state];
  const cloud = row.target === "cloud";
  const name = cloud ? "your Cloud Computer" : computerName;
  const facts: StartNewDialogFact[] = [
    {
      danger: true,
      icon: "trash",
      text: `The Opensteer on ${name} is deleted from your account, with its tasks, automations and files.`,
    },
  ];
  if (row.checkingNotice) facts.push({ icon: "folder", text: row.checkingNotice });
  if (row.browserWarning) facts.push({ danger: true, icon: "trash", text: row.browserWarning });
  facts.push({
    icon: "download",
    text: `To keep a copy, export it on ${name} first, if you still can.`,
  });
  if (!cloud) {
    facts.push({
      icon: "folder",
      text: `Its files stay on ${name}’s disk, but Opensteer won’t show them anymore.`,
    });
  }
  if (row.cloudStatus) facts.push({ icon: "folder", text: row.cloudStatus });
  return { confirmDisabled: row.confirmDisabled, facts };
}
