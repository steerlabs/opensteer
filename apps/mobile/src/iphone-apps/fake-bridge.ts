import type { MockHostClient } from "@opensteer/client/mock";
import { deviceFeaturePermission, type DevicePermissionState } from "@opensteer/core";
import type {
  IphoneAppsBridge,
  IphoneAppsConnection,
  IphoneAppsEnrollment,
  IphoneAppsErrorCode,
  IphoneAppsIssue,
  IphoneAppsSnapshot,
  IphoneFeature,
  IphonePairingTarget,
} from "../platform/iphone-apps-types.js";

export interface FakeIphoneApps {
  readonly bridge: IphoneAppsBridge;
  /** What iOS, the native executor and the Host would do on their own. */
  readonly device: FakeIphoneDevice;
}

export interface FakeIphoneDevice {
  /** Every bridge call that acts, in order; snapshot reads are not acts. */
  readonly calls: readonly string[];
  answerPermissionWith(
    feature: IphoneFeature,
    answer: DevicePermissionState | Promise<DevicePermissionState>,
  ): void;
  connect(): void;
  enrolledTo(input: {
    readonly connection?: IphoneAppsConnection;
    readonly deploymentId: string;
    readonly hostUrl?: string;
    readonly name: string;
  }): void;
  lastRetarget(): IphonePairingTarget | null;

  mintKey(): string | null;
  onEnroll(listener: () => void): void;

  outdateWebView(): void;
  raise(issue: IphoneAppsIssue, message?: string): void;
  reconnect(): void;

  removedByHost(): void;
  runnerId(): string;
  /** What iPhone Settings says now, as the app hears when it comes back. */
  setPermission(feature: IphoneFeature, state: DevicePermissionState): void;
}

