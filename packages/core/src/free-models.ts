interface FreeModelTerms {
  /** What the maker keeps of what a person writes, in the person's words. Null: nothing. */
  readonly keeps: string | null;
  readonly says: string;
  readonly page: string;
  readonly read: string;
}
const zen = { page: "https://opencode.ai/docs/zen/", read: "2026-12-24" };

/**
 * What the makers of OpenCode's free models say they do with what people write. The one place for
 * it: a free model that isn't here counts as one whose maker may use it. Opensteer starts on the
 * first one here that keeps nothing, when the person has chosen none and has no account of their own.
 */
const freeModelTerms: Readonly<Record<string, FreeModelTerms>> = {
  "hy4-flash-free": {
    keeps: null,
    says: "Its provider follows a zero-retention policy and does not use your data for model training.",
    ...zen,
  },
  "deepseek-v4.1-flash-free": {
    keeps: null,
    says: "Its provider follows a zero-retention policy and does not use your data for model training.",
    ...zen,
  },
  "muse-ember-1.1-free": {
    keeps: "What you write is kept for 30 days.",
    says: "Not used for model training. Data is retained for 30 days.",
    ...zen,
  },
};

interface NamedModel {
  readonly modelId: string;
}

/**
 * One of OpenCode's free models, which need no account and so can answer a first task. They are
 * told by name, whoever's account lists them; OpenCode's driver knows the price and catches one
 * whose name doesn't say it.
 */
export function isFreeModel(model: NamedModel): boolean {
  return model.modelId === "big-pickle" || model.modelId.endsWith("-free");
}

/** What the model menu says of a free model nobody has read about. */
export const unreadFreeModelLine = "Free, from OpenCode. What you write may be used to improve it.";

/** What a person reads when a free model answers no more. Its maker doesn't say for how long. */
export const freeModelUsedUp = {
  title: "The free model is used up for now",
  signIn: "Sign in to your own AI to go on.",
} as const;

/** What a person reads while nothing answers at a free model's address, and when Opensteer gives up. */
export const freeModelUnreachable = {
  title: "The free model can't be reached right now",
  detail: "Try again in a moment, or sign in to your own AI.",
} as const;

/** What the model menu says of a free model, and nothing of any other. */
export function freeModelLine(model: NamedModel): string | null {
  if (!isFreeModel(model)) return null;
  const terms = freeModelTerms[model.modelId];
  if (!terms) return unreadFreeModelLine;
  return `Free, from OpenCode.${terms.keeps ? ` ${terms.keeps}` : ""}`;
}

/**
 * What Opensteer starts on by itself where an engine recommends `recommended`: a free model only
 * when its maker keeps nothing. Null when there is none, and the person has to choose.
 */
export function pickedByItself<T extends NamedModel>(
  models: readonly T[],
  recommended: T | undefined,
): T | null {
  if (!recommended || !isFreeModel(recommended)) return recommended ?? null;
  for (const [modelId, { keeps }] of Object.entries(freeModelTerms)) {
    const model = models.find((entry) => entry.modelId === modelId && isFreeModel(entry));
    if (model && keeps === null) return model;
  }
  return null;
}
