import { CloudComputerIdSchema, type CloudComputerView } from "@opensteer/control-plane-protocol";
import { DeploymentIdSchema } from "@opensteer/core";
import { describe, expect, it } from "vitest";
import {
  applyStartNewDialogRead,
  applyStartNewWindowList,
  initialStartNewReadState,
  resolveStartNewList,
  startNewDialogFacts,
  startNewDialogState,
  startNewDialogStates,
  startNewDialogTable,
  type StartNewDialogState,
  type StartNewListState,
  type StartNewOffer,
} from "./start-new-facts.js";

const computerId = CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-0000000000c1");
const secondComputerId = CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-0000000000c2");
const offerDeploymentId = DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-0000000000a1");
const otherDeploymentId = DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-0000000000b2");
const address = "https://k7q2.cloud.opensteer.example";

const cloudOffer: StartNewOffer = {
  deploymentId: offerDeploymentId,
  computerKind: "cloud-computer",
};
const macOffer: StartNewOffer = {
  deploymentId: offerDeploymentId,
  computerKind: "mac",
};

const laterSwitchBrowser =
  "If you start new and later switch to your Cloud Computer, the browser on it is deleted, with its sign-ins.";
const waitingBrowser = "Any browser and sign-ins on your Cloud Computer will be deleted.";
const suspendedWaitingBrowser =
  "Any browser and sign-ins on your Cloud Computer will be deleted if you turn it back on or switch to it.";
const cloudUnavailableBrowser =
  "If you start new and later switch to your Cloud Computer, its browser and sign-ins could be deleted.";
const macUnavailableBrowser =
  "If you have a Cloud Computer, starting new could delete its browser and sign-ins.";

const paidStatus =
  "The Cloud Computer itself isn’t deleted, and its subscription goes on until you delete it in Cloud Computer settings.";
const givenStatus = "The Cloud Computer itself isn’t deleted.";
const endedStatus =
  "Your subscription ended. Starting new won’t restart it or delete the Cloud Computer itself.";
const deletingStatus =
  "This Cloud Computer is already marked for deletion. Starting new won’t change that.";
const alreadyDeletedStatus = "This Cloud Computer is already deleted.";
const noneCloudStatus = "No Cloud Computer is on your account.";
const waitingPaidStatus =
  "Your Cloud Computer isn’t deleted, and its subscription goes on until you delete it in Cloud Computer settings.";
const waitingGivenStatus = "Your Cloud Computer isn’t deleted.";
const cloudUnavailableStatus =
  "We couldn’t check billing or whether this Cloud Computer is deleted. Check Cloud Computer settings before you continue.";
const macUnavailableStatus =
  "We couldn’t check whether you have a Cloud Computer. Check Cloud Computer settings before you continue.";

function readyView(
  extra: Partial<Extract<CloudComputerView, { status: "ready" }>> = {},
): CloudComputerView {
  return {
    id: computerId,
    egress: "assigned",
    status: "ready",
    address,
    deploymentId: offerDeploymentId,
    ...extra,
  };
}

function endedView(
  extra: Partial<Extract<CloudComputerView, { status: "suspended" }>> = {},
): CloudComputerView {
  return {
    id: computerId,
    egress: "assigned",
    status: "suspended",
    deploymentId: offerDeploymentId,
    reason: "Your subscription ended.",
    reasonCode: "cloud-computer-billing-problem",
    canResubscribe: true,
    ...extra,
  };
}

function leftView(
  extra: Partial<Extract<CloudComputerView, { status: "suspended" }>> = {},
): CloudComputerView {
  return {
    id: computerId,
    egress: "assigned",
    status: "suspended",
    reason: "Opensteer moved to another computer.",
    reasonCode: "cloud-computer-billing-problem",
    left: true,
    ...extra,
  };
}

function waitingView(
  extra: Partial<Extract<CloudComputerView, { status: "waiting-for-opensteer" }>> = {},
): CloudComputerView {
  return {
    id: computerId,
    egress: "assigned",
    status: "waiting-for-opensteer",
    adoptsDeploymentId: offerDeploymentId,
    ...extra,
  };
}

function preparingWaitingView(
  extra: Partial<Extract<CloudComputerView, { status: "preparing" }>> = {},
): CloudComputerView {
  return {
    id: computerId,
    egress: "pending",
    status: "preparing",
    adoptsDeploymentId: offerDeploymentId,
    ...extra,
  };
}

function suspendedWaitingView(
  extra: Partial<Extract<CloudComputerView, { status: "suspended" }>> = {},
): CloudComputerView {
  return {
    id: computerId,
    egress: "assigned",
    status: "suspended",
    adoptsDeploymentId: offerDeploymentId,
    reason: "Suspended by you.",
    reasonCode: "cloud-computer-owner-suspended",
    ...extra,
  };
}

function deletingView(
  options: { vmDestroyed?: boolean; deploymentId?: boolean } = {},
): CloudComputerView {
  return {
    id: computerId,
    egress: options.vmDestroyed ? "unavailable" : "assigned",
    ...(options.deploymentId === false ? {} : { deploymentId: offerDeploymentId }),
    status: "needs_attention",
    reason: options.vmDestroyed
      ? "Cloud Computer deletion is in progress."
      : "Deletion is waiting for Stripe cancellation.",
    reasonCode: "cloud-computer-deletion-pending",
    deletion: {
      requestedAt: "2026-12-28T00:00:10.000Z",
      startedAt: "2026-12-28T00:00:11.000Z",
      computerDestroyedAt: options.vmDestroyed ? "2026-12-28T00:01:00.000Z" : null,
      backupsUnreadableAt: null,
      storedBackupDataRemovedAt: null,
    },
  };
}

