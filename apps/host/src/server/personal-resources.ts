import {
  availableIncluded,
  includedProfile,
  withoutFreeModels,
  type Policy,
} from "../agents/included-ai.js";
import {
  includedAiProvider,
  accountRefusal,
  BrowserProfileIdSchema,
  EnvironmentIdSchema,
  HarnessInstanceIdSchema,
  RunnerIdSchema,
  driverSupportsVoice,
  excludedBackgroundAccounts,
  runnerAgentToolsFailure,
  planSignInIsOff,
  planSignInOff,
  type UserId,
} from "@opensteer/core";
import {
  agentAccessNotices,
  personalSignInCopies,
  readPersonalSettings,
  isEligibleBrowserRunner,
  readBrowserHomeResourcePage,
  OpensteerStore,
  readHarnessCatalogModelPage,
  readMachineResourceKeys,
  voiceHistories,
  wholeCompanyOf,
} from "@opensteer/database";
import type { PersonalMutationTransaction } from "@opensteer/database/personal-mutation";
import { authorizedSyncState, withPersonalSyncRead } from "@opensteer/database/personal-sync-store";
import {
  automaticEngineUpdatesCapability,
  driverWithinCeiling,
  maxExtraHarnessModels,
  maxHarnessModelsPerCatalog,
  type MachineListSummary,
  type RunnerHarnessDriver,
} from "@opensteer/protocol";
import {
  pluginChangeResources,
  PersonalResourceDetailSchema,
  type PersonalResourceKind,
} from "@opensteer/protocol/resources";
import { z } from "zod";
import { harnessView } from "../administration/authority.js";
import { automaticallyEligible } from "../agents/new-task-selection.js";
import type { HostServerDependencies } from "../server.js";
import { TabInventory } from "../tabs/tab-inventory.js";
import {
  modelListPage,
  readResourceCursor,
  resourceConflict,
  resourcePage,
  resourcePageMaxRows,
  type ResourceData,
  type ResourceInput,
} from "./resource-page.js";

type DetailEnvironment = Extract<ResourceData, { kind: "environment" }>["environments"][number];

// The Account sends a policy only for the guest's main environment. That classification
// survives a wait for the Runner, a key-only preview and the end of included AI.
export function guestComputerFields(policy: Policy, managedWorkspace: boolean) {
  return policy === undefined
    ? {}
    : {
        guestComputer: true as const,
        ...(managedWorkspace && policy.ownKeyOnly ? { ownKeyOnly: true as const } : {}),
      };
}

type MachinePage = {
  readonly tx: PersonalMutationTransaction;
  readonly deviceIds: readonly string[];
  readonly pendingIds: readonly string[];
  readonly asOf: Date;
};
const catalogKey = z.tuple([
  EnvironmentIdSchema,
  HarnessInstanceIdSchema,
  z
    .int()
    .positive()
    .max(maxHarnessModelsPerCatalog + maxExtraHarnessModels),
]);
export class PersonalResources {
  readonly #dependencies: HostServerDependencies;
  readonly #tabs: TabInventory;

