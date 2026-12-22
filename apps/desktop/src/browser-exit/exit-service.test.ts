import { describe, it, expect, vi, afterEach } from "vitest";
import fixtures from "./fixtures/v1.json" with { type: "json" };
import {
  HelperCleanupFailed,
  HelperOwnerConflict,
  parseHelperReply,
  type Operation,
} from "./helper.js";
import { BrowserExitService } from "./exit-service.js";

describe("home-exit helper v1", () => {
  it.each(fixtures.examples)("$name", ({ method, path, status, answer }) => {
    const op = (method === "GET" && path === "/v1/key" ? "show" : path.slice(4)) as Operation;
    const parse = () => parseHelperReply(op, status, answer);
    if (status === 200) expect(parse()).toHaveProperty("v", 1);
    else expect(parse).toThrow(answer.error);
  });
});
function setup(extra?: {
  serviceStatus?: () => Promise<"approved" | "pending" | "off" | "unknown">;
  expectedBinarySha256?: () => string | null;
  restartForUpdate?: () => Promise<boolean>;
  canEnable?: boolean;
}) {
  const helper = vi.fn(
    async (op: string) =>
      fixtures.examples.find(
        (e) =>
          e.name ===
          (
            {
              status: "status_idle_no_key",
              key: "key_create",
              target: "target_apply_direct",
              "key/remove": "key_remove",
              "target/remove": "target_remove",
              stop: "stop",
            } as Record<string, string>
          )[op],
      )!.answer,
  );
  const send = vi.fn(),
    hold = vi.fn(),
    approve = vi.fn(
      async (_homeName: string) =>
        true as boolean | "declined" | "installed" | "existing" | "cleanup_failed",
    ),
    unregister = vi.fn(async () => {}),
    save = vi.fn(async () => {});
  const service = new BrowserExitService({
    helper: helper as never,
    hold,
    approve,
    unregister,
    save,
    ...extra,
  });
  return { service, helper, send, hold, approve, unregister, save };
}
const enable = { op: "enable", requestId: crypto.randomUUID(), revision: 1 } as const;
afterEach(() => {
  vi.useRealTimers();
});
it("leaves an unconsenting Mac completely inert through connect, sleep and shutdown", async () => {
  vi.useFakeTimers();
  const f = setup();
  f.service.connect("home", f.send);
  await vi.advanceTimersByTimeAsync(120000);
  await f.service.disconnect("home");
  await f.service.close();
  for (const fn of [f.helper, f.send, f.hold, f.approve, f.unregister, f.save])
    expect(fn).not.toHaveBeenCalled();
});
it("asks locally before creating a key and cannot be driven by a second Home", async () => {
  const f = setup();
  f.service.connect("home", f.send);
  f.approve.mockResolvedValueOnce(false);
  await f.service.control("home", enable);
  expect(f.helper).not.toHaveBeenCalled();
  await f.service.control("home", enable);
  expect(f.send).toHaveBeenCalledWith(expect.objectContaining({ op: "enrol" }));
  f.service.connect("other", vi.fn());
  await f.service.control("other", enable);
  expect(f.approve).toHaveBeenCalledTimes(2);
  await f.service.control("home", { op: "remove", revision: 1 });
  expect(f.unregister).toHaveBeenCalledOnce();
  await f.service.close();
});

