import { Readable } from "node:stream";
import { hostInternalRoutePaths } from "../server/internal-routes.js";
import { unversionedRoute } from "../server/unversioned-route.js";
import { appTunnelMaxFrameBytes } from "@opensteer/protocol";
import { appCorsHeaders } from "./app-proxy.js";
import {
  AppIdSchema,
  type AppApiGrantAccess,
  type AppId,
  type AppUiSlot,
  type UserId,
} from "@opensteer/core";
import {
  rpcSuccess,
  type AppCommand,
  type AppCommandResult,
  type HostApiServerContext,
} from "@opensteer/protocol";
import type { AppTheme } from "@opensteer/shared/appFrame";
import type { AppsListInputSchema } from "@opensteer/protocol";
import {
  appFrameAncestors,
  appFrameContentSecurityPolicy,
  appFrameHeaders,
} from "@opensteer/shared/appFrame";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireSession } from "../server/rpc-context.js";
import type { AppGateway } from "./app-gateway.js";
import type { AppService } from "./app-service.js";

export function createAppHandlers(
  apps: Pick<
    AppService,
    | "read"
    | "list"
    | "view"
    | "hostedLogs"
    | "listVersions"
    | "grantApiAccess"
    | "revokeApiAccess"
    | "rollback"
    | "listSurfaces"
    | "bindSurface"
    | "resetSurface"
  >,
  gateway?: Pick<AppGateway, "entryUrl" | "requireAppAddress">,
  /** Ends a move this Home is sealed for before a revocation applies (`SealedHome`). */
  beforeNarrowing: () => Promise<void> = async () => {},
) {
  return {
    "apps.list": async (input: AppsListInput, context: HostApiServerContext) =>
      rpcSuccess({
        apps: await apps.list(
          { kind: "person", ownerId: requireSession(context).user.id },
          input.query,
        ),
      }),
    "apps.get": async (input: { appId: string }, context: HostApiServerContext) =>
      rpcSuccess(
        await apps.read(requireSession(context).user.id, input.appId, { refreshCloud: true }),
      ),
    "apps.hosted.logs": async (input: { appId: string }, context: HostApiServerContext) =>
      rpcSuccess(await apps.hostedLogs(requireSession(context).user.id, input.appId)),
    "apps.view": async (
      input: { appId: string; theme: AppTheme },
      context: HostApiServerContext,
    ) => {
      const session = requireSession(context);
      gateway?.requireAppAddress();
      const view = await apps.view(session.user.id, input.appId, input.theme);
      const entryUrl = gateway?.entryUrl(input.appId, session, input.theme, context.headers);
      return rpcSuccess({ ...view, ...(entryUrl ? { entryUrl } : {}) });
    },
    "apps.versions": async (input: { appId: AppId }, context: HostApiServerContext) =>
      rpcSuccess({
        versions: await apps.listVersions(requireSession(context).user.id, input.appId),
      }),
    "apps.api.grant": async (
      input: { appId: AppId; version: number; access: AppApiGrantAccess },
      context: HostApiServerContext,
    ) =>
      rpcSuccess(
        await apps.grantApiAccess(
          requireSession(context).user.id,
          input.appId,
          input.version,
          input.access,
        ),
      ),
    "apps.api.revoke": async (
      input: { appId: AppId; version?: number | undefined },
      context: HostApiServerContext,
    ) => {
      const ownerId = requireSession(context).user.id;
      // The person's own app (not_found otherwise) before a move may stop for it.
      await apps.read(ownerId, input.appId);
      await beforeNarrowing();
      return rpcSuccess(await apps.revokeApiAccess(ownerId, input.appId, input.version));
    },
    "apps.rollback": async (
      input: { appId: AppId; version: number },
      context: HostApiServerContext,
    ) =>
      rpcSuccess(await apps.rollback(requireSession(context).user.id, input.appId, input.version)),
    "apps.surfaces.list": async (_input: Record<string, never>, context: HostApiServerContext) =>
      rpcSuccess({
        surfaces: await apps.listSurfaces(requireSession(context).user.id),
      }),
    "apps.surface.bind": async (
      input: { slot: AppUiSlot; appId: AppId },
      context: HostApiServerContext,
    ) => {
      const userId = requireSession(context).user.id;
      await apps.bindSurface(userId, input.slot, input.appId);
      return rpcSuccess({ surfaces: await apps.listSurfaces(userId) });
    },
    "apps.surface.reset": async (input: { slot: AppUiSlot }, context: HostApiServerContext) => {
      const userId = requireSession(context).user.id;
      await apps.resetSurface(userId, input.slot);
      return rpcSuccess({ surfaces: await apps.listSurfaces(userId) });
    },
  };
}

/** The person's app commands; each one goes through `commands.dispatch`. */
export async function handleAppCommand(
  apps: Pick<
    AppService,
    | "rename"
    | "start"
    | "stop"
    | "delete"
    | "grantAccess"
    | "revokeAccess"
    | "deployHosted"
    | "cancelHosted"
    | "removeHosted"
  >,
  command: AppCommand,
  ownerId: UserId,
): Promise<AppCommandResult> {
  const actor = { kind: "person", ownerId } as const;
  switch (command.type) {
    case "app.access.grant":
      return apps.grantAccess(actor, command);
    case "app.access.revoke":
      return apps.revokeAccess(actor, command);
    case "app.host.deploy":
      return { type: command.type, app: await apps.deployHosted(actor, command) };
    case "app.host.cancel":
      return { type: command.type, app: await apps.cancelHosted(actor, command) };
    case "app.host.remove":
      return { type: command.type, app: await apps.removeHosted(actor, command) };
    case "app.rename":
      return { type: command.type, app: await apps.rename(ownerId, command.appId, command.name) };
    case "app.start":
      return { type: command.type, app: await apps.start(actor, command.appId) };
    case "app.stop":
      return { type: command.type, app: await apps.stop(actor, command.appId) };
    case "app.delete":
      await apps.delete(actor, command.appId);
      return { type: command.type, appId: command.appId, deleted: true };
  }
}

