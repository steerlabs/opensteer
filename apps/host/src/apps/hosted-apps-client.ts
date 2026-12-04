import { OpensteerError, type AppId } from "@opensteer/core";
import {
  DeleteHostedAppResponseSchema,
  DeployHostedAppResponseSchema,
  encodeHostedAppDeployBody,
  GetHostedAppResponseSchema,
  GrantHostedAppAccessResponseSchema,
  hostedAppAccessGrantPath,
  hostedAppAccessRevokePath,
  hostedAppByAppIdPath,
  hostedAppCapabilitiesPath,
  HostedAppCapabilitiesResponseSchema,
  hostedAppDeployContentType,
  hostedAppDeployPath,
  hostedAppLogsPath,
  HostedAppLogsResponseSchema,
  RevokeHostedAppAccessResponseSchema,
  type DeployHostedAppMetadata,
  type HostedAppAccessSummary,
  type HostedAppCapabilitiesResponse,
  type HostedAppLogsResponse,
  type HostedAppSummary,
} from "@opensteer/control-plane-protocol";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";

const capabilitiesTtlMs = 60_000;
const negativeCapabilitiesTtlMs = 15_000;
const maxControlPlaneResponseBytes = 256 * 1_024;
// The cloud answers once it has the archive; the time is the upload's, on a slow uplink.
const deployRequestTimeoutMs = 5 * 60 * 1_000;
const managementRequestTimeoutMs = 30_000;

export interface HostedAppsAccountLink {
  readonly issuer: string;
  readonly hostCredential: string;
}

export interface HostedAppsClientPort {
  isAvailable(): Promise<boolean>;
  capabilities(): Promise<HostedAppCapabilitiesResponse>;
  /** The app's cloud record, created with nothing live when it has none. */
  register(appId: AppId, name: string): Promise<HostedAppSummary>;
  /** Uploads the archive and starts a deploy; answers with the deploy in progress. */
  deploy(
    metadata: DeployHostedAppMetadata,
    archive: Uint8Array,
    signal?: AbortSignal,
  ): Promise<HostedAppSummary>;
  get(appId: AppId, signal?: AbortSignal): Promise<HostedAppSummary>;
  remove(appId: AppId): Promise<void>;
  logs(appId: AppId): Promise<HostedAppLogsResponse>;
  grantAccess(
    appId: AppId,
    input: { readonly accessId: string; readonly expiresAt: string | null },
  ): Promise<HostedAppAccessSummary>;
  revokeAccess(appId: AppId, accessId?: string): Promise<number>;
}

/**
 * Host-to-Control-Plane client for cloud-hosted server apps. Authenticates
 * using the Home's active `personal_remote_account_link` (`Bearer osc_...`).
 */
