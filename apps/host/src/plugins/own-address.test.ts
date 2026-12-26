import { lookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import { expect, it, vi } from "vitest";
import { homeAddress, isThisComputer, leadsToThisComputer } from "./own-address.js";

vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  networkInterfaces: vi.fn(),
}));

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));

it("knows this Home by its names and by every address this computer has, at its own port", () => {
  vi.mocked(networkInterfaces).mockReturnValue({
    lo0: [{ address: "127.0.0.1" }],
    en0: [{ address: "192.168.1.20" }, { address: "fd00::20" }],
  } as never);
  const home = {
    origins: ["https://home.acme.com", "https://tim.example.ts.net"],
    loopbackPorts: [4317],
    appHostSuffix: "apps.acme.com",
  };
  const own = homeAddress(home, "https://engine.acme.com");
  for (const url of [
    "https://home.acme.com/v1/anything",
    "https://tim.example.ts.net",
    "https://crm.apps.acme.com",
    "https://engine.acme.com",
    "http://localhost:4317",
    "http://127.0.0.1:4317",
    "http://127.8.8.8:4317",
    "http://[::1]:4317",
    "http://0.0.0.0:4317",
    "http://192.168.1.20:4317",
    "http://[fd00::20]:4317",
  ])
    expect(own(url), url).toBe(true);
  // A service of the company's beside it on this computer, or on another one, is not the Home.
  for (const url of [
    "http://127.0.0.1:8080",
    "http://192.168.1.20",
    "http://192.168.1.21:4317",
    "https://crm.acme.com",
    "https://home.acme.com:8443",
  ])
    expect(own(url), url).toBe(false);
});

it("knows every address of this computer, however it is written, and lets the company's network be", () => {
  vi.mocked(networkInterfaces).mockReturnValue({
    lo0: [{ address: "127.0.0.1" }],
    en0: [{ address: "192.168.1.20" }, { address: "fd00::20" }],
  } as never);
  for (const host of [
    "localhost",
    "LOCALHOST.",
    "crm.localhost",
    "127.0.0.1",
    "127.8.8.8",
    "2130706433",
    "0x7f.1",
    "0.0.0.0",
    "0",
    "[::1]",
    "[::]",
    // IPv4 in IPv6: mapped, compatible, translated and through a gateway.
    "[::ffff:127.0.0.1]",
    "[::127.0.0.1]",
    "[::ffff:0:127.0.0.1]",
    "[64:ff9b::127.0.0.1]",
    "[::ffff:0.0.0.0]",
    "[::ffff:169.254.169.254]",
    "169.254.169.254",
    "[fe80::1]",
    // What listens on every interface answers here too.
    "192.168.1.20",
    "[fd00::20]",
    "[::ffff:192.168.1.20]",
  ])
    expect(isThisComputer(`http://${host}:5432/`), host).toBe(true);
  for (const host of [
    "crm.acme.com",
    "localhost.acme.com",
    "10.0.0.5",
    "172.16.4.4",
    "192.168.1.21",
    "100.64.0.9",
    "[fd00::21]",
    "[::ffff:10.0.0.5]",
    "8.8.8.8",
    "[2606:4700::1]",
  ])
    expect(isThisComputer(`https://${host}/`), host).toBe(false);
});

it("follows a name to where it leads, and doesn't know while nobody can look it up", async () => {
  vi.mocked(networkInterfaces).mockReturnValue({
    en0: [{ address: "192.168.1.20" }, { address: "fd00::20" }],
  } as never);
  const names: Record<string, readonly { address: string; family: number }[]> = {
    "loop.acme.com": [{ address: "127.0.0.1", family: 4 }],
    "loop6.acme.com": [{ address: "::1", family: 6 }],
    "mac.acme.com": [{ address: "192.168.1.20", family: 4 }],
    "both.acme.com": [
      { address: "10.0.0.5", family: 4 },
      { address: "fd00::20", family: 6 },
    ],
    "ai.acme.com": [{ address: "10.0.0.5", family: 4 }],
  };
  vi.mocked(lookup).mockImplementation((async (name: string) => {
    const found = names[name];
    if (!found) throw new Error(`getaddrinfo ENOTFOUND ${name}`);
    return found;
  }) as never);
  const leads = async (...hosts: string[]) =>
    Object.fromEntries(
      await Promise.all(
        hosts.map(async (host) => [host, await leadsToThisComputer(`https://${host}/v1`)] as const),
      ),
    );
  expect(
    await leads("loop.acme.com", "loop6.acme.com", "mac.acme.com", "both.acme.com", "localhost"),
  ).toEqual({
    "loop.acme.com": true,
    "loop6.acme.com": true,
    "mac.acme.com": true,
    "both.acme.com": true,
    localhost: true,
  });
  expect(await leads("ai.acme.com", "nowhere.acme.com", "10.0.0.5", "[fd00::21]")).toEqual({
    "ai.acme.com": false,
    "nowhere.acme.com": undefined,
    "10.0.0.5": false,
    "[fd00::21]": false,
  });
  // Nor does it wait longer than it may for a name server that takes its time.
  vi.useFakeTimers();
  try {
    vi.mocked(lookup).mockImplementation((() => new Promise(() => {})) as never);
    const asked = leadsToThisComputer("https://ai.acme.com/v1");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await asked).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});
