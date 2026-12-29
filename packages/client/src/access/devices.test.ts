import {
  allTools,
  decideAccess,
  readOnlyTools,
  desktopAppKey,
  deviceReachRule,
  deviceThingDecision,
  type DeviceFeature,
  type DevicePermissionState,
  type DeviceId,
  type RuledDevice,
} from "@opensteer/core";
import { AccessSetCommandSchema, type AccessChange, type AccessView } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { mockAccessConnections } from "../mock/mock-connected-agents.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import {
  accessCopy,
  appPickerView,
  appRow,
  checkAccessFolder,
  computerUseView,
  deviceAccessView,
  deviceFeatureView,
  filesView,
  pluginsSetOn,
  previewAccessChange,
  setupAccessChanges,
  setupAccessDraft,
  setupAccessView,
  setupClears,
  setupEnrollmentAccess,
  setupSaveOrder,
} from "./index.js";

const agents = mockAccessConnections(new Date());
const host = new MockHostClient({ latencyMs: 0, connections: agents });
const view: AccessView = await host.getAccess();
host.dispose();
const named = (name: string) => view.devices.find((device) => device.name === name)!;
const mini = named("Mac mini");
const imac = named("Studio iMac");
const phone = named("Alex's iPhone");
const screenPhone = named("Work iPhone");
/** Another Mac with none of its own choices. */
const air = previewAccessChange(
  { devices: [imac], plugins: [] },
  { kind: "device", deviceId: imac.deviceId, access: "allow", reset: true },
).devices[0]!;
const only: AccessView = { devices: [mini, air], plugins: [] };
const deviceId = air.deviceId;
const home = "/Users/tim";
const app = { bundleId: "com.example.Editor", displayName: "Editor", teamId: null };
const after = (from: AccessView, change: AccessChange, id: DeviceId = deviceId) =>
  previewAccessChange(from, change).devices.find((device) => device.deviceId === id)!;
