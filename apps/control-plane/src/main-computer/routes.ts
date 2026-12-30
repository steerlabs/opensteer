import {
  HostLeaseReleaseRequestSchema,
  HostLeaseReleaseResponseSchema,
  HostLeaseRequestSchema,
  HostLeaseResponseSchema,
  HostTransferBeginResponseSchema,
  HostTransferCopyResponseSchema,
  hostLeasePath,
  hostOffersCloudComputerHeader,
  hostCopiesAheadHeader,
  hostReadsAiPlansHeader,
  hostReadsIncludedAiHeader,
  hostTransfersPath,
} from "@opensteer/control-plane-protocol/main-computer";
import {
  AccountDeploymentAbandonResponseSchema,
  AccountDeploymentReclaimResponseSchema,
  AccountTransferClaimRequestSchema,
  AccountTransferViewSchema,
  HostTransferArchiveResponseSchema,
  HostTransferCompleteResponseSchema,
  TransferCancelResponseSchema,
  TransferClaimSchema,
  AccountTransferCopyRequestSchema,
  AccountTransferCopyResponseSchema,
  type AccountDeploymentAbandonResponse,
  type AccountTransferView,
} from "@opensteer/control-plane-protocol/main-computer-completion";
import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import { DeploymentIdSchema, type DeploymentId } from "@opensteer/core";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import type { ControlPlaneAuthenticator } from "../auth/auth.js";
import { toWebHeaders } from "../portal/routes.js";
import { ControlPlaneError } from "../server/errors.js";
import type { MainComputerLeaseStore } from "./lease.js";
import type { DeploymentTransferService } from "./transfers.js";

export interface MainComputerRouteDependencies {
  readonly lease: MainComputerLeaseStore;
  /** Absent, moving an Opensteer and "Start new" answer `unavailable`. */
  readonly transfers?: DeploymentTransferService;
  /** "Start new": removes a lost Opensteer; falls back to `transfers.abandon`. */
  readonly abandon?: (
    accountId: ControlPlaneAccountId,
    deploymentId: DeploymentId,
  ) => Promise<AccountDeploymentAbandonResponse>;
  /** One transfer of the owner's, final states included; absent, its route answers `unavailable`. */
  readonly ownerTransfer?: (
    accountId: ControlPlaneAccountId,
    transferId: string,
  ) => Promise<AccountTransferView>;
}

const TransferParamsSchema = z.object({ transferId: z.string().min(1).max(128) });
const DeploymentParamsSchema = z.object({ deploymentId: DeploymentIdSchema });

/**
 * The main computer's own routes (`/v1/host/*`, by its Host credential) and the owner's routes
 * for moving its Opensteer (`/v1/account/*`, by an Account sign-in).
 */
