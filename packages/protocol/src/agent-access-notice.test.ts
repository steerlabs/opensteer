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
      "ChatGPT can now use everything you allow, except browsers made for other agents",
    );
    expect(agentAccessSentence(agent, [])).toBe("ChatGPT connected");
  });
  it("names the main computer for tasks and counts additional places", () => {
    const withTasks = { ...agent, grant: { ...selected, tasks: true } };
    expect(agentAccessSentence(withTasks, [], "Studio")).toBe(
      "ChatGPT can now run tasks with files and commands on “Studio”",
    );
    expect(agentAccessSentence(withTasks, ["Work"], "Studio")).toBe(
      "ChatGPT can now use “Work” and run tasks with files and commands on “Studio”",
    );
    expect(agentAccessSentence(withTasks, ["Work", "Mail"], "Studio")).toBe(
      "ChatGPT can now use “Work” and 1 more, and run tasks with files and commands on “Studio”",
    );
    expect(agentAccessSentence(withTasks, ["Work", "Mail", "Shop"], "Studio")).toBe(
      "ChatGPT can now use “Work” and 2 more, and run tasks with files and commands on “Studio”",
    );
    for (const letter of ["W", "Ｗ", "س"]) {
      const label = letter.repeat(48);
      const named = { ...withTasks, identityAtConsent: null, label };
      for (const count of [1, 64]) {
        const places = Array.from({ length: count }, () => label);
        const sentence = agentAccessSentence(named, places, label);
        expect(sentence).not.toContain(label);
        expect(sentence.split(letter.repeat(25) + "…")).toHaveLength(4);
        expect(sentence.length).toBeLessThanOrEqual(notificationBodyMaxCharacters);
      }
    }
  });
  it.each([20, 26, 27, 48, 120])("marks only clipped names at %i characters", (length) => {
    const label = "x".repeat(length);
    const shown = length <= 26 ? label : "x".repeat(25) + "…";
    const place = length <= 48 ? label : "x".repeat(47) + "…";
    const connection = { ...agent, label, identityAtConsent: null };
    const own = agentAccessNames(
      selected,
      [{ name: label, deviceId: null, madeForConnectionId: "this" }],
      [],
      "this",
    );
    expect(agentAccessSentence(connection, own)).toBe(`“${shown}” can now use its own browser`);
    expect(agentAccessSentence(connection, [label, label])).toBe(
      `“${shown}” can now use “${place}” and “${place}”`,
    );
    const tasks = { ...connection, grant: { ...selected, tasks: true } };
    expect(agentAccessSentence(tasks, own, label)).toBe(
      `“${shown}” can now use its own browser and run tasks with files and commands on “${shown}”`,
    );
    const verified = {
      ...agent,
      identityAtConsent: { ...agent.identityAtConsent, displayName: label },
    };
    expect(agentAccessSentence(verified, own)).toBe(`${shown} can now use its own browser`);
  });

  it("names browsers by the connection they were made for, including in a list with tasks", () => {
    const connection = { ...agent, identityAtConsent: null, label: "OpenCode" };
    const profile = (name: string, madeForConnectionId: string | null) => ({
      name,
      deviceId: null,
      madeForConnectionId,
    });
    const own = profile("Renamed", "this");
    const someone = profile("OpenCode’s browser", "other");
    const personal = profile("Calendar", null);
    const names = (...rows: ReturnType<typeof profile>[]) =>
      agentAccessNames(selected, rows, [], "this");
    expect(agentAccessSentence(connection, names(someone))).toBe(
      "“OpenCode” can now use “OpenCode’s browser”",
    );
    expect(agentAccessSentence(connection, names(someone, own))).toBe(
      "“OpenCode” can now use its own browser and “OpenCode’s browser”",
    );
    expect(agentAccessSentence(connection, names(own, profile("Work", "this")))).toBe(
      "“OpenCode” can now use its own browsers",
    );
    const tasks = { ...connection, grant: { ...selected, tasks: true } };
    expect(agentAccessSentence(tasks, names(own), "Studio")).toBe(
      "“OpenCode” can now use its own browser and run tasks with files and commands on “Studio”",
    );
    expect(agentAccessSentence(tasks, names(personal, own), "Studio")).toBe(
      "“OpenCode” can now use its own browser and “Calendar”, and run tasks with files and commands on “Studio”",
    );
    const label = "س".repeat(120);
    const body = agentAccessSentence(
      { ...tasks, label },
      names(own, profile("Work", "this"), profile(label, null)),
      label,
    );
    const clipped = `“\u2068${"س".repeat(25)}…\u2069”`;
    expect(body).toBe(
      `${clipped} can now use its own browsers and ${clipped}, and run tasks with files and commands on ${clipped}`,
    );
    expect(body.length).toBeLessThanOrEqual(notificationBodyMaxCharacters);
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
    expect(sentence).toBe(`“\u2068${"س".repeat(25)}…\u2069” can now use ${quoted} and ${quoted}`);
    expect(sentence.length).toBeLessThanOrEqual(notificationBodyMaxCharacters);
  });
  it("cuts at character boundaries and always leaves room for the whole sentence", () => {
    const label = "a".repeat(24) + "👩‍💻";
    const name = "a".repeat(46) + "👩‍💻".repeat(12);
    const sentence = agentAccessSentence({ ...agent, identityAtConsent: null, label }, [
      name,
      name,
    ]);
    const cut = "a".repeat(46) + "…";
    expect(sentence).toBe(`“${"a".repeat(24)}…” can now use “${cut}” and “${cut}”`);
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
      [{ name: "Personal", deviceId: computer.deviceId, madeForConnectionId: null }],
      added.devices.map((id) => ({ id, name: id === computer.deviceId ? "Laptop" : "Phone" })),
      "this",
    );
  };
  expect(names({ ...selected, resources: [apps, guest, { ...screen, access: "read" }] })).toEqual([
    "Personal",
    "Phone",
  ]);
  expect(names({ ...selected, resources: [screen] })).toEqual(["Laptop"]);
});