function deletedView(id = computerId): CloudComputerView {
  return {
    id,
    egress: "unavailable",
    status: "deleted",
    deletion: {
      requestedAt: "2026-12-28T00:00:10.000Z",
      startedAt: "2026-12-28T00:00:11.000Z",
      computerDestroyedAt: "2026-12-28T00:01:00.000Z",
      backupsUnreadableAt: "2026-12-28T00:01:05.000Z",
      storedBackupDataRemovedAt: "2026-12-28T00:01:10.000Z",
    },
  };
}

interface StateCase {
  readonly label: string;
  readonly state: StartNewDialogState;
  readonly offer: StartNewOffer;
  readonly listState: StartNewListState;
  readonly trackedComputerId?: typeof computerId | null;
  readonly confirmDisabled: boolean;
  readonly browserWarning: string | null;
  readonly cloudStatus: string | null;
  readonly checkingNotice?: string | null;
}

const cloudCases: readonly StateCase[] = [
  {
    label: "cloud checking",
    state: "cloud-checking",
    offer: cloudOffer,
    listState: { kind: "checking" },
    confirmDisabled: true,
    browserWarning: null,
    cloudStatus: "Checking Cloud Computer settings…",
  },
  {
    label: "cloud unavailable (failed read)",
    state: "cloud-unavailable",
    offer: cloudOffer,
    listState: { kind: "failed" },
    confirmDisabled: false,
    browserWarning: cloudUnavailableBrowser,
    cloudStatus: cloudUnavailableStatus,
  },
  {
    label: "cloud unavailable (unmatched active Cloud Computer)",
    state: "cloud-unavailable",
    offer: cloudOffer,
    listState: {
      kind: "ready",
      computers: [readyView({ id: secondComputerId, deploymentId: otherDeploymentId })],
    },
    confirmDisabled: false,
    browserWarning: cloudUnavailableBrowser,
    cloudStatus: cloudUnavailableStatus,
  },
  {
    label: "cloud paid (ready)",
    state: "cloud-paid",
    offer: cloudOffer,
    listState: { kind: "ready", computers: [readyView()] },
    confirmDisabled: false,
    browserWarning: laterSwitchBrowser,
    cloudStatus: paidStatus,
  },
  {
    label: "cloud paid (owner suspended)",
    state: "cloud-paid",
    offer: cloudOffer,
    listState: {
      kind: "ready",
      computers: [
        {
          id: computerId,
          egress: "assigned",
          deploymentId: offerDeploymentId,
          status: "suspended",
          reason: "Suspended by you.",
          reasonCode: "cloud-computer-owner-suspended",
        },
      ],
    },
    confirmDisabled: false,
    browserWarning: laterSwitchBrowser,
    cloudStatus: paidStatus,
  },
  {
    label: "cloud paid (own browser)",
    state: "cloud-paid-own-browser",
    offer: cloudOffer,
    listState: { kind: "ready", computers: [readyView({ ownBrowser: true })] },
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: paidStatus,
  },
  {
    label: "cloud given",
    state: "cloud-given",
    offer: cloudOffer,
    listState: { kind: "ready", computers: [readyView({ given: true })] },
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: givenStatus,
  },
  {
    label: "cloud given + left",
    state: "cloud-given",
    offer: cloudOffer,
    listState: { kind: "ready", computers: [leftView({ given: true, canReturn: true })] },
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: givenStatus,
  },
  {
    label: "cloud ended",
    state: "cloud-ended",
    offer: cloudOffer,
    listState: { kind: "ready", computers: [endedView()] },
    confirmDisabled: false,
    browserWarning: laterSwitchBrowser,
    cloudStatus: endedStatus,
  },
  {
    label: "cloud ended (own browser)",
    state: "cloud-ended-own-browser",
    offer: cloudOffer,
    listState: { kind: "ready", computers: [endedView({ ownBrowser: true })] },
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: endedStatus,
  },
  {
    label: "cloud left (paid)",
    state: "cloud-left",
    offer: cloudOffer,
    listState: { kind: "ready", computers: [leftView()] },
    confirmDisabled: false,
    browserWarning: laterSwitchBrowser,
    cloudStatus: endedStatus,
  },
  {
    label: "cloud left (own browser)",
    state: "cloud-left-own-browser",
    offer: cloudOffer,
    listState: { kind: "ready", computers: [leftView({ ownBrowser: true })] },
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: endedStatus,
  },
  {
    label: "cloud waiting paid",
    state: "cloud-waiting-paid",
    offer: cloudOffer,
    listState: { kind: "ready", computers: [waitingView()] },
    confirmDisabled: false,
    browserWarning: waitingBrowser,
    cloudStatus: waitingPaidStatus,
  },
  {
    label: "cloud waiting paid (own browser)",
    state: "cloud-waiting-paid-own-browser",
    offer: cloudOffer,
    listState: { kind: "ready", computers: [waitingView({ ownBrowser: true })] },
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: waitingPaidStatus,
  },
  {
    label: "cloud waiting given",
    state: "cloud-waiting-given",
    offer: cloudOffer,
    listState: { kind: "ready", computers: [waitingView({ given: true })] },
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: waitingGivenStatus,
  },
  {
    label: "cloud waiting suspended paid",
    state: "cloud-waiting-suspended-paid",
    offer: cloudOffer,
    listState: { kind: "ready", computers: [suspendedWaitingView()] },
    confirmDisabled: false,
    browserWarning: suspendedWaitingBrowser,
    cloudStatus: waitingPaidStatus,
  },
  {
    label: "cloud waiting suspended ended",
    state: "cloud-waiting-suspended-ended",
    offer: cloudOffer,
    listState: {
      kind: "ready",
      computers: [
        suspendedWaitingView({ canResubscribe: true, reason: "Your subscription ended." }),
      ],
    },
    confirmDisabled: false,
    browserWarning: suspendedWaitingBrowser,
    cloudStatus: endedStatus,
  },
  {
    label: "cloud deleting (before VM destroy)",
    state: "cloud-deleting",
    offer: cloudOffer,
    listState: { kind: "ready", computers: [deletingView({ vmDestroyed: false })] },
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: deletingStatus,
  },
  {
    label: "cloud deleting (after VM destroy, empty deploymentId)",
    state: "cloud-deleting",
    offer: cloudOffer,
    listState: {
      kind: "ready",
      computers: [deletingView({ vmDestroyed: true, deploymentId: false })],
    },
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: deletingStatus,
  },
  {
    label: "cloud already deleted (tombstone)",
    state: "cloud-already-deleted",
    offer: cloudOffer,
    listState: { kind: "ready", computers: [deletedView()] },
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: alreadyDeletedStatus,
  },
  {
    label: "cloud deleted tracked computer does not hide unmatched live second computer",
    state: "cloud-unavailable",
    offer: cloudOffer,
    listState: {
      kind: "ready",
      computers: [
        deletedView(),
        readyView({ id: secondComputerId, deploymentId: otherDeploymentId }),
      ],
    },
    trackedComputerId: computerId,
    confirmDisabled: false,
    browserWarning: cloudUnavailableBrowser,
    cloudStatus: cloudUnavailableStatus,
  },
  {
    label: "cloud deleted tracked computer does not hide live waiting second computer",
    state: "cloud-waiting-paid",
    offer: cloudOffer,
    listState: {
      kind: "ready",
      computers: [deletedView(), waitingView({ id: secondComputerId })],
    },
    trackedComputerId: computerId,
    confirmDisabled: false,
    browserWarning: waitingBrowser,
    cloudStatus: waitingPaidStatus,
  },
  {
    label: "cloud none (empty list)",
    state: "cloud-none",
    offer: cloudOffer,
    listState: { kind: "ready", computers: [] },
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: noneCloudStatus,
  },
];

