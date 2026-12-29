import {
  agentGrantAccess,
  agentGrantResourceKey,
  allTools,
  chatGrantShape,
  deviceThingKey,
  intersectToolNames,
  pluginGrantResource,
  readOnlyTools,
  type AgentGrant,
  type AgentGrantResource,
  AgentGrantSchema,
  createId,
  type ToolScope,
} from "@opensteer/core";
import {
  accessChangeTarget,
  type AccessChange,
  type AccessPluginView,
  type AccessView,
  type PluginSource,
} from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { accessRevision } from "./destinations.js";
import { mockAccessConnections } from "../mock/mock-connected-agents.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { connectedAgentRoster } from "../host/connected-agent-roster.js";
import { connectedAgentsClient } from "../host/connected-agents.js";
import { sameGrant } from "../host/connected-agent-view.js";
import { plainSentence } from "../host/sentence-parts.js";
import {
  accessCopy,
  agentConsentFacts,
  availableDraft,
  canFoldAgentConsent,
  browserSharing,
  agentAccessOptions,
  agentAccessUpdate,
  agentAccessGroups,
  agentAccessView,
  agentDeviceDetail,
  agentUseRows,
  agentUseWords,
  draftFromGrant,
  grantFromDraft,
  pluginRulesView,
  previewAccessChange,
  signInWarningBeforeAgreement,
  tasksWithOtherAgents,
  toolPickerView,
  type AgentAccessOptions,
  type AgentGrantDraft,
} from "./index.js";

