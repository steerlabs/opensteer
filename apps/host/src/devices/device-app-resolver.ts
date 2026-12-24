import { readTogether } from "./device-reads.js";
import type { ComputerInventoryAuthority } from "../computer-use/computer-use-service.js";
import {
  deviceThingSubject,
  grantedThing,
  readDeviceRulebook,
  type DatabaseSchema,
  type DeviceThingSubject,
  type RemovedComputerApp,
  type RuledDeviceRow,
} from "@opensteer/database";
import {
  deviceThingId,
  deviceThingKey,
  givenResources,
  canonicalDesktopAppIdentity,
  isPhoneDisplayDefinitionId,
  OpensteerError,
  type AgentGrant,
  type CanonicalDesktopAppIdentity,
  type DesktopAppIdentity,
  type DeviceId,
  type DeviceThingId,
  type PhoneDisplayDefinitionId,
  type RunId,
  type UserId,
} from "@opensteer/core";
import {
  computerAppIdentityKey,
  computerAppNamesApp,
  computerAppUsesSessions,
  isComputerAppDefinition,
  macAppIdentityOf,
} from "@opensteer/integration-core/computer-app";
import type { IntegrationDefinition } from "@opensteer/integration-core";
import {
  ComputerUseInstalledAppsParamsSchema,
  PhoneDisplayInstalledAppsParamsSchema,
  type PhoneDisplayInstalledAppsParams,
  type PhoneDisplayInstalledAppsResult,
  ComputerUseInstalledAppsResultSchema,
  type ComputerUseInstalledAppsParams,
  type ComputerUseSessionId,
} from "@opensteer/protocol";
import type { Kysely } from "kysely";
import type { z } from "zod";
import type {
  DeviceComputerAppsPort,
  DeviceComputerUseGateway,
  DeviceComputerOption,
} from "./device-computer-gateway.js";
import {
  ComputerUseError,
  computerUseDefinitionId,
  type ComputerUseHolding,
} from "../computer-use/computer-use-service.js";

/**
 * What a session holds when it holds this connection, or null for a computer
 * app that has no sessions — Messages and every app like it — or a
 * connection that does not fit its definition.
 */
export function computerUseHoldingOf(
  definitions: readonly IntegrationDefinition[],
  connection: { readonly appKey: string | null; readonly definitionId: string | null },
): ComputerUseHolding | null {
  const definition = definitions.find(({ id }) => id === connection.definitionId);
  if (
    !definition ||
    !isComputerAppDefinition(definition) ||
    !computerAppUsesSessions(definition.config)
  ) {
    return null;
  }
  if (computerAppNamesApp(definition.config)) {
    return connection.appKey === null ? null : { appKey: connection.appKey, kind: "app" };
  }
  return connection.appKey === null ? { definitionId: definition.id, kind: "display" } : null;
}

function appEntry(subject: DeviceThingSubject | null) {
  if (!subject?.app) return [];
  const mac = macAppIdentityOf(subject.app);
  return [
    {
      id: subject.id,
      name: subject.app.displayName,
      // A Windows or Linux app is keyed by its storage key where a Mac app's bundle id goes: one
      // string every look-up here already compares.
      bundleId: mac?.bundleId ?? computerAppIdentityKey(subject.app),
      teamId: mac?.teamId ?? null,
      subject,
    },
  ];
}

/** How many apps the Home remembers by the exact identity their device resolved. */
const namedAppsMax = 1_000;

export interface DeviceAppResolverOptions {
  readonly computerApps: DeviceComputerAppsPort;
  readonly computerUse: DeviceComputerUseGateway | null;
  readonly database: Kysely<DatabaseSchema>;
  readonly definitions: readonly IntegrationDefinition[];
  readonly onConnectionsChanged: () => void;
  readonly onPluginNarrowed?: ((owner: UserId, id: DeviceThingId) => Promise<void>) | undefined;
  readonly onInputAccessWithdrawn?: (deviceId: DeviceId) => void | Promise<void>;
}

/**
 * The computers, phones and apps agents may use, each with the rule its owner's settings give it
 * now, and what a device alone can say of its apps.
 */
export class DeviceAppResolver {
  readonly #options: DeviceAppResolverOptions;
  readonly #computerUse: DeviceComputerUseGateway | null;
  /**
   * Apps a device resolved, signer included. An app needs no stored row to be used, so its exact
   * identity is held here between the look-up and the calls that name it.
   */
  readonly #named = new Map<DeviceThingId, CanonicalDesktopAppIdentity>();

