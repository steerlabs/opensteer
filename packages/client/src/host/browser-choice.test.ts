import {
  BrowserProfileIdSchema,
  DeviceIdSchema,
  TabIdSchema,
  ThreadIdSchema,
  type Tab,
} from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { mockDeviceMachine } from "../mock/mock-device-machine.js";
import { tabFixture, tabStoreFixture } from "../test-support/tab-fixtures.js";
import {
  browserChoices,
  createLocalProfile,
  localProfileOffer,
  replyLinkTarget,
  resolveBrowserChoice,
  type BrowserChoiceSnapshot,
  type BrowserHere,
} from "./browser-choice.js";
import { BrowserPreferences, type BrowserPreferencesStorage } from "./browser-preferences.js";

const mainRunner = "rnr_00000000-0000-4000-8000-000000000001";
const secondRunner = "rnr_00000000-0000-4000-8000-000000000002";
const phoneRunner = "rnr_00000000-0000-4000-8000-000000000003";

const mainDeviceId = "dev_00000000-0000-4000-8000-000000000001";
const secondDeviceId = "dev_00000000-0000-4000-8000-000000000002";
const phoneDeviceId = "dev_00000000-0000-4000-8000-000000000003";

const personalId = "bpr_00000000-0000-4000-8000-0000000000a1";
const workId = "bpr_00000000-0000-4000-8000-0000000000a2";
const airProfileId = "bpr_00000000-0000-4000-8000-0000000000a3";
const unhomedId = "bpr_00000000-0000-4000-8000-0000000000a4";

function makeMachine(
  runnerId: string,
  deviceId: string,
  name: string,
  overrides: Partial<MachineSummary> = {},
): MachineSummary {
  const base = mockDeviceMachine({
    id: runnerId,
    name,
    status: "online",
    kind: runnerId === mainRunner ? "home" : runnerId === phoneRunner ? "phone" : "computer",
    allowedModules: ["browser"],
    modules: { browser: { checkedAt: null, detail: null, readiness: "ready" } },
    ...overrides,
  } as MachineSummary);
  return {
    ...base,
    id: DeviceIdSchema.parse(deviceId),
    selfRunnerId: runnerId as MachineSummary["selfRunnerId"],
  };
}

function makePlacement(runnerId: string, label: string, available = true) {
  return {
    kind: "runner" as const,
    runnerId,
    label,
    runtimeId: null,
    environmentIds: [],
    available,
  };
}

function pageTab(
  deviceId: string,
  profileId: string,
  updatedAt: string,
  openedBy: Tab["openedBy"] = "person",
): Tab {
  return tabFixture({
    tabId: TabIdSchema.parse(`tab-${deviceId}-${profileId}-${updatedAt}`),
    kind: "page",
    url: "https://example.com/",
    computer: { computerId: DeviceIdSchema.parse(deviceId), name: "Device" },
    profile: { profileId: BrowserProfileIdSchema.parse(profileId), name: "Profile" },
    openedBy,
    updatedAt,
  });
}

function makeSnapshot(overrides: Partial<BrowserChoiceSnapshot> = {}): BrowserChoiceSnapshot {
  return {
    connection: "connected",
    loadedResources: ["browser-profile", "browser-placement", "machine"],
    browserProfiles: [{ id: personalId, name: "Personal", homeRunnerId: mainRunner }],
    browserPlacements: [
      makePlacement(mainRunner, "Studio Mac", true),
      makePlacement(secondRunner, "MacBook Air", true),
      makePlacement(phoneRunner, "iPhone", true),
    ],
    browserProfileHomes: [mainRunner, secondRunner, phoneRunner],
    machines: [
      makeMachine(mainRunner, mainDeviceId, "Studio Mac"),
      makeMachine(secondRunner, secondDeviceId, "MacBook Air"),
      makeMachine(phoneRunner, phoneDeviceId, "iPhone"),
    ],
    tabs: tabStoreFixture([]),
    ...overrides,
  };
}

