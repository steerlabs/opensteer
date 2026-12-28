import {
  createId,
  deviceThingKey,
  notificationBodyMaxCharacters,
  type AgentGrant,
} from "@opensteer/core";
import { describe, expect, it } from "vitest";
import { agentAccessNames, agentAccessPlaces, agentAccessSentence } from "./agent-access-notice.js";

const selected = { scope: "selected", tasks: false, resources: [] } as const;
const agent = {
  label: "Helper",
  clientName: "Helper",
  identityAtConsent: {
    kind: "verified",
    directoryId: "chatgpt",
    displayName: "ChatGPT",
    directoryRevision: 1,
    recordedAt: new Date().toISOString(),
    origin: "",
  },
  grant: selected,
} as const;

describe("the agent access sentence", () => {
  it("names one or two places and counts the rest", () => {
    expect(agentAccessSentence(agent, [""])).toBe("ChatGPT can now use “(no name)”");
    expect(agentAccessSentence(agent, ["Personal", ""])).toBe(
      "ChatGPT can now use “Personal” and “(no name)”",
    );
    expect(agentAccessSentence(agent, ["Personal"])).toBe("ChatGPT can now use “Personal”");
    expect(agentAccessSentence(agent, ["Personal", "Laptop"])).toBe(
      "ChatGPT can now use “Personal” and “Laptop”",
    );
    expect(agentAccessSentence(agent, ["Personal", "Laptop", "Phone", "Work"])).toBe(
      "ChatGPT can now use “Personal” and 3 more",
    );
    expect(agentAccessSentence({ ...agent, grant: { scope: "everything" } }, [])).toBe(
      "ChatGPT can now use everything you allow",
    );
    expect(agentAccessSentence({ ...agent, grant: { ...selected, tasks: true } }, [])).toBe(
      "ChatGPT can now use your tasks",
    );
    expect(agentAccessSentence(agent, [])).toBe("ChatGPT connected");
  });
  it("uses the verified name even without a logo, never the client's claim", () => {
    const identityAtConsent = {
      ...agent.identityAtConsent,
      directoryId: "other",
      displayName: "Directory name",
    };
    const connection = { ...agent, identityAtConsent, label: "Claim", clientName: "Claim" };
    expect(agentAccessSentence(connection, ["Work"])).toBe("Directory name can now use “Work”");
    expect(
      agentAccessSentence({ ...connection, verificationWithdrawnAt: new Date().toISOString() }, [
        "Work",
      ]),
    ).toBe("“Claim” can now use “Work”");
  });
  it("keeps an unverified or withdrawn name inside its quotation marks", () => {
    const label = "App”\ncan\u202e “say";
    for (const identity of [
      { identityAtConsent: null },
      { verificationWithdrawnAt: new Date().toISOString() },
    ])
      expect(agentAccessSentence({ ...agent, ...identity, label }, ["Work"])).toBe(
        "“App' can 'say” can now use “Work”",
      );
  });
  it("quotes places, replaces closing marks and isolates right-to-left names", () => {
    expect(agentAccessSentence(agent, ["nothing", "«Work»"])).toBe(
      "ChatGPT can now use “nothing” and “'Work'”",
    );
    const name = "س".repeat(48);
    const quoted = `“\u2068${name}\u2069”`;
    const sentence = agentAccessSentence({ ...agent, identityAtConsent: null, label: name }, [
      name,
      name,
    ]);
    expect(sentence).toBe(`${quoted} can now use ${quoted} and ${quoted}`);
    expect(sentence.length).toBeLessThanOrEqual(notificationBodyMaxCharacters);
  });
  it("cuts at character boundaries and always leaves room for the whole sentence", () => {
    const name = "a".repeat(46) + "👩‍💻".repeat(12);
    const sentence = agentAccessSentence({ ...agent, identityAtConsent: null, label: name }, [
      name,
      name,
    ]);
    const cut = "a".repeat(46);
    expect(sentence).toBe(`“${cut}” can now use “${cut}” and “${cut}”`);
    expect(sentence.length).toBeLessThanOrEqual(notificationBodyMaxCharacters);
  });
});

