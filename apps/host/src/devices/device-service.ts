import type { BuiltinToolOutcome } from "../plugins/parts/builtin-mcp-wire.js";
import { ComputerAccessNeeded } from "../computer-use/computer-repl/computer-repl-service.js";
import { computerMachineProblem } from "./computer-use-discovery.js";
import { gatherComputerAccess } from "./computer-access.js";
import {
  deviceComputerApps,
  deviceComputerUse,
  type DeviceComputerAppsPort,
  type DeviceComputerUseGateway,
  type ComputerUseGateway as RoutedComputerUseGateway,
  type DeviceComputerScope,
  type DeviceComputerResult,
} from "./device-computer-gateway.js";
import {
  DeviceIntegrationConnectionReaderSchema,
  type IntegrationConnectionSummary as LegacyIntegrationConnectionSummary,
} from "@opensteer/integration-core";
import { isPhoneDisplayDefinitionId, type DeviceId } from "@opensteer/core";
import {
  AndroidPhoneNavigationSchema,
  PhoneDisplayActionTypeSchema,
  PhoneDisplayInstalledAppsParamsSchema,
  computerUseSessionAppKey,
  iphoneScreenDefinitionId,
  type PhoneDisplayDefinitionId,
} from "@opensteer/protocol";
import { createHash, randomUUID } from "node:crypto";

