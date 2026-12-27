import {
  ScopedClientMessageSchema,
  type ScopedHostMessage,
} from "@opensteer/protocol/personal-sync";
import { assertDeviceSessionAllowed } from "@opensteer/client/computers";
import { hostApi, type HostApiClient, type PasswordSignInCard } from "@opensteer/protocol";
import type { PasswordSignInAccount } from "@opensteer/client/host";
import {
  computerUseMacPermissions,
  createId,
  DeploymentIdSchema,
  MacPermissionSchema,
  RunnerIdSchema,
  type DevicePermissionsMap,
} from "@opensteer/core";
import {
  DesktopDownloadSchema,
  DesktopDownloadTargetSchema,
  desktopDownloadsActiveLimit,
  desktopDownloadsFinishedLimit,
  desktopRefusal,
  type DesktopDownload,
  type DesktopDownloadActionResult,
  type DesktopDownloadsBridge,
  type DesktopDownloadsSnapshot,
  DeploymentAccessSnapshotSchema,
  DesktopAddDirectRouteInputSchema,
  DesktopConnectPrivateDeploymentInputSchema,
  DesktopDeploymentSelectionSchema,
  DesktopDeploymentSummarySchema,
  parseDesktopHostRoute,
  DesktopLocalExecutionInputSchema,
  DesktopLocalExecutionStatusSchema,
  DesktopAccountAuthStateSchema,
  DesktopOpenHostWebSocketInputSchema,
  DesktopPersonalDeploymentStatusSchema,
  DesktopSelectDeploymentInputSchema,
  DesktopStartLocalRunnerInputSchema,
  type DesktopPasswordsStatus,
  type DesktopDeploymentSelection,
  type DesktopDeploymentSummary,
  type DesktopHostWebSocketEvent,
  type DesktopLocalExecutionStatus,
  type DesktopAccountAuthState,
  type DesktopPersonalDeploymentStatus,
  type DesktopPersonalAccountLinkStatus,
  type OpensteerDesktopBridge,
  type DeploymentAccessSnapshot,
  DesktopPermissionGuideStepSchema,
  type DesktopDevicePermissions,
  type DesktopPermissionGuide,
} from "@opensteer/protocol/desktop";

import { previewPersonalHost, previewDate } from "./preview-personal-host.js";

const previewParameter = "desktop-preview";
const previewPersonalOrigin = "http://127.0.0.1:4310";
const shellMember = "personal.shell.get";
const resourceMember = "resources.detail.get";

/** Bridge requests carry an origin-relative path; this base only makes it parseable. */
const previewRequestBase = "http://desktop-preview.invalid";

interface DesktopPreviewBridgeOptions {
  /** Delay between observable simulator phases. Browser previews use the
   * default; focused tests can shorten it without changing the state model. */
  readonly transitionDelayMs?: number;
  readonly leaveDevice?: (deploymentId: string) => Promise<void>;
  readonly confirmDevice?: (deploymentId: string) => Promise<void>;
  /** The mock Host this Mac's session lives on, which binding reads and writes as main does. */
  readonly host?: HostApiClient;
  /** A mock Host the setup's enrollment token belongs to: its Runner connects there. */
  readonly connectRunner?: (token: string) => string;
  /**
   * Opens already attached to one Deployment, as the mock build does: this
   * Mac either hosts it, is a device of it (`runnerId`), or is new to it.
   */
  readonly attached?: {
    readonly id: string;
    readonly name: string;
    readonly origin: string;
    readonly hosting: { readonly environmentId: string } | null;
    readonly runnerId: string | null;
  };
}

/**
 * The guide, as `&guide=<step>` draws it: `&permission=` is the one being turned on, and `&on=`
 * the ones already on, of `&covers=` (the two Computer Use takes unless it says otherwise).
 */
function previewGuide(search: string): DesktopPermissionGuide | null {
  const query = new URLSearchParams(search);
  const listed = (name: string) =>
    (query.get(name) ?? "")
      .split(",")
      .flatMap((key) => MacPermissionSchema.safeParse(key).data ?? []);
  const step = DesktopPermissionGuideStepSchema.safeParse(query.get("guide")).data;
  if (!step) return null;
  const permission = listed("permission")[0] ?? "screen-recording";
  const covers = listed("covers");
  const on = listed("on");
  return {
    app: {
      iconPng: null,
      name: permission === "full-disk-access" ? "Opensteer" : "Opensteer Computer Use",
    },
    permission,
    permissions: (covers.length > 0 ? covers : computerUseMacPermissions).map((key) => ({
      on: on.includes(key),
      permission: key,
    })),
    step,
  };
}

/**
 * An explicit development-only simulator for browser rendering of the
 * packaged Desktop journey. It implements the same bridge contract and emits
 * the same durable state transitions as Electron main, but never contacts an
 * Account, Host, or provider. A real preload bridge always wins in `main.tsx`,
 * and production builds compile this module out via `import.meta.env.DEV`.
 */
/** The simulated desktop main: its bridge, and the Host route the bundled UI fetches. */
export type DesktopPreviewBridge = OpensteerDesktopBridge & {
  readonly hostRoute: (request: Request) => Promise<Response>;
};

/** Answers the page's Host route fetches from the simulator, as desktop main's protocol would. */
export function installDesktopPreviewHostRoute(bridge: DesktopPreviewBridge): void {
  const fetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (input, init) => {
    const request = new Request(input, init);
    return parseDesktopHostRoute(request.url) ? bridge.hostRoute(request) : fetch(request);
  };
}

