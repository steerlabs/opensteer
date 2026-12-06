import { AppIdSchema, type AppId } from "@opensteer/core";
import {
  CancelHostedAppRequestSchema,
  ControlPlaneAccountIdSchema,
  HostedAppDeployRequestSchema,
  HostedAppOperationIdSchema,
  HostedAppUploadRequestSchema,
  GrantHostedAppAccessRequestSchema,
  hostedAppCapabilitiesPath,
  hostedAppUploadLifetimeSeconds,
  hostedAppMaxArchiveBytes,
  hostedAppMaxDeployMetaBytes,
  hostedAppsListPath,
  RegisterHostedAppRequestSchema,
  RevokeHostedAppAccessRequestSchema,
} from "@opensteer/control-plane-protocol";
import { AppArchiveError, appArchiveSha256, extractAppArchive } from "@opensteer/shared/appArchive";
import { timingSafeEqual } from "node:crypto";
import { extname } from "node:path";
import type { FastifyInstance } from "fastify";
import type { PublishTokenVerifier } from "../crypto/publish-token.js";
import type { HostedAppsEventBus } from "../database/connection.js";
import type { HostedAppsStore } from "../database/store.js";
import { HostedAppsError } from "../errors.js";
import type { HostedAppRuntime } from "../runtime/fly-runtime.js";
import type { ObjectStorage } from "../storage/object-storage.js";
import type { HostedAppsWorker } from "../worker/worker.js";

const maxLogsResponseBytes = 128 * 1_024;

export interface RegisterHostedAppsControlRoutesDependencies {
  readonly store: HostedAppsStore;
  readonly storage: ObjectStorage;
  readonly tokenVerifier: PublishTokenVerifier;
  readonly eventBus?: HostedAppsEventBus;
  readonly runtime?: HostedAppRuntime;
  readonly worker?: HostedAppsWorker;
  readonly internalToken?: string;
}

