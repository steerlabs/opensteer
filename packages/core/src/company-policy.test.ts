import { describe, expect, it } from "vitest";
import {
  accountRefusal,
  companyAccountTrouble,
  companyHomeSays,
  companyPolicy,
  notAllowedBy,
  usable,
} from "./company-policy.js";
import type { AllowedModels } from "./execution-preferences.js";
import type { CompanyOnly } from "./models.js";

const policy = (...only: CompanyOnly[]) =>
  companyPolicy({ limits: { access: null, companyOnly: only } }, "Acme");
const personal = { providedBy: null, models: null };
const company = (...models: string[]) => ({
  providedBy: "acme-ai",
  models: models.length ? new Set(models) : null,
});
const model = { providerId: "openai", modelId: "gpt-6-luna" };
const allowed = [{ providerId: "anthropic" }] as AllowedModels;
const yes = { ok: true };
/** The company's refusal; the person's own limit does not say `withheld`. */
const no = (reason: string) => ({ ok: false, reason, withheld: true });

describe("whether an account may be used with a model", () => {
  it("is yes for a person without a company and without limits of their own", () => {
    expect(usable({ account: personal, model, allowed: null, policy: null })).toEqual(yes);
  });

  it("keeps the person's own limit, for the company's accounts too", () => {
    const own = { ok: false, reason: "This model is disabled in AI settings." };
    expect(usable({ account: personal, model, allowed, policy: null })).toEqual(own);
    expect(usable({ account: company(), model, allowed, policy: policy() })).toEqual(own);
    expect(
      usable({
        account: personal,
        model,
        allowed: [{ providerId: "openai" }] as AllowedModels,
        policy: null,
      }),
    ).toEqual(yes);
  });

  it("refuses a personal account only while the company allows its own alone", () => {
    const input = { account: personal, model, allowed: null };
    expect(usable({ ...input, policy: policy("plugins", "agents", "computers") })).toEqual(yes);
    expect(usable({ ...input, policy: policy("accounts") })).toEqual(no("Not allowed by Acme."));
    expect(
      usable({ account: company(), model, allowed: null, policy: policy("accounts") }),
    ).toEqual(yes);
  });

  it("holds a company account to the models its rules name", () => {
    const input = { allowed: null, policy: policy() };
    expect(usable({ ...input, account: company("gpt-6-luna"), model })).toEqual(yes);
    expect(usable({ ...input, account: company("acme-large"), model })).toEqual(
      no("Not allowed by Acme."),
    );
  });

  it("runs nothing on an account whose rules name no model", () => {
    const account = { providedBy: "acme-ai", models: new Set<string>() };
    expect(usable({ account, model, allowed: null, policy: policy() })).toEqual(
      no("Not allowed by Acme."),
    );
  });

  it("says that an account waits while the company is suspended, not that it is gone", () => {
    const account = { ...company("gpt-6-luna"), withheld: "suspended" as const };
    expect(usable({ account, model, allowed, policy: policy() })).toEqual(
      no("Acme's settings on this computer can't be used right now, so this AI account waits."),
    );
    expect(usable({ account, model, allowed: null, policy: null })).toEqual(
      no(
        "Your company's settings on this computer can't be used right now, so this AI account waits.",
      ),
    );
  });

  it("refuses an account the company sends no key for", () => {
    const account = { ...company("gpt-6-luna"), withheld: "no-key" as const };
    expect(usable({ account, model, allowed, policy: policy() })).toEqual(
      no("There is no key from Acme for this AI account."),
    );
  });

  it("refuses an account the company took back, also once there is no company", () => {
    const account = { ...company("gpt-6-luna"), withheld: "taken-back" as const };
    expect(usable({ account, model, allowed: null, policy: policy() })).toEqual(
      no("Acme no longer provides this AI account."),
    );
    expect(usable({ account, model, allowed: null, policy: null })).toEqual(
      no("Your company no longer provides this AI account."),
    );
  });

  it("gives the reason the person cannot change before their own", () => {
    expect(usable({ account: personal, model, allowed, policy: policy("accounts") })).toEqual(
      no("Not allowed by Acme."),
    );
  });
});

