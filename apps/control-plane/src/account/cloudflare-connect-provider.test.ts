import { describe, expect, it, vi } from "vitest";
import { ConnectOperationIdSchema } from "@opensteer/control-plane-protocol";
import { CloudflareConnectProvider } from "./cloudflare-connect-provider.js";

const accountId = "a".repeat(32);
const zoneId = "b".repeat(32);
const tunnelId = "11111111-1111-4111-8111-111111111111";
const dnsRecordId = "c".repeat(32);
const deploymentId = "dep_11111111-1111-4111-8111-111111111111";
const hostname = "d-11111111-1111-4111-8111-111111111111.connect.opensteer.test";
const tunnelName = "opensteer-11111111-1111-4111-8111-111111111111";
const dnsComment = `Opensteer Connect:${deploymentId}`;

describe("CloudflareConnectProvider", () => {
  it("creates one remote tunnel with path-unrestricted loopback ingress, DNS route, and scoped token", async () => {
    const requests: Array<{ body: unknown; method: string; url: string }> = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ body, method: String(init?.method), url });
      if (url.includes("/cfd_tunnel?") && init?.method === "GET") return envelope([]);
      if (url.endsWith("/cfd_tunnel") && init?.method === "POST") {
        return envelope({
          id: tunnelId,
          name: `opensteer-${deploymentId.slice(4)}`,
          config_src: "cloudflare",
          metadata: { managed_by: "opensteer", deployment_id: deploymentId },
        });
      }
      if (url.endsWith("/configurations")) return envelope({ version: 1 });
      if (url.includes("/dns_records?") && init?.method === "GET") return envelope([]);
      if (url.endsWith("/dns_records")) {
        return envelope({
          id: dnsRecordId,
          name: hostname,
          content: `${tunnelId}.cfargotunnel.com`,
          comment: dnsComment,
          proxied: true,
          type: "CNAME",
        });
      }
      if (url.endsWith("/token")) return envelope("t".repeat(64));
      throw new Error(`unexpected ${url}`);
    });
    const provider = createProvider(fetch);

    await expect(
      provider.ensure({ deploymentId, hostname, localOrigin: "http://127.0.0.1:4310" }),
    ).resolves.toMatchObject({ dnsRecordId, hostname, tunnelId, connectorToken: "t".repeat(64) });
    expect(requests.map(({ method, url }) => `${method} ${new URL(url).pathname}`)).toEqual([
      `GET /client/v4/accounts/${accountId}/cfd_tunnel`,
      `POST /client/v4/accounts/${accountId}/cfd_tunnel`,
      `PUT /client/v4/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`,
      `GET /client/v4/zones/${zoneId}/dns_records`,
      `POST /client/v4/zones/${zoneId}/dns_records`,
      `GET /client/v4/accounts/${accountId}/cfd_tunnel/${tunnelId}/token`,
    ]);
    expect(requests[2]?.body).toEqual({
      config: {
        ingress: [{ hostname, service: "http://127.0.0.1:4310" }, { service: "http_status:404" }],
      },
    });
    expect(requests[4]?.body).toMatchObject({ comment: dnsComment });
    for (const call of fetch.mock.calls) {
      expect((call[1]?.headers as Record<string, string> | undefined)?.authorization).toBe(
        "Bearer api-token-secret-value",
      );
    }
  });

  it("recovers resources created before a lost response by deterministic identity", async () => {
    const methods: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      methods.push(String(init?.method));
      if (url.includes("/cfd_tunnel?")) {
        return envelope([
          {
            id: tunnelId,
            name: `opensteer-${deploymentId.slice(4)}`,
            config_src: "cloudflare",
          },
        ]);
      }
      if (url.endsWith("/configurations")) return envelope({ version: 3 });
      if (url.includes("/dns_records?")) {
        return envelope([
          {
            id: dnsRecordId,
            name: hostname,
            content: `${tunnelId}.cfargotunnel.com`,
            comment: dnsComment,
            proxied: true,
            type: "CNAME",
          },
        ]);
      }
      if (url.endsWith("/token")) return envelope("w".repeat(64));
      throw new Error(`unexpected ${url}`);
    });
    await expect(
      createProvider(fetch).ensure({
        deploymentId,
        hostname,
        localOrigin: "http://127.0.0.1:4310",
      }),
    ).resolves.toMatchObject({ dnsRecordId, tunnelId });
    expect(methods).toEqual(["GET", "PUT", "GET", "GET"]);
  });

  it("reconciles an exact stored resource without creating a second tunnel or DNS record", async () => {
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(`/cfd_tunnel/${tunnelId}`)) {
        return envelope({
          id: tunnelId,
          name: `opensteer-${deploymentId.slice(4)}`,
          config_src: "cloudflare",
          metadata: { managed_by: "opensteer", deployment_id: deploymentId },
        });
      }
      if (url.endsWith(`/dns_records/${dnsRecordId}`)) {
        return envelope({
          id: dnsRecordId,
          name: hostname,
          content: `${tunnelId}.cfargotunnel.com`,
          comment: dnsComment,
          proxied: true,
          type: "CNAME",
        });
      }
      if (url.endsWith("/configurations")) return envelope({ version: 2 });
      if (url.endsWith("/token")) return envelope("u".repeat(64));
      throw new Error(`unexpected ${init?.method} ${url}`);
    });
    const provider = createProvider(fetch);
    await provider.ensure({
      deploymentId,
      expected: {
        dnsRecordId,
        hostname,
        tunnelId,
        tunnelName: `opensteer-${deploymentId.slice(4)}`,
      },
      hostname,
      localOrigin: "http://localhost:4310",
    });
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(fetch.mock.calls.every((call) => call[1]?.method !== "POST")).toBe(true);
  });

  it("creates and reuses an exact no-Worker route above a broader zone route", async () => {
    const workersRouteId = "e".repeat(32);
    const pattern = `${hostname}/*`;
    let routeCreated = false;
    const requests: Array<{ body: unknown; method: string; path: string }> = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ body, method: String(init?.method), path: new URL(url).pathname });
      if (url.includes("/cfd_tunnel?")) {
        return envelope([
          {
            id: tunnelId,
            name: `opensteer-${deploymentId.slice(4)}`,
            config_src: "cloudflare",
          },
        ]);
      }
      if (url.endsWith("/configurations")) return envelope({ version: 3 });
      if (url.includes("/dns_records?")) {
        return envelope([
          {
            id: dnsRecordId,
            name: hostname,
            content: `${tunnelId}.cfargotunnel.com`,
            comment: dnsComment,
            proxied: true,
            type: "CNAME",
          },
        ]);
      }
      if (url.endsWith("/workers/routes") && init?.method === "GET") {
        return envelope([
          { id: "f".repeat(32), pattern: "*.opensteer.test/*", script: "app-gateway" },
          ...(routeCreated ? [{ id: workersRouteId, pattern }] : []),
        ]);
      }
      if (url.endsWith("/workers/routes") && init?.method === "POST") {
        routeCreated = true;
        return envelope({ id: workersRouteId, pattern });
      }
      if (url.endsWith("/token")) return envelope("w".repeat(64));
      throw new Error(`unexpected ${init?.method} ${url}`);
    });
    const provider = createProvider(fetch, true);

    await provider.ensure({ deploymentId, hostname, localOrigin: "http://127.0.0.1:4310" });
    await provider.ensure({ deploymentId, hostname, localOrigin: "http://127.0.0.1:4310" });

    const routeCreates = requests.filter(
      (request) => request.path.endsWith("/workers/routes") && request.method === "POST",
    );
    expect(routeCreates).toEqual([
      { body: { pattern }, method: "POST", path: `/client/v4/zones/${zoneId}/workers/routes` },
    ]);
  });

  it("fails closed when the exact Connect hostname is assigned to a Worker", async () => {
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/cfd_tunnel?")) {
        return envelope([
          {
            id: tunnelId,
            name: `opensteer-${deploymentId.slice(4)}`,
            config_src: "cloudflare",
          },
        ]);
      }
      if (url.endsWith("/configurations")) return envelope({ version: 3 });
      if (url.includes("/dns_records?")) {
        return envelope([
          {
            id: dnsRecordId,
            name: hostname,
            content: `${tunnelId}.cfargotunnel.com`,
            comment: dnsComment,
            proxied: true,
            type: "CNAME",
          },
        ]);
      }
      if (url.endsWith("/workers/routes") && init?.method === "GET") {
        return envelope([{ id: "e".repeat(32), pattern: `${hostname}/*`, script: "other" }]);
      }
      throw new Error(`unexpected ${init?.method} ${url}`);
    });

    await expect(
      createProvider(fetch, true).ensure({
        deploymentId,
        hostname,
        localOrigin: "http://127.0.0.1:4310",
      }),
    ).rejects.toThrow(/assigned to a Worker/u);
    expect(fetch.mock.calls.every((call) => call[1]?.method !== "POST")).toBe(true);
  });

  it("rotates the tunnel secret, disconnects old connectors, and returns the new token", async () => {
    const methods: string[] = [];
    const rotationSecrets: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      methods.push(String(init?.method));
      if (url.endsWith(`/cfd_tunnel/${tunnelId}`)) {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        if (init?.method === "PATCH") {
          expect(body.tunnel_secret).toMatch(/^[A-Za-z0-9+/]+=*$/u);
          rotationSecrets.push(body.tunnel_secret);
        }
        return envelope({
          id: tunnelId,
          name: `opensteer-${deploymentId.slice(4)}`,
          config_src: "cloudflare",
        });
      }
      if (url.endsWith("/connections")) return envelope(init?.method === "GET" ? [] : {});
      if (url.endsWith("/token")) return envelope("v".repeat(64));
      throw new Error(`unexpected ${url}`);
    });
    await expect(
      createProvider(fetch).rotateConnectorToken(
        {
          dnsRecordId,
          hostname,
          tunnelId,
          tunnelName: `opensteer-${deploymentId.slice(4)}`,
        },
        ConnectOperationIdSchema.parse("cop_11111111-1111-4111-8111-111111111111"),
      ),
    ).resolves.toBe("v".repeat(64));
    await expect(
      createProvider(fetch).rotateConnectorToken(
        {
          dnsRecordId,
          hostname,
          tunnelId,
          tunnelName: `opensteer-${deploymentId.slice(4)}`,
        },
        ConnectOperationIdSchema.parse("cop_11111111-1111-4111-8111-111111111111"),
      ),
    ).resolves.toBe("v".repeat(64));
    const once = ["GET", "PATCH", "DELETE", "GET", "GET"];
    expect(methods).toEqual([...once, ...once]);
    expect(rotationSecrets).toEqual([rotationSecrets[0], rotationSecrets[0]]);
  });

  it("gives out the new token only once nobody with the old one is attached", async () => {
    const attached = [
      { id: "connector", conns: [{ colo_name: "iad01" }, { is_pending_reconnect: true }] },
    ];
    for (const looks of [[attached, [{ id: "connector", conns: [] }]], [attached, null], []]) {
      const asked: string[] = [];
      const goes = looks.length > 0;
      const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        asked.push(`${init?.method} ${url.split("/").at(-1)}`);
        if (url.endsWith(`/cfd_tunnel/${tunnelId}`))
          return envelope({
            id: tunnelId,
            name: `opensteer-${deploymentId.slice(4)}`,
            config_src: "cloudflare",
          });
        if (url.endsWith("/connections"))
          return envelope(
            init?.method === "GET" ? (looks.length > 0 ? looks.shift() : attached) : {},
          );
        if (url.endsWith("/token")) return envelope("v".repeat(64));
        throw new Error(`unexpected ${url}`);
      });
      const rotated = createProvider(fetch).rotateConnectorToken(
        {
          dnsRecordId,
          hostname,
          tunnelId,
          tunnelName: `opensteer-${deploymentId.slice(4)}`,
        },
        ConnectOperationIdSchema.parse("cop_11111111-1111-4111-8111-111111111111"),
      );
      if (goes) await expect(rotated).resolves.toBe("v".repeat(64));
      else
        await expect(rotated).rejects.toThrow(
          "still attached (1 connectors, 2 connections, 1 pending)",
        );
      expect(asked.includes("GET token")).toBe(goes);
      expect(asked.filter((call) => call === "GET connections")).toHaveLength(goes ? 2 : 5);
    }
  });

  it("derives different rotation secrets for the same operation ID on different tunnels", async () => {
    const otherTunnelId = "22222222-2222-4222-8222-222222222222";
    const operationId = ConnectOperationIdSchema.parse("cop_11111111-1111-4111-8111-111111111111");
    const rotationSecrets = new Map<string, string>();
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const currentTunnelId = url.includes(otherTunnelId) ? otherTunnelId : tunnelId;
      if (url.endsWith(`/cfd_tunnel/${currentTunnelId}`)) {
        if (init?.method === "PATCH") {
          const body = JSON.parse(String(init.body)) as { readonly tunnel_secret: string };
          rotationSecrets.set(currentTunnelId, body.tunnel_secret);
        }
        return envelope({
          id: currentTunnelId,
          name: `opensteer-${currentTunnelId}`,
          config_src: "cloudflare",
        });
      }
      if (url.endsWith("/connections")) return envelope(init?.method === "GET" ? [] : {});
      if (url.endsWith("/token")) return envelope("v".repeat(64));
      throw new Error(`unexpected ${init?.method} ${url}`);
    });
    const provider = createProvider(fetch);

    for (const currentTunnelId of [tunnelId, otherTunnelId]) {
      await provider.rotateConnectorToken(
        {
          dnsRecordId,
          hostname,
          tunnelId: currentTunnelId,
          tunnelName: `opensteer-${currentTunnelId}`,
        },
        operationId,
      );
    }

    expect(rotationSecrets.get(tunnelId)).not.toBe(rotationSecrets.get(otherTunnelId));
  });

  it("treats already-removed resources as a completed revocation", async () => {
    const fetch = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      envelope([]),
    );
    await expect(createProvider(fetch).delete({ deploymentId, hostname })).resolves.toBeUndefined();
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "GET"]);
  });

  it.each(["the list", "the id written down"])(
    "removes nothing when %s holds a tunnel of another name",
    async (where) => {
      const other = { id: tunnelId, name: "someone-elses-tunnel", config_src: "cloudflare" };
      const fetch = vi.fn(async (input: string | URL | Request, _init?: RequestInit) =>
        envelope(String(input).endsWith(tunnelId) ? other : where === "the list" ? [other] : []),
      );
      await expect(
        createProvider(fetch).delete({ deploymentId, hostname, tunnelId }),
      ).rejects.toThrow(/identity/u);
      expect(new Set(fetch.mock.calls.map(([, init]) => init?.method))).toEqual(new Set(["GET"]));
    },
  );

  it("discovers and removes resources when their create response was lost before persistence", async () => {
    const requests: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push(`${init?.method} ${new URL(url).pathname}`);
      if (url.includes("/cfd_tunnel?") && init?.method === "GET") {
        return envelope([
          {
            id: tunnelId,
            name: `opensteer-${deploymentId.slice(4)}`,
            config_src: "cloudflare",
          },
        ]);
      }
      if (url.includes("/dns_records?") && init?.method === "GET") {
        return envelope([
          {
            id: dnsRecordId,
            name: hostname,
            content: `${tunnelId}.cfargotunnel.com`,
            comment: dnsComment,
            proxied: true,
            type: "CNAME",
          },
        ]);
      }
      if (init?.method === "DELETE") return envelope({});
      throw new Error(`unexpected ${init?.method} ${url}`);
    });
    await createProvider(fetch).delete({ deploymentId, hostname });
    expect(requests).toEqual([
      `GET /client/v4/accounts/${accountId}/cfd_tunnel`,
      `GET /client/v4/zones/${zoneId}/dns_records`,
      `DELETE /client/v4/zones/${zoneId}/dns_records/${dnsRecordId}`,
      `DELETE /client/v4/accounts/${accountId}/cfd_tunnel/${tunnelId}/connections`,
      `DELETE /client/v4/accounts/${accountId}/cfd_tunnel/${tunnelId}`,
    ]);
  });

  it("removes the exact no-Worker route while preserving broader Worker routes", async () => {
    const workersRouteId = "e".repeat(32);
    const requests: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push(`${init?.method} ${new URL(url).pathname}`);
      if (url.includes("/cfd_tunnel?")) return envelope([]);
      if (url.includes("/dns_records?")) return envelope([]);
      if (url.endsWith("/workers/routes") && init?.method === "GET") {
        return envelope([
          { id: "f".repeat(32), pattern: "*.opensteer.test/*", script: "app-gateway" },
          { id: workersRouteId, pattern: `${hostname}/*` },
        ]);
      }
      if (url.endsWith(`/workers/routes/${workersRouteId}`) && init?.method === "DELETE") {
        return envelope({});
      }
      throw new Error(`unexpected ${init?.method} ${url}`);
    });

    await createProvider(fetch, true).delete({ deploymentId, hostname });

    expect(requests).toEqual([
      `GET /client/v4/accounts/${accountId}/cfd_tunnel`,
      `GET /client/v4/zones/${zoneId}/dns_records`,
      `GET /client/v4/zones/${zoneId}/workers/routes`,
      `DELETE /client/v4/zones/${zoneId}/workers/routes/${workersRouteId}`,
    ]);
  });

  it("removes a dangling managed DNS route after its deterministic tunnel is already gone", async () => {
    const requests: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push(`${init?.method} ${new URL(url).pathname}`);
      if (url.includes("/cfd_tunnel?") && init?.method === "GET") return envelope([]);
      if (url.includes("/dns_records?") && init?.method === "GET") {
        return envelope([
          {
            id: dnsRecordId,
            name: hostname,
            content: `${tunnelId}.cfargotunnel.com`,
            comment: dnsComment,
            proxied: true,
            type: "CNAME",
          },
        ]);
      }
      if (init?.method === "DELETE") return envelope({});
      throw new Error(`unexpected ${init?.method} ${url}`);
    });

    await createProvider(fetch).delete({ deploymentId, hostname });

    expect(requests).toEqual([
      `GET /client/v4/accounts/${accountId}/cfd_tunnel`,
      `GET /client/v4/zones/${zoneId}/dns_records`,
      `DELETE /client/v4/zones/${zoneId}/dns_records/${dnsRecordId}`,
    ]);
  });

  // Failure mode: setting a tunnel up again made a new one, then failed before it was written down.
  // Signing out and deleting the Account then compared Cloudflare with the old one, for ever.
  it.each(["before", "after"])(
    "removes the tunnel that took the place of the one written down, %s its address was moved to it",
    async (moved) => {
      const replacement = "22222222-2222-4222-8222-222222222222";
      const target = moved === "after" ? replacement : tunnelId;
      const removed: string[] = [];
      const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (init?.method === "DELETE") {
          removed.push(url.pathname.split("/").slice(-2).join("/"));
          return envelope({});
        }
        const record = {
          id: dnsRecordId,
          name: hostname,
          content: `${target}.cfargotunnel.com`,
          comment: dnsComment,
          proxied: true,
          type: "CNAME",
        };
        if (url.pathname.endsWith("/dns_records")) return envelope([record]);
        if (url.pathname.endsWith(`/dns_records/${dnsRecordId}`)) return envelope(record);
        if (url.pathname.endsWith("/cfd_tunnel"))
          return envelope([{ id: replacement, name: tunnelName, config_src: "cloudflare" }]);
        return new Response("not found", { status: 404 });
      });
      await createProvider(fetch).delete({ deploymentId, hostname, tunnelId });
      expect(removed).toEqual([
        `dns_records/${dnsRecordId}`,
        `${replacement}/connections`,
        `cfd_tunnel/${replacement}`,
      ]);
    },
  );

  it("removes the tunnel written down though Cloudflare's list does not show it", async () => {
    const removed: string[] = [];
    const written = { id: tunnelId, name: tunnelName, config_src: "cloudflare" };
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (init?.method === "DELETE") removed.push(url.pathname.split("/").slice(-2).join("/"));
      return envelope(url.pathname.includes(`/cfd_tunnel/${tunnelId}`) ? written : []);
    });
    await createProvider(fetch).delete({ deploymentId, hostname, tunnelId });
    expect(removed).toEqual([`${tunnelId}/connections`, `cfd_tunnel/${tunnelId}`]);
  });

  it("does not delete an exact hostname without the Deployment ownership marker", async () => {
    const methods: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      methods.push(String(init?.method));
      if (url.includes("/cfd_tunnel?")) return envelope([]);
      if (url.includes("/dns_records?")) {
        return envelope([
          {
            id: dnsRecordId,
            name: hostname,
            content: `${tunnelId}.cfargotunnel.com`,
            comment: "created by someone else",
            proxied: true,
            type: "CNAME",
          },
        ]);
      }
      throw new Error(`unexpected ${init?.method} ${url}`);
    });

    await expect(createProvider(fetch).delete({ deploymentId, hostname })).rejects.toThrow(
      /another resource/u,
    );
    expect(methods).toEqual(["GET", "GET"]);
  });

  it("rejects non-loopback origins before sending Cloudflare credentials", async () => {
    const fetch = vi.fn();
    await expect(
      createProvider(fetch).ensure({
        deploymentId,
        hostname,
        localOrigin: "http://192.168.1.10:4310",
      }),
    ).rejects.toThrow("loopback");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not surface Cloudflare response bodies or API credentials in errors", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ success: false, errors: [{ message: "leaked upstream detail" }] }),
          {
            status: 403,
          },
        ),
    );
    let message = "";
    try {
      await createProvider(fetch).ensure({
        deploymentId,
        hostname,
        localOrigin: "http://127.0.0.1:4310",
      });
    } catch (error) {
      message = String(error);
    }
    expect(message).not.toContain("leaked upstream detail");
    expect(message).not.toContain("api-token-secret-value");
  });

  it("bounds Cloudflare response bodies before parsing them", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ result: "x".repeat(1_024 * 1_024), success: true }), {
          status: 200,
        }),
    );
    await expect(
      createProvider(fetch).ensure({
        deploymentId,
        hostname,
        localOrigin: "http://127.0.0.1:4310",
      }),
    ).rejects.toThrow("too large");
  });

  it("recreates a deleted tunnel on 404 and PATCHes our owned CNAME to the new tunnel", async () => {
    const missingTunnelId = "22222222-2222-4222-8222-222222222222";
    const recreatedTunnelId = "33333333-3333-4333-8333-333333333333";
    const existingDnsId = "c".repeat(32);
    const patchedBodies: unknown[] = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "GET" && url.pathname.endsWith(`/cfd_tunnel/${missingTunnelId}`)) {
        return new Response("not found", { status: 404 });
      }
      if (method === "GET" && url.pathname.endsWith("/cfd_tunnel")) {
        return envelope([]);
      }
      if (method === "POST" && url.pathname.endsWith("/cfd_tunnel")) {
        return envelope({
          config_src: "cloudflare",
          id: recreatedTunnelId,
          name: tunnelName,
        });
      }
      if (
        method === "PUT" &&
        url.pathname.endsWith(`/cfd_tunnel/${recreatedTunnelId}/configurations`)
      ) {
        return envelope({});
      }
      if (method === "GET" && url.pathname.endsWith("/dns_records")) {
        return envelope([
          {
            comment: `Opensteer Connect:${deploymentId}`,
            content: `${missingTunnelId}.cfargotunnel.com`,
            id: existingDnsId,
            name: hostname,
            proxied: true,
            type: "CNAME",
          },
        ]);
      }
      if (method === "PATCH" && url.pathname.endsWith(`/dns_records/${existingDnsId}`)) {
        const body = JSON.parse(String(init?.body));
        patchedBodies.push(body);
        return envelope({ ...body, id: existingDnsId });
      }
      if (method === "GET" && url.pathname.endsWith(`/cfd_tunnel/${recreatedTunnelId}/token`)) {
        return envelope("t".repeat(48));
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url.pathname}`);
    });

    const provisioned = await createProvider(fetch).ensure({
      deploymentId,
      expected: {
        dnsRecordId: existingDnsId,
        hostname,
        tunnelId: missingTunnelId,
        tunnelName,
      },
      hostname,
      localOrigin: "http://127.0.0.1:4310",
    });

    expect(provisioned.tunnelId).toBe(recreatedTunnelId);
    expect(provisioned.dnsRecordId).toBe(existingDnsId);
    expect(patchedBodies).toEqual([
      {
        comment: `Opensteer Connect:${deploymentId}`,
        content: `${recreatedTunnelId}.cfargotunnel.com`,
        name: hostname,
        proxied: true,
        ttl: 1,
        type: "CNAME",
      },
    ]);
  });

  it("rehomes a legacy hostname onto the current zone while keeping dual-hostname ingress", async () => {
    const legacyZoneId = "e".repeat(32);
    const legacyHostname = `connect-${deploymentId.slice("dep_".length)}.opensteerapp.test`;
    const newDnsId = "f".repeat(32);
    const legacyDnsId = "1".repeat(32);
    let ingressWritten: unknown;
    const deletedPaths: string[] = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "GET" && url.pathname.endsWith(`/cfd_tunnel/${tunnelId}`)) {
        return envelope({ config_src: "cloudflare", id: tunnelId, name: tunnelName });
      }
      if (method === "PUT" && url.pathname.endsWith(`/cfd_tunnel/${tunnelId}/configurations`)) {
        ingressWritten = JSON.parse(String(init?.body));
        return envelope({});
      }
      if (method === "GET" && url.pathname === `/client/v4/zones/${zoneId}/dns_records`) {
        return envelope([]);
      }
      if (method === "POST" && url.pathname === `/client/v4/zones/${zoneId}/dns_records`) {
        return envelope({
          comment: `Opensteer Connect:${deploymentId}`,
          content: `${tunnelId}.cfargotunnel.com`,
          id: newDnsId,
          name: hostname,
          proxied: true,
          type: "CNAME",
        });
      }
      if (method === "GET" && url.pathname === `/client/v4/zones/${legacyZoneId}/dns_records`) {
        return envelope([
          {
            comment: `Opensteer Connect:${deploymentId}`,
            content: `${tunnelId}.cfargotunnel.com`,
            id: legacyDnsId,
            name: legacyHostname,
            proxied: true,
            type: "CNAME",
          },
        ]);
      }
      if (method === "DELETE") {
        deletedPaths.push(url.pathname);
        return envelope({});
      }
      if (method === "GET" && url.pathname.endsWith(`/cfd_tunnel/${tunnelId}/token`)) {
        return envelope("r".repeat(48));
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url.pathname}`);
    });

    const provider = new CloudflareConnectProvider({
      accountId,
      apiToken: "api-token-secret-value",
      credentialDerivationSecret: "derivation-secret-value-that-is-at-least-32-bytes",
      fetch,
      legacyDomains: [{ domain: "opensteerapp.test", zoneId: legacyZoneId }],
      zoneId,
    });
    const rehomed = await provider.ensure({
      deploymentId,
      expected: {
        dnsRecordId: legacyDnsId,
        hostname: legacyHostname,
        tunnelId,
        tunnelName,
      },
      hostname,
      legacyHostname,
      localOrigin: "http://127.0.0.1:4310",
    });
    expect(rehomed).toMatchObject({ dnsRecordId: newDnsId, hostname, tunnelId });
    expect(ingressWritten).toEqual({
      config: {
        ingress: [
          { hostname, service: "http://127.0.0.1:4310" },
          { hostname: legacyHostname, service: "http://127.0.0.1:4310" },
          { service: "http_status:404" },
        ],
      },
    });

    await provider.deleteDnsAlias({ deploymentId, hostname: legacyHostname });
    expect(deletedPaths).toEqual([`/client/v4/zones/${legacyZoneId}/dns_records/${legacyDnsId}`]);
  });

  it("recreates a soft-deleted tunnel when Cloudflare returns 200 with non-null deleted_at", async () => {
    const softDeletedTunnelId = "44444444-4444-4444-8444-444444444444";
    const recreatedTunnelId = "55555555-5555-4555-8555-555555555555";
    const existingDnsId = "c".repeat(32);
    const patchedBodies: unknown[] = [];
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      if (method === "GET" && url.pathname.endsWith(`/cfd_tunnel/${softDeletedTunnelId}`)) {
        return envelope({
          config_src: "cloudflare",
          deleted_at: "2026-12-04T10:00:00Z",
          id: softDeletedTunnelId,
          name: tunnelName,
        });
      }
      if (method === "GET" && url.pathname.endsWith("/cfd_tunnel")) {
        return envelope([]);
      }
      if (method === "POST" && url.pathname.endsWith("/cfd_tunnel")) {
        return envelope({
          config_src: "cloudflare",
          deleted_at: null,
          id: recreatedTunnelId,
          name: tunnelName,
        });
      }
      if (
        method === "PUT" &&
        url.pathname.endsWith(`/cfd_tunnel/${recreatedTunnelId}/configurations`)
      ) {
        return envelope({});
      }
      if (method === "GET" && url.pathname.endsWith("/dns_records")) {
        return envelope([
          {
            comment: `Opensteer Connect:${deploymentId}`,
            content: `${softDeletedTunnelId}.cfargotunnel.com`,
            id: existingDnsId,
            name: hostname,
            proxied: true,
            type: "CNAME",
          },
        ]);
      }
      if (method === "PATCH" && url.pathname.endsWith(`/dns_records/${existingDnsId}`)) {
        const body = JSON.parse(String(init?.body));
        patchedBodies.push(body);
        return envelope({ ...body, id: existingDnsId });
      }
      if (method === "GET" && url.pathname.endsWith(`/cfd_tunnel/${recreatedTunnelId}/token`)) {
        return envelope("s".repeat(48));
      }
      throw new Error(`Unexpected Cloudflare call: ${method} ${url.pathname}`);
    });

    const provisioned = await createProvider(fetch).ensure({
      deploymentId,
      expected: {
        dnsRecordId: existingDnsId,
        hostname,
        tunnelId: softDeletedTunnelId,
        tunnelName,
      },
      hostname,
      localOrigin: "http://127.0.0.1:4310",
    });

    expect(provisioned.tunnelId).toBe(recreatedTunnelId);
    expect(patchedBodies).toHaveLength(1);
  });
});

function createProvider(fetch: typeof globalThis.fetch, workersRouteBypass = false) {
  return new CloudflareConnectProvider({
    accountId,
    apiToken: "api-token-secret-value",
    credentialDerivationSecret: "derivation-secret-value-that-is-at-least-32-bytes",
    fetch,
    workersRouteBypass,
    zoneId,
  });
}

function envelope(result: unknown): Response {
  return Response.json({ errors: [], messages: [], result, success: true });
}
