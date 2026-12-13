import { idleCompactionTitle } from "@opensteer/client/host";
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
  readonly suggestions: boolean;
  readonly privacy: boolean;
  readonly point: boolean;
  readonly export: boolean;
  readonly name: boolean;
}

const aliases: Partial<Record<SettingsSection, string>> = {
  ai: "providers models servers work location codex claude cursor opencode ollama",
  devices: "computers phones mac iphone android signed in",
  account: "sign out",
  messaging: "slack imessage",
};

/** Only labels and aliases belong in the index. Searching never reads another section's data. */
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
    label: "Search suggestions",
    suffix: "#settings-suggestions",
    keywords: "Google",
    requires: "suggestions",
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
];

function normalize(text: string) {
  return text.toLowerCase().replaceAll("-", " ");
}

export function searchSettings(
  query: string,
  available: SearchAvailability,
): readonly SearchTarget[] {
  const words = normalize(query).trim().split(/\s+/u);
  const matches = (text: string) => {
    const normalized = normalize(text);
    return words.every((word) => normalized.includes(word));
  };
  const rows = destinations.filter(
    ({ requires, label, keywords }) =>
      (!requires || available[requires]) && matches([label, keywords].join(" ")),
  );
  // Exact section names come first. A row replaces a second link to its parent.
  const parents = new Set(rows.map((row) => row.section));
  const direct: SearchTarget[] = [];
  const related: SearchTarget[] = [];
  for (const section of sections) {
    if (parents.has(section.section)) continue;
    if (matches(section.label)) direct.push(section);
    else if (matches([section.label, section.keywords].join(" "))) related.push(section);
  }
  return [...direct, ...rows, ...related];
}
