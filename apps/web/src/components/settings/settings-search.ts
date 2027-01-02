import { accessCopy, type AccessView } from "@opensteer/client/access";
import {
  idleCompactionTitle,
  managerWords,
  usageLimitRecoverySettingTitle,
} from "@opensteer/client/host";
import { settingsItems, settingsSections, type SettingsSection } from "./copy.js";

interface SearchTarget {
  readonly section: SettingsSection;
  readonly label: string;
  readonly suffix?: string;
  readonly keywords?: string;
  readonly requires?: keyof SearchAvailability;
}

interface SearchAvailability {
  readonly quietTasks: boolean;
  readonly manager: boolean;
  readonly privacy: boolean;
  readonly point: boolean;
  readonly export: boolean;
  readonly name: boolean;
  readonly company?: boolean;
  readonly linux?: boolean;
  readonly personalLinux?: boolean;
  readonly plannedLinux?: boolean;
  readonly linuxSsh?: boolean;
  readonly linuxSshWake?: boolean;
  readonly linuxWorkers?: boolean;
  readonly sandboxes?: boolean;
}

const aliases: Partial<Record<SettingsSection, string>> = {
  ai: "providers engines models mcp servers computer work location codex claude cursor opencode ollama install update automatic updates version",
  devices:
    "browsers profiles computers phones mac iphone android signed in computer use apps folders files commands screen app approval rules ask first full access no access permissions",
  plugins:
    "tools accounts rules agent access read only specific tools integrations services install catalog update messages calendar contacts reminders",
  "external-agents":
    "external connected agents connect disconnect stop resume grant selected access ask me claude chatgpt",
  account: "sign out",
  company: "work leave limits",
  messaging: "slack imessage",
};

function ruleTargets(view: AccessView): SearchTarget[] {
  const rows: SearchTarget[] = [];
  for (const d of view.devices) {
    const base = "/" + encodeURIComponent(d.deviceId);
    rows.push({
      section: "devices",
      label: d.name,
      suffix: base,
      keywords: ["rules", accessCopy.preset[d.access], d.changed ? "reset" : ""].join(" "),
    });
    for (const feature of d.features)
      rows.push({
        section: "devices",
        label: accessCopy.features[feature.kind] + " · " + d.name,
        suffix: base + "#" + feature.kind,
        keywords: accessCopy.rule[feature.decision],
      });
    if (d.apps)
      rows.push({
        section: "devices",
        label: "Computer Use · " + d.name,
        suffix: base + "/apps",
        keywords: [
          "apps",
          accessCopy.apps[d.apps.rule][0],
          ...d.apps.set.flatMap((a) => [a.app.displayName, accessCopy.rule[a.rule]]),
        ].join(" "),
      });
    if (d.files)
      rows.push({
        section: "devices",
        label: "Files and commands · " + d.name,
        suffix: base + "/files",
        keywords: [
          "folders",
          d.files.alwaysOn ? accessCopy.alwaysOn : accessCopy.files[d.files.rule][0],
          ...d.files.folders.flatMap((f) => [f.path, accessCopy.folderMode[f.mode]]),
        ].join(" "),
      });
  }
  for (const p of view.plugins)
    rows.push({
      section: "plugins",
      label: p.name,
      suffix: "/installed/" + encodeURIComponent(p.pluginId),
      keywords: [
        "tools",
        p.mark === "apple-messages" ? "imessage" : "",
        ...p.sources.flatMap((s) => [
          s.name,
          accessCopy.rule[s.decision],
          accessCopy.tools[s.tools.kind][0],
        ]),
        ...(p.tools?.flatMap((t) => [t.title, t.name]) ?? []),
      ].join(" "),
    });
  return rows;
}
const sections = settingsSections.map((section) => ({
  section,
  label: settingsItems[section].label,
  keywords: [settingsItems[section].description, aliases[section]].join(" "),
}));

