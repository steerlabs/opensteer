import { chosenOn, isPersonsChoice, type ModelDefault } from "./execution-preferences.js";
import { includedAiModel, includedAiProvider } from "./included-ai.js";
import { isFreeModel } from "./free-models.js";
import {
  catalogDefaultModel,
  type SelectionCatalog,
  type SelectionModelDescriptor,
} from "./model-candidates.js";
import { findModel } from "./model-selection.js";
import {
  ModelSelectionSchema,
  sameProviderContinuationIdentity,
  type ModelSelection,
  type ProviderContinuationIdentity,
} from "./models.js";

/** An account and model on a computer, as a person chose it or a new task starts on it. */
export interface TaskSelection {
  readonly environmentId: string;
  readonly harnessInstanceId: string;
  readonly modelSelection: ModelSelection;
}

/**
 * The account a provider session runs on, as far as continuing it goes. A session that never
 * learned its continuation identity continues only on its own account.
 */
export interface SessionAccount {
  readonly harnessInstanceId: string;
  readonly continuationIdentity: ProviderContinuationIdentity | null;
}

/**
 * Whether a native session can carry on under an account: its own account while nothing says the
 * account now signs in as someone else, or another account that signs in to the same provider
 * identity. An identity not known yet decides nothing on its own account.
 */
export function canContinueSession(session: SessionAccount, account: SessionAccount): boolean {
  if (session.continuationIdentity && account.continuationIdentity)
    return sameProviderContinuationIdentity(
      session.continuationIdentity,
      account.continuationIdentity,
    );
  return session.harnessInstanceId === account.harnessInstanceId;
}

/**
 * What a Run does to its task's provider session as it starts, under the task's choice then:
 * `continue` it, `rebind` it to another account with the same provider identity, or `replace` it
 * with a new session that starts with the conversation so far. Choosing never touches a session;
 * only a starting Run does, so picking something and picking back changes nothing.
 */
export type SessionTransition = "continue" | "rebind" | "replace";

export function planSessionTransition(input: {
  /** The task's active session; null when it has none. */
  readonly session:
    | (SessionAccount & {
        readonly personalContext: boolean;
        /**
         * Whether an engine can take the session up: it names a native conversation to resume, or
         * no Run was ever bound to it. A Run that failed before its engine named one leaves neither.
         */
        readonly resumable: boolean;
      })
    | null;
  /** The task's chosen account, with its identity when the Home knows it. */
  readonly account: SessionAccount;
  /** Whether this Run may use the person's personal context. */
  readonly personalContext: boolean;
  /** The person asked for a fresh start, or the Run's message did. */
  readonly freshContext: boolean;
}): SessionTransition {
  const { account, session } = input;
  if (
    !session ||
    input.freshContext ||
    !session.resumable ||
    session.personalContext !== input.personalContext ||
    !canContinueSession(session, account)
  )
    return "replace";
  return session.harnessInstanceId === account.harnessInstanceId ? "continue" : "rebind";
}

/**
 * What choosing an account on a computer needs to know of it: whether a task can run on it now,
 * whether a default may land on it, its runnable models, and the selection it offers by default.
 * Every surface that picks one (the person's composer, the Home's own tasks) describes its
 * accounts this way and picks with the rules below.
 */
