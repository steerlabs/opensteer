import type {
  CloudComputerId,
  LinuxSshWakeRequest,
  LinuxSshWakeResponse,
  LinuxWorkspace,
  LinuxWorkspaceChangeRequest,
  WorkspaceMachine,
  WorkspaceMachineQuestion,
  WorkspacePermit,
} from "@opensteer/control-plane-protocol";
import type { TransferCopyOffer } from "@opensteer/control-plane-protocol/main-computer-completion";
import type { FastifyInstance } from "fastify";
import type { Kysely, Transaction } from "kysely";
import type { BillingPlan } from "../billing/plans.js";
import type { createControlPlaneDatabase } from "../database/database.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import type { ControlPlaneError } from "../server/errors.js";
import type { ReleasedRunner } from "./home-releases.js";

/** Named exports of the mounted module. Account owns this database and runs
 * its migrations first. The extension completes its own migrations in open
 * and uses the supplied error class for errors handled by Account. */
export interface WorkspaceExtensionV1 {
  readonly apiVersion: 1;
  open(context: {
    readonly database: ReturnType<typeof createControlPlaneDatabase>;
    readonly origin: string;
    readonly ControlPlaneError: typeof ControlPlaneError;
    /**
     * What a computer's Linux machine brings Agent home over with while a move to it is prepared;
     * null at any other time. Absent from an Account from before copies.
     */
    readonly arrivingAgentHome?: (id: CloudComputerId) => Promise<TransferCopyOffer | null>;
    /**
     * The Runner a computer's Linux machine is given now, never ahead of what its own Home runs.
     * Undefined while this Account follows no list. Absent from an Account from before it could.
     * With an `archive` the machine has, the answer also says since when that one has been given out.
     */
    readonly releasedRunner?: (
      db: Kysely<ControlPlaneDatabaseSchema> | Transaction<ControlPlaneDatabaseSchema>,
      id: CloudComputerId,
      archive?: string,
    ) => Promise<ReleasedRunner | undefined>;
  }): Promise<WorkspaceProvider>;
}

export type ComputerPlan = Extract<BillingPlan, { product: "computer" }>["includes"];

interface ComputerSize {
  memoryGiB: number;
  processors: number;
}

export interface ComputerUsage {
  sandbox: {
    usedCpuSeconds: number;
    included: number | null;
    resetsAt: string;
    pausedUntil?: string;
  };
  alone: { usedSeconds: number; included: number | null; resetsAt: string; awakeSeconds: number };
  size: { now?: ComputerSize; next?: ComputerSize };
  disk: { nowGb?: number; nextGb?: number };
}

/** Optional compute extension. The Account authenticates the owner and locks
 * their current Home before a change. No VM operation runs inside that lock. */
export interface WorkspaceProvider {
  /** Under the Home lock. False if there is no main computer. */
  setComputerPlan?(
    tx: Transaction<ControlPlaneDatabaseSchema>,
    id: CloudComputerId,
    plan: ComputerPlan | null,
  ): Promise<boolean>;
  computerUsage?(id: CloudComputerId): Promise<ComputerUsage | undefined>;
  /** Persist the account stop under the Home lock. Stop Linux and all extra
   * machines asynchronously, deny new work until released. Repeatable, no VM I/O here. */
  setAccountStopped?(
    tx: Transaction<ControlPlaneDatabaseSchema>,
    id: CloudComputerId,
    stopped: boolean,
  ): Promise<void>;
  /** Immutable ownership from the source browser service's copy record. */
  browserSourceOwner?(browser: string): Promise<
    | {
        readonly accountId: string;
        readonly deploymentId: string;
      }
    | undefined
  >;
  deviceExit?: true;
  browserController?: import("./cloud-browser.js").BrowserControllerPort;
  /** The browser service of people without a Cloud Computer. Left out while there is none, or it
   * could not be set up: their browsers wait, and nobody else's notices. */
  secondBrowserController?: import("./cloud-browser.js").BrowserControllerPort;
  /** Open sign-up only. This service chooses its own exits. */
  publicBrowserController?: import("./cloud-browser.js").BrowserControllerPort;
  /** Personal Linux must be ready for general enrollment before checkout.
   * The snapshot ceiling counts both existing and reserved Homes. */
  checkPersonalLinuxCapacity?(limit: number): Promise<boolean>;
  /** Called under Account's Home lock, after a supported, claimed Host reports.
   * Return false on temporary capacity exhaustion. No provider I/O in this transaction. */
  setupPersonalLinux?(
    tx: Transaction<ControlPlaneDatabaseSchema>,
    id: CloudComputerId,
  ): Promise<boolean>;
  /**
   * As `setupPersonalLinux`, for a computer an Opensteer is still on its way to: its machine brings
   * Agent home over (`arrivingAgentHome`) and joins once the Opensteer is there. One that went to
   * sleep because an earlier move ended starts again. Called under the same lock.
   */
  arrivePersonalLinux?(
    tx: Transaction<ControlPlaneDatabaseSchema>,
    id: CloudComputerId,
  ): Promise<boolean>;
  views(ids: readonly CloudComputerId[]): Promise<ReadonlyMap<CloudComputerId, LinuxWorkspace>>;
  change(
    tx: Transaction<ControlPlaneDatabaseSchema>,
    id: CloudComputerId,
    request: LinuxWorkspaceChangeRequest,
  ): Promise<void>;
  verifyPermit?(
    tx: Transaction<ControlPlaneDatabaseSchema>,
    id: CloudComputerId,
    generation: number,
    permit: WorkspacePermit,
  ): Promise<boolean>;
  wake?(
    tx: Transaction<ControlPlaneDatabaseSchema>,
    id: CloudComputerId,
    requestId: string,
  ): Promise<void>;
  /** The machine the computer runs on now, and what is known of its security chip. */
  machine?(
    tx: Transaction<ControlPlaneDatabaseSchema>,
    id: CloudComputerId,
    watched?: WorkspaceMachineQuestion["watched"],
  ): Promise<WorkspaceMachine>;
  /** Account locks and checks the current Home. The provider must verify
   * the enrolled key and live per-key permission before invoking wake. */
  sshWake?(
    tx: Transaction<ControlPlaneDatabaseSchema>,
    id: CloudComputerId,
    request: LinuxSshWakeRequest,
  ): Promise<LinuxSshWakeResponse>;
  /** Register synchronously. Complete any asynchronous setup in open. */
  register?(app: FastifyInstance): void;
}
