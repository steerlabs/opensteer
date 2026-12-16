import {
  IntegrationConnectionIdSchema,
  IntegrationInstallManifestSchema,
  IntegrationServerIdSchema,
  isComputerAppDefinition,
  type IntegrationDefinition,
  type IntegrationGrant,
  type IntegrationInstallation,
} from "@opensteer/integration-core";
import { integrationDefinitionDigest } from "@opensteer/integration-core/digest";
import type {
  IntegrationPlatformStore,
  PreparedIntegrationInstallFulfillment,
} from "@opensteer/database";
import {
  OpensteerError,
  refused,
  RequestResponseSchema,
  type Request,
  type RequestId,
  type RequestResponse,
  type UserId,
} from "@opensteer/core";
import { isPhoneDisplayDefinitionId } from "@opensteer/core";
import { computerUseDefinitionId } from "../computer-use/computer-use-service.js";
import type { PresenceWidensCheck } from "../commands/presence.js";
import type { DeviceService } from "./device-service.js";

type AccessRequestDevices = Pick<
  DeviceService,
  "prepareDefinition" | "verifyConnectionForFulfillment" | "withConnectionAdmission"
>;

/** What agents type for a device data app: its definition id without the vendor prefix. */
export function dataAppName(definition: Pick<IntegrationDefinition, "id">): string {
  return definition.id.replace(/^(?:apple|iphone)-/u, "");
}

/** Answer integration.access cards that were already pending when the Home updated. */
export class AccessRequests {
  readonly #definitions: readonly IntegrationDefinition[];
  readonly #devices: AccessRequestDevices;
  readonly #store: IntegrationPlatformStore;

  constructor(options: {
    readonly definitions: readonly IntegrationDefinition[];
    readonly devices: AccessRequestDevices;
    readonly store: IntegrationPlatformStore;
  }) {
    this.#definitions = options.definitions;
    this.#devices = options.devices;
    this.#store = options.store;
  }
  /** The person's answer on an `integration.access` card. */
  async resolve(input: {
    readonly requestId: RequestId;
    readonly expectedRevision: string;
    readonly resolvedBy: UserId;
    readonly settlementSessionId?: string;
    readonly response: RequestResponse;
    /**
     * The person present confirms an approval that makes or raises a standing grant, asked by the
     * grant writer under its lock; refused, nothing is written and the Request still waits.
     */
    readonly widens?: PresenceWidensCheck;
  }): Promise<{
    readonly grant: IntegrationGrant | null;
    readonly installation: IntegrationInstallation | null;
    readonly request: Request;
  }> {
    const pending = await this.#store.requests.get(input.requestId);
    if (
      !pending ||
      pending.status !== "pending" ||
      pending.payload?.kind !== "integration.access"
    ) {
      throw new OpensteerError({
        code: "conflict",
        message: "This access Request is no longer pending",
      });
    }
    const request = pending.payload;
    const settlement = input.settlementSessionId
      ? { settlementSessionId: input.settlementSessionId }
      : {};
    const response = RequestResponseSchema.parse(input.response);
    if (response.kind === "choice" && response.optionId.startsWith("server:")) {
      const selected = await this.#store.integrationRequests.selectIntegrationAccessServer({
        requestId: input.requestId,
        expectedRevision: input.expectedRevision,
        resolvedBy: input.resolvedBy,
        ...settlement,
        requestedServerId: IntegrationServerIdSchema.parse(
          response.optionId.slice("server:".length),
        ),
      });
      return { grant: null, installation: null, request: selected.request };
    }
    if (response.kind === "choice" && response.optionId === "installed") {
      let installed =
        await this.#store.integrationRequests.tryBindExistingIntegrationAccessInstallation(input);
      if (!installed) {
        const manifest =
          await this.#store.integrationRequests.loadIntegrationAccessInstallManifest(input);
        installed = await this.#store.integrationRequests.installForIntegrationAccessRequest({
          requestId: input.requestId,
          expectedRevision: input.expectedRevision,
          resolvedBy: input.resolvedBy,
          ...settlement,
          preparedFulfillment: await this.#prepareInstall(manifest),
        });
      }
      return { grant: null, installation: installed.installation, request: installed.request };
    }
    const value = response.kind === "external" ? response.value : undefined;
    const connectionId =
      value?.decision === "fulfilled" && typeof value.connectionId === "string"
        ? IntegrationConnectionIdSchema.parse(value.connectionId)
        : null;
    const resolve = async () => {
      if (connectionId) {
        if (request.installationId === null)
          throw refused("conflict", "Install the app before choosing its computer");
        await this.#devices.verifyConnectionForFulfillment(connectionId, input.resolvedBy, {
          access: request.access,
          installationId: request.installationId as IntegrationInstallation["id"],
          requestedServerId:
            request.requestedServerId === null
              ? null
              : IntegrationServerIdSchema.parse(request.requestedServerId),
        });
      }
      return this.#store.integrationRequests.resolveIntegrationAccessRequest({
        requestId: input.requestId,
        expectedRevision: input.expectedRevision,
        resolvedBy: input.resolvedBy,
        ...settlement,
        response,
        ...(input.widens ? { widens: input.widens } : {}),
      });
    };
    if (
      connectionId &&
      (await this.#store.getConnectionKind({ connectionId, ownerUserId: input.resolvedBy })) !==
        "computer"
    )
      throw new OpensteerError({ code: "forbidden", message: "That computer is unavailable" });
    const resolved = connectionId
      ? await this.#devices.withConnectionAdmission(connectionId, input.resolvedBy, resolve)
      : await resolve();
    return { grant: resolved.grant, installation: null, request: resolved.request };
  }

  #dataAppDefinitions() {
    return this.#definitions.filter(
      (definition) =>
        isComputerAppDefinition(definition) &&
        definition.id !== computerUseDefinitionId &&
        !isPhoneDisplayDefinitionId(definition.id),
    );
  }

  /** Device apps install only from the definitions this Host ships, exactly as reviewed. */
  async #prepareInstall(manifest: unknown): Promise<PreparedIntegrationInstallFulfillment> {
    const approvalManifest = IntegrationInstallManifestSchema.parse(manifest);
    const definition = this.#dataAppDefinitions().find(
      ({ id }) => id === approvalManifest.definition.id,
    );
    if (!definition || !isComputerAppDefinition(definition))
      throw new OpensteerError({ code: "not_found", message: "That device app is not available" });
    if (integrationDefinitionDigest(definition) !== approvalManifest.digest)
      throw new OpensteerError({
        code: "conflict",
        message: "The device app changed; review the current definition before installing",
      });
    const current = (await this.#store.listInstallations()).find(
      (installation) =>
        installation.sourceKind === "built-in" &&
        installation.provenance.definitionId === definition.id,
    );
    return {
      approvalManifest,
      material: this.#devices.prepareDefinition({ ...(current ? { current } : {}), definition }),
    };
  }
}