import { TabIdSchema, WindowIdSchema, type TabId, type WindowId } from "@opensteer/core";
import {
  AgentOperationTargetSchema,
  agentGrantAccess,
  OpensteerError,
  ToolBlockedError,
  refused,
  UserIdSchema,
  type AgentConnectionId,
  type Blocked,
  type DevicePermissionKey,
  type MacPermission,
  type RunId,
  type RunnerId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import type {
  AdministrationCommandIdentity,
  CallableIntegrationTool,
  CreateIntegrationGrantInput,
  InstallIntegrationInput,
  IntegrationDiscoveryRequester,
  IntegrationPlatformStore,
  IntegrationRequester,
  AgentWorkBinding,
} from "@opensteer/database";
import {
  agentWorkBinding,
  integrationConnectionGrantTarget,
  isAgentWorkBinding,
  parseAgentWorkBinding,
} from "@opensteer/database";
import { accessCoversEffect, type IntegrationAccess } from "@opensteer/integration-core/access";
import type { IntegrationDefinition } from "@opensteer/integration-core/adapter";
import { prepareDeviceDefinition } from "@opensteer/database";
import {
  computerAppIdentityKey,
  computerAppNamesApp,
  computerConnectionApp,
  isComputerAppDefinition,
  macAppIdentityOf,
  type CanonicalDesktopAppIdentity,
  type ComputerAppDefinition,
  type ComputerAppOperation,
} from "@opensteer/integration-core/computer-app";
import {
  integrationDefinitionDigest,
  integrationSchemaDigest,
} from "@opensteer/integration-core/digest";
import {
  IntegrationConnectionIdSchema,
  type IntegrationConnectionId,
  type IntegrationInstallationId,
} from "@opensteer/integration-core/ids";
import type {
  DeviceIntegrationConnectionSummary as IntegrationConnectionSummary,
  IntegrationGrant,
  IntegrationInstallation,
  IntegrationReadiness,
  IntegrationServer,
} from "@opensteer/integration-core/models";
import {
  ComputerUseBindParamsSchema,
  ComputerUseDataAppIdSchema,
  computerUseDataApps,
  computerUseDataGrantPermission,
  remedyPermission,
  type ComputerAppFiles,
  computerUseActHeadline,
  computerUseHeadline,
  computerUseToolRequiredSentence,
  computerUseUpdateMacSentence,
  type RunnerRunFileResult,
} from "@opensteer/protocol";
import type { RunnerRegistry } from "@opensteer/orchestration";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { delay } from "@opensteer/shared/delay";
import { validateJsonSchema } from "@opensteer/shared/jsonSchemaValidation";
import { z } from "zod";
import type { RunCapabilityClaims } from "../agents/run-capability.js";
import type { RunFileRelay } from "../agents/run-file-relay.js";
import type { RunToolScope } from "../agents/run-tool-tokens.js";
import type { TaskScriptReview } from "../agent-work/task-script-review.js";
import type { RunToolContext, ToolCaller } from "../agents/tool-caller.js";
import {
  computerAppAvailabilityDetail,
  computerAppSentence,
  computerAppTransportUnavailableDetail,
  iphoneAppsUnavailableDetail,
  phoneAvailabilityDetail,
} from "../computer-apps/computer-app-availability.js";
import type { ComputerAppHub } from "../computer-apps/computer-app-hub.js";
import {
  ComputerReplService,
  type ComputerReplInvocation,
} from "../computer-use/computer-repl/computer-repl-service.js";
import type { ReplContent, ReplReply } from "../computer-use/computer-repl/messages.js";
import {
  bindNativeTab,
  type ExistingNativeTab,
} from "../computer-use/computer-repl/native-tab-binding.js";
import type { NativeReplTabTarget, NativeTabTargets } from "../computer-use/native-tab-targets.js";
import {
  ComputerUseError,
  computerUseDefinitionId,
  type ComputerUseContext,
  type ComputerUseLease,
  type ComputerInventoryAuthority,
  type ComputerUseSessionAuthority,
} from "../computer-use/computer-use-service.js";
import { DeviceAccessRefusal, type KnownDevice } from "../administration/device-access.js";
import type { DeviceDriverIdentity } from "@opensteer/core";
import { deviceAccessBlocked, permissionRequiredCode } from "./target-blocked.js";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { sanitizeToolResult, type ServerToolResult } from "../plugins/parts/server-mcp.js";
import type { BuiltinMcp } from "../plugins/parts/builtin-mcp.js";
import type { ServerPart } from "../plugins/parts/server-part.js";
import type { TabServicePort } from "../tabs/ports.js";
import { ComputerAppApprovalService } from "./computer-app-approval-service.js";
import {
  computerObservationContent,
  iphoneScreenStatusContent,
} from "./computer-use-tool-result.js";
import { IntegrationAuthorizationRequiredError } from "./integration-authorization-required.js";

/** A computer that names no platform is a Mac. */
const isMac = ({ platform }: { readonly platform?: string | undefined }) =>
  platform !== "win32" && platform !== "linux";

/** How long a device's apps may lag what the device itself just said of a permission. */
const permissionsCaughtUpMs = 5_000;

/** What moving a file between a Run and a computer app needs from the Host. */
export interface RunFilePort {
  /** Whether this Runner's apps can move files for an operation. */
  appFiles(runnerId: RunnerId): boolean;
  readonly relay: RunFileRelay;
  request: RunnerRegistry["requestRunFile"];
  /** Whether this Runner can give a Run files and take them from it. */
  runFiles(runnerId: RunnerId): boolean;
}

/**
 * Which engine one call's Thread runs on, asked as the person running it: the
 * Thread is theirs, and this Host reads no Thread on nobody's behalf.
 */
export interface EngineCapabilityQuery extends RunToolContext {
  readonly ownerUserId: UserId;
}

/** What `callTool`, the rpc surface and `access_request` need of sessions. */
export type ComputerUseGateway = RoutedComputerUseGateway;

type ComputerPlacement = NonNullable<
  Awaited<ReturnType<IntegrationPlatformStore["getDeviceComputerConnectionForCall"]>>
>;
type PreparedIntegrationMaterial = Omit<InstallIntegrationInput, "actorUserId" | "requestId">;

/** One installation as a discovery inventory lists it, with each server's and tool's readiness. */
interface DiscoveryInventoryEntry {
  readonly accounts: readonly {
    readonly account: string;
    readonly connectionId: IntegrationConnectionId;
  }[];
  readonly installation: IntegrationInstallation;
  readonly readiness: {
    readonly servers: readonly IntegrationReadiness[];
    readonly tools: readonly {
      readonly readiness: IntegrationReadiness;
      readonly toolId: string;
    }[];
  };
  readonly servers: readonly Pick<IntegrationServer, "id" | "transport">[];
  readonly tools: readonly { readonly id: string; readonly name: string }[];
}

interface RunFileRoute {
  close(failure?: Error): void;
  readonly files: ComputerAppFiles;
  /** The Run's side, when it is on another Runner. */
  readonly peer?: Promise<RunnerRunFileResult>;
}

/**
 * The device stack's authority: which computer apps and phones a task may
 * use, on which computer, with what access. It dispatches their data tools,
 * moves their files to and from Runs, runs `computer_use`, records each
 * operation, and keeps their approvals and built-in installations.
 */
/**
 * A connected agent's direct work driving the one app or phone screen its operation was admitted
 * for. Every callback stays on that target, and the work binding is its only authority.
 */
export interface ComputerAgentCaller {
  readonly ownerUserId: UserId;
  readonly connectionId: AgentConnectionId;
  /** The open work the operation runs in: `agent:<connectionId>:<generation>`. */
  readonly bindingId: AgentWorkBinding;
  /** The approval row (a Mac app, or a phone screen) the operation named. */
  readonly target: IntegrationConnectionId;
  readonly generation: string;
  readonly deviceId: DeviceId;
  readonly driver?: DeviceDriverIdentity;
  readonly readOnly: boolean;
  /** Re-admits the operation's work and target; called before every command. */
  readonly recheck: () => Promise<void>;
  readonly submitted?: (mayHaveEffect?: boolean) => void;
  readonly stopped?: () => never;
}

/**
 * An automation script driving approved apps or phone screens through `computer_use`.
 * Every callback re-checks the automation's live binding before sending a command.
 */
export interface ComputerProgramCaller {
  readonly script?: TaskScriptReview | undefined;
  readonly ownerUserId: UserId;
  readonly threadId: ThreadId;
  readonly bindingId: string;
  readonly replKey: RunId;
  readonly recheck?: () => Promise<void>;
  readonly connectionWork?: true;
}

/**
 * A computer call's caller: a Run or an automation script, both in a task, or a connected
 * agent's direct work, which is in none.
 */
type ComputerCaller =
  | (ToolCaller & {
      readonly script?: TaskScriptReview | undefined;
      readonly agent?: undefined;
      readonly program?: ComputerProgramCaller;
    })
  | {
      readonly run: null;
      readonly agentBindingId: AgentWorkBinding;
      readonly agent: ComputerAgentCaller;
      readonly script?: undefined;
      readonly program?: undefined;
    };

/**
 * The key one generation of a connected agent's work keeps its computer work under in the REPL
 * and the computer-use service, in the shape those keys take: derived from its binding, so each
 * generation has its own and a closing one never reaches the next. It names no Run, and nothing
 * reads authority from it.
 */
export function agentWorkComputerKey(bindingId: AgentWorkBinding): RunId {
  const hex = createHash("sha256").update(bindingId).digest("hex");
  return `run_${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((Number.parseInt(hex[16]!, 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}` as RunId;
}

/**
 * What ends with one generation of a connected agent's work (Stop, Disconnect, narrowing, idle):
 * its computer-use sessions, which tell the Mac or phone to close, and its script context.
 * Anything but an agent work binding is left alone.
 */
export async function endAgentWorkComputers(
  bindingId: string,
  ports: {
    readonly computerUse:
      { closeForAgent(runId: RunId, connectionId: AgentConnectionId): Promise<void> } | undefined;
    readonly devices: Pick<DeviceService, "endAgentComputerWork">;
  },
): Promise<void> {
  const work = parseAgentWorkBinding(bindingId);
  if (!work) return;
  const binding = agentWorkBinding(work.connectionId, work.generation);
  await Promise.all([
    ports.computerUse?.closeForAgent(agentWorkComputerKey(binding), work.connectionId),
    ports.devices.endAgentComputerWork(binding),
  ]);
}

function computerOwner(caller: ComputerCaller): UserId {
  if (caller.run) return caller.run.requestedBy;
  if (caller.agent) return caller.agent.ownerUserId;
  if (caller.program) return caller.program.ownerUserId;
  throw refused("conflict", "This computer context has ended.");
}

/** What a target that is not this session's reads as: nothing about whether it exists. */
function notThisAgentsTarget(): never {
  throw refused(
    "not_found",
    "No app or phone screen shared with this agent matches. Call discover for what you can use.",
  );
}

const computerObservations = new Set([
  "apps",
  "phones",
  "installedApps",
  "windows",
  "bind",
  "observe",
]);

function computerApprovalGeneration(
  driver: DeviceDriverIdentity | undefined,
  computer:
    | { readonly policyRevision: number | null; readonly access: IntegrationAccess }
    | null
    | undefined,
) {
  return (
    "approval:" +
    JSON.stringify([
      computer?.policyRevision ?? 0,
      computer?.access ?? null,
      driver?.runnerId ?? null,
      driver?.role ?? null,
      driver?.generation ?? null,
    ])
  );
}

/**
 * A Run's bind opened, or reauthorized, the person's open tab for a device target (`windowId`:
 * a Mac window; absent: the phone screen).
 */
export type DeviceTabUsed = (
  claims: RunToolScope,
  tabId: TabId,
  title: string,
  target: { readonly deviceId: DeviceId; readonly windowId?: WindowId },
) => void;

export class DeviceService {
  readonly #builtins: Pick<BuiltinMcp, "call"> | undefined;
  readonly #listConnections: (
    ownerUserId: UserId,
  ) => Promise<readonly IntegrationConnectionSummary[]>;
  readonly #computerApps: Pick<
    ComputerAppHub,
    | "appStatus"
    | "attached"
    | "requireAgentAccess"
    | "withRunnerAdmission"
    | "withDeviceAdmission"
    | "withDeviceAdmissions"
    | "requireDeviceAgentAccess"
    | "deviceStatus"
  >;
  readonly #definitions: readonly IntegrationDefinition[];
  readonly #store: IntegrationPlatformStore;
  readonly #servers: Pick<ServerPart, "endRun">;
  readonly #onSettingsChanged: (input: {
    installationId?: string;
    ownerUserId?: UserId;
  }) => Promise<void>;
  readonly #isRunnerConnected: (runnerId: RunnerId) => boolean;
  readonly #computerUse: DeviceComputerUseGateway | null;
  readonly #deviceApps: DeviceComputerAppsPort;
  readonly #onDeviceTargetAcquired:
    ((target: import("../tabs/ports.js").DeviceNativeTargetAcquired) => Promise<TabId>) | undefined;
  readonly #onTabUsed: DeviceTabUsed | undefined;
  readonly #nativeTabs: Pick<NativeTabTargets, "acquired" | "captureMembership"> | undefined;
  readonly #tabs: Pick<TabServicePort, "get" | "authorizeBind"> | undefined;
  readonly #nativeTabTarget:
    ((ownerId: UserId, tabId: TabId) => Promise<NativeReplTabTarget>) | undefined;
  readonly computerRepl: ComputerReplService;
  readonly #computerDriver:
    ((deviceId: DeviceId, definitionId: string) => Promise<DeviceDriverIdentity>) | undefined;
  readonly #runnerSleeping: (runnerId: RunnerId) => boolean;
  readonly #computerToolEnabled: (
    context: RunCapabilityClaims<string>,
  ) => boolean | Promise<boolean>;
  readonly #computerUseVersion: (runnerId: RunnerId) => number | undefined;
  readonly #runFiles: RunFilePort | undefined;
  readonly #mcpImageContent: (context: EngineCapabilityQuery) => Promise<boolean>;
  /** Where the person finds a device, for an agent in another app to pass on. */
  readonly deviceLink: (deviceId: DeviceId) => string | undefined;
  /** Who may use which app on which Mac; this service only dispatches the calls. */
  readonly computerAppApprovals: ComputerAppApprovalService;

  constructor(options: {
    readonly listConnections: (
      ownerUserId: UserId,
    ) => Promise<readonly (IntegrationConnectionSummary | LegacyIntegrationConnectionSummary)[]>;
    readonly builtins?: Pick<BuiltinMcp, "call">;
    readonly computerApps: Pick<
      ComputerAppHub,
      | "appStatus"
      | "reportsApp"
      | "compatibilityReason"
      | "attached"
      | "machinesFor"
      | "requireAgentAccess"
      | "withRunnerAdmission"
      | "withDeviceAdmission"
      | "withDeviceAdmissions"
      | "requireDeviceAgentAccess"
      | "deviceStatus"
      | "agentSessionGuardsSupported"
      | "refuseOutdatedForAgentSession"
    >;
    /**
     * Sessions for the one definition whose connections name an app's whole
     * interface. Absent leaves every `gui` tool row uncallable, which is what
     * a Host built without it should answer rather than pretending.
     */
    readonly computerUse?: ComputerUseGateway | null;
    readonly deviceComputerUse?: DeviceComputerUseGateway;
    readonly deviceComputerApps?: DeviceComputerAppsPort;
    readonly onDeviceInputAccessWithdrawn?: (id: DeviceId) => void;
    readonly onDeviceTargetAcquired?: (
      target: import("../tabs/ports.js").DeviceNativeTargetAcquired,
    ) => Promise<TabId>;
    readonly onTabUsed?: DeviceTabUsed;
    readonly nativeTabs?: Pick<NativeTabTargets, "acquired" | "captureMembership">;
    readonly tabs?: Pick<TabServicePort, "get" | "authorizeBind">;
    readonly nativeTabTarget?: (ownerId: UserId, tabId: TabId) => Promise<NativeReplTabTarget>;
    readonly computerToolEnabled?: (
      context: RunCapabilityClaims<string>,
    ) => boolean | Promise<boolean>;
    readonly computerDriver?: (
      deviceId: DeviceId,
      definitionId: string,
    ) => Promise<DeviceDriverIdentity>;
    readonly runnerSleeping?: (runnerId: RunnerId) => boolean;
    readonly computerUseVersion?: (runnerId: RunnerId) => number | undefined;
    readonly runFiles?: RunFilePort;
    readonly computerReplTime?: Pick<
      ConstructorParameters<typeof ComputerReplService>[0],
      "clock" | "wait" | "workerEntry"
    >;
    /**
     * Whether this Run's engine renders MCP image content blocks. An engine
     * that does not gets the tree and a sentence saying the picture is not
     * available here, rather than a block it would drop or choke on.
     */
    readonly mcpImageContent?: (context: EngineCapabilityQuery) => Promise<boolean>;
    readonly deviceLink?: (deviceId: DeviceId) => string;
    readonly definitions: readonly IntegrationDefinition[];
    /** Plugin servers on computers: a Run's sessions with them end with the Run. */
    readonly servers: Pick<ServerPart, "endRun">;
    readonly onConnectionsChanged: () => void;
    readonly onPluginNarrowed?: (owner: UserId, id: IntegrationConnectionId) => Promise<void>;
    readonly onSettingsChanged?: (input: {
      installationId?: string;
      ownerUserId?: UserId;
    }) => Promise<void>;
    readonly onInputAccessWithdrawn?: (runnerId: RunnerId) => void;
    readonly isRunnerConnected: (runnerId: RunnerId) => boolean;
    readonly store: IntegrationPlatformStore;
  }) {
    this.#listConnections = async (owner) =>
      (await options.listConnections(owner)).map((row) =>
        DeviceIntegrationConnectionReaderSchema.parse(row),
      );
    this.#deviceApps = options.deviceComputerApps ?? deviceComputerApps(options.computerApps);
    this.#computerApps = options.computerApps;
    this.#builtins = options.builtins;
    this.#definitions = options.definitions;
    this.#servers = options.servers;
    this.#onSettingsChanged = options.onSettingsChanged ?? (async () => undefined);
    this.#isRunnerConnected = options.isRunnerConnected;
    this.#computerUse =
      options.deviceComputerUse ??
      (options.computerUse ? deviceComputerUse(options.computerUse) : null);
    this.#onDeviceTargetAcquired = options.onDeviceTargetAcquired;
    this.#nativeTabs = options.nativeTabs;
    this.#onTabUsed = options.onTabUsed;
    this.#tabs = options.tabs;
    this.#nativeTabTarget = options.nativeTabTarget;
    // Silence is not a declaration: an engine that has not said it renders MCP
    // image content is treated as one that does not, exactly as an older
    // Runner's unstated `steering` is treated as unsupported.
    this.#mcpImageContent = options.mcpImageContent ?? (async () => false);
    this.deviceLink = options.deviceLink ?? (() => undefined);
    this.#store = options.store;
    this.#computerToolEnabled = options.computerToolEnabled ?? (() => false);
    this.#computerDriver = options.computerDriver;
    this.#runnerSleeping = options.runnerSleeping ?? (() => false);
    this.#computerUseVersion = options.computerUseVersion ?? (() => undefined);
    this.#runFiles = options.runFiles;
    this.computerRepl = new ComputerReplService({
      ...options.computerReplTime,
      invoke: async () => {
        throw refused("conflict", "Computer code requires an authenticated execution.");
      },
    });
    this.computerAppApprovals = new ComputerAppApprovalService({
      computerApps: this.#deviceApps,
      computerUse: this.#computerUse,
      definitions: this.#definitions,
      installCatalogDefinition: (input) => this.installDefinition(input),
      listConnections: this.#listConnections,
      onConnectionsChanged: options.onConnectionsChanged,
      onPluginNarrowed: options.onPluginNarrowed,
      onInputAccessWithdrawn:
        options.onDeviceInputAccessWithdrawn ??
        (async (id) => {
          const runner = await options.store.getDeviceSelfRunnerId(id);
          if (runner) options.onInputAccessWithdrawn?.(runner);
        }),
      store: this.#store,
    });
  }

  deviceConnections(owner: UserId) {
    return this.#listConnections(owner);
  }

  /** The targets of the device-app commands, from the same owner reads as
   * Settings. Setup launch arguments and identity data stay on the review screen. */
  async deviceAppState(owner: UserId) {
    const [connections, grants, requests, overview, installations] = await Promise.all([
      this.deviceConnections(owner),
      this.#store.listGrants({ ownerUserId: owner }),
      this.#store.listDeviceComputerAppSetupRequests(owner),
      this.#store.settings.overview(owner),
      this.#store.listInstallations(),
    ]);
    return {
      installations: installations.map(({ id, name, title, sourceKind, status, provenance }) => ({
        id,
        name,
        title,
        sourceKind,
        status,
        definitionId: typeof provenance.definitionId === "string" ? provenance.definitionId : null,
      })),
      placements: overview.rows.map(({ target, title, placement, permissions }) => ({
        target,
        title,
        ...placement,
        canEnable: permissions.canEnable,
      })),
      connections: connections.map(({ id, displayName, definitionId, status, computer }) => ({
        id,
        displayName,
        definitionId,
        status,
        deviceId: computer?.deviceId ?? null,
        app: computer?.app ?? null,
        desktopApp: computer?.desktopApp ?? null,
        access: computer?.access ?? null,
        blocked: !!computer?.blockedAt,
      })),
      grants: grants
        .filter((item) => item.status === "active")
        .map(({ id, alias, connectionId, installationId, access, isDefault }) => ({
          id,
          alias,
          connectionId,
          installationId,
          access,
          isDefault,
        })),
      setupRequests: requests.map(({ id, definitionId, deviceId, access, kind, expiresAt }) => ({
        id,
        definitionId,
        deviceId,
        access,
        kind,
        expiresAt,
      })),
    };
  }

  get store(): IntegrationPlatformStore {
    return this.#store;
  }

  /** Why this device refuses agents now, worded for a connected agent when `connection` is set. */
  async localDeviceAccessBlocked(
    deviceId: DeviceId,
    connection = false,
    known?: KnownDevice,
    definitionId?: string,
  ) {
    try {
      await this.#deviceApps.requireAgentAccess(deviceId, known, definitionId);
    } catch (error) {
      const blocked = deviceAccessBlocked(error, connection);
      if (!blocked) throw error;
      return blocked;
    }
    return undefined;
  }

  async listCallableTools(input: IntegrationRequester) {
    return this.#store.listCallableTools(input);
  }

  /**
   * The permission that keeps one operation of a Mac's app from running, as that Mac last reported
   * it, and the others the same work reads with. Null where no permission stands in its way.
   */
  async appPermissionOff(input: {
    readonly ownerUserId: UserId;
    readonly connectionId: IntegrationConnectionId;
    readonly operation: string;
    readonly effect: "read" | "write";
  }): Promise<{
    readonly machineId: DeviceId;
    readonly permission: MacPermission;
    readonly also: readonly MacPermission[];
  } | null> {
    const placement = await this.#store.getDeviceComputerConnectionForCall(input);
    const definitionId = placement?.connection.definitionId;
    if (!placement || !definitionId) return null;
    const status = await this.#deviceApps.appStatus(placement.deviceId, definitionId);
    const operation = status?.operations.find(({ operation }) => operation === input.operation);
    if (operation?.state !== "permission-required" || !operation.remedy) return null;
    const app = ComputerUseDataAppIdSchema.safeParse(definitionId);
    return {
      machineId: placement.deviceId,
      permission: remedyPermission(operation.remedy),
      also: app.success
        ? computerUseDataApps[app.data][input.effect].map(
            (grant) => computerUseDataGrantPermission[grant],
          )
        : [],
    };
  }

  /** Waits until no app on a device still reports one of these permissions as off, for a moment. */
  async permissionsCaughtUp(
    deviceId: DeviceId,
    permissions: readonly DevicePermissionKey[],
    signal?: AbortSignal,
  ): Promise<void> {
    const apps = [computerUseDefinitionId, ...ComputerUseDataAppIdSchema.options];
    const until = Date.now() + permissionsCaughtUpMs;
    while (Date.now() < until) {
      const statuses = await Promise.all(
        apps.map((app) => this.#deviceApps.appStatus(deviceId, app)),
      );
      const behind = statuses.some((status) =>
        status?.operations.some(
          ({ remedy, state }) =>
            state === "permission-required" &&
            remedy !== null &&
            permissions.includes(remedyPermission(remedy)),
        ),
      );
      if (!behind) return;
      await delay(100, signal);
    }
  }

  localDiscoveryFacts(ownerUserId: UserId) {
    const connections = new Map<
      IntegrationConnectionId,
      ReturnType<IntegrationPlatformStore["getDeviceComputerConnectionForCall"]>
    >();
    const connectionFor = (connectionId: IntegrationConnectionId) => {
      const pending = connections.get(connectionId);
      if (pending) return pending;
      const loaded = this.#store.getDeviceComputerConnectionForCall({
        connectionId,
        ownerUserId,
      });
      connections.set(connectionId, loaded);
      return loaded;
    };
    return { connectionFor };
  }

  /** Every installation as this requester's agents see it, with what makes each unusable now. */
  async listDiscoveryInventory(input: IntegrationDiscoveryRequester) {
    return this.withAvailability(await this.#store.listDiscoveryInventory(input), input);
  }

  /**
   * An inventory as an agent should read it: each tool of an app, a phone or
   * a server a computer runs that is there but cannot be used now says why.
   * With `offlineAtCall`, a device or computer that is offline is left to the
   * device's own refusal, which the listing and the call both say; one that is
   * online but cannot serve its apps (its helper or integrations service is not
   * running) says so here, as its call does.
   */
  async withAvailability<Entry extends DiscoveryInventoryEntry>(
    inventory: readonly Entry[],
    input: {
      readonly ownerUserId: UserId;
      readonly ownerView?: boolean;
      readonly offlineAtCall?: boolean;
      readonly connectionId?: string | undefined;
      readonly agentBindingId?: string | undefined;
    },
    facts = this.localDiscoveryFacts(input.ownerUserId),
  ): Promise<Entry[]> {
    const connectedAgent =
      input.connectionId !== undefined ||
      (input.agentBindingId !== undefined && isAgentWorkBinding(input.agentBindingId));
    const { connectionFor } = facts;
    const readRuntime = (deviceId: DeviceId, definitionId: string) =>
      Promise.all([
        this.#deviceApps.attached(deviceId, definitionId),
        this.#targetConnected(deviceId, definitionId),
        this.#deviceApps.appStatus(deviceId, definitionId),
      ]).then(([attached, runnerConnected, status]) => ({ attached, runnerConnected, status }));
    const runtime = new Map<string, ReturnType<typeof readRuntime>>();
    const appRuntime = (deviceId: DeviceId, definitionId: string) => {
      const key = `${deviceId}:${definitionId}`;
      const previous = runtime.get(key);
      if (previous) return previous;
      const loaded = readRuntime(deviceId, definitionId);
      runtime.set(key, loaded);
      return loaded;
    };
    return Promise.all(
      inventory.map(async (entry) => {
        const computerServers = new Map(
          entry.servers.flatMap((server) =>
            server.transport.type === "computer"
              ? [[server.id, server.transport.definitionId] as const]
              : [],
          ),
        );
        if (computerServers.size === 0) return entry;
        const overlay = async (
          readiness: (typeof entry.readiness.servers)[number],
          operation?: string,
        ) => {
          // The owner can fix a disconnected device before agents request access.
          // A task still sees its outstanding authorization requirement first.
          if (
            readiness.code !== "READY" &&
            !(
              input.ownerView &&
              readiness.code === "ACCESS_GRANT_REQUIRED" &&
              computerServers.has(readiness.serverId)
            )
          )
            return readiness;
          const definitionId = computerServers.get(readiness.serverId);
          if (!definitionId || readiness.connectionId === null) return readiness;
          const connection = await connectionFor(readiness.connectionId);
          if (!connection) return readiness;
          const { status, attached, runnerConnected } = await appRuntime(
            connection.deviceId,
            definitionId,
          );
          if (
            input.offlineAtCall &&
            !runnerConnected &&
            !isPhoneDisplayDefinitionId(definitionId) &&
            !(connection.deviceProfile === "iphone" && connection.runnerUpdateRequired)
          )
            return readiness;
          const operationStatus =
            operation === undefined
              ? null
              : (status?.operations.find((candidate) => candidate.operation === operation) ?? null);
          const operationStatuses =
            operation === undefined ? (status?.operations ?? null) : operationStatus;
          const detail = isPhoneDisplayDefinitionId(definitionId)
            ? phoneAvailabilityDetail({
                attached,
                connection: connectedAgent,
                definitionId,
                availability:
                  (await this.#deviceApps.availability?.(connection.deviceId)) ?? undefined,
                phone: connection.runnerName,
                runnerConnected,
                status: operationStatuses,
              })
            : connection.deviceProfile === "iphone" && (!runnerConnected || !attached)
              ? connection.runnerUpdateRequired
                ? `Update Opensteer on ${connection.runnerName} to use its apps.`
                : runnerConnected
                  ? input.ownerView
                    ? `Apps aren’t connected. Reopen Opensteer on ${connection.runnerName}.`
                    : // To an agent, in the words its call says it (`callTool`, offline).
                      iphoneAppsUnavailableDetail(connection.runnerName)
                  : `${connection.runnerName} is offline. Open Opensteer there, and update if prompted.`
              : computerAppAvailabilityDetail({
                  // A Computer use account is one app, which is what comes back.
                  app:
                    computerConnectionApp(connection.connection.computer)?.displayName ??
                    entry.installation.title,
                  attached,
                  computer: connection.runnerName,
                  runnerConnected,
                  status: operationStatuses,
                });
          const permission =
            runnerConnected && attached && operationStatus?.state === "permission-required"
              ? operationStatus.remedy && remedyPermission(operationStatus.remedy)
              : null;
          return detail === null
            ? readiness
            : {
                ...readiness,
                code: "INTEGRATION_UNAVAILABLE" as const,
                detail,
                ...(permission ? { permission } : {}),
                provider: null,
                requiredAccess: null,
              };
        };
        const tools = await Promise.all(
          entry.readiness.tools.map(async ({ readiness, toolId }) => ({
            readiness: await overlay(
              readiness,
              entry.tools.find((tool) => tool.id === toolId)?.name,
            ),
            toolId,
          })),
        );
        return {
          ...entry,
          accounts: await Promise.all(
            entry.accounts.map(async (account) => {
              if (![...computerServers.values()].includes(computerUseDefinitionId)) return account;
              const connection = await connectionFor(account.connectionId);
              const app = computerConnectionApp(connection?.connection.computer);
              return app && connection
                ? { ...account, account: `${app.displayName} on ${connection.runnerName}` }
                : account;
            }),
          ),
          readiness: {
            ...entry.readiness,
            servers: await Promise.all(
              entry.readiness.servers.map(async (readiness) => {
                const serverTools = tools.filter(
                  (tool) =>
                    tool.readiness.serverId === readiness.serverId &&
                    tool.readiness.connectionId === readiness.connectionId,
                );
                if (serverTools.some((tool) => tool.readiness.code === "READY")) return readiness;
                // Every computer-app operation is reported separately. When no
                // exposed tool is ready, carry that tool's concrete blocker to
                // the server instead of folding in an unrelated ready operation.
                return serverTools[0]?.readiness ?? (await overlay(readiness));
              }),
            ),
            tools,
          },
        };
      }),
    );
  }

  async createGrant(input: CreateIntegrationGrantInput) {
    const create = () => this.#store.createGrant(input);
    if (!input.connectionId)
      return this.withDeviceAdmissions(
        await this.#store.listComputerDeviceIdsForInstallation(input.installationId),
        create,
      );
    const computer = await this.#store.getDeviceComputerConnectionForCall({
      connectionId: input.connectionId,
      ownerUserId: input.ownerUserId,
    });
    if (!computer) return create();
    return this.#deviceApps.withAdmission(computer.deviceId, async () => {
      const grant = await create();
      if (computer.access === "read-write" && grant.access === "read")
        await this.#grantNarrowed(input.ownerUserId, computer);
      return grant;
    });
  }

  async revokeGrant(input: {
    readonly administration?: AdministrationCommandIdentity | undefined;
    readonly grantId: IntegrationGrant["id"];
    readonly ownerUserId: UserId;
    readonly requestId: string;
  }): Promise<void> {
    const grant = (await this.#store.listGrants(input)).find(({ id }) => id === input.grantId);
    const computer = grant?.connectionId
      ? await this.#store.getDeviceComputerConnectionForCall({
          connectionId: grant.connectionId,
          ownerUserId: input.ownerUserId,
        })
      : null;
    const revoke = async () => {
      await this.#store.revokeGrant(input);
      if (computer) await this.#grantNarrowed(input.ownerUserId, computer);
    };
    const runners = computer
      ? [computer.deviceId]
      : grant
        ? await this.#store.listComputerDeviceIdsForInstallation(grant.installationId)
        : [];
    await this.withDeviceAdmissions(runners, revoke);
  }

  async #grantNarrowed(owner: UserId, computer: ComputerPlacement) {
    const { connection, deviceId } = computer;
    for (const [key, targets] of this.#replTargets)
      if (targets.has(connection.id)) {
        const caller = this.#replCallers.get(key);
        if (caller?.run)
          this.resetComputerGeneration(caller.run.runId, caller.run.bindingGeneration);
      }
    const app = computerConnectionApp(connection.computer);
    await this.computerAppApprovals.accessChanged(owner, [
      {
        app,
        appKey: app ? computerAppIdentityKey(app) : null,
        deviceId,
        definitionId: connection.definitionId,
        connectionId: connection.id,
      },
    ]);
  }

  computerToolEnabled(context: RunCapabilityClaims<string>): boolean | Promise<boolean> {
    return this.#computerToolEnabled(context);
  }

  async computerUseVersion(deviceId: DeviceId): Promise<number | undefined> {
    const self = await this.#store.getDeviceSelfRunnerId(deviceId);
    return self ? this.#computerUseVersion(self) : undefined;
  }

  async #targetConnected(deviceId: DeviceId, definitionId?: string): Promise<boolean> {
    // A phone's screen is its screen driver's (a Mac's, or an Android phone's helper), not its app's.
    if (definitionId !== undefined && isPhoneDisplayDefinitionId(definitionId))
      return this.#deviceApps.attached(deviceId, definitionId);
    const self = await this.#store.getDeviceSelfRunnerId(deviceId);
    return self ? this.#isRunnerConnected(self) : this.#deviceApps.attached(deviceId, definitionId);
  }

  /** Every device tool is checked again at handoff. */
  async #computerAuthority(callable: CallableIntegrationTool, caller: ComputerCaller) {
    const transport = callable.server.transport;
    if (transport.type !== "computer")
      throw new Error("Computer-backed integration server is invalid");
    const connectionId = callable.grant.connectionId;
    if (!connectionId) throw new IntegrationAuthorizationRequiredError(callable);
    const ownerUserId = UserIdSchema.parse(callable.grant.ownerUserId);
    const placement = await this.#store.getDeviceComputerConnectionForCall({
      connectionId,
      ownerUserId,
    });
    if (!placement) throw new IntegrationAuthorizationRequiredError(callable);
    const found = this.#definitions.find(({ id }) => id === transport.definitionId);
    const definition = found && isComputerAppDefinition(found) ? found : undefined;
    const screen = definition?.config.kind;
    const operations = screen ? definition.config.operations : placement.builtinOperations;
    if (!screen && placement.builtinUpdate) throw refused("conflict", placement.builtinUpdate);
    const operation = operations?.find(({ name }) => name === callable.tool.name);
    if (
      !definition ||
      !operation ||
      (screen &&
        (callable.installation.provenance.definitionId !== definition.id ||
          callable.installation.provenance.definitionDigest !==
            integrationDefinitionDigest(definition) ||
          callable.tool.schemaDigest !==
            integrationSchemaDigest({
              inputSchema: operation.inputSchema,
              outputSchema: operation.outputSchema,
            })))
    )
      throw new OpensteerError({
        code: "conflict",
        message: `${callable.installation.title} is being updated; search again`,
        retryable: true,
      });
    const admit = <Result>(
      send: (
        connection: NonNullable<typeof placement>,
        access: IntegrationAccess,
      ) => Promise<Result>,
    ) =>
      this.#deviceApps.withAdmission(placement.deviceId, async () => {
        const [connection, authority] = await Promise.all([
          this.#store.getDeviceComputerConnectionForCall({ connectionId, ownerUserId }),
          this.#store.listCallableTools(callerRequester(ownerUserId, caller)),
        ]);
        const current = authority.find(
          (candidate) =>
            candidate.grant.id === callable.grant.id &&
            candidate.tool.id === callable.tool.id &&
            (!screen
              ? candidate.tool.annotations?.readOnlyHint === (operation.effect === "read")
              : candidate.tool.schemaDigest === callable.tool.schemaDigest &&
                candidate.installation.provenance.definitionDigest ===
                  callable.installation.provenance.definitionDigest),
        );
        if (
          !connection ||
          !current ||
          connection.connection.status !== "connected" ||
          connection.runnerRevoked ||
          connection.deviceId !== placement.deviceId ||
          connection.connection.definitionId !== definition.id ||
          connection.connection.computer?.deviceId !== connection.deviceId ||
          !accessCoversEffect(connection.access, operation.effect) ||
          !accessCoversEffect(current.grant.access, operation.effect)
        )
          throw new IntegrationAuthorizationRequiredError(callable);
        if (caller.agent) await this.#assertAgentComputer(caller.agent, connection);
        // A connected agent's own call (its script or its plugin call) reads its words.
        const blocked = await this.localDeviceAccessBlocked(
          connection.deviceId,
          caller.agent !== undefined || isAgentWorkBinding(caller.agentBindingId),
          undefined,
          definition.id,
        );
        if (blocked) throw new ToolBlockedError(blocked);
        if (
          definition.id === computerUseDefinitionId &&
          this.#computerUseVersion(
            await this.#store.requireDeviceSelfRunnerId(connection.deviceId),
          ) !== 2
        )
          throw new ComputerUseError(
            "incompatible-version",
            computerUseUpdateMacSentence(connection.runnerName),
          );
        return send(
          connection,
          connection.access === "read" || current.grant.access === "read" ? "read" : "read-write",
        );
      });
    return { definition, operation, ownerUserId, placement, admit };
  }

  /**
   * A bounded data tool of a computer app — Messages, Contacts, Calendar,
   * Reminders, or an iPhone's Location and Photos — called on its computer.
   */
  async callTool(
    callable: CallableIntegrationTool,
    args: Readonly<Record<string, unknown>>,
    caller: ToolCaller,
    signal?: AbortSignal,
  ): Promise<ServerToolResult> {
    const transport = callable.server.transport;
    if (
      transport.type === "computer" &&
      (transport.definitionId === computerUseDefinitionId ||
        isPhoneDisplayDefinitionId(transport.definitionId))
    )
      return {
        content: [{ type: "text", text: computerUseToolRequiredSentence }],
        isError: true,
      };
    const { definition, operation, placement, admit } = await this.#computerAuthority(
      callable,
      caller,
    );
    const [issue] = validateJsonSchema(operation.inputSchema, args);
    if (issue)
      throw new OpensteerError({
        code: "bad_request",
        message: `Invalid ${operation.title} arguments at ${issue.path}: ${issue.message}`,
      });
    const runnerId = await this.#store.requireDeviceSelfRunnerId(placement.deviceId);
    // The relay carries files for these Messages tools outside the JSON-RPC payload.
    const files =
      definition.id === "apple-messages"
        ? operation.name === "send_message"
          ? ("send" as const)
          : operation.name === "export_attachment"
            ? ("export" as const)
            : undefined
        : undefined;
    const routed = files ? { ...operation, files } : operation;
    const route = this.#runFileRoute(
      routed,
      args,
      caller,
      {
        runnerId,
        runnerName: placement.runnerName,
      },
      signal,
    );
    if (typeof route === "string")
      return { content: [{ type: "text", text: route }], isError: true };
    try {
      if (!this.#builtins) throw refused("conflict", "Device plugins are unavailable.");
      const outcome = this.#builtins.call({
        deviceId: placement.deviceId,
        runnerId,
        pluginId: definition.id,
        operation,
        args,
        signal,
        files: route?.files,
        handoff: (send) =>
          admit(async (connection) => {
            if ((await this.#store.requireDeviceSelfRunnerId(connection.deviceId)) !== runnerId)
              throw new IntegrationAuthorizationRequiredError(callable);
            await caller.authorize?.();
            await send();
          }),
      });
      return await this.#finishComputerTool(outcome, route, callable, routed, placement);
    } finally {
      route?.close();
    }
  }

  /**
   * How this call's files reach its Run, a sentence saying why they cannot, or
   * undefined when none move. The Run's own Runner keeps them on that computer;
   * only a Run elsewhere sends bytes through the Host.
   */
  #runFileRoute(
    operation: ComputerAppOperation,
    args: Readonly<Record<string, unknown>>,
    caller: ToolCaller,
    placement: { readonly runnerId: RunnerId; readonly runnerName: string },
    signal: AbortSignal | undefined,
  ): RunFileRoute | string | undefined {
    const paths =
      operation.files === "send" && Array.isArray(args.files) ? args.files.map(String) : [];
    if (!operation.files || (operation.files === "send" && paths.length === 0)) return undefined;
    const run = caller.run;
    if (!run) return "Files move only inside a task. Delegate a task to do this.";
    const port = this.#runFiles;
    if (!port?.appFiles(placement.runnerId))
      return `Update Opensteer on ${placement.runnerName} to use ${operation.title}.`;
    if (!port.runFiles(run.runnerId))
      return "Update Opensteer on the computer running this task to move files.";
    const execution = { bindingGeneration: run.bindingGeneration, runId: run.runId };
    if (run.runnerId === placement.runnerId)
      return { close: () => undefined, files: { run: execution } };
    const relays = (operation.files === "send" ? paths : [""]).map(() => port.relay.open());
    const close = (failure?: Error) => relays.forEach((relay) => relay.close(failure));
    const stop = new AbortController();
    const onAbort = () => stop.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const peer = port.request(
      run.runnerId,
      operation.files === "send"
        ? {
            execution,
            files: paths.map((path, index) => ({ path, transfer: relays[index]!.upload })),
            type: "host.run-file.send",
          }
        : {
            execution,
            transfers: relays.map(({ download }) => download),
            type: "host.run-file.receive",
          },
      stop.signal,
    );
    // A refused path ends the Source Runner's wait at once, before anything is sent.
    const settled = peer.then(
      (result) => {
        if (!result.ok) close(new Error(result.message));
        return result;
      },
      (error: unknown) => {
        close(error instanceof Error ? error : undefined);
        throw error;
      },
    );
    settled.catch(() => undefined);
    return {
      close: (failure) => {
        close(failure);
        signal?.removeEventListener("abort", onAbort);
        stop.abort();
      },
      files: {
        transfers: relays.map((relay) =>
          operation.files === "send" ? relay.download : relay.upload,
        ),
      },
      peer: settled,
    };
  }

  async #finishComputerTool(
    result: Promise<BuiltinToolOutcome>,
    route: RunFileRoute | undefined,
    callable: CallableIntegrationTool,
    operation: ComputerAppOperation,
    placement: ComputerPlacement,
  ): Promise<ServerToolResult> {
    const answer = await result;
    if (answer.kind !== "ok") route?.close();
    const peer = route?.peer ? await route.peer.catch(() => null) : undefined;
    // A send keeps the app's answer unless the app definitely never sent: a transfer error
    // must never hide a send that may have happened.
    const peerDecides =
      operation.files === "export" || (answer.kind !== "ok" && answer.code !== "outcome-unknown");
    if (peerDecides && peer?.ok === false && peer.message)
      return { content: [{ type: "text", text: peer.message }], isError: true };
    const delivered = peer?.paths?.[0];
    if (answer.kind === "ok" && operation.files === "export" && peer !== undefined && !delivered)
      return {
        content: [{ type: "text", text: "The file did not reach this task. Try again." }],
        isError: true,
      };
    const outcome =
      answer.kind === "ok" && delivered
        ? { ...answer, value: { ...answer.value, path: delivered } }
        : answer;
    if (outcome.kind === "ok")
      return sanitizeToolResult(
        {
          content: [{ type: "text", text: JSON.stringify(outcome.value) }],
          structuredContent: z.record(z.string(), z.json()).parse(outcome.value),
        },
        null,
      );
    let message: string;
    switch (outcome.code) {
      case "offline":
        message =
          placement.deviceProfile === "iphone"
            ? iphoneAppsUnavailableDetail(placement.runnerName)
            : computerAppTransportUnavailableDetail(
                callable.installation.title,
                placement.runnerName,
                await this.#targetConnected(placement.deviceId),
              );
        break;
      case "permission-required":
        message = computerAppSentence(outcome.message, placement.runnerName);
        break;
      case "invalid-arguments":
      case "failed":
        message = outcome.message;
        break;
      case "unsupported":
        message = `Update Opensteer on ${placement.runnerName} to use ${operation.title}.`;
        break;
      case "outcome-unknown":
        // The app may have acted: unknown, never a failure the caller would repeat.
        throw new OperationOutcomeUnknown(
          `${placement.runnerName} did not confirm this. Check whether it happened before trying again.`,
        );
      case "lost":
        message = `${placement.runnerName} did not answer. Try again.`;
        break;
      case "busy":
        message = `${placement.runnerName} is busy with other requests. Try again in a moment.`;
        break;
    }
    return sanitizeToolResult({ content: [{ type: "text", text: message }], isError: true }, null);
  }

  /** Internal authority path. Window discovery/observation use read; input uses write. */
  async callComputerOperation(
    caller: ComputerCaller,
    target: IntegrationConnectionId,
    operation: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    deadline?: number,
    existingTab?: ExistingNativeTab,
    facts?: Awaited<ReturnType<DeviceService["computerAccess"]>>,
  ): Promise<ReplReply> {
    if ((!caller.run && !caller.agent && !caller.program) || !this.#computerUse)
      throw refused("forbidden", "Computer use requires a running task.");
    try {
      return await this.#callComputerOperation(
        caller,
        target,
        operation,
        args,
        signal,
        deadline,
        existingTab,
        facts,
      );
    } catch (error) {
      if (
        !(error instanceof ComputerUseError) ||
        operation === "release" ||
        !["offline", "busy", "incompatible-version", "permission-required"].includes(error.code)
      )
        throw error;
      const access = await this.#computerAccessFor(caller);
      const phone = access.phones.find(
        (entry) => (entry.connectionId ?? entry.connection?.connectionId) === target,
      );
      // Preserve the live iPhone refusal instead of rewriting it from discovery.
      if (phone?.definitionId === iphoneScreenDefinitionId) throw error;
      const machine = access.machines.find((entry) =>
        entry.apps.some((app) => app.connectionId === target),
      );
      const app = machine?.apps.find((entry) => entry.connectionId === target);
      const state = phone
        ? access.phone(phone)
        : machine && app
          ? access.app(machine, { displayName: app.name, bundleId: app.bundleId })
          : undefined;
      const name = phone?.name ?? machine?.name;
      const deviceId = phone?.deviceId ?? machine?.deviceId;
      const fallback =
        name && error.code !== "busy"
          ? computerMachineProblem({
              name,
              state:
                error.code === "offline"
                  ? "offline"
                  : error.code === "permission-required"
                    ? "permission-required"
                    : "ready",
              // Only a Mac's permission is asked for; any other device says it in its own words.
              ...(machine && isMac(machine)
                ? { link: caller.agent && this.deviceLink(machine.deviceId) }
                : { detail: error.message }),
              ...(error.code === "incompatible-version" ? { computerUseVersion: null } : {}),
            })?.blocked
          : undefined;
      const problem =
        state?.blocked ??
        fallback ??
        (error.code === "busy"
          ? {
              code: "busy",
              message: error.message,
              next: "Other work can continue; try again when the computer is free.",
            }
          : undefined);
      if (!problem) throw error;
      throw Object.assign(
        machine && problem.code === permissionRequiredCode
          ? this.#macPermissionRefusal(machine.deviceId, problem, operation)
          : new OpensteerError({
              code: "forbidden",
              reason: problem.code,
              message: problem.message,
              next: problem.next,
              ...(deviceId ? { details: { machineId: deviceId, capability: "apps" } } : {}),
            }),
        {
          ...("performed" in error ? { performed: error.performed } : {}),
          ...("content" in error ? { content: error.content } : {}),
          ...("value" in error ? { value: error.value } : {}),
        },
      );
    }
  }

  /** Computer Use is off on a Mac: the refusal names the permission, so the task can ask for it. */
  #macPermissionRefusal(
    deviceId: DeviceId,
    blocked: Blocked,
    operation = "observe",
  ): OpensteerError {
    const act = operation === "act";
    const remedy = this.#computerApps
      .appStatus(deviceId, computerUseDefinitionId)
      ?.operations.find(
        (entry) => entry.state === "permission-required" && act === (entry.operation === "act"),
      )?.remedy;
    const permission = remedy ?? (act ? "accessibility" : "screen-recording");
    return new OpensteerError({
      code: "forbidden",
      reason: blocked.code,
      message: blocked.message,
      next: blocked.next,
      details: { machineId: deviceId, capability: "apps", permission },
    });
  }

  // Re-resolve the actual target even for handles kept from earlier scripts.
  async #checkScriptTarget(
    script: TaskScriptReview,
    connection: ComputerPlacement,
    target: IntegrationConnectionId,
    write: boolean,
  ) {
    const computer = connection.connection.computer;
    const app = computerConnectionApp(computer);
    const grant = integrationConnectionGrantTarget({
      id: target,
      deviceId: connection.deviceId,
      computerApp: app,
      integrationDefinitionId: connection.connection.definitionId,
    });
    const driver = await this.#agentDeviceDriver(connection);
    await script.authorize(
      {
        grant,
        name: app
          ? (macAppIdentityOf(app)?.bundleId ?? computerAppIdentityKey(app))
          : connection.runnerName,
        ...(app ? { untrustedTitle: app.displayName } : {}),
        device: { id: connection.deviceId, name: connection.runnerName },
      },
      computerApprovalGeneration(driver, computer),
      write,
    );
  }
  async #callComputerOperation(
    caller: ComputerCaller,
    target: IntegrationConnectionId,
    operation: string,
    args: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
    deadline?: number,
    existingTab?: ExistingNativeTab,
    facts?: Awaited<ReturnType<DeviceService["computerAccess"]>>,
  ): Promise<ReplReply> {
    const run = caller.run;
    if ((!run && !caller.agent && !caller.program) || !this.#computerUse)
      throw refused("forbidden", "Computer use requires a running task.");
    const owner = computerOwner(caller);
    const authority = this.#computerUseAuthority(caller);
    const row =
      operation === "release"
        ? "release"
        : ["windows", "bind", "observe"].includes(operation)
          ? "observe"
          : "act";
    const tools = facts?.tools ?? (await this.listCallableTools(callerRequester(owner, caller)));
    const callable = tools.find(
      (candidate) =>
        candidate.grant.connectionId === target &&
        candidate.tool.name === row &&
        candidate.server.transport.type === "computer" &&
        (candidate.server.transport.definitionId === computerUseDefinitionId ||
          isPhoneDisplayDefinitionId(candidate.server.transport.definitionId)),
    );
    if (!callable) {
      const access = facts ?? (await this.#computerAccessFor(caller, tools));
      const phone = access.phones.find(
        (entry) => (entry.connectionId ?? entry.connection?.connectionId) === target,
      );
      const machine = access.machines.find((entry) =>
        entry.apps.some((app) => app.connectionId === target),
      );
      const app = machine?.apps.find((entry) => entry.connectionId === target);
      const state = phone
        ? access.phone(phone)
        : machine && app
          ? access.app(machine, { displayName: app.name, bundleId: app.bundleId })
          : undefined;
      if (machine && state?.blocked?.code === permissionRequiredCode && operation !== "release")
        throw this.#macPermissionRefusal(machine.deviceId, state.blocked, operation);
      if (operation !== "release" && state?.blocked)
        throw new OpensteerError({
          code: "forbidden",
          reason: state.blocked.code,
          message: state.blocked.message,
          next: state.blocked.next,
        });

      const connection =
        row === "act"
          ? await this.#store.getDeviceComputerConnectionForCall({
              connectionId: target,
              ownerUserId: owner,
            })
          : null;
      if (
        connection?.access === "read" &&
        isPhoneDisplayDefinitionId(connection.connection.definitionId)
      )
        throw new ComputerUseError(
          "failed",
          caller.agent
            ? `${connection.runnerName} allows seeing only. The person can share it with read-write access under Connected agents; do not retry this call until they do.`
            : `${connection.runnerName} allows seeing only. Continue without changing it.`,
        );
      throw refused(
        "forbidden",
        row === "act"
          ? "This task does not have read-write access to this app or phone. Request read-write access before acting."
          : caller.agent
            ? "This app or phone is no longer approved for this task. Call discover for current access."
            : "This app or phone is no longer approved for this task. Call computer_apps for current access.",
      );
    }
    const {
      definition,
      operation: catalogOperation,
      ownerUserId,
      placement,
      admit,
    } = await this.#computerAuthority(callable, caller);
    const computerUse = this.#computerUse;
    const mac = definition.id === computerUseDefinitionId;
    if (!(await this.#deviceApps.attached(placement.deviceId, definition.id))) {
      await admit(async () => undefined);
      throw new ComputerUseError(
        "offline",
        mac
          ? computerAppTransportUnavailableDetail(
              computerConnectionApp(placement.connection.computer)?.displayName ??
                callable.installation.title,
              placement.runnerName,
              await this.#targetConnected(placement.deviceId, definition.id),
            )
          : phoneAvailabilityDetail({
              attached: false,
              connection: !!caller.agent,
              definitionId: isPhoneDisplayDefinitionId(definition.id) ? definition.id : undefined,
              availability:
                (await this.#deviceApps.availability?.(placement.deviceId)) ?? undefined,
              phone: placement.runnerName,
              runnerConnected: await this.#targetConnected(placement.deviceId, definition.id),
              status: null,
            })!,
      );
    }
    // A read-only session lists and binds windows without launching an app; a Runner that
    // cannot read `noLaunch` would launch one, so it is refused before any frame.
    if (
      mac &&
      (caller.agent?.readOnly || caller.script?.observing) &&
      (operation === "windows" || operation === "bind") &&
      !(await this.#deviceApps.agentSessionGuardsSupported(placement.deviceId))
    ) {
      await admit(async () => undefined);
      throw new ComputerUseError(
        "incompatible-version",
        await this.#deviceApps.refuseOutdatedForAgentSession(
          placement.deviceId,
          "let a connected agent look at its apps without opening them",
        ),
      );
    }
    const rawArgs = { ...args };
    delete rawArgs.emit;
    const internalArgs = row === "observe" && mac ? { operation, ...rawArgs } : rawArgs;
    if (operation === "bind" && mac) {
      ComputerUseBindParamsSchema.parse(rawArgs);
    } else if (row !== "act" && operation !== "bind") {
      const [issue] = validateJsonSchema(catalogOperation.inputSchema, internalArgs);
      if (issue)
        throw refused(
          "bad_request",
          `Invalid ${operation} arguments at ${issue.path}: ${issue.message}`,
        );
    }
    if (caller.script && !computerObservations.has(operation)) {
      const current = await admit(async (connection) => connection);
      // No admission lock or lease while waiting for the person.
      await this.#checkScriptTarget(caller.script, current, target, true);
    }
    let lease: ComputerUseLease | undefined;
    let started:
      Awaited<ReturnType<IntegrationPlatformStore["computerOperations"]["start"]>> | undefined;
    let result: DeviceComputerResult | undefined;
    let released = false;
    let audit: Promise<readonly string[]> | undefined;
    let auditCompletion: Promise<void> | undefined;
    let finishOperation: ((error?: unknown) => void) | undefined;
    const start = async (connection: NonNullable<typeof placement>, scope: DeviceComputerScope) => {
      // A session's record is its own operation, which names the app and the Device.
      if (started || !run) return;
      const subject = {
        account: callable.grant.alias,
        computerApp:
          scope.kind === "app"
            ? {
                app: scope.app.displayName,
                bundleId: computerAppActivityKey(scope.app),
                computer: connection.runnerName,
                runnerId: connection.deviceId,
              }
            : null,
        ...(scope.kind === "display"
          ? {
              phone: {
                computer: connection.runnerName,
                runnerId: connection.deviceId,
              },
            }
          : {}),
        effect: catalogOperation.effect,
        integration: callable.installation.title,
        operation: { name: callable.tool.name, title: callable.tool.title },
      };
      started = await this.#store.computerOperations.start({
        context: run,
        operation,
        subject,
        ...(typeof args.window === "number" ? { window: args.window } : {}),
      });
      const callId = started.toolCallId;
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      const done = new Promise<void>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      this.#computerOperationSettlements.set(callId, { runId: run.runId, done });
      void done.catch((error: unknown) =>
        console.warn("Computer operation audit could not be saved", { callId, error }),
      );
      finishOperation = (error?: unknown) => {
        this.#computerOperationSettlements.delete(callId);
        if (error === undefined) resolve();
        else reject(error);
      };
    };
    const membershipRevision =
      operation === "bind" && !existingTab
        ? await this.#nativeTabs?.captureMembership(ownerUserId)
        : undefined;
    try {
      if (operation !== "release")
        lease = await computerUse.prepare(
          { ownerUserId, deviceId: placement.deviceId, deviceName: placement.runnerName },
          authority,
        );
      const initial = await admit(async (connection, access) => {
        const scope = computerUseScope(
          definition,
          computerConnectionApp(connection.connection.computer),
        );
        if (!scope) throw new IntegrationAuthorizationRequiredError(callable);
        return { scope, access };
      });
      const scope = initial.scope;
      const authorizedTarget = { ...scope, access: initial.access };
      const guarded = <Result>(send: () => Promise<Result>) =>
        admit(async (connection, access) => {
          authorizedTarget.access = access;
          if (
            canonicalJson(
              computerUseScope(definition, computerConnectionApp(connection.connection.computer)),
            ) !== canonicalJson(scope)
          )
            throw new IntegrationAuthorizationRequiredError(callable);
          if (caller.script)
            await this.#checkScriptTarget(
              caller.script,
              connection,
              target,
              !computerObservations.has(operation),
            );
          await start(connection, scope);
          return send();
        });
      const iphone = scope.kind === "display" && scope.definitionId === iphoneScreenDefinitionId;
      if (operation === "release")
        released = await guarded(() => computerUse.releaseSession(authority, placement.deviceId));
      else if (iphone && operation === "bind") await guarded(async () => undefined);
      else if (lease) {
        const dispatchOnce = async (currentLease: ComputerUseLease) =>
          row === "act"
            ? await computerUse.sendAct(
                currentLease,
                authorizedTarget,
                rawArgs,
                !mac,
                signal,
                guarded,
                deadline,
              )
            : await guarded(() =>
                mac
                  ? computerUse.sendWindowOperation(
                      currentLease,
                      authorizedTarget,
                      operation,
                      (caller.agent?.readOnly || caller.script?.observing) &&
                        (operation === "windows" || operation === "bind")
                        ? { ...rawArgs, noLaunch: true }
                        : rawArgs,
                      signal,
                      deadline,
                    )
                  : computerUse.sendObserve(
                      currentLease,
                      authorizedTarget,
                      operation !== "bind",
                      signal,
                      deadline,
                    ),
              );
        const dispatch = await dispatchOnce(lease);
        audit = dispatch.audit;
        try {
          result = await dispatch.settle();
        } catch (caught) {
          const remainingMs = deadline === undefined ? 8_000 : deadline - Date.now() - 1_000;
          if (
            iphone &&
            operation === "observe" &&
            caught instanceof ComputerUseError &&
            (caught.code === "offline" || caught.code === "device-offline") &&
            !signal?.aborted &&
            remainingMs > 1_000 &&
            computerUse.failoverPhoneScreen
          ) {
            const switched = await computerUse.failoverPhoneScreen(placement.deviceId, {
              ...(dispatch.routeRunnerId ? { excludeRunnerId: dispatch.routeRunnerId } : {}),
              ignoreRunId: authority.runId,
              waitForReadyMs: Math.min(8_000, remainingMs),
            });
            if (switched) {
              lease = await computerUse.prepare(
                { ownerUserId, deviceId: placement.deviceId, deviceName: placement.runnerName },
                authority,
              );
              const retryDispatch = await dispatchOnce(lease);
              audit = retryDispatch.audit;
              result = await retryDispatch.settle();
            } else {
              throw caught;
            }
          } else {
            throw caught;
          }
        }
      }
      const performed = result?.performed ?? [];
      const appName = scope.kind === "app" ? scope.app.displayName : placement.runnerName;
      const stoppedBecause = result?.error?.message ?? null;
      const headline =
        row === "observe"
          ? computerUseHeadline({
              appName,
              performed: stoppedBecause ? [] : null,
              stoppedBecause,
            })
          : computerUseActHeadline({
              performed: operation === "release" ? [`Released ${placement.runnerName}`] : performed,
              stoppedBecause,
            });
      if (started) {
        await this.#store.computerOperations.complete(started, {
          status: signal?.aborted ? "cancelled" : result?.error ? "failed" : "succeeded",
          headline,
          performed,
        });
      }
      const content: ReplContent[] = performed.map((text) => ({ type: "text", text }));
      if (result?.observation && operation !== "bind" && args.emit !== false) {
        // A connected agent reads results over MCP, which carries images.
        const renderImages = run
          ? await this.#mcpImageContent({ ownerUserId, runId: run.runId, threadId: run.threadId })
          : true;
        content.push(
          ...computerObservationContent(result.observation, renderImages, placement.runnerName),
        );
      } else if (result?.kind === "display" && result.status && args.emit !== false) {
        content.push(iphoneScreenStatusContent(result.status, placement.runnerName));
      }
      const toolResult =
        iphone && result?.kind === "display"
          ? {
              ...result,
              controls: await this.#replPhoneControls(placement.deviceId, iphoneScreenDefinitionId),
            }
          : result;
      if (result?.error)
        throw Object.assign(result.error, {
          performed,
          content,
          value: JSON.parse(JSON.stringify(toolResult)),
        });
      const value =
        operation === "release"
          ? { released }
          : operation === "windows"
            ? result?.windows?.map(({ windowId, title }) => ({ windowId, title }))
            : operation === "bind"
              ? { window: result?.window }
              : mac && row === "act"
                ? { performed }
                : toolResult;
      // A connected agent's handle holds its own target; it opens no tab in the person's list.
      // A Windows or Linux app's window is not a native window tab either: those tabs name a
      // Mac window and show the Mac's owner view, which these computers do not serve.
      const boundApp = mac ? computerConnectionApp(placement.connection.computer) : null;
      const portableApp = !existingTab && boundApp !== null && macAppIdentityOf(boundApp) === null;
      // An observing script can bind a handle without changing the person's tab list.
      if (
        operation === "bind" &&
        (!run || portableApp || (!existingTab && caller.script?.observing))
      )
        return {
          value: z.json().parse(
            mac
              ? { window: result?.window }
              : {
                  connectionId: target,
                  name: placement.runnerName,
                  computerId: placement.deviceId,
                },
          ),
          content,
        };
      if (operation === "bind") {
        if (!run || run.aud !== "opensteer-run-tools")
          throw refused("conflict", "The tab service is unavailable.");
        signal?.throwIfAborted();
        const runClaims: RunToolScope = { ...run, aud: "opensteer-run-tools" };
        let tabId: TabId;
        let open = true;
        if (existingTab) {
          await existingTab.authorize();
          tabId = existingTab.tabId;
        } else {
          if (!this.#nativeTabs || membershipRevision === undefined)
            throw refused("conflict", "The tab service is unavailable.");
          const common = {
            ownerId: ownerUserId,
            runClaims,
            computerId: placement.deviceId,
            key: randomUUID(),
            membershipRevision,
          };
          const targetAcquired = mac
            ? {
                ...common,
                kind: "window" as const,
                windowId: WindowIdSchema.parse(result?.window?.windowId),
              }
            : { ...common, kind: "phone" as const };
          tabId = this.#onDeviceTargetAcquired
            ? await this.#onDeviceTargetAcquired(targetAcquired)
            : await this.#nativeTabs.acquired({
                ...targetAcquired,
                computerId: await this.#store.requireDeviceSelfRunnerId(placement.deviceId),
              });
          // Acquisition answers a singleton the person closed with that closed tab: no place.
          if (this.#tabs)
            open = await this.#tabs.authorizeBind(runClaims, tabId).then(
              () => true,
              () => false,
            );
        }
        // The tab row exists now: the Run's place and presence are told by it from here on.
        const boundWindow = mac ? WindowIdSchema.safeParse(result?.window?.windowId) : undefined;
        if (open)
          this.#onTabUsed?.(runClaims, tabId, result?.window?.title ?? placement.runnerName, {
            deviceId: placement.deviceId,
            ...(boundWindow?.success ? { windowId: boundWindow.data } : {}),
          });
        return {
          value: z.json().parse(
            mac
              ? { window: result?.window, tabId }
              : {
                  tabId,
                  connectionId: target,
                  name: placement.runnerName,
                  computerId: placement.deviceId,
                },
          ),
          content,
        };
      }
      return { value: z.json().parse(JSON.parse(JSON.stringify(value))), content };
    } catch (caught) {
      const error =
        caught instanceof ComputerUseError && caught.code === "outcome-unknown"
          ? Object.assign(
              new ComputerUseError(
                caught.code,
                `${caught.message} The actions may already have taken effect. Do not repeat them. Observe the ${mac ? "app" : "phone"} before deciding the next action.`,
                caught.retryable,
              ),
              { performed: result?.performed ?? [] },
            )
          : caught;
      if (started) {
        const record = started;
        const known =
          error instanceof Error && "performed" in error && Array.isArray(error.performed)
            ? error.performed.filter((value): value is string => typeof value === "string")
            : [];
        // The MCP response ends now. Native receipts settle independently and
        // Run-end finalization waits for this bounded, fenced audit lifetime.
        auditCompletion = (async () => {
          const performed = (await audit) ?? known;
          await this.#store.computerOperations.complete(record, {
            status: signal?.aborted ? "cancelled" : "failed",
            headline: computerUseActHeadline({
              performed,
              stoppedBecause: error instanceof Error ? error.message : "Computer operation failed",
            }),
            performed,
          });
        })();
      }
      throw error;
    } finally {
      if (lease) computerUse.release(lease);
      if (auditCompletion)
        void auditCompletion.then(
          () => finishOperation?.(),
          (error: unknown) => finishOperation?.(error),
        );
      else finishOperation?.();
    }
  }

  async computerAccess(
    input: IntegrationRequester & { readonly runId?: RunId; readonly direct?: true },
    run?: RunCapabilityClaims<string>,
    tools?: readonly CallableIntegrationTool[],
  ) {
    return gatherComputerAccess(this, input, run, tools);
  }

  /**
   * The one app or phone screen a connected agent names for `computer_use`, as its grant shows
   * it: an approval row the grant reaches, or nothing. What it cannot see reads exactly like what
   * does not exist. The generation is the approval's revision, so a changed approval is reviewed
   * again before the script runs.
   */
  async agentComputerTarget(
    requester: { readonly ownerUserId: UserId; readonly connectionId: string },
    computerId: DeviceId,
    app: string | undefined,
  ) {
    const access = await this.computerAccess({ ...requester, direct: true });
    const needle = app?.toLowerCase();
    const connectionId =
      needle === undefined
        ? access.phones.find((entry) => entry.deviceId === computerId)?.connection?.connectionId
        : access.machines
            .find((entry) => entry.deviceId === computerId)
            ?.apps.find(
              (entry) =>
                entry.bundleId.toLowerCase() === needle || entry.name.toLowerCase() === needle,
            )?.connectionId;
    if (!connectionId) notThisAgentsTarget();
    const id = IntegrationConnectionIdSchema.parse(connectionId);
    const placement = await this.#store.getDeviceComputerConnectionForCall({
      connectionId: id,
      ownerUserId: requester.ownerUserId,
      includeRecordedAppName: app !== undefined,
    });
    if (!placement || placement.deviceId !== computerId) notThisAgentsTarget();
    const computer = placement.connection.computer;
    // The one app this approval names, on any OS: a Windows or Linux one rides in `desktopApp`.
    const approvedApp = computerConnectionApp(computer);
    const grant = integrationConnectionGrantTarget({
      id,
      deviceId: placement.deviceId,
      computerApp: approvedApp,
      integrationDefinitionId: placement.connection.definitionId,
    });
    const currentGrant = await this.#store.requesterGrant(requester);
    if (grant.kind !== "computer-app" || !currentGrant || !agentGrantAccess(currentGrant, grant))
      notThisAgentsTarget();
    // The device's refusal, worded for the connected agent: read once, for the driver and the call.
    const blocked = await this.localDeviceAccessBlocked(
      placement.deviceId,
      true,
      undefined,
      placement.connection.definitionId ?? undefined,
    );
    const driver = await this.#agentDeviceDriver(placement, true, { blocked });
    // A Mac app is named by its bundle id; a Windows or Linux app by its stored app key.
    const bundleId = approvedApp
      ? (macAppIdentityOf(approvedApp)?.bundleId ?? computerAppIdentityKey(approvedApp))
      : undefined;
    // The name the person approved the app under: the alias a grant recorded, else the name the
    // approval itself stored (an app added from its device page has no grant). Never what the
    // agent sent; the identifier stays beside it.
    const recordedName = (placement.recordedAppName ?? approvedApp?.displayName)
      ?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
      .trim();
    const appName = recordedName
      ? Array.from(recordedName).slice(0, 60).join("").trimEnd()
      : undefined;
    const appTarget = bundleId && appName ? `${appName} (${bundleId})` : undefined;
    return {
      connectionId: id,
      deviceId: placement.deviceId,
      ...(driver ? { driver } : {}),
      access: placement.access,
      target: AgentOperationTargetSchema.parse({
        grant,
        name: appTarget && appTarget.length <= 255 ? appTarget : (bundleId ?? placement.runnerName),
        ...(approvedApp ? { untrustedTitle: approvedApp.displayName } : {}),
        device: { id: placement.deviceId, name: placement.runnerName },
      }),
      generation: computerApprovalGeneration(driver, computer),
      /** Why the device refuses agents now; the call refuses with it before any operation. */
      ...(blocked ? { blocked } : {}),
    };
  }

  async #agentDeviceDriver(
    placement: ComputerPlacement,
    entry = false,
    known?: { readonly blocked: Awaited<ReturnType<DeviceService["localDeviceAccessBlocked"]>> },
  ) {
    const blocked = known
      ? known.blocked
      : await this.localDeviceAccessBlocked(
          placement.deviceId,
          false,
          undefined,
          placement.connection.definitionId ?? undefined,
        );
    if (blocked?.code === "computer_stopped") {
      if (entry) throw new ToolBlockedError(blocked);
      throw new DeviceAccessRefusal(
        "device-stopped",
        placement.deviceId,
        "apps",
        placement.runnerName,
      );
    }
    const definitionId = placement.connection.definitionId;
    const driver = definitionId
      ? await this.#computerDriver?.(placement.deviceId, definitionId)
      : undefined;
    if (driver && this.#runnerSleeping(driver.runnerId))
      throw new DeviceAccessRefusal(
        "device-asleep",
        placement.deviceId,
        "apps",
        placement.runnerName,
      );
    return driver;
  }

  async #assertAgentComputer(session: ComputerAgentCaller, placement?: ComputerPlacement) {
    const current =
      placement ??
      (await this.#store.getDeviceComputerConnectionForCall({
        connectionId: session.target,
        ownerUserId: session.ownerUserId,
      }));
    if (!current || current.runnerRevoked || current.deviceId !== session.deviceId)
      notThisAgentsTarget();
    const driver = await this.#agentDeviceDriver(current);
    await session.recheck();
    if (session.generation !== computerApprovalGeneration(driver, current.connection.computer))
      throw refused(
        "conflict",
        "The person's approval or the device driver changed. Start a new operation.",
      );
    if (driver && this.#runnerSleeping(driver.runnerId))
      throw new DeviceAccessRefusal("device-asleep", current.deviceId, "apps", current.runnerName);
  }

  /** The access facts a computer call reads: the Run's, the agent work's, or the automation's. */
  #computerAccessFor(caller: ComputerCaller, tools?: readonly CallableIntegrationTool[]) {
    if (caller.run)
      return this.computerAccess(
        { ownerUserId: caller.run.requestedBy, threadId: caller.run.threadId },
        caller.run,
        tools,
      );
    if (caller.program)
      return this.computerAccess(
        {
          ownerUserId: caller.program.ownerUserId,
          agentBindingId: caller.program.bindingId,
          runId: caller.program.replKey,
        },
        undefined,
        tools,
      );
    const session = caller.agent;
    if (!session) throw refused("conflict", "This computer context has ended.");
    return this.computerAccess(
      {
        ownerUserId: session.ownerUserId,
        agentBindingId: session.bindingId,
        runId: agentWorkComputerKey(session.bindingId),
      },
      undefined,
      tools,
    );
  }

  /** What the computer-use service checks a session against: the Run, agent work, or automation binding. */
  #computerUseAuthority(caller: ComputerCaller): ComputerUseContext {
    if (caller.run) return caller.run;
    if (caller.program) {
      const program = caller.program;
      const authority: ComputerUseSessionAuthority = {
        kind: "binding",
        runId: program.replKey,
        bindingGeneration: 0,
        owner: { kind: "task", threadId: program.threadId },
        assertDispatch: async () => {
          await program.recheck?.();
        },
        assertActive: async () => {
          await program.recheck?.();
          const tools = await this.listCallableTools({
            ownerUserId: program.ownerUserId,
            agentBindingId: program.bindingId,
          });
          if (!tools.some((tool) => tool.server.transport.type === "computer"))
            throw refused("forbidden", "This automation no longer has an app or phone.");
        },
      };
      return authority;
    }
    const session = caller.agent;
    if (!session) throw refused("conflict", "This computer context has ended.");
    const authority: ComputerUseSessionAuthority = {
      kind: "binding",
      runId: agentWorkComputerKey(session.bindingId),
      bindingGeneration: 0,
      owner: { kind: "agent", connectionId: session.connectionId },
      work: parseAgentWorkBinding(session.bindingId)!,
      ...(session.driver ? { driver: session.driver } : {}),
      assertDispatch: () => this.#assertAgentComputer(session),
      ...(session.submitted ? { submitted: session.submitted } : {}),
      // The resolver refuses closed work; each callback checks its exact target itself.
      assertActive: async () => {
        const tools = await this.listCallableTools({
          ownerUserId: session.ownerUserId,
          agentBindingId: session.bindingId,
        });
        if (!tools.some((tool) => tool.server.transport.type === "computer"))
          throw refused("forbidden", "This connected agent no longer has an app or phone.");
      },
    };
    return authority;
  }

  async #invokeComputerRepl(
    caller: ComputerCaller,
    request: ComputerReplInvocation,
  ): Promise<ReplReply> {
    if (!caller?.run && !caller?.agent && !caller?.program)
      throw refused("conflict", "This computer context has ended.");
    if (caller.program) {
      request.signal.throwIfAborted();
      await caller.program.recheck?.();
      request.signal.throwIfAborted();
    }
    await caller.script?.recheck();
    const session = caller.agent;
    // A session stays on its one target, and re-admits before each command it sends.
    if (session) {
      request.signal.throwIfAborted();
      await this.#assertAgentComputer(session);
      request.signal.throwIfAborted();
      if (session.readOnly && !computerObservations.has(request.operation))
        throw refused(
          "forbidden",
          "This script can only observe. Use a new operation to make changes.",
        );
      if (request.operation === "tab")
        throw refused(
          "not_found",
          "Use target for the shared app or phone (app() or phone()). See help().",
        );
      if (
        request.operation !== "apps" &&
        request.operation !== "phones" &&
        request.target !== session.target
      )
        notThisAgentsTarget();
    }
    if (request.operation === "tab") {
      if (
        !this.#tabs ||
        !this.#nativeTabTarget ||
        !caller.run ||
        caller.run.aud !== "opensteer-run-tools"
      )
        throw refused("not_found", "This tab is unavailable.");
      const claims: RunToolScope = { ...caller.run, aud: "opensteer-run-tools" };
      let facts: ReturnType<DeviceService["computerAccess"]> | undefined;
      const computerAccess = () =>
        (facts ??= this.computerAccess(
          { ownerUserId: claims.requestedBy, threadId: claims.threadId },
          claims,
        ));
      return bindNativeTab(
        {
          tabs: this.#tabs,
          selfDeviceId: (runnerId) => this.#store.requireSelfDeviceId(runnerId),
          lookup: this.#nativeTabTarget,
          connections: () => this.#listConnections(claims.requestedBy),
          blocked: async (target) => {
            const access = await computerAccess();
            if (target.kind === "phone") {
              const phone = access.phones.find((entry) => entry.deviceId === target.computerId);
              return phone ? access.phone(phone).blocked : undefined;
            }
            const machine = access.machines.find((entry) => entry.deviceId === target.computerId);
            const blocked =
              machine && target.kind === "window"
                ? access.app(machine, target.app).blocked
                : undefined;
            if (machine && blocked?.code === permissionRequiredCode)
              throw this.#macPermissionRefusal(machine.deviceId, blocked);
            return blocked;
          },
          bind: async (connection, target, existingTab) =>
            this.callComputerOperation(
              caller,
              connection.id,
              "bind",
              target.kind === "window" ? { windowId: target.windowId } : {},
              request.signal,
              request.deadline,
              existingTab,
              await computerAccess(),
            ),
        },
        claims,
        TabIdSchema.parse(request.target),
      );
    }
    if (request.operation === "apps" || request.operation === "phones") {
      const access = await this.#computerAccessFor(caller);
      const usable =
        request.operation === "phones"
          ? await Promise.all(
              access.phones.map(async (phone) => ({
                id: phone.connection?.connectionId ?? null,
                name: phone.name,
                computer: phone.name,
                computerId: phone.deviceId,
                ...(await this.#replPhoneControls(
                  phone.deviceId,
                  phone.definitionId === "iphone-screen" ? "iphone-screen" : "android-phone",
                )),
                ...access.phone(phone),
              })),
            )
          : access.machines.flatMap((machine) =>
              access.appEntries(machine).map((entry) => ({
                ...entry,
                computer: machine.name,
                computerId: machine.deviceId,
              })),
            );
      const { query, computer } = request.args;
      if (!session && typeof query === "string" && query.length > 0 && query.length <= 255) {
        const matches = usable.filter(
          (entry) =>
            [
              entry.id,
              entry.name,
              "bundleId" in entry ? entry.bundleId : null,
              entry.computerId,
            ].some(
              (value) => typeof value === "string" && value.toLowerCase() === query.toLowerCase(),
            ) &&
            (!computer || entry.computer === computer),
        );
        if (
          !matches.length ||
          (matches.length === 1 &&
            ["access_required", "blocked_by_owner"].includes(matches[0]?.blocked?.code ?? ""))
        )
          throw new ComputerAccessNeeded({
            kind: request.operation === "apps" ? "app" : "screen",
            query,
            ...(typeof computer === "string" ? { computer } : {}),
          });
        const [match] = matches;
        if (
          request.operation === "apps" &&
          matches.length === 1 &&
          match?.blocked?.code === permissionRequiredCode
        )
          throw this.#macPermissionRefusal(match.computerId, match.blocked);
      }
      const key = `${request.context.runId}:${request.context.generation}`;
      const targets = this.#replTargets.get(key) ?? new Set<string>();
      for (const entry of usable) if (entry.id && entry.access) targets.add(entry.id);
      this.#replTargets.set(key, targets);
      // A session sees only its own target: nothing about the rest, not even how many.
      return { value: session ? usable.filter((entry) => entry.id === session.target) : usable };
    }
    if (request.operation === "installedApps") {
      const owner = computerOwner(caller);
      const connectionId = IntegrationConnectionIdSchema.parse(request.target);
      const row = (await this.listCallableTools(callerRequester(owner, caller))).find(
        (candidate) =>
          candidate.grant.connectionId === connectionId &&
          candidate.tool.name === "observe" &&
          candidate.server.transport.type === "computer" &&
          isPhoneDisplayDefinitionId(candidate.server.transport.definitionId),
      );
      const connection = row
        ? await this.#store.getDeviceComputerConnectionForCall({ connectionId, ownerUserId: owner })
        : null;
      if (
        !row ||
        row.server.transport.type !== "computer" ||
        !isPhoneDisplayDefinitionId(row.server.transport.definitionId) ||
        !connection ||
        connection.runnerRevoked
      )
        throw refused(
          "forbidden",
          caller.agent
            ? "This phone is no longer approved for this task. Call discover for current access."
            : "This phone is no longer approved for this task. Call computer_apps for current access.",
        );
      if (caller.script)
        await this.#checkScriptTarget(caller.script, connection, connectionId, false);
      const { phones } = await this.computerAppApprovals.computerUseInventory(owner);
      const installed = await this.computerAppApprovals.installedComputerApps(
        {
          ...PhoneDisplayInstalledAppsParamsSchema.parse(request.args),
          actorUserId: owner,
          deviceId: connection.deviceId,
          definitionId: row.server.transport.definitionId,
        },
        phones,
        session
          ? this.#agentInventoryAuthority(
              connection.deviceId,
              row.server.transport.definitionId,
              session,
              request.signal,
              session.driver,
              session,
            )
          : this.runInventoryAuthority(
              connection.deviceId,
              row.server.transport.definitionId,
              request.signal,
            ),
      );
      return { value: z.json().parse(installed) };
    }
    return this.callComputerOperation(
      caller,
      IntegrationConnectionIdSchema.parse(request.target),
      request.operation,
      request.args,
      request.signal,
      request.deadline,
    );
  }

  async runAgentInventory<Result>(
    deviceId: DeviceId,
    /** The phone's display definition, or undefined for a computer's own apps. */
    definitionId: PhoneDisplayDefinitionId | undefined,
    caller: Pick<ComputerAgentCaller, "recheck" | "ownerUserId" | "bindingId">,
    signal: AbortSignal,
    session: ComputerAgentCaller | undefined,
    read: (authority: ComputerInventoryAuthority) => Promise<Result>,
  ): Promise<Result> {
    // Only a connected agent's direct work reads a device's inventory here.
    const driver =
      session?.driver ??
      (!session ? await this.#computerDriver?.(deviceId, computerUseDefinitionId) : undefined);
    const blocked = await this.localDeviceAccessBlocked(deviceId, true, undefined, definitionId);
    if (blocked) throw new ToolBlockedError(blocked);
    const work = this.#beginConnectedComputerWork(deviceId, driver, signal);
    try {
      work.signal.throwIfAborted();
      const result = await read(
        this.#agentInventoryAuthority(deviceId, definitionId, caller, work.signal, driver, session),
      );
      work.signal.throwIfAborted();
      return result;
    } catch (error) {
      work.sleep.throwIfAborted();
      throw error;
    } finally {
      work.close();
    }
  }

  #agentInventoryAuthority(
    deviceId: DeviceId,
    definitionId: PhoneDisplayDefinitionId | undefined,
    caller: Pick<ComputerAgentCaller, "recheck" | "ownerUserId" | "bindingId">,
    signal: AbortSignal,
    driver: DeviceDriverIdentity | undefined,
    session: ComputerAgentCaller | undefined,
  ): ComputerInventoryAuthority {
    return {
      signal,
      ...(driver ? { driver } : {}),
      ...(session?.submitted ? { submitted: session.submitted } : {}),
      admit: (send) => this.#deviceApps.withAdmission(deviceId, send),
      assertCurrent: async () => {
        signal.throwIfAborted();
        if (session) {
          await this.#assertAgentComputer(session);
        } else {
          const grant = await this.#store.requesterGrant({
            ownerUserId: caller.ownerUserId,
            agentBindingId: caller.bindingId,
          });
          if (grant?.scope !== "everything") notThisAgentsTarget();
          await caller.recheck();
        }
        const blocked = await this.localDeviceAccessBlocked(
          deviceId,
          true,
          undefined,
          definitionId,
        );
        if (blocked) throw new ToolBlockedError(blocked);
        signal.throwIfAborted();
      },
    };
  }

  /**
   * A Run's read of a device's installed apps: the device's own refusal (its "Let agents use"
   * switch, its Apps switch, agents stopped) is read again in the admission turn the frame leaves
   * in, exactly as for a connected agent. Only the person's own Devices screen reads without one.
   */
  runInventoryAuthority(
    deviceId: DeviceId,
    definitionId: string | undefined,
    signal: AbortSignal = new AbortController().signal,
    recheck?: () => Promise<void>,
  ): ComputerInventoryAuthority {
    return {
      signal,
      admit: (send) => this.#deviceApps.withAdmission(deviceId, send),
      assertCurrent: async () => {
        signal.throwIfAborted();
        await recheck?.();
        const blocked = await this.localDeviceAccessBlocked(
          deviceId,
          false,
          undefined,
          definitionId,
        );
        if (blocked) throw new ToolBlockedError(blocked);
        signal.throwIfAborted();
      },
    };
  }

  /** What a phone handle may send, as the Host enforces it at dispatch. */
  async #replPhoneControls(deviceId: DeviceId, definitionId: PhoneDisplayDefinitionId) {
    if (definitionId === iphoneScreenDefinitionId) {
      const status = this.#computerApps.deviceStatus(deviceId);
      return {
        definitionId,
        platform: "ios",
        navigation: status?.navigationButtons.map(({ id }) => id) ?? [],
        actions: [
          ...(status?.actions ?? []).filter((action) => action !== "wake" || status?.wake === true),
          ...(status?.unlock === true ? (["unlock"] as const) : []),
        ],
      };
    }
    return {
      definitionId,
      platform: "android",
      navigation: AndroidPhoneNavigationSchema.options,
      actions: PhoneDisplayActionTypeSchema.options,
    };
  }

  readonly #computerOperationSettlements = new Map<string, { runId: RunId; done: Promise<void> }>();
  readonly #replCallers = new Map<string, ComputerCaller>();
  readonly #replTargets = new Map<string, Set<string>>();
  async runComputerCode(
    caller: ToolCaller & { readonly script?: TaskScriptReview | undefined },
    code: string,
    signal: AbortSignal,
  ) {
    const run = caller.run;
    if (!run || !(await this.computerToolEnabled(run)))
      throw refused(
        "conflict",
        "Update Opensteer on the computer this task runs on to use computer_use.",
      );
    const key = `${run.runId}:${run.bindingGeneration}`;
    for (const [old, entry] of this.#replCallers)
      if (entry.run?.runId === run.runId && old !== key) this.#replCallers.delete(old);
    this.#replCallers.set(key, caller);
    return this.computerRepl.execute(
      { runId: run.runId, generation: run.bindingGeneration },
      code,
      signal,
      (request) => this.#invokeComputerRepl(caller, request),
    );
  }

  /**
   * A connected agent's `computer_use` script, kept to the one app or phone screen its operation
   * was admitted for. Its handles last for the session, and its signal is the operation's: Stop
   * or Disconnect ends the script in flight.
   */
  readonly #connectedComputerWork = new Map<AbortController, DeviceDriverIdentity>();

  runnerSleeping(runnerId: RunnerId): void {
    for (const [controller, driver] of this.#connectedComputerWork)
      if (driver.runnerId === runnerId)
        controller.abort(new DeviceAccessRefusal("device-asleep", driver.deviceId, "apps"));
  }

  #beginConnectedComputerWork(
    deviceId: DeviceId,
    driver: DeviceDriverIdentity | undefined,
    signal: AbortSignal,
  ) {
    const sleep = new AbortController();
    if (driver) {
      this.#connectedComputerWork.set(sleep, driver);
      if (this.#runnerSleeping(driver.runnerId))
        sleep.abort(new DeviceAccessRefusal("device-asleep", deviceId, "apps"));
    }
    return {
      signal: AbortSignal.any([signal, sleep.signal]),
      sleep: sleep.signal,
      close: () => this.#connectedComputerWork.delete(sleep),
    };
  }

  async runProgramComputerCode(program: ComputerProgramCaller, code: string, signal: AbortSignal) {
    await program.recheck?.();
    const caller: ComputerCaller = {
      run: null,
      agentBindingId: program.bindingId,
      script: program.script,
      ...(program.connectionWork ? { connectionWork: true as const } : {}),
      program,
    };
    this.#replCallers.set(`${program.replKey}:0`, caller);
    return this.computerRepl.execute(
      { runId: program.replKey, generation: 0, reportUnknownEffects: true },
      code,
      signal,
      (request) => this.#invokeComputerRepl(caller, request),
    );
  }

  async runAgentComputerCode(session: ComputerAgentCaller, code: string, signal: AbortSignal) {
    await this.#assertAgentComputer(session);
    const key = agentWorkComputerKey(session.bindingId);
    const caller: ComputerCaller = {
      run: null,
      agentBindingId: session.bindingId,
      agent: session,
    };
    this.#replCallers.set(`${key}:0`, caller);
    const work = this.#beginConnectedComputerWork(session.deviceId, session.driver, signal);
    try {
      const result = await this.computerRepl.execute(
        {
          runId: key,
          generation: 0,
          reportUnknownEffects: true,
          connectedAgent: true,
          ...(session.readOnly ? { readOnly: true } : {}),
          ...(session.submitted ? { tracksScriptSends: true } : {}),
        },
        code,
        work.signal,
        async (request) => {
          try {
            const submitted = request.markSubmitted;
            return await this.#invokeComputerRepl(
              submitted
                ? {
                    ...caller,
                    agent: {
                      ...session,
                      submitted: (mayHaveEffect) => {
                        session.submitted?.();
                        if (mayHaveEffect) submitted();
                      },
                    },
                  }
                : caller,
              request,
            );
          } catch (error) {
            // The device Stop is scoped to this Mac. Latch its ending at the operation door
            // even if the script catches the device's legacy error and returns normally.
            if (error instanceof ComputerUseError && error.code === "stopped-by-user")
              session.stopped?.();
            throw error;
          }
        },
      );
      if (result.structuredContent?.error?.code !== "outcome-unknown") work.sleep.throwIfAborted();
      return result;
    } finally {
      work.close();
    }
  }

  /** One generation of an agent's work closed (Stop, Disconnect, idle): its script context goes with it. */
  async endAgentComputerWork(bindingId: AgentWorkBinding): Promise<void> {
    const key = agentWorkComputerKey(bindingId);
    this.#replCallers.delete(`${key}:0`);
    this.#replTargets.delete(`${key}:0`);
    await this.computerRepl.endRun(key);
  }

  async endComputerRun(runId: RunId): Promise<void> {
    this.#servers.endRun(runId);
    for (const [key, caller] of this.#replCallers)
      if (caller.run?.runId === runId) {
        this.#replCallers.delete(key);
        this.#replTargets.delete(key);
      }
    await this.computerRepl.endRun(runId);
    await Promise.all(
      [...this.#computerOperationSettlements.values()]
        .filter((record) => record.runId === runId)
        .map((record) => record.done),
    );
    await this.#store.computerOperations.finalize(runId);
  }

  resetComputerGeneration(runId: RunId, generation: number): void {
    this.#replCallers.delete(`${runId}:${generation}`);
    this.#replTargets.delete(`${runId}:${generation}`);
    this.computerRepl.resetGeneration(runId, generation);
  }

  endComputerGeneration(runId: RunId, generation: number): void {
    this.#servers.endRun(runId, generation);
    this.#replCallers.delete(`${runId}:${generation}`);
    this.#replTargets.delete(`${runId}:${generation}`);
    this.computerRepl.endGeneration(runId, generation);
  }

  /** Runs `task` admitted on every one of these computers, entered in one order. */
  withDeviceAdmissions<Result>(
    deviceIds: readonly DeviceId[],
    task: () => Promise<Result>,
  ): Promise<Result> {
    return this.#deviceApps.withAdmissions(deviceIds, task);
  }

  /**
   * Fulfilling an access Request with a computer app's connection tells the
   * agent it may use it, so the connection has to be the app the Request
   * names, on a computer that allows what it asks.
   */
  async verifyConnectionForFulfillment(
    connectionId: IntegrationConnectionId,
    ownerUserId: UserId,
    request: {
      readonly access: IntegrationAccess;
      readonly installationId: IntegrationInstallationId;
      readonly requestedServerId: IntegrationServer["id"] | null;
    },
  ): Promise<void> {
    const connection = await this.#store.getDeviceComputerConnectionForCall({
      connectionId,
      ownerUserId,
    });
    if (!connection) {
      throw new OpensteerError({ code: "forbidden", message: "Computer app is unavailable" });
    }
    const servers = await this.#store.listServers(request.installationId);
    const matches = servers.some(
      (server) =>
        (request.requestedServerId === null || server.id === request.requestedServerId) &&
        server.connectionRequirement.kind === "computer" &&
        server.connectionRequirement.definitionId === connection.connection.definitionId,
    );
    if (!matches) {
      throw new OpensteerError({
        code: "forbidden",
        message: "Computer app does not belong to this integration",
      });
    }
    if (request.access === "read-write" && connection.access === "read") {
      throw new OpensteerError({
        code: "forbidden",
        message: `${connection.runnerName} allows reading only. Allow sending there first.`,
      });
    }
  }

  /**
   * Runs `task` admitted on the computer a computer app's connection is on,
   * so it cannot cross a change to that computer's grant; a connection that
   * is no computer's runs it as it is.
   */
  async withConnectionAdmission<Result>(
    connectionId: IntegrationConnectionId,
    ownerUserId: UserId,
    task: () => Promise<Result>,
  ): Promise<Result> {
    const computer = await this.#store.getDeviceComputerConnectionForCall({
      connectionId,
      ownerUserId,
    });
    return computer ? this.#deviceApps.withAdmission(computer.deviceId, task) : task();
  }

  /**
   * Reconciles each built-in installation of a computer app with the
   * definition this Host ships: one whose definition changed is stored again.
   */
  async ensureBuiltIns(input: {
    readonly actorUserId: UserId | null;
    readonly requestId: string;
  }): Promise<readonly IntegrationInstallation[]> {
    const installations: IntegrationInstallation[] = [];
    const definitionsById = new Map(
      this.#definitions.flatMap((definition) =>
        isComputerAppDefinition(definition) ? [[definition.id, definition] as const] : [],
      ),
    );
    const installed = (await this.#store.listInstallations()).filter(
      (installation) => installation.sourceKind === "built-in",
    );
    for (const current of installed) {
      const definitionId =
        typeof current.provenance.definitionId === "string"
          ? current.provenance.definitionId
          : current.name;
      const definition = definitionsById.get(definitionId);
      if (!definition) continue;
      const digest = integrationDefinitionDigest(definition);
      if (
        current.status !== "needs-attention" &&
        current.provenance.definitionDigest === digest &&
        current.provenance.definitionId === definition.id
      ) {
        installations.push(current);
        continue;
      }
      try {
        installations.push(
          await this.#materializeDefinition({
            actorUserId: input.actorUserId,
            current,
            definition,
            requestId: `${input.requestId}:${definition.id}`,
          }),
        );
      } catch (error) {
        // One preset the Host cannot store again leaves it unavailable, not the Host.
        console.warn("A built-in integration could not be stored again", definition.id, error);
        await this.#store.installations.markNeedsAttention(
          current.id,
          "Opensteer couldn’t update this integration. Reinstall it from its page.",
        );
        await this.#onSettingsChanged({ installationId: current.id });
        installations.push(current);
      }
    }
    return installations;
  }

  /** Installs a computer app's definition from the catalog this Host ships, once. */
  async installDefinition(input: {
    readonly settlementSessionId?: string | undefined;
    readonly actorUserId: UserId;
    readonly definitionId: string;
    readonly digest: string;
    readonly requestId: string;
  }): Promise<IntegrationInstallation> {
    const found = this.#definitions.find((candidate) => candidate.id === input.definitionId);
    const definition = found && isComputerAppDefinition(found) ? found : undefined;
    if (!definition) {
      throw new OpensteerError({ code: "not_found", message: "Catalog integration was not found" });
    }
    const digest = integrationDefinitionDigest(definition);
    if (digest !== input.digest) {
      throw new OpensteerError({
        code: "conflict",
        message: "The catalog integration changed; review the current definition before installing",
      });
    }
    const current = (await this.#store.listInstallations()).find(
      (installation) =>
        installation.sourceKind === "built-in" &&
        installation.provenance.definitionId === definition.id,
    );
    if (
      current &&
      current.status !== "needs-attention" &&
      current.provenance.definitionDigest === digest
    ) {
      return current;
    }
    return this.#materializeDefinition({
      settlementSessionId: input.settlementSessionId,
      actorUserId: input.actorUserId,
      ...(current ? { current } : {}),
      definition,
      requestId: input.requestId,
    });
  }

  async #materializeDefinition(input: {
    readonly settlementSessionId?: string | undefined;
    readonly actorUserId: UserId | null;
    readonly current?: IntegrationInstallation;
    readonly definition: ComputerAppDefinition;
    readonly requestId: string;
  }): Promise<IntegrationInstallation> {
    const prepared = this.prepareDefinition(input);
    const mutation = await this.#store.install({
      ...prepared,
      settlementSessionId: input.settlementSessionId,
      actorUserId: input.actorUserId,
      requestId: input.requestId,
    });
    await this.#onSettingsChanged({ installationId: mutation.installation.id });
    return mutation.installation;
  }

  /**
   * What installing a computer app's definition stores. Its tools belong to
   * each connection. Only screen controls have a static tool list.
   */
  prepareDefinition(input: {
    readonly current?: IntegrationInstallation;
    readonly definition: ComputerAppDefinition;
  }): PreparedIntegrationMaterial {
    return prepareDeviceDefinition(input);
  }

  async close(): Promise<void> {
    await this.computerRepl.close();
    await Promise.allSettled(
      [...this.#computerOperationSettlements.values()].map((record) => record.done),
    );
  }
}

