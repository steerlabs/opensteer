import { HostedAppIdSchema, HostedAppKeySchema } from "@opensteer/control-plane-protocol";
import { describe, expect, it, vi } from "vitest";
import {
  FlyMachinesHostedAppRuntime,
  HostedAppDeployError,
  type HostedAppDeployRuntimeInput,
} from "./fly-runtime.js";

const hostedAppId = HostedAppIdSchema.parse("had_11111111-1111-4111-8111-111111111111");
const appKey = HostedAppKeySchema.parse("abcdefghijklmnop12345678");
const appName = "os-app-abcdefghijklmnop12345678";
const goodImage = "registry.fly.io/os-app-abcdefghijklmnop12345678:abc123def456";
const brokenImage = "registry.fly.io/os-app-abcdefghijklmnop12345678:def789012345";

/**
 * A small Fly: machines keep a state and an image the way the Machines API does — an update of
 * a stopped machine leaves it stopped — and the app answers on its `.fly.dev` origin only while
 * its machine is started and its image is one that works.
 */
function fakeFly(
  options: {
    readonly works?: (image: string) => boolean | number;
    readonly warmTransitionPolls?: number;
  } = {},
) {
  const works = options.works ?? (() => true);
  const machines = new Map<
    string,
    {
      state: string;
      image: string;
      instanceId: string;
      mounts: unknown;
      pendingInstanceId?: string | undefined;
      pendingImage?: string | undefined;
      pendingPollsRemaining?: number | undefined;
    }
  >();
  let nextInstance = 0;
  let nextMachine = 0;
  const requests: Array<{ method: string; path: string; body: unknown; headers: Headers }> = [];
  let sharedIpAllocated = false;
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const method = init?.method ?? "GET";
    const bodyText = typeof init?.body === "string" ? init.body : undefined;
    const body = bodyText ? JSON.parse(bodyText) : undefined;
    const headers = new Headers(init?.headers);
    const path = `${url.pathname}${url.search}`;
    requests.push({ method, path: url.host.endsWith(".fly.dev") ? url.href : path, body, headers });

    if (url.host === `${appName}.fly.dev`) {
      const machine = [...machines.values()][0];
      if (!machine || machine.state !== "started") return new Response("", { status: 503 });
      const verdict = works(machine.image);
      const status = typeof verdict === "number" ? verdict : verdict ? 200 : 502;
      return new Response("", { status });
    }
    if (url.pathname === "/v1/apps" && method === "POST") return Response.json({}, { status: 201 });
    if (url.pathname === "/graphql") {
      const query = (body as { query?: string } | undefined)?.query ?? "";
      if (query.includes("allocateIpAddress")) {
        sharedIpAllocated = true;
        return Response.json({ data: { allocateIpAddress: { ipAddress: { id: "ip_1" } } } });
      }
      return Response.json({
        data: {
          app: {
            sharedIpAddress: sharedIpAllocated ? "66.241.124.1" : null,
            ipAddresses: { nodes: [] },
          },
        },
      });
    }
    if (url.pathname.endsWith("/volumes") && method === "POST") {
      return Response.json({ id: "vol_test_123" }, { status: 201 });
    }
    if (url.pathname.endsWith("/machines") && method === "POST") {
      const config = (body as { config: { image: string; mounts?: unknown } }).config;
      const id = nextMachine === 0 ? "mach_test_456" : `mach_test_${456 + nextMachine}`;
      nextMachine += 1;
      const instanceId = `inst_${++nextInstance}`;
      machines.set(id, {
        state: "started",
        image: config.image,
        instanceId,
        mounts: config.mounts ?? null,
      });
      return Response.json({ id, instance_id: instanceId });
    }
    const machineMatch = /\/machines\/([^/]+)(\/start|\/events)?$/u.exec(url.pathname);
    if (machineMatch) {
      const machine = machines.get(machineMatch[1]!);
      if (!machine) return new Response("not found", { status: 404 });
      if (machineMatch[2] === "/start") {
        machine.state = "started";
        return Response.json({ ok: true });
      }
      if (machineMatch[2] === "/events") {
        return Response.json([{ timestamp: 1_700_000_000_000, source: "flyd", type: "start" }]);
      }
      if (method === "POST") {
        const config = (body as { config: { image: string; mounts?: unknown } }).config;
        const newInstanceId = `inst_${++nextInstance}`;
        machine.mounts = config.mounts ?? null;
        if (options.warmTransitionPolls && machine.state === "started") {
          // Simulate Fly's warm update: old instance stays "started" for N polls before replacing.
          machine.pendingInstanceId = newInstanceId;
          machine.pendingImage = config.image;
          machine.pendingPollsRemaining = options.warmTransitionPolls;
        } else {
          machine.image = config.image;
          machine.instanceId = newInstanceId;
        }
        return Response.json({ id: machineMatch[1], instance_id: newInstanceId });
      }
      if (machine.pendingPollsRemaining && machine.pendingPollsRemaining > 0) {
        machine.pendingPollsRemaining -= 1;
        if (machine.pendingPollsRemaining === 0 && machine.pendingInstanceId) {
          machine.instanceId = machine.pendingInstanceId;
          machine.image = machine.pendingImage!;
          machine.pendingInstanceId = undefined;
          machine.pendingImage = undefined;
        }
      }
      return Response.json({
        id: machineMatch[1],
        state: machine.state,
        instance_id: machine.instanceId,
      });
    }
    if (method === "DELETE") return new Response(null, { status: 202 });
    return new Response("unexpected", { status: 500 });
  });
  const runtime = new FlyMachinesHostedAppRuntime({
    apiToken: "fly_secret_token",
    orgSlug: "opensteer-apps",
    region: "iad",
    fetch,
    pollIntervalMs: 1,
    startTimeoutMs: 200,
    answerTimeoutMs: 200,
  });
  return { runtime, machines, requests };
}

