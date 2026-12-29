import { machineSelfRunnerId } from "../host/device-projection.js";
import {
  agentGrantAccess,
  allTools,
  commandRequestAnswers,
  deviceFeaturePermission,
  RequestSchema,
  type AgentGrant,
  type ComputerAppIdentity,
  type DeviceFeature,
  type Request,
} from "@opensteer/core";
import {
  accessChangeTarget,
  accessTargetKey,
  AccessViewSchema,
  machineAccessShareIssues,
  type AccessChange,
  type AccessDeviceView,
  type AccessSetCommand,
  type AccessSetResult,
  type AccessTarget,
  type AccessView,
  type AgentConnection,
  type MachineSummary,
} from "@opensteer/protocol";
import { commandReviewFields, quotedName } from "@opensteer/protocol/command-review";
import { appRow } from "../access/computer-use.js";
import { accessCopy as words } from "../access/copy.js";
import { pluginSourceTarget } from "../access/plugins.js";
import { previewAccessChange } from "../access/setup.js";
import { mockMacBookDeviceId } from "./mock-device-ids.js";
import { mockDeviceMachine } from "./mock-device-machine.js";
import type { MockPlugins } from "./mock-plugins.js";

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

/** What agents can do with each thing a phone has of its own. A screen is used whole. */
const offers: Readonly<Record<DeviceFeature, readonly (readonly [string, "read" | "write"])[]>> = {
  screen: [],
  photos: [
    ["List photos", "read"],
    ["List albums", "read"],
  ],
  location: [["Current location", "read"]],
  calendar: [
    ["List calendars", "read"],
    ["List events", "read"],
    ["Create event", "write"],
    ["Update event", "write"],
    ["Delete event", "write"],
  ],
  contacts: [["Search contacts", "read"]],
  reminders: [
    ["List reminders", "read"],
    ["Create reminder", "write"],
    ["Update reminder", "write"],
    ["Delete reminder", "write"],
  ],
};

/** A device's rules before the person changes one, from what its row in the list says. */
function firstRules(machine: MachineSummary): AccessDeviceView {
  const main = machine.kind === "home";
  const platform = machine.device?.platform ?? "macos";
  const phone = platform === "ios" || platform === "android" || Boolean(machine.phoneDisplay);
  const policy = machine.access?.policy;
  const screen = machine.phoneDisplay?.control.reason?.kind;
  const features: DeviceFeature[] = [
    ...(machine.phoneDisplay ? (["screen"] as const) : []),
    ...(platform === "ios" && machine.selfRunnerId
      ? (["photos", "location", "calendar", "contacts", "reminders"] as const)
      : []),
  ];
  const device: AccessDeviceView = {
    deviceId: machine.id as AccessDeviceView["deviceId"],
    name: machine.name,
    platform,
    main,
    revision: "1",
    access: !main && policy?.use === false ? "none" : (machine.access?.preset ?? "allow"),
    changed: 0,
    apps:
      phone || (main && platform !== "macos" && !machine.computerUse)
        ? null
        : { rule: "allow", own: null, canAllowAll: platform === "macos", set: [] },
    files: phone
      ? null
      : {
          rule: "allow",
          own: null,
          alwaysOn: main,
          folders: [],
          runTasks: main || policy?.agents !== false,
        },
    features: features.map((kind) => ({
      kind,
      decision: "ask",
      own: null,
      tools: allTools,
      offers: offers[kind].map(([title, effect]) => ({
        title,
        name: title.toLowerCase().replaceAll(" ", "_"),
        readOnly: effect === "read",
      })),
      system: null,
    })),
    agents: [],
  };
  const { deviceId } = device;
  const changes: AccessChange[] = [{ kind: "device", deviceId, access: device.access }];
  if (!phone && policy?.apps === false) changes.push({ kind: "apps", deviceId, rule: "refuse" });
  if (!phone && !main && policy) {
    if (policy.reach === "nobody") changes.push({ kind: "files", deviceId, rule: "refuse" });
    else if (policy.shares.length)
      changes.push({ kind: "files", deviceId, rule: "selected", folders: policy.shares });
  }
  if (screen !== "approval-required" && screen !== "setup-required" && features.includes("screen"))
    changes.push({
      kind: "screen",
      deviceId,
      rule: screen === "access-off" && policy?.use !== false ? "refuse" : "allow",
    });
  return changes.reduce(previewAccessChange, { devices: [device], plugins: [] }).devices[0]!;
}

/** Whether a grant names something on a device. */
function reachesDevice(grant: AgentGrant, id: string) {
  return (
    grant.scope === "everything" ||
    grant.files?.includes(id) ||
    grant.resources.some((resource) => "deviceId" in resource && resource.deviceId === id)
  );
}

