import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import { companyHomeSays, createId, type HostInstanceId } from "@opensteer/core";
import { companyInForce, wholeCompanyOf, homeWorkWaiting } from "@opensteer/database";
import { describeStore, type StoreFixture } from "@opensteer/database/test-support/store";
import { sql } from "kysely";
import { expect } from "vitest";
import { hour, systemFolder, testHome } from "./company-home.test-support.js";
import { copiedCompanyServer } from "./company-server.test-support.js";

/**
 * What a network, a clock, a server, a browser and a person may do to a Home's company, and what
 * must come of it. The rows named are those of the acceptance plan.
 */
const ann = "ann@acme.example";
const minute = 60_000;
const day = 24 * hour;
const settings = {
  name: "Acme",
  accounts: { ai: { name: "Acme AI", engine: "codex", source: "openai", secret: "acme-ai" } },
  limits: { access: "auto" },
};
const startAgain = "This sign-in is over. Go back to Opensteer and start again.";

describeStore("A Home, its company, and what may go wrong", (it) => {
  const scene = async ({ database, createRunFixture }: StoreFixture, label: string) => {
    const { userId: owner } = await createRunFixture(label);
    const company = await copiedCompanyServer();
    const home = testHome({ database, owner });
    await company.rules(settings);
    await company.secret(ann, "acme-ai", "sk-1");
    await home.start();
    return {
      database,
      company,
      home,
      inForce: () => wholeCompanyOf(database).current,
      held: async () =>
        (await homeWorkWaiting(database, new Date(home.clock.wall())))?.message ?? null,
      close: async () => {
        await company.close();
        await home.service.close();
      },
    };
  };

  it("X3: takes nothing but the contract's words for an answer, and recovers by itself", async ({
    storeFixture,
  }) => {
    const { company, home, inForce, held, close } = await scene(storeFixture, "company-net");
    try {
      await home.join(company);
      const good = inForce();
      const row = await home.row();
      const html = (status: number) => (response: ServerResponse) => {
        response.writeHead(status, { "content-type": "text/html" });
        response.end("<html>Welcome to the hotel. Please sign in.</html>");
      };
      const json = (status: number, body: unknown) => (response: ServerResponse) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      const person = { id: "u-ann", name: "Ann Arbor", email: ann };
      const answers: Record<string, (response: ServerResponse) => void> = {
        "a hotel's page": html(200),
        "a hotel's refusal": html(401),
        "a redirect": (response) => response.writeHead(302, { location: "/elsewhere" }).end(),
        "a server error": html(500),
        "a proxy that is on its own": html(503),
        "too many questions": json(429, { code: "ended" }),
        "ended, but not as the contract says it": json(200, { code: "ended" }),
        "ended with another status": json(403, { code: "ended" }),
        "a word nobody knows": json(401, { code: "gone" }),
        "no rules": json(503, { code: "no-rules" }),
        "a yes to everybody": json(200, {}),
        "rules without a revision": json(200, {
          person,
          rules: { files: { "settings.json": "{}" } },
        }),
        "rules that are not files": json(200, { person, rules: { revision: "r", files: ["a"] } }),
        "half an answer": (response) => {
          response.writeHead(200, { "content-type": "application/json", "content-length": "900" });
          response.write('{"rules":');
          response.destroy();
        },
        "no line at all": (response) => void response.destroy(),
      };
      for (const [what, answer] of Object.entries(answers)) {
        company.interfere = (_path, response) => {
          answer(response);
          return true;
        };
        const asked = company.seen.length;
        await home.wait(minute);
        expect(company.seen.length, what).toBe(asked + 1);
        expect(inForce(), what).toBe(good);
        expect(home.state(), what).toMatchObject({ status: "active", problem: null });
        expect((await home.row())!.keySealed, what).toEqual(row!.keySealed);
      }
      // A certificate this computer does not trust: the request never gets anywhere.
      company.interfere = undefined;
      home.fetch = async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error("self-signed certificate"), {
            code: "DEPTH_ZERO_SELF_SIGNED_CERT",
          }),
        });
      };
      await home.wait(minute);
      expect(inForce()).toBe(good);
      home.fetch = undefined;

      // The computer slept a week: the wall clock went on, the other one did not.
      home.clock.set(7 * 24 * hour);
      expect(await held()).toMatch(/^Acme hasn't answered for too long/u);
      await company.stop();
      await home.wait(minute);
      expect(home.state()).toMatchObject({ status: "waiting" });
      expect(inForce()).toBe(good);
      const before = home.told.workMayStart;
      await company.start();
      await home.wait(minute);
      expect(home.state()).toMatchObject({ status: "active", problem: null });
      expect(await held()).toBeNull();
      expect(home.told.workMayStart).toBe(before + 1);
      expect(home.told.errors).toEqual([]);
    } finally {
      await close();
    }
  });

  it("holds new work until the first rules are here", async ({ storeFixture }) => {
    const { company, home, inForce, held, close } = await scene(storeFixture, "company-none");
    try {
      let ruleless = true;
      company.interfere = (path, response) => {
        // Only a computer it knows hears that.
        if (!ruleless || path !== "POST /check-in" || !response.req.headers.authorization)
          return false;
        response.writeHead(503, { "content-type": "application/json" });
        response.end('{"code":"no-rules"}');
        return true;
      };
      expect(await home.join(company)).toMatchObject({ joined: true });
      const because = companyHomeSays.ruleless("Acme");
      expect(home.state()).toMatchObject({ status: "waiting", problem: because, canLeave: true });
      expect(await held()).toBe(because);
      expect(inForce()).toMatchObject({ rules: null, policy: null });
      ruleless = false;
      await home.wait(minute);
      expect(await held()).toBeNull();
      expect(home.state()).toMatchObject({ status: "active", problem: null });
    } finally {
      await close();
    }
  });

  it("X9: counts its last answer by both clocks, so nobody stretches it", async ({
    storeFixture,
  }) => {
    const { company, home, held, close } = await scene(storeFixture, "company-clock");
    const late = /^Acme hasn't answered for too long/u;
    try {
      await home.join(company);
      await company.stop();
      // Somebody sets the clock back while Opensteer runs: the other clock goes on.
      await home.wait(20 * hour);
      home.clock.set(-19 * hour);
      await home.wait(minute);
      expect(await held()).toBeNull();
      await home.wait(4 * hour);
      expect(await held()).toMatch(late);
      // Set back once it is over, it is over all the same.
      home.clock.set(-2 * hour);
      await home.wait(minute);
      expect(await held()).toMatch(late);
      expect(home.state()).toMatchObject({ status: "waiting" });
      // Nor does a start at the wrong time forget it.
      await home.service.close();
      await home.start();
      expect(await held()).toMatch(late);
      expect(home.state()).toMatchObject({ status: "waiting" });

      // The server's word counts for the clock as it is now.
      await company.start();
      await home.wait(minute);
      expect(await held()).toBeNull();
      await company.stop();
      // Set back while Opensteer is not running: what it wrote last shows that.
      await home.wait(23 * hour);
      expect(await held()).toBeNull();
      await home.service.close();
      home.clock.set(-20 * hour);
      await home.start();
      expect(await held()).toMatch(late);
      expect(home.state()).toMatchObject({ status: "waiting" });

      // Two days ahead and right again, with the server there: it recovers each time.
      await company.start();
      for (const days of [2, -2]) {
        home.clock.set(days * 24 * hour);
        await home.wait(minute);
        expect(home.state()).toMatchObject({ status: "active", problem: null });
        await home.service.close();
        await home.start();
        expect(home.state()).toMatchObject({ status: "active", problem: null });
        expect(await held()).toBeNull();
      }
      expect(home.told.errors).toEqual([]);
    } finally {
      await close();
    }
  });

  it("goes on with what waited when its last answer ran out while the computer slept", async ({
    storeFixture,
  }) => {
    const { company, home, held, close } = await scene(storeFixture, "company-asleep");
    try {
      await home.join(company);
      const before = home.told.workMayStart;
      home.clock.pass(25 * hour);
      // Awake: whoever looks before the first check-in finds that new work waits, and looks no more.
      expect(await held()).not.toBeNull();
      await home.command("company.check");
      await home.settled();
      expect(await held()).toBeNull();
      expect(home.told.workMayStart).toBe(before + 1);
      await home.wait(minute);
      expect(home.told.workMayStart).toBe(before + 1);
    } finally {
      await close();
    }
  });

  it("follows the company's own time limit, and none when it sets none", async ({
    storeFixture,
  }) => {
    const { company, home, held, close } = await scene(storeFixture, "company-hours");
    try {
      await company.rules({ ...settings, offlineHours: 1 });
      await home.join(company);
      await company.stop();
      await home.wait(hour - minute);
      expect(await held()).toBeNull();
      await home.wait(2 * minute);
      expect(await held()).not.toBeNull();
      await company.start();
      await company.rules({ ...settings, offlineHours: null });
      await home.wait(minute);
      expect(home.state()).toMatchObject({ status: "active", freshUntil: null });
      await company.stop();
      await home.wait(30 * 24 * hour);
      expect(await held()).toBeNull();
      // Nor does a clock that was set back then matter.
      await home.service.close();
      home.clock.set(-24 * hour);
      await home.start();
      expect(await held()).toBeNull();
      expect(home.state()).toMatchObject({ status: "active", problem: null });
    } finally {
      await close();
    }
  });

  it("never asks from a Home that moved away, is moving, or is not the main computer yet", async ({
    storeFixture,
  }) => {
    const { company, home, close } = await scene(storeFixture, "company-moved");
    try {
      await home.join(company);
      const asked = () => home.requests;
      const before = asked();
      home.mainComputer = "no";
      await home.wait(minute);
      expect(asked()).toBe(before);
      home.mainComputer = "yes";
      home.sealed = true;
      await home.wait(minute);
      expect(asked()).toBe(before);
      home.sealed = false;
      // Its own lease is out, but nobody else has it: its company still hears from it.
      home.mainComputer = "held";
      await home.wait(minute);
      expect(asked()).toBe(before + 1);

      // A copy of it elsewhere must not take the key away before it is the main computer.
      await home.service.close();
      const instance = home.instance;
      home.instance = createId("hostInstance") as HostInstanceId;
      await home.start();
      await home.wait(minute);
      expect(asked()).toBe(before + 1);
      expect(await home.row()).toMatchObject({ instance, nextKeySealed: null });
      home.mainComputer = "yes";
      await home.wait(minute);
      expect(await home.row()).toMatchObject({ instance: home.instance, nextKeySealed: null });
      expect(await company.live(ann)).toBe(1);
      // Two copies with one key both say who they are, for the company to see.
      expect(new Set(company.seen.flatMap(({ body }) => body?.instance ?? [])).size).toBe(2);
    } finally {
      await close();
    }
  });

  it("gives back no key that a Home which took over may have, and stays as it is while copied", async ({
    storeFixture,
  }) => {
    const { company, home, close } = await scene(storeFixture, "company-taken-over");
    const live = () => company.live(ann);
    try {
      // The person leaves while nobody can say whether another Home took over.
      await home.join(company);
      home.mainComputer = "held";
      await home.command("company.leave");
      for (const speaks of ["held", "no"] as const) {
        home.mainComputer = speaks;
        await home.wait(day + minute);
        expect(await home.row()).toMatchObject({ keySealed: expect.anything() });
        expect(await live()).toBe(1);
      }
      home.mainComputer = "yes";
      await home.wait(minute);
      expect(await home.row()).toMatchObject({ keySealed: null });
      expect(await live()).toBe(0);
      await home.takenBack();
      expect(await home.row()).toBeUndefined();

      // The administrator's file takes the company's place. While it is copied nothing here moves.
      await home.join(company);
      home.sealed = true;
      home.folder = systemFolder({ name: "Works" });
      const { looks, requests } = home;
      await home.wait(minute);
      expect([home.looks, home.requests]).toEqual([looks, requests]);
      expect(await home.row()).toMatchObject({ source: "server", server: company.url });
      home.sealed = false;
      // IT's rules count without a lease, also after a start. The key waits.
      home.mainComputer = "held";
      await home.wait(minute);
      expect(await home.row()).toMatchObject({ source: "folder", keySealed: null });
      home.mainComputer = "no";
      await home.wait(minute);
      expect(await live()).toBe(1);
      home.mainComputer = "yes";
      await home.wait(minute);
      await expect.poll(live).toBe(0);
    } finally {
      await close();
    }
  });

  it("X4: withdraws nothing by mistake when the server's data is put back as it was", async ({
    storeFixture,
  }) => {
    const { company, home, inForce, held, close } = await scene(storeFixture, "company-copy");
    try {
      const empty = company.copy();
      await home.join(company);
      const good = inForce();
      const joined = company.copy();
      // A copy from before this Home joined does not know it: all it was given stays.
      empty();
      await home.wait(minute);
      expect(home.state()).toMatchObject({
        status: "join-again",
        joined: true,
        limits: { says: ["Agents get “Auto” access at most."] },
      });
      expect(inForce()).toBe(good);
      expect(await held()).toBeNull();
      // The right one is found: it goes on as if nothing had been.
      joined();
      await home.wait(minute);
      expect(home.state()).toMatchObject({ status: "active", problem: null });
      expect(inForce()).toBe(good);

      // The company ended it, and a copy from before that says it did not. The key is gone here.
      await company.end(ann);
      await home.wait(minute);
      expect(home.state()).toMatchObject({ status: "ended" });
      joined();
      const { requests } = home;
      await home.wait(minute);
      await home.service.close();
      await home.start();
      expect(home.state()).toMatchObject({ status: "ended" });
      expect(home.requests).toBe(requests);
      expect(inForce()).toMatchObject({ rules: null, suspended: false });
    } finally {
      await close();
    }
  });

  it("X5: gives nobody else a key, whatever comes back from a browser", async ({
    storeFixture,
  }) => {
    const { company, home, close } = await scene(storeFixture, "company-phish");
    try {
      const launched = await home.launch(company.url);
      const asked = new URL(launched.authorizationUrl);
      expect(asked.origin).toBe(company.url);
      expect(asked.searchParams.get("return")).toBe("http://127.0.0.1:4310/v1/company/callback");
      expect([...asked.searchParams.keys()].sort()).toEqual(
        ["state", "code_challenge", "return", "computer", "platform"].sort(),
      );
      const url = await company.visit(launched.authorizationUrl, ann);
      const again = { joined: false, detail: startAgain };
      // Another browser, or a state somebody made up: refused, and the attempt still works.
      expect(await home.back({ ...launched, browserBinding: "x".repeat(43) }, url)).toMatchObject(
        again,
      );
      const forged = new URL(url);
      forged.searchParams.set("state", "y".repeat(43));
      expect(await home.back(launched, forged)).toMatchObject(again);
      // Only whether it is a company's server was asked. The attempt goes on, for the app too.
      expect(company.seen).toEqual([{ path: "POST /check-in", body: undefined }]);
      expect(home.joining()).toEqual({ server: company.url, state: "waiting", problem: null });
      expect(await home.back(launched, url)).toMatchObject({ joined: true });
      await home.settled();
      // The same address a second time earns nothing and changes nothing.
      const row = await home.row();
      const requests = home.requests;
      expect(await home.back(launched, url)).toMatchObject(again);
      expect(home.requests).toBe(requests);
      expect(await home.row()).toEqual(row);
      expect(await company.live(ann)).toBe(1);

      // Somebody who saw the code has not the verifier the Home kept to itself.
      const stolen = await fetch(`${company.url}/join/token`, {
        method: "POST",
        body: JSON.stringify({
          code: url.searchParams.get("code"),
          verifier: "z".repeat(43),
          key: createHash("sha256").update("ose_theirs").digest("hex"),
        }),
      });
      expect(stolen.status).toBe(400);
    } finally {
      await close();
    }
  });

  it("X5: joins once when two attempts come back at once, and refuses two codes", async ({
    storeFixture,
  }) => {
    const { company, home, close } = await scene(storeFixture, "company-twice");
    try {
      const first = await home.launch(company.url);
      const second = await home.launch(company.url);
      const doubled = await home.launch(company.url);
      const [a, b, c] = await Promise.all(
        [first, second, doubled].map((one) => company.visit(one.authorizationUrl, ann)),
      );
      c!.searchParams.append("code", "another");
      expect(await home.back(doubled, c!)).toMatchObject({ joined: false, detail: startAgain });
      expect(await company.live(ann)).toBe(0);
      const pages = await Promise.all([home.back(first, a!), home.back(second, b!)]);
      await home.settled();
      expect(pages.map(({ joined }) => joined).sort()).toEqual([false, true]);
      expect(pages.find(({ joined }) => !joined)!.detail).toBe(
        "This Opensteer already belongs to Acme.",
      );
      expect(await company.live(ann)).toBe(1);
    } finally {
      await close();
    }
  });

  it("tells the app how an attempt to join ended, and since when it belongs to the company", async ({
    storeFixture,
  }) => {
    const { company, home, close } = await scene(storeFixture, "company-joining");
    const { host } = new URL(company.url);
    const failed = (problem: string) => ({ server: company.url, state: "failed", problem });
    const waiting = { server: company.url, state: "waiting", problem: null };
    const begin = () =>
      home.launch(company.url).then(
        () => null,
        (error: Error) => error.message,
      );
    /** The next request to this path is answered like this. */
    const answering = (path: string, status: number, body: unknown) => {
      company.interfere = (asked, response) => {
        if (asked !== path) return false;
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
        return true;
      };
    };
    try {
      const nothing = { company: null, joining: null, finishOn: null };
      expect(await home.service.answer("canonical")).toEqual(nothing);
      // Who is elsewhere knows it before they try.
      expect(await home.service.answer("personal-remote")).toEqual({
        ...nothing,
        finishOn: "Ann's Mac",
      });

      // No browser opens for an address nobody would come back from.
      answering("POST /check-in", 200, { welcome: "to our shop" });
      const other = `${host} isn't a company's server. Check the address, then try again.`;
      expect(await begin()).toBe(other);
      expect(home.joining()).toEqual(failed(other));
      company.interfere = undefined;
      await company.stop();
      const away = `Opensteer couldn't reach ${host}. Check the address and your connection, then try again.`;
      expect(await begin()).toBe(away);
      expect(home.joining()).toEqual(failed(away));
      await company.start();

      // The person says no there, or the server does.
      const launched = await home.launch(company.url);
      expect(home.joining()).toEqual(waiting);
      const no = await company.visit(launched.authorizationUrl, ann, "no");
      const page = await home.back(launched, no);
      expect(home.joining()).toEqual(failed("You chose not to join. Nothing changed."));
      expect(home.joining()!.problem).toBe(page.detail);
      const second = await home.launch(company.url);
      expect(home.joining()).toEqual(waiting);
      const refused = await company.visit(second.authorizationUrl, ann, "no");
      refused.searchParams.set("error", "refused");
      await home.back(second, refused);
      expect(home.joining()).toEqual(
        failed("The company's server refused this computer. Ask the company's IT."),
      );
      answering("POST /join/token", 409, { code: "too-many-computers" });
      await home.join(company);
      expect(home.joining()).toEqual(failed(expect.stringMatching(/as many computers/u)));
      answering("POST /join/token", 400, { code: "expired" });
      const late = await home.launch(company.url);
      const code = await company.visit(late.authorizationUrl, ann);
      await home.back(late, code);
      expect(home.joining()).toEqual(failed(startAgain));
      company.interfere = undefined;

      // Nobody ever comes back.
      await home.launch(company.url);
      home.clock.pass(9 * minute);
      expect(home.joining()).toEqual(waiting);
      home.clock.pass(minute);
      expect(home.joining()).toEqual(failed("The page was open for too long. Start again."));
      expect(home.state()).toBeNull();
      expect(await home.row()).toBeUndefined();

      // An old page that ends badly says nothing of the attempt the person makes now.
      const old = await home.launch(company.url);
      const now = await home.launch(company.url);
      await home.back(old, await company.visit(old.authorizationUrl, ann, "no"));
      expect(home.joining()).toEqual(waiting);
      await home.back(now, await company.visit(now.authorizationUrl, ann, "no"));
      expect(home.joining()).toMatchObject({ state: "failed" });
      // Leaving is for a company alone. The person puts it away with the command that is for it.
      await expect(home.command("company.leave")).rejects.toMatchObject({ code: "conflict" });
      await home.command("company.cancel", { onlyFailed: true });
      expect(home.joining()).toBeNull();

      // It ends well: there is a company, and since when.
      const empty = company.copy();
      const since = new Date(home.clock.wall()).toISOString();
      await home.join(company);
      expect(home.joining()).toBeNull();
      expect(home.state()).toMatchObject({ status: "active", joinedAt: since });
      await home.wait(hour);
      // Joining the same one again is no new beginning.
      empty();
      await home.wait(minute);
      expect(home.state()).toMatchObject({ status: "join-again", joinedAt: since });
      await home.service.close();
      await home.start();
      await home.join(company);
      expect(home.state()).toMatchObject({ status: "active", joinedAt: since });
      await company.end(ann);
      await home.wait(minute);
      expect(home.state()).toMatchObject({ status: "ended", joinedAt: since });
      await home.join(company);
      expect(home.state()).toMatchObject({
        status: "active",
        joinedAt: new Date(home.clock.wall()).toISOString(),
      });
      expect(home.told.errors).toEqual([]);
    } finally {
      await close();
    }
  });

  it("cancels every attempt to join, and never a company", async ({ storeFixture }) => {
    const { company, home, inForce, close } = await scene(storeFixture, "company-cancel");
    const over = { joined: false, detail: startAgain };
    try {
      // With nothing to end it does nothing.
      await home.command("company.cancel");
      expect(home.joining()).toBeNull();

      // Pages that are still open somewhere earn nothing any more, also after a start.
      const tabs = [await home.launch(company.url), await home.launch(company.url)] as const;
      const [first, second] = [
        await company.visit(tabs[0].authorizationUrl, ann),
        await company.visit(tabs[1].authorizationUrl, ann),
      ];
      await home.command("company.cancel");
      expect(home.joining()).toBeNull();
      const { requests } = home;
      expect(await home.back(tabs[0], first)).toMatchObject(over);
      await home.service.close();
      await home.start();
      expect(await home.back(tabs[1], second)).toMatchObject(over);
      expect(home.requests).toBe(requests);
      expect(home.state()).toBeNull();
      expect(await home.row()).toBeUndefined();
      expect(await company.live(ann)).toBe(0);

      // Pressed while the server is taking the key: it ended well, and nothing changes.
      const well = await home.launch(company.url);
      const yes = await company.visit(well.authorizationUrl, ann);
      let pressed: Promise<unknown> | undefined;
      company.answered = (path) => {
        if (path === "POST /join/token") pressed = home.command("company.cancel");
      };
      expect(await home.back(well, yes)).toMatchObject({ joined: true });
      company.answered = undefined;
      await pressed!;
      await home.settled();
      expect(home.state()).toMatchObject({ status: "active", person: { email: ann } });
      const good = inForce();
      await home.command("company.cancel");
      expect(home.state()).toMatchObject({ status: "active" });
      expect(inForce()).toBe(good);

      // Nor does it leave a company this Home was only asked to join again.
      const { keySealed } = (await home.row())!;
      home.fetch = async (input, init) =>
        new URL(String(input)).pathname === "/check-in" &&
        new Headers(init?.headers).has("authorization")
          ? Response.json({ code: "unknown" }, { status: 401 })
          : fetch(input, init);
      await home.wait(minute);
      expect(home.state()).toMatchObject({ status: "join-again" });
      const again = await home.launch(company.url);
      expect(home.joining()).toMatchObject({ state: "waiting" });
      const late = await company.visit(again.authorizationUrl, ann);
      // An old screen puts away the failed one it showed: this one goes on.
      await home.command("company.cancel", { onlyFailed: true });
      expect(home.joining()).toMatchObject({ state: "waiting" });
      await home.command("company.cancel");
      expect(await home.back(again, late)).toMatchObject(over);
      expect(home.joining()).toBeNull();
      expect(home.state()).toMatchObject({
        status: "join-again",
        limits: { says: ["Agents get “Auto” access at most."] },
      });
      expect((await home.row())!.keySealed).toEqual(keySealed);
      home.fetch = undefined;
      await home.wait(minute);
      expect(home.state()).toMatchObject({ status: "active", problem: null });
      expect(home.told.errors).toEqual([]);
    } finally {
      await close();
    }
  });

  it("joins all the same when only the answer was lost, and starts over when nobody answers", async ({
    storeFixture,
  }) => {
    const { company, home, inForce, close } = await scene(storeFixture, "company-lost");
    try {
      company.answered = (path) => {
        if (path === "POST /join/token") throw new Error("The line is cut");
      };
      // The server knew the key, and it is asked whose it is at once.
      expect(await home.join(company)).toMatchObject({ joined: true });
      expect(home.state()).toMatchObject({ status: "active", person: { email: ann } });
      expect(inForce()?.secrets.get("acme-ai")).toBe("sk-1");
      expect(await company.live(ann)).toBe(1);
      await home.command("company.leave");
      await home.takenBack();

      // Nor does that answer come: nothing is written down, and the key goes back.
      company.interfere = (path, response) => {
        if (path !== "POST /check-in" || !response.req.headers.authorization) return false;
        response.destroy();
        return true;
      };
      const page = await home.join(company);
      const problem = `${new URL(company.url).host} didn't answer. Go back to Opensteer and start again.`;
      expect(page).toMatchObject({ joined: false, detail: problem });
      expect(home.joining()).toEqual({ server: company.url, state: "failed", problem });
      expect(home.state()).toBeNull();
      expect(await home.row()).toBeUndefined();
      await expect.poll(() => company.live(ann)).toBe(0);
      company.interfere = undefined;
      company.answered = undefined;
      expect(await home.join(company)).toMatchObject({ joined: true });
      expect(await company.live(ann)).toBe(1);
      expect(home.told.errors).toEqual([]);
    } finally {
      await close();
    }
  });

  it("asks a Home put back from before a move to join again, and takes nothing from it", async ({
    storeFixture,
  }) => {
    const { database, company, home, inForce, held, close } = await scene(
      storeFixture,
      "company-old-key",
    );
    try {
      await home.join(company);
      const { singletonKey: _key, ...before } = (await home.row())!;
      const good = inForce()!.rules!.revision;
      await home.service.close();
      const old = home.instance;
      home.instance = createId("hostInstance") as HostInstanceId;
      await home.start();
      expect(await home.row()).toMatchObject({ instance: home.instance });
      // The computer it moved to is lost, and the person restores the one before from its backup.
      await home.service.close();
      home.instance = old;
      await database
        .updateTable("companyConnection")
        .set(before as never)
        .execute();
      await home.start();
      expect(home.state()).toMatchObject({
        status: "join-again",
        limits: { says: ["Agents get “Auto” access at most."] },
      });
      expect(inForce()!.rules!.revision).toBe(good);
      expect(inForce()!.secrets.get("acme-ai")).toBe("sk-1");
      expect(await held()).toBeNull();
      expect(await home.join(company)).toMatchObject({ joined: true });
      expect(home.state()).toMatchObject({ status: "active", problem: null });
    } finally {
      await close();
    }
  });

  it("goes on to the next company while the last one cannot take its key back", async ({
    storeFixture,
  }) => {
    const { company, home, close } = await scene(storeFixture, "company-next");
    const next = await copiedCompanyServer();
    try {
      await next.rules({ name: "Next" });
      await home.join(company);
      await company.stop();
      await home.command("company.leave");
      await home.takenBack();
      expect(home.state()).toBeNull();
      expect(await home.row()).toMatchObject({ keySealed: expect.any(Buffer) });
      await company.start();
      expect(await home.join(next)).toMatchObject({ joined: true });
      expect(home.state()).toMatchObject({ name: "Next", status: "active" });
      await expect.poll(() => company.live(ann)).toBe(0);
      expect(await next.live(ann)).toBe(1);
    } finally {
      await next.close();
      await close();
    }
  });

  it("is done with a company after a day, though its server never takes the key back", async ({
    storeFixture,
  }) => {
    const { company, home, close } = await scene(storeFixture, "company-gone");
    try {
      await home.join(company);
      await company.stop();
      await home.command("company.leave");
      await home.takenBack();
      await home.wait(23 * hour);
      expect(await home.row()).toMatchObject({ keySealed: expect.any(Buffer) });
      await home.wait(2 * hour);
      expect(await home.row()).toBeUndefined();
      // Whoever has that address next hears nothing of this Home.
      const { requests } = home;
      await home.wait(hour);
      expect(home.requests).toBe(requests);
      expect(home.told.errors).toEqual([]);
    } finally {
      await close();
    }
  });

  it("closes the gate for everybody at once, or not yet, when a lock cannot be written down", async ({
    storeFixture,
  }) => {
    const { database, company, home, inForce, close } = await scene(storeFixture, "company-gate");
    try {
      await sql`create function refuse_company() returns trigger language plpgsql as
        $$ begin raise exception 'The disk is full'; end $$`.execute(database);
      await sql`create trigger refuse_company before insert or update on company_connection
        for each row execute function refuse_company()`.execute(database);
      home.folder = systemFolder({ company: company.url });
      await home.wait(minute);
      expect([home.service.closed, inForce()?.closed ?? false]).toEqual([false, false]);
      expect(home.told.gateClosed).toBe(0);
      await sql`drop trigger refuse_company on company_connection`.execute(database);
      await home.wait(minute);
      expect([home.service.closed, inForce()?.closed]).toEqual([true, true]);
      expect(home.told.gateClosed).toBe(1);
    } finally {
      await close();
    }
  });

  it("X2: tells the company codes and names of its own things, once each, and no more", async ({
    storeFixture,
  }) => {
    const { company, home, inForce, close } = await scene(storeFixture, "company-codes");
    try {
      await home.join(company);
      const said = () => company.seen.at(-1)!.body!;
      expect(said()).toEqual({
        instance: home.instance,
        rules: null,
        secrets: null,
        computer: { name: "Ann's Mac", platform: expect.any(String), version: "1.2.3" },
        problems: [],
      });
      const refused = {
        ...({ key: "ai", name: "Acme AI", state: "error", code: "account-refused" } as const),
        problem: "The provider said: key sk-1 of ann@acme.example is not valid.",
      } as const;
      home.service.reportAccounts(inForce()!, [refused]);
      expect(home.state()!.provides.accounts).toEqual([
        { key: "ai", name: "Acme AI", state: "error", problem: refused.problem },
      ]);
      const changed = home.told.changed;
      home.service.reportAccounts(inForce()!, [{ ...refused }]);
      expect(home.told.changed).toBe(changed);
      await home.wait(minute);
      expect(said().problems).toEqual([{ code: "account-refused", about: "ai" }]);
      expect(JSON.stringify(said())).not.toMatch(/sk-1|ann@|provider/u);
      // What is wrong in the company's own plugin is for its IT: here nobody reads it.
      const plugins = { crm: { name: "CRM", required: true, mcp: "https://mcp.acme.example" } };
      await company.rules({ ...settings, plugins });
      await home.wait(minute);
      const crm = { key: "crm", name: "CRM", required: true, state: "error" } as const;
      const problem = "CRM has a problem. Your company's IT can see it.";
      const detail = "index.ts:1:4: Unexpected token".padEnd(600, ".");
      home.service.reportPlugins(inForce()!, [{ ...crm, problem, code: "plugin-invalid", detail }]);
      expect(home.state()!.provides.plugins).toEqual([{ ...crm, problem }]);
      await home.wait(minute);
      expect(said().problems).toContainEqual({
        code: "plugin-invalid",
        about: "crm",
        detail: detail.slice(0, 500),
      });

      // What became of rules that are not in force any more says nothing.
      const old = inForce()!;
      await company.rules({ ...settings, name: "Acme Inc" });
      await home.wait(minute);
      home.service.reportAccounts(old, [refused]);
      expect(home.state()!.provides.accounts).toEqual([
        { key: "ai", name: "Acme AI", state: "waiting" },
      ]);
      home.service.reportAccounts(companyInForce({ rules: null }), [refused]);
      expect(home.state()!.provides.accounts[0]!.state).toBe("waiting");

      // Rules with a word of a later version: all else in them counts, and IT hears which it is.
      await company.rules({ ...settings, limits: { access: "approval-required", hologram: true } });
      const older = home.state()!.revision;
      await home.wait(minute);
      await home.wait(minute);
      expect(home.state()).toMatchObject({
        status: "active",
        problem: companyHomeSays.later("Acme"),
        limits: { says: ["Agents get “Supervised” access at most."] },
      });
      expect(home.state()!.revision).not.toBe(older);
      expect(said()).toMatchObject({
        rules: home.state()!.revision,
        problems: [{ code: "opensteer-outdated", detail: "limits.hologram" }],
      });
      expect(said()).not.toHaveProperty("refused");

      // Rules nobody can read: said once, not sent again, and the ones before stay.
      await company.rules({ ...settings, offlineHours: "a day" });
      const revision = home.state()!.revision;
      await home.wait(minute);
      await home.wait(minute);
      expect(said()).toMatchObject({
        rules: revision,
        refused: expect.stringMatching(/^[0-9a-f]{64}$/u),
        // IT reads what is wrong in its rules. The person reads that IT can.
        problems: [
          { code: "rules-invalid", detail: expect.stringMatching(/^In settings\.json, /u) },
          { code: "opensteer-outdated" },
        ],
      });
      expect(home.state()).toMatchObject({
        status: "active",
        problem: companyHomeSays.outdated("Acme"),
        revision,
        limits: { says: ["Agents get “Supervised” access at most."] },
      });
      await company.rules(settings);
      await home.wait(minute);
      await home.wait(minute);
      expect(said()).not.toHaveProperty("refused");
      expect(home.state()).toMatchObject({ problem: null });
      // IT may also take the mistake back, which leaves the very rules that are in force.
      const good = home.state()!.revision;
      await company.rules({ ...settings, offlineHours: "a day" });
      await home.wait(minute);
      expect(home.state()!.problem).not.toBeNull();
      await company.rules(settings);
      await home.wait(minute);
      expect(home.state()).toMatchObject({ problem: null, revision: good });

      // More secrets than there may be: none counts. The rules are good, so it asks on for others.
      const { secrets } = inForce()!;
      const names = Array.from({ length: 1_001 }, (_, index) => [`s${index}`, "x"]);
      home.fetch = async (input, init) => {
        const news = (await (await fetch(input, init)).json()) as object;
        const values = Object.fromEntries(names);
        return Response.json({ ...news, secrets: { version: "v", values } });
      };
      await home.wait(minute);
      home.fetch = undefined;
      await home.wait(minute);
      expect(said().problems).toEqual([
        { code: "rules-invalid", detail: "There are more than 1000 secrets." },
      ]);
      expect(said()).not.toHaveProperty("refused");
      expect(inForce()!.secrets).toBe(secrets);
      await company.secret(ann, "acme-ai", "sk-new");
      await home.wait(minute);
      await home.wait(minute);
      expect(said().problems).toEqual([]);
      expect(inForce()!.secrets.get("acme-ai")).toBe("sk-new");
    } finally {
      await close();
    }
  });

  it("X6: shows nobody the key or a secret, and keeps both sealed", async ({ storeFixture }) => {
    const { company, home, close } = await scene(storeFixture, "company-key");
    try {
      let key = "";
      home.fetch = (input, init) => {
        key = new Headers(init?.headers).get("authorization")?.slice("Bearer ".length) ?? key;
        return fetch(input, init);
      };
      await home.join(company);
      expect(key).toMatch(/^ose_[\w-]{43}$/u);
      const row = (await home.row())!;
      const kept = Object.values(row)
        .map((value) => (Buffer.isBuffer(value) ? value.toString("latin1") : JSON.stringify(value)))
        .join("\n");
      for (const secret of [key, "sk-1"]) {
        expect(kept).not.toContain(secret);
        expect(JSON.stringify(home.state())).not.toContain(secret);
      }
      // Only the server it belongs to ever gets the key.
      expect(company.seen.filter(({ path }) => path === "POST /join/token")).toEqual([
        {
          path: "POST /join/token",
          body: {
            code: expect.any(String),
            verifier: expect.any(String),
            key: createHash("sha256").update(key).digest("hex"),
          },
        },
      ]);
    } finally {
      await close();
    }
  });
});