export function registerHostedAppsControlRoutes(
  app: FastifyInstance,
  deps: RegisterHostedAppsControlRoutesDependencies,
): void {
  app.get(hostedAppCapabilitiesPath, async (request, reply) => {
    const auth = await deps.tokenVerifier.verifyAuthorization(request.headers.authorization);
    return reply.header("cache-control", "no-store").send({
      enabled: true,
      hostedAppsDomain: deps.store.hostedAppsDomain,
      maxAppsPerAccount: auth.maxApps,
      maxArchiveBytes: hostedAppMaxArchiveBytes,
      unsharedGraceDays: deps.store.unsharedGraceDays,
      idleArchiveDays: deps.store.idleArchiveDays,
    });
  });

  app.get(hostedAppsListPath, async (request, reply) => {
    const auth = await deps.tokenVerifier.verifyAuthorization(request.headers.authorization);
    const hostedApps = await deps.store.listByDeployment(auth.accountId, auth.deploymentId);
    return reply.header("cache-control", "no-store").send({ hostedApps });
  });

  app.get<{ Params: { appId: string } }>("/v1/apps/:appId", async (request, reply) => {
    const auth = await deps.tokenVerifier.verifyAuthorization(request.headers.authorization);
    const appId = parseAppIdParam(request.params.appId);
    const hostedApp = await deps.store.getSummary(auth.accountId, auth.deploymentId, appId);
    if (!hostedApp) throw new HostedAppsError("not_found", "Hosted app was not found");
    return reply.header("cache-control", "no-store").send({ hostedApp });
  });

  app.put<{ Params: { appId: string } }>("/v1/apps/:appId", async (request, reply) => {
    const auth = await deps.tokenVerifier.verifyAuthorization(request.headers.authorization);
    const appId = parseAppIdParam(request.params.appId);
    const parsed = RegisterHostedAppRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new HostedAppsError("bad_request", "Invalid hosted app registration payload");
    }
    const hostedApp = await deps.store.register({
      accountId: auth.accountId,
      issuedAt: auth.issuedAt,
      deploymentId: auth.deploymentId,
      appId,
      name: parsed.data.name,
      kind: parsed.data.kind,
      maxApps: auth.maxApps,
    });
    return reply.header("cache-control", "no-store").send({ hostedApp });
  });

  app.post<{ Params: { appId: string } }>("/v1/apps/:appId/upload", async (request, reply) => {
    const auth = await deps.tokenVerifier.verifyAuthorization(request.headers.authorization);
    const appId = parseAppIdParam(request.params.appId);
    const input = HostedAppUploadRequestSchema.safeParse(request.body);
    if (!input.success) throw new HostedAppsError("bad_request", "Invalid app upload request");
    const { hostedAppId, sizeBytes, operationId } = input.data;
    const uploadId = await deps.store.reserveUpload({
      accountId: auth.accountId,
      deploymentId: auth.deploymentId,
      appId,
      hostedAppId,
      ...(operationId ? { operationId } : {}),
    });
    return reply.header("cache-control", "no-store").send({
      uploadId,
      url: deps.storage.uploadUrl(
        `uploads/${hostedAppId}/${uploadId}.tar.gz`,
        sizeBytes,
        hostedAppUploadLifetimeSeconds,
      ),
    });
  });

  app.post<{ Params: { appId: string } }>(
    "/v1/apps/:appId/deploy",
    { bodyLimit: hostedAppMaxDeployMetaBytes },
    async (request, reply) => {
      const auth = await deps.tokenVerifier.verifyAuthorization(request.headers.authorization);
      const appId = parseAppIdParam(request.params.appId);
      const parsed = HostedAppDeployRequestSchema.safeParse(request.body);
      if (!parsed.success || parsed.data.metadata.appId !== appId) {
        throw new HostedAppsError("bad_request", "Invalid app deploy request");
      }
      const { metadata, uploadId } = parsed.data;
      const timeout = AbortSignal.timeout(hostedAppUploadLifetimeSeconds * 1_000);
      const { preparation, replayed, released } = await deps.store.prepareDeploy({
        ...auth,
        metadata,
        uploadId,
      });
      const stagedArchive = "uploads/" + preparation.publishedAppId + "/" + uploadId + ".tar.gz";
      if (replayed) {
        // The attempt is already recorded with its own files. Only an upload this request reserved
        // and released is unused; the recorded attempt's own upload may still be in preparation.
        if (released) await deps.storage.delete(stagedArchive).catch(() => undefined);
        const hostedApp = await deps.store.getSummaryById(preparation.publishedAppId);
        if (!hostedApp) throw new HostedAppsError("not_found", "Hosted app was not found");
        return reply.header("cache-control", "no-store").send({ hostedApp });
      }
      const abort = new AbortController();
      const abortPreparation = () => abort.abort();
      const signal = AbortSignal.any([timeout, abort.signal]);
      const unsubscribe = deps.eventBus?.subscribe((event) => {
        if (
          (event.type === "deploy.cancelled" && event.deployId === preparation.id) ||
          (event.type === "app.deleting" && event.hostedAppId === preparation.publishedAppId)
        ) {
          abortPreparation();
        }
      });
      reply.raw.once("close", abortPreparation);
      try {
        if (preparation.staticPrefix) {
          const source = await deps.storage.get(stagedArchive, {
            maxBytes: hostedAppMaxArchiveBytes,
            signal,
          });
          if (!source) throw new HostedAppsError("bad_request", "App upload was not found");
          let entries: ReturnType<typeof extractAppArchive>;
          try {
            // A publish ships exactly the archive it names, never other bytes put in its place.
            entries = extractAppArchive(source.body, {
              expectedSha256: preparation.sourceSha256,
            });
          } catch (error) {
            throw archiveRefusal(error, "Static app archive is invalid");
          }
          if (!entries.some((entry) => entry.path === "index.html")) {
            throw new HostedAppsError(
              "bad_request",
              "Static app archive must contain index.html at its root",
            );
          }

          for (let offset = 0; offset < entries.length; offset += 16) {
            signal.throwIfAborted();
            // Settle the whole batch before retiring the attempt, including after a partial write.
            const writes = await Promise.allSettled(
              entries.slice(offset, offset + 16).map((entry) =>
                deps.storage.put(preparation.staticPrefix + entry.path, entry.content, {
                  contentType: contentTypeForPath(entry.path),
                  signal,
                }),
              ),
            );
            const failed = writes.find((write) => write.status === "rejected");
            if (failed) throw failed.reason;
          }
        } else if (preparation.archiveKey) {
          const source = await deps.storage.get(stagedArchive, {
            maxBytes: hostedAppMaxArchiveBytes,
            signal,
          });
          if (!source) throw new HostedAppsError("bad_request", "App upload was not found");
          let digest: string;
          try {
            digest = appArchiveSha256(source.body);
          } catch (error) {
            throw archiveRefusal(error, "Server app archive is invalid");
          }
          if (digest !== preparation.sourceSha256) throw archiveRefusal(null, "");
          // Queue exactly the verified bytes: the upload URL may still accept another write.
          await deps.storage.put(preparation.archiveKey, source.body, {
            contentType: "application/gzip",
            signal,
          });
        }

        signal.throwIfAborted();
        const hostedApp = await deps.store.commitPreparedDeploy(
          preparation,
          uploadId,
          metadata.name,
        );
        if (preparation.kind === "static") {
          void deps.worker?.retireDeployRuntime(preparation.id).catch(console.error);
        }
        await deps.storage.delete(stagedArchive).catch(() => undefined);
        return reply.header("cache-control", "no-store").send({ hostedApp });
      } catch (error) {
        await deps.store
          .failPreparedDeploy(
            preparation,
            uploadId,
            error instanceof HostedAppsError ? error.message : "Could not prepare the app upload.",
          )
          .catch(console.error);
        if (signal.aborted) {
          throw new HostedAppsError("conflict", "This app publish expired or was cancelled");
        }
        throw error;
      } finally {
        unsubscribe?.();
        reply.raw.off("close", abortPreparation);
      }
    },
  );

  app.post<{ Params: { appId: string } }>("/v1/apps/:appId/cancel", async (request, reply) => {
    const auth = await deps.tokenVerifier.verifyAuthorization(request.headers.authorization);
    const appId = parseAppIdParam(request.params.appId);
    const parsed = CancelHostedAppRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new HostedAppsError("bad_request", "Invalid cancel request payload");
    }
    const result = await deps.store.cancelActiveDeploy({
      accountId: auth.accountId,
      deploymentId: auth.deploymentId,
      appId,
      ...(parsed.data.removeIfNeverLive !== undefined
        ? { removeIfNeverLive: parsed.data.removeIfNeverLive }
        : {}),
      ...(parsed.data.operationId !== undefined ? { operationId: parsed.data.operationId } : {}),
    });
    return reply.header("cache-control", "no-store").send({
      cancelled: result.cancelled,
      removed: result.removed,
      hostedApp: result.summary,
      ...(result.operation !== undefined ? { operation: result.operation } : {}),
    });
  });

  app.get<{ Params: { appId: string; operationId: string } }>(
    "/v1/apps/:appId/operations/:operationId",
    async (request, reply) => {
      const auth = await deps.tokenVerifier.verifyAuthorization(request.headers.authorization);
      const appId = parseAppIdParam(request.params.appId);
      const operationId = HostedAppOperationIdSchema.safeParse(request.params.operationId);
      if (!operationId.success) throw new HostedAppsError("bad_request", "Invalid operation ID");
      const operation = await deps.store.getOperation({
        accountId: auth.accountId,
        deploymentId: auth.deploymentId,
        appId,
        operationId: operationId.data,
      });
      if (!operation) throw new HostedAppsError("not_found", "This publish was not found");
      return reply.header("cache-control", "no-store").send({ operation });
    },
  );

  app.delete<{ Params: { appId: string } }>("/v1/apps/:appId", async (request, reply) => {
    const auth = await deps.tokenVerifier.verifyAuthorization(request.headers.authorization);
    const appId = parseAppIdParam(request.params.appId);
    await deps.store.markDeleting({
      accountId: auth.accountId,
      deploymentId: auth.deploymentId,
      appId,
    });
    if (deps.worker) {
      await deps.worker.drainDeletions().catch(() => undefined);
    }
    return reply.header("cache-control", "no-store").send({ appId, deleted: true });
  });

  app.get<{ Params: { appId: string } }>("/v1/apps/:appId/logs", async (request, reply) => {
    const auth = await deps.tokenVerifier.verifyAuthorization(request.headers.authorization);
    const appId = parseAppIdParam(request.params.appId);
    const row = await deps.store.getRow(auth.accountId, auth.deploymentId, appId);
    if (!row || row.status === "deleting") {
      throw new HostedAppsError("not_found", "Hosted app was not found");
    }
    const latestDeploy = await deps.store.getLatestDeploy(row.id);
    const sections: string[] = [];
    if (latestDeploy?.status === "failed" && latestDeploy.errorStage && latestDeploy.errorMessage) {
      sections.push(
        `--- Last deploy failed while ${latestDeploy.errorStage} ---\n${latestDeploy.errorMessage}`,
      );
    }
    if (latestDeploy?.buildLogs) {
      sections.push(latestDeploy.buildLogs);
    }
    let truncated = false;
    if (row.flyAppName && row.flyMachineId && deps.runtime) {
      const runtimeLogs = await deps.runtime
        .getLogs({ runtimeAppName: row.flyAppName, runtimeMachineId: row.flyMachineId })
        .catch(() => null);
      if (runtimeLogs?.logs) {
        sections.push(runtimeLogs.logs);
        truncated = runtimeLogs.truncated;
      }
    }
    const logs = sections.join("\n\n");
    return reply.header("cache-control", "no-store").send({
      hostedAppId: row.id,
      appId: row.appId,
      logs: logs.length > maxLogsResponseBytes ? logs.slice(-maxLogsResponseBytes) : logs,
      truncated: truncated || logs.length > maxLogsResponseBytes,
    });
  });

  app.post<{ Params: { appId: string } }>("/v1/apps/:appId/access", async (request, reply) => {
    const auth = await deps.tokenVerifier.verifyAuthorization(request.headers.authorization);
    const appId = parseAppIdParam(request.params.appId);
    const parsed = GrantHostedAppAccessRequestSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new HostedAppsError("bad_request", "Invalid hosted app access grant payload");
    }
    const access = await deps.store.grantAccess({
      accountId: auth.accountId,
      deploymentId: auth.deploymentId,
      appId,
      accessId: parsed.data.accessId,
      expiresAt: parsed.data.expiresAt ?? null,
    });
    return reply.header("cache-control", "no-store").send({ access });
  });

  app.post<{ Params: { appId: string } }>(
    "/v1/apps/:appId/access/revoke",
    async (request, reply) => {
      const auth = await deps.tokenVerifier.verifyAuthorization(request.headers.authorization);
      const appId = parseAppIdParam(request.params.appId);
      const parsed = RevokeHostedAppAccessRequestSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        throw new HostedAppsError("bad_request", "Invalid hosted app access revoke payload");
      }
      const result = await deps.store.revokeAccess({
        accountId: auth.accountId,
        deploymentId: auth.deploymentId,
        appId,
        ...(parsed.data.accessId ? { accessId: parsed.data.accessId } : {}),
      });
      return reply.header("cache-control", "no-store").send({
        revoked: result.revoked,
        hostedApp: result.summary,
      });
    },
  );

  // Internal Account deletion webhook from GKE Control Plane (`AccountDeletionService`).
  app.delete<{ Params: { accountId: string } }>(
    "/internal/accounts/:accountId",
    async (request, reply) => {
      verifyInternalToken(request.headers.authorization, deps.internalToken);
      const parsedAccount = ControlPlaneAccountIdSchema.safeParse(request.params.accountId);
      if (!parsedAccount.success) {
        throw new HostedAppsError("bad_request", "Invalid account ID");
      }
      const marked = await deps.store.markAllDeletingForAccount(parsedAccount.data);
      if (deps.worker) {
        await deps.worker.drainDeletions();
      }
      return reply.header("cache-control", "no-store").send({
        accountId: parsedAccount.data,
        deletedApps: marked.length,
      });
    },
  );
}

