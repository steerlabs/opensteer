import {
  EnvironmentIdSchema,
  resolveExecutionSelection,
  type ThreadAccessMode,
} from "@opensteer/core";
import { clientScopeKey } from "../connections/connection-controller.js";
import { accessModeConflict } from "./access-modes.js";
import type { HostClient } from "./client.js";
import type { ExecutionSelection } from "./execution-preferences.js";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import { threadPlacementOptions } from "./thread-placement.js";

export type WakeResult = "ready" | "stopped" | "failed" | "timeout" | "changed";
export interface TaskWake {
  readonly scope: string;
  readonly runnerId: string;
  readonly selection: ExecutionSelection;
  readonly mode: ThreadAccessMode;
  readonly runtimeRevision: number;
}

/**
 * The wake RPC acknowledges power only. Keep the original Send in the
 * foreground until the same Runner and exact account, model and options are
 * available. The caller still has to claim the original draft by revision.
 * No subscriptions, retries or delayed sends survive cancellation.
 */
export function wakeForTask(
  client: HostClient,
  intent: TaskWake,
  signal: AbortSignal,
): Promise<WakeResult> {
  const { selection, scope } = intent;
  const { environmentId, harnessInstanceId } = selection;
  const initial = client.connection.getSnapshot();
  const inspect = (): WakeResult | "asleep" | "starting" => {
    const state = client.connection.getSnapshot();
    if (
      signal.aborted ||
      state.phase !== "ready" ||
      state.visibility !== "foreground" ||
      state.readyRevision !== initial.readyRevision ||
      clientScopeKey(state.scope) !== scope
    )
      return "changed";
    const current = client.getSnapshot();
    const env = current.environments.find((row) => row.id === environmentId);
    const harness = current.harnesses.find((row) => row.id === harnessInstanceId);
    if (
      !current.can?.createTasks ||
      !env?.managedWorkspace ||
      env.kind !== "main" ||
      env.runnerId !== intent.runnerId ||
      env.agentsStoppedSince ||
      !harness?.enabled ||
      harness.environmentId !== environmentId ||
      harness.runtimeRevision !== intent.runtimeRevision
    )
      return "changed";
    if (!env.connected) return env.can.wakeWorkspace ? "asleep" : "changed";
    if (!env.can.executeTasks) return "changed";
    const placements = threadPlacementOptions([env], [harness]);
    const placement = placements[0];
    if (
      !placement ||
      placement.availability === "preparing" ||
      placement.availability === "missing" ||
      !env.harnessCatalogs.some((row) => row.harnessInstanceId === harnessInstanceId)
    )
      return "starting";
    const live = resolveExecutionSelection(selection, placements);
    if (
      !live ||
      canonicalJson(live.modelSelection) !== canonicalJson(selection.modelSelection) ||
      accessModeConflict(intent.mode, placement)
    )
      return "changed";
    return "ready";
  };
  const first = inspect();
  // Never spend compute if the choice was already withdrawn while the
  // composer flushed its draft. A concurrent wake can also have finished.
  if (first === "changed" || first === "ready") return Promise.resolve(first);
  return new Promise((resolve) => {
    let accepted = first === "starting";
    let settled = false;
    const finish = (reason: WakeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopHost();
      stopConnection();
      signal.removeEventListener("abort", cancel);
      resolve(reason);
    };
    const cancel = () => finish("changed");
    let listening = false;
    const check = () => {
      // A subscription may publish its initial snapshot synchronously.
      // Read both sources together once both disposers are installed.
      if (!listening || settled) return;
      const next = inspect();
      if (next === "changed" || (accepted && next === "ready")) finish(next);
    };
    const timer = setTimeout(() => finish("timeout"), 180_000);
    const stopHost = client.subscribe(check);
    const stopConnection = client.connection.subscribe(check);
    signal.addEventListener("abort", cancel, { once: true });
    listening = true;
    check();
    if (accepted || settled) return;
    void (async () => {
      try {
        const result = await client.rpc["machines.wakeWorkspace"]({
          environmentId: EnvironmentIdSchema.parse(environmentId),
        });
        if (settled) return;
        if (!result.ok) {
          finish(result.error.reason === "workspace-stopped" ? "stopped" : "failed");
          return;
        }
        accepted = true;
        check();
      } catch {
        finish("failed");
      }
    })();
  });
}
