import type { AccessDecision, DeviceReachRule } from "@opensteer/core";
import type { AccessDeviceView } from "@opensteer/protocol";

export function accessList(items: readonly string[]) {
  return items.length < 2 ? items.join("") : items.slice(0, -1).join(", ") + " and " + items.at(-1);
}
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const ask = "Asks the first time an agent needs it, then remembers your answer.";
const refuse = "Don’t allow";
const askFirst = "Ask first";
const preset = { allow: "Full access", ask: askFirst, none: "No access" };
const rule = { allow: "Allow", ask: askFirst, refuse };
const apps = {
  allow: ["Allow all apps", "Includes apps you install later."],
  ask: [askFirst, "Asks the first time an agent needs an app, then remembers your answer."],
  selected: ["Specific apps", "Only the apps you pick. Every other app is off."],
  refuse: [refuse, "Agents can’t see or control apps here."],
} as const;
const files = {
  allow: ["All files and commands", "Anything you could do yourself in Terminal."],
  ask: [askFirst, ask],
  selected: ["Specific folders", "Only the folders you pick. Commands are off."],
  refuse: [refuse, "Agents can’t open files or run commands here."],
} as const;
const tools = {
  all: ["All tools", "Includes tools added later."],
  readOnly: [
    "Read-only tools",
    "Agents can look things up, not change them. Includes read-only tools added later.",
  ],
  selected: ["Specific tools", "Only what you pick. New tools stay off."],
} as const;

