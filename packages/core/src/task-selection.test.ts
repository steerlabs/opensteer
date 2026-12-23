import { describe, expect, it } from "vitest";
import { canContinueSession, planSessionTransition } from "./task-selection.js";
import { ProviderContinuationIdentitySchema } from "./models.js";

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
    startsFresh: false,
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
    expect(plan({ startsFresh: true })).toBe("replace");
    expect(plan({ startsFresh: true, account: personalSameLogin })).toBe("replace");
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
