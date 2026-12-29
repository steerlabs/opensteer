import type { AccessDecision, DeviceFeature, DeviceReachRule, ToolScope } from "@opensteer/core";
import {
  accessNames,
  browserProfileAccessWarning,
  computerBrowsersAccessWarning,
  selectedBrowsersAccessWarning,
  type AccessDeviceView,
} from "@opensteer/protocol";
import { alsoCoversWords, nameList as accessList } from "@opensteer/protocol/command-review";

import { named, plainSentence } from "../host/sentence-parts.js";
import { agentWords } from "../host/connected-agents-copy.js";

export { accessList };
const signInWarning = (profiles: number) =>
  profiles === 1 ? browserProfileAccessWarning : selectedBrowsersAccessWarning;
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const someTools = (scope: ToolScope) =>
  scope.kind === "selected" ? count(scope.names.length, "tool") : "read-only tools";
const ask = "Asks the first time an agent needs it, then remembers your answer.";
const { device: preset, rule } = accessNames;
const { ask: askFirst, refuse } = rule;
const apps = {
  allow: [accessNames.apps.allow, "Includes apps you install later."],
  ask: [askFirst, "Asks the first time an agent needs an app, then remembers your answer."],
  selected: [accessNames.apps.selected, "Only the apps you pick. Every other app is off."],
  refuse: [refuse, "Agents can’t see or control apps here."],
} as const;
const files = {
  allow: [accessNames.files.allow, "Anything you could do yourself in Terminal."],
  ask: [askFirst, ask],
  selected: [accessNames.files.selected, "Only the folders you pick. Commands are off."],
  refuse: [refuse, "Agents can’t open files or run commands here."],
} as const;
const tools = {
  all: ["All tools", "Includes tools added later."],
  readOnly: [
    "Read-only tools",
    "Tools the plugin marks as read-only, including ones added later. Opensteer relies on the plugin for this.",
  ],
  selected: ["Specific tools", "Only what you pick. New tools stay off."],
} as const;

export const tasksWithOtherAgents =
  "They run beside your other agents and can use what those are signed in to.";

