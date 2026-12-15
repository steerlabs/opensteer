import { ExecutionSelectionSchema } from "@opensteer/core";
import { afterEach, expect, it, vi } from "vitest";
import { clientScopeKey } from "../connections/connection-controller.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { wakeForTask, type TaskWake } from "./wake-for-task.js";

let host: MockHostClient;
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  host?.dispose();
});

async function fixture() {
  host = new MockHostClient({ latencyMs: 0 });
  await vi.waitFor(() => expect(host.connection.getSnapshot().phase).toBe("ready"));
  const main = () => host.getSnapshot().environments.find((e) => e.kind === "main")!;
  const account = () => host.getSnapshot().harnesses.find((h) => h.environmentId === main().id)!;
  const model = main().harnessCatalogs.find(
    (c) => c.harnessInstanceId === account().id && c.status === "ready",
  )!.models[0]!;
  const intent: TaskWake = {
    scope: clientScopeKey(host.connection.getSnapshot().scope)!,
    runnerId: main().runnerId!,
    mode: host.getSnapshot().executionPreferences.accessMode,
    runtimeRevision: account().runtimeRevision,
    selection: ExecutionSelectionSchema.parse({
      environmentId: main().id,
      harnessInstanceId: account().id,
      modelSelection: { modelId: model.modelId, providerId: model.providerId, options: {} },
    }),
  };
  const wake = vi
    .fn<(typeof host.rpc)["machines.wakeWorkspace"]>()
    .mockResolvedValue({ ok: true, data: {} });
  Object.defineProperty(host.rpc, "machines.wakeWorkspace", { configurable: true, value: wake });
  main().managedWorkspace = true;
  main().can = { executeTasks: false, wakeWorkspace: true };
  host.setEnvironmentConnected(main().id, false);
  const abort = new AbortController();
  const start = () => wakeForTask(host, intent, abort.signal);
  const connect = () => {
    main().can = { executeTasks: true };
    host.setEnvironmentConnected(main().id, true);
  };
  return { main, account, abort, start, connect, wake };
}

it("requires successful admission even if the computer comes back first", async () => {
  const { connect, wake, start } = await fixture();
  let stop!: () => void;
  wake.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        stop = () =>
          resolve({
            ok: false,
            error: {
              code: "conflict",
              reason: "workspace-stopped",
              message: "Stopped",
              retryable: false,
            },
          });
      }),
  );
  const result = start();
  connect();
  stop();
  await expect(result).resolves.toBe("stopped");
  expect(wake).toHaveBeenCalledTimes(1);
});

it("does not buy another wake after a concurrent start", async () => {
  const { connect, wake, start } = await fixture();
  connect();
  await expect(start()).resolves.toBe("ready");
  expect(wake).not.toHaveBeenCalled();
});

it("withdraws a send on cancellation or timeout even if the transport never answers", async () => {
  const { abort, connect, start, wake } = await fixture();
  vi.useFakeTimers();
  wake.mockImplementation(() => new Promise(() => {}));
  const expired = start();
  await vi.advanceTimersByTimeAsync(180_000);
  await expect(expired).resolves.toBe("timeout");
  const cancelled = start();
  abort.abort();
  connect();
  await expect(cancelled).resolves.toBe("changed");
  expect(wake).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  "runner",
  "revision",
  "approval",
  "account",
  "connection",
  "background",
  "login",
] as const)("abandons the original intent if %s changes before reconnect", async (which) => {
  const { main, account, start, connect, wake } = await fixture();
  const pending = start();
  const session = host.connection.getSnapshot();
  if (which === "runner") main().runnerId = null;
  if (which === "revision") account().runtimeRevision++;
  if (which === "approval") main().agentsStoppedSince = new Date().toISOString();
  if (which === "account") account().enabled = false;
  if (which === "connection")
    vi.spyOn(host.connection, "getSnapshot").mockReturnValue({
      ...session,
      readyRevision: session.readyRevision + 1,
    });
  if (which === "background")
    vi.spyOn(host.connection, "getSnapshot").mockReturnValue({
      ...session,
      visibility: "background",
    });
  if (which === "login")
    vi.spyOn(host.connection, "getSnapshot").mockReturnValue({ ...session, scope: null });
  connect();
  await expect(pending).resolves.toBe("changed");
  expect(wake).toHaveBeenCalledTimes(1);
});

it("refuses a stale account or a withdrawn request before contacting Account", async () => {
  const { start, abort, account, wake } = await fixture();
  account().runtimeRevision++;
  await expect(start()).resolves.toBe("changed");
  account().runtimeRevision--;
  abort.abort();
  await expect(start()).resolves.toBe("changed");
  expect(wake).not.toHaveBeenCalled();
});