it("fences old and replayed targets, renews a live lease, and stops even if the account is unreachable", async () => {
  vi.useFakeTimers();
  const f = setup();
  f.service.connect("home", f.send);
  await f.service.control("home", enable);
  const status = fixtures.examples.find((e) => e.name === "status_tunnel_up")!.answer;
  f.helper.mockImplementation(async (op) =>
    op === "status"
      ? status
      : fixtures.examples.find(
          (e) =>
            e.name ===
            (
              {
                target: "target_renew_same_route",
                "target/remove": "target_remove",
                "key/remove": "key_remove",
                stop: "stop",
              } as Record<string, string>
            )[op],
        )!.answer,
  );
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.send).toHaveBeenCalledWith({ op: "beat", sequence: 1, revision: 1, up: true });
  const target = {
    active: true,
    browserId: "b",
    slot: 2,
    host: "h",
    peerPublicKey: Buffer.alloc(32, 2).toString("base64"),
    peerEndpoint: "93.184.216.34:51822",
    relayToken: null,
    relayTcpAddr: null,
    relayUdpAddr: null,
  } as const;
  const message = { op: "target", sequence: 1, revision: 1, target } as const;
  await f.service.control("home", { ...message, revision: 2 });
  expect(f.helper.mock.calls.some(([op]) => op === "target")).toBe(false);
  await vi.advanceTimersByTimeAsync(400);
  await f.service.control("home", message);
  await f.service.control("home", message);
  expect(f.helper.mock.calls.filter(([op]) => op === "target")).toHaveLength(1);
  expect(f.helper).toHaveBeenCalledWith(
    "target",
    expect.objectContaining({ leaseMs: 59600, ipv6Mode: "block" }),
  );
  expect(f.hold).toHaveBeenLastCalledWith(true);
  await f.service.disconnect("home");
  expect(f.hold).toHaveBeenLastCalledWith(false);
  expect(f.helper).toHaveBeenLastCalledWith("target/remove", {});
  await f.service.forget();
  f.service.connect("home", f.send);
  expect(f.send).toHaveBeenLastCalledWith({ op: "revoked", revision: 1 });
  f.send.mockClear();
  await vi.advanceTimersByTimeAsync(20000);
  expect(f.send).toHaveBeenCalledExactlyOnceWith({ op: "revoked", revision: 1 });
  await f.service.control("home", { op: "remove", revision: 1 });
  await vi.advanceTimersByTimeAsync(40000);
  expect(f.send).toHaveBeenCalledTimes(1);
  expect(f.save).toHaveBeenLastCalledWith(null);
  await f.service.close();
});

it.each(["key_create_second_owner_refused", "key_create_second_os_user_refused"])(
  "rolls back only a confirmed owner conflict (%s)",
  async (name) => {
    const f = setup();
    f.service.connect("home", f.send);
    const refusal = fixtures.examples.find((e) => e.name === name)!;
    f.helper
      .mockResolvedValueOnce(fixtures.examples.find((e) => e.name === "status_idle_no_key")!.answer)
      .mockImplementationOnce(async () => {
        parseHelperReply("key", refusal.status, refusal.answer);
        throw new Error("Expected a refusal");
      });
    await f.service.control("home", enable);
    expect(f.save).toHaveBeenLastCalledWith(null);
    expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ op: "declined" }));
    await f.service.close();
  },
);

it("keeps the approved owner across a lost key reply when rollback cannot reach the helper, while still unregistering", async () => {
  const f = setup();
  f.service.connect("home", f.send);
  f.helper
    .mockResolvedValueOnce(fixtures.examples.find((e) => e.name === "status_idle_no_key")!.answer)
    // Even a transport error with the same text is not a verified refusal.
    .mockRejectedValueOnce(new Error("wrong_owner"))
    // Helper stays unreachable during rollback key/remove.
    .mockRejectedValueOnce(new Error("helper_unavailable"));
  await f.service.control("home", enable);
  expect(f.unregister).toHaveBeenCalledOnce();
  expect(f.service.enabled).toBe(false);
  await f.service.control("home", enable);
  const keys = f.helper.mock.calls.filter(([op]) => op === "key");
  expect(keys).toHaveLength(2);
  expect(keys[0]).toEqual(keys[1]);
  expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ op: "enrol" }));
  await f.service.close();
});
it("finishes unregistering a stopped daemon without depending on a dead socket", async () => {
  const f = setup();
  f.service.connect("home", f.send);
  await f.service.control("home", enable);
  f.unregister.mockRejectedValueOnce(new Error("pending"));
  await expect(f.service.forget()).rejects.toThrow("pending");
  expect(f.save).toHaveBeenLastCalledWith(
    expect.objectContaining({ desired: "off", notifyHome: true, removedLocally: false }),
  );
  expect(f.service.removable).toBe(true);
  // Even if the daemon is now dead/stopped, forget finishes unregistering and notifies Home.
  f.helper.mockRejectedValue(new Error("helper_unavailable"));
  await f.service.forget();
  expect(f.unregister).toHaveBeenCalledTimes(2);
  expect(f.send).toHaveBeenLastCalledWith({ op: "revoked", revision: 1 });
  expect(f.service.removable).toBe(false);
  await f.service.close();
});
it("keeps a failed cleanup pending and does not unregister a helper that still owns a key", async () => {
  const f = setup();
  f.service.connect("home", f.send);
  await f.service.control("home", enable);
  f.helper.mockRejectedValueOnce(new HelperCleanupFailed("cleanup_failed"));
  await expect(f.service.forget()).rejects.toThrow("cleanup_failed");
  expect(f.save).toHaveBeenLastCalledWith(
    expect.objectContaining({ desired: "off", removedLocally: false }),
  );
  expect(f.service.removable).toBe(true);
  expect(f.unregister).not.toHaveBeenCalled();
  f.service.connect("home", f.send);
  await vi.waitFor(() => expect(f.send).toHaveBeenLastCalledWith({ op: "revoked", revision: 1 }));
  await f.service.close();
});

