import { HostedAppIdSchema, HostedAppKeySchema } from "@opensteer/control-plane-protocol";
import { describe, expect, it } from "vitest";
import { FlyMachinesHostedAppRuntime } from "./fly-runtime.js";

describe("FlyMachinesHostedAppRuntime (isolated custom networks + Flycast + volume GC)", () => {
  it("creates per-app custom private network, allocates one-way private Flycast IPv6 (no public IP), and deletes volume when persistentData flips off", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const flycastIp = "fdaa:0:1234::3";
    let machineCount = 0;
    let pendingVisibility = true;
    let instanceId = "inst_1";

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });

      if (
        url ===
        "https://api.fly.io/api/v1/apps/os-app-v2-abcdefghijklmnop12345678/logs?instance=mach_1"
      ) {
        return Response.json({ data: [{ attributes: { message: "Listening on port 49152" } }] });
      }
      if (url.endsWith("/ip_assignments")) {
        const assignment = {
          ip: flycastIp,
          network: { name: "opensteer-edge", org_slug: "opensteer-apps" },
        };
        return Response.json(
          method === "GET" ? { ips: machineCount ? [assignment] : [] } : assignment,
        );
      }
      if (method === "GET" && url.endsWith("/apps/os-app-v2-abcdefghijklmnop12345678")) {
        return machineCount
          ? Response.json({
              network: "net-abcdefghijklmnop12345678",
              organization: { slug: "opensteer-apps" },
            })
          : new Response(null, { status: 404 });
      }
      if (method === "POST" && url.endsWith("/apps")) {
        return new Response("{}", { status: 201 });
      }
      if (method === "POST" && url.endsWith("/volumes")) {
        return new Response(JSON.stringify({ id: "vol_test1" }), { status: 201 });
      }
      if (method === "DELETE" && url.endsWith("/volumes/vol_test1")) {
        return new Response("", { status: 200 });
      }
      if (method === "POST" && url.endsWith("/machines")) {
        machineCount += 1;
        return new Response(JSON.stringify({ id: `mach_${machineCount}`, instance_id: "inst_1" }), {
          status: 200,
        });
      }
      if (method === "POST" && url.endsWith("/machines/mach_1")) {
        instanceId = "inst_2";
        return new Response(JSON.stringify({ id: "mach_1", instance_id: "inst_2" }), {
          status: 200,
        });
      }
      if (method === "GET" && /\/machines\/mach_[12]$/u.test(url)) {
        if (url.endsWith("mach_2") && pendingVisibility) {
          pendingVisibility = false;
          return new Response(null, { status: 404 });
        }
        return new Response(
          JSON.stringify({
            state: "started",
            instance_id: url.endsWith("mach_1") ? instanceId : "inst_1",
            checks: [{ name: "opensteer-app-ready", status: "passing" }],
          }),
          { status: 200 },
        );
      }
      if (method === "GET" && url.includes("/apps?org_slug=opensteer-apps")) {
        return new Response(
          JSON.stringify({
            apps: [
              { name: "os-app-v2-abcdefghijklmnop12345678", created_at: "2026-01-01T00:00:00Z" },
              { name: "opensteer-apps-edge", created_at: "2026-01-01T00:00:00Z" },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 200 });
    };

    const runtime = new FlyMachinesHostedAppRuntime({
      apiToken: "fly-token",
      orgSlug: "opensteer-apps",
      region: "iad",
      edgeNetwork: "opensteer-edge",
      fetch: fakeFetch,
      pollIntervalMs: 1,
    });

    const appKey = HostedAppKeySchema.parse("abcdefghijklmnop12345678");
    const first = await runtime.deploy({
      hostedAppId: HostedAppIdSchema.parse("had_11111111-1111-4111-8111-111111111111"),
      appKey,
      imageRef: "registry.fly.io/os-app-v2-abcdefghijklmnop12345678:aaaaaaaaaaaa",
      startCommand: "node server.js",
      edgeSecret: "secret-edge-key-123456",
      env: { FOO: "bar" },
      persistentData: true,
      existingRuntimeAppName: null,
      existingMachineId: null,
      existingVolumeId: null,
      rollback: null,
    });

    expect(first.upstreamUrl).toBe(`http://[${flycastIp}]:8080`);
    expect(await runtime.getLogs(first)).toEqual({
      logs: "Listening on port 49152",
      truncated: false,
    });
    expect(first.runtimeVolumeId).toBe("vol_test1");

    // Verify per-app custom network on app creation
    const createAppCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/apps"));
    expect(createAppCall?.body).toEqual({
      name: "os-app-v2-abcdefghijklmnop12345678",
      idempotency_key: "os-app-v2-abcdefghijklmnop12345678",
      org_slug: "opensteer-apps",
      network: "net-abcdefghijklmnop12345678",
    });

    // Verify Flycast private_v6 targeted into opensteer-edge (never shared_v4!)
    const allocCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/ip_assignments"));
    expect(allocCall?.body).toEqual({
      type: "private_v6",
      network: "opensteer-edge",
      org_slug: "opensteer-apps",
    });

    const replacement = {
      hostedAppId: HostedAppIdSchema.parse("had_11111111-1111-4111-8111-111111111111"),
      appKey,
      imageRef: "registry.fly.io/os-app-v2-abcdefghijklmnop12345678:bbbbbbbbbbbb",
      startCommand: "node server.js",
      edgeSecret: "secret-edge-key-123456",
      env: { FOO: "replacement" },
      persistentData: false,
      existingRuntimeAppName: first.runtimeAppName,
      existingMachineId: first.runtimeMachineId,
      existingVolumeId: first.runtimeVolumeId,
      rollback: {
        imageRef: "registry.fly.io/os-app-v2-abcdefghijklmnop12345678:aaaaaaaaaaaa",
        env: { FOO: "bar" },
        persistentData: true,
      },
    };
    const updated = await runtime.deploy({ ...replacement, persistentData: true });
    expect(updated.runtimeMachineId).toBe(first.runtimeMachineId);
    await updated.restorePrevious?.();

    const updates = calls.filter(
      (call) => call.method === "POST" && call.url.endsWith("/machines/mach_1"),
    );
    expect(updates.at(-2)?.body).toMatchObject({
      config: { image: replacement.imageRef, env: { OPENSTEER_DATA_DIR: "/data" } },
    });
    expect(updates.at(-1)?.body).toMatchObject({
      config: {
        image: replacement.rollback.imageRef,
        env: { FOO: "bar", OPENSTEER_DATA_DIR: "/data" },
        mounts: [{ volume: "vol_test1", path: "/data" }],
      },
    });

    const stateless = await runtime.deploy(replacement);
    expect(stateless.runtimeMachineId).toBe("mach_2");
    expect(stateless.runtimeVolumeId).toBeNull();
    expect(stateless.restorePrevious).toBeUndefined();
    expect(calls.filter((c) => c.method === "POST" && c.url.endsWith("/machines/mach_1"))).toEqual(
      updates,
    );
    const creation = calls.filter((c) => c.method === "POST" && c.url.endsWith("/machines")).at(-1);
    expect(creation?.body).toMatchObject({
      config: { image: replacement.imageRef, env: { OPENSTEER_DATA_DIR: "" } },
    });
    expect(creation?.body).not.toHaveProperty("config.mounts");

    // listApps returns only os-app-* apps (excludes edge/infra apps)
    const listed = await runtime.listApps();
    expect(listed.map((a) => a.appName)).toEqual(["os-app-v2-abcdefghijklmnop12345678"]);
  });
});
