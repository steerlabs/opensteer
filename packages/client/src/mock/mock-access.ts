import {
  type AgentGrant,
  type ComputerAppIdentity,
  type DeviceId,
  type ToolScope,
  allTools,
  readOnlyTools,
  pluginGrantResource,
  RequestSchema,
  commandRequestAnswers,
  agentGrantAccess,
} from "@opensteer/core";
import {
  accessChangeTarget,
  accessTargetKey,
  AccessViewSchema,
  machineAccessShareIssues,
  type AccessDeviceView,
  type AccessSetCommand,
  type AccessSetResult,
  type AccessPluginSourceView,
  type AccessPluginView,
  type AccessView,
  type AgentConnection,
  type AccessTarget,
} from "@opensteer/protocol";
import { DeviceIntegrationConnectionSummarySchema } from "@opensteer/integration-core";
import { previewAccessChange } from "../access/setup.js";
import { accessRevision } from "../access/destinations.js";
import { appRow } from "../access/computer-use.js";
import { pluginSourceTarget } from "../access/plugins.js";
import { accessCopy as words } from "../access/copy.js";
import { mockIphoneScreenDeviceId as phone } from "./mock-screen-devices.js";
import { mockCoveringDevices, mockAccessConnections } from "./mock-connected-agents.js";

const { macMini: studio, macBook: air } = mockCoveringDevices;
const macPlugins = ["apple-calendar", "apple-contacts", "apple-messages", "apple-reminders"];
const slack = { bundleId: "com.tinyspeck.slackmacgap", displayName: "Slack", teamId: "BQR82RBBHL" };
const messages = { bundleId: "com.apple.MobileSMS", displayName: "Messages", teamId: null };
export const mockAccessApps: ComputerAppIdentity[] = [
  slack,
  messages,
  ..."1Password,Activity Monitor,App Store,Arc,Automator,Books,Calculator,ChatGPT,Claude,Cursor,Contacts,Dictionary,Docker,FaceTime,Figma,Final Cut Pro,Find My,GarageBand,Ghostty,Google Chrome,Home,iMovie,Keynote,Linear,Logic Pro,Loom,Maps,Microsoft Excel,Microsoft Outlook,Microsoft Teams,Microsoft Word,Music,News,Notion,Passwords,Photos,Podcasts,QuickTime Player,Screen Sharing,Shortcuts,Spotify,Terminal,TextEdit,Things,TV,Voice Memos,WhatsApp,Xcode,Zoom,Adobe Acrobat,Adobe Illustrator,Adobe Lightroom,Adobe Photoshop,AirPort Utility,Android Studio,Audio MIDI Setup,Blender,Chess,Clock,ColorSync Utility,Console,Digital Color Meter,Discord,Disk Utility,Dropbox,Firefox,Font Book,Freeform,Goodnotes,Google Drive,Grapher,HandBrake,Image Capture,IntelliJ IDEA,Kindle,Microsoft Edge,Migration Assistant,Obsidian,OneDrive,Opera,Orion,Photo Booth,Pixelmator Pro,Postman,Raycast,Reader,Rectangle,Script Editor,Signal,Sketch,Stocks,Sublime Text,Telegram,Time Machine,Trello,Visual Studio Code,VLC,Weather,Webex,WireGuard,Zed"
    .split(",")
    .map((displayName) => ({
      displayName,
      bundleId: "com.example." + displayName.replaceAll(" ", "").toLowerCase(),
      teamId: null,
    })),
];

const keynote = mockAccessApps.find((app) => app.displayName === "Keynote")!;

function device(deviceId: DeviceId, name: string): AccessDeviceView {
  const main = deviceId === studio;
  const mac = deviceId !== phone;
  return {
    deviceId,
    name,
    main,
    access: "allow",
    platform: mac ? "macos" : "ios",
    revision: "1",
    changed: main ? 4 : 0,
    apps: mac
      ? {
          rule: "allow",
          own: null,
          canAllowAll: true,
          set: main
            ? [
                { app: slack, rule: "ask" },
                { app: messages, rule: "refuse" },
              ]
            : [],
        }
      : null,
    screen: mac ? null : { decision: "ask", own: null },
    files: mac ? { alwaysOn: main, folders: [], runTasks: main, rule: "allow", own: null } : null,
    needs:
      deviceId === air
        ? { title: "Finish Computer Use setup", detail: "Needs Accessibility on MacBook Air" }
        : null,
    agents: [],
    plugins: mac
      ? macPlugins
      : ["apple-calendar", "apple-contacts", "apple-reminders", "iphone-photos"],
  };
}
function account(
  accountId: string,
  name: string,
  tools: ToolScope = allTools,
  decision: "allow" | "ask" = "allow",
): AccessPluginSourceView {
  return {
    name,
    source: { kind: "account", accountId },
    grantTarget: null,
    tools,
    decision,
    own: decision,
    needs: null,
    agents: [],
  };
}
/** Plugins a person and their agents add over time: enough for a long list, and some long names. */
const addedPlugins =
  "Apartment Hunt · Brooklyn,Book Club,Budget 2026,Field Notes,Garden Planner,Home Inventory,Invoice Tracker,Language Cards,Living Room TV,Marathon Training Log,Meal Plan,Northwind Quarterly Review & Renewals Package,Paper Reading List,Parts & Machinery Price Aggregator,Photo Contact Sheet,Reading Room,Recipe Box,Support Queue,Travel Desk,Weather Wall,Website Preview · Draft 19".split(
    ",",
  );