export function desktopPreviewBridge(
  search = typeof window === "undefined" ? "" : window.location.search,
  enabled = import.meta.env.DEV,
  options: DesktopPreviewBridgeOptions = {},
): DesktopPreviewBridge | null {
  if (!enabled || new URLSearchParams(search).get(previewParameter) !== "first-run") return null;

  const transitionDelayMs = Math.max(0, options.transitionDelayMs ?? 280);
  const query = new URLSearchParams(search);
  // `&desktop-preview-account=one|several` lists Opensteers on the Account once
  // signed in; `&desktop-preview-membership=removed` starts them removed.
  const accountListing = previewAccountListing(query.get("desktop-preview-account"));
  const startRemoved = query.get("desktop-preview-membership") === "removed";
  // `&desktop-preview-here=unlinked|other-account|parked` gives this Mac its own Opensteer in
  // that standing; `&desktop-preview-offline=1` takes the network away; `&desktop-preview-asleep=1`
  // leaves the account's Opensteer elsewhere asleep.
  // Removing another account's Opensteer from this computer clears it.
  let previewHere = query.get("desktop-preview-here");
  const previewOffline = query.get("desktop-preview-offline") === "1";
  const previewAsleep = query.get("desktop-preview-asleep") === "1";
  // `&desktop-preview-company=other`: IT tied this Mac to a company the account's isn't in.
  const previewOtherCompany = query.get("desktop-preview-company") === "other";
  const accountDeploymentIds = new Set<string>();
  const personalDeploymentId = createId("deployment");
  const privateDeploymentId = createId("deployment");
  const previewEnvironmentId = createId("environment");
  const previewRunnerId = createId("runner");
  const previewUserId = createId("user");
  const previewSessionId = createId("authSession");
  function previewHostData(selected: DesktopDeploymentSummary) {
    return previewPersonalHost(selected, {
      environmentId: previewEnvironmentId,
      runnerId: previewRunnerId,
      userId: previewUserId,
      sessionId: previewSessionId,
    });
  }

  const signedInDeployments = new Set<string>();
  const socketPaths = new Map<string, string>();
  let socketOrdinal = 0;

  let accountAuth = signedOutAccountAuth();
  let hostAuth: {
    deploymentId: string | null;
    status: "authorizing" | "error" | "signed-in" | "signed-out";
  } = { deploymentId: null, status: "signed-out" };
  let selection = DesktopDeploymentSelectionSchema.parse({
    deployments: [],
    revision: 0,
    schemaVersion: 1,
    selectedDeploymentId: null,
  });
  let personal = stoppedPersonalStatus();
  let personalAccountLink: DesktopPersonalAccountLinkStatus = {
    account: null,
    deploymentId: null,
    displayName: null,
    status: "unavailable" as const,
    unlinkStep: null,
  };
  const localExecutions = new Map<string, DesktopLocalExecutionStatus>();
  const localExecutionFor = (input: unknown): DesktopLocalExecutionStatus => {
    const { deploymentId } = DesktopLocalExecutionInputSchema.parse(input);
    const existing = localExecutions.get(deploymentId);
    if (existing) return existing;
    const created = initialLocalExecutionStatus(
      deploymentId,
      startRemoved && accountDeploymentIds.has(deploymentId) ? "removed" : "none",
    );
    localExecutions.set(deploymentId, created);
    return created;
  };

  if (options.attached) {
    const attached = options.attached;
    const summary = deployment({
      id: DeploymentIdSchema.parse(attached.id),
      kind: "personal",
      name: attached.name,
      onThisComputer: attached.hosting !== null,
      origin: attached.origin,
    });
    if (!attached.hosting) accountDeploymentIds.add(summary.id);
    selection = DesktopDeploymentSelectionSchema.parse({
      deployments: [summary],
      revision: 1,
      schemaVersion: 1,
      selectedDeploymentId: summary.id,
    });
    signedInDeployments.add(summary.id);
    hostAuth = { deploymentId: summary.id, status: "signed-in" };
    accountAuth = DesktopAccountAuthStateSchema.parse({
      ...accountAuth,
      account: {
        available: true,
        detail: null,
        identity: previewAccountIdentity(),
        status: "signed-in",
      },
    });
    if (attached.hosting) {
      personal = DesktopPersonalDeploymentStatusSchema.parse({
        ...stoppedPersonalStatus(),
        canStart: false,
        components: {
          browser: { state: "ready", version: null },
          host: { state: "ready", version: "preview" },
          messaging: { state: "ready", version: null },
          postgresql: { state: "ready", version: "18" },
          runner: { state: "ready", version: "preview" },
        },
        deploymentId: summary.id,
        environmentId: attached.hosting.environmentId,
        state: "ready",
        step: "ready",
      });
      // Hosting the account's Opensteer is what makes this its main computer.
      personalAccountLink = {
        account: { issuer: "https://account.opensteer.test", subject: "preview-account" },
        deploymentId: summary.id,
        displayName: attached.name,
        status: "linked",
        unlinkStep: null,
      };
    } else {
      const runnerId = attached.runnerId ? RunnerIdSchema.parse(attached.runnerId) : null;
      const status = initialLocalExecutionStatus(
        summary.id,
        runnerId ? "active" : "none",
        runnerId,
      );
      localExecutions.set(
        summary.id,
        runnerId
          ? DesktopLocalExecutionStatusSchema.parse({
              ...status,
              runner: {
                detail: "This Mac is one of your devices.",
                enrolled: true,
                environmentId: null,
                runnerId,
                state: "running",
              },
            })
          : status,
      );
    }
  }

  const passwordsListeners = new Set<(status: DesktopPasswordsStatus) => void>();
  const permissionListeners = new Set<(state: DesktopDevicePermissions) => void>();
  const previewPermissions: DevicePermissionsMap = {
    accessibility: "denied",
    "full-disk-access": "denied",
    "screen-recording": "granted",
  };
  const passwords = previewPasswordsStatus(search);

  const localExecutionListeners = new Set<(status: DesktopLocalExecutionStatus) => void>();
  const socketListeners = new Set<(event: DesktopHostWebSocketEvent) => void>();
  const accessListeners = new Set<(snapshot: DeploymentAccessSnapshot) => void>();
  let accessRevision = 0;
  let personalGeneration = 0;

  function updateLocalExecution(status: DesktopLocalExecutionStatus): void {
    localExecutions.set(status.deploymentId, status);
    for (const listener of localExecutionListeners) listener(status);
  }

  const mainComputer = () => {
    const signedIn = accountAuth.account.status === "signed-in";
    const here =
      previewHere === "unlinked" || previewHere === "other-account" || previewHere === "parked"
        ? previewHere === "parked" && signedIn
          ? "main"
          : previewHere
        : personal.deploymentId !== null
          ? personalAccountLink.status === "linked"
            ? "main"
            : "unlinked"
          : "none";
    const first = signedIn
      ? selection.deployments.find(({ id }) => accountDeploymentIds.has(id))
      : undefined;
    return {
      accountKnown: signedIn,
      elsewhere: here === "main" || !first ? null : { deploymentId: first.id, name: first.name },
      here,
      hereName: here === "none" ? null : "Tim’s MacBook Pro",
      online: !previewOffline,
    };
  };
  const accessSnapshot = () =>
    DeploymentAccessSnapshotSchema.parse({
      mainComputer: mainComputer(),
      account: {
        available: accountAuth.account.available,
        ...(accountAuth.account.detail ? { detail: accountAuth.account.detail } : {}),
        ...(accountAuth.account.identity?.email
          ? { email: accountAuth.account.identity.email }
          : {}),
        ...(accountAuth.account.identity
          ? {
              issuer: accountAuth.account.identity.issuer,
              subject: accountAuth.account.identity.subject,
            }
          : {}),
        status: accountAuth.account.status,
      },
      deployments: selection.deployments.map((candidate) => {
        const selected = candidate.id === selection.selectedDeploymentId;
        const status =
          selected && hostAuth.deploymentId === candidate.id
            ? hostAuth.status === "signed-in"
              ? "connected"
              : hostAuth.status === "authorizing"
                ? "authorizing"
                : hostAuth.status === "error"
                  ? "offline"
                  : "needs-sign-in"
            : candidate.onThisComputer && personal.state !== "ready"
              ? personal.state === "starting"
                ? "connecting"
                : "offline"
              : selected
                ? "connected"
                : "idle";
        return {
          ...candidate,
          availableActions: selected
            ? status === "connecting"
              ? (["cancel"] as const)
              : status === "authorizing"
                ? (["retry", "cancel"] as const)
                : status === "connected"
                  ? ([] as const)
                  : (["retry"] as const)
            : (["select"] as const),
          failure:
            status === "offline"
              ? {
                  code: "preview-host-offline",
                  detail: "This computer is not running Opensteer.",
                  retryable: true,
                }
              : status === "needs-sign-in"
                ? {
                    code: "host-sign-in-required",
                    detail: "Sign in to this Opensteer to continue.",
                    retryable: true,
                  }
                : null,
          source: candidate.onThisComputer
            ? "this-device"
            : accountDeploymentIds.has(candidate.id)
              ? "account"
              : "manual",
          status,
          statusInfo:
            previewAsleep && accountDeploymentIds.has(candidate.id)
              ? ({
                  reason: `${candidate.name} is asleep, or Opensteer isn’t open on it. Wake it up and open Opensteer, then check again.`,
                  status: "offline",
                } as const)
              : candidate.onThisComputer && personal.state !== "ready"
                ? personal.state === "starting"
                  ? ({ reason: null, status: "starting" } as const)
                  : ({
                      reason: "This computer is not running Opensteer.",
                      status: "offline",
                    } as const)
                : ({ reason: null, status: "ready" } as const),
        };
      }),
      personalAccountLink,
      personalSetup: personal,
      revision: accessRevision,
      selectedDeploymentId: selection.selectedDeploymentId,
    });
  const emitAccess = () => {
    accessRevision += 1;
    emit(accessListeners, accessSnapshot());
  };
  const emitAuth = () => {
    emitAccess();
  };
  const emitPersonal = () => {
    emitAccess();
  };
  const emitSelection = () => {
    emitAccess();
  };
  const emitSocket = (event: DesktopHostWebSocketEvent) => emit(socketListeners, event);
  const schedule = (phase: number, action: () => void) => {
    globalThis.setTimeout(action, transitionDelayMs * phase);
  };

  function updateAuthAccount(
    status: DesktopAccountAuthState["account"]["status"],
    detail: string | null,
  ) {
    const identity =
      status === "signed-out" || status === "error"
        ? null
        : status === "signed-in"
          ? (accountAuth.account.identity ?? previewAccountIdentity())
          : accountAuth.account.identity;
    accountAuth = DesktopAccountAuthStateSchema.parse({
      ...accountAuth,
      account: { available: true, detail, identity, status },
    });
    emitAuth();
  }

  function selectHost(deployment: DesktopDeploymentSummary, status?: "signed-in" | "signed-out") {
    hostAuth = {
      deploymentId: deployment.id,
      status: status ?? (signedInDeployments.has(deployment.id) ? "signed-in" : "signed-out"),
    };
    emitAuth();
  }

  function upsertAndSelect(deployment: DesktopDeploymentSummary) {
    const deployments = selection.deployments.filter(({ id }) => id !== deployment.id);
    selection = DesktopDeploymentSelectionSchema.parse({
      deployments: [...deployments, deployment],
      revision: selection.revision + 1,
      schemaVersion: 1,
      selectedDeploymentId: deployment.id,
    });
    emitSelection();
    selectHost(deployment);
  }

  function listAccountDeployments() {
    if (accountDeploymentIds.size > 0 || accountListing.length === 0) return;
    const listed = accountListing.map((name, index) => {
      const id = createId("deployment");
      accountDeploymentIds.add(id);
      return deployment({
        id,
        kind: "personal",
        name,
        onThisComputer: false,
        origin: `https://${["home", "studio"][index] ?? "home"}.connect.opensteer.invalid`,
      });
    });
    selection = DesktopDeploymentSelectionSchema.parse({
      ...selection,
      deployments: [...selection.deployments, ...listed],
      revision: selection.revision + 1,
    });
  }

  const bridge = {
    clipboard: { writeText: async (text: string) => navigator.clipboard.writeText(text) },
    // Another account's Opensteer, removed as the app does it: five entries moved aside. The app
    // restarts once it is done; the preview forgets that Opensteer and stays open.
    personalDataReset: {
      oldData: async () => null,
      prepareErase: async () => {
        const root = "~/Library/Application Support/Opensteer";
        const id = "2026-12-16T10-00-00Z";
        return {
          kind: "old-data" as const,
          deploymentId: DeploymentIdSchema.parse("dep_00000000-0000-4000-8000-000000000009"),
          entries: [
            `${root}/deployments/other`,
            `${root}/browser-profiles/other`,
            `${root}/deployments.v1.json`,
            `${root}/native-auth.v1.json`,
            `${root}/personal-deployment.v1.json`,
          ].map((source) => ({ source, destination: `${source}.set-aside-${id}` })),
        };
      },
      cancelErase: async () => undefined,
      startFresh: async () => {
        previewHere = null;
        emitAccess();
      },
    },
    downloads: desktopPreviewDownloads(),
    onPersonalTabCommand: () => () => undefined,
    getLocalVisibility: async () => true,
    onLocalVisibilityChanged: () => () => undefined,

    // The preview carries no Agent Phone app and no USB phone to choose.
    readAgentPhoneArtifact: async () => null,
    onUsbDeviceChoice: () => () => undefined,
    chooseUsbDevice: async () => undefined,

    addDirect: async (input) => {
      const parsed = DesktopAddDirectRouteInputSchema.parse(input);
      const target = deploymentById(selection, parsed.deploymentId);
      assertDeviceSessionAllowed(localExecutionFor({ deploymentId: target.id }).membership);
      const routes = [
        ...target.routes
          .filter(({ origin }) => origin !== parsed.origin)
          .map((route) => ({ ...route, selected: false })),
        { kind: "direct" as const, origin: parsed.origin, selected: true },
      ];
      replaceDeployment({ ...target, activeOrigin: parsed.origin, routes });
    },

    cancel: async () => {
      // Cancel ends a sign-in waiting on the browser, as the app's own does.
      if (accountAuth.account.status === "authorizing") updateAuthAccount("signed-out", null);
      emitAccess();
    },

    reauthorize: async () => {
      updateAuthAccount("authorizing", "Complete authorization in your browser.");
      schedule(1, () => {
        updateAuthAccount("signed-in", null);
      });
    },

    signIn: async () => {
      updateAuthAccount("authorizing", "Complete authorization in your browser.");
      schedule(1, () => {
        if (accountAuth.account.status !== "authorizing") return;
        listAccountDeployments();
        updateAuthAccount("signed-in", null);
      });
    },

    // The browser the preview pretends to open: opening it again changes nothing, and its link is
    // the account's sign-in page.
    reopenSignIn: async () => undefined,
    signInLink: async () => ({
      url:
        accountAuth.account.status === "authorizing"
          ? "https://account.opensteer.test/sign-in"
          : null,
    }),

    // The simulated route reads the page's own Request, abort signal included.
    cancelHostRequest: async () => undefined,
    closeHostWebSocket: async (input) => {
      const path = socketPaths.get(input.connectionId);
      if (!path) return;
      socketPaths.delete(input.connectionId);
      emitSocket({
        code: input.code ?? 1_000,
        connectionId: input.connectionId,
        reason: input.reason ?? "",
        type: "close",
      });
    },

    connectPrivate: async (input) => {
      emitAccess();
      const parsed = DesktopConnectPrivateDeploymentInputSchema.parse(input);
      const connected = deployment({
        id: privateDeploymentId,
        kind: "self-hosted",
        name: new URL(parsed.origin).host,
        onThisComputer: false,
        origin: parsed.origin,
      });
      upsertAndSelect(connected);
      emitAccess();
    },

    getDeploymentAccessSnapshot: async () => accessSnapshot(),
    getLocalExecutionStatus: async (input) => localExecutionFor(input),

    addThisMac: async (input: { readonly deploymentId: string }) => {
      if (previewOtherCompany)
        throw desktopRefusal(
          "This computer belongs to the company at opensteer.acme.example, so it can only use an Opensteer that joined it.",
          true,
        );
      if (previewAsleep) return { opened: false };
      selection = DesktopDeploymentSelectionSchema.parse({
        ...selection,
        revision: selection.revision + 1,
        selectedDeploymentId: input.deploymentId,
      });
      const chosen = selection.deployments.find(({ id }) => id === input.deploymentId);
      if (chosen) selectHost(chosen, "signed-in");
      emitAccess();
      return { opened: true };
    },

    linkPersonal: async () => {
      if (personal.deploymentId === null)
        throw new Error("Set up This Computer before linking it.");
      updateAuthAccount("signed-in", null);
      personalAccountLink = {
        account: { issuer: "https://account.opensteer.test", subject: "preview-account" },
        deploymentId: personal.deploymentId,
        displayName: "Mac mini",
        status: "linked",
        unlinkStep: null,
      };
      emitAccess();
    },

    onDeploymentAccessSnapshotChanged: (listener) => subscribe(accessListeners, listener),
    onHostWebSocketEvent: (listener) => subscribe(socketListeners, listener),
    onLocalExecutionStatusChanged: (listener) => subscribe(localExecutionListeners, listener),
    onNotificationActivated: () => () => undefined,
    getNotificationSupport: async () => ({ supported: false }),
    showNotification: async () => ({ status: "unsupported" }),
    testNotification: async () => ({ outcome: "unsupported" }),
    openNotificationSettings: async () => undefined,
    recheckLocalEngines: async () => undefined,
    tailscaleStatus: async () => ({ state: "not-installed" }),
    tailscaleShare: async () => ({
      message: "Install Tailscale on this computer, then try again.",
      ok: false,
      reason: "not-installed",
    }),
    setBadgeCount: async () => undefined,

    openExternalUrl: async () => ({ opened: true }),
    listInstalledBrowsers: async () => ({ browsers: [] }),
    prepareIntegrationAuthorizationReturn: async () => ({ port: null }),
    openIntegrationAuthorization: async () => ({ opened: true }),
    onIntegrationAuthorizationReturn: () => () => undefined,
    finishIntegrationAuthorization: async () => undefined,

    openHostWebSocket: async (input) => {
      const parsed = DesktopOpenHostWebSocketInputSchema.parse(input);
      if (hostAuth.status !== "signed-in") {
        throw new Error("The onboarding preview Host is not signed in.");
      }
      socketOrdinal += 1;
      const connectionId = `desktop_host_socket_00000000-0000-4000-8000-${String(
        socketOrdinal,
      ).padStart(12, "0")}`;
      socketPaths.set(connectionId, parsed.path);
      queueMicrotask(() => emitSocket({ connectionId, type: "open" }));
      return { connectionId };
    },

    // A Mac with Screen Recording already on, whose Turn on answers itself after a moment.
    devicePermissions: async () => ({ permissions: { ...previewPermissions } }),
    onDevicePermissionsChanged: (listener) => subscribe(permissionListeners, listener),
    turnOnPermissions: async ({ permissions }) => {
      setTimeout(() => {
        for (const key of permissions) previewPermissions[key] = "granted";
        for (const listener of permissionListeners)
          listener({ permissions: { ...previewPermissions } });
      }, 900);
    },
    permissionGuide: async () => previewGuide(search),
    onPermissionGuideChanged: () => () => undefined,
    permissionGuideStartDrag: async () => undefined,
    permissionGuideClose: async () => undefined,
    permissionGuideFit: async () => undefined,
    computerUseLockedUseStatus: async () => ({
      state: "unavailable" as const,
      detail: "Locked Use is available only in the installed macOS app.",
    }),
    computerUseLockedUseSet: async () => ({
      state: "unavailable" as const,
      detail: "Locked Use is available only in the installed macOS app.",
    }),

    // Opensteer Passwords, set up and on, or the state `&passwords=` names;
    // a sign-in card on this Mac
    // starts where `&card=` says, and Allow and Only this time
    // move it on as Electron main would.
    onPasswordsStatusChanged: (listener) => subscribe(passwordsListeners, listener),
    passwordsOpen: async () => undefined,
    passwordsStatus: async () => passwords,

    // The onboarding preview has no file dialog to open.
    pickFolder: async () => null,

    select: async (input) => {
      const parsed = DesktopSelectDeploymentInputSchema.parse(input);
      const target = deploymentById(selection, parsed.deploymentId);
      assertDeviceSessionAllowed(localExecutionFor({ deploymentId: target.id }).membership);
      selection = DesktopDeploymentSelectionSchema.parse({
        ...selection,
        deployments: selection.deployments.map((candidate) =>
          candidate.id === target.id ? { ...candidate, lastUsedAt: previewDate } : candidate,
        ),
        revision: selection.revision + 1,
        selectedDeploymentId: target.id,
      });
      emitSelection();
      selectHost(target, signedInDeployments.has(target.id) ? "signed-in" : "signed-out");
      if (!signedInDeployments.has(target.id)) {
        hostAuth = { deploymentId: target.id, status: "authorizing" };
        emitAuth();
        schedule(1, () => {
          if (hostAuth.deploymentId !== target.id) return;
          signedInDeployments.add(target.id);
          hostAuth = { deploymentId: target.id, status: "signed-in" };
          emitAuth();
        });
      }
    },

    sendHostWebSocket: async (input) => {
      if (!socketPaths.has(input.connectionId) || input.type !== "text") return;
      let frame: unknown;
      try {
        frame = JSON.parse(input.data);
      } catch {
        return;
      }
      const parsed = ScopedClientMessageSchema.safeParse(frame);
      const selected = selectedDeployment(selection);
      if (!parsed.success || !selected) return;
      const message = parsed.data;
      const emit = (data: ScopedHostMessage | { type: "host.pong"; nonce: string }) =>
        emitSocket({ connectionId: input.connectionId, data: JSON.stringify(data), type: "text" });
      if (message.type === "client.ping") {
        emit({ type: "host.pong", nonce: message.nonce });
        return;
      }
      const writesShell =
        message.type === "client.attach" ||
        (message.type === "client.subscribe" && message.scope.kind === "shell");
      if (!writesShell && message.type !== "client.resources.watch") return;
      const data = previewHostData(selected);
      if (writesShell) {
        const address = {
          subscriptionId: "shell" as const,
          generation: message.generation,
          scope: { kind: "shell" as const },
          throughSequence: "0",
        };
        emit({ ...address, type: "host.snapshot", snapshot: data.shell });
        emit({ ...address, type: "host.synchronized" });
      }
      // Every preview resource is fixed at revision "0".
      if (message.type !== "client.attach" && message.type !== "client.resources.watch") return;
      // The answer to an attach or watch is always sent, marked, even when nothing moved.
      const revisions = Object.fromEntries(
        message.interests.flatMap((kind) => (message.installed[kind] === "0" ? [] : [[kind, "0"]])),
      );
      emit({
        type: "host.resource",
        subscriptionId: "shell",
        generation: message.generation,
        revisions,
        reply: true,
      });
    },

    signOut: async () => {
      // Signing out where the account's Opensteer runs stops it here and keeps it for that
      // account, as desktop main parks it; signing in with it again picks it up.
      if (mainComputer().here === "main") previewHere = "parked";
      // Account sign-out leaves every Account-sourced Opensteer this Mac joined.
      for (const id of accountDeploymentIds) {
        const status = localExecutions.get(id);
        if (status?.membership?.state === "active")
          void bridge.leaveDeployment({ deploymentId: status.deploymentId });
      }
      selection = DesktopDeploymentSelectionSchema.parse({
        ...selection,
        deployments: selection.deployments.filter(({ id }) => !accountDeploymentIds.has(id)),
        revision: selection.revision + 1,
        selectedDeploymentId:
          selection.selectedDeploymentId && accountDeploymentIds.has(selection.selectedDeploymentId)
            ? null
            : selection.selectedDeploymentId,
      });
      accountDeploymentIds.clear();
      updateAuthAccount("signed-out", null);
    },

    unlinkPersonal: async () => {
      personalAccountLink = {
        account: null,
        deploymentId: personal.deploymentId,
        displayName: personal.deploymentId ? "Mac mini" : null,
        status: personal.deploymentId ? "unlinked" : "unavailable",
        unlinkStep: null,
      };
      emitAccess();
    },

    retryDeviceConnection: async (input) => {
      const current = localExecutionFor(input);
      if (current.membership?.sessionState === "confirming") {
        await options.confirmDevice?.(current.deploymentId);
        return;
      }
      if (
        current.membership?.state === "active" &&
        current.membership.runnerId &&
        current.membership.sessionState === "bind-failed" &&
        options.host
      ) {
        const runnerId = current.membership.runnerId;
        try {
          const listed = await options.host["sessions.list"]({});
          if (!listed.ok) throw new Error(listed.error.message);
          const session = listed.data.sessions.find((candidate) => candidate.current);
          if (!session) throw new Error("This Mac is not signed in to this Opensteer.");
          if (session.deviceId !== runnerId) {
            const bound = await options.host["commands.dispatch"]({
              type: "machine.session.bind",
              machineId: runnerId,
              idempotencyKey: `preview-bind:${session.id}`,
              proof: { issuedAt: new Date().toISOString(), signature: "p".repeat(86) },
            });
            if (!bound.ok) throw new Error(bound.error.message);
          }
          updateLocalExecution(
            DesktopLocalExecutionStatusSchema.parse({
              ...current,
              membership: {
                generation: current.membership.generation,
                runnerId,
                state: "active",
                enrolled: current.membership.enrolled,
                sessionState: "ready",
              },
            }),
          );
        } catch {
          updateLocalExecution(
            DesktopLocalExecutionStatusSchema.parse({
              ...current,
              membership: {
                generation: current.membership.generation,
                runnerId,
                state: "active",
                enrolled: current.membership.enrolled,
                sessionState: "bind-failed",
                sessionDetail: "Couldn’t confirm this Mac connected.",
              },
            }),
          );
        }
        return;
      }
      throw new Error("No membership confirmation is pending.");
    },
    leaveDeployment: async (input) => {
      const current = localExecutionFor(input);
      const leaving = DesktopLocalExecutionStatusSchema.parse({
        ...current,
        membership: {
          generation: (current.membership?.generation ?? 0) + 1,
          leaveUnconfirmed: true,
          runnerId: current.membership?.runnerId ?? null,
          state: "leaving",
        },
        runner: inertRunner("Signed out of this Opensteer."),
      });
      updateLocalExecution(leaving);
      if (hostAuth.deploymentId === leaving.deploymentId) {
        signedInDeployments.delete(leaving.deploymentId);
        hostAuth = { deploymentId: leaving.deploymentId, status: "signed-out" };
        emitAuth();
      }
      try {
        if (!options.leaveDevice)
          throw new Error("Removal is unconfirmed: the preview Host has not acknowledged it.");
        await options.leaveDevice(leaving.deploymentId);
        const latest = localExecutionFor(input);
        if (latest.membership?.state === "leaving")
          updateLocalExecution(
            DesktopLocalExecutionStatusSchema.parse({
              ...latest,
              membership: { ...latest.membership, leaveUnconfirmed: false, state: "removed" },
            }),
          );
      } catch (error) {
        updateLocalExecution({
          ...localExecutionFor(input),
          runner: inertRunner(
            `Signed out here. Removal from the Host is unconfirmed. ${error instanceof Error ? error.message : ""}`,
          ),
        });
      }
    },
    prepareDeviceSetup: async (input) => {
      const parsed = DesktopStartLocalRunnerInputSchema.parse(input);
      if (parsed.enrollmentToken)
        throw new Error("Prepare this Mac before requesting its enrollment.");
      const status = localExecutionFor({ deploymentId: parsed.deploymentId });
      assertDeviceSessionAllowed(status.membership);
      const runnerId = status.membership?.runnerId ?? createId("runner");
      updateLocalExecution({
        ...status,
        membership: {
          generation: status.membership?.generation ?? 1,
          state: "active",
          runnerId,
          enrolled: status.runner.enrolled,
          sessionState: "ready",
        },
      });
      return { runnerId, publicKeyPem: "preview-device-public-key" };
    },
    accountSignOutPreview: async () =>
      [...localExecutions.values()]
        .filter(
          (status) =>
            accountDeploymentIds.has(status.deploymentId) &&
            (status.membership?.state === "active" || status.membership?.state === "waiting"),
        )
        .map((status) => ({
          deploymentId: status.deploymentId,
          name:
            selection.deployments.find(({ id }) => id === status.deploymentId)?.name ??
            "an Opensteer",
        })),
    setUpDevice: async (input) => {
      const parsed = DesktopStartLocalRunnerInputSchema.parse(input);
      const current = localExecutionFor({ deploymentId: parsed.deploymentId });
      if (current.membership?.state === "leaving")
        throw new Error("This Mac’s leave is still unconfirmed.");
      if (current.membership?.sessionState === "confirming")
        throw new Error("Waiting for this Mac to confirm it’s still a device.");
      if (!parsed.enrollmentToken) {
        const removed = current.membership?.state === "removed";
        const resumed = DesktopLocalExecutionStatusSchema.parse({
          ...current,
          membership: {
            generation: (current.membership?.generation ?? 0) + (removed ? 1 : 0),
            state: "active",
            runnerId: removed ? null : (current.membership?.runnerId ?? null),
            enrolled: removed ? false : current.runner.enrolled,
            sessionState: "ready",
          },
          ...(removed ? { runner: inertRunner("This Mac isn’t connected yet.") } : {}),
        });
        updateLocalExecution(resumed);
        return resumed;
      }
      assertDeviceSessionAllowed(current.membership);
      const runnerId = RunnerIdSchema.parse(
        options.connectRunner?.(parsed.enrollmentToken) ?? previewRunnerId,
      );
      let sessionState: "ready" | "bind-failed" = "ready";
      let sessionDetail: string | undefined;
      if (options.host) {
        try {
          const listed = await options.host["sessions.list"]({});
          if (!listed.ok) throw new Error(listed.error.message);
          const session = listed.data.sessions.find((candidate) => candidate.current);
          if (session && session.deviceId !== runnerId) {
            const bound = await options.host["commands.dispatch"]({
              type: "machine.session.bind",
              machineId: runnerId,
              idempotencyKey: `preview-bind:${session.id}`,
              proof: { issuedAt: new Date().toISOString(), signature: "p".repeat(86) },
            });
            if (!bound.ok) throw new Error(bound.error.message);
          }
        } catch {
          sessionState = "bind-failed";
          sessionDetail = "Couldn’t confirm this Mac connected.";
        }
      }
      const joined = DesktopLocalExecutionStatusSchema.parse({
        ...current,
        membership: {
          generation: (current.membership?.generation ?? 0) + 1,
          runnerId,
          state: "active",
          enrolled: true,
          sessionState,
          ...(sessionDetail ? { sessionDetail } : {}),
        },
        runner: {
          detail: "This Mac is one of your devices.",
          enrolled: true,
          environmentId: null,
          runnerId,
          state: "running",
        },
      });
      updateLocalExecution(joined);
      return joined;
    },
    createPersonalDeployment: async (input) => {
      const generation = ++personalGeneration;
      const name = input?.name ?? stoppedPersonalStatus().name ?? "Mac mini";
      // As the supervisor does: the Deployment has its id and name from the
      // first step, long before it is listed.
      personal = DesktopPersonalDeploymentStatusSchema.parse({
        ...stoppedPersonalStatus(),
        canStart: false,
        deploymentId: personalDeploymentId,
        name,
        state: "starting",
        step: "checking-computer",
      });
      emitPersonal();
      schedule(1, () => {
        if (generation !== personalGeneration) return;
        personal = DesktopPersonalDeploymentStatusSchema.parse({
          ...personal,
          components: {
            ...personal.components,
            postgresql: { state: "starting", version: null },
          },
          step: "preparing-database",
        });
        emitPersonal();
      });
      schedule(2, () => {
        if (generation !== personalGeneration) return;
        personal = DesktopPersonalDeploymentStatusSchema.parse({
          ...personal,
          components: {
            ...personal.components,
            host: { state: "starting", version: null },
            postgresql: { state: "ready", version: "18" },
          },
          step: "starting-host",
        });
        emitPersonal();
      });
      schedule(3, () => {
        if (generation !== personalGeneration) return;
        const created = deployment({
          id: personalDeploymentId,
          kind: "personal",
          name,
          onThisComputer: true,
          origin: previewPersonalOrigin,
        });
        signedInDeployments.add(created.id);
        upsertAndSelect(created);
        personal = DesktopPersonalDeploymentStatusSchema.parse({
          ...personal,
          components: {
            ...personal.components,
            browser: { state: "starting", version: null },
            host: { state: "ready", version: "preview" },
          },
          state: "ready",
          environmentId: previewEnvironmentId,
          step: "connecting-computer",
        });
        emitPersonal();
        selectHost(created, "signed-in");
      });
      schedule(4, () => {
        if (generation !== personalGeneration) return;
        personal = DesktopPersonalDeploymentStatusSchema.parse({
          ...personal,
          components: {
            ...personal.components,
            runner: { state: "starting", version: null },
          },
          environmentId: previewEnvironmentId,
          step: "starting-local-agents",
        });
        emitPersonal();
      });
      schedule(5, () => {
        if (generation !== personalGeneration) return;
        personal = DesktopPersonalDeploymentStatusSchema.parse({
          ...personal,
          components: {
            ...personal.components,
            runner: { state: "ready", version: "preview" },
          },
          step: "preparing-agent-home",
        });
        emitPersonal();
      });
      schedule(6, () => {
        if (generation !== personalGeneration) return;
        personal = DesktopPersonalDeploymentStatusSchema.parse({
          ...personal,
          components: {
            browser: { state: "ready", version: null },
            host: { state: "ready", version: "preview" },
            messaging: { state: "ready", version: null },
            postgresql: { state: "ready", version: "18" },
            runner: { state: "ready", version: "preview" },
          },
          deploymentId: personalDeploymentId,
          environmentId: previewEnvironmentId,
          state: "ready",
          step: "ready",
        });
        // Set up while signed in, it is the account's own Opensteer, as desktop main creates it.
        const signedIn = accountAuth.account.status === "signed-in";
        personalAccountLink = {
          account: signedIn
            ? { issuer: "https://account.opensteer.test", subject: "preview-account" }
            : null,
          deploymentId: personalDeploymentId,
          displayName: name,
          status: signedIn ? "linked" : "unlinked",
          unlinkStep: null,
        };
        emitPersonal();
      });
    },

    // Every place the preview lists is on this computer or answers at once.
    checkDeployments: async () => {
      emitAccess();
    },

    refreshDirectory: async () => {
      if (accountAuth.account.status !== "signed-in") {
        throw new Error("Sign in to Opensteer before refreshing your list.");
      }
      emitSelection();
    },

    retry: async () => {
      if (selection.selectedDeploymentId) {
        await bridge.select({ deploymentId: selection.selectedDeploymentId });
      }
    },
  } satisfies OpensteerDesktopBridge;

  function replaceDeployment(next: DesktopDeploymentSummary) {
    selection = DesktopDeploymentSelectionSchema.parse({
      ...selection,
      deployments: selection.deployments.map((candidate) =>
        candidate.id === next.id ? next : candidate,
      ),
      revision: selection.revision + 1,
    });
    emitSelection();
  }

  /** What main's Host route would answer, for the onboarding Host this preview simulates. */
  async function hostRoute(request: Request): Promise<Response> {
    const route = parseDesktopHostRoute(request.url);
    if (!route) return new Response(null, { status: 404 });
    const url = new URL(route.path, previewRequestBase);
    const path = url.pathname;
    // The summaries main lets the chooser read from an Opensteer it hasn't opened.
    const summaryOf =
      request.method === "POST"
        ? selection.deployments.find(({ id }) => id === route.deploymentId)
        : undefined;
    if (summaryOf && accountDeploymentIds.has(summaryOf.id)) {
      if (path === "/v1/rpc/attention.get")
        return Response.json(
          {
            data: {
              homeName: previewHomeNames[summaryOf.name] ?? null,
            },
            ok: true,
          },
          { status: 200 },
        );
    }
    const selected = selectedDeployment(selection);
    if (!selected || hostAuth.deploymentId !== selected.id || hostAuth.status !== "signed-in") {
      return Response.json(
        {
          error: {
            code: "unauthorized",
            message: "The onboarding preview Host is not signed in.",
            retryable: false,
          },
          ok: false,
        },
        { status: 401 },
      );
    }
    if (request.method === hostApi[shellMember].method && path === `/v1/rpc/${shellMember}`) {
      return Response.json({
        ok: true,
        data: hostApi[shellMember].success.parse(previewHostData(selected).shell),
      });
    }
    if (request.method === hostApi[resourceMember].method && path === `/v1/rpc/${resourceMember}`) {
      const { kind } = hostApi[resourceMember].payload.parse(
        JSON.parse(url.searchParams.get("input") ?? "{}"),
      );
      return Response.json({
        ok: true,
        data: hostApi[resourceMember].success.parse(previewHostData(selected).resource(kind)),
      });
    }
    return Response.json(
      {
        error: {
          code: "not_found",
          message: "This development simulator covers Desktop onboarding, not Host mutations.",
          retryable: false,
        },
        ok: false,
      },
      { status: 501 },
    );
  }

  return Object.assign(bridge, { hostRoute });
}