export interface TaskPlacement {
  readonly environmentId: string;
  readonly driverKind: string;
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

type Remembered = TaskSelection & { readonly picked?: boolean | undefined };

/**
 * Whether Opensteer may start this person on a free model by itself: only somebody who has no AI
 * of their own on any computer and never chose one. Everyone else gets there by picking it.
 */
export function startsOnFreeModels(person: {
  readonly defaultModel?: ModelDefault | undefined;
  readonly history: readonly Remembered[];
  /** What the AI accounts on all of the person's computers last reported. */
  readonly catalogs: readonly SelectionCatalog[];
}): boolean {
  // By what an account starts on, for not every free model says so by its name.
  const theirOwn = (catalog: SelectionCatalog) => {
    if (catalog.status !== "ready") return false;
    const start = catalogDefaultModel(catalog);
    if (start) return !isFreeModel(start);
    const usable = catalog.models.filter((model) => !model.unavailableReason);
    return usable.length > 0 && !usable.some(isFreeModel);
  };
  return (
    !person.defaultModel && !person.history.some(isPersonsChoice) && !person.catalogs.some(theirOwn)
  );
}

/** Where new work starts when nobody chose: the default account, else any a default may use. */
function startingPlacement(
  placements: readonly TaskPlacement[],
  freeModels: boolean,
): TaskPlacement | undefined {
  const usable = placements.filter(automaticallyRunnable);
  const own = usable.filter(({ modelSelection }) => !isFreeModel(modelSelection));
  const among = own.length > 0 || !freeModels ? own : usable;
  return among.find((option) => option.defaultAccount) ?? among[0];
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
  const model = placement && findModel(placement.models, candidate.modelSelection);
  if (!placement || !model || model.unavailableReason) return null;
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
 * The model the person set for new tasks, on the account of its engine that new work uses on this
 * computer. Null when nothing is set or no account there has it.
 */
export function selectionForDefaultModel(input: {
  readonly defaultModel?: ModelDefault | undefined;
  readonly environmentId: string;
  readonly placements: readonly TaskPlacement[];
}): TaskSelection | null {
  const { defaultModel, environmentId, placements } = input;
  if (!defaultModel) return null;
  const accounts = placements.filter(
    (option) =>
      option.environmentId === environmentId &&
      option.driverKind === defaultModel.driverKind &&
      automaticallyRunnable(option),
  );
  for (const { harnessInstanceId } of [
    ...accounts.filter((option) => option.defaultAccount),
    ...accounts.filter((option) => !option.defaultAccount),
  ]) {
    const { modelSelection } = defaultModel;
    const chosen = resolveExecutionSelection(
      { environmentId, harnessInstanceId, modelSelection },
      placements,
    );
    if (chosen) return chosen;
  }
  return null;
}

/** What new work runs on, or the person's choice it waits for: never another one in its place. */
export interface NewWorkChoice {
  readonly selection: TaskSelection | null;
  readonly blocked: TaskSelection | null;
}

/**
 * What new work on a computer runs on. The Home and every app ask here:
 *
 * 1. what the person picked for it;
 * 2. the model they set for new tasks, where an account there has it;
 * 3. what they chose there before: that same model while its account can't run, else the newest;
 * 4. where they chose nothing yet, an account of their own, or a free model (`startsOnFreeModels`).
 *
 * A choice is a decision, not a hint. One that can't run now is `blocked`: it stays, says what is
 * missing, and only the person puts another AI in its place.
 */
export function newWorkChoice(input: {
  readonly environmentId: string;
  readonly picked?: TaskSelection | null | undefined;
  readonly defaultModel?: ModelDefault | undefined;
  readonly history: readonly Remembered[];
  /** Every account there, whether or not it can run. */
  readonly placements: readonly TaskPlacement[];
  readonly freeModels: boolean;
}): NewWorkChoice {
  const { defaultModel, environmentId, picked } = input;
  const there = input.placements.filter((option) => option.environmentId === environmentId);
  const set = picked ? null : selectionForDefaultModel(input);
  if (set) return { blocked: null, selection: set };
  const before = chosenOn(input.history, environmentId);
  // A missing payer must not fall through to the most recent or first available account.
  if (!picked && defaultModel?.driverKind === "pi") {
    const wanted = defaultModel.modelSelection;
    const included = wanted.providerId === includedAiProvider;
    const otherPayer =
      wanted.providerId === "anthropic" &&
      wanted.modelId === includedAiModel &&
      (there.some((option) => option.modelSelection.providerId === includedAiProvider) ||
        before.some((option) => option.modelSelection.providerId === includedAiProvider));
    if (included || otherPayer) {
      const prior = before.find(
        ({ modelSelection }) =>
          modelSelection.providerId === wanted.providerId &&
          modelSelection.modelId === wanted.modelId,
      );
      const account = there.find(
        (option) =>
          option.driverKind === "pi" && option.modelSelection.providerId === wanted.providerId,
      );
      return {
        selection: null,
        blocked:
          prior ??
          (account
            ? {
                environmentId,
                harnessInstanceId: account.harnessInstanceId,
                modelSelection: wanted,
              }
            : null),
      };
    }
  }
  const waits = ({ harnessInstanceId, modelSelection }: TaskSelection) =>
    defaultModel?.modelSelection.modelId === modelSelection.modelId &&
    defaultModel.modelSelection.providerId === modelSelection.providerId &&
    !there.some((option) => option.available && option.harnessInstanceId === harnessInstanceId);
  const choice = picked ?? before.find(waits) ?? before[0];
  if (choice) {
    const selection = resolveExecutionSelection(choice, there);
    return { blocked: selection ? null : choice, selection };
  }
  const start = startingPlacement(there, input.freeModels);
  return { blocked: null, selection: start ? executionSelectionForPlacement(start) : null };
}
