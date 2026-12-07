import {
  HostBackupBeginResponseSchema,
  HostBackupCompleteResponseSchema,
  HostBackupPartResponseSchema,
  HostLeaseRequestSchema,
  HostLeaseResponseSchema,
  hostBackupsPath,
  hostLeasePath,
} from "@opensteer/control-plane-protocol/main-computer";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { ControlPlaneError } from "../server/errors.js";
import type { DeploymentBackupService } from "./backups.js";
import type { MainComputerLeaseStore } from "./lease.js";

export interface MainComputerRouteDependencies {
  readonly lease: MainComputerLeaseStore;
  /** Absent when this Account keeps no backups; their routes then answer `unavailable`. */
  readonly backups?: DeploymentBackupService;
}

const BackupParamsSchema = z.object({ backupId: z.string().min(1).max(128) });

/**
 * The main computer's own routes (`/v1/host/*`, by its Host credential) and the owner's routes
 * for moving its Opensteer (`/v1/account/*`, by an Account sign-in).
 */
export function registerMainComputerRoutes(
  app: FastifyInstance,
  dependencies: MainComputerRouteDependencies,
): void {
  app.post(hostLeasePath, async (request, reply) => {
    const response = await dependencies.lease.renew(
      firstHeader(request.headers.authorization),
      HostLeaseRequestSchema.parse(request.body),
    );
    void reply.header("cache-control", "no-store");
    return HostLeaseResponseSchema.parse(response);
  });

  const backups = () => {
    if (!dependencies.backups)
      throw new ControlPlaneError("unavailable", "Backups are not available on this Account");
    return dependencies.backups;
  };
  app.post(hostBackupsPath, async (request, reply) => {
    const response = await backups().begin(
      firstHeader(request.headers.authorization),
      request.body as never,
    );
    void reply.header("cache-control", "no-store");
    return HostBackupBeginResponseSchema.parse(response);
  });
  app.post(`${hostBackupsPath}/:backupId/parts`, async (request, reply) => {
    const { backupId } = BackupParamsSchema.parse(request.params);
    const response = await backups().signPart(
      firstHeader(request.headers.authorization),
      backupId,
      request.body,
    );
    void reply.header("cache-control", "no-store");
    return HostBackupPartResponseSchema.parse(response);
  });
  app.post(`${hostBackupsPath}/:backupId/complete`, async (request) => {
    const { backupId } = BackupParamsSchema.parse(request.params);
    return HostBackupCompleteResponseSchema.parse(
      await backups().complete(
        firstHeader(request.headers.authorization),
        backupId,
        request.body as never,
      ),
    );
  });
  app.delete(`${hostBackupsPath}/:backupId`, async (request, reply) => {
    const { backupId } = BackupParamsSchema.parse(request.params);
    await backups().abort(firstHeader(request.headers.authorization), backupId);
    return reply.code(204).send();
  });
}

export function firstHeader(value: string | readonly string[] | undefined): string | undefined {
  return typeof value === "string" ? value : value?.[0];
}