function memoryStorage(): BrowserPreferencesStorage & {
  emit: (key: string | null) => void;
  raw: Map<string, string>;
} {
  const raw = new Map<string, string>();
  const listeners = new Set<(key: string | null) => void>();
  return {
    raw,
    getItem: (key) => raw.get(key) ?? null,
    setItem: (key, value) => {
      raw.set(key, value);
    },
    removeItem: (key) => {
      raw.delete(key);
    },
    keys: () => [...raw.keys()],
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit: (key) => {
      for (const listener of listeners) listener(key);
    },
  };
}

describe("resolveBrowserChoice (3-rule model)", () => {
  it("returns null while required inventories are still loading on a connected client", () => {
    const snapshot = makeSnapshot({ loadedResources: ["browser-profile"] });
    const here: BrowserHere = { runnerId: mainRunner, local: true };
    expect(resolveBrowserChoice({ snapshot, here, preference: null })).toBeNull();
  });

  it("stays usable offline when this device has its own local browser, distinguishing ready vs unprovisioned local profiles", () => {
    const snapshot = makeSnapshot({
      connection: "connecting",
      loadedResources: [],
    });
    // Ready on disk -> offline picks the local profile.
    const readyHere: BrowserHere = {
      runnerId: mainRunner,
      local: true,
      localProfileIds: new Set([personalId]),
    };
    expect(resolveBrowserChoice({ snapshot, here: readyHere, preference: null })).toEqual({
      identity: { kind: "profile", profileId: personalId },
    });

    // Unprovisioned on disk -> offline falls back honestly to local Guest instead of failing.
    const unprovisionedHere: BrowserHere = {
      runnerId: mainRunner,
      local: true,
      localProfileIds: new Set(),
    };
    expect(resolveBrowserChoice({ snapshot, here: unprovisionedHere, preference: null })).toEqual({
      identity: { kind: "guest" },
      placement: { kind: "runner", runnerId: mainRunner },
    });
    expect(
      browserChoices(snapshot, unprovisionedHere).find(
        (c) => c.identity.kind === "profile" && c.identity.profileId === personalId,
      )?.available,
    ).toBe(false);

    const secondHere: BrowserHere = { runnerId: secondRunner, local: true };
    expect(resolveBrowserChoice({ snapshot, here: secondHere, preference: null })).toEqual({
      identity: { kind: "guest" },
      placement: { kind: "runner", runnerId: secondRunner },
    });

    // While offline before the local runtime has registered (local: false), defer automatic
    // fallback so the launcher does not prematurely latch Guest before the saved profile arrives.
    expect(
      resolveBrowserChoice({
        snapshot,
        here: {
          runnerId: mainRunner,
          local: false,
        },
        preference: null,
      }),
    ).toBeNull();
    // Online never blocks when local runtime is not yet registered because Host can open immediately.
    expect(
      resolveBrowserChoice({
        snapshot: makeSnapshot(),
        here: {
          runnerId: mainRunner,
          local: false,
        },
        preference: null,
      }),
    ).toEqual({
      identity: { kind: "profile", profileId: personalId },
    });
  });

  it("keeps a freshly created online unprovisioned local profile selectable via Host while marking it away if its runner is offline", () => {
    const onlineSnapshot = makeSnapshot();
    const unprovisionedHere: BrowserHere = {
      runnerId: mainRunner,
      local: true,
      localProfileIds: new Set(),
    };
    expect(
      resolveBrowserChoice({ snapshot: onlineSnapshot, here: unprovisionedHere, preference: null }),
    ).toEqual({
      identity: { kind: "profile", profileId: personalId },
    });

    const runnerOfflineSnapshot = makeSnapshot({
      machines: [
        makeMachine(mainRunner, mainDeviceId, "Studio Mac", { status: "offline" }),
        makeMachine(secondRunner, secondDeviceId, "MacBook Air"),
      ],
      browserPlacements: [
        makePlacement(mainRunner, "Studio Mac", false),
        makePlacement(secondRunner, "MacBook Air", true),
      ],
    });
    const unprovisionedChoice = browserChoices(runnerOfflineSnapshot, unprovisionedHere).find(
      (c) => c.identity.kind === "profile" && c.identity.profileId === personalId,
    );
    expect(unprovisionedChoice?.available).toBe(false);
    expect(unprovisionedChoice?.away).toBe("Studio Mac");

    // Once provisioned locally, it stays available even when the runner looks offline to Host.
    const provisionedChoice = browserChoices(runnerOfflineSnapshot, {
      ...unprovisionedHere,
      localProfileIds: new Set([personalId]),
    }).find((c) => c.identity.kind === "profile" && c.identity.profileId === personalId);
    expect(provisionedChoice?.available).toBe(true);
    expect(provisionedChoice?.away).toBeNull();
  });

  it("defaults Main Mac to its local Personal profile", () => {
    const snapshot = makeSnapshot();
    const here: BrowserHere = { runnerId: mainRunner, local: true };
    expect(resolveBrowserChoice({ snapshot, here, preference: null })).toEqual({
      identity: { kind: "profile", profileId: personalId },
    });
  });

  it("defaults Secondary Mac and Phone to local Guest until they have a local profile or explicit pick", () => {
    const snapshot = makeSnapshot();
    expect(
      resolveBrowserChoice({
        snapshot,
        here: { runnerId: secondRunner, local: true },
        preference: null,
      }),
    ).toEqual({
      identity: { kind: "guest" },
      placement: { kind: "runner", runnerId: secondRunner },
    });
    expect(
      resolveBrowserChoice({
        snapshot,
        here: { runnerId: phoneRunner, local: true },
        preference: null,
      }),
    ).toEqual({
      identity: { kind: "guest" },
      placement: { kind: "runner", runnerId: phoneRunner },
    });
  });

  it.each([
    ["Web", null],
    ["a phone without a local browser", phoneRunner],
  ] as const)(
    "defaults %s to Personal on the Cloud Browser unless Guest was chosen",
    (_, runnerId) => {
      const snapshot = makeSnapshot({
        machines: [
          makeMachine(mainRunner, mainDeviceId, "Cloud Computer", {
            allowedModules: ["agents", "browser", "integrations", "messaging", "shell"],
            modules: {},
          }),
          makeMachine(secondRunner, secondDeviceId, "Cloud Browser", { kind: "unknown" }),
        ],
        browserProfiles: [{ id: personalId, name: "Personal", homeRunnerId: secondRunner }],
        browserProfileHomes: [secondRunner],
        browserPlacements: [makePlacement(secondRunner, "Cloud Browser")],
      });
      const here = { runnerId, local: false };
      expect(resolveBrowserChoice({ snapshot, here, preference: null })).toEqual({
        identity: { kind: "profile", profileId: personalId },
      });
      expect(resolveBrowserChoice({ snapshot, here, preference: { kind: "guest" } })).toEqual({
        identity: { kind: "guest" },
      });
    },
  );

  it("defaults plain Web (no local browser) to Main's online person profile", () => {
    const snapshot = makeSnapshot();
    expect(
      resolveBrowserChoice({
        snapshot,
        here: { runnerId: null, local: false },
        preference: null,
      }),
    ).toEqual({
      identity: { kind: "profile", profileId: personalId },
    });
  });

  it("respects an explicit Guest pick on Main Mac and can return from Main's profile to local Guest on secondary devices", () => {
    const snapshot = makeSnapshot();
    expect(
      resolveBrowserChoice({
        snapshot,
        here: { runnerId: mainRunner, local: true },
        preference: { kind: "guest" },
      }),
    ).toEqual({
      identity: { kind: "guest" },
      placement: { kind: "runner", runnerId: mainRunner },
    });

    // Secondary Mac picked Main's Personal, then explicitly switched back to Guest:
    expect(
      resolveBrowserChoice({
        snapshot,
        here: { runnerId: secondRunner, local: true },
        preference: { kind: "guest" },
      }),
    ).toEqual({
      identity: { kind: "guest" },
      placement: { kind: "runner", runnerId: secondRunner },
    });
  });

  it("temporarily falls back locally when a saved remote preference is asleep, then restores it when awake", () => {
    const pref = { kind: "profile" as const, profileId: personalId };
    const here: BrowserHere = { runnerId: secondRunner, local: true };

    const mainAsleep = makeSnapshot({
      machines: [
        makeMachine(mainRunner, mainDeviceId, "Studio Mac", { status: "offline" }),
        makeMachine(secondRunner, secondDeviceId, "MacBook Air"),
      ],
      browserPlacements: [
        makePlacement(mainRunner, "Studio Mac", false),
        makePlacement(secondRunner, "MacBook Air", true),
      ],
    });
    expect(resolveBrowserChoice({ snapshot: mainAsleep, here, preference: pref })).toEqual({
      identity: { kind: "guest" },
      placement: { kind: "runner", runnerId: secondRunner },
    });

    const mainAwake = makeSnapshot();
    expect(resolveBrowserChoice({ snapshot: mainAwake, here, preference: pref })).toEqual({
      identity: pref,
    });
  });

  it("never auto-picks a legacy profile with homeRunnerId === null", () => {
    const snapshot = makeSnapshot({
      browserProfiles: [{ id: unhomedId, name: "Legacy", homeRunnerId: null }],
    });
    expect(
      resolveBrowserChoice({
        snapshot,
        here: { runnerId: mainRunner, local: true },
        preference: null,
      }),
    ).toEqual({
      identity: { kind: "guest" },
      placement: { kind: "runner", runnerId: mainRunner },
    });
  });

  it("breaks ties on one device by most recent person tab (ignoring agent tabs), then name", () => {
    const snapshot = makeSnapshot({
      browserProfiles: [
        { id: personalId, name: "Personal", homeRunnerId: mainRunner },
        { id: workId, name: "Work", homeRunnerId: mainRunner },
      ],
      tabs: tabStoreFixture([
        pageTab(mainDeviceId, personalId, "2026-12-19T10:00:00.000Z", "person"),
        // Agent tab on Work is newer, must not steal the default from person activity:
        pageTab(mainDeviceId, workId, "2026-12-19T11:00:00.000Z", {
          taskId: ThreadIdSchema.parse("thr_00000000-0000-4000-8000-000000000001"),
        }),
      ]),
    });
    expect(
      resolveBrowserChoice({
        snapshot,
        here: { runnerId: mainRunner, local: true },
        preference: null,
      }),
    ).toEqual({
      identity: { kind: "profile", profileId: personalId },
    });
  });

  it("resolves persistent-only Cloud Computer hosted placement when Guest is absent", () => {
    const cloudRunner = "rnr_00000000-0000-4000-8000-000000000099";
    const cloudProfile = "bpr_00000000-0000-4000-8000-000000000099";
    const snapshot = makeSnapshot({
      browserProfiles: [{ id: cloudProfile, name: "Cloud Computer", homeRunnerId: cloudRunner }],
      browserPlacements: [
        {
          kind: "runner",
          runnerId: cloudRunner,
          label: "Cloud Computer",
          runtimeId: null,
          environmentIds: [],
          available: true,
          hosted: { browserId: "cloud", profileId: cloudProfile, computerId: cloudRunner },
        },
      ],
      machines: [makeMachine(cloudRunner, "dev_00000000-0000-4000-8000-000000000099", "Cloud")],
    });
    expect(
      resolveBrowserChoice({
        snapshot,
        here: { runnerId: null, local: false },
        preference: null,
      }),
    ).toEqual({
      identity: { kind: "profile", profileId: cloudProfile },
    });
  });

  it("offers every cloud browser that can open, the main one first", () => {
    const cloud = "rnr_00000000-0000-4000-8000-000000000099";
    const [mail, desk] = [personalId, workId];
    const hosted = { browserId: "one", profileId: desk, computerId: cloud };
    const other = { ...hosted, browserId: "two", profileId: mail };
    const snapshot = (missing?: "unlisted" | "erased") =>
      makeSnapshot({
        browserProfiles: [
          { id: mail, name: "Mail", homeRunnerId: cloud },
          { id: desk, name: "Work", homeRunnerId: cloud },
        ],
        browserPlacements: [
          { ...makePlacement(cloud, "Cloud"), hosted, hostedOthers: [{ ...other, missing }] },
        ],
        machines: [makeMachine(cloud, "dev_00000000-0000-4000-8000-000000000099", "Cloud")],
      });
    const here = { runnerId: null, local: false };
    const offered = (from: BrowserChoiceSnapshot) =>
      browserChoices(from, here).flatMap(({ identity, available, missing }) =>
        identity.kind === "profile" ? [[identity.profileId, available, missing]] : [],
      );
    expect(offered(snapshot())).toEqual([
      [desk, true, undefined],
      [mail, true, undefined],
    ]);
    // "Work" is the main one, though "Mail" comes first by name.
    const opened = (from: BrowserChoiceSnapshot, preference: string | null) =>
      resolveBrowserChoice({
        snapshot: from,
        here,
        preference: preference === null ? null : { kind: "profile", profileId: preference },
      });
    expect(opened(snapshot(), null)).toEqual({ identity: { kind: "profile", profileId: desk } });
    expect(opened(snapshot(), mail)).toEqual({ identity: { kind: "profile", profileId: mail } });
    for (const missing of ["unlisted", "erased"] as const) {
      expect(offered(snapshot(missing))).toEqual([
        [desk, true, undefined],
        [mail, false, missing],
      ]);
      expect(opened(snapshot(missing), null)).toEqual({
        identity: { kind: "profile", profileId: desk },
      });
    }
  });

  it("matches RunnerId distinctly from DeviceId when computing deviceElsewhere labels", () => {
    const snapshot = makeSnapshot({
      browserProfiles: [
        { id: personalId, name: "Personal", homeRunnerId: mainRunner },
        { id: airProfileId, name: "MacBook Air", homeRunnerId: secondRunner },
      ],
    });
    const choices = browserChoices(snapshot, { runnerId: secondRunner, local: true });
    const air = choices.find(
      (c) => c.identity.kind === "profile" && c.identity.profileId === airProfileId,
    );
    const main = choices.find(
      (c) => c.identity.kind === "profile" && c.identity.profileId === personalId,
    );
    expect(air?.device).toBeNull();
    expect(main?.device?.name).toBe("Studio Mac");
  });

  it("does not borrow a Cloud Computer's hosted browser availability for local profiles or Guest", () => {
    const cloudRunner = "rnr_00000000-0000-4000-8000-000000000099";
    const cloudDeviceId = "dev_00000000-0000-4000-8000-000000000099";
    const cloudProfile = "bpr_00000000-0000-4000-8000-000000000099";
    const unknownRunner = "rnr_00000000-0000-4000-8000-000000000088";
    const unknownProfile = "bpr_00000000-0000-4000-8000-0000000000a8";
    const hostedPlacement = {
      ...makePlacement(cloudRunner, "Cloud Computer", true),
      hosted: { browserId: "cloud-1", profileId: cloudProfile, computerId: cloudDeviceId },
    };
    const here: BrowserHere = { runnerId: null, local: false };
    const base = {
      browserProfiles: [
        { id: cloudProfile, name: "Cloud", homeRunnerId: cloudRunner },
        { id: airProfileId, name: "MacBook Air", homeRunnerId: secondRunner },
        { id: unhomedId, name: "Legacy", homeRunnerId: null },
        { id: unknownProfile, name: "Orphan", homeRunnerId: unknownRunner },
      ],
      machines: [
        makeMachine(cloudRunner, cloudDeviceId, "Cloud Computer", { kind: "home" }),
        makeMachine(secondRunner, secondDeviceId, "MacBook Air", { status: "online" }),
      ],
    };

    // Mac is online (e.g. just reconnected) before its browser stream attaches: only Cloud is available.
    const beforeBrowserAttach = makeSnapshot({
      ...base,
      browserPlacements: [hostedPlacement],
    });
    const availability = (snapshot: BrowserChoiceSnapshot) =>
      Object.fromEntries(
        browserChoices(snapshot, here).map((choice) => [
          choice.presentation.name,
          choice.available,
        ]),
      );
    expect(availability(beforeBrowserAttach)).toEqual({
      Cloud: true,
      "MacBook Air": false,
      Legacy: false,
      Orphan: false,
    });

    // Mac's browser stream attached but is still unadmitted (available: false): Guest stays unavailable.
    const pendingAdmission = makeSnapshot({
      ...base,
      browserPlacements: [hostedPlacement, makePlacement(secondRunner, "MacBook Air", false)],
    });
    expect(availability(pendingAdmission)).toEqual({
      Cloud: true,
      "MacBook Air": false,
      Legacy: false,
      Orphan: false,
      Guest: false,
    });

    // Once Mac's browser placement is admitted: Mac profile, Legacy, and Guest become available; Orphan stays false.
    const admitted = makeSnapshot({
      ...base,
      browserPlacements: [hostedPlacement, makePlacement(secondRunner, "MacBook Air", true)],
    });
    expect(availability(admitted)).toEqual({
      Cloud: true,
      "MacBook Air": true,
      Legacy: true,
      Orphan: false,
      Guest: true,
    });
  });
});

