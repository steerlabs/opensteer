import { describe, expect, it, vi } from "vitest";
import type { TransferClaim } from "@opensteer/control-plane-protocol/main-computer-completion";
import {
  MainComputerMove,
  MoveArchiveRefusedError,
  MoveUpdateRequiredError,
  classifyAccountFailure,
  moveHoldsHome,
  type ListedOpensteer,
  type MoveAdoptInput,
  type MoveRecord,
} from "./main-computer-move.js";

const deploymentId = "dep_one";
const dataKey = Buffer.alloc(32, 7).toString("base64");

class AccountError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly reason: string | null;
  constructor(status: number, code: string | null = null, reason: string | null = null) {
    super(`account ${status}`);
    this.status = status;
    this.code = code;
    this.reason = reason;
  }
}

/**
 * One Opensteer, its Account, this Mac's files and Homes, all in memory. `steps` records what
 * happened in order; `crashAfter` makes the named effect happen and then lose its answer, the way
 * a quit or a sleep in the middle would.
 */
function world() {
  const state = {
    activeHostInstanceId: "hin_old",
    transfer: null as null | {
      transferId: string;
      kind: "change" | "restore";
      state: "ready" | "cancelled" | "completed";
      target: { kind: "device"; deviceId: string; name: string } | null;
      completedHostInstanceId?: string;
    },
    /** Who is signed in on this Mac. */
    account: { issuer: "https://account.example", subject: "acct_tim" } as {
      issuer: string;
      subject: string;
    } | null,
    /** The list was read the moment before the flip: the old Host, and no open transfer. */
    listTorn: false,
    leaseEndsAt: null as string | null,
    backup: true,
    claims: 0,
    claimants: new Set<string>(),
    tokens: [] as string[],
    unreachable: false,
    notFresh: false,
    /** The started Host completes at the Account on the next read. */
    hostCompletes: true,
    hostSuperseded: false,
    record: null as MoveRecord | null,
    secrets: new Map<string, { text: string; mode: number }>(),
    archives: new Map<string, number>(),
    adopted: [] as MoveAdoptInput[],
    homes: [{ hostInstanceId: "hin_older", setAside: false }] as {
      hostInstanceId: string;
      setAside: boolean;
    }[],
    started: new Set<string>(),
    parked: [] as string[],
    opened: [] as string[],
    startedNew: [] as string[],
    asked: [] as string[],
    crashAfter: null as null | "claim" | "download" | "adopt" | "start" | "remove-attempt",
    /** While set, the named call waits for it: something else can happen in between. */
    gates: {} as Partial<Record<"read" | "adopt" | "restore", Promise<void>>>,
    resumed: 0,
    adoptBegun: 0,
    updateRequired: false,
    /** How many adoptions in a row find the archive doesn't authenticate. */
    refuseArchive: 0,
    noSpace: false,
    startFails: false,
    steps: [] as string[],
  };
  const crash = (step: NonNullable<typeof state.crashAfter>) => {
    if (state.crashAfter === step) {
      state.crashAfter = null;
      throw new Error(`lost the answer after ${step}`);
    }
  };
  const listed = (): ListedOpensteer => ({
    deploymentId,
    name: "Tim’s Opensteer",
    epoch: 3,
    activeHostInstanceId: state.listTorn ? "hin_old" : state.activeHostInstanceId,
    mainComputer: { kind: "mac", name: "Studio Mac", lastSeenAt: "2026-12-01T10:00:00.000Z" },
    leaseExpired: state.leaseEndsAt === null,
    lastBackupAt: state.backup ? "2026-12-01T09:00:00.000Z" : null,
    transfer:
      state.transfer && state.transfer.state === "ready"
        ? {
            transferId: state.transfer.transferId,
            kind: state.transfer.kind,
            state: "ready",
            target: state.transfer.target,
          }
        : null,
  });
  let timers: (() => void)[] = [];
  const move = new MainComputerMove({
    account: {
      identity: () => state.account,
      async read() {
        if (state.gates.read) await state.gates.read;
        if (state.unreachable) throw new TypeError("fetch failed");
        // A started Host completes as soon as it can reach the Account.
        const adopted = state.adopted.at(-1);
        if (
          adopted &&
          state.started.has(adopted.hostInstanceId) &&
          state.hostCompletes &&
          state.transfer?.state === "ready" &&
          state.tokens.at(-1) === state.secrets.get(`${adopted.transferId}/completion-token`)?.text
        ) {
          state.activeHostInstanceId = adopted.hostInstanceId;
          state.transfer = {
            ...state.transfer,
            state: "completed",
            completedHostInstanceId: adopted.hostInstanceId,
          };
        }
        return listed();
      },
      async transfer(transferId) {
        if (state.unreachable) throw new TypeError("fetch failed");
        state.steps.push("transfer");
        const transfer = state.transfer;
        if (state.account?.subject !== "acct_tim" || transfer?.transferId !== transferId)
          throw new AccountError(404, "not_found");
        return {
          transferId,
          deploymentId: deploymentId as TransferClaim["deploymentId"],
          kind: transfer.kind,
          state: transfer.state,
          completedHostInstanceId: (transfer.completedHostInstanceId ?? null) as never,
        };
      },
      async claim(transferId, body) {
        if (state.unreachable) throw new TypeError("fetch failed");
        if (state.notFresh) throw new AccountError(403, "recent_sign_in_required");
        if (state.transfer?.transferId !== transferId || state.transfer.state !== "ready")
          throw new AccountError(409, "conflict", "main-computer-transfer-not-ready");
        if (state.transfer.target && state.transfer.target.deviceId !== body.deviceId)
          throw new AccountError(409, "conflict", "main-computer-target-unavailable");
        state.claims += 1;
        state.claimants.add(body.claimantKey);
        const token = `otc_${String(state.claims).padStart(43, "x")}`;
        state.tokens.push(token);
        state.steps.push("claim");
        const claim: TransferClaim = {
          transferId,
          deploymentId: deploymentId as TransferClaim["deploymentId"],
          kind: state.transfer.kind,
          fromEpoch: 3,
          archive: {
            backupId: "bak_1",
            sizeBytes: 1_000,
            manifest: {
              archiveId: "arc_1",
              createdAt: "2026-12-01T09:00:00.000Z",
              quiesced: true,
              sourceEpoch: 3,
              hostVersion: "1.0.0",
              postgresMajor: 18,
              latestMigration: "0165_x",
            },
            dataKey,
            url: `https://storage.example/${state.claims}`,
            urlExpiresAt: "2026-12-07T12:00:00.000Z",
          },
          completionToken: token,
          claimExpiresAt: "2026-12-07T12:30:00.000Z",
        };
        crash("claim");
        return claim;
      },
      async cancel(transferId) {
        if (state.transfer?.transferId === transferId) state.transfer.state = "cancelled";
      },
      async restore() {
        if (state.gates.restore) await state.gates.restore;
        if (state.unreachable) throw new TypeError("fetch failed");
        if (state.notFresh) throw new AccountError(403, "recent_sign_in_required");
        state.asked.push("restore");
        if (state.leaseEndsAt) return { status: "lease-active", leaseEndsAt: state.leaseEndsAt };
        state.transfer ??= {
          transferId: "dtr_restore",
          kind: "restore",
          state: "ready",
          target: null,
        };
        return {
          status: "opened",
          transfer: { ...listed().transfer!, kind: "restore" },
          backup: {
            backupId: "bak_1",
            completedAt: "2026-12-01T09:00:00.000Z",
            sizeBytes: 1_000,
          },
        };
      },
      async abandon() {
        if (state.notFresh) throw new AccountError(403, "recent_sign_in_required");
        state.asked.push("abandon");
        if (state.leaseEndsAt) return { status: "lease-active", leaseEndsAt: state.leaseEndsAt };
        return { status: "abandoned" };
      },
    },
    files: {
      async readRecord() {
        return state.record;
      },
      async writeRecord(record) {
        state.record = record;
        state.steps.push(`record:${record?.step ?? "none"}`);
      },
      path: (transferId, name) => `/private/move/${transferId}/${name}`,
      async writeSecret(transferId, name, text) {
        state.secrets.set(`${transferId}/${name}`, { text, mode: 0o600 });
      },
      async download(transferId, _url, sizeBytes) {
        if (state.unreachable) throw new TypeError("fetch failed");
        if (state.noSpace)
          throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
            code: "ENOSPC",
          });
        state.archives.set(transferId, sizeBytes);
        state.steps.push("download");
        crash("download");
      },
      async removeAttempt(transferId) {
        for (const key of Array.from(state.secrets.keys()))
          if (key.startsWith(`${transferId}/`)) state.secrets.delete(key);
        state.archives.delete(transferId);
        state.steps.push("remove-attempt");
        crash("remove-attempt");
      },
    },
    home: {
      async adopt(input) {
        state.adoptBegun += 1;
        if (state.gates.adopt) await state.gates.adopt;
        // As `deployment-transfer adopt` does: without its completion token it can't go on.
        if (!state.secrets.has(`${input.transferId}/completion-token`))
          throw new Error("The completion token file is missing.");
        if (state.updateRequired) throw new MoveUpdateRequiredError();
        if (state.refuseArchive > 0) {
          state.refuseArchive -= 1;
          state.adopted.push(input);
          throw new MoveArchiveRefusedError();
        }
        for (const home of state.homes) home.setAside = true;
        state.adopted.push(input);
        state.steps.push("adopt");
        crash("adopt");
      },
      async start(hostInstanceId) {
        if (state.startFails) throw new Error("PostgreSQL didn't start");
        state.started.add(hostInstanceId);
        state.steps.push("start");
        crash("start");
      },
      async hostState() {
        return state.hostSuperseded ? "superseded" : "running";
      },
      async park(hostInstanceId) {
        state.parked.push(hostInstanceId);
        state.started.delete(hostInstanceId);
        for (const home of state.homes) home.setAside = false;
      },
      async resume() {
        state.resumed += 1;
      },
    },
    device: { runnerFor: async () => "run_this_mac" },
    opened: (id) => state.opened.push(id),
    startedNew: (id) => state.startedNew.push(id),
    setTimer: (run) => {
      timers.push(run);
      return () => {
        timers = timers.filter((timer) => timer !== run);
      };
    },
  });
  /** Fires every timer due, as time passing would, until nothing more is scheduled. */
  const settle = async (rounds = 12) => {
    for (let round = 0; round < rounds; round += 1) {
      await move.nudge();
      const due = timers;
      timers = [];
      if (due.length === 0) return;
      for (const run of due) run();
    }
    await move.nudge();
  };
  /** The app quits now and starts again with what is on disk. */
  const relaunch = () => {
    move.dispose();
    const next = world();
    Object.assign(next.state, state, { steps: state.steps });
    return next;
  };
  const changeHere = () => {
    state.transfer = {
      transferId: "dtr_change",
      kind: "change",
      state: "ready",
      target: { kind: "device", deviceId: "run_this_mac", name: "This Mac" },
    };
  };
  return { move, state, settle, relaunch, changeHere, listed };
}