describe("what an engine's answer about a company's account comes to", () => {
  const trouble = (status: "authentication-required" | "error" | "unavailable", detail: string) =>
    companyAccountTrouble({ driverKind: "codex", name: "Acme AI" }, { status, detail });
  const cases = [
    // Only these are final: work on the account ends.
    ["unavailable", "ai.acme.com did not return a model list: it answered HTTP 401", "refused"],
    ["authentication-required", "Add an API key", "refused"],
    ["authentication-required", "ai.acme.com rejected the API key", "refused"],
    ["unavailable", "Harness driver codex is not installed", "engine-missing"],
    ["unavailable", "Opensteer needs Codex >= 0.200.0", "engine-outdated"],
    // A moment: whatever may be over soon.
    ["unavailable", "ai.acme.com did not answer within 60 seconds", "unreachable", "error"],
    ["unavailable", "ai.acme.com answered with HTTP 503.", "unreachable", "error"],
    ["unavailable", "ai.acme.com answered with HTTP 403.", "unreachable", "error"],
    ["unavailable", "ai.acme.com reported no models", "no-models", "error"],
    ["error", "Codex could not start", "engine-missing"],
  ] as const;

  it("ends work only for a refused key and an engine that is missing or too old", () => {
    for (const [status, detail, code, becomes = status] of cases)
      expect(trouble(status, detail), detail).toMatchObject({
        code: `account-${code}`,
        status: becomes,
      });
  });

  it("names the company account whose key the gateway rejected", () => {
    expect(
      trouble("authentication-required", "ai.acme.com rejected this API key. Enter another key.")
        .detail,
    ).toBe("The key for Acme AI was refused.");
  });

  it("is the same of an answer that is in our own words already", () => {
    for (const [status, detail] of cases) {
      const said = trouble(status, detail);
      expect(said.detail).not.toContain("ai.acme.com");
      expect(trouble(said.status, said.detail), said.detail).toEqual(said);
    }
  });
});

it("says of an account why none of its models runs, in the words each of them says it with", () => {
  const accounts = [
    [personal, null, null],
    [personal, policy(), null],
    [personal, policy("accounts"), "Not allowed by Acme."],
    [company(), policy("accounts"), null],
    // That a model is not among those the rules name says nothing of the account.
    [company("acme-large"), policy("accounts"), null],
    [
      { ...company(), withheld: "no-key" as const },
      policy(),
      "There is no key from Acme for this AI account.",
    ],
    [
      { ...company(), withheld: "taken-back" as const },
      null,
      "Your company no longer provides this AI account.",
    ],
  ] as const;
  for (const [account, rules, reason] of accounts) {
    expect(accountRefusal(account, rules)).toBe(reason);
    if (reason) expect(usable({ account, model, allowed, policy: rules })).toEqual(no(reason));
  }
});

it("makes one policy of what the rules limit", () => {
  expect(
    companyPolicy({ limits: { access: "auto", companyOnly: ["agents", "agents"] } }, "Acme"),
  ).toEqual({ by: "Acme", access: "auto", only: new Set(["agents"]) });
  expect(notAllowedBy({ by: "Acme Inc." })).toBe("Not allowed by Acme Inc.");
});

it("says until when work goes on for a computer its company does not know any more", () => {
  const says = (hours: number | null) => companyHomeSays.forgotten("Acme", hours);
  expect([null, 5, 1, 0].map(says)).toEqual([
    "Acme doesn't know this computer any more. Join again.",
    "Acme doesn't know this computer any more. Join again. Work goes on for 5 more hours.",
    "Acme doesn't know this computer any more. Join again. Work goes on for 1 more hour.",
    "Acme doesn't know this computer any more, so new work waits. Join again, and it goes on.",
  ]);
});
