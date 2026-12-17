import { AuthSessionIdSchema, type AuthSessionId } from "@opensteer/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WebsiteSignIns,
  websiteSignInCheckMilliseconds as interval,
  websiteSignInUnconfirmedMilliseconds as hour,
  type WebsiteSignIn,
  type WebsiteSignInStore,
} from "./website-sign-ins.js";

const start = Date.parse("2026-12-17T10:00:00.000Z");
const session = (n: number) =>
  AuthSessionIdSchema.parse(`ses_${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`);
const grant = (n: number) => `ahs_${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
/** Browser n's session row: its grant, and when the Account last vouched for it. */
const signIn = (n: number, confirmedAt = start): WebsiteSignIn => ({
  sessionId: session(n),
  grantId: grant(n),
  confirmedAt: new Date(confirmedAt),
});
const databaseDown = new Error("database unavailable");
const closingFailed = new Error("closing failed");
const accountFailed = new Error("the Account client failed");

/** Moves the clock without running the check. */
const at = (milliseconds: number) => vi.setSystemTime(start + milliseconds);
/** Lets every promise settle that can, running no timer. */
const settle = () => vi.advanceTimersByTimeAsync(0);
/** Runs the 30-second check once. */
const tick = () => vi.advanceTimersByTimeAsync(interval);

/**
 * The real class between a database of session rows, an Account that answers which grants
 * ended, and a realtime hub holding open tabs. The clock is fake; nothing runs but what a test
 * starts or a tick runs.
 */
function harness(live: readonly number[] = [1, 2]) {
  vi.useFakeTimers({ now: start });
  const rows = new Map(live.map((n) => [session(n), signIn(n)]));
  // An app's sessions: rows with no website sign-in behind them.
  const apps = new Set<AuthSessionId>();
  const confirmRows: WebsiteSignInStore["confirm"] = async (ids, confirmedAt) => {
    const present = new Set<AuthSessionId>();
    for (const id of ids) {
      const row = rows.get(id);
      if (!row) continue;
      present.add(id);
      if (row.confirmedAt < confirmedAt) rows.set(id, { ...row, confirmedAt });
    }
    return present;
  };
  const store = {
    signIns: vi.fn<WebsiteSignInStore["signIns"]>(async (ids) =>
      ids.flatMap((id) => rows.get(id) ?? []),
    ),
    grantOf: vi.fn<WebsiteSignInStore["grantOf"]>(async (id) =>
      apps.has(id) ? null : rows.get(id)?.grantId,
    ),
    confirm: vi.fn<WebsiteSignInStore["confirm"]>(confirmRows),
    end: vi.fn<WebsiteSignInStore["end"]>(async (ids) => {
      for (const id of ids) rows.delete(id);
    }),
  } satisfies WebsiteSignInStore;
  const endedGrants = new Set<string>();
  const account = vi.fn(
    async (grantIds: readonly string[], _timeoutMs: number): Promise<readonly string[] | null> =>
      grantIds.filter((id) => endedGrants.has(id)),
  );
  const tabs: { readonly sessionId: AuthSessionId; readonly grantId: string }[] = [];
  const hub = {
    accountGrants: () => [...new Map(tabs.map((tab) => [tab.sessionId, tab])).values()],
  };
  const closeTabs = (ids: readonly AuthSessionId[]) => {
    for (let index = tabs.length - 1; index >= 0; index--)
      if (ids.includes(tabs[index]!.sessionId)) tabs.splice(index, 1);
  };
  // As the hub does for an ended session: its tabs close and leave it at once.
  const announce = vi.fn(closeTabs);
  const report = vi.fn();
  const signIns = new WebsiteSignIns({ store, tabs: hub, ended: account, announce, report });
  return {
    rows,
    apps,
    confirmRows,
    store,
    account,
    announce,
    report,
    signIns,
    /** Browser n signs out on the website. */
    signOut: (n: number) => endedGrants.add(grant(n)),
    /** A request of browser n as Identity makes it: no session is refused, else its row asks. */
    request: (n: number) => {
      const row = rows.get(session(n));
      return row ? signIns.holds(row) : Promise.resolve(false);
    },
    /** Browser n opens a tab: the hub holds it with its grant, then it is attached here. */
    attach: (n: number) => {
      tabs.push({ sessionId: session(n), grantId: grant(n) });
      signIns.attached({ sessionId: session(n), grantId: grant(n) });
    },
    /** Browser n's tabs close on their own. */
    detach: (n: number) => closeTabs([session(n)]),
    openTabs: (n: number) => tabs.filter(({ sessionId }) => sessionId === session(n)).length,
    asked: (n: number) => account.mock.calls.filter(([ids]) => ids.includes(grant(n))).length,
  };
}

/** Holds the next confirmation write until the test lets it land. */
function holdNextConfirmation(h: ReturnType<typeof harness>) {
  const held = Promise.withResolvers<void>();
  h.store.confirm.mockImplementationOnce(async (ids, confirmedAt) => {
    await held.promise;
    return h.confirmRows(ids, confirmedAt);
  });
  return held;
}

/** Holds the Account's next answer until the test gives it. */
function holdNextAnswer(h: ReturnType<typeof harness>) {
  const held = Promise.withResolvers<readonly string[] | null>();
  h.account.mockImplementationOnce(() => held.promise);
  return held;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a browser signed in through the website", () => {
  it("is let in without asking while the Account vouched lately, then asked once for every waiting request", async () => {
    const h = harness();
    await expect(h.request(1)).resolves.toBe(true);
    at(interval - 1);
    await expect(h.request(1)).resolves.toBe(true);
    expect(h.account).not.toHaveBeenCalled();
    at(interval);
    await expect(Promise.all([h.request(1), h.request(1), h.request(1)])).resolves.toEqual([
      true,
      true,
      true,
    ]);
    expect(h.account).toHaveBeenCalledOnce();
    expect(h.account).toHaveBeenCalledWith([grant(1)], 3_000);
    // Its row says when, and that stands for the next 30 seconds.
    expect(h.rows.get(session(1))?.confirmedAt).toEqual(new Date(start + interval));
    at(2 * interval - 1);
    await expect(h.request(1)).resolves.toBe(true);
    expect(h.account).toHaveBeenCalledOnce();
  });

  it("is signed out at its next request once that sign-in ended", async () => {
    const h = harness();
    h.signOut(2);
    at(interval);
    await expect(h.request(2)).resolves.toBe(false);
    await settle();
    expect([...h.rows.keys()]).toEqual([session(1)]);
    expect(h.announce).toHaveBeenCalledWith([session(2)]);
    expect(h.store.confirm).not.toHaveBeenCalled();
  });

  it("stays signed in while the Account can't answer, for an hour after it last vouched at most", async () => {
    const h = harness();
    // Unanswered: this Home was asleep, is offline, or its Account is older.
    h.account.mockResolvedValue(null);
    at(interval);
    await expect(h.request(1)).resolves.toBe(true);
    h.account.mockRejectedValue(accountFailed);
    at(hour - 1);
    await expect(h.request(1)).resolves.toBe(true);
    expect(h.report).toHaveBeenCalledOnce();
    expect(h.announce).not.toHaveBeenCalled();
    at(hour);
    await expect(h.request(1)).resolves.toBe(false);
    await settle();
    expect(h.rows.has(session(1))).toBe(false);
    expect(h.announce).toHaveBeenCalledWith([session(1)]);
    expect(h.store.confirm).not.toHaveBeenCalled();
  });

  it("is let in once the Account vouched though recording that failed, and asked again sooner", async () => {
    const h = harness();
    h.store.confirm.mockRejectedValueOnce(databaseDown);
    at(interval);
    await expect(h.request(1)).resolves.toBe(true);
    expect(h.report).toHaveBeenCalledWith(databaseDown);
    // Its row still says the older time: the next request asks again.
    await expect(h.request(1)).resolves.toBe(true);
    expect(h.account).toHaveBeenCalledTimes(2);
    expect(h.rows.get(session(1))?.confirmedAt).toEqual(new Date(start + interval));
  });

  it("stays signed out once its sign-in ended, whatever its row or the Account says later", async () => {
    const h = harness();
    h.store.end.mockRejectedValueOnce(databaseDown);
    h.signOut(1);
    at(interval);
    await expect(h.request(1)).resolves.toBe(false);
    // The Account now says it stands, and the row a time it was just vouched for.
    h.account.mockResolvedValue([]);
    h.rows.set(session(1), signIn(1, Date.now()));
    await expect(h.request(1)).resolves.toBe(false);
    expect(h.account).toHaveBeenCalledOnce();
  });

  it("opens a tab with its grant, an app's with none, and refuses one whose session is gone", async () => {
    const h = harness([1]);
    h.apps.add(session(3));
    await expect(h.signIns.tabGrant(session(1))).resolves.toBe(grant(1));
    await expect(h.signIns.tabGrant(session(3))).resolves.toBeNull();
    await expect(h.signIns.tabGrant(session(2))).rejects.toMatchObject({ code: "unauthorized" });
  });
});

describe("open tabs signed in through the website", () => {
  it("close at the next check once the sign-in ended, though they make no request", async () => {
    const h = harness();
    h.attach(1);
    // Two tabs of one browser share its session: it is asked about once.
    h.attach(2);
    h.attach(2);
    await tick();
    expect(h.account).toHaveBeenLastCalledWith([grant(1), grant(2)], 3_000);
    expect(h.rows.get(session(2))?.confirmedAt).toEqual(new Date(start + interval));
    h.signOut(2);
    await tick();
    expect(h.announce).toHaveBeenCalledWith([session(2)]);
    expect(h.openTabs(2)).toBe(0);
    expect([...h.rows.keys()]).toEqual([session(1)]);
    await tick();
    expect(h.account).toHaveBeenLastCalledWith([grant(1)], 3_000);
    expect(h.announce).toHaveBeenCalledOnce();
  });

  it("are asked about a hundred at a time", async () => {
    const many = Array.from({ length: 150 }, (_, index) => index);
    const h = harness(many);
    for (const n of many) h.attach(n);
    await h.signIns.sweep();
    expect(h.account.mock.calls.map(([ids]) => ids.length)).toEqual([100, 50]);
    h.signIns.close();
  });

  it("leave nothing running while none is open, and nothing once closed", async () => {
    const h = harness();
    await h.request(1);
    expect(vi.getTimerCount()).toBe(0);
    h.attach(1);
    expect(vi.getTimerCount()).toBe(1);
    h.detach(1);
    // The next check finds no tab: it reads nothing and stops.
    await tick();
    expect(h.store.signIns).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5 * interval);
    expect(h.account).not.toHaveBeenCalled();
    h.attach(1);
    expect(vi.getTimerCount()).toBe(1);
    h.signIns.close();
    expect(vi.getTimerCount()).toBe(0);
    h.attach(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("checks that cross", () => {
  it("checks a browser whose confirmation was still being written when its tab opened (Astra's first)", async () => {
    const h = harness();
    const write = holdNextConfirmation(h);
    at(interval);
    const admitted = h.request(1);
    await settle();
    at(interval + 31_000);
    // Another browser's first request while the first's write is held: nothing is forgotten.
    h.rows.set(session(2), signIn(2, Date.now()));
    await expect(h.request(2)).resolves.toBe(true);
    write.resolve();
    await expect(admitted).resolves.toBe(true);
    h.attach(1);
    h.signOut(1);
    await tick();
    expect(h.asked(1)).toBe(2);
    expect(h.announce).toHaveBeenCalledWith([session(1)]);
    expect(h.openTabs(1)).toBe(0);
  });

  it("lets no older yes land after a revocation: a request during a pending yes shares it (Astra's second)", async () => {
    const h = harness();
    h.attach(1);
    const write = holdNextConfirmation(h);
    const said: string[] = [];
    const ask = (label: string) =>
      h.request(1).then((admitted) => {
        said.push(`${label} ${admitted}`);
      });
    at(interval);
    const older = ask("older");
    await settle();
    // Past the interval, the sign-in ends while the yes is still being recorded.
    at(2 * interval + 1);
    h.signOut(1);
    const newer = ask("newer");
    const checked = h.signIns.sweep();
    await settle();
    expect(h.account).toHaveBeenCalledOnce();
    write.resolve();
    await Promise.all([older, newer, checked]);
    // The next question learns it ended; from then on nothing is let in.
    await ask("latest");
    await ask("after");
    expect(said).toEqual(["older true", "newer true", "latest false", "after false"]);
    expect(h.openTabs(1)).toBe(0);
  });

  it.each([
    {
      how: "throws at once",
      fail: () => (): never => {
        throw accountFailed;
      },
    },
    {
      how: "rejects",
      fail: () => async (): Promise<never> => {
        throw accountFailed;
      },
    },
  ])(
    "keeps no browser past its hour when the Account call $how (Astra's third)",
    async ({ fail }) => {
      const h = harness();
      h.account.mockImplementation(fail());
      at(interval);
      await expect(h.request(1)).resolves.toBe(true);
      expect(h.report).toHaveBeenCalledWith(accountFailed);
      at(hour);
      await expect(h.request(1)).resolves.toBe(false);
      await settle();
      expect(h.asked(1)).toBe(2);
      expect(h.rows.has(session(1))).toBe(false);
      expect(h.announce).toHaveBeenCalledWith([session(1)]);
    },
  );

  it("asks once for a request and the open-tab check together, and gives every one that answer", async () => {
    const h = harness();
    h.attach(1);
    const answer = holdNextAnswer(h);
    at(interval + 1);
    const checked = h.signIns.sweep();
    const requests = Promise.all([h.request(1), h.request(1)]);
    await settle();
    expect(h.account).toHaveBeenCalledOnce();
    answer.resolve([grant(1)]);
    await expect(requests).resolves.toEqual([false, false]);
    await checked;
    expect(h.openTabs(1)).toBe(0);
    await expect(h.request(1)).resolves.toBe(false);
    await h.signIns.sweep();
    expect(h.account).toHaveBeenCalledOnce();
  });

  it("closes a tab that opened while its sign-in was being asked about", async () => {
    const h = harness();
    const answer = holdNextAnswer(h);
    at(interval);
    const request = h.request(1);
    await settle();
    h.attach(1);
    answer.resolve([grant(1)]);
    await expect(request).resolves.toBe(false);
    expect(h.openTabs(1)).toBe(0);
  });

  it("closes at once a tab that opens after its sign-in ended, its session not yet deleted", async () => {
    const h = harness();
    h.store.end.mockRejectedValueOnce(databaseDown);
    h.signOut(1);
    at(interval);
    await expect(h.request(1)).resolves.toBe(false);
    // Admitted just before, registered just after.
    h.attach(1);
    expect(h.openTabs(1)).toBe(0);
    expect(h.announce).toHaveBeenCalledTimes(2);
    await tick();
    expect(h.rows.has(session(1))).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("forgets a grant once its session is deleted: a request that read its row before finds it gone", async () => {
    const h = harness();
    h.attach(1);
    at(interval);
    const readBefore = h.rows.get(session(1))!;
    h.signOut(1);
    await h.signIns.sweep();
    await settle();
    expect(h.rows.has(session(1))).toBe(false);
    // Nothing is left to do or to remember for it.
    expect(vi.getTimerCount()).toBe(0);
    await expect(h.signIns.holds(readBefore)).resolves.toBe(false);
    expect(h.asked(1)).toBe(1);
  });

  it("refuses a request whose yes comes late for a session deleted meanwhile, and closes its tab", async () => {
    const h = harness();
    h.attach(1);
    const answer = holdNextAnswer(h);
    at(interval);
    const request = h.request(1);
    await settle();
    expect(h.asked(1)).toBe(1);
    // Its session is deleted while the Account's yes is on the way (signed out on this Home, say).
    h.rows.delete(session(1));
    answer.resolve([]);
    await expect(request).resolves.toBe(false);
    expect(h.openTabs(1)).toBe(0);
  });

  it("closes at the next check a tab attached after its grant was forgotten, its row gone", async () => {
    const h = harness();
    h.attach(1);
    h.signOut(1);
    await h.signIns.sweep();
    await settle();
    expect(h.rows.has(session(1))).toBe(false);
    // Its upgrade found its row just before the deletion; it is registered just after.
    h.attach(1);
    expect(h.openTabs(1)).toBe(1);
    await tick();
    expect(h.openTabs(1)).toBe(0);
    expect(h.asked(1)).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("lets a request in within the hour when the Account doesn't answer in three seconds, and asks again", async () => {
    const h = harness();
    h.account.mockImplementationOnce(() => new Promise(() => undefined));
    at(interval);
    const request = h.request(1);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(request).resolves.toBe(true);
    expect(h.report).toHaveBeenCalledOnce();
    await expect(h.request(1)).resolves.toBe(true);
    expect(h.account).toHaveBeenCalledTimes(2);
  });

  it("learns a batch-mate's sign-in ended though another's deletion stalls (Astra's fifth, first)", async () => {
    const h = harness();
    h.attach(1);
    h.attach(2);
    h.signOut(1);
    h.store.end.mockImplementationOnce(() => new Promise(() => undefined));
    await tick();
    expect(h.openTabs(1)).toBe(0);
    expect(h.openTabs(2)).toBe(1);
    h.signOut(2);
    for (let check = 0; check < 121; check++) await tick();
    expect(h.openTabs(2)).toBe(0);
    await expect(h.request(2)).resolves.toBe(false);
    expect(h.asked(2)).toBe(2);
    // The stalled deletion is never sent again while it is under way.
    expect(h.store.end.mock.calls.filter(([ids]) => ids.includes(session(1)))).toHaveLength(1);
  });

  it("learns a sign-in ended though recording its last yes stalled", async () => {
    const h = harness();
    h.attach(1);
    h.store.confirm.mockImplementationOnce(() => new Promise(() => undefined));
    await tick();
    h.signOut(1);
    await tick();
    expect(h.openTabs(1)).toBe(0);
    await settle();
    await expect(h.request(1)).resolves.toBe(false);
    expect(h.asked(1)).toBe(2);
  });

  it("closes a tab whose row can't be read, its last yes two hours old, asking nothing (Astra's fifth, second)", async () => {
    const h = harness();
    h.rows.set(session(1), signIn(1, start - 2 * hour));
    h.attach(1);
    h.store.signIns.mockRejectedValue(databaseDown);
    await tick();
    expect(h.openTabs(1)).toBe(0);
    expect(h.account).not.toHaveBeenCalled();
    await expect(h.request(1)).resolves.toBe(false);
  });

  it("closes a tab whose row can't be read at once, though the check also waits on another's slow record", async () => {
    const h = harness();
    h.rows.set(session(2), signIn(2, start - interval));
    h.attach(1);
    h.attach(2);
    h.store.signIns.mockImplementation(async (ids) => {
      if (ids.includes(session(1))) throw databaseDown;
      return ids.flatMap((id) => h.rows.get(id) ?? []);
    });
    const record = holdNextConfirmation(h);
    await vi.advanceTimersByTimeAsync(interval - 1);
    // Browser 2's request, just before the check, is held recording the Account's yes.
    const request = h.request(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.openTabs(1)).toBe(0);
    expect(h.openTabs(2)).toBe(1);
    record.resolve();
    await expect(request).resolves.toBe(true);
    expect(h.openTabs(2)).toBe(1);
  });

  it("lets a request in within the hour when its row can't be read in three seconds, and closes its tab", async () => {
    const h = harness();
    h.attach(1);
    h.store.signIns.mockImplementation(() => new Promise(() => undefined));
    at(interval);
    const request = h.request(1);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(request).resolves.toBe(true);
    expect(h.account).not.toHaveBeenCalled();
    // The check can't read it either: the tab closes, to come back through admission.
    await tick();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(h.openTabs(1)).toBe(0);
  });

  it("lets a request in when recording the Account's yes stalls, and asks again at the next", async () => {
    const h = harness();
    h.store.confirm.mockImplementationOnce(() => new Promise(() => undefined));
    at(interval);
    const request = h.request(1);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(request).resolves.toBe(true);
    expect(h.report).toHaveBeenCalledOnce();
    await expect(h.request(1)).resolves.toBe(true);
    expect(h.asked(1)).toBe(2);
  });

  it("refuses an ended grant at once though deleting its session stalls, and sends that deletion once", async () => {
    const h = harness();
    h.attach(1);
    const deletion = Promise.withResolvers<void>();
    h.store.end.mockImplementationOnce(async (ids) => {
      await deletion.promise;
      for (const id of ids) h.rows.delete(id);
    });
    h.signOut(1);
    at(interval);
    await expect(h.request(1)).resolves.toBe(false);
    expect(h.openTabs(1)).toBe(0);
    for (let check = 0; check < 5; check++) await tick();
    expect(h.store.end).toHaveBeenCalledOnce();
    await expect(h.request(1)).resolves.toBe(false);
    expect(h.asked(1)).toBe(1);
    deletion.resolve();
    await settle();
    expect(h.rows.has(session(1))).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("signs out an open tab by 33 seconds past its hour when the Account answers slowly", async () => {
    const h = harness();
    // Its hour runs out just after the check at 30 seconds, where the Account can't say at once.
    const deadline = 30_001;
    h.rows.set(session(1), signIn(1, start + deadline - hour));
    h.account.mockImplementation(() => new Promise(() => undefined)).mockResolvedValueOnce(null);
    h.attach(1);
    await vi.advanceTimersByTimeAsync(deadline);
    expect(h.openTabs(1)).toBe(1);
    // The next check waits out the Account's three seconds, then signs it out.
    await vi.advanceTimersByTimeAsync(33_000);
    expect(h.openTabs(1)).toBe(0);
    expect(h.rows.has(session(1))).toBe(false);
    expect(h.asked(1)).toBe(2);
    await expect(h.request(1)).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("signs out a tab reopened just before its hour by 33 seconds past it, and refuses it after", async () => {
    const h = harness();
    const deadline = 100_000;
    h.rows.set(session(1), signIn(1, start + deadline - hour));
    h.account.mockImplementation(() => new Promise(() => undefined));
    h.attach(1);
    h.detach(1);
    // With no tab open, the checks stop.
    await tick();
    expect(vi.getTimerCount()).toBe(0);
    // It comes back as its hour is about to run out: let in, the Account taking three seconds.
    at(deadline - 3_001);
    const reopening = h.request(1);
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(reopening).resolves.toBe(true);
    h.attach(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.openTabs(1)).toBe(1);
    // The first check comes 30 seconds after it opened, and waits out the Account.
    await vi.advanceTimersByTimeAsync(33_000);
    expect(h.openTabs(1)).toBe(0);
    expect(h.rows.has(session(1))).toBe(false);
    // Coming back again finds it signed out.
    await expect(h.request(1)).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps one write of a session's time under way, and writes the newest once it settles", async () => {
    const h = harness();
    h.attach(1);
    const written = Promise.withResolvers<void>();
    h.store.confirm.mockImplementation(async (ids, confirmedAt) => {
      await written.promise;
      return h.confirmRows(ids, confirmedAt);
    });
    for (let check = 0; check < 10; check++) await tick();
    expect(h.asked(1)).toBe(10);
    expect(h.store.confirm).toHaveBeenCalledOnce();
    // Each yes admits, though not one is saved.
    expect(h.openTabs(1)).toBe(1);
    await expect(h.request(1)).resolves.toBe(true);
    const newest = new Date(Date.now());
    written.resolve();
    await settle();
    expect(h.store.confirm).toHaveBeenCalledTimes(2);
    expect(h.store.confirm).toHaveBeenLastCalledWith([session(1)], newest);
    expect(h.rows.get(session(1))?.confirmedAt).toEqual(newest);
    await tick();
    expect(h.store.confirm).toHaveBeenCalledTimes(3);
  });

  it("writes no time for a session once its grant ended, though a write of it was under way", async () => {
    const h = harness();
    h.attach(1);
    const first = holdNextConfirmation(h);
    await tick();
    // Vouched for again while the first write stalls: its time waits on that write.
    await tick();
    expect(h.store.confirm).toHaveBeenCalledOnce();
    h.signOut(1);
    await tick();
    await settle();
    expect(h.rows.has(session(1))).toBe(false);
    first.resolve();
    await settle();
    expect(h.store.confirm).toHaveBeenCalledOnce();
  });

  it("settles each grant of a batch on its own: an ended one waits on no batch-mate's record", async () => {
    const h = harness();
    h.attach(1);
    h.attach(2);
    const record = holdNextConfirmation(h);
    h.store.end.mockImplementationOnce(() => new Promise(() => undefined));
    h.signOut(1);
    at(interval);
    const checked = h.signIns.sweep();
    const settled: string[] = [];
    const requests = [1, 2].map((n) =>
      h.request(n).then((admitted) => {
        settled.push(`${n} ${admitted}`);
      }),
    );
    await settle();
    expect(h.account).toHaveBeenCalledOnce();
    expect(settled).toEqual(["1 false"]);
    expect(h.openTabs(1)).toBe(0);
    record.resolve();
    await Promise.all([...requests, checked]);
    expect(settled).toEqual(["1 false", "2 true"]);
  });

  it("checks at the next check a tab that opened after this one read the hub", async () => {
    const h = harness();
    h.attach(1);
    const answer = holdNextAnswer(h);
    const checked = h.signIns.sweep();
    await settle();
    h.attach(2);
    h.signOut(2);
    answer.resolve([]);
    await checked;
    expect(h.openTabs(2)).toBe(1);
    await tick();
    expect(h.openTabs(2)).toBe(0);
    expect(h.openTabs(1)).toBe(1);
  });

  it("ends a grant beside one whose confirmation is held, closing its tab and refusing it at once", async () => {
    const h = harness();
    h.attach(1);
    h.attach(2);
    const write = holdNextConfirmation(h);
    h.store.end.mockRejectedValueOnce(databaseDown);
    h.signOut(2);
    const checked = h.signIns.sweep();
    await settle();
    expect(h.openTabs(2)).toBe(0);
    at(interval);
    await expect(h.request(2)).resolves.toBe(false);
    write.resolve();
    await checked;
    expect(h.rows.has(session(2))).toBe(true);
    await tick();
    expect(h.rows.has(session(2))).toBe(false);
    expect(h.openTabs(1)).toBe(1);
  });

  describe.each([
    { noticed: "its next request", byRequest: true },
    { noticed: "the open-tab check", byRequest: false },
  ])("noticed by $noticed", ({ byRequest }) => {
    it.each(
      [
        {
          cause: "the Account says the sign-in ended",
          start: (h: ReturnType<typeof harness>) => h.signOut(1),
          after: interval,
        },
        {
          cause: "the Account call throws at once for an hour",
          start: (h: ReturnType<typeof harness>) =>
            h.account.mockImplementation(() => {
              throw accountFailed;
            }),
          after: hour,
        },
        {
          cause: "the Account call rejects for an hour",
          start: (h: ReturnType<typeof harness>) => h.account.mockRejectedValue(accountFailed),
          after: hour,
        },
      ].flatMap((ending) =>
        [
          { failure: "deleting its session fails", deletion: true, closing: false },
          { failure: "closing its tab fails", deletion: false, closing: true },
          { failure: "both fail", deletion: true, closing: true },
        ].map((failing) => ({ ...ending, ...failing })),
      ),
    )(
      "refuses for good and closes its tab when $cause, though $failure",
      async ({ start: begin, after, deletion, closing }) => {
        const h = harness();
        h.attach(1);
        begin(h);
        if (deletion) h.store.end.mockRejectedValueOnce(databaseDown);
        if (closing)
          h.announce.mockImplementationOnce(() => {
            throw closingFailed;
          });
        if (byRequest) {
          at(after);
          await expect(h.request(1)).resolves.toBe(false);
        } else await vi.advanceTimersByTimeAsync(after);
        await settle();
        expect(h.announce).toHaveBeenCalledWith([session(1)]);
        await expect(h.request(1)).resolves.toBe(false);
        // While its session is left, refused even with a row that claims it was just vouched for.
        if (deletion) await expect(h.signIns.holds(signIn(1, Date.now()))).resolves.toBe(false);
        expect(h.openTabs(1)).toBe(closing ? 1 : 0);
        expect(h.rows.has(session(1))).toBe(deletion);
        const asked = h.asked(1);
        // No request comes: the next check closes what is left open and deletes what is left.
        await tick();
        expect(h.openTabs(1)).toBe(0);
        expect(h.rows.has(session(1))).toBe(false);
        expect(h.asked(1)).toBe(asked);
        expect(vi.getTimerCount()).toBe(0);
      },
    );
  });
});
