import { execFileSync } from "node:child_process";
import { HostedAppIdSchema, HostedAppKeySchema } from "@opensteer/control-plane-protocol";
import { describe, expect, it } from "vitest";
import { FlyMachinesHostedAppRuntime } from "./fly-runtime.js";

describe("FlyMachinesHostedAppRuntime (isolated custom networks + Flycast + volume GC)", () => {
  it.each([
    ["fm2_first,fm1a_second", "FlyV1 fm2_first,fm1a_second"],
    ["oauth,fm1r_third", "FlyV1 fm1r_third"],
    ["FlyV1 token", "FlyV1 token"],
    ["Bearer token", "Bearer token"],
    ["token", "Bearer token"],
  ])("authenticates log reads for %s", async (apiToken, expected) => {
    const runtime = new FlyMachinesHostedAppRuntime({
      apiToken,
      orgSlug: "org",
      edgeNetwork: "edge",
      region: "iad",
      fetch: async (_, init) => {
        expect(new Headers(init?.headers).get("authorization")).toBe(expected);
        return Response.json({ data: [] });
      },
    });
    await runtime.getLogs({ runtimeAppName: "test", runtimeMachineId: "m1" });
  });

  it("wakes only a matching release and runs a single command through the Machines API", async () => {
    const path = "https://api.machines.dev/v1/apps/test/machines/m1";
    const hostedAppId = HostedAppIdSchema.parse("had_00000000-0000-4000-8000-000000000001");
    const input = {
      hostedAppId,
      appName: "test",
      machineId: "m1",
      edgeSecret: "secret",
      signal: AbortSignal.timeout(5000),
      command: 'printf \'%s\' \'hello\' "$HOST" "$PORT" "$DATA_DIR" "$OPENSTEER_EDGE_SECRET"',
      timeoutSeconds: 8,
    };
    const calls: string[] = [];
    let state = "stopped";
    const runtime = new FlyMachinesHostedAppRuntime({
      apiToken: "platform",
      orgSlug: "org",
      edgeNetwork: "edge",
      region: "iad",
      pollIntervalMs: 1,
      fetch: async (url, init) => {
        calls.push(String(url));
        expect(init?.redirect).toBe("error");
        if (String(url) === path)
          return Response.json({
            state,
            config: {
              metadata: { opensteer_hosted_app_id: hostedAppId },
              env: { OPENSTEER_EDGE_SECRET: "secret" },
            },
          });
        if (String(url) === path + "/start") {
          state = "started";
          return Response.json({});
        }
        expect(String(url)).toBe(path + "/exec");
        expect(init?.method).toBe("POST");
        const body = JSON.parse(String(init?.body));
        expect(body).toEqual({ command: ["/bin/sh", "-c", expect.any(String)], timeout: 8 });
        expect(body.command[2]).not.toMatch(/secret|platform/u);
        expect(
          execFileSync("/bin/sh", body.command.slice(1), {
            encoding: "utf8",
            env: {
              OPENSTEER_EDGE_SECRET: "secret",
              OPENSTEER_APP_PORT: "4321",
              OPENSTEER_DATA_DIR: "/data",
            },
          }),
        ).toBe("hello127.0.0.14321/data");
        return Response.json({ exit_code: 0, exit_signal: 15, stdout: "hello", stderr: "problem" });
      },
    });
    await expect(runtime.exec({ ...input, edgeSecret: "old" })).rejects.toThrow("changed release");
    expect(calls).toEqual([path]);
    expect(await runtime.exec(input)).toEqual({
      exitCode: 143,
      stdout: "hello",
      stderr: "problem",
    });
    expect(calls.filter((url) => url === path + "/start")).toHaveLength(1);
    expect(calls.filter((url) => url === path + "/exec")).toHaveLength(1);
  });

  it("creates per-app custom private network, allocates one-way private Flycast IPv6 (no public IP), and detaches the disk on a stateless release", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const flycastIp = "fdaa:0:1234::3";
    let machineCount = 0;
    let booting = true;
    let sleeping = false;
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
      if (method === "POST" && url.endsWith("/machines/mach_1/start")) {
        sleeping = false;
        return Response.json({});
      }
      if (method === "GET" && /\/machines\/mach_[12]$/u.test(url)) {
        if (booting) {
          booting = false;
          return Response.json({ state: "created", instance_id: instanceId });
        }
        if (url.endsWith("mach_2") && pendingVisibility) {
          pendingVisibility = false;
          return new Response(null, { status: 404 });
        }
        return new Response(
          JSON.stringify({
            state: sleeping ? "stopped" : "started",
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
    expect(await runtime.getLogs({ ...first, since: new Date() })).toEqual({
      logs: "",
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
        edgeSecret: "previous-release",
        imageRef: "registry.fly.io/os-app-v2-abcdefghijklmnop12345678:aaaaaaaaaaaa",
        env: { FOO: "bar" },
        persistentData: true,
      },
    };
    expect(
      calls.find((c) => c.method === "POST" && c.url.endsWith("/machines"))?.body,
    ).toMatchObject({
      config: { services: [{ autostop: "stop", autostart: true, min_machines_running: 0 }] },
    });
    sleeping = true;
    expect(await runtime.health(first.runtimeAppName, first.runtimeMachineId)).toBe("sleeping");
    expect(sleeping).toBe(true);
    const updated = await runtime.deploy({ ...replacement, persistentData: true });
    expect(calls.filter((c) => c.url.endsWith("/start"))).toHaveLength(1);
    expect(await runtime.health(first.runtimeAppName, first.runtimeMachineId)).toBe("ready");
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
        env: { FOO: "bar", OPENSTEER_DATA_DIR: "/data", OPENSTEER_EDGE_SECRET: "previous-release" },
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
