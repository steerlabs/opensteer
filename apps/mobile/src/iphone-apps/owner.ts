/*
 * The seam between the phone's session lifecycle and this phone as a device. It
 * imports nothing platform-specific, so the session client stays free of the
 * native module and of React Native's globals.
 */

export interface IphoneAppsStopped {
  readonly deploymentId: string;
  readonly deploymentName: string | null;
  readonly name: string;
  /** Whose signed leave was persisted before the stop erased its key; null when none was due. */
  readonly runnerId: string | null;
  /** The Host confirmed this Deployment's session is bound to this phone, so leaving ends it. */
  readonly sessionBound: boolean;
}

/**
 * What this phone's app leaving a Deployment takes with it, read before it leaves. The leave
 * always erases the browser profiles this phone keeps for that Deployment, on an iPhone and on
 * Android alike.
 */
export interface IphoneAppsLeaving {
  readonly deploymentId: string;
  /**
   * The Home keeps this phone, with screen control only, when its app leaves; absent until the
   * Home's list says.
   */
  readonly screen?: boolean;
}

/** `unconfirmed`: fenced and erased here, but the Host has not said so yet. */
export type IphoneLeaveOutcome = "removed" | "unconfirmed";

/**
 * What the phone's session lifecycle needs from this phone, with no await
 * between deciding and stopping.
 */
export interface IphoneAppsOwner {
  /** The Deployment this phone is a device of, or is being added to. */
  enrolledDeploymentId(): string | null;
  removedDeploymentId?(): string | null;
  automaticSignInAllowed?(): boolean;
  /** What `stop()` would take from this phone, read without stopping; null when it holds nothing. */
  leaving?(): IphoneAppsLeaving | null;
  /** Leaves synchronously: the signed leave is durable, then nothing new runs. */
  stop(): IphoneAppsStopped | null;
  /** Tells the Host, bounded; a Host that cannot be told is the person's notice. */
  tellHost(stopped: IphoneAppsStopped): Promise<IphoneLeaveOutcome>;
  sessionBound(deploymentId: string): boolean;
  /** The Host removed this phone (4010); the listener fences that Deployment's sign-in. */
  onRemoved(listener: (deploymentId: string) => void): () => void;
}