  constructor(options: DeviceAppResolverOptions) {
    this.#options = options;
    this.#computerUse = options.computerUse;
  }

  /** Remembers an app by the identity its device gave, and answers its ID. */
  nameApp(deviceId: DeviceId, app: DesktopAppIdentity): DeviceThingId {
    const id = deviceThingId(deviceId, deviceThingKey(app));
    this.#named.delete(id);
    this.#named.set(id, canonicalDesktopAppIdentity(app));
    for (const oldest of this.#named.keys()) {
      if (this.#named.size <= namedAppsMax) break;
      this.#named.delete(oldest);
    }
    return id;
  }

  namedApp(id: DeviceThingId): CanonicalDesktopAppIdentity | null {
    return this.#named.get(id) ?? null;
  }

  namedApps(deviceId: DeviceId): CanonicalDesktopAppIdentity[] {
    return [...this.#named].flatMap(([id, app]) => (id.startsWith(`${deviceId}/`) ? [app] : []));
  }

  /**
   * Ends what a narrower rule no longer allows. A program on a feature of the device stops at once,
   * unless the device was turned off (`ended`): that already ended its call in flight, with the
   * answer the device gave, and refuses the next.
   */
  async accessChanged(owner: UserId, narrowed: readonly RemovedComputerApp[], ended = false) {
    const { definitions, onConnectionsChanged, onInputAccessWithdrawn, onPluginNarrowed } =
      this.#options;
    for (const row of narrowed) {
      const holding = computerUseHoldingOf(definitions, row);
      if (holding) await this.#computerUse?.closeForConnection(row.deviceId, holding);
      if (isPhoneDisplayDefinitionId(row.definitionId))
        await onInputAccessWithdrawn?.(row.deviceId);
      else if (!ended && row.definitionId !== computerUseDefinitionId)
        await onPluginNarrowed?.(owner, row.connectionId);
    }
    onConnectionsChanged();
  }

  /** Every computer and phone agents may be allowed to use, with the rule of each thing on it. */
  async computerUseInventory(ownerUserId: UserId) {
    const [inventory, rules] = await readTogether([
      this.#computerUse?.eligibleInventory(ownerUserId) ?? { machines: [], phones: [] },
      readDeviceRulebook(this.#options.database, ownerUserId),
    ]);
    return {
      machines: inventory.machines.flatMap((machine) => {
        const device = rules.device(machine.deviceId);
        if (!device) return [];
        const chosen = rules.apps(machine.deviceId);
        const named = this.namedApps(machine.deviceId).flatMap(
          (identity) => rules.app(machine.deviceId, identity) ?? [],
        );
        return [
          {
            ...machine,
            device,
            apps: [
              ...chosen,
              ...named.filter(({ id }) => !chosen.some((entry) => entry.id === id)),
            ].flatMap(appEntry),
          },
        ];
      }),
      phones: inventory.phones.flatMap((phone) => {
        const screen = rules.thing(phone.deviceId, "screen");
        return screen ? [{ ...phone, id: screen.id, screen }] : [];
      }),
    };
  }

  /**
   * What one grant reaches of a computer's apps: those the inventory has, and those the grant
   * itself names, which need no choice of the person's and no earlier look-up to be used.
   */
  grantedApps(
    machine: {
      readonly device: RuledDeviceRow;
      readonly apps: readonly ReturnType<typeof appEntry>[number][];
    },
    grant: AgentGrant | null,
  ) {
    if (grant?.scope !== "selected") return machine.apps;
    const held = machine.apps.filter(({ subject }) => grantedThing(grant, subject) !== null);
    const named = givenResources(grant).flatMap((row) => {
      if (row.kind !== "device-thing" || !row.app || row.deviceId !== machine.device.deviceId)
        return [];
      // An app the inventory has under another signer is not the one this grant names.
      if (machine.apps.some(({ subject }) => subject.thing === row.thing)) return [];
      const id = this.nameApp(row.deviceId, row.app);
      return appEntry(deviceThingSubject(machine.device, row.thing, this.namedApp(id), null));
    });
    return [...held, ...named];
  }

  /** Which Run on this Host holds each app, or the display, on that computer. */
  async computerAppHolders(deviceId: DeviceId): ReturnType<DeviceComputerUseGateway["holders"]> {
    return this.#computerUse?.holders(deviceId) ?? new Map();
  }

  /** Owned app inventory uses no control session and remains available while paused. */
  async installedComputerApps(
    input: {
      readonly actorUserId: UserId;
      readonly deviceId: DeviceId;
    } & Partial<ComputerUseInstalledAppsParams>,
    machines?: readonly DeviceComputerOption[],
    authority?: ComputerInventoryAuthority,
  ): Promise<
    z.infer<typeof ComputerUseInstalledAppsResultSchema> & {
      readonly unavailableReason?: "offline" | "not-ready";
    }
  >;
  async installedComputerApps(
    input: {
      readonly actorUserId: UserId;
      readonly deviceId: DeviceId;
      readonly definitionId: PhoneDisplayDefinitionId;
    } & Partial<PhoneDisplayInstalledAppsParams>,
    machines?: readonly DeviceComputerOption[],
    authority?: ComputerInventoryAuthority,
  ): Promise<PhoneDisplayInstalledAppsResult>;
  async installedComputerApps(
    input: {
      readonly actorUserId: UserId;
      readonly deviceId: DeviceId;
      readonly definitionId?: PhoneDisplayDefinitionId;
    } & Partial<ComputerUseInstalledAppsParams>,
    machines?: readonly DeviceComputerOption[],
    authority?: ComputerInventoryAuthority,
  ): Promise<
    | (z.infer<typeof ComputerUseInstalledAppsResultSchema> & {
        readonly unavailableReason?: "offline" | "not-ready";
      })
    | PhoneDisplayInstalledAppsResult
  > {
    const computerUse = this.#computerUse;
    if (!computerUse)
      throw new OpensteerError({
        code: "conflict",
        message: "Computer use isn’t available in this Opensteer.",
      });
    try {
      const { actorUserId, deviceId, definitionId, ...params } = input;
      const inventory =
        machines ??
        (await computerUse.eligibleMachines(actorUserId, definitionId ?? computerUseDefinitionId));
      const machine = inventory.find((machine) => machine.deviceId === deviceId);
      if (!machine)
        throw new ComputerUseError(
          "unsupported",
          "Only an owned computer that serves this app can list its apps.",
        );
      if (
        !isPhoneDisplayDefinitionId(definitionId) &&
        (machine.state === "offline" || (machine.state === "unavailable" && !machine.macSession))
      )
        return {
          apps: [],
          total: 0,
          unavailableReason: machine.state === "offline" ? "offline" : "not-ready",
        };
      if (machine.state === "offline")
        throw new ComputerUseError("offline", `${machine.name} is offline.`);
      return isPhoneDisplayDefinitionId(definitionId)
        ? await computerUse.installedApps(
            deviceId,
            actorUserId,
            PhoneDisplayInstalledAppsParamsSchema.parse(params),
            definitionId,
            authority,
          )
        : await computerUse.installedApps(
            deviceId,
            actorUserId,
            ComputerUseInstalledAppsParamsSchema.parse(params),
            undefined,
            authority,
          );
    } catch (error) {
      if (!(error instanceof ComputerUseError)) throw error;
      if (!isPhoneDisplayDefinitionId(input.definitionId) && error.code === "offline")
        return { apps: [], total: 0, unavailableReason: "offline" };
      throw new OpensteerError({
        cause: error,
        code: error.code === "offline" ? "conflict" : "bad_request",
        message: error.message,
        retryable: error.retryable,
      });
    }
  }

  async stopComputerUseSession(input: {
    readonly actorUserId: UserId;
    readonly sessionId: ComputerUseSessionId;
  }): Promise<void> {
    const computerUse = this.#computerUse;
    if (!computerUse) return;
    try {
      await computerUse.stop(input.sessionId, input.actorUserId);
    } catch (error) {
      if (!(error instanceof ComputerUseError)) throw error;
      throw new OpensteerError({ cause: error, code: "forbidden", message: error.message });
    }
  }

  /** Only the device can turn a name or path into the exact identity its rule is about. */
  async resolveComputerApp(input: { deviceId: DeviceId; app: string; originatingRunId?: RunId }) {
    const computerUse = this.#computerUse;
    if (!computerUse)
      throw new OpensteerError({ code: "conflict", message: "Computer Use is unavailable." });
    await this.#options.computerApps.requireAgentAccess(
      input.deviceId,
      undefined,
      computerUseDefinitionId,
    );
    const resolved = await computerUse.resolveApp({
      app: input.app,
      deviceId: input.deviceId,
      ...(input.originatingRunId ? { runId: input.originatingRunId } : {}),
    });
    if (!resolved.allowed)
      throw new OpensteerError({
        code: "bad_request",
        message: resolved.reason ?? "This app cannot be used by agents.",
      });
    this.nameApp(input.deviceId, resolved.identity);
    return resolved.identity;
  }
}
