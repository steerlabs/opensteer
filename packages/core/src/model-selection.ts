import type { ModelSelection } from "./models.js";
import type { SelectionModelDescriptor as HarnessModelDescriptor } from "./model-candidates.js";
import { accountRefusal, usable } from "./company-policy.js";

/** What `usable` asks about besides the model: the account and every limit in force. */
export type ModelAccess = Omit<Parameters<typeof usable>[0], "model">;

type ListedModel = Pick<
  HarnessModelDescriptor,
  "isDefault" | "modelId" | "providerId" | "unavailableReason"
> & { readonly needsContextWindow?: true | undefined; readonly withheld?: true | undefined };

/**
 * A catalog as everyone reads it: each model this account may not run says why. What the company
 * withholds says so whatever else is wrong with the model: putting that right would change nothing.
 * Onto a copy: the Runner's own catalog stays intact, so lifting a limit needs no new answer from
 * the computer.
 */
export function applyModelAccess<T extends { models: readonly ListedModel[] }>(
  catalog: T,
  access: ModelAccess,
): T {
  // Nothing limits this account, as on every Home whose person allows all models.
  if (!access.allowed && !access.account.models && !accountRefusal(access.account, access.policy))
    return catalog;
  let limited = false;
  const models = catalog.models.map((model) => {
    const answer = usable({ ...access, model });
    if (answer.ok || (model.unavailableReason && !answer.withheld)) return model;
    limited = true;
    if (!answer.withheld) return { ...model, unavailableReason: answer.reason };
    const { needsContextWindow: _notItsOnlyBlocker, ...rest } = model;
    return { ...rest, unavailableReason: answer.reason, withheld: true as const };
  });
  return limited ? { ...catalog, models: withCompanyDefault(models, access) } : catalog;
}

/**
 * The company's list may leave out the model the engine starts on. The account then starts on the
 * first model the company names that runs.
 */
function withCompanyDefault(
  models: readonly ListedModel[],
  { account }: ModelAccess,
): readonly ListedModel[] {
  const runs = models.filter((model) => !model.unavailableReason);
  if (!account.models || !runs.length || runs.some((model) => model.isDefault)) return models;
  const named = [...account.models].flatMap((id) => runs.filter((model) => model.modelId === id));
  return models.map((model) => ({ ...model, isDefault: model === named[0] }));
}

/** Compare the person's choice, independent of the endpoint's catalog-owned native id. */
export function sameModelSelection(left: ModelSelection, right: ModelSelection): boolean {
  return (
    left.providerId === right.providerId &&
    left.modelId === right.modelId &&
    Object.keys(left.options).length === Object.keys(right.options).length &&
    Object.entries(left.options).every(([id, value]) => right.options[id] === value)
  );
}

/** The listed model a choice names: by its id, else by an alias the list gives it. */
export function findModel<T extends Pick<HarnessModelDescriptor, "modelId" | "providerId">>(
  models: readonly (T & { readonly aliases?: readonly string[] | undefined })[],
  wanted: { readonly modelId: string; readonly providerId: string },
): T | undefined {
  const lab = models.filter((model) => model.providerId === wanted.providerId);
  const alias = wanted.modelId.toLowerCase();
  return (
    lab.find((model) => model.modelId === wanted.modelId) ??
    lab.find((model) => model.aliases?.some((name) => name.toLowerCase() === alias))
  );
}

/**
 * What a catalog says about a choice. `offered` and `unlisted` both run: store or run their
 * `selection`, never the one passed in, which may name the model by an old alias.
 */
export type ModelSelectionMatch<T extends HarnessModelDescriptor = HarnessModelDescriptor> =
  | { readonly kind: "offered"; readonly model: T; readonly selection: ModelSelection }
  /** Nobody lists this id. The engine gets it as it is and says no in its own words. */
  | { readonly kind: "unlisted"; readonly model?: undefined; readonly selection: ModelSelection }
  /** A limit rules it out (`usable`), it needs setting up, or the account has none of its lab. */
  | { readonly kind: "model-unavailable"; readonly reason: string }
  | {
      readonly kind: "option-unavailable";
      readonly model: T;
      readonly optionId: string;
    };

