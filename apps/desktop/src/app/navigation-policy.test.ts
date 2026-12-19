import { describe, expect, it } from "vitest";
import {
  attachedHostOrigin,
  DesktopAppOriginPolicy,
  HostOriginPolicy,
  ServiceOriginPolicy,
} from "./navigation-policy.js";

it("lets only the current attachment answer an attachment lookup", async () => {
  type Selected = {
    readonly resolved: {
      readonly key: string;
      readonly origin: string;
      readonly appHostSuffix?: string;
    };
  };
  let key = "first";
  let finish!: (selected: Selected) => void;
  const transport = {
    current: () => new Promise<Selected>((resolve) => (finish = resolve)),
    currentKey: () => key,
  };
  const late = attachedHostOrigin(transport);
  key = "second";
  finish({ resolved: { key: "first", origin: "https://first.test" } });
  await expect(late).resolves.toBeNull();
  const current = attachedHostOrigin(transport);
  finish({ resolved: { key: "second", origin: "https://second.test" } });
  await expect(current).resolves.toEqual({ origin: "https://second.test" });
  const networked = attachedHostOrigin(transport);
  finish({
    resolved: { key: "second", origin: "https://home.test", appHostSuffix: "apps.home.test" },
  });
  await expect(networked).resolves.toEqual({
    origin: "https://home.test",
    appHostSuffix: "apps.home.test",
  });
});

describe("DesktopAppOriginPolicy", () => {
  it("allows only bundled app documents and inert local resources", () => {
    const policy = new DesktopAppOriginPolicy();
    expect(policy.allowsNavigation("app://opensteer/workspaces/one#thread")).toBe(true);
    expect(policy.allowsNavigation("app://attacker/workspaces/one")).toBe(false);
    expect(policy.allowsNavigation("https://opensteer.example.test")).toBe(false);
    expect(policy.allowsNavigation("file:///etc/passwd")).toBe(false);
    expect(policy.allowsNetworkRequest("app://opensteer/assets/app.js")).toBe(true);
    expect(policy.allowsNetworkRequest("blob:app://opensteer/asset-id")).toBe(true);
    expect(policy.allowsNetworkRequest("data:image/png;base64,AA==")).toBe(true);
    expect(policy.allowsNetworkRequest("https://opensteer.example.test/v1/bootstrap")).toBe(false);
    expect(policy.allowsNetworkRequest("wss://opensteer.example.test/v1/realtime")).toBe(false);
  });
});

describe("ServiceOriginPolicy", () => {
  it("allows only HTTP requests to its exact service origin", () => {
    const policy = new ServiceOriginPolicy(new URL("https://accounts.opensteer.com"));

    expect(policy.allowsNetworkRequest("https://accounts.opensteer.com/oauth/token")).toBe(true);
    expect(policy.allowsNetworkRequest("https://accounts.opensteer.com.evil.test/")).toBe(false);
    expect(policy.allowsNetworkRequest("https://beta.opensteer.com/")).toBe(false);
    expect(policy.allowsNetworkRequest("wss://accounts.opensteer.com/socket")).toBe(false);
    expect(policy.allowsNetworkRequest("data:text/plain,secret")).toBe(false);
  });
});

describe("HostOriginPolicy", () => {
  it("allows only exact-origin documents and network transports", () => {
    const policy = new HostOriginPolicy(new URL("https://opensteer.example.test"));
    expect(policy.allowsNavigation("https://opensteer.example.test/workspaces/one")).toBe(true);
    expect(policy.allowsNavigation("https://opensteer.example.test.attacker.test/")).toBe(false);
    expect(policy.allowsNavigation("javascript:alert(1)")).toBe(false);
    expect(policy.allowsNetworkRequest("wss://opensteer.example.test/v1/realtime")).toBe(true);
    expect(policy.allowsNetworkRequest("https://cdn.example.test/script.js")).toBe(false);
    expect(policy.allowsNetworkRequest("file:///tmp/credential")).toBe(false);
    expect(
      policy.allowsNetworkRequest("blob:https://opensteer.example.test/asset-identifier"),
    ).toBe(true);
    expect(policy.allowsNetworkRequest("data:image/png;base64,AA==")).toBe(true);
  });

  it("does not treat secure and plaintext WebSockets as the same origin", () => {
    const policy = new HostOriginPolicy(new URL("http://127.0.0.1:4310"));
    expect(policy.allowsNetworkRequest("ws://127.0.0.1:4310/v1/realtime")).toBe(true);
    expect(policy.allowsNetworkRequest("wss://127.0.0.1:4310/v1/realtime")).toBe(false);
  });
});

