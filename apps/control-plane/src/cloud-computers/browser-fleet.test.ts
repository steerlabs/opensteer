import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import {
  firstFleet,
  fleetOf,
  fleetOfMain,
  newBrowserId,
  newBrowserOnlyDeployment,
  newClaim,
  secondFleet,
  publicFleet,
} from "./browser-fleet.js";
import {
  controllerBodies,
  wayTo,
  type BrowserControllerPort,
  type ControllerRequest,
} from "./cloud-browser.js";

const uuid = () => randomUUID();
// Every letter a UUID can have, where a mark would stand.
const allLetters = "abcdefab-cdef-4abc-8def-abcdefabcdef";

it("reads the service from the ID, and takes no ID of before for a marked one", () => {
  for (const id of [uuid(), "x-" + uuid(), allLetters, "x-" + allLetters, "b1", "x-b"])
    expect(fleetOf(id), id).toBe(firstFleet);
  for (const main of [true, false]) {
    const [first, second] = [newBrowserId(firstFleet, main), newBrowserId(secondFleet, main)];
    expect(first).toMatch(main ? /^[0-9a-f-]{36}$/u : /^x-[0-9a-f-]{36}$/u);
    expect(second).toMatch(main ? /^s-[0-9a-f-]{36}$/u : /^x-s-[0-9a-f-]{36}$/u);
    expect([fleetOf(first), fleetOf(second)]).toEqual([firstFleet, secondFleet]);
  }
  for (const id of ["t-" + uuid(), "x-t-" + uuid(), "x-x-" + uuid()])
    expect([firstFleet, secondFleet], id).not.toContain(fleetOf(id));
  expect(fleetOfMain(newBrowserOnlyDeployment())).toBe(secondFleet);
  expect(fleetOfMain("dep_" + uuid())).toBe(firstFleet);
});

it("names a claim on a marked browser as no Account of before names one", () => {
  const version = (claim: string) => claim[14];
  for (let n = 0; n < 100; n += 1) {
    expect(version(newClaim(firstFleet))).toBe("4");
    expect(version(newClaim(secondFleet))).toBe("8");
  }
  expect(newClaim(secondFleet)).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
});

const login = { proxy: "px1", username: "example", password: "dummy" };
/** One request of every kind there is. A new kind has to be written here. */
const requests = {
  "/first": (browser) => ({ browser, allocation: "a", who: "w", login, order: "1" }),
  "/open": (browser) => ({ browser, who: "w", login, order: "2" }),
  "/agent": (browser) => ({ browser, login, order: "3" }),
  "/end": (browser) => ({ browser, who: null, order: "4" }),
  "/stop": (browser) => ({ browser, order: "5", stopped: true }),
  "/close": (browser) => ({ browser, allocation: "a" }),
  "/exit": (browser) => ({
    browser,
    exit: { kind: "proxy" as const, endpointId: "px1", country: "US" },
  }),
  "/exit/read": (browser) => ({ browser }),
  "/endpoint/read": () => ({ endpointId: "px1" }),
  "/device": (owner) => ({ device: "d", owner, publicKey: "k" }),
  "/device/remove": () => ({ device: "d" }),
  "/device/beat": () => ({ device: "d" }),
} satisfies {
  [Path in ControllerRequest["path"]]: (
    browser: string,
  ) => Extract<ControllerRequest, { path: Path }>["body"];
};
const paths = Object.keys(controllerBodies) as ControllerRequest["path"][];
const named = paths.filter((path) => "browser" in requests[path]("b"));

function services() {
  const service = (name: string) =>
    vi.fn<BrowserControllerPort>(async ({ path }) =>
      path === "/endpoint/read" ? { endpoint: { requiresCleartextAuth: false } } : { from: name },
    );
  const [first, second] = [service("first"), service("second")];
  return { first, second, ways: [wayTo(firstFleet, first), wayTo(secondFleet, second)] as const };
}

it.each(named)("sends %s about a browser to its own service only", async (path) => {
  expect(paths.toSorted()).toEqual(Object.keys(requests).toSorted());
  for (const [browser, to] of [
    [uuid(), "first"],
    ["x-" + uuid(), "first"],
    ["s-" + uuid(), "second"],
    ["x-s-" + uuid(), "second"],
    ["t-" + uuid(), undefined],
  ] as const) {
    const { first, second, ways } = services();
    const request = { path, body: requests[path](browser) } as ControllerRequest;
    const answers = await Promise.all(ways.map((way) => way(request)));
    expect(answers, browser).toEqual(
      ["first", "second"].map((name) => (name === to ? { from: name } : { waiting: "opening" })),
    );
    // The login's own question goes where the login goes, before it, and nowhere else.
    const asked = "login" in request.body ? ["/endpoint/read", path] : [path];
    for (const [name, service] of Object.entries({ first, second })) {
      expect(
        service.mock.calls.map(([call]) => call.path),
        `${browser} ${name}`,
      ).toEqual(name === to ? asked : []);
      // The very request, not a copy with something added.
      if (name === to) expect(service.mock.calls.at(-1)![0]).toBe(request);
    }
  }
});

it.each(paths.filter((path) => path.startsWith("/device")))(
  "sends %s to the first service only",
  async (path) => {
    const { first, second, ways } = services();
    const request = { path, body: requests[path]("b") } as ControllerRequest;
    for (const way of ways) await way(request);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
  },
);

it.each([
  ["does not know", { endpoint: null }],
  ["takes unencrypted", { endpoint: { requiresCleartextAuth: true } }],
  ["says nothing of", undefined],
])("keeps a login for an exit the second service %s", async (_, answer) => {
  const second = vi.fn<BrowserControllerPort>(async () => answer);
  const path = "/open";
  const body = requests[path]("s-" + uuid());
  expect(await wayTo(secondFleet, second)({ path, body })).toHaveProperty("waiting");
  expect(second.mock.calls.map(([call]) => call)).toEqual([
    { path: "/endpoint/read", body: { endpointId: "px1" } },
  ]);
});

it("keeps public browsers and managed exits on their own service", async () => {
  const third = vi.fn<BrowserControllerPort>(async () => ({ ok: true }));
  const send = wayTo(publicFleet, third);
  expect(fleetOfMain(newBrowserOnlyDeployment(publicFleet))).toBe(publicFleet);
  expect(fleetOfMain("browser-only:t-" + uuid())).toBe("t");
  for (const main of [true, false]) {
    const browser = newBrowserId(publicFleet, main);
    expect(browser).toMatch(main ? /^p-/u : /^x-p-/u);
    for (const path of paths) {
      const request = { path, body: requests[path](browser) } as ControllerRequest;
      const { first, second, ways } = services();
      for (const way of ways) await way(request);
      if ("browser" in request.body) {
        expect(first).not.toHaveBeenCalled();
        expect(second).not.toHaveBeenCalled();
      }
      const expected = ["/stop", "/close", "/end"].includes(path);
      expect(await send(request)).toEqual(expected ? { ok: true } : { waiting: "opening" });
      expect(third).toHaveBeenCalledTimes(Number(expected));
      third.mockClear();
      for (const mark of [firstFleet, secondFleet, "q"]) {
        expect(
          await send({ path, body: requests[path](newBrowserId(mark, main)) } as ControllerRequest),
        ).toEqual({ waiting: "opening" });
      }
      expect(third).not.toHaveBeenCalled();
    }
  }
});
