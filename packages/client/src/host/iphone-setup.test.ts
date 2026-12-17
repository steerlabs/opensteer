import { expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import type {
  DesktopIphoneSetupBridge,
  DesktopIphoneSetupStatus,
} from "@opensteer/protocol/desktop";
import { HostClientRequestError } from "./client.js";
import { createIphoneSetupPort } from "./iphone-setup.js";

function fixture() {
  const status: DesktopIphoneSetupStatus = {
    setupId: crypto.randomUUID(),
    revision: 1,
    deploymentId: createId("deployment"),
    stage: "add",
    state: "working",
    reason: null,
    action: "none",
    candidates: [],
    phone: null,
    suggestedName: "Phone screen",
    attachCommand: {
      type: "iphone.screen.attach",
      idempotencyKey: crypto.randomUUID(),
      driverRunnerId: createId("runner"),
      target: { kind: "new", name: "Chosen name" },
    },
    target: null,
    deviceId: null,
    driverGeneration: null,
    wifiEnabled: false,
  };
  const platform = {
    begin: vi.fn(async () => status),
    choose: vi.fn(async () => status),
    wifi: vi.fn(async () => status),
    add: vi.fn(async () => status),
    help: vi.fn(async () => status),
    retry: vi.fn(async () => status),
    complete: vi.fn(async () => ({
      ...status,
      state: "waiting" as const,
      reason: "assignment-pending" as const,
    })),
    failed: vi.fn(
      async ({ reason }: { setupId: string; reason: DesktopIphoneSetupStatus["reason"] }) => ({
        ...status,
        state: "blocked" as const,
        reason,
      }),
    ),
    status: vi.fn(async () => status),
    cancel: vi.fn(async () => {}),
    subscribe: vi.fn(() => () => {}),
    wifiStatus: vi.fn(),
    configureWifi: vi.fn(),
    detach: vi.fn(),
    completeDetach: vi.fn(),
    pendingDetaches: vi.fn(),
  } satisfies DesktopIphoneSetupBridge;
  const result = { type: "iphone.screen.attach", deviceId: createId("device"), generation: 2 };
  return { platform, status, result };
}
it("adds, dispatches the prepared Host command once, then completes, deduplicating in-flight attaches", async () => {
  const f = fixture();
  const dispatched = Promise.withResolvers<unknown>();
  const dispatch = vi.fn(() => dispatched.promise);
  const port = createIphoneSetupPort(f.platform, dispatch);
  const first = port.attach({ setupId: f.status.setupId, name: "Chosen name" });
  const duplicate = port.attach({ setupId: f.status.setupId, name: "Chosen name" });
  expect(first).toBe(duplicate);
  // A new screen comes with agents' access, so the Home asks for presence once.
  await vi.waitFor(
    () =>
      expect(dispatch).toHaveBeenCalledWith({
        ...f.status.attachCommand,
        screen: { access: "read-write" },
      }),
    { timeout: 1000 },
  );
  expect(f.platform.complete).not.toHaveBeenCalled();
  dispatched.resolve(f.result);
  expect(await first).toMatchObject({ reason: "assignment-pending" });
  expect(f.platform.add).toHaveBeenCalledExactlyOnceWith({
    setupId: f.status.setupId,
    name: "Chosen name",
  });
  expect(dispatch).toHaveBeenCalledOnce();
  expect(f.platform.complete).toHaveBeenCalledExactlyOnceWith({
    setupId: f.status.setupId,
    result: f.result,
  });
});
it("reports dispatch failures and allows an idempotent retry", async () => {
  const f = fixture();
  const dispatch = vi
    .fn()
    .mockRejectedValueOnce(
      new HostClientRequestError({
        code: "internal",
        message: "No answer.",
        reason: "transport-unreachable",
        retryable: true,
        status: 0,
      }),
    )
    .mockResolvedValueOnce(f.result);
  const port = createIphoneSetupPort(f.platform, dispatch);
  expect(await port.attach({ setupId: f.status.setupId })).toMatchObject({
    reason: "host-offline",
  });
  expect(f.platform.failed).toHaveBeenCalledWith({
    setupId: f.status.setupId,
    reason: "host-offline",
  });
  expect(f.platform.complete).not.toHaveBeenCalled();
  await port.retry({ setupId: f.status.setupId });
  const sent = { ...f.status.attachCommand, screen: { access: "read-write" } };
  expect(dispatch.mock.calls.map(([command]) => command)).toEqual([sent, sent]);
  expect(f.platform.complete).toHaveBeenCalledOnce();
});
it("only restarts for a confirmed refusal, including a legacy Home's conflict", async () => {
  const f = fixture();
  const dispatch = vi
    .fn()
    .mockRejectedValueOnce(
      new HostClientRequestError({
        code: "conflict",
        reason: "different-phone",
        message: "Wrong phone.",
        status: 409,
      }),
    )
    .mockRejectedValueOnce(
      new HostClientRequestError({
        code: "conflict",
        message: "A different iPhone is connected. Plug in Duo.",
        status: 409,
      }),
    )
    .mockRejectedValueOnce(
      new HostClientRequestError({
        code: "internal",
        reason: "different-phone",
        message: "A different iPhone is connected.",
        status: 503,
      }),
    );
  const port = createIphoneSetupPort(f.platform, dispatch);
  const input = { setupId: f.status.setupId };
  expect((await port.attach(input)).reason).toBe("different-phone");
  expect((await port.attach(input)).reason).toBe("different-phone");
  expect((await port.attach(input)).reason).toBe("attach-failed");
});

it("calls a dispatch that failed for another reason a failed add, not an offline Host", async () => {
  const f = fixture();
  const port = createIphoneSetupPort(f.platform, vi.fn().mockRejectedValueOnce(new TypeError("x")));
  expect(await port.attach({ setupId: f.status.setupId })).toMatchObject({
    reason: "attach-failed",
  });
});
it("keeps a blocked add local without dispatching", async () => {
  const f = fixture();
  f.platform.add.mockResolvedValueOnce({
    ...f.status,
    state: "blocked",
    reason: "local-mapping-save-failed",
    attachCommand: null,
  });
  const dispatch = vi.fn();
  const port = createIphoneSetupPort(f.platform, dispatch);
  expect(await port.attach({ setupId: f.status.setupId })).toMatchObject({
    reason: "local-mapping-save-failed",
  });
  expect(dispatch).not.toHaveBeenCalled();
});

it("sets the screen up again with the access it already has", async () => {
  const f = fixture();
  const again = {
    ...f.status.attachCommand!,
    target: {
      kind: "existing" as const,
      deviceId: createId("device"),
      expectedGeneration: 1,
    },
  };
  f.platform.add.mockResolvedValueOnce({ ...f.status, attachCommand: again });
  const dispatch = vi.fn(async () => f.result);
  await createIphoneSetupPort(f.platform, dispatch).attach({ setupId: f.status.setupId });
  expect(dispatch).toHaveBeenCalledExactlyOnceWith(again);
});
