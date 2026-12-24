/** One of OpenCode's free models, which need no account and so can answer a first task. */
export function isFreeModel(model: {
  readonly modelId: string;
  readonly providerId: string;
}): boolean {
  return (
    model.providerId === "opencode" &&
    (model.modelId === "big-pickle" || model.modelId.endsWith("-free"))
  );
}
