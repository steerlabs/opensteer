// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DeviceIdSchema } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { BrowserPreferences, type BrowserPreferencesStorage } from "../host/browser-preferences.js";
import type { BrowserIdentityOpenInput, HostClient, HostSnapshot } from "../host/client.js";
import type { BrowserHere } from "../host/browser-choice.js";
import { mockDeviceMachine } from "../mock/mock-device-machine.js";
import { tabStoreFixture } from "../test-support/tab-fixtures.js";
import { useBrowserChoice, type UseBrowserChoiceResult } from "./index.js";

const mainRunner = "rnr_00000000-0000-4000-8000-000000000001";
const secondRunner = "rnr_00000000-0000-4000-8000-000000000002";
const personalId = "bpr_00000000-0000-4000-8000-0000000000a1";

function machine(runnerId: string, name: string, online = true): MachineSummary {
  const base = mockDeviceMachine({
    id: runnerId,
    name,
    status: online ? "online" : "offline",
    kind: runnerId === mainRunner ? "home" : "computer",
    allowedModules: ["browser"],
    modules: { browser: { checkedAt: null, detail: null, readiness: "ready" } },
  } as MachineSummary);
  return {
    ...base,
    id: DeviceIdSchema.parse(
      runnerId === mainRunner
        ? "dev_00000000-0000-4000-8000-000000000001"
        : "dev_00000000-0000-4000-8000-000000000002",
    ),
    selfRunnerId: runnerId as MachineSummary["selfRunnerId"],
  };
}

function memory(): BrowserPreferencesStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
    keys: () => [...values.keys()],
  };
}

function createFakeClient(initial: Partial<HostSnapshot>) {
  const listeners = new Set<() => void>();
  const preferences = new BrowserPreferences(memory());
  preferences.setScope({ deploymentId: "dep_1", userId: "usr_1" });
  let snapshot = {
    connection: "connected",
    loadedResources: ["browser-profile", "browser-placement", "machine"],
    browserProfiles: [{ id: personalId, name: "Personal", homeRunnerId: mainRunner }],
    browserPlacements: [
      {
        kind: "runner",
        runnerId: mainRunner,
        label: "Studio Mac",
        runtimeId: null,
        environmentIds: [],
        available: true,
      },
      {
        kind: "runner",
        runnerId: secondRunner,
        label: "MacBook Air",
        runtimeId: null,
        environmentIds: [],
        available: true,
      },
    ],
    browserProfileHomes: [mainRunner, secondRunner],
    machines: [machine(mainRunner, "Studio Mac"), machine(secondRunner, "MacBook Air")],
    tabs: tabStoreFixture([]),
    ...initial,
  } as unknown as HostSnapshot;

  const client = {
    browserPreferences: preferences,
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  } as unknown as HostClient;

  return {
    client,
    preferences,
    update(patch: Partial<HostSnapshot>) {
      snapshot = { ...snapshot, ...patch } as HostSnapshot;
      for (const listener of listeners) listener();
    },
  };
}

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

it("follows live availability while idle, holds on first hold(), and releases when inactive", () => {
  const { client, update } = createFakeClient({ loadedResources: [] });
  const here: BrowserHere = { runnerId: mainRunner, local: true };
  let latest!: UseBrowserChoiceResult;

  function Probe(props: {
    readonly active: boolean;
    readonly oneOff?: BrowserIdentityOpenInput | null;
  }) {
    latest = useBrowserChoice(client, { here, active: props.active, oneOff: props.oneOff });
    return null;
  }

  act(() => root.render(createElement(Probe, { active: true })));
  // Pending while connected & resources not loaded
  expect(latest.target).toBeNull();

  // Hold while still pending -> latches the first non-null value when inventory lands
  act(() => latest.hold());
  expect(latest.target).toBeNull();

  act(() => update({ loadedResources: ["browser-profile", "browser-placement", "machine"] }));
  expect(latest.target).toEqual({ identity: { kind: "profile", profileId: personalId } });

  // Mid-typing: Main goes offline -> held choice does NOT swap under the user!
  act(() =>
    update({
      machines: [machine(mainRunner, "Studio Mac", false), machine(secondRunner, "MacBook Air")],
      browserProfiles: [],
    }),
  );
  expect(latest.target).toEqual({ identity: { kind: "profile", profileId: personalId } });

  // Closing launcher releases the hold so reopening resolves fresh availability
  act(() => root.render(createElement(Probe, { active: false })));
  act(() => root.render(createElement(Probe, { active: true })));
  expect(latest.target).toEqual({
    identity: { kind: "guest" },
    placement: { kind: "runner", runnerId: mainRunner },
  });
});

it("keeps oneOff temporary without writing Preference unless explicitly picked", () => {
  const { client, preferences } = createFakeClient({});
  const here: BrowserHere = { runnerId: secondRunner, local: true };
  const oneOff: BrowserIdentityOpenInput = {
    identity: { kind: "profile", profileId: personalId },
  };
  let latest!: UseBrowserChoiceResult;

  function Probe() {
    latest = useBrowserChoice(client, { here, active: true, oneOff });
    return null;
  }

  act(() => root.render(createElement(Probe)));
  expect(latest.target).toEqual(oneOff);
  expect(preferences.browserChoice).toBeNull();

  // Holding (typing/submitting) still does NOT write Preference
  act(() => latest.hold());
  expect(preferences.browserChoice).toBeNull();

  // Explicit pick inside oneOff DOES write Preference and replaces the held target
  act(() => latest.pick({ kind: "guest" }));
  expect(preferences.browserChoice).toEqual({ kind: "guest" });
  expect(latest.target).toEqual({
    identity: { kind: "guest" },
    placement: { kind: "runner", runnerId: secondRunner },
  });
});

it("recovers cleanly when an idle picked profile is deleted in Settings while the launcher stays mounted", () => {
  const { client, preferences, update } = createFakeClient({});
  const here: BrowserHere = { runnerId: mainRunner, local: true };
  let latest!: UseBrowserChoiceResult;

  function Probe() {
    latest = useBrowserChoice(client, { here, active: true });
    return null;
  }

  act(() => root.render(createElement(Probe)));
  // Pick Personal while idle (before typing), then delete it in Settings while mounted.
  act(() => latest.pick({ kind: "profile", profileId: personalId }));
  expect(latest.target).toEqual({ identity: { kind: "profile", profileId: personalId } });

  act(() => {
    preferences.forgetBrowser(personalId);
    update({ browserProfiles: [] });
  });
  expect(preferences.browserChoice).toBeNull();
  expect(latest.target).toEqual({
    identity: { kind: "guest" },
    placement: { kind: "runner", runnerId: mainRunner },
  });
});

it("latches the saved local profile instead of Guest when offline local runtime registers after first keystroke", () => {
  const { client } = createFakeClient({ connection: "connecting", loadedResources: [] });
  let here: BrowserHere = {
    runnerId: mainRunner,
    local: false,
  };
  let latest!: UseBrowserChoiceResult;

  function Probe() {
    latest = useBrowserChoice(client, { here, active: true });
    return null;
  }

  act(() => root.render(createElement(Probe)));
  expect(latest.target).toBeNull();
  // User starts typing before the local runtime finishes registering.
  act(() => latest.hold());
  expect(latest.target).toBeNull();

  // Local runtime registers with the provisioned Personal profile -> latches Personal, not Guest.
  here = {
    runnerId: mainRunner,
    local: true,
    localProfileIds: new Set([personalId]),
  };
  act(() => root.render(createElement(Probe)));
  expect(latest.target).toEqual({ identity: { kind: "profile", profileId: personalId } });
});