const macCases: readonly StateCase[] = [
  {
    label: "mac checking",
    state: "mac-checking",
    offer: macOffer,
    listState: { kind: "checking" },
    confirmDisabled: true,
    checkingNotice: "Checking Cloud Computer settings…",
    browserWarning: null,
    cloudStatus: null,
  },
  {
    label: "mac unavailable (failed read)",
    state: "mac-unavailable",
    offer: macOffer,
    listState: { kind: "failed" },
    confirmDisabled: false,
    browserWarning: macUnavailableBrowser,
    cloudStatus: macUnavailableStatus,
  },
  {
    label: "mac unavailable (unmatched live computer)",
    state: "mac-unavailable",
    offer: macOffer,
    listState: {
      kind: "ready",
      computers: [
        {
          id: computerId,
          egress: "assigned",
          status: "needs_attention",
          reason: "Opensteer didn’t finish moving here.",
        },
      ],
    },
    confirmDisabled: false,
    browserWarning: macUnavailableBrowser,
    cloudStatus: macUnavailableStatus,
  },
  {
    label: "mac paid (tracked live computer)",
    state: "mac-paid",
    offer: macOffer,
    listState: { kind: "ready", computers: [readyView()] },
    trackedComputerId: computerId,
    confirmDisabled: false,
    browserWarning: laterSwitchBrowser,
    cloudStatus: paidStatus,
  },
  {
    label: "mac paid (tracked live computer, own browser)",
    state: "mac-paid-own-browser",
    offer: macOffer,
    listState: { kind: "ready", computers: [readyView({ ownBrowser: true })] },
    trackedComputerId: computerId,
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: paidStatus,
  },
  {
    label: "mac given (left + given)",
    state: "mac-given",
    offer: macOffer,
    listState: { kind: "ready", computers: [leftView({ given: true })] },
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: null,
  },
  {
    label: "mac ended (tracked canceled computer)",
    state: "mac-ended",
    offer: macOffer,
    listState: { kind: "ready", computers: [endedView()] },
    trackedComputerId: computerId,
    confirmDisabled: false,
    browserWarning: laterSwitchBrowser,
    cloudStatus: null,
  },
  {
    label: "mac ended (suspended waiting, canceled, own browser)",
    state: "mac-ended-own-browser",
    offer: macOffer,
    listState: {
      kind: "ready",
      computers: [
        suspendedWaitingView({
          canResubscribe: true,
          ownBrowser: true,
          reason: "Your subscription ended.",
        }),
      ],
    },
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: null,
  },
  {
    label: "mac waiting suspended paid",
    state: "mac-waiting-suspended-paid",
    offer: macOffer,
    listState: { kind: "ready", computers: [suspendedWaitingView()] },
    confirmDisabled: false,
    browserWarning: suspendedWaitingBrowser,
    cloudStatus: waitingPaidStatus,
  },
  {
    label: "mac waiting suspended ended",
    state: "mac-waiting-suspended-ended",
    offer: macOffer,
    listState: {
      kind: "ready",
      computers: [
        suspendedWaitingView({ canResubscribe: true, reason: "Your subscription ended." }),
      ],
    },
    confirmDisabled: false,
    browserWarning: suspendedWaitingBrowser,
    cloudStatus: null,
  },
  {
    label: "mac left (paid)",
    state: "mac-left",
    offer: macOffer,
    listState: { kind: "ready", computers: [leftView()] },
    confirmDisabled: false,
    browserWarning: laterSwitchBrowser,
    cloudStatus: null,
  },
  {
    label: "mac left (own browser)",
    state: "mac-left-own-browser",
    offer: macOffer,
    listState: { kind: "ready", computers: [leftView({ ownBrowser: true })] },
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: null,
  },
  {
    label: "mac waiting paid (waiting-for-opensteer)",
    state: "mac-waiting-paid",
    offer: macOffer,
    listState: { kind: "ready", computers: [waitingView()] },
    confirmDisabled: false,
    browserWarning: waitingBrowser,
    cloudStatus: waitingPaidStatus,
  },
  {
    label: "mac waiting paid (preparing)",
    state: "mac-waiting-paid",
    offer: macOffer,
    listState: { kind: "ready", computers: [preparingWaitingView()] },
    confirmDisabled: false,
    browserWarning: waitingBrowser,
    cloudStatus: waitingPaidStatus,
  },
  {
    label: "mac waiting paid (own browser)",
    state: "mac-waiting-paid-own-browser",
    offer: macOffer,
    listState: { kind: "ready", computers: [waitingView({ ownBrowser: true })] },
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: waitingPaidStatus,
  },
  {
    label: "mac waiting given",
    state: "mac-waiting-given",
    offer: macOffer,
    listState: { kind: "ready", computers: [waitingView({ given: true })] },
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: waitingGivenStatus,
  },
  {
    label: "mac deleting (tracked computer)",
    state: "mac-deleting",
    offer: macOffer,
    listState: {
      kind: "ready",
      computers: [deletingView({ vmDestroyed: true, deploymentId: false })],
    },
    trackedComputerId: computerId,
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: null,
  },
  {
    label: "mac already deleted (tracked computer)",
    state: "mac-already-deleted",
    offer: macOffer,
    listState: { kind: "ready", computers: [deletedView()] },
    trackedComputerId: computerId,
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: null,
  },
  {
    label: "mac none (empty list)",
    state: "mac-none",
    offer: macOffer,
    listState: { kind: "ready", computers: [] },
    confirmDisabled: false,
    browserWarning: null,
    cloudStatus: null,
  },
];