  readonly #machines: (
    ownerId: UserId,
    page: MachinePage,
  ) => Promise<readonly MachineListSummary[]>;

  constructor(
    dependencies: HostServerDependencies,
    machines: (ownerId: UserId, page: MachinePage) => Promise<readonly MachineListSummary[]>,
  ) {
    this.#dependencies = dependencies;
    this.#machines = machines;
    this.#tabs = new TabInventory(dependencies);
  }

  authorize(tx: PersonalMutationTransaction, viewerId: UserId) {
    return authorizedSyncState(tx, viewerId);
  }

  revisions(kinds: readonly PersonalResourceKind[]) {
    return this.#dependencies.resourceRevisions.read(kinds);
  }

  #browserAvailable(tx: PersonalMutationTransaction, ownerId: UserId) {
    return this.#dependencies.browser
      .resourcePlacements()
      .filter(({ available }) => available)
      .reduce<Promise<boolean>>(
        async (found, { runnerId }) =>
          (await found) || isEligibleBrowserRunner(tx, ownerId, runnerId),
        Promise.resolve(false),
      );
  }

  async detail(ownerId: UserId, input: ResourceInput) {
    const { kind } = input;
    if (kind === "tab" || kind === "tab-layout")
      return this.#tabs.detail(ownerId, { ...input, kind });
    // Taken before the read opens, so the data is never older than the revision it reports.
    const revision = this.#dependencies.resourceRevisions.get(kind);
    return withPersonalSyncRead(this.#dependencies.store.database, async (tx) => {
      await authorizedSyncState(tx, ownerId);
      const cursor = readResourceCursor(ownerId, input);
      if (cursor && cursor.revision !== revision) return resourceConflict();
      const after = cursor?.after;
      const afterId = after ? { after } : {};
      const targetId = input.id ? { id: input.id } : {};
      if (kind === "plugin-engine")
        return PersonalResourceDetailSchema.parse({
          revision,
          data: {
            kind,
            engine: this.#dependencies.plugins?.engineState() ?? { status: "idle" },
          },
          next: null,
        });
      // Revision-only kinds: a reader learns that something changed and rereads its own view.
      if (pluginChangeResources.some((plugin) => plugin === kind))
        return PersonalResourceDetailSchema.parse({
          revision,
          data: { kind },
          next: null,
        });
      const store = new OpensteerStore(tx);
      const page = <Row extends { id: string }>(
        rows: readonly Row[],
        dataFor: (selected: Row[], complete: boolean) => ResourceData,
        limits?: { readonly maxRows: number; readonly maxBytes: number },
      ) => resourcePage(ownerId, input, revision, rows, dataFor, limits);
      if (kind === "machine") {
        const asOf = new Date();
        const includeFirstPageMeta = !after && !input.id;
        const [rows, notices, accessNotices, removedDevices] = await Promise.all([
          readMachineResourceKeys(tx, ownerId, {
            ...afterId,
            ...targetId,
            asOf,
            limit: resourcePageMaxRows + 1,
          }),
          includeFirstPageMeta
            ? store.listDeviceConnectedNotices(ownerId, asOf)
            : Promise.resolve(undefined),
          includeFirstPageMeta
            ? agentAccessNotices(tx, ownerId, asOf)
                .orderBy("agentAccessNotices.occurredAt", "desc")
                .orderBy("agentAccessNotices.id")
                .limit(100)
                .execute()
            : Promise.resolve(undefined),
          includeFirstPageMeta
            ? store.listRemovedDevices({ ownerId, includeDeployment: true })
            : Promise.resolve(undefined),
        ]);
        const candidates = rows.slice(0, resourcePageMaxRows);
        const values = await this.#machines(ownerId, {
          tx,
          asOf,
          deviceIds: candidates.filter(({ source }) => source === "device").map(({ id }) => id),
          pendingIds: candidates.filter(({ source }) => source === "pending").map(({ id }) => id),
        });
        const byId = new Map(values.map((machine) => [machine.id, machine]));
        return page(rows, (selected) => ({
          kind,
          // The placed-task count is read only by `machines.list`; nothing here could keep it true.
          machines: selected.flatMap(({ id }) => {
            const machine = byId.get(id);
            if (!machine) return [];
            const { pinnedThreads: _placed, ...held } = machine;
            return [this.#dependencies.browser?.hosted?.exits?.project(held) ?? held];
          }),
          ...(notices !== undefined
            ? {
                notices: notices.map((notice) => ({
                  deviceId: notice.deviceId,
                  name: notice.name,
                  connectedAt: notice.connectedAt.toISOString(),
                })),
              }
            : {}),
          ...(accessNotices
            ? {
                agentAccessNotices: accessNotices.map((row) => ({
                  ...row,
                  occurredAt: row.occurredAt.toISOString(),
                })),
              }
            : {}),
          ...(removedDevices !== undefined
            ? {
                removedDevices: removedDevices.map((device) => ({
                  id: device.id,
                  name: device.name,
                  runnerId: device.runnerId,
                  environmentIds: [...device.environmentIds],
                  removedAt: device.removedAt.toISOString(),
                })),
              }
            : {}),
        }));
      }
      if (kind === "browser-home" || kind === "browser-placement") {
        const rows = await readBrowserHomeResourcePage(tx, ownerId, {
          ...(after ? { after: RunnerIdSchema.parse(after) } : {}),
          ...(input.id ? { id: RunnerIdSchema.parse(input.id) } : {}),
          limit: resourcePageMaxRows + 1,
        });
        if (kind === "browser-home")
          return page(rows, (selected) => ({
            kind,
            homes: selected
              .filter((home) => !this.#dependencies.browser.profileHomeRefusal(home))
              .map(({ id }) => id),
          }));
        const ids = rows.slice(0, resourcePageMaxRows).map(({ id }) => id);
        const placements = this.#dependencies.browser.resourcePlacements(ids);

        const byId = new Map(placements.map((placement) => [placement.runnerId, placement]));
        return page(rows, (selected) => {
          const hosted = this.#dependencies.browser.hosted;
          const exit =
            hosted?.exits?.view && selected.some((s) => hosted.runs(s.id))
              ? hosted.exits.view
              : undefined;
          return {
            kind,
            ...(exit ? { exit } : {}),
            placements: selected.flatMap(({ id }) => {
              const placement = byId.get(id);
              return placement ? [placement] : [];
            }),
          };
        });
      }
      if (kind === "harness-catalog") {
        // A retry keeps the app’s last complete inventory until the Account answers.
        // Never install a partial list or offer free models to an unclassified computer.
        if (this.#dependencies.aiCatalogPending?.(input.id)) return resourceConflict();
        const models = await readHarnessCatalogModelPage(tx, ownerId, {
          ...(input.id ? { environmentId: EnvironmentIdSchema.parse(input.id) } : {}),
          ...(after ? { after: catalogKey.parse(JSON.parse(after)) } : {}),
          accounts: modelListPage.maxAccounts,
          limit: modelListPage.maxRows + 1,
        });
        // The page ends before the first account past its limit, whose rows say that more follow.
        const accounts = [...new Set(models.map((row) => row.harnessInstanceId))].slice(
          0,
          modelListPage.maxAccounts,
        );
        const past = models.findIndex((row) => !accounts.includes(row.harnessInstanceId));
        const ids = [...new Set(models.map(({ environmentId }) => environmentId))];
        const environments = await this.#environments(store, ownerId, { ids, limit: ids.length });
        // One engine can sign in to several makers: which one, its source says.
        const sources = new Map(
          accounts.length && environments.some(({ aiPlansOff }) => aiPlansOff)
            ? (
                await tx
                  .selectFrom("harnessInstances")
                  .select(["id", "sourceId"])
                  .where("id", "in", accounts)
                  .execute()
              ).map((row) => [row.id, row.sourceId] as const)
            : [],
        );
        return page(
          models.map((row) => ({
            ...row,
            id: JSON.stringify([row.environmentId, row.harnessInstanceId, row.ordinal]),
          })),
          (rows) => {
            const catalogs = new Map<string, DetailEnvironment["harnessCatalogs"]>();
            for (const row of rows) {
              const list = catalogs.get(row.environmentId) ?? [];
              const previous = list.at(-1);
              if (
                previous?.harnessInstanceId === row.harnessInstanceId &&
                "models" in previous &&
                "models" in row.catalog
              ) {
                previous.models.push(...row.catalog.models);
              } else {
                const catalog = {
                  ...row.catalog,
                  capturedAt: row.capturedAt.toISOString(),
                  ...(row.lastReadyAt ? { lastReadyAt: row.lastReadyAt.toISOString() } : {}),
                  ...(row.retained && row.catalog.status === "ready" ? { retained: true } : {}),
                };
                list.push(
                  "models" in catalog ? { ...catalog, models: [...catalog.models] } : catalog,
                );
              }
              catalogs.set(row.environmentId, list);
            }
            return {
              kind,
              environments: environments.flatMap((environment) => {
                const harnessCatalogs = catalogs
                  .get(environment.id)
                  ?.flatMap((catalog): DetailEnvironment["harnessCatalogs"][number][] => {
                    if (catalog.status !== "ready") return [catalog];
                    const policy = this.#dependencies.includedPolicy?.(environment.id);
                    // A saved page can predate the lease that disallows free models.
                    const shown = policy ? withoutFreeModels(catalog) : catalog;
                    if (shown.status !== "ready") return [];
                    const models = shown.models.filter(
                      (m) => m.providerId !== includedAiProvider || availableIncluded(policy),
                    );
                    return models.length ? [{ ...shown, models }] : [];
                  })
                  .map((catalog) =>
                    withoutPlanSignIns(
                      catalog,
                      environment.aiPlansOff,
                      sources.get(catalog.harnessInstanceId) ?? null,
                    ),
                  );
                return harnessCatalogs ? [{ ...environment, harnessCatalogs }] : [];
              }),
            };
          },
          past < 0 ? modelListPage : { ...modelListPage, maxRows: past },
        );
      }
      if (
        kind === "settings" ||
        kind === "identity" ||
        kind === "owner-profile" ||
        kind === "browser-availability"
      ) {
        return PersonalResourceDetailSchema.parse({
          revision,
          data: await this.#compactDetail(tx, ownerId, kind),
          next: null,
        });
      }
      if (kind === "browser-profile") {
        let query = tx
          .selectFrom("browserProfiles as profile")
          .leftJoin("browserProfileDeletions as deletion", (join) =>
            join
              .onRef("deletion.profileId", "=", "profile.id")
              .on("deletion.state", "in", ["pending-computer", "pending-restart"]),
          )
          .select([
            "profile.id",
            "profile.name",
            "profile.homeRunnerId",
            "profile.purpose",
            "profile.madeForConnectionId",
            "profile.keptFromAgents",
            "profile.archivedAt",
            "deletion.runnerId as computerId",
            "deletion.state as deletionState",
          ])
          .where("profile.ownerId", "=", ownerId)
          .where((eb) =>
            eb.or([eb("profile.archivedAt", "is", null), eb("deletion.profileId", "is not", null)]),
          )
          .orderBy("profile.id")
          .limit(101);
        if (after) query = query.where("profile.id", ">", BrowserProfileIdSchema.parse(after));
        if (input.id)
          query = query.where("profile.id", "=", BrowserProfileIdSchema.parse(input.id));
        const profiles = await query.execute();
        const copies = await personalSignInCopies(
          tx,
          ownerId,
          profiles
            .filter((row) => !row.archivedAt && row.purpose !== "engine-sign-in")
            .map((row) => row.id),
        );
        return page(profiles, (selected) => ({
          kind: "browser-profile",
          ...(copies.length
            ? { signInCopies: copies.filter((copy) => selected.some((row) => row.id === copy.to)) }
            : {}),
          profiles: selected.flatMap((row) =>
            row.archivedAt ? [] : [this.#dependencies.browser.publicProfile(row, true)],
          ),
          deletions: selected.flatMap(({ id, computerId, deletionState }) =>
            computerId &&
            (deletionState === "pending-computer" || deletionState === "pending-restart")
              ? [{ profileId: id, computerId, state: deletionState }]
              : [],
          ),
        }));
      }
      if (kind === "harness") {
        const [rows, models] = await Promise.all([
          store.listAgentHarnessInstancesForUser(ownerId, {
            includeDisabled: true,
            limit: 101,
            ...(after ? { afterId: HarnessInstanceIdSchema.parse(after) } : {}),
            ...(input.id ? { id: HarnessInstanceIdSchema.parse(input.id) } : {}),
          }),
          store.getAgentHomeSettings(ownerId),
        ]);
        const excluded = excludedBackgroundAccounts(models.settings);
        const company = wholeCompanyOf(tx);
        return page(
          rows.map((harness) => {
            const refused = accountRefusal(company.account(harness.providedBy), company.policy);
            return {
              ...harnessView(harness),
              ...(includedProfile(harness.config)
                ? {
                    includedAi:
                      this.#dependencies.includedAccount?.(harness.environmentId) ??
                      ("managed" as const),
                  }
                : {}),
              ...(refused === null ? {} : { refused }),
              ...(harness.reportedSignedOut ? { reportedSignedOut: true } : {}),
              ...(harness.wasSignedInAs ? { wasSignedInAs: harness.wasSignedInAs } : {}),
              automaticEligible: automaticallyEligible(harness, excluded),
            };
          }),
          (harnesses) => ({ kind: "harness", harnesses }),
        );
      }
      const environments = await this.#environments(store, ownerId, {
        ...(after ? { afterId: EnvironmentIdSchema.parse(after) } : {}),
        ...(input.id ? { id: EnvironmentIdSchema.parse(input.id) } : {}),
        limit: resourcePageMaxRows + 1,
      });
      return page(environments, (rows) => ({ kind, environments: rows }));
    });
  }
  async #environments(
    store: OpensteerStore,
    ownerId: UserId,
    {
      limit,
      ...options
    }: { limit: number } & NonNullable<Parameters<OpensteerStore["listEnvironmentsForUser"]>[2]>,
  ): Promise<DetailEnvironment[]> {
    const rows = await store.listEnvironmentsForUser(ownerId, limit, options);
    const workspace = this.#dependencies.managedWorkspace;
    const aiPlansOff = this.#dependencies.aiPlansOff?.() ?? [];
    const identity =
      // A personal Linux main may be the only row, including a read by id.
      workspace && rows.some((row) => row.kind === "main" || row.kind === "local")
        ? await workspace.identify(store.database, ownerId, true)
        : undefined;
    return rows.map(({ agentsOn, temporary: _temporary, ...environment }) => {
      const runner = this.#dependencies.runners.identityForEnvironment(environment.id);
      const managedWorkspace = environment.id === identity?.environmentId;
      const canWake =
        managedWorkspace &&
        identity.canWake &&
        agentsOn &&
        !runner &&
        environment.runnerId &&
        !this.#dependencies.runners.isRunnerConnected(environment.runnerId);
      // Asleep, and woken by the Home for a task: it offers what it last said it does.
      const asleep = canWake && this.#dependencies.runners.takesWork(environment.id);
      const workspaceReturn = canWake && identity.workspaceReturn;
      const agents = this.#dependencies.runners.offeredAgents(environment.id);
      const toolFailure = runner && runnerAgentToolsFailure([...runner.capabilities]);
      const canRelayVoice = runner?.capabilities.includes("voice-run-v1");
      return {
        ...environment,
        capabilities: [...environment.capabilities],
        connected: !!runner,
        harnessAuthenticationAllowed: true,
        harnessCatalogs: [],
        harnessDrivers: (agents?.harnessDrivers ?? []).map((driver) => {
          if (toolFailure)
            return {
              driverKind: driver.driverKind,
              readiness: "unavailable" as const,
              reason: toolFailure,
            };
          // Override only an audio capability the Runner cannot relay.
          const relayed: RunnerHarnessDriver =
            driver.readiness !== "unavailable" && !canRelayVoice && driverSupportsVoice(driver)
              ? { ...driver, voiceCalls: false }
              : driver;
          return driverWithinCeiling(relayed, wholeCompanyOf(store.database).policy);
        }),
        status: runner ? "connected" : "disconnected",
        ...(managedWorkspace ? { managedWorkspace: true as const } : {}),
        ...(managedWorkspace && aiPlansOff.length ? { aiPlansOff: [...aiPlansOff] } : {}),
        ...guestComputerFields(
          this.#dependencies.includedPolicy?.(environment.id),
          managedWorkspace,
        ),
        ...(workspaceReturn ? { workspaceReturn } : {}),
        ...(canWake && identity.trafficRestUntil !== undefined
          ? { trafficRestUntil: identity.trafficRestUntil }
          : {}),
        ...(environment.runnerId && this.#dependencies.runners.startsAnew(environment.runnerId)
          ? { startsAnew: true as const }
          : {}),
        can: {
          // Every computer of the person's that runs tasks (the rows are admitted already),
          // connected or woken by a task, and with its Agents switch on.
          executeTasks: (asleep || (!!runner && !toolFailure)) && agentsOn,
          ...(canWake ? { wakeWorkspace: true as const } : {}),
          ...(runner?.capabilities.includes(automaticEngineUpdatesCapability)
            ? { automaticEngineUpdates: true as const }
            : {}),
        },
        ...(() => {
          const runnerId = runner?.runnerId ?? environment.runnerId;
          const stopped = runnerId ? this.#dependencies.runners.agentsStoppedSince(runnerId) : null;
          return stopped ? { agentsStoppedSince: stopped.toISOString() } : {};
        })(),
        ...(runner && this.#dependencies.runners.isAgentHomeArriving(runner.runnerId)
          ? { filesArriving: true as const }
          : {}),
        ...(environment.kind === "main" && this.#dependencies.takingOver?.()
          ? { takingOver: true as const }
          : {}),
      };
    });
  }

  async #compactDetail(
    tx: PersonalMutationTransaction,
    ownerId: UserId,
    kind: "identity" | "owner-profile" | "settings" | "browser-availability",
  ): Promise<ResourceData> {
    const { authenticator, ownerProfile } = this.#dependencies;
    switch (kind) {
      case "settings": {
        const { settings, executionPreferences, quietTaskDays, taskGroups } =
          await readPersonalSettings(tx, ownerId);
        const company = this.#dependencies.company?.state();
        return {
          kind,
          settings: settings?.voiceThreadId
            ? {
                ...settings,
                voiceHistories: (
                  await voiceHistories(tx, ownerId, Boolean(this.#dependencies.managedWorkspace))
                ).map(({ id, createdAt, removed, environmentId }) => ({
                  id,
                  createdAt: createdAt.toISOString(),
                  removed,
                  // Voice conversations are hidden from the ordinary Thread list.
                  // A new device still needs to know if Voice depends on sleeping Linux.
                  ...(environmentId && id === settings.voiceThreadId && !removed
                    ? { environmentId }
                    : {}),
                })),
              }
            : settings,
          executionPreferences,
          quietTaskDays,
          taskGroups,
          ...(company ? { company } : {}),
        };
      }
      case "owner-profile":
        return { kind, ownerProfile: (await ownerProfile?.view(tx)) ?? null };
      case "identity":
        return { kind, identity: await authenticator.identity.configuration(tx) };
      case "browser-availability":
        return {
          kind,
          ...(this.#dependencies.ownBrowserDoor?.starting ? { ownBrowserStarting: true } : {}),
          available: await this.#browserAvailable(tx, ownerId),
        };
    }
  }
}

/**
 * An account's ways to sign in, less those with a plan that is off, and why. Every app shows this
 * detail with an account that waits for a sign-in, so older ones say it too. Whoever is signed in
 * stays so: nothing else of the account changes.
 */
export function withoutPlanSignIns(
  catalog: DetailEnvironment["harnessCatalogs"][number],
  off: readonly string[] | undefined,
  sourceId: string | null,
): DetailEnvironment["harnessCatalogs"][number] {
  if (!off?.length) return catalog;
  const setupMethods = catalog.setupMethods.filter(
    (method) => !planSignInIsOff(off, { driverKind: catalog.driverKind, sourceId }, method),
  );
  if (setupMethods.length === catalog.setupMethods.length) return catalog;
  return {
    ...catalog,
    setupMethods,
    ...(catalog.status === "authentication-required" ? { detail: planSignInOff } : {}),
  } as typeof catalog;
}
