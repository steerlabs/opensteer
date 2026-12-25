import { randomUUID } from "node:crypto";
import type { DeviceId, UserId } from "@opensteer/core";
import { expect, it } from "vitest";
import { companyOf } from "./company.js";
import { putCompanyInForce } from "./company.test-support.js";
import {
  assertPluginSourceAllowed,
  companyPluginStanding,
  companyPluginStandings,
  companyProvides,
  ruleUnderCompany,
} from "./plugin-company.js";
import { quietDatabase } from "./quiet-database.test-support.js";

const installed = { version: 1, digest: "one" };
const own = [
  { origin: "agent" },
  { origin: "mcp", url: "https://mcp.example.com" },
  { origin: "catalog", id: "suggestions", installed },
];
const crm = { origin: "company", id: "crm", installed };
const calendar = {
  origin: "catalog",
  id: "google-calendar",
  installed,
  company: { key: "calendar", own: true },
};
const rules = (more: object = {}) => ({
  name: "Acme",
  plugins: {
    crm: { required: true, mcp: "https://mcp.acme.com" },
    calendar: { catalog: "google-calendar" },
  },
  ...more,
});

it("asks nothing and changes nothing on a Home without a company", async () => {
  const database = quietDatabase();
  for (const source of [...own, crm, calendar, null, { origin: "unknown" }])
    expect(companyPluginStanding(database, source)).toEqual({
      managed: false,
      required: false,
      refused: null,
    });
  expect(() => assertPluginSourceAllowed(database, null, "changed")).not.toThrow();
  // A statement would fail: there is no driver behind this Home.
  expect(await companyPluginStandings(database, "usr_owner" as UserId)).toEqual(new Map());
});

it("lets the person's own plugins run beside the company's until the rules say only the company's", () => {
  const database = quietDatabase();
  putCompanyInForce(database, rules());
  for (const source of own) expect(companyPluginStanding(database, source).refused).toBeNull();
  expect(companyPluginStanding(database, crm)).toEqual({
    managed: true,
    required: true,
    refused: null,
  });
  // One the person had before is the company's while it gives it.
  expect(companyPluginStanding(database, calendar)).toEqual({
    managed: true,
    required: false,
    refused: null,
  });
  expect(() => assertPluginSourceAllowed(database, null, "changed")).not.toThrow();

  putCompanyInForce(database, rules({ limits: { companyOnly: ["plugins"] } }));
  for (const source of [...own, null, { origin: "unknown" }])
    expect(companyPluginStanding(database, source).refused).toBe("Not allowed by Acme.");
  expect(companyPluginStanding(database, crm).refused).toBeNull();
  expect(companyPluginStanding(database, calendar).refused).toBeNull();
  expect(() => assertPluginSourceAllowed(database, null, "changed")).toThrow(
    "Not allowed by Acme.",
  );

  // Another kind of limit is not this one.
  putCompanyInForce(database, rules({ limits: { companyOnly: ["accounts"] } }));
  for (const source of own) expect(companyPluginStanding(database, source).refused).toBeNull();
});

it("refuses a plugin the moment the rules stop naming it, and all of them when the company ends", () => {
  const database = quietDatabase();
  putCompanyInForce(database, { name: "Acme", plugins: {} });
  expect(companyPluginStanding(database, crm)).toEqual({
    managed: true,
    required: false,
    refused: "Acme no longer provides this plugin.",
  });
  putCompanyInForce(database, null);
  for (const source of [crm, { ...calendar, company: { key: "calendar" } }])
    expect(companyPluginStanding(database, source).refused).toBe(
      "Your company no longer provides this plugin.",
    );
  // Its limits ended with it.
  for (const source of own) expect(companyPluginStanding(database, source).refused).toBeNull();
  companyOf(database).set(null);
  expect(companyPluginStanding(database, crm).refused).toBeNull();
});

it("gives back what the person had before, once none of the company's secrets are in it", () => {
  const database = quietDatabase();
  const ours = { managed: false, required: false, refused: null };
  const holding = { ...calendar, provided: "digest" };
  putCompanyInForce(database, { name: "Acme", plugins: {} });
  expect(companyPluginStanding(database, calendar)).toEqual(ours);
  expect(companyPluginStanding(database, holding).refused).toBe(
    "Acme no longer provides this plugin.",
  );
  putCompanyInForce(database, null);
  expect(companyPluginStanding(database, calendar)).toEqual(ours);
  // The person's again, it is under the limit like any other of theirs.
  putCompanyInForce(database, { name: "Acme", limits: { companyOnly: ["plugins"] } });
  expect(companyPluginStanding(database, calendar)).toEqual({
    ...ours,
    refused: "Not allowed by Acme.",
  });
});

it("runs nothing of a suspended company's, and still takes none of it for the person's", () => {
  const database = quietDatabase();
  const waits = "Acme's settings on this computer can't be used right now, so this plugin waits.";
  putCompanyInForce(database, rules(), { suspended: true });
  // What the last good rules let the person remove, they still may.
  expect(companyPluginStanding(database, crm)).toEqual({
    managed: true,
    required: true,
    refused: waits,
  });
  expect(companyPluginStanding(database, calendar)).toEqual({
    managed: true,
    required: false,
    refused: waits,
  });
  // The limits hold as they did, and the person's own are theirs.
  for (const source of own) expect(companyPluginStanding(database, source).refused).toBeNull();
  putCompanyInForce(database, rules({ limits: { companyOnly: ["plugins"] } }), { suspended: true });
  for (const source of own)
    expect(companyPluginStanding(database, source).refused).toBe("Not allowed by Acme.");

  // A Home that started like this knows no rules: whatever the company gave is still its own, also
  // what the person had before, and nobody takes it away.
  putCompanyInForce(database, null, { suspended: true });
  const unknown = waits.replace("Acme", "Your company");
  for (const source of [crm, calendar, { ...calendar, provided: "digest" }])
    expect(companyPluginStanding(database, source)).toEqual({
      managed: true,
      required: true,
      refused: unknown,
    });
  for (const source of own) expect(companyPluginStanding(database, source).refused).toBeNull();
  expect(() => assertPluginSourceAllowed(database, crm, "removed")).toThrow(
    "Your company's settings on this computer can't be used right now, so this plugin can't be removed.",
  );
});

