import { companyHomeSays, createId, type HostInstanceId } from "@opensteer/core";
import { wholeCompanyOf, homeWorkWaiting } from "@opensteer/database";
import { describeStore } from "@opensteer/database/test-support/store";
import { expect } from "vitest";
import { hour, testHome } from "./company-home.test-support.js";
import {
  copiedCompanyServer,
  realCompanyServer,
  type TestCompanyServer,
} from "./company-server.test-support.js";

/**
 * One story of a Home and its company, told to the small copy of the server's wire that every test
 * here uses, and to the server itself when there is a checkout of its repository:
 *
 *   OPENSTEER_COMPANY_SERVER=<checkout of the company server> pnpm test:integration \
 *     apps/host/src/company/company.contract.integration.test.ts
 *
 * What passes with the copy alone says nothing about the server: run both when either changes.
 */
const checkout = process.env.OPENSTEER_COMPANY_SERVER;
const servers: readonly (readonly [string, () => Promise<TestCompanyServer>])[] = [
  ["the copy", copiedCompanyServer],
  ...(checkout ? [["the server itself", () => realCompanyServer(checkout)] as const] : []),
];
const ann = "ann@acme.example";
const account = { name: "Acme AI", engine: "codex", source: "openai", secret: "acme-ai" };
const settings = {
  name: "Acme",
  accounts: { ai: account },
  limits: { access: "auto", companyOnly: ["accounts"] },
};

