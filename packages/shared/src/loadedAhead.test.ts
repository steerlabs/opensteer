import { expect, it } from "vitest";
import { isLoadedAhead } from "./loadedAhead.js";

it("knows a page a browser asks for before anyone has opened it", () => {
  for (const value of ["prefetch", "prefetch;prerender", "prefetch;anonymous-client-ip"])
    expect(isLoadedAhead({ "sec-purpose": value }), value).toBe(true);
  expect(isLoadedAhead({ purpose: "prefetch" })).toBe(true);
  expect(isLoadedAhead({})).toBe(false);
  expect(isLoadedAhead({ "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" })).toBe(false);
});
