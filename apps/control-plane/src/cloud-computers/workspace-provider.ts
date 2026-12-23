import type {
  CloudComputerId,
  LinuxSshWakeRequest,
  LinuxSshWakeResponse,
  LinuxWorkspace,
  LinuxWorkspaceChangeRequest,
  WorkspacePermit,
} from "@opensteer/control-plane-protocol";
import type { FastifyInstance } from "fastify";
import type { Transaction } from "kysely";
import type { createControlPlaneDatabase } from "../database/database.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import type { ControlPlaneError } from "../server/errors.js";

/** Named exports of the mounted module. Account owns this database and runs
 * its migrations first. The extension completes its own migrations in open
 * and uses the supplied error class for errors handled by Account. */
export interface WorkspaceExtensionV1 {
  readonly apiVersion: 1;
  open(context: {
    readonly database: ReturnType<typeof createControlPlaneDatabase>;
    readonly origin: string;
    readonly ControlPlaneError: typeof ControlPlaneError;
  }): Promise<WorkspaceProvider>;
}

/** Optional compute extension. The Account authenticates the owner and locks
 * their current Home before a change. No VM operation runs inside that lock. */
export interface WorkspaceProvider {
  deviceExit?: true;
  browserController?: import("./cloud-browser.js").BrowserControllerPort;
  /** Personal Linux must be ready for general enrollment before checkout.
   * The snapshot ceiling counts both existing and reserved Homes. */
  checkPersonalLinuxCapacity?(limit: number): Promise<boolean>;
  /** Called under Account's Home lock, after a supported, claimed Host reports.
   * Return false on temporary capacity exhaustion. No provider I/O in this transaction. */
  setupPersonalLinux?(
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