export const accessCopy = {
  read: "access settings",
  update: "Update Opensteer to change what agents can use.",
  conflict: "This setting changed on another device. Check it and try again.",
  confirmMore: (name?: string | null) =>
    name ? `let agents use more on ${name}` : "let agents use more",
  confirmPlugin: "let agents do more with a plugin",
  done: "Done",
  off: "Off",
  open: (name: string) => `Open ${name}`,
  ask,
  rule,
  preset,
  apps,
  files,
  tools,
  decisions: (["allow", "ask", "refuse"] as const).map((value) => ({ value, label: rule[value] })),
  presets: (main: boolean) =>
    (["allow", "ask", "none"] as const)
      .filter((value) => !main || value !== "none")
      .map((value) => ({ value, label: preset[value] })),
  devices: "Devices",
  devicesNote: "Where agents can work.",
  main: "the computer your agents run on",
  others: "Other devices",
  mac: "Mac",
  iphone: "iPhone",
  phone: "phone",
  computer: "computer",
  pc: "PC",
  thisDevice: (kind: string) => `This ${kind}`,
  runsTasks: "Runs your agents",
  mainNote: "Runs your agents",
  deviceSummary: (access: AccessDeviceView["access"], changed: number) =>
    preset[access] + (access !== "none" && changed ? `, ${changed} changed` : ""),
  deviceHeading: "What agents can use",
  reset: (n: number) => `Reset ${n} changed`,
  presetNote: (access: AccessDeviceView["access"], changed: number, kind: string) =>
    access === "none"
      ? `Agents can’t use this ${kind} or ask to. Your choices below are saved.`
      : changed
        ? "Your changes below still apply."
        : access === "ask"
          ? ask
          : "Includes apps and plugins you add later.",
  disabled: (name: string) => `${name} is set to No access. Your choices are saved.`,
  browserLine: "Agents can also use Opensteer’s browser here. It’s separate from your Chrome.",
  whoElse: (names: string[], kind: string) => `${accessList(names)} can also use this ${kind}.`,
  seeAgents: "See connected agents",
  computerUse: "Computer Use",
  screen: "Phone screen",
  screenNote: "Agents can see and control the whole screen.",
  appSummary: (value: DeviceReachRule, n: number) =>
    value === "selected" ? count(n, "app") : value === "allow" ? "All apps" : rule[value],
  appDetail: (n: number) => (n ? `${count(n, "app")} set differently` : "See and control apps"),
  appQuestion: "Which apps can agents use?",
  sharedInput: "Apps share your pointer, so you choose which ones agents can use.",
  selectedApps: "Apps agents can use",
  changedApps: "Apps set differently",
  chooseApps: "Choose apps",
  chooseHint: {
    allow: "Ask first or don’t allow for certain apps",
    ask: "Answer now for certain apps",
    selected: "No apps yet, so agents can’t use any",
  },
  pickApps: (name: string, selected: boolean) =>
    selected ? `Pick the apps agents can use on ${name}.` : `Change any app on ${name}.`,
  searchApps: (n: number) => `Search ${count(n, "app")}`,
  noApp: (query: string, name: string) => `No app called “${query}” on ${name}.`,
  filesTitle: "Files and commands",
  filesQuestion: "What can agents open?",
  alwaysOn: "Always on",
  tasksNeedFiles: "Tasks need these to run",
  filesSummary: (value: DeviceReachRule, n: number) =>
    value === "selected" ? count(n, "folder") : value === "allow" ? "All files" : rule[value],
  folderMode: { read: "Read only", "read-write": "Read and change" },
  folders: "Folders",
  addFolder: "Add a folder",
  folderPath: "Folder path",
  noFolders: "No folders yet, so agents can’t open any files",
  fullPath: "Enter a full folder path, like ~/Documents.",
  absolutePath: "Enter a full folder path.",
  alreadyPicked: (name: string) => `You already picked ${name}.`,
  inside: (name: string, other: string) => `${name} is inside ${other}, which you already picked.`,
  contains: (name: string, other: string) => `${name} contains ${other}. Remove that one first.`,
  folderLimit: (n: number) => `You can pick up to ${n} folders.`,
  folderNote: (main: string) =>
    `Everything inside a folder is included. Tasks run on ${main} instead of here, and an app you allow can still open files outside these folders.`,
  runTasks: "Run tasks here",
  runElsewhere: (main: string) => `Tasks run on ${main} instead of here.`,
  plugins: "Plugins",
  pluginsNote: "What agents can do with your apps and accounts.",
  seePlugins: "See all plugins",
  pluginsLead: (kind: string) => `What agents can use on this ${kind}.`,
  pluginsFromDevice: (kind: string) => `Comes with this ${kind}`,
  pluginsSummary: (allowed: number, total: number) =>
    allowed === total ? `All ${total} allowed` : `${allowed} of ${total} allowed`,
  pluginsDetail: (asking: number, refused: number, off: string | null) =>
    [
      off,
      asking && `${asking} ${asking === 1 ? "asks" : "ask"} first`,
      refused && `${refused} not allowed`,
    ]
      .filter(Boolean)
      .join(", ") || "Use apps and accounts",
  searchPlugins: (n: number) => `Search ${count(n, "plugin")}`,
  noPluginMatch: "No plugins match your search.",
  noPlugins: "No plugins yet.",
  on: (name: string) => `On ${name}`,
  varies: "Varies",
  account: "Account",
  accounts: "Accounts",
  computerHeading: "Computer",
  computersHeading: "Computers",
  installed: "Installed by you",
  comesWith: (n: number) => `Comes with your ${n === 1 ? "device" : "devices"}`,
  sourceOff: (name: string) => `${name} is set to No access.`,
  toolsHeading: "Tools",
  readOnly: "Read-only",
  changes: "Makes changes",
  toolCount: (n: number) => count(n, "tool"),
  onlyReads: (name: string) => `${name} only has read-only tools.`,
  toolsUnavailable: "Tools aren’t available yet.",
  toolLimit: (names: string[]) =>
    `You limit the tools for ${accessList(names)} in Plugins. That limit applies here too.`,
  who: "Who can use it",
  tasks: "Your tasks",
  everything: "Everything you allow",
  notSelected: "Not selected",
  selectedAccess: "Selected access",
  agents: "Connected agents",
  agentsNote: "Agents outside Opensteer that can use what you allow.",
  noAgents: "No agents are connected. Connect one to let it use your devices and plugins.",
  connect: "Connect an agent",
  scopeHeading: "What can it use?",
  scope: [
    {
      value: "everything",
      label: "Everything I’ve allowed",
      note: "Includes devices, apps and plugins you allow later.",
    },
    { value: "selected", label: "Selected access", note: "Only what you pick below." },
  ],
  beforeChanges: "Before it makes changes",
  modes: [
    { value: "approval-required", label: "Ask me" },
    { value: "full-access", label: "Don’t ask" },
  ],
  mode: {
    "approval-required": ["Ask me", "You approve each change it makes.", "Asks before changes"],
    "full-access": [
      "Don’t ask",
      "It makes changes without asking you.",
      "Doesn’t ask before changes",
    ],
    auto: [
      "Auto",
      "It asks before direct changes. In tasks, it approves routine actions automatically.",
      "Auto",
    ],
    "auto-accept-edits": [
      "Auto-accept edits",
      "It can edit files without asking. It asks before other changes.",
      "Auto-accept edits",
    ],
  },
  limit: "It can never do more than you allow.",
  deviceLimit: (name: string) =>
    `You set ${name} to No access, so this does nothing until you change it.`,
  browser: "Opensteer’s browser",
  profiles: "Browser profiles",
  whole: "Everything on this device",
  allowedApps: (kind: string) => `Apps you allow on this ${kind}`,
  usePlugin: (name: string) => `Use ${name}`,
  blocked: "You don’t allow it",
  blockedNote: (name: string) => `You set ${name} to Don’t allow.`,
  covered: "Included with the device",
  coveredApps: "Included with Computer Use",
  missing: "Not available",
  savedChoices: "Other choices",
  selection: (d: number, p: number, tasks: boolean, profiles: number, other: number) =>
    [
      d && count(d, "device"),
      p && count(p, "plugin"),
      tasks && "Tasks",
      profiles && count(profiles, "profile"),
      other && count(other, "other choice"),
    ]
      .filter(Boolean)
      .join(", ") || "Nothing yet",
  setup: (main: boolean, name: string) => (main ? `Set up ${name}` : `Add ${name}`),
  setupNote: (main: boolean, where: string) =>
    main
      ? "Your agents and Opensteer’s browser run on this computer, so tasks can use its files and commands."
      : `Opensteer runs on ${where}. Choose what agents can use here.`,
  setupFull: (kind: string, files: boolean) =>
    `Agents can use supported ${files ? "apps, plugins, files and commands" : "apps and plugins"} on this ${kind}.`,
  setupNone: (kind: string) => `You can open your tasks here. Agents can’t use this ${kind}.`,
  customize: (n: number) => (n ? `Customize (${n} changed)` : "Customize"),
  setupAgents: (names: string[], kind: string) =>
    `${accessList(names)} can use everything you allow, so ${names.length === 1 ? "it" : "they"} can use this ${kind} too.`,
  setupConfirm: (main: boolean, kind: string) =>
    main ? `Set up this ${kind}` : `Add this ${kind}`,
  thisTask: "this task",
  yourTasks: "your tasks",
  filesRequest: "files and commands",
  screenRequest: "the screen",
  at: (thing: string, place: string) => `${thing} on ${place}`,
  requestTitle: (who: string, what: string) => `Let ${who} use ${what}?`,
  requestNote: (others: readonly string[]) =>
    "Always allow saves this for next time." +
    (others.length ? ` It also covers ${accessList(others)}.` : ""),
  always: "Always allow",
  notNow: "Not now",
  agentSays: "The agent says",
  seeSetting: "See the setting",
  saving: "Saving this setting…",
  offline: "You’re offline. Reconnect to answer.",
  saved: (what: string, plural: boolean) =>
    `${what} ${plural ? "are" : "is"} now set to ${rule.allow}.`,
  saveFailed: "Opensteer couldn’t save this setting.",
  saveUnknown: "Opensteer couldn’t confirm whether this setting was saved.",
  cancelled: "This request was cancelled. Nothing was saved.",
  withdrawn: "The agent withdrew this request. Nothing was saved.",
  expired: "This request expired. Nothing was saved.",
  declined: "Nothing was saved. It can ask again next time.",
  refused: (what: string, decision: AccessDecision | "none") =>
    `You set ${what} to ${decision === "none" ? preset.none : rule[decision]}, so you weren’t asked.`,
  folderRefused: (names: string[], device: string) =>
    `You only share ${accessList(names) || "folders you pick"} on ${device}, so you weren’t asked.`,
  toolRefused: (what: string, tool: string) =>
    `You limited the tools for ${what} to leave out “${tool}”, so you weren’t asked.`,
  outsideSelection: (thing: string, device: string) =>
    `You didn’t pick ${thing} on ${device}, so you weren’t asked.`,
} as const;
