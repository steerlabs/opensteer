import type { WorkspaceFor } from "../../identity/managed-workspace.js";
import { ownerProfileView } from "../../administration/owner-profile.js";
import { DefaultsReadOutputSchema } from "@opensteer/agent-tools/outputs";
import { projectDeviceDrivers, projectMachines } from "../../runtime/machines.js";
import {
  activeSelfDevices,
  allowedLevel,
  readDeviceRulebook,
  readPersonalSettings,
  deviceAccessStates,
  deviceSwitchAdmits,
  shownDeviceThings,
  type PersonalEnvironmentRecord,
} from "@opensteer/database";
import { lentNow, lentPhoneDisplay } from "../lent-now.js";
import type { z } from "zod";
import {
  defaultIdleCompactionPolicy,
  defaultUsageLimitRecoveryPolicy,
  OpensteerError,
  agentGrantAllows,
  type DeviceId,
  formatReferenceLink,
  hasReportedDeviceFacts,
  isPersonsChoice,
  DeviceIdSchema,
  type ExecutionPreferencesViewSchema,
} from "@opensteer/core";
import { androidPhoneDefinitionId, iphoneScreenDefinitionId } from "@opensteer/core";
import { runnerMaxAsleepDurationMs } from "@opensteer/orchestration";
import { deviceAccess, RunnerModuleNameSchema } from "@opensteer/protocol";
import { AdministrationService } from "../../administration/administration-service.js";
import { callerLineage, type AgentCaller } from "../agent-caller.js";
import { computerIds } from "../computer-ids.js";
import { environmentsTakingTasks } from "../computers-taking-tasks.js";
import type { ToolCall, AgentToolHandlers } from "./types.js";

type AdministrationToolName = "computer_list" | "browser_profile_list";
export type AdministrationHandlers = Pick<AgentToolHandlers, AdministrationToolName>;

