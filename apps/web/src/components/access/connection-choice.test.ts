// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { agentBrowserOptions, startingAgentDraft } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { availableDraft } from "@opensteer/client/access";

const browser = {
  homes: [{ runnerId: "runner-a", online: true, name: "Home", home: true }],
  defaultHome: "runner-a",
  profiles: [],
};
it("starts with only a new browser or nothing, never a personal resource", () => {
  expect(startingAgentDraft(browser)).toEqual({
    scope: "selected",
    tasks: false,
    resources: [],
    newProfile: { homeRunnerId: "runner-a" },
  });
  expect(startingAgentDraft({ homes: [], defaultHome: null })).toEqual({
    scope: "selected",
    tasks: false,
    resources: [],
    newProfile: null,
  });
});

it("drops vanished browsers, blocked devices and missing homes without picking replacements", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const view = await client.getAccess();
    const offered = agentBrowserOptions(client.getSnapshot());
    const device = view.devices.find((d) => d.access !== "none" && d.files)!;
    const profile = offered.profiles[0]!;
    const draft = {
      ...startingAgentDraft(browser),
      resources: [{ kind: "device" as const, deviceId: device.deviceId }, profile.resource],
    };
    const edited = { ...draft, tasks: true };
    expect(availableDraft(edited, { ...browser, profiles: [profile] }, view, [])).toBe(edited);
    expect(availableDraft(edited, { ...browser, homes: [] }, view, [])).toEqual({
      ...edited,
      resources: [draft.resources[0]],
      newProfile: null,
    });
    expect(
      availableDraft(
        draft,
        { ...browser, homes: [], profiles: [] },
        {
          ...view,
          devices: [{ ...device, access: "none" }],
        },
        [],
      ),
    ).toEqual({ scope: "selected", tasks: false, resources: [], newProfile: null });
  } finally {
    client.dispose();
  }
});

it("keeps an apps-only draft without including the device, then drops it if apps are blocked", async () => {
  const client = new MockHostClient({ latencyMs: 0 });
  try {
    const view = await client.getAccess();
    const mac = view.devices.find((d) => d.main && d.apps)!;
    const resource = { kind: "device-apps" as const, deviceId: mac.deviceId };
    const draft = { ...startingAgentDraft(browser), resources: [resource] };
    expect(availableDraft(draft, browser, view, [])).toBe(draft);
    const blocked = {
      ...view,
      devices: [{ ...mac, apps: { ...mac.apps!, rule: "refuse" as const } }],
    };
    expect(availableDraft(draft, browser, blocked, []).resources).toEqual([]);
  } finally {
    client.dispose();
  }
});
