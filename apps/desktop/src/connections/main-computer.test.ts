import { companyGateReason } from "@opensteer/protocol";
import type { AccountOpensteer } from "@opensteer/client/connections";
import type { DeploymentId } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import {
  FileMainComputerMarks,
  FileSignOutIntent,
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
    destination: null,
    link: linkOf("unlinked"),
    local,
    localReady: true,
    localRunning: true,
    marks: null,
    online: true,
    ownedElsewhere: [],
    ownedHere: false,
    refused: false,
    ...overrides,
  };
}

/** One of the account's Opensteers as the list's destination names it: open, unless overridden. */
function listed(
  deploymentId: string,
  name: string,
  kind: AccountOpensteer["kind"] = "computer",
): AccountOpensteer {
  return {
    cantOpen: null,
    computer: name,
    deploymentId: deploymentId as DeploymentId,
    kind,
    name: "Its first computer",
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
    // Another account's, running while someone else is signed in: stopped, kept for its owner.
    expect(
      nextMainComputerStep(facts({ account: bea, link: linkOf("linked", ada) }), "connect"),
    ).toEqual({ kind: "park-other" });
    expect(nextMainComputerStep(facts({ link: linkOf("linked-elsewhere") }), null)).toEqual({
      kind: "park-other",
    });
    // Once stopped, nothing more: it waits for its owner.
    expect(
      nextMainComputerStep(
        facts({
          account: bea,
          link: linkOf("linked", ada),
          localReady: false,
          localRunning: false,
        }),
        null,
      ),
    ).toEqual({ kind: "idle", why: "other-account" });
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
    // A private network from an earlier app is moved to the account: new devices only sign in.
    expect(nextMainComputerStep(facts({ link: linked, marks: owned() }), "private")).toEqual({
      kind: "reach",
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
    expect(
      nextMainComputerStep(
        facts({ account: bea, localReady: false, localRunning: false, marks: parked }),
        null,
      ),
    ).toEqual({ kind: "idle", why: "other-account" });
  });

  it("does nothing while a Sign out is still being finished, whoever is signed in", () => {
    const signingOut = marks({
      owner: ada,
      parked: { issuer: ada.issuer, signingOut: true, subject: ada.subject },
    });
    for (const at of [
      facts({ marks: signingOut, localReady: false }),
      facts({ marks: signingOut, link: linkOf("linked", ada) }),
      facts({ account: bea, marks: signingOut }),
    ])
      expect(nextMainComputerStep(at, "off")).toEqual({ kind: "idle", why: "signing-out" });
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
  it("names the account's Opensteer elsewhere from the list's destination, kind and all", () => {
    const opensteer = listed("dep_cloud", "Cloud", "cloud");
    const standing = mainComputerStanding(
      facts({
        local: null,
        ownedElsewhere: [{ deploymentId: "dep_cloud", name: "Cloud" }],
        destination: { kind: "open", opensteer },
      }),
    );
    expect(standing).toEqual({
      accountKnown: true,
      elsewhere: { deploymentId: "dep_cloud", kind: "cloud", name: "Cloud" },
      here: "none",
      hereName: null,
      online: true,
    });
    // One that can't open now says why, so the screen never guesses from a missing row.
    expect(
      mainComputerStanding(
        facts({
          local: null,
          ownedElsewhere: [{ deploymentId: "dep_cloud", name: "Cloud" }],
          destination: {
            kind: "cant-open",
            opensteer: { ...opensteer, cantOpen: "not-responding" },
          },
        }),
      ).elsewhere,
    ).toEqual({
      cantOpen: "not-responding",
      deploymentId: "dep_cloud",
      kind: "cloud",
      name: "Cloud",
    });
    // A stopped one carries what its own page says of it.
    expect(
      mainComputerStanding(
        facts({
          local: null,
          ownedElsewhere: [{ deploymentId: "dep_cloud", name: "Cloud" }],
          destination: {
            kind: "cant-open",
            opensteer: {
              ...opensteer,
              cantOpen: "cloud-stopped",
              cloudReason: "You suspended this Cloud Computer.",
            },
          },
        }),
      ).elsewhere,
    ).toMatchObject({
      cantOpen: "cloud-stopped",
      cloudReason: "You suspended this Cloud Computer.",
    });
    // A Cloud Computer still being set up, or stopped, with no Opensteer yet: nothing elsewhere
    // to name, so the setup screen (which reads that Cloud Computer) says where it stands.
    for (const destination of [
      { kind: "cloud-setup" },
      { kind: "cloud-stopped", cloudReason: "You suspended this Cloud Computer." },
    ] as const)
      expect(mainComputerStanding(facts({ local: null, destination })).elsewhere).toBeNull();
  });

  it("names none when a legacy account lists several: the person chooses first", () => {
    const standing = mainComputerStanding(
      facts({
        local: null,
        ownedElsewhere: [
          { deploymentId: "dep_mini", name: "Alex’s Mac mini" },
          { deploymentId: "dep_studio", name: "Studio" },
        ],
        destination: {
          kind: "choose",
          opensteers: [
            { ...listed("dep_mini", "Alex’s Mac mini"), cantOpen: "asleep" },
            listed("dep_studio", "Studio"),
          ],
        },
      }),
    );
    expect(standing).toMatchObject({ choose: true, elsewhere: null });
    // One forgotten since the list was read leaves one to name.
    expect(
      mainComputerStanding(
        facts({
          local: null,
          ownedElsewhere: [{ deploymentId: "dep_studio", name: "Studio" }],
          destination: {
            kind: "choose",
            opensteers: [listed("dep_mini", "Alex’s Mac mini"), listed("dep_studio", "Studio")],
          },
        }),
      ),
    ).toMatchObject({ elsewhere: { deploymentId: "dep_studio", name: "Studio" } });
    // Not even a refusal names one then.
    const several = {
      destination: {
        kind: "choose" as const,
        opensteers: [listed("dep_mini", "Alex’s Mac mini"), listed("dep_studio", "Studio")],
      },
      ownedElsewhere: [
        { deploymentId: "dep_mini", name: "Alex’s Mac mini" },
        { deploymentId: "dep_studio", name: "Studio" },
      ],
    };
    expect(mainComputerStanding(facts({ ...several, refused: true }))).toMatchObject({
      choose: true,
      elsewhere: null,
      here: "unlinked",
    });
  });

  it("reads a refusal as the account having its Opensteer, even unnamed", () => {
    expect(mainComputerStanding(facts({ refused: true })).elsewhere).toEqual({
      deploymentId: null,
      name: "another computer",
    });
    expect(mainComputerStanding(facts({ refused: true, account: null })).elsewhere).toBeNull();
  });

  it("shows nothing of another account's Opensteer, not its name nor whose it is", () => {
    const standing = mainComputerStanding(
      facts({ account: bea, link: linkOf("linked", ada), marks: owned() }),
    );
    expect(standing.here).toBe("other-account");
    expect(standing.hereName).toBeNull();
    expect(standing).not.toHaveProperty("ownerEmail");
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

  it("does not start at launch an Opensteer whose marks file exists but can't be read", () => {
    // A file that can't be read may have said parked or retired: unknown is not "no marks".
    expect(resumesAtLaunch(local.deploymentId, "unreadable")).toBe(false);
    // With no Opensteer of its own there is nothing to hold back.
    expect(resumesAtLaunch(null, "unreadable")).toBe(true);
    // A Sign out that was interrupted is still a Sign out.
    expect(
      resumesAtLaunch(
        local.deploymentId,
        marks({ parked: { issuer: ada.issuer, signingOut: true, subject: ada.subject } }),
      ),
    ).toBe(false);
  });

  describe("with unreadable marks, it starts only on the account's own list naming it", () => {
    const unreadable = {
      marks: "unreadable" as const,
      localReady: false,
      localRunning: false,
      link: linkOf("unavailable"),
    };
    const elsewhere = [{ deploymentId: "dep_cloud", name: "Cloud" }];

    it("signed out: stopped, like one Sign out stopped", () => {
      const signedOut = facts({ ...unreadable, account: null, accountKnown: false });
      expect(mainComputerStanding(signedOut).here).toBe("parked");
      expect(nextMainComputerStep(signedOut, null)).toEqual({ kind: "idle", why: "signed-out" });
    });

    it("signed in, the list not known yet: still stopped, and only the list is asked for", () => {
      const unknown = facts({ ...unreadable, accountKnown: false, ownedHere: false });
      expect(mainComputerStanding(unknown).here).toBe("parked");
      expect(nextMainComputerStep(unknown, null)).toEqual({ kind: "idle", why: "account-unknown" });
      // Even a stale "owned here" says nothing while the list is unknown.
      const stale = facts({ ...unreadable, accountKnown: false, ownedHere: true });
      expect(nextMainComputerStep(stale, null)).toEqual({ kind: "idle", why: "account-unknown" });
      expect(mainComputerStanding(stale).here).toBe("parked");
    });

    it("signed in, the list names it as the account's: the account's main computer, started", () => {
      const ownedHere = facts({ ...unreadable, ownedHere: true });
      expect(mainComputerStanding(ownedHere).here).toBe("main");
      expect(nextMainComputerStep(ownedHere, null)).toEqual({ kind: "resume" });
    });

    it("signed in, the list names the account's elsewhere and not this one: as if retired", () => {
      const replaced = facts({
        ...unreadable,
        destination: { kind: "open", opensteer: listed("dep_cloud", "Cloud", "cloud") },
        ownedElsewhere: elsewhere,
        ownedHere: false,
      });
      expect(mainComputerStanding(replaced)).toMatchObject({
        elsewhere: { deploymentId: "dep_cloud", name: "Cloud" },
        here: "none",
      });
      expect(nextMainComputerStep(replaced, null)).toEqual({ kind: "idle", why: "nothing-here" });
    });

    it("signed in, the list names none of the account's: another account's, whose unknown", () => {
      const theirs = facts({ ...unreadable, ownedHere: false });
      expect(mainComputerStanding(theirs)).toMatchObject({ here: "other-account" });
      expect(nextMainComputerStep(theirs, null)).toEqual({ kind: "idle", why: "other-account" });
      // Its Host answering doesn't decide it either: it is not the account's list. Running, it
      // is stopped for its owner like any other account's.
      const answered = facts({
        ...unreadable,
        link: linkOf("linked", ada),
        localReady: true,
        localRunning: true,
      });
      expect(mainComputerStanding(answered).here).toBe("other-account");
      expect(nextMainComputerStep(answered, "connect")).toEqual({ kind: "park-other" });
    });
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
    readAccountList: vi.fn(async () => {
      calls.push("read-account-list");
      current = { ...current, accountKnown: true };
    }),
    resume: vi.fn(async () => {
      calls.push("resume");
      const stored =
        current.marks === "unreadable" ? emptyMarks(local.deploymentId) : current.marks;
      current = { ...current, marks: stored && { ...stored, parked: null } };
    }),
    parkOther: vi.fn(async () => {
      calls.push("park-other");
      current = { ...current, localReady: false, localRunning: false };
    }),
    recordOwner: vi.fn(async (owner: typeof ada, isCurrent: () => boolean) => {
      calls.push("record-owner");
      if (!isCurrent()) return;
      const stored = current.marks === "unreadable" ? null : current.marks;
      current = {
        ...current,
        marks: { ...(stored ?? emptyMarks(local.deploymentId)), owner },
      };
    }),
    refused: vi.fn(
      async (_scope: { readonly account: typeof ada; readonly deploymentId: string }) => {
        calls.push("refused");
        current = { ...current, refused: true };
      },
    ),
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
  it("stops another account's running Opensteer once, when someone else signs in here", async () => {
    const mac = world({ account: bea, link: linkOf("linked", ada) });
    await mac.reconciler.nudge();
    expect(mac.calls).toEqual(["park-other"]);
    await mac.reconciler.nudge();
    expect(mac.calls).toEqual(["park-other"]);
    expect(mac.ports.link).not.toHaveBeenCalled();
    expect(mac.ports.turnOnReach).not.toHaveBeenCalled();
  });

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

  it("retries a refusal with backoff once the list read after it names nothing elsewhere", async () => {
    const mac = world();
    mac.ports.link.mockRejectedValueOnce(
      Object.assign(new Error("conflict"), { reason: "account-deployment-quota-exceeded" }),
    );
    // The read after the refusal drops it: a reservation held the slot.
    mac.ports.refused.mockImplementationOnce(async () => undefined);
    await mac.reconciler.nudge();
    expect(mac.ports.refused).toHaveBeenCalledTimes(1);
    expect(mac.timers.map((timer) => timer.ms)).toEqual([5_000]);
    mac.timers[0]!.run();
    await mac.reconciler.nudge();
    expect(mac.ports.link).toHaveBeenCalledTimes(2);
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

  it("asks a Home that waits for its company again at one steady pace, which is no failure", async () => {
    const mac = world();
    const gate = Object.assign(new Error("Join."), { reason: companyGateReason });
    mac.ports.turnOnReach.mockRejectedValueOnce(gate).mockRejectedValueOnce(gate);
    await mac.reconciler.nudge();
    mac.timers[0]!.run();
    await vi.waitFor(() => expect(mac.timers.map((timer) => timer.ms)).toEqual([15_000, 15_000]));
    expect(mac.ports.log).not.toHaveBeenCalled();
    mac.timers[1]!.run();
    await vi.waitFor(() => expect(mac.calls).toEqual(["link", "reach", "record-owner"]));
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

  it("suspended, waits for a step already begun, acts on nothing more, and starts afresh on release", async () => {
    const parked = marks({ owner: ada, parked: { issuer: ada.issuer, subject: ada.subject } });
    const mac = world({ link: linkOf("linked", ada), localReady: false, marks: parked });
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    mac.ports.resume.mockImplementationOnce(async () => {
      mac.calls.push("resume");
      started.resolve();
      await gate.promise;
      mac.set({ marks: marks({ owner: ada }) });
    });
    const pass = mac.reconciler.nudge();
    await started.promise;
    let suspendedAt: (() => void) | null = null;
    const suspending = mac.reconciler.suspend().then((release) => {
      suspendedAt = release;
      return release;
    });
    await Promise.resolve();
    // The start it had begun is still on its way: suspending waits for it.
    expect(suspendedAt).toBeNull();
    gate.resolve();
    const release = await suspending;
    await pass;
    // Sign out marks it parked again for the account still signed in: nothing resumes it.
    mac.set({ marks: parked });
    await mac.reconciler.nudge();
    await mac.reconciler.reset();
    expect(mac.calls).toEqual(["resume"]);
    mac.set({ account: null });
    release();
    await mac.reconciler.nudge();
    expect(mac.calls).toEqual(["resume"]);
  });

  it("discards a refusal answered after another account signed in, and goes on for that account", async () => {
    const mac = world();
    const gate = Promise.withResolvers<void>();
    mac.ports.link.mockImplementationOnce(async () => {
      mac.calls.push("link");
      await gate.promise;
      throw Object.assign(new Error("conflict"), { reason: "account-deployment-quota-exceeded" });
    });
    const pass = mac.reconciler.nudge();
    await vi.waitFor(() => expect(mac.calls).toEqual(["link"]));
    mac.set({ account: bea });
    gate.resolve();
    await pass;
    expect(mac.ports.refused).not.toHaveBeenCalled();
    expect(mac.timers).toEqual([]);
    expect(mac.facts.refused).toBe(false);
    // A fresh look, for the account signed in now.
    expect(mac.calls).toEqual(["link", "link", "reach", "record-owner"]);
    expect(mac.ports.recordOwner).toHaveBeenLastCalledWith(bea, expect.any(Function));
  });

  it("records a refusal for the account and Opensteer the link was tried for", async () => {
    const mac = world();
    mac.ports.link.mockRejectedValueOnce(
      Object.assign(new Error("conflict"), { reason: "account-deployment-quota-exceeded" }),
    );
    await mac.reconciler.nudge();
    expect(mac.ports.refused).toHaveBeenCalledWith({
      account: ada,
      deploymentId: local.deploymentId,
    });
  });

  it("acts on nothing a reach read answered for an account no longer signed in", async () => {
    const mac = world({ link: linkOf("linked", ada) });
    const gate = Promise.withResolvers<"off">();
    mac.ports.reach.mockImplementationOnce(() => gate.promise);
    const pass = mac.reconciler.nudge();
    await vi.waitFor(() => expect(mac.ports.reach).toHaveBeenCalledTimes(1));
    // Another account is signed in now, and this Mac's Opensteer is not its own.
    mac.set({ account: bea });
    gate.resolve("off");
    await pass;
    // The stale answer turns nothing on; the fresh look stops Ada's Opensteer for her.
    expect(mac.ports.turnOnReach).not.toHaveBeenCalled();
    expect(mac.calls).toEqual(["park-other"]);
  });

  it("asks for an unknown account list again, with backoff, and links only once it is known", async () => {
    const mac = world({ accountKnown: false });
    mac.ports.readAccountList.mockRejectedValueOnce(new Error("catalog"));
    await mac.reconciler.nudge();
    expect(mac.ports.link).not.toHaveBeenCalled();
    expect(mac.timers.map((timer) => timer.ms)).toEqual([5_000]);
    mac.timers[0]!.run();
    await vi.waitFor(() =>
      expect(mac.calls).toEqual(["read-account-list", "link", "reach", "record-owner"]),
    );
  });

  it("offline, waits for the network before asking for the account's list", async () => {
    const mac = world({ accountKnown: false, online: false });
    await mac.reconciler.nudge();
    expect(mac.ports.readAccountList).not.toHaveBeenCalled();
    expect(mac.timers).toEqual([]);
  });

  it("starts an Opensteer whose marks can't be read once the account's list names it, and writes them anew", async () => {
    const mac = world({
      link: linkOf("unavailable"),
      localReady: false,
      marks: "unreadable",
      ownedHere: true,
    });
    mac.ports.resume.mockImplementationOnce(async () => {
      mac.calls.push("resume");
      mac.set({
        link: linkOf("linked", ada),
        localReady: true,
        marks: emptyMarks(local.deploymentId),
      });
    });
    await mac.reconciler.nudge();
    expect(mac.calls).toEqual(["resume", "reach", "record-owner"]);
    expect(mac.facts.marks).toEqual(owned());
  });

  it("never loses a nudge that arrives as a pass is finishing", async () => {
    // Whatever moment the facts change and the nudge lands, a pass looks at them.
    for (let depth = 0; depth < 12; depth += 1) {
      const mac = world({ accountKnown: false, online: false });
      let late: Promise<void> | null = null;
      const facts = mac.ports.facts;
      let first = true;
      mac.ports.facts = () => {
        if (first) {
          first = false;
          const land = (left: number): void => {
            if (left > 0) {
              queueMicrotask(() => land(left - 1));
              return;
            }
            mac.set({ accountKnown: true, online: true });
            late = mac.reconciler.nudge();
          };
          land(depth);
        }
        return facts();
      };
      await mac.reconciler.nudge();
      await vi.waitFor(() => expect(late).not.toBeNull());
      await late;
      expect(mac.calls, `nudge at microtask ${depth}`).toContain("link");
    }
  });

  it("stops after dispose", async () => {
    const mac = world();
    mac.reconciler.dispose();
    await mac.reconciler.nudge();
    expect(mac.calls).toEqual([]);
  });
});

describe("the marks file", () => {
  function store() {
    const files = new Map<string, Uint8Array>();
    const readFile = vi.fn(async (path: string) => files.get(path) ?? null);
    const marksFile = new FileMainComputerMarks({
      files: {
        readFile,
        writeFileAtomic: async (path: string, text: string | Uint8Array) => {
          files.set(path, typeof text === "string" ? new TextEncoder().encode(text) : text);
        },
      } as never,
      path: "/data/main-computer.json",
    });
    const put = (text: string) =>
      files.set("/data/main-computer.json", new TextEncoder().encode(text));
    return { marksFile, put, readFile };
  }

  it("round-trips, and reads only a missing file as no marks", async () => {
    const { marksFile } = store();
    expect(await marksFile.read()).toBeNull();
    await marksFile.write(owned());
    expect(await marksFile.read()).toEqual(owned());
  });

  it("reads a damaged, mismatched, or unreadable file as unreadable, never as no marks", async () => {
    const { marksFile, put, readFile } = store();
    put("{not json");
    expect(await marksFile.read()).toBe("unreadable");
    // Cut off mid-write: what an atomic write never leaves behind, but a disk might.
    put(JSON.stringify(owned()).slice(0, 20));
    expect(await marksFile.read()).toBe("unreadable");
    put(JSON.stringify({ ...owned(), schemaVersion: 2 }));
    expect(await marksFile.read()).toBe("unreadable");
    readFile.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }));
    expect(await marksFile.read()).toBe("unreadable");
  });

  it("keeps a Sign out's signing-out flag, and reads a file written before it existed", async () => {
    const { marksFile, put } = store();
    const parked = marks({
      parked: { issuer: ada.issuer, signingOut: true, subject: ada.subject },
    });
    await marksFile.write(parked);
    expect(await marksFile.read()).toEqual(parked);
    put(JSON.stringify(marks({ parked: { issuer: ada.issuer, subject: ada.subject } })));
    expect(await marksFile.read()).toEqual(
      marks({ parked: { issuer: ada.issuer, subject: ada.subject } }),
    );
  });
});

describe("the sign-out intent file", () => {
  function store() {
    const files = new Map<string, Uint8Array>();
    const readFile = vi.fn(async (path: string) => files.get(path) ?? null);
    const writeFileAtomic = vi.fn(async (path: string, text: string | Uint8Array) => {
      files.set(path, typeof text === "string" ? new TextEncoder().encode(text) : text);
    });
    const intent = new FileSignOutIntent({
      files: {
        readFile,
        removeFile: async (path: string) => files.delete(path),
        writeFileAtomic,
      } as never,
      path: "/data/account-sign-out.json",
    });
    const put = (text: string) =>
      files.set("/data/account-sign-out.json", new TextEncoder().encode(text));
    return { intent, put, readFile, writeFileAtomic };
  }

  it("round-trips, and reads only a missing file as none", async () => {
    const { intent } = store();
    expect(await intent.read()).toBeNull();
    await intent.write(ada);
    expect(await intent.read()).toEqual({ issuer: ada.issuer, subject: ada.subject });
    await intent.write(null);
    expect(await intent.read()).toBeNull();
  });

  it("reads a damaged or unreadable file as unreadable, never as none", async () => {
    const { intent, put, readFile } = store();
    put("{not json");
    expect(await intent.read()).toBe("unreadable");
    put(JSON.stringify({ schemaVersion: 2, issuer: ada.issuer, subject: ada.subject }));
    expect(await intent.read()).toBe("unreadable");
    readFile.mockRejectedValueOnce(Object.assign(new Error("denied"), { code: "EACCES" }));
    expect(await intent.read()).toBe("unreadable");
  });

  it("says when the disk refused to save it", async () => {
    const { intent, writeFileAtomic } = store();
    writeFileAtomic.mockRejectedValueOnce(new Error("The disk is full."));
    await expect(intent.write(ada)).rejects.toThrow("The disk is full.");
  });
});
