import { apiRead, browserAction, protocolRoute } from "@opensteer/shared/browserCookies";
import {
  accountCloudComputerBillingPortalPath,
  LinuxWorkspaceChangeRequestSchema,
  LinuxSshWakeRequestSchema,
  LinuxSshWakeResponseSchema,
  WorkspacePermitCheckSchema,
  WorkspacePermitReceiptSchema,
  WorkspaceWakeSchema,
  managedWorkspaceHeader,
  accountCloudComputerCheckoutPath,
  accountCloudComputersPath,
  BrowserPoolHostBootCompleteRequestSchema,
  BrowserPoolHostBootCompleteResponseSchema,
  BrowserPoolHostBootRequestSchema,
  BrowserPoolHostBootResponseSchema,
  BrowserPoolHostCheckSchema,
  BrowserPoolHostDesiredPageSchema,
  BrowserPoolHostDesiredResponseSchema,
  BrowserPoolHostIdSchema,
  BrowserPoolHostReplaceUnreadyRequestSchema,
  BrowserPoolHostReplaceUnreadyResponseSchema,
  BrowserPoolHostReportSchema,
  BrowserPoolSlotBumpTermRequestSchema,
  BrowserPoolSlotBumpTermResponseSchema,
  BrowserPoolSlotCheckSchema,
  BrowserPoolSlotDesiredPageSchema,
  BrowserPoolSlotDesiredResponseSchema,
  BrowserPoolSlotIdSchema,
  BrowserPoolSlotReportSchema,
  browserPoolHostsDesiredPath,
  browserPoolSlotsDesiredPath,
  CloudComputerBillingUrlResponseSchema,
  CloudComputerBootRequestSchema,
  CloudComputerBootCompleteRequestSchema,
  CloudComputerBootCompleteResponseSchema,
  CloudComputerCheckSchema,
  CloudComputerCheckResponseSchema,
  CloudComputerLeaseSchema,
  cloudComputerLeasePath,
  cloudComputerLeaseHeader,
  CloudComputerBootResponseSchema,
  CloudComputerSnapshotBootSchema,
  CloudComputerCheckoutRequestSchema,
  CloudComputerDeleteRequestSchema,
  cloudComputerDeleteConfirmation,
  CloudComputerDesiredResponseSchema,
  CloudComputerDesiredPageSchema,
  CloudComputerIdSchema,
  CloudComputerEgressResponseSchema,
  CloudComputerPoolNetworkResponseSchema,
  CloudComputerReleaseFeedResponseSchema,
  CloudComputerListResponseSchema,
  CloudComputerOfferResponseSchema,
  cloudComputerOfferPath,
  CloudComputerReportResponseSchema,
  CloudComputerReportSchema,
  CloudComputerTransferClaimRequestSchema,
  CloudComputerTransferClaimResponseSchema,
  CloudComputerTransferNotHoldingRequestSchema,
  CloudComputerTransferNotHoldingResponseSchema,
  CloudComputerTransferStatusRequestSchema,
  CloudComputerTransferStatusResponseSchema,
  cloudComputerStripeWebhookPath,
  cloudComputersDesiredPath,
  CloudComputerViewSchema,
  ManagedBrowserPoolRegistrationRequestSchema,
  ManagedBrowserPoolTargetResponseSchema,
  managedBrowserPoolRegistrationPath,
  managedBrowserPoolTargetPath,
} from "@opensteer/control-plane-protocol";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { ControlPlaneAuthenticator } from "../auth/auth.js";
import type { ControlPlaneStore } from "../database/store.js";
import { toWebHeaders } from "../portal/routes.js";
import { cloudComputerSetupFailure, logAccountEvent } from "../server/events.js";
import { HomeHealthReportSchema } from "@opensteer/protocol/problems";
import { requestSourceAddress } from "../server/request-source-address.js";
import { ControlPlaneError } from "../server/errors.js";
import { PoolSlotEgressRateLimitedError } from "./pool-store.js";
import type { CloudComputerStore } from "./store.js";
import { decodeStripeEvent, verifyStripeSignature } from "./stripe.js";
import type { DeploymentTransferService } from "../main-computer/transfers.js";