/** What the preview's person lets agents use, resolved by core as the Home resolves it. */
export class MockAccess {
  readonly #machines: () => readonly MachineSummary[];
  readonly #plugins: Pick<MockPlugins, "accessViews" | "resetDevice" | "rule" | "setAccess">;
  readonly #saved: (device: AccessDeviceView) => void;
  readonly #devices = new Map<string, AccessDeviceView>();

  constructor(input: {
    readonly machines: () => readonly MachineSummary[];
    readonly plugins: Pick<MockPlugins, "accessViews" | "resetDevice" | "rule" | "setAccess">;
    /** Writes a device's rules onto its row in the list, which has their revision. */
    readonly saved: (device: AccessDeviceView) => void;
  }) {
    this.#machines = input.machines;
    this.#plugins = input.plugins;
    this.#saved = input.saved;
  }

  /** The rules of a device in the list; undefined for one that has none, as a service. */
  device(deviceId: string): AccessDeviceView | undefined {
    const listed = this.#machines().find(({ id }) => id === deviceId);
    if (!listed || listed.status === "pending" || !listed.access) return undefined;
    if (listed.ownership !== "mine" && listed.kind !== "home") return undefined;
    const machine = mockDeviceMachine(listed);
    let rules = this.#devices.get(deviceId);
    const first = firstRules(machine);
    // A phone can gain its app or its screen after its rules were first made.
    if (!rules || rules.features.length !== first.features.length) {
      const kept = new Map(rules?.features.map((feature) => [feature.kind, feature]));
      rules = {
        ...(rules ?? first),
        features: first.features.map((feature) => kept.get(feature.kind) ?? feature),
      };
      this.#devices.set(deviceId, rules);
    }
    return {
      ...rules,
      name: machine.name,
      revision: String(listed.access.revision),
      features: rules.features.map((feature) => {
        const permission = deviceFeaturePermission[feature.kind];
        return {
          ...feature,
          system: permission && (machine.facts?.permissions[permission] ?? "granted"),
        };
      }),
    };
  }

  /** A device that is gone or starts again: its rules are read from its row the next time. */
  forget(deviceId: string): void {
    this.#devices.delete(deviceId);
  }

  /** The apps agents can use on a computer without asking, as the person chose them. */
  allowApps(deviceId: string, apps: readonly ComputerAppIdentity[]): void {
    const device = this.device(deviceId);
    if (!device) return;
    const view = apps.reduce(
      (prior, app) =>
        previewAccessChange(prior, { kind: "app", deviceId: device.deviceId, app, rule: "allow" }),
      { devices: [device], plugins: [] } as AccessView,
    );
    this.#devices.set(deviceId, view.devices[0]!);
  }