it("limits real app frames and worker traffic to the current attachment", () => {
  const policy = new DesktopAppOriginPolicy();
  const key = "a".repeat(26);
  const dep = "11111111111141118111111111111111";
  const origin = `https://${key}-${dep}.example.test`;
  policy.setAttachedHost({
    origin: "https://connect-11111111-1111-4111-8111-111111111111.example.test",
  });
  const frame = { url: "app://opensteer", resourceType: "subFrame" };
  expect(policy.allowsNetworkRequest(origin + "/?opensteer-ticket=test", frame)).toBe(true);
  expect(policy.allowsNetworkRequest(origin.replace(dep, "2".repeat(32)), frame)).toBe(false);
  expect(policy.allowsNetworkRequest(origin + ".evil.test", frame)).toBe(false);
  expect(
    policy.allowsNetworkRequest(origin.replace(dep, "2".repeat(32)), {
      url: origin,
      resourceType: "xhr",
      initiatorOrigin: origin,
    }),
  ).toBe(false);
  expect(policy.allowsNetworkRequest(origin, { ...frame, resourceType: "xhr" })).toBe(false);
  for (const url of [
    "https://api.example.test/data",
    "http://api.example.test/data",
    "wss://api.example.test/ws",
    "ws://api.example.test/ws",
  ]) {
    expect(
      policy.allowsNetworkRequest(url, { url: "", resourceType: "xhr", initiatorOrigin: origin }),
    ).toBe(true);
    expect(
      policy.allowsNetworkRequest(url, {
        url: "",
        resourceType: "xhr",
        initiatorOrigin: "app://opensteer",
      }),
    ).toBe(false);
  }
  expect(policy.allowsNavigation(origin + "/next", origin)).toBe(true);
  expect(policy.allowsNavigation("https://elsewhere.test", origin)).toBe(false);
  policy.setAttachedHost({ origin: "http://127.0.0.1:4310" });
  expect(policy.allowsNetworkRequest(origin, frame)).toBe(false);
  expect(policy.allowsNetworkRequest(`http://${key}.localhost:4310/`, frame)).toBe(true);
  expect(policy.allowsNetworkRequest(`http://${key}.localhost:4311/`, frame)).toBe(false);
  expect(policy.allowsNetworkRequest(`http://${key}.localhost.evil.test:4310/`, frame)).toBe(false);
  policy.setAttachedHost(null);
  expect(policy.allowsNetworkRequest(`http://${key}.localhost:4310/`, frame)).toBe(false);
});

