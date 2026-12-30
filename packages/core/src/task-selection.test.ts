import { describe, expect, it } from "vitest";
import { ModelDefaultSchema } from "./execution-preferences.js";
import {
  canContinueSession,
  planSessionTransition,
  newWorkChoice,
  startsOnFreeModels,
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

describe("newWorkChoice", () => {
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
    const { selection: chosen } = newWorkChoice({
      environmentId: "mac",
      defaultModel,
      freeModels: true,
      history,
      placements: [placement("a", ["claude-haiku-5", "claude-opus-6"]), ...rest],
    });
    return [chosen?.harnessInstanceId, chosen?.modelSelection.modelId];
  };

  it("never spends on another Pi account for the same Haiku default, even after expiry", () => {
    const id = "claude-haiku-5-5";
    const ours = ModelSelectionSchema.parse({ ...selection(id), providerId: "opensteer-included" });
    const theirs = placement("personal", [id], { driverKind: "pi", defaultAccount: true });
    const included = placement("included", [id], {
      driverKind: "pi",
      modelSelection: ours,
      models: theirs.models.map((model) => ({ ...model, providerId: ours.providerId })),
    });
    const choose = (
      modelSelection: typeof ours,
      placements: TaskPlacement[],
      picked?: TaskPlacement,
    ) =>
      newWorkChoice({
        defaultModel: ModelDefaultSchema.parse({ driverKind: "pi", modelSelection }),
        environmentId: "mac",
        placements,
        history: [],
        freeModels: false,
        picked,
      });
    expect(choose(ours, [theirs, included]).selection?.harnessInstanceId).toBe("included");
    expect(choose(ours, [theirs, { ...included, available: false }]).selection).toBeNull();
    expect(choose(ours, [theirs]).selection).toBeNull();
    expect(choose(selection(id), [included]).selection).toBeNull();
    expect(choose(ours, [theirs], theirs).selection?.harnessInstanceId).toBe("personal");
  });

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

  const free = ModelSelectionSchema.parse({
    modelId: "hy4-flash-free",
    options: {},
    providerId: "opencode",
  });
  const starter = placement("starter", ["hy4-flash-free"], {
    defaultAccount: true,
    driverKind: "opencode",
    modelSelection: free,
    models: [{ ...free, displayName: "Hy4.1 flash Free", isDefault: true, options: [] }],
  });
  const chose = (harnessInstanceId: string, modelId: string, environmentId = "mac") => ({
    environmentId,
    harnessInstanceId,
    modelSelection: selection(modelId),
  });
  const next = (input: Partial<Parameters<typeof newWorkChoice>[0]>) => {
    const choice = newWorkChoice({
      environmentId: "mac",
      freeModels: true,
      history: [],
      placements: [],
      ...input,
    });
    return {
      blocked: choice.blocked?.modelSelection.modelId,
      runs: choice.selection?.harnessInstanceId,
    };
  };

  it("leaves the free model it started on by itself once the person has their own account", () => {
    // Added beside its engine's default account, as the web's "Add account" does.
    const own = placement("own", ["claude-opus-6"]);
    const last = { environmentId: "mac", harnessInstanceId: "starter", modelSelection: free };
    const after = (entry: typeof last & { picked?: true }, ...placements: TaskPlacement[]) =>
      next({ history: [entry], placements }).runs;
    expect(after(last, starter)).toBe("starter");
    expect(after(last, own, starter)).toBe("own");
    expect(after(last, starter, own)).toBe("own");
    // Picked, it stays.
    expect(after({ ...last, picked: true }, own, starter)).toBe("starter");
  });

  it("keeps a choice whose account can't run, and never starts on another AI in its place", () => {
    const signedOut = placement("a", ["claude-opus-6"], { available: false, models: [] });
    const other = placement("other", ["gpt-6"], { driverKind: "codex", defaultAccount: true });
    const history = [chose("a", "claude-opus-6"), chose("other", "gpt-6")];
    const kept = { blocked: "claude-opus-6", runs: undefined };
    expect(next({ history, placements: [signedOut, other, starter] })).toEqual(kept);
    // Gone altogether, as on a computer that has no such account yet.
    expect(next({ history, placements: [other, starter] })).toEqual(kept);
    // A pick for this one task as well.
    const picked = chose("a", "claude-opus-6");
    expect(next({ picked, placements: [signedOut, other] })).toEqual(kept);
    expect(
      next({ picked: chose("other", "gpt-6"), history, placements: [signedOut, other] }),
    ).toEqual({ blocked: undefined, runs: "other" });
  });

  it("waits for the model set for new tasks where it ran before, not for one that is gone", () => {
    const defaultModel = wanted("claude-opus-6");
    const other = placement("other", ["gpt-6"], { driverKind: "codex", defaultAccount: true });
    const history = [chose("other", "gpt-6"), chose("a", "claude-opus-6")];
    const signedOut = placement("a", ["claude-opus-6"], { available: false, models: [] });
    expect(next({ defaultModel, history, placements: [signedOut, other] })).toEqual({
      blocked: "claude-opus-6",
      runs: undefined,
    });
    // Its account runs and no longer has it: the newest choice goes on.
    const without = placement("a", ["claude-haiku-5"]);
    expect(next({ defaultModel, history, placements: [without, other] }).runs).toBe("other");
  });

  it("starts on the person's own account where they chose nothing yet", () => {
    const history = [chose("a", "claude-opus-6", "studio")];
    const other = placement("other", ["gpt-6"], { driverKind: "codex", defaultAccount: true });
    const signedOut = placement("b", ["claude-opus-6"], { available: false, models: [] });
    const placements = [signedOut, starter, other];
    const own = { blocked: undefined, runs: "other" };
    expect(next({ freeModels: false, history, placements })).toEqual(own);
    expect(
      next({ defaultModel: wanted("claude-opus-6"), freeModels: false, history, placements }),
    ).toEqual(own);
    // Nothing of their own there: they choose, rather than land on a free model.
    expect(next({ freeModels: false, history, placements: [signedOut, starter] })).toEqual({
      blocked: undefined,
      runs: undefined,
    });
  });

  it("starts only somebody without any AI of their own on a free model", () => {
    const catalog = (modelSelection: typeof free, status = "ready") => ({
      models: [{ ...modelSelection, displayName: "", isDefault: true, options: [] }],
      status,
    });
    const newcomer = { catalogs: [catalog(free)], history: [] };
    expect(startsOnFreeModels(newcomer)).toBe(true);
    // Beside it a free model whose name doesn't say so. It is no account of theirs either.
    const unnamed = { ...selection("grok-code"), displayName: "", isDefault: false, options: [] };
    const models = [...catalog(free).models, unnamed];
    expect(startsOnFreeModels({ ...newcomer, catalogs: [{ models, status: "ready" }] })).toBe(true);
    // Nor is one that only lists its models: nobody is signed in, or none of them can run.
    const opus = catalog(selection("claude-opus-6")).models[0]!;
    for (const theirs of [
      { models: [opus], status: "authentication-required" },
      { models: [{ ...opus, unavailableReason: "Not in your plan" }], status: "ready" },
    ])
      expect(startsOnFreeModels({ ...newcomer, catalogs: [theirs] })).toBe(true);
    // An endpoint of theirs without a default model is.
    const endpoint = { models: [{ ...opus, isDefault: false }], status: "ready" };
    expect(startsOnFreeModels({ ...newcomer, catalogs: [endpoint] })).toBe(false);
    // The one it started on by itself is no choice.
    const started = { environmentId: "mac", harnessInstanceId: "starter", modelSelection: free };
    expect(startsOnFreeModels({ ...newcomer, history: [started] })).toBe(true);
    for (const known of [
      { history: [{ ...started, picked: true }] },
      { history: [chose("a", "claude-opus-6", "studio")] },
      { defaultModel: wanted("claude-opus-6") },
      { catalogs: [catalog(free), catalog(selection("claude-opus-6"))] },
    ])
      expect(startsOnFreeModels({ ...newcomer, ...known })).toBe(false);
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
