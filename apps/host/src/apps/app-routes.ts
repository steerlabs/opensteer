import { Readable } from "node:stream";
import { hostInternalRoutePaths } from "../server/internal-routes.js";
import { unversionedRoute } from "../server/unversioned-route.js";
import { appTunnelMaxFrameBytes, PluginIdSchema } from "@opensteer/protocol";
import { appCorsHeaders } from "./app-proxy.js";
import {
  appFrameAncestors,
  appFrameContentSecurityPolicy,
  appFrameHeaders,
} from "@opensteer/shared/appFrame";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { PluginPages } from "../plugins/plugin-pages.js";
import type { AppService } from "./app-service.js";

/** The one route every plugin page is served from; its token is the authority. */
const pageRoute = "/v1/plugin-pages";

export function registerAppRoutes(
  app: FastifyInstance,
  apps: Pick<AppService, "acceptTunnel">,
  pages?: Pick<PluginPages, "authorizeView" | "response">,
  /** The Home's own origins its web app frames these from, besides the one serving them. */
  framingOrigins: () => readonly string[] = () => [],
): void {
  if (pages)
    void app.register(async (proxy) => {
      proxy.removeAllContentTypeParsers();
      proxy.addContentTypeParser("*", (_request, payload, done) => done(null, payload));
      proxy.all(
        `${pageRoute}/:appId/:theme/:token/*`,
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
              appId: PluginIdSchema,
              theme: z.enum(["light", "dark"]),
              token: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
              "*": z.string(),
            })
            .safeParse(request.params);
          if (!parsed.success) return reply.code(404).send("App not found");
          const { appId, theme, token } = parsed.data;
          const prefix = `${pageRoute}/${appId}/${theme}/${token}`;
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
              await pages.authorizeView(appId, token);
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
            const result = await pages.response({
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
