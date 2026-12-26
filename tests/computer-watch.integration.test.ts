import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { RunToolScope } from "../apps/host/src/agents/run-tool-tokens.js";
import { computerUseActingWindowMs } from "../apps/host/src/computer-use/computer-use-service.js";
import {
  attachIntegrations,
  startFakeDesktop,
} from "../apps/host/src/runtime/computer-apps.test-support.js";
import {
  connectCallerMachine,
  createMachineAccessDatabase,
  dispatchCallerRun,
  startMachineAccessWireHost,
} from "../apps/host/src/runtime/machine-access-protocol.test-support.js";
import { prepareIntegrationsModule } from "../apps/runner/src/computer-apps/prepare.js";
import { taskAppWatch } from "../apps/web/src/components/workspace/task-app-watch.js";
import { WindowIdSchema } from "../packages/core/src/index.js";
import { HttpHostClient, type WebSocketClient } from "../packages/client/src/host/index.js";
import {
  ComputerUseHelperRequestSchema,
  type ComputerAppIdentity,
  type ComputerUseBridgeRequest,
} from "../packages/protocol/src/index.js";

const calendar = { bundleId: "com.apple.iCal", displayName: "Calendar", teamId: null };
const notes = { bundleId: "com.apple.Notes", displayName: "Notes", teamId: null };
const frame = { x: 0, y: 0, width: 800, height: 600 };

/** The one window an app of the scripted Mac has open. */
const windowOf = (app: ComputerAppIdentity) => ({
  ref: app.bundleId,
  windowId: WindowIdSchema.parse(
    `win_00000000-0000-4000-8000-00000000000${app.bundleId === notes.bundleId ? 1 : 2}`,
  ),
  title: app.displayName,
  frame,
});

function scriptedMac({ kind: _kind, ...frameRequest }: ComputerUseBridgeRequest) {
  const request = ComputerUseHelperRequestSchema.safeParse(frameRequest).data;
  switch (request?.method) {
    case "session.open":
      return { result: { sessionId: request.params.sessionId } };
    case "session.close":
      return { result: {} };
    case "session.observe": {
      const app = request.params.app.identity as ComputerAppIdentity;
      return {
        result: {
          observation: {
            app,
            capturedAt: new Date().toISOString(),
            elementCount: 1,
            focusChanged: false,
            geometry: { width: 800, height: 600 },
            snapshot: "seen",
            windows: [],
            blockedBy: [],
            alone: true,
            screenshot: null,
            tree: `[0] window "${app.displayName}"`,
            truncated: false,
            window: { ...windowOf(app), scale: 1 },
          },
        },
      };
    }
    case "session.act":
      return {
        result: { error: null, performed: request.params.actions.map(() => "Pressed Escape") },
      };
    default:
      return undefined;
  }
}

/*
 * Failure mode: a list of the computers arrives after a notice that is newer than it. Watch shows the
 * app an agent left for as long as it goes on in another, or an agent as acting that is long quiet.
 */
