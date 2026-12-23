import {
  OpensteerError,
  BrowserProfileIdSchema,
  EnvironmentIdSchema,
  HarnessInstanceIdSchema,
  RunnerIdSchema,
  TabIdSchema,
  tabGroupsMaxPerOwner,
  tabsMaxPerOwner,
  driverSupportsVoice,
  excludedBackgroundAccounts,
  runnerAgentToolsFailure,
  type BrowserSessionId,
  type UserId,
} from "@opensteer/core";
import {
  readPersonalSettings,
  isEligibleBrowserRunner,
  readBrowserHomeResourcePage,
  OpensteerStore,
  readHarnessCatalogModelPage,
  readMachineResourceKeys,
  voiceHistories,
} from "@opensteer/database";
import type { PersonalMutationTransaction } from "@opensteer/database/personal-mutation";
import { authorizedSyncState, withPersonalSyncRead } from "@opensteer/database/personal-sync-store";
import {
  automaticEngineUpdatesCapability,
  maxHarnessModelsPerCatalog,
  rpcSuccess,
  type MachineListSummary,
} from "@opensteer/protocol";
import {
  personalResourcePageBytes,
  personalResourceReadCeilingBytes,
  pluginChangeResources,
  PersonalResourceDetailSchema,
  type PersonalResourceKind,
} from "@opensteer/protocol/resources";
import { z } from "zod";
import { harnessView } from "../administration/authority.js";
import { automaticallyEligible } from "../agents/new-task-selection.js";
import type { HostServerDependencies } from "../server.js";

type Detail = z.infer<typeof PersonalResourceDetailSchema>["data"];
type DetailEnvironment = Extract<Detail, { kind: "environment" }>["environments"][number];
type MachinePage = {
  readonly tx: PersonalMutationTransaction;
  readonly deviceIds: readonly string[];
  readonly pendingIds: readonly string[];
  readonly asOf: Date;
};
type ResourceInput = {
  readonly kind: PersonalResourceKind;
  readonly id?: string | undefined;
  readonly cursor?: string | undefined;
};
const catalogKey = z.tuple([
  EnvironmentIdSchema,
  HarnessInstanceIdSchema,
  z.int().positive().max(maxHarnessModelsPerCatalog),
]);
const maxRows = 100;

function conflict(): never {
  throw new OpensteerError({
    code: "conflict",
    message: "This resource changed. Reload its current list.",
    retryable: true,
  });
}

const resourceCursor = z.strictObject({
  ownerId: z.string(),
  revision: z.string(),
  kind: z.string(),
  id: z.string().nullable(),
  after: z.string(),
});

