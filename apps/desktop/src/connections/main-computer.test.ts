import { describe, expect, it, vi } from "vitest";
import {
  FileMainComputerMarks,
  MainComputerReconciler,
  emptyMarks,
  isSecondOpensteerRefusal,
  mainComputerStanding,
  nextMainComputerStep,
  resumesAtLaunch,
  type MainComputerFacts,
  type MainComputerMarks,
} from "./main-computer.js";

const ada = { email: "ada@example.test", issuer: "https://accounts.opensteer.test", subject: "a" };
const bea = { email: "bea@example.test", issuer: "https://accounts.opensteer.test", subject: "b" };
const local = { deploymentId: "dep_here", name: "Studio Mac" };

function linkOf(
  status: MainComputerFacts["link"]["status"],
  account: { readonly issuer: string; readonly subject: string } | null = null,
): MainComputerFacts["link"] {
  return {
    account: account ? { issuer: account.issuer, subject: account.subject } : null,
    deploymentId: (status === "unavailable" ? null : local.deploymentId) as never,
    displayName: null,
    status,
    unlinkStep: null,
  } as MainComputerFacts["link"];
}

function facts(overrides: Partial<MainComputerFacts> = {}): MainComputerFacts {
  return {
    account: ada,
    accountKnown: true,
    link: linkOf("unlinked"),
    local,
    localReady: true,
    marks: null,
    online: true,
    ownedElsewhere: [],
    refused: false,
    ...overrides,
  };
}

function marks(overrides: Partial<MainComputerMarks> = {}): MainComputerMarks {
  return { ...emptyMarks(local.deploymentId), ...overrides };
}

const owned = (email = ada.email) => marks({ owner: { ...ada, email } });

describe("the next step for the computer that hosts Opensteer", () => {
  it("links a signed-in Mac's Opensteer only when the account has none, online, and its list is read", () => {
    expect(nextMainComputerStep(facts(), null)).toEqual({ kind: "link" });
    expect(nextMainComputerStep(facts({ accountKnown: false }), null)).toEqual({
      kind: "idle",
      why: "account-unknown",
    });
    expect(
      nextMainComputerStep(
        facts({ ownedElsewhere: [{ deploymentId: "dep_cloud", name: "Cloud" }] }),
        null,
      ),
    ).toEqual({ kind: "idle", why: "elsewhere" });
    expect(nextMainComputerStep(facts({ refused: true }), null)).toEqual({
      kind: "idle",
      why: "refused",
    });
    expect(nextMainComputerStep(facts({ online: false }), null)).toEqual({
      kind: "idle",
      why: "offline",
    });
  });

  it("does nothing signed out, with nothing here, while it starts, or for another account's Opensteer", () => {
    expect(nextMainComputerStep(facts({ account: null }), null).kind).toBe("idle");
    expect(nextMainComputerStep(facts({ local: null }), null)).toEqual({
      kind: "idle",
      why: "nothing-here",
    });
    expect(nextMainComputerStep(facts({ localReady: false }), null)).toEqual({
      kind: "idle",
      why: "starting",
    });
    expect(
      nextMainComputerStep(facts({ account: bea, link: linkOf("linked", ada) }), "connect"),
    ).toEqual({ kind: "idle", why: "other-account" });
    expect(nextMainComputerStep(facts({ link: linkOf("linked-elsewhere") }), null)).toEqual({
      kind: "idle",
      why: "other-account",
    });
    // An Opensteer replaced by the account's one elsewhere is never touched again.
    expect(nextMainComputerStep(facts({ marks: marks({ retired: true }) }), null)).toEqual({
      kind: "idle",
      why: "nothing-here",
    });
  });

  it("turns reaching it on, remembers its owner, then is converged", () => {
    const linked = linkOf("linked", ada);
    expect(nextMainComputerStep(facts({ link: linked }), null)).toEqual({
      kind: "idle",
      why: "reach-unknown",
    });
    // A stored "off" from the Remote access switch is turned on: there is no switch any more.
    expect(nextMainComputerStep(facts({ link: linked }), "off")).toEqual({ kind: "reach" });
    expect(nextMainComputerStep(facts({ link: linked, online: false }), "off")).toEqual({
      kind: "idle",
      why: "offline",
    });
    expect(nextMainComputerStep(facts({ link: linked }), "connect")).toEqual({
      kind: "record-owner",
    });
    expect(nextMainComputerStep(facts({ link: linked, marks: owned() }), "connect")).toEqual({
      kind: "converged",
    });
    // A private network is a way to reach it too, and is left as it is.
    expect(nextMainComputerStep(facts({ link: linked, marks: owned() }), "private")).toEqual({
      kind: "converged",
    });
    // A changed email is remembered again.
    expect(
      nextMainComputerStep(facts({ link: linked, marks: owned("old@example.test") }), "connect"),
    ).toEqual({ kind: "record-owner" });
    expect(nextMainComputerStep(facts({ link: linkOf("activating", ada) }), null)).toEqual({
      kind: "finish-link",
    });
  });

  it("starts an Opensteer Sign out stopped only for the account that stopped it", () => {
    const parked = marks({ parked: { issuer: ada.issuer, subject: ada.subject }, owner: ada });
    expect(nextMainComputerStep(facts({ marks: parked, localReady: false }), null)).toEqual({
      kind: "resume",
    });
    expect(nextMainComputerStep(facts({ account: null, marks: parked }), null).kind).toBe("idle");
    expect(nextMainComputerStep(facts({ account: bea, marks: parked }), null)).toEqual({
      kind: "idle",
      why: "other-account",
    });
  });

  it("decides from what it last saw while the Host doesn't answer, never linking blind", () => {
    const unavailable = linkOf("unavailable");
    expect(nextMainComputerStep(facts({ link: unavailable }), null)).toEqual({
      kind: "idle",
      why: "link-unknown",
    });
    expect(
      mainComputerStanding(facts({ link: unavailable, localReady: false, marks: owned() })).here,
    ).toBe("main");
    expect(
      mainComputerStanding(
        facts({ account: bea, link: unavailable, localReady: false, marks: owned() }),
      ).here,
    ).toBe("other-account");
    expect(mainComputerStanding(facts({ link: unavailable })).here).toBe("unknown");
  });
});