describe("startNewDialogTable invariants", () => {
  it("covers every closed state with consistent facts and safety rules", () => {
    expect(Object.keys(startNewDialogTable).sort()).toEqual([...startNewDialogStates].sort());
    for (const state of startNewDialogStates) {
      const row = startNewDialogTable[state];
      const { confirmDisabled, facts } = startNewDialogFacts(state, "Studio Mac");
      const allText = facts.map((fact) => fact.text).join("\n");
      const cloud = state.startsWith("cloud-");
      expect(row.target).toBe(cloud ? "cloud" : "mac");
      expect(confirmDisabled).toBe(state === "cloud-checking" || state === "mac-checking");
      expect(facts[0]).toEqual({
        danger: true,
        icon: "trash",
        text: `The Opensteer on ${cloud ? "your Cloud Computer" : "Studio Mac"} is deleted from your account, with its tasks, automations and files.`,
      });
      expect(facts).toContainEqual({
        icon: "download",
        text: `To keep a copy, export it on ${cloud ? "your Cloud Computer" : "Studio Mac"} first, if you still can.`,
      });
      if (cloud) {
        expect(allText).not.toContain("disk");
      } else {
        expect(facts).toContainEqual({
          icon: "folder",
          text: "Its files stay on Studio Mac’s disk, but Opensteer won’t show them anymore.",
        });
      }
      if (state.endsWith("-unavailable")) {
        expect(allText).not.toMatch(/isn’t deleted/iu);
        expect(row.browserWarning).not.toBeNull();
        expect(row.browserWarning).toMatch(/\bcould\b/iu);
        expect(row.browserWarning).toMatch(/browser/iu);
        expect(row.browserWarning).toMatch(/sign-ins/iu);
        expect(facts).toContainEqual({
          danger: true,
          icon: "trash",
          text: row.browserWarning,
        });
        expect(allText).toContain("couldn’t check");
        expect(allText).toContain("Check Cloud Computer settings before you continue.");
      }
      if (state.endsWith("-checking")) {
        expect(allText).not.toMatch(/isn’t deleted/iu);
        expect(allText).toContain("Checking Cloud Computer settings…");
      }
      if (
        state.includes("-own-browser") ||
        state.endsWith("-given") ||
        state.endsWith("-deleting") ||
        state.endsWith("-already-deleted") ||
        state.endsWith("-none") ||
        state.endsWith("-checking")
      ) {
        expect(row.browserWarning).toBeNull();
      }
    }
  });
});

describe("startNewDialogState static table", () => {
  it.each([...cloudCases, ...macCases])("$label -> $state", (testCase) => {
    const state = startNewDialogState(
      testCase.offer,
      testCase.listState,
      testCase.trackedComputerId,
    );
    expect(state).toBe(testCase.state);
    const view = startNewDialogFacts(state, "Studio Mac");
    expect(view.confirmDisabled).toBe(testCase.confirmDisabled);
    const row = startNewDialogTable[state];
    expect(row.browserWarning).toBe(testCase.browserWarning);
    expect(row.cloudStatus).toBe(testCase.cloudStatus);
    expect(row.checkingNotice).toBe(testCase.checkingNotice ?? null);
  });

  it("covers every state in startNewDialogStates in static test cases", () => {
    const covered = new Set([...cloudCases, ...macCases].map((entry) => entry.state));
    expect([...covered].sort()).toEqual([...startNewDialogStates].sort());
  });
});

