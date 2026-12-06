import { withTimeout } from "@opensteer/shared/withTimeout";
import { describe, expect, it, vi } from "vitest";
import {
  createHomeUiUpdates,
  registerHomeUiHost,
  type ExpoUpdatesPort,
  type HomeUiOverrideOwner,
} from "./home-ui-updates.js";

type Override = { updateUrl: string; requestHeaders: Record<string, string> } | null;
type Check = Awaited<ReturnType<ExpoUpdatesPort["checkForUpdateAsync"]>>;

const buildId = "uib_5b0d8a46-2f1e-4c3a-9d7b-0e6f4a2c1b39";
const updateId = "5B0D8A46-2F1E-4C3A-9D7B-0E6F4A2C1B39";

/** expo-updates as the app sees it, recording what it was told. */
function fakeUpdates(
  options: {
    running?: "embedded" | "downloaded" | "emergency";
    override?: Override;
    /** The Home on record as the override's, from an earlier launch. */
    owner?: string;
    check?: (override: Override) => Promise<Check>;
  } = {},
) {
  const calls: string[] = [];
  let override: Override = options.override ?? null;
  let owner: string | null = options.owner ?? null;
  const running = options.running ?? "embedded";
  const updates: ExpoUpdatesPort = {
    isEnabled: true,
    isEmbeddedLaunch: running === "embedded",
    isEmergencyLaunch: running === "emergency",
    updateId: running === "downloaded" ? updateId : null,
    runtimeVersion: "runtime",
    setUpdateURLAndRequestHeadersOverride: (next) => {
      override = next;
      calls.push(next === null ? "override:none" : `override:${next.updateUrl}`);
    },
    checkForUpdateAsync: async () => {
      calls.push("check");
      return (options.check ?? (async () => ({ isAvailable: true, isRollBackToEmbedded: false })))(
        override,
      );
    },
    fetchUpdateAsync: async () => {
      calls.push("fetch");
      return { isNew: true };
    },
    reloadAsync: async () => {
      calls.push("reload");
    },
  };
  const ownerFile: HomeUiOverrideOwner = {
    read: async () => owner,
    write: async (next) => {
      owner = next;
    },
  };
  return { updates, ownerFile, calls, override: () => override, owner: () => owner };
}

/** One attached Home: its credential route, reached through the attachment's transport. */
function home(
  origin: string,
  answer: () => Promise<Response> = async () => keyResponse(origin, buildId),
) {
  const client = {};
  const requests: { url: string; headers: Record<string, string> }[] = [];
  registerHomeUiHost(client, {
    origin,
    fetch: async (input, init) => {
      requests.push({ url: String(input), headers: { ...(init?.headers as object) } });
      return answer();
    },
  });
  return { client, requests };
}

function keyResponse(origin: string, build: string | null): Response {
  return Response.json({
    requestHeaders: { "opensteer-ui-updates": `key-for-${origin}` },
    buildId: build,
  });
}

const ios = (
  fake: { updates: ExpoUpdatesPort; ownerFile: HomeUiOverrideOwner },
  report?: (error: unknown) => void,
) =>
  createHomeUiUpdates({
    updates: fake.updates,
    owner: fake.ownerFile,
    platform: "ios",
    ...(report ? { report } : {}),
  });

