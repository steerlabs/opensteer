import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { issueCloudBrowser } from "../apps/control-plane/src/cloud-computers/cloud-browser.js";
import {
  cloudComputerFixture,
  integration,
} from "../apps/control-plane/src/cloud-computers/cloud-computers.test-support.js";
import { insertMacDeployment } from "../apps/control-plane/src/main-computer/main-computer.test-support.js";
import type { HostedCatalog } from "../apps/host/src/browser/hosted-catalog.js";
import { HostedAccount, HostedHome } from "../apps/host/src/browser/hosted-home.js";
import type { RunnerId } from "../packages/core/src/index.js";
import type { OpensteerStore } from "../packages/database/src/store.js";
import { outsideName } from "../packages/shared/src/outsideName.js";

integration("A Home and its Account", () => {
  const f = cloudComputerFixture({
    workspaces: {
      views: async () => new Map(),
      change: async () => {},
      browserController: async () => ({ closed: true, ms: 1 }),
    },
  });

  /** The Home's own code, speaking to the Account's own routes. */
  async function connect() {
    const { id, account } = await f.buy();
    const { host, credential } = await insertMacDeployment(f.database, account.id);
    const { deploymentId } = host;
    await f.database.transaction().execute(async (tx) => {
      await tx
        .updateTable("cloudComputers")
        .set({ deploymentId, bootCompletedAt: f.now, bootstrapReceiptAt: f.now })
        .where("id", "=", id)
        .execute();
      await issueCloudBrowser(tx, id, deploymentId);
    });
    const link = {
      select: () => link,
      where: () => link,
      executeTakeFirst: async () => ({ hostCredential: credential }),
    };
    const send = async (url: URL, { headers, body }: { headers: object; body: string }) => {
      const answer = await f.http({
        method: "POST",
        url: url.pathname,
        headers: { ...headers },
        payload: body,
      });
      return new Response(answer.body, { status: answer.statusCode });
    };
    const home = new HostedAccount(
      { database: { selectFrom: () => link } } as unknown as OpensteerStore,
      new URL("https://account.example.test"),
      send as unknown as typeof fetch,
    );
    const list = async () => (await home.placement("runner" as RunnerId))!;
    const catalog = (browserId: string) => ({ browserId }) as HostedCatalog;
    const hosted = new HostedHome(catalog((await list()).browsers[0]!.browserId), home);
    hosted.refresh = async () => {
      const { browsers, room } = await list();
      hosted.room = room;
      for (const { browserId, erased } of browsers) if (!erased) hosted.keep(catalog(browserId));
    };
    await hosted.refresh();
    return { id, hosted, list };
  }

  it("understand each other about making, naming and erasing cloud browsers", async () => {
    const { id, hosted, list } = await connect();
    const { browsers } = f.cloud;
    try {
      const main = hosted.main.catalog.browserId;
      const key = () => randomUUID();
      const made = { key: key(), name: "Work" };
      const make = async (request: { key: string; name: string }) =>
        (await hosted.make(request.key, request.name)).catalog.browserId;
      await expect(make(made)).rejects.toMatchObject({
        message: "This cloud browser has one profile.",
      });
      await browsers.setLimit(id, 2);
      const work = await make(made);
      expect(await make(made)).toBe(work);
      expect(await list()).toMatchObject({
        confirmed: true,
        earlier: false,
        room: 0,
        browsers: [
          { browserId: main, main: true },
          { browserId: work, main: false, name: "Work" },
        ],
      });
      await expect(make({ key: key(), name: "More" })).rejects.toMatchObject({
        message: "This Cloud Computer has room for 2 browser profiles.",
      });

      for (const typed of [
        "👩‍👩‍👧‍👦 Familie",
        "Work ".repeat(40),
        "line\nbreak\u0000\u202e",
        " \u00a0 ",
      ]) {
        const name = outsideName(typed, 120) || "Browser profile";
        expect(await hosted.name(work, name)).toBe(true);
        expect((await list()).browsers[1]!.name).toBe(name);
      }

      await f.database
        .updateTable("cloudComputerBrowsers")
        .set({ startAttempted: true })
        .where("browser", "=", work)
        .execute();
      expect(await hosted.erase(work)).toBe("erasing");
      f.now = new Date(Date.now() + 120_000);
      await browsers.drain();
      expect(await hosted.erase(work)).toBe("erased");
      expect((await list()).browsers[1]).toMatchObject({ browserId: work, erased: true });
      await expect(make(made)).rejects.toMatchObject({ message: "This profile was deleted." });
      expect(await hosted.erase("x-" + randomUUID())).toBeUndefined();
    } finally {
      hosted.close();
    }
  });
});
