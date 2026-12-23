import { apiRead, browserAction, protocolRoute } from "@opensteer/shared/browserCookies";
import type { AccountDeletionService } from "../account/account-deletion.js";
import {
  AccountDeletionViewSchema,
  AcknowledgeHostAccountAdoptionRequestSchema,
  AcknowledgeHostAccountAdoptionResponseSchema,
  AdoptExistingDeploymentRequestSchema,
  AdoptExistingDeploymentResponseSchema,
  ConnectProjectionRequestSchema,
  ConnectProjectionResponseSchema,
  DeleteAccountResponseSchema,
  IssueAccountHostSessionGrantResponseSchema,
  HostAccountAdoptionProofIdSchema,
  ListAccountDeploymentsResponseSchema,
  accountDeletionPath,
  accountUnderstands,
  ownerEmailUnderstanding,
  isCanonicalPersonalHome,
  RevokeAccountSessionsResponseSchema,
  ProvisionConnectRequestSchema,
  PublishHostAuthorityRequestSchema,
  PublishHostAuthorityResponseSchema,
  ConnectCredentialResponseSchema,
  RotateConnectCredentialRequestSchema,
  RevokeConnectRequestSchema,
  RevokeConnectResponseSchema,
  ActivatePersonalHostAccountLinkRequestSchema,
  ActivatePersonalHostAccountLinkResponseSchema,
  CancelPersonalHostAccountLinkOperationResponseSchema,
  CompletePersonalHostAccountLinkRequestSchema,
  CompletePersonalHostAccountLinkResponseSchema,
  IssuePersonalHostAccountLinkChallengeRequestSchema,
  IssuePersonalHostAccountLinkChallengeResponseSchema,
  IssuePersonalAccountHostSessionGrantRequestSchema,
  PersonalHostAccountLinkChallengeIdSchema,
  PersonalHostAccountLinkOperationIdSchema,
  UnlinkPersonalHostRequestSchema,
  UnlinkPersonalHostResponseSchema,
  UpdateAccountDeploymentNameRequestSchema,
  UpdateAccountDeploymentNameResponseSchema,
  AccountProfileSchema,
  HostOwnerProfileSchema,
  AccountSessionProfileSchema,
  UpdateAccountProfileRequestSchema,
  UpdateAccountProfileResponseSchema,
  UpdateAccountSessionProfileResponseSchema,
  accountProfilePath,
  hostBrowserSessionsPath,
  HostBrowserSessionsRequestSchema,
  HostBrowserSessionsResponseSchema,
  hostOwnerProfilePath,
} from "@opensteer/control-plane-protocol";
import { DeploymentIdSchema } from "@opensteer/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ControlPlaneAuthenticator } from "../auth/auth.js";
import type { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { ControlPlaneError } from "../server/errors.js";
import type { ControlPlaneStore } from "../database/store.js";
import type { PersonalRemoteAccountService } from "../account/personal-remote-account.js";
import type { AccountProfiles } from "../account/account-profiles.js";
import type { CloudComputerStore } from "../cloud-computers/store.js";

const DeploymentParamsSchema = z.strictObject({ deploymentId: DeploymentIdSchema });
const AdoptionParamsSchema = z.strictObject({ proofId: HostAccountAdoptionProofIdSchema });
const PersonalLinkParamsSchema = z.strictObject({
  challengeId: PersonalHostAccountLinkChallengeIdSchema,
});
const PersonalLinkOperationParamsSchema = z.strictObject({
  operationId: PersonalHostAccountLinkOperationIdSchema,
});

export function registerControlPlaneRoutes(
  app: FastifyInstance,
  dependencies: {
    readonly accountDeletion: AccountDeletionService;
    readonly accountProfiles?: AccountProfiles;
    readonly authenticator: ControlPlaneAuthenticator;
    /** Present when this Account offers Cloud Computers. */
    readonly cloudComputers?: { readonly store: CloudComputerStore };
    readonly connectLifecycle: ConnectLifecycleService;
    readonly personalRemoteAccount?: PersonalRemoteAccountService;
    readonly store: ControlPlaneStore;
  },
): void {
  const profiles = () => {
    if (!dependencies.accountProfiles)
      throw new ControlPlaneError("unavailable", "Account profiles are not configured");
    return dependencies.accountProfiles;
  };
  // The person's own apps only: another client's sign-in token may also carry `openid`, and
  // may read a name through its sign-in but never change it.
  const profilePrincipal = async (headers: Headers, mutation: boolean) => {
    const principal = await dependencies.authenticator.authenticate(headers, {
      mutation,
      scope: "openid",
    });
    if (principal.kind === "bearer" && principal.application === null)
      throw new ControlPlaneError("forbidden", "Only Opensteer apps can use your profile");
    return principal;
  };

  app.get(accountProfilePath, apiRead(), async (request, reply) => {
    const principal = await profilePrincipal(toWebHeaders(request.headers), false);
    void reply.header("cache-control", "no-store");
    return AccountSessionProfileSchema.parse(
      await profiles().read(principal.accountId, {
        sessionId: principal.sessionId,
        ...(principal.signInProvider !== undefined
          ? { sessionSignInProvider: principal.signInProvider }
          : {}),
      }),
    );
  });

  app.put(accountProfilePath, browserAction(), async (request, reply) => {
    const principal = await profilePrincipal(toWebHeaders(request.headers), true);
    const body = UpdateAccountProfileRequestSchema.parse(request.body);
    void reply.header("cache-control", "no-store");
    return UpdateAccountSessionProfileResponseSchema.parse(
      await profiles().update(principal.accountId, body, {
        sessionId: principal.sessionId,
        ...(principal.signInProvider !== undefined
          ? { sessionSignInProvider: principal.signInProvider }
          : {}),
      }),
    );
  });

  app.get("/v1/account/deployments", apiRead(), async (request, reply) => {
    const principal = await dependencies.authenticator.authenticate(toWebHeaders(request.headers), {
      scope: "deployments:read",
    });
    void reply.header("cache-control", "no-store");
    const [deployments, cloudComputers] = await Promise.all([
      dependencies.store.listDeployments(principal.accountId),
      dependencies.cloudComputers?.store.listForDirectory(principal.accountId),
    ]);
    return ListAccountDeploymentsResponseSchema.parse({
      deployments: accountUnderstands(request.url, "canonical-personal")
        ? deployments
        : deployments.filter((deployment) => !isCanonicalPersonalHome(deployment)),
      ...(cloudComputers ? { cloudComputers } : {}),
    });
  });

  app.put("/v1/account/deployments/:deploymentId/name", browserAction(), async (request, reply) => {
    const { deploymentId } = DeploymentParamsSchema.parse(request.params);
    const principal = await dependencies.authenticator.authenticate(toWebHeaders(request.headers), {
      mutation: true,
      scope: "deployments:write",
    });
    void reply.header("cache-control", "no-store");
    const body = UpdateAccountDeploymentNameRequestSchema.parse(request.body);
    return UpdateAccountDeploymentNameResponseSchema.parse({
      deployment: await dependencies.store.renamePersonalDeployment(
        principal.accountId,
        deploymentId,
        body.name,
      ),
    });
  });

  app.post("/v1/account/deployment-adoptions", browserAction(), async (request, reply) => {
    const principal = await dependencies.authenticator.authenticate(toWebHeaders(request.headers), {
      mutation: true,
      scope: "deployments:write",
    });
    const response = await dependencies.store.adoptExistingDeployment(
      principal.accountId,
      AdoptExistingDeploymentRequestSchema.parse(request.body),
    );
    void reply.code(201).header("cache-control", "no-store");
    return AdoptExistingDeploymentResponseSchema.parse(response);
  });

  app.post(
    "/v1/account/personal-host-links/challenges",
    browserAction(),
    async (request, reply) => {
      const principal = await dependencies.authenticator.authenticate(
        toWebHeaders(request.headers),
        {
          mutation: true,
          scope: "deployments:write",
        },
      );
      const service = requirePersonalRemoteAccount(dependencies.personalRemoteAccount);
      const response = await service.issueLinkChallenge(
        principal.accountId,
        IssuePersonalHostAccountLinkChallengeRequestSchema.parse(request.body),
        accountUnderstands(request.url, "one-opensteer")
          ? undefined
          : { allowLegacyMultiDeployment: true },
      );
      void reply.code(201).header("cache-control", "no-store");
      return IssuePersonalHostAccountLinkChallengeResponseSchema.parse(response);
    },
  );

  app.post(
    "/v1/account/personal-host-links/:challengeId/complete",
    browserAction(),
    async (request, reply) => {
      const { challengeId } = PersonalLinkParamsSchema.parse(request.params);
      const principal = await dependencies.authenticator.authenticate(
        toWebHeaders(request.headers),
        {
          mutation: true,
          scope: "deployments:write",
        },
      );
      const service = requirePersonalRemoteAccount(dependencies.personalRemoteAccount);
      const body = CompletePersonalHostAccountLinkRequestSchema.parse(request.body);
      if (body.proof.document.challenge.id !== challengeId) {
        throw new ControlPlaneError(
          "bad_request",
          "Account-link challenge path does not match proof",
        );
      }
      const response = await service.completeLink(
        principal.accountId,
        body,
        accountUnderstands(request.url, "one-opensteer")
          ? undefined
          : { allowLegacyMultiDeployment: true },
      );
      void reply.code(201).header("cache-control", "no-store");
      return CompletePersonalHostAccountLinkResponseSchema.parse(response);
    },
  );

  app.delete(
    "/v1/account/personal-host-link-operations/:operationId",
    browserAction(),
    async (request, reply) => {
      const { operationId } = PersonalLinkOperationParamsSchema.parse(request.params);
      const principal = await dependencies.authenticator.authenticate(
        toWebHeaders(request.headers),
        {
          mutation: true,
          scope: "deployments:write",
        },
      );
      const service = requirePersonalRemoteAccount(dependencies.personalRemoteAccount);
      const response = await service.cancelLinkOperation(principal.accountId, {
        operationId,
      });
      void reply.header("cache-control", "no-store");
      return CancelPersonalHostAccountLinkOperationResponseSchema.parse(response);
    },
  );

  app.post(
    "/v1/account/deployments/:deploymentId/personal-session-grants",
    browserAction(),
    async (request, reply) => {
      const { deploymentId } = DeploymentParamsSchema.parse(request.params);
      const principal = await dependencies.authenticator.authenticate(
        toWebHeaders(request.headers),
        { mutation: true, scope: "deployments:read", signedInAt: true },
      );
      const service = requirePersonalRemoteAccount(dependencies.personalRemoteAccount);
      const grantRequest = IssuePersonalAccountHostSessionGrantRequestSchema.parse(request.body);
      // A browser grant is the portal's own redirect and carries the portal
      // origin it was rendered on; it is minted by the portal, never asked for
      // over this API. The application surfaces hold an Account credential of
      // their own, so they may.
      if (grantRequest.clientSurface === "browser") {
        throw new ControlPlaneError(
          "forbidden",
          "Open Opensteer from the Opensteer website to sign in through your browser.",
        );
      }
      const response = await service.issueSessionGrant(
        principal.accountId,
        deploymentId,
        grantRequest,
        principal.signedInAt,
      );
      void reply.header("cache-control", "no-store");
      return IssueAccountHostSessionGrantResponseSchema.parse(response);
    },
  );

  app.put(
    "/v1/account/deployments/:deploymentId/connect",
    browserAction(),
    async (request, reply) => {
      const { deploymentId } = DeploymentParamsSchema.parse(request.params);
      const principal = await dependencies.authenticator.authenticate(
        toWebHeaders(request.headers),
        {
          mutation: true,
          scope: "deployments:write",
        },
      );
      const response = await dependencies.connectLifecycle.provision(
        principal.accountId,
        deploymentId,
        ProvisionConnectRequestSchema.parse(request.body),
      );
      void reply.header("cache-control", "no-store");
      return ConnectCredentialResponseSchema.parse(response);
    },
  );

  app.post(
    "/v1/account/deployments/:deploymentId/connect/credential/rotate",
    browserAction(),
    async (request, reply) => {
      const { deploymentId } = DeploymentParamsSchema.parse(request.params);
      const principal = await dependencies.authenticator.authenticate(
        toWebHeaders(request.headers),
        { mutation: true, scope: "deployments:write" },
      );
      const response = await dependencies.connectLifecycle.rotateCredential(
        principal.accountId,
        deploymentId,
        RotateConnectCredentialRequestSchema.parse(request.body),
      );
      void reply.header("cache-control", "no-store");
      return ConnectCredentialResponseSchema.parse(response);
    },
  );

  app.delete(
    "/v1/account/deployments/:deploymentId/connect",
    browserAction(),
    async (request, reply) => {
      const { deploymentId } = DeploymentParamsSchema.parse(request.params);
      const principal = await dependencies.authenticator.authenticate(
        toWebHeaders(request.headers),
        {
          mutation: true,
          scope: "deployments:write",
        },
      );
      const response = await dependencies.connectLifecycle.revoke(
        principal.accountId,
        deploymentId,
        RevokeConnectRequestSchema.parse(request.body),
      );
      void reply.header("cache-control", "no-store");
      return RevokeConnectResponseSchema.parse(response);
    },
  );

  app.post("/v1/host/connect/provision", protocolRoute(), async (request, reply) => {
    const authority = await dependencies.store.authenticateHostCredential(
      firstHeader(request.headers.authorization),
    );
    const response = await dependencies.connectLifecycle.provision(
      authority,
      authority.deploymentId,
      ProvisionConnectRequestSchema.parse(request.body),
    );
    return reply
      .header("cache-control", "no-store")
      .send(ConnectCredentialResponseSchema.parse(response));
  });
  app.post("/v1/host/connect/credential/rotate", protocolRoute(), async (request, reply) => {
    const authority = await dependencies.store.authenticateHostCredential(
      firstHeader(request.headers.authorization),
    );
    const response = await dependencies.connectLifecycle.rotateCredential(
      authority,
      authority.deploymentId,
      RotateConnectCredentialRequestSchema.parse(request.body),
    );
    return reply
      .header("cache-control", "no-store")
      .send(ConnectCredentialResponseSchema.parse(response));
  });

  app.delete("/v1/host/connect", protocolRoute(), async (request, reply) => {
    const authority = await dependencies.store.authenticateHostCredential(
      firstHeader(request.headers.authorization),
    );
    const response = await dependencies.connectLifecycle.revokeForHost(
      authority,
      RevokeConnectRequestSchema.parse(request.body),
    );
    void reply.header("cache-control", "no-store");
    return RevokeConnectResponseSchema.parse(response);
  });

  app.put("/v1/host/authority", protocolRoute(), async (request, reply) => {
    const authority = await dependencies.store.authenticateHostCredential(
      firstHeader(request.headers.authorization),
    );
    const response = await dependencies.store.publishHostAuthority(
      authority,
      PublishHostAuthorityRequestSchema.parse(request.body),
    );
    void reply.header("cache-control", "no-store");
    return PublishHostAuthorityResponseSchema.parse(response);
  });

  // A computer asks which of its browser sessions were signed out on the website, so their tabs
  // ask for sign-in again; see `PersonalRemoteAccountService.endedBrowserSessions`.
  app.post(hostBrowserSessionsPath, browserAction(), async (request, reply) => {
    const authority = await dependencies.store.authenticateHostCredential(
      firstHeader(request.headers.authorization),
    );
    const { grantIds } = HostBrowserSessionsRequestSchema.parse(request.body);
    const service = requirePersonalRemoteAccount(dependencies.personalRemoteAccount);
    void reply.header("cache-control", "no-store");
    return HostBrowserSessionsResponseSchema.parse({
      ended: await service.endedBrowserSessions(authority, grantIds),
    });
  });

  app.get(hostOwnerProfilePath, apiRead(), async (request, reply) => {
    const authority = await dependencies.store.authenticateHostCredential(
      firstHeader(request.headers.authorization),
    );
    void reply.header("cache-control", "no-store");
    const owner = await profiles().readHostOwner(authority);
    // Only a Host that asks for the owner's email receives the field.
    return accountUnderstands(request.url, ownerEmailUnderstanding)
      ? HostOwnerProfileSchema.parse({ ...owner.profile, email: owner.email })
      : AccountProfileSchema.parse(owner.profile);
  });

  app.put(hostOwnerProfilePath, browserAction(), async (request, reply) => {
    const authority = await dependencies.store.authenticateHostCredential(
      firstHeader(request.headers.authorization),
    );
    const body = UpdateAccountProfileRequestSchema.parse(request.body);
    void reply.header("cache-control", "no-store");
    return UpdateAccountProfileResponseSchema.parse(
      await profiles().updateHostOwner(authority, body),
    );
  });

  app.delete("/v1/host/personal-account-link", protocolRoute(), async (request, reply) => {
    const service = requirePersonalRemoteAccount(dependencies.personalRemoteAccount);
    const response = await service.unlinkPersonalHost(
      firstHeader(request.headers.authorization),
      UnlinkPersonalHostRequestSchema.parse(request.body),
    );
    void reply.header("cache-control", "no-store");
    return UnlinkPersonalHostResponseSchema.parse(response);
  });

  app.post("/v1/host/personal-account-link/activate", protocolRoute(), async (request, reply) => {
    const body = ActivatePersonalHostAccountLinkRequestSchema.parse(request.body);
    const service = requirePersonalRemoteAccount(dependencies.personalRemoteAccount);
    const response = await service.activateLink(
      firstHeader(request.headers.authorization),
      body,
      accountUnderstands(request.url, "one-opensteer")
        ? undefined
        : { allowLegacyMultiDeployment: true },
    );
    void reply.header("cache-control", "no-store");
    return ActivatePersonalHostAccountLinkResponseSchema.parse(response);
  });

  app.put("/v1/host/connect", protocolRoute(), async (request, reply) => {
    const authority = await dependencies.store.authenticateHostCredential(
      firstHeader(request.headers.authorization),
    );
    const response = await dependencies.store.projectConnect(
      authority,
      ConnectProjectionRequestSchema.parse(request.body),
    );
    void reply.header("cache-control", "no-store");
    return ConnectProjectionResponseSchema.parse(response);
  });

  app.post(
    "/v1/host/account-adoptions/:proofId/acknowledge",
    protocolRoute(),
    async (request, reply) => {
      const { proofId } = AdoptionParamsSchema.parse(request.params);
      AcknowledgeHostAccountAdoptionRequestSchema.parse(request.body);
      const authority = await dependencies.store.authenticateHostCredential(
        firstHeader(request.headers.authorization),
      );
      await dependencies.store.acknowledgeAccountAdoption(authority, proofId);
      void reply.header("cache-control", "no-store");
      return AcknowledgeHostAccountAdoptionResponseSchema.parse({
        acknowledged: true,
        proofId,
      });
    },
  );

  app.delete("/v1/account/sessions", browserAction(), async (request, reply) => {
    const principal = await dependencies.authenticator.authenticate(toWebHeaders(request.headers), {
      mutation: true,
      scope: "account:delete",
    });
    await dependencies.store.revokeAccountSessions(principal.accountId);
    void reply.header("cache-control", "no-store");
    return RevokeAccountSessionsResponseSchema.parse({ revoked: true });
  });

  app.get(accountDeletionPath, apiRead(), async (request, reply) => {
    const principal = await dependencies.authenticator.authenticate(toWebHeaders(request.headers), {
      scope: "deployments:read",
    });
    const view = await dependencies.store.accountDeletionView(principal.accountId);
    void reply.header("cache-control", "no-store");
    return AccountDeletionViewSchema.parse(view);
  });

  app.delete("/v1/account", browserAction(), async (request, reply) => {
    const principal = await dependencies.authenticator.authenticate(toWebHeaders(request.headers), {
      fresh: true,
      mutation: true,
      scope: "account:delete",
    });
    await dependencies.accountDeletion.delete(principal.accountId);
    void reply.header("cache-control", "no-store");
    return DeleteAccountResponseSchema.parse({ deleted: true });
  });
}

function requirePersonalRemoteAccount(
  service: PersonalRemoteAccountService | undefined,
): PersonalRemoteAccountService {
  if (!service) {
    throw new ControlPlaneError(
      "unavailable",
      "Linking a Home to an Opensteer account isn’t enabled here.",
    );
  }
  return service;
}

export function toWebHeaders(input: Readonly<Record<string, unknown>>): Headers {
  const headers = new Headers();
  for (const [name, raw] of Object.entries(input)) {
    if (raw === undefined) continue;
    if (Array.isArray(raw)) {
      for (const value of raw) headers.append(name, String(value));
    } else {
      headers.set(name, String(raw));
    }
  }
  return headers;
}

function firstHeader(value: string | readonly string[] | undefined): string | undefined {
  return typeof value === "string" ? value : value?.[0];
}
