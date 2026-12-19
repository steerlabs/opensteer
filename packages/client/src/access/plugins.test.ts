import {
  allTools,
  readOnlyTools,
  type AgentGrant,
  AgentGrantSchema,
  createId,
} from "@opensteer/core";
import type { AccessView } from "@opensteer/protocol";
import { describe, expect, it, vi } from "vitest";
import { accessRevision } from "./destinations.js";
import { MockAccess } from "../mock/mock-access.js";
import { MockHostClient } from "../mock/mock-host-client.js";
import { connectedAgentsClient } from "../host/connected-agents.js";
import { sameGrant } from "../host/connected-agent-view.js";
import {
  agentAccessUpdate,
  agentAccessView,
  connectionGrant,
  draftFromGrant,
  grantFromDraft,
  pluginAccessRows,
  pluginAccessView,
  previewAccessChange,
  readAgentAccessOptions,
  toolPickerView,
  type AgentAccessOptions,
} from "./index.js";

const mock = new MockAccess(),
  agents = mock.connections(new Date());
const view: AccessView = mock.read(agents);
const mac = view.devices[0]!,
  air = view.devices[1]!;
const plugin = (name: string) => view.plugins.find((p) => p.name === name)!;
const gmail = plugin("Gmail");
describe("Plugin access", () => {
  it("saves a device plugin against the selected device’s revision", () => {
    const calendar = plugin("Calendar");
    const target = pluginAccessView(view, calendar).sources[1]!.target;
    const changed = { ...view, devices: [{ ...air, revision: "42" }, mac] };
    expect(accessRevision(changed, target)).toBe("42");
    expect(accessRevision({ ...view, devices: [mac] }, target)).toBeUndefined();
    expect(accessRevision(changed, pluginAccessView(view, gmail).sources[0]!.target)).toBe(
      gmail.revision,
    );
  });

  it("uses the plugin revision and keeps explicit choices on a published server", () => {
    const installed = { ...plugin("Calendar"), fromDevice: false, revision: "17" };
    const page = pluginAccessView(view, installed);
    const row = page.sources.find(
      (s) => s.target.source.kind === "device" && s.target.source.deviceId === mac.deviceId,
    )!;
    expect(accessRevision({ ...view, plugins: [installed] }, row.target)).toBe("17");
    expect(row.change("ask")).toMatchObject({ rule: "ask" });
    expect(row.change("allow")).toMatchObject({ rule: "allow" });
  });

  it("groups accounts and devices and filters to the source on a device", () => {
    const all = pluginAccessRows(view);
    expect(all).toHaveLength(8);
    expect(all.find((r) => r.title === "Gmail")).toMatchObject({
      detail: "tim@example.com and tim@work.example",
      summary: "Allow",
    });
    expect(all.find((r) => r.title === "Calendar")!.summary).toBe("Varies");
    expect(all.find((r) => r.title === "Slack")!.summary).toBe("Ask first");
    const local = pluginAccessRows(view, mac.deviceId);
    expect(local).toHaveLength(4);
    expect(local[0]).toMatchObject({
      title: "Calendar",
      detail: "All tools",
      summary: "Ask first",
      destination: { source: { deviceId: mac.deviceId } },
    });
    const calendar = pluginAccessView(view, plugin("Calendar"));
    expect(calendar.who.map((row) => row.title)).toEqual(["Your tasks", "Claude Code", "Codex"]);
    expect(calendar.sources[0]!.note).toContain("Asks the first time");
    expect(pluginAccessView(view, plugin("Messages")).sources[0]).toMatchObject({
      summary: "Don’t allow",
      picker: null,
    });
    const off = previewAccessChange(view, {
      kind: "device",
      deviceId: air.deviceId,
      access: "none",
    });
    const row = pluginAccessView(off, off.plugins[0]!).sources[1]!;
    expect(row).toMatchObject({
      decision: "refuse",
      choices: [],
      picker: null,
      link: { destination: { page: "device", deviceId: air.deviceId } },
    });
    expect(
      pluginAccessView(view, plugin("Calendar"), { setupDeviceId: mac.deviceId }),
    ).toMatchObject({ sources: [{ title: mac.name }], who: [] });
  });
  it("reads an installed plugin on two computers with its own heading, revision, and explicit rules", () => {
    const installedServer = {
      pluginId: "plg_notes_search",
      name: "Notes Search",
      icon: null,
      fromDevice: false,
      revision: "7",
      tools: [{ name: "search_notes", title: "Search notes", readOnly: true }],
      sources: [
        {
          name: mac.name,
          source: { kind: "device" as const, deviceId: mac.deviceId },
          grantTarget: { kind: "installed" as const, pluginId: "plg_notes_search" },
          decision: "allow" as const,
          own: null,
          tools: allTools,
          needs: null,
          agents: [],
        },
        {
          name: air.name,
          source: { kind: "device" as const, deviceId: air.deviceId },
          grantTarget: { kind: "installed" as const, pluginId: "plg_notes_search" },
          decision: "ask" as const,
          own: "ask" as const,
          tools: allTools,
          needs: null,
          agents: [],
        },
      ],
    };
    const withServer: AccessView = { ...view, plugins: [...view.plugins, installedServer] };
    const row = pluginAccessRows(withServer).find((r) => r.plugin.pluginId === "plg_notes_search");
    expect(row).toMatchObject({
      title: "Notes Search",
      detail: "Studio Mac and MacBook Air",
      summary: "Varies",
    });
    const page = pluginAccessView(withServer, installedServer);
    expect(page.heading).toBe("Computers");
    expect(page.detail).toBe("Installed by you");
    // Setting a decision equal to the device's preset keeps an explicit rule rather than clearing it.
    expect(page.sources[0]!.change("allow")).toEqual({
      kind: "plugin",
      pluginId: "plg_notes_search",
      source: { kind: "device", deviceId: mac.deviceId },
      rule: "allow",
    });
    // Installed plugin installations check the plugin's revision, not the device's.
    expect(accessRevision(withServer, page.sources[0]!.target)).toBe("7");
    const single = pluginAccessView(withServer, {
      ...installedServer,
      sources: [installedServer.sources[0]!],
    });
    expect(single.heading).toBe("Computer");
  });
  it("marks only permission needs as eligible for OS setup, never update notices", () => {
    const calendar = plugin("Calendar");
    const withNeeds = {
      ...calendar,
      sources: calendar.sources.map((source, index) => ({
        ...source,
        needs:
          index === 0
            ? { kind: "permission" as const, title: "Allow Calendar on Studio Mac", detail: null }
            : index === 1
              ? { kind: "update" as const, title: "Update Opensteer on this Mac", detail: null }
              : { title: "Plugin unavailable", detail: null },
      })),
    };
    const page = pluginAccessView(view, withNeeds);
    expect(page.sources.map((s) => ({ title: s.needs?.title, perm: s.needsPermission }))).toEqual([
      { title: "Allow Calendar on Studio Mac", perm: true },
      { title: "Update Opensteer on this Mac", perm: false },
      { title: "Plugin unavailable", perm: false },
    ]);
  });
  it("keeps the other account and tool choice intact and writes only the field changed", () => {
    const page = pluginAccessView(view, gmail, { connections: agents });
    expect(page.heading).toBe("Accounts");
    expect(page.who.find((r) => r.title === "Claude Code")?.summary).toBe("Not selected");
    const work = page.sources[1]!;
    expect(work.picker!.note).toBe(
      "Agents can look things up, not change them. Includes read-only tools added later.",
    );
    expect(work.change("ask")).not.toHaveProperty("tools");
    const next = previewAccessChange(view, work.change("ask"));
    expect(next.plugins.find((p) => p.name === "Gmail")!.sources).toMatchObject([
      { decision: "allow", tools: allTools },
      { decision: "ask", tools: readOnlyTools },
    ]);
    expect(work.changeTools(allTools)).not.toHaveProperty("rule");
  });
  it("starts a specific list with the covered tools, never adds future names, and handles an unavailable catalog", () => {
    const initial = toolPickerView(gmail, readOnlyTools);
    const scope = initial.choices.find((c) => c.value === "selected")!.scope;
    expect(scope).toEqual({ kind: "selected", names: ["search_mail", "read_mail"] });
    const specific = toolPickerView(
      { ...gmail, tools: [...gmail.tools!, { name: "later", title: "New", readOnly: true }] },
      scope,
    );
    expect(specific.rows.at(-1)?.checked).toBe(false);
    expect(specific.rows[0]!.toggle.names).toEqual(["read_mail"]);
    expect(specific.rows[2]!.toggle.names).toEqual(["search_mail", "read_mail", "write_draft"]);
    expect(specific.note).toBe("Only what you pick. New tools stay off.");
    // Every tool only reads: Read-only would be All tools, and specific tools can still be picked.
    const contacts = toolPickerView(plugin("Contacts"), allTools);
    expect(contacts).toMatchObject({
      summary: "Read-only",
      note: "Contacts only has read-only tools.",
    });
    expect(contacts.choices.map((c) => c.value)).toEqual(["all", "selected"]);
    expect(toolPickerView(plugin("Contacts"), readOnlyTools).scope).toEqual(allTools);
    const picked = contacts.choices.find((c) => c.value === "selected")!.scope;
    expect(picked).toMatchObject({ kind: "selected" });
    expect(toolPickerView(plugin("Contacts"), picked).rows.length).toBeGreaterThan(0);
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
describe("Connected agents", () => {
  const options: AgentAccessOptions = {
    apps: [],
    profiles: [
      {
        title: "Work",
        deviceId: mac.deviceId,
        resource: { kind: "browser-profile", profileId: createId("browserProfile") },
      },
    ],
  };
  const empty = draftFromGrant({ scope: "selected", resources: [], tasks: false });
  it("edits devices independently and never promotes a files choice to a whole device", () => {
    const editor = agentAccessView(view, empty, "approval-required", options);
    const rows = editor.devices[0]!.rows;
    expect(rows.map((r) => r.title)).toEqual([
      "Computer Use",
      "Opensteer’s browser",
      "Work",
      "Files and commands",
    ]);
    expect(grantFromDraft(rows[0]!.set(true))).toMatchObject({
      resources: [{ kind: "device-apps" }],
    });
    expect(grantFromDraft(rows[1]!.set(true))).toMatchObject({
      resources: [{ kind: "guest-browser" }],
    });
    expect(grantFromDraft(rows[2]!.set(true))).toMatchObject({
      resources: [{ kind: "browser-profile" }],
    });
    const files = rows[3]!.set(true);
    expect(grantFromDraft(files)).toEqual({
      scope: "selected",
      tasks: false,
      resources: [],
      files: [mac.deviceId],
    });
    const whole = agentAccessView(
      view,
      { ...files, resources: [{ kind: "device", deviceId: mac.deviceId }] },
      "full-access",
      options,
    );
    expect(whole.devices[0]!.rows.slice(1).every((r) => r.on && r.disabled)).toBe(true);
    expect(whole.devices[0]!.rows[0]!.set(false).files).toEqual([mac.deviceId]);
    expect(whole.mode.label).toBe("Don’t ask");
    expect(whole.mode.note).toContain("It can never do more than you allow.");
    const all = agentAccessView(view, editor.choices[0]!.draft, "approval-required", options);
    expect(all).toMatchObject({ summary: "Everything I’ve allowed", devices: [], plugins: [] });
    expect(all.choices[1]!.draft).toEqual(empty);
  });
  it("reads paused device plugins by stable id and saves through connection.update", async () => {
    const client = new MockHostClient({ latencyMs: 0, accessRulesAvailable: true });
    const roster = connectedAgentsClient(client),
      stop = roster.start();
    try {
      const fresh = await client.getAccess(),
        facts = await readAgentAccessOptions(client);
      await vi.waitFor(() => expect(roster.getSnapshot().connections).toHaveLength(2));
      const claude = roster.getSnapshot().connections!.find((a) => a.label === "Claude Code")!;
      const options = { connections: roster.getSnapshot().connections! };
      const who = (name: string) =>
        pluginAccessView(
          fresh,
          fresh.plugins.find((p) => p.name === name)!,
          options,
        ).who;
      expect(who("GitHub").find((row) => row.title === "Claude Code")?.summary).toBe(
        "Read-only tools",
      );
      expect(who("Calendar").find((row) => row.title === "Claude Code")?.summary).toBe("All tools");
      expect(who("Slack").find((row) => row.title === "Codex")?.summary).toBe(
        "Everything you allow",
      );
      const draft = draftFromGrant(connectionGrant(claude));
      const editor = agentAccessView(fresh, draft, claude.accessMode, facts);
      expect(editor.summary).toBe("1 device, 2 plugins");
      const calendar = editor.plugins.find((p) => p.title === "Calendar")!;
      expect(calendar.sources.map((s) => s.on)).toEqual([true, false, false]);
      const messages = editor.plugins.find((p) => p.title === "Messages")!;
      expect(messages.sources[0]).toMatchObject({
        summary: "You don’t allow it",
        disabled: false,
        link: { destination: { page: "plugin", source: { deviceId: mac.deviceId } } },
      });
      const next = calendar.sources[1]!.set(true);
      expect(agentAccessUpdate(claude, draft)).toEqual({ expectedRevision: 1 });
      const result = await roster.update(claude.id, agentAccessUpdate(claude, next, "full-access"));
      expect(result).toMatchObject({
        kind: "saved",
        connection: { accessMode: "full-access", grantRevision: 2 },
      });
      expect(
        (await client.getAccess()).plugins[0]!.sources[1]!.agents.map((a) => a.name),
      ).toContain("Claude Code");
    } finally {
      stop();
      client.dispose();
    }
  });
  it("marks blocked plugins and unavailable sources, and shows where your limit still applies", () => {
    const slack = plugin("Slack");
    const off = previewAccessChange(view, {
      kind: "plugin",
      pluginId: slack.pluginId,
      source: slack.sources[0]!.source,
      rule: "refuse",
    });
    const editor = agentAccessView(off, empty, "full-access", options);
    expect(editor.plugins.find((p) => p.title === "Slack")).toMatchObject({
      summary: "You don’t allow it",
      link: { destination: { page: "plugin", pluginId: slack.pluginId } },
    });
    expect(editor.plugins[0]!.disabled).toBe(false);
    const draft = editor.plugins.find((p) => p.title === "Gmail")!.set(true);
    const picked = agentAccessView(off, draft, "full-access", options).plugins.find(
      (p) => p.title === "Gmail",
    )!;
    expect(picked.sources.every((s) => s.on)).toBe(true);
    expect(picked.picker?.limit).toBe(
      "You limit the tools for tim@work.example in Plugins. That limit applies here too.",
    );
    const narrowed = picked.sources[0]!.set(false);
    expect(grantFromDraft(narrowed)).toMatchObject({
      resources: [{ accounts: [{ accountId: "acc_work" }] }],
    });
    expect(grantFromDraft(picked.set(false))).toEqual(grantFromDraft(empty));
    expect(grantFromDraft(picked.setTools(readOnlyTools))).toMatchObject({
      resources: [{ access: "read", accounts: [{ access: "read" }, { access: "read" }] }],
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
            { accountId: "acc_work", access: "read", tools: ["read_mail", "write_draft"] },
            { accountId: "acc_personal", access: "read-write" },
          ],
        },
      ],
    });
    const agent = { ...agents[0]!, grant, accessMode: "auto" as const };
    const draft = draftFromGrant(grant);
    const editor = agentAccessView(view, draft, "auto", options);
    expect(editor.mode.label).toBe("Auto");
    expect(editor.mode.choices.map((m) => m.value)).toEqual(["approval-required", "full-access"]);
    expect(editor.mode.note).toContain("asks before direct changes");
    expect(agentAccessUpdate(agent, draft)).toEqual({ expectedRevision: 1 });
    const picked = editor.plugins.find((p) => p.title === "Gmail")!;
    expect(picked.summary).toBe("Varies");
    expect(picked.sources[1]?.picker?.scope).toEqual({ kind: "selected", names: ["read_mail"] });
    expect(picked.sources[1]?.picker?.rows.find((r) => !r.readOnly)?.disabled).toBe(true);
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
              accountId: "acc_personal",
              access: "read-write",
              tools: ["read_mail", "search_mail"],
            },
            { accountId: "acc_work", access: "read", tools: ["search_mail"] },
          ],
        },
      ],
    });
    expect(sameGrant(grant, update.grant!)).toBe(false);
    expect(sameGrant(grant, grantFromDraft({ ...draft, files: [] }))).toBe(false);
  });
});