function previewPasswordsStatus(search: string): DesktopPasswordsStatus {
  const variant = new URLSearchParams(search).get("passwords");
  switch (variant) {
    case "unsupported":
      return { availability: "unsupported", reason: "hardware" };
    case "unavailable":
      return {
        availability: "unavailable",
        message: "Opensteer Passwords isn’t responding. Quit and reopen Opensteer.",
      };
    case "not-set-up":
    case "needs-reset":
      return {
        availability: "available",
        broker: { agentSignIns: "off", personFill: "off", personSave: "off", vault: variant },
        development: false,
      };
    default:
      return {
        availability: "available",
        broker: { agentSignIns: "on", personFill: "on", personSave: "on", vault: "ready" },
        development: variant === "development",
      };
  }
}

/** A saved login as the preview's Mac offers it, ids numbered from `n`. */
function previewAccount(
  n: number,
  input: Partial<PasswordSignInAccount> & { readonly username: string },
): PasswordSignInAccount {
  return {
    host: "github.com",
    id: `0192f4a1-8888-4000-8000-${String(n).padStart(12, "0")}`,
    label: null,
    onPage: true,
    revision: 3,
    updatedAt: "2026-06-15T12:00:00.000Z",
    ...input,
  };
}

/** Two saved GitHub accounts, the second with a label and a long username. */
const previewSignInAccounts = [
  previewAccount(1, { username: "alex@example.com" }),
  previewAccount(2, {
    label: "Work",
    revision: 7,
    username: "alex.demo+platform-operations@corporate-example-holdings.com",
  }),
] as const;