interface TransitionFixture {
  readonly label: string;
  readonly expectedInitial: StartNewDialogState;
  readonly expectedWhenSecond: StartNewDialogState;
  readonly dialogResult: Exclude<StartNewListState, { readonly kind: "checking" }>;
  readonly windowComputers?: readonly CloudComputerView[];
  /** When this fixture is first on Mac, whether it leaves a tracked computer id. */
  readonly tracksOnMac?: boolean;
}

const cloudTransitionFixtures: readonly TransitionFixture[] = [
  {
    label: "unavailable (failed)",
    expectedInitial: "cloud-unavailable",
    expectedWhenSecond: "cloud-unavailable",
    dialogResult: { kind: "failed" },
  },
  {
    label: "unavailable (unmatched active)",
    expectedInitial: "cloud-unavailable",
    expectedWhenSecond: "cloud-unavailable",
    dialogResult: {
      kind: "ready",
      computers: [readyView({ id: secondComputerId, deploymentId: otherDeploymentId })],
    },
    windowComputers: [readyView({ id: secondComputerId, deploymentId: otherDeploymentId })],
  },
  {
    label: "paid",
    expectedInitial: "cloud-paid",
    expectedWhenSecond: "cloud-paid",
    dialogResult: { kind: "ready", computers: [readyView()] },
    windowComputers: [readyView()],
  },
  {
    label: "paid-own-browser",
    expectedInitial: "cloud-paid-own-browser",
    expectedWhenSecond: "cloud-paid-own-browser",
    dialogResult: { kind: "ready", computers: [readyView({ ownBrowser: true })] },
    windowComputers: [readyView({ ownBrowser: true })],
  },
  {
    label: "given",
    expectedInitial: "cloud-given",
    expectedWhenSecond: "cloud-given",
    dialogResult: { kind: "ready", computers: [readyView({ given: true })] },
    windowComputers: [readyView({ given: true })],
  },
  {
    label: "ended",
    expectedInitial: "cloud-ended",
    expectedWhenSecond: "cloud-ended",
    dialogResult: { kind: "ready", computers: [endedView()] },
    windowComputers: [endedView()],
  },
  {
    label: "ended-own-browser",
    expectedInitial: "cloud-ended-own-browser",
    expectedWhenSecond: "cloud-ended-own-browser",
    dialogResult: { kind: "ready", computers: [endedView({ ownBrowser: true })] },
    windowComputers: [endedView({ ownBrowser: true })],
  },
  {
    label: "left",
    expectedInitial: "cloud-left",
    expectedWhenSecond: "cloud-left",
    dialogResult: { kind: "ready", computers: [leftView()] },
    windowComputers: [leftView()],
  },
  {
    label: "left-own-browser",
    expectedInitial: "cloud-left-own-browser",
    expectedWhenSecond: "cloud-left-own-browser",
    dialogResult: { kind: "ready", computers: [leftView({ ownBrowser: true })] },
    windowComputers: [leftView({ ownBrowser: true })],
  },
  {
    label: "waiting-paid",
    expectedInitial: "cloud-waiting-paid",
    expectedWhenSecond: "cloud-waiting-paid",
    dialogResult: { kind: "ready", computers: [waitingView()] },
    windowComputers: [waitingView()],
  },
  {
    label: "waiting-paid-own-browser",
    expectedInitial: "cloud-waiting-paid-own-browser",
    expectedWhenSecond: "cloud-waiting-paid-own-browser",
    dialogResult: { kind: "ready", computers: [waitingView({ ownBrowser: true })] },
    windowComputers: [waitingView({ ownBrowser: true })],
  },
  {
    label: "waiting-given",
    expectedInitial: "cloud-waiting-given",
    expectedWhenSecond: "cloud-waiting-given",
    dialogResult: { kind: "ready", computers: [waitingView({ given: true })] },
    windowComputers: [waitingView({ given: true })],
  },
  {
    label: "waiting-suspended-paid",
    expectedInitial: "cloud-waiting-suspended-paid",
    expectedWhenSecond: "cloud-waiting-suspended-paid",
    dialogResult: { kind: "ready", computers: [suspendedWaitingView()] },
    windowComputers: [suspendedWaitingView()],
  },
  {
    label: "waiting-suspended-ended",
    expectedInitial: "cloud-waiting-suspended-ended",
    expectedWhenSecond: "cloud-waiting-suspended-ended",
    dialogResult: {
      kind: "ready",
      computers: [
        suspendedWaitingView({ canResubscribe: true, reason: "Your subscription ended." }),
      ],
    },
    windowComputers: [
      suspendedWaitingView({ canResubscribe: true, reason: "Your subscription ended." }),
    ],
  },
  {
    label: "deleting-before-vm-destroy",
    expectedInitial: "cloud-deleting",
    expectedWhenSecond: "cloud-deleting",
    dialogResult: { kind: "ready", computers: [deletingView({ vmDestroyed: false })] },
    windowComputers: [deletingView({ vmDestroyed: false })],
  },
  {
    label: "deleting-after-vm-destroy",
    expectedInitial: "cloud-deleting",
    expectedWhenSecond: "cloud-deleting",
    dialogResult: {
      kind: "ready",
      computers: [deletingView({ vmDestroyed: true, deploymentId: false })],
    },
    windowComputers: [deletingView({ vmDestroyed: true, deploymentId: false })],
  },
  {
    label: "already-deleted",
    expectedInitial: "cloud-already-deleted",
    expectedWhenSecond: "cloud-already-deleted",
    dialogResult: { kind: "ready", computers: [deletedView()] },
    windowComputers: [deletedView()],
  },
  {
    label: "none",
    expectedInitial: "cloud-none",
    expectedWhenSecond: "cloud-none",
    dialogResult: { kind: "ready", computers: [] },
    windowComputers: [],
  },
];

