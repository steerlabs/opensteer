import { protocolRoute } from "@opensteer/shared/browserCookies";
import {
  OpensteerError,
  isLoopbackHostname,
  raisedBeforeEffect,
  type UserId,
} from "@opensteer/core";
import {
  BrowserSourcePairChallengeResultSchema,
  BrowserSourcePairResultSchema,
  type BrowserSourcePairing,
  hostApi,
  rpcSuccess,
  type HostApiCommand,
  type HostApiCommandOutput,
  type HostApiHandlers,
  type HostApiServerContext,
} from "@opensteer/protocol";
import type { DatabaseSchema } from "@opensteer/database";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Kysely } from "kysely";
import {
  browserSourceInvitationSigningBytes,
  encodeBrowserSourceInvitation,
  type BrowserSourceInvitationDocument,
  type HostDiscoveryEnvelope,
  type PersonalHostAccessRouteEnvelope,
} from "@opensteer/deployment-authority";
import { homeConnectionOrigins } from "../browser/home-addresses.js";
import type { BrowserSourceService } from "../browser/browser-source-service.js";
import type { PasswordSignInService } from "../browser/password-sign-in-service.js";
import type { CommandProposal } from "../commands/actor.js";
import { exchangeRouteOrigin } from "../access/session-exchange-routes.js";
import { anonymousClientAddress } from "../identity/anonymous-client-address.js";
import { hostInternalRoutePaths } from "./internal-routes.js";

export interface BrowserSourceRpcOptions {
  readonly service: BrowserSourceService;
  /** The person's answers to saved-login and card Requests. */
  readonly passwords: Pick<PasswordSignInService, "get" | "respond">;
  /** Used to re-admit an approved agent Request right before a sign-in copy writes. */
  readonly database?: Kysely<DatabaseSchema> | undefined;
  readonly revalidateSession: (context: HostApiServerContext) => Promise<void>;
  readonly canonicalOrigin: string;
  readonly authority: HostDiscoveryEnvelope;
  /** Personal Deployments offer Chrome on the same Mac the loopback origin too. */
  readonly personal: boolean;
  readonly deploymentName: () => Promise<string>;
  readonly currentRoute: () => Promise<PersonalHostAccessRouteEnvelope | null>;
  readonly signInvitation: (bytes: Uint8Array) => string;
}

export function createBrowserSourceRpcHandlers(
  options: BrowserSourceRpcOptions,
): Pick<
  HostApiHandlers,
  "browser.sources.get" | "browser.sources.inspect" | "browser.password-sign-in.get"
> {
  return {
    "browser.password-sign-in.get": async (input, context) => {
      context.setHeader("cache-control", "no-store");
      return rpcSuccess(
        await options.passwords.get({
          ownerId: requireOwner(context),
          requestId: input.requestId,
        }),
      );
    },
    "browser.sources.get": async (_input, context) =>
      rpcSuccess(
        hostApi["browser.sources.get"].success.parse(
          await options.service.listState({ ownerId: requireOwner(context) }),
        ),
      ),
    "browser.sources.inspect": async (input, context) =>
      rpcSuccess(
        hostApi["browser.sources.inspect"].success.parse(
          await options.service.inspect({ ownerId: requireOwner(context), url: input.url }),
        ),
      ),
  };
}

export type BrowserSourceCommand = Extract<
  HostApiCommand,
  {
    readonly type:
      | `browser.source.${string}`
      | "browser.site.remove"
      | "browser.session.sign-in"
      | "browser.sign-in.copy"
      | "browser.sign-in.respond"
      | "browser.password-sign-in.respond";
  }
>;

export function isBrowserSourceCommand(command: HostApiCommand): command is BrowserSourceCommand {
  return (
    command.type.startsWith("browser.source.") ||
    command.type === "browser.site.remove" ||
    command.type === "browser.session.sign-in" ||
    command.type === "browser.sign-in.copy" ||
    command.type === "browser.sign-in.respond" ||
    command.type === "browser.password-sign-in.respond"
  );
}

