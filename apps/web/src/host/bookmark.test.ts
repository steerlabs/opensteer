import { it, expect, vi, afterEach } from "vitest";
import { browserHomeWake } from "./bookmark.js";
afterEach(() => {
  vi.unstubAllGlobals();
});
it("ignores even a stale tab token without an enabled Host", () => {
  vi.stubGlobal("document", { querySelector: () => null });
  vi.stubGlobal("sessionStorage", { getItem: () => "old" });
  expect(browserHomeWake()).toEqual({});
});
it("returns a tokenless bookmark through the configured portal without sharing its path", () => {
  const replace = vi.fn(),
    setItem = vi.fn();
  vi.stubGlobal("document", {
    querySelector: () => ({ content: encodeURIComponent("https://portal.test") }),
  });
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem });
  vi.stubGlobal("location", {
    origin: "https://home.test",
    pathname: "/task",
    search: "?part=2",
    hash: "#latest",
    replace,
  });
  const options = browserHomeWake();
  expect(options.homeWake).toBeUndefined();
  options.bookmark!();
  expect(setItem).toHaveBeenCalledWith("opensteer:bookmark", "/task?part=2#latest");
  expect(replace).toHaveBeenCalledWith(
    "https://portal.test/home-return?origin=https%3A%2F%2Fhome.test",
  );
});
