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
 * it: a free model that isn't here counts as one whose maker may use it.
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
  readonly providerId: string;
}

/** One of OpenCode's free models, which need no account and so can answer a first task. */
export function isFreeModel(model: NamedModel): boolean {
  return (
    model.providerId === "opencode" &&
    (model.modelId === "big-pickle" || model.modelId.endsWith("-free"))
  );
}

/** What the model menu says of a free model, and nothing of any other. */
export function freeModelLine(model: NamedModel): string | null {
  if (!isFreeModel(model)) return null;
  const terms = freeModelTerms[model.modelId];
  const keeps = terms ? terms.keeps : "What you write may be used to improve it.";
  return `Free, from OpenCode.${keeps ? ` ${keeps}` : ""}`;
}
