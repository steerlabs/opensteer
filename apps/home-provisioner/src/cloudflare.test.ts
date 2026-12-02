import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { CloudflareDns } from "./cloudflare.js";
import { provisionerFailure, RemoteRequestError } from "./http.js";

const token = "provider_credential_must_never_escape";
const zoneId = "0".repeat(32);
const signal = new AbortController().signal;

interface Exchange {
  method: string;
  path: string;
  matches?: (url: URL, body: unknown) => void;
  status?: number;
  headers?: Record<string, string>;
  response: unknown;
}

async function withServer(exchanges: readonly Exchange[], run: (origin: URL) => Promise<void>) {
  let index = 0;
  let serverError: unknown;
  const server = createServer((req, res) => {
    void (async () => {
      const exchange = exchanges[index++];
      expect(exchange).toBeDefined();
      const url = new URL(req.url ?? "/", "http://localhost");
      expect(req.method).toBe(exchange?.method);
      expect(url.pathname).toBe(exchange?.path);
      expect(req.headers.authorization).toBe(`Bearer ${token}`);
      const chunks: Uint8Array[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const text = Buffer.concat(chunks).toString();
      exchange?.matches?.(url, text ? JSON.parse(text) : undefined);
      res
        .writeHead(exchange?.status ?? 200, {
          "content-type": "application/json",
          ...exchange?.headers,
        })
        .end(JSON.stringify(exchange?.response));
    })().catch((error: unknown) => {
      serverError = error;
      res.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(0, "127.0.0.1", resolve);
  });
  try {
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("No fake HTTP server address");
    await run(new URL(`http://127.0.0.1:${address.port}`));
    if (serverError) throw serverError;
    expect(index).toBe(exchanges.length);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  }
}

const hostname = "computer.example.com";
const dnsPath = `/client/v4/zones/${zoneId}/dns_records`;
const v4Id = "1".repeat(32);
const v6Id = "2".repeat(32);
const dns4 = {
  id: v4Id,
  name: hostname,
  type: "A",
  content: "192.0.2.9",
  proxied: true,
  comment: "Opensteer Cloud Computer",
};
const v6 = "2001:db8::1";
const addresses = { ipv4: "192.0.2.1", ipv6: v6 };
const expectedRecord = { name: hostname, proxied: false, ttl: 1, comment: dns4.comment };
const dns6 = { ...expectedRecord, id: v6Id, type: "AAAA", content: v6 };
const fixed = { ...dns4, content: addresses.ipv4, proxied: false };
const success = (result: unknown) => ({ success: true, result });
function cloudflare(origin: URL) {
  return new CloudflareDns({
    token,
    zoneId,
    domain: "example.com",
    timeoutMs: 2000,
    baseUrl: new URL("/client/v4/", origin),
  });
}

it("paginates exact-name lookups, repairs an A record, creates AAAA, and deletes managed records", async () => {
  await withServer(
    [
      {
        method: "GET",
        path: dnsPath,
        matches: (url) => {
          expect(url.searchParams.get("name.exact")).toBe(hostname);
          expect(url.searchParams.get("page")).toBe("1");
        },
        response: { ...success([]), result_info: { total_pages: 2 } },
      },
      {
        method: "GET",
        path: dnsPath,
        matches: (url) => expect(url.searchParams.get("page")).toBe("2"),
        response: { ...success([dns4]), result_info: { total_pages: 2 } },
      },
      {
        method: "PATCH",
        path: `${dnsPath}/${v4Id}`,
        matches: (_url, body) =>
          expect(body).toEqual({ ...expectedRecord, content: addresses.ipv4, type: "A" }),
        response: success(fixed),
      },
      {
        method: "POST",
        path: dnsPath,
        matches: (_url, body) =>
          expect(body).toEqual({ ...expectedRecord, content: v6, type: "AAAA" }),
        response: success(dns6),
      },
      {
        method: "GET",
        path: dnsPath,
        response: success([fixed, { ...dns6, content: "2001:db8:0:0::1" }]),
      },
      { method: "GET", path: dnsPath, response: success([fixed, dns6]) },
      { method: "DELETE", path: `${dnsPath}/${v4Id}`, response: success({ id: v4Id }) },
      { method: "DELETE", path: `${dnsPath}/${v6Id}`, status: 404, response: { success: false } },
      { method: "GET", path: dnsPath, response: success([]) },
    ],
    async (origin) => {
      const api = cloudflare(origin);
      await api.ensureRecords(hostname, addresses, signal);
      await api.ensureRecords(hostname, addresses, signal);
      await api.removeRecords(hostname, signal);
      await api.removeRecords(hostname, signal);
    },
  );
});

it("leaves DNS records owned by someone else alone", async () => {
  const unmanaged = { ...dns4, comment: null };
  await withServer(
    [
      { method: "GET", path: dnsPath, response: success([unmanaged]) },
      { method: "GET", path: dnsPath, response: success([unmanaged]) },
    ],
    async (origin) => {
      const api = cloudflare(origin);
      await expect(api.ensureRecords(hostname, addresses, signal)).rejects.toThrow(
        "DNS name is already in use",
      );
      await api.removeRecords(hostname, signal);
    },
  );
});

it("keeps echoed tokens out of provider errors and logs", async () => {
  const stderr = vi.spyOn(console, "error");
  const stdout = vi.spyOn(console, "log");
  try {
    await withServer(
      [
        {
          method: "GET",
          path: dnsPath,
          status: 403,
          response: { success: false, errors: [{ message: token }] },
        },
        { method: "GET", path: dnsPath, response: { success: true, result: token } },
      ],
      async (origin) => {
        const c = cloudflare(origin);
        for (const invoke of [
          () => c.ensureRecords(hostname, addresses, signal),
          () => c.removeRecords(hostname, signal),
        ]) {
          const error = await invoke().catch((error: unknown) => error);
          expect(error).toBeInstanceOf(Error);
          expect(String(error)).not.toContain(token);
          expect(JSON.stringify(error)).not.toContain(token);
        }
      },
    );
    expect(stderr).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
  } finally {
    stderr.mockRestore();
    stdout.mockRestore();
  }
});

it("reports separate Account denial, lease contention, and provider rate-limit events", () => {
  expect(provisionerFailure(new RemoteRequestError("Account", 403))).toMatchObject({
    event: "home-provisioner.account.refused",
    status: 403,
  });
  expect(provisionerFailure(new RemoteRequestError("Account", 409))).toMatchObject({
    event: "home-provisioner.lease.conflict",
    status: 409,
  });
  expect(provisionerFailure(new RemoteRequestError("Google Compute Engine", 429, 4000))).toEqual({
    event: "home-provisioner.provider.rate-limited",
    service: "Google Compute Engine",
    status: 429,
    retryAt: 4000,
  });
});

it("refuses every read and write for a name outside its Cloud Computer domain", async () => {
  await withServer([], async (origin) => {
    const c = cloudflare(origin);
    for (const outside of ["computer.example.org", "example.com", "computer.notexample.com"]) {
      await expect(c.ensureRecords(outside, addresses, signal)).rejects.toThrow(
        "outside its domain",
      );
      await expect(c.removeRecords(outside, signal)).rejects.toThrow("outside its domain");
      await expect(c.observeWrites(outside, signal)).rejects.toThrow("outside its domain");
    }
  });
  expect(
    () => new CloudflareDns({ token, zoneId, domain: "not a domain", timeoutMs: 2000 }),
  ).toThrow("Invalid Cloud Computer DNS domain");
});

it("writes DNS-only IPv4 and IPv6 for canonical then wildcard per family in appsZone, checks conflicts before writing, observes tokens at both, and withdraws across all managed zones", async () => {
  const appsZoneId = "5".repeat(32);
  const appsDnsPath = `/client/v4/zones/${appsZoneId}/dns_records`;
  const ccLabel = "cc-00000000-0000-4000-8000-000000000001";
  const ccHost = `${ccLabel}.example.com`;
  const appSuffix = `${ccLabel}.apps.example.net`;
  const wildcard = `*.${appSuffix}`;
  const homeWildcard = `*.${ccHost}`;
  const token1 = "11111111-1111-4111-8111-111111111111";
  const token2 = "22222222-2222-4222-8222-222222222222";
  const token3 = "33333333-3333-4333-8333-333333333333";
  const token4 = "44444444-4444-4444-8444-444444444444";
  const tokens = [token1, token2, token3, token4];
  const publishCalls: string[] = [];
  const w4Id = "3".repeat(32);
  const w6Id = "4".repeat(32);

  await withServer(
    [
      // Conflict + existing lookup for canonical and wildcard.
      {
        method: "GET",
        path: dnsPath,
        matches: (url) => expect(url.searchParams.get("name.exact")).toBe(ccHost),
        response: success([]),
      },
      {
        method: "GET",
        path: appsDnsPath,
        matches: (url) => expect(url.searchParams.get("name.exact")).toBe(wildcard),
        response: success([]),
      },
      // A canonical then A wildcard.
      {
        method: "POST",
        path: dnsPath,
        matches: (_url, body) =>
          expect(body).toEqual({
            type: "A",
            content: addresses.ipv4,
            name: ccHost,
            ttl: 1,
            proxied: false,
            comment: `Opensteer Cloud Computer:${token1}`,
          }),
        response: success({
          id: v4Id,
          name: ccHost,
          type: "A",
          content: addresses.ipv4,
          proxied: false,
          comment: `Opensteer Cloud Computer:${token1}`,
        }),
      },
      {
        method: "POST",
        path: appsDnsPath,
        matches: (_url, body) =>
          expect(body).toEqual({
            type: "A",
            content: addresses.ipv4,
            name: wildcard,
            ttl: 1,
            proxied: false,
            comment: `Opensteer Cloud Computer:${token2}`,
          }),
        response: success({
          id: w4Id,
          name: wildcard,
          type: "A",
          content: addresses.ipv4,
          proxied: false,
          comment: `Opensteer Cloud Computer:${token2}`,
        }),
      },
      // AAAA canonical then AAAA wildcard.
      {
        method: "POST",
        path: dnsPath,
        matches: (_url, body) =>
          expect(body).toEqual({
            type: "AAAA",
            content: addresses.ipv6,
            name: ccHost,
            ttl: 1,
            proxied: false,
            comment: `Opensteer Cloud Computer:${token3}`,
          }),
        response: success({
          id: v6Id,
          name: ccHost,
          type: "AAAA",
          content: addresses.ipv6,
          proxied: false,
          comment: `Opensteer Cloud Computer:${token3}`,
        }),
      },
      {
        method: "POST",
        path: appsDnsPath,
        matches: (_url, body) =>
          expect(body).toEqual({
            type: "AAAA",
            content: addresses.ipv6,
            name: wildcard,
            ttl: 1,
            proxied: false,
            comment: `Opensteer Cloud Computer:${token4}`,
          }),
        response: success({
          id: w6Id,
          name: wildcard,
          type: "AAAA",
          content: addresses.ipv6,
          proxied: false,
          comment: `Opensteer Cloud Computer:${token4}`,
        }),
      },
      // observeWrites inspects canonical + every managed wildcard scope for this Home's label.
      {
        method: "GET",
        path: dnsPath,
        matches: (url) => expect(url.searchParams.get("name.exact")).toBe(ccHost),
        response: success([
          {
            id: v4Id,
            name: ccHost,
            type: "A",
            content: addresses.ipv4,
            comment: `Opensteer Cloud Computer:${token1}`,
          },
        ]),
      },
      {
        method: "GET",
        path: appsDnsPath,
        matches: (url) => expect(url.searchParams.get("name.exact")).toBe(wildcard),
        response: success([
          {
            id: w4Id,
            name: wildcard,
            type: "A",
            content: addresses.ipv4,
            comment: `Opensteer Cloud Computer:${token2}`,
          },
        ]),
      },
      {
        method: "GET",
        path: dnsPath,
        matches: (url) => expect(url.searchParams.get("name.exact")).toBe(homeWildcard),
        response: success([]),
      },
      // M3(a) Probe 1: removeRecords with NO appHostSuffix STILL removes managed wildcards in every managed zone.
      {
        method: "GET",
        path: dnsPath,
        matches: (url) => expect(url.searchParams.get("name.exact")).toBe(ccHost),
        response: success([
          {
            id: v4Id,
            name: ccHost,
            type: "A",
            content: addresses.ipv4,
            comment: `Opensteer Cloud Computer:${token1}`,
          },
        ]),
      },
      { method: "DELETE", path: `${dnsPath}/${v4Id}`, response: success({ id: v4Id }) },
      {
        method: "GET",
        path: appsDnsPath,
        matches: (url) => expect(url.searchParams.get("name.exact")).toBe(wildcard),
        response: success([
          {
            id: w4Id,
            name: wildcard,
            type: "A",
            content: addresses.ipv4,
            comment: `Opensteer Cloud Computer:${token2}`,
          },
        ]),
      },
      { method: "DELETE", path: `${appsDnsPath}/${w4Id}`, response: success({ id: w4Id }) },
      {
        method: "GET",
        path: dnsPath,
        matches: (url) => expect(url.searchParams.get("name.exact")).toBe(homeWildcard),
        response: success([]),
      },
    ],
    async (origin) => {
      const api = new CloudflareDns({
        token,
        zoneId,
        domain: "example.com",
        appsZone: { zoneId: appsZoneId, domain: "apps.example.net" },
        timeoutMs: 2000,
        baseUrl: new URL("/client/v4/", origin),
      });
      await api.ensureRecords(
        ccHost,
        addresses,
        signal,
        undefined,
        async (type, send) => {
          publishCalls.push(type);
          await send(tokens.shift()!);
        },
        appSuffix,
      );
      expect(publishCalls).toEqual(["A", "A", "AAAA", "AAAA"]);
      expect(await api.observeWrites(ccHost, signal, appSuffix)).toEqual([token1, token2]);
      const removedTokens: string[] = [];
      // M3(a): pass NO appHostSuffix on withdrawal; wildcard in appsZone is still removed.
      await api.removeRecords(ccHost, signal, undefined, async (t) => {
        removedTokens.push(t);
      });
      expect(removedTokens).toEqual([token1, token2]);
    },
  );
});

it("S1 + mismatch degradation + ID-derived withdrawal: skips mismatched wildcard while writing canonical, fails closed on foreign wildcard, and derives withdrawal label from Home ID", async () => {
  const appsZoneId = "5".repeat(32);
  const appsDnsPath = `/client/v4/zones/${appsZoneId}/dns_records`;
  const ccId = "cc_00000000-0000-4000-8000-000000000001" as const;
  const ccLabel = "cc-00000000-0000-4000-8000-000000000001";
  const ccHost = `${ccLabel}.example.com`;
  const appSuffix = `${ccLabel}.apps.example.net`;
  const wildcard = `*.${appSuffix}`;
  const w4Id = "3".repeat(32);
  await withServer(
    [
      // Mismatched suffixes (unset appsZone, extra labels, Home-domain suffix, wrong label, foreign domain)
      // degrade to apps-off: canonical record is still read/written; NO wildcard is touched.
      {
        method: "GET",
        path: dnsPath,
        matches: (url) => expect(url.searchParams.get("name.exact")).toBe(ccHost),
        response: success([
          {
            id: v4Id,
            name: ccHost,
            type: "A",
            content: addresses.ipv4,
            proxied: false,
            comment: "Opensteer Cloud Computer",
          },
          {
            id: v6Id,
            name: ccHost,
            type: "AAAA",
            content: addresses.ipv6,
            proxied: false,
            comment: "Opensteer Cloud Computer",
          },
        ]),
      },
      {
        method: "GET",
        path: dnsPath,
        matches: (url) => expect(url.searchParams.get("name.exact")).toBe(ccHost),
        response: success([
          {
            id: v4Id,
            name: ccHost,
            type: "A",
            content: addresses.ipv4,
            proxied: false,
            comment: "Opensteer Cloud Computer",
          },
          {
            id: v6Id,
            name: ccHost,
            type: "AAAA",
            content: addresses.ipv6,
            proxied: false,
            comment: "Opensteer Cloud Computer",
          },
        ]),
      },
      // Foreign record at a MATCHING wildcard still fails closed before writing canonical.
      {
        method: "GET",
        path: dnsPath,
        matches: (url) => expect(url.searchParams.get("name.exact")).toBe(ccHost),
        response: success([]),
      },
      {
        method: "GET",
        path: appsDnsPath,
        matches: (url) => expect(url.searchParams.get("name.exact")).toBe(wildcard),
        response: success([
          { id: v4Id, name: wildcard, type: "A", content: "198.51.100.1", comment: null },
        ]),
      },
      // Withdrawal derives wildcard label from Home ID even when hostname's first label differs.
      {
        method: "GET",
        path: dnsPath,
        matches: (url) =>
          expect(url.searchParams.get("name.exact")).toBe("legacy-host.example.com"),
        response: success([]),
      },
      {
        method: "GET",
        path: appsDnsPath,
        matches: (url) => expect(url.searchParams.get("name.exact")).toBe(wildcard),
        response: success([
          {
            id: w4Id,
            name: wildcard,
            type: "A",
            content: addresses.ipv4,
            proxied: false,
            comment: "Opensteer Cloud Computer",
          },
        ]),
      },
      { method: "DELETE", path: `${appsDnsPath}/${w4Id}`, response: success({ id: w4Id }) },
      {
        method: "GET",
        path: dnsPath,
        matches: (url) => expect(url.searchParams.get("name.exact")).toBe(`*.${ccHost}`),
        response: success([]),
      },
    ],
    async (origin) => {
      // With no appsZone configured, appHostSuffix degrades to apps-off (canonical written, wildcard skipped, mismatch returned).
      const withoutApps = cloudflare(origin);
      const outcomeNoApps = await withoutApps.ensureRecords(
        ccHost,
        addresses,
        signal,
        undefined,
        undefined,
        appSuffix,
        ccId as never,
      );
      expect(outcomeNoApps?.appHostSuffixMismatch).toBeDefined();

      const api = new CloudflareDns({
        token,
        zoneId,
        domain: "example.com",
        appsZone: { zoneId: appsZoneId, domain: "apps.example.net" },
        timeoutMs: 2000,
        baseUrl: new URL("/client/v4/", origin),
      });
      // S1 mismatch (extra label) degrades to apps-off and returns mismatch rather than throwing.
      const outcomeExtra = await api.ensureRecords(
        ccHost,
        addresses,
        signal,
        undefined,
        undefined,
        `${ccLabel}.extra.apps.example.net`,
        ccId as never,
      );
      expect(outcomeExtra?.appHostSuffixMismatch).toBeDefined();

      // Foreign record at a matching wildcard still fails closed before writing canonical.
      await expect(
        api.ensureRecords(
          ccHost,
          addresses,
          signal,
          undefined,
          undefined,
          appSuffix,
          ccId as never,
        ),
      ).rejects.toThrow("DNS name is already in use");

      // Withdrawal derives wildcard label from ccId even when hostname's first label differs.
      await api.removeRecords(
        "legacy-host.example.com",
        signal,
        undefined,
        undefined,
        undefined,
        ccId as never,
      );
    },
  );
});
