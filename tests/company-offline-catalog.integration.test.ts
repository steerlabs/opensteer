import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { copiedCompanyServer } from "../apps/host/src/company/company-server.test-support.js";
import {
  signedIn,
  startCompanyHome,
} from "../apps/host/src/plugins/company-plugins.test-support.js";
import {
  pluginCatalogReader,
  pluginCatalogUnavailable,
} from "../packages/client/src/plugins/index.js";

/** The public catalog's address, as a company's network has it: missing first, then as it is told. */
async function catalogSite() {
  let silent = false;
  /** The requests nobody answered, each until its reader gives up. */
  const waiting = new Set<ServerResponse>();
  const server = createServer((_request, response) => {
    if (!silent) return void response.writeHead(404).end();
    waiting.add(response);
    response.on("close", () => waiting.delete(response));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const close = async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  };
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/index.json`,
    waiting,
    close,
    becomes: async (what: "silent" | "refused") => {
      if (what === "silent") silent = true;
      else await close();
    },
  };
}

it.for(["silent", "refused"] as const)(
  "gives a company's plugins where the public catalog's address is %s",
  { timeout: 120_000 },
  async (what, test) => {
    const [company, site] = await Promise.all([copiedCompanyServer(), catalogSite()]);
    test.onTestFinished(site.close);
    test.onTestFinished(() => company.close());
    const home = await startCompanyHome(test, {
      catalogUrl: site.url,
      // The company's services stand on this computer here, where a real Home never goes.
      mode: "development",
    });
    const { service, manifest, host } = home;
    await site.becomes(what);
    const rules = (tickets: object) =>
      company.rules(
        {
          name: "Acme",
          plugins: {
            crm: {
              name: "CRM",
              required: true,
              accounts: { crm: { token: "crm-key" } },
              privateOrigins: [service],
            },
            tickets: {
              name: "Tickets",
              mcp: `${service}/mcp`,
              accounts: { server: { token: "tickets-key" } },
              privateOrigins: [service],
              ...tickets,
            },
          },
        },
        {
          "plugins/crm/package.json": manifest,
          "plugins/crm/index.ts": signedIn(`${service}/crm`, 1),
        },
      );
    await rules({});
    await company.secret("ann@acme.example", "crm-key", "first-secret");
    await company.secret("ann@acme.example", "tickets-key", "jira-secret");
    /** Nothing went on only once the Home had given the catalog up. */
    const goesOnWithoutIt = () =>
      expect(site.waiting.size > 0, "the catalog is still being asked").toBe(what === "silent");

    await home.join(company);
    expect(home.states()).toEqual({ crm: "installed", tickets: "offered" });
    goesOnWithoutIt();

    // What the app lists, finds and opens there: the company's, and that the rest is missing.
    const listed = async (search = "") => {
      const page = await pluginCatalogReader({ rpc: host.api } as never, search)(null);
      expect(page.issue).toMatchObject({ reason: pluginCatalogUnavailable });
      return page.items.map(({ name, pluginId }) => [name, pluginId !== null]);
    };
    expect(await listed()).toEqual([
      ["CRM", true],
      ["Tickets", false],
    ]);
    expect(await listed("tick")).toEqual([["Tickets", false]]);
    goesOnWithoutIt();
    const found = await host.api["plugins.catalog.list"]({ limit: 30, search: "tickets" });
    if (!found.ok) throw new Error(found.error.message);
    const { id: catalogId } = found.data.items[0]!;
    expect(await host.api["plugins.catalog.get"]({ catalogId })).toMatchObject({
      ok: true,
      data: { name: "Tickets" },
    });

    await home.done({ type: "plugins.install", source: { kind: "catalog", catalogId } });
    await home.parts().updater.idle();
    goesOnWithoutIt();
    const tickets = async () => (await home.given()).get("tickets")!;
    const installed = await tickets();
    const issues = async () => JSON.stringify(await home.call(installed.id, "issues"));
    expect(await issues()).toContain("ACME-1");
    expect(await listed()).toEqual([
      ["CRM", true],
      ["Tickets", true],
    ]);

    // What the company changes of it arrives as well, and all of it is there when a Home starts.
    await rules({ name: "Tickets EU" });
    await home.done({ type: "company.check" });
    await home.parts().updater.idle();
    goesOnWithoutIt();
    const changed = await tickets();
    expect(changed).toMatchObject({ id: installed.id, name: "Tickets EU" });
    expect(changed.activeVersion).toBeGreaterThan(installed.activeVersion);
    await home.restart();
    goesOnWithoutIt();
    expect(home.states()).toEqual({ crm: "installed", tickets: "installed" });
    expect(await issues()).toContain("ACME-1");
  },
);
