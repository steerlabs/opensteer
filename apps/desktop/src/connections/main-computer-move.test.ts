import { createId } from "@opensteer/core";
import { describe, expect, it, vi } from "vitest";
import type {
  AccountTransferClaimRequest,
  TransferClaim,
  TransferCopyOffer,
} from "@opensteer/control-plane-protocol/main-computer-completion";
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
      state: "preparing" | "ready" | "cancelled" | "completed";
      target: { kind: "device"; deviceId: string; name: string } | null;
      completedHostInstanceId?: string;
    },
    /** Who is signed in on this Mac. */
    account: { issuer: "https://account.example", subject: "acct_tim" } as {
      issuer: string;
      subject: string;
    } | null,
    /** Whose move `transfer` is. */
    movesFor: "acct_tim",
    /** The list was read the moment before the flip: the old Host, and no open transfer. */
    listTorn: false,
    leaseEndsAt: null as string | null,
    claims: 0,
    claimants: new Set<string>(),
    claimBodies: [] as AccountTransferClaimRequest[],
    tokens: [] as string[],
    unreachable: false,
    /** The old main computer the archive downloads from is asleep; the Account answers. */
    sourceAsleep: false,
    /** What each download asked the old main computer for. */
    downloads: [] as { url: string; downloadToken: string }[],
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
    /** The Home this Mac set aside when Opensteer moved away, if it ever did. */
    kept: null as null | { hostInstanceId: string; movedAt: string },
    opened: [] as string[],
    startedNew: [] as string[],
    asked: [] as string[],
    crashAfter: null as null | "claim" | "download" | "adopt" | "start" | "remove-attempt",
    /** While set, the named call waits for it: something else can happen in between. */
    gates: {} as Partial<Record<"read" | "adopt" | "receive", Promise<void>>>,
    resumed: 0,
    adoptBegun: 0,
    updateRequired: false,
    /** How many adoptions in a row find the archive doesn't authenticate. */
    refuseArchive: 0,
    noSpace: false,
    startFails: false,
    /** What the old main computer offers to travel ahead; an older one offers nothing. */
    offer: null as TransferCopyOffer | null,
    /** How bringing it goes, one after the other; `done` after that. */
    /** How long ago the Account saw the old main computer. */
    unseenForMs: 60_000,
    receives: [] as ("done" | "again" | "ended" | "full" | "away" | "wait")[],
    /** Whose the ended attempts are whose folders are still here. */
    left: [] as MoveRecord[],
    steps: [] as string[],
  };
  const crash = (step: NonNullable<typeof state.crashAfter>) => {
    if (state.crashAfter === step) {
      state.crashAfter = null;
      throw new Error(`lost the answer after ${step}`);
    }
  };
  const lastSeenAt = "2026-12-01T10:00:00.000Z";
  const listed = (): ListedOpensteer => ({
    deploymentId,
    name: "Tim’s Opensteer",
    epoch: 3,
    activeHostInstanceId: state.listTorn ? "hin_old" : state.activeHostInstanceId,
    mainComputer: { kind: "mac", name: "Studio Mac", lastSeenAt },
    leaseExpired: state.leaseEndsAt === null,
    transfer:
      state.transfer?.state === "ready" || state.transfer?.state === "preparing"
        ? {
            transferId: state.transfer.transferId,
            kind: state.transfer.kind,
            state: state.transfer.state,
            target: state.transfer.target,
          }
        : null,
  });
  let timers: (() => void)[] = [];
  /** How long the newest of them waits. */
  let waits: number | null = null;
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
        if (state.account?.subject !== state.movesFor || transfer?.transferId !== transferId)
          throw new AccountError(404, "not_found");
        return {
          transferId,
          deploymentId: deploymentId as TransferClaim["deploymentId"],
          kind: transfer.kind,
          state: transfer.state,
          completedHostInstanceId: (transfer.completedHostInstanceId ?? null) as never,
        };
      },
      async copy(transferId, body) {
        if (state.unreachable) throw new TypeError("fetch failed");
        expect(body).toEqual({ claimantKey: state.record!.claimantKey, deviceId: "run_this_mac" });
        if (!state.offer || state.transfer?.state !== "preparing") return null;
        if (state.notFresh) throw new AccountError(403, "recent_sign_in_required");
        expect(state.offer.transferId).toBe(transferId);
        return state.offer;
      },
      async claim(transferId, body) {
        if (state.unreachable) throw new TypeError("fetch failed");
        if (state.notFresh) throw new AccountError(403, "recent_sign_in_required");
        // As the Account does: a claim that doesn't download from the source can't adopt.
        if (body.archive !== "source")
          throw new AccountError(409, "conflict", "main-computer-update-needed");
        if (state.transfer?.transferId !== transferId || state.transfer.state !== "ready")
          throw new AccountError(409, "conflict", "main-computer-transfer-not-ready");
        if (state.transfer.target && state.transfer.target.deviceId !== body.deviceId)
          throw new AccountError(409, "conflict", "main-computer-target-unavailable");
        state.claims += 1;
        state.claimants.add(body.claimantKey);
        state.claimBodies.push(body);
        const token = `otc_${String(state.claims).padStart(43, "x")}`;
        state.tokens.push(token);
        state.steps.push("claim");
        const claim: TransferClaim = {
          transferId,
          deploymentId: deploymentId as TransferClaim["deploymentId"],
          kind: state.transfer.kind,
          fromEpoch: 3,
          archive: {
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
            url: `https://opensteer.example/maintenance/v1/transfers/${transferId}/archive`,
            downloadToken: `otd_${"d".repeat(43)}`,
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
      async abandon() {
        if (state.notFresh) throw new AccountError(403, "recent_sign_in_required");
        state.asked.push("abandon");
        if (state.leaseEndsAt) return { status: "lease-active", leaseEndsAt: state.leaseEndsAt };
        return { status: "abandoned" };
      },
      async reclaim(id, body) {
        if (state.notFresh) throw new AccountError(403, "recent_sign_in_required");
        state.asked.push(`reclaim:${body.hostInstanceId}`);
        state.claimants.add(body.claimantKey);
        if (state.leaseEndsAt) return { status: "lease-active", leaseEndsAt: state.leaseEndsAt };
        expect(id).toBe(deploymentId);
        const completionToken = `otc_${"k".repeat(43)}`;
        state.tokens.push(completionToken);
        state.transfer = {
          transferId: "dtr_back",
          kind: "restore",
          state: "ready",
          target: null,
        };
        crash("claim");
        return {
          status: "claimed",
          transferId: "dtr_back",
          fromEpoch: 3,
          completionToken,
          connectGeneration: 9,
        };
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
      async download(transferId, source, sizeBytes) {
        if (state.unreachable || state.sourceAsleep) throw new TypeError("fetch failed");
        state.downloads.push({ ...source });
        if (state.noSpace)
          throw Object.assign(new Error("ENOSPC: no space left on device, write"), {
            code: "ENOSPC",
          });
        state.archives.set(transferId, sizeBytes);
        state.steps.push("download");
        crash("download");
      },
      async removeDownload(transferId) {
        for (const name of ["data-key", "completion-token"])
          state.secrets.delete(`${transferId}/${name}`);
        state.archives.delete(transferId);
        state.steps.push("remove-download");
        crash("remove-attempt");
      },
      async removeAttempt(transferId) {
        for (const key of Array.from(state.secrets.keys()))
          if (key.startsWith(`${transferId}/`)) state.secrets.delete(key);
        state.archives.delete(transferId);
        state.left = state.left.filter((record) => record.transferId !== transferId);
        state.steps.push("remove-attempt");
        crash("remove-attempt");
      },
      async leave(record) {
        state.left.push(record);
      },
      async left() {
        return state.left;
      },
      async takeUp(transferId) {
        state.left = state.left.filter((record) => record.transferId !== transferId);
      },
    },
    home: {
      async receive(offer, arrivedPath, signal) {
        expect(offer).toBe(state.offer);
        expect(arrivedPath).toBe(`/private/move/${offer.transferId}/arrived`);
        state.steps.push("receive");
        if (state.gates.receive) await state.gates.receive;
        const outcome = state.receives.shift() ?? "done";
        if (outcome !== "wait") return outcome;
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        state.steps.push("receive-stopped");
        throw signal.reason;
      },
      async forgetArrived(archiveId) {
        expect(archiveId).toBe(state.offer!.archiveId);
        state.steps.push("forget-arrived");
      },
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
      async kept() {
        return state.kept;
      },
      async park(hostInstanceId, kept) {
        state.parked.push(kept ? `${hostInstanceId} around the Agent home here` : hostInstanceId);
        state.started.delete(hostInstanceId);
        for (const home of state.homes) home.setAside = false;
      },
      async resume() {
        state.resumed += 1;
      },
    },
    device: { runnerFor: async () => "run_this_mac" },
    now: () => Date.parse(lastSeenAt) + state.unseenForMs,
    opened: (id) => state.opened.push(id),
    startedNew: (id) => state.startedNew.push(id),
    setTimer: (run, ms) => {
      timers.push(run);
      waits = ms;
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
  /** Only time passes: nobody asks this Mac to look, so what goes on goes on by itself. */
  const elapse = async (rounds: number) => {
    for (let round = 0; round < rounds; round += 1) {
      const due = timers;
      timers = [];
      for (const run of due) run();
      // Everything here is in memory: the next turn of the event loop finds all of it done.
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  /** The app quits now and starts again with what is on disk. */
  const relaunch = () => {
    move.dispose();
    const next = world();
    Object.assign(next.state, state, { steps: state.steps });
    return next;
  };
  const changeHere = () => {
    // It moves by its own doing: that computer is at work.
    state.leaseEndsAt = "2026-12-01T11:00:00.000Z";
    state.transfer = {
      transferId: "dtr_change",
      kind: "change",
      state: "ready",
      target: { kind: "device", deviceId: "run_this_mac", name: "This Mac" },
    };
  };
  const scheduled = () => timers.length;
  const waiting = () => waits;
  return { move, state, settle, elapse, relaunch, changeHere, listed, scheduled, waiting };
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
    expect(state.claimBodies).toEqual([
      { claimantKey: expect.any(String), deviceId: "run_this_mac", archive: "source" },
    ]);
    expect(state.downloads).toEqual([
      {
        url: "https://opensteer.example/maintenance/v1/transfers/dtr_change/archive",
        downloadToken: `otd_${"d".repeat(43)}`,
      },
    ]);
    expect(state.adopted[0]).toMatchObject({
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

  it("notices by itself a Change asked for at this Mac, while the other computer still packs", async () => {
    const { move, state, elapse, changeHere } = world();
    // The person presses Move here and stays at the window: nobody else reads the list.
    move.expectChange();
    await elapse(2);
    expect(state.steps).toEqual([]);
    changeHere();
    state.transfer!.state = "preparing";
    await elapse(6);
    // An older Opensteer offers nothing ahead: nothing is claimed, and nobody here is told.
    expect(state.steps.filter((step) => step !== "transfer")).toEqual(["record:copying"]);
    expect(move.view()).toBeNull();
    state.transfer!.state = "ready";
    await elapse(12);
    expect(state.steps).toContain("claim");
    expect(state.opened).toEqual([deploymentId]);
  });

  describe("whose files travel ahead", () => {
    const offer = {
      transferId: "dtr_change",
      deploymentId,
      archiveId: "arc_1",
      copies: [],
    } as unknown as TransferCopyOffer;
    const preparing = () => {
      const made = world();
      made.changeHere();
      made.state.transfer!.state = "preparing";
      made.state.offer = offer;
      return made;
    };
    const effects = (steps: readonly string[]) => steps.filter((step) => step !== "transfer");

    it("brings them here quietly, for as long as it takes, and then adopts with them", async () => {
      const { move, state, elapse, listed } = preparing();
      state.receives = ["again", "again"];
      move.observe(listed());
      await elapse(4);
      expect(effects(state.steps).slice(0, 5)).toEqual([
        "record:copying",
        // By the name of what it brings, once that was offered.
        "record:copying",
        "receive",
        "receive",
        "receive",
      ]);
      // Everybody works on: no screen, no claim, and this Mac's own Home is as it was.
      expect(move.view()).toBeNull();
      expect(move.active).toBe(false);
      expect(state.claims).toBe(0);
      expect(state.homes[0]!.setAside).toBe(false);

      state.transfer!.state = "ready";
      await elapse(12);
      expect(state.adopted[0]!.arrivedPath).toBe("/private/move/dtr_change/arrived");
      // One key for both: the Account asks for no second sign-in then.
      expect(state.claimants.size).toBe(1);
      expect(state.opened).toEqual([deploymentId]);
      // Agent home may still wait beside its place for the Runner: only an ended move clears it.
      expect(state.steps).not.toContain("forget-arrived");
    });

    it("looks every second once everybody rests, but only for a minute if nothing goes on", async () => {
      const { move, state, elapse, listed, waiting } = preparing();
      state.receives = ["ended"];
      move.observe(listed());
      await vi.waitFor(() => expect(waiting()).toBe(5_000));
      // Everything of the resting Home is here: the last of it comes in a moment.
      await elapse(1);
      await vi.waitFor(() => expect(waiting()).toBe(1_000));
      expect(state.steps.filter((step) => step === "receive")).toHaveLength(2);
      await elapse(59);
      expect(waiting()).toBe(1_000);
      // The computer it comes from is gone, perhaps.
      await elapse(1);
      expect(waiting()).toBe(5_000);
      // It is back, and the Account hasn't named this computer yet.
      state.transfer!.state = "ready";
      state.hostCompletes = false;
      await elapse(12);
      expect(state.started.size).toBe(1);
      expect(waiting()).toBe(1_000);
    });

    it("asks for a sign-in before anything pauses, and goes on after it", async () => {
      const { move, state, elapse, listed } = preparing();
      state.notFresh = true;
      move.observe(listed());
      await elapse(2);
      expect(move.view()).toMatchObject({ step: "fetching", problem: "sign-in" });
      expect(state.steps).not.toContain("receive");
      state.notFresh = false;
      move.signedIn();
      await elapse(2);
      expect(state.steps).toContain("receive");
      expect(move.view()).toBeNull();
    });

    it("lets a sign-out stop it at once, and brings it all again if nobody signed out after all", async () => {
      const { move, state, elapse, listed } = preparing();
      state.receives = ["wait"];
      move.observe(listed());
      await elapse(2);
      const release = await move.suspend();
      expect(state.steps.slice(-3)).toEqual([
        "receive-stopped",
        "forget-arrived",
        "remove-attempt",
      ]);
      expect(state.record?.step).toBe("copying");
      release();
      await elapse(2);
      expect(state.steps.lastIndexOf("receive")).toBeGreaterThan(
        state.steps.indexOf("receive-stopped"),
      );
      expect(move.view()).toBeNull();
    });

    it.each(["before the sign-out", "while it waits for the last of it", "a look earlier"])(
      "still takes over when everything came %s, and nobody signed out after all",
      async (when) => {
        const { move, state, elapse, listed } = preparing();
        const last = Promise.withResolvers<void>();
        if (when === "while it waits for the last of it") state.gates.receive = last.promise;
        // The old main computer still writes its archive: this one looks again every second.
        if (when === "a look earlier") state.receives = ["done", "wait"];
        move.observe(listed());
        await elapse(1);
        await vi.waitFor(() => expect(state.record?.archiveId).toBeDefined());
        if (when === "a look earlier")
          await vi.waitFor(async () => {
            await elapse(1);
            expect(state.steps.filter((step) => step === "receive")).toHaveLength(2);
          });
        const suspending = move.suspend();
        last.resolve();
        const release = await suspending;
        // The old main computer has sealed all of it and sends none of it again.
        state.transfer!.state = "ready";
        expect(state.steps).toContain("receive");
        expect(state.steps).not.toContain("forget-arrived");
        expect(state.steps).not.toContain("remove-attempt");
        release();
        await elapse(12);
        expect(state.opened).toEqual([deploymentId]);
      },
    );

    it("goes on with the next Change when its news came while this one was ending", async () => {
      const { move, state, elapse, listed } = preparing();
      const part = Promise.withResolvers<void>();
      state.gates.receive = part.promise;
      move.observe(listed());
      await elapse(2);
      // Stopped there, and pressed again at once. This computer still waits for what it asked for.
      state.transfer = { ...state.transfer!, transferId: "dtr_next" };
      state.offer = { ...offer, transferId: "dtr_next" } as TransferCopyOffer;
      move.observe(listed());
      await elapse(2);
      expect(state.record?.transferId).toBe("dtr_change");
      delete state.gates.receive;
      part.resolve();
      await move.nudge();
      // Nobody reads the list again for minutes.
      expect(state.record?.transferId).toBe("dtr_next");
      expect(state.steps.at(-1)).toBe("receive");
    });

    it("ends with the Change, and leaves nothing behind", async () => {
      const { move, state, elapse, listed } = preparing();
      state.receives = ["wait"];
      move.observe(listed());
      await elapse(2);
      await move.cancel();
      await elapse(2);
      expect(effects(state.steps).slice(-3)).toEqual([
        "forget-arrived",
        "remove-attempt",
        "record:none",
      ]);
      expect(move.notice()).toBeNull();
      expect(state.parked).toEqual([]);
    });

    it.each([
      ["was not seen for a while", { unseenForMs: 7 * 60_000 }],
      ["has lost its lease", { leaseEndsAt: null }],
    ])("keeps what came when the move ends and the old main computer %s", async (_, gone) => {
      const { move, state, elapse, listed, relaunch } = preparing();
      state.receives = ["wait"];
      move.observe(listed());
      await elapse(2);
      Object.assign(state, gone);
      await move.cancel();
      await elapse(2);
      // Over all the same: only the files stay, which may be all there is of them.
      expect(state.record).toBeNull();
      expect(state.steps).not.toContain("remove-attempt");
      expect(state.steps).not.toContain("forget-arrived");
      // Also after a new start, for as long as nobody knows. Then they go by themselves.
      const again = relaunch();
      await again.move.resume();
      expect(again.state.steps).not.toContain("remove-attempt");
      Object.assign(again.state, { unseenForMs: 60_000, leaseEndsAt: "2026-12-01T11:00:00.000Z" });
      again.move.observe(again.listed());
      await again.elapse(2);
      expect(again.state.steps.slice(-2)).toEqual(["forget-arrived", "remove-attempt"]);
      expect(again.state.left).toEqual([]);
    });

    it("leaves nothing here when its account signs out, unless it may be all that is left", async () => {
      for (const unseenForMs of [60_000, 7 * 60_000]) {
        const { move, state, elapse, listed } = preparing();
        state.receives = ["wait"];
        state.unseenForMs = unseenForMs;
        move.observe(listed());
        await elapse(2);
        const release = await move.suspend();
        expect(state.steps.includes("forget-arrived")).toBe(unseenForMs === 60_000);
        expect(state.steps.includes("remove-attempt")).toBe(unseenForMs === 60_000);
        state.account = null;
        release();
        await elapse(2);
        // Not known yet to be over: the same account goes on with it.
        expect(state.record?.transferId).toBe("dtr_change");
      }
    });

    it("makes way for another account's move, and is cleaned up for its own account only", async () => {
      const { move, state, elapse, listed } = preparing();
      state.receives = ["wait", "wait"];
      move.observe(listed());
      await elapse(2);
      const tim = state.account;
      const own = state.transfer!;
      state.account = { issuer: "https://account.example", subject: "acct_other" };
      state.movesFor = "acct_other";
      state.transfer = { ...own, transferId: "dtr_theirs" };
      state.offer = { ...offer, transferId: "dtr_theirs" } as TransferCopyOffer;
      await (
        await move.suspend()
      )();
      move.observe(listed());
      await elapse(3);
      expect(state.record?.transferId).toBe("dtr_theirs");
      expect(state.left.map(({ transferId }) => transferId)).toEqual(["dtr_change"]);
      expect(state.steps).not.toContain("remove-attempt");
      // Their move stopped: what it brought goes, and nothing else.
      await move.cancel();
      await elapse(2);
      expect(state.record).toBeNull();
      expect(state.left.map(({ transferId }) => transferId)).toEqual(["dtr_change"]);
      // The first move's own account is back.
      state.account = tim;
      state.movesFor = "acct_tim";
      state.transfer = { ...own, state: "cancelled" };
      move.observe(listed());
      await elapse(2);
      expect(state.left).toEqual([]);
    });

    it("keeps what came when the Account no longer knows the move", async () => {
      const { move, state, elapse, listed } = preparing();
      state.receives = ["wait"];
      move.observe(listed());
      await elapse(2);
      state.transfer = null;
      move.observe(listed());
      await elapse(2);
      expect(state.steps).not.toContain("remove-attempt");
      expect(state.steps).not.toContain("forget-arrived");
    });

    it("says when this Mac has no room, and tries again", async () => {
      const { move, state, elapse, listed } = preparing();
      state.receives = ["full"];
      move.observe(listed());
      await elapse(1);
      expect(move.view()).toMatchObject({ problem: "space" });
      await elapse(3);
      expect(move.view()).toBeNull();
      expect(state.steps.filter((step) => step === "receive").length).toBeGreaterThan(1);
    });

    it("waits for the disk Agent home is on, before anything pauses", async () => {
      const { move, state, elapse, listed } = preparing();
      state.receives = ["away"];
      move.observe(listed());
      await elapse(1);
      expect(move.view()).toMatchObject({ problem: "start" });
      expect(state.steps).not.toContain("claim");
      await elapse(3);
      expect(move.view()).toBeNull();
      expect(state.steps.filter((step) => step === "receive").length).toBeGreaterThan(1);
    });

    it("keeps them when the archive after them has to be downloaded again", async () => {
      const { move, state, elapse, listed } = preparing();
      state.refuseArchive = 1;
      move.observe(listed());
      await elapse(2);
      state.transfer!.state = "ready";
      await elapse(16);
      expect(state.steps).toContain("remove-download");
      expect(state.steps.indexOf("remove-attempt")).toBe(state.steps.lastIndexOf("remove-attempt"));
      expect(state.opened).toEqual([deploymentId]);
    });
  });

  it("ends its looking when a Change never comes, is cancelled, or the Account stays away", async () => {
    const { move, state, elapse, changeHere, scheduled } = world();
    move.expectChange();
    await elapse(40);
    expect(scheduled()).toBe(0);
    changeHere();
    await elapse(12);
    expect(state.steps).toEqual([]);

    state.transfer!.state = "preparing";
    move.expectChange();
    await elapse(3);
    expect(scheduled()).toBe(1);
    state.transfer!.state = "cancelled";
    await elapse(2);
    expect(scheduled()).toBe(0);
    expect(state.record).toBeNull();
    expect(move.notice()).toBeNull();

    state.unreachable = true;
    move.expectChange();
    await elapse(5);
    expect(scheduled()).toBe(1);
    await elapse(40);
    expect(scheduled()).toBe(0);
  });

  it("never goes on looking for another account", async () => {
    const { move, state, elapse, changeHere, scheduled } = world();
    move.expectChange();
    const release = await move.suspend();
    expect(scheduled()).toBe(0);
    state.account = { issuer: "https://account.example", subject: "acct_other" };
    release();
    await elapse(12);
    expect(scheduled()).toBe(0);
    // Signed in as somebody else without a sign-out seen here: the armed look ends by itself.
    state.account = { issuer: "https://account.example", subject: "acct_tim" };
    move.expectChange();
    state.account = { issuer: "https://account.example", subject: "acct_other" };
    changeHere();
    await elapse(12);
    expect(scheduled()).toBe(0);
    expect(state.steps).toEqual([]);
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

  it("tells the power listener when a move is suspended, released or signed out", async () => {
    const { move, state, changeHere, listed } = world();
    const owner = state.account;
    let awake = false;
    move.subscribe(() => {
      awake = move.holdsUpdate;
    });
    changeHere();
    state.sourceAsleep = true;
    move.observe(listed());
    await move.nudge();
    expect(awake).toBe(true);
    const release = await move.suspend();
    const nested = await move.suspend();
    expect(awake).toBe(false);
    release();
    expect(awake).toBe(false);
    nested();
    expect(awake).toBe(true);
    const finish = await move.suspend();
    state.account = null;
    finish();
    await move.nudge();
    expect(awake).toBe(false);
    state.account = owner;
    move.signedIn();
    expect(awake).toBe(true);
    move.dispose();
    expect(awake).toBe(false);
  });

  it("keeps the Mac awake only for the account the move belongs to", async () => {
    const { move, state, changeHere, listed } = world();
    let awake = false;
    move.subscribe(() => {
      awake = move.holdsUpdate;
    });
    changeHere();
    state.sourceAsleep = true;
    move.observe(listed());
    await move.nudge();
    expect(awake).toBe(true);
    const owner = state.account;
    state.account = { issuer: "https://account.example", subject: "acct_other" };
    move.signedIn();
    expect(awake).toBe(false);
    state.account = owner;
    move.signedIn();
    expect(awake).toBe(true);
    state.account = null;
    move.observe(null);
    expect(awake).toBe(false);
  });

  it("goes on with a claimed move when its own account is back before it ended", async () => {
    const { move, state, settle, changeHere, listed } = world();
    changeHere();
    state.sourceAsleep = true;
    move.observe(listed());
    await settle(2);
    expect(state.record).toMatchObject({ step: "fetching", transferId: "dtr_change" });
    const tim = state.account;
    // Someone else signs in on this Mac, and has nothing here.
    const release = await move.suspend();
    state.account = { issuer: "https://account.example", subject: "acct_other" };
    release();
    move.observe(null);
    await settle(2);
    expect(state.record).toBeNull();
    expect(state.left).toHaveLength(1);
    // Its own account is back, and the transfer is still open: the same claimant goes on.
    state.account = tim;
    state.sourceAsleep = false;
    move.observe(listed());
    await settle(1);
    expect(state.left).toEqual([]);
    await settle();
    expect(state.claimants.size).toBe(1);
    expect(state.opened).toEqual([deploymentId]);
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

  it("takes a replacement immediately during backoff without retrying unchanged news", async () => {
    const { move, state, listed, changeHere, elapse, scheduled } = world();
    changeHere();
    state.sourceAsleep = true;
    move.observe(listed());
    await elapse(10);
    expect(scheduled()).toBe(1);
    const attempts = state.claims;
    move.observe(listed());
    await move.nudge();
    expect(state.claims).toBe(attempts);
    state.transfer = { ...state.transfer!, transferId: "dtr_next" };
    move.observe(listed());
    await move.nudge();
    expect(state.record?.transferId).toBe("dtr_next");
    expect(state.claims).toBe(attempts + 1);
    expect(scheduled()).toBe(1);
  });

  it("lets the Account finish a move without waiting out a retry", async () => {
    const { move, state, listed, changeHere, elapse, scheduled } = world();
    changeHere();
    state.hostCompletes = false;
    move.observe(listed());
    await move.nudge();
    state.unreachable = true;
    await elapse(10);
    expect(scheduled()).toBe(1);
    state.unreachable = false;
    state.activeHostInstanceId = state.record!.hostInstanceId;
    state.transfer = {
      ...state.transfer!,
      state: "completed",
      completedHostInstanceId: state.activeHostInstanceId,
    };
    move.observe(listed());
    await move.nudge();
    expect(state.opened).toEqual([deploymentId]);
    expect(scheduled()).toBe(0);
    expect(move.holdsUpdate).toBe(false);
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

  it("tries again while the old main computer is asleep, never taking the archive as refused", async () => {
    const { move, state, settle, changeHere, listed } = world();
    changeHere();
    state.sourceAsleep = true;
    move.observe(listed());
    await settle(5);
    expect(state.record).toMatchObject({ step: "fetching", refusedDownloads: 0 });
    expect(move.view()).toMatchObject({ step: "fetching", problem: "account" });
    expect(state.adopted).toEqual([]);
    expect(move.notice()).toBeNull();
    // It wakes: the same claimant claims once more and the download goes on.
    state.sourceAsleep = false;
    await settle();
    expect(state.claimants.size).toBe(1);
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
      expect(move.holdsUpdate).toBe(waitingOn !== "update");
      state.transfer!.state = "cancelled";
      move.observe(listed());
      await settle();
      expect(state.record).toBeNull();
      expect(move.view()).toBeNull();
      expect(move.notice()).toEqual({ kind: "move-stopped" });
      expect(move.holdsUpdate).toBe(false);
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
    // This one an update is what it waits for.
    expect(move.holdsUpdate).toBe(false);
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

describe("Opensteer going on here from what this Mac kept", () => {
  const kept = { hostInstanceId: createId("hostInstance"), movedAt: "2026-12-20T09:00:00.000Z" };
  const gone = async () => {
    const opensteer = world();
    opensteer.state.kept = kept;
    opensteer.move.observe(opensteer.listed());
    await opensteer.settle();
    return opensteer;
  };

  it("offers it beside Start new, and goes on from a copy without a download", async () => {
    const { move, state, settle } = await gone();
    expect(move.startNewOffer()).toMatchObject({ deploymentId, keptFrom: kept.movedAt });
    expect(state.steps).toEqual([]);
    await move.reclaim(deploymentId);
    await settle();
    expect(state.asked).toEqual([`reclaim:${kept.hostInstanceId}`]);
    expect(state.adopted).toEqual([
      expect.objectContaining({
        transferId: "dtr_back",
        kept: kept.hostInstanceId,
        fromEpoch: 3,
        connectGeneration: 9,
      }),
    ]);
    // Another Host instance than the one kept, which stays as it is.
    expect(state.adopted[0]!.hostInstanceId).not.toBe(kept.hostInstanceId);
    expect(state.downloads).toEqual([]);
    expect(state.opened).toEqual([deploymentId]);
    expect(state.record).toBeNull();
  });

  it("offers nothing kept when Opensteer never moved away from here", async () => {
    const { move, listed, settle } = world();
    move.observe(listed());
    await settle();
    expect(move.startNewOffer()).not.toHaveProperty("keptFrom");
    await expect(move.reclaim(deploymentId)).rejects.toThrow("no Opensteer of its own");
  });

  it("goes on after a quit, and asks the Account as the same claimer after a lost answer", async () => {
    const { move, state, relaunch } = await gone();
    state.crashAfter = "claim";
    await expect(move.reclaim(deploymentId)).rejects.toThrow();
    expect(state.record).toBeNull();
    await move.reclaim(deploymentId);
    expect(state.claimants.size).toBe(1);
    const next = relaunch();
    await next.move.resume();
    await next.settle();
    expect(next.state.opened).toEqual([deploymentId]);
  });

  it("stops when the main computer answered after all, and leaves the Agent home here in place", async () => {
    const { move, state, settle } = await gone();
    state.hostCompletes = false;
    await move.reclaim(deploymentId);
    await settle(3);
    expect(state.steps).toContain("start");
    state.transfer!.state = "cancelled";
    await settle();
    expect(state.parked).toEqual([
      `${state.adopted[0]!.hostInstanceId} around the Agent home here`,
    ]);
    expect(move.notice()).toEqual({ kind: "move-stopped" });
    expect(state.opened).toEqual([]);
  });

  it("never turns into a Start new, which deletes, after the sign-in it waited for", async () => {
    const { move, state, settle } = await gone();
    state.notFresh = true;
    await expect(move.reclaim(deploymentId)).rejects.toMatchObject({ status: 403 });
    move.afterSignIn(deploymentId, true);
    state.notFresh = false;
    move.signedIn();
    await vi.waitFor(() => expect(state.asked).toEqual([`reclaim:${kept.hostInstanceId}`]));
    await settle();
    expect(state.asked).not.toContain("abandon");
    expect(state.startedNew).toEqual([]);
    expect(state.opened).toEqual([deploymentId]);
  });

  it("says when it can be asked again if the main computer answered during that sign-in", async () => {
    const { move, state } = await gone();
    state.leaseEndsAt = "2026-12-07T15:42:00.000Z";
    move.afterSignIn(deploymentId, true);
    move.signedIn();
    await vi.waitFor(() =>
      expect(move.notice()).toEqual({ kind: "go-on-later", until: state.leaseEndsAt }),
    );
    expect(state.record).toBeNull();
  });
});

describe("Start new here", () => {
  it("is offered once the main computer hasn't renewed its lease, and never during a Change", () => {
    const { move, state, changeHere, listed } = world();
    expect(move.startNewOffer()).toBeNull();
    move.observe(listed());
    expect(move.startNewOffer()).toEqual({
      deploymentId,
      computerName: "Studio Mac",
      computerKind: "mac",
      lastSeenAt: "2026-12-01T10:00:00.000Z",
    });
    // Only asleep or away: its lease still runs.
    state.leaseEndsAt = "2026-12-07T15:42:00.000Z";
    move.observe(listed());
    expect(move.startNewOffer()).toBeNull();
    state.leaseEndsAt = null;
    changeHere();
    move.observe(listed());
    expect(move.startNewOffer()).toBeNull();
    // Another account's list says nothing to the account signed in now.
    state.transfer = null;
    move.observe(listed());
    state.account = { issuer: "https://account.example", subject: "acct_other" };
    expect(move.startNewOffer()).toBeNull();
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

describe("a Start new that waited for a sign-in", () => {
  /** The person chose Start new, the Account wanted a recent sign-in, and one began. */
  async function chooseNeedingSignIn() {
    const w = world();
    w.state.notFresh = true;
    await expect(w.move.startNew(deploymentId)).rejects.toMatchObject({
      code: "recent_sign_in_required",
    });
    w.move.afterSignIn(deploymentId);
    w.state.notFresh = false;
    return w;
  }

  it("starts new once the same account signed in again", async () => {
    const { move, state } = await chooseNeedingSignIn();
    move.signedIn();
    await vi.waitFor(() => expect(state.startedNew).toEqual([deploymentId]));
    expect(state.asked).toEqual(["abandon"]);
    expect(move.notice()).toBeNull();
  });

  it("says when Start new can go through when the old lease still runs", async () => {
    const { move, state } = await chooseNeedingSignIn();
    state.leaseEndsAt = "2026-12-07T15:42:00.000Z";
    move.signedIn();
    await vi.waitFor(() =>
      expect(move.notice()).toEqual({ kind: "start-new-later", until: "2026-12-07T15:42:00.000Z" }),
    );
    expect(state.asked).toEqual(["abandon"]);
  });

  it("does nothing when a different account signs in", async () => {
    const { move, state } = await chooseNeedingSignIn();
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
