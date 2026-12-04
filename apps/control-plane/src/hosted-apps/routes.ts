import { AppIdSchema } from "@opensteer/core";
import {
  decodeHostedAppDeployBody,
  GrantHostedAppAccessRequestSchema,
  hostedAppCapabilitiesPath,
  hostedAppDefaultMaxAppsPerAccount,
  hostedAppDeployContentType,
  hostedAppDeployPath,
  hostedAppMaxArchiveBytes,
  hostedAppMaxDeployMetaBytes,
  hostedAppsListPath,
  RegisterHostedAppRequestSchema,
  RevokeHostedAppAccessRequestSchema,
} from "@opensteer/control-plane-protocol";
import type { FastifyInstance } from "fastify";
import type { ControlPlaneStore } from "../database/store.js";
import { ControlPlaneError } from "../server/errors.js";
import type { HostedAppsService } from "./service.js";

const deployMaxBodyBytes = hostedAppMaxArchiveBytes + hostedAppMaxDeployMetaBytes + 64 * 1_024;

export interface RegisterHostedAppRoutesDependencies {
  readonly store: Pick<ControlPlaneStore, "authenticateHostCredential">;
  readonly service?: HostedAppsService;
}

export function registerHostedAppRoutes(
  app: FastifyInstance,
  dependencies: RegisterHostedAppRoutesDependencies,
): void {
  app.addContentTypeParser(
    hostedAppDeployContentType,
    { parseAs: "buffer", bodyLimit: deployMaxBodyBytes },
    (_request, body, done) => done(null, body),
  );

  const requireAuth = (authorization: string | string[] | undefined) =>
    dependencies.store.authenticateHostCredential(
      Array.isArray(authorization) ? authorization[0] : authorization,
    );

  const requireService = (): HostedAppsService => {
    if (!dependencies.service) {
      throw new ControlPlaneError(
        "not_found",
        "Cloud hosting for server apps is not enabled on this Opensteer account service",
      );
    }
    return dependencies.service;
  };

  app.get(hostedAppCapabilitiesPath, async (request, reply) => {
    await requireAuth(request.headers.authorization);
    const response = dependencies.service
      ? dependencies.service.capabilities()
      : {
          enabled: false,
          hostedAppsDomain: null,
          maxAppsPerAccount: hostedAppDefaultMaxAppsPerAccount,
          maxArchiveBytes: hostedAppMaxArchiveBytes,
        };
    return reply.header("cache-control", "no-store").send(response);
  });

  app.get(hostedAppsListPath, async (request, reply) => {
    const authority = await requireAuth(request.headers.authorization);
    const service = requireService();
    const hostedApps = await service.list(authority);
    return reply.header("cache-control", "no-store").send({ hostedApps });
  });

  app.post(hostedAppDeployPath, { bodyLimit: deployMaxBodyBytes }, async (request, reply) => {
    const authority = await requireAuth(request.headers.authorization);
    const service = requireService();
    if (!Buffer.isBuffer(request.body)) {
      throw new ControlPlaneError(
        "bad_request",
        `Expected ${hostedAppDeployContentType} binary deploy payload`,
      );
    }
    let decoded: ReturnType<typeof decodeHostedAppDeployBody>;
    try {
      decoded = decodeHostedAppDeployBody(request.body);
    } catch (error) {
      throw new ControlPlaneError(
        "bad_request",
        error instanceof Error ? error.message : "Invalid hosted app deploy payload",
      );
    }
    const hostedApp = await service.deploy(authority, decoded.metadata, decoded.archive);
    return reply.header("cache-control", "no-store").send({ hostedApp });
  });

  app.get<{ Params: { appId: string } }>("/v1/host/hosted-apps/:appId", async (request, reply) => {
    const authority = await requireAuth(request.headers.authorization);
    const service = requireService();
    const appId = parseAppIdParam(request.params.appId);
    const hostedApp = await service.get(authority, appId);
    return reply.header("cache-control", "no-store").send({ hostedApp });
  });

  app.put<{ Params: { appId: string } }>("/v1/host/hosted-apps/:appId", async (request, reply) => {
    const authority = await requireAuth(request.headers.authorization);
    const service = requireService();
    const appId = parseAppIdParam(request.params.appId);
    const parsed = RegisterHostedAppRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ControlPlaneError("bad_request", "Invalid hosted app registration payload");
    }
    const hostedApp = await service.register(authority, appId, parsed.data.name);
    return reply.header("cache-control", "no-store").send({ hostedApp });
  });

  app.delete<{ Params: { appId: string } }>(
    "/v1/host/hosted-apps/:appId",
    async (request, reply) => {
      const authority = await requireAuth(request.headers.authorization);
      const service = requireService();
      const appId = parseAppIdParam(request.params.appId);
      await service.remove(authority, appId);
      return reply.header("cache-control", "no-store").send({ appId, deleted: true });
    },
  );

  app.get<{ Params: { appId: string } }>(
    "/v1/host/hosted-apps/:appId/logs",
    async (request, reply) => {
      const authority = await requireAuth(request.headers.authorization);
      const service = requireService();
      const appId = parseAppIdParam(request.params.appId);
      const logs = await service.logs(authority, appId);
      return reply.header("cache-control", "no-store").send(logs);
    },
  );

  app.post<{ Params: { appId: string } }>(
    "/v1/host/hosted-apps/:appId/access/grant",
    async (request, reply) => {
      const authority = await requireAuth(request.headers.authorization);
      const service = requireService();
      const appId = parseAppIdParam(request.params.appId);
      const parsed = GrantHostedAppAccessRequestSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new ControlPlaneError("bad_request", "Invalid hosted app access grant payload");
      }
      const access = await service.grantAccess(authority, appId, parsed.data);
      return reply.header("cache-control", "no-store").send({ access });
    },
  );

  app.post<{ Params: { appId: string } }>(
    "/v1/host/hosted-apps/:appId/access/revoke",
    async (request, reply) => {
      const authority = await requireAuth(request.headers.authorization);
      const service = requireService();
      const appId = parseAppIdParam(request.params.appId);
      const parsed = RevokeHostedAppAccessRequestSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw new ControlPlaneError("bad_request", "Invalid hosted app access revoke payload");
      }
      const revoked = await service.revokeAccess(authority, appId, parsed.data.accessId);
      return reply.header("cache-control", "no-store").send({ revoked });
    },
  );
}

function parseAppIdParam(raw: string) {
  const parsed = AppIdSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ControlPlaneError("bad_request", "Invalid appId");
  }
  return parsed.data;
}