const macTransitionFixtures: readonly TransitionFixture[] = [
  {
    label: "unavailable (failed)",
    expectedInitial: "mac-unavailable",
    expectedWhenSecond: "mac-unavailable",
    dialogResult: { kind: "failed" },
    tracksOnMac: false,
  },
  {
    label: "unavailable (unmatched live)",
    expectedInitial: "mac-unavailable",
    expectedWhenSecond: "mac-unavailable",
    dialogResult: {
      kind: "ready",
      computers: [
        {
          id: secondComputerId,
          egress: "assigned",
          status: "needs_attention",
          reason: "Opensteer didn’t finish moving here.",
        },
      ],
    },
    windowComputers: [
      {
        id: secondComputerId,
        egress: "assigned",
        status: "needs_attention",
        reason: "Opensteer didn’t finish moving here.",
      },
    ],
    tracksOnMac: false,
  },
  {
    label: "waiting-suspended-paid",
    expectedInitial: "mac-waiting-suspended-paid",
    expectedWhenSecond: "mac-waiting-suspended-paid",
    dialogResult: { kind: "ready", computers: [suspendedWaitingView()] },
    windowComputers: [suspendedWaitingView()],
    tracksOnMac: true,
  },
  {
    label: "waiting-paid-own-browser (suspended)",
    expectedInitial: "mac-waiting-paid-own-browser",
    expectedWhenSecond: "mac-waiting-paid-own-browser",
    dialogResult: { kind: "ready", computers: [suspendedWaitingView({ ownBrowser: true })] },
    windowComputers: [suspendedWaitingView({ ownBrowser: true })],
    tracksOnMac: true,
  },
  {
    label: "given (left)",
    expectedInitial: "mac-given",
    expectedWhenSecond: "mac-given",
    dialogResult: { kind: "ready", computers: [leftView({ given: true })] },
    windowComputers: [leftView({ given: true })],
    tracksOnMac: true,
  },
  {
    label: "waiting-suspended-ended",
    expectedInitial: "mac-waiting-suspended-ended",
    expectedWhenSecond: "mac-waiting-suspended-ended",
    dialogResult: {
      kind: "ready",
      computers: [
        suspendedWaitingView({ canResubscribe: true, reason: "Your subscription ended." }),
      ],
    },
    windowComputers: [
      suspendedWaitingView({ canResubscribe: true, reason: "Your subscription ended." }),
    ],
    tracksOnMac: true,
  },
  {
    label: "ended-own-browser (suspended waiting)",
    expectedInitial: "mac-ended-own-browser",
    expectedWhenSecond: "mac-ended-own-browser",
    dialogResult: {
      kind: "ready",
      computers: [
        suspendedWaitingView({
          canResubscribe: true,
          ownBrowser: true,
          reason: "Your subscription ended.",
        }),
      ],
    },
    windowComputers: [
      suspendedWaitingView({
        canResubscribe: true,
        ownBrowser: true,
        reason: "Your subscription ended.",
      }),
    ],
    tracksOnMac: true,
  },
  {
    label: "paid (unmatched live becomes mac-paid when tracked)",
    expectedInitial: "mac-unavailable",
    expectedWhenSecond: "mac-paid",
    dialogResult: { kind: "ready", computers: [readyView()] },
    windowComputers: [readyView()],
    tracksOnMac: false,
  },
  {
    label: "ended (unmatched live becomes mac-ended when tracked)",
    expectedInitial: "mac-unavailable",
    expectedWhenSecond: "mac-ended",
    dialogResult: { kind: "ready", computers: [endedView()] },
    windowComputers: [endedView()],
    tracksOnMac: false,
  },
  {
    label: "left",
    expectedInitial: "mac-left",
    expectedWhenSecond: "mac-left",
    dialogResult: { kind: "ready", computers: [leftView()] },
    windowComputers: [leftView()],
    tracksOnMac: true,
  },
  {
    label: "left-own-browser",
    expectedInitial: "mac-left-own-browser",
    expectedWhenSecond: "mac-left-own-browser",
    dialogResult: { kind: "ready", computers: [leftView({ ownBrowser: true })] },
    windowComputers: [leftView({ ownBrowser: true })],
    tracksOnMac: true,
  },
  {
    label: "waiting-paid",
    expectedInitial: "mac-waiting-paid",
    expectedWhenSecond: "mac-waiting-paid",
    dialogResult: { kind: "ready", computers: [waitingView()] },
    windowComputers: [waitingView()],
    tracksOnMac: true,
  },
  {
    label: "waiting-paid-own-browser",
    expectedInitial: "mac-waiting-paid-own-browser",
    expectedWhenSecond: "mac-waiting-paid-own-browser",
    dialogResult: { kind: "ready", computers: [waitingView({ ownBrowser: true })] },
    windowComputers: [waitingView({ ownBrowser: true })],
    tracksOnMac: true,
  },
  {
    label: "waiting-given",
    expectedInitial: "mac-waiting-given",
    expectedWhenSecond: "mac-waiting-given",
    dialogResult: { kind: "ready", computers: [waitingView({ given: true })] },
    windowComputers: [waitingView({ given: true })],
    tracksOnMac: true,
  },
  {
    label: "deleting",
    expectedInitial: "mac-none",
    expectedWhenSecond: "mac-deleting",
    dialogResult: {
      kind: "ready",
      computers: [deletingView({ vmDestroyed: true, deploymentId: false })],
    },
    windowComputers: [deletingView({ vmDestroyed: true, deploymentId: false })],
    tracksOnMac: false,
  },
  {
    label: "already-deleted",
    expectedInitial: "mac-none",
    expectedWhenSecond: "mac-already-deleted",
    dialogResult: { kind: "ready", computers: [deletedView()] },
    windowComputers: [deletedView()],
    tracksOnMac: false,
  },
  {
    label: "none",
    expectedInitial: "mac-none",
    expectedWhenSecond: "mac-none",
    dialogResult: { kind: "ready", computers: [] },
    windowComputers: [],
    tracksOnMac: false,
  },
];