describeStore("A Home and its company", (it) => {
  it.for(servers)(
    "joins, follows, waits, joins again, moves, is ended, and leaves, with %s",
    { timeout: 240_000 },
    async ([, open], { storeFixture }) => {
      const { database, createRunFixture } = storeFixture;
      const { userId: owner } = await createRunFixture("company-story");
      const company = await open();
      const home = testHome({ database, owner });
      await home.start();
      const held = async () =>
        (await homeWorkWaiting(database, new Date(home.clock.wall())))?.message ?? null;
      const inForce = () => wholeCompanyOf(database).current;
      try {
        await company.rules(settings, { "AGENTS.md": "Be kind.\n" });
        await company.secret(ann, "acme-ai", "sk-1");
        expect(home.state()).toBeNull();
        expect(await home.row()).toBeUndefined();

        // The person says no, and nothing is left of it.
        expect(await home.join(company, ann, "no")).toMatchObject({
          joined: false,
          detail: "You chose not to join. Nothing changed.",
        });
        expect(await home.row()).toBeUndefined();

        // They say yes: rules and secrets are in force with the first answer.
        expect(await home.join(company)).toMatchObject({ joined: true, title: "Joined Acme" });
        expect(home.state()).toMatchObject({
          source: "server",
          server: company.url,
          name: "Acme",
          status: "active",
          joined: true,
          locked: false,
          canLeave: true,
          person: { name: "Ann Arbor", email: ann },
          limits: {
            says: ["Agents get “Auto” access at most.", "Only AI accounts from Acme can be used."],
            refused: { accounts: "Not allowed by Acme." },
          },
          provides: {
            instructions: true,
            accounts: [{ key: "ai", name: "Acme AI", state: "waiting" }],
          },
          problem: null,
        });
        expect(inForce()?.secrets.get("acme-ai")).toBe("sk-1");
        expect(inForce()?.rules?.instructions).toContain("Be kind.");
        expect(await held()).toBeNull();
        expect(await company.live(ann)).toBe(1);
        const first = home.state()!.revision;

        // Nothing new: the same value stays in force, and nobody works through it again.
        const value = inForce();
        await home.wait(60_000);
        expect(inForce()).toBe(value);

        // Another secret alone, then other rules.
        await company.secret(ann, "acme-ai", "sk-2");
        await home.wait(60_000);
        expect(inForce()?.secrets.get("acme-ai")).toBe("sk-2");
        expect(home.state()!.revision).toBe(first);
        await company.rules({ ...settings, limits: { access: "approval-required" } });
        await home.wait(60_000);
        expect(home.state()).toMatchObject({
          limits: { says: ["Agents get “Supervised” access at most."], refused: {} },
          provides: { instructions: false },
        });
        expect(home.state()!.revision).not.toBe(first);

        // Rules nobody can read: the ones before stay, and it says so.
        const good = home.state()!.revision;
        home.fetch = async (...args) => {
          const response = await fetch(...args);
          const answer = (await response.json()) as { rules?: { files: Record<string, string> } };
          if (answer.rules) answer.rules.files["settings.json"] = '{ "offlineHours": "a day" }';
          return Response.json(answer, { status: response.status });
        };
        await company.rules({ ...settings, limits: { access: "full-access" } });
        await company.secret(ann, "acme-ai", "sk-3");
        await home.wait(60_000);
        expect(home.state()).toMatchObject({
          status: "active",
          revision: good,
          limits: { says: ["Agents get “Supervised” access at most."] },
          problem: companyHomeSays.outdated("Acme"),
        });
        expect(inForce()?.secrets.get("acme-ai")).toBe("sk-2");
        // They are not sent again until the company has others, or the app is another one.
        home.fetch = undefined;
        await home.wait(60_000);
        expect(home.state()!.revision).toBe(good);
        await home.service.close();
        await home.start();
        expect(home.state()).toMatchObject({ limits: { says: [] }, problem: null });
        expect(inForce()?.secrets.get("acme-ai")).toBe("sk-3");

        // The server is gone. Work goes on until the time limit, waits, and goes on by itself.
        await company.stop();
        // Whoever asks now hears it, and goes on with what is here.
        await expect(home.command("company.check")).rejects.toThrow(
          "Opensteer couldn't reach Acme. Check your connection, then try again.",
        );
        await home.wait(23 * hour);
        expect(home.state()).toMatchObject({ status: "active" });
        expect(await held()).toBeNull();
        await home.wait(2 * hour);
        expect(home.state()).toMatchObject({ status: "waiting" });
        expect(await held()).toBe(home.state()!.problem);
        expect(await held()).toMatch(/^Acme hasn't answered for too long/u);
        expect(inForce()?.rules).not.toBeNull();
        const before = home.told.workMayStart;
        const undo = await (async () => {
          await company.start();
          await home.wait(60_000);
          expect(home.state()).toMatchObject({ status: "active", problem: null });
          expect(await held()).toBeNull();
          expect(home.told.workMayStart).toBe(before + 1);
          return company.backup();
        })();

        // The server is restored from a backup: it knows no computer, and nothing is taken away.
        await undo();
        await home.wait(60_000);
        expect(home.state()).toMatchObject({
          status: "join-again",
          problem: companyHomeSays.forgotten("Acme", 24),
          limits: { says: [] },
        });
        expect(inForce()?.rules).not.toBeNull();
        expect(await held()).toBeNull();
        await home.wait(25 * hour);
        expect(await held()).not.toBeNull();
        expect(await home.join(company)).toMatchObject({ joined: true });
        expect(home.state()).toMatchObject({ status: "active", problem: null });
        expect(await held()).toBeNull();
        expect(await company.live(ann)).toBe(1);

        // Opensteer moves to another computer, which trades the key for one of its own.
        const old = (await home.row())!.keySealed;
        await home.service.close();
        home.instance = createId("hostInstance") as HostInstanceId;
        await home.start();
        const moved = (await home.row())!;
        expect(moved).toMatchObject({ instance: home.instance, nextKeySealed: null });
        expect(moved.keySealed).not.toEqual(old);
        expect(home.state()).toMatchObject({ status: "active" });
        expect(await company.live(ann)).toBe(1);

        // The company ends it: what it gave goes, and it says so until the person has read it.
        await company.end(ann);
        await home.wait(60_000);
        expect(home.state()).toMatchObject({
          status: "ended",
          joined: false,
          canLeave: true,
          limits: { says: [], refused: {} },
          problem:
            "Acme ended this computer's access. What it provided is gone, and what is yours is still here.",
        });
        expect(inForce()).toMatchObject({ rules: null, policy: null });
        expect(await home.row()).toMatchObject({
          keySealed: null,
          rules: null,
          secretsSealed: null,
        });
        expect(await held()).toBeNull();
        expect(home.service.closed).toBe(false);
        await home.takenBack();
        expect(await home.row()).toBeDefined();
        await home.command("company.leave");
        expect(home.state()).toBeNull();
        await home.settled();
        expect(await home.row()).toBeUndefined();
        expect(inForce()).toBeNull();

        // Joining again works, and so does leaving by hand.
        expect(await home.join(company)).toMatchObject({ joined: true });
        expect(await company.live(ann)).toBe(1);
        await home.command("company.leave");
        expect(home.state()).toBeNull();
        expect(inForce()).toMatchObject({ rules: null });
        await home.takenBack();
        expect(await company.live(ann)).toBe(0);
        expect(await home.row()).toBeUndefined();
        expect(inForce()).toBeNull();
        expect(home.told.errors).toEqual([]);
      } finally {
        await company.close();
        await home.service.close();
      }
    },
  );
});
