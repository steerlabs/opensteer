import type { DeviceFeature, DevicePermissionsMap } from "@opensteer/core";

/** What an iPhone has of its own that its app serves; its screen is controlled from a Mac. */
export type IphoneFeature = Exclude<DeviceFeature, "screen">;
export interface IphonePairingTarget {
  readonly deploymentId: string;
  readonly deploymentName: string;
  readonly hostInstanceId: string;
  readonly hostUrl: string;
}
export type IphoneAppsConnection =
  "none" | "connecting" | "online" | "retrying" | "background" | "stopped";
export type IphoneAppsIssue =
  | "enrollment-expired"
  | "enrollment-refused"
  | "host-unreachable"
  | "host-mismatch"
  | "remote-access-off"
  | "removed"
  | "needs-update"
  | "profile-mismatch"
  | "protocol-error"
  /** Opensteer was restored, and this phone waits for its owner's sign-in to carry on. */
  | "sign-in-required"
  | "failed";
export interface IphoneAppsEnrollment {
  readonly deploymentId: string;
  readonly deploymentName: string;
  readonly runnerId: string;
  readonly name: string;
  readonly state: "pending" | "enrolled";
  readonly enrollmentId: string | null;
  readonly hostUrl: string;
}
/** A signed self-leave persisted natively, waiting for its Host. */
export interface IphonePendingLeave {
  readonly deploymentId: string;
  readonly runnerId: string;
  readonly hostUrl: string;
  readonly issuedAt: string;
  readonly signature: string;
  readonly hostInstanceId?: string | null;
  readonly preparedIdentity?: { readonly runnerId: string; readonly publicKeyPem: string } | null;
}
export interface IphoneSessionBinding {
  readonly runnerId: string;
  readonly issuedAt: string;
  readonly signature: string;
}
export interface IphoneAppsSnapshot {
  /** The Opensteer that removed this phone, and the phone's name there. */
  readonly removedFrom?: {
    readonly deploymentId: string;
    readonly deploymentName: string;
    readonly name?: string;
  } | null;
  readonly pendingLeaves?: readonly IphonePendingLeave[];
  readonly lifecycleReady?: boolean;
  readonly pendingErasure?: boolean;
  readonly revision: number;
  readonly supported: boolean;
  readonly unsupportedReason: "not-ios" | "not-iphone" | "ios-version" | null;
  readonly deviceName: string;
  readonly enrollment: IphoneAppsEnrollment | null;
  readonly connection: IphoneAppsConnection;
  readonly retryAt: string | null;
  readonly issue: IphoneAppsIssue | null;
  readonly issueMessage: string | null;
  /** What iOS allows for each of the phone's features, as it tells its Host too. */
  readonly permissions: DevicePermissionsMap;
  readonly working: number;
}
export type IphoneAppsErrorCode =
  | "unsupported"
  | "enrolled-elsewhere"
  | "not-prepared"
  | "wrong-deployment"
  | "invalid-target"
  | "not-foreground"
  /** Android only: its own web view must be updated before the phone can be added. */
  | "webview-outdated"
  | "busy";
export interface IphoneAppsBridge {
  getSnapshot(): IphoneAppsSnapshot;
  subscribe(listener: (snapshot: IphoneAppsSnapshot) => void): () => void;
  prepare(input: { readonly deploymentId: string }): Promise<{
    readonly runnerId: string;
    readonly mintKey: string;
    readonly publicKeyPem: string;
  }>;
  beginIssuance(input: {
    readonly name: string;
    readonly pairing: IphonePairingTarget;
    readonly devicesV1: boolean;
  }): Promise<void>;
  clearRemoved(): Promise<void>;
  enroll(input: {
    readonly pairing: IphonePairingTarget;
    readonly enrollmentId: string;
    readonly enrollmentToken: string;
    readonly expiresAt: string;
    readonly name: string;
  }): Promise<void>;
  discardPendingEnrollment(): Promise<{ readonly mintKey: string }>;
  retarget(pairing: IphonePairingTarget): Promise<void>;
  /** The signed leave must be durable before native key erasure. */
  leave(): {
    readonly deploymentId: string | null;
    readonly runnerId: string | null;
    readonly leave?: "persisted";
  };
  completeLeave(input: { readonly runnerId: string }): Promise<void>;
  signSessionBinding(input: {
    readonly deploymentId: string;
    readonly sessionId: string;
  }): Promise<IphoneSessionBinding>;
  /**
   * A presence proof for one command in a session on the Opensteer this phone was added to,
   * signed by its device key. Only after the phone's own prompt succeeded. Absent from an older
   * build, and from a phone that is no device.
   */
  signPresence?(input: {
    readonly deploymentId: string;
    readonly sessionId: string;
    readonly command: string;
    readonly inputDigest: string;
  }): Promise<{ readonly issuedAt: string; readonly signature: string }>;
  /** iOS's own question, from a tap, asked once in the app's life; `permissions` then says. */
  requestPermission(feature: IphoneFeature): Promise<void>;
  /** iOS's pickers for what limited access shares, from a tap. */
  chooseContacts(): Promise<void>;
  choosePhotos(): Promise<void>;
}