describe("replyLinkTarget", () => {
  it("routes private-network links to the conversation's computer even when Secondary Mac has a local profile", () => {
    const snapshot = makeSnapshot({
      browserProfiles: [
        { id: personalId, name: "Personal", homeRunnerId: mainRunner },
        { id: airProfileId, name: "MacBook Air", homeRunnerId: secondRunner },
      ],
    });
    const here: BrowserHere = { runnerId: secondRunner, local: true };
    const pref = { kind: "profile" as const, profileId: airProfileId };

    // Public link follows Rule 1 -> Secondary Mac's local profile
    expect(
      replyLinkTarget({
        snapshot,
        here,
        preference: pref,
        conversationRunnerId: mainRunner,
        url: "https://example.com/",
      }),
    ).toEqual({ identity: pref });

    // Private localhost link routes to Main Mac (the conversation computer) -> Main's Personal
    expect(
      replyLinkTarget({
        snapshot,
        here,
        preference: pref,
        conversationRunnerId: mainRunner,
        url: "http://localhost:3000/",
      }),
    ).toEqual({ identity: { kind: "profile", profileId: personalId } });
  });

  it("returns null for private-network links when the conversation computer is offline", () => {
    const snapshot = makeSnapshot({
      machines: [
        makeMachine(mainRunner, mainDeviceId, "Studio Mac", { status: "offline" }),
        makeMachine(secondRunner, secondDeviceId, "MacBook Air"),
      ],
      browserPlacements: [
        makePlacement(mainRunner, "Studio Mac", false),
        makePlacement(secondRunner, "MacBook Air", true),
      ],
    });
    expect(
      replyLinkTarget({
        snapshot,
        here: { runnerId: secondRunner, local: true },
        preference: null,
        conversationRunnerId: mainRunner,
        url: "http://127.0.0.1:8080/",
      }),
    ).toBeNull();
  });

  it("returns null for private-network links when the conversation computer is not yet in machines", () => {
    const snapshot = makeSnapshot({ machines: [] });
    expect(
      replyLinkTarget({
        snapshot,
        here: { runnerId: secondRunner, local: true },
        preference: null,
        conversationRunnerId: secondRunner,
        url: "http://localhost:3000/",
      }),
    ).toBeNull();
  });

  it("falls back to local Guest for private-network links offline when the homed profile is unprovisioned", () => {
    const snapshot = makeSnapshot({ connection: "connecting" });
    expect(
      replyLinkTarget({
        snapshot,
        here: { runnerId: mainRunner, local: true, localProfileIds: new Set() },
        preference: { kind: "profile", profileId: personalId },
        conversationRunnerId: mainRunner,
        url: "http://localhost:3000/",
      }),
    ).toEqual({
      identity: { kind: "guest" },
      placement: { kind: "runner", runnerId: mainRunner },
    });

    expect(
      replyLinkTarget({
        snapshot,
        here: { runnerId: mainRunner, local: true, localProfileIds: new Set([personalId]) },
        preference: { kind: "profile", profileId: personalId },
        conversationRunnerId: mainRunner,
        url: "http://localhost:3000/",
      }),
    ).toEqual({
      identity: { kind: "profile", profileId: personalId },
    });
  });
});

