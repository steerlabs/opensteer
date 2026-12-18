import { apiRead } from "@opensteer/shared/browserCookies";
import type { FastifyInstance } from "fastify";
import type { HostAuthenticator } from "../identity/auth.js";
import {
  applyStaticSecurityHeaders,
  boundedStaticPath,
  isServiceWorkerScript,
  sendUiBuildFile,
} from "../server/static-distribution.js";
import type { UiBuildService } from "./ui-build-service.js";

export function registerUiBuildRoutes(
  app: FastifyInstance,
  auth: Pick<HostAuthenticator, "authenticateSession">,
  ui: UiBuildService,
): void {
  app.get<{ Params: { buildId: string } }>(
    "/v1/ui/builds/:buildId/manifest",
    apiRead(),
    async (request, reply) => {
      const session = await auth.authenticateSession(request.headers);
      void reply.header("cache-control", "no-store");
      return ui.manifest(session.user.id, request.params.buildId);
    },
  );

  app.get<{ Params: { buildId: string; "*": string } }>(
    "/v1/ui/builds/:buildId/files/*",
    apiRead(),
    async (request, reply) => {
      const session = await auth.authenticateSession(request.headers);
      applyStaticSecurityHeaders(reply);
      if (isServiceWorkerScript(request)) return reply.code(404).send();
      const requested = boundedStaticPath(request.raw.url ?? request.url);
      if (!requested || !request.params["*"]) return reply.code(404).send();
      const file = await ui.file(session.user.id, request.params.buildId, request.params["*"]);
      if (!file) return reply.code(404).send();
      // A build's files never change under its id.
      return sendUiBuildFile(ui, request, reply, file, "immutable", true);
    },
  );
}