function input(overrides: Partial<HostedAppDeployRuntimeInput> = {}): HostedAppDeployRuntimeInput {
  return {
    hostedAppId,
    appKey,
    imageRef: goodImage,
    startCommand: "python3 -B server.py",
    edgeSecret: "edge-secret-0123456789abcdef",
    env: { WEBHOOK_URL: "https://hook.example.test/v1/abc" },
    persistentData: true,
    existingRuntimeAppName: null,
    existingMachineId: null,
    existingVolumeId: null,
    rollback: null,
    ...overrides,
  };
}

const existing = {
  existingRuntimeAppName: appName,
  existingMachineId: "mach_test_456",
  existingVolumeId: "vol_test_123",
} as const;

describe("FlyMachinesHostedAppRuntime", () => {
  it("creates an isolated app, 1 GB /data volume and scale-to-zero machine, and returns once the app answers", async () => {
    const fly = fakeFly();
    const stages: string[] = [];
    const deployed = await fly.runtime.deploy(
      input({ onStage: async (stage) => void stages.push(stage) }),
    );

    expect(deployed).toEqual({
      runtimeAppName: appName,
      runtimeMachineId: "mach_test_456",
      runtimeVolumeId: "vol_test_123",
      upstreamUrl: `https://${appName}.fly.dev`,
    });
    expect(stages).toEqual(["checking"]);
    expect(fly.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /v1/apps",
      "POST /graphql",
      "POST /graphql",
      `POST /v1/apps/${appName}/volumes`,
      `POST /v1/apps/${appName}/machines`,
      `GET /v1/apps/${appName}/machines/mach_test_456`,
      `GET https://${appName}.fly.dev/`,
    ]);
    // The check goes through the app's own proxy, which only admits the edge secret.
    expect(fly.requests.at(-1)!.headers.get("x-opensteer-edge-auth")).toBe(
      "edge-secret-0123456789abcdef",
    );
    expect(
      fly.requests
        .filter((r) => !r.path.startsWith("https://"))
        .every((r) => r.headers.get("authorization") === "Bearer fly_secret_token"),
    ).toBe(true);

    const createMachineBody = fly.requests[4]!.body as {
      config: {
        env: Record<string, string>;
        guest: { cpu_kind: string; cpus: number; memory_mb: number };
        services: Array<Record<string, unknown>>;
        mounts: Array<{ volume: string; path: string }>;
      };
    };
    expect(createMachineBody.config.guest).toEqual({ cpu_kind: "shared", cpus: 1, memory_mb: 512 });
    expect(createMachineBody.config.services[0]).toMatchObject({
      internal_port: 8080,
      autostop: "stop",
      autostart: true,
      min_machines_running: 0,
    });
    expect(createMachineBody.config.mounts).toEqual([{ volume: "vol_test_123", path: "/data" }]);
    expect(createMachineBody.config.env).toMatchObject({
      WEBHOOK_URL: "https://hook.example.test/v1/abc",
      OPENSTEER_EDGE_SECRET: "edge-secret-0123456789abcdef",
      OPENSTEER_PUBLIC_PORT: "8080",
      OPENSTEER_APP_PORT: "49152",
    });

    const logs = await fly.runtime.getLogs({
      runtimeAppName: deployed.runtimeAppName,
      runtimeMachineId: deployed.runtimeMachineId,
    });
    expect(logs.logs).toContain("[flyd] start");

    await fly.runtime.destroy({
      runtimeAppName: deployed.runtimeAppName,
      runtimeMachineId: deployed.runtimeMachineId,
      runtimeVolumeId: deployed.runtimeVolumeId,
    });
    expect(fly.requests.at(-1)).toMatchObject({
      method: "DELETE",
      path: `/v1/apps/${appName}?force=true`,
    });
  });

  it("starts a machine that the update left stopped, as every idle app's machine is", async () => {
    const fly = fakeFly();
    await fly.runtime.deploy(input());
    // Fly stopped the idle machine; the update keeps it stopped.
    fly.machines.get("mach_test_456")!.state = "stopped";
    fly.requests.length = 0;

    await fly.runtime.deploy(
      input({ ...existing, rollback: { imageRef: goodImage, env: {}, persistentData: true } }),
    );

    expect(fly.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /v1/apps",
      "POST /graphql",
      `POST /v1/apps/${appName}/machines/mach_test_456`,
      `GET /v1/apps/${appName}/machines/mach_test_456`,
      `POST /v1/apps/${appName}/machines/mach_test_456/start`,
      `GET /v1/apps/${appName}/machines/mach_test_456`,
      `GET https://${appName}.fly.dev/`,
    ]);
    expect(fly.machines.get("mach_test_456")!.state).toBe("started");
  });

  it("puts the live image back when the new one does not answer", async () => {
    const fly = fakeFly({ works: (image) => image !== brokenImage });
    await fly.runtime.deploy(input());

    const failure = await fly.runtime
      .deploy(
        input({
          ...existing,
          imageRef: brokenImage,
          rollback: {
            imageRef: goodImage,
            env: { WEBHOOK_URL: "https://old.example.test" },
            persistentData: true,
          },
        }),
      )
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(HostedAppDeployError);
    expect(failure).toMatchObject({ stage: "checking", liveLost: false });
    expect((failure as Error).message).toContain("did not answer requests (HTTP 502)");
    expect(fly.machines.get("mach_test_456")!.image).toBe(goodImage);
    const rollbackBody = fly.requests.findLast(
      (r) => r.method === "POST" && r.path === `/v1/apps/${appName}/machines/mach_test_456`,
    )!.body as { config: { image: string; env: Record<string, string> } };
    expect(rollbackBody.config.image).toBe(goodImage);
    expect(rollbackBody.config.env.WEBHOOK_URL).toBe("https://old.example.test");
  });

  it("says the live copy is lost when it cannot be put back", async () => {
    const fly = fakeFly({ works: () => false });
    await fly.runtime.deploy(input()).catch(() => undefined);
    const lost = await fly.runtime
      .deploy(
        input({
          ...existing,
          imageRef: brokenImage,
          rollback: { imageRef: goodImage, env: {}, persistentData: true },
        }),
      )
      .catch((error: unknown) => error);
    expect(lost).toMatchObject({ stage: "checking", liveLost: true });
    expect((lost as Error).message).toContain("The previous version could not be restored");
  });

  it("fails at starting, with nothing to roll back, when the machine never starts", async () => {
    const fly = fakeFly();
    await fly.runtime.deploy(input());
    fly.machines.get("mach_test_456")!.state = "failed";

    const failure = await fly.runtime
      .deploy(input({ ...existing, rollback: null }))
      .catch((error: unknown) => error);
    expect(failure).toMatchObject({ stage: "starting", liveLost: false });
    expect((failure as Error).message).toBe("The cloud machine did not start (it is failed).");
  });

  it("waits for the new instance_id on a warm update so a broken image cannot pass against the old container", async () => {
    const fly = fakeFly({
      works: (image) => image !== brokenImage,
      warmTransitionPolls: 2,
    });
    await fly.runtime.deploy(input());

    const failure = await fly.runtime
      .deploy(
        input({
          ...existing,
          imageRef: brokenImage,
          rollback: { imageRef: goodImage, env: {}, persistentData: true },
        }),
      )
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(HostedAppDeployError);
    expect(failure).toMatchObject({ stage: "checking", liveLost: false });
    expect(fly.machines.get("mach_test_456")!.image).toBe(goodImage);
  });

  it("rejects HTTP 403 and HTTP 500 during readiness check", async () => {
    for (const status of [403, 500]) {
      const fly = fakeFly({ works: () => status });
      const failure = await fly.runtime.deploy(input()).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(HostedAppDeployError);
      expect(failure).toMatchObject({ stage: "checking", liveLost: false });
      expect((failure as Error).message).toContain(`HTTP ${status}`);
    }
  });

  it("omits /data mount when persistentData is turned off and recreates a 404-destroyed machine", async () => {
    const fly = fakeFly();
    await fly.runtime.deploy(input({ persistentData: true }));
    expect(fly.machines.get("mach_test_456")!.mounts).toEqual([
      { volume: "vol_test_123", path: "/data" },
    ]);

    await fly.runtime.deploy(
      input({
        ...existing,
        persistentData: false,
        rollback: { imageRef: goodImage, env: {}, persistentData: true },
      }),
    );
    expect(fly.machines.get("mach_test_456")!.mounts).toBeNull();

    // Machine externally destroyed: retry recreates instead of failing permanently with 404.
    fly.machines.delete("mach_test_456");
    const recreated = await fly.runtime.deploy(input({ ...existing, persistentData: true }));
    expect(recreated.runtimeMachineId).not.toBe("mach_test_456");
    expect(fly.machines.get(recreated.runtimeMachineId)?.state).toBe("started");
  });
});