function evaluate(offer: StartNewOffer, readState: ReturnType<typeof initialStartNewReadState>) {
  const state = startNewDialogState(
    offer,
    resolveStartNewList(readState),
    readState.trackedComputerId,
  );
  return { state, ...startNewDialogFacts(state, "Studio Mac") };
}

describe("all live state transitions in both reply orders", () => {
  it("transitions Cloud from every state to every other state identically in both reply orders and ignores stale polls", () => {
    const windowTargets = cloudTransitionFixtures.filter(
      (
        fixture,
      ): fixture is TransitionFixture & {
        readonly windowComputers: readonly CloudComputerView[];
      } => fixture.windowComputers !== undefined,
    );
    let pairsChecked = 0;
    for (const first of cloudTransitionFixtures) {
      for (const second of windowTargets) {
        pairsChecked++;
        const start = initialStartNewReadState(true);
        expect(evaluate(cloudOffer, start).state).toBe("cloud-checking");

        // Order 1: dialog read settles first, then a newer window list arrives.
        const afterDialogFirst = applyStartNewDialogRead(start, cloudOffer, first.dialogResult);
        expect(evaluate(cloudOffer, afterDialogFirst).state, `cloud initial ${first.label}`).toBe(
          first.expectedInitial,
        );
        const order1 = applyStartNewWindowList(
          afterDialogFirst,
          cloudOffer,
          second.windowComputers,
          true,
        );
        const result1 = evaluate(cloudOffer, order1);
        expect(result1.state, `cloud order1 ${first.label} -> ${second.label}`).toBe(
          second.expectedWhenSecond,
        );

        // Order 2: newer window list arrives before dialog read settles.
        const afterWindowFirst = applyStartNewWindowList(
          start,
          cloudOffer,
          second.windowComputers,
          true,
        );
        expect(
          evaluate(cloudOffer, afterWindowFirst).state,
          `cloud checking before dialog settles (${second.label})`,
        ).toBe("cloud-checking");
        const order2 = applyStartNewDialogRead(afterWindowFirst, cloudOffer, first.dialogResult);
        const result2 = evaluate(cloudOffer, order2);
        expect(result2, `cloud parity ${first.label} -> ${second.label}`).toEqual(result1);

        // Stale pre-dialog window list (newer = false) never overrides dialog read in either order.
        const staleBefore = applyStartNewDialogRead(
          applyStartNewWindowList(start, cloudOffer, second.windowComputers, false),
          cloudOffer,
          first.dialogResult,
        );
        const staleAfter = applyStartNewWindowList(
          afterDialogFirst,
          cloudOffer,
          second.windowComputers,
          false,
        );
        expect(
          evaluate(cloudOffer, staleBefore).state,
          `cloud stale before ${first.label} vs ${second.label}`,
        ).toBe(first.expectedInitial);
        expect(
          evaluate(cloudOffer, staleAfter).state,
          `cloud stale after ${first.label} vs ${second.label}`,
        ).toBe(first.expectedInitial);
      }
    }
    expect(pairsChecked).toBe(cloudTransitionFixtures.length * windowTargets.length);
  });

  it("transitions Mac from every state to every other state identically in both reply orders and ignores stale polls", () => {
    const windowTargets = macTransitionFixtures.filter(
      (
        fixture,
      ): fixture is TransitionFixture & {
        readonly windowComputers: readonly CloudComputerView[];
      } => fixture.windowComputers !== undefined,
    );
    let pairsChecked = 0;
    for (const first of macTransitionFixtures) {
      for (const second of windowTargets) {
        pairsChecked++;
        const start = initialStartNewReadState(true);
        expect(evaluate(macOffer, start).state).toBe("mac-checking");

        // When no computer was tracked on Mac yet, a deleting/deleted computer with no left/adopts
        // flag resolves to mac-none, and an unmatched live computer resolves to mac-unavailable.
        const expectedFinal =
          (second.label === "deleting" || second.label === "already-deleted") && !first.tracksOnMac
            ? "mac-none"
            : (second.expectedWhenSecond === "mac-paid" ||
                  second.expectedWhenSecond === "mac-ended") &&
                !first.tracksOnMac
              ? "mac-unavailable"
              : second.expectedWhenSecond;

        // Order 1: dialog read settles first, then a newer window list arrives.
        const afterDialogFirst = applyStartNewDialogRead(start, macOffer, first.dialogResult);
        expect(evaluate(macOffer, afterDialogFirst).state, `mac initial ${first.label}`).toBe(
          first.expectedInitial,
        );
        const order1 = applyStartNewWindowList(
          afterDialogFirst,
          macOffer,
          second.windowComputers,
          true,
        );
        const result1 = evaluate(macOffer, order1);
        expect(result1.state, `mac order1 ${first.label} -> ${second.label}`).toBe(expectedFinal);

        // Order 2: newer window list arrives before dialog read settles.
        const afterWindowFirst = applyStartNewWindowList(
          start,
          macOffer,
          second.windowComputers,
          true,
        );
        expect(
          evaluate(macOffer, afterWindowFirst).state,
          `mac checking before dialog settles (${second.label})`,
        ).toBe("mac-checking");
        const order2 = applyStartNewDialogRead(afterWindowFirst, macOffer, first.dialogResult);
        const result2 = evaluate(macOffer, order2);
        expect(result2, `mac parity ${first.label} -> ${second.label}`).toEqual(result1);

        // Stale pre-dialog window list (newer = false) never overrides dialog read in either order.
        const staleBefore = applyStartNewDialogRead(
          applyStartNewWindowList(start, macOffer, second.windowComputers, false),
          macOffer,
          first.dialogResult,
        );
        const staleAfter = applyStartNewWindowList(
          afterDialogFirst,
          macOffer,
          second.windowComputers,
          false,
        );
        expect(
          evaluate(macOffer, staleBefore).state,
          `mac stale before ${first.label} vs ${second.label}`,
        ).toBe(first.expectedInitial);
        expect(
          evaluate(macOffer, staleAfter).state,
          `mac stale after ${first.label} vs ${second.label}`,
        ).toBe(first.expectedInitial);
      }
    }
    expect(pairsChecked).toBe(macTransitionFixtures.length * windowTargets.length);
  });

  it("never hides a live second Cloud Computer behind a deleted tracked computer in either reply or list order", () => {
    const start = initialStartNewReadState(true);
    const waitingSecond = waitingView({ id: secondComputerId });
    const unmatchedSecond = readyView({ id: secondComputerId, deploymentId: otherDeploymentId });
    const deletedFirst = deletedView(computerId);
    for (const [second, expectedState] of [
      [waitingSecond, "cloud-waiting-paid"],
      [unmatchedSecond, "cloud-unavailable"],
    ] as const) {
      for (const newerList of [
        [deletedFirst, second],
        [second, deletedFirst],
      ]) {
        const order1 = applyStartNewWindowList(
          applyStartNewDialogRead(start, cloudOffer, { kind: "ready", computers: [readyView()] }),
          cloudOffer,
          newerList,
          true,
        );
        expect(evaluate(cloudOffer, order1).state).toBe(expectedState);

        const order2 = applyStartNewDialogRead(
          applyStartNewWindowList(start, cloudOffer, newerList, true),
          cloudOffer,
          { kind: "ready", computers: [readyView()] },
        );
        expect(evaluate(cloudOffer, order2)).toEqual(evaluate(cloudOffer, order1));
      }
    }
  });

  it("never hides an unmatched live Cloud Computer behind a deleted tracked computer on Mac in either reply order", () => {
    const start = initialStartNewReadState(true);
    const newerList: readonly CloudComputerView[] = [
      deletedView(computerId),
      {
        id: secondComputerId,
        egress: "assigned",
        status: "needs_attention",
        reason: "Opensteer didn’t finish moving here.",
      },
    ];
    const order1 = applyStartNewWindowList(
      applyStartNewDialogRead(start, macOffer, { kind: "ready", computers: [leftView()] }),
      macOffer,
      newerList,
      true,
    );
    expect(evaluate(macOffer, order1).state).toBe("mac-unavailable");

    const order2 = applyStartNewDialogRead(
      applyStartNewWindowList(start, macOffer, newerList, true),
      macOffer,
      { kind: "ready", computers: [leftView()] },
    );
    expect(evaluate(macOffer, order2)).toEqual(evaluate(macOffer, order1));
  });

  it("tracks a newly bought waiting Cloud Computer on Mac after an older tracked one is deleted", () => {
    const start = initialStartNewReadState(true);
    const afterLeft = applyStartNewDialogRead(start, macOffer, {
      kind: "ready",
      computers: [leftView()],
    });
    expect(evaluate(macOffer, afterLeft).state).toBe("mac-left");
    const afterDeletedAndNew = applyStartNewWindowList(
      afterLeft,
      macOffer,
      [waitingView({ id: secondComputerId }), deletedView(computerId)],
      true,
    );
    expect(evaluate(macOffer, afterDeletedAndNew).state).toBe("mac-waiting-paid");
    expect(afterDeletedAndNew.trackedComputerId).toBe(secondComputerId);
  });

  it("returns unavailable immediately when no Cloud Computer account exists on the bridge", () => {
    const cloudNoAccount = initialStartNewReadState(false);
    expect(evaluate(cloudOffer, cloudNoAccount).state).toBe("cloud-unavailable");
    expect(evaluate(cloudOffer, cloudNoAccount).confirmDisabled).toBe(false);

    const macNoAccount = initialStartNewReadState(false);
    expect(evaluate(macOffer, macNoAccount).state).toBe("mac-unavailable");
    expect(evaluate(macOffer, macNoAccount).confirmDisabled).toBe(false);
  });
});