describe("Devices", () => {
  it("says what a Mac lets agents use, and links to the plugins on it", () => {
    const page = deviceAccessView(view, mini);
    expect(page.preset?.choices.map((c) => c.label)).toEqual(["Full access", "Ask first"]);
    // Two apps it always allows, which is what Full access says anyway: nothing to reset.
    expect(mini.apps?.set.map(({ rule }) => rule)).toEqual(["allow", "allow"]);
    expect(page.preset).toMatchObject({ note: "Includes what you add later.", reset: null });
    expect(page.rows.map((r) => [r.title, r.summary, r.destination?.page ?? null])).toEqual([
      ["Computer Use", "All apps", "apps"],
      ["Files and commands", "Always on", null],
      ["Plugins on this Mac", "4", "plugins"],
    ]);
    expect(page.rows[0]?.detail).toBe("See and control apps");
    const disabled = deviceAccessView(view, mini, {
      here: mini.deviceId,
      computerUseOff: "Computer Use is off.",
    });
    expect(disabled.rows[0]?.summary).toBe("Off");
    expect(page.features).toEqual([]);
    expect(page.who?.note).toBe("Claude Code and Codex can also use this Mac.");
    expect(page.browser).toBe(
      "Agents can also use Opensteer’s browser here. It’s separate from your Chrome.",
    );
    expect(deviceAccessView(view, air).preset?.note).toBe("Includes what you add later.");
    const setup = deviceAccessView(view, air, { setup: true, browser: false });
    expect(setup).toMatchObject({ browser: null, who: null });
    expect(setup.rows.map(({ id }) => id)).toEqual(["apps", "files"]);
    expect(deviceAccessView({ ...view, plugins: [] }, mini).rows.at(-1)?.summary).toBe("None");
  });
  it("names everything a reset puts back, its plugins too", () => {
    const { pluginId } = view.plugins.find(({ name }) => name === "Messages")!;
    const { deviceId } = mini;
    const source = { kind: "device", deviceId } as const;
    const { app } = mini.apps!.set.find(({ app }) => app.displayName === "Calendar")!;
    const chosen = previewAccessChange(
      previewAccessChange(view, { kind: "app", deviceId, app, rule: "refuse" }),
      { kind: "plugin", pluginId, source, rule: "refuse" },
    );
    const { preset } = deviceAccessView(
      chosen,
      chosen.devices.find((device) => device.deviceId === deviceId)!,
    );
    expect(preset?.note).toBe("What’s set below still applies.");
    // Notes is always allowed, as Full access allows it: a reset changes nothing there.
    expect(preset?.reset).toEqual({
      label: "Reset 2 settings",
      title: "Reset Mac mini?",
      lines: [
        "These go back to Full access, so agents can use them without asking.",
        "Apps: Calendar",
        "Plugins: Messages",
      ],
      confirm: "Reset",
      change: { kind: "device", deviceId, access: "allow", reset: true },
    });
    // A limit on every computer is not this one's to reset, until it has fewer tools than that.
    const every = { kind: "plugin", pluginId, source: { kind: "plugin" } } as const;
    const limited = previewAccessChange(view, { ...every, tools: readOnlyTools });
    expect(pluginsSetOn(limited, deviceId)).toEqual([]);
    const fewer = { kind: "selected" as const, names: ["search_messages"] };
    const own = previewAccessChange(limited, { kind: "plugin", pluginId, source, tools: fewer });
    expect(pluginsSetOn(own, deviceId)).toEqual(["Messages"]);
    const back = previewAccessChange(own, preset!.reset!.change);
    expect(back.plugins.find((plugin) => plugin.pluginId === pluginId)).toMatchObject({
      limit: readOnlyTools,
      sources: [{ tools: readOnlyTools }, { tools: readOnlyTools }],
    });
    const reset = previewAccessChange(chosen, preset!.reset!.change);
    expect(pluginsSetOn(reset, deviceId)).toEqual([]);
    const after = reset.devices.find((device) => device.deviceId === deviceId)!;
    expect(deviceAccessView(reset, after).preset?.reset).toBeNull();
  });
  it("keeps a disabled device’s saved choices out of what holds", () => {
    const changed = { ...air, access: "ask" as const, changed: 2 };
    expect(deviceAccessView(view, { ...changed, changed: 0 }).preset?.note).toBe(accessCopy.ask);
    const off = { ...changed, access: "none" as const };
    const page = deviceAccessView(view, off);
    expect(page).toMatchObject({
      browser: null,
      who: null,
      preset: {
        reset: null,
        note: "Agents can’t use this Mac or ask to. Its settings are saved.",
      },
    });
    expect(deviceAccessView(view, { ...off, changed: 0 }).preset?.note).toBe(
      "Agents can’t use this Mac or ask to.",
    );
    expect(page.rows.slice(0, 2).map((r) => r.summary)).toEqual(["No access", "No access"]);
    const link = { destination: { page: "device", deviceId: off.deviceId } };
    expect(computerUseView(off)).toMatchObject({ rows: [], choices: [], choose: null, link });
    expect(filesView(off, mini.name)).toMatchObject({
      rows: [],
      choices: [],
      add: null,
      link,
      runTasks: null,
    });
  });
  it("lists what an iPhone has of its own in place, and fixes the cloud computer’s files", () => {
    const mobile = deviceAccessView(view, phone, { here: phone.deviceId });
    expect(mobile).toMatchObject({ phone: true, browser: null, rows: [], detail: "This iPhone" });
    expect(mobile.features.map((f) => [f.title, f.summary, f.detail])).toEqual([
      ["Photos", "Allow", null],
      ["Location", "Allow", null],
      ["Calendar", "Allow", null],
      ["Contacts", "Allow", null],
      ["Reminders", "Allow", null],
    ]);
    expect(deviceAccessView(view, screenPhone).features.map((f) => f.title)).toEqual(["Screen"]);
    expect(filesView(phone, mini.name)).toBeNull();
    const cloud = deviceAccessView(
      { ...view, plugins: [] },
      { ...mini, platform: "cloud", apps: null },
    );
    expect(cloud).toMatchObject({
      cloud: true,
      preset: null,
      rows: [{ summary: "Always on", destination: null }, { id: "plugins" }],
    });
  });
});
describe("What a phone has of its own", () => {
  const { deviceId } = phone;
  const feature = (
    device: typeof phone,
    kind: DeviceFeature,
    options?: Parameters<typeof deviceFeatureView>[2],
  ) =>
    deviceFeatureView(
      device,
      device.features.find((f) => f.kind === kind)!,
      options,
    );
  it("goes back to following the phone when it is set to what the phone gives", () => {
    const calendar = feature(phone, "calendar");
    expect(calendar.change("ask")).toEqual({ kind: "calendar", deviceId, rule: "ask" });
    expect(calendar.change("allow")).toEqual({ kind: "calendar", deviceId, rule: null });
    // A phone's own access never lends its screen, so asking is what the screen goes back to.
    const screen = feature(screenPhone, "screen");
    expect(screen.change("allow")).toMatchObject({ rule: "allow" });
    expect(screen.change("ask")).toMatchObject({ rule: null });
    expect(screen.picker).toBeNull();
  });
  it("offers its tools where there are some to pick, and names a limit", () => {
    const calendar = feature(phone, "calendar");
    expect(calendar.picker?.choices.map((c) => c.label)).toEqual([
      "All tools",
      "Read-only tools",
      "Specific tools",
    ]);
    const limited = after(view, calendar.changeTools(readOnlyTools), deviceId);
    expect(limited.changed).toBe(1);
    expect(feature(limited, "calendar").detail).toBe("Read-only tools");
    // One tool that only reads is all there is to it.
    expect(feature(phone, "contacts").picker).toBeNull();
    expect(feature(after(view, calendar.change("refuse"), deviceId), "calendar")).toMatchObject({
      decision: "refuse",
      picker: null,
      detail: null,
    });
  });
  it("offers a reset for what differs from the phone, never for an Always allow under Full access", () => {
    const resets = (access: "allow" | "ask", own: "allow" | "ask" | "refuse") => {
      const from = { devices: [phone], plugins: [] };
      const set = previewAccessChange(
        previewAccessChange(from, { kind: "device", deviceId, access, reset: true }),
        { kind: "photos", deviceId, rule: own },
      );
      return deviceAccessView(set, set.devices[0]!).preset?.reset?.label ?? null;
    };
    expect([resets("allow", "allow"), resets("ask", "ask")]).toEqual([null, null]);
    for (const [access, own] of [
      ["allow", "ask"],
      ["allow", "refuse"],
      // What was always allowed still is once the phone asks first, so that can be put back.
      ["ask", "allow"],
    ] as const)
      expect(resets(access, own)).toBe("Reset 1 setting");
  });
  it("shows that a screen was chosen, which its device's reset counts", () => {
    const screen = (own: "allow" | "refuse" | null) =>
      deviceFeatureView(phone, {
        kind: "screen",
        own,
        decision: own ?? "ask",
        tools: allTools,
        offers: [],
        system: null,
      }).detail;
    expect([screen("allow"), screen("refuse"), screen(null)]).toEqual([
      "Changed from Ask first",
      null,
      null,
    ]);
  });
  it("says what iOS keeps off, and offers what helps only on the phone itself", () => {
    const reported = (system: DevicePermissionState | null) => ({
      ...phone,
      features: phone.features.map((f) => ({ ...f, system })),
    });
    const blocked = reported("denied");
    const here = (kind: DeviceFeature, system: DevicePermissionState | null) => {
      const { detail, blocked, remedy } = feature(reported(system), kind, { here: true });
      return [detail, blocked, remedy?.act, remedy?.label];
    };
    expect(here("calendar", "requestable")).toEqual(["Not turned on yet", true, "ask", "Turn on"]);
    expect(here("calendar", null)).toEqual(["Not turned on yet", true, "ask", "Turn on"]);
    expect(here("calendar", "denied")).toEqual([
      "Off in iPhone Settings",
      true,
      "settings",
      "Open Settings",
    ]);
    expect(here("calendar", "write-only")).toEqual([
      "Agents can add, not read",
      false,
      "settings",
      "Open Settings",
    ]);
    expect(here("photos", "limited")).toEqual([
      "Only the photos you picked",
      false,
      "choose",
      "Choose photos",
    ]);
    expect(here("contacts", "limited").slice(2)).toEqual(["choose", "Choose contacts"]);
    expect(here("location", "limited")).toEqual([
      "Approximate location only",
      false,
      "settings",
      "Open Settings",
    ]);
    expect(here("photos", "granted")).toEqual([null, false, undefined, undefined]);
    expect(feature(blocked, "calendar")).toMatchObject({
      detail: "Open Opensteer on Alex's iPhone to turn it on.",
      blocked: true,
      remedy: null,
    });
    // Nothing is asked for that agents may not use anyway, or before the phone is added.
    const off = { ...blocked, access: "none" as const };
    expect(feature(off, "calendar", { here: true })).toMatchObject({
      decision: "refuse",
      choices: [],
      detail: null,
      remedy: null,
    });
    expect(feature(blocked, "calendar", { here: true, setup: true }).remedy).toBeNull();
  });
});
describe("Computer Use", () => {
  it.each([
    ["allow", "allow", "All apps"],
    ["ask", "ask", "Ask first"],
    ["selected", "refuse", "0 apps"],
    ["refuse", "refuse", "Don’t allow"],
  ] as const)("resolves %s and clears matching exceptions", (rule, usual, summary) => {
    const current = previewAccessChange(only, { kind: "apps", deviceId, rule });
    const device = current.devices[1]!;
    const page = computerUseView(device);
    expect(page.summary).toBe(summary);
    expect(page.choices.map((c) => c.label)).toEqual([
      "Allow all apps",
      "Ask first",
      "Specific apps",
      "Don’t allow",
    ]);
    const row = appRow(device, app);
    expect(row.decision).toBe(usual);
    expect(row.change(usual)).toMatchObject({ rule: null });
    expect(row.change(null)).toMatchObject({ rule: null });
    const next = previewAccessChange(current, row.change(usual === "allow" ? "ask" : "allow"))
      .devices[1]!;
    expect(computerUseView(next).rows).toHaveLength(rule === "refuse" ? 0 : 1);
    expect(appRow(next, app).checked).toBe(rule !== "refuse");
    expect(appPickerView(device, { total: 0, apps: [] }, "Editor").empty).toBe(
      "No app called “Editor” on Studio iMac.",
    );
  });
  it.each(["windows", "linux"])("can only ask about a new app on %s", (platform) => {
    const pc = { ...air, platform, apps: { ...air.apps!, canAllowAll: false } };
    const page = computerUseView(pc);
    expect(page.choices.map((c) => c.value)).toEqual(["ask", "selected", "refuse"]);
    expect(page.rule).toBe("ask");
    const picker = appPickerView(pc, {
      apps: [],
      desktopApps: [
        {
          identity: {
            platform: "linux",
            desktopId: null,
            packageIdentity: null,
            displayName: "Code",
            executableIdentity: "/bin/code",
          },
          running: true,
        },
      ],
      total: 1,
    });
    expect(picker.rows[0]).toMatchObject({ checked: true, decision: "ask", running: true });
  });
  it.each(["allow", "ask", "refuse"] as const)(
    "shows an app set to %s as off once another developer signs it, until it is chosen again",
    (rule) => {
      const signed = { ...app, teamId: "ABCDE12345" };
      const current = previewAccessChange(only, { kind: "app", deviceId, app: signed, rule });
      const resigned = { ...app, teamId: "VWXYZ67890" };
      const row = appRow(current.devices[1]!, resigned);
      expect(row.decision).toBe("refuse");
      const next = previewAccessChange(current, row.change("ask")).devices[1]!;
      expect(
        next.apps!.set.filter((item) => desktopAppKey(item.app) === desktopAppKey(app)),
      ).toEqual([{ app: resigned, rule: "ask" }]);
      expect(appRow(next, resigned).decision).toBe("ask");
    },
  );
  it("keeps a renamed app by identity", () => {
    const { app } = mini.apps!.set[0]!;
    expect(appRow(mini, { ...app, displayName: "New name" }).decision).toBe("allow");
  });
});
describe("Files and commands", () => {
  it.each([
    ["~/Work", "You already picked ~/Work."],
    ["~/Work/Notes", "~/Work/Notes is inside ~/Work, which you already picked."],
    ["~", "~ contains ~/Work. Remove that one first."],
    ["Work", "Enter a full folder path, like ~/Documents."],
    ["/", "Enter a full folder path, like ~/Documents."],
    ["~/Work/..", "Enter a full folder path, like ~/Documents."],
  ])("checks %s against existing folders", (path, expected) => {
    expect(checkAccessFolder([{ path: home + "/Work", mode: "read" }], path, home)).toEqual({
      problem: expected,
      folder: null,
    });
  });
  it("uses the device’s home and the shared Windows path checks", () => {
    expect(checkAccessFolder([], "  ~/Work/// ", home).folder).toEqual({
      path: home + "/Work",
      mode: "read",
    });
    expect(checkAccessFolder([], "~/Work").folder).toBeNull();
    expect(
      checkAccessFolder([{ path: "C:\\Work", mode: "read" }], "c:/work/new").problem,
    ).toContain("inside");
    expect(
      checkAccessFolder([{ path: home + "/Work", mode: "read" }], "~/Work2", home).problem,
    ).toBeNull();
    expect(
      checkAccessFolder(
        Array.from({ length: 32 }, (_, i) => ({ path: "/" + i, mode: "read" })),
        "/more",
      ).problem,
    ).toContain("32");
  });
  it("changes one folder at a time, turns commands and tasks off, and leaves the main computer fixed", () => {
    const page = filesView(air, mini.name, home)!;
    expect(page.choices.map((c) => c.label)).toEqual([
      "All files and commands",
      "Ask first",
      "Specific folders",
      "Don’t allow",
    ]);
    expect(page.runTasks?.change(true)).toEqual({
      kind: "files",
      deviceId,
      rule: null,
      runTasks: true,
    });
    const summaries = page.choices.map(
      (c) => filesView(previewAccessChange(only, c.change).devices[1]!, mini.name)!.summary,
    );
    expect(summaries).toEqual(["All files", "Ask first", "0 folders", "Don’t allow"]);
    const selected = previewAccessChange(only, page.choices[2]!.change);
    const empty = filesView(selected.devices[1]!, mini.name, home)!;
    expect(empty.runTasks).toBeNull();
    expect(empty.note).toBe(
      "Everything inside a folder is included. Tasks run on Mac mini instead of here, and an app you allow can still open files outside these folders.",
    );
    const added = previewAccessChange(selected, empty.add!.check("~/Work").change!);
    const row = filesView(added.devices[1]!, mini.name, home)!.rows[0]!;
    expect(row).toMatchObject({ title: "Work", detail: "~/Work", summary: "Read only" });
    expect(row.change("read-write")).toMatchObject({ folders: [{ mode: "read-write" }] });
    expect(row.change(null)).toMatchObject({ folders: [] });
    expect(filesView(mini, mini.name)).toMatchObject({
      choices: [],
      runTasks: null,
      summary: "Always on",
    });
  });
});
describe("Setup", () => {
  it.each([mini, air, phone])(
    "defaults $name to Full access and names only agents with everything",
    (device) => {
      const page = setupAccessView(device, mini.name, agents);
      expect(page.value).toBe("allow");
      expect(page.choices).toHaveLength(device.main ? 2 : 3);
      expect(page.agents).toContain("Codex can use everything you allow");
      expect(page.agents).not.toContain("Claude");
      if (!device.main)
        expect(setupAccessView({ ...device, access: "none" }, mini.name, agents)).toMatchObject({
          customize: null,
          agents: null,
        });
      expect(page.choices[0]!.note).toBe(
        device === phone
          ? "Agents can use this iPhone without asking."
          : device.main
            ? "Agents can use apps on this Mac."
            : "Agents can use apps, files and commands on this Mac.",
      );
    },
  );
  it("previews changes locally then names the enrolled device, with exceptions before the preset", () => {
    const draft = setupAccessDraft({
      deviceId,
      name: "New iPhone",
      platform: "ios",
      main: false,
      features: ["photos", "calendar"],
    });
    const device = previewAccessChange(draft, { kind: "calendar", deviceId, rule: "ask" })
      .devices[0]!;
    expect(setupAccessView(device, mini.name).customize).toBe("Customize (1 changed)");
    expect(setupEnrollmentAccess(device)).toMatchObject({ use: false, apps: true, files: false });
    expect(setupAccessChanges(device, phone.deviceId)).toEqual([
      { kind: "calendar", rule: "ask", deviceId: phone.deviceId },
      { kind: "device", access: "allow", deviceId: phone.deviceId },
    ]);
    const mac = setupAccessDraft({ deviceId, name: "New Mac", platform: "macos", main: false });
    const custom = previewAccessChange(mac, { kind: "apps", deviceId, rule: "selected" });
    const changes = setupAccessChanges(custom.devices[0]!, mini.deviceId);
    expect(changes).toMatchObject([
      { kind: "apps", deviceId: mini.deviceId },
      { kind: "files", rule: null, runTasks: true, deviceId: mini.deviceId },
      { kind: "device", access: "allow", deviceId: mini.deviceId },
    ]);
    for (const change of changes)
      AccessSetCommandSchema.parse({ type: "access.set", change, idempotencyKey: "test" });
    expect(mac.devices[0]?.changed).toBe(0);
  });
  it("sets whether tasks run here only beside all files, where setup shows it", () => {
    const draft = setupAccessDraft({
      deviceId: mini.deviceId,
      name: "Air",
      platform: "macos",
      main: false,
    });
    const files = (...chose: AccessChange[]) => {
      const chosen = chose.reduce<AccessView>(previewAccessChange, draft);
      return setupAccessChanges(chosen.devices[0]!).find((change) => change.kind === "files");
    };
    const { deviceId } = mini;
    const off = { kind: "files", deviceId, rule: null, runTasks: false } as const;
    expect(files()).toMatchObject({ rule: null, runTasks: true });
    // Saved as off, so it replaces what an earlier attempt left on.
    expect(files(off)).toMatchObject({ rule: null, runTasks: false });
    expect(files({ kind: "files", deviceId, rule: "selected" })).not.toHaveProperty("runTasks");
    expect(files({ kind: "device", deviceId, access: "ask" })).toBeUndefined();
    expect(files({ kind: "device", deviceId, access: "none" })).toBeUndefined();
  });
  it("clears only what the device holds and the draft's changes don't set", () => {
    const [notes] = mini.apps!.set.map((row) => row.app);
    const change = { kind: "app", deviceId: mini.deviceId, app: notes!, rule: null } as const;
    const draft = after(view, change, mini.deviceId);
    const changes = setupAccessChanges(draft);
    // The apps the draft keeps are set by its own changes, never cleared.
    expect(setupClears(view, changes, mini.deviceId)).toEqual([change]);
    expect(setupClears(view, changes, "rnr_unknown" as typeof deviceId)).toEqual([]);
  });
  it("clears app and file choices to follow what is above them, and never a plugin's", () => {
    const folders = [{ path: "/Users/tim/Taxes", mode: "read" as const }];
    const held: AccessChange[] = [
      { kind: "apps", deviceId, rule: "selected" },
      { kind: "app", deviceId, app, rule: "refuse" },
      { kind: "files", deviceId, rule: "selected", folders },
    ];
    const start: AccessView = { ...view, devices: [mini, air] };
    const current = held.reduce<AccessView>(previewAccessChange, start);
    // A draft that sets none of them.
    const clears = setupClears(current, [], deviceId);
    expect(clears).toEqual([
      { kind: "apps", deviceId, rule: null },
      { kind: "app", deviceId, app, rule: null },
      { kind: "files", deviceId, rule: null, folders: [] },
    ]);
    for (const change of clears)
      AccessSetCommandSchema.parse({ type: "access.set", change, idempotencyKey: "test" });
    const cleared = clears.reduce<AccessView>(previewAccessChange, current);
    expect(cleared.devices).toMatchObject([
      mini,
      { apps: { own: null, set: [] }, files: { own: null, folders: [] }, changed: 0 },
    ]);
    expect(cleared.plugins).toEqual(start.plugins);
  });
  it("never clears the files of a computer whose files are always on", () => {
    const folders = [{ path: "/Users/tim/Taxes", mode: "read" as const }];
    const current: AccessView = {
      ...view,
      devices: [{ ...mini, files: { ...mini.files!, folders } }],
    };
    expect(
      setupClears(current, [], mini.deviceId).filter((change) => change.kind === "files"),
    ).toEqual([]);
  });
});