it("frames a networked Home's apps exactly at its verified suffix, and nothing once it is gone", () => {
  const policy = new DesktopAppOriginPolicy();
  const key = "a".repeat(26);
  const suffix = "cc-1234.apps.example.net";
  const origin = `https://${key}.${suffix}`;
  const frame = { url: "app://opensteer", resourceType: "subFrame" };
  // Before the verified attachment says where its apps are, none is framed.
  policy.setAttachedHost({ origin: "https://cc-1234.example.test" });
  expect(policy.allowsNetworkRequest(origin + "/?opensteer-ticket=test", frame)).toBe(false);
  policy.setAttachedHost({ origin: "https://cc-1234.example.test", appHostSuffix: suffix });
  expect(policy.allowsNetworkRequest(origin + "/?opensteer-ticket=test", frame)).toBe(true);
  expect(policy.isPublishedApp(origin + "/")).toBe(true);
  for (const other of [
    `https://${key}.cc-5678.apps.example.net/`,
    `https://x.${key}.${suffix}/`,
    `https://${key}.${suffix}.evil.test/`,
    `https://${key}.${suffix}:8443/`,
    `https://${key}.${suffix}./`,
    `http://${key}.${suffix}/`,
    `https://user@${key}.${suffix}/`,
    `https://${"b".repeat(25)}.${suffix}/`,
    `http://${key}.localhost:4310/`,
    `https://${key}-11111111111141118111111111111111.example.test/`,
  ])
    expect(policy.allowsNetworkRequest(other, frame)).toBe(false);
  // The app's own requests and same-app navigation, as for any attached app.
  expect(
    policy.allowsNetworkRequest("https://api.example.test/data", {
      url: "",
      resourceType: "xhr",
      initiatorOrigin: origin,
    }),
  ).toBe(true);
  expect(policy.allowsNavigation(origin + "/next", origin)).toBe(true);
  expect(policy.allowsNavigation(`https://${"c".repeat(26)}.${suffix}/`, origin)).toBe(false);
  // Invalidated: nothing of it is framed.
  policy.setAttachedHost(null);
  expect(policy.allowsNetworkRequest(origin, frame)).toBe(false);
  policy.setAttachedHost({ origin: "https://cc-1234.example.test" });
  expect(policy.allowsNetworkRequest(origin, frame)).toBe(false);
  // A Home at a port of its own has its apps at that port, and only there.
  policy.setAttachedHost({ origin: "https://cc-1234.example.test:8443", appHostSuffix: suffix });
  expect(
    policy.allowsNetworkRequest(`https://${key}.${suffix}:8443/?opensteer-ticket=t`, frame),
  ).toBe(true);
  for (const other of [
    origin + "/",
    `https://${key}.${suffix}:443/`,
    `https://${key}.${suffix}:9443/`,
  ])
    expect(policy.allowsNetworkRequest(other, frame)).toBe(false);
});

it("lets a Home's own UI load and ask for the microphone, but not for USB devices", () => {
  const policy = new DesktopAppOriginPolicy();
  const home = "app://home-ui-00000000-0000-4000-8000-00000000000a";
  expect(policy.allowsNavigation(`${home}/workspaces`)).toBe(true);
  expect(policy.allowsNetworkRequest(`${home}/assets/app.js`)).toBe(true);
  expect(policy.allowsNetworkRequest(`blob:${home}/1e2d`)).toBe(true);
  expect(policy.allowsNetworkRequest(`${home}.evil/assets/app.js`)).toBe(false);
  expect(policy.allowsNetworkRequest("app://home-ui/assets/app.js")).toBe(false);
  for (const origin of ["app://opensteer", "app://opensteer/", home, `${home}/`])
    expect(policy.isUiOrigin(origin), origin).toBe(true);
  for (const origin of [`${home}/x`, "app://home-ui/", "app://other/", "https://home-ui/"])
    expect(policy.isUiOrigin(origin), origin).toBe(false);
  // Phone setup over USB is Opensteer's own UI's alone.
  expect(policy.isAppOrigin("app://opensteer/")).toBe(true);
  expect(policy.isAppOrigin(`${home}/`)).toBe(false);
});

it("blocks embedded plugin frames and cross-origin pages from app:// /host/ and /media/ routes", () => {
  const policy = new DesktopAppOriginPolicy();
  const key = "a".repeat(26);
  const pluginOrigin = `http://${key}.localhost:4310`;
  const homeA = "app://home-ui-00000000-0000-4000-8000-00000000000a";
  const homeB = "app://home-ui-00000000-0000-4000-8000-00000000000b";
  policy.setAttachedHost({ origin: "http://127.0.0.1:4310" });

  for (const target of [
    "app://opensteer/media/dep_00000000-0000-4000-8000-00000000000b/tok/img.png",
    "app://opensteer/host/dep_00000000-0000-4000-8000-00000000000b/v1/rpc/x",
    `${homeA}/media/dep_00000000-0000-4000-8000-00000000000a/tok/img.png`,
    `${homeA}/host/dep_00000000-0000-4000-8000-00000000000a/v1/rpc/x`,
  ]) {
    for (const initiatorOrigin of [pluginOrigin, "opensteer-app://view", "null", homeB]) {
      expect(
        policy.allowsNetworkRequest(target, {
          url: `${initiatorOrigin}/`,
          resourceType: "image",
          initiatorOrigin,
        }),
        `${initiatorOrigin} -> ${target}`,
      ).toBe(false);
    }
  }
  expect(
    policy.allowsNetworkRequest(
      "app://opensteer/media/dep_00000000-0000-4000-8000-00000000000b/tok/img.png",
      { url: "app://opensteer/", resourceType: "image", initiatorOrigin: "app://opensteer" },
    ),
  ).toBe(true);
  expect(
    policy.allowsNetworkRequest(`${homeA}/host/dep_00000000-0000-4000-8000-00000000000a/v1/rpc/x`, {
      url: `${homeA}/`,
      resourceType: "xhr",
      initiatorOrigin: homeA,
    }),
  ).toBe(true);
  expect(
    policy.allowsNetworkRequest(
      "app://opensteer/media/dep_00000000-0000-4000-8000-00000000000b/tok/img.png",
      { url: `${homeA}/`, resourceType: "image", initiatorOrigin: homeA },
    ),
  ).toBe(false);
});