describe("following the attached Home's mobile UI", () => {
  it("points expo-updates at a Home that serves this phone a build, checks and downloads for next launch", async () => {
    const fake = fakeUpdates();
    const homeUi = ios(fake);
    const a = home("https://home.example");
    homeUi.follow("dep_a", a.client);
    await homeUi.idle();
    // The phone says which binary it runs: the Home answers for it, and learns it.
    expect(a.requests).toEqual([
      {
        url: "https://home.example/v1/ui/mobile/expo/credential",
        headers: {
          accept: "application/json",
          "expo-platform": "ios",
          "expo-runtime-version": "runtime",
        },
      },
    ]);
    expect(fake.override()).toEqual({
      updateUrl: "https://home.example/v1/ui/mobile/expo",
      requestHeaders: { "opensteer-ui-updates": "key-for-https://home.example" },
    });
    // Whose override it is outlives this launch.
    expect(fake.owner()).toBe("dep_a");
    // Downloaded, never reloaded: the build opens on the next launch.
    expect(fake.calls).toEqual([
      "override:https://home.example/v1/ui/mobile/expo",
      "check",
      "fetch",
    ]);
  });

  it("never points expo-updates at a Home that serves this phone the standard interface", async () => {
    const fake = fakeUpdates();
    const homeUi = ios(fake);
    homeUi.follow(
      "dep_a",
      home("https://a.example", async () => keyResponse("https://a.example", null)).client,
    );
    await homeUi.idle();
    expect(fake.calls).toEqual(["override:none"]);
  });

  it("asks nothing more when the phone already runs the build the Home names", async () => {
    const fake = fakeUpdates({ running: "downloaded", owner: "dep_a" });
    const homeUi = ios(fake);
    homeUi.follow("dep_a", home("https://a.example").client);
    await homeUi.idle();
    // The same override the running build was fetched under, so it stays launchable.
    expect(fake.calls).toEqual(["override:https://a.example/v1/ui/mobile/expo"]);
  });

  it("follows the Home the phone switched to, and only that one", async () => {
    const fake = fakeUpdates();
    const homeUi = ios(fake);
    const a = home("https://a.example");
    const b = home("https://b.example");
    homeUi.follow("dep_a", a.client);
    homeUi.follow("dep_b", b.client);
    await homeUi.idle();
    expect(a.requests).toEqual([]);
    expect(fake.override()?.updateUrl).toBe("https://b.example/v1/ui/mobile/expo");
    expect(fake.calls).toEqual(["override:https://b.example/v1/ui/mobile/expo", "check", "fetch"]);
  });

  it("reopens the standard interface before the phone attaches another Home than the build's", async () => {
    const override = { updateUrl: "https://a.example/v1/ui/mobile/expo", requestHeaders: {} };
    const fake = fakeUpdates({ running: "downloaded", override, owner: "dep_a" });
    const homeUi = ios(fake);
    await homeUi.select("dep_b");
    // Home A's build is never handed Home B: the reloaded, standard app attaches B instead.
    expect(await homeUi.admit("dep_b")).toBe(false);
    // Cleared once more right before the reload, whatever the owner file said.
    expect(fake.calls).toEqual(["override:none", "override:none", "reload"]);
    expect(fake.owner()).toBeNull();
    // Its own Home it may still attach.
    expect(await homeUi.admit("dep_a")).toBe(true);
  });

  it("attaches nothing of another Home when the reload into the standard interface fails", async () => {
    const override = { updateUrl: "https://a.example/v1/ui/mobile/expo", requestHeaders: {} };
    const fake = fakeUpdates({ running: "downloaded", override, owner: "dep_a" });
    fake.updates.reloadAsync = async () => {
      fake.calls.push("reload");
      throw new Error("No update to reload into.");
    };
    const reports: unknown[] = [];
    const homeUi = ios(fake, (error) => reports.push(error));
    await homeUi.select("dep_b");
    expect(await homeUi.admit("dep_b")).toBe(false);
    expect(await homeUi.admit("dep_b")).toBe(false);
    expect(fake.override()).toBeNull();
    expect(fake.calls.filter((call) => call === "reload")).toHaveLength(2);
    expect(reports).toHaveLength(2);

    // Reopened, the standard interface attaches it as usual.
    const reopened = fakeUpdates();
    expect(await ios(reopened).admit("dep_b")).toBe(true);
    expect(reopened.calls).toEqual([]);
  });

  it("keeps the running build when its own Home is followed again after being forgotten", async () => {
    // Back to the list and into the same Home: the build is still that Home's.
    const override = { updateUrl: "https://a.example/v1/ui/mobile/expo", requestHeaders: {} };
    const fake = fakeUpdates({ running: "downloaded", override, owner: "dep_a" });
    const homeUi = ios(fake);
    const a = home("https://a.example");
    homeUi.follow("dep_a", a.client);
    await homeUi.idle();
    homeUi.forget("dep_a");
    await homeUi.select("dep_a");
    expect(await homeUi.admit("dep_a")).toBe(true);
    homeUi.follow("dep_a", a.client);
    await homeUi.idle();
    expect(fake.calls).not.toContain("reload");
    expect(fake.owner()).toBe("dep_a");
    expect(fake.override()?.updateUrl).toBe("https://a.example/v1/ui/mobile/expo");
  });

  it("clears another Home's override when a Home is chosen, before it is dialed", async () => {
    // The stock app is running, but Home A's build was downloaded for the next launch.
    const override = { updateUrl: "https://a.example/v1/ui/mobile/expo", requestHeaders: {} };
    const fake = fakeUpdates({ override, owner: "dep_a" });
    const homeUi = ios(fake);
    await homeUi.select("dep_b");
    expect(fake.calls).toEqual(["override:none"]);
    expect(fake.owner()).toBeNull();
    expect(await homeUi.admit("dep_b")).toBe(true);

    // Choosing the override's own Home leaves it.
    const own = fakeUpdates({ override, owner: "dep_a" });
    await ios(own).select("dep_a");
    expect(own.calls).toEqual([]);
  });

  it("lets no follow of the Home left behind set its override after another is chosen", async () => {
    const fake = fakeUpdates();
    const homeUi = ios(fake);
    let answer!: (response: Response) => void;
    let asked!: () => void;
    const credentialAsked = new Promise<void>((resolve) => (asked = resolve));
    homeUi.follow(
      "dep_a",
      home("https://a.example", () => {
        asked();
        return new Promise<Response>((resolve) => (answer = resolve));
      }).client,
    );
    await withTimeout(credentialAsked, 1000, {
      timeoutError: () => new Error("The phone never asked Home A for its update key."),
    });
    await homeUi.select("dep_b");
    answer(keyResponse("https://a.example", buildId));
    await homeUi.idle();
    expect(fake.calls).toEqual([]);
    expect(fake.owner()).toBeNull();
  });

  it("keeps what is running when the Home cannot be reached or the check fails", async () => {
    const unreachable = fakeUpdates();
    const homeUi = ios(unreachable, () => undefined);
    homeUi.follow(
      "dep_a",
      home("https://a.example", async () => {
        throw new TypeError("Network request failed");
      }).client,
    );
    await homeUi.idle();
    expect(unreachable.calls).toEqual([]);

    const failing = fakeUpdates({
      check: async () => {
        throw new Error("The update server did not answer.");
      },
    });
    const reports: unknown[] = [];
    const again = ios(failing, (e) => reports.push(e));
    again.follow("dep_a", home("https://a.example").client);
    await again.idle();
    expect(failing.calls).toEqual(["override:https://a.example/v1/ui/mobile/expo", "check"]);
    expect(failing.override()?.updateUrl).toBe("https://a.example/v1/ui/mobile/expo");
    expect(reports).toHaveLength(1);
  });

  it("returns to the standard interface when the Home rolled back in between", async () => {
    const fake = fakeUpdates({
      // With an override, expo-updates has no embedded update to roll back to and says so.
      check: async () => ({
        isAvailable: false,
        isRollBackToEmbedded: false,
        reason: "rollbackNoEmbeddedConfiguration",
      }),
    });
    const homeUi = ios(fake);
    homeUi.follow("dep_a", home("https://a.example").client);
    await homeUi.idle();
    expect(fake.calls).toEqual([
      "override:https://a.example/v1/ui/mobile/expo",
      "check",
      "override:none",
    ]);
  });

  it("serves the standard interface when the Home refuses this phone an update key", async () => {
    const fake = fakeUpdates({ running: "downloaded", owner: "dep_a" });
    const homeUi = ios(fake);
    homeUi.follow(
      "dep_a",
      home("https://a.example", async () => Response.json({ error: {} }, { status: 403 })).client,
    );
    await homeUi.idle();
    expect(fake.calls).toEqual(["override:none"]);
  });

  it("keeps what is running while the Home is restarting or busy, and stops on a refusal", async () => {
    for (const status of [429, 500, 502, 503]) {
      const fake = fakeUpdates({ running: "downloaded", owner: "dep_a" });
      const homeUi = ios(fake);
      homeUi.follow(
        "dep_a",
        home("https://a.example", async () => new Response("busy", { status })).client,
      );
      await homeUi.idle();
      expect(fake.calls, `HTTP ${status}`).toEqual([]);
      expect(fake.owner()).toBe("dep_a");
    }
    for (const status of [401, 403, 404]) {
      const fake = fakeUpdates({ running: "downloaded", owner: "dep_a" });
      const homeUi = ios(fake);
      homeUi.follow(
        "dep_a",
        home("https://a.example", async () => Response.json({}, { status })).client,
      );
      await homeUi.idle();
      expect(fake.calls, `HTTP ${status}`).toEqual(["override:none"]);
      expect(fake.owner()).toBeNull();
    }
  });

  it("forgets the Home the phone signed out of or removed, and no other", async () => {
    const fake = fakeUpdates();
    const homeUi = ios(fake);
    homeUi.follow("dep_a", home("https://a.example").client);
    await homeUi.idle();
    homeUi.forget("dep_b");
    await homeUi.idle();
    expect(fake.override()).not.toBeNull();
    homeUi.forget("dep_a");
    await homeUi.idle();
    expect(fake.override()).toBeNull();
    expect(fake.owner()).toBeNull();
  });

  it("forgets a Home at once while its download is still out", async () => {
    const fake = fakeUpdates();
    let downloading!: () => void;
    const started = new Promise<void>((resolve) => (downloading = resolve));
    fake.updates.fetchUpdateAsync = () => {
      fake.calls.push("fetch");
      downloading();
      return new Promise(() => undefined);
    };
    const homeUi = ios(fake);
    homeUi.follow("dep_a", home("https://a.example").client);
    await withTimeout(started, 1000, {
      timeoutError: () => new Error("The phone never started the download."),
    });
    homeUi.forget("dep_a");
    // Not behind the download, which never ends: closing the app now leaves nothing of Home A.
    await vi.waitFor(
      () => {
        expect(fake.override()).toBeNull();
        expect(fake.owner()).toBeNull();
      },
      { timeout: 1000 },
    );
    expect(fake.calls).toEqual([
      "override:https://a.example/v1/ui/mobile/expo",
      "check",
      "fetch",
      "override:none",
    ]);
  });

  it("forgets a Home this launch never followed, when the override is the one it set", async () => {
    // A cold start: the Home that set the override is offline, or its session ended, so it was
    // never followed before the person signed out of it.
    const override = { updateUrl: "https://a.example/v1/ui/mobile/expo", requestHeaders: {} };
    const fake = fakeUpdates({ running: "downloaded", override, owner: "dep_a" });
    const homeUi = ios(fake);
    homeUi.forget("dep_b");
    await homeUi.idle();
    expect(fake.calls).toEqual([]);
    homeUi.forget("dep_a");
    await homeUi.idle();
    expect(fake.calls).toEqual(["override:none"]);
    expect(fake.owner()).toBeNull();
  });

  it("leaves the override of the Home it follows when another Home is forgotten", async () => {
    const fake = fakeUpdates({ owner: "dep_a" });
    const homeUi = ios(fake);
    homeUi.follow("dep_b", home("https://b.example").client);
    homeUi.forget("dep_a");
    await homeUi.idle();
    expect(fake.owner()).toBe("dep_b");
    expect(fake.override()?.updateUrl).toBe("https://b.example/v1/ui/mobile/expo");
  });

  it("does nothing for a mock Home or a build without updates", async () => {
    const fake = fakeUpdates();
    const mock = ios(fake);
    mock.follow("dep_mock", {});
    const disabled = fakeUpdates();
    const off = ios({ ...disabled, updates: { ...disabled.updates, isEnabled: false } });
    off.follow("dep_a", home("https://a.example").client);
    await Promise.all([mock.idle(), off.idle()]);
    expect(fake.calls).toEqual([]);
    expect(disabled.calls).toEqual([]);
  });
});