describe("what the entry screens read", () => {
  it("names the account's Opensteer elsewhere, the one used most recently from this Mac", () => {
    const standing = mainComputerStanding(
      facts({
        local: null,
        ownedElsewhere: [
          { deploymentId: "dep_old", lastUsedAt: "2026-01-01T00:00:00.000Z", name: "Old" },
          { deploymentId: "dep_new", lastUsedAt: "2026-06-01T00:00:00.000Z", name: "Cloud" },
        ],
      }),
    );
    expect(standing).toEqual({
      accountKnown: true,
      elsewhere: { deploymentId: "dep_new", name: "Cloud" },
      here: "none",
      hereName: null,
      online: true,
      ownerEmail: null,
    });
  });

  it("reads a refusal as the account having its Opensteer, even unnamed", () => {
    expect(mainComputerStanding(facts({ refused: true })).elsewhere).toEqual({
      deploymentId: null,
      name: "another computer",
    });
    expect(mainComputerStanding(facts({ refused: true, account: null })).elsewhere).toBeNull();
  });

  it("names who this Mac's Opensteer belongs to for another account", () => {
    const standing = mainComputerStanding(
      facts({ account: bea, link: linkOf("linked", ada), marks: owned() }),
    );
    expect(standing.here).toBe("other-account");
    expect(standing.ownerEmail).toBe("ada@example.test");
  });

  it("ignores marks for an Opensteer this Mac no longer has", () => {
    const stale = { ...owned(), retired: true, deploymentId: "dep_erased" };
    expect(mainComputerStanding(facts({ marks: stale })).here).toBe("unlinked");
    expect(resumesAtLaunch(local.deploymentId, stale)).toBe(true);
    expect(resumesAtLaunch(local.deploymentId, marks({ retired: true }))).toBe(false);
    expect(
      resumesAtLaunch(local.deploymentId, marks({ parked: { issuer: "i", subject: "s" } })),
    ).toBe(false);
    expect(resumesAtLaunch(local.deploymentId, null)).toBe(true);
  });
});

