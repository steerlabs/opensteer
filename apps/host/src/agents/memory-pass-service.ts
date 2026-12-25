import {
  ModelSelectionSchema,
  OpensteerError,
  TimeZoneSchema,
  type CompanyPolicy,
  type Thread,
  type TriggerOccurrenceId,
} from "@opensteer/core";
import {
  TriggerStore,
  createMemoryPass,
  moveMemoryPassToHome,
  personalSettings,
  recordMemoryPassWake,
  withDatabaseOperationSignal,
  type MemoryPassExecution,
  type OpensteerStore,
} from "@opensteer/database";
import type { PersonalCommitReaction } from "@opensteer/database/personal-mutation";
import type { RunnerRegistry } from "@opensteer/orchestration";
import { MANAGED_MEMORY_WAKE_SKIPPED, type TriggerSystemRole } from "@opensteer/triggers";
import {
  memoryPassModelRequest,
  rememberedMemorySelection,
  resolveAutomaticModels,
} from "./automatic-models.js";
import { isDeepStrictEqual } from "node:util";
import type { Clock } from "@opensteer/shared/clock";
import { DeadlineDrain, retryWithBackoff } from "../runtime/deadline-drain.js";
import { memoryPassScript } from "./memory-pass-script.js";
import { agentInstructionsUnusable } from "../threads/agent-home-files.js";

export const memoryPassWaitingReason =
  "Waiting for an AI account on the hosting computer. Connect one there, or turn one on for automatic work in AI settings; it resumes by itself.";
/** The same where the company's account is there and no pass runs on it. */
function waitingReason(policy: CompanyPolicy | null): string {
  if (!policy) return memoryPassWaitingReason;
  const why = `Memory reads your own chats and mail, so it runs only on an AI account of your own, never on one from ${policy.by}.`;
  return policy.only.has("accounts")
    ? `${why} ${policy.by} doesn't allow one here.`
    : `${why} Connect one on the hosting computer, or turn one on for automatic work in AI settings; it resumes by itself.`;
}
interface MemoryPassServiceOptions {
  readonly store: OpensteerStore;
  readonly runners: Pick<RunnerRegistry, "isAvailable" | "canRunHarness" | "harnessAccessModes">;
  readonly readAgentInstructions: (signal: AbortSignal) => Promise<string | null>;
  readonly onChanged: () => void;
  readonly onError: (error: unknown) => void;
  readonly clock?: Clock;
}

/** How a provisioning pass ended: both exist, prerequisites are missing, or it failed and owes a retry. */
type ProvisioningOutcome = "settled" | "waiting" | "retry";