const agents = mockAccessConnections(new Date());
const host = new MockHostClient({ latencyMs: 0, connections: agents });
const view: AccessView = await host.getAccess();
const machines = host.getSnapshot().machines;
host.dispose();
const named = (name: string) => view.devices.find((device) => device.name === name)!;
const mac = named("Mac mini");
const air = named("Alex's MacBook Pro");
const plugin = (name: string, from = view) => from.plugins.find((p) => p.name === name)!;
const gmail = plugin("Gmail");
describe("What agents can do with a plugin", () => {
  it("is one choice where there is one thing to choose for", () => {
    const page = pluginRulesView(plugin("Linear"));
    expect(page).toMatchObject({
      title: "What agents can do",
      heading: null,
      sources: [{ decision: "allow", summary: "Allow", note: null, link: null, deviceId: null }],
    });
    expect(page.sources[0]!.choices.map(({ label }) => label)).toEqual([
      "Allow",
      "Ask first",
      "Don’t allow",
    ]);
    expect(page.sources[0]!.change("ask")).toEqual({
      kind: "plugin",
      pluginId: plugin("Linear").pluginId,
      source: { kind: "plugin" },
      rule: "ask",
    });
  });
  it("is chosen on each computer, and saved against the plugin", () => {
    const messages = pluginRulesView(plugin("Messages"));
    expect(messages.heading).toBe("Computers");
    expect(messages.sources.map((s) => [s.title, s.deviceId, s.summary])).toEqual([
      [mac.name, mac.deviceId, "Allow"],
      [air.name, air.deviceId, "Ask first"],
    ]);
    expect(messages.sources[1]!.note).toContain("Asks the first time");
    const change = messages.sources[1]!.change("refuse");
    expect(accessRevision(view, accessChangeTarget(change))).toBe(plugin("Messages").revision);
    const next = pluginRulesView(plugin("Messages", previewAccessChange(view, change)));
    expect(next.sources.map((s) => s.decision)).toEqual(["allow", "refuse"]);
    expect(next.sources[1]!.picker).toBeNull();
  });
  it("is set for every computer at once, looser or stricter than each one's own choice", () => {
    const { everyComputer, sources } = pluginRulesView(plugin("Messages"));
    expect(everyComputer).toMatchObject({
      title: "Every computer",
      decision: null,
      summary: "Varies",
      note: "What you choose here is set on every computer.",
    });
    const [, laptop] = sources;
    const chosen = (own: "allow" | "refuse", rule: "allow" | "ask") =>
      plugin(
        "Messages",
        previewAccessChange(
          previewAccessChange(view, laptop!.change(own)),
          everyComputer!.change(rule),
        ),
      );
    const rules = (from: ReturnType<typeof chosen>) =>
      from.sources.map(({ decision, own }) => [own, decision]);
    for (const own of ["allow", "refuse"] as const) {
      expect(rules(chosen(own, "ask"))).toEqual([
        [null, "ask"],
        [null, "ask"],
      ]);
      // Everything on this Mac asks first, so it is allowed there by name.
      expect(rules(chosen(own, "allow"))).toEqual([
        [null, "allow"],
        ["allow", "allow"],
      ]);
    }
    // Every answer is always offered, whichever holds now.
    for (const each of [plugin("Messages"), chosen("allow", "ask"), chosen("refuse", "allow")])
      expect(pluginRulesView(each).everyComputer!.choices.map(({ value }) => value)).toEqual([
        "allow",
        "ask",
        "refuse",
      ]);
    expect(pluginRulesView(chosen("allow", "ask")).everyComputer).toMatchObject({
      decision: "ask",
      summary: "Ask first",
    });
    for (const name of ["Calendar", "Gmail", "Linear"])
      expect(pluginRulesView(plugin(name)).everyComputer).toBeNull();
  });
  describe("whose tools are limited on every computer", () => {
    const start = plugin("Messages");
    const [, laptop] = pluginRulesView(start).sources;
    const every = pluginRulesView(start).everyComputer!;
    const names = (...names: string[]) => ({ kind: "selected" as const, names });
    const after = (...changes: AccessChange[]) =>
      plugin("Messages", changes.reduce<AccessView>(previewAccessChange, view));
    const tools = (from: ReturnType<typeof after>) => from.sources.map((item) => item.tools);

    it("offers the same tools for every computer as one computer has", () => {
      expect(every.picker?.choices.map(({ label }) => label)).toEqual([
        "All tools",
        "Read-only tools",
        "Specific tools",
      ]);
      expect(every.changeTools(readOnlyTools)).toEqual({
        kind: "plugin",
        pluginId: start.pluginId,
        source: { kind: "plugin" },
        tools: readOnlyTools,
      });
      expect(laptop!.limited).toBeNull();
    });
    it("offers one computer only what the limit leaves, and says who sets it", () => {
      const read = after(every.changeTools(readOnlyTools));
      expect(pluginRulesView(read).sources.map(({ summary }) => summary)).toEqual([
        "Allow, read-only",
        "Ask first, read-only",
      ]);
      const [, one] = pluginRulesView(read).sources;
      expect(one!.picker!.choices.map(({ label }) => label)).toEqual([
        "Read-only tools",
        "Specific tools",
      ]);
      expect(one!.picker!.scope).toEqual(readOnlyTools);
      expect(one!.limited).toEqual({
        note: "Every computer is limited to read-only tools.",
        label: "Change it for every computer",
      });
      const specific = pluginRulesView(
        plugin(
          "Messages",
          [
            every.changeTools(readOnlyTools),
            one!.changeTools(one!.picker!.choices[1]!.scope),
          ].reduce<AccessView>(previewAccessChange, view),
        ),
      ).sources[1]!;
      expect(specific.picker!.rows.map(({ name, checked }) => [name, checked])).toEqual([
        ["export_attachments", true],
        ["search_messages", true],
      ]);

      const named = after(every.changeTools(names("search_messages", "send_message")));
      const [, few] = pluginRulesView(named).sources;
      expect(few!.limited!.note).toBe("Every computer is limited to 2 tools.");
      expect(few!.summary).toBe("Ask first, 2 tools");
      expect(few!.picker!.choices).toEqual([]);
      expect(few!.picker!.rows.map(({ name }) => name)).toEqual([
        "search_messages",
        "send_message",
      ]);
      expect(pluginRulesView(named).everyComputer!.picker!.rows).toHaveLength(3);
    });
    it("follows the limit again once one computer has all of it", () => {
      const named = after(every.changeTools(names("search_messages", "send_message")));
      const [, few] = pluginRulesView(named).sources;
      const off = few!.picker!.rows[1]!.toggle;
      expect(few!.changeTools(off)).toMatchObject({ tools: names("search_messages") });
      expect(few!.changeTools(names("send_message", "search_messages"))).toMatchObject({
        tools: allTools,
      });
      const read = after(every.changeTools(readOnlyTools));
      expect(pluginRulesView(read).sources[1]!.changeTools(readOnlyTools)).toMatchObject({
        tools: allTools,
      });
    });
    it("gives every computer the tools chosen for them all, until one is changed again", () => {
      const limit = every.changeTools(readOnlyTools);
      const own = laptop!.changeTools(names("search_messages", "send_message"));
      expect(tools(after(own, limit))).toEqual([readOnlyTools, readOnlyTools]);
      const changed = after(limit, own);
      expect(tools(changed)).toEqual([readOnlyTools, names("search_messages")]);
      // Where they differ no tools are chosen for them all, and every choice is there to make.
      expect(pluginRulesView(changed).everyComputer).toMatchObject({
        summary: "Varies",
        picker: {
          scope: null,
          choices: [{ value: "all" }, { value: "readOnly" }, { value: "selected" }],
          rows: [],
          note: "Not the same on every computer.",
        },
      });
      const lifted = previewAccessChange(
        { ...view, plugins: [changed] },
        every.changeTools(allTools),
      );
      expect(tools(plugin("Messages", lifted))).toEqual([allTools, allTools]);
    });
    it("shows a limit left on a plugin that is on one computer", () => {
      const calendar = plugin("Calendar");
      const limited = {
        ...calendar,
        limit: readOnlyTools,
        sources: calendar.sources.map((item) => ({ ...item, tools: readOnlyTools })),
      };
      const rules = pluginRulesView(limited);
      expect(rules.everyComputer).toMatchObject({
        decision: "ask",
        summary: "Ask first, read-only",
        choices: [{ value: "allow" }, { value: "ask" }, { value: "refuse" }],
      });
      expect(rules.sources[0]!.limited).not.toBeNull();
    });
  });
  it("leads to the computer that is set to No access instead of offering a choice", () => {
    const { deviceId } = air;
    const off = previewAccessChange(view, { kind: "device", deviceId, access: "none" });
    expect(pluginRulesView(plugin("Calendar", off)).sources[0]).toMatchObject({
      decision: "refuse",
      summary: "No access",
      choices: [],
      picker: null,
      note: "Alex's MacBook Pro is set to No access.",
      link: { label: "Open Alex's MacBook Pro", destination: { page: "device", deviceId } },
    });
  });
  it("lists its tools and names the connected agents that can use it", () => {
    const rules = pluginRulesView(gmail);
    expect(rules.tools?.map(({ title, detail }) => [title, detail])).toContainEqual([
      gmail.tools!.find(({ name }) => name === "search_mail")!.title,
      "Read-only",
    ]);
    expect(rules.who?.note).toBe("Claude Code and Codex can also use this plugin.");
    expect(pluginRulesView(plugin("Linear")).who?.note).toBe("Codex can also use this plugin.");
    // Before an account is linked its tools can't be listed.
    expect(pluginRulesView(plugin("GitHub")).tools).toBeNull();
  });
  it("keeps the other account and tool choice intact and writes only the field changed", () => {
    const page = pluginRulesView(gmail);
    expect(page.heading).toBe("Accounts");
    expect(page.sources.map(({ summary }) => summary)).toEqual(["Allow", "Ask first, read-only"]);
    const work = page.sources[1]!;
    expect(work.picker!.note).toBe(
      "Tools the plugin marks as read-only, including ones added later. Opensteer relies on the plugin for this.",
    );
    expect(work.change("allow")).not.toHaveProperty("tools");
    const next = previewAccessChange(view, work.change("allow"));
    expect(plugin("Gmail", next).sources).toMatchObject([
      { decision: "allow", tools: allTools },
      { decision: "allow", tools: readOnlyTools },
    ]);
    expect(work.changeTools(allTools)).not.toHaveProperty("rule");
  });
  it("starts a specific list with the covered tools, never adds future names, and handles an unavailable catalog", () => {
    const initial = toolPickerView(gmail, readOnlyTools);
    const scope = initial.choices.find((c) => c.value === "selected")!.scope;
    expect(scope).toEqual({ kind: "selected", names: ["read_mail", "search_mail"] });
    const specific = toolPickerView(
      { ...gmail, tools: [...gmail.tools!, { name: "later", title: "New", readOnly: true }] },
      scope,
    );
    expect(specific.rows.at(-1)?.checked).toBe(false);
    const toggled = (name: string) => specific.rows.find((row) => row.name === name)!.toggle.names;
    expect(toggled("search_mail")).toEqual(["read_mail"]);
    expect(toggled("write_draft")).toEqual(["read_mail", "search_mail", "write_draft"]);
    expect(specific.note).toBe("Only what you pick. New tools stay off.");
    // One press picks them all, and once they are, none: to allow one tool, clear and pick it.
    expect(specific.every).toMatchObject({
      label: "Select all",
      scope: { names: ["read_mail", "search_mail", "send_mail", "write_draft", "later"] },
    });
    const everyTool = toolPickerView(gmail, {
      kind: "selected",
      names: gmail.tools!.map(({ name }) => name),
    });
    expect(everyTool.every).toEqual({ label: "Clear all", scope: { kind: "selected", names: [] } });
    // Cleared, the list says it needs one tool; the first one picked is the whole choice.
    const cleared = everyTool.cleared!();
    expect(cleared.note).toBe("Pick at least one tool. Nothing changes until you do.");
    expect(cleared.rows.some(({ checked }) => checked)).toBe(false);
    expect(cleared.rows[0]!.toggle).toEqual({ kind: "selected", names: ["read_mail"] });
    expect(cleared.every!.label).toBe("Select all");
    expect(initial.every).toBeNull();
    // Every tool only reads: Read-only would be All tools, and specific tools can still be picked.
    const weather = toolPickerView(plugin("Weather notes"), allTools);
    expect(weather).toMatchObject({
      summary: "All tools",
      note: "Weather notes only has read-only tools.",
    });
    expect(weather.choices.map((c) => c.value)).toEqual(["all", "selected"]);
    expect(toolPickerView(plugin("Weather notes"), readOnlyTools).scope).toEqual(allTools);
    const picked = weather.choices.find((c) => c.value === "selected")!.scope;
    expect(picked).toMatchObject({ kind: "selected" });
    expect(toolPickerView(plugin("Weather notes"), picked).rows.length).toBeGreaterThan(0);
    expect(toolPickerView({ ...gmail, tools: null }, allTools)).toMatchObject({
      choices: [],
      rows: [],
    });
    const large = {
      ...gmail,
      tools: Array.from({ length: 501 }, (_, i) => ({
        name: "test" + i,
        title: "Tool " + i,
        readOnly: false,
      })),
    };
    const choice = toolPickerView(large, allTools).choices.find((c) => c.value === "selected");
    expect(choice?.scope).toEqual({ kind: "selected", names: [] });
    const full = toolPickerView(large, {
      kind: "selected",
      names: large.tools.slice(0, 500).map((t) => t.name),
    });
    expect(full.rows[0]?.disabled).toBe(false);
    expect(full.rows.at(-1)?.disabled).toBe(true);
    expect(toolPickerView(gmail, allTools).note).toBe("Includes tools added later.");
  });
});
describe("a plugin whose computers are on different versions", () => {
  const base = plugin("Messages");
  const mark = { name: "mark_read", title: "Mark read", readOnly: true };
  /** The second computer has one tool more than the first, and `rule` on its tools. */
  const at = (rule: ToolScope = allTools): AccessPluginView => ({
    ...base,
    sources: base.sources.map((item, index) =>
      index ? { ...item, tools: rule, offers: [...base.tools!, mark] } : item,
    ),
    tools: [...base.tools!, mark],
  });
  const listed = (picker: ReturnType<typeof toolPickerView> | null | undefined) =>
    picker?.choices.flatMap(({ scope }) => (scope.kind === "selected" ? scope.names : []));

  it("offers for each computer the tools there, and for every computer all of them", () => {
    const { everyComputer, sources } = pluginRulesView(at());
    expect(listed(sources[0]!.picker)).not.toContain(mark.name);
    expect(listed(sources[1]!.picker)).toContain(mark.name);
    expect(listed(everyComputer!.picker)).toContain(mark.name);
  });
  it("lets an agent have at all of them only what one of them has and allows", () => {
    const shown = (rule?: ToolScope) => {
      const from = { ...view, plugins: [at(rule)] };
      const target = { kind: "installed", pluginId: base.pluginId } as const;
      const draft = draftFromGrant({
        scope: "selected",
        tasks: false,
        resources: [{ kind: "plugin", target, access: "read-write" }],
      });
      return agentAccessView(from, draft, "full-access", { profiles: [] }).plugins[0]!;
    };
    expect(listed(shown().picker)).toContain(mark.name);
    expect(shown().sources.map(({ picker }) => listed(picker)?.includes(mark.name))).toEqual([
      false,
      true,
    ]);
    // The first computer allows all it has, and it does not have this one.
    const without = { kind: "selected", names: base.tools!.map(({ name }) => name) } as const;
    expect(listed(shown({ ...without, names: [...without.names] }).picker)).not.toContain(
      mark.name,
    );
  });
});
describe("Connected agents", () => {
  const options: AgentAccessOptions = {
    profiles: [
      {
        title: "Work",
        deviceId: mac.deviceId,
        resource: { kind: "browser-profile", profileId: createId("browserProfile") },
      },
    ],
  };
  const empty = draftFromGrant({ scope: "selected", resources: [], tasks: false });
  it("drops only unavailable files, guest browsers, device features and plugins on Allow", () => {
    const browser = { homes: null, defaultHome: null, profiles: [] };
    const phone = named("Work iPhone");
    const draft: AgentGrantDraft = {
      ...empty,
      files: [air.deviceId],
      resources: [
        { kind: "guest-browser", deviceId: mac.deviceId },
        { kind: "device-thing", deviceId: phone.deviceId, thing: "screen", access: "read" },
        { kind: "plugin", target: { kind: "installed", pluginId: gmail.pluginId }, access: "read" },
      ],
    };
    const available = (devices: AccessView["devices"]) =>
      availableDraft(draft, browser, { ...view, devices, plugins: [] }, []);
    expect(available([])).toMatchObject({ files: [], resources: [] });
    expect(available([{ ...air, access: "none" }]).files).toEqual([]);
    expect(available([{ ...air, files: { ...air.files!, rule: "refuse" } }]).files).toEqual([]);
    expect(available([{ ...phone, features: [] }]).resources).toEqual([]);
    expect(available([mac]).resources).toEqual([draft.resources[0]]);
    const limited = {
      ...empty,
      resources: [{ kind: "device" as const, deviceId: phone.deviceId }, draft.resources[1]!],
    };
    const remaining = (features: typeof phone.features) =>
      availableDraft(limited, browser, { ...view, devices: [{ ...phone, features }] }, []);
    // A remaining device grant still needs its screen restriction.
    const photos = named("Alex's iPhone").features.filter((f) => f.kind === "photos");
    expect(remaining(photos)).toBe(limited);
    // Work iPhone has only Screen. A different draft triggers the dropped-choices notice.
    const dropped = remaining(phone.features.filter((f) => f.kind !== "screen"));
    expect(dropped).not.toBe(limited);
    expect(dropped.resources).toEqual([]);
  });
  it("places matching browser names on their computers", () => {
    const profile = options.profiles[0]!;
    const other = view.devices.find((d) => d.deviceId !== mac.deviceId)!;
    const page = agentAccessView(view, empty, "approval-required", {
      profiles: [
        profile,
        {
          ...profile,
          deviceId: other.deviceId,
          resource: { ...profile.resource, profileId: createId("browserProfile") },
        },
      ],
    });
    expect(page.profiles.map((p) => p.detail)).toEqual(
      [mac, other].map((d) => expect.stringContaining(`Browser profile on ${d.name}.`)),
    );
  });
  it("identifies a renamed browser by connection even beside a namesake", () => {
    const profile = options.profiles[0]!;
    const madeFor = { id: agents[0]!.id, name: "Claude" };
    const facts = {
      madeFor,
      profiles: [
        { ...profile, madeFor: madeFor.id },
        {
          ...profile,
          title: "Claude’s browser",
          resource: { ...profile.resource, profileId: createId("browserProfile") },
        },
      ],
    };
    const draft = { ...empty, resources: [profile.resource] };
    const reach = {
      devices: [],
      browsers: [
        {
          profileId: profile.resource.profileId,
          agents: [],
          tasks: false,
          withoutAsking: [madeFor.id],
        },
      ],
      localBrowserConsent: true as const,
    };
    const page = agentAccessView({ ...view, reach }, draft, "approval-required", facts);
    expect(
      agentAccessView({ ...view, reach }, draft, "approval-required", {
        madeFor,
        profiles: [profile],
      }).mode.note,
    ).toContain("It asks before it changes anything of yours, or sends or buys anything.");
    expect(page.ownProfile?.title).toBe("Work");
    expect(page.ownProfile?.detail).toContain(
      "can work there without asking, sending and buying included.",
    );
    expect(page.profiles[1]?.detail).not.toContain("without asking");
    expect(
      agentAccessView(
        { ...view, reach: { devices: [], browsers: [] } },
        draft,
        "approval-required",
        facts,
      ).ownProfile?.detail,
    ).toBe(`On ${mac.name}. It can use and copy every sign-in in this browser.`);
    expect(
      agentAccessView({ ...view, reach }, empty, "approval-required", facts).ownProfile?.detail,
    ).not.toContain("without asking");
    expect(
      agentAccessView(view, draft, "approval-required", {
        ...facts,
        madeFor: { ...madeFor, id: "two" },
      }).ownProfile,
    ).toBeNull();
  });
  it("warns for all apps even without a named browser, or for a browser allowed by name", () => {
    const deviceId = mac.deviceId;
    const showsWarning = (from: AccessView, whole = false) => {
      const device = agentAccessView(from, empty, "approval-required", options).devices[0]!;
      const draft = (whole ? device.whole : device.computerUse!).set(true);
      const page = agentAccessView(from, draft, "approval-required", options);
      const detail = agentDeviceDetail(page.devices[0]!);
      return detail.includes(agentUseWords.browserApps);
    };
    const all = previewAccessChange(view, {
      kind: "device",
      deviceId,
      access: "allow",
      reset: true,
    });
    const selected = previewAccessChange(view, { kind: "apps", deviceId, rule: "selected" });
    const withApp = (displayName: string, rule: "allow" | "refuse") =>
      previewAccessChange(selected, {
        kind: "app",
        deviceId,
        app: { bundleId: "org.example.viewer", displayName, teamId: null },
        rule,
      });
    for (const whole of [false, true]) {
      expect(showsWarning(all, whole)).toBe(true);
      expect(showsWarning(view, whole)).toBe(true);
      expect(showsWarning(selected, whole)).toBe(false);
      expect(showsWarning(withApp("Safari", "refuse"), whole)).toBe(false);
      expect(showsWarning(withApp("Safari", "allow"), whole)).toBe(true);
      expect(showsWarning(withApp("NimbusBrowser", "allow"), whole)).toBe(true);
      expect(showsWarning(withApp("Nimbus Browser", "allow"), whole)).toBe(true);
    }
  });
  /** A draft that gives a plugin at each account or computer it works through, ticked one by one. */
  const everywhere = (name: string, from: AccessView = view, draft = empty) =>
    plugin(name, from).sources.reduce(
      (next, _, index) =>
        agentAccessView(from, next, "full-access", options)
          .plugins.find((p) => p.title === name)!
          .sources[index]!.set(true),
      draft,
    );
  it("names each grant and what it covers in folded consent or keeps it open", () => {
    const profile = options.profiles[0]!;
    const browser = {
      homes: null,
      defaultHome: null,
      profiles: [
        {
          ...profile,
          id: profile.resource.profileId,
          name: profile.title,
          homeRunnerId: null,
          device: { name: mac.name, online: true },
          detail: "",
        },
      ],
    };
    const review = (draft: AgentGrantDraft) =>
      agentConsentFacts({
        machines,
        page: agentAccessView(view, draft, "full-access", options),
        draft,
        browser,
        view,
      });
    const editor = agentAccessView(view, empty, "full-access", options);
    const device = editor.devices.find((d) => d.main)!;
    const phone = editor.devices.find((d) => d.title === "Work iPhone")!;
    const tasks = agentUseWords.tasksWithBrowsers;
    const apps = "In browser apps it can use every site you’re signed in to.";
    // The separate sign-in acknowledgement concerns only Opensteer's own browser tools.
    const grants: [string, AgentGrantDraft, string, string[], boolean][] = [
      [
        "new-browser",
        { ...empty, newProfile: { homeRunnerId: null } },
        "A browser of its own",
        ["Starts signed out."],
        false,
      ],
      ["browser-profile", editor.profiles[0]!.set(true), "Work", [mac.name], true],
      [
        "device",
        device.whole.set(true),
        device.title,
        ["allowed apps, plugins and all browsers, even new ones", apps, "Messages"],
        true,
      ],
      ["device", phone.whole.set(true), phone.title, ["whole screen", "phone data"], false],
      [
        "device-apps",
        device.computerUse!.set(true),
        device.title,
        ["Use all allowed apps as you", "Notes", apps],
        false,
      ],
      [
        "guest-browser",
        device.rows.find((r) => r.title === "Opensteer’s browser")!.set(true),
        "Opensteer’s browser",
        [device.title],
        false,
      ],
      [
        "device-thing",
        device.rows.find((r) => r.title === "Notes")!.set(true),
        "Notes",
        [device.title],
        false,
      ],
      [
        "files",
        { ...empty, files: [air.deviceId] },
        air.name,
        ["Selected folders", "Commands are off."],
        false,
      ],
      [
        "tasks",
        { ...empty, tasks: true },
        "Files and commands · everything on this Mac",
        [tasks],
        false,
      ],
      ["plugin", everywhere("Linear"), "Linear", ["All tools"], false],
      [
        "everything",
        { ...empty, scope: "everything" },
        "Everything I’ve allowed",
        ["devices, apps and plugins you allow later", tasks, air.name],
        true,
      ],
    ];
    for (const [kind, draft, label, covers, acknowledge] of grants) {
      const facts = review(draft);
      expect(canFoldAgentConsent(facts), kind).toBe(true);
      const row = facts.rows.find((row) => row.kind === kind);
      expect(plainSentence(row!.title), kind).toContain(label);
      const text = facts.rows.map((r) => plainSentence([...r.title, " ", ...r.detail])).join(" ");
      for (const phrase of covers) expect(text, kind).toContain(phrase);
      expect(facts.rows.find((row) => row.kind === "mode")?.title[0]).toContain("without asking");
      for (const action of ["connection.authorize", "connection.token.create"] as const) {
        expect(signInWarningBeforeAgreement(grantFromDraft(draft), action, machines), kind).toBe(
          acknowledge,
        );
      }
    }
    const mail = (ids: string[]) =>
      review(
        draftFromGrant(
          AgentGrantSchema.parse({
            scope: "selected",
            tasks: false,
            resources: [
              {
                kind: "plugin",
                target: { kind: "installed", pluginId: gmail.pluginId },
                access: "read",
                accounts: ids.map((accountId) => ({ accountId, access: "read" })),
              },
            ],
          }),
        ),
      );
    const oneAccount = mail(["acc_gmail_home"]);
    expect(canFoldAgentConsent(oneAccount)).toBe(true);
    const source = editor.plugins
      .find((p) => p.pluginId === gmail.pluginId)!
      .sources.find((s) => s.source.kind === "account" && s.source.accountId === "acc_gmail_home")!;
    expect(oneAccount.rows.find((r) => r.kind === "plugin")?.detail).toContainEqual({
      name: source.title,
    });
    // A surviving account cannot stand in for another that disappeared during review.
    expect(canFoldAgentConsent(mail(["acc_gmail_home", "acc_missing"]))).toBe(false);
    const stale = draftFromGrant(
      AgentGrantSchema.parse({
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "plugin",
            target: { kind: "installed", pluginId: gmail.pluginId },
            access: "read",
            accounts: ["acc_gmail_home", "acc_missing"].map((accountId) => ({
              accountId,
              access: "read",
            })),
          },
        ],
      }),
    );
    const kept = availableDraft(stale, browser, view, machines);
    expect(kept.resources).toMatchObject([
      { accounts: [{ accountId: "acc_gmail_home", access: "read" }] },
    ]);
    expect(availableDraft(kept, browser, view, machines)).toBe(kept);
    const missing = { ...empty, files: [createId("device")] };
    expect(canFoldAgentConsent(review(missing))).toBe(false);
    expect(
      canFoldAgentConsent(
        review({
          ...empty,
          resources: [
            {
              kind: "browser-profile",
              profileId: createId("browserProfile"),
            },
          ],
        }),
      ),
    ).toBe(false);
  });

  it("describes the computer, files and sign-ins before Tasks is switched on", () => {
    const editor = agentAccessView(view, empty, "approval-required", { profiles: [] });
    expect(editor.tasks?.detail).toBe(
      "The tasks it starts can change any file and run commands on Mac mini, or on another computer you allow. They can use what your other agents there are signed in to.",
    );
    expect(accessCopy.tasksOffDetail()).toBe(
      "The tasks it starts can change any file and run commands on your main computer, or on another computer you allow. They can use what your other agents there are signed in to.",
    );
  });

  it("explains which sign-ins Tasks can use with or without a named computer", () => {
    expect(agentUseWords.tasksWithBrowsers).toBe(
      `Tasks can change files, run commands and use every browser here with its sign-ins. ${tasksWithOtherAgents}`,
    );
    expect(accessCopy.tasksDetail(mac.name)).toBe(
      `The tasks it starts can run on ${mac.name} or another computer you allow. They can read and change files there and run commands. ${tasksWithOtherAgents}`,
    );
    expect(accessCopy.tasksDetail()).toBe(
      `The tasks it starts can read and change your files and run commands. ${tasksWithOtherAgents}`,
    );
    const draft = { ...empty, tasks: true };
    const token = agentAccessView(view, draft, "approval-required", { profiles: [] });
    expect(token.tasks?.detail).toBe(accessCopy.tasksDetail(mac.name));
  });

  it("names browser access through commands even without a listed browser on either computer", () => {
    const browser = { homes: null, defaultHome: null, profiles: [] };
    const fileGrant = { ...empty, files: [air.deviceId] };
    const tasks = agentUseWords.tasksWithBrowsers;
    const files = "It can change files, run commands and use every browser here with its sign-ins.";
    const detail = (draft: AgentGrantDraft, from: AccessView) => {
      const page = agentAccessView(from, draft, "approval-required", { profiles: [] });
      const input = { draft, view: from, browser, page };
      const facts = agentConsentFacts({ ...input, machines });
      expect(canFoldAgentConsent(facts)).toBe(true);
      const rows = agentUseRows({ ...input, machines, appearance: "connected" });
      return {
        folded: facts.rows,
        onDevice: (id: string) => rows.devices.find((d) => d.device.deviceId === id)?.files?.detail,
      };
    };
    const main = detail({ ...empty, tasks: true }, view);
    expect(main.onDevice(mac.deviceId)).toBe(tasks);
    expect(main.folded.find((r) => r.kind === "tasks")?.detail).toEqual([tasks]);
    const whole = { ...empty, resources: [{ kind: "device" as const, deviceId: air.deviceId }] };
    for (const rule of ["allow", "ask", "selected", "refuse"] as const) {
      const from = previewAccessChange(view, { kind: "files", deviceId: air.deviceId, rule });
      const expected =
        rule === "selected"
          ? "Selected folders only. Commands are off."
          : rule === "refuse"
            ? "Blocked in Devices."
            : files;
      for (const draft of [fileGrant, whole]) {
        const result = detail(draft, from);
        const row = result.folded.find((r) => r.kind === "files")!;
        expect(row.title).toContainEqual({ name: air.name });
        expect(plainSentence(row.title).includes("if approved")).toBe(rule === "ask");
        expect(row.detail).toEqual([expected]);
        expect(result.onDevice(air.deviceId)).toBe(expected);
      }
      const everything = detail({ ...empty, scope: "everything" }, from).folded;
      const covered = everything.find(
        (row) => row.kind === "files" && plainSentence(row.title).includes(air.name),
      );
      expect(covered?.detail).toEqual(rule === "refuse" ? undefined : [expected]);
    }
    for (const action of ["connection.authorize", "connection.token.create"] as const)
      expect(signInWarningBeforeAgreement(grantFromDraft(fileGrant), action, machines)).toBe(false);
  });

  it("explains only the controls the selected grant gives, even with every device folded", () => {
    const warning = (draft: AgentGrantDraft) =>
      agentAccessView(view, draft, "approval-required", options).warning;
    const computer = { kind: "device", deviceId: mac.deviceId } as const;
    const phone = named("Work iPhone");
    const screen = {
      kind: "device-thing",
      thing: "screen",
      deviceId: phone.deviceId,
      access: "read-write",
    } as const;
    const app = { bundleId: "com.apple.Safari", displayName: "Browser", teamId: null };
    const browser = { ...screen, deviceId: mac.deviceId, thing: deviceThingKey(app), app };
    expect(warning(empty)).toBeNull();
    expect(warning({ ...empty, files: [mac.deviceId] })).toBeNull();
    expect(
      warning({
        ...empty,
        resources: [
          { ...screen, access: "read" },
          { ...browser, access: "read" },
        ],
      }),
    ).toBeNull();
    expect(warning({ ...empty, resources: [{ ...screen, tools: ["observe"] }] })).toBeNull();
    expect(warning({ ...empty, resources: [{ ...screen, tools: ["act"] }] })).toBe(
      "It sees the whole screen and taps as you, in every app.",
    );
    expect(warning({ ...empty, resources: [computer] })).toBe(
      "It sees the app and clicks and types there as you. In a browser, that’s every site you’re signed in to.",
    );
    expect(warning({ ...empty, resources: [browser] })).toBe(
      "It sees the app and clicks and types there as you. In a browser, that’s every site you’re signed in to.",
    );
    expect(
      warning({
        ...empty,
        resources: [
          { kind: "device", deviceId: phone.deviceId },
          { ...screen, access: "read" },
        ],
      }),
    ).toBeNull();
  });
  it("keeps the main computer first and never folds a lone option or a saved choice", () => {
    const home = { ...mac, main: true, deviceId: createId("device") };
    const other = { ...mac, main: false };
    const pair = agentAccessView(
      { ...view, devices: [other, home], plugins: [plugin("Messages")] },
      empty,
      "approval-required",
      options,
    );
    const grouped = agentAccessGroups(pair, {});
    expect(grouped.devices.items).toEqual(pair.devices);
    expect(pair.devices.map((d) => d.main)).toEqual([true, false]);
    expect(grouped.plugins.items).toEqual(pair.plugins);
  });
  it("keeps every grant visible when folded, with one left over and with all chosen", () => {
    const model = agentAccessView(view, empty, "approval-required", options);
    for (let count = 0; count <= model.plugins.length; count++) {
      const plugins = model.plugins.map((p, i) => ({ ...p, on: i < count }));
      const devices = model.devices.map((d, i) => ({
        ...d,
        rows: d.rows.map((r) => ({ ...r, on: i < count })),
      }));
      const folded = agentAccessGroups({ ...model, plugins, devices }, {});
      for (const p of plugins) if (p.on) expect(folded.plugins.items).toContain(p);
      for (const d of devices)
        if (d.main || d.rows.some((r) => r.on)) expect(folded.devices.items).toContain(d);
      const left = plugins.length - count;
      expect(folded.plugins.items).toEqual(left > 1 ? [...plugins.slice(0, count), null] : plugins);
      const rest = devices.filter((d) => !d.main && !d.rows.some((r) => r.on));
      expect(folded.devices.items.includes(null)).toBe(rest.length > 1);
    }
  });
  it("holds both sides of each disclosure still until it closes", () => {
    const start = agentAccessView(view, everywhere("Messages"), "approval-required", options);
    const closed = agentAccessGroups(start, {});
    const expanded = { ...closed.devices.next, ...closed.plugins.next };
    const before = agentAccessGroups(start, expanded);
    const next = agentAccessView(view, everywhere("Linear"), "approval-required", options);
    const other = next.devices.find((d) => !d.main)!;
    const changed = agentAccessView(view, other.rows[0]!.set(true), "approval-required", options);
    const after = agentAccessGroups(changed, expanded);
    expect(after.devices.items.map((d) => d?.deviceId)).toEqual(
      before.devices.items.map((d) => d?.deviceId),
    );
    expect(after.plugins.items.map((p) => p?.pluginId)).toEqual(
      before.plugins.items.map((p) => p?.pluginId),
    );
    const folded = agentAccessGroups(changed, {});
    expect(folded.plugins.items.map((p) => p?.title)).toEqual(["Linear", undefined]);
    expect(folded.devices.items.map((d) => d?.deviceId)).toEqual([
      mac.deviceId,
      other.deviceId,
      undefined,
    ]);
  });
  it("leaves the warning off an unavailable browser choice", () => {
    const editor = agentAccessView(
      view,
      { ...empty, resources: [options.profiles[0]!.resource] },
      "approval-required",
      { profiles: [] },
    );
    expect(editor.other[0]).toMatchObject({ title: "Not available", detail: null });
  });

  it("keeps each selected browser beside its warning when the computer is closed", () => {
    const editor = agentAccessView(
      view,
      { ...empty, files: [mac.deviceId], resources: [options.profiles[0]!.resource] },
      "approval-required",
      options,
    );
    expect(editor.profiles[0]).toMatchObject({
      title: "Work",
      on: true,
      detail: expect.stringContaining("It can use and copy every sign-in in this browser."),
    });
    expect(editor.devices[0]!.detail).toBeNull();
  });

  it("names Everything through Tasks on the main computer even on newer Homes", () => {
    const roster = connectedAgentRoster({
      connections: agents.map((agent) => ({ ...agent, latestOperation: null })),
      now: [],
    });
    const { separateAgentBrowsers: _separate, ...reach } = view.reach!;
    const target = { deviceId: mac.deviceId };
    const shared = browserSharing({ ...view, reach }, roster, undefined, target);
    expect(plainSentence(shared ?? [], { quoteNames: false })).toContain("Codex can use it too.");
    expect(browserSharing(view, roster, undefined, target)).toEqual(shared);
    expect(browserSharing(view, roster, agents[1]!.id, target)).toBeNull();
  });

  it("matches the Home’s direct and task review for each grant and mode", () => {
    const current = {
      ...previewAccessChange(view, {
        kind: "files",
        deviceId: air.deviceId,
        rule: "allow",
      }),
      reach: { devices: [], browsers: [], localBrowserConsent: true as const },
    };
    const local: AgentAccessOptions = {
      ...options,
      consentHomes: new Map([
        ["home", "consent.browser.own"],
        ["cloud", "consent.browser.may"],
      ]),
    };
    const own = { ...empty, newProfile: { homeRunnerId: "home" } };
    const personal = options.profiles[0]!.resource;
    const app = { kind: "device-apps" as const, deviceId: mac.deviceId };
    // It can stop its own workflow or cancel its waiting launch. Neither changes anything of yours.
    const ask = "It asks before it changes anything of yours, or sends or buys anything.";
    const all =
      "It can start, message, change or stop your tasks and manage automations, tabs and browser sessions without asking. ";
    const start = " It can start tasks without asking";
    const work = start + "; they ask before changes too.";
    const exception = " In its own browser it doesn’t ask.";
    const full =
      " can change, send and buy without asking you, unless one of your rules says to ask.";
    const cases: [AgentGrantDraft, string, string][] = [
      [own, ask + exception, "It"],
      [{ ...empty, resources: [personal] }, ask, "It"],
      [{ ...empty, resources: [app] }, ask, "It"],
      [{ ...empty, files: [air.deviceId] }, ask, "It"],
      [{ ...empty, tasks: true }, ask + work, "Its tasks"],
      [{ ...empty, scope: "everything" }, ask + work, "It and its tasks"],
      [{ ...empty, files: [air.deviceId], resources: [app, personal] }, ask, "It"],
      [{ ...empty, resources: [personal], tasks: true }, ask + work, "It and its tasks"],
      [{ ...own, resources: [personal] }, ask + exception, "It"],
      [{ ...own, tasks: true }, ask + work + exception, "It and its tasks"],
    ];
    for (const [draft, supervised, actor] of cases) {
      const note = (mode: Parameters<typeof agentAccessView>[2]) =>
        agentAccessView(current, draft, mode, local).mode.note;
      expect(note("approval-required")).toBe(supervised);
      expect(note("full-access")).toBe(actor + full);
      const automatic = (tasks: string) =>
        draft.scope === "everything"
          ? all + "It asks before other changes, sending or buying. " + tasks
          : actor === "It"
            ? supervised
            : ask + start + ". " + tasks + (draft.newProfile ? exception : "");
      expect(note("auto")).toBe(
        automatic("Its tasks can make changes without asking when their safety check allows."),
      );
      expect(note("auto-accept-edits")).toBe(
        automatic("Its tasks can edit files in their own folder without asking."),
      );
    }
    expect(agentAccessView(current, empty, "full-access", local).mode.note).toBe(
      "Nothing is selected, so it can’t make changes.",
    );
    const blocked = previewAccessChange(view, {
      kind: "files",
      deviceId: air.deviceId,
      rule: "refuse",
    });
    expect(
      agentAccessView(blocked, { ...empty, files: [air.deviceId] }, "full-access", local).mode.note,
    ).toBe("File access is blocked in Devices.");
    const readOnly: AgentGrantDraft = {
      ...empty,
      resources: [
        { kind: "plugin", target: { kind: "installed", pluginId: gmail.pluginId }, access: "read" },
      ],
    };
    expect(agentAccessView(current, readOnly, "full-access", local).mode.note).toBe(
      "It can only look things up, without asking. For plugins, Opensteer relies on what the plugin marks as read-only.",
    );
    expect(
      agentAccessView(
        current,
        {
          ...empty,
          resources: [
            {
              kind: "device-thing",
              deviceId: named("Work iPhone").deviceId,
              thing: "screen",
              access: "read",
            },
          ],
        },
        "approval-required",
        local,
      ).mode.note,
    ).toBe("It can only read, without asking.");
    const cloud = { ...own, newProfile: { homeRunnerId: "cloud" } };
    expect(agentAccessView(current, cloud, "approval-required", local).mode.note).toBe(
      ask + " In its own browser it might go ahead without asking.",
    );
    expect(
      agentAccessView(current, { ...cloud, tasks: true }, "approval-required", local).mode.note,
    ).toBe(ask + work + " In its own browser it might go ahead without asking.");
    const limited = { ...view, reach: { devices: [], browsers: [] } };
    expect(agentAccessView(limited, own, "approval-required", local).mode.note).toBe(ask);
    expect(agentAccessView(limited, own, "full-access", local).mode.note).toBe(
      "It can change, send and buy without asking you, unless your rules or your company say to ask.",
    );
    expect(agentAccessView(limited, { ...empty, tasks: true }, "auto", local).mode.note).toBe(
      ask + start + ". Its tasks may need approval depending on company rules.",
    );
    const maker = agents[0]!;
    const profile = { ...options.profiles[0]!, madeFor: maker.id };
    const made = { profiles: [profile], madeFor: { id: maker.id, name: maker.label } };
    const draft = { ...empty, resources: [profile.resource] };
    const confirmed = (withoutAsking: (typeof maker.id)[], selected: AgentGrantDraft = draft) =>
      agentAccessView(
        {
          ...current,
          reach: {
            ...current.reach,
            browsers: [
              { profileId: profile.resource.profileId, agents: [], tasks: false, withoutAsking },
            ],
          },
        },
        selected,
        "approval-required",
        made,
      ).mode.note;
    expect(confirmed([maker.id])).toBe(ask + exception);
    expect(
      confirmed([maker.id], {
        ...empty,
        resources: [{ kind: "device", deviceId: mac.deviceId }],
      }),
    ).toBe(ask + exception);
    expect(confirmed([])).toBe(ask);
    expect(agentAccessView(current, draft, "approval-required", made).mode.note).toContain(
      "In its own browser it might go ahead without asking.",
    );
    expect(agentAccessView(limited, draft, "approval-required", made).mode.note).not.toContain(
      "without asking",
    );
  });

  it("keeps a restored browser out of Everything, computer and file grants until named", () => {
    const profile = { ...options.profiles[0]!, keptFromAgents: true };
    const facts = { profiles: [profile] };
    const rows = (draft: AgentGrantDraft) =>
      agentUseRows({
        page: agentAccessView(view, draft, "full-access", facts),
        draft,
        view,
        machines,
        appearance: "connected",
        browser: {
          homes: null,
          defaultHome: null,
          profiles: [
            {
              ...profile,
              id: profile.resource.profileId,
              name: profile.title,
              homeRunnerId: machines.find((m) => m.id === mac.deviceId)!.selfRunnerId ?? null,
              device: { name: mac.name, online: true },
              detail: "",
            },
          ],
        },
      }).profiles[0]!;
    const whole: AgentGrantDraft = {
      ...empty,
      tasks: true,
      resources: [{ kind: "device", deviceId: mac.deviceId }],
    };
    const off = rows(whole);
    for (const row of [off, rows({ ...whole, scope: "everything" })]) {
      expect(row).toMatchObject({
        on: false,
        covered: false,
        deviceId: mac.deviceId,
        detail: "Kept from agents until you give it to one.",
      });
    }
    expect(off.rule?.disabled).toBe(false);
    const named = off.rule!.set(true);
    expect(grantFromDraft(named)).toMatchObject({
      resources: expect.arrayContaining([profile.resource, ...whole.resources]),
    });
    expect(rows(named)).toMatchObject({ on: true, direct: true, covered: false });
    expect(rows(named).detail).toContain(agentUseWords.keptFromAgents);
    expect(rows({ ...named, scope: "everything" }).on).toBe(false);
  });

  it("lets a person name a dedicated browser alongside the whole computer", () => {
    const profile = { ...options.profiles[0]!, madeFor: "one" };
    const facts = { profiles: [profile], madeFor: { id: "two", name: "Helper" } };
    const draft = { ...empty, resources: [{ kind: "device" as const, deviceId: mac.deviceId }] };
    const legacy = { ...view, reach: { devices: [], browsers: [] } };
    const old = agentAccessView(legacy, draft, "full-access", facts);
    expect(old.profiles[0]).toMatchObject({ disabled: true, on: true });
    expect(old.choices[0]!.note).not.toContain("other agents");
    expect(old.devices[0]!.detail).not.toContain("other agents");
    const editor = agentAccessView(view, draft, "full-access", facts);
    expect(editor.choices[0]!.note).toContain("except browsers made for other agents");
    expect(editor.devices[0]!.detail).toContain("Browsers made for other agents are left out");
    expect(plainSentence(agentDeviceDetail(editor.devices[0]!))).toContain(
      "except browsers made for other agents",
    );
    const withTasks = { ...draft, tasks: true };
    const rows = agentUseRows({
      page: agentAccessView(view, withTasks, "full-access", facts),
      draft: withTasks,
      view,
      machines,
      appearance: "connected",
      browser: {
        homes: null,
        defaultHome: null,
        profiles: [
          {
            ...profile,
            id: profile.resource.profileId,
            name: profile.title,
            homeRunnerId: machines.find((m) => m.id === mac.deviceId)!.selfRunnerId ?? null,
            device: { name: mac.name, online: true },
            detail: "",
          },
        ],
      },
    });
    expect(rows.profiles[0]).toMatchObject({
      on: true,
      covered: true,
      deviceId: mac.deviceId,
      detail: "Included with files and commands",
    });
    const row = editor.profiles[0]!;
    expect(row).toMatchObject({ disabled: false, on: false });
    const named = row.set(true);
    expect(grantFromDraft(named)).toMatchObject({
      resources: expect.arrayContaining([profile.resource, ...draft.resources]),
    });
    expect(agentAccessView(view, named, "full-access", facts).profiles[0]).toMatchObject({
      disabled: false,
      on: true,
    });
    expect(
      agentAccessView(view, draft, "full-access", {
        ...facts,
        madeFor: { id: "one", name: "Helper" },
      }).profiles[0],
    ).toMatchObject({ disabled: true, on: true });
  });

  it("edits devices independently and never promotes a files choice to a whole device", () => {
    const editor = agentAccessView(view, empty, "approval-required", options);
    const rows = editor.devices[0]!.rows;
    expect(rows.map((r) => r.title)).toEqual([
      "Computer Use",
      "Notes",
      "Calendar",
      "Opensteer’s browser",
    ]);
    const browser = rows.findIndex((r) => r.title === "Opensteer’s browser");
    expect(grantFromDraft(rows[0]!.set(true))).toMatchObject({
      resources: [{ kind: "device-apps" }],
    });
    expect(grantFromDraft(rows[browser]!.set(true))).toMatchObject({
      resources: [{ kind: "guest-browser" }],
    });
    expect(grantFromDraft(editor.profiles[0]!.set(true))).toMatchObject({
      resources: [{ kind: "browser-profile" }],
    });
    expect(editor.devices[0]?.main).toBe(true);
    expect(
      agentAccessView(view, { ...empty, tasks: true }, "approval-required", options).devices[0]
        ?.summary,
    ).toBe("Files and commands with Tasks");
    const other = editor.devices.find((d) => !d.main && d.rows.some((r) => r.key === "files"))!;
    const files = other.rows.find((r) => r.key === "files")!.set(true);
    expect(grantFromDraft(files)).toEqual({
      scope: "selected",
      tasks: false,
      resources: [],
      files: [other.deviceId],
    });
    const whole = agentAccessView(
      view,
      { ...files, resources: [{ kind: "device", deviceId: mac.deviceId }] },
      "full-access",
      options,
    );
    expect(whole.profiles[0]).toMatchObject({ disabled: true, on: true });
    // Files, apps and browsers are given whole or one by one, and say that.
    expect(
      whole.devices[0]!.rows.slice(1).every(
        (r) => r.on && r.disabled && r.detail === "Can’t be left out of the whole device",
      ),
    ).toBe(true);
    expect(whole.devices[0]!.rows[0]!.set(false).files).toEqual([other.deviceId]);
    expect(whole.mode.label).toBe("Don’t ask");
    expect(whole.mode.note).toContain(
      "change, send and buy without asking you, unless one of your rules says to ask.",
    );
    const all = agentAccessView(view, editor.choices[0]!.draft, "approval-required", options);
    expect(all).toMatchObject({ summary: "Everything I’ve allowed", devices: [], plugins: [] });
    expect(all.choices[1]!.draft).toEqual(empty);
  });
  it("gives one app or one thing a phone has, with only some of its tools", () => {
    const phone = named("Alex's iPhone");
    const { deviceId } = phone;
    const rows = (draft = empty) =>
      agentAccessView(view, draft, "approval-required", options).devices.find(
        (device) => device.deviceId === deviceId,
      )!.rows;
    expect(rows().map((row) => row.title)).toEqual([
      "Photos",
      "Location",
      "Calendar",
      "Contacts",
      "Reminders",
    ]);
    const calendar = (draft?: typeof empty) => rows(draft).find((r) => r.title === "Calendar")!;
    expect(calendar().picker).toBeNull();
    const given = calendar().set(true);
    expect(grantFromDraft(given)).toMatchObject({
      resources: [{ kind: "device-thing", deviceId, thing: "calendar", access: "read-write" }],
    });
    const narrowed = calendar(given).setTools!(readOnlyTools);
    expect(calendar(narrowed)).toMatchObject({ on: true, detail: "Read-only tools" });
    expect(calendar(calendar(narrowed).set(false)).on).toBe(false);
    // The apps the person made a choice for can be given one at a time.
    const notes = agentAccessView(view, empty, "approval-required", options)
      .devices.find((device) => device.deviceId === mac.deviceId)!
      .rows.find((row) => row.title === "Notes")!;
    expect(grantFromDraft(notes.set(true))).toMatchObject({
      resources: [{ kind: "device-thing", app: { displayName: "Notes" } }],
    });
  });
  it("offers a chat only what its Home lets it have, and never a choice about tasks", () => {
    const chat = (senders: "owner" | "anyone") =>
      agentAccessView(
        view,
        { ...empty, tasks: true },
        "approval-required",
        options,
        chatGrantShape(senders),
      );
    expect(chat("anyone")).toMatchObject({ devices: [], newProfile: false, tasks: null });
    expect(chat("anyone").choices.map(({ value }) => value)).toEqual(["selected"]);
    expect(chat("anyone").plugins.length).toBeGreaterThan(0);
    expect(chat("owner").choices.map(({ value }) => value)).toEqual(["everything", "selected"]);
    expect(chat("owner").devices.find((d) => d.main)?.summary).toBe(
      "Files and commands with Tasks",
    );
  });
  it("shows a grant of a whole plugin on each of its computers, to take away one at a time", () => {
    const { pluginId } = plugin("Messages");
    const whole = draftFromGrant(
      AgentGrantSchema.parse({
        scope: "selected",
        tasks: false,
        resources: [
          { kind: "plugin", target: { kind: "installed", pluginId }, access: "read-write" },
        ],
      }),
    );
    const messages = agentAccessView(view, whole, "approval-required", options).plugins.find(
      (p) => p.title === "Messages",
    )!;
    expect(messages.sources.map((s) => s.on)).toEqual([true, true]);
    expect(grantFromDraft(messages.sources[0]!.set(false))).toMatchObject({
      resources: [{ target: { kind: "installed", pluginId, deviceId: air.deviceId } }],
    });
  });
  describe("with an entry that gives less than something broader", () => {
    const { pluginId } = plugin("Messages");
    const imac = named("Studio iMac");
    const entry = (deviceId?: string, access = "read") => ({
      kind: "plugin",
      target: { kind: "installed", pluginId, ...(deviceId ? { deviceId } : {}) },
      access,
    });
    const device = ({ deviceId }: { deviceId: string }) => ({ kind: "device", deviceId });
    const given = (...resources: unknown[]) =>
      draftFromGrant(AgentGrantSchema.parse({ scope: "selected", tasks: false, resources }));
    const shown = (draft: AgentGrantDraft) =>
      agentAccessView(view, draft, "approval-required", options);
    const sources = (draft: AgentGrantDraft) =>
      shown(draft).plugins.find((p) => p.title === "Messages")!.sources;
    it("shows what the entry leaves of it, and off gives none of it", () => {
      const draft = given(device(air), entry(air.deviceId));
      const [, onAir] = sources(draft);
      expect(onAir).toMatchObject({ on: true, scope: readOnlyTools });
      // Left out, the whole device would give all of it.
      const off = onAir!.set(false);
      expect(grantFromDraft(off)).toMatchObject({
        resources: [device(air), { target: { deviceId: air.deviceId }, access: "read", tools: [] }],
      });
      expect(sources(off)[1]!.on).toBe(false);
      const saved = grantFromDraft(off);
      expect(grantFromDraft(draftFromGrant(saved))).toEqual(saved);
      // An entry as wide as the device is the device's: all of it again needs none.
      const all = given(device(air), entry(air.deviceId, "read-write"));
      expect(sources(all)[1]).toMatchObject({ on: true, scope: allTools });
      expect(grantFromDraft(sources(off)[1]!.setTools(allTools))).toEqual(
        grantFromDraft(given(device(air))),
      );
      // On gives back what off took, and no more.
      expect(grantFromDraft(sources(off)[1]!.set(true))).toEqual(grantFromDraft(draft));
    });
    it("limits a plugin on a device given whole, says so on the device, and takes it back", () => {
      const whole = given(device(mac));
      const onMac = (draft: AgentGrantDraft) => sources(draft)[0]!;
      const row = (draft: AgentGrantDraft) =>
        shown(draft).devices.find((d) => d.deviceId === mac.deviceId)!.summary;
      expect(onMac(whole)).toMatchObject({ on: true, summary: "Included with the device" });
      expect(onMac(whole).picker?.scope).toEqual(allTools);
      expect(row(whole)).toBe("Everything on this device");
      const limited = onMac(whole).setTools(readOnlyTools);
      expect(grantFromDraft(limited)).toMatchObject({
        resources: [device(mac), entry(mac.deviceId)],
      });
      expect(row(limited)).toBe("Everything on this device, Messages read-only");
      expect(row(onMac(whole).set(false))).toBe("Everything on this device, no Messages");
      expect(grantFromDraft(onMac(limited).setTools(allTools))).toEqual(grantFromDraft(whole));
    });
    it("limits what a phone given whole has, and takes it back", () => {
      const phone = named("Alex's iPhone");
      const whole = given(device(phone));
      const onPhone = (draft: AgentGrantDraft) =>
        shown(draft).devices.find((d) => d.deviceId === phone.deviceId)!;
      const calendar = (draft: AgentGrantDraft) =>
        onPhone(draft).rows.find((r) => r.title === "Calendar")!;
      expect(calendar(whole)).toMatchObject({
        on: true,
        disabled: false,
        detail: "Included with the device",
      });
      const limited = calendar(whole).setTools!(readOnlyTools);
      expect(onPhone(limited).summary).toBe("Everything on this device, Calendar read-only");
      expect(grantFromDraft(calendar(limited).setTools!(allTools))).toEqual(grantFromDraft(whole));
      expect(onPhone(calendar(whole).set(false)).summary).toBe(
        "Everything on this device, no Calendar",
      );
    });
    it("shows and turns off a phone's own thing the same way", () => {
      const phone = named("Alex's iPhone");
      const draft = given(device(phone), {
        kind: "device-thing",
        deviceId: phone.deviceId,
        thing: "calendar",
        access: "read",
      });
      const calendar = (from: AgentGrantDraft) =>
        shown(from)
          .devices.find((d) => d.deviceId === phone.deviceId)!
          .rows.find((r) => r.title === "Calendar")!;
      expect(calendar(draft)).toMatchObject({
        on: true,
        disabled: false,
        detail: "Read-only tools",
      });
      const off = calendar(draft).set(false);
      expect(calendar(off).on).toBe(false);
      expect(grantFromDraft(off)).toMatchObject({
        resources: [{ thing: "calendar", access: "read", tools: [] }, device(phone)],
      });
    });
    it("keeps each computer's own entry when the whole plugin is changed on one", () => {
      const draft = given(entry(undefined, "read-write"), entry(air.deviceId));
      const next = grantFromDraft(sources(draft)[0]!.set(false));
      expect(next).toMatchObject({
        resources: [{ target: { deviceId: air.deviceId }, access: "read" }],
      });
      // A Mac given whole, without the plugin now, stays within what the plugin was given for.
      const limited = given(device(imac), entry());
      expect(grantFromDraft(sources(limited)[0]!.set(false))).toMatchObject({
        resources: expect.arrayContaining([
          expect.objectContaining({ ...entry(imac.deviceId), access: "read" }),
        ]),
      });
    });
    it("does not list a limit on what is not there now, and keeps it while it limits", () => {
      const draft = given(device(imac), entry(imac.deviceId));
      const editor = shown(draft);
      expect(editor.other).toEqual([]);
      expect(editor.summary).toBe("1 device");
      expect(grantFromDraft(editor.tasks!.set(true))).toEqual({
        ...grantFromDraft(draft),
        tasks: true,
      });
      const whole = editor.devices.find((d) => d.deviceId === imac.deviceId)!.rows[0]!;
      expect(grantFromDraft(whole.set(false))).toMatchObject({ resources: [] });
      // The plugin given everywhere would give it still.
      const both = given(entry(undefined, "read-write"), device(imac), entry(imac.deviceId));
      const alone = shown(both).devices.find((d) => d.deviceId === imac.deviceId)!.rows[0]!;
      expect(alone.set(false).resources).toHaveLength(2);
    });
  });
  describe("turned off and on again", () => {
    const { pluginId } = plugin("Messages");
    const given = (...resources: unknown[]) =>
      draftFromGrant(AgentGrantSchema.parse({ scope: "selected", tasks: false, resources }));
    const whole = ({ deviceId }: { deviceId: string }) => ({ kind: "device", deviceId });
    const messages = (deviceId: string | null, terms: object) => ({
      kind: "plugin",
      target: { kind: "installed", pluginId, ...(deviceId ? { deviceId } : {}) },
      ...terms,
    });
    const mail = (terms: object) => ({
      kind: "plugin",
      target: { kind: "installed", pluginId: gmail.pluginId },
      ...terms,
    });
    const home = { accountId: "acc_gmail_home", access: "read" };
    const shown = (draft: AgentGrantDraft, title: string) =>
      agentAccessView(view, draft, "full-access", options).plugins.find((p) => p.title === title)!;
    /** The page left in between: only what was saved is known. */
    const reopened = (draft: AgentGrantDraft) => draftFromGrant(grantFromDraft(draft));
    const saved: readonly (readonly [string, string, AgentGrantDraft])[] = [
      ["one account, read-only", "Gmail", given(mail({ access: "read", accounts: [home] }))],
      ["every account, later ones too", "Gmail", given(mail({ access: "read" }))],
      [
        "accounts within the plugin's own tools",
        "Gmail",
        given(
          mail({
            access: "read-write",
            tools: ["read_mail", "send_mail"],
            accounts: [home, { accountId: "acc_gmail_work", access: "read-write" }],
          }),
        ),
      ],
      ["one computer given whole", "Messages", given(whole(mac))],
      [
        "less on a computer given whole",
        "Messages",
        given(whole(mac), messages(mac.deviceId, { access: "read" })),
      ],
      [
        "everywhere, but less on one computer",
        "Messages",
        given(
          messages(null, { access: "read-write" }),
          messages(air.deviceId, { access: "read-write", tools: ["search_messages"] }),
        ),
      ],
    ];
    it.each(saved)("has exactly what it had: %s", (_, title, draft) => {
      const before = grantFromDraft(draft);
      const off = shown(draft, title).set(false);
      expect(shown(off, title).on).toBe(false);
      expect(grantFromDraft(off)).not.toEqual(before);
      expect(shown(draft, title).all).toMatchObject({ label: "Turn off" });
      expect(grantFromDraft(shown(draft, title).all!.set())).toEqual(grantFromDraft(off));
      expect(shown(off, title).all).toMatchObject({ label: "Bring back" });
      expect(grantFromDraft(shown(off, title).all!.set())).toEqual(before);
      // Each account or computer by its own box, one after the other.
      const on = shown(draft, title).sources.flatMap((s, index) => (s.on ? [index] : []));
      const press = (from: AgentGrantDraft, value: boolean) =>
        on.reduce((next, index) => shown(next, title).sources[index]!.set(value), from);
      const none = press(draft, false);
      expect(shown(none, title).on).toBe(false);
      expect(grantFromDraft(press(none, true))).toEqual(before);
      // A list emptied is given back as it was too.
      const { picker } = shown(draft, title);
      if (picker) {
        const emptied = shown(draft, title).setTools({ kind: "selected", names: [] });
        expect(grantFromDraft(shown(emptied, title).set(true))).toEqual(before);
      }
    });
    it("gives one back beside what was chosen for the other meanwhile", () => {
      const both = given(
        mail({ access: "read", accounts: [home, { accountId: "acc_gmail_work", access: "read" }] }),
      );
      const [first] = shown(both, "Gmail").sources;
      const without = first!.set(false);
      const other = shown(without, "Gmail").sources[1]!.setTools({
        kind: "selected",
        names: ["search_mail"],
      });
      expect(grantFromDraft(shown(other, "Gmail").sources[0]!.set(true))).toMatchObject({
        resources: [
          {
            accounts: expect.arrayContaining([
              home,
              expect.objectContaining({ accountId: "acc_gmail_work", tools: ["search_mail"] }),
            ]),
          },
        ],
      });
    });
    it("brings back nothing older once it was chosen anew", () => {
      const draft = given(whole(mac), messages(mac.deviceId, { access: "read" }));
      const off = shown(draft, "Messages").set(false);
      const anew = shown(off, "Messages").sources[0]!.setTools({
        kind: "selected",
        names: ["search_messages"],
      });
      const again = shown(shown(anew, "Messages").set(false), "Messages").set(true);
      expect(grantFromDraft(again)).toEqual(grantFromDraft(anew));
    });
    it("looks the same however it came to be off, and as it does when it is on", () => {
      const look = (draft: AgentGrantDraft, title: string) => {
        const { choose, on, open, picker, sources, summary } = shown(draft, title);
        return { choose, on, open, picker, summary, places: sources.map((s) => [s.title, s.on]) };
      };
      for (const [, title, draft] of saved) {
        const off = shown(draft, title).set(false);
        const boxes = shown(draft, title).sources.reduce(
          (next, _, index) => shown(next, title).sources[index]!.set(false),
          draft,
        );
        const never = look(
          draftFromGrant({ scope: "selected", tasks: false, resources: [] }),
          title,
        );
        for (const from of [off, boxes, reopened(off)]) expect(look(from, title)).toEqual(never);
        // Given or not, the same places are listed under the same words.
        const { choose, open, places } = look(draft, title);
        expect({ choose, open, places: places.map(([name]) => name) }).toEqual({
          choose: never.choose,
          open: never.open,
          places: never.places.map(([name]) => name),
        });
      }
    });
    it("gives the one place chosen, and touches no other", () => {
      // On the computer given whole only its own "off" goes, and the other Mac stays without.
      const draft = given(whole(mac));
      const off = reopened(shown(draft, "Messages").set(false));
      const on = shown(off, "Messages").sources[0]!.set(true);
      expect(grantFromDraft(on)).toEqual(grantFromDraft(draft));
      expect(shown(on, "Messages").sources.map((s) => s.on)).toEqual([true, false]);
      // One that works in a single place has a switch, and only that place to give.
      expect(shown(empty, "Linear")).toMatchObject({ choose: null, all: null });
      expect(shown(shown(empty, "Linear").set(true), "Linear").on).toBe(true);
    });
    it("lists several places with none ticked, and nothing that gives them all at once", () => {
      for (const [title, choose] of [
        ["Gmail", "Choose which accounts it can use."],
        ["Messages", "Choose which computers it can use."],
      ] as const) {
        const never = shown(empty, title);
        expect(never).toMatchObject({ on: false, open: true, choose, all: null, picker: null });
        expect(never.sources.map(({ on, picker }) => [on, picker])).toEqual([
          [false, null],
          [false, null],
        ]);
        // Nothing gives them all at once, and one ticked is one given.
        expect(grantFromDraft(never.set(true))).toEqual(grantFromDraft(empty));
        const one = never.sources[1]!.set(true);
        expect(shown(one, title).sources.map((s) => s.on)).toEqual([false, true]);
        // Each list of tools says whose it is, where they are not all the same.
        const both = shown(one, title).sources[0]!.setTools(readOnlyTools);
        expect(shown(both, title).picker).toBeNull();
        expect(shown(both, title).sources.map((s) => s.picker?.title)).toEqual(
          never.sources.map((s) => `Tools for ${s.title}`),
        );
      }
      // Left in between, nothing is remembered.
      expect(shown(reopened(shown(saved[0]![2], "Gmail").set(false)), "Gmail").all).toBeNull();
    });
    it("does the same with what a phone has of its own", () => {
      const phone = named("Alex's iPhone");
      const entry = (terms: object) => ({
        kind: "device-thing",
        deviceId: phone.deviceId,
        thing: "calendar",
        ...terms,
      });
      const calendar = (draft: AgentGrantDraft) =>
        agentAccessView(view, draft, "full-access", options)
          .devices.find((d) => d.deviceId === phone.deviceId)!
          .rows.find((r) => r.title === "Calendar")!;
      const read = entry({ access: "read" });
      const some = entry({ access: "read-write", tools: ["list_events"] });
      for (const draft of [
        given(read),
        given(some),
        given(whole(phone)),
        given(whole(phone), read),
        given(whole(phone), some),
      ]) {
        const off = calendar(draft).set(false);
        expect(calendar(off).on).toBe(false);
        expect(grantFromDraft(calendar(off).set(true))).toEqual(grantFromDraft(draft));
      }
      // Nothing to bring back: it is one thing in one place, so it is all of it.
      const off = reopened(calendar(given(whole(phone), read)).set(false));
      expect(grantFromDraft(calendar(off).set(true))).toEqual(grantFromDraft(given(whole(phone))));
    });
  });
  describe("shown and saved as the Home reads it", () => {
    const phone = named("Alex's iPhone");
    const imac = named("Studio iMac");
    const { pluginId } = gmail;
    const installed = (id: string, deviceId?: string) => ({
      kind: "plugin",
      target: { kind: "installed", pluginId: id, ...(deviceId ? { deviceId } : {}) },
    });
    const feature = (thing: string, terms: object) => ({
      kind: "device-thing",
      deviceId: phone.deviceId,
      thing,
      ...terms,
    });
    const whole = ({ deviceId }: { deviceId: string }) => ({ kind: "device", deviceId });
    const parse = (fields: object): AgentGrant =>
      AgentGrantSchema.parse({ scope: "selected", tasks: false, resources: [], ...fields });
    const saved = (draft: AgentGrantDraft) => AgentGrantSchema.parse(grantFromDraft(draft));
    /** A plugin that has accounts and also runs on two computers. */
    const both: AccessView = {
      ...view,
      plugins: view.plugins.map((p) =>
        p.pluginId === pluginId
          ? {
              ...p,
              sources: [
                ...p.sources,
                ...plugin("Messages").sources.map((source) => ({ ...source, offers: p.tools! })),
              ],
            }
          : p,
      ),
    };
    const shown = (draft: AgentGrantDraft) =>
      agentAccessView(both, draft, "full-access", options).plugins.find(
        (p) => p.pluginId === pluginId,
      )!;
    type Tool = { readonly name: string; readonly readOnly: boolean };
    /** Whether the Home lets it use a tool with one account or on one computer. */
    const allows = (grant: AgentGrant, source: PluginSource, tool: Tool): boolean => {
      const target = { kind: "installed", pluginId } as const;
      if (source.kind === "device")
        return (
          agentGrantAccess(
            grant,
            { kind: "plugin", target: { ...target, deviceId: source.deviceId } },
            tool,
          ) !== null
        );
      const entry = pluginGrantResource(grant, target);
      const account = entry?.accounts?.find(
        ({ accountId }) => source.kind === "account" && accountId === source.accountId,
      );
      if (!entry || (entry.accounts && !account)) return false;
      const names = intersectToolNames(entry.tools, account?.tools);
      const reads = entry.access === "read" || account?.access === "read";
      return (!names || names.includes(tool.name)) && (tool.readOnly || !reads);
    };
    /** Whether the page says that it can. */
    const says = (
      { on, picker }: { on: boolean; picker?: ReturnType<typeof toolPickerView> | null },
      tool: Tool,
    ) =>
      on &&
      (picker?.scope?.kind === "selected"
        ? picker.rows.some(({ name, checked }) => name === tool.name && checked)
        : picker?.scope?.kind === "all" || tool.readOnly);
    const accounts = [
      { accountId: "acc_gmail_home", access: "read" },
      { accountId: "acc_gmail_work", access: "read-write", tools: ["read_mail", "send_mail"] },
    ];
    const everywhere = installed(pluginId);
    const onMac = installed(pluginId, mac.deviceId);
    const shapes: readonly (readonly [string, readonly object[]])[] = [
      ["the whole plugin", [{ ...everywhere, access: "read-write" }]],
      ["the whole plugin, read-only", [{ ...everywhere, access: "read" }]],
      [
        "some of its tools, only reading",
        [{ ...everywhere, access: "read", tools: ["read_mail", "send_mail"] }],
      ],
      ["each account its own way", [{ ...everywhere, access: "read-write", accounts }]],
      [
        "accounts within its tools, less on one computer",
        [
          { ...everywhere, access: "read-write", tools: ["read_mail", "search_mail"], accounts },
          { ...onMac, access: "read", tools: ["search_mail"] },
        ],
      ],
      ["one computer alone", [{ ...onMac, access: "read-write" }]],
      ["none on a computer given whole", [whole(mac), { ...onMac, access: "read", tools: [] }]],
      ["the whole plugin and a whole computer", [whole(mac), { ...everywhere, access: "read" }]],
    ];
    it.each(shapes)("a plugin with accounts and computers, given as %s", (_, resources) => {
      const grant = parse({ resources });
      const draft = draftFromGrant(grant);
      expect(saved(draft)).toEqual(grant);
      const tools = gmail.tools!;
      for (const [index, source] of shown(draft).sources.entries()) {
        for (const tool of tools)
          expect(says(source, tool), `${source.title} ${tool.name}`).toBe(
            allows(grant, source.source, tool),
          );
        // Whatever is chosen for one of them, every other has what it had.
        for (const next of [
          source.set(!source.on),
          source.setTools(allTools),
          source.setTools(readOnlyTools),
          source.setTools({ kind: "selected", names: ["search_mail"] }),
        ]) {
          const after = saved(next);
          shown(next).sources.forEach((other, i) => {
            for (const tool of tools) {
              expect(says(other, tool), `${other.title} ${tool.name}`).toBe(
                allows(after, other.source, tool),
              );
              if (i !== index)
                expect(allows(after, other.source, tool), `${other.title} ${tool.name}`).toBe(
                  allows(grant, other.source, tool),
                );
            }
          });
        }
        const back = shown(source.set(!source.on)).sources[index]!.set(source.on);
        if (source.on) expect(saved(back)).toEqual(grant);
      }
      const off = saved(shown(draft).set(false));
      for (const { source } of shown(draft).sources)
        for (const tool of tools) expect(allows(off, source, tool)).toBe(false);
    });
    it("shows a plugin given with its accounts on at each account and each computer", () => {
      const all = shown(draftFromGrant(parse({ resources: [shapes[0]![1][0]] })));
      expect(all.sources.map(({ on, summary }) => [on, summary])).toEqual([
        [true, "All tools"],
        [true, "Read-only tools"],
        [true, "All tools"],
        [true, "All tools"],
      ]);
    });

    it.each([
      ["by itself", []],
      ["on a phone given whole", [whole(phone)]],
    ])("keeps reading only where the tools are named: %s", (_, broader) => {
      const entry = (tools: string[]) => feature("calendar", { access: "read", tools });
      const grant = parse({
        resources: [...broader, entry(["create_event", "list_calendars", "list_events"])],
      });
      const target = { kind: "device-thing", deviceId: phone.deviceId, thing: "calendar" } as const;
      const calendar = (draft: AgentGrantDraft) =>
        agentAccessView(view, draft, "full-access", options)
          .devices.find((d) => d.deviceId === phone.deviceId)!
          .rows.find((r) => r.title === "Calendar")!;
      const { offers } = phone.features.find(({ kind }) => kind === "calendar")!;
      const same = (draft: AgentGrantDraft) => {
        for (const tool of offers)
          expect(says(calendar(draft), tool), tool.name).toBe(
            agentGrantAccess(saved(draft), target, tool) !== null,
          );
      };
      const draft = draftFromGrant(grant);
      same(draft);
      // The write tool in the list can't be used, and is neither ticked nor there to tick.
      const row = (from: AgentGrantDraft, name: string) =>
        calendar(from).picker!.rows.find((tool) => tool.name === name)!;
      expect(row(draft, "create_event")).toMatchObject({ checked: false, disabled: true });
      expect(calendar(draft).detail).toBe("2 tools");
      const less = calendar(draft).setTools!(row(draft, "list_events").toggle);
      same(less);
      expect(saved(less)).toEqual(
        parse({ resources: [...broader, entry(["create_event", "list_calendars"])] }),
      );
      const again = calendar(less).setTools!(row(less, "list_events").toggle);
      expect(saved(again)).toEqual(grant);
    });

    const notes = mac.apps!.set[0]!.app;
    const app = (deviceId: string, access: string) => ({
      kind: "device-thing",
      deviceId,
      thing: deviceThingKey(notes),
      app: notes,
      access,
    });
    const gone = "rnr_99999999-9999-4999-8999-999999999999";
    const messagesId = plugin("Messages").pluginId;
    const known = options.profiles[0]!.resource;
    const grants: readonly (readonly [string, AgentGrant])[] = [
      [
        "each thing by itself",
        parse({
          tasks: true,
          files: [mac.deviceId, gone],
          resources: [
            known,
            { kind: "browser-profile", profileId: createId("browserProfile") },
            { kind: "device-apps", deviceId: mac.deviceId },
            { kind: "guest-browser", deviceId: air.deviceId },
            { kind: "device-apps", deviceId: gone },
            app(mac.deviceId, "read-write"),
            app(air.deviceId, "read"),
            feature("photos", { access: "read-write" }),
            feature("contacts", { access: "read" }),
            feature("reminders", { access: "read-write", tools: ["create_reminder"] }),
            feature("calendar", { access: "read", tools: ["create_event", "list_events"] }),
            { ...installed(pluginId), access: "read-write", tools: ["read_mail"], accounts },
            { ...installed(plugin("Linear").pluginId), access: "read" },
            { ...installed(messagesId), access: "read-write" },
            { ...installed(messagesId, air.deviceId), access: "read", tools: ["search_messages"] },
            { ...installed(plugin("Calendar").pluginId, air.deviceId), access: "read" },
            { ...installed(plugin("Calendar").pluginId, gone), access: "read-write" },
            { ...installed("plg_gone"), access: "read", tools: ["look"] },
          ],
        }),
      ],
      [
        "less on devices given whole",
        parse({
          resources: [
            known,
            whole(mac),
            whole(phone),
            whole(imac),
            app(mac.deviceId, "read"),
            feature("calendar", { access: "read", tools: [] }),
            feature("contacts", { access: "read-write", tools: ["search_contacts"] }),
            feature("reminders", { access: "read", tools: ["create_reminder", "list_reminders"] }),
            { ...installed(messagesId, mac.deviceId), access: "read" },
            { ...installed(messagesId, imac.deviceId), access: "read", tools: [] },
            { ...installed(plugin("Linear").pluginId), access: "read-write" },
          ],
        }),
      ],
    ];
    it.each(grants)("leaves everything else as it was, with %s", (_, grant) => {
      if (grant.scope === "everything") throw new Error("A selected grant");
      const draft = draftFromGrant(grant);
      const agent = { ...agents[0]!, grant };
      expect(saved(draft)).toEqual(grant);
      expect(agentAccessUpdate(agent, draft)).toEqual({ expectedRevision: 1 });
      const page = agentAccessView(view, draft, "approval-required", options);
      /** Each thing that can be changed, what it is about, and the ways to change it. */
      const changes: {
        readonly title: string;
        readonly about: (resource: AgentGrantResource) => boolean;
        readonly file?: string;
        readonly tasks?: true;
        readonly next: readonly AgentGrantDraft[];
      }[] = [
        {
          title: "Tasks",
          about: () => false,
          tasks: true,
          next: [page.tasks!.set(!page.tasks!.on)],
        },
      ];
      const thing = (row: (typeof page.other)[number], deviceId?: string) => {
        const file = row.key === "files" ? deviceId : row.key.split("files:")[1];
        changes.push({
          title: `${row.title} ${row.key}`,
          about: (resource) => agentGrantResourceKey(resource) === row.key,
          ...(file ? { file } : {}),
          next: [
            row.set(!row.on),
            ...(row.picker?.choices.map(({ scope }) => row.setTools!(scope)) ?? []),
          ],
        });
      };
      for (const { deviceId, rows } of page.devices)
        for (const row of rows)
          // A whole device taken away takes what only limited it along.
          if (!row.disabled && row.key !== `device:${deviceId}`) thing(row, deviceId);
      for (const row of [...page.profiles, ...page.other]) thing(row);
      for (const p of page.plugins)
        changes.push({
          title: p.title,
          about: (resource) =>
            resource.kind === "plugin" && resource.target.pluginId === p.pluginId,
          next: [
            p.set(!p.on),
            ...p.sources.flatMap((source) => [
              source.set(!source.on),
              ...[allTools, readOnlyTools, { kind: "selected" as const, names: ["one"] }].map(
                (scope) => source.setTools(scope),
              ),
            ]),
          ],
        });
      expect(changes.length).toBeGreaterThan(20);
      for (const { title, about, file, tasks, next } of changes)
        for (const changed of next) {
          const after = saved(changed);
          if (after.scope === "everything") throw new Error(title);
          const others = (from: typeof after) => ({
            tasks: tasks ?? from.tasks,
            files: (from.files ?? []).filter((id) => id !== file),
            resources: from.resources.filter((resource) => !about(resource)),
          });
          expect(others(after), title).toEqual(others(grant));
        }
    });
  });
  it("saves what an agent was given through connection.update", async () => {
    const client = new MockHostClient({ latencyMs: 0, accessAsks: "seeded" });
    const roster = connectedAgentsClient(client),
      stop = roster.start();
    try {
      const fresh = await client.getAccess(),
        facts = agentAccessOptions(client.getSnapshot());
      await vi.waitFor(() => expect(roster.getSnapshot().connections).toHaveLength(2));
      const claude = roster.getSnapshot().connections!.find((a) => a.label === "Claude Code")!;
      const draft = draftFromGrant(claude.grant);
      const editor = agentAccessView(fresh, draft, claude.accessMode, facts);
      expect(editor.summary).toBe("1 device, 2 plugins");
      const messages = editor.plugins.find((p) => p.title === "Messages")!;
      expect(messages.sources.map((s) => s.on)).toEqual([false, false]);
      // Refused on this Mac, so there is nothing the agent would gain until that changes.
      expect(messages.sources[1]).toMatchObject({
        summary: "You don’t allow it",
        blocked: true,
        link: { destination: { page: "plugin", source: { deviceId: air.deviceId } } },
      });
      const next = messages.sources[0]!.set(true);
      expect(agentAccessUpdate(claude, draft)).toEqual({ expectedRevision: 1 });
      const result = await roster.update(claude.id, agentAccessUpdate(claude, next, "full-access"));
      expect(result).toMatchObject({
        kind: "saved",
        connection: { accessMode: "full-access", grantRevision: 2 },
      });
      expect(
        plugin("Messages", await client.getAccess()).sources[0]!.agents.map((a) => a.name),
      ).toContain("Claude Code");
    } finally {
      stop();
      client.dispose();
    }
  });
  it("marks blocked plugins and unavailable sources, and shows where your limit still applies", () => {
    const linear = plugin("Linear");
    const off = previewAccessChange(view, {
      kind: "plugin",
      pluginId: linear.pluginId,
      source: linear.sources[0]!.source,
      rule: "refuse",
    });
    const editor = agentAccessView(off, empty, "full-access", options);
    expect(editor.plugins.find((p) => p.title === "Linear")).toMatchObject({
      summary: "You don’t allow it",
      link: { destination: { page: "plugin", pluginId: linear.pluginId } },
    });
    const draft = everywhere("Gmail", off);
    const picked = agentAccessView(off, draft, "full-access", options).plugins.find(
      (p) => p.title === "Gmail",
    )!;
    expect(picked.sources.every((s) => s.on)).toBe(true);
    // One account is limited, so each says what the agent really gets of it, beside its one choice.
    expect(picked).toMatchObject({
      summary: "Varies",
      picker: {
        scope: allTools,
        choices: [
          { label: "All tools you allow" },
          { label: "Read-only tools" },
          { label: "Specific tools" },
        ],
        limit: "You allow only read-only tools for alex@work.example.",
      },
    });
    expect(picked.sources.map(({ picker, summary }) => [summary, picker?.limit])).toEqual([
      ["All tools", null],
      ["Read-only tools", "You allow only read-only tools for alex@work.example."],
    ]);
    const narrowed = picked.sources[0]!.set(false);
    expect(grantFromDraft(narrowed)).toMatchObject({
      resources: [{ accounts: [{ accountId: "acc_gmail_work" }] }],
    });
    expect(grantFromDraft(picked.set(false))).toEqual(grantFromDraft(empty));
    expect(grantFromDraft(picked.setTools(readOnlyTools))).toMatchObject({
      resources: [{ access: "read", accounts: [{ access: "read" }, { access: "read" }] }],
    });
  });
  describe("whose choice the person limits further", () => {
    const names = (...names: string[]) => ({ kind: "selected" as const, names });
    const messages = plugin("Messages");
    const [home, work] = gmail.sources;
    /** One account, one computer, or a whole plugin, each limited by the person to read-only. */
    const places = [
      {
        place: "one account",
        name: "Gmail",
        limited: view,
        off: [home!.source],
        lift: { source: work!.source, tools: allTools },
        read: ["read_mail", "search_mail"],
      },
      {
        place: "one computer",
        name: "Messages",
        limited: previewAccessChange(view, {
          kind: "plugin",
          pluginId: messages.pluginId,
          source: messages.sources[1]!.source,
          tools: readOnlyTools,
        }),
        off: [messages.sources[0]!.source],
        lift: { source: messages.sources[1]!.source, tools: allTools },
        read: ["export_attachments", "search_messages"],
      },
      {
        place: "a whole plugin",
        name: "Messages",
        limited: previewAccessChange(view, {
          kind: "plugin",
          pluginId: messages.pluginId,
          source: { kind: "plugin" },
          tools: readOnlyTools,
        }),
        off: [],
        lift: { source: { kind: "plugin" }, tools: allTools },
        read: ["export_attachments", "search_messages"],
      },
    ] as const;
    describe.each(places)("$place", ({ name, limited, off, lift, read }) => {
      const { pluginId } = plugin(name);
      const lifted = previewAccessChange(limited, { kind: "plugin", pluginId, ...lift });
      const shown = (draft: AgentGrantDraft, from: AccessView) =>
        agentAccessView(from, draft, "full-access", options).plugins.find(
          (p) => p.pluginId === pluginId,
        )!;
      /** The agent has it with every tool, at the limited places only. */
      const given = off.reduce<AgentGrantDraft>(
        (draft, source) =>
          shown(draft, limited)
            .sources.find((s) => JSON.stringify(s.source) === JSON.stringify(source))!
            .set(false),
        everywhere(name, limited),
      );
      it("shows all tools as the agent's choice, and follows the limit when it is lifted", () => {
        const now = shown(given, limited);
        expect(now.summary).toBe("Read-only tools");
        expect(now.picker).toMatchObject({
          scope: allTools,
          choices: [
            { value: "all", label: "All tools you allow" },
            { value: "readOnly", label: "Read-only tools" },
            { value: "selected", label: "Specific tools" },
          ],
        });
        expect(now.picker!.limit).toMatch(/^You allow only read-only tools for /u);
        const later = shown(given, lifted);
        expect(later.summary).toBe("All tools");
        expect(later.picker).toMatchObject({ scope: allTools, limit: null });
        expect(later.picker!.choices[0]!.label).toBe("All tools");
      });
      it("keeps read-only once it is chosen for the agent", () => {
        const chosen = shown(given, limited).setTools(readOnlyTools);
        expect(shown(chosen, limited).picker!.scope).toEqual(readOnlyTools);
        expect(shown(chosen, lifted)).toMatchObject({
          summary: "Read-only tools",
          picker: { scope: readOnlyTools },
        });
        expect(JSON.stringify(grantFromDraft(chosen))).not.toContain("read-write");
      });
      it("keeps the named tools once they are chosen for the agent", () => {
        const { picker, setTools } = shown(given, limited);
        const named = picker!.choices.find(({ value }) => value === "selected")!.scope;
        expect(named).toEqual(names(...read));
        const chosen = setTools(named);
        expect(shown(chosen, limited).picker!.rows.map((tool) => tool.name)).toEqual(read);
        expect(shown(chosen, lifted)).toMatchObject({
          summary: "2 tools",
          picker: { scope: names(...read) },
        });
      });
    });
    it("gives an agent nothing once no tool is picked, and keeps the list open for the next", () => {
      const shown = (draft: AgentGrantDraft, name = "Gmail") =>
        agentAccessView(view, draft, "full-access", options).plugins.find((p) => p.title === name)!;
      const named = (draft: AgentGrantDraft) => {
        const { picker, setTools } = shown(draft);
        return setTools(picker!.choices.find(({ value }) => value === "selected")!.scope);
      };
      const picked = named(everywhere("Gmail"));
      const cleared = shown(picked).setTools(shown(picked).picker!.every!.scope);
      expect(shown(cleared)).toMatchObject({ on: false, open: true, summary: "No access" });
      expect(shown(cleared).sources.map(({ on, summary }) => [on, summary])).toEqual([
        [false, "No access"],
        [false, "No access"],
      ]);
      const { cleared: hold, note, rows } = shown(cleared).picker!;
      expect(rows.some(({ checked }) => checked)).toBe(false);
      expect(note).toBe("No tools are picked, so the agent can’t use it.");
      // Unlike the person's own rule, nothing is held back: what is shown is what is given.
      expect(hold).toBeNull();
      expect(grantFromDraft(cleared)).toEqual(grantFromDraft(empty));
      const one = shown(cleared).setTools(rows[0]!.toggle);
      expect(shown(one)).toMatchObject({ on: true, summary: "1 tool" });
      expect(grantFromDraft(one)).toMatchObject({
        resources: [{ accounts: [{ tools: [rows[0]!.name] }, { tools: [rows[0]!.name] }] }],
      });
      // One account emptied is that account not given; the other keeps what it has.
      const [home] = shown(picked).sources;
      const half = home!.setTools({ kind: "selected", names: [] });
      expect(shown(half).sources.map(({ on }) => on)).toEqual([false, true]);
      expect(shown(half).detail).toBe("alex@work.example");
      const grant = grantFromDraft(half);
      expect(JSON.stringify(grant)).not.toContain("acc_gmail_home");
      expect(JSON.stringify(grant)).toContain("acc_gmail_work");
      // On one computer of a plugin it is the same.
      const messages = shown(everywhere("Messages"), "Messages").sources[0]!;
      const off = messages.setTools({ kind: "selected", names: [] });
      expect(shown(off, "Messages").sources.map(({ on }) => on)).toEqual([false, true]);
      expect(grantFromDraft(off)).toMatchObject({ resources: [{ access: "read-write" }] });
    });
    it("shows a tool the agent was given that the person doesn't allow now, to take away", () => {
      const pluginId = gmail.pluginId;
      const shown = (draft: AgentGrantDraft) =>
        agentAccessView(view, draft, "full-access", options)
          .plugins.find((p) => p.pluginId === pluginId)!
          .sources.at(-1)!;
      const given = shown(everywhere("Gmail")).setTools(names("read_mail", "send_mail"));
      // What it has counts only what holds; its list shows all it was given.
      expect(shown(given).summary).toBe("1 tool");
      const { rows, every } = shown(given).picker!;
      expect(rows.map(({ name, checked, detail }) => [name, checked, detail])).toEqual([
        ["read_mail", true, "Read-only"],
        ["search_mail", false, "Read-only"],
        ["send_mail", true, "You don’t allow it"],
      ]);
      expect(every!.scope).toEqual(names("read_mail", "search_mail"));
      const taken = shown(given).setTools(rows[2]!.toggle);
      expect(shown(taken).picker!.rows.map(({ name }) => name)).toEqual([
        "read_mail",
        "search_mail",
      ]);
    });
  });
  it("links disabled devices and refused choices to the setting that limits them", () => {
    const files = previewAccessChange(view, {
      kind: "files",
      deviceId: air.deviceId,
      rule: "refuse",
    });
    const apps = previewAccessChange(files, {
      kind: "apps",
      deviceId: air.deviceId,
      rule: "refuse",
    });
    const editor = agentAccessView(apps, empty, "approval-required", options);
    const rows = editor.devices.find((d) => d.deviceId === air.deviceId)!.rows;
    expect(rows.find((r) => r.title === "Files and commands")).toMatchObject({
      detail: "You don’t allow it",
      link: { destination: { page: "files", deviceId: air.deviceId } },
    });
    expect(rows.find((r) => r.title === "Computer Use")).toMatchObject({
      detail: "You don’t allow it",
      link: { destination: { page: "apps", deviceId: air.deviceId } },
    });
    const off = previewAccessChange(apps, {
      kind: "device",
      deviceId: air.deviceId,
      access: "none",
    });
    const device = agentAccessView(off, empty, "approval-required", options).devices.find(
      (d) => d.deviceId === air.deviceId,
    )!;
    expect(device.link?.destination).toEqual({ page: "device", deviceId: air.deviceId });
    expect(device.note).toContain("No access");
  });
  it("preserves Auto and intersects a list of tools with the existing read ceiling", () => {
    const grant: AgentGrant = AgentGrantSchema.parse({
      scope: "selected",
      tasks: true,
      files: [air.deviceId],
      resources: [
        {
          kind: "plugin",
          target: { kind: "installed", pluginId: gmail.pluginId },
          access: "read-write",
          tools: ["read_mail", "search_mail"],
          accounts: [
            { accountId: "acc_gmail_work", access: "read", tools: ["read_mail", "write_draft"] },
            { accountId: "acc_gmail_home", access: "read-write" },
          ],
        },
      ],
    });
    const agent = { ...agents[0]!, grant, accessMode: "auto" as const };
    const draft = draftFromGrant(grant);
    const editor = agentAccessView(view, draft, "auto", options);
    expect(editor.mode.label).toBe("Auto");
    expect(editor.mode.choices.map((m) => m.value)).toEqual(["approval-required", "full-access"]);
    expect(editor.mode.note).toContain(
      "asks before it changes anything of yours, or sends or buys anything. It can start tasks without asking. Its tasks can make changes without asking when their safety check allows",
    );
    expect(agentAccessUpdate(agent, draft)).toEqual({ expectedRevision: 1 });
    const picked = editor.plugins.find((p) => p.title === "Gmail")!;
    expect(picked.summary).toBe("Varies");
    expect(picked.sources[1]?.picker?.scope).toEqual({ kind: "selected", names: ["read_mail"] });
    expect(picked.sources[1]?.picker?.rows.map(({ name }) => name)).toEqual([
      "read_mail",
      "search_mail",
    ]);
    const update = agentAccessUpdate(
      agent,
      picked.sources[1]!.setTools({ kind: "selected", names: ["search_mail"] }),
    );
    expect(update).not.toHaveProperty("accessMode");
    expect(update.grant).toMatchObject({
      tasks: true,
      files: [air.deviceId],
      resources: [
        {
          accounts: [
            {
              accountId: "acc_gmail_home",
              access: "read-write",
              tools: ["read_mail", "search_mail"],
            },
            { accountId: "acc_gmail_work", access: "read", tools: ["search_mail"] },
          ],
        },
      ],
    });
    expect(sameGrant(grant, update.grant!)).toBe(false);
    expect(sameGrant(grant, grantFromDraft({ ...draft, files: [] }))).toBe(false);
  });
});
