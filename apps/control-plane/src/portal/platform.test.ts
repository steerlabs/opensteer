import { describe, expect, it } from "vitest";
import { browserPlatform, deviceWord, isHandheld } from "./platform.js";

const agents = {
  android:
    "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36",
  ipad: "Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  iphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  linux:
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
  windows:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
} as const;

describe("which device a browser runs on", () => {
  it("reads the user agent", () => {
    for (const [platform, agent] of Object.entries(agents))
      expect(browserPlatform({ "user-agent": agent })).toBe(platform);
    expect(browserPlatform({})).toBe("other");
  });

  it("believes the platform hint over the user agent it reduced", () => {
    expect(browserPlatform({ "sec-ch-ua-platform": '"Windows"', "user-agent": agents.linux })).toBe(
      "windows",
    );
    expect(browserPlatform({ "sec-ch-ua-platform": '"Chrome OS"', "user-agent": "" })).toBe(
      "linux",
    );
    // An iPhone says so in its user agent, whatever it hints.
    expect(browserPlatform({ "sec-ch-ua-platform": '"macOS"', "user-agent": agents.iphone })).toBe(
      "iphone",
    );
  });

  it("never calls a device a Mac that isn't one", () => {
    expect(deviceWord("mac")).toBe("Mac");
    expect(deviceWord("windows")).toBe("PC");
    expect(deviceWord("linux")).toBe("computer");
    expect(deviceWord("other")).toBe("computer");
    expect(isHandheld("android")).toBe(true);
    expect(isHandheld("mac")).toBe(false);
  });
});