/**
 * What a session on this connection operates, from its definition and the
 * connection alone: the app it names, or a phone's whole display. Null for a
 * connection that does not fit its definition — an app-naming one with no
 * app, a display one that names an app, or a display this Host does not know
 * how to operate — which nobody may operate.
 */
function computerUseScope(
  definition: ComputerAppDefinition,
  app: CanonicalDesktopAppIdentity | null,
): DeviceComputerScope | null {
  if (computerAppNamesApp(definition.config)) return app ? { app, kind: "app" } : null;
  if (!isPhoneDisplayDefinitionId(definition.id) || app !== null) return null;
  return { definitionId: definition.id, kind: "display" };
}

/**
 * The key a call's activity record groups an app by: a Mac app's bundle id exactly as before, and
 * a Windows or Linux app's bounded session app key (`<= 255` chars), matching live session wire keys.
 */
function computerAppActivityKey(app: CanonicalDesktopAppIdentity): string {
  const mac = macAppIdentityOf(app);
  if (mac) return mac.bundleId;
  return computerUseSessionAppKey(app);
}

/** A tool caller's exact execution, by the binding it was admitted under; never its task. */
function callerRequester(
  ownerUserId: UserId,
  caller: { readonly agentBindingId: string },
): IntegrationRequester {
  return { ownerUserId, agentBindingId: caller.agentBindingId };
}
