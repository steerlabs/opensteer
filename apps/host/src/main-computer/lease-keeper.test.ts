import { createHash, generateKeyPairSync, verify } from "node:crypto";
import {
  hostLeaseClockMarginMilliseconds,
  hostLeaseLifetimeMilliseconds,
  hostLeaseRenewIntervalMilliseconds,
} from "@opensteer/control-plane-protocol/main-computer";
import { DeploymentIdSchema, HostInstanceIdSchema } from "@opensteer/core";
import { mainComputerStanding, mainComputerStatus } from "@opensteer/database";
import {
  MainComputerTransferProofDocumentSchema,
  mainComputerTransferProofSigningBytes,
} from "@opensteer/control-plane-protocol/main-computer-completion";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountRequestError } from "../access/account-directory-client.js";
import { signHostDiscovery, signMainComputerTransferProof } from "../identity/host-keys.js";
import { MainComputerLeaseKeeper } from "./lease-keeper.js";
import { MainComputerAccountError } from "./main-computer-account-client.js";
import {
  FakeMainComputerAccount,
  ManualLeaseClock,
  MemoryMainComputerState,
} from "./main-computer.test-support.js";

const deploymentId = DeploymentIdSchema.parse("dep_01234567-89ab-4cde-8f01-23456789abcd");
const hostInstanceId = HostInstanceIdSchema.parse("hst_01234567-89ab-4cde-8f01-23456789abcd");
const completionToken = `otc_${"m".repeat(43)}`;

function makeProof() {
  const keys = generateKeyPairSync("ed25519");
  const authorityEnvelope = signHostDiscovery(keys, {
    canonicalOrigin: "http://127.0.0.1:4310",
    deploymentId,
    hostInstanceId,
    hostKey: { algorithm: "Ed25519" },
    deploymentShape: { kind: "personal" },
  });
  return { keys, authorityEnvelope };
}

function keeper(
  input: {
    readonly linked?: boolean;
    readonly state?: MemoryMainComputerState;
    readonly account?: FakeMainComputerAccount;
    readonly clock?: ManualLeaseClock;
    readonly kind?: "mac" | "cloud-computer";
    readonly fallbackName?: string;
    readonly beforeAiLease?: (lease: string | undefined) => Promise<void>;
  } = {},
) {
  const state = input.state ?? new MemoryMainComputerState();
  const account = input.account ?? new FakeMainComputerAccount();
  const clock = input.clock ?? new ManualLeaseClock();
  const events: string[] = [];
  const errors: unknown[] = [];
  const waiting: ({ readonly computerId: string; readonly name: string } | null)[] = [];
  const plansOff: (readonly string[])[] = [];
  const included: (string | undefined)[] = [];
  const proof = makeProof();
  const instance = new MainComputerLeaseKeeper({
    state,
    account,
    clock,
    deploymentId,
    hostInstanceId,
    kind: input.kind ?? "mac",
    fallbackName: () => input.fallbackName ?? "host.local",
    completionProof: (transfer) => ({
      authorityEnvelope: proof.authorityEnvelope,
      proof: signMainComputerTransferProof(proof.keys, {
        ...transfer,
        deploymentId,
        hostInstanceId,
        now: new Date(clock.wall()),
      }),
    }),
    completionIssuer: async () => "https://account.example",
    onTransferCompleted: () => events.push("transfer-completed"),
    // A completed move writes the account link along with the credential.
    linked: async () => state.credential !== null || (input.linked ?? true),
    onWorkMayStart: () => events.push("work-may-start"),
    onSuperseded: (epoch) =>
      events.push(`superseded:${epoch}:${state.row?.supersededEpoch ?? "not-recorded"}`),
    onWaitingCloudComputer: (computer) => waiting.push(computer),
    onAiPlansOff: (plans) => plansOff.push(plans),
    ...(input.beforeAiLease ? { beforeAiLease: input.beforeAiLease } : {}),
    onIncludedAi: (value) => included.push(value),
    onError: (error) => errors.push(error),
    bootTimeoutMs: 1_000,
  });
  /** Whether work may start now, as `homeWorkHeld` reads it. */
  const standing = async () => mainComputerStanding(await state.read(), new Date(clock.wall()));
  /** What the apps show. */
  const shown = () => mainComputerStatus(state.row)?.state;
  return {
    state,
    account,
    clock,
    events,
    errors,
    waiting,
    plansOff,
    included,
    keeper: instance,
    standing,
    shown,
    proof,
  };
}

/** Time passes with the computer awake: both clocks run, and the timers with them. */
async function pass(clock: ManualLeaseClock, ms: number) {
  for (let left = ms; left > 0; left -= 1_000) {
    const step = Math.min(left, 1_000);
    clock.advance(step);
    await vi.advanceTimersByTimeAsync(step);
  }
}

/** The computer sleeps: only the wall clock runs, and no timer does. */
function sleep(clock: ManualLeaseClock, ms: number) {
  clock.wallMs += ms;
}

/** The longest `AccountRetry` waits while the Account is out of reach. */
const unreachableRetryMs = 10_000;
/** The longest a wait takes to notice the clocks moved. */
const clockCheckMs = 5_000;

