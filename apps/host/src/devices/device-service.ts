import { ComputerAccessNeeded } from "../computer-use/computer-repl/computer-repl-service.js";
import { computerMachineProblem } from "./computer-use-discovery.js";
import {
  actTool,
  gatherComputerAccess,
  observeTool,
  type DeviceRequester,
} from "./computer-access.js";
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
  agentGrantToolFamilies,
  AgentOperationTargetSchema,
  desktopAppSigner,
  DeviceFactsSchema,
  deviceFeaturePermission,
  DeviceFeatureSchema,
  DeviceIdSchema,
  deviceThingId,
  DeviceThingIdSchema,
  hiddenTarget,
  isPhoneDisplayDefinitionId,
  OpensteerError,
  parseDeviceThingId,
  permissionIsOff,
  refused,
  sameGrantedApp,
  TabIdSchema,
  ToolBlockedError,
  WindowIdSchema,
  type AgentConnectionId,
  type AgentGrant,
  type Blocked,
  type DeviceDriverIdentity,
  type DeviceId,
  type DevicePermissionKey,
  type DevicePermissionsMap,
  type DeviceThingId,
  type RuledTool,
  type RunId,
  type RunnerId,
  type TabId,
  type ThreadId,
  type UserId,
  type WindowId,
} from "@opensteer/core";
import {
  agentWorkBinding,
  ComputerOperationStore,
  decideDeviceThing,
  getDeviceSelfRunnerId,
  grantedThing,
  isAgentWorkBinding,
  parseAgentWorkBinding,
  readDeviceRulebook,
  readDeviceThing,
  requireDeviceSelfRunnerId,
  requireSelfDeviceId,
  resolveResourceAccess,
  type AgentWorkBinding,
  type DatabaseSchema,
  type DeviceThingSubject,
} from "@opensteer/database";
import type { IntegrationAccess } from "@opensteer/integration-core/access";
import type { IntegrationDefinition } from "@opensteer/integration-core/adapter";
import {
  computerAppIdentityKey,
  computerAppNamesApp,
  isComputerAppDefinition,
  macAppIdentityOf,
  type CanonicalDesktopAppIdentity,
  type ComputerAppDefinition,
} from "@opensteer/integration-core/computer-app";
import {
  AndroidPhoneNavigationSchema,
  ComputerUseBindParamsSchema,
  computerUseActHeadline,
  computerUseHeadline,
  computerUseSessionAppKey,
  computerUseUpdateMacSentence,
  iphoneScreenDefinitionId,
  PhoneDisplayActionTypeSchema,
  PhoneDisplayInstalledAppsParamsSchema,
  type PhoneDisplayDefinitionId,
} from "@opensteer/protocol";
import type { Kysely } from "kysely";
import { createHash, randomUUID } from "node:crypto";
import { delay } from "@opensteer/shared/delay";
import { validateJsonSchema } from "@opensteer/shared/jsonSchemaValidation";
import { z } from "zod";
import type { RunCapabilityClaims } from "../agents/run-capability.js";
import type { RunToolScope } from "../agents/run-tool-tokens.js";
import type { TaskScriptReview } from "../agent-work/task-script-review.js";
import type { RunToolContext, ToolCaller } from "../agents/tool-caller.js";
import {
  computerAppSentence,
  computerAppTransportUnavailableDetail,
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
import { confirmedCommandFailure } from "../commands/command-effect.js";
import { DeviceAccessRefusal, type KnownDevice } from "../administration/device-access.js";
import {
  deviceAccessBlocked,
  featureOff,
  iphoneUnreachable,
  permissionRequiredCode,
} from "./target-blocked.js";
import { readTogether } from "./device-reads.js";
import { OperationOutcomeUnknown } from "../agent-work/agent-work-service.js";
import { callAsksFirst } from "../plugins/plugin-decision.js";
import { sanitizeToolResult, type ServerToolResult } from "../plugins/parts/server-mcp.js";
import type { BuiltinMcp } from "../plugins/parts/builtin-mcp.js";
import type { ServerPart } from "../plugins/parts/server-part.js";
import type { TabServicePort } from "../tabs/ports.js";
import { DeviceAppResolver } from "./device-app-resolver.js";
import {
  computerObservationContent,
  iphoneScreenStatusContent,
} from "./computer-use-tool-result.js";

/** A computer that names no platform is a Mac. */
const isMac = ({ platform }: { readonly platform?: string | undefined }) =>
  platform !== "win32" && platform !== "linux";

/** How long a device's apps may lag what the device itself just said of a permission. */
const permissionsCaughtUpMs = 5_000;

/**
 * Which engine one call's Thread runs on, asked as the person running it: the
 * Thread is theirs, and this Host reads no Thread on nobody's behalf.
 */
export interface EngineCapabilityQuery extends RunToolContext {
  readonly ownerUserId: UserId;
}

/** What `callTool`, the rpc surface and `access_request` need of sessions. */
export type ComputerUseGateway = RoutedComputerUseGateway;

/** One of an iPhone's own features for one caller, with what keeps it, or a tool of it, now. */
export interface DeviceFeature {
  readonly subject: DeviceThingSubject;
  /** The feature and its device, as a person reads them. */
  readonly name: string;
  readonly definition: ComputerAppDefinition;
  readonly operations: readonly {
    readonly operation: ComputerAppDefinition["config"]["operations"][number];
    readonly blocked?: Blocked;
    /** iOS keeps it off. A task's call asks the person, so there it is not blocked. */
    readonly off?: true;
  }[];
  readonly blocked?: Blocked;
}

/** One thing with the rule it was read under, as a call sends it. */
type ComputerPlacement = DeviceThingSubject;

/**
 * The device stack: the apps, screens and iPhone features on the person's
 * devices, each named by its `DeviceThingId`. It reads the rule of the thing
 * a call names as the call is sent, runs `computer_use`, dispatches an
 * iPhone feature's tools and records each operation.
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
  /** The app or phone screen the operation named. */
  readonly target: DeviceThingId;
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

/** A connected agent's own calls, and those of the tasks and automations it started. */
function worksForConnection(caller: ComputerCaller): boolean {
  return caller.agent !== undefined || caller.connectionWork === true;
}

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
  throw hiddenTarget("No shared app or phone screen matches.", "not_found");
}