/** A gate: the call it holds waits until `open`. */
function gate() {
  let open = () => {};
  const closed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { closed, open };
}

describe("a Change aimed at this Mac", () => {
  it("claims, downloads, adopts with --promote-runner, starts, and opens once the Account names it", async () => {
    const { move, state, settle, changeHere, listed } = world();
    changeHere();
    move.observe(listed());
    await settle();
    expect(state.steps).toEqual([
      "record:fetching",
      "claim",
      // The archive's size, kept so a full disk can say how much it needs.
      "record:fetching",
      "download",
      "record:adopting",
      "adopt",
      "record:starting",
      "start",
      "remove-attempt",
      "record:none",
    ]);
    expect(state.adopted[0]).toMatchObject({
      kind: "change",
      deploymentId,
      transferId: "dtr_change",
      promoteRunnerId: "run_this_mac",
      archivePath: "/private/move/dtr_change/archive",
      dataKeyPath: "/private/move/dtr_change/data-key",
      completionTokenPath: "/private/move/dtr_change/completion-token",
      // The claim's epoch decides the adopted one, whatever epoch the archive is from.
      fromEpoch: 3,
    });
    expect(state.activeHostInstanceId).toBe(state.adopted[0]!.hostInstanceId);
    expect(state.opened).toEqual([deploymentId]);
    expect(state.secrets.size).toBe(0);
    expect(state.archives.size).toBe(0);
    expect(move.view()).toBeNull();
    expect(move.notice()).toBeNull();
  });

  it("writes the data key and the completion token only as owner-only files", async () => {
    const { move, state, settle, changeHere, listed } = world();
    changeHere();
    state.hostCompletes = false;
    move.observe(listed());
    await settle(3);
    const token = state.secrets.get("dtr_change/completion-token")!;
    const key = state.secrets.get("dtr_change/data-key")!;
    expect(token).toEqual({ text: state.tokens.at(-1), mode: 0o600 });
    expect(key.mode).toBe(0o600);
    expect(Buffer.from(key.text, "base64url")).toEqual(Buffer.from(dataKey, "base64"));
  });

  it("ignores a Change aimed at another computer", async () => {
    const { move, state, settle, listed } = world();
    state.transfer = {
      transferId: "dtr_change",
      kind: "change",
      state: "ready",
      target: { kind: "device", deviceId: "run_other", name: "Other" },
    };
    move.observe(listed());
    await settle();
    expect(state.steps).toEqual([]);
    expect(move.view()).toBeNull();
  });

  for (const step of ["claim", "download", "adopt", "start"] as const) {
    it(`resumes after a quit right after ${step}, with the same claimant, and never claims after adopting`, async () => {
      const first = world();
      first.changeHere();
      first.state.crashAfter = step;
      first.move.observe(first.listed());
      // The answer is lost; the app quits before its retry.
      await first.move.nudge();
      const second = first.relaunch();
      await second.move.resume();
      await second.settle();
      const { state } = second;
      expect(state.opened).toEqual([deploymentId]);
      expect(state.claimants.size).toBe(1);
      const adoptAt = state.steps.indexOf("adopt");
      expect(state.steps.slice(adoptAt).includes("claim")).toBe(false);
      // The token the Host completed with is the last one the Account issued.
      expect(state.record).toBeNull();
      expect(state.secrets.size).toBe(0);
      expect(state.parked).toEqual([]);
    });
  }

  for (const step of ["fetching", "adopting", "starting"] as const) {
    it(`stops when the Change is cancelled while ${step}, setting aside only this attempt's Home`, async () => {
      const { move, state, settle, changeHere, listed } = world();
      changeHere();
      state.hostCompletes = false;
      if (step === "fetching") state.crashAfter = "download";
      if (step === "adopting") state.crashAfter = "adopt";
      move.observe(listed());
      if (step === "starting") await settle(3);
      else await move.nudge();
      expect(state.record?.step).toBe(step);
      state.transfer!.state = "cancelled";
      await settle();
      expect(state.record).toBeNull();
      expect(move.notice()).toEqual({ kind: "move-stopped" });
      expect(state.secrets.size).toBe(0);
      expect(state.archives.size).toBe(0);
      if (step === "fetching") expect(state.parked).toEqual([]);
      else expect(state.parked).toEqual([state.adopted[0]!.hostInstanceId]);
      // The older Home on this Mac is put back, never deleted.
      expect(state.homes).toEqual([{ hostInstanceId: "hin_older", setAside: false }]);
      expect(state.opened).toEqual([]);
    });
  }

  it("never sets aside a started Home on a list read while the move completed", async () => {
    const { move, state, settle, changeHere, listed } = world();
    changeHere();
    state.hostCompletes = false;
    move.observe(listed());
    await settle(3);
    expect(state.record?.step).toBe("starting");
    // The Host completes; the list read meanwhile holds the old Host and no open transfer.
    const adopted = state.adopted[0]!.hostInstanceId;
    state.activeHostInstanceId = adopted;
    state.transfer = { ...state.transfer!, state: "completed", completedHostInstanceId: adopted };
    state.listTorn = true;
    await settle();
    expect(state.parked).toEqual([]);
    expect(state.steps).toContain("transfer");
    expect(state.opened).toEqual([deploymentId]);
    expect(move.notice()).toBeNull();
  });

  it("sets the started Home aside when another computer completed the move", async () => {
    const { move, state, settle, changeHere, listed } = world();
    changeHere();
    state.hostCompletes = false;
    move.observe(listed());
    await settle(3);
    state.activeHostInstanceId = "hin_elsewhere";
    state.transfer = {
      ...state.transfer!,
      state: "completed",
      completedHostInstanceId: "hin_elsewhere",
    };
    await settle();
    expect(state.parked).toEqual([state.adopted[0]!.hostInstanceId]);
    expect(state.record).toBeNull();
    expect(move.notice()).toEqual({ kind: "move-stopped" });
  });

  it("leaves a move alone while another account is signed in, and carries on after its own", async () => {
    const { move, state, settle, changeHere, listed } = world();
    changeHere();
    state.hostCompletes = false;
    move.observe(listed());
    await settle(3);
    expect(state.record?.step).toBe("starting");
    const record = state.record;
    // Someone else signs in on this Mac: their list has no such Opensteer or transfer.
    state.account = { issuer: "https://account.example", subject: "acct_other" };
    const steps = state.steps.length;
    move.observe(null);
    await settle();
    expect(state.record).toBe(record);
    expect(state.parked).toEqual([]);
    expect(state.steps.slice(steps)).toEqual([]);
    expect(move.view()).toBeNull();
    expect(move.active).toBe(false);
    // The move's own account signs in again: it goes on where it was.
    state.account = { issuer: "https://account.example", subject: "acct_tim" };
    state.hostCompletes = true;
    move.signedIn();
    await settle();
    expect(state.opened).toEqual([deploymentId]);
  });

  it("stops when the started Host hears from the Account that the move isn't its", async () => {
    const { move, state, settle, changeHere, listed } = world();
    changeHere();
    state.hostCompletes = false;
    state.hostSuperseded = true;
    move.observe(listed());
    await settle();
    expect(state.record).toBeNull();
    expect(state.parked).toHaveLength(1);
    expect(move.notice()).toEqual({ kind: "move-stopped" });
  });

  it("keeps trying while the Account can't be reached, and never decides the move failed", async () => {
    const { move, state, settle, changeHere, listed } = world();
    changeHere();
    move.observe(listed());
    state.unreachable = true;
    await settle(5);
    expect(state.record?.step).toBe("fetching");
    expect(move.view()).toMatchObject({ problem: "account" });
    expect(move.notice()).toBeNull();
    state.unreachable = false;
    await settle();
    expect(state.opened).toEqual([deploymentId]);
  });

  it("asks for a fresh sign-in and carries on after it", async () => {
    const { move, state, settle, changeHere, listed } = world();
    changeHere();
    state.notFresh = true;
    move.observe(listed());
    await settle();
    expect(move.view()).toMatchObject({ step: "fetching", problem: "sign-in" });
    state.notFresh = false;
    move.signedIn();
    await settle();
    expect(state.opened).toEqual([deploymentId]);
  });

  it("stops a move cancelled while it waits for a sign-in or an update", async () => {
    for (const waitingOn of ["sign-in", "update"] as const) {
      const { move, state, settle, changeHere, listed } = world();
      changeHere();
      if (waitingOn === "sign-in") state.notFresh = true;
      else state.updateRequired = true;
      move.observe(listed());
      await settle();
      expect(move.view()).toMatchObject({ problem: waitingOn });
      state.transfer!.state = "cancelled";
      move.observe(listed());
      await settle();
      expect(state.record).toBeNull();
      expect(move.view()).toBeNull();
      expect(move.notice()).toEqual({ kind: "move-stopped" });
      expect(state.secrets.size).toBe(0);
    }
  });

  it("waits for an update when the archive needs a newer Opensteer, keeping the attempt", async () => {
    const { move, state, settle, changeHere, listed } = world();
    changeHere();
    state.updateRequired = true;
    move.observe(listed());
    await settle();
    expect(move.view()).toMatchObject({ step: "adopting", problem: "update" });
    expect(state.secrets.size).toBe(2);
    // After the update the app starts again and carries on.
    const {
      state: after,
      move: next,
      settle: settleNext,
    } = (() => {
      state.updateRequired = false;
      const w = world();
      Object.assign(w.state, state);
      return w;
    })();
    await next.resume();
    await settleNext();
    expect(after.opened).toEqual([deploymentId]);
  });
});

