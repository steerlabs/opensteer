import { companyHomeSays } from "@opensteer/core";
import { wholeCompanyOf, homeWorkWaiting, type DatabaseSchema } from "@opensteer/database";
import { describeStore } from "@opensteer/database/test-support/store";
import { sql, type Kysely } from "kysely";
import { systemClock } from "@opensteer/shared/clock";
import { expect, vi } from "vitest";
import { systemFolder, testHome, type TestHome } from "./company-home.test-support.js";
import { copiedCompanyServer } from "./company-server.test-support.js";

/** What the System folder of a computer does to its Home: rules of its own, and the lock. */
const ann = "ann@acme.example";
const minute = 60_000;
const settings = {
  name: "Acme",
  accounts: { ai: { name: "Acme AI", engine: "codex", source: "openai", secret: "acme-ai" } },
  limits: { access: "auto", companyOnly: ["accounts"] },
};
const unusable = {
  kind: "unusable",
  problem: "Somebody may change them.",
} as const;
const madeByStrangers = { ...unusable, strangers: true } as const;
const suspended = companyHomeSays.unusable(unusable.problem);
const none = { kind: "none" } as const;
/** The folder goes for good, which counts a minute after it was noticed. */
const remove = async (home: TestHome) => {
  home.folder = none;
  await home.wait(minute);
  await home.wait(minute);
};
const waiting = async (database: Kysely<DatabaseSchema>, home: TestHome) =>
  (await homeWorkWaiting(database, new Date(home.clock.wall())))?.message ?? null;

