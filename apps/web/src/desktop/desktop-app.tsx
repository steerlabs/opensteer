import { realtimeIdleProbeDeadlineMs, realtimeIdleProbeMs } from "@opensteer/client/host";
import type { AgentConnectionAuthorizationTarget } from "@opensteer/protocol";
import { leavingText } from "@opensteer/control-plane-protocol";
import { desktopRefusalWords, type DesktopLocalExecutionStatus } from "@opensteer/protocol/desktop";
import {
  lazy,
  type ReactElement,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type {
  DeploymentAccessDeployment,
  DeploymentAccessSnapshot,
  DesktopDeploymentSummary,
  DesktopNotificationTarget,
  OpensteerDesktopBridge,
} from "@opensteer/protocol/desktop";
import {
  DesktopLoadingScreen,
  DesktopPersonalSetup,
  DesktopPersonalLoadFailure,
  DesktopVerifiedDeployment,
} from "../components/desktop-onboarding.js";
import {
  DesktopChooser,
  DesktopConnect,
  DesktopWelcome,
  type ChooserNotice,
  type ConnectKind,
  type StartedFrom,
} from "../components/places/desktop-entry.js";
import { DeviceRemovedScreen, DeviceSignInScreen } from "../components/devices/device-removed.js";
import { membershipRecord } from "../components/devices/this-device.js";
import { observeLocalExecutionStatus } from "./local-execution-status.js";
import { DesktopPlacesProvider, type DesktopPlaces } from "./places-context.js";
import { ComputerFactsStore, readComputerFacts } from "./computer-facts.js";
import { placeCount, thisComputerLabel } from "./places.js";
import { notUsedHereTitle } from "../components/places/desktop-first-screen-words.js";
import { showWindow, StillWindow } from "./still-window.js";
import { followSwitchToAMac } from "./switch-to-a-mac.js";
import { useSwitchingAway } from "./switching-away.js";
import {
  pendingLocalSetup,
  pendingSetupStep,
  rememberSetupStep,
  setPendingLocalSetup,
  setupSteps,
} from "../components/first-run/setup-memory.js";
import {
  AddThisMacScreen,
  CheckingAccount,
  MainComputerNotice,
  MovingHereScreen,
  entryGate,
  SignInGate,
} from "../components/places/main-computer-entry.js";
import { SetupOpening } from "../components/first-run/setup-opening.js";
import {
  clearAfterOtherAccount,
  SignOutDialog,
  SignOutProgress,
  SignOutRequestProvider,
} from "../components/places/place-account.js";
import { SetupAccountProvider, type SetupAccount } from "../components/first-run/setup-frame.js";
import { StartupFailure } from "../components/onboarding-card.js";
import { StartFreshScreen } from "../components/start-fresh-screen.js";
import { useStartFresh } from "./start-fresh.js";
import {
  createDesktopHomeVersion,
  createDesktopHostFetch,
  createDesktopHostWebSocketFactory,
} from "./desktop-host-transport.js";
import {
  acceptDesktopDeploymentSelection,
  desktopSummaryFromAccess,
} from "./desktop-deployment-selection.js";
import { PopUpProvider, usePopUps } from "../components/pop-up.js";
import { Refusal, useAct } from "../components/use-action.js";
import { createBrowserHostClient } from "../host/browser-host-client.js";
import { HostToComeContext } from "./host-to-come.js";
import { openDesktopHostMediaPort } from "../media/media-viewer-client.js";
import { connectionName, disposeMessageOutbox } from "@opensteer/client/host";
import { UnreachableHomeLine } from "../components/asleep-moment.js";
import { AppUpdateGate, AppUpdateProvider } from "../components/app-update.js";
import { DesktopUpdateFeedback } from "../components/desktop-update-button.js";
import { ConnectionGate } from "../components/connection-gate.js";
import { ConnectionGateView } from "../components/connection-shell.js";
import { PlaceUpdate } from "../components/places/place-update.js";
import {
  clientDisplayName,
  isClientTooOldReason,
  presentConnectionStarting,
} from "@opensteer/client/feedback";
import {
  CloudComputerSessionProvider,
  useClientConnectionEverReady,
  useCloudComputerDirectory,
  useCloudComputerSession,
  useCloudComputerSnapshot,
} from "@opensteer/client/react";
import { DeploymentIdSchema } from "@opensteer/core";
import { cantOpenWords, currentCloudComputer } from "@opensteer/client/computers";
import { CloudHomeSelectionProvider, useCloudHomeSelection } from "./cloud-home-selection.js";
import { cloudComputerAccountFor } from "../components/cloud-computer-account.js";
import { browserClientLifecycle } from "../host/browser-lifecycle.js";
import { desktopConnectFailure } from "./desktop-connect-failure.js";

const SignedInApp = lazy(async () => {
  const module = await import("../app.js");
  return { default: module.App };
});

/**
 * Screens this window can browse to while a Deployment is already attached.
 * They are renderer-local: the Desktop machine has no idea a person is looking
 * at the Directory or filling in an address, and nothing is persisted.
 */
type BrowsingScreen = ConnectKind | null;

type DesktopAccessPresentation =
  "blocked" | "personal" | "picker" | "ready" | "verified" | "waiting";

export function desktopAccessPresentationFromSnapshot(
  snapshot: DeploymentAccessSnapshot,
): DesktopAccessPresentation {
  const selected = snapshot.deployments.find(({ id }) => id === snapshot.selectedDeploymentId);
  if (personalSetupShowing(snapshot.personalSetup, snapshot.deployments, selected))
    return "personal";
  if (!selected) return "picker";
  if (selected.status === "connected") return "ready";
  // An Account place opens through the Account: until it is signed in again,
  // the list says so and offers the sign-in, never a server's own sign-in page.
  if (selected.source === "account" && snapshot.account.status !== "signed-in") return "picker";
  // Waiting on this Host's own browser sign-in is a person-wait, so it belongs
  // on the verified screen that says so and offers a way out — never on the
  // bare spinner the machine-wait shows.
  if (selected.status === "authorizing" || selected.status === "needs-sign-in") return "verified";
  if (selected.status === "offline" && selected.failure) return "blocked";
  // Selected but not attached — cancelled, or a place whose remote access lives
  // on another computer. The Directory is the honest surface: it says what the
  // row's own authority reports and lets a person choose again.
  if (selected.status === "idle" || selected.status === "needs-remote-access") return "picker";
  return "waiting";
}

/**
 * Setting up this computer stays on screen until its own Opensteer is listed
 * and attaching. The supervisor names the Deployment long before it is
 * listed, and the list adds it before it attaches; neither is a reason to
 * show the screens from before setup began. Until it is listed, a setup that
 * fails keeps its own screen too: nothing else here can try it again.
 */
function personalSetupShowing(
  setup: DeploymentAccessSnapshot["personalSetup"],
  deployments: DeploymentAccessSnapshot["deployments"],
  selected: DeploymentAccessSnapshot["deployments"][number] | undefined,
): boolean {
  if (!setup) return false;
  if (setup.deploymentId === null)
    return setup.state !== "stopped" && setup.state !== "repair-required";
  if (!deployments.some(({ id }) => id === setup.deploymentId)) return !selected;
  // Main holds this computer's attachment while its Host restarts, and the
  // restart's own progress and Try again belong on screen until it is back.
  if (setup.state === "degraded")
    return selected?.id === setup.deploymentId && selected.status === "connecting";
  if (setup.state !== "checking" && setup.state !== "starting") return false;
  return !selected || (selected.id === setup.deploymentId && selected.status === "idle");
}

export function desktopHostTransportIdentity(
  deployment: DesktopDeploymentSummary | undefined,
): string | null {
  return deployment
    ? `${deployment.id}\u0000${deployment.canonicalOrigin}\u0000${deployment.activeOrigin}`
    : null;
}

/** How long the saved copy may stand in for a Host that is starting. */
const ordinaryStartMs = 30_000;

/** Which saved copy a window may show of this Mac's own Opensteer: this very Host's, for one account. */
function savedCopyOf(open: DeploymentAccessDeployment | undefined): string | null | undefined {
  return open?.heldAccount
    ? JSON.stringify([open.id, open.authorityKey, open.heldAccount])
    : open?.heldAccount;
}

export function DesktopApp({ bridge }: { readonly bridge: OpensteerDesktopBridge }) {
  return (
    <AppUpdateProvider bridge={bridge}>
      <PopUpProvider>
        <DesktopUpdateFeedback bridge={bridge.updates} />
        <DesktopAppSurfaces bridge={bridge} />
      </PopUpProvider>
    </AppUpdateProvider>
  );
}

type Operate = (operation: () => Promise<unknown>) => void;

/**
 * One step of the window before its app, with what its own buttons failed with. Its key says which
 * step it is and for which place, so nothing it says outlives it.
 */
function Step({
  children,
}: {
  readonly children: (step: {
    readonly error: string | null;
    readonly operate: Operate;
  }) => ReactNode;
}) {
  const { error, run } = useAct(null);
  return children({
    error,
    operate: (operation) =>
      void run({ label: "do this" }, () =>
        operation().catch((reason: unknown) => {
          // The app's own refusal says why; anything else has only this to say.
          throw desktopRefusalWords(reason) === null
            ? new Refusal("That didn’t work. Try again.")
            : reason;
        }),
      ),
  });
}

/** Why a place doesn't open, and what a button beside that failed with: neither hides the other. */
const both = <Why extends string | null>(why: Why, failed: string | null): Why | string =>
  failed === null ? why : why ? `${why} ${failed}` : failed;

function DesktopAppSurfaces({ bridge }: { readonly bridge: OpensteerDesktopBridge }) {
  const [passkeyMode, setPasskeyMode] = useState<"native" | "notice" | null>(null);
  useEffect(() => {
    let live = true;
    void (bridge.passkeys?.available() ?? Promise.resolve(false)).then(
      (available) => {
        if (live) setPasskeyMode(available ? "native" : "notice");
      },
      () => {
        if (live) setPasskeyMode("notice");
      },
    );
    return () => {
      live = false;
    };
  }, [bridge]);
  const [snapshot, setSnapshot] = useState<DeploymentAccessSnapshot | null>(null);
  // This app's own record of its places could not be read from Electron main.
  const [accessUnreadable, setAccessUnreadable] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [screen, setScreen] = useState<BrowsingScreen>(null);
  const [chooserFor, setChooserFor] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const popUps = usePopUps();
  // This window set this computer up, so setup carries on into the app it
  // opens. A later launch resumes only a setup left unfinished; after that,
  // setup stays one menu away.
  const [settingUpHere, setSettingUpHere] = useState(false);

  // Data an earlier Opensteer left, which this one can't open: offered a fresh
  // start until the person chooses another way on ("Not now").
  const startFresh = useStartFresh(bridge, snapshot?.personalSetup?.state === "repair-required");
  const [startFreshDeclined, setStartFreshDeclined] = useState(false);
  // The notification that was clicked. It names one Deployment, which this
  // window may not be showing, so it waits here — through the selection and any
  // sign-in that follows — until the app for that Deployment can open it.
  const [mcpAuthorization, setMcpAuthorization] =
    useState<AgentConnectionAuthorizationTarget | null>(null);
  const requestedMcpSelection = useRef<string | null>(null);
  useEffect(
    () =>
      bridge.onMcpAuthorization?.((target) => {
        requestedMcpSelection.current = null;
        setMcpAuthorization(target);
        setScreen(null);
      }),
    [bridge],
  );
  useEffect(() => {
    if (!mcpAuthorization || !snapshot) return;
    const id = mcpAuthorization.deploymentId;
    if (!snapshot.deployments.some((deployment) => deployment.id === id)) {
      setMcpAuthorization(null);
      return;
    }
    if (snapshot.selectedDeploymentId === id || requestedMcpSelection.current === id) return;
    requestedMcpSelection.current = id;
    void bridge
      .select({ deploymentId: id })
      .catch(() => popUps.failed("That Opensteer could not be opened."));
  }, [bridge, mcpAuthorization, popUps, snapshot]);
  const [notificationTarget, setNotificationTarget] = useState<DesktopNotificationTarget | null>(
    null,
  );
  const requestedNotificationSelection = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setAccessUnreadable(false);
    // The one staleness policy in the app: a snapshot with a revision that is
    // not newer than the one on screen is dropped. Every surface below reads
    // this state, so no section can be shown a snapshot another section refused.
    const show = (next: DeploymentAccessSnapshot) => {
      if (!cancelled) setSnapshot((current) => acceptDesktopDeploymentSelection(current, next));
    };
    // What another account left here goes first. Until then nothing of this one is shown or opened.
    let clearing: Promise<void> | null = null;
    const update = (next: DeploymentAccessSnapshot) => {
      const { account } = next;
      if (!clearing && account.status === "signed-in" && account.issuer && account.subject) {
        const cleared = clearAfterOtherAccount(account.issuer, account.subject);
        if (cleared) {
          clearing = cleared;
          void cleared.then(() => {
            clearing = null;
          });
        }
      }
      if (clearing) void clearing.then(() => show(next));
      else show(next);
    };
    const unsubscribe = bridge.onDeploymentAccessSnapshotChanged(update);
    void bridge
      .getDeploymentAccessSnapshot()
      .then(update)
      .catch(() => {
        if (!cancelled) setAccessUnreadable(true);
      });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [bridge, loadAttempt]);

  const selectedConnection = snapshot?.deployments.find(
    ({ id }) => id === snapshot.selectedDeploymentId,
  );
  const selected = selectedConnection ? desktopSummaryFromAccess(selectedConnection) : undefined;
  const setupOwner = snapshot
    ? snapshot.account.status === "signed-in"
      ? `${snapshot.account.issuer ?? ""}:${snapshot.account.subject ?? ""}`
      : "local"
    : null;
  const selectedHere =
    selected !== undefined && selected.kind === "personal" && selected.onThisComputer
      ? selected
      : null;
  const localSetupId = snapshot?.personalSetup?.deploymentId ?? selectedHere?.id ?? null;
  const startingHere = settingUpHere || (setupOwner !== null && pendingLocalSetup(setupOwner));
  const localSetupPending =
    startingHere || (localSetupId !== null && pendingSetupStep(localSetupId) !== null);
  const resumingSelected = selectedHere !== null && localSetupPending;
  useEffect(() => {
    if (!startingHere) return;
    if (localSetupId) {
      if (pendingSetupStep(localSetupId) === null)
        rememberSetupStep(localSetupId, setupSteps(true)[0]!);
      setPendingLocalSetup(null);
    } else if (!settingUpHere && snapshot?.personalSetup?.state === "stopped") {
      setPendingLocalSetup(null);
    }
  }, [localSetupId, settingUpHere, snapshot?.personalSetup?.state, startingHere]);
  // A Mac removed from the Opensteer on screen shows that before anything
  // signs in again, whichever arrived first: the session ending or the 4010.
  const [membership, setMembership] = useState<DesktopLocalExecutionStatus | null>(null);
  const membershipDeploymentId = selected && !selected.onThisComputer ? selected.id : null;
  useEffect(() => {
    setMembership(null);
    if (!membershipDeploymentId) return;
    return observeLocalExecutionStatus(bridge, membershipDeploymentId, setMembership, () =>
      setMembership(null),
    );
  }, [bridge, membershipDeploymentId]);
  const removedHere =
    membershipDeploymentId !== null &&
    membership?.deploymentId === membershipDeploymentId &&
    (membershipRecord(membership)?.state === "removed" ||
      membershipRecord(membership)?.state === "leaving");
  // The same Home can return with a new version. Its client rechecks capabilities on
  // reconnect and negotiates the version in place, without dropping the open task.
  const hostTransportIdentity = JSON.stringify([
    desktopHostTransportIdentity(selected),
    selectedConnection?.attachmentKey,
    selectedConnection?.authorityKey,
  ]);
  // Main attaches this computer's own Host once its supervisor says it can own
  // a session; a window connecting first races that attach and the Host's start.
  // Admission holds while the identity does, so status changes keep the client,
  // and ends when it moves: a restarted Host can come back as the same identity.
  // Before the first, a client may open on the copy saved for the account signed in. It asks the
  // Host nothing until main attaches it, goes on as the same client if main still names that copy
  // then, and keeps it until main names another.
  const savedCopy = savedCopyOf(selectedConnection);
  const [slot, setSlot] = useState({
    identity: null as string | null,
    copy: null as string | null,
    client: 0,
  });
  const admits = !selected?.onThisComputer || selectedConnection?.status === "connected";
  const moves = slot.identity !== hostTransportIdentity && (admits || slot.identity !== null);
  const copy = savedCopy ?? (moves ? null : slot.copy);
  if (moves || copy !== slot.copy) {
    const replaced = (moves && slot.identity) || (slot.copy && copy !== slot.copy);
    setSlot({
      identity: moves ? (admits ? hostTransportIdentity : null) : slot.identity,
      copy,
      client: slot.client + (replaced ? 1 : 0),
    });
  }
  const admitted = slot.identity === hostTransportIdentity;
  const opens = admitted || (slot.identity === null && Boolean(savedCopy));
  // Until its Home says so itself (`connectionName`), by the account's word. One added by its
  // address goes by the name it was added under.
  const runsOnComputer =
    (selectedConnection?.source === "manual"
      ? selectedConnection.name
      : selectedConnection?.computer) ?? null;
  const opened = useMemo(() => {
    if (!selected || passkeyMode === null || !opens) return null;
    const arrival = admitted ? null : Promise.withResolvers<DeploymentAccessDeployment>();
    const sameComputerOwner =
      selected.onThisComputer && (selected.access === "owner" || arrival !== null);
    const home = createDesktopHomeVersion(
      bridge,
      DeploymentIdSchema.parse(selected.id),
      {
        capabilities: selectedConnection?.capabilities,
        currentApiVersion: selectedConnection?.currentApiVersion,
      },
      arrival?.promise,
    );
    const client = createBrowserHostClient({
      desktopMedia: true,
      ...(import.meta.env.VITE_OPENSTEER_HOME_WAKE === "1" &&
      selected.access === "connect" &&
      bridge.wakeHome &&
      bridge.watchHomeSleep
        ? {
            homeWake: () => bridge.wakeHome!(selected.id),
            watchHomeSleep: (listen) => bridge.watchHomeSleep!(selected.id, listen),
          }
        : {}),
      ...(savedCopy === undefined ? {} : { savedCopy }),
      ...(arrival ? { arrival: arrival.promise } : {}),
      ...(selectedConnection?.authorityKey
        ? { authorityKey: selectedConnection.authorityKey }
        : {}),
      presentation: {
        name: runsOnComputer,
        target: "computer",
        route: sameComputerOwner
          ? "same-computer"
          : selected.access === "connect"
            ? "connect"
            : "private-network",
        asleep: selectedConnection?.mainComputerAsleep === true,
        signedOut: selectedConnection?.mainComputerSignedOut === true,
      },
      passkeys: {
        mode: passkeyMode,
        present: async (requestId) => {
          if (!bridge.passkeys) throw new Error("Native passkeys are unavailable.");
          await bridge.passkeys.present({ requestId });
        },
      },
      ...(bridge.iphoneSetup ? { iphoneSetup: bridge.iphoneSetup } : {}),
      baseUrl: selected.canonicalOrigin,
      capabilities: home.capabilities,
      currentApiVersion: home.currentApiVersion,
      fetch: createDesktopHostFetch(bridge, selected.canonicalOrigin, selected.id),
      pacedUploads: true,
      realtimeLiveness: {
        idleMs: realtimeIdleProbeMs,
        deadlineMs: realtimeIdleProbeDeadlineMs,
      },
      // Desktop main holds the sockets; hiding or covering the window never closes them.
      lifecycle: browserClientLifecycle({
        ignoreNetwork: sameComputerOwner,
        socketTrustWindowMs: Number.POSITIVE_INFINITY,
      }),
      webSocketFactory: createDesktopHostWebSocketFactory(
        bridge,
        selected.canonicalOrigin,
        selected.id,
      ),
      ...(bridge.openHostMediaPort
        ? {
            openMediaPort: () =>
              openDesktopHostMediaPort(
                { openHostMediaPort: bridge.openHostMediaPort! },
                selected.id,
              ),
          }
        : {}),
    });
    // The app stays mounted while its client does, whichever address the Host came up at.
    return { arrival, client, key: `${selected.id}:${selected.activeOrigin}:${savedCopy ?? ""}` };
  }, [slot.client, opens, selected?.id, bridge, passkeyMode]);
  const hostClient = admitted ? (opened?.client ?? null) : null;
  useEffect(() => {
    if (admitted && selectedConnection) opened?.arrival?.resolve(selectedConnection);
    // The first admission is the client's; what main learns later is another identity's.
  }, [admitted, opened]);

  // Only whether this window's connection was ever ready; the surface never redraws per publish.
  const everReady = useClientConnectionEverReady(opened?.client.connection ?? null);
  const hostToCome =
    opened?.arrival && !everReady && selected ? presentConnectionStarting(runsOnComputer) : null;
  // A start that takes long is main's own screen to explain, from then until the Host answers. The
  // reads held for it are given up with the app, well before their own time limit.
  const [tookLong, setTookLong] = useState<typeof opened>(null);
  if (snapshot?.personalSetup?.step === "upgrading-database" && tookLong !== opened)
    setTookLong(opened);
  useEffect(() => {
    const timer = opened?.arrival && setTimeout(() => setTookLong(opened), ordinaryStartMs);
    return () => clearTimeout(timer ?? undefined);
  }, [opened]);
  // One that can't be read never shows, and this Mac starts as it does with nothing saved.
  const showsSavedCopy = useSyncExternalStore(
    useCallback((listener) => opened?.client.subscribe(listener) ?? (() => undefined), [opened]),
    () => opened?.client.getSnapshot().session === "authenticated",
  );
  const selectedAsleep = selectedConnection?.mainComputerAsleep === true;
  const selectedSignedOut = selectedConnection?.mainComputerSignedOut === true;
  const appliedAsleepRef = useRef<{
    readonly client: NonNullable<typeof hostClient>;
    readonly asleep: boolean;
  } | null>(null);
  useEffect(() => {
    if (!hostClient) {
      appliedAsleepRef.current = null;
      return;
    }
    const current = hostClient.connection.getSnapshot();
    // Once the connection has come up, do not re-apply the same stale asleep flag
    // from an earlier directory snapshot; wait until the projection changes.
    const previous = appliedAsleepRef.current;
    const asleepChanged =
      previous !== null && previous.client === hostClient && previous.asleep !== selectedAsleep;
    const asleep = asleepChanged ? selectedAsleep : current.asleep;
    appliedAsleepRef.current = { client: hostClient, asleep: selectedAsleep };
    const name = connectionName(hostClient.connection, runsOnComputer);
    if (
      current.signedOut === selectedSignedOut &&
      current.asleep === asleep &&
      current.name === name
    )
      return;
    hostClient.connection.setPresentation({
      name,
      target: current.target,
      route: current.route,
      ...(asleep !== undefined ? { asleep } : {}),
      signedOut: selectedSignedOut,
    });
  }, [hostClient, runsOnComputer, selectedAsleep, selectedSignedOut]);
  useEffect(
    () => () => {
      if (!opened) return;
      disposeMessageOutbox(opened.client);
      opened.client.dispose();
    },
    [opened],
  );

  const facts = useMemo(
    () => new ComputerFactsStore((computer) => readComputerFacts(bridge, computer)),
    [bridge],
  );
  // One bridge for the place screens for as long as the window's: what is read through it,
  // such as the account's Cloud Computers, is kept across snapshots.
  const placesBridge = useMemo<OpensteerDesktopBridge>(
    () => ({
      ...bridge,
      select: async (input) => {
        await bridge.select(input);
        // Refused, the list stays and says why.
        setChooserFor(null);
      },
    }),
    [bridge],
  );
  // Checkout followed from this app (the Cloud Computer client's one fact): once the account
  // lists the Cloud Computer it set up, and nothing is open, that Home opens.
  const owner = snapshot?.account;
  const session = useCloudComputerSession(
    cloudComputerAccountFor(placesBridge),
    owner?.status === "signed-in" ? owner : owner?.status === "signed-out" ? null : undefined,
  );
  const cloud = useCloudComputerSnapshot(owner?.status === "signed-in" ? session : null);
  const computer = cloud.views ? currentCloudComputer(cloud.views.computers) : null;
  const cloudHomeId = computer?.status === "ready" ? (computer.deploymentId ?? null) : null;
  const selection = useCloudHomeSelection(placesBridge, snapshot, cloudHomeId);
  const following = cloud.checkoutFollowed && snapshot?.selectedDeploymentId === null;
  // The empty welcome screen already asks for a missing row. The chooser may
  // instead have other places, including this same Home still pointing at a Mac.
  useCloudComputerDirectory(
    placesBridge,
    owner?.status === "signed-in" ? owner : null,
    following && !selection.id && (snapshot.deployments.length || snapshot.unavailable.length)
      ? cloudHomeId
      : null,
    Boolean(snapshot?.directoryFailure),
  );
  useEffect(
    () =>
      hostClient ? followSwitchToAMac(hostClient, () => bridge.refreshDirectory()) : undefined,
    [bridge, hostClient],
  );
  // Every place this window has been in, so the chooser never reopens one by itself.
  const visited = useRef(new Set<string>());
  const selectedId = snapshot?.selectedDeploymentId ?? null;
  // A move onto this computer closes whatever was open, not a failure or the person: once it is
  // over, the place opens by itself again.
  const movingHere = Boolean(snapshot?.mainComputer?.move);
  // The same goes for a move away from it.
  const switchingAway = useSwitchingAway(hostClient, snapshot?.mainComputer?.handoff === "pending");
  useEffect(() => {
    if (movingHere || switchingAway) visited.current.clear();
    else if (selectedId) visited.current.add(selectedId);
  }, [movingHere, selectedId, switchingAway]);
  const stopFollowingCheckout = cloud.stopFollowingCheckout;
  useEffect(() => {
    if (!following || !selection.id) return;
    stopFollowingCheckout?.();
    void selection.open(null);
  }, [following, selection, stopFollowingCheckout]);

  const places = useMemo<DesktopPlaces | null>(
    () =>
      snapshot
        ? {
            bridge: placesBridge,
            facts,
            onAddPlace: () => setScreen("address"),
            snapshot,
          }
        : null,
    [facts, placesBridge, snapshot],
  );

  const previousSelectedStatusRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    const status = selectedConnection?.status;
    const previousStatus = previousSelectedStatusRef.current;
    previousSelectedStatusRef.current = status;
    if (status !== "connected" || !hostClient) return;
    if (hostClient.getSnapshot().session === "authentication-required") {
      void hostClient.reauthenticate().catch(() => undefined);
      return;
    }
    // Wake the realtime transport immediately when Desktop transitions to
    // connected while the client is waiting in reconnect backoff (`recovering`).
    if (
      previousStatus !== "connected" &&
      hostClient.connection.getSnapshot().phase === "recovering"
    ) {
      hostClient.connection.retry();
    }
  }, [hostClient, selectedConnection?.status]);

  // Browsing ends when a Deployment becomes ready: a Directory or connection
  // screen left open would otherwise cover the app it just opened.
  useEffect(() => {
    if (selectedConnection?.status === "connected") setScreen(null);
  }, [selectedConnection?.status]);

  useEffect(() => {
    return bridge.onNotificationActivated((target) => {
      requestedNotificationSelection.current = null;
      setNotificationTarget(target);
      setScreen(null);
    });
  }, [bridge]);

  // Selecting the Deployment the notification belongs to is this surface's own
  // authority. A Deployment this app does not have is not one to invent an
  // address for: the target is dropped rather than opened against another Host.
  useEffect(() => {
    if (notificationTarget === null || snapshot === null) return;
    const { deploymentId } = notificationTarget;
    if (!snapshot.deployments.some((deployment) => deployment.id === deploymentId)) {
      setNotificationTarget(null);
      return;
    }
    if (
      snapshot.selectedDeploymentId === deploymentId ||
      requestedNotificationSelection.current === deploymentId
    ) {
      return;
    }
    requestedNotificationSelection.current = deploymentId;
    void bridge.select({ deploymentId }).catch(() => {
      popUps.failed("Opensteer on that computer couldn’t be opened.");
    });
  }, [bridge, notificationTarget, popUps, snapshot]);

  // The account signed in, at the foot of every screen before the workspace, and the one way to
  // sign out: each "Switch account" and "Sign out…" opens the same dialog, kept here so no screen
  // that changes under it can take it away half-answered.
  const signedInEmail =
    snapshot?.account.status === "signed-in" ? (snapshot.account.email ?? null) : null;
  const requestSignOut = useCallback(() => setSigningOut(true), []);
  const canSignOut =
    snapshot?.account.available === true && snapshot.account.status === "signed-in";
  const setupAccount = useMemo<SetupAccount | null>(
    () =>
      signedInEmail === null
        ? null
        : { email: signedInEmail, onSwitch: canSignOut ? requestSignOut : null },
    [canSignOut, requestSignOut, signedInEmail],
  );
  // "Your agents keep running on …": the computer the account's agents run on, by the name its
  // Opensteer gave it, once this app has heard it.
  const knownFacts = useSyncExternalStore(facts.subscribe, facts.getSnapshot);
  const mainId =
    snapshot?.mainComputer?.elsewhere?.deploymentId ??
    (selected && !selected.onThisComputer ? selected.id : null);
  const mainName = mainId ? (knownFacts.get(mainId)?.homeName ?? null) : null;
  useEffect(() => {
    if (!canSignOut) setSigningOut(false);
  }, [canSignOut]);

  // Only an automatic step may stay behind the old picture. Layout cleanup of the old app
  // can take that picture in this very commit, even when the account hasn't changed.
  const canWait =
    snapshot?.account.status === "signed-in" &&
    !signingOut &&
    !snapshot.mainComputer?.move?.problem;
  const waiting = (view: ReactNode) => ({ waiting: view });
  const stillSwitching = (view: ReactElement) => (switchingAway ? waiting(view) : view);
  const page =
    snapshot && places && !accessUnreadable && !snapshot.signOutState
      ? surface(snapshot, places)
      : null;
  const automatic = page && "waiting" in page;
  useLayoutEffect(() => {
    if (!automatic || !canWait) showWindow();
  });

  if (accessUnreadable) {
    return (
      <StartupFailure
        bare
        detail="Opensteer couldn’t read which computers it can open."
        onRetry={() => setLoadAttempt((n) => n + 1)}
      />
    );
  }
  if (!snapshot || !places) return <DesktopLoadingScreen />;
  if (snapshot.signOutState)
    return <SignOutProgress bridge={bridge} state={snapshot.signOutState} />;
  const shown = automatic ? page.waiting : page;
  return (
    <CloudComputerSessionProvider value={session}>
      <DesktopPlacesProvider value={places}>
        <CloudHomeSelectionProvider value={selection}>
          <SetupAccountProvider value={setupAccount}>
            <SignOutRequestProvider value={canSignOut ? requestSignOut : null}>
              <HostToComeContext value={hostToCome}>{shown}</HostToComeContext>
              {signingOut && canSignOut ? (
                <SignOutDialog
                  bridge={bridge}
                  hostClient={hostClient}
                  mainName={mainName}
                  onClose={() => setSigningOut(false)}
                  onConfirm={() => bridge.signOut()}
                  snapshot={snapshot}
                />
              ) : null}
            </SignOutRequestProvider>
          </SetupAccountProvider>
          <MainComputerNotice places={places} />
        </CloudHomeSelectionProvider>
      </DesktopPlacesProvider>
    </CloudComputerSessionProvider>
  );

  function surface(snapshot: DeploymentAccessSnapshot, places: DesktopPlaces) {
    const choosing = chooserFor !== null && chooserFor === selected?.id;
    const presentation = choosing
      ? "picker"
      : everReady
        ? "ready"
        : desktopAccessPresentationFromSnapshot(snapshot);
    const activeScreen = screen;
    const busy =
      snapshot.account.status === "authorizing" ||
      selectedConnection?.status === "authorizing" ||
      selectedConnection?.status === "connecting";
    const failed = selectedConnection?.failure?.detail ?? null;
    // What a step failed with for one account says nothing to the next.
    const who = snapshot.account.status === "signed-in" ? snapshot.account.subject : "";
    const directoryError = snapshot.directoryFailure?.detail ?? null;
    const personalLoadFailure =
      snapshot.personalSetup?.deploymentId === null &&
      snapshot.personalSetup.state === "repair-required" &&
      snapshot.personalSetup.issue !== null
        ? snapshot.personalSetup.issue.detail
        : null;
    const fresh = startFresh.state;
    if (fresh.phase === "checking") return waiting(<DesktopLoadingScreen />);
    if ((fresh.phase === "offer" && !startFreshDeclined) || fresh.phase === "starting") {
      return (
        <Step key="start-fresh">
          {({ error, operate }) => (
            <StartFreshScreen
              conversion={
                snapshot.personalSetup?.issue?.code === "personal-conversion-failed"
                  ? {
                      detail: both(snapshot.personalSetup.issue.detail, error),
                      onRetry: () => operate(() => bridge.retry()),
                    }
                  : undefined
              }
              error={fresh.phase === "offer" ? fresh.error : null}
              moves={fresh.data.entries}
              onNotNow={() => setStartFreshDeclined(true)}
              onStartFresh={startFresh.startFresh}
              working={fresh.phase === "starting"}
            />
          )}
        </Step>
      );
    }

    // The account decides first: sign in (required), or this computer added to the account's
    // Opensteer elsewhere.
    const gate = entryGate(snapshot);
    // An open app stays through a switch to this computer, the sign-in it asks for included: only
    // one opened in the middle of it has nothing to show yet.
    const staysOpen = everReady && Boolean(snapshot.mainComputer?.move);
    if (gate?.kind === "sign-in" && !staysOpen) return <SignInGate gate={gate} places={places} />;
    if (gate?.kind === "add-this-mac")
      return <AddThisMacScreen places={places} replacing={gate.replacing} />;
    if (gate?.kind === "moving" && !staysOpen) return waiting(<MovingHereScreen places={places} />);
    if (gate?.kind === "checking") return waiting(<CheckingAccount />);
    if (gate?.kind === "handoff")
      return gate.failed ? (
        <DesktopLoadingScreen error="This computer couldn’t finish joining after the move. Quit and reopen Opensteer to try again." />
      ) : (
        waiting(<DesktopLoadingScreen />)
      );

    if (selected && removedHere && !choosing) {
      return (
        <DeviceRemovedScreen
          bridge={bridge}
          deploymentId={selected.id}
          name={selected.name}
          onConnectAgain={async () => {
            setMembership(await bridge.getLocalExecutionStatus({ deploymentId: selected.id }));
          }}
          unconfirmed={membership?.membership?.leaveUnconfirmed === true}
          passwordsKept={membership?.membership?.passwordsKept === true}
          detail={membership?.runner.detail}
          onChoose={() => setChooserFor(selected.id)}
        />
      );
    }

    if (
      selected &&
      !choosing &&
      membership?.membership?.state === "active" &&
      (membership.membership.sessionState === "confirming" ||
        membership.membership.sessionState === "sign-in-again" ||
        selectedConnection?.status === "needs-sign-in")
    ) {
      const confirming = membership.membership.sessionState === "confirming";
      const confirmFailed = membership.runner.state === "failed";
      const view = (
        <DeviceSignInScreen
          bridge={bridge}
          deploymentId={selected.id}
          name={selected.name}
          confirming={confirming}
          failed={confirmFailed}
          detail={membership.runner.detail}
          // Only an account that still has another Opensteer has one to choose instead.
          onChoose={placeCount(snapshot) > 1 ? () => setChooserFor(selected.id) : undefined}
        />
      );
      return switchingAway && confirming && !confirmFailed ? waiting(view) : view;
    }

    if (personalLoadFailure && screen === null && snapshot.account.status !== "signed-in") {
      return (
        <Step key="load-failure">
          {({ error, operate }) => (
            <DesktopPersonalLoadFailure
              accountAvailable={snapshot.account.available}
              detail={both(personalLoadFailure, error)}
              onAccount={() => operate(() => bridge.signIn())}
              // Opening Opensteer by address is for a build without an account.
              onAddDeployment={snapshot.account.available ? undefined : () => setScreen("address")}
            />
          )}
        </Step>
      );
    }

    // An ordinary start, with only the Host's answer missing: the app itself shows what was saved.
    // Every other screen below has something to say or to ask, so it still comes first.
    const setup = snapshot.personalSetup;
    const starts =
      presentation === "personal"
        ? setup?.issue === null && (setup.state === "checking" || setup.state === "starting")
        : presentation === "waiting";
    if (
      selected &&
      !hostClient &&
      showsSavedCopy &&
      tookLong !== opened &&
      starts &&
      activeScreen === null &&
      failed === null &&
      !resumingSelected
    )
      return signedInApp(selected);

    if (presentation === "personal") {
      // Before the list has this computer's Deployment, setting up again is
      // how it is retried, and there is no attempt for Back to cancel.
      const listed = snapshot.deployments.some(
        ({ id }) => id === snapshot.personalSetup?.deploymentId,
      );
      return (
        <Step key="personal">
          {({ error, operate }) => (
            <DesktopPersonalSetup
              actionError={both(snapshot.personalSetup?.issue?.detail ?? failed, error)}
              computerName={snapshot.personalSetup?.name ?? selected?.name ?? thisComputerLabel()}
              firstRun={localSetupPending}
              onBack={listed ? () => operate(() => bridge.cancel()) : undefined}
              onRetry={() =>
                operate(() => (listed ? bridge.retry() : bridge.createPersonalDeployment({})))
              }
              requestPending={busy}
              status={
                snapshot.personalSetup ?? {
                  canStart: false,
                  components: {
                    browser: { state: "starting", version: null },
                    host: { state: "starting", version: null },
                    messaging: { state: "starting", version: null },
                    postgresql: { state: "starting", version: null },
                    runner: { state: "starting", version: null },
                  },
                  deploymentId: selected?.id ?? null,
                  environmentId: null,
                  issue: null,
                  schemaVersion: 1,
                  state: "starting",
                  step: "checking-computer",
                }
              }
            />
          )}
        </Step>
      );
    }

    if (selected && presentation === "verified") {
      return (
        <Step key={`verified:${selected.id}`}>
          {({ error, operate }) => (
            <DesktopVerifiedDeployment
              authorizing={selectedConnection?.status === "authorizing"}
              deployment={selected}
              error={both(failed, error)}
              onBack={() => operate(() => bridge.cancel())}
              onContinue={() =>
                operate(() =>
                  selectedConnection?.availableActions.includes("retry")
                    ? bridge.retry()
                    : bridge.select({ deploymentId: selected.id }),
                )
              }
            />
          )}
        </Step>
      );
    }

    // A place this app couldn't reach yet keeps trying through its own
    // connection, which explains itself on the shared clock; only a refusal is
    // final enough for main's own words.
    // A Home reached at its own address is never a sleeping Mac; the line decides the rest.
    const unreachableHome = (
      <UnreachableHomeLine
        desktopBridge={bridge}
        home={() =>
          selected
            ? {
                exposure: selected.access === "native" ? "networked" : "loopback",
                deploymentId: selected.id,
                hostedHere: selected.onThisComputer,
                portalOrigin: hostClient?.getSnapshot().identityConfig?.portalOrigin ?? null,
              }
            : null
        }
      />
    );
    // A way out of a computer that can't be opened from here: signing out. The asleep screen has
    // it at its foot, as every setup screen does; the others say it beside their own move.
    const wayOut = canSignOut ? { label: "Sign out…", onPress: requestSignOut } : null;
    const anotherOrOut = (operate: Operate) =>
      placeCount(snapshot) > 1
        ? { label: "Choose another computer", onPress: () => operate(() => bridge.cancel()) }
        : wayOut;
    const connectionGate = (client: NonNullable<typeof hostClient>) => (
      <ConnectionGateView
        connection={client.connection}
        onSignIn={() => void client.refresh().catch(() => undefined)}
        scope="app"
        secondary={wayOut}
        unreachableAside={unreachableHome}
      />
    );
    if (
      presentation === "blocked" &&
      selectedConnection?.failure?.retryable &&
      hostClient &&
      activeScreen === null
    )
      // The same step as opening it: what its clock has counted goes on.
      return stillSwitching(
        <Step key={`opening:${selectedConnection.id}`}>{() => connectionGate(hostClient)}</Step>,
      );
    if (presentation === "blocked" && selectedConnection?.failure) {
      if (isClientTooOldReason(selectedConnection.failure.code)) {
        const subject = clientDisplayName(selected?.name, "computer", true);
        return (
          <AppUpdateGate
            detail={`${subject} needs a newer version of this app.`}
            secondary={wayOut}
          />
        );
      }
      if (selected && selectedConnection.failure.code === "host-too-old")
        return (
          <Step key={`blocked:${selected.id}`}>
            {({ error, operate }) => (
              <ConnectionGate
                aside={<PlaceUpdate row={selected} />}
                detail={both(
                  `${selected.name} runs an older Opensteer than this app. Update it to open it from here.`,
                  error,
                )}
                scope="app"
                secondary={anotherOrOut(operate)}
                stateKey="blocked:update-home"
                title="Update Opensteer"
              />
            )}
          </Step>
        );
      // IT tied this computer to a company this Opensteer isn't in: the sentence, and the way out.
      const { code } = selectedConnection.failure;
      if (code === "company-attach" || code === "company-folder")
        return (
          <Step key={`blocked:${selectedConnection.id}`}>
            {({ error, operate }) => (
              <ConnectionGate
                detail={both(selectedConnection.failure!.detail, error)}
                // Somebody can repair the folder; that Opensteer's own answer stays what it is.
                primary={
                  code === "company-folder"
                    ? { label: "Try again", onPress: () => operate(() => bridge.retry()) }
                    : null
                }
                scope="app"
                secondary={anotherOrOut(operate)}
                stateKey={`blocked:${code}`}
                title={notUsedHereTitle}
              />
            )}
          </Step>
        );
      const recovery = blockedConnectionRecovery(selectedConnection);
      const blocked = (
        <Step key={`blocked:${selectedConnection.id}`}>
          {({ error, operate }) => (
            <StartupFailure
              bare
              detail={both(failed, error)}
              onRetry={() =>
                operate(() => (recovery.action === "retry" ? bridge.retry() : bridge.cancel()))
              }
              retryLabel={recovery.label}
            />
          )}
        </Step>
      );
      // One that isn't up yet doesn't answer; one that refuses this computer has.
      return selectedConnection.failure.retryable ? stillSwitching(blocked) : blocked;
    }

    if (activeScreen !== null) {
      return (
        <DesktopConnect
          busy={busy}
          error={failed}
          kind={activeScreen}
          onBack={() => setScreen(null)}
          onConnect={(input) =>
            bridge.connectPrivate(input).catch((error: unknown) => {
              throw new Refusal(desktopConnectFailure(error));
            })
          }
        />
      );
    }

    if (presentation === "picker" || !selected) {
      const setup = snapshot.personalSetup;
      const canSetUpHere =
        setup?.deploymentId === null && setup.state === "stopped" && setup.canStart;
      const setUpHere = (operate: Operate) =>
        canSetUpHere
          ? (name: string | undefined, _from: StartedFrom) => {
              // This Mac wins even if a previous browser handoff finishes later.
              stopFollowingCheckout?.();
              setScreen(null);
              setPendingLocalSetup(setupOwner);
              setSettingUpHere(true);
              // Signed in, desktop main makes it the account's Opensteer and lets the person's
              // other devices reach it by itself: no step here asks for that.
              operate(() =>
                bridge.createPersonalDeployment(name ? { name } : {}).catch((error: unknown) => {
                  setPendingLocalSetup(null);
                  setSettingUpHere(false);
                  throw error;
                }),
              );
            }
          : null;
      // The other computer isn't up or isn't listed yet, or this window goes back to it: nothing is
      // out of reach, and nothing is to be set up here.
      const switching =
        switchingAway &&
        !choosing &&
        (Boolean(selected) ||
          snapshot.deployments.every(({ statusInfo }) => statusInfo.status === "offline"));
      if (!switching && snapshot.deployments.length === 0 && snapshot.unavailable.length === 0) {
        return (
          <Step key={`welcome:${who}`}>
            {({ error, operate }) => (
              <DesktopWelcome
                error={failed ?? error ?? directoryError ?? personalLoadFailure}
                onConnect={setScreen}
                onSetUpHere={setUpHere(operate)}
                places={places}
              />
            )}
          </Step>
        );
      }
      const asked = chooserNotice(
        selectedConnection ?? placeAwaitingSignIn(snapshot),
        snapshot,
        bridge,
      );
      const waits = switching && !asked?.signIn;
      const notice = waits
        ? {
            action: null,
            body: leavingText.switching.detail,
            signIn: false,
            title: leavingText.switching.title,
          }
        : asked;
      const chooser = (
        <DesktopChooser
          // A notice already says why the place it names could not open; its
          // attempt's own failure would only say it again.
          error={
            (!selected ? selection.error : null) ??
            (notice ? null : (failed ?? directoryError ?? personalLoadFailure))
          }
          key={`chooser:${who}`}
          notice={notice}
          // While a checkout is followed, that follower alone opens the Cloud Computer it set up,
          // and never a stale row that only shares its ID. A place this window was already in
          // closed for a reason (a failure, a sign-out, the person), which is explained instead.
          opensItself={(id) => !following && !selection.pending && !visited.current.has(id)}
          places={places}
        />
      );
      return waits ? waiting(chooser) : chooser;
    }

    if (!hostClient || (!everReady && selectedConnection?.status !== "connected")) {
      const opening = (
        <Step key={`opening:${selected.id}`}>
          {({ error, operate }) => {
            const said = both(failed, error);
            if (resumingSelected && said === null) return <SetupOpening deployment={selected} />;
            // Main's own first attempt can still be cancelled; once it has
            // answered, this window's connection explains itself on the shared clock.
            if (hostClient && said === null && selectedConnection?.status !== "connecting")
              return connectionGate(hostClient);
            return (
              <DesktopLoadingScreen
                error={said}
                onCancel={
                  selectedConnection?.availableActions.includes("cancel")
                    ? () => operate(() => bridge.cancel())
                    : null
                }
              />
            );
          }}
        </Step>
      );

      return !failed && (!hostClient || selectedConnection?.status === "connecting")
        ? waiting(opening)
        : stillSwitching(opening);
    }

    return signedInApp(selected);
  }

  /** One place in the tree, so the app that opened on its saved copy is the one that goes live. */
  function signedInApp(selected: DesktopDeploymentSummary) {
    if (!opened) return waiting(<DesktopLoadingScreen />);
    return waiting(
      <Suspense
        fallback={
          resumingSelected ? <SetupOpening deployment={selected} /> : <DesktopLoadingScreen />
        }
      >
        <StillWindow client={canWait ? opened.client : null} key={opened.key}>
          <SignedInApp
            mcpAuthorizationRequestId={
              mcpAuthorization?.deploymentId === selected.id ? mcpAuthorization.requestId : null
            }
            onMcpAuthorizationClosed={() => {
              const requestId = mcpAuthorization?.requestId;
              setMcpAuthorization((current) => (current?.requestId === requestId ? null : current));
              if (requestId)
                void bridge.dismissMcpAuthorization?.(requestId).catch(() => undefined);
            }}
            deploymentAccess={snapshot}
            desktopBridge={bridge}
            desktopDeployment={selected}
            hostClient={opened.client}
            onNotificationTargetOpened={() => setNotificationTarget(null)}
            // Handed over only for the Deployment it names, so no foreign id ever
            // reaches a Host that did not issue it.
            notificationTarget={
              notificationTarget?.deploymentId === selected.id ? notificationTarget : null
            }
            onSetupOpened={() => setSettingUpHere(false)}
            // Right after this computer is set up, and on every later launch
            // until the person finishes the setup they started.
            openSetup={resumingSelected}
          />
        </StillWindow>
      </Suspense>,
    );
  }
}

