import type { DeploymentId } from "@opensteer/core";
import { IntegrationAuthorizationAttemptIdSchema } from "@opensteer/integration-core";
import type { FastifyInstance } from "fastify";
import type { IntegrationAuthAttemptLifecycle } from "../access/integration-auth-attempt-service.js";
import { registerOAuthCallbackRoute } from "../access/integration-authorization-routes.js";
import type { HostAuthenticator } from "../identity/auth.js";
import {
  companyCallbackPath,
  notJoined,
  startAgain,
  type CompanyService,
} from "./company-service.js";

/** Where the company's server sends the person's browser back to. */
export function registerCompanyRoutes(
  app: FastifyInstance,
  options: {
    readonly company: Pick<CompanyService, "returned">;
    readonly attempts: Pick<IntegrationAuthAttemptLifecycle, "identifyCallback">;
    readonly authenticator: HostAuthenticator;
    readonly deploymentId: DeploymentId;
  },
): void {
  registerOAuthCallbackRoute(app, {
    attemptIdSchema: IntegrationAuthorizationAttemptIdSchema,
    authenticator: options.authenticator,
    deploymentId: options.deploymentId,
    path: companyCallbackPath,
    prepare: () => null,
    over: notJoined(startAgain),
    identify: (state) => options.attempts.identifyCallback({ flow: "company", state }),
    handle: async (input) => {
      const page = await options.company.returned(input);
      // It ends here in every app: the page says what came of it.
      return {
        status: page.joined ? "completed" : "denied",
        surface: "desktop",
        returnPath: "/",
        page,
      };
    },
  });
}