export const accessCopy = {
  readOnlyDeviceTools:
    "Agents can look things up, not change them. Includes read-only tools added later.",
  read: "access settings",
  conflict: "This setting changed on another device. Check it and try again.",
  confirmMore: (name?: string | null) =>
    name ? `let agents use more on ${name}` : "let agents use more",
  confirmPlugin: "let agents do more with a plugin",
  done: "Done",
  changeSaved: "Saved",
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
  mainNote: "Runs your agents",
  deviceHeading: "What agents can use",
  reset: (n: number) => `Reset ${count(n, "setting")}`,
  resetTitle: (name: string) => `Reset ${name}?`,
  resetConfirm: "Reset",
  resetTo: (access: "allow" | "ask") =>
    access === "allow"
      ? "These go back to Full access, so agents can use them without asking."
      : "These go back to Ask first.",
  resetApps: (names: readonly string[]) => `Apps: ${accessList(names)}`,
  resetPlugins: (names: readonly string[]) => `Plugins: ${accessList(names)}`,
  // Never "your changes": a computer added before its access was one choice kept the files it
  // shared then, and nothing stored tells that from a choice (`applyDeviceAccessRules`).
  presetNote: (access: AccessDeviceView["access"], changed: number, kind: string) =>
    access === "none"
      ? `Agents can’t use this ${kind} or ask to.${changed ? " Its settings are saved." : ""}`
      : changed
        ? "What’s set below still applies."
        : access === "ask"
          ? ask
          : "Includes what you add later.",
  disabled: (name: string) => `${name} is set to No access. Its settings are saved.`,
  browserLine: "Agents can also use Opensteer’s browser here. It’s separate from your Chrome.",
  whoElse: (names: string[], kind: string) => `${accessList(names)} can also use this ${kind}.`,
  seeAgents: "See connected agents",
  computerUse: "Computer Use",
  features: {
    screen: "Screen",
    photos: "Photos",
    location: "Location",
    calendar: "Calendar",
    contacts: "Contacts",
    reminders: "Reminders",
  } satisfies Record<DeviceFeature, string>,
  screenChosen: "Changed from Ask first",
  offOnPhone: "Off in iPhone Settings",
  notAskedOnPhone: "Not turned on yet",
  turnOnAtPhone: (name: string) => `Open Opensteer on ${name} to turn it on.`,
  limitedOnPhone: {
    photos: "Only the photos you picked",
    contacts: "Only the contacts you picked",
    location: "Approximate location only",
  },
  writeOnlyOnPhone: "Agents can add, not read",
  whileOpen: (screen: boolean) =>
    `${screen ? "All but Screen" : "These"} work only while Opensteer is open on the iPhone.`,
  phoneRemedy: {
    ask: "Turn on",
    photos: "Choose photos",
    contacts: "Choose contacts",
    settings: "Open Settings",
  },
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
  plugin: "plugin",
  plugins: "Plugins",
  pluginsOn: (kind: string) => `Plugins on this ${kind}`,
  none: "None",
  pluginRules: "What agents can do",
  on: (name: string) => `On ${name}`,
  varies: "Varies",
  accounts: "Accounts",
  computersHeading: "Computers",
  everyComputer: "Every computer",
  everyComputerNote: "What you choose here is set on every computer.",
  everyComputerLimited: (scope: ToolScope) => `Every computer is limited to ${someTools(scope)}.`,
  changeEveryComputer: "Change it for every computer",
  sourceOff: (name: string) => `${name} is set to No access.`,
  toolsHeading: "Tools",
  readOnly: "Read-only",
  changes: "Makes changes",
  toolCount: (n: number) => count(n, "tool"),
  onlyReads: (name: string) => `${name} only has read-only tools.`,
  toolsUnavailable: "Tools aren’t available yet.",
  allYouAllow: "All tools you allow",
  youAllow: (names: readonly string[], scope: ToolScope) =>
    `You allow only ${someTools(scope)} for ${accessList(names)}.`,
  toolsVary: "Not the same on every computer.",
  limitedRule: (label: string, scope: ToolScope) =>
    `${label}, ${scope.kind === "selected" ? count(scope.names.length, "tool") : "read-only"}`,
  keepProfileOn: "Keep the profile on",
  offlineAt: (name: string) => `${name} is offline.`,
  pickAll: "Select all",
  pickNone: "Clear all",
  nothingGiven: "No tools are picked, so the agent can’t use it.",
  nothingPicked: "Pick at least one tool. Nothing changes until you do.",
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
  ownBrowser: (agent: string) =>
    plainSentence([named(agent), " can work there without asking, sending and buying included."]),
  copiedSignIns: (agents: readonly string[]) =>
    agents.length === 1
      ? plainSentence([named(agents[0]!), " can use these sign-ins without Opensteer asking."])
      : "Agents can use these sign-ins without Opensteer asking.",
  possibleSignIns: "Agents may be able to use these sign-ins without Opensteer asking.",
  browserLocation: (device: string) => `On ${device}.`,
  profileDetail: `Browser profile. ${browserProfileAccessWarning}`,
  separateScope:
    "Includes devices, apps and plugins you allow later, except browsers made for other agents.",
  wholeBrowsers: (separate: boolean) =>
    separate
      ? "all browsers, even new ones, except browsers made for other agents"
      : "all browsers, even new ones",
  signInWarning,
  profileOn: (device: string) => `Browser profile on ${device}. ${browserProfileAccessWarning}`,
  tasksTitle: "Tasks",
  taskFiles: "Files and commands with Tasks",
  tasksOffDetail: (computer?: string) => {
    const place = computer || "your main computer";
    return `The tasks it starts can change any file and run commands on ${place}, or on another computer you allow. They can use what your other agents there are signed in to.`;
  },
  tasksDetail: (computer?: string, signInsShown = false) => {
    const detail = computer
      ? `The tasks it starts can run on ${computer} or another computer you allow. They can read and change files there and run commands.`
      : "The tasks it starts can read and change your files and run commands.";
    return signInsShown ? detail : `${detail} ${tasksWithOtherAgents}`;
  },
  beforeChanges: "Before it makes changes",
  modes: [
    { value: "approval-required", label: "Ask me" },
    { value: "full-access", label: "Don’t ask" },
  ],
  mode: {
    "approval-required": ["Ask me", "Asks before changes"],
    "full-access": ["Don’t ask", "Doesn’t ask before changes"],
    auto: ["Auto", "Auto"],
    "auto-accept-edits": ["Auto-accept edits", "Auto-accept edits"],
  },
  deviceLimit: (name: string) =>
    `You set ${name} to No access, so this does nothing until you change it.`,
  browser: "Opensteer’s browser",
  profiles: "Browsers",
  whole: "Everything on this device",
  allowedApps: (kind: string) => `Apps you allow on this ${kind}`,
  usePlugin: (name: string) => `Use ${name}`,
  choosePlaces: (accounts: boolean, computers: boolean) =>
    `Choose which ${accessList([...(accounts ? ["accounts"] : []), ...(computers ? ["computers"] : [])])} it can use.`,
  /** Takes all of it away at once, and back while the page is open: said of what, read aloud. */
  turnOff: ["Turn off", (name: string) => `Turn off ${name}`],
  bringBack: ["Bring back", (name: string) => `Bring back ${name}`],
  toolsFor: (place: string) => `Tools for ${place}`,
  blocked: "You don’t allow it",
  blockedNote: (name: string) => `You set ${name} to Don’t allow.`,
  wholeDetail: "Turn this off to choose one by one.",
  computerProfiles: (separate: boolean) =>
    separate
      ? `Browsers made for other agents are left out. ${computerBrowsersAccessWarning}`
      : computerBrowsersAccessWarning,
  covered: "Included with the device",
  fixed: "Can’t be left out of the whole device",
  /** What an agent has less of, in the row of the device it is on. */
  less: (title: string, scope: ToolScope) =>
    `${title} ${scope.kind === "selected" ? count(scope.names.length, "tool") : "read-only"}`,
  without: (title: string) => `no ${title}`,
  coveredApps: "Included with Computer Use",
  missing: "Not available",
  savedChoices: "Other choices",
  selection: (
    d: number,
    p: number,
    tasks: boolean,
    profiles: number,
    other: number,
    newProfile: boolean,
  ) =>
    [
      newProfile && agentWords("consent.browser.newProfile"),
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
  setupFull: (kind: string, uses: "apps" | "files" | "phone") =>
    uses === "phone"
      ? `Agents can use this ${kind} without asking.`
      : `Agents can use ${uses === "files" ? "apps, files and commands" : "apps"} on this ${kind}.`,
  setupNone: (kind: string) => `You can open your tasks here. Agents can’t use this ${kind}.`,
  customize: (n: number) => (n ? `Customize (${n} changed)` : "Customize"),
  setupAgents: (names: string[], kind: string) =>
    `${accessList(names)} can use everything you allow, so ${names.length === 1 ? "it" : "they"} can use this ${kind} too.`,
  setupConfirm: (main: boolean, kind: string) =>
    main ? `Set up this ${kind}` : `Add this ${kind}`,
  thisTask: "this task",
  yourTasks: "your tasks",
  filesRequest: "files and commands",
  at: (thing: string, place: string) => `${thing} on ${place}`,
  requestNote: (others: readonly string[]) =>
    ["Always allow saves this for next time.", alsoCoversWords(others) ?? []].flat().join(" "),
  requestMore: "More below. Scroll to the end to answer.",
  requestArming:
    "Always allow is ready in a moment, so a tap meant for something else cannot choose it.",
  always: "Always allow",
  notNow: "Not now",
  agentSays: "The agent says",
  seeSetting: "See the setting",
  saving: "Saving this setting…",
  offline: "You’re offline. Reconnect to answer.",
  /** Of a thing that isn't in the settings any more, or not yet. */
  unnamed: "This",
  nowSet: (what: string, to: string, plural = false) =>
    `${what} ${plural ? "are" : "is"} now set to ${to}.`,
  saveFailed: "Opensteer couldn’t save this setting.",
  saveUnknown: "Opensteer couldn’t confirm whether this setting was saved.",
  cancelled: "This request was cancelled. It saved nothing.",
  withdrawn: "The agent withdrew this request. Nothing was saved.",
  expired: "This request expired. Nothing was saved.",
  // A task's answer is for the turn that asked; its next one may ask again.
  declined: "Nothing was saved. This task goes on without it for now.",
  declinedAgent: "Nothing was saved. It can ask again next time.",
  // A no to what an agent proposed itself is remembered; to what it needed for a call, it is not.
  declinedForDay: "Nothing was saved. The same request gets a no for a day.",
  refused: (what: string, decision: AccessDecision | "none") =>
    `You set ${what} to ${decision === "none" ? preset.none : rule[decision]}, so you weren’t asked.`,
  folderRefused: (names: string[], device: string) =>
    `You only share ${accessList(names) || "folders you pick"} on ${device}, so you weren’t asked.`,
  toolRefused: (what: string, tool: string) =>
    `You limited the tools for ${what} to leave out “${tool}”, so you weren’t asked.`,
  outsideSelection: (thing: string, device: string) =>
    `You didn’t pick ${thing} on ${device}, so you weren’t asked.`,
} as const;
