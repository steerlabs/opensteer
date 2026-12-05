import { describe, expect, it } from "vitest";
import {
  createHomeUiUpdates,
  registerHomeUiHost,
  type ExpoUpdatesPort,
} from "./home-ui-updates.js";

type Override = { updateUrl: string; requestHeaders: Record<string, string> } | null;
type Check = Awaited<ReturnType<ExpoUpdatesPort["checkForUpdateAsync"]>>;

/** expo-updates as the app sees it, recording what it was told. */
function fakeUpdates(
  options: {
    running?: "embedded" | "downloaded" | "emergency";
    check?: (override: Override) => Promise<Check>;
  } = {},
) {
  const calls: string[] = [];
  let override: Override = null;
  const running = options.running ?? "embedded";
  const updates: ExpoUpdatesPort = {
    isEnabled: true,
    isEmbeddedLaunch: running === "embedded",
    isEmergencyLaunch: running === "emergency",
    updateId: running === "downloaded" ? "5B0D8A46-2F1E-4C3A-9D7B-0E6F4A2C1B39" : null,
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
  };
  return { updates, calls, override: () => override };
}

/** One attached Home: its credential route, reached through the attachment's transport. */
function home(origin: string, answer: () => Promise<Response> = async () => keyResponse(origin)) {
  const client = {};
  const requests: string[] = [];
  registerHomeUiHost(client, {
    origin,
    fetch: async (input) => {
      requests.push(String(input));
      return answer();
    },
  });
  return { client, requests };
}

function keyResponse(origin: string): Response {
  return Response.json({ requestHeaders: { "opensteer-ui-updates": `key-for-${origin}` } });
}

describe("following the attached Home's mobile UI", () => {
  it("points expo-updates at the Home with its update key, checks and downloads for next launch", async () => {
    const fake = fakeUpdates();
    const homeUi = createHomeUiUpdates({ updates: fake.updates });
    const a = home("https://home.example");
    homeUi.follow("dep_a", a.client);
    await homeUi.idle();
    expect(a.requests).toEqual(["https://home.example/v1/ui/mobile/expo/credential"]);
    expect(fake.override()).toEqual({
      updateUrl: "https://home.example/v1/ui/mobile/expo",
      requestHeaders: { "opensteer-ui-updates": "key-for-https://home.example" },
    });
    // Downloaded, never reloaded: the build opens on the next launch.
    expect(fake.calls).toEqual([
      "override:https://home.example/v1/ui/mobile/expo",
      "check",
      "fetch",
    ]);
  });

  it("follows the Home the phone switched to, and only that one", async () => {
    const fake = fakeUpdates();
    const homeUi = createHomeUiUpdates({ updates: fake.updates });
    const a = home("https://a.example");
    const b = home("https://b.example");
    homeUi.follow("dep_a", a.client);
    homeUi.follow("dep_b", b.client);
    await homeUi.idle();
    expect(a.requests).toEqual([]);
    expect(fake.override()?.updateUrl).toBe("https://b.example/v1/ui/mobile/expo");
    expect(fake.calls).toEqual(["override:https://b.example/v1/ui/mobile/expo", "check", "fetch"]);
  });

  it("keeps what is running when the Home cannot be reached or the check fails", async () => {
    const unreachable = fakeUpdates();
    const homeUi = createHomeUiUpdates({ updates: unreachable.updates, report: () => undefined });
    homeUi.follow(
      "dep_a",
      home("https://a.example", async () => {
        throw new TypeError("Network request failed");
      }).client,
    );
    await homeUi.idle();
    expect(unreachable.calls).toEqual([]);

    const failing = fakeUpdates({
      running: "downloaded",
      check: async () => {
        throw new Error("The update server did not answer.");
      },
    });
    const reports: unknown[] = [];
    const again = createHomeUiUpdates({ updates: failing.updates, report: (e) => reports.push(e) });
    again.follow("dep_a", home("https://a.example").client);
    await again.idle();
    expect(failing.calls).toEqual(["override:https://a.example/v1/ui/mobile/expo", "check"]);
    // The override it set is the one the running build was fetched under: it still launches.
    expect(failing.override()?.updateUrl).toBe("https://a.example/v1/ui/mobile/expo");
    expect(reports).toHaveLength(1);
  });

  it("returns to the standard interface when the Home rolls the phone back", async () => {
    const fake = fakeUpdates({
      running: "downloaded",
      // With an override, expo-updates has no embedded update to roll back to and says so.
      check: async () => ({
        isAvailable: false,
        isRollBackToEmbedded: false,
        reason: "rollbackNoEmbeddedConfiguration",
      }),
    });
    const homeUi = createHomeUiUpdates({ updates: fake.updates });
    homeUi.follow("dep_a", home("https://a.example").client);
    await homeUi.idle();
    expect(fake.calls).toEqual([
      "override:https://a.example/v1/ui/mobile/expo",
      "check",
      "override:none",
    ]);
  });

  it("keeps a running build the Home says is current, and clears the way to stock otherwise", async () => {
    const current = fakeUpdates({
      running: "downloaded",
      check: async () => ({
        isAvailable: false,
        isRollBackToEmbedded: false,
        reason: "noUpdateAvailableOnServer",
      }),
    });
    const keeping = createHomeUiUpdates({ updates: current.updates });
    keeping.follow("dep_a", home("https://a.example").client);
    await keeping.idle();
    expect(current.override()).not.toBeNull();

    const stock = fakeUpdates({
      running: "embedded",
      check: async () => ({
        isAvailable: false,
        isRollBackToEmbedded: false,
        reason: "noUpdateAvailableOnServer",
      }),
    });
    const clearing = createHomeUiUpdates({ updates: stock.updates });
    clearing.follow("dep_a", home("https://a.example").client);
    await clearing.idle();
    expect(stock.override()).toBeNull();
  });

  it("serves the standard interface when the Home refuses this phone an update key", async () => {
    const fake = fakeUpdates({ running: "downloaded" });
    const homeUi = createHomeUiUpdates({ updates: fake.updates });
    homeUi.follow(
      "dep_a",
      home("https://a.example", async () => Response.json({ error: {} }, { status: 403 })).client,
    );
    await homeUi.idle();
    expect(fake.calls).toEqual(["override:none"]);
  });

  it("forgets the Home the phone signed out of or removed, and no other", async () => {
    const fake = fakeUpdates();
    const homeUi = createHomeUiUpdates({ updates: fake.updates });
    homeUi.follow("dep_a", home("https://a.example").client);
    await homeUi.idle();
    homeUi.forget("dep_b");
    await homeUi.idle();
    expect(fake.override()).not.toBeNull();
    homeUi.forget("dep_a");
    await homeUi.idle();
    expect(fake.override()).toBeNull();
  });

  it("does nothing for a mock Home or a build without updates", async () => {
    const fake = fakeUpdates();
    const mock = createHomeUiUpdates({ updates: fake.updates });
    mock.follow("dep_mock", {});
    const disabled = fakeUpdates();
    const off = createHomeUiUpdates({ updates: { ...disabled.updates, isEnabled: false } });
    off.follow("dep_a", home("https://a.example").client);
    await Promise.all([mock.idle(), off.idle()]);
    expect(fake.calls).toEqual([]);
    expect(disabled.calls).toEqual([]);
  });
});