export class MemoryPassService {
  readonly options: MemoryPassServiceOptions;
  #settled = false;
  #moving = false;
  readonly #drain: DeadlineDrain;
  constructor(options: MemoryPassServiceOptions) {
    this.options = options;
    // Prerequisites that are missing arrive with a Runner registration or a
    // finished Run, which wake this; a failed pass owes a retry and backs off.
    this.#drain = new DeadlineDrain({
      ...(options.clock ? { clock: options.clock } : {}),
      drain: async () =>
        this.#settled || (await this.reconcileMissing()) !== "retry" ? null : retryWithBackoff,
      onError: options.onError,
    });
  }

  /** A late Stop proof releases schedules without finishing the same Run twice.
   * Only workers waiting to move need another provisioning pass on that signal. */
  observe(reaction: PersonalCommitReaction): void {
    if (
      (this.#moving && reaction.type === "triggerSchedulesChanged") ||
      (reaction.type === "runChanged" && reaction.transition === "started") ||
      (reaction.type === "runFinished" && !reaction.attemptOnly)
    )
      this.wake();
  }

  /** Runs a provisioning pass now, and again on backoff while one fails. */
  wake(): void {
    if (!this.#settled) this.#drain.wake();
  }

  /** Resolves once no pass is running. */
  async idle(): Promise<void> {
    await this.#drain.settled();
  }

  async close(): Promise<void> {
    await this.#drain.close();
  }

  /**
   * Both memory passes exist on this Home. Until then their prerequisites (settings, the
   * hosting computer, a model chosen there) arrive with Runner registration
   * and finished Runs, which ask again; afterwards nothing does.
   */
  get settled(): boolean {
    return this.#settled;
  }

  async reconcileMissing(): Promise<ProvisioningOutcome> {
    const expiresAt = Date.now() + 15_000;
    try {
      return await withDatabaseOperationSignal(AbortSignal.timeout(15_000), expiresAt, () =>
        this.ensureForPersonal(),
      );
    } catch (error) {
      if (
        error instanceof OpensteerError &&
        ["conflict", "forbidden", "not_found", "unavailable"].includes(error.code)
      )
        return "waiting";
      this.options.onError(error);
      return "retry";
    }
  }

  async ensureForPersonal(): Promise<ProvisioningOutcome> {
    const { store } = this.options;
    const initialized = await store.database
      .selectFrom("personalSettings")
      .select(["ownerId", "agentHomeRebind"])
      .executeTakeFirst();
    if (!initialized || initialized.agentHomeRebind) return "waiting";
    const settings = await personalSettings(store.database);
    const systemPrograms = await store.database
      .selectFrom("triggers")
      .innerJoin("triggerRevisions", "triggerRevisions.id", "triggers.currentRevisionId")
      .innerJoin("threads", "threads.id", "triggers.anchorThreadId")
      .innerJoin("executionEnvironments", "executionEnvironments.id", "threads.environmentId")
      .select([
        "threads.id as workerId",
        "threads.environmentId",
        "executionEnvironments.runnerId",
        "triggers.id",
        "triggers.currentRevisionId",
        "triggers.systemRole",
        "triggerRevisions.script as currentScript",
      ])
      .where("triggers.systemRole", "is not", null)
      .execute();
    for (const current of systemPrograms) {
      if (!current.systemRole) continue;
      const script = memoryPassScript(current.systemRole);
      if (!isDeepStrictEqual(current.currentScript, script)) {
        await new TriggerStore(store.database).regenerateSystemProgram({
          triggerId: current.id,
          ownerId: settings.ownerId,
          expectedRevisionId: current.currentRevisionId,
          script,
        });
        this.options.onChanged();
      }
    }
    // Memory passes run on this computer, so they keep its clock.
    const zone = TimeZoneSchema.safeParse(Intl.DateTimeFormat().resolvedOptions().timeZone);
    if (!zone.success) return "waiting";
    const missing = (["memory-light", "memory-nightly"] as const).filter(
      (role) => !systemPrograms.some((row) => row.systemRole === role),
    );
    const moved = systemPrograms.filter((row) => row.runnerId !== settings.agentHome.computerId);
    this.#moving = moved.length > 0;
    if (!missing.length && !moved.length) {
      this.#settled = true;
      return "settled";
    }
    const environment = await store.database
      .selectFrom("executionEnvironments")
      .innerJoin("runners", "runners.id", "executionEnvironments.runnerId")
      .select(["executionEnvironments.id", "runners.capabilities"])
      .where("executionEnvironments.runnerId", "=", settings.agentHome.computerId)
      .executeTakeFirst();
    if (
      !environment ||
      !Array.isArray(environment.capabilities) ||
      !environment.capabilities.includes("automation-script-v1")
    )
      return "waiting";
    let instructions: string | null;
    try {
      instructions = await this.options.readAgentInstructions(AbortSignal.timeout(5_000));
    } catch (error) {
      this.options.onError(error);
      // An AGENTS.md a Run on the Home would refuse is not fixed by asking again: the next
      // Runner registration or finished Run asks. A Home that cannot answer now owes a retry.
      return error instanceof OpensteerError && error.reason === agentInstructionsUnusable
        ? "waiting"
        : "retry";
    }
    const off =
      instructions !== null && /^Memory: off at the person's request/mu.test(instructions);
    const remembered = rememberedMemorySelection(
      await store.getExecutionPreferences(settings.ownerId),
      environment.id,
    );
    const prior = await store.database
      .selectFrom("threads")
      .select(["harnessInstanceId", "modelSelection"])
      .where("environmentId", "=", environment.id)
      .where("createdBy", "=", settings.ownerId)
      .where("purpose", "=", "task")
      .orderBy("updatedAt", "desc")
      .executeTakeFirst();
    const seed =
      remembered ??
      (prior
        ? {
            harnessInstanceId: prior.harnessInstanceId,
            modelSelection: ModelSelectionSchema.parse(prior.modelSelection),
          }
        : undefined);
    let ready = true;
    for (const worker of moved) {
      // A scheduled script already in the queue belongs to the previous Home.
      // Cancel just its unsent occurrences, never a new firing on the destination.
      const pending = await store.database
        .selectFrom("triggerOccurrences")
        .select("id")
        .where("triggerId", "=", worker.id)
        .where("environmentId", "=", worker.environmentId)
        .where("status", "=", "pending")
        .execute();
      for (const occurrence of pending) {
        const result = await new TriggerStore(store.database).cancelPendingOccurrences(
          settings.ownerId,
          {
            actorThreadId: null,
            triggerId: worker.id,
            occurrenceId: occurrence.id,
          },
          { memoryMovedFrom: worker.environmentId },
        );
        if (result.canceledOccurrenceIds.length) this.options.onChanged();
      }
      const result = await moveMemoryPassToHome(store.database, {
        ownerId: settings.ownerId,
        triggerId: worker.id,
        workerId: worker.workerId,
        environmentId: environment.id,
        ...(seed ? { choice: seed } : {}),
      });
      if (result.changed) this.options.onChanged();
      if (!result.ready) ready = false;
    }
    if (!seed) return "waiting";

    for (const systemRole of missing) {
      const created = await createMemoryPass(store.database, {
        ownerId: settings.ownerId,
        execution: {
          environmentId: environment.id,
          harnessInstanceId: seed.harnessInstanceId,
          modelSelection: seed.modelSelection,
        },
        systemRole,
        script: memoryPassScript(systemRole),
        source: memoryPassSource(systemRole, zone.data),
        pauseReason: off ? "Memory is off at your request." : null,
      });
      if (created) {
        this.options.onChanged();
      }
    }
    this.#settled = ready;
    return ready ? "settled" : "waiting";
  }

  async admissionSelection(
    occurrenceId: TriggerOccurrenceId,
    worker: Thread,
  ): Promise<MemoryPassExecution | undefined> {
    const { store, runners } = this.options;
    const trigger = await store.database
      .selectFrom("triggerOccurrences")
      .innerJoin("triggers", "triggers.id", "triggerOccurrences.triggerId")
      .select([
        "triggers.id",
        "triggers.anchorThreadId",
        "triggers.createdBy",
        "triggers.systemRole",
      ])
      .where("triggerOccurrences.id", "=", occurrenceId)
      .executeTakeFirst();
    if (!trigger?.systemRole || trigger.anchorThreadId !== worker.id) return undefined;
    const settings = await personalSettings(store.database);
    if (settings.ownerId !== trigger.createdBy)
      throw new OpensteerError({
        code: "forbidden",
        message: "Memory jobs belong to the personal owner.",
      });
    const role = trigger.systemRole === "memory-light" ? "light" : "deep";
    const { candidates } = await resolveAutomaticModels(
      { store, runners },
      {
        userId: settings.ownerId,
        ...memoryPassModelRequest({
          role,
          environmentId: worker.environmentId,
          accessMode: worker.accessMode,
          preferences:
            role === "deep" ? await store.getExecutionPreferences(settings.ownerId) : undefined,
          company: store.company.policy,
          runners,
        }),
      },
    );
    const chosen = candidates[0];
    const { accepted, changed } = await recordMemoryPassWake(store.database, {
      occurrenceId,
      triggerId: trigger.id,
      workerId: worker.id,
      waitingReason: chosen ? null : waitingReason(store.company.policy),
    });
    if (changed) this.options.onChanged();
    if (accepted) return undefined;
    if (!chosen)
      throw new OpensteerError({ code: "conflict", message: MANAGED_MEMORY_WAKE_SKIPPED });
    return {
      harnessInstanceId: chosen.harnessInstanceId,
      harnessRevision: chosen.harnessRevision,
      modelSelection: chosen.storedModelSelection,
    };
  }
}
function memoryPassSource(role: TriggerSystemRole, timezone: string) {
  return {
    kind: "schedule",
    schedule: {
      kind: "cron",
      expression: role === "memory-light" ? "*/30 8-22 * * *" : "0 3 * * *",
      timezone,
    },
  } as const;
}