describe("MainComputerLeaseKeeper", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("tells the Account that only the lease holds a Cloud Computer's work, and when that changes", async () => {
    const mac = keeper();
    await mac.keeper.start();
    expect(mac.account.leases.at(-1)).not.toHaveProperty("workReady");
    mac.keeper.close();

    const state = new MemoryMainComputerState();
    await state.ensure();
    state.row!.restoreId = "5b0c4c1e-0000-4000-8000-000000000001";
    const cloud = keeper({ kind: "cloud-computer", state });
    await cloud.keeper.start();
    // Restored, its owner has not resumed work: it has its lease and says nothing more.
    expect(cloud.account.leases.at(-1)).not.toHaveProperty("workReady");
    // The owner resumes while a renewal is on its way: the next one follows within seconds.
    const lease = cloud.account.lease.bind(cloud.account);
    cloud.account.lease = async (request) => {
      state.row!.restoreId = null;
      return lease(request);
    };
    const asked = cloud.account.leases.length;
    await cloud.keeper.renewNow();
    await vi.advanceTimersByTimeAsync(clockCheckMs);
    expect(cloud.account.leases).toHaveLength(asked + 2);
    expect(cloud.account.leases.at(-1)).toMatchObject({ workReady: true });
    // Moving away again takes Agent home along from the Linux computer, which may be asleep.
    await state.seal({ transferId: "trf_1", at: new Date() });
    await cloud.keeper.renewNow();
    expect(cloud.account.leases.at(-1)).toMatchObject({ workReady: true });
    // A move that has only just arrived is not this Home's to work on before the Account says so.
    state.row!.sealedAt = null;
    state.row!.pendingCompletionTransferId = "trf_2";
    await cloud.keeper.renewNow();
    expect(cloud.account.leases.at(-1)).not.toHaveProperty("workReady");
    cloud.keeper.close();
  });

  it("names a computer with no name of its own by what it is, never as a main computer", async () => {
    for (const [kind, said] of [
      ["mac", "Computer"],
      ["cloud-computer", "Cloud Computer"],
    ] as const) {
      const state = new MemoryMainComputerState();
      state.name = null;
      const { account, keeper: lease } = keeper({ state, kind, fallbackName: " " });
      await lease.start();
      expect(account.leases.at(-1)?.mainComputer).toEqual({ kind, name: said });
      lease.close();
    }
  });

  it("renews at boot before work starts, counting from the send less the clock margin, and reports this computer", async () => {
    const { state, account, clock, keeper: lease, standing, events } = keeper();
    const sent = clock.wall();
    await lease.start();
    expect(await standing()).toBe("ok");
    expect(events).toEqual(["work-may-start"]);
    expect(account.leases).toEqual([
      {
        deploymentId,
        hostInstanceId,
        epoch: 1,
        // This start's own value, sent while it holds no generation.
        leaseStart: expect.stringMatching(/^[0-9a-f-]{36}$/u),
        mainComputer: { kind: "mac", name: "Tim's MacBook Pro" },
      },
    ]);
    expect(state.row?.leaseUntil?.getTime()).toBe(
      sent + 3_600_000 - hostLeaseClockMarginMilliseconds,
    );
    await pass(clock, hostLeaseRenewIntervalMilliseconds);
    // Renewed under the generation the Account issued for this start.
    expect(account.leases.map((request) => request.leaseGeneration)).toEqual([undefined, 1]);
    expect(account.leases[1]?.leaseStart).toBeUndefined();
    lease.close();
  });

  it("keeps the ordinary renewal interval while a prepared copy waits for the person", async () => {
    const { state, account, clock, keeper: lease } = keeper();
    await lease.start();
    await state.writeChange({
      step: "waiting",
      ahead: "copied",
      startedAt: new Date(clock.wall()).toISOString(),
    });
    await lease.renewNow();
    const asked = account.leases.length;
    await pass(clock, hostLeaseRenewIntervalMilliseconds);
    expect(account.leases.length - asked).toBe(1);
    lease.close();
  });

  it("learns within seconds that the other computer took over, and asks ever less while it doesn't", async () => {
    const { state, account, clock, events, keeper: lease } = keeper();
    await lease.start();
    await state.writeChange({ step: "waiting", startedAt: new Date(clock.wall()).toISOString() });
    await lease.renewNow();
    await pass(clock, 60_000);
    expect(account.leases.length).toBeGreaterThan(8);
    // The other computer sleeps: a day of waiting asks no more often than any other day.
    await pass(clock, 60 * 60_000);
    const asked = account.leases.length;
    await pass(clock, 10 * hostLeaseRenewIntervalMilliseconds);
    expect(account.leases.length - asked).toBe(10);
    // The files travelled for hours before: that makes this wait no longer.
    await state.writeChange({
      step: "waiting",
      startedAt: new Date(clock.wall() - 5 * 60 * 60_000).toISOString(),
      pausedSince: new Date(clock.wall()).toISOString(),
    });
    await lease.renewNow();
    account.supersededAt = 2;
    await pass(clock, 6_000);
    expect(events.at(-1)).toBe("superseded:2:2");
    lease.close();
  });

  it("is never held on a Home that was never signed in", async () => {
    const { state, account, keeper: lease, standing } = keeper({ linked: false });
    await lease.start();
    expect(state.row).toBeUndefined();
    expect(account.calls).toEqual([]);
    expect(await standing()).toBe("ok");
    lease.close();
  });

  it("never trusts a saved, unexpired lease at start: it waits while the Account is out of reach, and keeps asking", async () => {
    const clock = new ManualLeaseClock();
    const state = new MemoryMainComputerState();
    await state.ensure();
    state.row!.leaseUntil = new Date(clock.wall() + 50 * 60_000);
    state.row!.leaseRenewedAt = new Date(clock.wall() - 10 * 60_000);
    const account = new FakeMainComputerAccount();
    account.reachable = false;
    const { keeper: lease, standing, events } = keeper({ state, account, clock });
    await lease.start();
    expect(await standing()).toBe("waiting-to-confirm");
    expect(state.row!.leaseUntil).toBeNull();
    await pass(clock, 10 * 60_000);
    expect(account.calls.length).toBeGreaterThan(2);
    expect(await standing()).toBe("waiting-to-confirm");
    account.reachable = true;
    await pass(clock, unreachableRetryMs);
    expect(await standing()).toBe("ok");
    expect(events).toEqual(["work-may-start"]);
    lease.close();
  });

  it("works after one renewal at start when the Account is reachable, under a new generation", async () => {
    const state = new MemoryMainComputerState();
    const account = new FakeMainComputerAccount();
    const first = keeper({ state, account });
    await first.keeper.start();
    first.keeper.close();
    const again = keeper({ state, account });
    await again.keeper.start();
    expect(await again.standing()).toBe("ok");
    expect(account.leases.map((request) => request.leaseGeneration)).toEqual([
      undefined,
      undefined,
    ]);
    expect(account.generation).toBe(2);
    again.keeper.close();
  });

  it("never admits work from a database restored with an unexpired lease after Sign out, until the Account grants", async () => {
    const clock = new ManualLeaseClock();
    const state = new MemoryMainComputerState();
    const account = new FakeMainComputerAccount();
    const first = keeper({ state, account, clock });
    await first.keeper.start();
    // A local copy of the database taken now, while the lease runs.
    const copy = structuredClone(state.row!);
    await first.keeper.release();
    first.keeper.close();
    expect(account.signedOut).toBe(true);
    // The copy is put back, and the Account is out of reach.
    state.row = copy;
    account.reachable = false;
    const restored = keeper({ state, account, clock });
    await restored.keeper.start();
    expect(state.row.leaseUntil).toBeNull();
    expect(await restored.standing()).toBe("waiting-to-confirm");
    // Signed out still: the Account refuses, and nothing starts here.
    account.reachable = true;
    account.refusal = "main-computer-signed-out";
    await restored.keeper.renewNow();
    expect(await restored.standing()).toBe("waiting-to-confirm");
    restored.keeper.close();
  });

  it("waits at boot when the Account cannot be reached and no persisted lease is valid", async () => {
    const account = new FakeMainComputerAccount();
    account.reachable = false;
    const { keeper: lease, standing } = keeper({ account });
    await lease.start();
    expect(await standing()).toBe("waiting-to-confirm");
    lease.close();
  });

  it("ends the lease when the monotonic clock says so even if the wall clock was set back", async () => {
    const { state, account, clock, keeper: lease, standing } = keeper();
    await lease.start();
    account.reachable = false;
    // The wall clock goes back an hour while the lease runs on.
    clock.wallMs -= 3_600_000;
    await pass(clock, 3_600_000);
    expect(await standing()).toBe("waiting-to-confirm");
    expect(state.row?.leaseUntil).toBeNull();
    lease.close();
  });

  it("clears a lease the wall clock ran out, so a clock set back after a restart cannot revive it", async () => {
    const { state, account, clock, keeper: lease, standing } = keeper();
    const renewedAt = clock.wall();
    await lease.start();
    expect(state.row?.leaseUntil).not.toBeNull();
    account.reachable = false;
    sleep(clock, 2 * 3_600_000);
    await lease.renewNow();
    expect(state.row?.leaseUntil).toBeNull();
    lease.close();
    // Restarted with the clock set back to inside the old lease, the Account out of reach.
    clock.wallMs = renewedAt + 30 * 60_000;
    const again = keeper({ state, account, clock });
    await again.keeper.start();
    expect(await again.standing()).toBe("waiting-to-confirm");
    again.keeper.close();
    expect(await standing()).toBe("waiting-to-confirm");
  });

  it("clears its lease at once on an authenticated refusal that says it may not work", async () => {
    for (const refusal of ["main-computer-signed-out", "main-computer-epoch-moved"] as const) {
      const { state, account, clock, keeper: lease, standing } = keeper();
      await lease.start();
      expect(await standing()).toBe("ok");
      account.refusal = refusal;
      clock.advance(60_000);
      await lease.renewNow();
      // Not left to run out: ended durably, though its clock had most of an hour left.
      expect(state.row!.leaseUntil).toBeNull();
      expect(await standing()).toBe("waiting-to-confirm");
      await pass(clock, 10 * 60_000);
      expect(await standing()).toBe("waiting-to-confirm");
      lease.close();
    }
  });

  it("only waits on a refused credential or a server error, its lease running down", async () => {
    const { state, account, keeper: lease, standing } = keeper();
    await lease.start();
    const until = state.row!.leaseUntil;
    vi.spyOn(account, "lease").mockRejectedValueOnce(
      new MainComputerAccountError({ request: "Lease", status: 503, refusal: null }),
    );
    await lease.renewNow();
    expect(state.row!.leaseUntil).toEqual(until);
    expect(await standing()).toBe("ok");
    lease.close();
  });

  it("waits for the rest of the process when a copy of this computer started later took the lease, until started again", async () => {
    const clock = new ManualLeaseClock();
    const account = new FakeMainComputerAccount();
    const original = keeper({ account, clock });
    await original.keeper.start();
    expect(await original.standing()).toBe("ok");
    // A copy of this computer's disk starts: same Host, same credential, its own database.
    const copyState = new MemoryMainComputerState();
    copyState.row = structuredClone(original.state.row);
    const copy = keeper({ state: copyState, account, clock });
    await copy.keeper.start();
    expect(await copy.standing()).toBe("ok");
    expect(account.generation).toBe(2);
    // The original's next renewal is refused; it never asks for a fresh generation again.
    await pass(clock, hostLeaseRenewIntervalMilliseconds);
    expect(await original.standing()).toBe("waiting-to-confirm");
    expect(mainComputerStatus(original.state.row)).toMatchObject({
      state: "waiting-to-confirm",
      startedElsewhere: true,
    });
    const asked = account.leases.length;
    await pass(clock, 10 * hostLeaseRenewIntervalMilliseconds);
    // Only the copy renews meanwhile, always under its own generation; it never stops working.
    expect(account.leases.slice(asked).every((request) => request.leaseGeneration === 2)).toBe(
      true,
    );
    expect(account.generation).toBe(2);
    expect(await copy.standing()).toBe("ok");
    expect(await original.standing()).toBe("waiting-to-confirm");
    original.keeper.close();
    // Started again, the original takes the lease back, and now the copy waits.
    const restarted = keeper({ state: original.state, account, clock });
    await restarted.keeper.start();
    expect(await restarted.standing()).toBe("ok");
    expect(mainComputerStatus(restarted.state.row)).not.toHaveProperty("startedElsewhere");
    await copy.keeper.renewNow();
    expect(await copy.standing()).toBe("waiting-to-confirm");
    await pass(clock, 10 * hostLeaseRenewIntervalMilliseconds);
    expect(account.generation).toBe(3);
    expect(await copy.standing()).toBe("waiting-to-confirm");
    copy.keeper.close();
    restarted.keeper.close();
  });

  it("retries a first renewal whose answer was lost without a generation, and works under the one granted", async () => {
    const { account, clock, keeper: lease, standing } = keeper();
    vi.spyOn(account, "lease").mockImplementationOnce(async (request) => {
      await FakeMainComputerAccount.prototype.lease.call(account, request);
      throw new MainComputerAccountError({ request: "Lease", status: 503, refusal: null });
    });
    await lease.start();
    expect(await standing()).toBe("waiting-to-confirm");
    await pass(clock, 2_000);
    expect(await standing()).toBe("ok");
    // Known by its start, it is given the generation it already took.
    expect(account.leases[1]?.leaseStart).toBe(account.leases[0]?.leaseStart);
    expect(account.generation).toBe(1);
    await pass(clock, hostLeaseRenewIntervalMilliseconds);
    expect(account.leases.map((request) => request.leaseGeneration)).toEqual([
      undefined,
      undefined,
      1,
    ]);
    expect(await standing()).toBe("ok");
    lease.close();
  });

  it("renews with its still-current generation after hours out of reach", async () => {
    const { account, clock, keeper: lease, standing } = keeper();
    await lease.start();
    account.reachable = false;
    await pass(clock, 5 * 3_600_000);
    expect(await standing()).toBe("waiting-to-confirm");
    account.reachable = true;
    await pass(clock, unreachableRetryMs);
    expect(await standing()).toBe("ok");
    expect(account.leases.at(-1)?.leaseGeneration).toBe(1);
    expect(account.generation).toBe(1);
    lease.close();
  });

  it("records supersession durably before anything else and never renews again", async () => {
    const { state, account, clock, keeper: lease, standing, events } = keeper();
    await lease.start();
    account.supersededAt = 2;
    await lease.renewNow();
    expect(events.at(-1)).toBe("superseded:2:2");
    expect(await standing()).toBe("moved");
    expect(lease.superseded).toBe(true);
    const calls = account.calls.length;
    await pass(clock, 10 * hostLeaseRenewIntervalMilliseconds);
    expect(account.calls).toHaveLength(calls);
    lease.close();
    // Restarted: it stays moved and does not ask again.
    const again = keeper({ state, account });
    await again.keeper.start();
    expect(account.calls).toHaveLength(calls);
    expect(await again.standing()).toBe("moved");
    again.keeper.close();
  });

  it("completes a pending adopted move before work starts, stores the credential, deletes the pending record, and takes its lease by renewing", async () => {
    const state = new MemoryMainComputerState();
    state.deploymentEpoch = 2;
    await state.ensure();
    state.row!.pendingCompletionTransferId = "trf_move";
    state.row!.pendingCompletionToken = completionToken;
    const account = new FakeMainComputerAccount();
    account.epoch = 2;
    const {
      clock,
      keeper: lease,
      standing,
      events,
      proof,
    } = keeper({
      state,
      account,
      linked: false,
    });
    expect(await standing()).toBe("waiting-to-confirm");
    const sent = clock.wall();
    await lease.start();
    const document = MainComputerTransferProofDocumentSchema.parse({
      purpose: "opensteer-main-computer-transfer",
      transferId: "trf_move",
      deploymentId,
      fromEpoch: 1,
      hostInstanceId,
      completionTokenSha256: createHash("sha256").update(completionToken).digest("base64url"),
      issuedAt: new Date(sent).toISOString(),
      expiresAt: new Date(sent + 4 * 60_000).toISOString(),
    });
    expect(account.completions).toEqual([
      {
        transferId: "trf_move",
        request: {
          completionToken,
          authorityEnvelope: proof.authorityEnvelope,
          proof: { document, signature: expect.stringMatching(/^[A-Za-z0-9_-]{86}$/u) },
          mainComputer: { kind: "mac", name: "Tim's MacBook Pro" },
        },
      },
    ]);
    expect(
      verify(
        null,
        mainComputerTransferProofSigningBytes(document),
        proof.keys.publicKey,
        Buffer.from(account.completions[0]!.request.proof.signature, "base64url"),
      ),
    ).toBe(true);
    expect(state.credential).toBe("cred_trf_move");
    expect(state.row!.pendingCompletionTransferId).toBeNull();
    expect(state.row!.pendingCompletionToken).toBeNull();
    // The completion answer holds no lease; the renewal right after it does.
    expect(account.calls).toEqual(["transfer.complete", "lease"]);
    expect(account.leases).toEqual([expect.objectContaining({ epoch: 2 })]);
    expect(state.row!.leaseUntil?.getTime()).toBe(
      sent + 3_600_000 - hostLeaseClockMarginMilliseconds,
    );
    expect(await standing()).toBe("ok");
    expect(events).toEqual(["transfer-completed", "work-may-start"]);
    lease.close();
  });

  it("retries a pending completion when the Account is unreachable, keeping the Home waiting-to-confirm until it succeeds", async () => {
    const state = new MemoryMainComputerState();
    state.deploymentEpoch = 2;
    await state.ensure();
    state.row!.pendingCompletionTransferId = "trf_retry";
    state.row!.pendingCompletionToken = "tok_retry";
    const account = new FakeMainComputerAccount();
    account.epoch = 2;
    account.reachable = false;
    const { clock, keeper: lease, standing, events } = keeper({ state, account, linked: false });
    await lease.start();
    expect(await standing()).toBe("waiting-to-confirm");
    expect(state.row!.pendingCompletionTransferId).toBe("trf_retry");
    expect(events).toEqual([]);

    account.reachable = true;
    await pass(clock, 2_000);
    expect(await standing()).toBe("ok");
    expect(state.credential).toBe("cred_trf_retry");
    expect(state.row!.pendingCompletionTransferId).toBeNull();
    expect(events).toEqual(["transfer-completed", "work-may-start"]);
    lease.close();
  });

  it.each(["main-computer-epoch-moved", "main-computer-transfer-not-ready"] as const)(
    "reports moved and never starts work when the Account answers that another Host is pinned (%s)",
    async (reason) => {
      const state = new MemoryMainComputerState();
      state.deploymentEpoch = 2;
      await state.ensure();
      state.row!.pendingCompletionTransferId = "trf_cancelled";
      state.row!.pendingCompletionToken = "tok_cancelled";
      const account = new FakeMainComputerAccount();
      account.completeError = new MainComputerAccountError({
        request: "Transfer complete returned HTTP 409",
        status: 409,
        refusal: reason,
      });
      const { clock, keeper: lease, standing, events } = keeper({ state, account, linked: false });
      await lease.start();
      expect(await standing()).toBe("moved");
      expect(lease.superseded).toBe(true);
      expect(state.row!.pendingCompletionTransferId).toBeNull();
      expect(state.row!.pendingCompletionToken).toBeNull();
      expect(state.credential).toBeNull();
      expect(events).toEqual(["superseded:3:3"]);
      const calls = account.calls.length;
      await pass(clock, 10 * hostLeaseRenewIntervalMilliseconds);
      expect(account.calls).toHaveLength(calls);
      lease.close();
    },
  );

  it("says the clock is wrong while the Account refuses its completion for its time, then clears it", async () => {
    const state = new MemoryMainComputerState();
    state.deploymentEpoch = 2;
    await state.ensure();
    state.row!.pendingCompletionTransferId = "trf_clock";
    state.row!.pendingCompletionToken = "tok_clock";
    const account = new FakeMainComputerAccount();
    account.epoch = 2;
    account.completeError = new MainComputerAccountError({
      request: "Transfer complete returned HTTP 409",
      status: 409,
      refusal: "main-computer-clock-wrong",
    });
    const { clock, keeper: lease, standing } = keeper({ state, account, linked: false });
    await lease.start();
    expect(lease.superseded).toBe(false);
    expect(await standing()).toBe("waiting-to-confirm");
    expect(mainComputerStatus(state.row)).toMatchObject({
      state: "waiting-to-confirm",
      clockWrong: true,
    });
    account.completeError = null;
    await pass(clock, 2_000);
    expect(await standing()).toBe("ok");
    expect(state.row!.clockWrongAt).toBeNull();
    lease.close();
  });

  it.each([
    ["an unexplained conflict", 409, null],
    ["a proof refused (a clock problem)", 403, null],
    ["an unknown token", 404, null],
    ["a refused request", 400, null],
  ] as const)(
    "waits and retries a pending completion refused with %s, never finishing",
    async (_label, status, reason) => {
      const state = new MemoryMainComputerState();
      state.deploymentEpoch = 2;
      await state.ensure();
      state.row!.pendingCompletionTransferId = "trf_wait";
      state.row!.pendingCompletionToken = "tok_wait";
      const account = new FakeMainComputerAccount();
      account.epoch = 2;
      account.completeError = new MainComputerAccountError({
        request: `Transfer complete returned HTTP ${status}`,
        status,
        refusal: reason,
      });
      const { clock, keeper: lease, standing, events } = keeper({ state, account, linked: false });
      await lease.start();
      expect(lease.superseded).toBe(false);
      expect(await standing()).toBe("waiting-to-confirm");
      expect(state.row!.pendingCompletionTransferId).toBe("trf_wait");

      account.completeError = null;
      await pass(clock, 2_000);
      expect(await standing()).toBe("ok");
      expect(events).toEqual(["transfer-completed", "work-may-start"]);
      lease.close();
    },
  );

  it("releases the lease at the Account on sign-out, ends the local lease, and bounds the call", async () => {
    const { account, keeper: lease, standing } = keeper();
    await lease.start();
    expect(await standing()).toBe("ok");

    await lease.release({ timeoutMs: 3_000 });
    expect(account.releases).toEqual([
      {
        request: { deploymentId, hostInstanceId, epoch: 1, leaseGeneration: 1 },
        timeoutMs: 3_000,
      },
    ]);
    expect(await standing()).toBe("waiting-to-confirm");

    // Unreachable Account surfaces so callers treat it as best effort without crashing the keeper.
    account.reachable = false;
    await expect(lease.release({ timeoutMs: 2_000 })).rejects.toThrow(
      "Couldn't reach your Opensteer account",
    );
    lease.close();
  });

  it("ends the lease here before the release leaves, so a lost answer leaves nothing to reuse after Sign in", async () => {
    const { state, account, clock, keeper: lease, standing } = keeper();
    await lease.start();
    expect(await standing()).toBe("ok");
    // The Account commits the release, but its answer never arrives.
    let heldWhenSent: Date | null | undefined;
    vi.spyOn(account, "releaseLease").mockImplementation(async () => {
      heldWhenSent = state.row?.leaseUntil;
      throw new Error("connection reset");
    });
    await expect(lease.release()).rejects.toThrow("connection reset");
    expect(heldWhenSent).toBeNull();
    expect(await standing()).toBe("waiting-to-confirm");
    // Released: this process asks no more.
    const calls = account.calls.length;
    await pass(clock, 2 * hostLeaseRenewIntervalMilliseconds);
    expect(account.calls).toHaveLength(calls);
    lease.close();

    // Signed in again while the Account refuses a lease (Opensteer moved on): it waits; no
    // remembered expiry lets work start.
    const refusing = new FakeMainComputerAccount();
    vi.spyOn(refusing, "lease").mockRejectedValue(
      new MainComputerAccountError({
        request: "Lease API returned HTTP 409",
        status: 409,
        refusal: "main-computer-epoch-moved",
      }),
    );
    const again = keeper({ state, account: refusing, clock });
    await again.keeper.start();
    expect(await again.standing()).toBe("waiting-to-confirm");
    again.keeper.close();
  });

  it("never records the answer to a renewal already in flight when Sign out released the lease", async () => {
    const { state, account, keeper: lease, standing } = keeper();
    await lease.start();
    let answer!: () => void;
    const original = account.lease.bind(account);
    vi.spyOn(account, "lease").mockImplementationOnce(
      (request) =>
        new Promise((resolve) => {
          answer = () => resolve(original(request));
        }),
    );
    const renewing = lease.renewNow();
    await vi.advanceTimersByTimeAsync(0);
    await lease.release();
    answer();
    await renewing;
    expect(state.row?.leaseUntil).toBeNull();
    expect(await standing()).toBe("waiting-to-confirm");
    // Its own generation went to the Account with both, so the Account fences that renewal too.
    expect(account.leases.at(-1)?.leaseGeneration).toBe(
      account.releases[0]?.request.leaseGeneration,
    );
    lease.close();
  });

  it("waits for a first renewal still in flight at Sign out, and releases the generation it was granted", async () => {
    const account = new FakeMainComputerAccount();
    let answer!: () => void;
    const original = account.lease.bind(account);
    vi.spyOn(account, "lease").mockImplementationOnce(
      (request) =>
        new Promise((resolve) => {
          answer = () => resolve(original(request));
        }),
    );
    const { state, keeper: lease, standing } = keeper({ account });
    await state.ensure();
    void lease.start();
    await vi.advanceTimersByTimeAsync(0);
    const releasing = lease.release();
    await vi.advanceTimersByTimeAsync(0);
    answer();
    await releasing;
    expect(account.releases.map(({ request }) => request.leaseGeneration)).toEqual([1]);
    expect(account.signedOut).toBe(true);
    expect(state.row?.leaseUntil).toBeNull();
    expect(await standing()).toBe("waiting-to-confirm");
    lease.close();
  });

  it("says with each lease answer which Cloud Computer is ready, or that none is", async () => {
    const { account, keeper: lease, waiting } = keeper();
    account.waitingCloudComputer = { computerId: "cc_bought", name: "Cloud Computer" };
    await lease.start();
    account.waitingCloudComputer = undefined;
    await lease.renewNow();
    expect(waiting).toEqual([{ computerId: "cc_bought", name: "Cloud Computer" }, null]);
    lease.close();
  });

  it("never reports an unrestricted lease on a failed restart, even after a second bad reply", async () => {
    const first = keeper({ kind: "cloud-computer" });
    first.account.includedAi = "key-only";
    await first.keeper.start();
    first.keeper.close();
    const { account, state, clock } = first;
    const again = keeper({ kind: "cloud-computer", state, account, clock });
    const unreadable = vi.spyOn(account, "lease");
    unreadable.mockRejectedValueOnce(new SyntaxError()).mockRejectedValueOnce(new SyntaxError());
    await again.keeper.start();
    expect(await again.standing()).toBe("waiting-to-confirm");
    await again.keeper.renewNow();
    expect(again.included).toEqual([]);
    expect(again.events).not.toContain("work-may-start");
    await again.keeper.renewNow();
    expect(again.included).toEqual(["key-only"]);
    expect(again.events).toContain("work-may-start");
    again.keeper.close();
  });

  it("keeps free models off when a guest lease expires, without keeping a grant", async () => {
    for (const policy of ["key-only", "test-only-grant"]) {
      const { account, keeper: lease, clock, included } = keeper({ kind: "cloud-computer" });
      account.includedAi = policy;
      await lease.start();
      expect(included.at(-1)).toBe(policy);
      account.reachable = false;
      sleep(clock, 2 * 3_600_000);
      await lease.renewNow();
      expect(included.at(-1)).toBe(policy === "key-only" ? "key-only" : "ended");
      lease.close();
    }
  });

  it("asks again after agreement, rotates the grant and never records it with lease state", async () => {
    const { account, keeper: lease, state, clock, included } = keeper({ kind: "cloud-computer" });
    account.includedAi = "waiting";
    await lease.start();
    account.includedAi = "test-only-grant";
    await pass(clock, 10_000);
    expect(included).toEqual(["waiting", "test-only-grant"]);
    expect(JSON.stringify(state.row)).not.toContain("test-only-grant");
    account.includedAi = undefined;
    await lease.renewNow();
    expect(included.at(-1)).toBeUndefined();
    lease.close();
  });

  it("passes the full included-AI lease to beforeAiLease and rolls it back when recording fails or expires", async () => {
    const trace: string[] = [];
    const prepared: (string | undefined)[] = [];
    const {
      account,
      state,
      clock,
      keeper: lease,
      included,
    } = keeper({
      kind: "cloud-computer",
      beforeAiLease: async (value) => {
        prepared.push(value);
        trace.push(`before:${value ?? "none"}`);
      },
    });
    const record = state.recordLeaseRenewed.bind(state);
    vi.spyOn(state, "recordLeaseRenewed").mockImplementation(async (input) => {
      trace.push("record");
      return record(input);
    });

    // 1. First boot where recording the lease throws: prepared grant is dropped immediately.
    account.includedAi = "test-only-grant";
    vi.spyOn(state, "recordLeaseRenewed").mockRejectedValueOnce(new Error("db down"));
    await lease.start();
    expect(prepared).toEqual(["test-only-grant"]);
    expect(included).toEqual(["ended"]);

    // 2. Recording returns undefined: prepared grant is dropped immediately.
    included.length = 0;
    vi.spyOn(state, "recordLeaseRenewed").mockResolvedValueOnce(undefined);
    await lease.renewNow();
    expect(included).toEqual(["ended"]);

    // 3. Lease runs out during recording (monotonic jump while wall clock stays behind): dropped.
    included.length = 0;
    vi.spyOn(state, "recordLeaseRenewed").mockImplementationOnce(async (input) => {
      clock.monotonicMs += 2 * 3_600_000;
      return record(input);
    });
    await lease.renewNow();
    expect(included.length).toBeGreaterThan(0);
    expect(included.every((value) => value === "ended")).toBe(true);
    expect(state.row?.leaseUntil).toBeNull();

    // 4. Clean renewal: beforeAiLease runs with the full lease before recordLeaseRenewed, onIncludedAi after.
    trace.length = 0;
    included.length = 0;
    await lease.renewNow();
    expect(trace).toEqual(["before:test-only-grant", "record"]);
    expect(included).toEqual(["test-only-grant"]);

    // 5. Account ends included AI and recording fails: ended state still takes effect.
    included.length = 0;
    account.includedAi = "ended";
    vi.spyOn(state, "recordLeaseRenewed").mockRejectedValueOnce(new Error("db down"));
    await lease.renewNow();
    expect(prepared.at(-1)).toBe("ended");
    expect(included).toEqual(["ended"]);

    // 6. Release while recording is in flight: prepared grant is rolled back, never committed.
    included.length = 0;
    account.includedAi = "test-only-grant";
    let releasing: Promise<void> | undefined;
    vi.spyOn(state, "recordLeaseRenewed").mockImplementationOnce(async (input) => {
      releasing = lease.release();
      await vi.advanceTimersByTimeAsync(0);
      return record(input);
    });
    await lease.renewNow();
    await releasing;
    expect(included.every((value) => value === "ended")).toBe(true);
    expect(included.length).toBeGreaterThan(0);
    lease.close();
  });

  it("never lets an expiring prior lease clobber a newer prepared grant while recording", async () => {
    const prepared: (string | undefined)[] = [];
    const {
      account,
      state,
      clock,
      keeper: lease,
      included,
    } = keeper({
      kind: "cloud-computer",
      beforeAiLease: async (value) => {
        prepared.push(value);
      },
    });
    account.includedAi = "grant-1";
    await lease.start();
    expect(included).toEqual(["grant-1"]);

    // Advance to just before the old lease expires, then let #watch() fire mid-recordLeaseRenewed.
    const lifetime = hostLeaseLifetimeMilliseconds - hostLeaseClockMarginMilliseconds;
    clock.advance(lifetime - 100);
    included.length = 0;
    account.includedAi = "grant-2";
    const record = state.recordLeaseRenewed.bind(state);
    let includedAfterCommit: (string | undefined)[] = [];
    vi.spyOn(state, "recordLeaseRenewed").mockImplementationOnce(async (input) => {
      await pass(clock, clockCheckMs);
      const row = await record(input);
      includedAfterCommit = [...included];
      return row;
    });
    await lease.renewNow();
    expect(prepared.at(-1)).toBe("grant-2");
    expect(includedAfterCommit).toEqual([]);
    expect(included).toEqual(["grant-2"]);

    // If the old lease expires mid-recording AND the new write then throws, rollback drops grant-3.
    clock.advance(lifetime - 100);
    included.length = 0;
    account.includedAi = "grant-3";
    vi.spyOn(state, "recordLeaseRenewed").mockImplementationOnce(async () => {
      await pass(clock, clockCheckMs);
      throw new Error("db down");
    });
    await lease.renewNow();
    expect(included).toEqual(["ended"]);
    lease.close();
  });

  it("keeps a still-valid grant across a transient write failure while leased, and drops it if the lease later expires", async () => {
    const {
      account,
      state,
      clock,
      keeper: lease,
      included,
    } = keeper({
      kind: "cloud-computer",
      beforeAiLease: async () => {},
    });
    account.includedAi = "grant-1";
    await lease.start();
    const lifetime = hostLeaseLifetimeMilliseconds - hostLeaseClockMarginMilliseconds;
    // 10 minutes left on the active lease.
    clock.advance(lifetime - 10 * 60_000);
    included.length = 0;
    account.includedAi = "grant-2";
    vi.spyOn(state, "recordLeaseRenewed").mockRejectedValueOnce(new Error("transient db error"));
    await lease.renewNow();
    expect(included).toEqual([]);

    // Once the remaining 10 minutes run out without a successful renewal, #watch drops the grant.
    account.reachable = false;
    await pass(clock, 10 * 60_000);
    expect(included).toEqual(["ended"]);
    lease.close();
  });

  it("keeps waiting status instead of reporting ended when lease recording fails for a waiting guest", async () => {
    const {
      account,
      state,
      keeper: lease,
      included,
    } = keeper({
      kind: "cloud-computer",
      beforeAiLease: async () => {},
    });
    account.includedAi = "waiting";
    vi.spyOn(state, "recordLeaseRenewed").mockRejectedValueOnce(new Error("db down"));
    await lease.start();
    expect(included).toEqual(["waiting"]);
    lease.close();
  });

  it("says with each lease answer which plans' sign-ins are off, and when none is any more", async () => {
    const { account, keeper: lease, plansOff } = keeper();
    account.aiPlansOff = ["claude"];
    await lease.start();
    account.aiPlansOff = undefined;
    await lease.renewNow();
    expect(plansOff).toEqual([["claude"], []]);
    lease.close();
  });

  it("waits, never finishing, when the Account refuses its credential with HTTP 401", async () => {
    const { state, account, keeper: lease, clock, standing, events } = keeper();
    await lease.start();
    expect(await standing()).toBe("ok");

    // A credential the Account has not recorded yet (a first claim), or no longer knows.
    const spy = vi.spyOn(account, "lease").mockRejectedValue(
      new MainComputerAccountError({
        request: "Lease API returned HTTP 401",
        status: 401,
        refusal: null,
      }),
    );
    await lease.renewNow();
    expect(lease.superseded).toBe(false);
    expect(state.row?.supersededEpoch).toBeNull();
    expect(events.some((event) => event.startsWith("superseded"))).toBe(false);
    // Its lease runs out and it waits; it keeps asking.
    await pass(clock, hostLeaseLifetimeMilliseconds);
    expect(await standing()).toBe("waiting-to-confirm");
    expect(spy.mock.calls.length).toBeGreaterThan(2);

    spy.mockRestore();
    await pass(clock, hostLeaseRenewIntervalMilliseconds);
    expect(await standing()).toBe("ok");
    lease.close();
  });

  it("keeps retrying on HTTP 409 (e.g. restore open) without marking itself superseded", async () => {
    const { state, account, keeper: lease, standing } = keeper();
    await lease.start();
    vi.spyOn(account, "lease").mockRejectedValueOnce(
      new AccountRequestError({ request: "Lease API returned HTTP 409", status: 409 }),
    );
    await lease.renewNow();
    expect(lease.superseded).toBe(false);
    expect(state.row?.supersededEpoch).toBeNull();
    expect(await standing()).toBe("ok");
    lease.close();
  });

  it("keeps a renewal that lands as the last lease runs out, and lets go what found it held", async () => {
    const { state, account, keeper: lease, clock, standing, events } = keeper();
    await lease.start();
    clock.advance(hostLeaseLifetimeMilliseconds - hostLeaseClockMarginMilliseconds - 50);
    const record = state.recordLeaseRenewed.bind(state);
    vi.spyOn(state, "recordLeaseRenewed").mockImplementationOnce(async (input) => {
      clock.advance(200);
      expect(await standing()).toBe("waiting-to-confirm");
      return record(input);
    });
    await lease.renewNow();
    expect(await standing()).toBe("ok");
    expect(events).toEqual(["work-may-start", "work-may-start"]);
    expect(account.leases).toHaveLength(2);
    lease.close();
  });

  it("carries on by itself after hours asleep, and never says it is paused when the Account answers", async () => {
    const { clock, keeper: lease, standing, shown, events } = keeper();
    await lease.start();
    await pass(clock, 60_000);
    sleep(clock, 8 * 3_600_000);
    // Held from the first moment awake, and work that looks now waits to be woken.
    expect(await standing()).toBe("waiting-to-confirm");
    const seen = new Set<unknown>();
    for (let waited = 0; waited < clockCheckMs; waited += 1_000) {
      await pass(clock, 1_000);
      seen.add(shown());
    }
    expect(await standing()).toBe("ok");
    expect(events).toEqual(["work-may-start", "work-may-start"]);
    expect([...seen]).toEqual(["ok"]);
    lease.close();
  });

  it("wakes before its network does: paused while it is out of reach, working seconds after it returns", async () => {
    const { account, clock, keeper: lease, standing, shown, events, errors } = keeper();
    await lease.start();
    // Asleep and offline, waking for a few seconds every quarter of an hour as a Mac does.
    account.reachable = false;
    for (let woken = 0; woken < 32; woken += 1) {
      sleep(clock, 15 * 60_000);
      await pass(clock, 8_000);
    }
    expect(shown()).toBe("waiting-to-confirm");
    // The person opens it; the network takes a minute and a half.
    sleep(clock, 60 * 60_000);
    await pass(clock, 90_000);
    expect(await standing()).toBe("waiting-to-confirm");
    expect(events).toEqual(["work-may-start"]);
    account.reachable = true;
    await pass(clock, unreachableRetryMs);
    expect(await standing()).toBe("ok");
    expect(shown()).toBe("ok");
    expect(events).toEqual(["work-may-start", "work-may-start"]);
    // One outage, reported once.
    expect(errors).toHaveLength(1);
    lease.close();
  });

  it("says it is paused only once the lease ran out and asking failed", async () => {
    const { state, account, clock, keeper: lease, standing, shown } = keeper();
    await lease.start();
    account.reachable = false;
    const lifetime = hostLeaseLifetimeMilliseconds - hostLeaseClockMarginMilliseconds;
    await pass(clock, lifetime - 1_000);
    expect(await standing()).toBe("ok");
    expect(shown()).toBe("ok");
    await pass(clock, 1_000);
    expect(state.row?.leaseUntil).toBeNull();
    await pass(clock, 2 * unreachableRetryMs);
    expect(shown()).toBe("waiting-to-confirm");
    lease.close();
  });

  it("is no pause when the first attempt after waking comes before the network", async () => {
    const { account, clock, keeper: lease, standing, shown, events } = keeper();
    await lease.start();
    // Its network went before it slept: that attempt still left it a lease.
    account.reachable = false;
    await lease.renewNow();
    sleep(clock, 8 * 3_600_000);
    await lease.renewNow();
    // Held, and asking again; the apps are not told of a pause that may last a second.
    expect(await standing()).toBe("waiting-to-confirm");
    expect(shown()).toBe("ok");
    account.reachable = true;
    await pass(clock, clockCheckMs);
    expect(shown()).toBe("ok");
    expect(await standing()).toBe("ok");
    expect(events).toEqual(["work-may-start", "work-may-start"]);
    lease.close();
  });

  it("ends a lease that runs out while the Account is being asked, with the wall clock set back", async () => {
    const { state, account, clock, keeper: lease, standing } = keeper();
    await lease.start();
    clock.wallMs -= 3_600_000;
    let fail!: (error: unknown) => void;
    vi.spyOn(account, "lease").mockImplementationOnce(
      () => new Promise((_resolve, reject) => (fail = reject)),
    );
    clock.advance(hostLeaseLifetimeMilliseconds - hostLeaseClockMarginMilliseconds - 1_000);
    const asking = lease.renewNow();
    await pass(clock, 6_000);
    // No answer yet, and the database's clock says the lease has an hour left.
    expect(state.row?.leaseUntil).toBeNull();
    expect(await standing()).toBe("waiting-to-confirm");
    fail(new Error("socket closed"));
    await asking;
    lease.close();
  });

  it("holds work for good once a clock said the lease ran out, whatever the clocks say next", async () => {
    const { state, account, clock, keeper: lease, standing } = keeper();
    await lease.start();
    account.reachable = false;
    sleep(clock, 2 * 3_600_000);
    await pass(clock, clockCheckMs);
    clock.wallMs -= 2 * 3_600_000;
    expect(await standing()).toBe("waiting-to-confirm");
    expect(state.row?.leaseUntil).toBeNull();
    lease.close();
  });

  it.each(["main-computer-signed-out", "main-computer-lease-ended"] as const)(
    "is paused by a final refusal (%s) even when recording it fails at first",
    async (refusal) => {
      const { state, account, clock, keeper: lease, standing, shown } = keeper();
      await lease.start();
      account.refusal = refusal;
      const failing = vi
        .spyOn(state, "recordPaused")
        .mockRejectedValue(new Error("database restarting"));
      await lease.renewNow();
      // The Account said so once; whether it can say it again does not matter.
      account.reachable = false;
      await pass(clock, 60_000);
      failing.mockRestore();
      await pass(clock, clockCheckMs);
      expect(await standing()).toBe("waiting-to-confirm");
      expect(shown()).toBe("waiting-to-confirm");
      // Final: it asks no more.
      const calls = account.calls.length;
      await pass(clock, 10 * hostLeaseRenewIntervalMilliseconds);
      expect(account.calls).toHaveLength(calls);
      lease.close();
    },
  );

  it("stays moved while the database cannot record it, and says so once it can", async () => {
    const { state, account, clock, keeper: lease, standing, events } = keeper();
    await lease.start();
    account.supersededAt = 2;
    const failing = vi
      .spyOn(state, "recordSuperseded")
      .mockRejectedValue(new Error("database restarting"));
    await lease.renewNow();
    account.reachable = false;
    await pass(clock, 60_000);
    expect(lease.superseded).toBe(true);
    expect(events).toEqual(["work-may-start"]);
    failing.mockRestore();
    await pass(clock, clockCheckMs);
    expect(await standing()).toBe("moved");
    expect(events).toEqual(["work-may-start", "superseded:2:2"]);
    lease.close();
  });

  it("ends a lease that ran out though the write fails and the clock is then set back", async () => {
    const { state, account, clock, keeper: lease, standing } = keeper();
    await lease.start();
    account.reachable = false;
    vi.spyOn(state, "endLease").mockRejectedValueOnce(new Error("database restarting"));
    sleep(clock, hostLeaseLifetimeMilliseconds - hostLeaseClockMarginMilliseconds);
    await vi.advanceTimersByTimeAsync(clockCheckMs);
    clock.wallMs -= 30_000;
    await pass(clock, clockCheckMs);
    expect(state.row?.leaseUntil).toBeNull();
    expect(await standing()).toBe("waiting-to-confirm");
    lease.close();
  });

  it("asks for no lease once it is stopped, so the next start keeps its own", async () => {
    const { state, account, clock, keeper: stopped } = keeper();
    const named = Promise.withResolvers<string>();
    vi.spyOn(state, "computerName").mockReturnValueOnce(named.promise);
    const starting = stopped.start();
    await vi.advanceTimersByTimeAsync(1_000);
    await starting;
    stopped.close();
    const next = keeper({ state, account, clock });
    await next.keeper.start();
    named.resolve("Mac");
    await pass(clock, hostLeaseRenewIntervalMilliseconds);
    expect(account.generation).toBe(1);
    expect(await next.standing()).toBe("ok");
    next.keeper.close();
  });

  it("asks for no lease when Sign out comes while a move completes", async () => {
    const state = new MemoryMainComputerState();
    state.deploymentEpoch = 2;
    await state.ensure();
    state.row!.pendingCompletionTransferId = "trf_move";
    state.row!.pendingCompletionToken = completionToken;
    const { account, keeper: lease, standing, events } = keeper({ state, linked: false });
    account.epoch = 2;
    const complete = account.completeTransfer.bind(account);
    const answered = Promise.withResolvers<void>();
    vi.spyOn(account, "completeTransfer").mockImplementationOnce(async (...request) => {
      await answered.promise;
      return complete(...request);
    });
    const starting = lease.start();
    await vi.advanceTimersByTimeAsync(1_000);
    await starting;
    const releasing = lease.release();
    answered.resolve();
    await releasing;
    expect(account.calls).toEqual(["transfer.complete"]);
    expect(events).toEqual(["transfer-completed"]);
    expect(await standing()).toBe("waiting-to-confirm");
    lease.close();
  });

  it("holds a signed-in Home before it starts, however long the database takes", async () => {
    const { state, keeper: lease, standing } = keeper();
    const ensure = state.ensure.bind(state);
    let write!: () => void;
    const written = new Promise<void>((resolve) => (write = resolve));
    vi.spyOn(state, "ensure").mockImplementationOnce(async () => {
      await written;
      await ensure();
    });
    let started = false;
    const starting = lease.start().then(() => (started = true));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(started).toBe(false);
    write();
    await starting;
    expect(state.row).toBeDefined();
    expect(await standing()).toBe("ok");
    lease.close();
  });

  it("lets nothing go for a lease that ran out while it was recorded, and asks again", async () => {
    const { state, clock, keeper: lease, standing, events } = keeper();
    const record = state.recordLeaseRenewed.bind(state);
    vi.spyOn(state, "recordLeaseRenewed").mockImplementationOnce(async (input) => {
      sleep(clock, 2 * 3_600_000);
      return record(input);
    });
    await lease.start();
    expect(events).toEqual([]);
    expect(await standing()).toBe("waiting-to-confirm");
    await pass(clock, 2_000);
    expect(events).toEqual(["work-may-start"]);
    expect(await standing()).toBe("ok");
    lease.close();
  });

  it("lets nothing go under a lease while the Home is sealed for its move", async () => {
    const { state, keeper: lease, standing, events } = keeper();
    await state.ensure();
    await state.seal({ transferId: "dtr_1", at: new Date() });
    await lease.start();
    expect(state.row?.leaseUntil).not.toBeNull();
    expect(events).toEqual([]);
    expect(await standing()).not.toBe("ok");
    lease.close();
  });

  it("lets nothing go for a lease that Sign out released while it was recorded", async () => {
    const { state, keeper: lease, standing, events } = keeper();
    const record = state.recordLeaseRenewed.bind(state);
    let releasing: Promise<void> | undefined;
    vi.spyOn(state, "recordLeaseRenewed").mockImplementationOnce(async (input) => {
      releasing = lease.release();
      await vi.advanceTimersByTimeAsync(0);
      return record(input);
    });
    await lease.start();
    await releasing;
    expect(events).toEqual([]);
    expect(await standing()).toBe("waiting-to-confirm");
    lease.close();
  });

  it("never records a lease that ran out while its answer was on the way, and asks again", async () => {
    const { state, account, clock, keeper: lease, standing } = keeper();
    await lease.start();
    const answer = account.lease.bind(account);
    vi.spyOn(account, "lease").mockImplementationOnce(async (request) => {
      const granted = await answer(request);
      sleep(clock, 2 * 3_600_000);
      return granted;
    });
    await lease.renewNow();
    expect(await standing()).toBe("waiting-to-confirm");
    expect(state.row?.leaseUntil).toBeNull();
    await pass(clock, 2_000);
    expect(await standing()).toBe("ok");
    lease.close();
  });

  it("leaves an Account that answers with failures alone for longer each time", async () => {
    const { account, clock, keeper: lease } = keeper();
    await lease.start();
    const spy = vi
      .spyOn(account, "lease")
      .mockRejectedValue(
        new MainComputerAccountError({ request: "Lease", status: 503, refusal: null }),
      );
    await lease.renewNow();
    await pass(clock, 3_600_000);
    // A couple of dozen in that hour, not hundreds.
    expect(spy.mock.calls.length).toBeGreaterThan(10);
    expect(spy.mock.calls.length).toBeLessThan(40);
    lease.close();
  });
});