it("runs nothing of any plugin while the Home answers nobody but to join", () => {
  const database = quietDatabase();
  const closed = "This computer belongs to Acme. Join it, and new work goes on.";
  putCompanyInForce(database, null, { closed });
  for (const source of [...own, crm, calendar, null])
    expect(companyPluginStanding(database, source).refused).toBe(closed);
  // Whose each is does not change with it, so nothing that is kept is taken for something else.
  expect(own.map((source) => companyPluginStanding(database, source).managed)).toEqual([
    false,
    false,
    false,
  ]);
  expect(() => assertPluginSourceAllowed(database, null, "changed")).toThrow(closed);
  putCompanyInForce(database, rules());
  for (const source of [...own, crm])
    expect(companyPluginStanding(database, source).refused).toBeNull();
});

it("knows which accounts are the company's, and takes all for its own while it can't know", () => {
  const database = quietDatabase();
  const accounts = { crm: { token: "crm-key" } };
  const given = { ...rules(), plugins: { ...rules().plugins, crm: { accounts } } };
  const names = (source: unknown) => ["crm", "mail"].filter(companyProvides(database, source));
  expect(names(crm)).toEqual([]);
  putCompanyInForce(database, given, { files: { "plugins/crm/index.ts": "" } });
  expect([names(crm), names(calendar), names(own[0])]).toEqual([["crm"], [], []]);
  putCompanyInForce(database, null, { suspended: true });
  expect([names(crm), names(own[0])]).toEqual([["crm", "mail"], []]);
  putCompanyInForce(database, null);
  expect(names(crm)).toEqual([]);
});

it("overrides the saved rule without writing over it", () => {
  const deviceId = `dev_${randomUUID()}` as DeviceId;
  const saved = {
    decision: "allow",
    accountRules: [{ accountId: "acc", decision: "allow" }],
    askUnlisted: true,
    deviceId,
  };
  const standing = (more: object) => ({ managed: true, required: false, refused: null, ...more });
  expect(ruleUnderCompany(saved, standing({ refused: "Not allowed by Acme." }))).toEqual({
    decision: "refuse",
    accountRules: [],
    askUnlisted: false,
    deviceId,
  });
  expect(ruleUnderCompany(saved, standing({ required: true }))).toBe(saved);
  // Turned off before the company required it: it is on, and still asks.
  const off = { ...saved, decision: "refuse" };
  expect(ruleUnderCompany(off, standing({ required: true })).decision).toBe("ask");
  expect(ruleUnderCompany(off, standing({}))).toBe(off);
  expect(saved.decision).toBe("allow");
});

it("lets only the company change what it gave, and nobody take away what it requires", () => {
  const database = quietDatabase();
  putCompanyInForce(database, rules());
  for (const source of own) {
    expect(() => assertPluginSourceAllowed(database, source, "changed")).not.toThrow();
    expect(() => assertPluginSourceAllowed(database, source, "removed")).not.toThrow();
  }
  expect(() => assertPluginSourceAllowed(database, crm, "changed")).toThrow(
    "Acme manages this plugin, so it can't be changed here.",
  );
  expect(() => assertPluginSourceAllowed(database, calendar, "changed")).toThrow(
    "Acme manages this plugin",
  );
  expect(() => assertPluginSourceAllowed(database, crm, "removed")).toThrow(
    "Acme requires this plugin, so it can't be removed.",
  );
  expect(() => assertPluginSourceAllowed(database, crm, "turned off")).toThrow(
    "can't be turned off.",
  );
  expect(() => assertPluginSourceAllowed(database, calendar, "removed")).not.toThrow();
  expect(() => assertPluginSourceAllowed(database, calendar, "renamed")).toThrow(
    "can't be renamed here.",
  );
  // The cloud gets none of what the company gave, required or not.
  for (const source of [crm, calendar])
    expect(() => assertPluginSourceAllowed(database, source, "shared")).toThrow(
      "can't be shared here.",
    );
  for (const source of own)
    expect(() => assertPluginSourceAllowed(database, source, "shared")).not.toThrow();
  // Its account is refused, and one the company leaves to the person is not.
  const account = (name: string) => () =>
    assertPluginSourceAllowed(database, crm, { account: name });
  const accounts = { server: { token: "crm-key" } };
  putCompanyInForce(database, {
    name: "Acme",
    plugins: { crm: { ...rules().plugins.crm, accounts } },
  });
  expect(account("server")).toThrow("Acme provides this account.");
  expect(account("mail")).not.toThrow();
});

it("lets the person still rename, remove and turn off what may not run", () => {
  const database = quietDatabase();
  putCompanyInForce(database, { name: "Acme", limits: { companyOnly: ["plugins"] } });
  for (const source of own) {
    for (const act of ["renamed", "removed", "turned off"] as const)
      expect(() => assertPluginSourceAllowed(database, source, act)).not.toThrow();
    for (const act of ["run", "changed", { account: "mail" }] as const)
      expect(() => assertPluginSourceAllowed(database, source, act)).toThrow(
        "Not allowed by Acme.",
      );
  }
});
