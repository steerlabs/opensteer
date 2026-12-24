import { realtimeIdleProbeDeadlineMs, realtimeIdleProbeMs } from "@opensteer/client/host";
import type { AgentConnectionAuthorizationTarget } from "@opensteer/protocol";
import type { DesktopLocalExecutionStatus } from "@opensteer/protocol/desktop";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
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
import { pendingSetupStep } from "../components/first-run/setup-memory.js";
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
import { PopUpProvider } from "../components/pop-up.js";
import { createBrowserHostClient } from "../host/browser-host-client.js";
import { forgetSavedState } from "../host/personal-checkpoint-storage.js";
import { HostAdmission } from "./host-admission.js";
import { openDesktopHostMediaPort } from "../media/media-viewer-client.js";
import { disposeMessageOutbox, type HttpHostClient } from "@opensteer/client/host";
import { UnreachableHomeLine } from "../components/asleep-moment.js";
import { AppUpdateGate, AppUpdateProvider } from "../components/app-update.js";
import { DesktopUpdateFeedback } from "../components/desktop-update-button.js";
import { ConnectionGate } from "../components/connection-gate.js";
import { ConnectionGateView } from "../components/connection-shell.js";
import { PlaceUpdate } from "../components/places/place-update.js";
import { clientDisplayName, isClientTooOldReason } from "@opensteer/client/feedback";
import {
  CloudComputerSessionProvider,
  useClientConnectionEverReady,
  useCloudComputerDirectory,
  useCloudComputerSession,
  useCloudComputerSnapshot,
} from "@opensteer/client/react";
import { DeploymentIdSchema } from "@opensteer/core";
import { currentCloudComputer } from "@opensteer/client/computers";
import { CloudHomeSelectionProvider, useCloudHomeSelection } from "./cloud-home-selection.js";
import { cloudComputerAccountFor } from "../components/settings/sections/cloud-computer.js";
import { browserClientLifecycle } from "../host/browser-lifecycle.js";
import { desktopConnectFailure } from "./desktop-connect-failure.js";

const loadSignedInApp = () => import("../app.js");
const SignedInApp = lazy(async () => ({ default: (await loadSignedInApp()).App }));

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

/** This computer's Opensteer coming up as on every launch, with nothing to say or ask yet. */
function startsAgain(setup: DeploymentAccessSnapshot["personalSetup"]): boolean {
  return setup?.issue === null && (setup.state === "checking" || setup.state === "starting");
}

export function desktopHostTransportIdentity(
  deployment: DesktopDeploymentSummary | undefined,
): string | null {
  return deployment
    ? `${deployment.id}\u0000${deployment.canonicalOrigin}\u0000${deployment.activeOrigin}`
    : null;
}

/**
 * Whose saved state a window may show before the Host answers: this Deployment, as this Host, under
 * the login main holds for it now. Null when main holds none, or predates saying so.
 */
function savedStateOwner(deployment: DeploymentAccessDeployment | undefined): string | null {
  return deployment?.heldLogin
    ? JSON.stringify([
        deployment.id,
        deployment.canonicalOrigin,
        deployment.authorityKey,
        deployment.heldLogin,
      ])
    : null;
}