describe("a quit at any point of setting a refused download aside", () => {
  it("never leaves the move adopting files that are gone", async () => {
    const first = world();
    first.changeHere();
    first.state.refuseArchive = 1;
    // The refused download's files are removed, and the app quits before anything after it.
    first.state.crashAfter = "remove-attempt";
    first.move.observe(first.listed());
    await first.move.nudge();
    // What the record says is the next thing to do is never adopting files that are gone.
    expect(first.state.record?.step).toBe("fetching");
    const second = first.relaunch();
    await second.move.resume();
    await second.settle();
    const { state } = second;
    expect(state.opened).toEqual([deploymentId]);
    // The refused try's Home was set aside (once per pass that saw it), and a fresh claim made.
    expect(new Set(state.parked)).toEqual(new Set([state.adopted[0]!.hostInstanceId]));
    expect(state.claims).toBe(2);
    expect(state.record).toBeNull();
  });

  it("holds every ordinary start while it adopts or sets a Home aside, and only then", async () => {
    const { move, state, changeHere, listed } = world();
    changeHere();
    state.refuseArchive = 1;
    state.crashAfter = "remove-attempt";
    move.observe(listed());
    await move.nudge();
    // Written down, not yet finished: the refused try's Home is still to be set aside.
    expect(state.record).toMatchObject({
      step: "fetching",
      setAside: state.adopted[0]!.hostInstanceId,
    });
    expect(moveHoldsHome(state.record)).toBe(true);
    const { setAside: _, ...fetching } = state.record!;
    expect(moveHoldsHome(fetching)).toBe(false);
    expect(moveHoldsHome({ ...fetching, step: "adopting" })).toBe(true);
    expect(moveHoldsHome({ ...fetching, step: "starting" })).toBe(false);
    expect(moveHoldsHome(null)).toBe(false);
  });
});

