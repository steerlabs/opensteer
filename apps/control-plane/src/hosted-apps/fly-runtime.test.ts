import { HostedAppIdSchema, HostedAppKeySchema } from "@opensteer/control-plane-protocol";
import { describe, expect, it, vi } from "vitest";
import { FlyMachinesHostedAppRuntime } from "./fly-runtime.js";

describe("FlyMachinesHostedAppRuntime", () => {
  it("creates an isolated Firecracker app, 1 GB /data volume, and scale-to-zero machine, then updates, stops, and destroys", async () => {
    const requests: Array<{ method: string; path: string; body: unknown; auth: string | null }> =
      [];
    let sharedIpAllocated = false;
    const mockFetch = vi.fn<typeof fetch>(async (input, init) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const bodyText = typeof init?.body === "string" ? init.body : undefined;
      const body = bodyText ? JSON.parse(bodyText) : undefined;
      const headers = new Headers(init?.headers);
      requests.push({
        method: init?.method ?? "GET",
        path: `${url.pathname}${url.search}`,
        body,
        auth: headers.get("authorization"),
      });

      if (url.pathname === "/v1/apps" && init?.method === "POST") {
        return new Response(JSON.stringify({ ok: true }), { status: 201 });
      }
      if (url.pathname === "/graphql" && init?.method === "POST") {
        const query = (body as { query?: string } | undefined)?.query ?? "";
        if (query.includes("ipAddresses")) {
          return new Response(
            JSON.stringify({
              data: {
                app: {
                  ipAddresses: {
                    nodes: sharedIpAllocated
                      ? [{ type: "shared_v4", address: "66.241.124.1" }]
                      : [],
                  },
                },
              },
            }),
            { status: 200 },
          );
        }
        if (query.includes("allocateIpAddress")) {
          sharedIpAllocated = true;
          return new Response(
            JSON.stringify({
              data: {
                allocateIpAddress: {
                  ipAddress: { id: "ip_1", address: "66.241.124.1", type: "shared_v4" },
                },
              },
            }),
            { status: 200 },
          );
        }
      }
      if (url.pathname.endsWith("/volumes") && init?.method === "POST") {
        return new Response(JSON.stringify({ id: "vol_test_123" }), { status: 201 });
      }
      if (url.pathname.endsWith("/machines") && init?.method === "POST") {
        return new Response(JSON.stringify({ id: "mach_test_456", instance_id: "inst_1" }), {
          status: 200,
        });
      }
      if (url.pathname.endsWith("/machines/mach_test_456") && init?.method === "POST") {
        return new Response(JSON.stringify({ id: "mach_test_456", instance_id: "inst_2" }), {
          status: 200,
        });
      }
      if (url.pathname.endsWith("/wait")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.pathname.endsWith("/stop")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.pathname.endsWith("/events")) {
        return new Response(
          JSON.stringify([
            { timestamp: 1_700_000_000_000, source: "flyd", type: "start", status: "started" },
          ]),
          { status: 200 },
        );
      }
      if (init?.method === "DELETE") {
        return new Response(null, { status: 202 });
      }
      return new Response("unexpected", { status: 500 });
    });

    const runtime = new FlyMachinesHostedAppRuntime({
      apiToken: "fly_secret_token",
      orgSlug: "opensteer-apps",
      region: "iad",
      fetch: mockFetch,
    });

    const hostedAppId = HostedAppIdSchema.parse("had_11111111-1111-4111-8111-111111111111");
    const appKey = HostedAppKeySchema.parse("abcdefghijklmnop12345678");

    const deployed = await runtime.deploy({
      hostedAppId,
      appKey,
      imageRef: "registry.fly.io/os-app-abcdefghijklmnop12345678:abc123def456",
      startCommand: "python3 -B server.py",
      edgeSecret: "edge-secret-0123456789abcdef",
      env: { WEBHOOK_URL: "https://hook.example.test/v1/abc" },
      persistentData: true,
      existingRuntimeAppName: null,
      existingMachineId: null,
      existingVolumeId: null,
    });

    expect(deployed).toEqual({
      runtimeAppName: "os-app-abcdefghijklmnop12345678",
      runtimeMachineId: "mach_test_456",
      runtimeVolumeId: "vol_test_123",
      upstreamUrl: "https://os-app-abcdefghijklmnop12345678.fly.dev",
    });

    // Verify Fly app creation, shared_v4 IP allocation, 1 GB volume, scale-to-zero Firecracker machine, and edge secret.
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /v1/apps",
      "POST /graphql",
      "POST /graphql",
      "POST /v1/apps/os-app-abcdefghijklmnop12345678/volumes",
      "POST /v1/apps/os-app-abcdefghijklmnop12345678/machines",
      "GET /v1/apps/os-app-abcdefghijklmnop12345678/machines/mach_test_456/wait?state=started&timeout=60&instance_id=inst_1",
    ]);
    expect(requests.every((r) => r.auth === "Bearer fly_secret_token")).toBe(true);

    const createMachineBody = requests[4]!.body as {
      config: {
        env: Record<string, string>;
        guest: { cpu_kind: string; cpus: number; memory_mb: number };
        services: Array<{
          internal_port: number;
          autostop: string;
          autostart: boolean;
          min_machines_running: number;
        }>;
        mounts: Array<{ volume: string; path: string }>;
      };
    };
    expect(createMachineBody.config.guest).toEqual({
      cpu_kind: "shared",
      cpus: 1,
      memory_mb: 512,
    });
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

    // Redeploy reuses existing machine & volume without creating a second volume.
    await runtime.deploy({
      hostedAppId,
      appKey,
      imageRef: "registry.fly.io/os-app-abcdefghijklmnop12345678:def789012345",
      startCommand: "python3 -B server.py",
      edgeSecret: "edge-secret-0123456789abcdef",
      env: { WEBHOOK_URL: "https://hook.example.test/v1/abc" },
      persistentData: true,
      existingRuntimeAppName: deployed.runtimeAppName,
      existingMachineId: deployed.runtimeMachineId,
      existingVolumeId: deployed.runtimeVolumeId,
    });
    expect(requests.slice(6).map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /v1/apps",
      "POST /graphql",
      "POST /v1/apps/os-app-abcdefghijklmnop12345678/machines/mach_test_456",
      "GET /v1/apps/os-app-abcdefghijklmnop12345678/machines/mach_test_456/wait?state=started&timeout=60&instance_id=inst_2",
    ]);

    const logs = await runtime.getLogs({
      runtimeAppName: deployed.runtimeAppName,
      runtimeMachineId: deployed.runtimeMachineId,
    });
    expect(logs.logs).toContain("[flyd] start -> started");

    await runtime.stop({
      runtimeAppName: deployed.runtimeAppName,
      runtimeMachineId: deployed.runtimeMachineId,
    });
    await runtime.destroy({
      runtimeAppName: deployed.runtimeAppName,
      runtimeMachineId: deployed.runtimeMachineId,
      runtimeVolumeId: deployed.runtimeVolumeId,
    });
    expect(requests.at(-1)).toMatchObject({
      method: "DELETE",
      path: "/v1/apps/os-app-abcdefghijklmnop12345678?force=true",
    });
  });
});