export class PersonalResources {
  readonly #dependencies: HostServerDependencies;
  readonly #inventory = new Map<string, Promise<z.infer<typeof PersonalResourceDetailSchema>>>();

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
    // Taken before the read opens, so the data is never older than the revision it reports.
    const revision = this.#dependencies.resourceRevisions.get(input.kind);
    return withPersonalSyncRead(this.#dependencies.store.database, async (tx) => {
      const state = await authorizedSyncState(tx, ownerId);
      let after: string | undefined;
      if (input.cursor) {
        try {
          const cursor = resourceCursor.parse(
            JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")),
          );
          if (
            cursor.ownerId !== ownerId ||
            cursor.kind !== input.kind ||
            cursor.revision !== revision ||
            cursor.id !== (input.id ?? null)
          )
            return conflict();
          after = cursor.after;
        } catch (error) {
          if (error instanceof OpensteerError) throw error;
          throw new OpensteerError({ code: "bad_request", message: "Invalid resource cursor." });
        }
      }
      const afterId = after ? { after } : {};
      const targetId = input.id ? { id: input.id } : {};
      if (input.kind === "plugin-engine")
        return PersonalResourceDetailSchema.parse({
          revision,
          data: {
            kind: input.kind,
            engine: this.#dependencies.plugins?.engineState() ?? { status: "idle" },
          },
          next: null,
        });
      // Revision-only kinds: a reader learns that something changed and rereads its own view.
      if (pluginChangeResources.some((kind) => kind === input.kind))
        return PersonalResourceDetailSchema.parse({
          revision,
          data: { kind: input.kind },
          next: null,
        });
      const store = new OpensteerStore(tx);
      const page = <Row extends { id: string }>(
        rows: readonly Row[],
        dataFor: (selected: Row[], complete: boolean) => Detail,
      ) => {
        const limit = Math.min(rows.length, maxRows);
        const nextCursor = (id: string) =>
          Buffer.from(
            JSON.stringify({
              ownerId,
              revision,
              kind: input.kind,
              id: input.id ?? null,
              after: id,
            }),
          ).toString("base64url");
        const candidate = (count: number) => ({
          revision,
          data: dataFor(rows.slice(0, count), count === rows.length),
          next: count && count < rows.length ? nextCursor(rows[count - 1]!.id) : null,
        });
        const bytes = (value: ReturnType<typeof candidate>) =>
          Buffer.byteLength(JSON.stringify(rpcSuccess(value)));
        const fits = (value: ReturnType<typeof candidate>) =>
          bytes(value) <= personalResourcePageBytes;
        let accepted = candidate(limit);
        if (fits(accepted)) return PersonalResourceDetailSchema.parse(accepted);
        let lower = 1;
        let upper = limit - 1;
        let fitting = 0;
        while (lower <= upper) {
          const middle = Math.floor((lower + upper) / 2);
          const next = candidate(middle);
          if (fits(next)) {
            fitting = middle;
            accepted = next;
            lower = middle + 1;
          } else upper = middle - 1;
        }
        // A row too large to share a page travels alone, as large as one read carries.
        if (!fitting && bytes(candidate(1)) <= personalResourceReadCeilingBytes)
          return PersonalResourceDetailSchema.parse(candidate(1));
        if (!fitting)
          throw new OpensteerError({
            code: "resource_exhausted",
            message: "This resource exceeds the detail limit.",
          });
        return PersonalResourceDetailSchema.parse(accepted);
      };
      const kind = input.kind;
      if (kind === "machine") {
        const asOf = new Date();
        const includeFirstPageMeta = !after && !input.id;
        const [rows, notices, removedDevices] = await Promise.all([
          readMachineResourceKeys(tx, ownerId, {
            ...afterId,
            ...targetId,
            asOf,
            limit: maxRows + 1,
          }),
          includeFirstPageMeta
            ? store.listDeviceConnectedNotices(ownerId, asOf)
            : Promise.resolve(undefined),
          includeFirstPageMeta
            ? store.listRemovedDevices({ ownerId, includeDeployment: true })
            : Promise.resolve(undefined),
        ]);
        const candidates = rows.slice(0, maxRows);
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
      if (kind === "tab" || kind === "tab-layout") {
        // Every caller authorizes its own repeatable read. Only identical cuts
        // can share the projection, and a settled read is never cached.
        const key = JSON.stringify([
          ownerId,
          state.deploymentId,
          state.epoch,
          String(state.sequence),
          kind,
          revision,
          input.cursor,
          input.id,
        ]);
        const pending = this.#inventory.get(key);
        if (pending) return pending;
        const read = (async () => {
          if (kind === "tab") {
            const rows = await this.#dependencies.tabs.resourceTabs(ownerId, tx, {
              ...(after ? { after: TabIdSchema.parse(after) } : {}),
              ...(input.id ? { id: TabIdSchema.parse(input.id) } : {}),
              limit: maxRows + 1,
            });
            return page(rows, (selected, complete) => {
              const pageSessions: Record<string, BrowserSessionId> = {};
              for (const entry of selected) {
                if ("sessionId" in entry && entry.sessionId)
                  pageSessions[entry.id] = entry.sessionId;
              }
              return {
                kind,
                tabs: {
                  tabs: selected.flatMap(({ tab }) => (tab ? [tab] : [])),
                  layout: { revision: 0, items: [] },
                  complete,
                },
                ...(Object.keys(pageSessions).length ? { pageSessions } : {}),
              };
            });
          }

          const layout = await this.#dependencies.tabs.resourceLayout(ownerId, tx, {
            ...targetId,
            after: z
              .int()
              .nonnegative()
              .max(tabsMaxPerOwner + tabGroupsMaxPerOwner)
              .parse(Number(after ?? 0)),
            limit: maxRows + 1,
          });
          return page(
            layout.entries.map((entry) => ({ ...entry, id: String(entry.ordinal) })),
            (selected, complete) => ({
              kind,
              tabs: {
                tabs: [],
                layout: {
                  revision: layout.revision,
                  items: selected.map(({ item }) => item),
                },
                complete,
              },
            }),
          );
        })();
        this.#inventory.set(key, read);
        try {
          return await read;
        } finally {
          this.#inventory.delete(key);
        }
      }
      if (kind === "browser-home" || kind === "browser-placement") {
        const rows = await readBrowserHomeResourcePage(tx, ownerId, {
          ...(after ? { after: RunnerIdSchema.parse(after) } : {}),
          ...(input.id ? { id: RunnerIdSchema.parse(input.id) } : {}),
          limit: maxRows + 1,
        });
        if (kind === "browser-home")
          return page(rows, (selected) => ({
            kind,
            homes: selected.map(({ id }) => id),
          }));
        const ids = rows.slice(0, maxRows).map(({ id }) => id);
        const placements = this.#dependencies.browser.resourcePlacements(ids);
        // Only a Home with a pooled browser reports one; every other Home sends nothing new.
        const pools = await this.#dependencies.browser.resourcePools(ids);
        const byId = new Map(placements.map((placement) => [placement.runnerId, placement]));
        return page(rows, (selected) => {
          const shown = poolReportsForPage(pools, selected);
          const hosted = this.#dependencies.browser.hosted;
          const exit =
            hosted?.exits?.view && selected.some((s) => s.id === hosted.catalog.runnerId)
              ? hosted.exits.view
              : undefined;
          return {
            kind,
            ...(exit ? { exit } : {}),
            placements: selected.flatMap(({ id }) => {
              const placement = byId.get(id);
              return placement ? [placement] : [];
            }),
            ...(shown.length ? { pools: shown } : {}),
          };
        });
      }
      if (kind === "harness-catalog") {
        const models = await readHarnessCatalogModelPage(tx, ownerId, {
          ...(input.id ? { environmentId: EnvironmentIdSchema.parse(input.id) } : {}),
          ...(after ? { after: catalogKey.parse(JSON.parse(after)) } : {}),
          limit: maxRows + 1,
        });
        const ids = [
          ...new Set(models.slice(0, maxRows).map(({ environmentId }) => environmentId)),
        ];
        const environments = await this.#environments(store, ownerId, {
          ids,
          limit: maxRows,
        });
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
                const harnessCatalogs = catalogs.get(environment.id);
                return harnessCatalogs ? [{ ...environment, harnessCatalogs }] : [];
              }),
            };
          },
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
        return page(await query.execute(), (selected) => ({
          kind: "browser-profile",
          profiles: selected.flatMap(({ archivedAt, id, name, homeRunnerId, purpose }) =>
            archivedAt
              ? []
              : [
                  {
                    id,
                    name,
                    homeRunnerId,
                    ...(purpose === "engine-sign-in" ? { purpose } : {}),
                  },
                ],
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
        return page(
          rows.map((harness) => ({
            ...harnessView(harness),
            ...(harness.reportedSignedOut ? { reportedSignedOut: true } : {}),
            automaticEligible: automaticallyEligible(harness, excluded),
          })),
          (harnesses) => ({ kind: "harness", harnesses }),
        );
      }
      const environments = await this.#environments(store, ownerId, {
        ...(after ? { afterId: EnvironmentIdSchema.parse(after) } : {}),
        ...(input.id ? { id: EnvironmentIdSchema.parse(input.id) } : {}),
        limit: maxRows + 1,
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
    const identity =
      // A personal Linux main may be the only row, including a read by id.
      workspace && rows.some((row) => row.kind === "main" || row.kind === "local")
        ? await workspace.identify(store.database, ownerId)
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
          if (!canRelayVoice && driverSupportsVoice(driver))
            return { ...driver, voiceCalls: false };
          return driver;
        }),
        status: runner ? "connected" : "disconnected",
        ...(managedWorkspace ? { managedWorkspace: true as const } : {}),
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
      };
    });
  }

  async #compactDetail(
    tx: PersonalMutationTransaction,
    ownerId: UserId,
    kind: "identity" | "owner-profile" | "settings" | "browser-availability",
  ): Promise<Detail> {
    const { authenticator, ownerProfile } = this.#dependencies;
    switch (kind) {
      case "settings": {
        const { settings, executionPreferences, quietTaskDays, taskGroups } =
          await readPersonalSettings(tx, ownerId);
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
        };
      }
      case "owner-profile":
        return { kind, ownerProfile: (await ownerProfile?.view(tx)) ?? null };
      case "identity":
        return { kind, identity: await authenticator.identity.configuration(tx) };
      case "browser-availability":
        return { kind, available: await this.#browserAvailable(tx, ownerId) };
    }
  }
}

/** A pooled browser's report rides only the placement page that carries its Runner. */
export function poolReportsForPage<Report extends { readonly runnerId: string }>(
  pools: readonly Report[],
  selected: readonly { readonly id: string }[],
): Report[] {
  return pools.filter((pool) => selected.some(({ id }) => id === pool.runnerId));
}
