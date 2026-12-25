import { describe, expect, it } from "vitest";
import {
  CompanyBundleSchema,
  CompanySecretsSchema,
  companySecretNames,
  companyServerOrigin,
  parseCompanyFolder,
  parseCompanyRules,
  type CompanyBundle,
  type CompanyRules,
} from "./company-rules.js";

const parse = (settings: unknown, files: Record<string, string> = {}) =>
  parseCompanyRules({
    revision: "r1",
    files: {
      ...files,
      ...(settings === undefined
        ? {}
        : {
            "settings.json": typeof settings === "string" ? settings : JSON.stringify(settings),
          }),
    },
  });
function rules(settings: unknown, files?: Record<string, string>): CompanyRules {
  const parsed = parse(settings, files);
  if (!parsed.ok) throw new Error(parsed.problem);
  return parsed.rules;
}
const problem = (settings: unknown, files?: Record<string, string>) => {
  const parsed = parse(settings, files);
  return parsed.ok ? "it was accepted" : parsed.problem;
};
const account = {
  name: "Acme AI",
  engine: "codex",
  source: "openai-compatible",
  baseUrl: "https://ai.acme.com/v1",
  secret: "acme-ai",
};

describe("what a company's rules say", () => {
  it("takes instructions every Run can carry", () => {
    expect(rules({}, { "AGENTS.md": "é".repeat(32 * 1_024) }).instructions).toHaveLength(32_768);
    expect(problem({}, { "AGENTS.md": "é".repeat(32 * 1_024 + 1) })).toBe(
      "AGENTS.md has 65 KB. At most 64 KB fit.",
    );
  });

  it("reads the design's own example", () => {
    const parsed = rules(
      {
        name: "Acme",
        supportUrl: "https://help.acme.com",
        accounts: {
          "acme-ai": {
            ...account,
            models: { "gpt-6-luna": {}, "acme-large": { contextWindow: 128_000 } },
            default: true,
          },
        },
        plugins: {
          crm: {
            required: true,
            accounts: { crm: { token: "crm-key" } },
            privateOrigins: ["https://crm.acme.com"],
          },
          "google-calendar": { catalog: "google-calendar", required: true },
          jira: { mcp: "https://mcp.jira.acme.com" },
        },
        limits: { access: "auto", companyOnly: ["accounts", "plugins", "agents", "computers"] },
        offlineHours: 24,
      },
      {
        "AGENTS.md": "Write plainly.\n",
        "plugins/crm/index.ts": "export default 1",
        "plugins/crm/skills/crm/SKILL.md": "how",
        "skills/plain/SKILL.md": "plain",
        "skills/plain/words/list.md": "words",
      },
    );
    expect(parsed).toEqual({
      revision: "r1",
      name: "Acme",
      supportUrl: "https://help.acme.com",
      instructions: "Write plainly.\n",
      skills: new Map([
        [
          "plain",
          new Map([
            ["SKILL.md", "plain"],
            ["words/list.md", "words"],
          ]),
        ],
      ]),
      accounts: new Map([
        [
          "acme-ai",
          {
            name: "Acme AI",
            engine: "codex",
            source: "openai-compatible",
            baseUrl: "https://ai.acme.com/v1",
            secret: "acme-ai",
            default: true,
            models: { "gpt-6-luna": {}, "acme-large": { contextWindow: 128_000 } },
            modelIds: new Set(["gpt-6-luna", "acme-large"]),
          },
        ],
      ]),
      plugins: new Map<string, unknown>([
        [
          "crm",
          {
            name: null,
            required: true,
            from: {
              kind: "files",
              files: new Map([
                ["index.ts", "export default 1"],
                ["skills/crm/SKILL.md", "how"],
              ]),
            },
            accounts: { crm: { token: "crm-key" } },
            privateOrigins: ["https://crm.acme.com"],
          },
        ],
        [
          "google-calendar",
          {
            name: null,
            required: true,
            from: { kind: "catalog", id: "google-calendar" },
            accounts: {},
            privateOrigins: [],
          },
        ],
        [
          "jira",
          {
            name: null,
            required: false,
            from: { kind: "mcp", url: "https://mcp.jira.acme.com" },
            accounts: {},
            privateOrigins: [],
          },
        ],
      ]),
      limits: { access: "auto", companyOnly: ["accounts", "plugins", "agents", "computers"] },
      later: [],
      offlineHours: 24,
    });
    expect([...companySecretNames(parsed)].sort()).toEqual(["acme-ai", "crm-key"]);
  });

  it("limits nothing and gives nothing when it says nothing", () => {
    const nothing = {
      revision: "r1",
      name: null,
      supportUrl: null,
      instructions: null,
      skills: new Map(),
      accounts: new Map(),
      plugins: new Map(),
      limits: { access: null, companyOnly: [] },
      later: [],
      offlineHours: 24,
    };
    expect(rules(undefined)).toEqual(nothing);
    expect(rules({})).toEqual(nothing);
    expect(rules({}, { "AGENTS.md": " \n" })).toEqual(nothing);
    // Windows tools write a mark before the first character.
    expect(rules("\uFEFF{}")).toEqual(nothing);
    expect(rules({ offlineHours: null }).offlineHours).toBeNull();
  });

  it("tells every model of an account from none of them", () => {
    const { accounts } = rules({ accounts: { all: account, none: { ...account, models: {} } } });
    expect(accounts.get("all")).toMatchObject({ default: false, models: null, modelIds: null });
    expect(accounts.get("none")).toMatchObject({ models: {}, modelIds: new Set() });
  });

  it("knows a model by the gateway's spelling and by the id Opensteer lists it under", () => {
    const { accounts } = rules({
      accounts: { ai: { ...account, models: { "openai/gpt-6-luna": {} } } },
    });
    expect(accounts.get("ai")!.modelIds).toEqual(new Set(["openai/gpt-6-luna", "gpt-6-luna"]));
  });

  it("sends an MCP server's one secret as its token", () => {
    const mcp = "https://mcp.acme.com/v1";
    expect(
      rules({ plugins: { jira: { mcp, accounts: { server: { token: "jira" } } } } }).plugins.get(
        "jira",
      )!.accounts,
    ).toEqual({ server: { token: "jira" } });
    for (const accounts of [
      { server: { token: "a", other: "b" } },
      { server: { token: "a" }, second: { token: "b" } },
      { jira: { token: "a" } },
      { server: { key: "a" } },
      {},
    ])
      expect(problem({ plugins: { jira: { mcp, accounts } } })).toBe(
        'In settings.json, plugins.jira.accounts must be { "server": { "token": "<secret>" } }, the one secret an MCP server can have.',
      );
  });

  it("ignores what a newer company server adds", () => {
    const read = rules(
      {
        theme: "blue",
        accounts: { ai: { ...account, region: "eu", models: { m: { speed: 1 } } } },
        plugins: { jira: { mcp: "https://mcp.acme.com", color: "red" } },
      },
      {
        "notes.txt": "x",
        "automations/standup/automation.md": "x",
        "automations/report/automation.md": "x",
        "skills/plain.md": "x",
        "plugins/other/index.ts": "x",
      },
    );
    expect(read.accounts.get("ai")!.models).toEqual({ m: {} });
    // Only what stands for itself is named: it may be a limit, a kind of thing a company gives, or
    // one of ours misspelled. A folder is named once, whatever is in it.
    expect(read.later).toEqual(["theme", "notes.txt", "automations/", "skills/plain.md"]);
  });

  it("applies the limits it knows, and tells those it doesn't", () => {
    const read = rules({
      name: "Acme",
      limits: { access: "auto", network: [], companyOnly: ["accounts", "browsers", "agents"] },
    });
    expect(read.limits).toEqual({ access: "auto", companyOnly: ["accounts", "agents"] });
    expect(read.later).toEqual(["limits.network", "limits.companyOnly browsers"]);
    // How much freedom an unknown mode means nobody can say, so it is the least.
    expect(rules({ limits: { access: "supervised" } })).toMatchObject({
      limits: { access: "approval-required", companyOnly: [] },
      later: ["limits.access supervised"],
    });
  });

  it("loses only the account or plugin that a later version says in another way", () => {
    const read = rules(
      {
        accounts: {
          ai: { ...account, secret: undefined, signIn: { with: "workload" } },
          odd: { signIn: {}, name: 5, default: true },
          fine: { ...account, default: true },
        },
        plugins: {
          crm: { name: "CRM", required: true, archive: "https://crm.acme.com/crm.zip" },
          jira: { mcp: { url: "https://mcp.acme.com" }, headers: {} },
          sales: { catalog: "mail", required: { for: "sales" }, audience: "sales" },
          free: { mcp: {}, required: false, headers: {} },
          fine: { mcp: "https://mcp.acme.com" },
        },
        limits: { companyOnly: ["accounts"] },
      },
      { "AGENTS.md": "Be kind." },
    );
    const unread = { source: "", baseUrl: null, secret: null, default: false, models: {} };
    expect(read.accounts.get("ai")).toMatchObject({ ...unread, name: "Acme AI", engine: "codex" });
    expect(read.accounts.get("odd")).toMatchObject({ ...unread, name: "odd", engine: "" });
    expect(read.accounts.get("fine")).toMatchObject({ secret: "acme-ai", default: true });
    expect(read.plugins.get("crm")).toMatchObject({
      name: "CRM",
      required: true,
      from: { kind: "later" },
    });
    expect(read.plugins.get("jira")).toMatchObject({ required: false, from: { kind: "later" } });
    // Whom it is required for nobody here can say, so it is for everybody.
    expect(read.plugins.get("sales")).toMatchObject({ required: true, from: { kind: "later" } });
    expect(read.plugins.get("free")).toMatchObject({ required: false, from: { kind: "later" } });
    expect(read.plugins.get("fine")!.from.kind).toBe("mcp");
    expect(read).toMatchObject({
      instructions: "Be kind.",
      limits: { companyOnly: ["accounts"] },
      later: [
        "plugins.crm.archive",
        "plugins.jira.headers",
        "plugins.sales.audience",
        "plugins.free.headers",
        "accounts.ai.signIn",
        "accounts.odd.signIn",
      ],
    });
    expect([...companySecretNames(read)]).toEqual(["acme-ai"]);
  });

  it.each<[string, unknown, string]>([
    ["no JSON", "{", "settings.json is not valid JSON."],
    ["no object", [], "settings.json must hold an object."],
    ["no name", { name: " " }, "In settings.json, name must be 1 to 80 characters."],
    ["a number", { name: 3 }, "In settings.json, name must be a text."],
    ["no limits", { limits: null }, "In settings.json, limits must be an object."],
    [
      "a mail address",
      { supportUrl: "mailto:it@acme.com" },
      "In settings.json, supportUrl must be an https address.",
    ],
    [
      "half an hour",
      { offlineHours: 0.5 },
      "In settings.json, offlineHours must be a whole number from 1 to 8760, or null for no limit.",
    ],
    [
      "no secret",
      { accounts: { ai: { ...account, secret: undefined } } },
      "In settings.json, accounts.ai.secret is missing.",
    ],
    [
      "a wrong key",
      { accounts: { "Acme AI": account } },
      "In settings.json, accounts.Acme AI must be named with lower-case letters, digits and -, at most 40.",
    ],
    [
      "a base URL with a user",
      { accounts: { ai: { ...account, baseUrl: "https://me:pw@ai.acme.com" } } },
      "In settings.json, accounts.ai.baseUrl must be an https address without a user, a query or a fragment.",
    ],
    [
      "plain HTTP",
      { accounts: { ai: { ...account, baseUrl: "http://ai.acme.com" } } },
      "In settings.json, accounts.ai.baseUrl must be an https address without a user, a query or a fragment.",
    ],
    [
      "a base URL missing",
      { accounts: { ai: { ...account, baseUrl: undefined } } },
      'In settings.json, accounts.ai.baseUrl is needed for the source "openai-compatible".',
    ],
    [
      "a limit that is no text",
      { limits: { access: null } },
      "In settings.json, limits.access must be a text.",
    ],
    [
      "a kind that is no text",
      { limits: { companyOnly: ["accounts", 1] } },
      "In settings.json, limits.companyOnly.1 must be a text.",
    ],
    [
      "more output than context",
      { accounts: { ai: { ...account, models: { m: { maxOutputTokens: 5 } } } } },
      "In settings.json, accounts.ai.models.m.maxOutputTokens must be below a contextWindow.",
    ],
    [
      "two defaults",
      { accounts: { a: { ...account, default: true }, b: { ...account, default: true } } },
      "In settings.json, accounts must have at most one default.",
    ],
    [
      "two origins",
      { plugins: { crm: { catalog: "crm", mcp: "https://mcp.acme.com" } } },
      "In settings.json, plugins.crm must have either catalog or mcp, not both.",
    ],
    [
      "no files",
      { plugins: { crm: {} } },
      "In settings.json, plugins.crm needs its files in plugins/crm/, or a catalog or mcp entry.",
    ],
    [
      "an address instead of an origin",
      { plugins: { crm: { mcp: "https://m.acme.com", privateOrigins: ["https://*.acme.com"] } } },
      "In settings.json, plugins.crm.privateOrigins.0 must be an origin such as https://crm.example.com.",
    ],
  ])("refuses %s in a finished sentence", (_name, settings, sentence) => {
    expect(problem(settings)).toBe(sentence);
  });

  it("refuses too many accounts, plugins and skills", () => {
    const many = <T>(count: number, value: T) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`k${index}`, value]));
    const mcp = { mcp: "https://mcp.acme.com" };
    expect(problem({ accounts: many(21, account) })).toBe(
      "In settings.json, accounts must have at most 20 entries.",
    );
    expect(problem({ plugins: many(101, mcp) })).toBe(
      "In settings.json, plugins must have at most 100 entries.",
    );
    const skills = Object.fromEntries(
      Object.keys(many(65, "")).map((key) => [`skills/${key}/SKILL.md`, "x"]),
    );
    expect(problem({}, skills)).toBe("There are 65 skills. At most 64 fit.");
  });

  it("refuses more than a thousand files before it reads one of them", () => {
    const files = (count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`a\\${index}`, 7]));
    // Neither the names nor the texts could be used.
    const bundle = { revision: "r", files: files(1_001) } as unknown as CompanyBundle;
    expect(CompanyBundleSchema.safeParse(bundle).success).toBe(true);
    const problem = "There are more than 1000 files.";
    expect(parseCompanyRules(bundle)).toEqual({ ok: false, problem });
    expect(parseCompanyFolder({ ...bundle, secrets: {} })).toEqual({ ok: false, problem });
    const secrets = files(1_001) as unknown as Record<string, string>;
    expect(CompanySecretsSchema.safeParse(secrets).success).toBe(true);
    expect(parseCompanyFolder({ revision: "r", files: {}, secrets })).toEqual({
      ok: false,
      problem: "There are more than 1000 secrets.",
    });
    for (const wrong of [files(1_000), ["{}"], null, "{}"])
      expect(CompanyBundleSchema.safeParse({ revision: "r", files: wrong }).success).toBe(false);
  });

  it("refuses a skill nobody could be offered", () => {
    expect(problem({}, { "skills/plain/notes.md": "x" })).toBe("skills/plain has no SKILL.md.");
    expect(problem({}, { "skills/My Skill/SKILL.md": "x" })).toBe(
      "skills/My Skill must be named with lower-case letters, digits and -, at most 40.",
    );
  });

  it("refuses a path that could leave its folder", () => {
    for (const path of [
      "../settings.json",
      "/etc/passwd",
      "plugins/crm/../../x",
      "plugins/crm/./x",
      "plugins//x",
      "plugins\\crm\\x",
      "plugins/crm/C:x",
      "plugins/crm/a\u0000b",
      "",
      // Nor one that Windows cannot have.
      "skills/claims/how?.md",
      "plugins/crm/aux.ts",
      "plugins/crm/end./x.ts",
    ])
      expect(problem({}, { [path]: "x" }), JSON.stringify(path)).toMatch(
        /cannot be the name of a company file\.$/u,
      );
  });
});