/** A paired Chrome's name, its removal, or a browser sign-in copy, for the person or an admitted agent. */
export async function ownerBrowserSourceCommand(
  options: Pick<BrowserSourceRpcOptions, "service">,
  ownerId: UserId,
  command: Extract<
    BrowserSourceCommand,
    { type: "browser.source.rename" | "browser.source.revoke" | "browser.sign-in.copy" }
  >,
  copy?: {
    readonly callerKey?: string | undefined;
    readonly readmit?: (() => Promise<void>) | undefined;
  },
): Promise<HostApiCommandOutput> {
  if (command.type === "browser.source.rename")
    await options.service.renameSource({ ownerId, sourceId: command.sourceId, name: command.name });
  else if (command.type === "browser.source.revoke")
    await options.service.revokeSource({ ownerId, sourceId: command.sourceId });
  else
    return {
      type: command.type,
      ...(await options.service.copySignIns({
        ...(copy?.callerKey ? { callerKey: copy.callerKey } : {}),
        from: command.from,
        idempotencyKey: command.idempotencyKey,
        ownerId,
        ...(copy?.readmit ? { readmit: copy.readmit } : {}),
        ...(command.sites ? { sites: command.sites } : {}),
        to: command.to,
      })),
    };
  return { type: command.type };
}

export async function handleBrowserSourceCommand(
  options: BrowserSourceRpcOptions,
  command: BrowserSourceCommand,
  context: HostApiServerContext,
  proposal?: CommandProposal,
): Promise<HostApiCommandOutput> {
  const ownerId = requireOwner(context);
  switch (command.type) {
    case "browser.source.pair":
      return {
        type: command.type,
        pairing: await createPairing(options, ownerId, context, command.replaceSourceId ?? null),
      };
    case "browser.source.rename":
    case "browser.source.revoke":
      return ownerBrowserSourceCommand(options, ownerId, command);
    case "browser.sign-in.copy":
      return ownerBrowserSourceCommand(options, ownerId, command, {
        callerKey: proposal ? `request:${proposal.requestId}` : "person",
        ...(proposal?.readmit && options.database
          ? { readmit: () => proposal.readmit!(options.database!) }
          : {}),
      });
    case "browser.site.remove":
      await options.service.removeSite({
        ownerId,
        site: command.site,
        deploymentId: options.authority.document.deploymentId,
      });
      return { type: command.type };
    case "browser.session.sign-in": {
      const { database } = options;
      const readmit = proposal?.readmit;
      if (proposal && (!readmit || !database))
        throw raisedBeforeEffect(
          new OpensteerError({ code: "forbidden", message: "Cannot verify this proposal." }),
        );
      return {
        type: command.type,
        outcome: await options.service.sessionSignIn({
          idempotencyKey: command.idempotencyKey,
          ownerId,
          ...(command.surfaceId ? { surfaceId: command.surfaceId } : {}),
          ...(readmit && database ? { readmitProposal: () => readmit(database) } : {}),
          sessionId: command.sessionId,
          sourceId: command.sourceId,
          url: command.url,
        }),
      };
    }
    case "browser.sign-in.respond": {
      if (command.expectedRevision === undefined)
        throw new OpensteerError({
          code: "bad_request",
          reason: "request-review-required",
          message: "Review the current Request before answering.",
        });
      return {
        type: command.type,
        outcome: await options.service.respond({
          decision: command.decision,
          expectedRevision: command.expectedRevision,
          ...(context.session ? { settlementSessionId: context.session.id } : {}),
          ownerId,
          requestId: command.requestId,
        }),
      };
    }
    case "browser.password-sign-in.respond": {
      if (!context.session)
        throw new OpensteerError({
          code: "unauthorized",
          message: "Sign in to answer this Request.",
        });
      const expectedRevision = command.expectedRevision;
      if (expectedRevision === undefined)
        throw new OpensteerError({
          code: "bad_request",
          reason: "request-review-required",
          message: "Review the current Request before answering.",
        });
      return {
        type: command.type,
        ...(await options.passwords.respond({
          ownerId,
          requestId: command.requestId,
          decision: command.decision,
          expectedRevision,
          sessionId: context.session.id,
          revalidate: () => options.revalidateSession(context),
        })),
      };
    }
  }
}

