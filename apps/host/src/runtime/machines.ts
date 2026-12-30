import {
  computerUseDefinitionId,
  fullDiskAccessOf,
  hasReportedDeviceFacts,
  isPhoneDisplayDefinitionId,
  runnerRunsItsDeployment,
  type DeviceFacts,
  type DeviceId,
  type RunnerId,
} from "@opensteer/core";
import {
  macSessionProblem,
  RunnerModuleNameSchema,
  deviceKind,
  deviceAccess,
  AndroidPhoneNavigationSchema,
  runnerIntegrationsCompatibilityReason,
  lendsOnlyItsBrowser,
  runnerComputerUseNeedsInputSeat,
  type ComputerUsePermissions,
  type ComputerUseSessionSummary,
  type ComputerView,
  type MachineAppStatus,
  type MachineComputerUse,
  type MachineModuleSummary,
  type MachineListSummary,
  type MachineSummary,
  type RunnerDevice,
  type RunnerDeviceProfile,
  type RunnerModuleName,
  type RunnerModuleReadiness,
  type RunnerModules,
} from "@opensteer/protocol";
import { deviceCapabilities } from "../devices/device-capabilities.js";
import { deviceDriverRouting } from "../computer-use/device-drivers.js";
import { browserRuntimeCompatibilityReason } from "../browser/browser-runtime-compatibility.js";

/** The access section of a machine row, as a management viewer sees it. */
export type MachineAccessView = NonNullable<MachineSummary["access"]>;

/** The Runner registry row this projection needs. */
export interface MachineRunnerInput {
  readonly capabilities?: readonly string[];
  readonly deviceProfile: RunnerDeviceProfile | null;
  readonly phoneUpdate?: "downloading" | "installing" | "awaiting-user" | "failed" | null;
  readonly updateRequired?: "agent-phone-outdated" | "runner-outdated" | null;
  /** A restore asked its owner to sign in on it again before it is let back in. */
  readonly signInRequired?: boolean;
  /** The Home has just started, and it had no time to connect again. */
  readonly unconfirmed?: boolean;
  /** A Cloud Computer's own, which Opensteer left (`leftCloudComputers`). */
  readonly leftBehind?: boolean;
  /** The enrollment's grant: what this computer may ever advertise. */
  readonly allowedModules: readonly RunnerModuleName[];
  /** When this disconnected Runner reported going to sleep, if still within the Home's sleep window. */
  readonly asleepSince?: Date | null;
  /** When the person stopped agents on this computer from the computer itself, while that holds. */
  readonly agentsStoppedSince?: Date | null;
  readonly connected: boolean;
  /** What the computer said it is in its last signed hello. */
  readonly device: RunnerDevice | null;
  /** Last-known signed facts reported by the device (persisted across sleep/offline). */
  readonly facts?: DeviceFacts | null;
  readonly ownedByViewer?: boolean;
  readonly enrollmentId: string;
  /** A temporary computer: it exists only while it is connected. */
  readonly ephemeral?: boolean;
  readonly id: string;
  readonly kind: "main" | "local" | "managed";
  readonly lastSeenAt: Date | null;
  readonly modules: RunnerModules;
  readonly name: string;
  readonly ownerKind: "deployment" | "user";
  /** The owning person's display name, for a user-owned Runner. */
  readonly ownerName: string | null;
  /** What each module last reported, which only a live connection can supply. */
  readonly readiness: ReadonlyMap<RunnerModuleName, MachineModuleSummary>;
  readonly revokedAt: Date | null;
  /** The build the live connection says it runs; null while there is none. */
  readonly runtimeVersion: string | null;
}

export interface MachinePendingRunnerInput {
  readonly deviceProfile: RunnerDeviceProfile | null;
  readonly expiresAt: Date;
  readonly id: string;
  readonly name: string;
  readonly ownerKind: "deployment" | "user";
  readonly allowedModules: readonly RunnerModuleName[];
  /** Why this Home would not let it in (`runnerRefused`). */
  readonly refused?: string | null;
}

export interface MachineProjectionInput {
  readonly devices?: readonly MachineDeviceInput[] | undefined;
  /**
   * What each computer permits and who is on it, for the computers this viewer
   * manages. A machine absent from this map gets `access: null`, which is what
   * every non-manager sees: reach is never disclosed beyond a person's own
   * ability to connect.
   */
  readonly access: ReadonlyMap<string, MachineAccessView>;
  /**
   * What each computer's `integrations` module is reporting right now, for the
   * computers this viewer effectively owns. A machine absent from this map gets
   * `apps: null` — it is not attached with the module, or this viewer does not
   * own it, and those are the same answer to someone who cannot act on it.
   */
  readonly apps: ReadonlyMap<string, readonly MachineAppStatus[]>;
  /**
   * The live computer-use session on each computer that has one, for the
   * computers this viewer effectively owns. Like `apps`, absence is the same
   * answer as "not yours to see".
   */
  readonly computerUsePolicies?: ReadonlyMap<string, { readonly appApproval: "ask" | "automatic" }>;
  readonly computerViews?: ReadonlyMap<
    string,
    { readonly ownerViews: readonly ComputerView[]; readonly ownerViewVersion?: number }
  >;
  readonly computerUseDisplayStreamSupported?: ReadonlyMap<string, boolean>;
  readonly computerUseSessions?: ReadonlyMap<string, readonly ComputerUseSessionSummary[]>;
  readonly deploymentOwnsMainComputer: boolean;
  readonly pendingRunners: readonly MachinePendingRunnerInput[];
  readonly runners: readonly MachineRunnerInput[];
  /**
   * Live Threads per Environment. A row sums the Environments its machine
   * advertises, because what removal costs a person is the work placed there.
   */
  readonly threadsByEnvironment: ReadonlyMap<string, number>;
}

