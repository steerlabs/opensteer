import type {
  BrowserProfileId,
  BrowserSessionId,
  DeploymentId,
  RunId,
  RunnerId,
  ThreadId,
  UserId,
} from "@opensteer/core";

export interface PrivateResourceActor {
  readonly ownerId: UserId;
  readonly deploymentId: DeploymentId;
  readonly threadId: ThreadId | null;
  readonly runId: RunId | null;
}
export interface PrivateBrowserProfile {
  readonly id: BrowserProfileId;
  readonly homeComputerId: RunnerId;
  readonly storageBindingVersion: number | null;
  readonly archived: boolean;
}
export interface PrivateResourceStorePort {
  assertOwner(actor: PrivateResourceActor): Promise<void>;
  browserProfiles(actor: PrivateResourceActor): Promise<readonly PrivateBrowserProfile[]>;
  assertBrowserProfile(
    actor: PrivateResourceActor,
    profileId: BrowserProfileId,
    computerId: RunnerId,
  ): Promise<PrivateBrowserProfile>;
  attachBrowserSession(actor: PrivateResourceActor, sessionId: BrowserSessionId): Promise<void>;
  detachBrowserSession(actor: PrivateResourceActor, sessionId: BrowserSessionId): Promise<void>;
  passwordsGrant(
    actor: PrivateResourceActor,
    site: string,
  ): Promise<{ readonly loginId: string; readonly revision: number } | null>;
  revokePasswordsGrant(actor: PrivateResourceActor, site: string): Promise<void>;
}
