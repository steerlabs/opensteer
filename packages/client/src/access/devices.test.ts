import {
  allTools,
  decideAccess,
  readOnlyTools,
  desktopAppKey,
  deviceReachRule,
  deviceThingDecision,
  type AccessDecision,
  type DeviceId,
  type RuledDevice,
} from "@opensteer/core";
import { AccessSetCommandSchema, type AccessChange, type AccessView } from "@opensteer/protocol";
import { describe, expect, it } from "vitest";
import { MockAccess } from "../mock/mock-access.js";
import {
  accessCopy,
  appPickerView,
  appRow,
  checkAccessFolder,
  computerUseView,
  deviceAccessRows,
  deviceAccessView,
  devicePluginsView,
  filesView,
  previewAccessChange,
  setupAccessChanges,
  setupAccessDraft,
  setupAccessView,
  setupClears,
  setupEnrollmentAccess,
  setupSaveOrder,
} from "./index.js";

const mock = new MockAccess();
const agents = mock.connections(new Date());
const view: AccessView = mock.read(agents);
const studio = view.devices[0]!,
  air = view.devices[1]!,
  phone = view.devices[2]!;
const deviceId = air.deviceId;
const home = "/Users/tim";
const app = { bundleId: "com.example.Editor", displayName: "Editor", teamId: null };
describe("Devices", () => {
  it("puts the main computer first and this device next, and explains exceptions", () => {
    expect(
      deviceAccessRows(view, phone.deviceId).map((r) => [r.title, r.summary, r.detail]),
    ).toEqual([
      ["Studio Mac", "Full access, 4 changed", "Runs your agents"],
      ["Tim’s iPhone", "Full access", "This iPhone"],
      ["MacBook Air", "Full access", null],
    ]);
    const page = deviceAccessView(view, studio);
    expect(page.preset?.choices.map((c) => c.label)).toEqual(["Full access", "Ask first"]);
    expect(page.preset?.note).toBe("Your changes below still apply.");
    expect(page.preset?.reset?.change).toEqual({
      kind: "device",
      deviceId: studio.deviceId,
      access: "allow",
      reset: true,
    });
    expect(page.rows.map((r) => [r.title, r.summary])).toEqual([
      ["Computer Use", "All apps"],
      ["Files and commands", "Always on"],
      ["Plugins", "2 of 4 allowed"],
    ]);
    expect(page.rows[0]?.detail).toBe("2 apps set differently");
    expect(page.rows[1]?.destination).toBeNull();
    expect(page.who?.note).toBe("Claude Code and Codex can also use this Mac.");
    expect(page.browser).toBe(
      "Agents can also use Opensteer’s browser here. It’s separate from your Chrome.",
    );
    expect(deviceAccessView(view, air)).toMatchObject({
      needs: { title: "Finish Computer Use setup" },
      preset: { note: "Includes apps and plugins you add later." },
    });
    expect(deviceAccessView(view, air, { setup: true, browser: false })).toMatchObject({
      needs: null,
      browser: null,
      who: null,
    });
  });
  it("keeps a disabled device’s saved choices out of the effective summary", () => {
    const changed = { ...air, access: "ask" as const, changed: 2 };
    expect(deviceAccessRows({ devices: [changed], plugins: [] })[0]!.summary).toBe(
      "Ask first, 2 changed",
    );
    expect(deviceAccessView(view, { ...changed, changed: 0 }).preset?.note).toBe(accessCopy.ask);
    const off = { ...changed, access: "none" as const };
    expect(deviceAccessRows({ devices: [off], plugins: [] })[0]!.summary).toBe("No access");
    const page = deviceAccessView(view, off);
    expect(page).toMatchObject({
      needs: null,
      browser: null,
      who: null,
      preset: {
        reset: null,
        note: "Agents can’t use this Mac or ask to. Your choices below are saved.",
      },
    });
    expect(page.rows.slice(0, 2).map((r) => r.summary)).toEqual(["Don’t allow", "Don’t allow"]);
    expect(computerUseView(off)).toMatchObject({ rows: [], choices: [], choose: null });
    expect(filesView(off, studio.name)).toMatchObject({
      rows: [],
      choices: [],
      add: null,
      runTasks: null,
    });
  });
  it("shows a screen where supported, skips a phone’s files and browser, and fixes the cloud computer’s files", () => {
    const mobile = deviceAccessView(view, phone);
    expect(mobile).toMatchObject({
      phone: true,
      browser: null,
      rows: [{ detail: "Phone screen", summary: "Ask first" }, { title: "Plugins" }],
    });
    expect(filesView(phone, studio.name)).toBeNull();
    expect(deviceAccessView(view, { ...phone, screen: null }).rows).toHaveLength(1);
    const cloud = deviceAccessView(
      { ...view, plugins: [] },
      { ...studio, platform: "cloud", apps: null, plugins: [] },
    );
    expect(cloud).toMatchObject({
      cloud: true,
      preset: null,
      rows: [{ summary: "Always on", destination: null }],
    });
  });
});
describe("A device’s plugins", () => {
  /** The MacBook with `count` plugins of the person's own beside the four it comes with. */
  function withInstalled(count: number): AccessView {
    return {
      ...view,
      plugins: [
        ...view.plugins,
        ...Array.from({ length: count }, (_, i) => ({
          pluginId: `plg_${i}`,
          name: `Page ${i}`,
          icon: null,
          fromDevice: false,
          revision: "1",
          tools: [{ name: "search_notes", title: "Look through notes", readOnly: true }],
          sources: [
            {
              name: air.name,
              source: { kind: "device" as const, deviceId },
              grantTarget: { kind: "installed" as const, pluginId: `plg_${i}` },
              decision: "allow" as const,
              own: null,
              tools: allTools,
              needs: null,
              agents: [],
            },
          ],
        })),
      ],
    };
  }
  const summed = (current: AccessView) => {
    const row = deviceAccessView(
      current,
      current.devices.find((d) => d.deviceId === deviceId)!,
    ).rows.find((r) => r.title === "Plugins")!;
    return [row.summary, row.detail];
  };
  const choose = (current: AccessView, title: string, rule: AccessDecision) => {
    const row = devicePluginsView(current, current.devices[1]!)
      .groups.flatMap((g) => g.rows)
      .find((r) => r.title === title)!;
    return previewAccessChange(current, row.change(rule));
  };
  it("says what holds in one line, however many there are", () => {
    const usual = "Use apps and accounts";
    let current = withInstalled(21);
    expect(summed(current)).toEqual(["All 25 allowed", usual]);
    current = choose(current, "Messages", "ask");
    expect(summed(current)).toEqual(["24 of 25 allowed", "1 asks first"]);
    current = choose(choose(current, "Page 3", "refuse"), "Calendar", "ask");
    expect(summed(current)).toEqual(["22 of 25 allowed", "2 ask first, 1 not allowed"]);
    const off = previewAccessChange(current, { kind: "device", deviceId, access: "none" });
    expect(summed(off)).toEqual(["Don’t allow", usual]);
    const asking = previewAccessChange(view, { kind: "device", deviceId, access: "ask" });
    expect(summed(asking)).toEqual(["Ask first", usual]);
    const one = { ...view, plugins: view.plugins.filter((p) => p.name === "Calendar") };
    expect(summed(one)).toEqual(["Allow", usual]);
  });
  it("groups what came with the device and what was installed, and searches names and tools", () => {
    const current = withInstalled(21);
    const titles = (query?: string) =>
      devicePluginsView(current, air, query).groups.map((g) => [g.title, g.rows.length]);
    expect(titles()).toEqual([
      ["Comes with this Mac", 4],
      ["Installed by you", 21],
    ]);
    expect(titles(" CALENDAR ")).toEqual([["Comes with this Mac", 1]]);
    expect(titles("look through")).toEqual([["Installed by you", 21]]);
    const none = devicePluginsView(current, air, "nothing like it");
    expect(none).toMatchObject({
      groups: [],
      empty: "No plugins match your search.",
      // The search narrows the rows, never what the device is said to allow.
      total: 25,
      summary: "All 25 allowed",
      search: "Search 25 plugins",
    });
    expect(devicePluginsView(view, air)).toMatchObject({ total: 4, search: null, empty: null });
    expect(devicePluginsView({ ...view, plugins: [] }, air).empty).toBe("No plugins yet.");
  });
  it("follows the device for what came with it, and keeps an installed plugin’s own choice", () => {
    const current = withInstalled(1);
    const rows = devicePluginsView(current, air).groups.flatMap((g) => g.rows);
    expect(rows.find((r) => r.title === "Calendar")!.change("allow")).toMatchObject({ rule: null });
    expect(rows.find((r) => r.title === "Page 0")!.change("allow")).toMatchObject({
      rule: "allow",
      source: { kind: "device", deviceId },
    });
  });
  it("names a tool limit only where there is one, and offers no choice on a device that is off", () => {
    const limited = previewAccessChange(view, {
      kind: "plugin",
      pluginId: "apple-calendar",
      source: { kind: "device", deviceId },
      tools: readOnlyTools,
    });
    const details = (current: AccessView) =>
      devicePluginsView(current, current.devices[1]!).groups[0]!.rows.map((r) => r.detail);
    expect(details(view)).toEqual([null, null, null, null]);
    expect(details(limited)).toEqual(["Read-only tools", null, null, null]);
    const off = previewAccessChange(limited, { kind: "device", deviceId, access: "none" });
    const page = devicePluginsView(off, off.devices[1]!);
    expect(page.note).toContain("No access");
    expect(page.groups[0]!.rows[0]).toMatchObject({
      decision: "refuse",
      detail: null,
      choices: [],
    });
  });
});
describe("Computer Use", () => {
  it.each([
    ["allow", "allow", "All apps"],
    ["ask", "ask", "Ask first"],
    ["selected", "refuse", "0 apps"],
    ["refuse", "refuse", "Don’t allow"],
  ] as const)("resolves %s and clears matching exceptions", (rule, usual, summary) => {
    const current = previewAccessChange(view, { kind: "apps", deviceId, rule });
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
      "No app called “Editor” on MacBook Air.",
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
      const current = previewAccessChange(view, { kind: "app", deviceId, app: signed, rule });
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
  it("keeps a renamed app by identity and offers only single screen choices on a phone", () => {
    const { app } = studio.apps!.set[0]!;
    expect(appRow(studio, { ...app, displayName: "New name" }).decision).toBe("ask");
    const page = computerUseView(phone);
    expect(page.choices).toEqual([]);
    expect(page.screen?.choices.map((c) => c.change.rule)).toEqual(["allow", null, "refuse"]);
    expect(
      computerUseView(previewAccessChange(view, page.screen!.choices[0]!.change).devices[2]!)
        .summary,
    ).toBe("Allow");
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
    const page = filesView(air, studio.name, home)!;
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
      (c) => filesView(previewAccessChange(view, c.change).devices[1]!, studio.name)!.summary,
    );
    expect(summaries).toEqual(["All files", "Ask first", "0 folders", "Don’t allow"]);
    const selected = previewAccessChange(view, page.choices[2]!.change);
    const empty = filesView(selected.devices[1]!, studio.name, home)!;
    expect(empty.runTasks).toBeNull();
    expect(empty.note).toBe(
      "Everything inside a folder is included. Tasks run on Studio Mac instead of here, and an app you allow can still open files outside these folders.",
    );
    const added = previewAccessChange(selected, empty.add!.check("~/Work").change!);
    const row = filesView(added.devices[1]!, studio.name, home)!.rows[0]!;
    expect(row).toMatchObject({ title: "Work", detail: "~/Work", summary: "Read only" });
    expect(row.change("read-write")).toMatchObject({ folders: [{ mode: "read-write" }] });
    expect(row.change(null)).toMatchObject({ folders: [] });
    expect(filesView(studio, studio.name)).toMatchObject({
      choices: [],
      runTasks: null,
      summary: "Always on",
    });
  });
});
describe("Setup", () => {
  it.each([studio, air, phone])(
    "defaults $name to Full access and names only agents with everything",
    (device) => {
      const page = setupAccessView(device, studio.name, agents);
      expect(page.value).toBe("allow");
      expect(page.choices).toHaveLength(device.main ? 2 : 3);
      expect(page.agents).toContain("Codex can use everything you allow");
      expect(page.agents).not.toContain("Claude");
      if (!device.main)
        expect(setupAccessView({ ...device, access: "none" }, studio.name, agents)).toMatchObject({
          customize: null,
          agents: null,
        });
      if (device === phone) expect(page.choices[0]!.note).not.toContain("files");
    },
  );
  it("previews changes locally then names the enrolled device, with exceptions before the preset", () => {
    const draft = setupAccessDraft({
      deviceId,
      name: "New Mac",
      platform: "macos",
      main: false,
      plugins: [view.plugins[0]!],
    });
    const custom = previewAccessChange(
      previewAccessChange(draft, { kind: "apps", deviceId, rule: "selected" }),
      {
        kind: "plugin",
        source: { kind: "device", deviceId },
        pluginId: "apple-calendar",
        rule: "ask",
      },
    );
    const device = custom.devices[0]!;
    expect(setupAccessView(device, studio.name).customize).toBe("Customize (2 changed)");
    expect(setupEnrollmentAccess(device).use).toBe(false);
    const changes = setupAccessChanges(custom, device, studio.deviceId);
    expect(changes).toMatchObject([
      { kind: "apps", deviceId: studio.deviceId },
      { kind: "files", rule: null, runTasks: true, deviceId: studio.deviceId },
      { kind: "plugin", source: { deviceId: studio.deviceId } },
      { kind: "device", access: "allow", deviceId: studio.deviceId },
    ]);
    for (const change of changes)
      AccessSetCommandSchema.parse({ type: "access.set", change, idempotencyKey: "test" });
    expect(draft.devices[0]?.changed).toBe(0);
  });
  it("sets whether tasks run here only beside all files, where setup shows it", () => {
    const draft = setupAccessDraft({
      deviceId: studio.deviceId,
      name: "Air",
      platform: "macos",
      main: false,
    });
    const files = (...chose: AccessChange[]) => {
      const chosen = chose.reduce<AccessView>(previewAccessChange, draft);
      return setupAccessChanges(chosen, chosen.devices[0]!).find(
        (change) => change.kind === "files",
      );
    };
    const { deviceId } = studio;
    const off = { kind: "files", deviceId, rule: null, runTasks: false } as const;
    expect(files()).toMatchObject({ rule: null, runTasks: true });
    // Saved as off, so it replaces what an earlier attempt left on.
    expect(files(off)).toMatchObject({ rule: null, runTasks: false });
    expect(files({ kind: "files", deviceId, rule: "selected" })).not.toHaveProperty("runTasks");
    expect(files({ kind: "device", deviceId, access: "ask" })).toBeUndefined();
    expect(files({ kind: "device", deviceId, access: "none" })).toBeUndefined();
  });
  it("clears only what the device holds and the draft's changes don't set", () => {
    const slack = studio.apps!.set.find((row) => row.app.displayName === "Slack")!.app;
    const draft = previewAccessChange(view, {
      kind: "app",
      deviceId: studio.deviceId,
      app: slack,
      rule: null,
    });
    const changes = setupAccessChanges(draft, draft.devices[0]!, studio.deviceId);
    // The refusals the draft keeps are set by its own changes, never cleared.
    expect(setupClears(view, changes, studio.deviceId)).toEqual([
      { kind: "app", deviceId: studio.deviceId, app: slack, rule: null },
    ]);
    expect(setupClears(view, changes, "rnr_unknown" as typeof deviceId)).toEqual([]);
  });
  it("clears app and file choices to follow what is above them, and never a plugin's", () => {
    const folders = [{ path: "/Users/tim/Taxes", mode: "read" as const }];
    const held: AccessChange[] = [
      { kind: "apps", deviceId, rule: "selected" },
      { kind: "app", deviceId, app, rule: "refuse" },
      { kind: "files", deviceId, rule: "selected", folders },
      {
        kind: "plugin",
        pluginId: "apple-calendar",
        source: { kind: "device", deviceId },
        rule: "refuse",
        tools: { kind: "selected", names: ["find_events"] },
      },
    ];
    const current = held.reduce<AccessView>(previewAccessChange, view);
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
    expect(cleared.devices.find((d) => d.deviceId === deviceId)).toMatchObject({
      apps: { own: null, set: [] },
      files: { own: null, folders: [] },
      changed: 1,
    });
    // Its plugins' choices and every other device's stay.
    expect(cleared.plugins).toEqual(current.plugins);
    expect(cleared.devices.find((d) => d.deviceId === studio.deviceId)).toEqual(
      current.devices.find((d) => d.deviceId === studio.deviceId),
    );
  });
  it("never clears the files of a computer whose files are always on", () => {
    const folders = [{ path: "/Users/tim/Taxes", mode: "read" as const }];
    const current: AccessView = {
      ...view,
      devices: [{ ...studio, files: { ...studio.files!, folders } }],
    };
    expect(
      setupClears(current, [], studio.deviceId).filter((change) => change.kind === "files"),
    ).toEqual([]);
  });
});

describe("Setup saved one choice at a time", () => {
  const slack = studio.apps!.set.find((row) => row.app.displayName === "Slack")!.app;
  const messages = studio.apps!.set.find((row) => row.app.displayName === "Messages")!.app;
  const unlisted = { bundleId: "com.example.Unlisted", displayName: "Unlisted", teamId: null };
  const calendar = (id: DeviceId, rule: AccessDecision | null, tools = allTools): AccessChange => ({
    kind: "plugin",
    pluginId: "apple-calendar",
    source: { kind: "device", deviceId: id },
    rule,
    tools,
  });
  const readOnly = { kind: "readOnly" } as const;
  // Each pair: what the Home holds before, then what setup chose, both from a clean device.
  const cases: [string, DeviceId, AccessChange[], AccessChange[]][] = [
    [
      "a refused app under an opened apps rule",
      studio.deviceId,
      [{ kind: "apps", deviceId: studio.deviceId, rule: "selected" }],
      [
        { kind: "apps", deviceId: studio.deviceId, rule: "ask" },
        { kind: "app", deviceId: studio.deviceId, app: messages, rule: "refuse" },
      ],
    ],
    [
      "a refused plugin left to a narrower device with fewer tools",
      studio.deviceId,
      [calendar(studio.deviceId, "refuse")],
      [
        { kind: "device", deviceId: studio.deviceId, access: "ask" },
        calendar(studio.deviceId, null, readOnly),
      ],
    ],
    [
      "an app allowed under refused apps, dropped as the device narrows",
      studio.deviceId,
      [
        { kind: "app", deviceId: studio.deviceId, app: slack, rule: "allow" },
        { kind: "apps", deviceId: studio.deviceId, rule: "refuse" },
      ],
      [
        { kind: "device", deviceId: studio.deviceId, access: "ask" },
        { kind: "apps", deviceId: studio.deviceId, rule: null },
        { kind: "app", deviceId: studio.deviceId, app: slack, rule: null },
      ],
    ],
    [
      "a refusal dropped as the device narrows",
      studio.deviceId,
      [{ kind: "app", deviceId: studio.deviceId, app: messages, rule: "refuse" }],
      [
        { kind: "device", deviceId: studio.deviceId, access: "ask" },
        { kind: "app", deviceId: studio.deviceId, app: messages, rule: null },
      ],
    ],
    [
      "the device opened while its apps narrow to one",
      studio.deviceId,
      [
        { kind: "device", deviceId: studio.deviceId, access: "ask" },
        { kind: "app", deviceId: studio.deviceId, app: messages, rule: "refuse" },
      ],
      [
        { kind: "apps", deviceId: studio.deviceId, rule: "selected" },
        { kind: "app", deviceId: studio.deviceId, app: slack, rule: "allow" },
      ],
    ],
    [
      "the device narrowed while its apps open",
      studio.deviceId,
      [{ kind: "apps", deviceId: studio.deviceId, rule: "selected" }],
      [
        { kind: "device", deviceId: studio.deviceId, access: "ask" },
        { kind: "apps", deviceId: studio.deviceId, rule: null },
      ],
    ],
    [
      "a laptop's files and apps narrowed as its device does",
      deviceId,
      [calendar(deviceId, "allow", readOnly)],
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
        calendar(deviceId, "ask"),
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
    const clean = previewAccessChange(view, {
      kind: "device",
      deviceId: id,
      access: "allow",
      reset: true,
    });
    const current = held.reduce<AccessView>(previewAccessChange, clean);
    const draft = chose.reduce<AccessView>(previewAccessChange, current);
    const chosen = setupAccessChanges(
      draft,
      draft.devices.find((d) => d.deviceId === id)!,
      id,
    );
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
  if (device.screen) things.screen = deviceThingDecision(ruled, "shared-input", device.screen.own);
  for (const plugin of view.plugins)
    for (const source of plugin.sources) {
      if (source.source.kind !== "device" || source.source.deviceId !== id) continue;
      const decision = deviceThingDecision(ruled, "plugin", source.own);
      for (const tool of [
        { name: "read", readOnly: true },
        { name: "write", readOnly: false },
      ])
        things[`${plugin.pluginId} ${tool.name}`] = decideAccess({
          given: allTools,
          rule: { decision, tools: source.tools },
          tool,
        }).answer;
    }
  return things;
}
const taxes = [{ path: "/Users/tim/Taxes", mode: "read" as const }];
