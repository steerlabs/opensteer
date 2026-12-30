import { dispatchRefusal, includedProfile, type Policy as IncludedPolicy } from "./included-ai.js";
import { randomUUID } from "node:crypto";
import {
  includedAiProvider,
  findModel,
  backgroundModelWants,
  excludedBackgroundAccounts,
  taskTitleInstructionsFrom,
  usable,
  type EnvironmentId,
  type ResolvedModelCandidate,
  type ThreadId,
} from "@opensteer/core";
import type { OpensteerStore } from "@opensteer/database";
import type { RunnerRegistry } from "@opensteer/orchestration";
import {
  BackgroundTextAttemptIdSchema,
  backgroundTextAttemptsPerRunner,
  type BackgroundTextFailure,
} from "@opensteer/protocol";
import { parseGeneratedThreadName, threadTitlePrompt } from "@opensteer/harness";
import { backgroundTextSupport, resolveAutomaticModels } from "./automatic-models.js";
import {
  harnessInspectionDefinition,
  inspectAndRecordInvalidatedHarnessCatalog,
  type HarnessCatalogRecorder,
} from "./harness-catalogs.js";

/** Up to three other ranked attempts, plus the task's own model in its resolved position. */
export function namingCandidates(resolved: readonly ResolvedModelCandidate[]) {
  const selected: ResolvedModelCandidate[] = [];
  let others = 0;
  for (const candidate of resolved) {
    if (candidate.original) selected.push(candidate);
    else if (others < 3) {
      others++;
      selected.push(candidate);
    }
  }
  return selected;
}

/** Failures that suggest the stored catalog is stale, so it is refreshed before the next job. */
const staleCatalogFailures: ReadonlySet<BackgroundTextFailure> = new Set([
  "signed-out",
  "unavailable",
  "refused",
  "usage-limit",
]);

type AttemptFailure = BackgroundTextFailure | "offline" | "account-changed" | "no-result";

interface ThreadNamingDependencies {
  includedPolicy?: (id: string) => IncludedPolicy;
  store: OpensteerStore;
  catalogs?: HarnessCatalogRecorder;
  runners: RunnerRegistry;
  onError: (error: unknown) => void;
}

/** Ephemeral jobs: no result survives its authenticated connection or Host boot. */
export class ThreadNaming {
  readonly #pending = new Map<ThreadId, Promise<void>>();
  /** Asked again while a job ran: that job read its input before, so it runs once more after. */
  readonly #again = new Set<ThreadId>();
  readonly #inFlight = new Map<EnvironmentId, Set<Promise<unknown>>>();
  readonly #shutdown = new AbortController();
  readonly dependencies: ThreadNamingDependencies;
  constructor(dependencies: ThreadNamingDependencies) {
    this.dependencies = dependencies;
  }

