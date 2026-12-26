import { parseCompanyRules, type CompanyPlugin } from "@opensteer/core";
import { Hash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { companyElsewhere, companyOf } from "@opensteer/database";
import { putCompanyInForce } from "@opensteer/database/test-support/company";
import { quietDatabase } from "@opensteer/database/test-support/quiet-database";
import { companyPluginAccounts, companyInEngine, companyRelease } from "./company-release.js";
import { noCompanyInEngine } from "./engine-protocol.js";
import type { CatalogRelease } from "./plugin-catalog.js";

function plugin(entry: object, files: Record<string, string> = {}): CompanyPlugin {
  const parsed = parseCompanyRules({
    revision: "one",
    files: {
      "settings.json": JSON.stringify({ plugins: { crm: entry } }),
      ...Object.fromEntries(
        Object.entries(files).map(([path, text]) => [`plugins/crm/${path}`, text]),
      ),
    },
  });
  if (!parsed.ok) throw new Error(parsed.problem);
  return parsed.rules.plugins.get("crm")!;
}
const none = () => undefined;

it("makes a new release of a plugin's files exactly when one of them changes", async () => {
  const files = { "index.ts": "export default 1", "package.json": `{"name":"@acme/crm-tools"}` };
  const release = companyRelease("crm", plugin({ required: true }, files), none)!;
  expect(release).toMatchObject({
    id: "crm",
    name: "crm-tools",
    default: false,
    company: { key: "crm", required: true },
  });
  expect(await release.document()).toEqual({
    files: [
      { path: "index.ts", content: "export default 1" },
      { path: "package.json", content: `{"name":"@acme/crm-tools"}` },
    ],
  });
  const digest = (entry: object, more: Record<string, string> = {}) =>
    companyRelease("crm", plugin(entry, { ...files, ...more }), none)!.digest;
  // What it is called, who must have it, what it signs in with and where it may go is no release.
  for (const entry of [
    {},
    { name: "CRM" },
    { accounts: { crm: { token: "key" } } },
    { privateOrigins: ["https://crm.acme.com"] },
  ])
    expect(digest(entry)).toBe(release.digest);
  expect(digest({}, { "index.ts": "export default 2" })).not.toBe(release.digest);
  expect(digest({}, { "extra.ts": "" })).not.toBe(release.digest);
});

it("hashes a plugin's files once for the rules they came with", () => {
  const entry = plugin({}, { "index.ts": "export default 1" });
  const { from } = entry;
  if (from.kind !== "files") throw new Error("Expected files");
  const read = vi.spyOn(from.files, Symbol.iterator);
  const hashed = vi.spyOn(Hash.prototype, "update");
  const { digest } = companyRelease("crm", entry, none)!;
  expect(hashed).toHaveBeenCalled();
  hashed.mockClear();
  expect(companyRelease("crm", entry, none)!.digest).toBe(digest);
  expect(read).toHaveBeenCalled();
  expect(hashed).not.toHaveBeenCalled();
  // The same files in newer rules are the same release.
  expect(companyRelease("crm", plugin({}, { "index.ts": "export default 1" }), none)!.digest).toBe(
    digest,
  );
  // Where one file ends and the next begins counts.
  const two = (a: string, b: string) =>
    companyRelease("crm", plugin({}, { "index.ts": "", a, b }), none)!.digest;
  expect(two("xy", "z")).not.toBe(two("x", "yz"));
});

it("names a plugin as the company does, else as it names itself, else by its key", () => {
  const name = (entry: object, manifest?: string) =>
    companyRelease(
      "crm",
      plugin(entry, { "index.ts": "", ...(manifest ? { "package.json": manifest } : {}) }),
      none,
    )!.name;
  expect(name({ name: "Acme CRM" }, `{"name":"tools"}`)).toBe("Acme CRM");
  expect(name({}, `{"name":"tools"}`)).toBe("tools");
  for (const manifest of [undefined, "{}", `{"name":7}`, "not json", "null"])
    expect(name({}, manifest)).toBe("crm");
});

it("takes one of the catalog's own releases as it is listed, and waits for one that is not", () => {
  const listed: CatalogRelease = {
    id: "google-calendar",
    name: "Google Calendar",
    description: "Events",
    digest: "abc",
    default: true,
    iconRef: null,
    document: vi.fn(),
  };
  const find = (id: string) => (id === listed.id ? listed : undefined);
  const release = companyRelease("crm", plugin({ catalog: "google-calendar" }), find);
  expect(release).toEqual({
    ...listed,
    // It is the company's, never one every Home gets.
    default: false,
    company: { key: "crm", required: false },
  });
  expect(companyRelease("crm", plugin({ catalog: "unknown" }), find)).toBeUndefined();
});

it("makes a new release of an MCP server when its address or its way in changes", async () => {
  const url = "https://mcp.acme.com/v1";
  const accounts = { server: { token: "mcp-key" } };
  const release = companyRelease("crm", plugin({ mcp: url, accounts }), none)!;
  expect(await release.document()).toEqual({
    source: { kind: "mcp", url, name: "crm", bearer: true, privateOrigins: [] },
  });
  const open = companyRelease(
    "crm",
    plugin({ mcp: url, privateOrigins: ["https://mcp.acme.com"] }),
    none,
  )!;
  expect(await open.document()).toEqual({
    source: { kind: "mcp", url, name: "crm", privateOrigins: ["https://mcp.acme.com"] },
  });
  expect(open.digest).not.toBe(release.digest);
  // Another name of the same kind of secret is only another secret.
  const other = plugin({ mcp: url, accounts: { server: { token: "new-key" } } });
  expect(companyRelease("crm", other, none)!.digest).toBe(release.digest);
});

it("fills an account whole or not at all, and says which secrets have not come", () => {
  const entry = plugin(
    { accounts: { crm: { token: "crm-key", user: "crm-user" }, mail: { token: "mail-key" } } },
    { "index.ts": "" },
  );
  expect(companyPluginAccounts(entry, new Map([["mail-key", "m"]]))).toEqual({
    accounts: { mail: { token: "m" } },
    missing: ["crm-key", "crm-user"],
  });
  const all = new Map([
    ["crm-key", "k"],
    ["crm-user", "u"],
    ["mail-key", ""],
  ]);
  expect(companyPluginAccounts(entry, all)).toEqual({
    accounts: { crm: { token: "k", user: "u" }, mail: { token: "" } },
    missing: [],
  });
});

it("gives exactly the plugin the rules name exactly its private origins, and none while they wait", async () => {
  const database = quietDatabase();
  const home = { origins: ["https://home.acme.com"], loopbackPorts: [4317] };
  const asked = vi.fn();
  const sent = (mode: "development" | "production" = "production") =>
    companyInEngine(
      {
        database,
        defaultPluginSettings: async () => (asked(), { ownerId: "usr_owner" }) as never,
        ofCompany: async () => (asked(), [{ id: "app_crm", key: "crm" }]) as never,
      },
      home,
      mode,
    );
  const origins = async (...mode: Parameters<typeof sent>) => {
    const { inForce, ...rest } = await sent(...mode);
    // What is in force goes along, whatever becomes of the origins.
    expect(inForce).toEqual(companyElsewhere(companyOf(database).current));
    return rest;
  };
  expect(await sent()).toEqual(noCompanyInEngine);
  expect(asked).not.toHaveBeenCalled();
  const crm = { mcp: "https://mcp.acme.com" };
  putCompanyInForce(database, { plugins: { crm } });
  // Which addresses are the Home's goes along, for whatever may be given next.
  expect(await origins()).toEqual({ origins: {}, home });
  // Only a development build says that they may lead to this computer.
  expect(await origins("development")).toEqual({ origins: {}, home, development: true });
  const reach = {
    plugins: {
      crm: { ...crm, privateOrigins: ["https://crm.acme.com"] },
      // Offered and not installed: nothing has them.
      wiki: { mcp: "https://wiki.acme.com", privateOrigins: ["https://wiki.acme.com"] },
    },
  };
  putCompanyInForce(database, reach);
  expect(await origins()).toEqual({ origins: { app_crm: ["https://crm.acme.com"] }, home });
  putCompanyInForce(database, reach, { suspended: true });
  expect(await origins()).toEqual({ origins: {}, home });
  putCompanyInForce(database, null);
  expect(await origins()).toEqual({ origins: {}, home });
});
