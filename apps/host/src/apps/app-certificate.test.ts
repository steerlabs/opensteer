import Fastify from "fastify";
import { request } from "node:http";
import { expect, it, vi } from "vitest";
import { appOriginKey } from "@opensteer/shared/appFrame";
import { appCertificatePath, registerAppCertificateRoute } from "./app-certificate.js";

const suffix = "cc-1234.home-trial.example.test";
const published = "app_11111111-1111-4111-8111-111111111111";
const unknown = "app_22222222-2222-4222-8222-222222222222";

/** A GET straight to the listener over loopback TCP, with exactly these headers. */
function ask(port: number, query: string, headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const sent = request(
      { host: "127.0.0.1", port, path: `${appCertificatePath}?${query}`, headers, setHost: false },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    sent.once("error", reject);
    sent.end();
  });
}

async function listener(options: { readonly suffix?: string }) {
  const eligible = vi.fn(async (appId: string) => appId === published);
  const app = Fastify();
  registerAppCertificateRoute(app, { ...options, eligible });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  return { app, eligible, port: address.port, own: `127.0.0.1:${address.port}` };
}

it("answers the proxy's certificate question for an exact published name, and 404 for anything else", async () => {
  const l = await listener({ suffix });
  try {
    const domain = (value: string) => `domain=${encodeURIComponent(value)}`;
    expect(await ask(l.port, domain(`${appOriginKey(published)}.${suffix}`), { host: l.own })).toBe(
      204,
    );
    expect(await ask(l.port, domain(`${appOriginKey(unknown)}.${suffix}`), { host: l.own })).toBe(
      404,
    );
    expect(l.eligible).toHaveBeenCalledTimes(2);
    // Malformed names are refused before any read.
    for (const name of [
      suffix,
      `x.${appOriginKey(published)}.${suffix}`,
      `${appOriginKey(published)}.cc-5678.home-trial.example.test`,
      // Only the spelling the gateway hands out: no case, port or trailing dot of another kind.
      `${appOriginKey(published)}.${suffix}:443`,
      `${appOriginKey(published)}.${suffix}`.toUpperCase(),
      `${appOriginKey(published)}.${suffix}.`,
      `${appOriginKey(published)}.localhost`,
      "",
    ])
      expect(await ask(l.port, domain(name), { host: l.own })).toBe(404);
    expect(
      await ask(
        l.port,
        `${domain(`${appOriginKey(published)}.${suffix}`)}&${domain(`${appOriginKey(unknown)}.${suffix}`)}`,
        { host: l.own },
      ),
    ).toBe(404);
    expect(await ask(l.port, "", { host: l.own })).toBe(404);
    expect(l.eligible).toHaveBeenCalledTimes(2);
  } finally {
    await l.app.close();
  }
});

it("answers it only to a raw loopback peer that names the listener exactly and was not forwarded", async () => {
  const l = await listener({ suffix });
  try {
    const query = `domain=${appOriginKey(published)}.${suffix}`;
    // The Host guard: the Home's public name, another loopback spelling, another port.
    for (const host of [suffix, `localhost:${l.port}`, `127.0.0.1:${l.port + 1}`, "127.0.0.1"])
      expect(await ask(l.port, query, { host })).toBe(404);
    // The forwarding guard: what a proxy adds on the way from a public site.
    for (const forwarded of [
      { "x-forwarded-for": "203.0.113.9" },
      { "x-forwarded-host": suffix },
      { "x-forwarded-proto": "https" },
      { forwarded: "for=203.0.113.9" },
      { via: "1.1 caddy" },
      { "x-real-ip": "203.0.113.9" },
    ])
      expect(await ask(l.port, query, { host: l.own, ...forwarded })).toBe(404);
    // The peer guard: a peer that is not this machine's loopback, whatever it says.
    const remote = await l.app.inject({
      method: "GET",
      url: `${appCertificatePath}?${query}`,
      headers: { host: l.own },
      remoteAddress: "203.0.113.9",
    });
    expect(remote.statusCode).toBe(404);
    expect(remote.body).toBe("");
    expect(l.eligible).not.toHaveBeenCalled();
    expect(await ask(l.port, query, { host: l.own })).toBe(204);
  } finally {
    await l.app.close();
  }
});

it("bounds the reads a flood of well-shaped unknown names costs, and never says yes on a failed read", async () => {
  const l = await listener({ suffix });
  try {
    const statuses: number[] = [];
    for (let n = 0; n < 40; n++) {
      const id = `app_${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;
      statuses.push(await ask(l.port, `domain=${appOriginKey(id)}.${suffix}`, { host: l.own }));
    }
    // The burst is read; the rest are answered without a read, never with a 2xx.
    expect(l.eligible.mock.calls.length).toBeLessThanOrEqual(25);
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThan(0);
    expect(statuses.every((status) => status === 404 || status === 429)).toBe(true);
  } finally {
    await l.app.close();
  }
  const failing = Fastify();
  registerAppCertificateRoute(failing, {
    suffix,
    eligible: async () => {
      throw new Error("database unavailable");
    },
  });
  await failing.listen({ host: "127.0.0.1", port: 0 });
  try {
    const port = (failing.server.address() as { port: number }).port;
    expect(
      await ask(port, `domain=${appOriginKey(published)}.${suffix}`, { host: `127.0.0.1:${port}` }),
    ).toBe(503);
  } finally {
    await failing.close();
  }
});

it("certifies nothing on a Home without an app host suffix", async () => {
  const l = await listener({});
  try {
    expect(await ask(l.port, `domain=${appOriginKey(published)}.${suffix}`, { host: l.own })).toBe(
      404,
    );
    expect(l.eligible).not.toHaveBeenCalled();
  } finally {
    await l.app.close();
  }
});