/**
 * Twelve saved amazon.com logins as the broker sends them while the agent is
 * on www.amazon.com: one exact copy folded away, the page's accounts first,
 * then the AWS consoles by host, username and newest.
 */
const previewAmazonAccounts: readonly PasswordSignInAccount[] = [
  ...[
    "jordan3696@example.com",
    "morgan@example.com",
    "alex@company.example",
    "alex901@example.com",
  ].map((username, index) => previewAccount(100 + index, { host: "www.amazon.com", username })),
  ...(
    [
      ["portal.aws.amazon.com", "alex@example.com", "2025-08-10"],
      ["signin.aws.amazon.com", "alex@company.example", "2025-12-01"],
      ["signin.aws.amazon.com", "alex@example.com", "2026-03-14"],
      ["signin.aws.amazon.com", "alex@example.com", "2025-11-02"],
      ["signin.aws.amazon.com", "alex@example.com", "2025-06-20"],
      ["signin.aws.amazon.com", "alex@example.com", "2024-09-08"],
      ["us-east-1.signin.aws.amazon.com", "alex@example.com", "2025-02-17"],
    ] as const
  ).map(([host, username, day], index) =>
    previewAccount(110 + index, {
      host,
      onPage: false,
      updatedAt: `${day}T12:00:00.000Z`,
      username,
    }),
  ),
];