  /** `profiles`: the browsers, each with the Runner it lives on, for who can reach which. */
  read(
    connections: readonly AgentConnection[],
    profiles: readonly {
      readonly id: string;
      readonly homeRunnerId: string | null;
      readonly madeFor?: string | undefined;
      readonly keptFromAgents?: boolean | undefined;
    }[] = [],
  ): AccessView {
    const machines = this.#machines();
    const shut = (id: string | undefined) =>
      id !== undefined && !this.device(id)?.main && this.device(id)?.access === "none";
    type Reaches = (grant: AgentGrant, connectionId: string) => boolean;
    const agents = (reaches: Reaches) =>
      connections.flatMap((agent) =>
        agent.grant && reaches(agent.grant, agent.id) && !agent.revokedAt
          ? [
              {
                connectionId: agent.id,
                name: agent.label,
                everything: agent.grant.scope === "everything",
              },
            ]
          : [],
      );
    const reached = (id: string | undefined, reaches: Reaches) => ({
      tasks: !shut(id),
      agents: shut(id)
        ? []
        : agents(reaches).filter(
            ({ connectionId }) => !connections.find(({ id }) => id === connectionId)?.stoppedAt,
          ),
    });
    return AccessViewSchema.parse({
      reach: {
        localBrowserConsent: true,
        browserOnUpdate: true,
        separateAgentBrowsers: true,
        devices: machines.map(({ id }) => ({
          deviceId: id,
          ...reached(id, (grant) => reachesDevice(grant, id)),
        })),
        browsers: profiles.map(({ id: profileId, homeRunnerId, madeFor, keptFromAgents }) => {
          const device = machines.find(
            (machine) => homeRunnerId !== null && machineSelfRunnerId(machine) === homeRunnerId,
          )?.id;
          return {
            profileId,
            ...reached(device, (grant, connectionId) => {
              const included = !keptFromAgents && (!madeFor || madeFor === connectionId);
              if (grant.scope === "everything") return included;
              return (
                agentGrantAccess(grant, { kind: "browser-profile", profileId }) !== null ||
                (included &&
                  grant.resources.some(
                    (held) => held.kind === "device" && held.deviceId === device,
                  ))
              );
            }),
          };
        }),
      },
      devices: this.#machines().flatMap(({ id }) => {
        const device = this.device(id);
        return device ? [{ ...device, agents: agents((grant) => reachesDevice(grant, id)) }] : [];
      }),
      plugins: this.#plugins.accessViews().map((plugin) => ({
        ...plugin,
        sources: plugin.sources.map((item) => {
          const { source } = item;
          const deviceId = source.kind === "device" ? source.deviceId : undefined;
          return {
            ...item,
            agents: agents(
              (grant) =>
                (deviceId !== undefined &&
                  grant.scope === "selected" &&
                  grant.resources.some((r) => r.kind === "device" && r.deviceId === deviceId)) ||
                agentGrantAccess(grant, {
                  kind: "plugin",
                  target: {
                    kind: "installed",
                    pluginId: plugin.pluginId,
                    ...(deviceId ? { deviceId } : {}),
                  },
                }) !== null,
            ),
          };
        }),
      })),
    });
  }

  decision(target: AccessTarget): AccessSetResult["decision"] {
    if (target.kind === "plugin") {
      const plugin = this.#plugins.accessViews().find((p) => p.pluginId === target.pluginId);
      if (!plugin) return null;
      if (target.source.kind === "plugin") return this.#plugins.rule(target.pluginId).decision;
      return (
        plugin.sources.find(
          (s) => accessTargetKey(pluginSourceTarget(plugin, s)) === accessTargetKey(target),
        )?.decision ?? null
      );
    }
    const device = this.device(target.deviceId);
    if (!device) return null;
    switch (target.kind) {
      case "device":
        return device.access === "none" ? "refuse" : device.access;
      case "app":
        return device.apps ? appRow(device, target.app).decision : null;
      case "apps":
      case "files":
        return device[target.kind]?.rule ?? null;
      default:
        return device.features.find(({ kind }) => kind === target.kind)?.decision ?? null;
    }
  }

  #revision(target: AccessTarget): string | undefined {
    return target.kind === "plugin"
      ? this.#plugins.accessViews().find((p) => p.pluginId === target.pluginId)?.revision
      : this.device(target.deviceId)?.revision;
  }

  set({
    change,
    expectedRevision,
  }: Pick<AccessSetCommand, "change" | "expectedRevision">): AccessSetResult {
    const target = accessChangeTarget(change);
    const revision = this.#revision(target);
    if (!revision || !this.decision(target)) throw new Error("This setting isn’t available.");
    if (expectedRevision !== undefined && revision !== expectedRevision)
      return { type: "access.set", outcome: "conflict", revision: null, decision: null };
    if (change.kind === "plugin") this.#plugins.setAccess(change);
    else {
      const device = this.device(change.deviceId)!;
      if (
        (change.kind === "device" && device.main && change.access === "none") ||
        (change.kind === "files" &&
          (device.files?.alwaysOn || machineAccessShareIssues(change.folders ?? []).length)) ||
        (change.kind === "apps" && change.rule === "allow" && !device.apps?.canAllowAll)
      )
        throw new Error("You can’t choose that on this device.");
      const next = previewAccessChange({ devices: [device], plugins: [] }, change).devices[0]!;
      this.#devices.set(change.deviceId, next);
      this.#saved(next);
      if (change.kind === "device" && change.reset) this.#plugins.resetDevice(change.deviceId);
    }
    return {
      type: "access.set",
      outcome: "saved",
      decision: this.decision(target),
      revision: this.#revision(target)!,
    };
  }
}

export const accessTask = {
  title: "Update launch slides",
  target: { kind: "app", deviceId: mockMacBookDeviceId, app: keynote } as const,
  threadId: "thr_00000000-0000-4000-8000-000000000008",
  runId: "run_00000000-0000-4000-8000-000000000008",
  refusal: {
    target: {
      kind: "plugin",
      pluginId: "plg_apple_messages",
      source: { kind: "device", deviceId: mockMacBookDeviceId },
    },
    because: "rule",
  } as const,
};

/** An app as the Home's question names it, with what tells it from another of that name. */
export const appInWords = ({ bundleId, displayName, teamId }: ComputerAppIdentity) =>
  `“${displayName}” (${bundleId}, ${teamId ? `team ${teamId}` : "no team ID"})`;