/** Sign only the destinations Chrome can use, with the same route the pairing stores. */
async function createPairing(
  options: BrowserSourceRpcOptions,
  ownerId: UserId,
  context: HostApiServerContext,
  replaceSourceId: import("@opensteer/core").BrowserSourceId | null = null,
): Promise<BrowserSourcePairing> {
  const loopback = isLoopbackHostname(new URL(options.canonicalOrigin).hostname);
  const route = options.personal ? await options.currentRoute() : null;
  const origins = homeConnectionOrigins(
    options.canonicalOrigin,
    options.personal,
    route?.document.route.origin ?? null,
  );
  const pairing = await options.service.createPairing({
    ownerId,
    // What the Home verified about the caller: its sign-in, and whether it reached a Personal
    // Home on this same Mac through the loopback origin (a remote route is another surface).
    caller: {
      sessionId: context.session?.id ?? null,
      onThisMac: options.personal && loopback && context.surface === "canonical",
    },
    route,
    replaceSourceId,
  });
  const document: BrowserSourceInvitationDocument = {
    version: 2,
    destinations: origins.map((origin) => ({
      origin,
      route: origin === route?.document.route.origin ? route : null,
    })),
    deploymentName: await options.deploymentName(),
    code: pairing.code,
    expiresAt: pairing.expiresAt,
    authority: options.authority,
  };
  return {
    destinations: document.destinations.map((destination) => ({
      origin: destination.origin,
      remote: destination.route !== null,
    })),
    expiresAt: pairing.expiresAt,
    pairingId: pairing.pairingId,
    invitation: encodeBrowserSourceInvitation({
      ...document,
      signature: options.signInvitation(browserSourceInvitationSigningBytes(document)),
    }),
  };
}

/** Source credentials authorize this wire only; they are never client or Run credentials. */
export function registerBrowserSourceWire(
  app: FastifyInstance,
  service: BrowserSourceService,
  canonicalOrigin: string,
): void {
  for (const path of [
    hostInternalRoutePaths.browserSourcePair,
    hostInternalRoutePaths.browserSourcePairChallenge,
  ]) {
    app.options(path, protocolRoute(), async (request, reply) => {
      if (!setBrowserSourceExtensionCors(reply, request.headers.origin)) {
        return reply.status(403).send();
      }
      return reply
        .header("access-control-allow-methods", "POST, OPTIONS")
        .header("access-control-allow-headers", "content-type")
        .status(204)
        .send();
    });
  }
  app.post(
    hostInternalRoutePaths.browserSourcePairChallenge,
    { config: { browser: "protocol" }, bodyLimit: 1_024 },
    async (request, reply) => {
      if (!setBrowserSourceExtensionCors(reply, request.headers.origin))
        return reply.status(403).send();
      void reply.header("cache-control", "no-store");
      return BrowserSourcePairChallengeResultSchema.parse(
        await service.pairChallenge(
          request.body,
          browserSourceIngressOrigin(request, canonicalOrigin),
          anonymousClientAddress(request),
        ),
      );
    },
  );
  app.post(
    hostInternalRoutePaths.browserSourcePair,
    { config: { browser: "protocol" }, bodyLimit: 4_096 },
    async (request, reply) => {
      if (!setBrowserSourceExtensionCors(reply, request.headers.origin))
        return reply.status(403).send();
      void reply.header("cache-control", "no-store");
      return BrowserSourcePairResultSchema.parse(
        await service.pair(
          request.body,
          browserSourceIngressOrigin(request, canonicalOrigin),
          anonymousClientAddress(request),
        ),
      );
    },
  );
  app.get(
    hostInternalRoutePaths.browserSourceConnect,
    { config: { browser: "protocol" }, websocket: true },
    (socket, request) => {
      if (
        request.headers.origin &&
        !/^chrome-extension:\/\/[a-p]{32}$/u.test(request.headers.origin)
      ) {
        socket.close(1008, "Extension origin required");
        return;
      }
      try {
        service.acceptSocket(
          socket,
          browserSourceIngressOrigin(request, canonicalOrigin),
          anonymousClientAddress(request),
          new URL(request.url, "http://upgrade.invalid").searchParams,
        );
      } catch {
        socket.close(1008, "Invalid source route");
      }
    },
  );
}

function browserSourceIngressOrigin(request: FastifyRequest, canonicalOrigin: string): string {
  // Routers need only preserve Host for the Deployment's canonical authority.
  // Personal remote routes still require the exact external scheme and Host.
  if (request.headers.host === new URL(canonicalOrigin).host) return canonicalOrigin;
  return exchangeRouteOrigin(request);
}

function requireOwner(context: HostApiServerContext) {
  if (!context.session)
    throw new OpensteerError({
      code: "unauthorized",
      message: "Sign in to use Chrome sign-ins",
    });
  return context.session.user.id;
}

/** Chrome grants host access to extension workers; this also covers preflighted installs. */
export function setBrowserSourceExtensionCors(
  reply: FastifyReply,
  origin: string | undefined,
): boolean {
  if (!origin || !/^chrome-extension:\/\/[a-p]{32}$/u.test(origin)) return false;
  void reply.header("access-control-allow-origin", origin);
  void reply.header("vary", "Origin");
  return true;
}
