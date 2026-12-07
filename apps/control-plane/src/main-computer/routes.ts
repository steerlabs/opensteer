import {
  HostLeaseRequestSchema,
  HostLeaseResponseSchema,
  hostLeasePath,
} from "@opensteer/control-plane-protocol/main-computer";
import type { FastifyInstance } from "fastify";
import type { MainComputerLeaseStore } from "./lease.js";

export interface MainComputerRouteDependencies {
  readonly lease: MainComputerLeaseStore;
}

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
}

export function firstHeader(value: string | readonly string[] | undefined): string | undefined {
  return typeof value === "string" ? value : value?.[0];
}
