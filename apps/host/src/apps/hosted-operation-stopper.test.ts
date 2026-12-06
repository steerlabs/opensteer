import { randomUUID } from "node:crypto";
import type {
  CancelHostedAppResponse,
  HostedAppOperationStatus,
} from "@opensteer/control-plane-protocol";
import type { HostedOperationOutcome } from "@opensteer/database";
import { describe, expect, it } from "vitest";
import { hostedOperationOutcome, stopHostedAttempt } from "./hosted-operation-stopper.js";

const pluginId = `app_${randomUUID()}`;
const operationId = randomUUID();
const attempt = { pluginId, operationId, sourceDigest: "a".repeat(64) };

function status(
  state: HostedAppOperationStatus["state"],
  overrides: Partial<HostedAppOperationStatus> = {},
): HostedAppOperationStatus {
  const terminal = state === "succeeded" || state === "failed" || state === "cancelled";
  return {
    operationId,
    state,
    terminal,
    live: false,
    kind: "server",
    sourceVersion: 2,
    sourceSha256: "a".repeat(64),
    cancelling: false,
    failure: state === "failed" ? { stage: "building", message: "Build failed" } : null,
    createdAt: "2026-12-01T00:00:00.000Z",
    finishedAt: terminal ? "2026-12-01T00:01:00.000Z" : null,
    ...overrides,
  };
}

const kept = { cancelled: false, removed: false, hostedApp: null };

function harness(
  cancel: () => Promise<CancelHostedAppResponse>,
  operation: () => Promise<HostedAppOperationStatus | null> = async () => null,
) {
  const settled: { pluginId: string; operationId: string; outcome: HostedOperationOutcome }[] = [];
  const cancels: unknown[] = [];
  const reads: unknown[] = [];
  const options = {
    client: {
      async cancel(appId: string, input?: { readonly operationId?: string }) {
        cancels.push([appId, input]);
        return cancel();
      },
      async operation(appId: string, named: string) {
        reads.push([appId, named]);
        return operation();
      },
    },
    async settle(input: (typeof settled)[number]) {
      settled.push(input);
      return true;
    },
  };
  return { options, settled, cancels, reads };
}

describe("hostedOperationOutcome", () => {
  it("settles only terminal status, and live only for the copy links serve", () => {
    expect(hostedOperationOutcome(null)).toBeNull();
    expect(hostedOperationOutcome(undefined)).toBeNull();
    for (const state of ["preparing", "queued", "building", "starting", "checking"] as const)
      expect(hostedOperationOutcome(status(state, { cancelling: true }))).toBeNull();
    expect(hostedOperationOutcome(status("succeeded", { live: true }))).toBe("live");
    expect(hostedOperationOutcome(status("succeeded", { live: false }))).toBe("cancelled");
    expect(hostedOperationOutcome(status("failed"))).toBe("failed");
    expect(hostedOperationOutcome(status("cancelled"))).toBe("cancelled");
  });
});

describe("stopHostedAttempt", () => {
  it("cancels exactly the named attempt and settles a fence for one that never arrived", async () => {
    const h = harness(async () => ({ ...kept, operation: status("cancelled") }));
    expect(await stopHostedAttempt(h.options, attempt)).toBe("ended");
    expect(h.cancels).toEqual([[pluginId, { operationId }]]);
    expect(h.reads).toEqual([]);
    expect(h.settled).toEqual([{ pluginId, operationId, outcome: "cancelled" }]);
  });

  it("keeps an attempt cancelling during build unknown until the service reports its end", async () => {
    let state: HostedAppOperationStatus = status("building", { cancelling: true });
    const h = harness(
      async () => ({ ...kept, cancelled: true, operation: state }),
      async () => state,
    );
    expect(await stopHostedAttempt(h.options, attempt)).toBe("unknown");
    expect(h.settled).toEqual([]);
    state = status("cancelled");
    expect(await stopHostedAttempt(h.options, attempt)).toBe("ended");
    expect(h.settled).toEqual([{ pluginId, operationId, outcome: "cancelled" }]);
  });

  it("settles an attempt that went live or failed before the cancel reached it", async () => {
    const live = harness(async () => ({ ...kept, operation: status("succeeded", { live: true }) }));
    expect(await stopHostedAttempt(live.options, attempt)).toBe("ended");
    expect(live.settled).toEqual([{ pluginId, operationId, outcome: "live" }]);

    const failed = harness(async () => ({ ...kept, operation: status("failed") }));
    expect(await stopHostedAttempt(failed.options, attempt)).toBe("ended");
    expect(failed.settled).toEqual([{ pluginId, operationId, outcome: "failed" }]);
  });

  it("leaves the attempt unknown when the service cannot be reached or has no answer", async () => {
    const down = harness(
      async () => {
        throw new Error("network");
      },
      async () => {
        throw new Error("network");
      },
    );
    expect(await stopHostedAttempt(down.options, attempt)).toBe("unknown");
    expect(down.settled).toEqual([]);

    const silent = harness(async () => ({ ...kept, operation: null }));
    expect(await stopHostedAttempt(silent.options, attempt)).toBe("unknown");
    expect(silent.reads).toEqual([[pluginId, operationId]]);
    expect(silent.settled).toEqual([]);
  });

  it("reads the exact status when the cancel fails and settles on what it reports", async () => {
    const h = harness(
      async () => {
        throw new Error("timeout");
      },
      async () => status("succeeded", { live: true }),
    );
    expect(await stopHostedAttempt(h.options, attempt)).toBe("ended");
    expect(h.settled).toEqual([{ pluginId, operationId, outcome: "live" }]);
  });

  it("ends an attempt whose plugin the service no longer records, since no deploy can land", async () => {
    const h = harness(async () => ({
      cancelled: false,
      removed: true,
      hostedApp: null,
      operation: null,
    }));
    expect(await stopHostedAttempt(h.options, attempt)).toBe("ended");
    expect(h.reads).toEqual([]);
    expect(h.settled).toEqual([{ pluginId, operationId, outcome: "cancelled" }]);
  });

  it("never swallows a failure to settle the Home's record", async () => {
    const h = harness(async () => ({
      cancelled: false,
      removed: true,
      hostedApp: null,
      operation: null,
    }));
    const options = {
      ...h.options,
      async settle() {
        throw new Error("database down");
      },
    };
    await expect(stopHostedAttempt(options, attempt)).rejects.toThrow("database down");
  });
});