/** Forty logins for a team's GitHub: thirty on the page, ten on two other hosts. */
const previewManyAccounts: readonly PasswordSignInAccount[] = Array.from(
  { length: 40 },
  (_, index) => {
    const onPage = index < 30;
    const host = onPage ? "github.com" : index < 36 ? "gist.github.com" : "docs.github.com";
    const number = String(index + 1).padStart(2, "0");
    return previewAccount(200 + index, {
      host,
      onPage,
      username: index % 7 === 3 ? `release-bot-${number}` : `qa-${number}@example-team.dev`,
    });
  },
);

/** The same username saved three times on one host, and twice with labels. */
const previewDuplicateAccounts: readonly PasswordSignInAccount[] = [
  previewAccount(300, { updatedAt: "2026-09-02T12:00:00.000Z", username: "alex@example.com" }),
  previewAccount(301, { updatedAt: "2026-02-11T12:00:00.000Z", username: "alex@example.com" }),
  previewAccount(302, { updatedAt: "2026-02-03T12:00:00.000Z", username: "alex@example.com" }),
  previewAccount(303, { label: "Personal", username: "jo@example.com" }),
  previewAccount(304, { label: "Work", username: "jo@example.com" }),
];

/** Usernames and a label far wider than the card. */
const previewLongAccounts: readonly PasswordSignInAccount[] = [
  previewAccount(400, {
    username:
      "alex.demo+platform-operations-and-finance-reconciliation@corporate-example-holdings.com",
  }),
  previewAccount(401, {
    label:
      "Shared operations account used by the finance and reconciliation team in the Seoul office",
    username: "finance-reconciliation-shared-mailbox@corporate-example-holdings.com",
  }),
  previewAccount(402, { username: "a".repeat(64) }),
  previewAccount(403, { username: "alex@example.com" }),
];