export class AdministrationToolHandlers {
  readonly service: AdministrationService;
  readonly #workspaceFor: WorkspaceFor | undefined;
  constructor(service: AdministrationService, workspaceFor?: WorkspaceFor) {
    this.#workspaceFor = workspaceFor;
    this.service = service;
  }
  /** What the caller's connection lineage is lent now, read once for the call. */
  #lent(caller: AgentCaller) {
    const database = this.service.dependencies.store.database;
    return lentNow(caller, (owner, grant) => shownDeviceThings(database, owner, grant));
  }
  /** Home preferences and new-task defaults visible in opensteer_state settings. */
  async settingsView(caller: AgentCaller) {
    const store = this.service.dependencies.store;
    await this.service.actor(caller);
    const [{ executionPreferences, settings, quietTaskDays, taskGroups }, owner] =
      await Promise.all([
        readPersonalSettings(store.database, caller.userId),
        store.ownerProfile.read(),
      ]);
    return DefaultsReadOutputSchema.parse({
      ...defaultsView(executionPreferences),
      ownerName: owner?.name ?? null,
      ownerNameVersion: owner ? ownerProfileView(owner).version : null,
      quietTaskDays,
      taskGroups,
      usageLimitRecovery: settings?.usageLimitRecovery ?? defaultUsageLimitRecoveryPolicy,
      aiSetup: settings?.aiSetup ?? null,
      idleCompactionPolicy: settings?.idleCompactionPolicy ?? defaultIdleCompactionPolicy,
    });
  }
  /**
   * Whether a new task can start on each of the person's computers for this caller, by its id:
   * the rule `computerId` is answered by (`environmentsTakingTasks`).
   */
  async takesTasks(
    caller: AgentCaller,
    environments?: readonly PersonalEnvironmentRecord[],
  ): Promise<(computerId: string) => boolean> {
    const { store, runners } = this.service.dependencies;
    const all = environments ?? (await store.listEnvironmentsForUser(caller.userId));
    const taking = await environmentsTakingTasks(
      store.database,
      caller,
      all,
      ({ runnerId }) =>
        runnerId !== null &&
        (runners.isRunnerConnected(runnerId) || runners.wakesForWork(runnerId)),
    );
    const computers = new Set(
      all.flatMap(({ id, runnerId }) => (runnerId && taking.has(id) ? [runnerId as string] : [])),
    );
    return (computerId) => computers.has(computerId);
  }
  async computer_list({ caller, input }: ToolCall<"computer_list">) {
    const { store, runners } = this.service.dependencies;
    await this.service.actor(caller);
    const after = input.cursor === undefined ? undefined : DeviceIdSchema.safeParse(input.cursor);
    if (after && !after.success)
      throw new OpensteerError({
        code: "bad_request",
        message: "cursor is not from computer_list. Start again without it.",
      });
    const [page, drivers, computers, rules] = await Promise.all([
      store.listDevices({
        ...(after?.data ? { after: after.data } : {}),
        ownerId: caller.userId,
        includeDeployment: true,
        limit: 100,
      }),
      store.listDeviceDrivers({ includeDetached: true }),
      computerIds(store, caller.userId),
      readDeviceRulebook(store.database, caller.userId),
    ]);
    // A selected grant sees only the Devices of what the one rule lends it now, scoped before
    // anything is projected: a thing refused, or an app whose signer changed, names no Device.
    const lent = await this.#lent(caller);
    const selectedLent = lent?.grant.scope === "selected" ? lent : null;
    const grantedDevices = selectedLent ? selectedLent.deviceIds : null;
    const grantedPhones = new Set(
      (selectedLent?.things ?? []).flatMap(({ deviceId, thing }) =>
        thing === "screen" ? [deviceId] : [],
      ),
    );
    let scoped = page;
    if (grantedDevices) {
      const devices: (typeof page.devices)[number][] = [];
      let cursor: DeviceId | undefined;
      for (;;) {
        const next = await store.listDevices({
          ...(cursor ? { after: cursor } : {}),
          ownerId: caller.userId,
          includeDeployment: true,
          limit: 100,
        });
        devices.push(...next.devices.filter((device) => grantedDevices.has(device.id)));
        if (!next.nextCursor) break;
        cursor = DeviceIdSchema.parse(next.nextCursor);
      }
      scoped = { ...page, devices, nextCursor: null };
    }
    const workspace = !grantedDevices && (await this.#workspaceFor?.(caller.userId));
    const pageDeviceIds = new Set(scoped.devices.map((device) => device.id));
    const runnerIds = [
      ...new Set(
        drivers
          .filter((driver) => pageDeviceIds.has(driver.deviceId))
          .map((driver) => driver.runnerId),
      ),
    ];
    const runnerPages = [];
    for (let offset = 0; offset < runnerIds.length; offset += 100) {
      runnerPages.push(
        await store.listRunners({
          ids: runnerIds.slice(offset, offset + 100),
          ownerId: caller.userId,
          includeDeployment: true,
          includeOtherOwners: false,
          limit: 100,
        }),
      );
    }
    const pageRunners = runnerPages.flatMap((page) => page.runners);
    const byRunner = new Map(pageRunners.map((runner) => [runner.id, runner]));
    const hub = this.service.dependencies.computerApps;
    const taking = await this.takesTasks(caller, computers.environments);
    const summaries = projectMachines({
      deploymentOwnsMainComputer: true,
      pendingRunners: [],
      access: new Map(),
      apps: new Map(scoped.devices.map((device) => [device.id, hub.status(device.id) ?? []])),
      threadsByEnvironment: new Map(),
      runners: pageRunners.map((runner) => ({
        ...runner,
        asleepSince: runner.revokedAt
          ? null
          : (runners.asleepSince(runner.id, runner.connectionGeneration) ??
            (!runners.isRunnerConnected(runner.id) &&
            runner.asleepSince &&
            Date.now() - runner.asleepSince.getTime() < runnerMaxAsleepDurationMs
              ? runner.asleepSince
              : null)),
        agentsStoppedSince: runner.revokedAt
          ? null
          : runners.agentsStoppedSince(runner.id, runner.connectionGeneration),
        facts: runner.facts ?? null,
        modules: runner.moduleDescriptors,
        ownerName: null,
        connected: runners.isRunnerConnected(runner.id),
        readiness: new Map(
          RunnerModuleNameSchema.options.flatMap((module) => {
            const readiness = runners.moduleReadiness(runner.id, module);
            return readiness === undefined
              ? []
              : [[module, { readiness, checkedAt: null, detail: null }] as const];
          }),
        ),
        runtimeVersion: null,
        ownedByViewer: true,
      })),
      devices: scoped.devices.map((device) => {
        const deviceBindings = drivers.filter((binding) => binding.deviceId === device.id);
        const { screenDriver, view } = projectDeviceDrivers(
          device,
          deviceBindings,
          hub,
          (id) => byRunner.get(id)?.name,
        );
        const screenRunner = screenDriver && byRunner.get(screenDriver.runnerId);
        const android = device.platform === "android";
        return {
          device,
          ...view,
          screenAsleep:
            !!screenRunner &&
            !screenRunner.revokedAt &&
            runners.asleepSince(screenRunner.id, screenRunner.connectionGeneration) !== null,
          screenStopped:
            !!screenRunner &&
            !screenRunner.revokedAt &&
            runners.agentsStoppedSince(screenRunner.id) !== null,
          screenConnected: android
            ? hub.attached(device.id, androidPhoneDefinitionId)
            : !!screenRunner &&
              !screenRunner.revokedAt &&
              runners.identityForRunner(screenRunner.id)?.connectionGeneration ===
                screenRunner.connectionGeneration &&
              hub.attached(device.id, iphoneScreenDefinitionId),
          screenStatus: hub.deviceStatus(device.id),
          ...(android ? { screenApps: hub.status(device.id) } : {}),
          phoneAccess: allowedLevel(rules.thing(device.id, "screen")),
        };
      }),
    });
    return {
      nextCursor: scoped.nextCursor,
      computers: await Promise.all(
        scoped.devices.map(async (device) => {
          const self = drivers.find(
            (driver) =>
              driver.deviceId === device.id && driver.role === "self" && !driver.detachedAt,
          );
          const runner = self ? byRunner.get(self.runnerId) : undefined;
          const environmentId = self ? computers.environmentId(self.runnerId) : undefined;
          const summary = summaries.find((row) => row.id === device.id);
          const access = runner
            ? deviceAccessStates(
                device.accessPolicy,
                runner.allowedModules,
                runner.moduleDescriptors,
                device.kind === "home",
              )
            : {
                browser: "unsupported" as const,
                files: "unsupported" as const,
                apps: deviceAccess(device.accessPolicy).apps
                  ? ("enabled" as const)
                  : ("disabled" as const),
                agents: "unsupported" as const,
              };
          // A selected grant learns only that a granted Device exists and whether it is
          // reachable: nothing of its other apps, drivers, switches, shells or capabilities.
          if (grantedDevices) {
            // "Let agents use" off, read as every tool's admission reads it: the device is still
            // listed, so the agent can say the person may turn it on, but it is named and said to
            // be off, with nothing it reports now (memory, load, power, running tasks, screen).
            const agentsMayUse = deviceSwitchAdmits(device.accessPolicy, "use");
            const display =
              agentsMayUse && grantedPhones.has(device.id) ? summary?.phoneDisplay : null;
            const phoneDisplay =
              display &&
              lentPhoneDisplay(display, (runnerId) =>
                drivers.some(
                  (binding) =>
                    binding.runnerId === runnerId &&
                    binding.role === "self" &&
                    binding.detachedAt === null &&
                    grantedDevices.has(binding.deviceId),
                ),
              );
            const holdsDevice =
              agentsMayUse &&
              self !== undefined &&
              selectedLent !== null &&
              agentGrantAllows(selectedLent.grant, { kind: "shell", deviceId: device.id }, "read");
            const live = holdsDevice ? runners.liveMachineFacts?.(self.runnerId) : undefined;
            // Said only of a device the grant holds whole, where `computerId` may name it.
            const canRunTasks = holdsDevice && taking(self.runnerId);
            // What it withholds is left out, not filled in: an absent field is "not shown to
            // you", never "unsupported" or "none".
            return {
              computerId: device.id,
              name: device.name,
              kind: device.kind,
              visibility: "limited" as const,
              agentsMayUse,
              online: summary?.status === "online",
              asleep: Boolean(summary?.asleepSince),
              ...(live ? { live } : {}),
              canRunTasks,
              ...(phoneDisplay ? { phoneDisplay } : {}),
              revoked: device.removedAt !== null,
            };
          }
          const live = self ? runners.liveMachineFacts?.(self.runnerId) : undefined;
          return {
            computerId: device.id,
            ...(self ? { link: formatReferenceLink(self.runnerId, device.name) } : {}),
            name: device.name,
            kind: device.kind,
            selfRunnerId: self?.runnerId ?? null,
            drivers: drivers
              .filter((driver) => driver.deviceId === device.id)
              .map((driver) => ({
                role: driver.role,
                runnerId: driver.runnerId,
                generation: driver.generation,
                attached: driver.detachedAt === null,
                runnerName: byRunner.get(driver.runnerId)?.name ?? "Computer",
              })),
            online: summary?.status === "online",
            asleep: Boolean(summary?.asleepSince),
            ...(summary?.asleepSince ? { asleepSince: summary.asleepSince } : {}),
            ...(workspace && workspace.runnerId === self?.runnerId && summary?.status === "offline"
              ? { workspaceReturn: workspace.workspaceReturn }
              : {}),
            ...(hasReportedDeviceFacts(device.facts) ? { facts: device.facts } : {}),
            ...(live ? { live } : {}),
            hosting: environmentId !== undefined,
            canRunTasks: self !== undefined && taking(self.runnerId),
            // Exists only while it is connected: the Home removes it once it has been gone a while.
            ...(runner?.ephemeral ? { temporary: true as const } : {}),
            capabilities: runner?.capabilities ?? [],
            deviceCapabilities: summary?.capabilities,
            ...(summary?.phoneDisplay ? { phoneDisplay: summary.phoneDisplay } : {}),
            revoked: device.removedAt !== null,
            access,
            sessions:
              self && !grantedDevices ? await store.listActiveShellSessions(self.runnerId) : [],
          };
        }),
      ),
    };
  }
  async browser_profile_list({ caller }: ToolCall<"browser_profile_list">) {
    await this.service.actor(caller);
    const { browser, browserSources, store } = this.service.dependencies;
    const grant = callerLineage(caller)?.grant;
    const selected = grant?.scope === "selected" ? grant : null;
    const [allProfiles, sources, lent] = await Promise.all([
      browser.listAgentProfiles(caller.userId),
      selected ? null : browserSources.listState({ ownerId: caller.userId }),
      selected ? this.#lent(caller) : null,
    ]);
    // A profile's home is named only on a Device of what the one rule lends a selected grant now.
    const grantedDevices = selected ? (lent?.deviceIds ?? new Set<string>()) : null;
    const profiles = selected
      ? allProfiles.filter((profile) =>
          agentGrantAllows(selected, { kind: "browser-profile", profileId: profile.id }, "read"),
        )
      : allProfiles;
    // A browser may be online for the person and switched off for agents. Read the
    // computers behind the granted profiles together, including their current switches.
    const runnerIds = profiles.flatMap(({ home }) => (home ? [home.runnerId] : []));
    const devices = runnerIds.length
      ? await activeSelfDevices(store.database)
          .select(["deviceDrivers.runnerId", "devices.id", "devices.accessPolicy"])
          .where("deviceDrivers.runnerId", "in", runnerIds)
          .execute()
      : [];
    const byRunner = new Map(devices.map((device) => [device.runnerId, device]));
    return {
      profiles: profiles.map(({ home, ...profile }) => {
        const device = home && byRunner.get(home.runnerId);
        const visible = device && (!grantedDevices || grantedDevices.has(device.id));
        return {
          ...profile,
          home: home && {
            reachable: home.reachable && deviceSwitchAdmits(device?.accessPolicy, "browser"),
            ...(visible ? { computerId: device.id, name: home.name } : {}),
          },
        };
      }),
      sites: sources?.sites ?? [],
    };
  }
}
function defaultsView(preferences: z.output<typeof ExecutionPreferencesViewSchema>) {
  const latest = preferences.history.find(isPersonsChoice);
  return {
    ...(preferences.allowedModels ? { allowedModels: preferences.allowedModels } : {}),
    accessMode: preferences.accessMode,
    selection: latest
      ? {
          aiAccountId: latest.harnessInstanceId,
          model: {
            modelId: latest.modelSelection.modelId,
            providerId: latest.modelSelection.providerId,
            options: latest.modelSelection.options,
          },
        }
      : null,
  };
}
export function administrationToolHandlers(
  admin: AdministrationToolHandlers,
): AdministrationHandlers {
  return {
    computer_list: (c) => admin.computer_list(c),
    browser_profile_list: (c) => admin.browser_profile_list(c),
  };
}