describe("the System folder", () => {
  const folder = (files: Record<string, string>, secrets: Record<string, string> = {}) =>
    parseCompanyFolder({ revision: "r1", files, secrets });

  it("ties the computer to one company, and then says nothing else", () => {
    const lock = { "settings.json": '{ "company": "https://opensteer.acme.com/" }' };
    expect(folder(lock)).toEqual({ ok: true, lock: "https://opensteer.acme.com" });
    const alone = {
      ok: false,
      problem:
        "settings.json names a company server, so the System folder cannot hold anything else.",
    };
    const company = "https://opensteer.acme.com";
    expect(folder({ "settings.json": JSON.stringify({ company, name: "Acme" }) })).toEqual(alone);
    // What only a later version knows is no rule beside it.
    expect(folder({ "settings.json": JSON.stringify({ company, region: "eu" }) })).toEqual({
      ok: true,
      lock: company,
    });
    expect(folder({ ...lock, "AGENTS.md": "x" })).toEqual(alone);
    expect(folder({ ...lock, "notes.txt": "" })).toEqual(alone);
    expect(folder(lock, { "acme-ai": "sk-1" })).toEqual(alone);
    for (const wrong of ["http://opensteer.acme.com", "https://acme.com/opensteer", 5, "", null])
      expect(folder({ "settings.json": JSON.stringify({ company: wrong }) })).toEqual({
        ok: false,
        problem:
          "In settings.json, company must be the address of a company server, such as https://opensteer.example.com.",
      });
  });

  it("otherwise holds the same rules a company server sends, and their secrets", () => {
    const files = { "settings.json": '{ "name": "Acme" }' };
    expect(
      folder(files, { "acme-ai": "sk-1\r\n", crm: "k 2", "NOT A NAME": "x", empty: "\n" }),
    ).toEqual({
      ...parseCompanyRules({ revision: "r1", files }),
      secrets: new Map([
        ["acme-ai", "sk-1"],
        ["crm", "k 2"],
      ]),
    });
    expect(folder({ "settings.json": "{" })).toEqual({
      ok: false,
      problem: "settings.json is not valid JSON.",
    });
    // Only the folder can tie a computer to a company.
    expect(parse({ company: "https://elsewhere.example" }).ok).toBe(true);
  });
});

it("knows a company server by its origin, however the address is typed", () => {
  for (const typed of [
    "https://opensteer.acme.com",
    " https://OPENSTEER.acme.com/ ",
    "opensteer.acme.com",
    "opensteer.acme.com:443",
  ])
    expect(companyServerOrigin(typed), typed).toBe("https://opensteer.acme.com");
  expect(companyServerOrigin("http://127.0.0.1:4100")).toBe("http://127.0.0.1:4100");
  for (const typed of [
    "",

    "http://opensteer.acme.com",
    "ftp://opensteer.acme.com",
    "https://opensteer.acme.com/join",
    "https://opensteer.acme.com?x",
    "https://me@opensteer.acme.com",
    "https://",
    "javascript:alert(1)",
  ])
    expect(companyServerOrigin(typed), typed).toBeNull();
});
