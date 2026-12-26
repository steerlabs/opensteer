import { createId, type HostInstanceId, type UserId } from "@opensteer/core";
import { homeWorkWaiting, wholeCompanyOf, type DatabaseSchema } from "@opensteer/database";
import { describeStore } from "@opensteer/database/test-support/store";
import type { Kysely } from "kysely";
import { afterEach, expect, vi } from "vitest";
import { steps, systemFolder, testHome, type TestHome } from "./company-home.test-support.js";
import { copiedCompanyServer } from "./company-server.test-support.js";

/**
 * Ends the Host at every single step of joining, applying, moving, ending and leaving: right before
 * it, and right after it was done but before the Home knew. The next start must finish or start
 * over: never half joined, never two keys, never the rules of one change with the secrets of
 * another.
 */
vi.mock("@opensteer/database", async (original) => {
  const database = await original<typeof import("@opensteer/database")>();
  const writeCompanyConnection: typeof database.writeCompanyConnection = async (...args) => {
    const support = await import("./company-home.test-support.js");
    return support.steps.around("write", () => database.writeCompanyConnection(...args));
  };
  return { ...database, writeCompanyConnection };
});
const untouched = steps.around;
afterEach(() => void (steps.around = untouched));

const ann = "ann@acme.example";
const minute = 60_000;
const rules = (access: string) => ({
  name: "Acme",
  accounts: { ai: { name: "Acme AI", engine: "codex", source: "openai", secret: "acme-ai" } },
  limits: { access },
});
type Company = Awaited<ReturnType<typeof copiedCompanyServer>>;

/** Runs `work` in a Host that ends at step `at`. Undefined when it had fewer steps than that. */
async function endedAt(at: number, side: "before" | "after", work: () => Promise<unknown>) {
  const walked: string[] = [];
  const ended = Promise.withResolvers<string>();
  let over = false;
  const never = <T>() => new Promise<T>(() => undefined);
  steps.around = async (what, run) => {
    if (over) return never();
    const last = walked.push(what) - 1 === at;
    const end = <T>() => {
      over = true;
      ended.resolve(what);
      return never<T>();
    };
    if (last && side === "before") return end();
    const done = await run();
    return last ? end() : done;
  };
  try {
    const what = await Promise.race([work().then(() => undefined), ended.promise]);
    return { what, walked };
  } finally {
    steps.around = untouched;
  }
}