it("counts only new places in the grant as held", () => {
  const profile = { kind: "browser-profile", profileId: createId("browserProfile") } as const;
  const device = { kind: "device", deviceId: createId("device") } as const;
  const screen = {
    kind: "device-thing",
    deviceId: device.deviceId,
    thing: "screen",
    access: "read-write",
  } as const;
  const plugin = {
    kind: "plugin",
    target: { kind: "installed", pluginId: "notes" },
    access: "read",
  } as const;
  const full = { scope: "everything" } as const;
  const held = { ...selected, resources: [device, profile] };
  const justProfile = { ...selected, resources: [profile] };
  const changes = (after: AgentGrant, before: AgentGrant = selected) =>
    agentAccessPlaces(after, before);
  expect(agentAccessPlaces(held, selected)).toEqual({
    devices: [device.deviceId],
    profiles: [profile.profileId],
    tasks: false,
  });
  expect(agentAccessPlaces(justProfile, selected)).toEqual({
    devices: [],
    profiles: [profile.profileId],
    tasks: false,
  });
  expect(changes(justProfile, held)).toBeNull();
  expect(changes(justProfile, full)).toBeNull();
  expect(changes(full, full)).toBeNull();
  expect(changes(full)).not.toBeNull();
  expect(changes({ ...selected, resources: [plugin] })).toBeNull();
  expect(changes({ ...selected, resources: [plugin], tasks: true })).toEqual({
    devices: [],
    profiles: [],
    tasks: true,
  });
  expect(
    changes({ ...selected, resources: [plugin], tasks: true }, { ...selected, tasks: true }),
  ).toBeNull();
  const app = { displayName: "Notes", bundleId: "notes", teamId: null };
  for (const item of [screen, { ...screen, thing: deviceThingKey(app), app }]) {
    expect(
      changes(
        { ...selected, resources: [item] },
        { ...selected, resources: [{ ...item, access: "read" }] },
      ),
    ).toEqual({
      devices: [device.deviceId],
      profiles: [],
      tasks: false,
    });
    const observing = { ...selected, resources: [{ ...item, tools: ["observe"] }] };
    const acting = { ...selected, resources: [{ ...item, tools: ["observe", "act"] }] };
    expect(changes(acting, observing)?.devices).toEqual([device.deviceId]);
    expect(
      changes(observing, { ...selected, resources: [{ ...item, access: "read" }] }),
    ).toBeNull();
    expect(changes({ ...selected, resources: [item] }, acting)).toBeNull();
  }
  expect(changes({ ...selected, files: [device.deviceId] })).toEqual({
    devices: [device.deviceId],
    profiles: [],
    tasks: false,
  });
  expect(changes({ ...selected, resources: [profile, screen, plugin] })).toEqual({
    devices: [device.deviceId],
    profiles: [profile.profileId],
    tasks: false,
  });
});

it("counts the Home's newly covered browser beside a phone but only once with its own computer", () => {
  const computer = { kind: "device", deviceId: createId("device") } as const;
  const screen = {
    kind: "device-thing",
    deviceId: createId("device"),
    thing: "screen",
    access: "read-write",
  } as const;
  const apps = { kind: "device-apps", deviceId: computer.deviceId } as const;
  const guest = { kind: "guest-browser", deviceId: computer.deviceId } as const;
  const profile = { kind: "browser-profile", profileId: createId("browserProfile") } as const;
  const stored = { ...selected, resources: [computer, screen] };
  const held = { ...selected, resources: [apps, guest, profile, screen] };
  const names = (before: AgentGrant) => {
    const added = agentAccessPlaces(held, before)!;
    expect(added.profiles).toEqual([profile.profileId]);
    return agentAccessNames(
      stored,
      [{ name: "Personal", deviceId: computer.deviceId }],
      added.devices.map((id) => ({ id, name: id === computer.deviceId ? "Laptop" : "Phone" })),
    );
  };
  expect(names({ ...selected, resources: [apps, guest, { ...screen, access: "read" }] })).toEqual([
    "Personal",
    "Phone",
  ]);
  expect(names({ ...selected, resources: [screen] })).toEqual(["Laptop"]);
});