it("shows what the agent does now though an older list of the computers lands late", async ({
  onTestFinished,
}) => {
  const database = await createMachineAccessDatabase(process.env.OPENSTEER_TEST_DATABASE_URL!);
  onTestFinished(() => database.drop());
  const directory = await mkdtemp(path.join(tmpdir(), "computer-watch-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const host = await startMachineAccessWireHost(database.url, { manualRunner: true });
  onTestFinished(() => host.close());
  const desktop = await startFakeDesktop(scriptedMac, {
    computerUseVersion: 2,
    ownerViewVersion: 3,
  });
  onTestFinished(() => desktop.close());
  const prepared = await prepareIntegrationsModule({
    computerUseBridge: desktop,
    dataDirectory: directory,
    platform: "darwin",
  });
  if (!prepared?.computerUse) throw new Error("The scripted Mac offers no computer use");
  const caller = await connectCallerMachine(host, {
    name: "Home Mac",
    token: host.hostingRunnerEnrollmentToken,
    computerTool: 1,
    integrations: prepared.descriptor,
  });
  onTestFinished(() => caller.close());
  const module = await attachIntegrations(
    host.hostPort,
    caller.primary,
    prepared.providers,
    undefined,
    { computerUse: prepared.computerUse },
  );
  onTestFinished(() => module.close());
  const run = await dispatchCallerRun(host, caller, { key: "watch", title: "Plan the week" });
  const claims = JSON.parse(
    Buffer.from(run.toolsToken.split(".")[1]!, "base64url").toString(),
  ) as RunToolScope;

  const { computerUse } = host.runtime;
  const use = async (app: ComputerAppIdentity, operation: "observe" | "act") => {
    const target = { kind: "app" as const, app, access: "read-write" as const };
    const window = windowOf(app).ref;
    const lease = await computerUse.prepare(
      { runnerId: caller.runnerId, runnerName: "Home Mac", ownerUserId: host.ownerId },
      claims,
    );
    try {
      const sent =
        operation === "observe"
          ? await computerUse.sendWindowOperation(lease, target, "observe", {
              window,
              includeScreenshot: false,
            })
          : await computerUse.sendAct(
              lease,
              target,
              { window, snapshot: "seen", actions: [{ type: "key", keys: "Escape" }] },
              false,
            );
      const { error } = await sent.settle();
      if (error) throw error;
    } finally {
      computerUse.release(lease);
    }
  };

  /** Set while the next list of the computers is held back, once the Host has answered it. */
  let hold: { readonly answered: () => void; readonly until: Promise<void> } | undefined;
  const client = new HttpHostClient({
    baseUrl: host.origin,
    fetch: async (url, init) => {
      const response = await fetch(url, {
        ...init,
        headers: { ...Object.fromEntries(new Headers(init?.headers)), ...host.ownerHeaders },
      });
      const asked = new URL(String(url));
      const held =
        asked.pathname.endsWith("resources.detail.get") &&
        asked.searchParams.get("input")?.includes('"kind":"machine"')
          ? hold
          : undefined;
      if (held) {
        hold = undefined;
        held.answered();
        await held.until;
      }
      return response;
    },
    webSocketFactory: (url) =>
      new WebSocket(url, {
        headers: { cookie: host.ownerHeaders.cookie!, origin: host.origin.origin },
      }) as unknown as WebSocketClient,
  });
  onTestFinished(() => client.dispose());
  onTestFinished(client.watchPersonalResource("machine", () => undefined));
  await client.load();
  const watched = () =>
    taskAppWatch({
      hostConnected: true,
      machines: client.getSnapshot().machines,
      owner: { kind: "task", threadId: run.threadId },
    });

  const timers = vi.spyOn(globalThis, "setTimeout");
  await use(calendar, "observe");
  // The Host's own look, that much later, at whether the agent still acts. No test waits for it.
  const looksAgain = timers.mock.calls.filter(
    ([look, delay]) => delay === computerUseActingWindowMs && String(look).includes("actingTimer"),
  );
  timers.mockRestore();
  await use(notes, "observe");
  await vi.waitFor(() =>
    expect(watched()).toMatchObject({
      keys: ["com.apple.ical", "com.apple.notes"],
      lastUsed: "com.apple.notes",
    }),
  );

  /** Has the Host answer a list now, which lands only when the function it returns is called. */
  const lateList = async () => {
    const answered = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    hold = { answered: answered.resolve, until: released.promise };
    const reading = client.refresh({ resources: ["machine"] });
    await answered.promise;
    return async () => {
      released.resolve();
      await reading;
    };
  };
  const now = Date.now;
  let later = 0;
  vi.spyOn(Date, "now").mockImplementation(() => now() + later);

  // Both apps go quiet, and the Host answers a list that says so.
  later += computerUseActingWindowMs;
  const quietList = await lateList();
  await use(calendar, "act");
  await vi.waitFor(() => expect(watched()?.lastUsed).toBe("com.apple.ical"));
  await quietList();
  // The agent goes on in the same app, which is no change that would tell of it again.
  await use(calendar, "act");
  await vi.waitFor(() =>
    expect(watched()).toMatchObject({ lastUsed: "com.apple.ical", acting: true }),
  );

  // The other way round: the list says it acts, and it is quiet before that list lands.
  const actingList = await lateList();
  expect(watched()?.acting).toBe(true);
  later += computerUseActingWindowMs;
  expect(looksAgain).toHaveLength(1);
  looksAgain[0]![0]();
  await vi.waitFor(() => expect(watched()?.acting).toBe(false));
  await actingList();
  await vi.waitFor(() => expect(watched()?.acting).toBe(false));
});