/**
 * A sign-in card's stage, as `&card=` names it: `approval` (default, two
 * accounts), `approval-one`, `approval-none`, `approval-amazon` (the twelve
 * amazon.com logins), `approval-off-page` (the same with the agent on none of
 * their pages), `approval-many` (forty), `approval-duplicates`,
 * `approval-long`, `authorized` or `gone`.
 */
export function previewPasswordsSignInCard(search: string): PasswordSignInCard {
  const site = "https://github.com";
  const approval = (
    accounts: readonly PasswordSignInAccount[],
    _on = site,
  ): PasswordSignInCard => ({ accounts: [...accounts], permissionVersion: 6, stage: "approval" });
  switch (new URLSearchParams(search).get("card")) {
    case "approval-one":
      return approval([previewSignInAccounts[0]]);
    case "approval-none":
      return approval([]);
    case "approval-amazon":
      return approval(previewAmazonAccounts, "https://amazon.com");
    case "approval-off-page":
      return approval(
        // The broker's order with no account on the page: by host, then username.
        [...previewAmazonAccounts.slice(4), ...previewAmazonAccounts.slice(0, 4)].map(
          (account) => ({ ...account, onPage: false }),
        ),
        "https://amazon.com",
      );
    case "approval-many":
      return approval(previewManyAccounts);
    case "approval-duplicates":
      return approval(previewDuplicateAccounts);
    case "approval-long":
      return approval(previewLongAccounts);
    case "authorized":
      return { stage: "authorized" };
    case "gone":
      return { stage: "gone" };
    default:
      return approval(previewSignInAccounts);
  }
}