it("unregisters a newly approved daemon when first enrolment fails afterward", async () => {
  const f = setup();
  f.service.connect("home", f.send);
  f.approve.mockResolvedValueOnce("installed");
  f.helper.mockRejectedValueOnce(new Error("helper_unavailable"));
  await f.service.control("home", enable);
  expect(f.unregister).toHaveBeenCalledOnce();
  expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ op: "declined" }));
  expect(f.service.removable).toBe(false);
  await f.service.close();
});

it("turns off cleanly and notifies Home even when the helper is already stopped or switched off", async () => {
  const f = setup();
  f.service.connect("home", f.send);
  await f.service.control("home", enable);
  f.helper.mockRejectedValue(new Error("helper_unavailable"));
  await f.service.forget();
  expect(f.unregister).toHaveBeenCalledOnce();
  expect(f.send).toHaveBeenLastCalledWith({ op: "revoked", revision: 1 });
  expect(f.service.removable).toBe(false);
  await f.service.close();
});

it("clears daemon, key and binding when a Home is left or forgotten even while disconnected", async () => {
  const f = setup();
  f.service.connect("home", f.send);
  await f.service.control("home", enable);
  await f.service.disconnect("home");
  await f.service.removeForHome("other-home");
  expect(f.service.enabled).toBe(true);
  await f.service.removeForHome("home");
  expect(f.helper).toHaveBeenCalledWith("key/remove", {});
  expect(f.unregister).toHaveBeenCalledOnce();
  expect(f.save).toHaveBeenLastCalledWith(null);
  expect(f.service.enabled).toBe(false);
  expect(f.service.removable).toBe(false);
  await f.service.close();
});

it("restarts a stale running helper on reconcile when the bundled binary digest changed", async () => {
  const restartForUpdate = vi.fn(async () => true);
  const f = setup({
    expectedBinarySha256: () => "new-sha",
    restartForUpdate,
  });
  f.service.connect("home", f.send);
  await f.service.control("home", enable);
  f.helper.mockResolvedValueOnce({
    ...(fixtures.examples.find((e) => e.name === "status_tunnel_up")!.answer as Record<
      string,
      unknown
    >),
    binarySha256: "old-sha",
  } as never);
  await f.service.reconcile();
  expect(restartForUpdate).toHaveBeenCalledOnce();
  await f.service.close();
});

it("refuses enable from a paired Home without prompting and names the owner's own Home when prompting", async () => {
  const f = setup();
  const pairedSend = vi.fn();
  f.service.connect("paired-home", pairedSend, { owned: false, name: "Someone Else" });
  await f.service.control("paired-home", enable);
  expect(f.approve).not.toHaveBeenCalled();
  expect(pairedSend).toHaveBeenCalledExactlyOnceWith({
    op: "declined",
    requestId: enable.requestId,
  });

  f.service.connect("my-home", f.send, { owned: true, name: "My Cloud Computer" });
  await f.service.control("my-home", enable);
  expect(f.approve).toHaveBeenCalledExactlyOnceWith("My Cloud Computer");
  expect(f.send).toHaveBeenCalledWith(expect.objectContaining({ op: "enrol" }));
  await f.service.close();
});

