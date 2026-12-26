// @vitest-environment happy-dom
import { sessionExchangePath } from "@opensteer/protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { leaveToSignIn, returnToPlace, signInStands } from "./sign-in-stands.js";

const website = "https://app.opensteer.test/auth/sign-in?silent=1";
const at = () => `${window.location.pathname}${window.location.search}${window.location.hash}`;
const home = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

beforeEach(() => {
  home.mockReset();
  vi.stubGlobal("fetch", home);
  vi.spyOn(window.location, "replace").mockImplementation(() => {});
});
afterEach(() => {
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("goes by what the computer says of the sign-in this browser holds", async () => {
  for (const stands of [true, false]) {
    home.mockResolvedValueOnce(Response.json({ stands }));
    expect(await signInStands()).toBe(stands);
  }
  expect(home.mock.calls[0]?.[0]).toBe(new URL(sessionExchangePath, window.location.origin).href);
});

it("asks the person without an answer, and at an Opensteer that doesn't know the question", async () => {
  home.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  expect(await signInStands()).toBe(false);
  for (const response of [
    new Response("<!doctype html>", { status: 200 }),
    new Response(null, { status: 404 }),
    new Response(null, { status: 503 }),
  ]) {
    home.mockResolvedValueOnce(response);
    expect(await signInStands()).toBe(false);
  }
});

it("leaves once by itself, not in a circle", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  home.mockImplementation(async () => Response.json({ stands: true }));
  expect(await signInStands()).toBe(true);
  leaveToSignIn(website);
  expect(window.location.replace).toHaveBeenCalledExactlyOnceWith(website);
  // It came back without a sign-in.
  returnToPlace();
  expect(await signInStands()).toBe(false);
  // A later switch is another matter.
  vi.setSystemTime(Date.now() + 61_000);
  expect(await signInStands()).toBe(true);
});

it("brings the tab back to where it was, once", () => {
  window.history.replaceState(null, "", "/tasks/thr_1?view=files#top");
  leaveToSignIn(website);
  window.history.replaceState(null, "", "/");
  returnToPlace();
  expect(at()).toBe("/tasks/thr_1?view=files#top");
  window.history.replaceState(null, "", "/");
  returnToPlace();
  expect(at()).toBe("/");
  // Whoever opened another page meanwhile stays on it.
  leaveToSignIn(website);
  window.history.replaceState(null, "", "/settings/devices");
  returnToPlace();
  expect(at()).toBe("/settings/devices");
});
