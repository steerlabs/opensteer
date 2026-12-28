import { plainTextExcerpt } from "@opensteer/shared/plainTextExcerpt";
import { notificationTitleMaxCharacters, notificationBodyMaxCharacters } from "@opensteer/core";
import {
  HostNotificationPublicationResponseSchema,
  HostNotificationPublicationSchema,
  type HostNotificationPublication,
} from "@opensteer/control-plane-protocol";
import { readBoundedJson } from "@opensteer/shared/boundedJson";
import type { NotificationPublication } from "@opensteer/database";
import type { DeploymentId, HostInstanceId } from "@opensteer/core";
import { z } from "zod";
import {
  buildMobileAgentDeepLink,
  buildMobileDevicesDeepLink,
  buildMobileThreadDeepLink,
  buildMobileAskDeepLink,
} from "@opensteer/core";
import type { NotificationPreviewService } from "./notification-preview-service.js";
import { sealNotificationPreview } from "./notification-preview.js";
const maximumResponseBytes = 4 * 1_024;

/**
 * Where this Host's Account channel currently is. An attached server Host
 * reads it from configuration once; a Personal Host reads it from the link row,
 * which can be removed while the process runs, so it is resolved per attempt
 * rather than captured.
 */
export interface NotificationPublicationTarget {
  readonly controlApiOrigin: URL;
  readonly hostCredential: string;
}
export interface NotificationPublicationClientOptions {
  readonly previews?: Pick<NotificationPreviewService, "keys"> &
    Partial<Pick<NotificationPreviewService, "deviceInstallationIds">>;
  readonly deploymentId: DeploymentId;
  readonly fetch?: typeof globalThis.fetch;
  readonly hostInstanceId: HostInstanceId;
  readonly target: () => Promise<NotificationPublicationTarget | null>;
}
export type NotificationPublicationResult =
  | {
      readonly status: "published";
    }
  | {
      readonly status: "no-target";
    }
  | {
      readonly status: "push-not-configured";
    }
  /** The hand-off refused it after every earlier await: nothing was sent (A5). */
  | {
      readonly status: "withdrawn";
    }
  /** No acknowledgement came: it may have arrived, or not. */
  | {
      readonly status: "retry";
      readonly reason: string;
    }
  | {
      readonly status: "failed";
      readonly reason: string;
      /**
       * Whether the account may have taken it anyway: an acknowledgement it could not read is
       * `maybe`; a refusal it answered with before handling it is `never`.
       */
      readonly sent: "never" | "maybe";
    };
