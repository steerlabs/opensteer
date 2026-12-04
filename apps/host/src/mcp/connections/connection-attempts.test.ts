import { describe, expect, it } from "vitest";
import { ConnectionAttemptLog, detectAttemptAgent } from "./connection-attempts.js";

describe("ConnectionAttemptLog", () => {
  it("records bounded attempts, collapses repeats within 10s, and expires after 15m", () => {
    let now = Date.parse("2026-12-04T10:00:00.000Z");
    const log = new ConnectionAttemptLog(() => now);

    log.record({
      address: "198.51.100.1",
      userAgent: "Claude-Code/2.1.0",
      route: "remote",
      reason: "no-credential",
    });
    now += 4_000;
    log.record({
      address: "198.51.100.1",
      userAgent: "Claude-Code/2.1.0",
      route: "remote",
      reason: "no-credential",
    });
    expect(log.list()).toHaveLength(1);
    expect(log.list()[0]).toMatchObject({
      at: "2026-12-04T10:00:04.000Z",
      route: "remote",
      reason: "no-credential",
      agent: "claude-code",
      signInStartedAt: null,
    });
    expect(JSON.stringify(log.list())).not.toContain("198.51.100.1");

    // Past 10s collapse window creates a distinct entry.
    now += 11_000;
    log.record({
      address: "198.51.100.1",
      userAgent: "Claude-Code/2.1.0",
      route: "remote",
      reason: "no-credential",
    });
    expect(log.list()).toHaveLength(2);

    // OAuth start marks the latest attempt from the same address.
    now += 2_000;
    log.signInStarted("198.51.100.1");
    expect(log.list()[0]?.signInStartedAt).toBe("2026-12-04T10:00:17.000Z");
    expect(log.list()[1]?.signInStartedAt).toBeNull();

    // Unknown UA produces null and never echoes raw text.
    log.record({
      address: "198.51.100.2",
      userAgent: "SecretInternalBot/9.9 (evil-prompt)",
      route: "local",
      reason: "other-credential",
    });
    expect(log.list()[0]).toMatchObject({ agent: null, reason: "other-credential" });
    expect(JSON.stringify(log.list())).not.toContain("SecretInternalBot");

    // Expires after 15 minutes.
    now += 15 * 60_000 + 1;
    expect(log.list()).toEqual([]);
  });

  it("enforces the 64-entry ring capacity and filters by since", () => {
    let now = Date.parse("2026-12-04T10:00:00.000Z");
    const log = new ConnectionAttemptLog(() => now);
    for (let i = 0; i < 80; i += 1) {
      now += 1_000;
      log.record({
        address: `198.51.100.${i}`,
        userAgent: undefined,
        route: "remote",
        reason: "no-credential",
      });
    }
    const all = log.list();
    expect(all).toHaveLength(64);
    const cutoff = new Date(now - 5_000);
    expect(log.list(cutoff)).toHaveLength(6);
  });

  it("detects known agents from allowlisted prefixes only", () => {
    expect(detectAttemptAgent("Cursor/0.49")).toBe("cursor");
    expect(detectAttemptAgent("opencode/1.2")).toBe("opencode");
    expect(detectAttemptAgent("CustomTool/1.0")).toBeNull();
    expect(detectAttemptAgent(undefined)).toBeNull();
  });

  it("moves collapsed repeats to the tail so pruning stays monotonic", () => {
    let now = Date.parse("2026-12-04T10:00:00.000Z");
    const log = new ConnectionAttemptLog(() => now);
    // Record A, then B, then repeat A within 10s so A becomes newer than B.
    log.record({
      address: "198.51.100.10",
      userAgent: "Cursor/0.50",
      route: "remote",
      reason: "no-credential",
    });
    now += 2_000;
    log.record({
      address: "198.51.100.11",
      userAgent: "Claude-Code/2.1.0",
      route: "remote",
      reason: "no-credential",
    });
    now += 3_000;
    log.record({
      address: "198.51.100.10",
      userAgent: "Cursor/0.50",
      route: "remote",
      reason: "no-credential",
    });
    // Within the 2-minute signIn window, signInStarted finds the collapsed entry at the tail.
    now += 5_000;
    log.signInStarted("198.51.100.10");
    expect(log.list()[0]).toMatchObject({
      agent: "cursor",
      at: "2026-12-04T10:00:05.000Z",
      signInStartedAt: "2026-12-04T10:00:10.000Z",
    });
    // Now advance past 15 minutes from B's timestamp (10:00:02) while keeping A (10:00:05) valid.
    now = Date.parse("2026-12-04T10:15:03.000Z");
    const remaining = log.list();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({
      agent: "cursor",
      at: "2026-12-04T10:00:05.000Z",
    });
  });
});