describe("Setup saved one choice at a time", () => {
  const slack = { bundleId: "com.example.Slack", displayName: "Slack", teamId: null };
  const messages = { bundleId: "com.example.Messages", displayName: "Messages", teamId: null };
  const unlisted = { bundleId: "com.example.Unlisted", displayName: "Unlisted", teamId: null };
  // Each pair: what the Home holds before, then what setup chose, both from a clean device.
  const cases: [string, DeviceId, AccessChange[], AccessChange[]][] = [
    [
      "a refused app under an opened apps rule",
      mini.deviceId,
      [{ kind: "apps", deviceId: mini.deviceId, rule: "selected" }],
      [
        { kind: "apps", deviceId: mini.deviceId, rule: "ask" },
        { kind: "app", deviceId: mini.deviceId, app: messages, rule: "refuse" },
      ],
    ],
    [
      "a refused calendar left to a narrower phone with fewer tools",
      phone.deviceId,
      [{ kind: "calendar", deviceId: phone.deviceId, rule: "refuse" }],
      [
        { kind: "device", deviceId: phone.deviceId, access: "ask" },
        { kind: "calendar", deviceId: phone.deviceId, rule: null, tools: readOnlyTools },
      ],
    ],
    [
      "an app allowed under refused apps, dropped as the device narrows",
      mini.deviceId,
      [
        { kind: "app", deviceId: mini.deviceId, app: slack, rule: "allow" },
        { kind: "apps", deviceId: mini.deviceId, rule: "refuse" },
      ],
      [
        { kind: "device", deviceId: mini.deviceId, access: "ask" },
        { kind: "apps", deviceId: mini.deviceId, rule: null },
        { kind: "app", deviceId: mini.deviceId, app: slack, rule: null },
      ],
    ],
    [
      "a refusal dropped as the device narrows",
      mini.deviceId,
      [{ kind: "app", deviceId: mini.deviceId, app: messages, rule: "refuse" }],
      [
        { kind: "device", deviceId: mini.deviceId, access: "ask" },
        { kind: "app", deviceId: mini.deviceId, app: messages, rule: null },
      ],
    ],
    [
      "the device opened while its apps narrow to one",
      mini.deviceId,
      [
        { kind: "device", deviceId: mini.deviceId, access: "ask" },
        { kind: "app", deviceId: mini.deviceId, app: messages, rule: "refuse" },
      ],
      [
        { kind: "apps", deviceId: mini.deviceId, rule: "selected" },
        { kind: "app", deviceId: mini.deviceId, app: slack, rule: "allow" },
      ],
    ],
    [
      "the device narrowed while its apps open",
      mini.deviceId,
      [{ kind: "apps", deviceId: mini.deviceId, rule: "selected" }],
      [
        { kind: "device", deviceId: mini.deviceId, access: "ask" },
        { kind: "apps", deviceId: mini.deviceId, rule: null },
      ],
    ],
    [
      "a laptop's files and apps narrowed as its device does",
      deviceId,
      [],
      [
        { kind: "device", deviceId, access: "ask" },
        { kind: "files", deviceId, rule: "selected", folders: taxes },
        { kind: "apps", deviceId, rule: "selected" },
        { kind: "app", deviceId, app, rule: "allow" },
      ],
    ],
    [
      "a laptop's files and apps opened from Ask first",
      deviceId,
      [
        { kind: "device", deviceId, access: "ask" },
        { kind: "files", deviceId, rule: "selected", folders: taxes },
        { kind: "app", deviceId, app, rule: "refuse" },
      ],
      [
        { kind: "device", deviceId, access: "allow" },
        { kind: "files", deviceId, rule: null, folders: [] },
        { kind: "app", deviceId, app, rule: null },
      ],
    ],
    [
      "a laptop's folder made writable as it narrows",
      deviceId,
      [{ kind: "files", deviceId, rule: "selected", folders: taxes }],
      [
        { kind: "device", deviceId, access: "ask" },
        {
          kind: "files",
          deviceId,
          rule: "selected",
          folders: [{ path: "/Users/tim/Taxes", mode: "read-write" }],
        },
      ],
    ],
    [
      "tasks let run on a laptop as it opens",
      deviceId,
      [
        { kind: "device", deviceId, access: "ask" },
        { kind: "files", deviceId, rule: "allow", runTasks: false },
      ],
      [
        { kind: "device", deviceId, access: "allow" },
        { kind: "files", deviceId, rule: null, runTasks: true },
      ],
    ],
  ];
  it.each(cases)("never opens more than before and as chosen: %s", (_, id, held, chose) => {
    const clean = previewAccessChange(
      { ...view, devices: [mini, air, phone] },
      {
        kind: "device",
        deviceId: id,
        access: "allow",
        reset: true,
      },
    );
    const current = held.reduce<AccessView>(previewAccessChange, clean);
    const draft = chose.reduce<AccessView>(previewAccessChange, current);
    const chosen = setupAccessChanges(draft.devices.find((d) => d.deviceId === id)!);
    const saves = setupSaveOrder(current, [...chosen, ...setupClears(current, chosen, id)], id);
    const states = saves.reduce<AccessView[]>(
      (seen, change) => [...seen, previewAccessChange(seen.at(-1)!, change)],
      [current],
    );
    const apps = [slack, messages, app, unlisted];
    const before = opened(current, id, apps);
    const after = opened(draft, id, apps);
    expect(opened(states.at(-1)!, id, apps)).toEqual(after);
    for (const state of states)
      for (const [thing, decision] of Object.entries(opened(state, id, apps)))
        expect(rank[decision], `${thing} after ${states.indexOf(state)} saves`).toBeLessThanOrEqual(
          Math.max(rank[before[thing]!], rank[after[thing]!]),
        );
  });
});