export class NotificationPublicationClient {
  readonly #previews: NotificationPublicationClientOptions["previews"];
  readonly #deploymentId: DeploymentId;
  readonly #fetch: typeof globalThis.fetch;
  readonly #hostInstanceId: HostInstanceId;
  readonly #target: NotificationPublicationClientOptions["target"];
  constructor(options: NotificationPublicationClientOptions) {
    this.#previews = options.previews;
    this.#deploymentId = options.deploymentId;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#hostInstanceId = options.hostInstanceId;
    this.#target = options.target;
  }
  async publish(input: {
    readonly entry: NotificationPublication;
    readonly recipientAccountIds: readonly string[];
    readonly signal: AbortSignal;
    /**
     * Asked immediately before each request leaves, after every other await here: a connected
     * agent's alert is handed off through its Disconnect set, and `false` sends nothing (A5).
     * Your own agents' alerts pass none.
     */
    readonly handOff?: () => Promise<boolean>;
  }): Promise<NotificationPublicationResult> {
    const { entry } = input;
    const target = await this.#target();
    if (!target)
      return {
        status: "no-target",
      };
    input.signal.throwIfAborted();
    const deepLink =
      entry.kind === "agent-access" && entry.agentConnectionId
        ? buildMobileAgentDeepLink(this.#deploymentId, entry.agentConnectionId)
        : entry.kind === "device-connected"
          ? buildMobileDevicesDeepLink(this.#deploymentId)
          : entry.threadId === null
            ? buildMobileAskDeepLink(
                this.#deploymentId,
                entry.kind === "request-opened" ? entry.requestId : null,
              )
            : buildMobileThreadDeepLink({
                deploymentId: this.#deploymentId,
                threadId: entry.threadId,
                messageId: entry.kind === "reply-published" ? entry.messageId : null,
                requestId: entry.kind === "request-opened" ? entry.requestId : null,
              });
    const excludeInstallationIds =
      entry.kind === "device-connected" && entry.deviceId
        ? ((await this.#previews?.deviceInstallationIds?.(entry.userId, entry.deviceId)) ?? [])
        : [];
    const excluded = new Set(excludeInstallationIds);
    const keys = (
      (await this.#previews?.keys(entry.userId, input.recipientAccountIds)) ?? []
    ).filter((key) => !excluded.has(key.installationId));
    const previews = keys.map((key) => ({
      accountId: key.accountId,
      installationId: key.installationId,
      preview: sealNotificationPreview({
        key: key.key,
        plaintext: {
          version: 1,
          title: plainTextExcerpt(entry.title, notificationTitleMaxCharacters) ?? "Opensteer",
          body:
            entry.kind === "agent-access"
              ? entry.body
              : (plainTextExcerpt(entry.body, notificationBodyMaxCharacters) ?? "Input needed"),
        },
        context: {
          deploymentId: this.#deploymentId,
          notificationId: entry.id,
          installationId: key.installationId,
          keyId: key.keyId,
          kind: entry.kind,
          deepLink,
          expiresAt: entry.expiresAt.toISOString(),
        },
      }),
    }));
    input.signal.throwIfAborted();
    const request: HostNotificationPublication = HostNotificationPublicationSchema.parse({
      deploymentId: this.#deploymentId,
      eventId: entry.eventId,
      ...(excludeInstallationIds.length ? { excludeInstallationIds } : {}),
      expiresAt: entry.expiresAt.toISOString(),
      hostInstanceId: this.#hostInstanceId,
      kind: entry.kind,
      ...(entry.agentConnectionId ? { agentConnectionId: entry.agentConnectionId } : {}),
      ...(entry.messageId
        ? {
            messageId: entry.messageId,
          }
        : {}),
      notificationId: entry.id,
      occurredAt: entry.occurredAt.toISOString(),
      recipientAccountIds: input.recipientAccountIds,
      ...(previews.length
        ? {
            previews,
          }
        : {}),
      requestId: entry.requestId,
      runId: entry.runId,
      schemaVersion: 1,
      sequence: entry.sequence,
      threadId: entry.threadId,
    });
    const url = new URL("/v1/host/notifications", exactOrigin(target.controlApiOrigin));
    const authorization = `Bearer ${hostCredential(target.hostCredential)}`;
    const handedOff = async () => (input.handOff ? input.handOff() : true);
    if (!(await handedOff())) return { status: "withdrawn" };
    const result = await this.#post(url, authorization, request, input.signal);
    if (result.status !== "rejected") return result;
    if (request.previews) {
      // An Account released before sealed previews rejects the field; the
      // generic alert still reaches the phone.
      const { previews: _previews, ...generic } = request;
      if (!(await handedOff())) return { status: "withdrawn" };
      const fallback = await this.#post(url, authorization, generic, input.signal);
      if (fallback.status !== "rejected") return fallback;
    }
    return {
      status: "failed",
      reason: "Notification publication API returned HTTP 400",
      sent: "never",
    };
  }
  async #post(
    url: URL,
    authorization: string,
    request: HostNotificationPublication,
    abort: AbortSignal,
  ): Promise<
    | NotificationPublicationResult
    | {
        readonly status: "rejected";
      }
  > {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), 15_000);
    timer.unref();
    const signal = AbortSignal.any([abort, timeout.signal]);
    try {
      let response: Response;
      try {
        response = await this.#fetch(url, {
          body: JSON.stringify(request),
          headers: {
            accept: "application/json",
            authorization,
            "content-type": "application/json",
          },
          method: "POST",
          redirect: "manual",
          signal,
        });
      } catch {
        abort.throwIfAborted();
        return {
          status: "retry",
          reason: "Notification publication API request failed",
        };
      }
      if (!response.ok) {
        if (await pushNotConfigured(response, signal))
          return {
            status: "push-not-configured",
          };
        if (response.status === 400)
          return {
            status: "rejected",
          };
        return response.status === 429 || response.status >= 500
          ? {
              status: "retry",
              reason: `Notification publication API returned HTTP ${response.status}`,
            }
          : {
              status: "failed",
              reason: `Notification publication API returned HTTP ${response.status}`,
              sent: "never",
            };
      }
      try {
        const acknowledged = HostNotificationPublicationResponseSchema.parse(
          await readBoundedJson(response, {
            ...boundedJsonOptions,
            signal,
          }),
        );
        if (acknowledged.notificationId !== request.notificationId)
          throw new Error("Mismatched notification");
      } catch (error) {
        abort.throwIfAborted();
        if (timeout.signal.aborted)
          return {
            status: "retry",
            reason: "Notification publication API request timed out",
          };
        if (error instanceof TypeError)
          return {
            status: "retry",
            reason: "Notification publication API request failed",
          };
        // The account answered with success and a body this Home could not read: it may
        // well have published it.
        return {
          status: "failed",
          reason: "Notification publication API returned an invalid acknowledgement",
          sent: "maybe",
        };
      }
      return {
        status: "published",
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
const AccountErrorSchema = z.object({
  error: z.object({
    reason: z.string().max(120).optional(),
  }),
});
async function pushNotConfigured(response: Response, signal: AbortSignal): Promise<boolean> {
  if (response.status !== 404) {
    await response.body?.cancel();
    return false;
  }
  try {
    const body = AccountErrorSchema.safeParse(
      await readBoundedJson(response, {
        ...boundedJsonOptions,
        signal,
      }),
    );
    return body.success && body.data.error.reason === "push-not-configured";
  } catch {
    return false;
  }
}
function exactOrigin(input: URL): URL {
  const url = new URL(input.toString());
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new TypeError("Notification control API must be an uncredentialed HTTP(S) origin");
  }
  return url;
}
function hostCredential(value: string): string {
  if (!/^osc_[A-Za-z0-9_-]{43}$/u.test(value)) {
    throw new TypeError("Notification publication Host credential is invalid");
  }
  return value;
}
const boundedJsonOptions = {
  emptyError: () => new Error("Notification publication API returned an empty response"),
  invalidJsonError: (cause: unknown) =>
    new Error("Notification publication API returned invalid JSON", {
      cause,
    }),
  maximumBytes: maximumResponseBytes,
  sizeError: () => new Error("Notification publication API response exceeded its size limit"),
} as const;
