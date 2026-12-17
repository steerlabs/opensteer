import type { HostClient } from "@opensteer/client/host";

/*
 * The seam between the phone's session lifecycle and this iPhone's apps. It
 * imports nothing platform-specific, so the session client stays free of the
 * native module and of React Native's globals.
 */

export interface IphoneAppsStopped {
  readonly deploymentId: string;
  readonly deploymentName: string | null;
  readonly enrollmentId: string | null;
  /** A signed leave was persisted natively before the stop erased its key. */
  readonly left: boolean;
  readonly leaveRunnerId?: string;
  /** The Host's Runner id, only once added. */
  readonly machineId: string | null;
  readonly name: string;
  /** The Host confirmed this Deployment's session is bound to this phone, so leaving ends it. */
  readonly sessionBound: boolean;
  /**
   * Whether the Home keeps this phone when its app signs out (`phoneKept`). Kept, removing it
   * (`machine.revoke`) is never how its app leaves there; absent, it is not known, and nothing is
   * removed from here on a guess.
   */
  readonly keepsPhone?: boolean;
  /** The session the Home bound to this phone, whose end signs its app out there. */
  readonly boundSessionId?: string;
}

/**
 * What this phone's app leaving a Deployment takes with it, read before it leaves. The leave
 * always erases the browser profiles this phone keeps for that Deployment, on an iPhone and on
 * Android alike.
 */
export interface IphoneAppsLeaving {
  readonly deploymentId: string;
  /** The phone the Home knows, once added; null while it is being added. */
  readonly runnerId: string | null;
  /**
   * Whether the Home keeps this phone when its app leaves (`phoneKept`): from that Home while it
   * is attached, else as it last said for this phone; absent when neither is known. A stop handed
   * this decision, taken while the Home was attached, keeps it once that Home has detached.
   */
  readonly keepsPhone?: boolean;
  /**
   * The Home keeps this phone, with screen control only, when its app leaves; absent until the
   * Home's list says.
   */
  readonly screen?: boolean;
}

/** `unconfirmed`: fenced and erased here, but the Host has not said so yet. */
export type IphoneLeaveOutcome = "removed" | "unconfirmed";

/**
 * What the phone's session lifecycle needs from this iPhone, with no await
 * between deciding and stopping.
 */
export interface IphoneAppsOwner {
  /** The Deployment this iPhone shares its apps with, or is being added to. */
  enrolledDeploymentId(): string | null;
  removedDeploymentId?(): string | null;
  automaticSignInAllowed?(): boolean;
  /** What `stop()` would take from this phone, read without stopping; null when it holds nothing. */
  leaving?(): IphoneAppsLeaving | null;
  /**
   * Leaves synchronously: the signed leave is durable, then nothing new runs. Whether the Home
   * keeps the phone is read from the attached Home; detached, from `decided` when it was read
   * (`leaving()`) for this same phone before the detach, else as that Home last said. Not known,
   * the phone is never removed there from here.
   */
  stop(decided?: IphoneAppsLeaving | null): IphoneAppsStopped | null;
  /** Tells the Host, bounded; a Host that cannot be told is the person's notice. */
  tellHost(
    stopped: IphoneAppsStopped,
    dispatch: HostClient["dispatch"] | null,
  ): Promise<IphoneLeaveOutcome>;
  sessionBound(deploymentId: string): boolean;
  /** The Host removed this phone (4010); the listener fences that Deployment's sign-in. */
  onRemoved(listener: (deploymentId: string) => void): () => void;
}
