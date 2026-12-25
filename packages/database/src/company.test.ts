import { parseCompanyRules, usable } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import {
  Company,
  companyElsewhere,
  companyFromElsewhere,
  companyInForce,
  companyOf,
  shareCompany,
  SharedCompany,
  wholeCompanyOf,
} from "./company.js";
import { putCompanyInForce } from "./company.test-support.js";
import { quietDatabase } from "./quiet-database.test-support.js";

const home = () => quietDatabase();
const account = { name: "Acme AI", engine: "codex", source: "openai", secret: "acme-ai" };
const secrets = { "acme-ai": "sk-acme" };

describe("the company of a Home", () => {
  it("answers nobody until somebody says whether there is one", () => {
    const company = new Company();
    const heard = vi.fn();
    company.subscribe(heard);
    for (const ask of [() => company.current, () => company.policy, () => company.account("ai")])
      expect(ask).toThrow("Nobody has said yet whether this Home belongs to a company");
    company.set(null);
    expect(company.policy).toBeNull();
    // There was nothing to hear of before either.
    expect(heard).not.toHaveBeenCalled();
  });

  it("is none once that was said", () => {
    const company = wholeCompanyOf(home());
    expect(company.current).toBeNull();
    expect(company.policy).toBeNull();
    expect(company.account(null)).toEqual({ providedBy: null, models: null });
  });

  it("is the same one inside a transaction and another one for another Home", async () => {
    const database = home();
    putCompanyInForce(database, { name: "Acme", limits: { access: "auto" } });
    await database.transaction().execute(async (transaction) => {
      expect(companyOf(transaction)).toBe(companyOf(database));
      expect(companyOf(transaction).policy).toEqual({
        by: "Acme",
        access: "auto",
        only: new Set(),
      });
    });
    expect(companyOf(home()).current).toBeNull();
  });

  it("is only what was sent of it in another process, and says so to whoever wants the rest", () => {
    const here = putCompanyInForce(
      home(),
      {
        name: "Acme",
        accounts: { ai: account },
        plugins: { crm: { mcp: "https://crm.acme.com", required: true } },
        limits: { access: "auto" },
      },
      { secrets },
    );
    const sent = JSON.parse(JSON.stringify(companyElsewhere(here))) as ReturnType<
      typeof companyElsewhere
    >;
    const there = home();
    const company = new SharedCompany();
    shareCompany(there, company);
    company.set(companyFromElsewhere(sent));
    const { current, policy } = companyOf(there);
    expect(policy).toEqual(here.policy);
    expect(current).toEqual({
      rules: {
        limits: { access: "auto", companyOnly: [] },
        plugins: new Map([["crm", { required: true, accounts: {} }]]),
      },
      policy: here.policy,
      suspended: false,
      held: null,
      closed: false,
    });
    // @ts-expect-error The compiler refuses what was not sent, here an AI account.
    expect(current?.rules?.accounts).toBeUndefined();
    expect(() => wholeCompanyOf(there)).toThrow("Only the Home's own process has all");
  });

  it("changes as one value and tells every reader once, when it can be read", () => {
    const database = home();
    const company = wholeCompanyOf(database);
    const heard = vi.fn(() => company.current?.secrets.get("acme-ai"));
    const stop = company.subscribe(heard);
    const first = putCompanyInForce(
      database,
      { accounts: { ai: account } },
      { secrets: { "acme-ai": "sk-1" } },
    );
    expect(heard).toHaveLastReturnedWith("sk-1");
    company.set(first);
    expect(heard).toHaveBeenCalledTimes(1);
    company.set(null);
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
    putCompanyInForce(database, {});
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it("answers for an account by the rules in force, and refuses one they do not name", () => {
    const database = home();
    const company = wholeCompanyOf(database);
    const runs = (providedBy: string | null, modelId: string) =>
      usable({
        account: company.account(providedBy),
        model: { providerId: "openai", modelId },
        allowed: null,
        policy: company.policy,
      });
    const settings = {
      name: "Acme",
      accounts: { ai: { ...account, models: { "gpt-6-luna": {} } }, all: account },
      limits: { companyOnly: ["accounts"] },
    };
    putCompanyInForce(database, settings);
    // Named without its key: refused in the same step, and not a word about its models.
    expect(runs("ai", "gpt-6-luna")).toEqual({
      ok: false,
      reason: "There is no key from Acme for this AI account.",
      withheld: true,
    });
    putCompanyInForce(database, settings, { secrets });
    expect(runs("ai", "gpt-6-luna")).toEqual({ ok: true });
    expect(runs("ai", "gpt-6-sol")).toEqual({
      ok: false,
      reason: "Not allowed by Acme.",
      withheld: true,
    });
    expect(runs("all", "gpt-6-sol")).toEqual({ ok: true });
    expect(runs(null, "gpt-6-sol")).toEqual({
      ok: false,
      reason: "Not allowed by Acme.",
      withheld: true,
    });
    const gone = {
      ok: false,
      reason: "Acme no longer provides this AI account.",
      withheld: true,
    };
    expect(runs("other", "gpt-6-sol")).toEqual(gone);
    // The company ended: the person's own accounts work again, its accounts are on their way out.
    putCompanyInForce(database, null);
    expect(runs(null, "gpt-6-sol")).toEqual({ ok: true });
    expect(runs("ai", "gpt-6-luna")).toEqual({
      ok: false,
      reason: "Your company no longer provides this AI account.",
      withheld: true,
    });
  });

  it("runs nothing of a suspended company, and keeps what it said", () => {
    const database = home();
    const company = wholeCompanyOf(database);
    const settings = { name: "Acme", accounts: { ai: account }, limits: { access: "auto" } };
    const model = { providerId: "openai", modelId: "gpt-6-sol" };
    const runs = () =>
      usable({
        account: company.account("ai"),
        model,
        allowed: null,
        policy: company.policy,
      }).ok;
    expect(putCompanyInForce(database, settings, { secrets }).suspended).toBe(false);
    expect(runs()).toBe(true);
    putCompanyInForce(database, settings, { secrets, suspended: true });
    expect(company.current).toMatchObject({ suspended: true, rules: { name: "Acme" } });
    expect(company.policy?.access).toBe("auto");
    expect(runs()).toBe(false);
    // A Home that started like this has no last good rules, and still takes nothing back.
    putCompanyInForce(database, null, { suspended: true });
    expect(company.current).toMatchObject({ suspended: true, rules: null });
    expect(runs()).toBe(false);
  });

  it("calls the company what its rules say, else what it said when this Home joined", () => {
    const rules = (settings: object) => {
      const parsed = parseCompanyRules({
        revision: "r1",
        files: { "settings.json": JSON.stringify(settings) },
      });
      if (!parsed.ok) throw new Error(parsed.problem);
      return parsed.rules;
    };
    const by = (settings: object, name?: string) =>
      companyInForce({ rules: rules(settings), ...(name ? { name } : {}) }).policy?.by;
    expect(by({ name: "Acme" }, "Acme Holding")).toBe("Acme");
    expect(by({}, "Acme Holding")).toBe("Acme Holding");
    expect(by({})).toBe("your company");
  });
});
