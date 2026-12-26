import { randomBytes } from "node:crypto";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CloudComputerSecretCipher } from "../cloud-computers/secret-cipher.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { openOidcConfig } from "./company-sign-in.js";
import { checkProblems, CompanyStore } from "./company-store.js";
import { answerLookups } from "./lookups.test-support.js";
import { ScriptedProvider } from "./scripted-provider.test-support.js";

const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// It needs the Account's PostgreSQL, which only pnpm test:integration provides.
const integration = databaseUrl ? describe : describe.skip;

integration("The operator's companies", () => {
  const database = createControlPlaneDatabase({
    connectionString: databaseUrl ?? "postgresql://unconfigured",
    maxConnections: 2,
  });
  /** What DNS answers for a name: its TXT values, or the error it fails with. */
  let dns: Record<string, readonly string[] | string> = {};
  /** Runs once, after DNS has answered the next question and before anybody hears of it. */
  let meanwhile: (() => Promise<void>) | undefined;
  const secrets = new CloudComputerSecretCipher(randomBytes(32).toString("base64url"));
  const companies = new CompanyStore(database, {
    publicOrigin: new URL("https://accounts.operator.test.invalid"),
    secrets,
    resolveTxt: async (name) => {
      const answer = dns[name] ?? "ENOTFOUND";
      const run = meanwhile;
      meanwhile = undefined;
      await run?.();
      if (typeof answer === "string") throw Object.assign(new Error(answer), { code: answer });
      return answer.map((value) => [value]);
    },
  });
  const names = new Map<string, readonly string[] | string>();
  let restoreLookups = (): void => undefined;
  let provider: ScriptedProvider;
  const input = (changes: Record<string, unknown> = {}) => ({
    id: "acme",
    name: "Acme",
    domains: ["Acme.example", "acme-labs.example"],
    issuer: provider.shape.issuer,
    clientId: provider.clientId,
    clientSecret: provider.clientSecret,
    ...changes,
  });

  beforeAll(async () => {
    restoreLookups = answerLookups(names);
    await migrateControlPlaneToLatest(database);
  });
  beforeEach(async () => {
    await sql`truncate table companies, users cascade`.execute(database);
    dns = {};
    names.clear();
    provider = new ScriptedProvider("okta", "login.acme.example");
    vi.stubGlobal("fetch", async (request: string | URL | Request, init?: RequestInit) => {
      const answer = await provider.answer(new Request(request, init));
      return answer ?? new Response(null, { status: 404 });
    });
  });
  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => {
    restoreLookups();
    await database.destroy();
  });

  const addresses = [
    ["discovery", "issuer"],
    ["authorization", "authorize"],
    ["token", "token"],
    ["keys", "keys"],
    ["user info", "userinfo"],
  ] as const;

  it.each(addresses)(
    "refuses a provider whose %s address leads into a private network",
    async (use, part) => {
      if (part !== "issuer") provider.shape[part] = `https://inside.acme.example/${part}`;
      const host = part === "issuer" ? "login.acme.example" : "inside.acme.example";
      // One private answer among public ones is enough: a sign-in could be led to it.
      names.set(host, ["93.184.215.14", "10.1.2.3"]);
      await expect(companies.add(input())).rejects.toThrow(
        new RegExp(
          `^The provider's ${use} address https://${host}/\\S+ can't be used: ${host} leads to 10\\.1\\.2\\.3, which is not on the internet\\.$`,
          "u",
        ),
      );
      expect(await companies.list()).toEqual([]);
    },
  );

  it.each([
    ["https://192.168.42.148:47928/token", "192.168.42.148 is not on the internet"],
    ["https://[fd00::1]/token", "[fd00::1] is not on the internet"],
    ["https://metadata.google.internal/token", "metadata.google.internal is not on the internet"],
  ])("refuses a provider whose token address is %s", async (token, why) => {
    provider.shape.token = token;
    await expect(companies.add(input())).rejects.toThrow(
      `The provider's token address ${token} can't be used: ${why}.`,
    );
  });

  it("asks a provider nothing before it knows that its discovery address is on the internet", async () => {
    names.set("login.acme.example", "ENOTFOUND");
    const answer = vi.spyOn(provider, "answer");
    await expect(companies.add(input())).rejects.toThrow(
      "The provider's discovery address https://login.acme.example/.well-known/openid-configuration can't be used: login.acme.example can't be looked up (ENOTFOUND).",
    );
    expect(answer).not.toHaveBeenCalled();
  });

  it("says so when a provider moves into a private network later, and changes nothing", async () => {
    const added = await companies.add(input());
    dns = Object.fromEntries(added.domains.map(({ record }) => [record.name, [record.value]]));
    expect(await companies.check("acme")).toMatchObject([{ provider: "reachable" }]);
    const before = await companies.list();

    names.set("login.acme.example", ["fd12:3456::1"]);
    const why = "login.acme.example leads to fd12:3456::1, which is not on the internet.";
    expect(await companies.check()).toEqual([
      {
        id: "acme",
        provider: expect.stringMatching(
          /^The provider's discovery address \S+ can't be used: .+ not on the internet\.$/u,
        ),
        domains: before[0]!.domains.map(({ domain }) => ({ domain, result: "proven" })),
      },
    ]);
    expect(checkProblems(await companies.check())).toEqual([
      expect.stringContaining(`Company acme: The provider's discovery address`),
    ]);
    await expect(companies.change("acme", { name: "Acme Corp" })).rejects.toThrow(why);
    expect(await companies.list()).toEqual(before);
  });

  it("reads the provider's addresses again with a change, for one that moved them", async () => {
    await companies.add(input());
    provider.shape.token = "https://new.acme.example/token";
    await companies.change("acme", { name: "Acme" });
    const { oidcConfig } = await database
      .selectFrom("companies")
      .select("oidcConfig")
      .executeTakeFirstOrThrow();
    expect(JSON.parse(oidcConfig)).toMatchObject({ tokenEndpoint: provider.shape.token });
  });

  it("never brings back a client secret that was replaced while it asked the provider", async () => {
    await companies.add(input());
    const answer = provider.answer.bind(provider);
    vi.spyOn(provider, "answer").mockImplementationOnce(async (request) => {
      await companies.change("acme", { clientSecret: "the-new-secret" });
      return answer(request);
    });
    const rename = () => companies.change("acme", { name: "Acme Corp" });
    await expect(rename()).rejects.toThrow("Company acme was changed meanwhile. Run this again.");
    expect(await rename()).toMatchObject({ name: "Acme Corp" });
    const { oidcConfig } = await database
      .selectFrom("companies")
      .select("oidcConfig")
      .executeTakeFirstOrThrow();
    expect(openOidcConfig(secrets, oidcConfig).clientSecret).toBe("the-new-secret");
  });

  it("adds a company and prints what its IT team sets up, never its secret", async () => {
    const added = await companies.add(input());
    expect(added).toEqual({
      id: "acme",
      name: "Acme",
      issuer: "https://login.acme.example",
      clientId: provider.clientId,
      callbackUrl: "https://accounts.operator.test.invalid/api/auth/sso/callback/company.acme",
      people: 0,
      allowed: [],
      domains: ["acme-labs.example", "acme.example"].map((domain) => ({
        domain,
        provenAt: null,
        record: {
          type: "TXT",
          name: `_opensteer.${domain}`,
          value: expect.stringMatching(/^opensteer-domain=[\w-]{32}$/u),
        },
      })),
    });
    expect(await companies.list()).toEqual([added]);
    expect(JSON.stringify(added)).not.toContain(provider.clientSecret);
    await expect(companies.add(input())).rejects.toThrow("acme already exists");
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["a key that could pass for another", { id: "Acme Inc" }, "Company id"],
    ["a look-alike domain", { domains: ["аcme.example"] }, "Company domains.0"],
    ["an address as a domain", { domains: ["ada@acme.example"] }, "Company domains.0"],
    ["no domain", { domains: [] }, "Company domains"],
    ["a setting it does not know", { tenant: "x" }, "Company file"],
    ["an issuer that is not the provider's", { issuer: "https://login.acme.example/" }, "issuer"],
    ["an issuer nobody answers for", { issuer: "https://login.other.example" }, "not found"],
    [
      "an Entra issuer for every directory",
      { issuer: "https://login.microsoftonline.com/common/v2.0" },
      "For Entra, the issuer is",
    ],
  ])("refuses %s", async (_what, changes, message) => {
    await expect(companies.add(input(changes))).rejects.toThrow(message);
    expect(await companies.list()).toEqual([]);
  });

  it("proves a domain by its own TXT record, and only a clear answer takes the proof away", async () => {
    const [labs, main] = (await companies.add(input())).domains;
    const proven = async () =>
      (await companies.list())[0]!.domains.filter((each) => each.provenAt).map((d) => d.domain);
    dns = {
      [main!.record.name]: ["v=spf1 -all", main!.record.value],
      // Another domain's record proves nothing here.
      [labs!.record.name]: [main!.record.value],
    };
    expect(await companies.check("acme")).toEqual([
      {
        id: "acme",
        provider: "reachable",
        domains: [
          { domain: "acme-labs.example", result: "not-found" },
          { domain: "acme.example", result: "proven" },
        ],
      },
    ]);
    expect(await proven()).toEqual(["acme.example"]);
    expect(await companies.forEmail("ada@acme.example")).toEqual({
      id: "company.acme",
      name: "Acme",
    });
    expect(await companies.forEmail("ada@acme-labs.example")).toBeNull();

    dns = { [main!.record.name]: "ESERVFAIL", [labs!.record.name]: "ETIMEOUT" };
    expect((await companies.check())[0]?.domains.map(({ result }) => result)).toEqual([
      "no-answer",
      "no-answer",
    ]);
    expect(checkProblems(await companies.check())).toEqual([]);
    expect(await proven()).toEqual(["acme.example"]);
    dns = {};
    // What a scheduled `check` fails with, the first time and until the record is back.
    for (let run = 0; run < 2; run += 1)
      expect(checkProblems(await companies.check())).toEqual([
        "Company acme: acme-labs.example has no proof and signs nobody in",
        "Company acme: acme.example has no proof and signs nobody in",
      ]);
    expect(await proven()).toEqual([]);
    await expect(companies.check("nobody")).rejects.toThrow("Company nobody was not found");
  });

  it("lets an answer of DNS that came late change nothing, and says so", async () => {
    const one = { domains: ["acme.example"] };
    const [before] = (await companies.add(input(one))).domains;
    const result = async () => (await companies.check("acme"))[0]!.domains[0]!.result;
    // The record comes up while an earlier question is still under way.
    meanwhile = async () => {
      dns = { [before!.record.name]: [before!.record.value] };
      expect(await result()).toBe("proven");
    };
    expect(await result()).toBe("changed");
    expect(await companies.forEmail("ada@acme.example")).toMatchObject({ id: "company.acme" });

    // The domain is taken off and put back: the record that was found is no proof for it any more.
    meanwhile = async () => {
      await companies.change("acme", { domains: ["acme.test"] });
      await companies.change("acme", one);
    };
    expect(await result()).toBe("changed");
    expect(await companies.forEmail("ada@acme.example")).toBeNull();
    expect(await result()).toBe("not-found");
  });

  it("changes what may change, and keeps the proof of a domain that stays", async () => {
    const added = await companies.add(input());
    dns = Object.fromEntries(added.domains.map(({ record }) => [record.name, [record.value]]));
    await companies.check("acme");
    const changed = await companies.change("acme", {
      name: "Acme Corp",
      domains: ["acme.example", "acme.test"],
    });
    expect(changed).toMatchObject({ name: "Acme Corp" });
    expect(changed.domains).toMatchObject([
      { domain: "acme.example", provenAt: expect.any(Date), record: added.domains[1]!.record },
      { domain: "acme.test", provenAt: null },
    ]);
    // Each of its people is bound to the issuer and client: those never change in place.
    for (const change of [{ issuer: "https://new.example" }, { clientId: "new" }, { id: "b" }])
      await expect(companies.change("acme", change)).rejects.toThrow("Unrecognized key");
    await expect(companies.change("nobody", { name: "x" })).rejects.toThrow("was not found");
  });

  it("removes a company with its domains, which another may then hold", async () => {
    await companies.add(input());
    await expect(companies.add(input({ id: "globex" }))).rejects.toThrow(
      "acme-labs.example belongs to company acme",
    );
    expect(await companies.list()).toHaveLength(1);
    expect(await companies.remove("acme")).toEqual({ removed: "acme", signedOut: 0 });
    await expect(companies.remove("acme")).rejects.toThrow("Company acme was not found");
    expect((await companies.add(input({ id: "globex" }))).domains).toHaveLength(2);
  });
});