describeStore("The System folder and a Home", (it) => {
  it("applies its rules, suspends them, and takes them back only when they are gone", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId: owner } = await createRunFixture("company-folder");
    const home = testHome({ database, owner });
    const held = () => waiting(database, home);
    const inForce = () => wholeCompanyOf(database).current;
    await home.start();
    expect(home.state()).toBeNull();

    // On Windows any login can make the folder. Without a company that stops nobody's work.
    home.folder = madeByStrangers;
    await home.wait(minute);
    expect([home.state(), await held(), await home.row()]).toEqual([null, null, undefined]);

    // IT puts rules there while Opensteer runs. The Home's own maintenance notices.
    home.folder = systemFolder(settings, {
      files: { "AGENTS.md": "Be kind.\n" },
      secrets: { "acme-ai": "sk-1\n" },
    });
    await home.wait(minute);
    expect(home.state()).toMatchObject({
      source: "folder",
      server: null,
      name: "Acme",
      status: "active",
      joined: true,
      locked: false,
      canLeave: false,
      person: null,
      lastAnswerAt: null,
      freshUntil: null,
      limits: {
        says: ["Agents get “Auto” access at most.", "Only AI accounts from Acme can be used."],
        refused: { accounts: "Not allowed by Acme." },
      },
      provides: { instructions: true, accounts: [{ key: "ai", state: "waiting" }] },
      problem: null,
    });
    expect(inForce()?.secrets.get("acme-ai")).toBe("sk-1");
    expect(await held()).toBeNull();
    // Neither its rules nor its secrets are kept anywhere else.
    expect(await home.row()).toMatchObject({ rules: null, secretsSealed: null, server: null });
    await expect(home.command("company.leave")).rejects.toMatchObject({
      message: "This computer's administrator set these rules. Only they can take them away.",
    });
    await expect(
      home.command("company.join", { server: "opensteer.acme.com" }),
    ).rejects.toMatchObject({ message: /administrator sets the rules here/u });

    // Another secret alone is a change too.
    home.folder = systemFolder(settings, { secrets: { "acme-ai": "sk-2" } });
    await home.wait(minute);
    expect(inForce()?.secrets.get("acme-ai")).toBe("sk-2");
    const last = inForce()!;

    // Nobody can tell who wrote it now: everything waits, and nothing is taken back.
    home.folder = madeByStrangers;
    await home.wait(minute);
    expect(home.state()).toMatchObject({
      status: "untrusted",
      canLeave: false,
      problem: suspended,
      limits: {
        says: ["Agents get “Auto” access at most.", "Only AI accounts from Acme can be used."],
      },
      provides: { accounts: [{ key: "ai" }] },
    });
    expect(await held()).toBe(suspended);
    expect(inForce()).toMatchObject({ suspended: true, policy: { access: "auto" } });
    expect(inForce()!.rules).toBe(last.rules);
    expect(inForce()!.secrets).toBe(last.secrets);
    // Whatever the others report of it, the row stays.
    await home.takenBack();
    expect(await home.row()).toMatchObject({ leftAt: null });

    // A Home that starts like this cannot know them, and still takes nothing back.
    await home.service.close();
    await home.start();
    expect(inForce()).toMatchObject({ suspended: true, rules: null, policy: null });
    expect(home.state()).toMatchObject({ status: "untrusted", problem: suspended });
    expect(await held()).toBe(suspended);
    await home.takenBack();
    expect(await home.row()).toMatchObject({ leftAt: null });

    // It is right again, and work goes on by itself.
    const before = home.told.workMayStart;
    home.folder = systemFolder(settings, { secrets: { "acme-ai": "sk-2" } });
    await home.wait(minute);
    expect(home.state()).toMatchObject({ status: "active", problem: null });
    expect(inForce()).toMatchObject({ suspended: false, policy: { access: "auto" } });
    expect(await held()).toBeNull();
    expect(home.told.workMayStart).toBe(before + 1);

    // A word of a later version holds nothing back: all it can apply counts. No server read the
    // folder before, so it may as well be a mistake, and the page says which word it is.
    home.folder = systemFolder(
      { ...settings, limits: { access: "approval-required", acess: "auto" }, Limits: {} },
      { secrets: { "acme-ai": "sk-2" } },
    );
    await home.wait(minute);
    expect(home.state()).toMatchObject({
      status: "active",
      problem:
        "This Opensteer doesn't know Limits, limits.acess in Acme's rules. Check the spelling, or update Opensteer.",
      limits: { says: ["Agents get “Supervised” access at most."] },
    });
    expect(await held()).toBeNull();

    // Rules that cannot be read are the same as a folder that cannot be trusted.
    home.folder = systemFolder({ ...settings, offlineHours: "a day" });
    await home.wait(minute);
    expect(home.state()).toMatchObject({
      status: "untrusted",
      problem: companyHomeSays.unusable(
        "In settings.json, offlineHours must be a whole number from 1 to 8760, or null for no limit.",
      ),
    });
    expect(inForce()).toMatchObject({ suspended: true, policy: { access: "approval-required" } });

    // The folder goes: the company gives nothing any more, and once all is taken back it is over.
    await remove(home);
    expect(home.state()).toBeNull();
    expect(await held()).toBeNull();
    expect(inForce()).toMatchObject({ suspended: false, rules: null, policy: null });
    expect(await home.row()).toMatchObject({ leftAt: expect.any(Date) });
    // It is unusable again before that: what is left stays until somebody knows better.
    home.folder = unusable;
    await home.service.close();
    await home.start();
    expect(inForce()).toMatchObject({ suspended: true, rules: null });
    expect(await held()).toBe(suspended);
    await home.takenBack();
    expect(await home.row()).toMatchObject({ leftAt: null });
    await remove(home);
    await home.takenBack();
    expect(await home.row()).toBeUndefined();
    expect(inForce()).toBeNull();
    expect(home.requests).toBe(0);
    expect(home.told.errors).toEqual([]);
    await home.service.close();
  });

  it("takes nothing back while IT's tool replaces the folder, across a start too", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId: owner } = await createRunFixture("company-folder-replaced");
    const home = testHome({ database, owner });
    const inForce = () => wholeCompanyOf(database).current;
    const rules = () => systemFolder(settings, { secrets: { "acme-ai": "sk-1" } });
    home.folder = rules();
    await home.start();
    const heard: unknown[] = [];
    wholeCompanyOf(database).subscribe(() => void heard.push(inForce()));

    // The tool deletes the folder first, and writes the new one some seconds later.
    const before = inForce()!;
    home.folder = none;
    await home.wait(10_000);
    const gone =
      "The rules on this computer are gone. New work waits a minute, in case new ones are on their way.";
    expect(home.state()).toMatchObject({ status: "untrusted", problem: gone });
    expect(await waiting(database, home)).toBe(gone);
    expect(inForce()).toMatchObject({ suspended: true });
    expect(inForce()!.rules).toBe(before.rules);
    await home.wait(40_000);
    expect(await home.row()).toMatchObject({ source: "folder", leftAt: null });
    home.folder = rules();
    await home.wait(5_000);
    expect(home.state()).toMatchObject({ status: "active", problem: null });
    expect(await waiting(database, home)).toBeNull();

    // The Host starts just then: the row says there was one, and the minute counts from here.
    home.folder = none;
    await home.service.close();
    await home.start();
    expect(inForce()).toMatchObject({ suspended: true, rules: null });
    expect(await waiting(database, home)).toBe(gone);
    await home.takenBack();
    // Somebody sets the clock in the meantime: that is no minute.
    home.clock.set(2 * minute);
    await home.wait(50_000);
    expect(await home.row()).toMatchObject({ source: "folder", leftAt: null });
    expect(inForce()).toMatchObject({ suspended: true });

    // It is really gone: only now anybody hears that nothing is given any more.
    expect(heard).not.toContainEqual(expect.objectContaining({ suspended: false, rules: null }));
    await home.wait(10_000);
    expect(home.state()).toBeNull();
    expect(heard.at(-1)).toMatchObject({ suspended: false, rules: null });
    expect(await waiting(database, home)).toBeNull();
    await home.takenBack();
    expect(await home.row()).toBeUndefined();
    await home.service.close();
  });

  it("ends what the person had joined by choice when IT's own rules arrive", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId: owner } = await createRunFixture("company-folder-wins");
    const company = await copiedCompanyServer();
    const home = testHome({ database, owner });
    const inForce = () => wholeCompanyOf(database).current;
    try {
      await company.rules(settings);
      await company.secret(ann, "acme-ai", "sk-1");
      await home.start();
      await home.join(company);
      expect(await company.live(ann)).toBe(1);

      // While the folder cannot be used the company it joined is suspended with its own rules.
      home.folder = unusable;
      await home.wait(minute);
      expect(inForce()).toMatchObject({ suspended: true, policy: { access: "auto" } });
      expect(home.state()).toMatchObject({ status: "untrusted", canLeave: false });
      await expect(home.command("company.leave")).rejects.toMatchObject({
        message: "The rules on this computer can't be used now. Leave once they can.",
      });
      // A start keeps them, for these rules are its own.
      await home.service.close();
      await home.start();
      expect(inForce()).toMatchObject({ suspended: true, policy: { access: "auto" } });
      // It still asks its server, whose word that it ended counts all the same.
      await company.rules({ ...settings, limits: { access: "approval-required" } });
      await home.wait(minute);
      expect(inForce()).toMatchObject({ suspended: true, policy: { access: "approval-required" } });

      // A change that can't be written changes nothing, at the company's server either.
      await sql`alter table company_connection add constraint full_disk
        check (source = 'server') not valid`.execute(database);
      home.folder = systemFolder({ name: "IT", limits: { access: "full-access" } });
      await home.wait(minute);
      expect(home.told.errors.splice(0)).not.toEqual([]);
      expect(home.state()).toMatchObject({ source: "server" });
      expect(await company.live(ann)).toBe(1);
      await sql`alter table company_connection drop constraint full_disk`.execute(database);
      await home.wait(minute);
      expect(home.state()).toMatchObject({ source: "folder", name: "IT", person: null });
      expect(inForce()).toMatchObject({ suspended: false, policy: { access: "full-access" } });
      expect(inForce()!.secrets.size).toBe(0);
      expect(await home.row()).toMatchObject({ keySealed: null, rules: null, server: null });
      await expect.poll(() => company.live(ann)).toBe(0);

      await remove(home);
      await home.takenBack();
      expect(await home.row()).toBeUndefined();

      // One that ended takes back what it gave, whatever the folder looks like.
      await home.join(company);
      home.folder = unusable;
      await company.end(ann);
      await home.wait(minute);
      expect(inForce()).toMatchObject({ suspended: false, rules: null });
      expect(home.state()).toMatchObject({ status: "untrusted", problem: suspended });
      expect(home.told.errors).toEqual([]);
    } finally {
      await company.close();
      await home.service.close();
    }
  });

  it("asks no server while it loads, and gives a key back only once it may", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId: owner } = await createRunFixture("company-folder-load");
    const company = await copiedCompanyServer();
    const home = testHome({ database, owner });
    try {
      await company.rules(settings);
      await home.start();
      await home.join(company);
      await home.service.close();
      // IT's own rules came while it was off, or it was restored on another computer.
      home.folder = systemFolder({ name: "IT" });
      const before = home.requests;
      await home.start({ ask: false });
      expect(home.state()).toMatchObject({ source: "folder", name: "IT" });
      expect(home.requests).toBe(before);
      expect(await company.live(ann)).toBe(1);
      home.service.start();
      await expect.poll(() => company.live(ann)).toBe(0);
      expect(home.requests).toBe(before + 1);
    } finally {
      await company.close();
      await home.service.close();
    }
  });

  it("ends a join of another company as IT's lock arrives, and says why", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId: owner } = await createRunFixture("company-lock-arrives");
    const [first, company] = [await copiedCompanyServer(), await copiedCompanyServer()];
    const home = testHome({ database, owner });
    try {
      await home.start();
      const launched = await home.launch(first.url);
      const page = await first.visit(launched.authorizationUrl, ann, "yes");
      expect(home.joining()).toMatchObject({ server: first.url, state: "waiting" });
      // While nobody can say what the folder means, the person may still finish.
      home.folder = { kind: "unusable", problem: "It is not plain text." };
      await home.wait(minute);
      expect(home.joining()).toMatchObject({ server: first.url, state: "waiting" });
      home.folder = systemFolder({ company: company.url });
      await home.wait(minute);
      const problem = `This computer belongs to ${new URL(company.url).host}. It can't join another company.`;
      expect(home.joining()).toEqual({ server: first.url, state: "failed", problem });
      // The page that is still open in their browser says the same.
      expect(await home.back(launched, page)).toMatchObject({ joined: false, detail: problem });
      expect(home.state()).toMatchObject({ server: company.url, status: "not-joined" });
      expect(home.told.errors).toEqual([]);
    } finally {
      await Promise.all([first.close(), company.close(), home.service.close()]);
    }
  });

  it("looks again in seconds while nobody could say what the folder is", async ({
    storeFixture,
    onTestFinished,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId: owner } = await createRunFixture("company-passing");
    const schedule = vi.spyOn(systemClock, "schedule").mockReturnValue(() => undefined);
    onTestFinished(() => schedule.mockRestore());
    /** In how many seconds this Home looks again by itself. */
    const next = () => Math.round(schedule.mock.lastCall![1] / 1_000);
    const home = testHome({ database, owner });
    try {
      home.folder = systemFolder({ name: "Acme" });
      await home.start();
      expect(home.state()).toMatchObject({ status: "active", problem: null });
      expect(next()).toBe(60);
      const problem = "Opensteer could not find out just now who controls the System folder.";
      home.folder = { kind: "unusable", problem, passing: true };
      await home.wait(minute);
      // Nothing is known to be wrong, so nobody is sent to repair anything.
      expect(home.state()).toMatchObject({
        status: "untrusted",
        problem: `New work waits a moment. ${problem}`,
      });
      expect(next()).toBe(5);
      schedule.mock.lastCall![0]();
      await home.settled();
      expect(next()).toBe(10);
      home.folder = systemFolder({ name: "Acme" });
      schedule.mock.lastCall![0]();
      await home.settled();
      expect(home.state()).toMatchObject({ status: "active", problem: null });
      expect(await waiting(database, home)).toBeNull();
      expect(next()).toBe(60);
      // What is wrong with it, somebody has to put right.
      home.folder = { kind: "unusable", problem: "It is not plain text." };
      await home.wait(minute);
      expect(next()).toBe(60);
    } finally {
      await home.service.close();
    }
  });

  it("opens a locked computer only to the company it belongs to, joined as the Account's person", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId: owner } = await createRunFixture("company-lock");
    const company = await copiedCompanyServer();
    const other = await copiedCompanyServer();
    const home = testHome({ database, owner });
    const held = () => waiting(database, home);
    const inForce = () => wholeCompanyOf(database).current;
    const lock = systemFolder({ company: company.url });
    const { host } = new URL(company.url);
    try {
      await company.rules(settings);
      await company.secret(ann, "acme-ai", "sk-1");
      home.folder = lock;
      await home.start();
      expect(home.service.closed).toBe(true);
      expect(home.state()).toMatchObject({
        source: "server",
        server: company.url,
        name: host,
        status: "not-joined",
        joined: false,
        locked: true,
        canLeave: false,
        person: null,
      });
      const join = companyHomeSays.unjoined(host);
      expect(await held()).toBe(join);
      expect(home.service.refusal()).toMatchObject({ reason: "company-gate", message: join });
      expect(home.requests).toBe(0);

      const refused = (server: string, surface?: "personal-remote") =>
        home.command("company.join", { server }, surface).then(
          () => null,
          (error: Error) => error.message,
        );
      expect(await refused(other.url)).toBe(
        `This computer belongs to ${host}. It can't join another company.`,
      );
      expect(await refused(company.url, "personal-remote")).toBe("Finish this on Ann's Mac.");
      home.account = null;
      expect(await refused(company.url)).toBe("Sign in to Opensteer with your work account first.");
      home.account = ann;
      await expect(home.command("company.leave")).rejects.toMatchObject({
        message: `This computer belongs to ${host}. Only they can end that.`,
      });

      /** Joins, and asks all the while as an app does: it always hears of the join or its company. */
      const joinSeen = async (email: string) => {
        const launched = await home.launch(company.url);
        const visited = await company.visit(launched.authorizationUrl, email);
        let page: Awaited<ReturnType<typeof home.back>> | undefined;
        const joining = home.back(launched, visited).then((answer) => (page = answer));
        while (!page) {
          expect(home.service.closed && home.joining() === null).toBe(false);
          await new Promise(setImmediate);
        }
        await home.settled();
        return joining;
      };

      // Somebody else signs in at the company: nothing changes, and their key is given back.
      expect(await joinSeen("bob@acme.example")).toMatchObject({
        joined: false,
        detail: `You signed in to Acme as bob@acme.example, but to Opensteer as ${ann}. Use the same person for both.`,
      });
      expect(await company.live("bob@acme.example")).toBe(0);
      expect(home.service.closed).toBe(true);
      expect(await home.row()).toMatchObject({ keySealed: null });
      expect(home.state()).toMatchObject({
        status: "not-joined",
        problem: join,
        joinedAt: null,
      });
      expect(home.joining()).toEqual({
        server: company.url,
        state: "failed",
        problem: expect.stringContaining("Use the same person for both."),
      });

      // The Account's own person, however either side writes the address.
      home.account = "Ａnn@ACME.example";
      expect(await joinSeen(ann)).toMatchObject({ joined: true });
      expect(home.service.closed).toBe(false);
      expect(home.state()).toMatchObject({ status: "active", locked: true, canLeave: false });
      expect(await held()).toBeNull();
      expect(home.told.workMayStart).toBe(1);
      await expect(home.command("company.leave")).rejects.toMatchObject({
        message: "This computer belongs to Acme. Only they can end that.",
      });

      // The company knows them by another name and address now: that is shown, and ends nothing,
      // though the Account still has the old one.
      const { gateClosed } = home.told;
      company.known(ann, { name: "Ann Smith", email: "ann.smith@acme.example" });
      await home.wait(minute);
      expect(home.state()).toMatchObject({
        status: "active",
        locked: true,
        problem: null,
        person: { name: "Ann Smith", email: "ann.smith@acme.example" },
      });
      expect(home.service.closed).toBe(false);
      await home.service.close();
      await home.start();
      expect(home.service.closed).toBe(false);
      expect(home.state()).toMatchObject({ status: "active" });
      expect(home.told.gateClosed).toBe(gateClosed);
      expect(await held()).toBeNull();
      company.known(ann, { name: "Ann Arbor", email: ann });

      // It moves to a computer without a lock, and stays locked: only the company ends it.
      home.folder = none;
      await home.service.close();
      await home.start();
      expect(home.state()).toMatchObject({ status: "active", locked: true, canLeave: false });
      // Rules somebody puts on that computer do not free it either.
      home.folder = systemFolder({ name: "Mine", limits: {} });
      await home.wait(minute);
      expect(home.state()).toMatchObject({ source: "server", name: "Acme", locked: true });
      await remove(home);

      // The company ends it: the gate closes, everywhere it goes, until it joins again.
      const closed = home.told.gateClosed;
      await company.end(ann);
      await home.wait(minute);
      expect(home.service.closed).toBe(true);
      expect(home.told.gateClosed).toBe(closed + 1);
      const ended = companyHomeSays.stopped("Acme");
      expect(home.state()).toMatchObject({ status: "ended", problem: ended });
      expect(await held()).toBe(ended);
      expect(inForce()).toMatchObject({ rules: null, suspended: false });
      await home.takenBack();
      await home.service.close();
      await home.start();
      expect(home.service.closed).toBe(true);
      expect(home.state()).toMatchObject({ status: "ended", locked: true });
      expect(await home.row()).toMatchObject({ keySealed: null, rules: null, secretsSealed: null });
      home.folder = lock;
      await home.wait(minute);
      expect(home.state()).toMatchObject({ status: "ended" });
      expect(await home.join(company)).toMatchObject({ joined: true });
      expect(home.service.closed).toBe(false);
      expect(home.state()).toMatchObject({ status: "active", problem: null });
      expect(await company.live(ann)).toBe(1);

      // The computer belongs to another company from now on.
      home.folder = systemFolder({ company: other.url });
      await home.wait(minute);
      expect(home.service.closed).toBe(true);
      expect(await refused(other.url)).toBe(
        `This Opensteer belongs to Acme, and this computer to another company.`,
      );
      expect(home.told.errors).toEqual([]);
    } finally {
      await Promise.all([company.close(), other.close()]);
      await home.service.close();
    }
  });

  it("checks who joined a locked computer also when the answer to that was lost", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId: owner } = await createRunFixture("company-lock-lost");
    const company = await copiedCompanyServer();
    const home = testHome({ database, owner });
    try {
      await company.rules(settings);
      home.folder = systemFolder({ company: company.url });
      await home.start();
      // The server takes the key, forgets the code, and its answer is lost.
      company.answered = (path) => {
        if (path !== "POST /join/token") return;
        company.forget();
        throw new Error("The line is cut");
      };
      expect(await home.join(company, "bob@acme.example")).toMatchObject({
        joined: false,
        detail: expect.stringMatching(/as bob@acme\.example, but to Opensteer as ann@/u),
      });
      expect(home.service.closed).toBe(true);
      expect(home.state()).toMatchObject({ status: "not-joined", person: null });
      expect(await company.live("bob@acme.example")).toBe(0);
      expect(await home.join(company)).toMatchObject({ joined: true });
      expect(home.service.closed).toBe(false);
      expect(home.state()).toMatchObject({ status: "active", person: { email: ann } });
      expect(await company.live(ann)).toBe(1);
    } finally {
      await company.close();
      await home.service.close();
    }
  });

  it("locks a Home that had joined the same company by choice, and frees one that only waited", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId: owner } = await createRunFixture("company-lock-later");
    const company = await copiedCompanyServer();
    const home = testHome({ database, owner });
    const lock = () => systemFolder({ company: company.url });
    try {
      await company.rules(settings);
      home.folder = lock();
      await home.start();
      expect(home.service.closed).toBe(true);
      // IT takes the lock away before anybody joined: there never was a company.
      home.folder = none;
      await home.wait(minute);
      expect(home.service.closed).toBe(true);
      // A start in that minute does not open it either.
      await home.service.close();
      await home.start();
      expect(home.service.closed).toBe(true);
      expect(home.state()).toMatchObject({ status: "not-joined", server: company.url });
      await home.wait(minute);
      expect(home.service.closed).toBe(false);
      expect(home.state()).toBeNull();
      expect(await home.row()).toBeUndefined();

      await home.join(company);
      expect(home.state()).toMatchObject({ locked: false, canLeave: true });
      home.folder = lock();
      await home.wait(minute);
      expect(home.service.closed).toBe(false);
      expect(home.state()).toMatchObject({ locked: true, canLeave: false, status: "active" });

      // Joined by choice as somebody else than the Account's person: a lock does not take that.
      await remove(home);
      expect(home.state()).toMatchObject({ locked: true });
      home.account = "bob@acme.example";
      await home.service.close();
      await company.end(ann);
      await home.start();
      expect(home.service.closed).toBe(true);
      home.account = ann;
      expect(await home.join(company)).toMatchObject({ joined: true });
      expect(home.service.closed).toBe(false);
    } finally {
      await company.close();
      await home.service.close();
    }
  });

  it("stays closed on a computer that is locked after somebody else had joined by choice", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId: owner } = await createRunFixture("company-lock-other");
    const company = await copiedCompanyServer();
    const home = testHome({ database, owner });
    try {
      await company.rules(settings);
      await home.start();
      await home.join(company, "bob@acme.example");
      expect(home.state()).toMatchObject({ status: "active", person: { name: "Bob Berg" } });
      home.folder = systemFolder({ company: company.url });
      await home.wait(minute);
      expect(home.service.closed).toBe(true);
      expect(home.told.gateClosed).toBe(1);
      expect(home.state()).toMatchObject({ status: "not-joined", locked: true });
      // IT sees what it waits for, until the right person joined.
      const problems = () => company.seen.findLast(({ body }) => body?.problems)?.body?.problems;
      await home.wait(minute);
      expect(problems()).toEqual([{ code: "sign-in-needed" }]);
      expect(await home.join(company)).toMatchObject({ joined: true });
      expect(home.service.closed).toBe(false);
      await home.wait(minute);
      expect(problems()).toEqual([]);
      expect(home.state()).toMatchObject({ status: "active", person: { email: ann } });
      await expect.poll(() => company.live("bob@acme.example")).toBe(0);
    } finally {
      await company.close();
      await home.service.close();
    }
  });

  it("does not take a lock for joined that arrives while the person is leaving", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId: owner } = await createRunFixture("company-lock-leaving");
    const company = await copiedCompanyServer();
    const home = testHome({ database, owner });
    try {
      await company.rules(settings);
      await home.start();
      await home.join(company, "bob@acme.example");
      await company.stop();
      await home.command("company.leave");
      await home.settled();
      // Its key is still here, for the server could not take it back yet.
      expect(await home.row()).toMatchObject({ keySealed: expect.any(Buffer) });
      await company.start();
      home.folder = systemFolder({ company: company.url });
      await home.service.close();
      await home.start();
      expect(home.service.closed).toBe(true);
      expect(await home.row()).toMatchObject({ keySealed: null, leftAt: null, locked: true });
      await expect.poll(() => company.live("bob@acme.example")).toBe(0);
    } finally {
      await company.close();
      await home.service.close();
    }
  });
});