/**
 * Finds the model a choice names in an account's catalog. The list is advice and the engine
 * decides, so an id nobody lists is passed on where `usable` allows it. `access` is null only for a
 * list that already carries the limits (`applyModelAccess`), and there an unlisted id is refused.
 *
 * A `new` choice was just made against this catalog, so an option or value the model does not have
 * is refused, as is a lab the account has no models of. A `saved` choice was right when it was made:
 * a value the model no longer offers falls back to its default, and an option id it no longer lists
 * goes to the driver, which owns what it meant (Cursor reads the option tuples of older catalogs).
 */
export function matchModelSelection<T extends HarnessModelDescriptor>(
  models: readonly T[],
  selection: ModelSelection,
  choice: "saved",
  access: ModelAccess | null,
): Exclude<ModelSelectionMatch<T>, { readonly kind: "option-unavailable" }>;
export function matchModelSelection<T extends HarnessModelDescriptor>(
  models: readonly T[],
  selection: ModelSelection,
  choice: "new" | "saved",
  access: ModelAccess | null,
): ModelSelectionMatch<T>;
export function matchModelSelection<T extends HarnessModelDescriptor>(
  models: readonly T[],
  selection: ModelSelection,
  choice: "new" | "saved",
  access: ModelAccess | null,
): ModelSelectionMatch<T> {
  const model = findModel(models, selection);
  const answer = access && usable({ ...access, model: model ?? selection });
  if (answer?.ok === false) return { kind: "model-unavailable", reason: answer.reason };
  if (!model) {
    if (!access)
      return { kind: "model-unavailable", reason: "This account does not list this model" };
    if (
      choice === "new" &&
      !models.some((candidate) => candidate.providerId === selection.providerId)
    )
      return {
        kind: "model-unavailable",
        reason: `This account has no ${selection.providerId} models`,
      };
    return { kind: "unlisted", selection };
  }
  if (model.unavailableReason)
    return { kind: "model-unavailable", reason: model.unavailableReason };
  const options: ModelSelection["options"] = {};
  for (const [optionId, value] of Object.entries(selection.options)) {
    const descriptor = model.options.find(({ id }) => id === optionId);
    const listed =
      descriptor?.type === "toggle"
        ? typeof value === "boolean"
        : descriptor?.values.some((candidate) => candidate.value === value);
    if (choice === "new" && !listed) return { kind: "option-unavailable", model, optionId };
    if (listed !== false) options[optionId] = value;
  }
  return { kind: "offered", model, selection: { ...selection, modelId: model.modelId, options } };
}

export function modelOptionUnavailableMessage(
  match: Extract<ModelSelectionMatch, { kind: "option-unavailable" }>,
): string {
  const option = match.model.options.find(({ id }) => id === match.optionId);
  const takes = !option
    ? "; it takes no such option"
    : option.type === "toggle"
      ? "; it takes true or false"
      : `; it takes ${option.values.map(({ value }) => value).join(", ")}`;
  return `Model option ${match.optionId} is not available for ${match.model.displayName}${takes}`;
}

/**
 * The selection as the Host stores it: the caller's canonical pair and options,
 * with `nativeModelId` taken from the catalog descriptor of the account that
 * will run it. A client never gets a say in it — the native id is the Runner's
 * report of what its endpoint answers to, and a client that could set it could
 * point a Run at another model. The same rule applies when a selection travels
 * between accounts (a delegation): the parent's native id belongs to the
 * parent's endpoint, so the target's descriptor decides again. An unlisted
 * model has no descriptor, so it is stored without one.
 */
export function storedModelSelection(
  selection: ModelSelection,
  model: HarnessModelDescriptor | undefined,
): ModelSelection {
  const { nativeModelId: _supplied, ...requested } = selection;
  return {
    ...requested,
    ...(model?.nativeModelId === undefined ? {} : { nativeModelId: model.nativeModelId }),
  };
}

/**
 * What a dispatched Run executes: the stored selection against the live
 * catalog of the engine release that runs it, with every option it leaves out
 * stated at that model's default. A driver then always receives a complete
 * choice, so an engine that keeps the last value it was given (Codex keeps a
 * thread's reasoning level and speed) is told the default rather than left on
 * an earlier Run's choice. A model no longer listed keeps the native id the
 * Host stored while it was.
 */
export function runModelSelection(
  selection: ModelSelection,
  model: HarnessModelDescriptor | undefined,
): ModelSelection {
  if (!model) return selection;
  const stored = storedModelSelection(selection, model);
  const defaults = model.options.flatMap((option) =>
    option.defaultValue === undefined ? [] : [[option.id, option.defaultValue] as const],
  );
  return { ...stored, options: { ...Object.fromEntries(defaults), ...stored.options } };
}