/** Whether what was saved is on screen: still being read, there, or nothing to show. */
function useSavedState(
  client: HttpHostClient | null,
  allowed: boolean,
): "none" | "reading" | "shown" {
  const [read, setRead] = useState<HttpHostClient | null>(null);
  useEffect(() => {
    let live = true;
    void client?.initialSavedState?.then(() => {
      if (live) setRead(client);
    });
    return () => {
      live = false;
    };
  }, [client]);
  const subscribe = useCallback(
    (listener: () => void) => client?.subscribe(listener) ?? (() => undefined),
    [client],
  );
  const shown = useSyncExternalStore(
    subscribe,
    () => client?.getSnapshot().session === "authenticated",
  );
  if (!allowed || !client?.initialSavedState) return "none";
  return shown ? "shown" : read === client ? "none" : "reading";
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
  const [formError, setFormError] = useState<string | null>(null);
  const [connectingPrivate, setConnectingPrivate] = useState(false);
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
      .catch(() => setFormError("That Opensteer could not be opened."));
  }, [bridge, mcpAuthorization, snapshot]);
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
    const update = (next: DeploymentAccessSnapshot) => {
      if (!cancelled) {
        setSnapshot((current) => acceptDesktopDeploymentSelection(current, next));
      }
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
  const hostTransportIdentity = JSON.stringify([
    desktopHostTransportIdentity(selected),
    selectedConnection?.attachmentKey,
    selectedConnection?.capabilities,
    selectedConnection?.currentApiVersion,
  ]);
  // Main attaches this computer's own Host once its supervisor says it can own
  // a session; a window connecting first races that attach and the Host's start.
  // Admission holds while the identity does, so status changes keep the client,
  // and ends when it moves: a restarted Host can come back as the same identity.
  // Until the first one, a client main vouches for shows what it saved and asks
  // the Host nothing; admission then opens that same client's connection.
  const [slot, setSlot] = useState<{
    readonly admitted: string | null;
    readonly client: number;
  }>({ admitted: null, client: 0 });
  const admits = !selected?.onThisComputer || selectedConnection?.status === "connected";
  const moved = slot.admitted !== hostTransportIdentity && (admits || slot.admitted !== null);
  if (moved)
    setSlot({
      admitted: admits ? hostTransportIdentity : null,
      client: slot.admitted === null ? slot.client : slot.client + 1,
    });
  const savedOwner = savedStateOwner(selectedConnection);
  const savedOwnerNow = useRef(savedOwner);
  savedOwnerNow.current = savedOwner;
  const admitted = slot.admitted === hostTransportIdentity;
  const opens = admitted || (slot.admitted === null && savedOwner !== null);
  const opened = useMemo(() => {
    if (!selected || passkeyMode === null || !opens) return null;
    const deploymentId = DeploymentIdSchema.parse(selected.id);
    const sameComputerOwner = selected.onThisComputer && (selected.access === "owner" || !admitted);
    const admission = admitted ? undefined : new HostAdmission();
    const home = createDesktopHomeVersion(
      bridge,
      deploymentId,
      {
        capabilities: selectedConnection?.capabilities,
        currentApiVersion: selectedConnection?.currentApiVersion,
      },
      admission,
    );
    const hostFetch = createDesktopHostFetch(bridge, selected.canonicalOrigin, deploymentId);
    const openSocket = createDesktopHostWebSocketFactory(
      bridge,
      selected.canonicalOrigin,
      deploymentId,
    );
    const client = createBrowserHostClient({
      desktopMedia: true,
      ...(selectedConnection?.heldLogin !== undefined
        ? { heldLogin: { deploymentId, current: () => savedOwnerNow.current } }
        : {}),
      ...(admission ? { prepareSocket: () => admission.admitted } : {}),
      ...(selectedConnection?.authorityKey
        ? { authorityKey: selectedConnection.authorityKey }
        : {}),
      presentation: {
        name: selected.name,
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
      fetch: async (input, init) => {
        admission?.assertAdmitted();
        return hostFetch(input, init);
      },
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
      webSocketFactory: (url) => {
        admission?.assertAdmitted();
        return openSocket(url);
      },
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
    return {
      admission,
      client,
      // The app stays mounted while its client does, whichever address the Host came up at.
      key: `${selected.id}:${selected.activeOrigin}`,
      savedOwner,
    };
  }, [slot.client, opens, bridge, passkeyMode]);
  const hostClient = opened?.client ?? null;
  // Main has attached it: its connection may speak for the Home, on a gate as in the app.
  const attachedClient = admitted ? hostClient : null;
  useEffect(() => {
    if (admitted) opened?.admission?.admit(selectedConnection ?? {});
    // The first admission is the client's; what main learns later is another identity's.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [admitted, opened]);

  // Only whether this window's connection was ever ready; the surface never redraws per publish.
  const everReady = useClientConnectionEverReady(hostClient?.connection ?? null);
  // Until the Host has answered, a client is only as good as the login main held when it opened:
  // another one, or none, drops it and what it shows before anything is drawn.
  if (!moved && opened?.savedOwner && opened.savedOwner !== savedOwner && !everReady)
    setSlot({ ...slot, client: slot.client + 1 });
  const savedState = useSavedState(hostClient, !everReady && opened?.savedOwner === savedOwner);
  useEffect(() => {
    if (hostClient) void loadSignedInApp().catch(() => undefined);
  }, [hostClient]);
  // Signed out, nothing saved under any login outlives it, a sign-out finished at launch included.
  const signedOut =
    snapshot !== null && snapshot.account.available && snapshot.account.status === "signed-out";
  useEffect(() => {
    if (signedOut) void forgetSavedState().catch(() => undefined);
  }, [signedOut]);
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
    if (current.signedOut === selectedSignedOut && current.asleep === asleep) return;
    hostClient.connection.setPresentation({
      name: current.name,
      target: current.target,
      route: current.route,
      ...(asleep !== undefined ? { asleep } : {}),
      signedOut: selectedSignedOut,
    });
  }, [hostClient, selectedAsleep, selectedSignedOut]);
  useEffect(
    () => () => {
      if (!hostClient) return;
      disposeMessageOutbox(hostClient);
      hostClient.dispose();
    },
    [hostClient],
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
        setChooserFor(null);
        await bridge.select(input);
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
  // Every place this window has been in, so the chooser never reopens one by itself.
  const visited = useRef(new Set<string>());
  const selectedId = snapshot?.selectedDeploymentId ?? null;
  useEffect(() => {
    if (selectedId) visited.current.add(selectedId);
  }, [selectedId]);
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
      setFormError("Opensteer on that computer couldn’t be opened.");
    });
  }, [bridge, notificationTarget, snapshot]);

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
  const shown = surface(snapshot, places);
  return (
    <CloudComputerSessionProvider value={session}>
      <DesktopPlacesProvider value={places}>
        <CloudHomeSelectionProvider value={selection}>
          <SetupAccountProvider value={setupAccount}>
            <SignOutRequestProvider value={canSignOut ? requestSignOut : null}>
              {shown}
              {signingOut && canSignOut ? (
                <SignOutDialog
                  bridge={bridge}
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
      connectingPrivate ||
      snapshot.account.status === "authorizing" ||
      selectedConnection?.status === "authorizing" ||
      selectedConnection?.status === "connecting";
    const operationError = selectedConnection?.failure?.detail ?? formError;
    const directoryError = snapshot.directoryFailure?.detail ?? null;
    const personalLoadFailure =
      snapshot.personalSetup?.deploymentId === null &&
      snapshot.personalSetup.state === "repair-required" &&
      snapshot.personalSetup.issue !== null
        ? snapshot.personalSetup.issue.detail
        : null;
    const runBridgeOperation = (operation: Promise<unknown>) => {
      void operation.catch(() => setFormError("That didn’t work. Try again."));
    };

    const fresh = startFresh.state;
    if (fresh.phase === "checking") return <DesktopLoadingScreen />;
    if ((fresh.phase === "offer" && !startFreshDeclined) || fresh.phase === "starting") {
      return (
        <StartFreshScreen
          conversion={
            snapshot.personalSetup?.issue?.code === "personal-conversion-failed"
              ? {
                  detail: snapshot.personalSetup.issue.detail,
                  onRetry: () => runBridgeOperation(bridge.retry()),
                }
              : undefined
          }
          error={fresh.phase === "offer" ? fresh.error : null}
          moves={fresh.data.entries}
          onNotNow={() => setStartFreshDeclined(true)}
          onStartFresh={startFresh.startFresh}
          working={fresh.phase === "starting"}
        />
      );
    }

    // The account decides first: sign in (required), or this computer added to the account's
    // Opensteer elsewhere.
    const gate = entryGate(snapshot);
    if (gate?.kind === "sign-in") return <SignInGate gate={gate} places={places} />;
    if (gate?.kind === "add-this-mac")
      return <AddThisMacScreen places={places} replacing={gate.replacing} />;
    if (gate?.kind === "moving") return <MovingHereScreen places={places} />;
    if (gate?.kind === "checking") return <CheckingAccount />;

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
      return (
        <DeviceSignInScreen
          bridge={bridge}
          deploymentId={selected.id}
          name={selected.name}
          confirming={membership.membership.sessionState === "confirming"}
          detail={membership.runner.detail}
          // Only an account that still has another Opensteer has one to choose instead.
          onChoose={placeCount(snapshot) > 1 ? () => setChooserFor(selected.id) : undefined}
        />
      );
    }

    if (personalLoadFailure && screen === null && snapshot.account.status !== "signed-in") {
      return (
        <DesktopPersonalLoadFailure
          accountAvailable={snapshot.account.available}
          detail={personalLoadFailure}
          onAccount={() => runBridgeOperation(bridge.signIn())}
          // Opening Opensteer by address is for a build without an account.
          onAddDeployment={snapshot.account.available ? undefined : () => setScreen("address")}
        />
      );
    }

    // Nothing is wrong and only the Host's answer is missing: what was saved here is shown, in
    // the app itself, whose own connection says it is still on its way. Every other screen below
    // has something to say or to ask, so it still comes first.
    const waitsForHost =
      presentation === "waiting" ||
      (presentation === "personal" && startsAgain(snapshot.personalSetup));
    if (
      selected &&
      savedState !== "none" &&
      waitsForHost &&
      activeScreen === null &&
      !operationError &&
      !settingUpHere &&
      pendingSetupStep(selected.id) === null
    )
      return savedState === "shown" ? signedInApp(selected) : <DesktopLoadingScreen />;

    if (presentation === "personal") {
      // Before the list has this computer's Deployment, setting up again is
      // how it is retried, and there is no attempt for Back to cancel.
      const listed = snapshot.deployments.some(
        ({ id }) => id === snapshot.personalSetup?.deploymentId,
      );
      return (
        <DesktopPersonalSetup
          actionError={snapshot.personalSetup?.issue?.detail ?? operationError}
          computerName={snapshot.personalSetup?.name ?? selected?.name ?? thisComputerLabel()}
          firstRun={settingUpHere}
          onBack={listed ? () => runBridgeOperation(bridge.cancel()) : undefined}
          onRetry={() =>
            runBridgeOperation(listed ? bridge.retry() : bridge.createPersonalDeployment({}))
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
      );
    }

    if (selected && presentation === "verified") {
      return (
        <DesktopVerifiedDeployment
          authorizing={selectedConnection?.status === "authorizing"}
          deployment={selected}
          error={operationError}
          onBack={() => runBridgeOperation(bridge.cancel())}
          onContinue={() =>
            runBridgeOperation(
              selectedConnection?.availableActions.includes("retry")
                ? bridge.retry()
                : bridge.select({ deploymentId: selected.id }),
            )
          }
        />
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
    if (
      presentation === "blocked" &&
      selectedConnection?.failure?.retryable &&
      attachedClient &&
      activeScreen === null
    )
      return (
        <ConnectionGateView
          connection={attachedClient.connection}
          onSignIn={() => void attachedClient.refresh().catch(() => undefined)}
          scope="app"
          secondary={wayOut}
          unreachableAside={unreachableHome}
        />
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
          <ConnectionGate
            aside={<PlaceUpdate row={selected} />}
            detail={`${selected.name} runs an older Opensteer than this app. Update it to open it from here.`}
            scope="app"
            secondary={
              placeCount(snapshot) > 1
                ? {
                    label: "Choose another computer",
                    onPress: () => runBridgeOperation(bridge.cancel()),
                  }
                : wayOut
            }
            stateKey="blocked:update-home"
            title="Update Opensteer"
          />
        );
      const recovery = blockedConnectionRecovery(selectedConnection);
      return (
        <StartupFailure
          bare
          detail={selectedConnection.failure.detail}
          onRetry={() =>
            runBridgeOperation(recovery.action === "retry" ? bridge.retry() : bridge.cancel())
          }
          retryLabel={recovery.label}
        />
      );
    }

    if (activeScreen !== null) {
      return (
        <DesktopConnect
          busy={busy}
          error={operationError}
          kind={activeScreen}
          onBack={() => setScreen(null)}
          onConnect={(input) => {
            setConnectingPrivate(true);
            setFormError(null);
            void bridge
              .connectPrivate(input)
              .catch((error: unknown) => setFormError(desktopConnectFailure(error)))
              .finally(() => setConnectingPrivate(false));
          }}
        />
      );
    }

    if (presentation === "picker" || !selected) {
      const setup = snapshot.personalSetup;
      const canSetUpHere =
        setup?.deploymentId === null && setup.state === "stopped" && setup.canStart;
      const setUpHere = canSetUpHere
        ? (name: string | undefined, _from: StartedFrom) => {
            // This Mac wins even if a previous browser handoff finishes later.
            stopFollowingCheckout?.();
            setScreen(null);
            setSettingUpHere(true);
            // Signed in, desktop main makes it the account's Opensteer and lets the person's
            // other devices reach it by itself: no step here asks for that.
            runBridgeOperation(bridge.createPersonalDeployment(name ? { name } : {}));
          }
        : null;
      if (snapshot.deployments.length === 0 && snapshot.unavailable.length === 0) {
        return (
          <DesktopWelcome
            error={operationError ?? directoryError ?? personalLoadFailure}
            onConnect={setScreen}
            onSetUpHere={setUpHere}
            places={places}
          />
        );
      }
      const notice = chooserNotice(
        selectedConnection ?? placeAwaitingSignIn(snapshot),
        snapshot,
        bridge,
      );
      return (
        <DesktopChooser
          // A notice already says why the place it names could not open; its
          // attempt's own failure would only say it again.
          error={
            (!selected ? selection.error : null) ??
            (notice ? formError : (operationError ?? directoryError ?? personalLoadFailure))
          }
          notice={notice}
          // While a checkout is followed, that follower alone opens the Cloud Computer it set up,
          // and never a stale row that only shares its ID. A place this window was already in
          // closed for a reason (a failure, a sign-out, the person), which is explained instead.
          opensItself={(id) => !following && !selection.pending && !visited.current.has(id)}
          places={places}
        />
      );
    }

    const opening = settingUpHere ? <SetupOpening /> : null;
    if (!attachedClient || (!everReady && selectedConnection?.status !== "connected")) {
      if (opening && !operationError) return opening;
      // Main's own first attempt can still be cancelled; once it has
      // answered, this window's connection explains itself on the shared clock.
      if (attachedClient && !operationError && selectedConnection?.status !== "connecting")
        return (
          <ConnectionGateView
            connection={attachedClient.connection}
            onSignIn={() => void attachedClient.refresh().catch(() => undefined)}
            scope="app"
            secondary={wayOut}
            unreachableAside={unreachableHome}
          />
        );
      return (
        <DesktopLoadingScreen
          error={operationError}
          onCancel={
            selectedConnection?.availableActions.includes("cancel")
              ? () => runBridgeOperation(bridge.cancel())
              : null
          }
        />
      );
    }

    return signedInApp(selected);
  }

  /** One place in the tree, so the app that opened on saved state is the one that goes live. */
  function signedInApp(selected: DesktopDeploymentSummary) {
    if (!opened) return <DesktopLoadingScreen />;
    return (
      <Suspense fallback={settingUpHere ? <SetupOpening /> : <DesktopLoadingScreen />}>
        <SignedInApp
          mcpAuthorizationRequestId={
            mcpAuthorization?.deploymentId === selected.id ? mcpAuthorization.requestId : null
          }
          onMcpAuthorizationClosed={() => {
            const requestId = mcpAuthorization?.requestId;
            setMcpAuthorization((current) => (current?.requestId === requestId ? null : current));
            if (requestId) void bridge.dismissMcpAuthorization?.(requestId).catch(() => undefined);
          }}
          deploymentAccess={snapshot}
          desktopBridge={bridge}
          desktopDeployment={selected}
          hostClient={opened.client}
          key={opened.key}
          onNotificationTargetOpened={() => setNotificationTarget(null)}
          // Handed over only for the Deployment it names, so no foreign id ever
          // reaches a Host that did not issue it.
          notificationTarget={
            notificationTarget?.deploymentId === selected.id ? notificationTarget : null
          }
          onSetupOpened={() => setSettingUpHere(false)}
          // Right after this computer is set up, and on every later launch
          // until the person finishes the setup they started.
          openSetup={
            (settingUpHere || pendingSetupStep(selected.id) !== null) &&
            selected.kind === "personal" &&
            selected.onThisComputer
          }
        />
      </Suspense>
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
  snapshot: Pick<DeploymentAccessSnapshot, "account" | "selectedDeploymentId">,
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
      body: `Opensteer couldn’t read your sign-in from this computer’s password storage. If it’s locked, unlock it, then try again. Your work on ${place.name} is safe and still running.`,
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
      body: `Your sign-in on this computer ended. Your work on ${place.name} is safe and still running.`,
      signIn: true,
      title: `Sign in again to keep using ${place.name}`,
    };
  }
  if (place.status === "needs-remote-access" || place.statusInfo.status === "offline") {
    return {
      action: { label: "Try again", run: () => bridge.checkDeployments() },
      body: place.statusInfo.reason,
      signIn: false,
      title: `${place.name} isn’t available right now`,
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