export interface CloudComputerRouteOptions {
  readonly store: CloudComputerStore;
  readonly transfers?: DeploymentTransferService;
  readonly verifyProvisioner: (authorization: string | undefined) => Promise<void>;
  readonly stripeWebhookSecret: string;
  readonly kickBootstrap?: () => void;
  /** Asks the billing pass to run now rather than at its next turn, best effort. */
  readonly kickBilling?: () => void;
  /** The Opensteer website, the one origin allowed to read the public offer from a page. */
  readonly websiteOrigin?: URL;
}

const params = z.object({ id: CloudComputerIdSchema });
const poolHostParams = z.object({ id: BrowserPoolHostIdSchema });
const poolSlotParams = z.object({ slotId: BrowserPoolSlotIdSchema });
const provisionerPath = "/v1/cloud-computers/:id";
const poolHostPath = "/v1/browser-pool/hosts/:id";
const poolSlotPath = "/v1/browser-pool/slots/:slotId";
const ownerPath = `${accountCloudComputersPath}/:id`;

export function registerCloudComputerRoutes(
  app: FastifyInstance,
  options: CloudComputerRouteOptions & {
    readonly authenticator: Pick<ControlPlaneAuthenticator, "authenticate">;
    readonly authenticateHostCredential?: Pick<
      ControlPlaneStore,
      "authenticateHostCredential"
    >["authenticateHostCredential"];
  },
): void {
  const { store, authenticator } = options;
  const read = (request: FastifyRequest) =>
    authenticator.authenticate(toWebHeaders(request.headers), { scope: "deployments:read" });
  const write = (request: FastifyRequest) =>
    authenticator.authenticate(toWebHeaders(request.headers), {
      scope: "deployments:write",
      mutation: true,
    });
  async function browser(request: FastifyRequest) {
    const principal = await write(request);
    if (principal.kind !== "session")
      throw new ControlPlaneError("forbidden", "Open billing from the Opensteer Account website", {
        reason: "cloud-computer-billing-web-only",
      });
    return principal.accountId;
  }

  async function requireLease(request: FastifyRequest) {
    await options.verifyProvisioner(request.headers.authorization);
    const holder = CloudComputerLeaseSchema.shape.holder.safeParse(
      request.headers[cloudComputerLeaseHeader],
    );
    if (!holder.success || !(await store.lease(holder.data, false))) {
      throw new ControlPlaneError("forbidden", "Cloud Computer provisioner lease is not held");
    }
  }

  // Public and read-only: the same answer for everyone, read without cookies or credentials,
  // so a cache may keep it. A page may read it only from the Opensteer website.
  app.get(cloudComputerOfferPath, apiRead(), async (request, reply) => {
    void reply.header("cache-control", "public, max-age=300");
    void reply.header("vary", "Origin");
    const website = options.websiteOrigin?.origin;
    if (website !== undefined && request.headers.origin === website)
      void reply.header("access-control-allow-origin", website);
    return CloudComputerOfferResponseSchema.parse({ plan: store.offer });
  });

  app.post(cloudComputerLeasePath, browserAction(), async (request, reply) => {
    privateResponse(reply);
    await options.verifyProvisioner(request.headers.authorization);
    const { holder, poolNetwork, poolAdminPort, sharedReady } = CloudComputerLeaseSchema.parse(
      request.body,
    );
    const { agentPort, relayPort } = store.poolPorts;
    // A configuration error, not a held lease: the provisioner stops rather than waits.
    if (poolAdminPort === agentPort || poolAdminPort === relayPort)
      throw new ControlPlaneError(
        "bad_request",
        `The provisioner's admin port ${poolAdminPort} is the browser pool's agent or relay port`,
      );
    if (!(await store.lease(holder, true, poolNetwork, sharedReady))) {
      throw new ControlPlaneError("conflict", "Another Cloud Computer provisioner holds the lease");
    }
    return { acquired: true };
  });
  // A provisioner gives its lease back when it stops cleanly (P2), so the next one need not wait
  // for it to run out. Fenced by the holder: anyone else's release, or an expired one, changes
  // nothing and is no error.
  app.delete(cloudComputerLeasePath, browserAction(), async (request, reply) => {
    privateResponse(reply);
    await options.verifyProvisioner(request.headers.authorization);
    const holder = CloudComputerLeaseSchema.shape.holder.safeParse(
      request.headers[cloudComputerLeaseHeader],
    );
    return { released: holder.success && (await store.giveBackLease(holder.data)) };
  });
  app.post(`${provisionerPath}/check`, protocolRoute(), async (request, reply) => {
    privateResponse(reply);
    await requireLease(request);
    const { id } = params.parse(request.params);
    return CloudComputerCheckResponseSchema.parse({
      allowed: await store.check(id, CloudComputerCheckSchema.parse(request.body)),
    });
  });

  app.get(cloudComputersDesiredPath, apiRead(), async (request, reply) => {
    privateResponse(reply);
    await requireLease(request);
    const { after, limit, provider } = CloudComputerDesiredPageSchema.parse(request.query);
    return CloudComputerDesiredResponseSchema.parse(await store.desired(after, limit, provider));
  });

  app.post(`${provisionerPath}/status`, protocolRoute(), async (request, reply) => {
    privateResponse(reply);
    await requireLease(request);
    const { id } = params.parse(request.params);
    const report = CloudComputerReportSchema.parse(request.body);
    if (report.id !== id)
      throw new ControlPlaneError("bad_request", "Cloud Computer report ID does not match the URL");
    const result = await store.report(report);
    if (result.kick) options.kickBootstrap?.();
    if (result.newlyFailed) {
      const code = cloudComputerSetupFailure(report.lastError, null);
      logAccountEvent(
        request.log,
        "account.cloud_computer.setup_failed",
        { computerId: id, phase: report.phase, ...(code ? { code } : {}) },
        "Cloud Computer setup failed",
      );
    }
    return CloudComputerReportResponseSchema.parse({ recorded: result.recorded });
  });

  const bootLimit = new BootRateLimit();
  for (const action of ["boot", "boot-complete"] as const)
    app.post(
      `${provisionerPath}/${action}`,
      { config: { browser: "protocol" }, bodyLimit: 4096 },
      async (request, reply) => {
        privateResponse(reply);
        const { id } = params.parse(request.params);
        if (!bootLimit.allow(id, request)) {
          return reply
            .code(429)
            .header("retry-after", "60")
            .send({
              error: { code: "rate_limited", message: "Too many Cloud Computer boot requests" },
            });
        }
        if (action === "boot-complete") {
          const body = CloudComputerBootCompleteRequestSchema.parse(request.body);
          await store.bootComplete(id, body);
          return CloudComputerBootCompleteResponseSchema.parse({ completed: true });
        }
        const body = CloudComputerBootRequestSchema.safeParse(request.body);
        if (!body.success)
          throw new ControlPlaneError("bad_request", "Invalid Cloud Computer boot request");
        const acceptsSnapshots = request.headers["opensteer-home-storage"] === "disk-snapshots";
        const answer = await store.boot(id, body.data, acceptsSnapshots);
        return (
          acceptsSnapshots && "storage" in answer
            ? CloudComputerSnapshotBootSchema
            : CloudComputerBootResponseSchema
        ).parse(answer);
      },
    );

  const egressLimit = new BootRateLimit();
  app.get(`${provisionerPath}/egress`, protocolRoute(), async (request, reply) => {
    privateResponse(reply);
    const { id } = params.parse(request.params);
    if (!egressLimit.allow(id, request))
      return reply
        .code(429)
        .header("retry-after", "60")
        .send({
          error: { code: "rate_limited", message: "Too many Cloud Computer egress requests" },
        });
    return CloudComputerEgressResponseSchema.parse(
      await store.egressForHome(id, request.headers.authorization),
    );
  });

  // A booted Home asks at each maintenance pass, so it follows a pool network that moves (S2).
  const poolNetworkLimit = new BootRateLimit();
  app.get(`${provisionerPath}/pool-network`, protocolRoute(), async (request, reply) => {
    privateResponse(reply);
    const { id } = params.parse(request.params);
    if (!poolNetworkLimit.allow(id, request))
      return reply
        .code(429)
        .header("retry-after", "60")
        .send({
          error: {
            code: "rate_limited",
            message: "Too many Cloud Computer pool network requests",
          },
        });
    return CloudComputerPoolNetworkResponseSchema.parse(
      await store.poolNetworkForHome(id, request.headers.authorization),
    );
  });

  // A booted Home asks at each update check, so it follows a feed this account moves later.
  const feedLimit = new BootRateLimit();
  app.get(`${provisionerPath}/release-feed`, protocolRoute(), async (request, reply) => {
    privateResponse(reply);
    const { id } = params.parse(request.params);
    if (!feedLimit.allow(id, request))
      return reply
        .code(429)
        .header("retry-after", "60")
        .send({
          error: {
            code: "rate_limited",
            message: "Too many Cloud Computer release feed requests",
          },
        });
    return CloudComputerReleaseFeedResponseSchema.parse(
      await store.releaseFeedForHome(id, request.headers.authorization),
    );
  });

  // A Cloud Computer waiting to adopt this account's Opensteer asks whether a move is ready for it.
  const transferClaimLimit = new BootRateLimit();
  app.post(
    `${provisionerPath}/transfer/claim`,
    { config: { browser: "protocol" }, bodyLimit: 1024 },
    async (request, reply) => {
      privateResponse(reply);
      const { id } = params.parse(request.params);
      if (!transferClaimLimit.allow(id, request))
        return reply
          .code(429)
          .header("retry-after", "60")
          .send({
            error: { code: "rate_limited", message: "Too many Cloud Computer transfer requests" },
          });
      const adopting = await store.adoptingHome(id, request.headers.authorization);
      if (!adopting.deploymentId)
        return CloudComputerTransferClaimResponseSchema.parse({ claim: null });
      if (!options.transfers)
        throw new ControlPlaneError(
          "unavailable",
          "Moving Opensteer is not available on this Account",
        );
      const body =
        request.body === undefined || request.body === null || request.body === ""
          ? {}
          : request.body;
      const parsed = CloudComputerTransferClaimRequestSchema.parse(body);
      const claim = await options.transfers.claimForCloudComputer(
        id,
        adopting.accountId,
        adopting.deploymentId,
        adopting.claimantKey,
        parsed.archive,
      );
      return CloudComputerTransferClaimResponseSchema.parse({ claim });
    },
  );

  // An adopted Cloud Computer still waiting on its local Host reconciles the transfer state here.
  const transferStatusLimit = new BootRateLimit();
  app.post(
    `${provisionerPath}/transfer/status`,
    { config: { browser: "protocol" }, bodyLimit: 1024 },
    async (request, reply) => {
      privateResponse(reply);
      const { id } = params.parse(request.params);
      if (!transferStatusLimit.allow(id, request))
        return reply
          .code(429)
          .header("retry-after", "60")
          .send({
            error: { code: "rate_limited", message: "Too many Cloud Computer transfer requests" },
          });
      const home = await store.transferStatusHome(id, request.headers.authorization);
      if (!home.deploymentId) throw new ControlPlaneError("not_found", "Transfer not found");
      if (!options.transfers)
        throw new ControlPlaneError(
          "unavailable",
          "Moving Opensteer is not available on this Account",
        );
      const body = CloudComputerTransferStatusRequestSchema.parse(request.body);
      return CloudComputerTransferStatusResponseSchema.parse(
        await options.transfers.cloudComputerTransferStatus({
          computerId: id,
          accountId: home.accountId,
          deploymentId: home.deploymentId,
          claimantKey: home.claimantKey,
          request: body,
        }),
      );
    },
  );

  // After an explicit terminal transfer status and local cleanup, the Cloud Computer reports that
  // it stopped waiting and is not holding Opensteer so the person sees an actionable status.
  const transferNotHoldingLimit = new BootRateLimit();
  app.post(
    `${provisionerPath}/transfer/not-holding`,
    { config: { browser: "protocol" }, bodyLimit: 1024 },
    async (request, reply) => {
      privateResponse(reply);
      const { id } = params.parse(request.params);
      if (!transferNotHoldingLimit.allow(id, request))
        return reply
          .code(429)
          .header("retry-after", "60")
          .send({
            error: { code: "rate_limited", message: "Too many Cloud Computer transfer requests" },
          });
      const body = CloudComputerTransferNotHoldingRequestSchema.parse(request.body);
      return CloudComputerTransferNotHoldingResponseSchema.parse(
        await store.recordAdoptionNotHolding(id, request.headers.authorization, body),
      );
    },
  );

  // A Cloud Computer's health report, with the credentials of its backup report: the latest one
  // is kept, and a problem that needs someone is logged for the operator's digest.
  const healthLimit = new BootRateLimit();
  app.post(
    `${provisionerPath}/health`,
    { config: { browser: "protocol" }, bodyLimit: 16_384 },
    async (request, reply) => {
      privateResponse(reply);
      const { id } = params.parse(request.params);
      if (!healthLimit.allow(id, request))
        return reply
          .code(429)
          .header("retry-after", "60")
          .send({
            error: { code: "rate_limited", message: "Too many Cloud Computer health reports" },
          });
      const report = HomeHealthReportSchema.safeParse(request.body);
      if (!report.success || report.data.home !== "cloud-computer")
        throw new ControlPlaneError("bad_request", "Invalid Cloud Computer health report");
      const codes = await store.reportHealthForHome(
        id,
        request.headers.authorization,
        report.data,
        request.headers[managedWorkspaceHeader] === "1",
      );
      const unhealthy = Object.values(report.data.services ?? {}).some(
        (health) => health === "unhealthy" || health === "stopped",
      );
      if (codes.length || unhealthy)
        logAccountEvent(request.log, "account.cloud_computer.unhealthy", {
          computerId: id,
          codes,
          version: report.data.version,
        });
      return reply.code(204).send();
    },
  );

  // --- Browser pool provisioner routes (hosts + slots) ---
  app.get(browserPoolHostsDesiredPath, apiRead(), async (request, reply) => {
    privateResponse(reply);
    await requireLease(request);
    const { after, limit } = BrowserPoolHostDesiredPageSchema.parse(request.query);
    return BrowserPoolHostDesiredResponseSchema.parse(await store.desiredPoolHosts(after, limit));
  });

  app.post(`${poolHostPath}/check`, browserAction(), async (request, reply) => {
    privateResponse(reply);
    await requireLease(request);
    const { id } = poolHostParams.parse(request.params);
    return CloudComputerCheckResponseSchema.parse({
      allowed: await store.checkPoolHost(id, BrowserPoolHostCheckSchema.parse(request.body)),
    });
  });

  app.post(`${poolHostPath}/status`, browserAction(), async (request, reply) => {
    privateResponse(reply);
    await requireLease(request);
    const { id } = poolHostParams.parse(request.params);
    const report = BrowserPoolHostReportSchema.parse(request.body);
    if (report.id !== id) {
      throw new ControlPlaneError("bad_request", "Pool host report ID does not match the URL");
    }
    return CloudComputerReportResponseSchema.parse(await store.reportPoolHost(report));
  });

  // T8: Provisioner replaces an unenrolled host that missed its readiness window (at most twice).
  app.post(`${poolHostPath}/replace-unready`, browserAction(), async (request, reply) => {
    privateResponse(reply);
    await requireLease(request);
    const { id } = poolHostParams.parse(request.params);
    return BrowserPoolHostReplaceUnreadyResponseSchema.parse(
      await store.replaceUnenrolledPoolHost(
        id,
        BrowserPoolHostReplaceUnreadyRequestSchema.parse(request.body),
      ),
    );
  });

  const poolHostBootLimit = new BootRateLimit();
  for (const action of ["boot", "boot-complete"] as const) {
    app.post(
      `${poolHostPath}/${action}`,
      { config: { browser: "action" }, bodyLimit: 4096 },
      async (request, reply) => {
        privateResponse(reply);
        const { id } = poolHostParams.parse(request.params);
        if (!poolHostBootLimit.allow(id, request)) {
          return reply
            .code(429)
            .header("retry-after", "60")
            .send({
              error: { code: "rate_limited", message: "Too many pool host boot requests" },
            });
        }
        if (action === "boot-complete") {
          const body = BrowserPoolHostBootCompleteRequestSchema.parse(request.body);
          await store.bootCompletePoolHost(id, body);
          return BrowserPoolHostBootCompleteResponseSchema.parse({ completed: true });
        }
        const body = BrowserPoolHostBootRequestSchema.safeParse(request.body);
        if (!body.success) {
          throw new ControlPlaneError("bad_request", "Invalid pool host boot request");
        }
        return BrowserPoolHostBootResponseSchema.parse(await store.bootPoolHost(id, body.data));
      },
    );
  }

  // S4 + T9 + X5: Two-stage pool host slot-egress rate limiting.
  // Pre-signature: limit per hostId (and per IP) without reading slotId from the unauthenticated body,
  // so an unauthenticated flood of random slotIds cannot fill the map or throttle real wakes.
  // Post-signature: limit per verified (hostId, slotId) at 30/min to permit cold-start bursts while stopping floods.
  const poolHostEgressPreAuthHostLimit = new BootRateLimit(
    browserPoolHostSlotEgressPreAuthHostLimitPerMinute,
    browserPoolHostSlotEgressPreAuthIpLimitPerMinute,
  );
  const poolHostEgressSlotLimit = new MinuteCounters(browserPoolHostSlotEgressRateLimitPerMinute);
  app.post(
    `${poolHostPath}/slot-egress`,
    { config: { browser: "action" }, bodyLimit: 4096 },
    async (request, reply) => {
      privateResponse(reply);
      const rawHostId = String((request.params as { id?: unknown })?.id ?? "");
      const rateLimited = () =>
        reply
          .code(429)
          .header("retry-after", "60")
          .send({
            error: { code: "rate_limited", message: "Too many pool host egress requests" },
          });
      if (!poolHostEgressPreAuthHostLimit.allow(rawHostId, request)) {
        return rateLimited();
      }
      try {
        return CloudComputerEgressResponseSchema.parse(
          await store.egressForPoolHost(rawHostId, request.body, (verifiedHostId, verifiedSlotId) =>
            poolHostEgressSlotLimit.allow(`${verifiedHostId}:${verifiedSlotId}`),
          ),
        );
      } catch (error) {
        if (error instanceof PoolSlotEgressRateLimitedError) return rateLimited();
        throw error;
      }
    },
  );

  app.get(browserPoolSlotsDesiredPath, apiRead(), async (request, reply) => {
    privateResponse(reply);
    await requireLease(request);
    const { after, limit } = BrowserPoolSlotDesiredPageSchema.parse(request.query);
    return BrowserPoolSlotDesiredResponseSchema.parse(await store.desiredPoolSlots(after, limit));
  });

  app.post(`${poolSlotPath}/check`, browserAction(), async (request, reply) => {
    privateResponse(reply);
    await requireLease(request);
    const { slotId } = poolSlotParams.parse(request.params);
    return CloudComputerCheckResponseSchema.parse({
      allowed: await store.checkPoolSlot(slotId, BrowserPoolSlotCheckSchema.parse(request.body)),
    });
  });

  app.post(`${poolSlotPath}/bump-term`, browserAction(), async (request, reply) => {
    privateResponse(reply);
    await requireLease(request);
    const { slotId } = poolSlotParams.parse(request.params);
    return BrowserPoolSlotBumpTermResponseSchema.parse(
      await store.bumpPoolSlotTerm(
        slotId,
        BrowserPoolSlotBumpTermRequestSchema.parse(request.body),
      ),
    );
  });

  app.post(`${poolSlotPath}/status`, browserAction(), async (request, reply) => {
    privateResponse(reply);
    await requireLease(request);
    const { slotId } = poolSlotParams.parse(request.params);
    const report = BrowserPoolSlotReportSchema.parse(request.body);
    if (report.slotId !== slotId) {
      throw new ControlPlaneError("bad_request", "Pool slot report ID does not match the URL");
    }
    return CloudComputerReportResponseSchema.parse(await store.reportPoolSlot(report));
  });

  // W4 + S5: Pooled Home key registration and target lookup (Host bearer credential + pinned key signature).
  const requireHomeHost = async (request: FastifyRequest) => {
    if (!options.authenticateHostCredential) {
      throw new ControlPlaneError("unavailable", "Host credential verification is unavailable");
    }
    const header = request.headers.authorization;
    return options.authenticateHostCredential(typeof header === "string" ? header : header?.[0]);
  };

  app.put(
    managedBrowserPoolRegistrationPath,
    { config: { browser: "action" }, bodyLimit: 8192 },
    async (request, reply) => {
      privateResponse(reply);
      const authority = await requireHomeHost(request);
      const body = ManagedBrowserPoolRegistrationRequestSchema.parse(request.body);
      return ManagedBrowserPoolTargetResponseSchema.parse(
        await store.registerHomeBrowserPoolKeys(authority.deploymentId, body),
      );
    },
  );

  app.get(managedBrowserPoolTargetPath, apiRead(), async (request, reply) => {
    privateResponse(reply);
    const authority = await requireHomeHost(request);
    return ManagedBrowserPoolTargetResponseSchema.parse(
      await store.browserPoolTargetForHome(authority.deploymentId),
    );
  });

  app.get(accountCloudComputersPath, apiRead(), async (request, reply) => {
    privateResponse(reply);
    const { accountId } = await read(request);
    return CloudComputerListResponseSchema.parse({
      computers: await store.listForAccount(accountId),
      plan: store.plan,
      offer: store.offer,
    });
  });
  if (store.workspaces) {
    store.workspaces.register?.(app);
    if (store.workspaces.sshWake && store.workspaces.wake && store.workspaces.verifyPermit) {
      const challenges = new BootRateLimit();
      const checks = new BootRateLimit(120);
      app.post(
        `${provisionerPath}/workspace/ssh-wake`,
        { config: { browser: "protocol" }, bodyLimit: 1536 },
        async (request, reply) => {
          privateResponse(reply);
          const { id } = params.parse(request.params);
          const input = LinuxSshWakeRequestSchema.safeParse(request.body);
          if (!input.success)
            throw new ControlPlaneError("bad_request", "Invalid SSH wake request.");
          const limit = input.data.kind === "challenge" ? challenges : checks;
          if (!limit.allow(id, request))
            return reply
              .code(429)
              .header("retry-after", "60")
              .send({ error: { code: "rate_limited", message: "Too many SSH wake requests" } });
          return LinuxSshWakeResponseSchema.parse(await store.sshWake(id, input.data));
        },
      );
    }
    if (store.workspaces.wake) {
      const wakeLimit = new BootRateLimit();
      app.post(
        `${provisionerPath}/workspace/wake`,
        { config: { browser: "protocol" }, bodyLimit: 2048 },
        async (request, reply) => {
          privateResponse(reply);
          const { id } = params.parse(request.params);
          if (!wakeLimit.allow(id, request))
            return reply
              .code(429)
              .header("retry-after", "60")
              .send({ error: { code: "rate_limited", message: "Too many workspace requests" } });
          const input = WorkspaceWakeSchema.safeParse(request.body);
          if (!input.success)
            throw new ControlPlaneError("bad_request", "Invalid workspace wake request.");
          await store.wakeWorkspace(id, request.headers.authorization, input.data);
          return reply.code(204).send();
        },
      );
    }
    if (store.workspaces.verifyPermit) {
      const checkLimit = new BootRateLimit();
      app.post(
        `${provisionerPath}/workspace/check`,
        { config: { browser: "protocol" }, bodyLimit: 2048 },
        async (request, reply) => {
          privateResponse(reply);
          const { id } = params.parse(request.params);
          if (!checkLimit.allow(id, request))
            return reply
              .code(429)
              .header("retry-after", "60")
              .send({ error: { code: "rate_limited", message: "Too many workspace requests" } });
          const input = WorkspacePermitCheckSchema.safeParse(request.body);
          if (!input.success)
            throw new ControlPlaneError("bad_request", "Invalid workspace connection.");
          return WorkspacePermitReceiptSchema.parse(
            await store.verifyWorkspacePermit(id, request.headers.authorization, input.data),
          );
        },
      );
    }
    app.post(
      `${ownerPath}/workspace`,
      { config: { browser: "action" }, bodyLimit: 2048 },
      async (request, reply) => {
        privateResponse(reply);
        const { accountId } = await write(request);
        const { id } = params.parse(request.params);
        const input = LinuxWorkspaceChangeRequestSchema.safeParse(request.body);
        if (!input.success)
          throw new ControlPlaneError("bad_request", "Invalid Linux workspace request.");
        return CloudComputerViewSchema.parse(
          await store.changeWorkspace(id, accountId, input.data),
        );
      },
    );
  }
  app.get(ownerPath, apiRead(), async (request, reply) => {
    privateResponse(reply);
    const { accountId } = await read(request);
    return CloudComputerViewSchema.parse(
      await store.show(params.parse(request.params).id, accountId),
    );
  });
  app.post(accountCloudComputerCheckoutPath, browserAction(), async (request, reply) => {
    privateResponse(reply);
    const accountId = await browser(request);
    const { requestId, personalLinux, timeZone } = CloudComputerCheckoutRequestSchema.parse(
      request.body,
    );
    return CloudComputerBillingUrlResponseSchema.parse(
      await store.checkout(accountId, requestId, personalLinux, timeZone),
    );
  });
  app.post(accountCloudComputerBillingPortalPath, browserAction(), async (request, reply) => {
    privateResponse(reply);
    return CloudComputerBillingUrlResponseSchema.parse(
      await store.billingPortal(await browser(request)),
    );
  });
  for (const action of ["suspend", "resume"] as const) {
    app.post(`${ownerPath}/${action}`, browserAction(), async (request, reply) => {
      privateResponse(reply);
      const { accountId } = await write(request);
      return CloudComputerViewSchema.parse(
        await store.mutate(params.parse(request.params).id, action, accountId),
      );
    });
  }
  app.delete(ownerPath, browserAction(), async (request, reply) => {
    privateResponse(reply);
    const { accountId } = await write(request);
    const { id } = params.parse(request.params);
    const { confirmation } = CloudComputerDeleteRequestSchema.parse(request.body);
    if (confirmation !== cloudComputerDeleteConfirmation(id)) {
      throw new ControlPlaneError("bad_request", "Confirm deletion of this Cloud Computer", {
        reason: "cloud-computer-delete-confirmation-required",
      });
    }
    return CloudComputerViewSchema.parse(await store.mutate(id, "delete", accountId));
  });

  void app.register((scope, _registrationOptions, done) => {
    scope.removeContentTypeParser("application/json");
    scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, next) =>
      next(null, body),
    );
    scope.post(cloudComputerStripeWebhookPath, protocolRoute(), async (request, reply) => {
      privateResponse(reply);
      const signature = request.headers["stripe-signature"];
      const body = request.body;
      if (
        !Buffer.isBuffer(body) ||
        typeof signature !== "string" ||
        !verifyStripeSignature(body, signature, options.stripeWebhookSecret)
      ) {
        throw new ControlPlaneError("unauthorized", "Invalid Stripe signature");
      }
      await store.applyStripeEvent(decodeStripeEvent(body));
      return { received: true };
    });
    done();
  });
}

