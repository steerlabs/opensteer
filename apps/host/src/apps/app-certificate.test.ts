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
  // The Home's eligible set as the database would read it now.
  const names = new Set([published]);
  const eligible = vi.fn(async () => new Set(names));
  const app = Fastify();
  registerAppCertificateRoute(app, { ...options, eligible });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("No listener");
  return { app, eligible, names, port: address.port, own: `127.0.0.1:${address.port}` };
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
    expect(l.eligible).toHaveBeenCalledTimes(1);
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
    expect(l.eligible).toHaveBeenCalledTimes(1);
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

it("answers a real app yes through any flood of unknown names, at one read a second (the reviewer's probe)", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const l = await listener({ suffix });
  try {
    const name = (id: string) => `domain=${appOriginKey(id)}.${suffix}`;
    for (let n = 0; n < 25; n++) {
      const id = `app_${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;
      expect(await ask(l.port, name(id), { host: l.own })).toBe(404);
    }
    expect(await ask(l.port, name(published), { host: l.own })).toBe(204);
    expect(l.eligible.mock.calls.length).toBeLessThanOrEqual(2);
    // Asks that arrive together share one read.
    const reads = l.eligible.mock.calls.length;
    vi.setSystemTime(Date.now() + 1_100);
    const together = await Promise.all(
      Array.from({ length: 10 }, (_, n) =>
        ask(l.port, name(n % 2 ? published : unknown), { host: l.own }),
      ),
    );
    expect(together.filter((status) => status === 204)).toHaveLength(5);
    expect(l.eligible.mock.calls.length).toBe(reads + 1);
    // A deleted app stops being eligible within the second; a published one starts.
    l.names.delete(published);
    l.names.add(unknown);
    vi.setSystemTime(Date.now() + 1_100);
    expect(await ask(l.port, name(published), { host: l.own })).toBe(404);
    expect(await ask(l.port, name(unknown), { host: l.own })).toBe(204);
  } finally {
    vi.useRealTimers();
    await l.app.close();
  }
});

it("never says yes on a failed read, and keeps nothing of it", async () => {
  let fail = true;
  const failing = Fastify();
  registerAppCertificateRoute(failing, {
    suffix,
    eligible: async () => {
      if (fail) throw new Error("database unavailable");
      return new Set([published]);
    },
  });
  await failing.listen({ host: "127.0.0.1", port: 0 });
  try {
    const port = (failing.server.address() as { port: number }).port;
    const query = `domain=${appOriginKey(published)}.${suffix}`;
    expect(await ask(port, query, { host: `127.0.0.1:${port}` })).toBe(503);
    fail = false;
    expect(await ask(port, query, { host: `127.0.0.1:${port}` })).toBe(204);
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