describe("a second Opensteer refusal", () => {
  it("is recognised anywhere in the cause chain, and nothing else is", () => {
    const refusal = Object.assign(new Error("conflict"), {
      code: "conflict",
      reason: "account-deployment-quota-exceeded",
    });
    expect(isSecondOpensteerRefusal(refusal)).toBe(true);
    expect(isSecondOpensteerRefusal(new Error("wrapped", { cause: refusal }))).toBe(true);
    expect(
      isSecondOpensteerRefusal(Object.assign(new Error("conflict"), { code: "conflict" })),
    ).toBe(false);
    expect(isSecondOpensteerRefusal(null)).toBe(false);
  });
});

/** A Mac whose facts the ports change, as desktop main's would. */
function world(start: Partial<MainComputerFacts> = {}) {
  let current = facts(start);
  let reachMode: "off" | "connect" | "private" = "off";
  const timers: { run: () => void; ms: number; cancelled: boolean }[] = [];
  const calls: string[] = [];
  const ports = {
    facts: () => current,
    reach: vi.fn(async () => reachMode),
    link: vi.fn(async () => {
      calls.push("link");
      current = { ...current, link: linkOf("linked", current.account) };
    }),
    turnOnReach: vi.fn(async () => {
      calls.push("reach");
      reachMode = "connect";
      current = { ...current };
    }),
    resume: vi.fn(async () => {
      calls.push("resume");
      current = { ...current, marks: current.marks && { ...current.marks, parked: null } };
    }),
    recordOwner: vi.fn(async (owner: typeof ada) => {
      calls.push("record-owner");
      current = {
        ...current,
        marks: { ...(current.marks ?? emptyMarks(local.deploymentId)), owner },
      };
    }),
    refused: vi.fn(async () => {
      calls.push("refused");
      current = { ...current, refused: true };
    }),
    log: vi.fn(),
  };
  const reconciler = new MainComputerReconciler(ports, {
    setTimer: (run, ms) => {
      const timer = { cancelled: false, ms, run };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  });
  return {
    calls,
    ports,
    reconciler,
    timers,
    set: (next: Partial<MainComputerFacts>) => {
      current = { ...current, ...next };
    },
    get facts() {
      return current;
    },
  };
}

describe("the reconciler", () => {
  it("links, turns reaching on, remembers the owner, and then does nothing however often it is asked", async () => {
    const mac = world();
    await mac.reconciler.nudge();
    expect(mac.calls).toEqual(["link", "reach", "record-owner"]);
    const reads = mac.ports.reach.mock.calls.length;
    for (let nudge = 0; nudge < 5; nudge += 1) await mac.reconciler.nudge();
    expect(mac.calls).toEqual(["link", "reach", "record-owner"]);
    // Converged on the same facts, it doesn't even ask the Host again.
    expect(mac.ports.reach.mock.calls.length).toBe(reads);
  });

  it("runs one pass at a time, however many triggers arrive together", async () => {
    const mac = world();
    const gate = Promise.withResolvers<void>();
    mac.ports.link.mockImplementationOnce(async () => {
      mac.calls.push("link");
      await gate.promise;
      mac.set({ link: linkOf("linked", ada) });
    });
    const passes = [mac.reconciler.nudge(), mac.reconciler.nudge(), mac.reconciler.reset()];
    gate.resolve();
    await Promise.all(passes);
    expect(mac.calls.filter((call) => call === "link")).toEqual(["link"]);
    expect(mac.calls).toEqual(["link", "reach", "record-owner"]);
  });

  it("never links when the account's Opensteer runs elsewhere", async () => {
    const mac = world({ ownedElsewhere: [{ deploymentId: "dep_cloud", name: "Cloud" }] });
    await mac.reconciler.nudge();
    expect(mac.calls).toEqual([]);
  });

  it("takes a refusal for a second Opensteer as final: no retry, no backoff loop", async () => {
    const mac = world();
    mac.ports.link.mockRejectedValue(
      Object.assign(new Error("conflict"), { reason: "account-deployment-quota-exceeded" }),
    );
    await mac.reconciler.nudge();
    expect(mac.ports.link).toHaveBeenCalledTimes(1);
    expect(mac.ports.refused).toHaveBeenCalledTimes(1);
    expect(mac.timers).toEqual([]);
    await mac.reconciler.reset();
    await mac.reconciler.nudge();
    expect(mac.ports.link).toHaveBeenCalledTimes(1);
    expect(mainComputerStanding(mac.facts).elsewhere?.name).toBe("another computer");
  });

  it("retries other failures quietly with growing backoff, ignoring nudges meanwhile", async () => {
    const mac = world();
    mac.ports.link.mockRejectedValueOnce(new Error("network"));
    mac.ports.link.mockRejectedValueOnce(new Error("network"));
    await mac.reconciler.nudge();
    expect(mac.ports.link).toHaveBeenCalledTimes(1);
    expect(mac.timers.map((timer) => timer.ms)).toEqual([5_000]);
    // Snapshots keep arriving during backoff: they are not retries.
    await mac.reconciler.nudge();
    expect(mac.ports.link).toHaveBeenCalledTimes(1);
    mac.timers[0]!.run();
    await vi.waitFor(() => expect(mac.timers.map((timer) => timer.ms)).toEqual([5_000, 10_000]));
    expect(mac.ports.link).toHaveBeenCalledTimes(2);
    mac.timers[1]!.run();
    await vi.waitFor(() => expect(mac.calls).toEqual(["link", "reach", "record-owner"]));
    expect(mac.ports.log).toHaveBeenCalledWith(
      "desktop.main-computer.reconcile-failed",
      expect.any(Error),
    );
  });

  it("waits quietly offline, and goes on as soon as the network is back", async () => {
    const mac = world({ online: false });
    await mac.reconciler.nudge();
    expect(mac.calls).toEqual([]);
    expect(mac.timers).toEqual([]);
    mac.set({ online: true });
    await mac.reconciler.reset();
    expect(mac.calls).toEqual(["link", "reach", "record-owner"]);
  });

  it("starts again after a backoff the moment the network returns", async () => {
    const mac = world();
    mac.ports.link.mockRejectedValueOnce(new Error("offline"));
    await mac.reconciler.nudge();
    expect(mac.timers[0]!.cancelled).toBe(false);
    await mac.reconciler.reset();
    expect(mac.timers[0]!.cancelled).toBe(true);
    expect(mac.calls).toEqual(["link", "reach", "record-owner"]);
  });

  it("starts the Opensteer Sign out stopped when its account signs in again, with no screen", async () => {
    const mac = world({
      link: linkOf("linked", ada),
      localReady: false,
      marks: marks({ owner: ada, parked: { issuer: ada.issuer, subject: ada.subject } }),
    });
    mac.ports.resume.mockImplementationOnce(async () => {
      mac.calls.push("resume");
      mac.set({ localReady: true, marks: marks({ owner: ada }) });
    });
    await mac.reconciler.nudge();
    expect(mac.calls).toEqual(["resume", "reach"]);
  });

  it("stops after dispose", async () => {
    const mac = world();
    mac.reconciler.dispose();
    await mac.reconciler.nudge();
    expect(mac.calls).toEqual([]);
  });
});

describe("the marks file", () => {
  it("round-trips, and reads a damaged file as no marks", async () => {
    const files = new Map<string, Uint8Array>();
    const store = new FileMainComputerMarks({
      files: {
        readFile: async (path: string) => files.get(path) ?? null,
        writeFileAtomic: async (path: string, text: string | Uint8Array) => {
          files.set(path, typeof text === "string" ? new TextEncoder().encode(text) : text);
        },
      } as never,
      path: "/data/main-computer.json",
    });
    expect(await store.read()).toBeNull();
    await store.write(owned());
    expect(await store.read()).toEqual(owned());
    files.set("/data/main-computer.json", new TextEncoder().encode("{not json"));
    expect(await store.read()).toBeNull();
  });
});