/** An agent asking for one rule to be Allow, from a task or as a connected agent. */
export function mockRuleRequest(input: {
  readonly id: string;
  readonly at: string;
  readonly target: AccessTarget;
  /** "“Numbers” on “Mac mini”", as the question names it. */
  readonly what: string;
  readonly why: string;
  /** Who else the rule would let use it. */
  readonly alsoCovers: readonly string[];
  /** What it would change beside the thing itself. */
  readonly changes?: readonly string[];
  readonly requestedBy: Request["requestedBy"];
  readonly from:
    | { readonly connection: Pick<AgentConnection, "id" | "label"> }
    | { readonly threadId: string; readonly runId: string; readonly title: string };
}) {
  const { target } = input;
  const connection = "connection" in input.from ? input.from.connection : null;
  const task = "threadId" in input.from ? input.from : null;
  const title = `Let ${connection ? quotedName(connection.label) : words.thisTask} use ${input.what}`;
  const command = { type: "access.set", change: { ...target, rule: "allow" } };
  const note = words.requestNote(input.alsoCovers);
  return RequestSchema.parse({
    callId: `command:${input.id}`,
    createdAt: input.at,
    id: input.id,
    kind: "person.question",
    mode: "durable",
    cancellationReason: null,
    originatingOccurrenceId: null,
    originatingConnectionId: connection?.id ?? null,
    originatingRunId: task?.runId ?? null,
    originatingThreadId: task?.threadId ?? null,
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
      gives: null,
      alsoCovers: input.alsoCovers,
      fromCall: true,
      words: {
        lines: input.changes
          ? ["This would change too", ...input.changes.map((change) => `• ${change}`)]
          : [],
        paths: commandReviewFields(command).map(({ path }) => path),
      },
      command,
      secretPaths: [],
      governs: { kind: "access", id: accessTargetKey(target) },
      askKey: "0".repeat(64),
      argumentsDigest: "1".repeat(64),
      proposer: connection
        ? {
            kind: "connection",
            name: connection.label,
            key: "connection:" + connection.id,
            connectionId: connection.id,
            taskTitle: null,
            grantRevision: 1,
          }
        : { kind: "run", name: "Codex", key: task!.threadId, taskTitle: task!.title },
      agentReason: input.why,
      editor: null,
    },
    requestedBy: input.requestedBy,
    requiredActor: "requester",
    resolvedAt: null,
    resolvedBy: null,
    response: null,
    status: "pending",
  });
}

/** The question whose answer changes something else too: files, and so tasks. */
export const mockFilesRequest = (claude: AgentConnection, now: Date) =>
  mockRuleRequest({
    id: "req_00000000-0000-4000-8000-000000000083",
    at: now.toISOString(),
    target: { kind: "files", deviceId: mockMacBookDeviceId },
    what: words.at(words.filesRequest, "“Alex's MacBook Pro”"),
    why: "I need the slides in your Documents folder.",
    alsoCovers: ["“Codex”"],
    changes: ["Running tasks on “Alex's MacBook Pro” would be allowed without asking"],
    requestedBy: claude.userId,
    from: accessTask,
  });

/** One for a whole plugin that has accounts, and so no row of its own in the settings. */
export const mockWholePluginRequest = (claude: AgentConnection, now: Date) =>
  mockRuleRequest({
    id: "req_00000000-0000-4000-8000-000000000084",
    at: now.toISOString(),
    target: { kind: "plugin", pluginId: "plg_gmail", source: { kind: "plugin" } },
    what: "“Gmail”",
    why: "I need the mail about the launch.",
    alsoCovers: ["“Codex”"],
    requestedBy: claude.userId,
    from: accessTask,
  });

/** What the two agents of `mockAccessConnections` ask for: one itself, one from a task. */
export function mockAccessRequests(claude: AgentConnection, now: Date) {
  const at = now.toISOString();
  const requestedBy = claude.userId;
  return [
    mockRuleRequest({
      id: "req_00000000-0000-4000-8000-000000000082",
      at,
      target: {
        kind: "plugin",
        pluginId: "plg_apple_calendar",
        source: { kind: "device", deviceId: mockMacBookDeviceId },
      },
      what: words.at("“Calendar”", "“Alex's MacBook Pro”"),
      why: "It needs Calendar to look at Thursday’s events.",
      alsoCovers: [words.yourTasks, "“Codex”"],
      requestedBy,
      from: { connection: claude },
    }),
    mockRuleRequest({
      id: "req_00000000-0000-4000-8000-000000000081",
      at,
      target: accessTask.target,
      what: words.at(appInWords(keynote), "“Alex's MacBook Pro”"),
      why: "I need Keynote to change the date on the title slide.",
      alsoCovers: ["“Codex”"],
      requestedBy,
      from: accessTask,
    }),
  ];
}
