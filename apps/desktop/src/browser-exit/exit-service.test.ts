import { describe, it, expect, vi, afterEach } from "vitest";
import fixtures from "./fixtures/v1.json" with { type: "json" };
import { parseHelperReply, type Operation } from "./helper.js";
import { BrowserExitService } from "./exit-service.js";

describe("home-exit helper v1", () => {
  it.each(fixtures.examples)("$name", ({ method, path, status, answer }) => {
    const op = (method === "GET" && path === "/v1/key" ? "show" : path.slice(4)) as Operation;
    const parse = () => parseHelperReply(op, status, answer);
    if (status === 200) expect(parse()).toHaveProperty("v", 1);
    else expect(parse).toThrow(answer.error);
  });
});
function setup() {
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
    approve = vi.fn(async () => true),
    unregister = vi.fn(async () => {}),
    save = vi.fn(async () => {});
  const service = new BrowserExitService({
    helper: helper as never,
    hold,
    approve,
    unregister,
    save,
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
    peerEndpoint: "203.0.113.9:51822",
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

it("keeps the approved owner across a lost key reply", async () => {
  const f = setup();
  f.service.connect("home", f.send);
  f.helper
    .mockResolvedValueOnce(fixtures.examples.find((e) => e.name === "status_idle_no_key")!.answer)
    // Even a transport error with the same text is not a verified refusal.
    .mockRejectedValueOnce(new Error("wrong_owner"));
  await f.service.control("home", enable);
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
    expect.objectContaining({ keyRemoved: true, notifyHome: true }),
  );
  f.helper.mockClear();
  await f.service.forget();
  expect(f.helper).not.toHaveBeenCalled();
  expect(f.unregister).toHaveBeenCalledTimes(2);
  expect(f.send).toHaveBeenLastCalledWith({ op: "revoked", revision: 1 });
  await f.service.close();
});
it("keeps a failed cleanup pending and does not unregister a helper that still owns a key", async () => {
  const f = setup();
  f.service.connect("home", f.send);
  await f.service.control("home", enable);
  f.helper.mockRejectedValueOnce(new Error("rollback failed"));
  await expect(f.service.forget()).rejects.toThrow("rollback failed");
  expect(f.save).toHaveBeenLastCalledWith(expect.objectContaining({ removing: true }));
  expect(f.unregister).not.toHaveBeenCalled();
  f.service.connect("home", f.send);
  await vi.waitFor(() => expect(f.send).toHaveBeenLastCalledWith({ op: "revoked", revision: 1 }));
  await f.service.close();
});