describe("localProfileOffer & createLocalProfile", () => {
  it("offers local profile creation on any eligible device without a local person profile (including a moved Main Mac)", () => {
    const movedMainSnapshot = makeSnapshot({
      browserProfiles: [{ id: personalId, name: "Personal", homeRunnerId: secondRunner }],
    });
    expect(localProfileOffer(movedMainSnapshot, { runnerId: mainRunner, local: true })).toEqual({
      runnerId: mainRunner,
      name: "Studio Mac",
    });

    // Already has a local profile -> null
    expect(
      localProfileOffer(movedMainSnapshot, { runnerId: secondRunner, local: true }),
    ).toBeNull();
  });

  it("disambiguates colliding device names case-insensitively", () => {
    const snapshot = makeSnapshot({
      browserProfiles: [
        { id: personalId, name: "macbook air", homeRunnerId: mainRunner },
        { id: workId, name: "MacBook Air (2)", homeRunnerId: mainRunner },
      ],
    });
    expect(localProfileOffer(snapshot, { runnerId: secondRunner, local: true })).toEqual({
      runnerId: secondRunner,
      name: "MacBook Air (3)",
    });
  });

  it("creates via browser.profile.create with caller idempotencyKey and remembers the pick", async () => {
    const storage = memoryStorage();
    const prefs = new BrowserPreferences(storage);
    prefs.setScope({ deploymentId: "dep_1", userId: "usr_1" });
    const dispatch = vi.fn(async () => ({
      type: "browser.profile.create" as const,
      profile: { id: airProfileId, name: "MacBook Air", homeRunnerId: secondRunner },
    }));
    const choice = await createLocalProfile(
      { dispatch: dispatch as never, browserPreferences: prefs },
      { runnerId: secondRunner, name: "MacBook Air" },
      "idem-local-1",
    );
    expect(dispatch).toHaveBeenCalledWith({
      type: "browser.profile.create",
      idempotencyKey: "idem-local-1",
      input: { name: "MacBook Air", homeRunnerId: secondRunner },
    });
    expect(choice).toEqual({ kind: "profile", profileId: airProfileId });
    expect(prefs.browserChoice).toEqual(choice);
  });
});

