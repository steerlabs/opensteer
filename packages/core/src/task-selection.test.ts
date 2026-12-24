import { describe, expect, it } from "vitest";
import { ModelDefaultSchema } from "./execution-preferences.js";
import {
  canContinueSession,
  planSessionTransition,
  selectionForExecutionComputer,
  type TaskPlacement,
} from "./task-selection.js";
import { ModelSelectionSchema, ProviderContinuationIdentitySchema } from "./models.js";

const identity = (key: string, driverKind = "codex") =>
  ProviderContinuationIdentitySchema.parse({
    driverKind,
    continuationKey: `runner:v1:${key.repeat(43)}`,
  });
const personal = { harnessInstanceId: "personal", continuationIdentity: identity("a") };
const personalSameLogin = {
  harnessInstanceId: "personal-copy",
  continuationIdentity: identity("a"),
};
const work = { harnessInstanceId: "work", continuationIdentity: identity("b") };
const session = { ...personal, personalContext: true, resumable: true };
const plan = (input: Partial<Parameters<typeof planSessionTransition>[0]>) =>
  planSessionTransition({
    session,
    account: personal,
    personalContext: true,
    freshContext: false,
    ...input,
  });

describe("planSessionTransition", () => {
  it("continues the session on its own account", () => {
    expect(plan({})).toBe("continue");
    // An account whose identity the Home does not know yet keeps its own session; binding checks it.
    expect(plan({ account: { ...personal, continuationIdentity: null } })).toBe("continue");
    expect(plan({ session: { ...session, continuationIdentity: null } })).toBe("continue");
  });

  it("moves the session to another account signed in to the same provider identity", () => {
    expect(plan({ account: personalSameLogin })).toBe("rebind");
  });

  it("starts a new session when nothing native can carry over", () => {
    expect(plan({ session: null })).toBe("replace");
    expect(plan({ account: work })).toBe("replace");
    // A Run was bound to it, and its engine never named a conversation to resume.
    expect(plan({ session: { ...session, resumable: false } })).toBe("replace");
    // The account now signs in as someone else.
    expect(plan({ account: { ...personal, continuationIdentity: identity("c") } })).toBe("replace");
    // Another account whose identity is unknown cannot be shown to be the same login.
    expect(plan({ account: { ...personalSameLogin, continuationIdentity: null } })).toBe("replace");
    expect(plan({ session: { ...session, continuationIdentity: null }, account: work })).toBe(
      "replace",
    );
  });

  it("starts a new session when asked, or when the Run's personal context differs", () => {
    expect(plan({ freshContext: true })).toBe("replace");
    expect(plan({ freshContext: true, account: personalSameLogin })).toBe("replace");
    expect(plan({ personalContext: false })).toBe("replace");
  });
});

describe("canContinueSession", () => {
  it("compares provider identities when both are known, else accounts", () => {
    expect(canContinueSession(personal, personalSameLogin)).toBe(true);
    expect(canContinueSession(personal, work)).toBe(false);
    expect(canContinueSession(personal, { ...work, harnessInstanceId: "personal" })).toBe(false);
    expect(canContinueSession({ ...personal, continuationIdentity: null }, personal)).toBe(true);
    expect(canContinueSession({ ...personal, continuationIdentity: null }, work)).toBe(false);
  });
});

describe("selectionForExecutionComputer", () => {
  const selection = (modelId: string, options = {}) =>
    ModelSelectionSchema.parse({ modelId, options, providerId: "anthropic" });
  const placement = (
    harnessInstanceId: string,
    models: readonly string[],
    extra: Partial<TaskPlacement> = {},
  ): TaskPlacement => ({
    available: true,
    defaultAccount: false,
    driverKind: "claude",
    environmentId: "mac",
    harnessInstanceId,
    modelSelection: selection(models[0]!),
    models: models.map((modelId) => ({
      ...selection(modelId),
      aliases: modelId === "claude-opus-6" ? ["opus"] : [],
      displayName: modelId,
      isDefault: false,
      options: [{ id: "fast", type: "toggle", defaultValue: false }],
    })),
    ...extra,
  });
  const history = [
    { environmentId: "mac", harnessInstanceId: "a", modelSelection: selection("claude-haiku-5") },
  ];
  const wanted = (modelId: string, driverKind = "claude") =>
    ModelDefaultSchema.parse({ driverKind, modelSelection: selection(modelId, { fast: true }) });
  const start = (defaultModel: ReturnType<typeof wanted> | undefined, ...rest: TaskPlacement[]) => {
    const chosen = selectionForExecutionComputer({
      environmentId: "mac",
      defaultModel,
      history,
      placements: [placement("a", ["claude-haiku-5", "claude-opus-6"]), ...rest],
    });
    return [chosen?.harnessInstanceId, chosen?.modelSelection.modelId];
  };

  it("starts on the model set for new tasks before the one used last", () => {
    expect(start(undefined)).toEqual(["a", "claude-haiku-5"]);
    expect(start(wanted("claude-opus-6"))).toEqual(["a", "claude-opus-6"]);
    expect(start(wanted("opus"))).toEqual(["a", "claude-opus-6"]);
  });

  it("uses the engine's default account that has it, and never one kept out of defaults", () => {
    const main = placement("b", ["claude-opus-6"], { defaultAccount: true });
    expect(start(wanted("claude-opus-6"), main)).toEqual(["b", "claude-opus-6"]);
    expect(
      start(
        wanted("claude-fable-6"),
        placement("c", ["claude-fable-6"], { automaticEligible: false }),
      ),
    ).toEqual(["a", "claude-haiku-5"]);
  });

  it("leaves the free model it started on by itself once the person has their own account", () => {
    const free = ModelSelectionSchema.parse({
      modelId: "big-pickle",
      options: {},
      providerId: "opencode",
    });
    const starter = placement("starter", ["big-pickle"], {
      defaultAccount: true,
      modelSelection: free,
      models: [{ ...free, displayName: "Big Pickle", isDefault: true, options: [] }],
    });
    // Added beside its engine's default account, as the web's "Add account" does.
    const own = placement("own", ["claude-opus-6"]);
    const last = { environmentId: "mac", harnessInstanceId: "starter", modelSelection: free };
    const next = (entry: typeof last & { picked?: true }, ...placements: TaskPlacement[]) =>
      selectionForExecutionComputer({ environmentId: "mac", history: [entry], placements })
        ?.harnessInstanceId;
    expect(next(last, starter)).toBe("starter");
    expect(next(last, own, starter)).toBe("own");
    expect(next(last, starter, own)).toBe("own");
    // Picked, it stays.
    expect(next({ ...last, picked: true }, own, starter)).toBe("starter");
  });

  it("falls back where no account there has it", () => {
    expect(start(wanted("claude-opus-9"))).toEqual(["a", "claude-haiku-5"]);
    expect(start(wanted("claude-opus-6", "codex"))).toEqual(["a", "claude-haiku-5"]);
    expect(
      start(
        wanted("claude-fable-6"),
        placement("d", ["claude-fable-6"], { environmentId: "linux" }),
      ),
    ).toEqual(["a", "claude-haiku-5"]);
  });
});