export class HostedAppsClient implements HostedAppsClientPort {
  readonly #accountLink: () => Promise<HostedAppsAccountLink | null>;
  readonly #fetch: typeof fetch;
  readonly #nowMs: () => number;
  #capabilitiesCache: {
    readonly key: string;
    readonly expiresAt: number;
    readonly value: HostedAppCapabilitiesResponse;
  } | null = null;

  constructor(options: {
    readonly accountLink: () => Promise<HostedAppsAccountLink | null>;
    readonly fetch?: typeof fetch;
    readonly nowMs?: () => number;
  }) {
    this.#accountLink = options.accountLink;
    this.#fetch = options.fetch ?? fetch;
    this.#nowMs = options.nowMs ?? (() => Date.now());
  }

  async isAvailable(): Promise<boolean> {
    try {
      const caps = await this.capabilities();
      return caps.enabled;
    } catch {
      return false;
    }
  }

  async capabilities(): Promise<HostedAppCapabilitiesResponse> {
    const link = await this.#accountLink();
    if (!link) {
      return {
        enabled: false,
        hostedAppsDomain: null,
        maxAppsPerAccount: 20,
        maxArchiveBytes: 50 * 1_024 * 1_024,
      };
    }
    const cacheKey = `${link.issuer}:${link.hostCredential.slice(0, 12)}`;
    const now = this.#nowMs();
    if (
      this.#capabilitiesCache &&
      this.#capabilitiesCache.key === cacheKey &&
      this.#capabilitiesCache.expiresAt > now
    ) {
      return this.#capabilitiesCache.value;
    }
    try {
      const value = await this.#requestJson(
        link,
        "GET",
        hostedAppCapabilitiesPath,
        undefined,
        HostedAppCapabilitiesResponseSchema,
        10_000,
      );
      this.#capabilitiesCache = {
        key: cacheKey,
        expiresAt: now + capabilitiesTtlMs,
        value,
      };
      return value;
    } catch {
      const fallback: HostedAppCapabilitiesResponse = {
        enabled: false,
        hostedAppsDomain: null,
        maxAppsPerAccount: 20,
        maxArchiveBytes: 50 * 1_024 * 1_024,
      };
      this.#capabilitiesCache = {
        key: cacheKey,
        expiresAt: now + negativeCapabilitiesTtlMs,
        value: fallback,
      };
      return fallback;
    }
  }

  async deploy(
    metadata: DeployHostedAppMetadata,
    archive: Uint8Array,
    signal?: AbortSignal,
  ): Promise<HostedAppSummary> {
    const link = await this.#requireLink();
    const payload = encodeHostedAppDeployBody(metadata, archive);
    const timeout = AbortSignal.timeout(deployRequestTimeoutMs);
    const response = await this.#fetch(new URL(hostedAppDeployPath, link.issuer), {
      method: "POST",
      headers: {
        authorization: `Bearer ${link.hostCredential}`,
        "content-type": hostedAppDeployContentType,
      },
      body: new Uint8Array(payload),
      redirect: "error",
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    const parsed = await parseControlPlaneResponse(response, DeployHostedAppResponseSchema);
    return parsed.hostedApp;
  }

  async get(appId: AppId, signal?: AbortSignal): Promise<HostedAppSummary> {
    const link = await this.#requireLink();
    const parsed = await this.#requestJson(
      link,
      "GET",
      hostedAppByAppIdPath(appId),
      undefined,
      GetHostedAppResponseSchema,
      managementRequestTimeoutMs,
      signal,
    );
    return parsed.hostedApp;
  }

  async register(appId: AppId, name: string): Promise<HostedAppSummary> {
    const link = await this.#requireLink();
    const parsed = await this.#requestJson(
      link,
      "PUT",
      hostedAppByAppIdPath(appId),
      { name },
      GetHostedAppResponseSchema,
    );
    return parsed.hostedApp;
  }

  async remove(appId: AppId): Promise<void> {
    const link = await this.#requireLink();
    await this.#requestJson(
      link,
      "DELETE",
      hostedAppByAppIdPath(appId),
      undefined,
      DeleteHostedAppResponseSchema,
    );
  }

  async logs(appId: AppId): Promise<HostedAppLogsResponse> {
    const link = await this.#requireLink();
    return this.#requestJson(
      link,
      "GET",
      hostedAppLogsPath(appId),
      undefined,
      HostedAppLogsResponseSchema,
    );
  }

  async grantAccess(
    appId: AppId,
    input: { readonly accessId: string; readonly expiresAt: string | null },
  ): Promise<HostedAppAccessSummary> {
    const link = await this.#requireLink();
    const parsed = await this.#requestJson(
      link,
      "POST",
      hostedAppAccessGrantPath(appId),
      {
        accessId: input.accessId,
        ...(input.expiresAt !== null ? { expiresAt: input.expiresAt } : {}),
      },
      GrantHostedAppAccessResponseSchema,
    );
    return parsed.access;
  }

  async revokeAccess(appId: AppId, accessId?: string): Promise<number> {
    const link = await this.#requireLink();
    const parsed = await this.#requestJson(
      link,
      "POST",
      hostedAppAccessRevokePath(appId),
      accessId ? { accessId } : {},
      RevokeHostedAppAccessResponseSchema,
    );
    return parsed.revoked;
  }

  async #requireLink(): Promise<HostedAppsAccountLink> {
    const link = await this.#accountLink();
    if (!link) {
      throw new OpensteerError({
        code: "conflict",
        reason: "hosted-apps-unavailable",
        message: "Sign in to your Opensteer account to host server apps in the cloud.",
      });
    }
    return link;
  }

  async #requestJson<T>(
    link: HostedAppsAccountLink,
    method: string,
    path: string,
    body: unknown,
    schema: { parse(input: unknown): T },
    timeoutMs = managementRequestTimeoutMs,
    signal?: AbortSignal,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await this.#fetch(new URL(path, link.issuer), {
      method,
      headers: {
        authorization: `Bearer ${link.hostCredential}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    return parseControlPlaneResponse(response, schema);
  }
}

async function parseControlPlaneResponse<T>(
  response: Response,
  schema: { parse(input: unknown): T },
): Promise<T> {
  const bytes = await readBoundedResponse(response, {
    maximumBytes: maxControlPlaneResponseBytes,
    sizeError: () =>
      new OpensteerError({
        code: "internal",
        message: "Opensteer cloud hosting returned an oversized response.",
      }),
  });
  const text = new TextDecoder("utf-8").decode(bytes);
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  if (!response.ok) {
    const errMessage =
      (json as { error?: { message?: string } } | undefined)?.error?.message ??
      `Opensteer cloud hosting request failed (HTTP ${response.status})`;
    const code =
      response.status === 404
        ? "not_found"
        : response.status === 409
          ? "conflict"
          : response.status === 400
            ? "bad_request"
            : response.status === 401 || response.status === 403
              ? "unauthorized"
              : "internal";
    throw new OpensteerError({ code, message: errMessage });
  }
  return schema.parse(json);
}