describe("BrowserPreferences v2", () => {
  const scope = { deploymentId: "dep/1", userId: "usr:1" };
  const v1Key = `opensteer.browse-with.v1:${encodeURIComponent(scope.deploymentId)}:${encodeURIComponent(scope.userId)}`;
  const v2Key = `opensteer.browse-with.v2:${encodeURIComponent(scope.deploymentId)}:${encodeURIComponent(scope.userId)}`;

  it("migrates v1 profile picks to v2 and discards v1 Guests", () => {
    const storage = memoryStorage();
    storage.raw.set(v1Key, JSON.stringify({ kind: "profile", profileId: workId }));
    const prefs = new BrowserPreferences(storage);
    prefs.setScope(scope);
    expect(prefs.browserChoice).toEqual({ kind: "profile", profileId: workId });
    expect(storage.raw.has(v1Key)).toBe(false);
    expect(storage.raw.get(v2Key)).toBe(JSON.stringify({ kind: "profile", profileId: workId }));

    const storage2 = memoryStorage();
    storage2.raw.set(v1Key, JSON.stringify({ kind: "guest" }));
    const prefs2 = new BrowserPreferences(storage2);
    prefs2.setScope(scope);
    expect(prefs2.browserChoice).toBeNull();
    expect(storage2.raw.has(v1Key)).toBe(false);
    expect(storage2.raw.has(v2Key)).toBe(false);
  });

  it("persists explicit v2 Guest, forgets deleted profiles only when matched, and notifies on storage changes", () => {
    const storage = memoryStorage();
    const prefs = new BrowserPreferences(storage);
    prefs.setScope(scope);
    const listener = vi.fn();
    const unsub = prefs.subscribe(listener);

    prefs.pickBrowser({ kind: "guest" });
    expect(prefs.browserChoice).toEqual({ kind: "guest" });
    expect(listener).toHaveBeenCalledTimes(1);

    // forgetBrowser ignores non-matching IDs
    prefs.forgetBrowser(workId);
    expect(prefs.browserChoice).toEqual({ kind: "guest" });

    prefs.pickBrowser({ kind: "profile", profileId: workId });
    const cached = prefs.browserChoice;
    expect(prefs.browserChoice).toBe(cached); // stable ref for useSyncExternalStore

    prefs.forgetBrowser(workId);
    expect(prefs.browserChoice).toBeNull();
    expect(storage.raw.has(v2Key)).toBe(false);

    // Cross-window storage change wakes subscribers
    storage.raw.set(v2Key, JSON.stringify({ kind: "profile", profileId: personalId }));
    storage.emit(v2Key);
    expect(prefs.browserChoice).toEqual({ kind: "profile", profileId: personalId });
    unsub();
  });

  it("retries reading when storage temporarily returns null (e.g. locked mobile file) and recovers once readable", () => {
    let locked = true;
    const raw = new Map<string, string>([
      [v2Key, JSON.stringify({ kind: "profile", profileId: workId })],
    ]);
    const storage: BrowserPreferencesStorage = {
      getItem: (key) => (locked ? null : (raw.get(key) ?? null)),
      setItem: (key, value) => void raw.set(key, value),
      removeItem: (key) => void raw.delete(key),
      keys: () => (locked ? [] : [...raw.keys()]),
    };
    const prefs = new BrowserPreferences(storage);
    prefs.setScope(scope);
    expect(prefs.browserChoice).toBeNull();
    locked = false;
    expect(prefs.browserChoice).toEqual({ kind: "profile", profileId: workId });
  });

  it("preserves v1 key and retains parsed profile in memory if v2 setItem fails during migration", () => {
    const raw = new Map<string, string>([
      [v1Key, JSON.stringify({ kind: "profile", profileId: workId })],
    ]);
    const storage: BrowserPreferencesStorage = {
      getItem: (key) => raw.get(key) ?? null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: (key) => void raw.delete(key),
      keys: () => [...raw.keys()],
    };
    const prefs = new BrowserPreferences(storage);
    prefs.setScope(scope);
    expect(prefs.browserChoice).toEqual({ kind: "profile", profileId: workId });
    expect(raw.has(v1Key)).toBe(true);
  });

  it.each([
    ["another choice", { kind: "profile", profileId: personalId }],
    ["the same choice again", { kind: "guest" }],
  ] as const)("keeps %s picked while the profile was being created", async (_what, newer) => {
    const prefs = new BrowserPreferences(memoryStorage());
    prefs.setScope({ deploymentId: "dep_1", userId: "usr_1" });
    prefs.pickBrowser({ kind: "guest" });
    const dispatch = vi.fn(async () => {
      prefs.pickBrowser(newer);
      return {
        type: "browser.profile.create" as const,
        profile: { id: airProfileId, name: "MacBook Air", homeRunnerId: secondRunner },
      };
    });
    const choice = await createLocalProfile(
      { dispatch: dispatch as never, browserPreferences: prefs },
      { runnerId: secondRunner, name: "MacBook Air" },
      "idem-newer-pick",
    );
    expect(choice).toBeNull();
    expect(prefs.browserChoice).toEqual(newer);
  });

  it("does not overwrite a new viewer's preference when createLocalProfile resolves after a viewer change", async () => {
    const storage = memoryStorage();
    const prefs = new BrowserPreferences(storage);
    prefs.setScope({ deploymentId: "dep_1", userId: "usr_1" });
    let currentViewer = { deploymentId: "dep_1", user: { id: "usr_1" } };
    const dispatch = vi.fn(async () => {
      // Simulate viewer switching while creation is in flight
      currentViewer = { deploymentId: "dep_1", user: { id: "usr_2" } };
      prefs.setScope({ deploymentId: "dep_1", userId: "usr_2" });
      return {
        type: "browser.profile.create" as const,
        profile: { id: airProfileId, name: "MacBook Air", homeRunnerId: secondRunner },
      };
    });
    await createLocalProfile(
      {
        dispatch: dispatch as never,
        browserPreferences: prefs,
        getSnapshot: () => currentViewer as never,
      },
      { runnerId: secondRunner, name: "MacBook Air" },
      "idem-viewer-race",
    );
    expect(prefs.browserChoice).toBeNull();
  });
});
