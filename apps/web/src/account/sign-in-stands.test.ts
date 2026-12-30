// @vitest-environment happy-dom
import { sessionExchangePath } from "@opensteer/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { leaveToSignIn, returnToPlace, signInStands } from "./sign-in-stands.js";
import { rememberSignedOutHere } from "./signed-out-here.js";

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
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("goes by what the computer says of the sign-in this browser holds", async () => {
  for (const stands of [true, false]) {
    home.mockResolvedValueOnce(Response.json({ stands }));
    expect(await signInStands()).toBe(stands ? "leaves" : "ended");
  }
  expect(home.mock.calls[0]?.[0]).toBe(new URL(sessionExchangePath, window.location.origin).href);
});

it("asks the person at once at an Opensteer that says no, or doesn't know the question", async () => {
  home.mockResolvedValueOnce(
    Response.json(
      { error: { code: "not_found", message: "Not found", retryable: false } },
      { status: 404 },
    ),
  );
  expect(await signInStands()).toBe("ended");
  expect(home).toHaveBeenCalledOnce();
});

describe("while the computer that answers is still starting", () => {
  const nothingYet = [
    async () => new Response("<!doctype html>", { status: 200 }),
    async () => new Response(null, { status: 404 }),
    async () => new Response("<!doctype html>", { status: 502 }),
    async () => Promise.reject(new TypeError("Failed to fetch")),
  ];

  it("goes on asking, and goes by its answer", async () => {
    vi.useFakeTimers();
    for (const none of nothingYet) home.mockImplementationOnce(none);
    home.mockImplementation(async () => Response.json({ stands: true }));
    const stands = signInStands();
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(stands).resolves.toBe("leaves");
    expect(home).toHaveBeenCalledTimes(nothingYet.length + 1);
  });

  it("asks the person after a minute without one", async () => {
    vi.useFakeTimers();
    home.mockImplementation(nothingYet[1]!);
    let answer: string | undefined;
    void signInStands().then((stands) => {
      answer = stands;
    });
    await vi.advanceTimersByTimeAsync(50_000);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    // It doesn't say that it ended: nobody knows.
    expect(answer).toBe("unsure");
  });
});

it("leaves once by itself, not in a circle", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  home.mockImplementation(async () => Response.json({ stands: true }));
  expect(await signInStands()).toBe("leaves");
  leaveToSignIn(website);
  expect(window.location.replace).toHaveBeenCalledExactlyOnceWith(website);
  // It came back, and Opensteer switched once more, or it came back without a sign-in: either
  // way nobody ended the one it holds, and it doesn't say so.
  returnToPlace();
  expect(await signInStands()).toBe("moved");
  // One that did end is said, however soon.
  home.mockImplementationOnce(async () => Response.json({ stands: false }));
  expect(await signInStands()).toBe("ended");
  // A later switch is another matter.
  vi.setSystemTime(Date.now() + 61_000);
  expect(await signInStands()).toBe("leaves");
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

it("keeps just the two ids of this request and leaves once for each request in this tab", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  home.mockImplementation(async () => Response.json({ stands: true }));
  const request = (id: string) =>
    `/mcp-authorization?request=${id.repeat(43)}&deploymentId=dep_00000000-0000-4000-8000-000000000001`;
  window.history.replaceState(null, "", request("r") + "&view=other#page");
  expect(await signInStands()).toBe("leaves");
  leaveToSignIn(website);
  window.history.replaceState(null, "", "/");
  returnToPlace();
  expect(at()).toBe(request("r"));
  expect(await signInStands()).toBe("moved");
  vi.setSystemTime(Date.now() + 61_000);
  window.history.replaceState(null, "", request("s"));
  expect(await signInStands()).toBe("leaves");
  leaveToSignIn(website);
  vi.setSystemTime(Date.now() + 61_000);
  window.history.replaceState(null, "", "/");
  returnToPlace();
  expect(at()).toBe(request("s"));
  expect(await signInStands()).toBe("review");
  window.history.replaceState(null, "", request("r"));
  expect(await signInStands()).toBe("review");
  expect(home).toHaveBeenCalledTimes(5);
});

it("ends the first task in this tab when its session ends", () => {
  window.history.replaceState(null, "", "/?group=2#job=My%20notes");
  leaveToSignIn(website);
  window.history.replaceState(null, "", "/?group=3#job=Next");
  rememberSignedOutHere();
  expect(at()).toBe("/?group=3");
  expect(window.sessionStorage.getItem("opensteer.left-to-sign-in") ?? "").not.toContain("#job=");
  window.history.replaceState(null, "", "/");
  returnToPlace();
  expect(at()).toBe("/?group=2");
});

it("keeps ordinary fragments across a session ending", () => {
  window.history.replaceState(null, "", "/tasks/thr_1#top");
  rememberSignedOutHere();
  expect(at()).toBe("/tasks/thr_1#top");
});

it("keeps the place alone on a switch before a draft has a signed-in owner", () => {
  window.history.replaceState(null, "", "/?group=4#job=Notes");
  leaveToSignIn(website);
  window.history.replaceState(null, "", "/");
  returnToPlace();
  expect(at()).toBe("/?group=4");
});

it("brings an owned first task back once, only on a prompt return", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  window.history.replaceState({ firstTaskFor: "draft-a" }, "", "/?group=4#job=Notes");
  leaveToSignIn(website);
  window.history.replaceState(null, "", "/");
  returnToPlace();
  expect(at()).toBe("/?group=4#job=Notes");
  expect(window.history.state?.firstTaskFor).toBe("draft-a");
  leaveToSignIn(website);
  vi.setSystemTime(Date.now() + 61_000);
  window.history.replaceState(null, "", "/");
  returnToPlace();
  expect(at()).toBe("/?group=4");
});