describe("the way back to the standard interface", () => {
  it("clears the Home's URL as soon as expo-updates fell back to the embedded bundle", async () => {
    // The Home told expo-updates "standard" at an earlier launch (or the build crashed), so
    // nothing under its URL was launchable and this, the embedded JavaScript, is running.
    const fallback = fakeUpdates({
      running: "emergency",
      override: { updateUrl: "https://a.example/v1/ui/mobile/expo", requestHeaders: {} },
      owner: "dep_a",
    });
    await ios(fallback).idle();
    expect(fallback.calls).toEqual(["override:none"]);
    expect(fallback.owner()).toBeNull();

    const normal = fakeUpdates({ running: "downloaded", owner: "dep_a" });
    await ios(normal).idle();
    expect(normal.calls).toEqual([]);
    expect(normal.owner()).toBe("dep_a");
  });

  it("opens the standard interface now when the person chose it here", async () => {
    const fake = fakeUpdates({ running: "downloaded", owner: "dep_a" });
    const homeUi = ios(fake);
    homeUi.follow("dep_a", home("https://a.example").client);
    await homeUi.idle();
    await homeUi.useStandard();
    expect(fake.calls).toEqual([
      "override:https://a.example/v1/ui/mobile/expo",
      "override:none",
      "reload",
    ]);

    // Already on the standard interface: nothing to reload into.
    const embedded = fakeUpdates();
    await ios(embedded).useStandard();
    expect(embedded.calls).toEqual(["override:none"]);
  });

  it("lets no follow still in flight point expo-updates back at the build", async () => {
    const fake = fakeUpdates({ running: "downloaded", owner: "dep_a" });
    const homeUi = ios(fake);
    let answer!: (response: Response) => void;
    let asked!: () => void;
    const credentialAsked = new Promise<void>((resolve) => (asked = resolve));
    const a = home("https://a.example", () => {
      asked();
      return new Promise<Response>((resolve) => (answer = resolve));
    });
    homeUi.follow("dep_a", a.client);
    await withTimeout(credentialAsked, 1000, {
      timeoutError: () => new Error("The phone never asked the Home for its update key."),
    });
    await homeUi.useStandard();
    answer(keyResponse("https://a.example", buildId));
    await homeUi.idle();
    expect(fake.calls).toEqual(["override:none", "reload"]);
    expect(fake.override()).toBeNull();
  });
});