function deployment(input: {
  readonly id: ReturnType<typeof createId<"deployment">>;
  readonly kind: "personal" | "self-hosted";
  readonly name: string;
  readonly onThisComputer: boolean;
  readonly origin: string;
}): DesktopDeploymentSummary {
  return DesktopDeploymentSummarySchema.parse({
    activeOrigin: input.origin,
    canonicalOrigin: input.origin,
    id: input.id,
    kind: input.kind,
    lastUsedAt: previewDate,
    name: input.name,
    access: input.onThisComputer ? "owner" : "native",
    onThisComputer: input.onThisComputer,
    routes: [{ kind: "canonical", origin: input.origin, selected: true }],
  });
}

function deploymentById(
  selection: DesktopDeploymentSelection,
  deploymentId: string,
): DesktopDeploymentSummary {
  const target = selection.deployments.find(({ id }) => id === deploymentId);
  if (!target) throw new Error("Cannot select a deployment that is not in this app’s catalog.");
  return target;
}

function selectedDeployment(
  selection: DesktopDeploymentSelection,
): DesktopDeploymentSummary | undefined {
  return selection.deployments.find(({ id }) => id === selection.selectedDeploymentId);
}

function stoppedPersonalStatus(): DesktopPersonalDeploymentStatus {
  return DesktopPersonalDeploymentStatusSchema.parse({
    canStart: true,
    components: {
      browser: { state: "stopped", version: null },
      host: { state: "stopped", version: null },
      messaging: { state: "stopped", version: null },
      postgresql: { state: "stopped", version: null },
      runner: { state: "stopped", version: null },
    },
    deploymentId: null,
    environmentId: null,
    issue: null,
    name: "Mac mini",
    schemaVersion: 1,
    state: "stopped",
    step: null,
  });
}