  request(threadId: ThreadId): Promise<void> {
    const existing = this.#pending.get(threadId);
    if (existing) {
      // A Run's request while the last job is still out is not absorbed by it: that job may
      // end unnamed, and the task would keep its provisional name until yet another Run.
      this.#again.add(threadId);
      return existing;
    }
    if (this.#shutdown.signal.aborted) return Promise.resolve();
    const job = this.#name(threadId)
      .catch(this.dependencies.onError)
      .finally(() => {
        this.#pending.delete(threadId);
        if (this.#again.delete(threadId)) void this.request(threadId);
      });
    this.#pending.set(threadId, job);
    return job;
  }

  async reconcile(): Promise<void> {
    let after: ThreadId | undefined;
    while (!this.#shutdown.signal.aborted) {
      const rows = await this.dependencies.store.listThreadNamingCandidates(100, after);
      // Bound the Host's own reads; each Runner's slots bound provider work.
      for (let index = 0; index < rows.length && !this.#shutdown.signal.aborted; index += 4)
        await Promise.all(rows.slice(index, index + 4).map((row) => this.request(row.id)));
      if (rows.length < 100) return;
      after = rows.at(-1)!.id;
    }
  }

  async stop(): Promise<void> {
    this.#shutdown.abort();
    await Promise.all(this.#pending.values());
  }

  /**
   * Sends no more attempts to one Runner than it runs at once, so an attempt's
   * deadline starts when it is sent, never while it queues behind others.
   */
  async #whenRunnerFree<T>(environmentId: EnvironmentId, attempt: () => Promise<T>): Promise<T> {
    let active = this.#inFlight.get(environmentId);
    if (!active) this.#inFlight.set(environmentId, (active = new Set()));
    while (active.size >= backgroundTextAttemptsPerRunner)
      await Promise.race(active).catch(() => undefined);
    const running = attempt();
    active.add(running);
    try {
      return await running;
    } finally {
      active.delete(running);
    }
  }

  async #name(threadId: ThreadId) {
    const { store, runners } = this.dependencies;
    const input = await store.getThreadNamingInput(threadId);
    if (!input) return;
    const { candidates: resolved } = await resolveAutomaticModels(
      { store, runners },
      {
        userId: input.requestedBy,
        about: input,
        wants: backgroundModelWants,
        original: { ...input, fromPastRun: true },
        canRun: backgroundTextSupport(runners),
      },
    );
    // On a guest computer the title uses the task's own account, whoever pays for it.
    const includedTask = input.modelSelection.providerId === includedAiProvider;
    const originalOnly = () =>
      includedTask || this.dependencies.includedPolicy?.(input.environmentId) !== undefined;
    const candidates = namingCandidates(
      resolved.filter(
        (candidate) =>
          !originalOnly() ||
          (candidate.original && candidate.harnessInstanceId === input.harnessInstanceId),
      ),
    );
    const failures: AttemptFailure[] = [];
    // Content-free: the prompt, a title and credentials never reach this line.
    const unnamed = () =>
      console.warn("Thread naming found no name", {
        threadId,
        candidates: candidates.length,
        failures,
      });
    if (candidates.length === 0) return unnamed();
    // The job's deadline starts with its first attempt, not while it waits for a Runner.
    let deadline: number | undefined;
    for (const candidate of candidates) {
      if (this.#shutdown.signal.aborted) return;
      if (deadline !== undefined && Date.now() >= deadline) break;
      const attempt = await this.#whenRunnerFree(candidate.environmentId, async () => {
        // Checked once a slot is free, just before sending: the wait can outlast an exclusion or
        // a limit.
        const identity = runners.identityForEnvironment(candidate.environmentId);
        if (!identity) return { failure: "offline" as const };
        const [current, harness, { settings }] = await Promise.all([
          store.getThreadNamingInput(threadId),
          store.getHarnessInstance(candidate.harnessInstanceId),
          store.getAgentHomeSettings(input.requestedBy),
        ]);
        if (
          !current ||
          current.sourceMessageId !== input.sourceMessageId ||
          current.principalId !== input.principalId
        )
          return { stale: true as const };
        if (
          !harness?.enabled ||
          harness.removedAt ||
          harness.runtimeRevision !== candidate.harnessRevision ||
          excludedBackgroundAccounts(settings).includes(candidate.harnessInstanceId) ||
          !(await store.environmentIsAvailableToUser(candidate.environmentId, input.requestedBy))
        )
          return { failure: "account-changed" as const };
        const access = (await store.getModelAccess())(harness);
        const policy = this.dependencies.includedPolicy?.(candidate.environmentId);
        if (
          includedProfile(harness.config) !== includedTask ||
          ((originalOnly() || policy) &&
            (!candidate.original ||
              candidate.harnessInstanceId !== input.harnessInstanceId ||
              dispatchRefusal(
                policy,
                harness,
                candidate.runModelSelection,
                findModel(candidate.account.catalog?.models ?? [], candidate.runModelSelection),
              )))
        )
          return { failure: "refused" as const };
        if (!usable({ ...access, model: candidate.runModelSelection }).ok)
          return { failure: "refused" as const };
        deadline ??= Date.now() + 120_000;
        const expiresAt = Math.min(deadline, Date.now() + 60_000);
        const customInstructions = taskTitleInstructionsFrom(settings);
        const result = await runners
          .backgroundText(
            {
              type: "host.background-text",
              attemptId: BackgroundTextAttemptIdSchema.parse(randomUUID()),
              environmentId: candidate.environmentId,
              harnessInstanceId: candidate.harnessInstanceId,
              harnessRevision: candidate.harnessRevision,
              modelSelection: candidate.runModelSelection,
              prompt: threadTitlePrompt(input.request, {
                icon: input.icon,
                ...(customInstructions ? { instructions: customInstructions } : {}),
              }),
              deadline: new Date(expiresAt).toISOString(),
            },
            this.#shutdown.signal,
          )
          // A dropped connection or a Host-side deadline: the next candidate goes on.
          .catch(() => undefined);
        return { result, expiresAt, identity, harness };
      });
      if ("stale" in attempt) return;
      if ("failure" in attempt) {
        failures.push(attempt.failure);
        continue;
      }
      if (this.#shutdown.signal.aborted) return;
      const { result, expiresAt, identity, harness } = attempt;
      if (!result?.ok) {
        failures.push(result?.failure ?? "no-result");
        // Catalog ownership remains here; generation never performs discovery.
        if (result && staleCatalogFailures.has(result.failure))
          await inspectAndRecordInvalidatedHarnessCatalog({
            catalogs: this.dependencies.catalogs ?? store,
            environmentId: candidate.environmentId,
            harnesses: [harnessInspectionDefinition(harness)],
            runners,
            signal: AbortSignal.any([this.#shutdown.signal, AbortSignal.timeout(30_000)]),
          }).catch(this.dependencies.onError);
        continue;
      }
      if (
        Date.now() >= expiresAt ||
        runners.identityForEnvironment(candidate.environmentId) !== identity
      )
        return;
      const name = parseGeneratedThreadName(result.text, { icon: input.icon });
      await store.applyGeneratedThreadName({
        threadId,
        ...(name.title ? { title: name.title } : {}),
        ...(name.icon ? { icon: name.icon } : {}),
        namingAuthority: {
          ...input,
          environmentId: candidate.environmentId,
          harnessInstanceId: candidate.harnessInstanceId,
          harnessRevision: candidate.harnessRevision,
          modelSelection: candidate.runModelSelection,
          expiresAt,
        },
      });
      return;
    }
    unnamed();
  }
}
