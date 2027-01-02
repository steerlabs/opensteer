import type { Kysely } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { homeKeepsBrowsersHeader } from "@opensteer/control-plane-protocol/browser-exit";
import { registerBrowserAppRoutes, type BrowserApp } from "./browser-app.js";
import {
  browserOpenInput,
  eraseBrowserInput,
  makeBrowserInput,
  nameBrowserInput,
} from "./cloud-browser.js";
import {
  accountCloudComputerBillingPortalPath,
  LinuxWorkspaceChangeRequestSchema,
  LinuxSshWakeRequestSchema,
  LinuxSshWakeResponseSchema,
  WorkspaceMachineQuestionSchema,
  WorkspaceMachineSchema,
  WorkspacePermitCheckSchema,
  WorkspacePermitReceiptSchema,
  WorkspaceWakeSchema,
  workspaceStartsAnewHeader,
  workspacePowerHeader,
  workspaceTrafficRestHeader,
  managedWorkspaceHeader,
  accountCloudComputerCheckoutPath,
  accountCloudComputersPath,
  CloudComputerBillingUrlResponseSchema,
  CloudComputerBootRequestSchema,
  CloudComputerBootCompleteRequestSchema,
  CloudComputerClaimReceiptRequestSchema,
  CloudComputerClaimReceiptResponseSchema,
  CloudComputerClaimRequestSchema,
  CloudComputerClaimResponseSchema,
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
  CloudComputerReleaseFeedResponseSchema,
  CloudComputerListResponseSchema,
  CloudComputerOfferResponseSchema,
  cloudComputerOfferPath,
  CloudComputerReportResponseSchema,
  CloudComputerReportSchema,
  CloudComputerTransferClaimRequestSchema,
  CloudComputerTransferClaimResponseSchema,
  CloudComputerTransferCopyingClaimResponseSchema,
  CloudComputerTransferNotHoldingRequestSchema,
  CloudComputerTransferNotHoldingResponseSchema,
  CloudComputerTransferStatusRequestSchema,
  CloudComputerTransferStatusResponseSchema,
  cloudComputerStripeWebhookPath,
  cloudComputersDesiredPath,
  CloudComputerViewSchema,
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
import type { CloudComputerClaims } from "./claim.js";
import { releaseFeedTag, type CloudComputerStore } from "./store.js";
import { decodeStripeEvent, verifyStripeSignature } from "./stripe.js";
import { HomeTrialWaitSchema, HomeUpdateFailureSchema } from "./home-releases.js";
import type { DeploymentTransferService } from "../main-computer/transfers.js";

export interface CloudComputerRouteOptions {
  readonly store: CloudComputerStore;
  readonly transfers?: DeploymentTransferService;
  readonly verifyProvisioner: (authorization: string | undefined) => Promise<void>;
  readonly stripeWebhookSecret: string;
  /** How a booted Home gets its owner. */
  readonly claims?: CloudComputerClaims;
  /** Set while the service's owner has native apps that open a person's own cloud browser. */
  readonly browserApps?: {
    readonly apps: readonly BrowserApp[];
    readonly database: Kysely<ControlPlaneDatabaseSchema>;
  };
  /** Asks the billing pass to run now rather than at its next turn, best effort. */
  readonly kickBilling?: () => void;
  /** The Opensteer website, the one origin allowed to read the public offer from a page. */
  readonly websiteOrigin?: URL;
}

const params = z.object({ id: CloudComputerIdSchema });
const provisionerPath = "/v1/cloud-computers/:id";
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
  app.get(cloudComputerOfferPath, async (request, reply) => {
    void reply.header("cache-control", "public, max-age=300");
    void reply.header("vary", "Origin");
    const website = options.websiteOrigin?.origin;
    if (website !== undefined && request.headers.origin === website)
      void reply.header("access-control-allow-origin", website);
    return CloudComputerOfferResponseSchema.parse({ plan: store.offer });
  });

  app.post(cloudComputerLeasePath, async (request, reply) => {
    privateResponse(reply);
    await options.verifyProvisioner(request.headers.authorization);
    const { holder } = CloudComputerLeaseSchema.parse(request.body);

    if (!(await store.lease(holder, true))) {
      throw new ControlPlaneError("conflict", "Another Cloud Computer provisioner holds the lease");
    }
    return { acquired: true };
  });
  // A provisioner gives its lease back when it stops cleanly (P2), so the next one need not wait
  // for it to run out. Fenced by the holder: anyone else's release, or an expired one, changes
  // nothing and is no error.
  app.delete(cloudComputerLeasePath, async (request, reply) => {
    privateResponse(reply);
    await options.verifyProvisioner(request.headers.authorization);
    const holder = CloudComputerLeaseSchema.shape.holder.safeParse(
      request.headers[cloudComputerLeaseHeader],
    );
    return { released: holder.success && (await store.giveBackLease(holder.data)) };
  });
  app.post(`${provisionerPath}/check`, async (request, reply) => {
    privateResponse(reply);
    await requireLease(request);
    const { id } = params.parse(request.params);
    return CloudComputerCheckResponseSchema.parse({
      allowed: await store.check(id, CloudComputerCheckSchema.parse(request.body)),
    });
  });

  app.get(cloudComputersDesiredPath, async (request, reply) => {
    privateResponse(reply);
    await requireLease(request);
    const { after, limit, provider } = CloudComputerDesiredPageSchema.parse(request.query);
    return CloudComputerDesiredResponseSchema.parse(await store.desired(after, limit, provider));
  });

  app.post(`${provisionerPath}/status`, async (request, reply) => {
    privateResponse(reply);
    await requireLease(request);
    const { id } = params.parse(request.params);
    const report = CloudComputerReportSchema.parse(request.body);
    if (report.id !== id)
      throw new ControlPlaneError("bad_request", "Cloud Computer report ID does not match the URL");
    const result = await store.report(report);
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
    app.post(`${provisionerPath}/${action}`, { bodyLimit: 4096 }, async (request, reply) => {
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
    });

  // A booted Home asks whom it belongs to, then returns its receipt.
  const claimLimit = new BootRateLimit();
  for (const receipt of [false, true])
    app.post(
      `${provisionerPath}/claim${receipt ? "/receipt" : ""}`,
      { bodyLimit: 32 * 1_024 },
      async (request, reply) => {
        privateResponse(reply);
        const { id } = params.parse(request.params);
        if (!claimLimit.allow(id, request))
          return reply
            .code(429)
            .header("retry-after", "60")
            .send({
              error: { code: "rate_limited", message: "Too many Cloud Computer claim requests" },
            });
        if (!options.claims)
          throw new ControlPlaneError("unavailable", "This Account claims no Cloud Computers");
        const { authorization } = request.headers;
        if (receipt) {
          const body = CloudComputerClaimReceiptRequestSchema.parse(request.body);
          await options.claims.record(id, authorization, body.authorityEnvelope, body.receipt);
          return CloudComputerClaimReceiptResponseSchema.parse({ recorded: true });
        }
        const { authorityEnvelope } = CloudComputerClaimRequestSchema.parse(request.body);
        return CloudComputerClaimResponseSchema.parse({
          claim: await options.claims.offer(id, authorization, authorityEnvelope),
        });
      },
    );

  // A booted Home asks at each update check, so it follows a feed this account moves later.
  const feedHomes = new MinuteCounters(20);
  const feedSources = new MinuteCounters(1200);
  app.get(`${provisionerPath}/release-feed`, async (request, reply) => {
    privateResponse(reply);
    const { id } = params.parse(request.params);
    const { authorization, "if-none-match": tag } = request.headers;
    const source = requestSourceAddress(request) ?? request.ip;
    const limited = () =>
      reply
        .code(429)
        .header("retry-after", "60")
        .send({
          error: { code: "rate_limited", message: "Too many Cloud Computer release feed requests" },
        });
    // Refuse an exhausted Home before any database work. Only a verified request can
    // spend its quota, so a stranger cannot silence it. Recheck after concurrent requests.
    if (feedHomes.exhausted(id)) return limited();
    const refund = feedSources.reserve(source);
    if (!refund) return limited();
    let answer;
    try {
      answer =
        tag && (await store.releaseFeedUnchanged(id, authorization, tag))
          ? undefined
          : await store.releaseFeedForHome(id, authorization);
    } catch (error) {
      // A database outage must not lock out every Home sharing this address.
      if (error instanceof ControlPlaneError && error.code === "unauthorized") throw error;
      refund();
      // A valid Home can also get "unavailable" when every release is held.
      if (error instanceof ControlPlaneError && error.code === "unavailable") feedHomes.allow(id);
      throw error;
    }
    refund();
    if (!feedHomes.allow(id)) return limited();
    if (!answer && tag) return reply.header("etag", tag).code(304).send();
    const feed = CloudComputerReleaseFeedResponseSchema.parse(answer);
    return reply.header("etag", releaseFeedTag(feed)).send(feed);
  });

  // A Cloud Computer waiting to adopt this account's Opensteer asks whether a move is ready for it.
  const transferClaimLimit = new BootRateLimit();
  app.post(`${provisionerPath}/transfer/claim`, { bodyLimit: 1024 }, async (request, reply) => {
    privateResponse(reply);
    const { id } = params.parse(request.params);
    if (!transferClaimLimit.allow(id, request))
      return reply
        .code(429)
        .header("retry-after", "60")
        .send({
          error: { code: "rate_limited", message: "Too many Cloud Computer transfer requests" },
        });
    const adopting = await store.transferHome(id, request.headers.authorization, "claim");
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
    if (!parsed.copies) return CloudComputerTransferClaimResponseSchema.parse({ claim });
    const copy = claim === null ? await options.transfers.copyOffer(id, ["host"]) : null;
    return CloudComputerTransferCopyingClaimResponseSchema.parse({
      claim,
      ...(copy ? { copy } : {}),
    });
  });

  // An adopted Cloud Computer still waiting on its local Host reconciles the transfer state here.
  const transferStatusLimit = new BootRateLimit();
  app.post(`${provisionerPath}/transfer/status`, { bodyLimit: 1024 }, async (request, reply) => {
    privateResponse(reply);
    const { id } = params.parse(request.params);
    if (!transferStatusLimit.allow(id, request))
      return reply
        .code(429)
        .header("retry-after", "60")
        .send({
          error: { code: "rate_limited", message: "Too many Cloud Computer transfer requests" },
        });
    const home = await store.transferHome(id, request.headers.authorization, "status");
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
  });

  // After an explicit terminal transfer status and local cleanup, the Cloud Computer reports that
  // it stopped waiting and is not holding Opensteer so the person sees an actionable status.
  const transferNotHoldingLimit = new BootRateLimit();
  app.post(
    `${provisionerPath}/transfer/not-holding`,
    { bodyLimit: 1024 },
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
  const lastUpdate = HomeHealthReportSchema.shape.lastUpdate.unwrap();
  const health = z.union([
    HomeHealthReportSchema,
    z.strictObject({
      lastUpdate: lastUpdate.extend({ result: z.enum(["rolled-back", "failed", "not-retried"]) }),
      // An older Home sends none.
      updateFailure: HomeUpdateFailureSchema.optional(),
    }),
    // It runs what it has and waits. `at` is when that began.
    z.strictObject({
      lastUpdate: lastUpdate.extend({ result: z.literal("waiting") }),
      trialWait: HomeTrialWaitSchema,
    }),
  ]);
  app.post(`${provisionerPath}/health`, { bodyLimit: 16_384 }, async (request, reply) => {
    privateResponse(reply);
    const { id } = params.parse(request.params);
    if (!healthLimit.allow(id, request))
      return reply
        .code(429)
        .header("retry-after", "60")
        .send({
          error: { code: "rate_limited", message: "Too many Cloud Computer health reports" },
        });
    const report = health.safeParse(request.body);
    if (!report.success || ("home" in report.data && report.data.home !== "cloud-computer"))
      throw new ControlPlaneError("bad_request", "Invalid Cloud Computer health report");
    const { codes, update } = await store.reportHealthForHome(
      id,
      request.headers.authorization,
      report.data,
      request.headers[managedWorkspaceHeader] === "1",
    );
    if (update) {
      const { held, message, version } = update;
      logAccountEvent(
        request.log,
        held ? "account.home_release.refused" : "account.cloud_computer.unhealthy",
        { computerId: id, codes: ["update.failed"], message, version },
        message,
      );
    }
    if (!("schema" in report.data)) return reply.code(204).send();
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
  });

  const requireHomeHost = async (request: FastifyRequest) => {
    if (!options.authenticateHostCredential) {
      throw new ControlPlaneError("unavailable", "Host credential verification is unavailable");
    }
    const header = request.headers.authorization;
    return options.authenticateHostCredential(typeof header === "string" ? header : header?.[0]);
  };

  const hosted = "/v1/cloud-computers/browser";
  for (const action of [
    "exit/read",
    "exit/set",
    "device",
    "device/beat",
    "device/remove",
  ] as const) {
    app.post(hosted + "/" + action, { bodyLimit: 2048 }, async (request, reply) => {
      privateResponse(reply);
      const { deploymentId } = await requireHomeHost(request);
      const body = z.record(z.string(), z.unknown()).parse(request.body);
      const answer = await store.browsers.exit(deploymentId, { ...body, type: action });
      await requireHomeHost(request);
      return answer;
    });
  }
  // A further browser: made, named and erased at the person's word. The Home says it here, their
  // own app in browser-app.ts.
  for (const [action, change] of [
    ["make", (id, body) => store.browsers.make(id, makeBrowserInput.parse(body))],
    ["name", (id, body) => store.browsers.rename(id, nameBrowserInput.parse(body))],
    ["erase", (id, body) => store.browsers.erase(id, eraseBrowserInput.parse(body).browserId)],
  ] satisfies [string, (deploymentId: string, body: unknown) => Promise<unknown>][]) {
    app.post(hosted + "/" + action, { bodyLimit: 2048 }, async (request, reply) => {
      privateResponse(reply);
      const { deploymentId } = await requireHomeHost(request);
      return change(deploymentId, request.body);
    });
  }
  for (const action of ["placement", "open", "agent", "end"] as const) {
    app.post(hosted + "/" + action, { bodyLimit: 2048 }, async (request, reply) => {
      privateResponse(reply);
      const { deploymentId } = await requireHomeHost(request);
      if (action === "placement") {
        z.strictObject({}).parse(request.body);
        const hosted = await store.browsers.placement(deploymentId);
        return {
          hosted,
          ...(hosted && store.browsers.devices ? { deviceExit: true } : {}),
          ...(request.headers[homeKeepsBrowsersHeader] === "1"
            ? {
                browsers: await store.browsers.list(deploymentId),
                room: (await store.browsers.room(deploymentId)).room,
              }
            : {}),
        };
      }
      if (action === "end") {
        const { deviceSessionId } = z
          .strictObject({ deviceSessionId: z.string().min(1).max(255).nullable() })
          .parse(request.body);
        await store.browsers.end(deploymentId, deviceSessionId);
        return { queued: true };
      }
      const { browserId, ...input } = z
        .looseObject({ browserId: z.string().min(1).max(255).optional() })
        .parse(request.body);
      if (action === "agent") z.strictObject({}).parse(input);
      const answer = await store.browsers.open(
        deploymentId,
        action === "agent" ? null : browserOpenInput.parse(input),
        browserId,
      );
      await requireHomeHost(request);
      if ("waiting" in answer) void reply.header("retry-after", "1");
      return answer;
    });
  }

  if (options.browserApps) {
    const limit = new BootRateLimit(120);
    const changes = new MinuteCounters(20);
    const sources = new MinuteCounters(120);
    registerBrowserAppRoutes(app, {
      authenticator,
      browsers: store.browsers,
      browserOnly: store.browserOnly,
      ...options.browserApps,
      allow: (accountId, request) => {
        if (!limit.allow(accountId, request)) return false;
        if (
          !["/v1/cloud-browser/enter", "/v1/cloud-browser/waiting"].includes(
            request.routeOptions.url ?? "",
          )
        )
          return true;
        if (sources.allow(requestSourceAddress(request) ?? request.ip) && changes.allow(accountId))
          return true;
        store.browserOnly.refuseSignup();
        return false;
      },
    });
  }

  app.get(accountCloudComputersPath, async (request, reply) => {
    privateResponse(reply);
    const { accountId } = await read(request);
    return CloudComputerListResponseSchema.parse({
      computers: await store.listForAccount(accountId),
      plan: await store.planFor(accountId),
      offer: await store.offerFor(accountId),
    });
  });
  if (store.workspaces) {
    store.workspaces.register?.(app);
    if (store.workspaces.sshWake && store.workspaces.wake && store.workspaces.verifyPermit) {
      const challenges = new BootRateLimit();
      const checks = new BootRateLimit(120);
      app.post(
        `${provisionerPath}/workspace/ssh-wake`,
        { bodyLimit: 1536 },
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
      for (const action of ["status", "wake"] as const)
        app.post(
          `${provisionerPath}/workspace/${action}`,
          { bodyLimit: 2048 },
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
            const status = () =>
              store.workspacePower(id, request.headers.authorization, input.data);
            if (action === "status") {
              const { power, trafficRestUntil } = await status();
              if (power) reply.header(workspacePowerHeader, power);
              if (trafficRestUntil) reply.header(workspaceTrafficRestHeader, trafficRestUntil);
              return reply.code(204).send();
            }
            try {
              const { startsAnew } = await store.wakeWorkspace(
                id,
                request.headers.authorization,
                input.data,
              );
              if (startsAnew) reply.header(workspaceStartsAnewHeader, "1");
            } catch (error) {
              // After rollback, confirm with the same Home check as a status read. Keep the
              // original refusal even if that read fails. Its wording never decides the reason.
              if (error instanceof ControlPlaneError && error.code === "unavailable") {
                const current = await status().catch(() => undefined);
                if (current?.trafficRestUntil)
                  reply.header(workspaceTrafficRestHeader, current.trafficRestUntil);
              }
              throw error;
            }
            return reply.code(204).send();
          },
        );
    }
    if (store.workspaces.machine) {
      const machineLimit = new BootRateLimit();
      app.post(
        `${provisionerPath}/workspace/machine`,
        { bodyLimit: 2048 },
        async (request, reply) => {
          privateResponse(reply);
          const { id } = params.parse(request.params);
          if (!machineLimit.allow(id, request))
            return reply
              .code(429)
              .header("retry-after", "5")
              .send({ error: { code: "rate_limited", message: "Too many workspace requests" } });
          const input = WorkspaceMachineQuestionSchema.safeParse(request.body);
          if (!input.success)
            throw new ControlPlaneError("bad_request", "Invalid workspace machine request.");
          return WorkspaceMachineSchema.parse(
            await store.workspaceMachine(id, request.headers.authorization, input.data),
          );
        },
      );
    }
    if (store.workspaces.verifyPermit) {
      const checkLimit = new BootRateLimit();
      app.post(
        `${provisionerPath}/workspace/check`,
        { bodyLimit: 2048 },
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
    app.post(`${ownerPath}/workspace`, { bodyLimit: 2048 }, async (request, reply) => {
      privateResponse(reply);
      const { accountId } = await write(request);
      const { id } = params.parse(request.params);
      const input = LinuxWorkspaceChangeRequestSchema.safeParse(request.body);
      if (!input.success)
        throw new ControlPlaneError("bad_request", "Invalid Linux workspace request.");
      return CloudComputerViewSchema.parse(await store.changeWorkspace(id, accountId, input.data));
    });
  }
  app.get(ownerPath, async (request, reply) => {
    privateResponse(reply);
    const { accountId } = await read(request);
    return CloudComputerViewSchema.parse(
      await store.show(params.parse(request.params).id, accountId),
    );
  });
  app.post(accountCloudComputerCheckoutPath, async (request, reply) => {
    privateResponse(reply);
    const accountId = await browser(request);
    const { requestId, personalLinux, timeZone } = CloudComputerCheckoutRequestSchema.parse(
      request.body,
    );
    return CloudComputerBillingUrlResponseSchema.parse(
      await store.checkout(accountId, requestId, personalLinux, timeZone),
    );
  });
  app.post(accountCloudComputerBillingPortalPath, async (request, reply) => {
    privateResponse(reply);
    return CloudComputerBillingUrlResponseSchema.parse(
      await store.billingPortal(await browser(request)),
    );
  });
  for (const action of ["suspend", "resume"] as const) {
    app.post(`${ownerPath}/${action}`, async (request, reply) => {
      privateResponse(reply);
      const { accountId } = await write(request);
      return CloudComputerViewSchema.parse(
        await store.mutate(params.parse(request.params).id, action, accountId),
      );
    });
  }
  app.delete(ownerPath, async (request, reply) => {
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
    scope.post(cloudComputerStripeWebhookPath, async (request, reply) => {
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

export class MinuteCounters {
  readonly #counts = new Map<string, number>();
  #resetAt = 0;

  readonly #maxPerMinute: number;

  constructor(maxPerMinute: number) {
    this.#maxPerMinute = maxPerMinute;
  }

  reserve(key: string) {
    if (!this.allow(key)) return undefined;
    const until = this.#resetAt;
    return () => {
      const count = this.#counts.get(key);
      if (until !== this.#resetAt || !count) return;
      if (count === 1) this.#counts.delete(key);
      else this.#counts.set(key, count - 1);
    };
  }

  exhausted(key: string): boolean {
    const now = Date.now();
    if (now >= this.#resetAt) {
      this.#counts.clear();
      this.#resetAt = now + 60_000;
    }
    return (this.#counts.get(key) ?? 0) >= this.#maxPerMinute;
  }

  allow(key: string): boolean {
    if (this.exhausted(key)) return false;
    const count = this.#counts.get(key) ?? 0;
    if (!count && this.#counts.size >= 20_000)
      this.#counts.delete(this.#counts.keys().next().value!);
    this.#counts.set(key, count + 1);
    return true;
  }
}