function initialLocalExecutionStatus(
  deploymentId: DesktopLocalExecutionStatus["deploymentId"],
  membership: "none" | "active" | "removed" = "none",
  runnerId: DesktopLocalExecutionStatus["runner"]["runnerId"] = null,
): DesktopLocalExecutionStatus {
  return DesktopLocalExecutionStatusSchema.parse({
    membership: {
      generation: 0,
      runnerId,
      state: membership,
      enrolled: runnerId !== null,
      sessionState: "ready",
    },
    available: true,
    computerName: "Preview MacBook",
    deploymentId,
    platform: "macos",
    runner: {
      detail: "This Mac isn’t connected yet.",
      enrolled: false,
      environmentId: null,
      runnerId: null,
      state: "disabled",
    },
    schemaVersion: 5,
  });
}

function inertRunner(detail: string): DesktopLocalExecutionStatus["runner"] {
  return { detail, enrolled: false, environmentId: null, runnerId: null, state: "disabled" };
}

/** The computer each listed Opensteer runs on, as its own Home names it. */
const previewHomeNames: Readonly<Record<string, string>> = {
  "Alex’s Mac mini": "Alex’s Mac mini",
  "Studio MacBook Pro": "Studio MacBook Pro",
};

/**
 * One account, one Opensteer. `several` is an account from before that: two that can still be
 * opened. A third that only its own computer can open is what desktop main leaves out, so the
 * preview never lists one either.
 */
function previewAccountListing(value: string | null): readonly string[] {
  if (value === "one") return ["Alex’s Mac mini"];
  if (value === "several") return ["Alex’s Mac mini", "Studio MacBook Pro"];
  return [];
}

function signedOutAccountAuth(): DesktopAccountAuthState {
  return DesktopAccountAuthStateSchema.parse({
    account: { available: true, detail: null, identity: null, status: "signed-out" },
    schemaVersion: 2,
  });
}

function previewAccountIdentity() {
  return {
    email: "preview@opensteer.invalid",
    issuer: "https://accounts.opensteer.invalid",
    subject: "acct_00000000-0000-4000-8000-000000000001",
  };
}

function subscribe<Value>(
  listeners: Set<(value: Value) => void>,
  listener: (value: Value) => void,
) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit<Value>(listeners: ReadonlySet<(value: Value) => void>, value: Value) {
  for (const listener of listeners) listener(value);
}

export interface DesktopPreviewDownloads extends DesktopDownloadsBridge {
  readonly actions: {
    readonly action: "open" | "show" | "cancel";
    readonly target: { readonly id: string };
  }[];
  scriptDownload(download: DesktopDownload): void;
  scriptActionResult(
    action: "open" | "show" | "cancel",
    id: string,
    status: DesktopDownloadActionResult["status"],
  ): void;
}

/** Scripted downloads use the same id-only actions and lifetime bounds as Electron main. */
export function desktopPreviewDownloads(
  initial: readonly DesktopDownload[] = [],
): DesktopPreviewDownloads {
  let downloads: DesktopDownload[] = [];
  const listeners = new Set<(snapshot: DesktopDownloadsSnapshot) => void>();
  const actions: DesktopPreviewDownloads["actions"] = [];
  const results = new Map<string, DesktopDownloadActionResult["status"]>();
  const snapshot = (): DesktopDownloadsSnapshot => ({
    downloads: downloads.map((download) => ({ ...download })),
  });
  function scriptDownload(value: DesktopDownload) {
    let download = DesktopDownloadSchema.parse(value);
    const existing = downloads.find(({ id }) => id === download.id);
    if (
      download.state === "progressing" &&
      existing?.state !== "progressing" &&
      downloads.filter((item) => item.state === "progressing").length >= desktopDownloadsActiveLimit
    ) {
      download = { ...download, state: "failed" };
    }
    downloads = existing
      ? downloads.map((item) => (item.id === download.id ? download : item))
      : [download, ...downloads];
    let finished = 0;
    downloads = downloads.filter(
      (item) => item.state === "progressing" || ++finished <= desktopDownloadsFinishedLimit,
    );
    emit(listeners, snapshot());
  }
  for (const download of [...initial].reverse()) scriptDownload(download);
  async function act(
    action: "open" | "show" | "cancel",
    input: unknown,
  ): Promise<DesktopDownloadActionResult> {
    const target = DesktopDownloadTargetSchema.parse(input);
    actions.push({ action, target });
    const download = downloads.find(({ id }) => id === target.id);
    if (!download || download.state !== (action === "cancel" ? "progressing" : "completed"))
      return { status: "missing" };
    const status = results.get(`${action}:${target.id}`) ?? "done";
    if (status === "done" && action === "cancel")
      scriptDownload({ ...download, state: "cancelled" });
    return { status };
  }
  return {
    actions,
    get: async () => snapshot(),
    onChanged: (listener) => subscribe(listeners, listener),
    open: (input) => act("open", input),
    show: (input) => act("show", input),
    cancel: (input) => act("cancel", input),
    scriptDownload,
    scriptActionResult: (action, id, status) => {
      results.set(`${action}:${id}`, status);
    },
  };
}