const rank = { refuse: 0, selected: 1, ask: 2, allow: 3 } as const;
/** Every thing agents could use on a device, decided as admission decides it. */
function opened(
  view: AccessView,
  id: DeviceId,
  apps: readonly Parameters<typeof desktopAppKey>[0][],
): Record<string, keyof typeof rank> {
  const device = view.devices.find((d) => d.deviceId === id)!;
  const ruled: RuledDevice = {
    off: device.access === "none",
    rules: {
      preset: device.access === "allow" ? "allow" : "ask",
      ...(device.apps?.own ? { apps: device.apps.own } : {}),
      ...(device.files?.own ? { files: device.files.own } : {}),
    },
  };
  const things: Record<string, keyof typeof rank> = {};
  for (const one of apps)
    things[`app ${one.displayName}`] = deviceThingDecision(
      ruled,
      "app",
      device.apps?.set.find((row) => desktopAppKey(row.app) === desktopAppKey(one))?.rule ?? null,
    );
  if (device.files) {
    const files = deviceReachRule(ruled, "files");
    things.files = files;
    // Tasks run there only while all its files are allowed.
    things.tasks = files === "allow" && device.files.runTasks ? "allow" : "refuse";
    for (const { path } of [...device.files.folders, ...taxes]) {
      const held = device.files.folders.find((folder) => folder.path === path);
      const chosen = (mode: "read" | "read-write") =>
        files !== "selected"
          ? files
          : held && (mode === "read" || held.mode === mode)
            ? "allow"
            : "refuse";
      things[`read ${path}`] = chosen("read");
      things[`write ${path}`] = chosen("read-write");
    }
  }
  for (const { kind, own, tools } of device.features)
    for (const tool of [
      { name: "read", readOnly: true },
      { name: "write", readOnly: false },
    ])
      things[`${kind} ${tool.name}`] = decideAccess({
        given: allTools,
        rule: {
          decision: deviceThingDecision(ruled, kind === "screen" ? "shared-input" : "plugin", own),
          tools,
        },
        tool,
      }).answer;
  return things;
}
const taxes = [{ path: "/Users/tim/Taxes", mode: "read" as const }];
