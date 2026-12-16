import type { SelectionModelDescriptor } from "./model-candidates.js";
import { ModelSelectionSchema, type ModelSelection, type TaskPurpose } from "./models.js";

/** An account and model on a computer, as a person chose it or a new task starts on it. */
export interface TaskSelection {
  readonly environmentId: string;
  readonly harnessInstanceId: string;
  readonly modelSelection: ModelSelection;
}

/** An active task can change its next model without moving or replacing its live session. */
export function canChangeModelDuringRun(
  thread: { readonly purpose: TaskPurpose; readonly harnessInstanceId: string },
  harnessInstanceId: string,
  startsFresh: boolean,
): boolean {
  return (
    thread.purpose === "task" && thread.harnessInstanceId === harnessInstanceId && !startsFresh
  );
}

/** A queued choice belongs to its account. A later account switch supplies its own model. */
export function queuedTaskModel(
  thread: Pick<TaskSelection, "harnessInstanceId" | "modelSelection">,
  choice: Pick<TaskSelection, "harnessInstanceId" | "modelSelection"> | null | undefined,
): ModelSelection {
  return choice?.harnessInstanceId === thread.harnessInstanceId
    ? choice.modelSelection
    : thread.modelSelection;
}

/**
 * What choosing an account on a computer needs to know of it: whether a task can run on it now,
 * whether a default may land on it, its runnable models, and the selection it offers by default.
 * Every surface that picks one (the person's composer, the Home's own tasks) describes its
 * accounts this way and picks with the rules below.
 */
export interface TaskPlacement {
  readonly environmentId: string;
  readonly harnessInstanceId: string;
  readonly available: boolean;
  /** Whether nothing-chosen defaults may use it; only an explicit `false` says no. */
  readonly automaticEligible?: boolean | undefined;
  /** The account new tasks and freshly picked models use for its engine there. */
  readonly defaultAccount: boolean;
  readonly models: readonly SelectionModelDescriptor[];
  readonly modelSelection: ModelSelection;
}

/**
 * Builds a valid selection for a model, optionally re-seating option values
 * carried over from another selection: a carried value survives only while
 * the descriptor still accepts it. The Host rejects invalid option values
 * outright, so carried-over choices must be clamped before they go on the
 * wire.
 *
 * A selection names only what differs from the model's defaults. An option it
 * leaves out runs at whatever the engine declares when the Run starts, so a
 * default is never frozen into a Thread as though someone had chosen it — and
 * a Thread whose engine or account stops offering an option it never chose
 * keeps running.
 */
export function selectionForModel(
  model: SelectionModelDescriptor,
  carried?: ModelSelection["options"],
): ModelSelection {
  const options: Array<readonly [string, boolean | string]> = [];
  for (const option of model.options) {
    const previous = carried?.[option.id];
    const chosen =
      option.type === "toggle"
        ? typeof previous === "boolean"
          ? previous
          : undefined
        : typeof previous === "string" && option.values.some((choice) => choice.value === previous)
          ? previous
          : undefined;
    if (chosen !== undefined && chosen !== option.defaultValue) options.push([option.id, chosen]);
  }
  return ModelSelectionSchema.parse({
    modelId: model.modelId,
    options: Object.fromEntries(options),
    providerId: model.providerId,
  });
}

/** Whether a default may land here when nobody chose: explicit choices don't consult this. */
export function automaticallyRunnable(
  placement: Pick<TaskPlacement, "automaticEligible" | "available">,
): boolean {
  return placement.available && placement.automaticEligible !== false;
}

/**
 * Re-validates a (possibly stale) selection against the current placements:
 * the placement must be available, the model must still be in its catalog,
 * and option values are clamped to the live descriptors. Returns null when
 * the selection is no longer runnable.
 */
export function resolveExecutionSelection(
  candidate: TaskSelection | null | undefined,
  placements: readonly TaskPlacement[],
): TaskSelection | null {
  if (!candidate) return null;
  const placement = placements.find(
    (option) =>
      option.available &&
      option.environmentId === candidate.environmentId &&
      option.harnessInstanceId === candidate.harnessInstanceId,
  );
  const model = placement?.models.find(
    (descriptor) =>
      !descriptor.unavailableReason &&
      descriptor.providerId === candidate.modelSelection.providerId &&
      descriptor.modelId === candidate.modelSelection.modelId,
  );
  if (!placement || !model) return null;
  return {
    environmentId: placement.environmentId,
    harnessInstanceId: placement.harnessInstanceId,
    modelSelection: selectionForModel(model, candidate.modelSelection.options),
  };
}

/** The default selection a placement offers (its default model, default options). */
export function executionSelectionForPlacement(placement: TaskPlacement): TaskSelection {
  return {
    environmentId: placement.environmentId,
    harnessInstanceId: placement.harnessInstanceId,
    modelSelection: placement.modelSelection,
  };
}

/**
 * The account and model for new work on a computer: the newest choice remembered there while it
 * can still run, else that computer's default account, else any account a default may use. Null
 * when nothing on that computer can run yet (for example before signing in).
 */
export function selectionForExecutionComputer(input: {
  readonly environmentId: string;
  readonly history: readonly TaskSelection[];
  readonly placements: readonly TaskPlacement[];
}): TaskSelection | null {
  const envPlacements = input.placements.filter(
    (placement) => placement.environmentId === input.environmentId,
  );
  const remembered = input.history.find((entry) => entry.environmentId === input.environmentId);
  const resolved = resolveExecutionSelection(remembered, envPlacements);
  if (resolved) return resolved;
  const fallback =
    envPlacements.find((option) => automaticallyRunnable(option) && option.defaultAccount) ??
    envPlacements.find((option) => automaticallyRunnable(option));
  return fallback ? executionSelectionForPlacement(fallback) : null;
}
