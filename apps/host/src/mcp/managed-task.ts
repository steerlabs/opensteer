import { isDeepStrictEqual } from "node:util";
import {
  agentGrantAllowsTasks,
  OpensteerError,
  type EnvironmentId,
  type ExecutionSelection,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  liveAgentConnection,
  withDatabaseOperationSignal,
  type OpensteerStore,
} from "@opensteer/database";
import { isRetryableHarnessCatalogStatus } from "@opensteer/harness";
import type { RunnerIdentity, RunnerRegistry } from "@opensteer/orchestration";
import type { HarnessInstanceCatalog } from "@opensteer/protocol";
import { delay } from "@opensteer/shared/delay";
import { withTimeout } from "@opensteer/shared/withTimeout";
import type { managedWorkspaceComputer } from "../identity/managed-workspace.js";
import {
  assertAccessModeEnforceable,
  assertModelSelectionAvailable,
} from "../threads/thread-service.js";
import type { ConnectionCaller } from "./agent-caller.js";

export interface ManagedTaskComputer {
  readonly main: NonNullable<ReturnType<typeof managedWorkspaceComputer>["taskMain"]>;
  readonly runners: Pick<
    RunnerRegistry,
    | "takesNewRuns"
    | "areAgentsStopped"
    | "canRunHarness"
    | "harnessAccessModes"
    | "catalogForHarness"
  > & {
    identityForEnvironment(
      id: EnvironmentId,
    ): Pick<RunnerIdentity, "runnerId" | "connectionId"> | undefined;
  };
}

function changed() {
  return new OpensteerError({
    code: "conflict",
    message: "The computer, AI account or model changed. No task was created.",
  });
}

function stillStarting() {
  return new OpensteerError({
    code: "runner_offline",
    message: "Linux is still starting. No task was created.",
    retryable: true,
    next: "Retry shortly with the same operationKey.",
  });
}

const startupLimitMs = 25_000;

/**
 * Called only inside the admitted create command. Nothing here creates a task,
 * even when the caller leaves or the deadline passes during a database read.
 */
export async function prepareManagedTask(
  { main, runners }: ManagedTaskComputer,
  store: Pick<OpensteerStore, "database" | "getHarnessInstance" | "getHarnessCatalog">,
  caller: ConnectionCaller,
  selection: ExecutionSelection & { readonly accessMode: ThreadAccessMode },
  resolve: () => Promise<ExecutionSelection>,
  disconnected?: AbortSignal,
): Promise<number> {
  const { environmentId, harnessInstanceId, modelSelection, accessMode } = selection;
  const stop = new AbortController();
  const signal = disconnected ? AbortSignal.any([stop.signal, disconnected]) : stop.signal;
  const expiresAt = Date.now() + startupLimitMs;
  const checkCaller = async () => {
    const live = await liveAgentConnection(store.database, caller.userId, caller.connectionId, {
      acting: true,
      computer: { environmentId },
    });
    if (
      live.principalKind !== "mcp" ||
      !agentGrantAllowsTasks(live.grant) ||
      live.grantRevision !== caller.grantRevision ||
      live.consentVersion !== caller.agentConnection?.consentVersion ||
      live.accessMode !== caller.accessMode
    )
      throw new OpensteerError({
        code: "forbidden",
        reason: "authority-changed",
        message: "This agent’s access changed. No task was created.",
      });
  };
  async function prepare() {
    if (main.environmentId !== environmentId) throw changed();
    const target = await main.identify(caller.userId);
    if (!target) throw changed();
    const currentRunner = () => {
      signal.throwIfAborted();
      const runner = runners.identityForEnvironment(environmentId);
      if (
        runners.areAgentsStopped(environmentId) ||
        (runner && runner.runnerId !== target.runnerId)
      )
        throw changed();
      return runner;
    };
    const account = await store.getHarnessInstance(harnessInstanceId);
    if (!account?.enabled || account.removedAt || account.environmentId !== environmentId)
      throw changed();
    const { driverKind, runtimeRevision } = account;
    const modelFor = (catalog: HarnessInstanceCatalog | null) => {
      if (
        catalog &&
        (catalog.driverKind !== driverKind || catalog.harnessInstanceId !== harnessInstanceId)
      )
        throw changed();
      return assertModelSelectionAvailable(catalog ?? undefined, modelSelection).model;
    };
    // Prove the saved choice before spending compute. Registration replaces
    // this catalog, so it is never enough to let a task start.
    const saved = target.canWake
      ? modelFor(await store.getHarnessCatalog(environmentId, harnessInstanceId))
      : undefined;
    if (target.canWake) {
      await checkCaller();
      if (!currentRunner()) await target.request(signal);
    }
    const ready = async () => {
      const runner = currentRunner();
      if (!runner || !runners.takesNewRuns(environmentId)) return;
      if (!runners.canRunHarness(environmentId, driverKind)) throw changed();
      if (!runners.harnessAccessModes(environmentId, driverKind)) return;
      assertAccessModeEnforceable(runners, environmentId, driverKind, accessMode);
      const live = runners.catalogForHarness(environmentId, harnessInstanceId);
      if (!live || (live.status !== "ready" && isRetryableHarnessCatalogStatus(live.status)))
        return;
      const model = modelFor(live);
      if (saved && saved.nativeModelId !== model.nativeModelId) throw changed();
      // The Runner reports before the Host commits the catalog used by ThreadService.
      const recorded = await store.getHarnessCatalog(environmentId, harnessInstanceId);
      if (recorded?.status !== "ready") return;
      if (modelFor(recorded).nativeModelId !== model.nativeModelId) throw changed();
      return { runner, live };
    };
    let attached = await ready();
    while (!attached) {
      await delay(250, signal);
      attached = await ready();
    }
    await checkCaller();
    const current = await resolve();
    if (
      current.environmentId !== environmentId ||
      current.harnessInstanceId !== harnessInstanceId ||
      !isDeepStrictEqual(current.modelSelection, modelSelection) ||
      !(await target.current()) ||
      currentRunner()?.connectionId !== attached.runner.connectionId ||
      !runners.takesNewRuns(environmentId) ||
      !isDeepStrictEqual(runners.catalogForHarness(environmentId, harnessInstanceId), attached.live)
    )
      throw changed();
    return runtimeRevision;
  }
  try {
    return await withTimeout(
      withDatabaseOperationSignal(signal, expiresAt, prepare),
      startupLimitMs,
      { signal, timeoutError: stillStarting },
    );
  } catch (error) {
    // A database deadline can fire just ahead of the overall timer.
    if (!signal.aborted && Date.now() >= expiresAt) throw stillStarting();
    throw error;
  } finally {
    stop.abort();
  }
}