it("never unregisters or stops another local user's helper on wrong_owner during off-reconciliation", async () => {
  const helper = vi.fn(async (op: string) => {
    if (op === "key/remove") throw new HelperOwnerConflict("wrong_owner");
    throw new Error("unexpected helper op: " + op);
  });
  const unregister = vi.fn(async () => {});
  const save = vi.fn(async () => {});
  const service = new BrowserExitService(
    {
      helper: helper as never,
      hold: vi.fn(),
      approve: vi.fn(async () => false),
      unregister,
      save,
    },
    { desired: "off", corrupt: true, removedLocally: false },
  );

  await service.reconcile();
  expect(helper).toHaveBeenCalledExactlyOnceWith("key/remove", {});
  expect(unregister).not.toHaveBeenCalled();
  expect(save).toHaveBeenLastCalledWith(null);
  expect(service.removable).toBe(false);
  await service.close();
});

it("rolls back a freshly installed service when the first key call times out", async () => {
  const f = setup();
  f.service.connect("home", f.send);
  f.approve.mockResolvedValueOnce("installed");
  f.helper
    .mockResolvedValueOnce(fixtures.examples.find((e) => e.name === "status_idle_no_key")!.answer)
    .mockRejectedValueOnce(new Error("helper_unavailable"));
  await f.service.control("home", enable);
  expect(f.unregister).toHaveBeenCalledOnce();
  expect(f.service.enabled).toBe(false);
  expect(f.service.removable).toBe(false);
  expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ op: "declined" }));
  await f.service.close();
});

it("notifies Home immediately with revoked even when helper key/remove fails with cleanup_failed", async () => {
  vi.useFakeTimers();
  const f = setup();
  f.service.connect("home", f.send);
  await f.service.control("home", enable);
  f.send.mockClear();
  f.helper.mockRejectedValueOnce(new HelperCleanupFailed("cleanup_failed"));
  await expect(f.service.forget()).rejects.toThrow("cleanup_failed");
  // Home must be told immediately and retried, while local cleanup stays pending.
  expect(f.send).toHaveBeenCalledExactlyOnceWith({ op: "revoked", revision: 1 });
  expect(f.unregister).not.toHaveBeenCalled();
  expect(f.service.removable).toBe(true);
  await vi.advanceTimersByTimeAsync(20000);
  expect(f.send).toHaveBeenCalledTimes(2);
  await f.service.close();
});

it("refuses set-up for a helper without binarySha256 and never restart-loops when a digest is absent", async () => {
  vi.useFakeTimers();
  const restartForUpdate = vi.fn(async () => true);
  const f = setup({
    expectedBinarySha256: () => "a".repeat(64),
    restartForUpdate,
  });
  f.service.connect("home", f.send);
  const statusWithoutDigest = {
    ...(fixtures.examples.find((e) => e.name === "status_idle_no_key")!.answer as Record<
      string,
      unknown
    >),
  };
  delete statusWithoutDigest.binarySha256;
  f.approve.mockResolvedValueOnce("installed");
  f.helper.mockResolvedValueOnce(statusWithoutDigest as never);
  await f.service.control("home", enable);
  expect(f.unregister).toHaveBeenCalledOnce();
  expect(f.service.enabled).toBe(false);
  expect(f.send).toHaveBeenLastCalledWith(expect.objectContaining({ op: "declined" }));

  // Even if an already-bound helper omits binarySha256 at runtime, it must NOT restart-loop.
  f.approve.mockResolvedValueOnce("installed");
  await f.service.control("home", enable);
  const upWithoutDigest = {
    ...(fixtures.examples.find((e) => e.name === "status_tunnel_up")!.answer as Record<
      string,
      unknown
    >),
  };
  delete upWithoutDigest.binarySha256;
  f.helper.mockResolvedValue(upWithoutDigest as never);
  await f.service.reconcile();
  await vi.advanceTimersByTimeAsync(1000);
  expect(restartForUpdate).not.toHaveBeenCalled();
  expect(f.send).toHaveBeenLastCalledWith({ op: "beat", sequence: 1, revision: 1, up: true });
  await f.service.close();
});