it("admits one browser frame origin per lease for that window, its door redirect and own transports", () => {
  const policy = new DesktopAppOriginPolicy();
  const origin = "https://r0123456789abcdef01234567.h1.browsers.example";
  const entry = origin + "/source/slot-3/browser.html";
  const path = origin + "/s/example/source/slot-3/browser.html";
  const ui = {
    windowId: 17,
    url: "app://opensteer/",
    resourceType: "subFrame",
    initiatorOrigin: "app://opensteer",
  };
  const child = { ...ui, url: path, initiatorOrigin: origin, resourceType: "webSocket" };
  expect(policy.allowsNetworkRequest(entry, ui)).toBe(false);
  expect(() => policy.setBrowserOrigin(17, "wrong", path)).toThrow();
  policy.setBrowserOrigin(17, "person", origin);
  policy.setBrowserOrigin(17, "watch", origin);
  expect(policy.browserEntry(17, entry + "?door=example")).toBe(entry);
  expect(policy.browserRedirect(17, entry, path + "?tab=t1")).toBe(true);
  expect(policy.browserRedirect(17, entry, path.replace("slot-3", "slot-4"))).toBe(false);
  expect(policy.browserRedirect(17, entry, path.replace("h1.", "h2."))).toBe(false);
  for (const target of [entry, path]) {
    expect(policy.allowsNetworkRequest(target, ui)).toBe(true);
    expect(policy.allowsNetworkRequest(target, { ...ui, resourceType: "mainFrame" })).toBe(false);
    expect(policy.allowsNetworkRequest(target, { ...ui, windowId: 18 })).toBe(false);
  }
  expect(policy.allowsNetworkRequest(origin + "/not-the-frame", ui)).toBe(false);
  expect(policy.allowsNetworkRequest(origin.replace("https:", "wss:") + "/control", child)).toBe(
    true,
  );
  expect(policy.allowsNetworkRequest("wss://other.example/control", child)).toBe(false);
  expect(policy.allowsNetworkRequest("app://opensteer/host/", child)).toBe(false);
  policy.setBrowserOrigin(17, "person", null);
  expect(policy.allowsNetworkRequest(entry, ui)).toBe(true);
  policy.clearBrowserOrigins(17);
  expect(policy.allowsNetworkRequest(entry, ui)).toBe(false);
});

it("allows Chromium's embedded PDF viewer and only its own internal resources", () => {
  const policy = new DesktopAppOriginPolicy();
  const viewer = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai";
  const frame = { url: "about:blank", resourceType: "subFrame" };
  const script = { ...frame, resourceType: "script", initiatorOrigin: viewer };
  expect(policy.allowsNetworkRequest(viewer + "/index.html", frame)).toBe(true);
  expect(
    policy.allowsNetworkRequest(viewer + "/index.html", { ...frame, resourceType: "mainFrame" }),
  ).toBe(false);
  expect(
    policy.allowsNetworkRequest(
      "chrome-extension://abcdefghijklmnopabcdefghijklmnop/index.html",
      frame,
    ),
  ).toBe(false);
  for (const path of [viewer + "/main.js", "chrome://resources/js/assert.js"]) {
    expect(policy.allowsNetworkRequest(path, script)).toBe(true);
    expect(
      policy.allowsNetworkRequest(path, { ...script, initiatorOrigin: "app://opensteer" }),
    ).toBe(false);
  }
  expect(policy.allowsNetworkRequest("chrome://settings/", script)).toBe(false);
});