const computerObservations = new Set([
  "apps",
  "phones",
  "installedApps",
  "windows",
  "bind",
  "observe",
]);

/** What an operation was reviewed under. A changed rule or driver is reviewed again. */
function computerApprovalGeneration(
  driver: DeviceDriverIdentity | undefined,
  thing: Pick<DeviceThingSubject, "revision"> & { readonly app: DeviceThingSubject["app"] },
) {
  return (
    "approval:" +
    JSON.stringify([
      thing.revision,
      thing.app ? desktopAppSigner(thing.app) : null,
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
  readonly #database: Kysely<DatabaseSchema>;
  readonly #operations: Pick<ComputerOperationStore, "start" | "complete" | "finalize">;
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
  readonly #servers: Pick<ServerPart, "endRun">;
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
  readonly #mcpImageContent: (context: EngineCapabilityQuery) => Promise<boolean>;
  /** Where the person finds a device, for an agent in another app to pass on. */
  readonly deviceLink: (deviceId: DeviceId) => string | undefined;
  /** The apps and screens on each device with their rules; this service dispatches the calls. */
  readonly appResolver: DeviceAppResolver;

  constructor(options: {
    readonly database: Kysely<DatabaseSchema>;
    readonly operations?: Pick<ComputerOperationStore, "start" | "complete" | "finalize">;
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
    readonly onPluginNarrowed?: (owner: UserId, id: DeviceThingId) => Promise<void>;
    readonly onInputAccessWithdrawn?: (runnerId: RunnerId) => void;
    readonly isRunnerConnected: (runnerId: RunnerId) => boolean;
  }) {
    this.#database = options.database;
    this.#operations = options.operations ?? new ComputerOperationStore(options.database);
    this.#deviceApps = options.deviceComputerApps ?? deviceComputerApps(options.computerApps);
    this.#computerApps = options.computerApps;
    this.#builtins = options.builtins;
    this.#definitions = options.definitions;
    this.#servers = options.servers;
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
    this.#computerToolEnabled = options.computerToolEnabled ?? (() => false);
    this.#computerDriver = options.computerDriver;
    this.#runnerSleeping = options.runnerSleeping ?? (() => false);
    this.#computerUseVersion = options.computerUseVersion ?? (() => undefined);
    this.computerRepl = new ComputerReplService({
      ...options.computerReplTime,
      invoke: async () => {
        throw refused("conflict", "Computer code requires an authenticated execution.");
      },
    });
    this.appResolver = new DeviceAppResolver({
      computerApps: this.#deviceApps,
      computerUse: this.#computerUse,
      database: this.#database,
      definitions: this.#definitions,
      onConnectionsChanged: options.onConnectionsChanged,
      onPluginNarrowed: options.onPluginNarrowed,
      onInputAccessWithdrawn:
        options.onDeviceInputAccessWithdrawn ??
        (async (id) => {
          const runner = await getDeviceSelfRunnerId(this.#database, id);
          if (runner) options.onInputAccessWithdrawn?.(runner);
        }),
    });
  }

  selfDeviceId(runnerId: RunnerId): Promise<DeviceId> {
    return requireSelfDeviceId(this.#database, runnerId);
  }

  /** The grant this requester works under now; null for the person's own work. */
  async requesterGrant(input: DeviceRequester): Promise<AgentGrant | null> {
    if (input.grant !== undefined) return input.grant;
    const { ownerUserId } = input;
    const { execution } = await resolveResourceAccess(this.#database, {
      ownerUserId,
      listing: true,
      ...(input.agentBindingId !== undefined
        ? { agentBindingId: input.agentBindingId }
        : input.connectionId !== undefined
          ? { agentConnectionId: input.connectionId }
          : { threadId: input.threadId }),
    });
    return execution.agentConnection?.grant ?? null;
  }

  /** One thing as its owner's settings leave it now, or null when nobody can name it. */
  readThing(ownerUserId: UserId, id: DeviceThingId): Promise<DeviceThingSubject | null> {
    const named = parseDeviceThingId(id);
    return named
      ? readDeviceThing(this.#database, ownerUserId, named, this.appResolver.namedApp(id))
      : Promise.resolve(null);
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

  /** Waits until no app on a device still reports one of these permissions as off, for a moment. */
  async permissionsCaughtUp(
    deviceId: DeviceId,
    permissions: readonly DevicePermissionKey[],
    signal?: AbortSignal,
  ): Promise<void> {
    const until = Date.now() + permissionsCaughtUpMs;
    while (Date.now() < until) {
      const status = await this.#deviceApps.appStatus(deviceId, computerUseDefinitionId);
      const behind = status?.operations.some(
        ({ remedy, state }) =>
          state === "permission-required" && remedy !== null && permissions.includes(remedy),
      );
      if (!behind) return;
      await delay(100, signal);
    }
  }

  computerToolEnabled(context: RunCapabilityClaims<string>): boolean | Promise<boolean> {
    return this.#computerToolEnabled(context);
  }

  async computerUseVersion(deviceId: DeviceId): Promise<number | undefined> {
    const self = await getDeviceSelfRunnerId(this.#database, deviceId);
    return self ? this.#computerUseVersion(self) : undefined;
  }

  async #targetConnected(deviceId: DeviceId, definitionId?: string): Promise<boolean> {
    // A phone's screen is its screen driver's (a Mac's, or an Android phone's helper), not its app's.
    if (definitionId !== undefined && isPhoneDisplayDefinitionId(definitionId))
      return this.#deviceApps.attached(deviceId, definitionId);
    const self = await getDeviceSelfRunnerId(this.#database, deviceId);
    return self ? this.#isRunnerConnected(self) : this.#deviceApps.attached(deviceId, definitionId);
  }

  /**
   * The thing and tool a call names, and the admission everything it sends goes through: the rule
   * and the caller's own standing are read again there, in the device's turn.
   */
  async #thingAuthority(owner: UserId, caller: ComputerCaller, id: DeviceThingId, name: string) {
    const thing = await this.readThing(owner, id);
    const found = thing && this.#definitions.find((entry) => entry.id === thing.definitionId);
    const definition = found && isComputerAppDefinition(found) ? found : undefined;
    const operation = definition?.config.operations.find((entry) => entry.name === name);
    if (!thing || !definition || !operation) throw thingUnavailable(null);
    const tool: RuledTool = { name, readOnly: operation.effect === "read" };
    const admit = <Result>(
      send: (thing: ComputerPlacement, access: IntegrationAccess) => Promise<Result>,
    ) =>
      this.#deviceApps.withAdmission(thing.deviceId, async () => {
        const [current, grant] = await Promise.all([
          this.readThing(owner, id),
          this.requesterGrant({ ownerUserId: owner, agentBindingId: caller.agentBindingId }),
        ]);
        if (
          !current ||
          !sameGrantedApp(current.app, thing.app) ||
          decideDeviceThing(current, grant, tool).answer !== "allow"
        )
          throw thingUnavailable(thing);
        if (caller.agent) await this.#assertAgentComputer(caller.agent, current);
        // A connected agent's own call (its script or its plugin call) reads its words.
        const blocked = await this.localDeviceAccessBlocked(
          current.deviceId,
          caller.agent !== undefined || isAgentWorkBinding(caller.agentBindingId),
          undefined,
          definition.id,
        );
        if (blocked) throw new ToolBlockedError(blocked);
        if (
          definition.id === computerUseDefinitionId &&
          this.#computerUseVersion(
            await requireDeviceSelfRunnerId(this.#database, current.deviceId),
          ) !== 2
        )
          throw new ComputerUseError(
            "incompatible-version",
            computerUseUpdateMacSentence(current.deviceName),
          );
        return send(
          current,
          decideDeviceThing(current, grant, actTool).answer === "allow" ? "read-write" : "read",
        );
      });
    return { definition, operation, placement: thing, admit };
  }

  /**
   * The person's iPhones' own features, such as Photos and Location, as one caller may use them.
   * What keeps a feature, or one of its tools, now is said on it; one the person refused, or
   * outside the caller's grant, is not there at all. One read, however many phones and features.
   */
  async features(
    ownerUserId: UserId,
    grant: AgentGrant | null,
    connected: boolean,
    id?: DeviceThingId,
    /** What the person refused too: only to say so to a call that names it. */
    refused = false,
  ): Promise<DeviceFeature[]> {
    const rules = await readDeviceRulebook(this.#database, ownerUserId);
    const named = id === undefined ? null : parseDeviceThingId(id);
    if (id !== undefined && !named) return [];
    // What the person refused is not there. A device that is off says so itself.
    const on = rules.switchedOn();
    const subjects = rules.devices
      .filter(({ deviceId }) => !named || deviceId === named.deviceId)
      .flatMap(({ deviceId }) => rules.features(deviceId))
      .filter(
        (subject) =>
          (id === undefined || subject.id === id) &&
          (refused || on.thing(subject.deviceId, subject.thing)?.rule.decision !== "refuse"),
      );
    if (!subjects.length) return [];
    const phones = await this.#database
      .selectFrom("devices")
      .select(["id", "facts"])
      .where("id", "in", [...new Set(subjects.map(({ deviceId }) => deviceId))])
      .execute();
    const allowed = new Map(
      phones.map(({ id, facts }) => [id, DeviceFactsSchema.safeParse(facts).data?.permissions]),
    );
    const features = await readTogether(
      subjects.map((subject) =>
        this.#feature(subject, grant, connected, allowed.get(subject.deviceId)),
      ),
    );
    return features.flatMap((feature) => feature ?? []);
  }

  async #feature(
    subject: DeviceThingSubject,
    grant: AgentGrant | null,
    connected: boolean,
    /** What iOS allows, as the phone last said. */
    system: DevicePermissionsMap | undefined,
  ): Promise<DeviceFeature | null> {
    const found = this.#definitions.find(({ id }) => id === subject.definitionId);
    if (!found || !isComputerAppDefinition(found) || grantedThing(grant, subject) === null)
      return null;
    const name = `${found.name} on ${subject.deviceName}`;
    const ruled = found.config.operations.flatMap((operation) => {
      const tool: RuledTool = { name: operation.name, readOnly: operation.effect === "read" };
      const decision = decideDeviceThing(subject, grant, tool);
      const outside = decision.because === "not-given" || decision.because === "agent-tools";
      return outside ? [] : [{ operation, decision }];
    });
    if (!ruled.length) return null;
    const { deviceId } = subject;
    const permission = deviceFeaturePermission[DeviceFeatureSchema.parse(subject.thing)];
    const allows = permission ? system?.[permission] : undefined;
    const [device, open] = await Promise.all([
      this.localDeviceAccessBlocked(
        deviceId,
        connected,
        { accessPolicy: subject.accessPolicy, name: subject.deviceName, removed: false },
        found.id,
      ).catch(() => undefined),
      this.#deviceApps.attached(deviceId, found.id),
    ]);
    const away = iphoneUnreachable(subject.deviceName);
    const whole =
      (device?.code === away.code ? away : device) ??
      (subject.rule.decision === "ask"
        ? {
            code: "access_denied" as const,
            message: `${name} asks first.`,
            next: callAsksFirst,
          }
        : open
          ? undefined
          : away);
    const blockedNow = ({ operation, decision }: (typeof ruled)[number]): Blocked | undefined => {
      if (whole) return whole;
      if (decision.answer !== "allow")
        return {
          code: "access_denied",
          message:
            subject.rule.tools.kind === "readOnly"
              ? `${name} allows reading only.`
              : `${operation.title} is off for agents in ${name}.`,
          next: "Use the operations it allows. The person can change this in the device's settings in Opensteer.",
        };
      return connected && systemOff(operation)
        ? featureOff({ feature: found.name, device: subject.deviceName })
        : undefined;
    };
    // iOS opens a Calendar only for adding by taking new events and showing nothing.
    const systemOff = (operation: (typeof ruled)[number]["operation"]) =>
      permissionIsOff(allows) || (allows === "write-only" && operation.name !== "create_event");
    const operations = ruled.map((entry): DeviceFeature["operations"][number] => {
      const { operation } = entry;
      const blocked = blockedNow(entry);
      return {
        operation,
        ...(blocked ? { blocked } : systemOff(operation) ? { off: true as const } : {}),
      };
    });
    // A feature none of whose tools can run says why once, for all of them.
    const blocked = operations.every((entry) => entry.blocked) ? operations[0]!.blocked : undefined;
    return { subject, name, definition: found, operations, ...(blocked ? { blocked } : {}) };
  }

  /** One tool of an iPhone's own feature, such as Photos or Location, called on that iPhone. */
  async callFeature(
    owner: UserId,
    id: DeviceThingId,
    name: string,
    args: Readonly<Record<string, unknown>>,
    caller: ToolCaller,
    signal?: AbortSignal,
  ): Promise<ServerToolResult> {
    const { definition, operation, placement, admit } = await this.#thingAuthority(
      owner,
      caller,
      id,
      name,
    );
    const [issue] = validateJsonSchema(operation.inputSchema, args);
    if (issue)
      throw new OpensteerError({
        code: "bad_request",
        message: `Invalid ${operation.title} arguments at ${issue.path}: ${issue.message}`,
      });
    const runnerId = await requireDeviceSelfRunnerId(this.#database, placement.deviceId);
    if (!this.#builtins) throw refused("conflict", "This iPhone's features are unavailable.");
    const outcome = await this.#builtins.call({
      deviceId: placement.deviceId,
      runnerId,
      pluginId: definition.id,
      operation,
      args,
      signal,
      handoff: (send) =>
        admit(async (current) => {
          if ((await requireDeviceSelfRunnerId(this.#database, current.deviceId)) !== runnerId)
            throw thingUnavailable(current);
          await caller.authorize?.();
          await send();
        }),
    });
    const phone = placement.deviceName;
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
        throw new ToolBlockedError(iphoneUnreachable(phone));
      case "permission-required":
        message = computerAppSentence(outcome.message, phone);
        break;
      case "invalid-arguments":
      case "failed":
        message = outcome.message;
        break;
      case "unsupported":
        message = `Update Opensteer on ${phone} to use ${operation.title}.`;
        break;
      case "outcome-unknown":
        // The app may have acted: unknown, never a failure the caller would repeat.
        throw new OperationOutcomeUnknown(
          `${phone} did not confirm this. Check whether it happened before trying again.`,
        );
      case "lost":
        message = `${phone} did not answer. Try again.`;
        break;
      case "busy":
        message = `${phone} is busy with other requests. Try again in a moment.`;
        break;
    }
    return sanitizeToolResult(
      {
        content: [{ type: "text", text: message }],
        isError: true,
        // As a Mac plugin says it: the caller can correct its call.
        ...(outcome.code === "invalid-arguments"
          ? { structuredContent: { error: { code: outcome.code, message } } }
          : {}),
      },
      null,
    );
  }

  /** Internal authority path. Window discovery/observation use read; input uses write. */
  async callComputerOperation(
    caller: ComputerCaller,
    target: DeviceThingId,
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
      const { phone, machine, state } = accessTo(access, target);
      // Preserve the live iPhone refusal instead of rewriting it from discovery.
      if (phone?.definitionId === iphoneScreenDefinitionId) throw error;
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

  /** What an app calls itself now, for the person's review beside the name they know it by. */
  #untrustedTitle({ id, app }: Pick<DeviceThingSubject, "id" | "app">) {
    const { displayName } = this.appResolver.namedApp(id) ?? app ?? {};
    return displayName === undefined ? {} : { untrustedTitle: displayName };
  }

  // Re-resolve the actual target even for handles kept from earlier scripts.
  async #checkScriptTarget(script: TaskScriptReview, thing: ComputerPlacement, write: boolean) {
    const driver = await this.#agentDeviceDriver(thing);
    await script.authorize(
      {
        grant: thingTarget(thing),
        name: thing.app ? appName(thing.app) : thing.deviceName,
        ...this.#untrustedTitle(thing),
        device: { id: thing.deviceId, name: thing.deviceName },
      },
      computerApprovalGeneration(driver, thing),
      write,
    );
  }
  async #callComputerOperation(
    caller: ComputerCaller,
    target: DeviceThingId,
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
    if (
      worksForConnection(caller) &&
      Array.isArray(args.actions) &&
      args.actions.some((action: { type?: unknown } | null) => action?.type === "unlock")
    )
      throw refused(
        "forbidden",
        "Only the person's own agents can unlock this iPhone. Ask the person to unlock it.",
      );
    const known = await this.readThing(owner, target);
    const grant = await this.requesterGrant({
      ownerUserId: owner,
      agentBindingId: caller.agentBindingId,
    });
    const may = (tool: RuledTool) =>
      !!known && decideDeviceThing(known, grant, tool).answer === "allow";
    if (!may(row === "act" ? actTool : observeTool)) {
      const { machine, state } = accessTo(facts ?? (await this.#computerAccessFor(caller)), target);
      if (machine && state?.blocked?.code === permissionRequiredCode && operation !== "release")
        throw this.#macPermissionRefusal(machine.deviceId, state.blocked, operation);
      if (operation !== "release" && state?.blocked)
        throw new OpensteerError({
          code: "forbidden",
          reason: state.blocked.code,
          message: state.blocked.message,
          next: state.blocked.next,
        });
      if (row === "act" && known?.thing === "screen" && may(observeTool))
        throw new ComputerUseError(
          "failed",
          caller.agent
            ? `${known.deviceName} allows seeing only. The person can share it with read-write access under Connected agents; do not retry this call until they do.`
            : `${known.deviceName} allows seeing only. Continue without changing it.`,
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
      placement,
      admit,
    } = await this.#thingAuthority(owner, caller, target, row);
    const computerUse = this.#computerUse;
    const mac = definition.id === computerUseDefinitionId;
    if (!(await this.#deviceApps.attached(placement.deviceId, definition.id))) {
      await admit(async () => undefined);
      throw new ComputerUseError(
        "offline",
        mac
          ? computerAppTransportUnavailableDetail(
              placement.app?.displayName ?? definition.name,
              placement.deviceName,
              await this.#targetConnected(placement.deviceId, definition.id),
            )
          : phoneAvailabilityDetail({
              attached: false,
              connection: !!caller.agent,
              definitionId: isPhoneDisplayDefinitionId(definition.id) ? definition.id : undefined,
              availability:
                (await this.#deviceApps.availability?.(placement.deviceId)) ?? undefined,
              phone: placement.deviceName,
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
      await this.#checkScriptTarget(caller.script, current, true);
    }
    let lease: ComputerUseLease | undefined;
    let started: Awaited<ReturnType<ComputerOperationStore["start"]>> | undefined;
    let result: DeviceComputerResult | undefined;
    let released = false;
    let audit: Promise<readonly string[]> | undefined;
    let auditCompletion: Promise<void> | undefined;
    let finishOperation: ((error?: unknown) => void) | undefined;
    const start = async (thing: ComputerPlacement, scope: DeviceComputerScope) => {
      // A session's record is its own operation, which names the app and the Device.
      if (started || !run) return;
      const subject = {
        account: thing.app?.displayName ?? thing.deviceName,
        computerApp:
          scope.kind === "app"
            ? {
                app: scope.app.displayName,
                bundleId: computerAppActivityKey(scope.app),
                computer: thing.deviceName,
                runnerId: thing.deviceId,
              }
            : null,
        ...(scope.kind === "display"
          ? {
              phone: {
                computer: thing.deviceName,
                runnerId: thing.deviceId,
              },
            }
          : {}),
        effect: catalogOperation.effect,
        integration: definition.name,
        operation: { name: catalogOperation.name, title: catalogOperation.title },
      };
      started = await this.#operations.start({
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
        ? await this.#nativeTabs?.captureMembership(owner)
        : undefined;
    try {
      if (operation !== "release")
        lease = await computerUse.prepare(
          { ownerUserId: owner, deviceId: placement.deviceId, deviceName: placement.deviceName },
          authority,
        );
      const initial = await admit(async (thing, access) => {
        const scope = computerUseScope(definition, thing.app);
        if (!scope) throw thingUnavailable(thing);
        return { scope, access };
      });
      const scope = initial.scope;
      const authorizedTarget = { ...scope, access: initial.access };
      const guarded = <Result>(send: () => Promise<Result>) =>
        admit(async (thing, access) => {
          authorizedTarget.access = access;
          if (caller.script)
            await this.#checkScriptTarget(
              caller.script,
              thing,
              !computerObservations.has(operation),
            );
          await start(thing, scope);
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
                {
                  ownerUserId: owner,
                  deviceId: placement.deviceId,
                  deviceName: placement.deviceName,
                },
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
      const appName = scope.kind === "app" ? scope.app.displayName : placement.deviceName;
      const stoppedBecause = result?.error?.message ?? null;
      const headline =
        row === "observe"
          ? computerUseHeadline({
              appName,
              performed: stoppedBecause ? [] : null,
              stoppedBecause,
            })
          : computerUseActHeadline({
              performed: operation === "release" ? [`Released ${placement.deviceName}`] : performed,
              stoppedBecause,
            });
      if (started) {
        await this.#operations.complete(started, {
          status: signal?.aborted ? "cancelled" : result?.error ? "failed" : "succeeded",
          headline,
          performed,
        });
      }
      const content: ReplContent[] = performed.map((text) => ({ type: "text", text }));
      if (result?.observation && operation !== "bind" && args.emit !== false) {
        // A connected agent reads results over MCP, which carries images.
        const renderImages = run
          ? await this.#mcpImageContent({
              ownerUserId: owner,
              runId: run.runId,
              threadId: run.threadId,
            })
          : true;
        content.push(
          ...computerObservationContent(result.observation, renderImages, placement.deviceName),
        );
      } else if (result?.kind === "display" && result.status && args.emit !== false) {
        content.push(iphoneScreenStatusContent(result.status, placement.deviceName));
      }
      const toolResult =
        iphone && result?.kind === "display"
          ? {
              ...result,
              controls: await this.#replPhoneControls(
                placement.deviceId,
                iphoneScreenDefinitionId,
                caller,
              ),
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
      const boundApp = mac ? placement.app : null;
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
                  thingId: target,
                  name: placement.deviceName,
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
            ownerId: owner,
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
                computerId: await requireDeviceSelfRunnerId(this.#database, placement.deviceId),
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
          this.#onTabUsed?.(runClaims, tabId, result?.window?.title ?? placement.deviceName, {
            deviceId: placement.deviceId,
            ...(boundWindow?.success ? { windowId: boundWindow.data } : {}),
          });
        return {
          value: z.json().parse(
            mac
              ? { window: result?.window, tabId }
              : {
                  tabId,
                  thingId: target,
                  name: placement.deviceName,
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
          await this.#operations.complete(record, {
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
    input: DeviceRequester & { readonly runId?: RunId; readonly direct?: true },
    run?: RunCapabilityClaims<string>,
  ) {
    return gatherComputerAccess(this, input, run);
  }

  /**
   * The one app or phone screen a connected agent names for `computer_use`, as its grant shows
   * it, or nothing: what it cannot see reads exactly like what does not exist. The generation is
   * the device's rule revision, so a changed rule is reviewed again before the script runs.
   */
  async agentComputerTarget(
    requester: { readonly ownerUserId: UserId; readonly connectionId: string },
    computerId: DeviceId,
    app: string | undefined,
  ) {
    const access = await this.computerAccess({ ...requester, direct: true });
    const needle = app?.toLowerCase();
    const id =
      needle === undefined
        ? access.phones.find((entry) => entry.deviceId === computerId)?.id
        : access.machines
            .find((entry) => entry.deviceId === computerId)
            ?.apps.find(
              (entry) =>
                entry.bundleId.toLowerCase() === needle || entry.name.toLowerCase() === needle,
            )?.id;
    const [thing, grant] = await Promise.all([
      id ? this.readThing(requester.ownerUserId, id) : null,
      this.requesterGrant(requester),
    ]);
    if (!thing || !grant || !grantedThing(grant, thing)) notThisAgentsTarget();
    // The device's refusal, worded for the connected agent: read once, for the driver and the call.
    const blocked = await this.localDeviceAccessBlocked(
      thing.deviceId,
      true,
      undefined,
      thing.definitionId,
    );
    const driver = await this.#agentDeviceDriver(thing, true, { blocked });
    // The app's name as its device gave it, never what the agent sent; its identifier beside it.
    const identifier = thing.app ? appName(thing.app) : undefined;
    const shown = Array.from(
      thing.app?.displayName.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim() ?? "",
    )
      .slice(0, 60)
      .join("")
      .trimEnd();
    const named = identifier && shown ? `${shown} (${identifier})` : undefined;
    return {
      id: thing.id,
      deviceId: thing.deviceId,
      ...(driver ? { driver } : {}),
      access:
        decideDeviceThing(thing, grant, actTool).answer === "allow"
          ? ("read-write" as const)
          : ("read" as const),
      target: AgentOperationTargetSchema.parse({
        grant: thingTarget(thing),
        name: named && named.length <= 255 ? named : (identifier ?? thing.deviceName),
        ...this.#untrustedTitle(thing),
        device: { id: thing.deviceId, name: thing.deviceName },
      }),
      generation: computerApprovalGeneration(driver, thing),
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
          placement.definitionId,
        );
    if (blocked?.code === "computer_stopped") {
      if (entry) throw new ToolBlockedError(blocked);
      throw new DeviceAccessRefusal(
        "device-stopped",
        placement.deviceId,
        "apps",
        placement.deviceName,
      );
    }
    const driver = await this.#computerDriver?.(placement.deviceId, placement.definitionId);
    if (driver && this.#runnerSleeping(driver.runnerId))
      throw new DeviceAccessRefusal(
        "device-asleep",
        placement.deviceId,
        "apps",
        placement.deviceName,
      );
    return driver;
  }

  async #assertAgentComputer(session: ComputerAgentCaller, placement?: ComputerPlacement) {
    const current = placement ?? (await this.readThing(session.ownerUserId, session.target));
    if (current?.deviceId !== session.deviceId) notThisAgentsTarget();
    const driver = await this.#agentDeviceDriver(current);
    await session.recheck();
    if (session.generation !== computerApprovalGeneration(driver, current))
      throw refused(
        "conflict",
        "The person's approval or the device driver changed. Start a new operation.",
      );
    if (driver && this.#runnerSleeping(driver.runnerId))
      throw new DeviceAccessRefusal("device-asleep", current.deviceId, "apps", current.deviceName);
  }

  /** The access facts a computer call reads: the Run's, the agent work's, or the automation's. */
  #computerAccessFor(caller: ComputerCaller) {
    if (caller.run)
      return this.computerAccess(
        { ownerUserId: caller.run.requestedBy, threadId: caller.run.threadId },
        caller.run,
      );
    if (caller.program)
      return this.computerAccess({
        ownerUserId: caller.program.ownerUserId,
        agentBindingId: caller.program.bindingId,
        runId: caller.program.replKey,
      });
    const session = caller.agent;
    if (!session) throw refused("conflict", "This computer context has ended.");
    return this.computerAccess({
      ownerUserId: session.ownerUserId,
      agentBindingId: session.bindingId,
      runId: agentWorkComputerKey(session.bindingId),
    });
  }

  /** The execution still stands, and what it works under still reaches some app or phone. */
  async #assertUsesComputers(owner: UserId, agentBindingId: string, message: string) {
    const grant = await this.requesterGrant({ ownerUserId: owner, agentBindingId });
    if (grant && !agentGrantToolFamilies(grant).has("computer"))
      throw refused("forbidden", message);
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
          await this.#assertUsesComputers(
            program.ownerUserId,
            program.bindingId,
            "This automation no longer has an app or phone.",
          );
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
      assertActive: () =>
        this.#assertUsesComputers(
          session.ownerUserId,
          session.bindingId,
          "This connected agent no longer has an app or phone.",
        ),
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
          "forbidden",
          "This script is limited to the selected app or phone. tab() is unavailable.",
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
        throw hiddenTarget("This tab is unavailable.", "not_found");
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
          lookup: this.#nativeTabTarget,
          thing: (target) => {
            const deviceId = DeviceIdSchema.parse(target.computerId);
            const id =
              target.kind === "window"
                ? this.appResolver.nameApp(deviceId, target.app)
                : deviceThingId(deviceId, "screen");
            return this.readThing(claims.requestedBy, id);
          },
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
          bind: async (thing, target, existingTab) =>
            this.callComputerOperation(
              caller,
              thing.id,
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
                id: phone.id,
                name: phone.name,
                computer: phone.name,
                computerId: phone.deviceId,
                ...(await this.#replPhoneControls(
                  phone.deviceId,
                  phone.definitionId === "iphone-screen" ? "iphone-screen" : "android-phone",
                  caller,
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
      // A session sees only its own target: nothing about the rest, not even how many.
      return { value: session ? usable.filter((entry) => entry.id === session.target) : usable };
    }
    if (request.operation === "installedApps") {
      const owner = computerOwner(caller);
      const [thing, grant] = await Promise.all([
        this.readThing(owner, DeviceThingIdSchema.parse(request.target)),
        this.requesterGrant({ ownerUserId: owner, agentBindingId: caller.agentBindingId }),
      ]);
      const definitionId = thing?.definitionId;
      if (
        !thing ||
        !isPhoneDisplayDefinitionId(definitionId) ||
        decideDeviceThing(thing, grant, observeTool).answer !== "allow"
      )
        throw refused(
          "forbidden",
          caller.agent
            ? "This phone is no longer approved for this task. Call discover for current access."
            : "This phone is no longer approved for this task. Call computer_apps for current access.",
        );
      if (caller.script) await this.#checkScriptTarget(caller.script, thing, false);
      const { phones } = await this.appResolver.computerUseInventory(owner);
      const installed = await this.appResolver.installedComputerApps(
        {
          ...PhoneDisplayInstalledAppsParamsSchema.parse(request.args),
          actorUserId: owner,
          deviceId: thing.deviceId,
          definitionId: definitionId,
        },
        phones,
        session
          ? this.#agentInventoryAuthority(
              thing.deviceId,
              definitionId,
              session,
              request.signal,
              session.driver,
              session,
            )
          : this.runInventoryAuthority(thing.deviceId, definitionId, request.signal),
      );
      return { value: z.json().parse(installed) };
    }
    return this.callComputerOperation(
      caller,
      DeviceThingIdSchema.parse(request.target),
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
          const grant = await this.requesterGrant({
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
  async #replPhoneControls(
    deviceId: DeviceId,
    definitionId: PhoneDisplayDefinitionId,
    caller: ComputerCaller,
  ) {
    if (definitionId === iphoneScreenDefinitionId) {
      const status = this.#computerApps.deviceStatus(deviceId);
      return {
        definitionId,
        platform: "ios",
        navigation: status?.navigationButtons.map(({ id }) => id) ?? [],
        actions: [
          ...(status?.actions ?? []).filter((action) => action !== "wake" || status?.wake === true),
          ...(status?.unlock === true && !worksForConnection(caller) ? (["unlock"] as const) : []),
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
      // Only a settled cancellation proves the device slept between actions.
      if (
        result.structuredContent?.error?.code === "cancelled" &&
        work.sleep.reason instanceof DeviceAccessRefusal
      )
        throw confirmedCommandFailure(work.sleep.reason);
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
    await this.computerRepl.endRun(key);
  }

  async endComputerRun(runId: RunId): Promise<void> {
    this.#servers.endRun(runId);
    for (const [key, caller] of this.#replCallers)
      if (caller.run?.runId === runId) {
        this.#replCallers.delete(key);
      }
    await this.computerRepl.endRun(runId);
    await Promise.all(
      [...this.#computerOperationSettlements.values()]
        .filter((record) => record.runId === runId)
        .map((record) => record.done),
    );
    await this.#operations.finalize(runId);
  }

  resetComputerGeneration(runId: RunId, generation: number): void {
    this.#replCallers.delete(`${runId}:${generation}`);
    this.computerRepl.resetGeneration(runId, generation);
  }

  endComputerGeneration(runId: RunId, generation: number): void {
    this.#servers.endRun(runId, generation);
    this.#replCallers.delete(`${runId}:${generation}`);
    this.computerRepl.endGeneration(runId, generation);
  }

  /** Runs `task` admitted on every one of these computers, entered in one order. */
  withDeviceAdmissions<Result>(
    deviceIds: readonly DeviceId[],
    task: () => Promise<Result>,
  ): Promise<Result> {
    return this.#deviceApps.withAdmissions(deviceIds, task);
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

/** What a grant and an operation call this thing. */
function thingTarget({ deviceId, thing, app }: DeviceThingSubject) {
  return { kind: "device-thing" as const, deviceId, thing, ...(app ? { app } : {}) };
}

/** A Mac app is named by its bundle id; a Windows or Linux app by its stored app key. */
function appName(app: CanonicalDesktopAppIdentity): string {
  return macAppIdentityOf(app)?.bundleId ?? computerAppIdentityKey(app);
}

/** What a listing says of the one thing a call named. */
function accessTo(access: Awaited<ReturnType<typeof gatherComputerAccess>>, id: DeviceThingId) {
  const phone = access.phones.find((entry) => entry.id === id);
  const machine = access.machines.find((entry) => entry.apps.some((app) => app.id === id));
  const app = machine?.apps.find((entry) => entry.id === id);
  return {
    phone,
    machine,
    state: phone
      ? access.phone(phone)
      : machine && app
        ? access.app(machine, app.subject.app!)
        : undefined,
  };
}

const thingUnavailable = (thing: DeviceThingSubject | null) =>
  refused(
    "forbidden",
    // An app's name is its maker's, and an agent reads this: quoted, never spliced into prose.
    thing
      ? `"${thing.app?.displayName ?? thing.deviceName}" is unavailable to this task.`
      : "That app or device is unavailable to this task.",
  );