export function registerMainComputerRoutes(
  app: FastifyInstance,
  dependencies: MainComputerRouteDependencies,
  authenticator: ControlPlaneAuthenticator,
  connectLifecycle?: Pick<ConnectLifecycleService, "settleHandoff">,
): void {
  app.post(hostLeasePath, async (request, reply) => {
    const response = await dependencies.lease.renew(
      firstHeader(request.headers.authorization),
      HostLeaseRequestSchema.parse(request.body),
      {
        offersCloudComputer: request.headers[hostOffersCloudComputerHeader] === "1",
        copiesAhead: request.headers[hostCopiesAheadHeader] === "1",
        readsAiPlans: request.headers[hostReadsAiPlansHeader] === "1",
        readsIncludedAi: request.headers[hostReadsIncludedAiHeader] === "1",
      },
    );
    void reply.header("cache-control", "no-store");
    return HostLeaseResponseSchema.parse(response);
  });
  app.delete(hostLeasePath, async (request, reply) => {
    const response = await dependencies.lease.release(
      firstHeader(request.headers.authorization),
      HostLeaseReleaseRequestSchema.parse(request.body),
    );
    void reply.header("cache-control", "no-store");
    return HostLeaseReleaseResponseSchema.parse(response);
  });

  const transfers = () => {
    if (!dependencies.transfers)
      throw new ControlPlaneError(
        "unavailable",
        "Moving Opensteer is not available on this Account",
      );
    return dependencies.transfers;
  };
  const owner = (request: FastifyRequest, fresh: boolean) =>
    authenticator.authenticate(toWebHeaders(request.headers), {
      fresh,
      mutation: true,
      scope: "deployments:write",
    });

  // The main computer starts, prepares and abandons a change of computer.
  app.post(hostTransfersPath, async (request, reply) => {
    const response = await transfers().begin(
      firstHeader(request.headers.authorization),
      request.body as never,
    );
    void reply.header("cache-control", "no-store");
    return HostTransferBeginResponseSchema.parse(response);
  });
  app.post(`${hostTransfersPath}/:transferId/archive`, async (request) => {
    const { transferId } = TransferParamsSchema.parse(request.params);
    return HostTransferArchiveResponseSchema.parse(
      await transfers().attachArchive(
        firstHeader(request.headers.authorization),
        transferId,
        request.body,
      ),
    );
  });
  app.post(`${hostTransfersPath}/:transferId/copy`, async (request) => {
    const { transferId } = TransferParamsSchema.parse(request.params);
    return HostTransferCopyResponseSchema.parse(
      await transfers().offerCopy(
        firstHeader(request.headers.authorization),
        transferId,
        request.body,
      ),
    );
  });
  app.delete(`${hostTransfersPath}/:transferId`, async (request) => {
    const { transferId } = TransferParamsSchema.parse(request.params);
    return TransferCancelResponseSchema.parse(
      await transfers().cancelBySource(firstHeader(request.headers.authorization), transferId),
    );
  });
  // The adopted Host on the target, before it holds any credential: the token and its key prove it.
  app.post(`${hostTransfersPath}/:transferId/complete`, async (request, reply) => {
    const { transferId } = TransferParamsSchema.parse(request.params);
    const response = await transfers().complete(transferId, request.body as never);
    void reply.header("cache-control", "no-store");
    return HostTransferCompleteResponseSchema.parse(response);
  });

  // The owner, from an app.
  app.post("/v1/account/deployments/:deploymentId/abandon", async (request, reply) => {
    const principal = await owner(request, true);
    const { deploymentId } = DeploymentParamsSchema.parse(request.params);
    const response = dependencies.abandon
      ? await dependencies.abandon(principal.accountId, deploymentId)
      : await transfers().abandon(principal.accountId, deploymentId, connectLifecycle);
    void reply.header("cache-control", "no-store");
    return AccountDeploymentAbandonResponseSchema.parse(response);
  });
  app.post("/v1/account/deployments/:deploymentId/reclaim", async (request, reply) => {
    const principal = await owner(request, true);
    const { deploymentId } = DeploymentParamsSchema.parse(request.params);
    const response = await transfers().reclaim(
      principal.accountId,
      deploymentId,
      request.body as never,
    );
    void reply.header("cache-control", "no-store");
    return AccountDeploymentReclaimResponseSchema.parse(response);
  });
  app.get("/v1/account/transfers/:transferId", async (request, reply) => {
    const principal = await authenticator.authenticate(toWebHeaders(request.headers), {
      scope: "deployments:read",
    });
    const { transferId } = TransferParamsSchema.parse(request.params);
    if (!dependencies.ownerTransfer)
      throw new ControlPlaneError(
        "unavailable",
        "Moving Opensteer is not available on this Account",
      );
    const view = await dependencies.ownerTransfer(principal.accountId, transferId);
    void reply.header("cache-control", "no-store");
    return AccountTransferViewSchema.parse(view);
  });
  app.delete("/v1/account/transfers/:transferId", async (request) => {
    const principal = await owner(request, false);
    const { transferId } = TransferParamsSchema.parse(request.params);
    return TransferCancelResponseSchema.parse(
      await transfers().cancelByOwner(principal.accountId, transferId),
    );
  });
  /** A recent sign-in, or the Mac that brought this transfer's copies over after one. */
  const mover = async (request: FastifyRequest, transferId: string, claimantKey: string) => {
    const principal = await owner(request, false);
    return (await transfers().copiedByMac(principal.accountId, transferId, claimantKey))
      ? principal
      : owner(request, true);
  };
  app.post("/v1/account/transfers/:transferId/copy", async (request, reply) => {
    const { transferId } = TransferParamsSchema.parse(request.params);
    const body = AccountTransferCopyRequestSchema.parse(request.body);
    void reply.header("cache-control", "no-store");
    // Nobody signs in for nothing: an older main computer never offers any.
    const { accountId } = await owner(request, false);
    if (!(await transfers().offersCopies(accountId, transferId)))
      return AccountTransferCopyResponseSchema.parse({ copy: null });
    await mover(request, transferId, body.claimantKey);
    return AccountTransferCopyResponseSchema.parse({
      copy: await transfers().copyForMac(accountId, transferId, body),
    });
  });
  app.post("/v1/account/transfers/:transferId/claim", async (request, reply) => {
    const { transferId } = TransferParamsSchema.parse(request.params);
    const body = AccountTransferClaimRequestSchema.parse(request.body);
    const { accountId } = await mover(request, transferId, body.claimantKey);
    const claim = await transfers().claimForMac(accountId, transferId, body);
    void reply.header("cache-control", "no-store");
    return TransferClaimSchema.parse(claim);
  });
}

export function firstHeader(value: string | readonly string[] | undefined): string | undefined {
  return typeof value === "string" ? value : value?.[0];
}
