import type { UserId } from "@opensteer/core";
import { companyPluginStanding, companyOf } from "@opensteer/database";
import { putCompanyInForce } from "@opensteer/database/test-support/company";
import { quietDatabase } from "@opensteer/database/test-support/quiet-database";
import { expect, it, vi } from "vitest";
import { PluginHosting } from "./plugin-hosting.js";

const ownerId = "usr_owner" as UserId;
const pluginId = "app_252169e9-de1b-4743-a005-50b6ed1b1fa0";
const person = { kind: "person", ownerId } as const;
const installed = { version: 1, digest: "one" };

/** The cloud side of a Home with one plugin, whose page is of a kind that can be shared. */
function setup(source: object, pageSource: "pages" | "server" = "pages") {
  const database = quietDatabase();
  const cloud = {
    blocker: vi.fn(async () => "signed-out" as const),
    get: vi.fn(async () => null),
    register: vi.fn(),
    grantAccess: vi.fn(),
  };
  const get = async () => ({
    id: pluginId,
    name: "CRM",
    source,
    company: companyPluginStanding(database, source),
    hosted: null,
    shared: false,
    deleting: false,
    version: { version: 1, pageSource, pages: { sha256: "a".repeat(64), sizeBytes: 1 } },
  });
  const hosting = new PluginHosting({
    plugins: { get },
    hosting: { database, access: async () => [] },
    hostedApps: cloud,
  } as never);
  const idempotencyKey = "key";
  return {
    database,
    cloud,
    share: () =>
      hosting.grantAccess(person, {
        type: "plugins.share.grant",
        pluginId,
        kind: "link",
        idempotencyKey,
      } as never),
    deploy: () =>
      hosting.deploy(person, { type: "plugins.hosted.deploy", pluginId, idempotencyKey } as never),
    detail: async () =>
      (await hosting.detail(ownerId, { ...(await get()), pageSource } as never)).share,
  };
}

const crm = { origin: "company", id: "crm", installed };
const taken = { origin: "catalog", id: "mail", installed, company: { key: "mail", own: true } };
const rules = {
  name: "Acme",
  plugins: { crm: { mcp: "https://mcp.acme.com" }, mail: { catalog: "mail" } },
};

it("never shares a company's plugin to the cloud, whatever its page is", async () => {
  for (const source of [crm, taken])
    for (const kind of ["pages", "server"] as const) {
      const { database, cloud, share, deploy, detail } = setup(source, kind);
      putCompanyInForce(database, rules);
      const refused = {
        code: "forbidden",
        reason: "company-managed",
        message: "Acme manages this plugin, so it can't be shared here.",
      };
      await expect(share()).rejects.toMatchObject(refused);
      await expect(deploy()).rejects.toMatchObject(refused);
      // The apps show no way to share it.
      expect(await detail()).toBeNull();
      expect(cloud.register).not.toHaveBeenCalled();
      expect(cloud.grantAccess).not.toHaveBeenCalled();
      // Nor while its folder is unusable and nobody knows the rules.
      putCompanyInForce(database, null, { suspended: true });
      await expect(share()).rejects.toMatchObject({ reason: "company-managed" });
    }
});

it("leaves sharing the person's own as it is, with a company and without", async () => {
  const own = setup({ origin: "agent" });
  for (const settings of [undefined, rules]) {
    if (settings) putCompanyInForce(own.database, settings);
    // It gets as far as the cloud, which this Home is not signed in to.
    await expect(own.share()).rejects.toMatchObject({
      reason: expect.not.stringContaining("company"),
    });
    expect(own.cloud.blocker).toHaveBeenCalled();
    expect(await own.detail()).toMatchObject({ available: false, entries: [] });
    own.cloud.blocker.mockClear();
  }
  // One the company gave back is the person's again.
  const back = setup(taken);
  putCompanyInForce(back.database, { name: "Acme" });
  expect(await back.detail()).toMatchObject({ entries: [] });
  companyOf(back.database).set(null);
});
