import { TriggerOccurrenceIdSchema, OpensteerError, type UserId } from "@opensteer/core";
import { commandRow } from "@opensteer/protocol/command-table";
import { MAX_WEBHOOK_BODY_BYTES } from "@opensteer/triggers";
import { sanitizeCommandRequestWithSecretDigests } from "../commands/secret-digest.js";
import {
  hostApi,
  rpcSuccess,
  type HostApiCommand,
  type HostApiCommandOutput,
  type HostApiHandlers,
  type HostApiServerContext,
} from "@opensteer/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { TriggerService } from "./trigger-service.js";
import { anonymousClientAddress } from "../identity/anonymous-client-address.js";
import type { HostAuthenticator } from "../identity/auth.js";
import type { PersonActor } from "../commands/actor.js";
import { WebhookRateLimiter } from "./webhook-rate-limiter.js";
const webhookRouteKeyPattern = /^whk_[A-Za-z0-9_-]{32,64}$/u;
const webhookRetryAfterSeconds = 300;
const maxForwardedHeaders = 100;
const maxForwardedHeaderValueLength = 8 * 1_024;
const strippedWebhookHeaders = new Set([
  "connection",
  "cookie",
  "host",
  "keep-alive",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
export function createTriggerRpcHandlers(
  triggers: TriggerService,
): Pick<HostApiHandlers, "triggers.get" | "triggers.list"> {
  return {
    "triggers.get": async (input, context) => {
      const detail = await triggers.get(requireUserId(context), input.triggerId, 25);
      return rpcSuccess(hostApi["triggers.get"].success.parse(detail));
    },
    "triggers.list": async (input, context) => {
      const limit = 100;
      const page = await triggers.list(requireUserId(context), {
        limit,
        ...(input.after ? { after: input.after } : {}),
        ...(input.anchorThreadId ? { anchorThreadId: input.anchorThreadId } : {}),
      });
      const last = page.length === limit ? page.at(-1) : undefined;
      return rpcSuccess(
        hostApi["triggers.list"].success.parse({
          triggers: page,
          ...(last
            ? {
                next: {
                  id: last.id,
                  updatedAt: last.updatedAt,
                  archived: last.status === "archived",
                },
              }
            : {}),
        }),
      );
    },
  };
}
type TriggerCommand = Extract<
  HostApiCommand,
  {
    readonly type: `trigger.${string}`;
  }
>;
export async function handleTriggerCommand(
  triggers: TriggerService,
  command: TriggerCommand,
  context: HostApiServerContext,
  actor: PersonActor | undefined,
  secretDigestKey: Buffer,
): Promise<HostApiCommandOutput> {
  const ownerId = requireUserId(context);
  // Approval and the automation write commit separately. Every approved write
  // rechecks its proposer in the store transaction, including a person's automation.
  const identity = actor?.proposal?.readmit ? { admit: actor.proposal.readmit } : undefined;
  // Brief T11: approving an agent's proposal runs the command in the proposing lineage,
  // never lending the person's own authority to what it creates.
  const proposedConnectionId =
    typeof actor?.proposal?.proposedBy?.connectionId === "string"
      ? actor.proposal.proposedBy.connectionId
      : undefined;
  switch (command.type) {
    case "trigger.create":
      return {
        ...(await triggers.create(
          {
            ...command.input,
            idempotencyKey: command.idempotencyKey,
            ownerId,
          },
          null,
          identity,
          proposedConnectionId,
        )),
        type: command.type,
      };
    case "trigger.update":
      return {
        ...(await triggers.update(
          ownerId,
          {
            expectedRevisionId: command.input.expectedRevisionId,
            ...(command.input.name === undefined
              ? {}
              : {
                  name: command.input.name,
                }),
            ...(command.input.script === undefined
              ? {}
              : {
                  script: command.input.script,
                }),
            ...(command.input.source === undefined
              ? {}
              : {
                  source: command.input.source,
                }),
            triggerId: command.triggerId,
          },
          null,
          identity,
        )),
        type: command.type,
      };
    case "trigger.status.set":
      return {
        trigger: await triggers.setStatus(
          ownerId,
          {
            status: command.status,
            triggerId: command.triggerId,
          },
          null,
          identity,
        ),
        type: command.type,
      };
    case "trigger.reschedule":
      return {
        trigger: await triggers.setNextFire(
          ownerId,
          { triggerId: command.triggerId, nextFireAt: command.nextFireAt },
          null,
          identity,
        ),
        type: command.type,
      };
    case "trigger.run":
      return {
        occurrence: await triggers.run(
          ownerId,
          command.triggerId,
          command.payload,
          null,
          command.idempotencyKey,
          identity,
        ),
        type: command.type,
      };
    case "trigger.cancel": {
      if (command.stopRunning && !command.occurrenceId)
        throw new OpensteerError({ code: "bad_request", message: "Choose a manual run to stop." });
      const result = await triggers.cancel(
        ownerId,
        {
          ...(command.occurrenceId ? { occurrenceId: command.occurrenceId } : {}),
          ...(command.stopRunning ? { stopRunning: command.stopRunning } : {}),
          triggerId: command.triggerId,
        },
        null,
        identity,
      );
      return {
        canceledOccurrenceIds: [...result.canceledOccurrenceIds],
        ...(result.stoppingOccurrenceId
          ? { stoppingOccurrenceId: result.stoppingOccurrenceId }
          : {}),
        type: command.type,
      };
    }
    case "trigger.secrets.set": {
      const { type, idempotencyKey, ...requestFields } = command;
      const requestSummary = sanitizeCommandRequestWithSecretDigests({
        commandType: type,
        idempotencyKey,
        key: secretDigestKey,
        request: requestFields as Record<string, unknown>,
        secretFields: commandRow(type).secretFields ?? [],
        userId: ownerId,
      });
      return {
        secretNames: [
          ...(
            await triggers.setSecrets(
              ownerId,
              {
                ...(command.clearAll === true ? { clearAll: true as const } : {}),
                ...(command.remove === undefined ? {} : { remove: command.remove }),
                ...(command.set === undefined ? {} : { set: command.set }),
                triggerId: command.triggerId,
              },
              null,
              {
                ...identity,
                requestedBy: ownerId,
                idempotencyKey,
                type,
                request: requestSummary,
                authoritySource: { kind: "person" },
              },
            )
          ).secretNames,
        ],
        type,
      };
    }
  }
}
export function registerTriggerRoutes(
  app: FastifyInstance,
  _authenticator: HostAuthenticator,
  triggers: TriggerService,
  rateLimiter: WebhookRateLimiter = new WebhookRateLimiter(),
): void {
  void app.register(async (webhooks) => {
    // Capture the exact raw request bytes for every content type (for HMAC verification, Y2/Y15)
    // without affecting JSON parsing on any other Host route.
    webhooks.removeAllContentTypeParsers();
    webhooks.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) =>
      done(null, body),
    );
    webhooks.setErrorHandler((error, request, reply) => {
      const statusCode =
        typeof (error as { statusCode?: unknown }).statusCode === "number"
          ? (error as { statusCode: number }).statusCode
          : 500;
      if (statusCode === 413) {
        return reply.status(413).send({
          error: {
            code: "payload_too_large",
            message: "Webhook body exceeds 256 KiB",
          },
        });
      }
      app.log.error(
        { err: error, method: request.method, path: "/hooks/v1/[redacted]" },
        "Webhook ingress failed",
      );
      return reply.status(500).send({
        error: {
          code: "internal",
          message: "Internal server error",
        },
      });
    });
    webhooks.route<{ Params: { readonly routeKey: string } }>({
      config: { browser: "protocol" },
      bodyLimit: MAX_WEBHOOK_BODY_BYTES,
      logLevel: "silent",
      method: ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"],
      url: "/hooks/v1/:routeKey",
      handler: async (request, reply) => {
        const routeKey = request.params.routeKey;
        const validRouteKey = webhookRouteKeyPattern.test(routeKey);
        // Pre-DB in-memory rate limit (T7 / Y3): flooded or unknown hits never touch PostgreSQL.
        // Group malformed route keys under one bucket so random-path sprays cannot evict real routes.
        const admitted = rateLimiter.consume(
          anonymousClientAddress(request),
          validRouteKey ? routeKey : "__invalid__",
        );
        if (!admitted.allowed) {
          return reply
            .header("retry-after", String(admitted.retryAfterSeconds))
            .status(429)
            .send({
              error: {
                code: "resource_exhausted",
                message: "Too many webhook requests",
                retryable: true,
              },
            });
        }
        if (!validRouteKey) {
          return reply.status(404).send({
            error: {
              code: "not_found",
              message: "Webhook not found",
            },
          });
        }
        const rawBody = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
        const parsedUrl = new URL(request.url, "http://webhook.local");
        const query = extractWebhookQuery(parsedUrl.searchParams);
        const headers = filteredWebhookHeaders(request.headers);
        let result: Awaited<ReturnType<TriggerService["acceptWebhook"]>>;
        try {
          result = await triggers.acceptWebhook({
            headers,
            method: request.method,
            path: "/hooks/v1",
            payload: null,
            query,
            rawBody,
            routeKey,
          });
        } catch (error) {
          if (error instanceof OpensteerError && error.code === "not_found") {
            return reply.status(404).send({
              error: {
                code: "not_found",
                message: "Webhook not found",
              },
            });
          }
          // A full pending queue (100 waiting, Y11) is backpressure, not a delivery failure.
          if (error instanceof OpensteerError && error.code === "resource_exhausted") {
            return reply
              .header("retry-after", String(webhookRetryAfterSeconds))
              .status(429)
              .send({
                error: {
                  code: error.code,
                  message: error.message,
                  retryable: true,
                },
              });
          }
          app.log.error(
            { err: error, method: request.method, path: "/hooks/v1/[redacted]" },
            "Webhook ingress failed",
          );
          return reply.status(500).send({
            error: {
              code: "internal",
              message: "Internal server error",
            },
          });
        }
        return reply.status(202).send({
          occurrenceId: TriggerOccurrenceIdSchema.parse(result.occurrence.id),
          wasDuplicate: result.wasDuplicate,
        });
      },
    });
  });
}
function requireUserId(context: HostApiServerContext): UserId {
  if (!context.session) {
    throw new OpensteerError({
      code: "unauthorized",
      message: "Authentication required",
    });
  }
  return context.session.user.id;
}
function filteredWebhookHeaders(
  headers: FastifyRequest["headers"],
): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  let count = 0;
  for (const [rawName, value] of Object.entries(headers)) {
    if (value === undefined || count >= maxForwardedHeaders) continue;
    const name = rawName.toLowerCase();
    if (
      strippedWebhookHeaders.has(name) ||
      name.startsWith("x-forwarded-") ||
      name.startsWith("x-opensteer-")
    ) {
      continue;
    }
    const text = Array.isArray(value) ? value.join(", ") : value;
    result[name] = text.slice(0, maxForwardedHeaderValueLength);
    count += 1;
  }
  return result;
}
function extractWebhookQuery(
  params: URLSearchParams,
): Readonly<Record<string, string | readonly string[]>> {
  const query: Record<string, string | string[]> = {};
  for (const [key, value] of params.entries()) {
    const existing = query[key];
    if (existing === undefined) query[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else query[key] = [existing, value];
  }
  return query;
}