/** This download has its own capability; ambient Opensteer credentials confer no access. */
type AppsListInput = z.infer<typeof AppsListInputSchema>;

export function registerAppRoutes(
  app: FastifyInstance,
  apps: Pick<AppService, "authorizeView" | "response" | "acceptTunnel">,
  pages?: import("../plugins/plugin-pages.js").PluginPages,
  /** The Home's own origins its web app frames these from, besides the one serving them. */
  framingOrigins: () => readonly string[] = () => [],
): void {
  void app.register(async (proxy) => {
    proxy.removeAllContentTypeParsers();
    proxy.addContentTypeParser("*", (_request, payload, done) => done(null, payload));
    const targets = [
      { route: "/v1/apps", target: apps },
      ...(pages ? [{ route: "/v1/plugin-pages", target: pages }] : []),
    ];
    for (const { route, target } of targets)
      proxy.all(
        `${route}/:appId/:theme/:token/*`,
        // An app's own frame loads these documents and resources; its token is the authority.
        { logLevel: "silent", bodyLimit: 32 * 1_024 * 1_024, config: unversionedRoute },
        async (request, reply) => {
          for (const [name, value] of Object.entries({ ...appFrameHeaders(), ...appCorsHeaders }))
            reply.header(name, value);
          // Framed by the Home's own web app and nothing else (M3).
          const ancestors = appFrameAncestors(framingOrigins());
          reply.header("content-security-policy", `${appFrameContentSecurityPolicy}; ${ancestors}`);
          if (request.headers["service-worker"] !== undefined) {
            return reply
              .code(403)
              .type("text/plain")
              .send("Service workers are not permitted in Opensteer apps.");
          }
          const parsed = z
            .object({
              appId: AppIdSchema,
              theme: z.enum(["light", "dark"]),
              token: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
              "*": z.string(),
            })
            .safeParse(request.params);
          if (!parsed.success) return reply.code(404).send("App not found");
          const { appId, theme, token } = parsed.data;
          const prefix = `${route}/${appId}/${theme}/${token}`;
          const host = request.headers.host;
          // Explicit HTTP sources also match HTTPS, including behind TLS-terminating ingress.
          if (host && /^[A-Za-z0-9.[\]:_-]+$/u.test(host))
            reply.header(
              "content-security-policy",
              `${appFrameContentSecurityPolicy.replace(
                "connect-src 'self'",
                `connect-src 'self' http://${host}`,
              )}; ${ancestors}`,
            );
          const controller = new AbortController();
          const abort = () => controller.abort(new Error("App viewer disconnected"));
          const close = () => {
            if (!reply.raw.writableFinished) abort();
          };
          request.raw.once("aborted", abort);
          reply.raw.once("close", close);
          reply.raw.once("finish", () => {
            request.raw.off("aborted", abort);
            reply.raw.off("close", close);
          });
          try {
            if (request.method === "OPTIONS" && request.headers["access-control-request-method"]) {
              const latest = await target.authorizeView(appId, token);
              if ("version" in latest && !latest.version.server)
                return reply.code(404).type("text/plain").send("App not found");
              reply.header(
                "access-control-allow-methods",
                request.headers["access-control-request-method"],
              );
              const requested = request.headers["access-control-request-headers"];
              if (typeof requested === "string")
                reply.header("access-control-allow-headers", requested);
              return reply.code(204).send();
            }
            const path = request.raw.url!.slice(prefix.length) || "/";
            const result = await target.response({
              appId,
              token,
              theme,
              prefix,
              path,
              method: request.method,
              headers: request.headers,
              body: request.body instanceof Readable ? request.body : request.raw,
              signal: controller.signal,
            });
            for (const [name, value] of Object.entries(result.headers))
              if (name.toLowerCase() !== "content-security-policy") reply.header(name, value);
            return reply.code(result.status).send(result.body);
          } catch {
            if (controller.signal.aborted) return reply;
            return reply.code(404).type("text/plain").send("App not found");
          }
        },
      );
  });
  app.get(
    hostInternalRoutePaths.appTunnel,
    { websocket: true, logLevel: "silent" },
    (socket, request) => {
      const ticket = z
        .object({ ticket: z.string().regex(/^[A-Za-z0-9_-]{43}$/u) })
        .safeParse(request.query);
      if (!ticket.success) {
        socket.close(1008, "App tunnel unavailable");
        return;
      }
      socket.on("message", (bytes) => {
        const size = Array.isArray(bytes)
          ? bytes.reduce((n, part) => n + part.length, 0)
          : bytes.byteLength;
        if (size > appTunnelMaxFrameBytes) socket.terminate();
      });
      apps.acceptTunnel(ticket.data.ticket, socket);
    },
  );
}