function parseAppIdParam(raw: string): AppId {
  const parsed = AppIdSchema.safeParse(raw);
  if (!parsed.success) {
    throw new HostedAppsError("bad_request", "Invalid app ID");
  }
  return parsed.data;
}

function verifyInternalToken(
  authorization: string | string[] | undefined,
  expected: string | undefined,
): void {
  if (!expected) {
    throw new HostedAppsError("not_found", "Internal endpoint is not configured");
  }
  const raw = Array.isArray(authorization) ? authorization[0] : authorization;
  const match = typeof raw === "string" ? /^Bearer\s+([^\s]+)$/u.exec(raw.trim()) : null;
  if (!match) {
    throw new HostedAppsError("unauthorized", "Missing internal authorization");
  }
  const left = Buffer.from(match[1]!, "utf8");
  const right = Buffer.from(expected, "utf8");
  if (left.byteLength !== right.byteLength || !timingSafeEqual(left, right)) {
    throw new HostedAppsError("unauthorized", "Invalid internal authorization");
  }
}

const mimeTypes: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
};

function contentTypeForPath(filePath: string): string {
  return mimeTypes[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function archiveRefusal(error: unknown, invalid: string): HostedAppsError {
  return error === null || (error instanceof AppArchiveError && error.code === "digest_mismatch")
    ? new HostedAppsError(
        "bad_request",
        "The uploaded archive does not match the version this publish names",
      )
    : new HostedAppsError("bad_request", invalid);
}