function isoOrNull(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

/**
 * The same rule the store enforces when a revocation is actually attempted, so
 * the row a person sees and the answer the command gives cannot disagree.
 */
function isPersonalMainRunner(
  runner: MachineRunnerInput,
  deploymentOwnsMainComputer: boolean,
): boolean {
  return runnerRunsItsDeployment({
    deploymentIsPersonal: deploymentOwnsMainComputer,
    ownerKind: runner.ownerKind,
    runnerKind: runner.kind,
  });
}

/**
 * A module the computer advertises but has said nothing about yet. It is
 * `unavailable` rather than absent: the machine offers it, and a reader should
 * see that the thing exists and is not working, not that it was never there.
 */
function unreportedModule(): MachineModuleSummary {
  return { checkedAt: null, detail: null, readiness: "unavailable" };
}

type MutableMachineModules = {
  -readonly [Name in RunnerModuleName]?: MachineModuleSummary;
};

function projectModules(runner: MachineRunnerInput): MachineSummary["modules"] {
  const modules: MutableMachineModules = {};
  for (const name of RunnerModuleNameSchema.options) {
    if (runner.modules[name] === undefined) continue;
    const browserIncompatibility =
      name === "browser"
        ? browserRuntimeCompatibilityReason(runner.modules.browser?.wireVersion)
        : null;
    if (runner.connected && browserIncompatibility !== null) {
      modules.browser = {
        checkedAt: null,
        detail: browserIncompatibility,
        readiness: "unavailable",
      };
      continue;
    }
    if (runner.connected && name === "integrations" && runner.modules.integrations !== undefined) {
      const detail = runnerIntegrationsCompatibilityReason(runner.modules.integrations);
      if (detail !== null) {
        modules.integrations = { checkedAt: null, detail, readiness: "unavailable" };
        continue;
      }
    }
    modules[name] = runner.connected
      ? (runner.readiness.get(name) ?? unreportedModule())
      : unreportedModule();
  }
  return modules;
}

/** A pending enrollment shows what it will be allowed to do once redeemed. */
function pendingModules(allowedModules: readonly RunnerModuleName[]): MachineSummary["modules"] {
  const modules: MutableMachineModules = {};
  for (const name of allowedModules) modules[name] = unreportedModule();
  return modules;
}

/** What this machine's Environments hold, which removing it takes away. */
function machineStakes(
  runner: MachineRunnerInput,
  input: MachineProjectionInput,
): { readonly pinnedThreads: number } {
  const environmentIds = new Set(runner.modules.agents?.environmentIds ?? []);
  let pinnedThreads = 0;
  for (const environmentId of environmentIds) {
    pinnedThreads += input.threadsByEnvironment.get(environmentId) ?? 0;
  }
  return {
    pinnedThreads,
  };
}

/**
 * A phone's computer use, from its `android-phone` status entry. A phone has
 * no macOS grants to report, so `permissions` is always null, and its one
 * thing to turn back on — the accessibility service — is in the detail.
 */
function projectPhoneComputerUse(
  apps: readonly MachineAppStatus[] | undefined,
  sessions: readonly ComputerUseSessionSummary[],
  displayStreamSupported: boolean,
): MachineComputerUse {
  const base = {
    appApproval: null,
    displayStreamSupported,
    permissions: null,
    sessions: [...sessions],
  };
  const entry = apps?.find(({ definitionId }) => isPhoneDisplayDefinitionId(definitionId));
  if (!entry) {
    return {
      ...base,
      detail: "Opensteer Screen Control is not running on this phone.",
      state: "unavailable",
    };
  }
  const blocked = entry.operations.find(({ state }) => state !== "ready");
  if (entry.operations.length > 0 && !blocked) return { ...base, detail: null, state: "ready" };
  return {
    ...base,
    detail: blocked?.detail ?? null,
    state: entry.operations.some(({ state }) => state === "permission-required")
      ? "permission-required"
      : "unavailable",
  };
}

/**
 * A Windows or Linux computer's computer use, per operation.
 *
 * Its driver reports structured remedy codes and its desktop session, never macOS grants,
 * so `permissions` is always null and nothing here reads a sentence. Viewing and acting
 * are separate: a desktop that can be seen but not operated keeps `view` ready, and the
 * summary `state` older clients read follows viewing, with `detail` saying what acting
 * needs. Nothing is ready while the computer is offline.
 */
function projectDesktopComputerUse(
  entry: MachineAppStatus | undefined,
  input: {
    readonly appApproval: "ask" | "automatic";
    readonly connected: boolean;
    readonly displayStreamSupported: boolean;
    readonly sessions: readonly ComputerUseSessionSummary[];
    readonly sharedDesktopInput: boolean;
  },
): MachineComputerUse {
  const operations = entry?.operations ?? [];
  const readiness = (act: boolean) => {
    const own = operations.filter(({ operation }) => (operation === "act") === act);
    const blocked = own.find(({ state }) => state !== "ready");
    if (!input.connected || own.length === 0)
      return { state: "unavailable" as const, detail: entry ? null : desktopNoDriverDetail };
    if (!blocked) return { state: "ready" as const, detail: null };
    return {
      state:
        blocked.state === "permission-required"
          ? ("permission-required" as const)
          : ("unavailable" as const),
      detail: blocked.detail,
    };
  };
  const view = readiness(false);
  const act = readiness(true);
  const remedyCodes = [
    ...new Set(operations.flatMap(({ remedyCode }) => (remedyCode ? [remedyCode] : []))),
  ];
  return {
    appApproval: input.appApproval,
    detail: view.state !== "ready" ? view.detail : act.detail,
    displayStreamSupported: input.displayStreamSupported,
    permissions: null,
    sessions: [...input.sessions],
    state: view.state,
    desktop: {
      view: view.state,
      act: act.state,
      remedyCodes,
      ...(input.connected && entry?.desktopSession ? { session: entry.desktopSession } : {}),
      ...(input.connected && entry?.inputSeat ? { inputSeat: entry.inputSeat } : {}),
      sharedDesktopInput: input.sharedDesktopInput,
      ...(input.connected && entry?.desktopCapabilities
        ? {
            capabilities: {
              tree: entry.desktopCapabilities.tree,
              screenshots: entry.desktopCapabilities.screenshots,
              // Window video is served only when the signed descriptor promised it.
              video: entry.desktopCapabilities.video && input.displayStreamSupported,
              // This Host opens owner views of a Mac's apps and a phone's screen only: a
              // Windows or Linux app's approval is never an owner view's target here.
              ownerViews: false,
            },
          }
        : {}),
    },
  };
}

const desktopNoDriverDetail = "Computer use needs the Opensteer desktop app on this computer.";

/**
 * What one computer's row says about computer use.
 *
 * The state is read from the `macos-app` status entry the Mac reports, and the
 * permissions from the remedies on it rather than from a second report: the
 * helper is the only holder of the two macOS grants, and `observe` and `act`
 * asking for `screen-recording` or `accessibility` is exactly how it says one
 * is missing. No entry at all is `unavailable` — the Mac has no helper, which
 * is not the same as both grants being denied and is why `permissions` is null
 * there rather than a pair of `denied`.
 */
function projectComputerUse(
  apps: readonly MachineAppStatus[] | undefined,
  sessions: readonly ComputerUseSessionSummary[] = [],
  policy: {
    readonly appApproval: "ask" | "automatic";
  } = { appApproval: "ask" },
  displayStreamSupported = false,
  facts?: DeviceFacts | null,
  connected = true,
  integrations?: RunnerModules["integrations"],
): MachineComputerUse {
  const { appApproval } = policy;
  const entry = apps?.find(({ definitionId }) => definitionId === computerUseDefinitionId);
  if (integrations?.platform === "win32" || integrations?.platform === "linux")
    return projectDesktopComputerUse(entry, {
      appApproval,
      connected,
      displayStreamSupported,
      sessions,
      sharedDesktopInput: runnerComputerUseNeedsInputSeat(integrations),
    });
  if (!entry) {
    const accessibility = facts?.permissions.accessibility;
    const screenRecording = facts?.permissions["screen-recording"];
    const isDefinitive = (value: string | undefined): boolean =>
      value === "granted" || value === "denied" || value === "needs_restart" || value === "stale";
    if (isDefinitive(accessibility) && isDefinitive(screenRecording)) {
      const aGranted = accessibility === "granted";
      const sGranted = screenRecording === "granted";
      const anyMissing = !aGranted || !sGranted;
      return {
        detail: null,
        permissions: {
          accessibility: aGranted ? "granted" : "denied",
          screenRecording: sGranted ? "granted" : "denied",
        },
        sessions: [...sessions],
        displayStreamSupported,
        appApproval,
        // Never project "ready" from stale persisted facts while the Mac is offline.
        state: anyMissing ? "permission-required" : connected ? "ready" : "unavailable",
      };
    }
    return {
      detail: "Computer use needs the Opensteer desktop app on this Mac.",
      permissions: null,
      sessions: [...sessions],
      displayStreamSupported,
      appApproval,
      state: "unavailable",
    };
  }
  if (entry.operations.length > 0 && entry.operations.every(({ state }) => state === "ready")) {
    const macSession = connected ? entry.macSession : undefined;
    const detail = macSessionProblem(macSession);
    return {
      ...(macSession ? { macSession } : {}),
      detail,
      permissions: { accessibility: "granted", screenRecording: "granted" },
      sessions: [...sessions],
      displayStreamSupported,
      appApproval,
      state: !connected || detail ? "unavailable" : "ready",
    };
  }
  // Each operation names the grant it is missing first, and when only one is
  // missing both name that one — so the set of remedies across the entry, not
  // the absence of a remedy on any single operation, is what says which grant
  // is denied. Reading a missing remedy as "granted" per operation is how both
  // being denied used to read as Accessibility being fine.
  const remedies = new Set(
    entry.operations.flatMap(({ remedy, state }) =>
      state === "permission-required" && remedy !== null ? [remedy] : [],
    ),
  );
  const missing = remedies.has("accessibility") || remedies.has("screen-recording");
  if (!missing) {
    // Something else is wrong with the helper — not a grant anybody can give
    // in System Settings — so there is nothing truthful to say about the two.
    return {
      detail: entry.operations.find(({ state }) => state !== "ready")?.detail ?? null,
      permissions: null,
      sessions: [...sessions],
      displayStreamSupported,
      appApproval,
      state: "unavailable",
    };
  }
  const permissions: ComputerUsePermissions = {
    accessibility: remedies.has("accessibility") ? "denied" : "granted",
    screenRecording: remedies.has("screen-recording") ? "denied" : "granted",
  };
  return {
    detail: entry.operations.find(({ state }) => state === "permission-required")?.detail ?? null,
    permissions,
    sessions: [...sessions],
    displayStreamSupported,
    appApproval,
    state: "permission-required",
  };
}

/** What a Runner's own row says about it: an update waiting on the person, else its connection. */
function runnerStatus(runner: MachineRunnerInput): MachineListSummary["status"] {
  return runner.phoneUpdate === "awaiting-user"
    ? "update-pending"
    : runner.connected
      ? "online"
      : runner.phoneUpdate === "downloading" || runner.phoneUpdate === "installing"
        ? "updating"
        : runner.phoneUpdate === "failed" || runner.updateRequired
          ? "needs-update"
          : "offline";
}

/** What updating a Runner needs, named for the device it serves. */
function runnerUpdateDetail(runner: MachineRunnerInput, name: string): string | null {
  return runner.phoneUpdate
    ? runner.phoneUpdate === "failed"
      ? `Screen control couldn’t update on ${name}. Update over USB to try again.`
      : runner.phoneUpdate === "awaiting-user"
        ? `Tap Update on ${name}.`
        : `Updating screen control on ${name}…`
    : runner.updateRequired
      ? `Update ${runner.updateRequired === "agent-phone-outdated" ? "screen control" : "Opensteer"} on ${name}.`
      : null;
}

/**
 * A device's status from its drivers' (its app, its screen helper, the Mac relaying its screen):
 * an update waiting on the person first, then online when any of them is.
 */
const deviceStatusOrder = ["update-pending", "online", "updating", "needs-update"] as const;
function deviceStatus(
  statuses: readonly (MachineListSummary["status"] | undefined)[],
): MachineListSummary["status"] {
  return deviceStatusOrder.find((status) => statuses.includes(status)) ?? "offline";
}

export function projectMachines(input: MachineProjectionInput): readonly MachineListSummary[] {
  if (input.devices) return projectDeviceMachines(input);
  const machines: MachineListSummary[] = [];

  for (const runner of input.runners) {
    if (runner.revokedAt !== null) continue;
    const personalMain = isPersonalMainRunner(runner, input.deploymentOwnsMainComputer);
    const stakes = machineStakes(runner, input);
    const apps = input.apps.get(runner.id);
    const asleepSince =
      !runner.connected && !runner.phoneUpdate && !runner.updateRequired
        ? isoOrNull(runner.asleepSince ?? null)
        : null;
    const agentsStoppedSince = isoOrNull(runner.agentsStoppedSince ?? null);
    machines.push({
      access: input.access.get(runner.id) ?? null,
      allowedModules: [...runner.allowedModules],
      // The live session belongs to computerUse. Keep generic app status
      // about provider operations and avoid exposing a second presence field.
      apps: apps?.map(({ macSession: _session, ...app }) => app) ?? null,
      ...(asleepSince ? { asleepSince } : {}),
      ...(agentsStoppedSince ? { agentsStoppedSince } : {}),
      // Policy remains visible to the owner while the Mac is offline and has
      // no live app report. Neither map contains another owner's records.
      computerUse: (() => {
        if (runner.deviceProfile === "iphone") return null;
        const visibleFacts =
          runner.ownedByViewer === false && runner.ownerKind === "user"
            ? null
            : (runner.facts ?? null);
        const hasPersistedComputerUseFacts = Boolean(
          visibleFacts?.permissions.accessibility || visibleFacts?.permissions["screen-recording"],
        );
        const projected =
          apps === undefined &&
          !input.computerUsePolicies?.has(runner.id) &&
          !hasPersistedComputerUseFacts
            ? null
            : runner.modules.integrations?.platform === "android"
              ? projectPhoneComputerUse(
                  apps,
                  input.computerUseSessions?.get(runner.id) ?? [],
                  input.computerUseDisplayStreamSupported?.get(runner.id) ?? false,
                )
              : projectComputerUse(
                  apps,
                  input.computerUseSessions?.get(runner.id),
                  input.computerUsePolicies?.get(runner.id),
                  input.computerUseDisplayStreamSupported?.get(runner.id) ?? false,
                  visibleFacts,
                  runner.connected,
                  runner.modules.integrations,
                );
        const views = input.computerViews?.get(runner.id);
        return projected && views
          ? { ...projected, ...views, ownerViews: [...views.ownerViews] }
          : projected;
      })(),
      detail:
        runnerUpdateDetail(runner, runner.name) ?? (personalMain ? "Your agents run here." : null),
      device: runner.device ? { ...runner.device } : null,
      ...(hasReportedDeviceFacts(runner.facts) &&
      !(runner.ownedByViewer === false && runner.ownerKind === "user")
        ? { facts: runner.facts! }
        : {}),
      enrollmentId: runner.enrollmentId,
      expiresAt: null,
      fullDiskAccess:
        runner.ownedByViewer === false && runner.ownerKind === "user"
          ? null
          : fullDiskAccessOf(runner.facts),
      id: runner.id,
      kind: deviceKind({
        main: personalMain,
        allowedModules: runner.allowedModules,
        device: runner.device,
      }),
      lastSeenAt: isoOrNull(runner.lastSeenAt),
      modules: projectModules(runner),
      name: runner.name,
      ownership: runner.ownerKind === "user" ? "mine" : "deployment",
      pinnedThreads: stakes.pinnedThreads,
      // The Home's own browser has nothing that could add it again, so nobody is offered to remove it.
      revocable: !personalMain && !lendsOnlyItsBrowser(runner.allowedModules),
      ...(runner.ephemeral ? { lifecycle: "temporary" as const } : {}),
      ...(runner.signInRequired && !runner.connected ? { signInRequired: true as const } : {}),
      ...(runner.unconfirmed && !runner.connected ? { unconfirmed: true as const } : {}),
      ...(runner.leftBehind && !runner.connected ? { leftBehind: true as const } : {}),
      runtimeVersion: runner.runtimeVersion,
      status: runnerStatus(runner),
    });
  }

  for (const enrollment of input.pendingRunners) {
    machines.push({
      access: null,
      allowedModules: [...enrollment.allowedModules],
      // A computer that has not connected yet reports nothing.
      apps: null,
      computerUse: null,
      detail: null,
      device: enrollment.deviceProfile === "iphone" ? { form: "phone", platform: "ios" } : null,
      enrollmentId: enrollment.id,
      expiresAt: enrollment.expiresAt.toISOString(),
      fullDiskAccess: null,
      id: enrollment.id,
      lastSeenAt: null,
      modules: pendingModules(enrollment.allowedModules),
      name: enrollment.name,
      ownership: enrollment.ownerKind === "user" ? "mine" : "deployment",
      pinnedThreads: 0,
      revocable: false,
      runtimeVersion: null,
      status: "pending",
      ...(enrollment.refused ? { refused: enrollment.refused } : {}),
      // A computer that has not connected yet has reported nothing to compare.
    });
  }

  return machines;
}

/** Whether any connected computer can serve this module right now. */
export function machineModuleIsRoutable(readiness: RunnerModuleReadiness | undefined): boolean {
  return readiness !== undefined && readiness !== "unavailable";
}

/** One view of a phone's assigned Macs for Devices and agent reads. Only the
 * current generation for each Mac can report readiness or standby presence. An Android phone's
 * screen helper is its one direct screen driver: no Mac summaries. */
export function projectDeviceDrivers(
  device: { readonly id: DeviceId; readonly platform: string | null },
  bindings: readonly import("@opensteer/database").DeviceDriverRecord[],
  hub: Pick<
    import("../computer-apps/computer-app-hub.js").ComputerAppHub,
    | "activeScreenRunnerId"
    | "screenDriverLiveState"
    | "screenAttachment"
    | "status"
    | "deviceStatus"
    | "displayStream"
  >,
  byRunner: ReadonlyMap<
    RunnerId,
    {
      readonly name: string;
      readonly connectionGeneration: number | string;
      readonly revokedAt: Date | null;
    }
  >,
  runners: Pick<
    import("@opensteer/orchestration").RunnerRegistry,
    "identityForRunner" | "asleepSince" | "agentsStoppedSince"
  >,
) {
  const self =
    bindings.find((binding) => binding.role === "self" && !binding.detachedAt) ??
    bindings.find((binding) => binding.role === "self");
  const deviceId = device.id;
  const relayed = deviceDriverRouting("screen", device.platform) === "relayed";
  const screens = bindings.filter((binding) => binding.role === "screen");
  const attached = screens.filter((binding) => !binding.detachedAt);
  const active = hub.activeScreenRunnerId?.(deviceId);
  const screenDriver = attached.find((binding) => binding.runnerId === active) ?? attached[0];
  const primary = screenDriver ?? screens.sort((a, b) => b.generation - a.generation)[0];
  const visible = !relayed ? [] : attached.length ? attached : primary ? [primary] : [];
  const screenDrivers = visible
    .sort(
      (a, b) =>
        Number(b.runnerId === active) - Number(a.runnerId === active) ||
        a.generation - b.generation,
    )
    .slice(0, 16)
    .flatMap(({ runnerId, generation, detachedAt }) => {
      const live = hub.screenDriverLiveState?.(deviceId, runnerId, generation);
      if (!live) return [];
      return [
        {
          runnerId,
          runnerName: byRunner.get(runnerId)?.name ?? "Computer",
          generation,
          attached: detachedAt === null,
          active: detachedAt === null && live.active,
          online: live.online,
          transport: live.transport,
          ...(detachedAt === null && live.standbyPresent !== undefined
            ? { standbyPresent: live.standbyPresent }
            : {}),
          ...(live.availability ? { availability: live.availability } : {}),
        },
      ];
    });
  const drivers = [self, primary].flatMap((binding) =>
    binding
      ? [
          {
            role: binding.role,
            runnerId: binding.runnerId,
            generation: binding.generation,
            attached: binding.detachedAt === null,
            runnerName: byRunner.get(binding.runnerId)?.name ?? "Computer",
          },
        ]
      : [],
  );
  const android = device.platform === "android";
  const runner = screenDriver && byRunner.get(screenDriver.runnerId);
  const generation = runner && !runner.revokedAt ? Number(runner.connectionGeneration) : undefined;
  // A reconnect or a new assignment can overtake the inventory read. A phone
  // may still report control or recovery information without a video stream.
  const attachment = screenDriver && hub.screenAttachment(deviceId);
  const connected =
    !!screenDriver &&
    generation !== undefined &&
    !!attachment &&
    attachment.runnerId === screenDriver.runnerId &&
    attachment.generation === screenDriver.generation &&
    attachment.connectionGeneration === generation &&
    runners.identityForRunner(screenDriver.runnerId)?.connectionGeneration === generation;
  const stream = connected ? hub.displayStream(deviceId) : null;
  const live = stream && stream !== "unsupported" ? stream : null;
  const status = connected && !android ? hub.deviceStatus(deviceId) : null;
  return {
    selfRunnerId: self?.detachedAt === null ? self.runnerId : null,
    drivers,
    ...(screenDrivers.length ? { screenDrivers } : {}),
    screenAsleep:
      !!screenDriver &&
      generation !== undefined &&
      runners.asleepSince(screenDriver.runnerId, generation) !== null,
    screenStopped:
      !!screenDriver &&
      generation !== undefined &&
      runners.agentsStoppedSince(screenDriver.runnerId, generation) !== null,
    screenConnected: connected,
    screenStatus:
      status &&
      screenDriver &&
      status.runnerId === screenDriver.runnerId &&
      status.connectionGeneration === generation &&
      status.driverGeneration === screenDriver.generation
        ? status
        : null,
    displayStreamSupported: !!live,
    androidInputSupported: live?.sharedInput === 1 && live.phoneOwnerControl === 1,
    ...(android && connected ? { screenApps: hub.status(deviceId) } : {}),
  };
}

export interface MachineDeviceInput {
  readonly device: Pick<
    import("@opensteer/database").DeviceInventoryRecord,
    "id" | "kind" | "platform" | "form" | "name" | "ownerKind" | "removedAt" | "accessPolicy"
  > & {
    readonly facts?: DeviceFacts | null;
    readonly asleepSince?: Date | null;
  };
  readonly drivers: readonly import("@opensteer/protocol").DeviceDriverView[];
  readonly screenDrivers?: readonly import("@opensteer/protocol").PhoneScreenDriverSummary[];
  readonly selfRunnerId: import("@opensteer/core").RunnerId | null;
  readonly screenStatus: import("@opensteer/protocol").RunnerIntegrationsDeviceStatus | null;
  readonly screenConnected: boolean;
  readonly displayStreamSupported: boolean;
  /** Older Android helpers can stream video without accepting owner input. */
  readonly androidInputSupported?: boolean;
  readonly screenAsleep?: boolean;
  /** The Mac driving this phone's screen had agents stopped by its person. */
  readonly screenStopped?: boolean;
  readonly phoneAccess: "read" | "read-write" | null;
  /**
   * What an Android phone's screen helper reports for the phone (its `android-phone` entry), read
   * by the phone's id. `screenConnected` says whether that helper's stream is attached.
   */
  readonly screenApps?: readonly MachineAppStatus[] | null;
  /** Why this Home lets the device in no more (`deviceRefused`). */
  readonly refused?: string | null;
}

/**
 * Why this Home lets a device in no more: a phone signed in to the Opensteer app by whether that
 * may sign in, everything else by the Runners that speak for it. While one of those may come, so
 * may the device.
 */
export function deviceRefused(
  kind: import("@opensteer/core").DeviceKind,
  drivers: MachineDeviceInput["drivers"],
  refused: { readonly login: string | null; readonly runner: (id: RunnerId) => string | null },
): string | null {
  const attached = drivers.filter((driver) => driver.attached);
  const screens = attached.filter(({ role }) => role === "screen");
  const app = attached.find(
    ({ role, runnerId }) => role === "self" && !screens.some((own) => own.runnerId === runnerId),
  );
  if (kind === "phone" && app) return refused.login;
  const reasons = attached.map(({ runnerId }) => refused.runner(runnerId));
  return reasons.includes(null) ? null : (reasons[0] ?? null);
}

function projectDeviceMachines(input: MachineProjectionInput): readonly MachineListSummary[] {
  const legacy = projectMachines({ ...input, devices: undefined });
  const runners = new Map(input.runners.map((runner) => [runner.id, runner]));
  const result: MachineListSummary[] = [];
  const main = input.devices?.find(({ device }) => device.kind === "home" && !device.removedAt);
  const mainMacName = main?.device.platform === "macos" ? main.device.name : null;
  for (const {
    device,
    drivers,
    screenDrivers,
    selfRunnerId,
    screenStatus,
    screenConnected,
    displayStreamSupported,
    androidInputSupported,
    screenAsleep,
    screenStopped,
    phoneAccess,
    screenApps,
    refused,
  } of input.devices ?? []) {
    if (device.removedAt) continue;
    const self = legacy.find((machine) => machine.id === selfRunnerId);
    const selfAsleep = Boolean(self?.asleepSince);
    // The person stopped agents on this computer itself: nothing it offers is
    // available to an agent until they resume, connected or not.
    const selfStopped = Boolean(self?.agentsStoppedSince);
    const android = device.platform === "android";
    const screenDriver = drivers.find((driver) => driver.role === "screen") ?? null;
    // A Mac relays an iPhone's screen; an Android phone's screen helper drives it directly.
    const screen = android ? null : screenDriver;
    const androidDriver = android && screenDriver?.attached ? screenDriver : null;
    const androidRow = androidDriver
      ? legacy.find((machine) => machine.id === androidDriver.runnerId)
      : undefined;
    const androidRunner = androidDriver ? runners.get(androidDriver.runnerId) : undefined;
    const anyAttachedScreenOnline =
      screenDrivers?.some((driver) => driver.attached && driver.online) ?? screenConnected;
    const orderedScreenDrivers =
      screen && screenDrivers
        ? [...screenDrivers].sort(
            (a, b) =>
              Number(b.active) - Number(a.active) ||
              Number(b.attached) - Number(a.attached) ||
              Number(b.online) - Number(a.online) ||
              a.generation - b.generation,
          )
        : undefined;
    const phone = screen !== null || androidDriver !== null;
    const selected = screen ? "iphone-screen" : "android-phone";
    const phoneComputerUse = projectPhoneComputerUse(
      screen
        ? screenStatus
          ? [{ definitionId: selected, operations: screenStatus.operations }]
          : undefined
        : (screenApps ?? undefined),
      input.computerUseSessions?.get(device.id) ?? [],
      displayStreamSupported,
    );
    const available = (
      ready: boolean,
      reason: import("@opensteer/protocol").DeviceCapabilityReason["kind"],
    ): import("@opensteer/protocol").DeviceAvailability =>
      ready ? { state: "ready", reason: null } : { state: "unavailable", reason: { kind: reason } };
    const offlineReason = selfAsleep ? ("driver-asleep" as const) : ("driver-offline" as const);
    // Android v4 reports pause only in the operation detail.
    const physical = screen
      ? !screen.attached
        ? available(false, "not-connected")
        : screenAsleep
          ? available(false, "driver-asleep")
          : !screenConnected
            ? anyAttachedScreenOnline
              ? available(false, "connecting")
              : available(false, "driver-offline")
            : (screenStatus?.availability ?? available(false, "unreported"))
      : androidRow?.status !== "online"
        ? available(false, androidRow?.asleepSince ? "driver-asleep" : "driver-offline")
        : !screenConnected
          ? available(false, "connecting")
          : phoneComputerUse.state === "ready"
            ? available(true, "driver-offline")
            : available(
                false,
                phoneComputerUse.state === "permission-required"
                  ? "permission-required"
                  : phoneComputerUse.detail?.startsWith("Paused on the phone")
                    ? "paused"
                    : "helper-unavailable",
              );
    const display = !screen
      ? physical.state === "ready" && !displayStreamSupported
        ? { state: "unsupported" as const, reason: { kind: "unsupported" as const } }
        : physical
      : !screen.attached
        ? available(false, "not-connected")
        : screenAsleep
          ? available(false, "driver-asleep")
          : !screenConnected
            ? anyAttachedScreenOnline
              ? available(false, "connecting")
              : available(false, "driver-offline")
            : screenStatus?.ownerViewVersion === 1
              ? available(true, "driver-offline")
              : screenStatus && screenStatus.availability.state === "ready"
                ? available(false, "unsupported")
                : physical;
    const access = deviceAccess(device.accessPolicy);
    const driverStopped = screen ? screenStopped : Boolean(androidRow?.agentsStoppedSince);
    const phoneDisplay: import("@opensteer/protocol").PhoneDisplayView | null = !phone
      ? null
      : {
          definitionId: selected,
          driver: screen ?? androidDriver,
          ...(orderedScreenDrivers?.length ? { drivers: orderedScreenDrivers } : {}),
          control: !access.apps
            ? { state: "disabled", reason: { kind: "access-off" } }
            : !phoneAccess
              ? available(false, "approval-required")
              : driverStopped
                ? available(false, "driver-stopped")
                : physical,
          view: !phoneAccess ? available(false, "approval-required") : display,
          input:
            phoneAccess !== "read-write"
              ? available(false, "approval-required")
              : display.state === "ready" &&
                  (screen ? screenStatus?.inputVersion !== 1 : !androidInputSupported)
                ? available(false, "unsupported")
                : display,
          navigationButtons: screen
            ? (screenStatus?.navigationButtons ?? [])
            : AndroidPhoneNavigationSchema.options.map((id) => ({ id, label: id })),
          actions: screen
            ? (screenStatus?.actions ?? [])
            : [
                "tap",
                "longPress",
                "swipe",
                "drag",
                "type",
                "clear",
                "navigate",
                "launch",
                "scroll",
                "wake",
                "wait",
              ],
          wake: screen ? (screenStatus?.wake ?? false) : true,
          ...(screen && screenStatus?.unlock !== undefined ? { unlock: screenStatus.unlock } : {}),
          lock: screen ? (screenStatus?.lock ?? null) : null,
          setup: screen
            ? {
                location: "driver-mac",
                driverRunnerId: screen.runnerId,
                driverRunnerName: screen.runnerName,
              }
            : { location: "android-usb" },
        };
    result.push({
      ...(self ?? {
        access: input.access.get(device.id) ?? null,
        allowedModules: [],
        apps: null,
        computerUse: null,
        enrollmentId: null,
        expiresAt: null,
        fullDiskAccess: null,
        lastSeenAt: null,
        modules: {},
        pinnedThreads: 0,
        revocable: true,
        runtimeVersion: null,
      }),
      id: device.id,
      kind: device.kind,
      name: device.name,
      device:
        self?.device ??
        (device.platform && device.form ? { platform: device.platform, form: device.form } : null),
      ...(self?.facts
        ? { facts: self.facts }
        : device.facts &&
            (device.facts.reportedAt !== undefined ||
              Object.keys(device.facts.permissions).length > 0 ||
              device.facts.power !== undefined)
          ? { facts: device.facts }
          : {}),
      // Its screen helper's update is the phone's to show.
      detail:
        (androidRunner && runnerUpdateDetail(androidRunner, device.name)) ?? self?.detail ?? null,
      ...(refused ? { refused } : {}),
      status: deviceStatus([
        self?.status,
        androidRow?.status,
        screen && screenConnected ? "online" : undefined,
      ]),
      ownership: device.ownerKind === "user" ? "mine" : "deployment",
      selfRunnerId,
      drivers: [...drivers],
      phoneDisplay,
      capabilities: deviceCapabilities({
        main: device.kind === "home",
        phoneDisplay: phoneDisplay ? { control: phoneDisplay.control, access: phoneAccess } : null,
        policy: device.accessPolicy,
        modules: Object.fromEntries(
          (["agents", "browser", "integrations", "shell"] as const).flatMap((module) => {
            const summary = self?.modules[module];
            return summary ? [[module, { ready: summary.readiness === "ready" }]] : [];
          }),
        ),
        unavailable: !self
          ? null
          : selfStopped
            ? "driver-stopped"
            : self.status !== "online"
              ? offlineReason
              : null,
        iphoneScreen:
          device.kind !== "phone" || device.platform !== "ios"
            ? null
            : screen?.attached
              ? {
                  through: screen.runnerName,
                  transport:
                    orderedScreenDrivers?.find((driver) => driver.runnerId === screen.runnerId)
                      ?.transport ?? null,
                }
              : { into: mainMacName },
      }),
      ...(phone
        ? {
            apps: screen
              ? (() => {
                  const own = self?.apps?.filter((app) => app.definitionId !== selected) ?? [];
                  const combined = [
                    ...own,
                    ...(screenStatus
                      ? [{ definitionId: selected, operations: screenStatus.operations }]
                      : []),
                  ];
                  return combined.length > 0 ? combined : null;
                })()
              : screenApps
                ? [...screenApps]
                : null,
            computerUse: {
              ...phoneComputerUse,
              ownerViews: [...(input.computerViews?.get(device.id)?.ownerViews ?? [])],
            },
          }
        : {}),
    });
  }
  // An Android screen enrollment becomes the screen of a phone, and one of the Home's own services
  // (messaging) stays one: neither becomes a device (`upsertSelfDeviceInTransaction`). The main
  // computer comes back as the device it is, when a new enrollment lets it in again.
  const noDevice = new Set(
    input.pendingRunners.flatMap(({ allowedModules, deviceProfile, id, ownerKind }) =>
      deviceProfile === "android-screen" ||
      (ownerKind === "deployment" && (main !== undefined || !allowedModules.includes("agents")))
        ? [id]
        : [],
    ),
  );
  return [
    ...result,
    ...legacy.filter((machine) => machine.status === "pending" && !noDevice.has(machine.id)),
  ];
}