function seed(manyPlugins: boolean): AccessView {
  const devices = [
    device(studio, "Studio Mac"),
    device(air, "MacBook Air"),
    device(phone, "Tim’s iPhone"),
  ];
  function plugin(
    pluginId: string,
    name: string,
    read: string[],
    write: string[],
    accounts?: AccessPluginSourceView[],
  ): AccessPluginView {
    const sources =
      accounts?.map((item) => ({
        ...item,
        grantTarget: { kind: "installed" as const, pluginId },
      })) ??
      devices
        .filter((d) => d.plugins.includes(pluginId))
        .map((d): AccessPluginSourceView => {
          const own =
            d.main && pluginId === "apple-calendar"
              ? "ask"
              : d.main && pluginId === "apple-messages"
                ? "refuse"
                : null;
          return {
            name: d.name,
            source: { kind: "device", deviceId: d.deviceId },
            grantTarget: {
              kind: "device-account",
              integrationConnectionId: "con_" + crypto.randomUUID(),
            },
            decision: own ?? "allow",
            own,
            agents: [],
            tools: allTools,
            needs: null,
          };
        });
    return {
      pluginId,
      name,
      sources,
      revision: "1",
      fromDevice: !accounts,
      icon: null,
      tools: [...read, ...write].map((title) => ({
        title,
        name: title.toLowerCase().replaceAll(" ", "_"),
        readOnly: read.includes(title),
      })),
    };
  }
  return {
    devices,
    plugins: [
      plugin(
        "apple-calendar",
        "Calendar",
        ["List calendars", "Find events"],
        ["Create event", "Change event", "Delete event"],
      ),
      plugin("apple-contacts", "Contacts", ["Find people"], []),
      plugin(
        "apple-messages",
        "Messages",
        ["Search messages", "Export attachment"],
        ["Send message"],
      ),
      plugin(
        "apple-reminders",
        "Reminders",
        ["List reminders"],
        ["Create reminder", "Change reminder", "Delete reminder"],
      ),
      plugin("iphone-photos", "Photos", ["Find photos", "Export photo"], []),
      plugin(
        "plg_gmail",
        "Gmail",
        ["Search mail", "Read mail"],
        ["Write draft", "Send mail", "Archive mail"],
        [
          account("acc_personal", "tim@example.com"),
          account("acc_work", "tim@work.example", readOnlyTools),
        ],
      ),
      plugin(
        "plg_github",
        "GitHub",
        ["Read repositories", "Read issues"],
        ["Comment", "Open pull request", "Merge pull request"],
        [account("acc_tim", "tim")],
      ),
      plugin(
        "plg_slack",
        "Slack",
        ["Search messages", "Read channel"],
        ["Send message"],
        [account("acc_acme", "Acme team", allTools, "ask")],
      ),
      ...(manyPlugins ? addedPlugins : []).map((name): AccessPluginView => {
        const pluginId = "plg_" + name.toLowerCase().replace(/[^a-z0-9]+/gu, "_");
        return {
          pluginId,
          name,
          icon: null,
          fromDevice: false,
          revision: "1",
          tools: [{ name: "open", title: "Open", readOnly: true }],
          sources: [
            {
              name: "MacBook Air",
              source: { kind: "device", deviceId: air },
              grantTarget: { kind: "installed", pluginId },
              decision: "allow",
              own: null,
              tools: allTools,
              needs: null,
              agents: [],
            },
          ],
        };
      }),
    ],
  };
}

function decision(view: AccessView, target: AccessTarget) {
  if (target.kind === "plugin") {
    const plugin = view.plugins.find((p) => p.pluginId === target.pluginId);
    return plugin?.sources.find(
      (s) => accessTargetKey(pluginSourceTarget(plugin, s)) === accessTargetKey(target),
    )?.decision;
  }
  const device = view.devices.find((d) => d.deviceId === target.deviceId);
  if (!device) return;
  switch (target.kind) {
    case "device":
      return device.access === "none" ? "refuse" : device.access;
    case "app":
      return device.apps ? appRow(device, target.app).decision : undefined;
    case "screen":
      return device.screen?.decision;
    default:
      return device[target.kind]?.rule;
  }
}