describeStore("A Host that ends at every step", (it) => {
  const walk = async (
    fixture: { readonly database: Kysely<DatabaseSchema>; readonly owner: UserId },
    scene: {
      /** Brings a new Home and a new company to where the walk starts. */
      readonly before: (home: TestHome, company: Company) => Promise<unknown>;
      readonly work: (home: TestHome, company: Company) => Promise<unknown>;
      /** What a start has in force before it asks anybody. */
      readonly started?: (home: TestHome, company: Company) => unknown;
      /** What must hold in the end. */
      readonly after: (home: TestHome, company: Company, where: string) => Promise<unknown>;
      /** Every step there is, in order. */
      readonly steps: readonly string[];
    },
  ) => {
    for (const side of ["before", "after"] as const)
      for (let at = 0; ; at += 1) {
        await fixture.database.deleteFrom("companyConnection").execute();
        const company = await copiedCompanyServer();
        const home = testHome(fixture);
        try {
          await company.rules(rules("auto"));
          await company.secret(ann, "acme-ai", "sk-1");
          await scene.before(home, company);
          const { what, walked } = await endedAt(at, side, () => scene.work(home, company));
          const where = what ? `${side} step ${at}, ${what}` : "not at all";
          if (!what) expect(walked).toEqual(scene.steps);
          else {
            await home.start({ ask: false });
            await scene.started?.(home, company);
            home.service.start();
            await home.settled();
          }
          await scene.after(home, company, where);
          expect(home.told.errors, where).toEqual([]);
          if (!what) break;
        } finally {
          await home.service.close();
          await company.close();
        }
      }
  };
  const inForce = (database: Kysely<DatabaseSchema>) => {
    const current = wholeCompanyOf(database).current;
    return [current?.policy?.access ?? null, current?.secrets.get("acme-ai") ?? null];
  };
  const joined = async (home: TestHome, company: Company) => {
    await home.start();
    await home.join(company);
  };

  for (const locked of [false, true])
    it(`joins, or starts over (${locked ? "locked" : "by choice"})`, async ({ storeFixture }) => {
      const { database, createRunFixture } = storeFixture;
      const { userId: owner } = await createRunFixture(`company-kill-${locked}`);
      await walk(
        { database, owner },
        {
          before: async (home, company) => {
            if (locked) home.folder = systemFolder({ company: company.url });
            await home.start();
          },
          work: (home, company) => home.join(company),
          steps: [
            "POST /check-in",
            "claim",
            "POST /join/token",
            "write",
            "complete",
            "POST /check-in",
            "write",
          ],
          after: async (home, company, where) => {
            let forgotten = 0;
            if (home.state()?.status !== "active") {
              // Nothing is left of it but the lock, and the person starts again. The server may
              // know a key that was never written down here, and never hears from it.
              forgotten = await company.live(ann);
              expect(home.service.closed, where).toBe(locked);
              expect((await home.row())?.keySealed ?? null, where).toBeNull();
              expect(await home.join(company), where).toMatchObject({ joined: true });
            }
            expect(home.state(), where).toMatchObject({
              status: "active",
              locked,
              problem: null,
              person: { name: "Ann Arbor", email: ann },
            });
            expect(home.joining(), where).toBeNull();
            expect(home.service.closed, where).toBe(false);
            expect(inForce(database), where).toEqual(["auto", "sk-1"]);
            expect(await company.live(ann), where).toBe(1 + forgotten);
          },
        },
      );
    });

  it("has either the rules and secrets before a change or those after it", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId: owner } = await createRunFixture("company-kill-apply");
    await walk(
      { database, owner },
      {
        before: joined,
        work: async (home, company) => {
          await company.rules(rules("approval-required"));
          await company.secret(ann, "acme-ai", "sk-2");
          await home.wait(minute);
        },
        steps: ["POST /check-in", "write"],
        started: () =>
          expect([
            ["auto", "sk-1"],
            ["approval-required", "sk-2"],
          ]).toContainEqual(inForce(database)),
        after: async (home, company, where) => {
          expect(inForce(database), where).toEqual(["approval-required", "sk-2"]);
          expect(await company.live(ann), where).toBe(1);
          expect(home.state(), where).toMatchObject({ status: "active", problem: null });
        },
      },
    );
  });

  it("has one key after a move, and is never taken for ended", async ({ storeFixture }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId: owner } = await createRunFixture("company-kill-move");
    let old: Buffer | null = null;
    await walk(
      { database, owner },
      {
        before: async (home, company) => {
          await joined(home, company);
          old = (await home.row())!.keySealed;
          await home.service.close();
          home.instance = createId("hostInstance") as HostInstanceId;
        },
        work: (home) => home.start(),
        steps: ["write", "write", "POST /check-in", "write"],
        started: () => expect(inForce(database)).toEqual(["auto", "sk-1"]),
        after: async (home, company, where) => {
          expect(home.state(), where).toMatchObject({ status: "active", problem: null });
          expect(inForce(database), where).toEqual(["auto", "sk-1"]);
          expect(await company.live(ann), where).toBe(1);
          const row = (await home.row())!;
          expect(row, where).toMatchObject({ instance: home.instance, nextKeySealed: null });
          expect(row.keySealed, where).not.toEqual(old);
        },
      },
    );
  });

  for (const locked of [false, true])
    it(`is ended (${locked ? "locked" : "by choice"})`, async ({ storeFixture }) => {
      const { database, createRunFixture } = storeFixture;
      const { userId: owner } = await createRunFixture(`company-kill-end-${locked}`);
      await walk(
        { database, owner },
        {
          before: async (home, company) => {
            if (locked) home.folder = systemFolder({ company: company.url });
            await joined(home, company);
          },
          work: async (home, company) => {
            await company.end(ann);
            await home.wait(minute);
          },
          steps: ["POST /check-in", "write"],
          after: async (home, company, where) => {
            expect(home.state(), where).toMatchObject({ status: "ended", locked });
            expect(home.service.closed, where).toBe(locked);
            expect(inForce(database), where).toEqual([null, null]);
            expect(await home.row(), where).toMatchObject({
              keySealed: null,
              rules: null,
              secretsSealed: null,
              secretsVersion: null,
              person: { email: ann },
            });
            expect(await company.live(ann), where).toBe(0);
          },
        },
      );
    });

  it("leaves, gives its key back, and keeps no trace", async ({ storeFixture }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId: owner } = await createRunFixture("company-kill-leave");
    await walk(
      { database, owner },
      {
        before: joined,
        work: async (home) => {
          await home.command("company.leave");
          await home.takenBack();
        },
        steps: ["write", "DELETE /check-in", "write", "write"],
        after: async (home, company, where) => {
          // It ended before anything was written: the person sees that and leaves again.
          if (home.state()) await home.command("company.leave");
          expect(home.state(), where).toBeNull();
          expect(inForce(database), where).toEqual([null, null]);
          await home.takenBack();
          await home.settled();
          expect(await home.row(), where).toBeUndefined();
          expect(wholeCompanyOf(database).current, where).toBeNull();
          expect(await company.live(ann), where).toBe(0);
        },
      },
    );
  });

  it("wakes what waited when an answer in time is written down too late", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId: owner } = await createRunFixture("company-late-write");
    const company = await copiedCompanyServer();
    const home = testHome({ database, owner });
    try {
      await company.rules(rules("auto"));
      await company.secret(ann, "acme-ai", "sk-1");
      await home.start();
      await home.join(company);
      const { workMayStart } = home.told;
      home.clock.pass(24 * 60 * minute - minute);
      let waits: string | undefined;
      steps.around = async (what, run) => {
        if (what === "write") {
          home.clock.pass(2 * minute);
          // Whoever has work due looks now, finds that it waits, and looks no more.
          waits = (await homeWorkWaiting(database, new Date(home.clock.wall())))?.message;
        }
        return run();
      };
      await home.command("company.check");
      await home.settled();
      expect(waits).toMatch(/^Acme hasn't answered/u);
      expect(home.told.workMayStart).toBe(workMayStart + 1);
    } finally {
      await home.service.close();
      await company.close();
    }
  });

  it("follows the folder also when the database refused to write it down", async ({
    storeFixture,
  }) => {
    const { database, createRunFixture } = storeFixture;
    const { userId: owner } = await createRunFixture("company-refused-write");
    const home = testHome({ database, owner });
    const refusing = async (work: () => Promise<unknown>) => {
      steps.around = async () => {
        throw new Error("The database is away");
      };
      await work().catch(() => undefined);
      steps.around = untouched;
    };
    const present = systemFolder(rules("auto"), { secrets: { "acme-ai": "sk-1" } });
    await home.start();
    home.folder = present;
    await refusing(() => home.wait(minute));
    expect(await home.row()).toBeUndefined();
    await home.wait(minute);
    expect(home.state()).toMatchObject({ source: "folder", status: "active" });
    expect(inForce(database)).toEqual(["auto", "sk-1"]);

    // The same for a folder that went: no other look would ever take it back.
    home.folder = { kind: "none" };
    await home.wait(minute);
    await refusing(() => home.wait(minute));
    expect(await home.row()).toMatchObject({ leftAt: null });
    await home.wait(minute);
    await home.wait(minute);
    expect(home.state()).toBeNull();
    expect(await home.row()).toMatchObject({ leftAt: expect.any(Date) });
    await home.service.close();
  });
});
