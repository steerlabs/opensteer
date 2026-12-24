import { RunnerAuxiliaryStreamIdSchema } from "@opensteer/protocol";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { testRpcData } from "../server/test-host-api-request.js";
import { connectComputerAppMachine, type TestAppProvider } from "./computer-apps.test-support.js";
import {
  createMachineAccessDatabase,
  resetMachineAccessDatabase,
  startMachineAccessWireHost,
} from "./machine-access-protocol.test-support.js";

const baseDatabaseUrl = process.env.OPENSTEER_TEST_DATABASE_URL;
const integration = baseDatabaseUrl ? describe : describe.skip;
const macApps: TestAppProvider = {
  definitionId: "macos-app",
  platforms: ["darwin"],
  inspect: async () => [
    { detail: null, operation: "computer_use", remedy: null, state: "ready" as const },
  ],
};

integration("a computer's integrations stream", () => {
  let database: Awaited<ReturnType<typeof createMachineAccessDatabase>> | undefined;
  beforeAll(async () => {
    database = await createMachineAccessDatabase(baseDatabaseUrl ?? "");
  }, 120_000);
  afterAll(async () => database?.drop(), 120_000);
  beforeEach(async () => resetMachineAccessDatabase(database!.url));

  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close().catch(() => undefined);
  }, 60_000);
  const start = async () => {
    const host = await startMachineAccessWireHost(database!.url, { remoteAccess: true });
    closers.unshift(() => host.close());
    return host;
  };

  it("keeps an older Mac connected and says it needs an update", async () => {
    const host = await start();
    const computer = await connectComputerAppMachine(host, macApps, {
      integrations: { platform: "darwin", protocolVersion: 5 },
    });
    closers.unshift(() => computer.close());
    await computer.heartbeat();
    const { machines } = await testRpcData(
      host.origin,
      "machines.list",
      {},
      { headers: host.ownerHeaders },
    );
    expect(machines.find(({ id }) => id === computer.runnerId)?.modules.integrations).toMatchObject(
      { readiness: "unavailable", detail: expect.stringContaining("Update Opensteer") },
    );
    await computer.heartbeat();
  });

  it("rejects out-of-sequence, malformed, and stale integration heartbeats", async () => {
    const host = await start();
    const computer = await connectComputerAppMachine(host, macApps);
    closers.unshift(() => computer.close());
    await expect(computer.rejectPreAuthenticationHeartbeat()).resolves.toMatchObject({
      code: 4002,
    });
    for (const [index, wrong] of [
      { sentAt: "not-a-date" },
      { sentAt: "2000-01-01T00:00:00.000Z" },
      { module: "browser" },
      {
        auxiliaryStreamId: RunnerAuxiliaryStreamIdSchema.parse(
          "rax_11111111-1111-4111-8111-111111111111",
        ),
      },
    ].entries()) {
      if (index) await computer.reconnectModule();
      await expect(computer.rejectHeartbeat(wrong)).resolves.toEqual({
        code: 4001,
        reason: "integrations stream transport-disconnected",
      });
    }
  });
});
