import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountUnreachable } from "./account-directory-client.js";
import { AccountRetry } from "./account-retry.js";
import { HostAuthorityPublisher } from "./host-authority-publisher.js";

describe("HostAuthorityPublisher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("settles ready only once the Account has accepted the identity", async () => {
    const publish = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("control plane unreachable"))
      .mockResolvedValue(undefined);
    const publisher = new HostAuthorityPublisher({
      onError: vi.fn(),
      publish,
      retry: new AccountRetry(() => 1_000),
    });
    let ready = false;
    void publisher.ready().then(() => {
      ready = true;
    });

    publisher.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(ready).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(ready).toBe(true);

    await publisher.close();
  });

  it("asks again soon while the Account is out of reach, reporting it once, and stops once accepted", async () => {
    const onError = vi.fn();
    let reachable = false;
    const publish = vi.fn(async () => {
      if (!reachable) throw new AccountUnreachable(new Error("offline"));
    });
    const publisher = new HostAuthorityPublisher({ onError, publish });

    publisher.start();
    await vi.advanceTimersByTimeAsync(8 * 60 * 60_000);
    expect(onError).toHaveBeenCalledTimes(1);

    // The network came back: accepted within seconds, however long it was away.
    reachable = true;
    const attempts = publish.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(publish).toHaveBeenCalledTimes(attempts + 1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(publish).toHaveBeenCalledTimes(attempts + 1);

    await publisher.close();
  });

  it("stops retrying once closed", async () => {
    const publish = vi.fn(async () => {
      throw new Error("control plane unreachable");
    });
    const publisher = new HostAuthorityPublisher({ onError: vi.fn(), publish });

    publisher.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenCalledTimes(1);

    await publisher.close();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("redacts the Host credential out of reported failures", async () => {
    const onError = vi.fn();
    const publisher = new HostAuthorityPublisher({
      onError,
      publish: async () => {
        throw new Error(`rejected Bearer osc_${"a".repeat(43)} for osc_${"b".repeat(43)}`);
      },
    });

    publisher.start();
    await vi.advanceTimersByTimeAsync(0);

    const reported: unknown = onError.mock.calls[0]?.[0];
    expect(reported).toBeInstanceOf(Error);
    const message = reported instanceof Error ? reported.message : "";
    expect(message).toBe("rejected Bearer [redacted] for [redacted]");
    expect(message).not.toMatch(/osc_/u);

    await publisher.close();
  });
});