const destinations: readonly SearchTarget[] = [
  {
    section: "general",
    label: "Move quiet tasks to Done",
    suffix: "#settings-quiet-tasks",
    keywords: "finished archive",
    requires: "quietTasks",
  },
  {
    section: "general",
    label: managerWords.name,
    suffix: "#settings-manager",
    keywords: `${managerWords.suggest} ${managerWords.sayHi} ${managerWords.turnOff} chat assistant`,
    requires: "manager",
  },
  {
    section: "general",
    label: "Search suggestions",
    suffix: "#settings-suggestions",
    keywords: "Google",
  },
  {
    section: "general",
    label: "Privacy",
    suffix: "#settings-general-privacy",
    keywords: "telemetry anonymous usage crash counts",
    requires: "privacy",
  },
  {
    section: "general",
    label: "Notifications",
    suffix: "#settings-notifications",
    keywords: "alerts replies",
  },
  {
    section: "general",
    label: "Point and Ask",
    suffix: "#settings-point",
    keywords: "shortcut hotkey option space screen pick select capture screenshot ask text",
    requires: "point",
  },
  {
    section: "general",
    label: "Interface",
    suffix: "#settings-general-interface",
    keywords: "desktop web phone builds safe mode custom standard preview",
  },
  {
    section: "general",
    label: "Diagnostics",
    suffix: "#settings-general-problems",
    keywords: "problems reports errors",
  },
  {
    section: "general",
    label: "About Opensteer",
    suffix: "#settings-general-about",
    keywords: "version updates beta website",
  },
  { section: "sign-ins", label: settingsItems.chrome.label, suffix: "/chrome" },
  { section: "sign-ins", label: settingsItems["browser-profiles"].label, suffix: "/browsers" },
  {
    section: "sign-ins",
    label: settingsItems.passwords.label,
    suffix: "/passwords",
    keywords: "password manager",
  },
  {
    section: "ai",
    label: usageLimitRecoverySettingTitle,
    suffix: "#usage-limit-recovery",
    keywords: "usage limit auto resume reset rate limit",
  },
  {
    section: "ai",
    label: idleCompactionTitle,
    suffix: "#idle-compaction",
    keywords: "idle compaction",
  },
  {
    section: "account",
    label: "Your name",
    suffix: "#settings-account-name",
    keywords: "profile",
    requires: "name",
  },
  {
    section: "account",
    label: "Export your data",
    suffix: "#settings-account-export",
    keywords: "download",
    requires: "export",
  },
  { section: "account", label: "Cloud Computer", suffix: "#settings-account-cloud" },
  {
    section: "account",
    label: "Your agents’ computer",
    suffix: "/cloud-computer#linux-workspace",
    keywords:
      "Power and access Linux Ubuntu workspace keep running always on sleep stopped automatic wake",
    requires: "personalLinux",
  },
  {
    section: "account",
    label: "Main computer and sandboxes",
    suffix: "/cloud-computer#linux-workspace",
    keywords:
      "Power and access main computer sandboxes Ubuntu keep running always on sleep stopped automatic wake hours",
    requires: "plannedLinux",
  },
  {
    section: "account",
    label: "Linux workspace",
    suffix: "/cloud-computer#linux-workspace",
    keywords: "SSH keys keep running always on sleep stopped automatic wake",
    requires: "linux",
  },
  {
    section: "account",
    label: "Connect T3 Code",
    suffix: "/cloud-computer#linux-t3-connection",
    keywords: "SSH configuration",
    requires: "linuxSsh",
  },
  {
    section: "account",
    label: "Wake from SSH or T3 Code",
    suffix: "/cloud-computer#linux-ssh-wake",
    keywords: "automatic reconnect shortcut helper proxycommand",
    requires: "linuxSshWake",
  },
  {
    section: "account",
    label: "Size of the computer",
    suffix: "/cloud-computer#linux-size",
    keywords: "bigger memory processors may grow big restart now cost",
    requires: "linux",
  },
  {
    section: "account",
    label: "Extra computers for heavy work",
    suffix: "/cloud-computer#linux-workers",
    keywords: "workers parallel temporary tests builds cost",
    requires: "linuxWorkers",
  },
  {
    section: "account",
    label: "Sandboxes",
    suffix: "/cloud-computer#linux-workers",
    keywords: "sandboxes hours parallel tests builds",
    requires: "sandboxes",
  },
];

function normalize(text: string) {
  return text.toLowerCase().replaceAll("-", " ").replaceAll("’", "'");
}

export function searchSettings(
  query: string,
  available: SearchAvailability,
  view?: AccessView | null,
): readonly SearchTarget[] {
  const words = normalize(query).trim().split(/\s+/u);
  const matches = (text: string) => {
    const normalized = normalize(text);
    return words.every((word) => normalized.includes(word));
  };
  const rows = [...destinations, ...(view ? ruleTargets(view) : [])].filter(
    ({ requires, label, keywords }) =>
      (!requires || available[requires]) && matches([label, keywords].join(" ")),
  );
  // Exact section names come first. A row replaces a second link to its parent.
  const parents = new Set(rows.map((row) => row.section));
  const direct: SearchTarget[] = [];
  const related: SearchTarget[] = [];
  for (const section of sections) {
    if (parents.has(section.section) || (section.section === "company" && !available.company))
      continue;
    if (matches(section.label)) direct.push(section);
    else if (matches([section.label, section.keywords].join(" "))) related.push(section);
  }
  return [...direct, ...rows, ...related];
}
