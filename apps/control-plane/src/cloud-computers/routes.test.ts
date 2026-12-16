import { describe, expect, it } from "vitest";
import { BootRateLimit } from "./routes.js";

function request(source: string, ip = "10.20.0.1") {
  return { ip, headers: { "x-forwarded-for": source } };
}

describe("computer callback limits", () => {
  it("uses the rightmost external hop only behind trusted proxies", () => {
    const limit = new BootRateLimit(1);
    expect(limit.allow("home", request("198.51.100.1, 35.191.0.2"))).toBe(true);
    expect(limit.allow("home", request("198.51.100.2, 198.51.100.1", "10.20.0.2"))).toBe(false);
    expect(limit.allow("home", request("198.51.100.2"))).toBe(true);
    expect(limit.allow("home", request("198.51.100.3", "198.51.100.1"))).toBe(false);
  });

  it("bounds changing IDs without blocking another source behind the proxy", () => {
    const limit = new BootRateLimit();
    const source = request("198.51.100.1");
    for (let n = 0; n < 1200; n++) expect(limit.allow(String(n), source)).toBe(true);
    expect(limit.allow("new", source)).toBe(false);
    expect(limit.allow("new", request("198.51.100.2"))).toBe(true);
  });

  it("evicts the oldest counters when full", () => {
    const limit = new BootRateLimit(1);
    const allow = (n: number) => limit.allow("home", request(`2001:db8::${n.toString(16)}`));
    for (let n = 1; n <= 20_000; n++) if (!allow(n)) throw new Error("early refusal");
    expect(allow(20_001)).toBe(true);
    expect(allow(2)).toBe(false);
    expect(allow(1)).toBe(true);
  });
});
