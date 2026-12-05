import Fastify, { type FastifyInstance } from "fastify";
import type { HostedAppsRole } from "./config.js";
import { registerHostedAppsControlRoutes } from "./control/routes.js";
import type { PublishTokenVerifier } from "./crypto/publish-token.js";
import type { HostedAppsEventBus } from "./database/connection.js";
import type { HostedAppsStore } from "./database/store.js";
import { HostedAppsEdgeGateway } from "./edge/gateway.js";
import { HostedAppsError } from "./errors.js";
import type { HostedAppRuntime } from "./runtime/fly-runtime.js";
import type { ObjectStorage } from "./storage/object-storage.js";
import type { HostedAppsWorker } from "./worker/worker.js";

export interface CreateHostedAppsServerOptions {
  readonly role: HostedAppsRole;
  readonly store: HostedAppsStore;
  readonly storage: ObjectStorage;
  readonly hostedAppsDomain: string;
  readonly publishHost?: string;
  readonly secureCookies?: boolean;
  readonly eventBus?: HostedAppsEventBus;
  readonly tokenVerifier?: PublishTokenVerifier;
  readonly runtime?: HostedAppRuntime;
  readonly worker?: HostedAppsWorker;
  readonly internalToken?: string;
}

export async function createHostedAppsServer(options: CreateHostedAppsServerOptions): Promise<{
  readonly app: FastifyInstance;
  readonly gateway?: HostedAppsEdgeGateway;
  close(): Promise<void>;
}> {
  const app = Fastify({
    logger: false,
    requestIdHeader: false,
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof HostedAppsError) {
      return reply.status(error.statusCode).send({
        error: { code: error.code, message: error.message },
      });
    }
    const status =
      typeof (error as { statusCode?: unknown }).statusCode === "number"
        ? (error as { statusCode: number }).statusCode
        : 500;
    return reply.status(status).send({
      error: {
        code: status === 413 ? "payload_too_large" : "internal",
        message: status >= 500 ? "Internal server error" : (error as Error).message,
      },
    });
  });

  const enableEdge = options.role === "edge" || options.role === "all";
  const enableControl = options.role === "publisher" || options.role === "all";
  const publishHost = options.publishHost?.toLowerCase();

  let gateway: HostedAppsEdgeGateway | undefined;
  if (enableEdge) {
    gateway = new HostedAppsEdgeGateway({
      store: options.store,
      storage: options.storage,
      hostedAppsDomain: options.hostedAppsDomain,
      ...(options.eventBus ? { eventBus: options.eventBus } : {}),
      ...(options.secureCookies !== undefined ? { secureCookies: options.secureCookies } : {}),
    });

    app.addHook("onRequest", async (request, reply) => {
      const host = stripPort(request.headers.host);
      if (publishHost && host === publishHost) return;
      if (!gateway!.ownsHost(request.headers.host)) return;
      reply.hijack();
      try {
        await gateway!.handleHttp(request.raw, reply.raw);
      } catch (error) {
        console.error(
          "Hosted app gateway request failed",
          error instanceof Error ? error.name : "unknown",
        );
        if (reply.raw.headersSent) reply.raw.destroy();
        else reply.raw.writeHead(502, { "cache-control": "no-store" }).end("App unavailable");
      }
    });

    app.server.on("upgrade", (request, socket, head) => {
      const host = stripPort(request.headers.host);
      if ((publishHost && host === publishHost) || !gateway!.ownsHost(request.headers.host)) {
        socket.destroy();
        return;
      }
      void gateway!.handleUpgrade(request, socket, head).catch(() => {
        socket.destroy();
      });
    });
  }

  app.get("/healthz", async () => ({ ok: true, role: options.role }));

  if (enableControl) {
    if (!options.tokenVerifier) {
      throw new Error("tokenVerifier is required when control routes are enabled");
    }
    if (publishHost) {
      app.addHook("onRequest", (request, reply, done) => {
        if (request.url === "/healthz" || stripPort(request.headers.host) === publishHost) {
          done();
          return;
        }
        void reply.code(404).send();
      });
    }
    registerHostedAppsControlRoutes(app, {
      store: options.store,
      storage: options.storage,
      tokenVerifier: options.tokenVerifier,
      ...(options.eventBus ? { eventBus: options.eventBus } : {}),
      ...(options.runtime ? { runtime: options.runtime } : {}),
      ...(options.worker ? { worker: options.worker } : {}),
      ...(options.internalToken ? { internalToken: options.internalToken } : {}),
    });
  }

  return {
    app,
    ...(gateway ? { gateway } : {}),
    async close() {
      gateway?.close();
      await app.close();
    },
  };
}

function stripPort(hostHeader: string | undefined): string {
  if (!hostHeader) return "";
  const trimmed = hostHeader.trim().toLowerCase();
  const colon = trimmed.indexOf(":");
  return colon >= 0 ? trimmed.slice(0, colon) : trimmed;
}