function hasDevice(grant: AgentGrant, id: string) {
  return (
    grant.scope === "everything" ||
    grant.files?.includes(id) ||
    grant.resources.some((r) => "deviceId" in r && r.deviceId === id)
  );
}

export class MockAccess {
  #view: AccessView;
  readonly #ids = new Map<string, string>();
  constructor(options: { manyPlugins?: boolean } = {}) {
    this.#view = seed(options.manyPlugins === true);
    for (const plugin of this.#view.plugins)
      for (const item of plugin.sources)
        if (item.grantTarget?.kind === "device-account")
          this.#ids.set(
            accessTargetKey(pluginSourceTarget(plugin, item)),
            item.grantTarget.integrationConnectionId,
          );
  }
  addMac(id: DeviceId, name: string) {
    const mac = device(id, name);
    mac.access = "none";
    this.#view.devices.push(mac);
    for (const plugin of this.#view.plugins) {
      if (!mac.plugins.includes(plugin.pluginId)) continue;
      const integrationConnectionId = "con_" + crypto.randomUUID();
      const item: AccessPluginSourceView = {
        source: { kind: "device", deviceId: id },
        name,
        grantTarget: { kind: "device-account", integrationConnectionId },
        decision: "refuse",
        own: null,
        tools: allTools,
        needs: null,
        agents: [],
      };
      plugin.sources.push(item);
      this.#ids.set(accessTargetKey(pluginSourceTarget(plugin, item)), integrationConnectionId);
    }
    this.#view = previewAccessChange(this.#view, { kind: "device", deviceId: id, access: "none" });
  }
  deviceName(id: string) {
    return this.#view.devices.find((d) => d.deviceId === id)?.name;
  }
  connections(now: Date) {
    const target = {
      kind: "plugin",
      pluginId: "apple-calendar",
      source: { kind: "device", deviceId: studio },
    } as const;
    return mockAccessConnections(now, this.#ids.get(accessTargetKey(target))!);
  }
  dashboard() {
    return this.#view.plugins.flatMap((plugin) =>
      plugin.sources.flatMap((item) => {
        if (item.source.kind !== "device") return [];
        const deviceId = item.source.deviceId;
        return [
          DeviceIntegrationConnectionSummarySchema.parse({
            id: this.#ids.get(accessTargetKey(pluginSourceTarget(plugin, item))),
            accountIdentifier: null,
            computer: {
              deviceId,
              access: item.tools.kind === "readOnly" ? "read" : "read-write",
              app: null,
              blockedAt: null,
              policyRevision: null,
            },
            connectionMethod: "computer",
            createdAt: "2026-10-11T09:00:00.000Z",
            definitionId: plugin.pluginId,
            displayName: plugin.name + " on " + item.name,
            externalIdentityId: null,
            externalTenantId: null,
            provider: plugin.pluginId,
            status: item.decision === "allow" ? "connected" : "paused",
            statusDetail: null,
            statusReason: null,
            updatedAt: "2026-10-11T09:00:00.000Z",
          }),
        ];
      }),
    );
  }
  read(connections: AgentConnection[]) {
    const agents = (includes: (grant: AgentGrant) => boolean) =>
      connections.flatMap((agent) =>
        agent.grant && includes(agent.grant) && !agent.revokedAt
          ? [
              {
                connectionId: agent.id,
                name: agent.label,
                everything: agent.grant.scope === "everything",
              },
            ]
          : [],
      );
    return {
      devices: this.#view.devices.map((d) => ({
        ...d,
        agents: agents((grant) => hasDevice(grant, d.deviceId)),
      })),
      plugins: this.#view.plugins.map((plugin) => ({
        ...plugin,
        sources: plugin.sources.map((item) => ({
          ...item,
          agents: agents((grant) => {
            const source = item.source;
            if (grant.scope === "everything") return true;
            if (source.kind === "device") {
              const integrationConnectionId = this.#ids.get(
                accessTargetKey(pluginSourceTarget(plugin, item)),
              )!;
              return (
                grant.resources.some(
                  (r) => r.kind === "device" && r.deviceId === source.deviceId,
                ) ||
                !!agentGrantAccess(grant, {
                  kind: "plugin",
                  target: { kind: "device-account", integrationConnectionId },
                })
              );
            }
            const held = pluginGrantResource(grant, {
              kind: "installed",
              pluginId: plugin.pluginId,
            });
            return (
              !!held &&
              (source.kind !== "account" ||
                !held.accounts ||
                held.accounts.some((a) => a.accountId === source.accountId))
            );
          }),
        })),
      })),
    };
  }
  decision(target: AccessTarget) {
    return decision(this.#view, target);
  }
  set({
    change,
    expectedRevision,
  }: Pick<AccessSetCommand, "change" | "expectedRevision">): AccessSetResult {
    const target = accessChangeTarget(change);
    const revision = accessRevision(this.#view, target);
    if (!revision || !this.decision(target)) throw new Error("This setting isn’t available.");
    if (expectedRevision !== undefined && revision !== expectedRevision)
      return { type: "access.set", outcome: "conflict", revision: null, decision: null };
    const deviceId =
      change.kind === "plugin"
        ? change.source.kind === "device"
          ? change.source.deviceId
          : null
        : change.deviceId;
    const device = this.#view.devices.find((d) => d.deviceId === deviceId);
    if (
      (change.kind === "device" && device?.main && change.access === "none") ||
      (change.kind === "files" &&
        (device?.files?.alwaysOn || machineAccessShareIssues(change.folders ?? []).length)) ||
      (change.kind === "apps" && change.rule === "allow" && !device?.apps?.canAllowAll)
    )
      throw new Error("You can’t choose that on this device.");
    const updated = previewAccessChange(this.#view, change);
    const installedPlugin =
      change.kind === "plugin" &&
      !this.#view.plugins.find((p) => p.pluginId === change.pluginId)?.fromDevice;
    for (const d of updated.devices)
      if (!installedPlugin && d.deviceId === deviceId) d.revision = String(Number(d.revision) + 1);
    for (const p of updated.plugins)
      if (
        (installedPlugin || !deviceId) &&
        change.kind === "plugin" &&
        p.pluginId === change.pluginId
      )
        p.revision = String(Number(p.revision) + 1);
    this.#view = AccessViewSchema.parse(updated);
    return {
      type: "access.set",
      outcome: "saved",
      decision: this.decision(target)!,
      revision: accessRevision(updated, target)!,
    };
  }
}

export const accessTask = {
  title: "Update launch slides",
  target: { kind: "app", deviceId: air, app: keynote } as const,
  threadId: "thr_00000000-0000-4000-8000-000000000008",
  runId: "run_00000000-0000-4000-8000-000000000008",
  refusal: {
    target: {
      kind: "plugin",
      pluginId: "apple-messages",
      source: { kind: "device", deviceId: studio },
    },
    because: "rule",
  } as const,
};

export function mockAccessRequest(claude: AgentConnection, now: Date, task = false) {
  const target: AccessTarget = task
    ? accessTask.target
    : {
        kind: "plugin",
        pluginId: "apple-calendar",
        source: { kind: "device", deviceId: studio },
      };
  const title = task
    ? words.requestTitle(words.thisTask, words.at("Keynote", "MacBook Air"))
    : words.requestTitle(claude.label, words.at("Calendar", "Studio Mac"));
  const why = task
    ? "I need Keynote to change the date on the title slide."
    : "It needs Calendar to look at Thursday’s events.";
  const alsoCovers = task ? ["Codex"] : [words.yourTasks, "Codex"];
  const note = words.requestNote(alsoCovers);
  return RequestSchema.parse({
    callId: task ? "command:keynote" : "command:calendar",
    createdAt: now.toISOString(),
    id: task
      ? "req_00000000-0000-4000-8000-000000000081"
      : "req_00000000-0000-4000-8000-000000000082",
    kind: "person.question",
    mode: "durable",
    cancellationReason: null,
    originatingOccurrenceId: null,
    originatingConnectionId: task ? null : claude.id,
    originatingRunId: task ? accessTask.runId : null,
    originatingThreadId: task ? accessTask.threadId : null,
    payload: { kind: "person.question" },
    presentation: {
      kind: "form",
      title,
      detail: note,
      detailFormat: "plain",
      fields: [
        {
          id: commandRequestAnswers.field,
          prompt: title,
          choices: [{ label: words.notNow, value: commandRequestAnswers.decline }],
          custom: false,
          multiSelect: false,
          secret: false,
        },
      ],
    },
    command: {
      type: "access.set",
      family: "devices",
      face: "approve",
      summary: title,
      sentence: title,
      gives: note,
      alsoCovers,
      command: { type: "access.set", change: { ...target, rule: "allow" } },
      secretPaths: [],
      governs: { kind: "access", id: accessTargetKey(target) },
      askKey: "0".repeat(64),
      argumentsDigest: "1".repeat(64),
      proposer: task
        ? { kind: "run", name: "Codex", key: accessTask.threadId, taskTitle: accessTask.title }
        : {
            kind: "connection",
            name: claude.label,
            key: "connection:" + claude.id,
            connectionId: claude.id,
            taskTitle: null,
            grantRevision: 1,
          },
      agentReason: why,
      editor: null,
    },
    requestedBy: claude.userId,
    requiredActor: "requester",
    resolvedAt: null,
    resolvedBy: null,
    response: null,
    status: "pending",
  });
}