/**
 * With nothing selected, the one Account place still listed while signed out.
 * Main keeps such a place listed only because this computer joined it, so the
 * sign-in that reopens it is the move to offer.
 */
export function placeAwaitingSignIn(
  snapshot: DeploymentAccessSnapshot,
): DeploymentAccessDeployment | undefined {
  if (snapshot.selectedDeploymentId !== null || snapshot.account.status === "signed-in") return;
  const waiting = snapshot.deployments.filter(({ source }) => source === "account");
  return waiting.length === 1 ? waiting[0] : undefined;
}

/**
 * What the list of places says above itself when the place a person was in
 * cannot open: an Account place waiting on a sign-in that ended, or a place
 * that is not reachable right now. Each names the one move that helps.
 */
export function chooserNotice(
  place: DeploymentAccessDeployment | undefined,
  snapshot: Pick<DeploymentAccessSnapshot, "account" | "mainComputer" | "selectedDeploymentId">,
  bridge: Pick<OpensteerDesktopBridge, "cancel" | "checkDeployments" | "select" | "signIn">,
): ChooserNotice | null {
  const { account } = snapshot;
  if (account.status === "authorizing") {
    return {
      // A browser tab can be closed without a word reaching this window, so
      // the wait always has a way out.
      action: { label: "Cancel", quiet: true, run: () => bridge.cancel() },
      body: "Finish signing in in your browser. This window continues by itself.",
      signIn: true,
      title: place?.source === "account" ? `Signing in to open ${place.name}` : "Signing in",
    };
  }
  if (!place) return null;
  if (place.source === "account" && !account.available && account.status === "error") {
    return {
      action: { label: "Try again", run: () => bridge.signIn() },
      body: `Opensteer couldn’t read your sign-in from this computer’s password storage. If it’s locked, unlock it, then try again.`,
      signIn: true,
      title: "Couldn’t read your sign-in",
    };
  }
  if (place.source === "account" && account.status !== "signed-in") {
    // Selecting first is what lets the sign-in reopen this place by itself.
    const signIn = async () => {
      if (snapshot.selectedDeploymentId !== place.id)
        await bridge.select({ deploymentId: place.id });
      await bridge.signIn();
    };
    return {
      action: account.available ? { label: "Sign in again", run: signIn } : null,
      body: `Your sign-in on this computer ended. Signing in again doesn’t stop your agents.`,
      signIn: true,
      title: `Sign in again to keep using ${place.name}`,
    };
  }
  if (place.status === "needs-remote-access" || place.statusInfo.status === "offline") {
    // The place keeps the name of the computer it began on, perhaps this one. The account says
    // what it runs on now.
    const elsewhere = snapshot.mainComputer?.elsewhere;
    const away =
      elsewhere?.deploymentId === place.id && elsewhere.kind
        ? cantOpenWords(elsewhere.name, {
            cantOpen: elsewhere.cantOpen,
            cloudReason: elsewhere.cloudReason,
            kind: elsewhere.kind,
            signedOut: place.mainComputerSignedOut,
          })
        : null;
    return {
      action: { label: "Try again", run: () => bridge.checkDeployments() },
      body: away?.detail ?? place.statusInfo.reason,
      signIn: false,
      title: away?.title ?? "Opensteer isn’t available right now",
    };
  }
  return null;
}

export function blockedConnectionRecovery(
  deployment: Pick<DeploymentAccessDeployment, "availableActions">,
): { readonly action: "cancel" | "retry"; readonly label: string } {
  return deployment.availableActions.includes("retry")
    ? { action: "retry", label: "Try again" }
    : { action: "cancel", label: "Choose another computer" };
}