describe("Sign out while a move runs", () => {
  /** A move that was adopting when the app quit, and the account's answer still on its way. */
  async function adoptingWithReadPending() {
    const first = world();
    first.changeHere();
    first.state.updateRequired = true;
    first.move.observe(first.listed());
    await first.settle();
    expect(first.state.record?.step).toBe("adopting");
    first.state.updateRequired = false;
    const second = first.relaunch();
    second.state.adoptBegun = 0;
    const read = gate();
    second.state.gates.read = read.closed;
    const resumed = second.move.resume();
    return { ...second, read, resumed };
  }

  it("never adopts or starts for the account after Sign out began, even if its answer arrives", async () => {
    const { move, state, read, resumed } = await adoptingWithReadPending();
    const steps = state.steps.length;
    const release = await move.suspend();
    // The account's answer arrives after Sign out began, while the account is still signed in.
    read.open();
    await resumed;
    expect(state.steps.slice(steps)).toEqual([]);
    expect(state.adopted).toEqual([]);
    // Sign out finishes; another account signs in: nothing is done for the move's account.
    state.account = { issuer: "https://account.example", subject: "acct_other" };
    release();
    await move.nudge();
    expect(state.adopted).toEqual([]);
    expect(state.started.size).toBe(0);
  });

  it("waits for a step already under way on this Mac before Sign out goes on", async () => {
    const { move, state, read, settle } = await adoptingWithReadPending();
    const adopting = gate();
    state.gates.adopt = adopting.closed;
    read.open();
    await vi.waitFor(() => expect(state.adoptBegun).toBe(1));
    let suspended = false;
    const suspending = move.suspend().then((release) => {
      suspended = true;
      return release;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(suspended).toBe(false);
    adopting.open();
    const release = await suspending;
    expect(state.adopted).toHaveLength(1);
    // Adopted, but not carried on: no start while suspended.
    await move.nudge();
    expect(state.started.size).toBe(0);
    release();
    await settle();
    expect(state.opened).toEqual([deploymentId]);
  });

  it("begins nothing from a Restore whose answer arrived after another account signed in", async () => {
    const { move, state } = world();
    const answer = gate();
    state.gates.restore = answer.closed;
    const restoring = move.restore(deploymentId);
    await Promise.resolve();
    state.account = { issuer: "https://account.example", subject: "acct_other" };
    answer.open();
    await restoring;
    expect(state.record).toBeNull();
    expect(move.view()).toBeNull();
  });

  it("tells another account its Restore didn't start while the first account's move is unfinished", async () => {
    const { move, state, settle, changeHere, listed } = world();
    changeHere();
    state.hostCompletes = false;
    move.observe(listed());
    await settle(3);
    expect(state.record?.step).toBe("starting");
    state.account = { issuer: "https://account.example", subject: "acct_other" };
    await move.restore(deploymentId);
    expect(state.asked).toEqual([]);
    expect(move.notice()).toEqual({ kind: "restore-blocked" });
  });
});

describe("a move that can't finish by itself", () => {
  it("downloads again by itself when the archive didn't authenticate, then finishes", async () => {
    const { move, state, settle, changeHere, listed } = world();
    changeHere();
    state.refuseArchive = 2;
    move.observe(listed());
    await settle();
    expect(state.opened).toEqual([deploymentId]);
    expect(state.claims).toBe(3);
    expect(state.steps.filter((step) => step === "download")).toHaveLength(3);
    // Each refused attempt set aside what it made and was never started.
    expect(state.parked).toEqual(state.adopted.slice(0, 2).map((input) => input.hostInstanceId));
    expect(new Set(state.adopted.map((input) => input.hostInstanceId)).size).toBe(3);
    expect(state.homes).toEqual([{ hostInstanceId: "hin_older", setAside: true }]);
  });

  it("asks the person after downloads that never authenticated: Try again, or Cancel", async () => {
    const { move, state, settle, changeHere, listed } = world();
    changeHere();
    state.refuseArchive = 100;
    move.observe(listed());
    await settle();
    expect(move.view()).toMatchObject({ step: "fetching", problem: "download" });
    expect(state.claims).toBe(3);
    // It waits for the person: nothing more is downloaded by itself.
    move.observe(listed());
    await settle();
    expect(state.claims).toBe(3);
    await move.retryDownload();
    await settle();
    expect(state.claims).toBe(6);
    expect(move.view()).toMatchObject({ problem: "download" });
    await move.cancel();
    await settle();
    expect(state.transfer?.state).toBe("cancelled");
    expect(state.record).toBeNull();
    expect(move.notice()).toEqual({ kind: "move-stopped" });
    expect(state.homes).toEqual([{ hostInstanceId: "hin_older", setAside: false }]);
  });

  it("says how much space it needs when this Mac is full, and goes on once there is room", async () => {
    const { move, state, settle, changeHere, listed } = world();
    changeHere();
    state.noSpace = true;
    move.observe(listed());
    await settle(3);
    expect(move.view()).toMatchObject({ problem: "space", neededBytes: 1_000 });
    state.noSpace = false;
    await settle();
    expect(state.opened).toEqual([deploymentId]);
  });

  it("says Opensteer couldn't start here, apart from not reaching the account", async () => {
    const { move, state, settle, changeHere, listed } = world();
    changeHere();
    state.startFails = true;
    move.observe(listed());
    await settle(5);
    expect(move.view()).toMatchObject({ step: "starting", problem: "start" });
    state.startFails = false;
    await settle();
    expect(state.opened).toEqual([deploymentId]);
  });
});

describe("Restore here", () => {
  it("says when the lease ends, then continues by itself to a restore", async () => {
    const { move, state, settle } = world();
    state.leaseEndsAt = "2026-12-07T15:42:00.000Z";
    await move.restore(deploymentId);
    expect(move.view()).toEqual({
      kind: "restore",
      step: "waiting",
      until: "2026-12-07T15:42:00.000Z",
      problem: null,
      neededBytes: null,
    });
    state.leaseEndsAt = null;
    await settle();
    expect(state.adopted[0]).toMatchObject({ kind: "restore", promoteRunnerId: null });
    expect(state.opened).toEqual([deploymentId]);
  });

  it("is the same resumable machinery as a Change", async () => {
    const first = world();
    first.state.crashAfter = "adopt";
    await first.move.restore(deploymentId).catch(() => undefined);
    const second = first.relaunch();
    await second.move.resume();
    await second.settle();
    expect(second.state.opened).toEqual([deploymentId]);
    expect(second.state.adopted.map(({ kind }) => kind)).toEqual(["restore", "restore"]);
  });

  it("says the restore stopped when the person cancelled it elsewhere", async () => {
    const { move, state, settle } = world();
    state.crashAfter = "download";
    await move.restore(deploymentId);
    state.transfer!.state = "cancelled";
    await settle();
    expect(move.notice()).toEqual({ kind: "restore-stopped" });
    expect(state.homes[0]!.setAside).toBe(false);
  });

  it("starts new only when the Account abandons it", async () => {
    const { move, state } = world();
    state.leaseEndsAt = "2026-12-07T15:42:00.000Z";
    await expect(move.startNew(deploymentId)).resolves.toEqual({
      status: "lease-active",
      leaseEndsAt: "2026-12-07T15:42:00.000Z",
    });
    state.leaseEndsAt = null;
    await expect(move.startNew(deploymentId)).resolves.toEqual({ status: "abandoned" });
  });
});

describe("a Restore waiting for the old lease when the Account wants a fresh sign-in", () => {
  it("offers Sign in again instead of asking forever, and restores right after it", async () => {
    const { move, state, settle } = world();
    state.leaseEndsAt = "2026-12-07T15:42:00.000Z";
    await move.restore(deploymentId);
    // The lease ends, and by then the sign-in is no longer recent.
    state.leaseEndsAt = null;
    state.notFresh = true;
    await settle();
    expect(move.view()).toMatchObject({ step: "waiting", problem: "sign-in" });
    // Nothing more is asked by itself: only a sign-in gets past this.
    expect(state.asked).toEqual(["restore"]);
    state.notFresh = false;
    move.signedIn();
    await vi.waitFor(() => expect(state.asked).toEqual(["restore", "restore"]));
    await settle();
    expect(state.opened).toEqual([deploymentId]);
  });
});

describe("a Restore waiting while another account is signed in", () => {
  it("waits quietly, shows nothing to that account, and goes on when its own account is back", async () => {
    const { move, state, settle } = world();
    // Already past by the time the other account is signed in (the clock here is the real one).
    state.leaseEndsAt = "2020-01-01T00:00:00.000Z";
    await move.restore(deploymentId);
    state.leaseEndsAt = null;
    state.account = { issuer: "https://account.example", subject: "acct_other" };
    await settle();
    expect(state.asked).toEqual(["restore"]);
    expect(move.view()).toBeNull();
    state.account = { issuer: "https://account.example", subject: "acct_tim" };
    move.signedIn();
    await vi.waitFor(() => expect(state.asked).toEqual(["restore", "restore"]));
    await settle();
    expect(state.opened).toEqual([deploymentId]);
  });
});

describe("a choice that waited for a sign-in", () => {
  /** The person chose, the Account wanted a recent sign-in, and one began. */
  async function chooseNeedingSignIn(choice: "restore" | "start-new") {
    const w = world();
    w.state.notFresh = true;
    const ask = choice === "restore" ? w.move.restore(deploymentId) : w.move.startNew(deploymentId);
    await expect(ask).rejects.toMatchObject({ code: "recent_sign_in_required" });
    w.move.afterSignIn(choice, deploymentId);
    w.state.notFresh = false;
    return w;
  }

  it("starts new, not restore, once the same account signed in again", async () => {
    const { move, state } = await chooseNeedingSignIn("start-new");
    move.signedIn();
    await vi.waitFor(() => expect(state.startedNew).toEqual([deploymentId]));
    expect(state.asked).toEqual(["abandon"]);
    expect(move.notice()).toBeNull();
  });

  it("says when Start new can go through when the old lease still runs", async () => {
    const { move, state } = await chooseNeedingSignIn("start-new");
    state.leaseEndsAt = "2026-12-07T15:42:00.000Z";
    move.signedIn();
    await vi.waitFor(() =>
      expect(move.notice()).toEqual({ kind: "start-new-later", until: "2026-12-07T15:42:00.000Z" }),
    );
    expect(state.asked).toEqual(["abandon"]);
  });

  it("restores once the same account signed in again", async () => {
    const { move, state, settle } = await chooseNeedingSignIn("restore");
    move.signedIn();
    await vi.waitFor(() => expect(state.asked).toEqual(["restore"]));
    await settle();
    expect(state.opened).toEqual([deploymentId]);
  });

  it("does nothing when a different account signs in", async () => {
    const { move, state } = await chooseNeedingSignIn("start-new");
    state.account = { issuer: "https://account.example", subject: "acct_other" };
    move.signedIn();
    await Promise.resolve();
    expect(state.asked).toEqual([]);
    expect(move.notice()).toBeNull();
  });
});

describe("the Account's refusals", () => {
  it("are read from its error codes", () => {
    expect(classifyAccountFailure(new AccountError(403, "recent_sign_in_required"))).toBe(
      "sign-in",
    );
    expect(
      classifyAccountFailure(new AccountError(409, "conflict", "main-computer-transfer-claimed")),
    ).toBe("refused");
    expect(classifyAccountFailure(new AccountError(503))).toBe("unknown");
    expect(classifyAccountFailure(new TypeError("fetch failed"))).toBe("unknown");
  });
});