function privateResponse(reply: FastifyReply) {
  void reply.header("cache-control", "no-store");
}

export const browserPoolHostSlotEgressPreAuthHostLimitPerMinute = 600;
export const browserPoolHostSlotEgressPreAuthIpLimitPerMinute = 1200;
export const browserPoolHostSlotEgressRateLimitPerMinute = 30;

// Keep unrelated Homes behind a shared NAT independent, but bound database
// work from one source even when every request names a different computer.
export class BootRateLimit {
  readonly #sources: MinuteCounters;
  readonly #computers: MinuteCounters;

  constructor(perComputer = 20, perSource = 1200) {
    this.#sources = new MinuteCounters(perSource);
    this.#computers = new MinuteCounters(perComputer);
  }

  allow(id: string, request: Pick<FastifyRequest, "ip" | "headers">): boolean {
    const source = requestSourceAddress(request) ?? request.ip;
    return this.#sources.allow(source) && this.#computers.allow(`${id}:${source}`);
  }
}

class MinuteCounters {
  readonly #counts = new Map<string, number>();
  #resetAt = 0;

  readonly #maxPerMinute: number;

  constructor(maxPerMinute: number) {
    this.#maxPerMinute = maxPerMinute;
  }

  allow(key: string): boolean {
    const now = Date.now();
    if (now >= this.#resetAt) {
      this.#counts.clear();
      this.#resetAt = now + 60_000;
    }
    const count = this.#counts.get(key) ?? 0;
    if (count >= this.#maxPerMinute) return false;
    if (!count && this.#counts.size >= 20_000)
      this.#counts.delete(this.#counts.keys().next().value!);
    this.#counts.set(key, count + 1);
    return true;
  }
}