const iphoneFeatures: readonly IphoneFeature[] = [
  "photos",
  "location",
  "calendar",
  "contacts",
  "reminders",
];
export function createFakeIphoneApps(
  options: {
    /** Connects as soon as an enrollment is stored, as a reachable Host would let it. */
    readonly autoConnect?: boolean;
    readonly deviceName?: string;
    /** Mock mode: the in-memory Host for a Deployment, which this phone joins and answers. */
    readonly host?: (deploymentId: string) => MockHostClient | null;
    /** What the phone has of its own to share; an Android phone has nothing. */
    readonly offers?: readonly IphoneFeature[];
    /** False for a phone whose browser did not qualify, which then advertises none. */
    readonly browser?: boolean;
    /** Removal leaves its browser profiles to erase at the next launch, as Android's WebView must. */
    readonly erasesOnRestart?: boolean;
    readonly platform?: "android" | "ios";
    /** Mock mode: what becomes of the phone once it has joined its Host. */
    readonly scenario?: "away" | "needs-update" | null;
    readonly runnerId?: string;
    /** False on a device that cannot share its apps, which never offers to. */
    readonly supported?: boolean;
  } = {},
): FakeIphoneApps {
  const calls: string[] = [];
  const listeners = new Set<(snapshot: IphoneAppsSnapshot) => void>();
  const enrollListeners: (() => void)[] = [];
  const permissionAnswers = new Map<
    IphoneFeature,
    DevicePermissionState | Promise<DevicePermissionState>
  >();
  const retargets: IphonePairingTarget[] = [];
  const offers = options.offers ?? iphoneFeatures;
  let runnerId = options.runnerId ?? fakeRunnerId();
  let prepared: { readonly deploymentId: string; mintKey: string } | null = null;
  let hostInstanceId: string | null = null;
  let detachHost: (() => void) | null = null;
  let snapshot: IphoneAppsSnapshot = {
    connection: "none",
    deviceName: options.deviceName ?? "iPhone",
    enrollment: null,
    issue: null,
    issueMessage: null,
    permissions: Object.fromEntries(
      offers.map((feature) => [deviceFeaturePermission[feature], "requestable" as const]),
    ),
    retryAt: null,
    revision: 0,
    supported: options.supported ?? true,
    unsupportedReason: options.supported === false ? "not-iphone" : null,
    working: 0,
  };

  const permissionOf = (feature: IphoneFeature): DevicePermissionState => {
    const state = snapshot.permissions[deviceFeaturePermission[feature]];
    if (state === undefined) throw bridgeError("unsupported");
    return state;
  };
  const allow = (feature: IphoneFeature, state: DevicePermissionState): void => {
    set({ permissions: { ...snapshot.permissions, [deviceFeaturePermission[feature]]: state } });
  };

  const set = (patch: Partial<IphoneAppsSnapshot>): void => {
    snapshot = { ...snapshot, ...patch, revision: snapshot.revision + 1 };
    for (const listener of listeners) listener(snapshot);
  };

  const enrollment = (patch: Partial<IphoneAppsEnrollment>): IphoneAppsEnrollment | null =>
    snapshot.enrollment === null ? null : { ...snapshot.enrollment, ...patch };

  const connect = (): void => {
    set({
      connection: "online",
      enrollment: enrollment({ enrollmentId: null, state: "enrolled" }),
      issue: null,
      issueMessage: null,
      retryAt: null,
    });
  };

  const wipe = (issue: IphoneAppsIssue | null): void => {
    detachHost?.();
    detachHost = null;
    prepared = null;
    hostInstanceId = null;
    runnerId = fakeRunnerId();
    set({
      connection: "none",
      enrollment: null,
      issue,
      issueMessage: null,
      retryAt: null,
      working: 0,
    });
  };

  const joinMockHost = (input: {
    readonly deploymentId: string;
    readonly enrollmentId: string;
    readonly name: string;
  }): void => {
    const host = options.host?.(input.deploymentId) ?? null;
    if (host === null) return;
    try {
      host.mockConnectIphone({
        enrollmentId: input.enrollmentId,
        modules: [
          ...(options.browser === false ? [] : ["browser" as const]),
          ...(offers.length > 0 ? ["integrations" as const] : []),
        ],
        name: input.name,
        platform: options.platform ?? "ios",
        runnerId,
      });
    } catch {
      set({
        connection: "stopped",
        issue: "enrollment-refused",
        issueMessage: null,
      });
      return;
    }
    connect();
    const scenario = options.scenario ?? null;
    if (scenario === null) return;
    // After Add has settled, as a phone that later loses its Host would.
    setTimeout(() => {
      if (scenario === "away") {
        host.mockPhoneAway(runnerId);
        set({ connection: "retrying", issue: "host-unreachable" });
      } else {
        set({ connection: "stopped", issue: "needs-update" });
      }
    }, 3_000);
  };

  let issuance: (IphonePairingTarget & { readonly name: string }) | null = null;
  let webViewOutdated = false;
  const bridge: IphoneAppsBridge = {
    getSnapshot: () => snapshot,

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    async prepare({ deploymentId }) {
      calls.push("prepare");
      if (webViewOutdated) throw bridgeError("webview-outdated");
      const held = snapshot.enrollment?.deploymentId ?? prepared?.deploymentId ?? null;
      if (held !== null && held !== deploymentId) {
        if (snapshot.enrollment !== null || issuance !== null)
          throw bridgeError("enrolled-elsewhere");
        prepared = null;
      }
      prepared ??= { deploymentId, mintKey: fakeMintKey() };
      return { mintKey: prepared.mintKey, runnerId, publicKeyPem: "fake-public-key" };
    },

    async enroll(input) {
      calls.push("enroll");
      if (prepared === null) throw bridgeError("not-prepared");
      if (input.pairing.deploymentId !== prepared.deploymentId) {
        throw bridgeError("wrong-deployment");
      }
      hostInstanceId = input.pairing.hostInstanceId;
      set({
        connection: "connecting",
        enrollment: {
          deploymentId: input.pairing.deploymentId,
          deploymentName: input.pairing.deploymentName,
          enrollmentId: input.enrollmentId,
          hostUrl: input.pairing.hostUrl,
          name: input.name,
          runnerId,
          state: "pending",
        },
        issue: null,
        issueMessage: null,
      });
      for (const listener of enrollListeners) listener();
      if (options.host !== undefined) {
        joinMockHost({
          deploymentId: input.pairing.deploymentId,
          enrollmentId: input.enrollmentId,
          name: input.name,
        });
      } else if (options.autoConnect === true) {
        connect();
      }
    },

    async beginIssuance({ pairing, name }) {
      issuance = { ...pairing, name };
    },
    async clearRemoved() {
      set({ removedFrom: null });
    },
    async discardPendingEnrollment() {
      calls.push("discardPendingEnrollment");
      if (prepared === null) throw bridgeError("not-prepared");
      prepared.mintKey = fakeMintKey();
      set({ connection: "none", enrollment: null, issue: null, issueMessage: null });
      return { mintKey: prepared.mintKey };
    },

    async retarget(pairing) {
      calls.push("retarget");
      if (
        snapshot.enrollment === null ||
        pairing.deploymentId !== snapshot.enrollment.deploymentId ||
        (hostInstanceId !== null && pairing.hostInstanceId !== hostInstanceId)
      ) {
        throw bridgeError("invalid-target");
      }
      retargets.push(pairing);
      set({
        enrollment: enrollment({ hostUrl: pairing.hostUrl }),
        ...(snapshot.issue === "host-unreachable" ? { issue: null, issueMessage: null } : {}),
      });
    },

    leave() {
      calls.push("leave");
      const held = snapshot.enrollment;
      const pendingLeave =
        held === null && issuance === null
          ? null
          : {
              deploymentId: held?.deploymentId ?? issuance!.deploymentId,
              hostUrl: held?.hostUrl ?? issuance!.hostUrl,
              issuedAt: new Date().toISOString(),
              runnerId: held?.runnerId ?? runnerId,
              hostInstanceId: issuance?.hostInstanceId ?? hostInstanceId,
              ...(issuance !== null && held?.state !== "enrolled"
                ? { preparedIdentity: { runnerId, publicKeyPem: "fake-public-key" } }
                : {}),
              signature: "L".repeat(86),
            };
      const stopped = {
        deploymentId: held?.deploymentId ?? prepared?.deploymentId ?? null,
        runnerId: held !== null || prepared !== null ? runnerId : null,
      };
      wipe(null);
      if (options.erasesOnRestart === true && stopped.runnerId !== null)
        set({ pendingErasure: true });
      if (pendingLeave === null) return stopped;
      const pendingLeaves = [...(snapshot.pendingLeaves ?? []), pendingLeave];
      set({ pendingLeaves });
      issuance = null;
      return { ...stopped, leave: "persisted" as const };
    },

    async completeLeave({ runnerId: left }) {
      calls.push("completeLeave");
      const pendingLeaves = (snapshot.pendingLeaves ?? []).filter(
        ({ runnerId }) => runnerId !== left,
      );
      set({ pendingLeaves });
    },

    async signSessionBinding({ deploymentId, sessionId }) {
      calls.push(`signSessionBinding:${sessionId}`);
      const held = snapshot.enrollment;
      if (held?.state !== "enrolled") throw bridgeError("not-prepared");
      if (held.deploymentId !== deploymentId) throw bridgeError("wrong-deployment");
      return {
        issuedAt: new Date().toISOString(),
        runnerId: held.runnerId,
        signature: "B".repeat(86),
      };
    },

    async requestPermission(feature) {
      calls.push(`requestPermission:${feature}`);
      const current = permissionOf(feature);
      const answer = permissionAnswers.get(feature);
      permissionAnswers.delete(feature);
      allow(feature, (await answer) ?? (current === "requestable" ? "granted" : current));
    },

    // The fake pickers choose nothing, and closing one changes nothing.
    async chooseContacts() {
      calls.push("chooseContacts");
    },
    async choosePhotos() {
      calls.push("choosePhotos");
    },
  };

  const device: FakeIphoneDevice = {
    calls,
    answerPermissionWith(feature, answer) {
      permissionAnswers.set(feature, answer);
    },
    connect,
    outdateWebView() {
      webViewOutdated = true;
    },
    enrolledTo(input) {
      prepared = { deploymentId: input.deploymentId, mintKey: fakeMintKey() };
      set({
        connection: input.connection ?? "online",
        enrollment: {
          deploymentId: input.deploymentId,
          deploymentName: "Mac mini",
          enrollmentId: null,
          hostUrl: input.hostUrl ?? "https://mac-mini.example.test",
          name: input.name,
          runnerId,
          state: "enrolled",
        },
        issue: null,
        issueMessage: null,
      });
    },
    lastRetarget: () => retargets.at(-1) ?? null,

    mintKey: () => prepared?.mintKey ?? null,
    onEnroll(listener) {
      enrollListeners.push(listener);
    },

    raise(issue, message) {
      set({
        connection:
          issue === "host-unreachable" ||
          issue === "remote-access-off" ||
          issue === "sign-in-required"
            ? "retrying"
            : "stopped",
        issue,
        issueMessage: message ?? null,
      });
    },
    reconnect() {
      set({ connection: "retrying" });
      connect();
    },

    removedByHost() {
      const held = snapshot.enrollment;
      const removedFrom =
        held === null
          ? null
          : {
              deploymentId: held.deploymentId,
              deploymentName: held.deploymentName,
              name: held.name,
            };
      wipe("removed");
      set({ removedFrom });
    },
    runnerId: () => runnerId,
    setPermission: allow,
  };

  return { bridge, device };
}

function bridgeError(code: IphoneAppsErrorCode): Error & { readonly code: IphoneAppsErrorCode } {
  return Object.assign(new Error(`The iPhone refused: ${code}.`), { code });
}

function fakeRunnerId(): string {
  return `rnr_${crypto.randomUUID()}`;
}

function fakeMintKey(): string {
  return `iphone-enroll:${crypto.randomUUID()}`;
}
