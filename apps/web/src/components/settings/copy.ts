import type { DeploymentDisplayKind, IdentityConfig } from "@opensteer/core";
import {
  connectedAgentsCopy,
  passwordsSettingsDescription,
  passwordsSettingsLabel,
} from "@opensteer/client/host";
import type { DesktopDeploymentSummary } from "@opensteer/protocol/desktop";

/** Settings copy follows observable access facts so presentation labels cannot select behavior. */

export interface SettingsFacts {
  readonly desktop: boolean;
  readonly onThisComputer: boolean;
  /** An authenticated Personal remote session, or its verified desktop route. */
  readonly remote: boolean;
}

/**
 * What this place is called.
 *
 * A Personal Deployment is named after the computer it runs on — "Mac mini",
 * never "This computer" — because that name is read from the *other* laptop
 * just as often as from the machine itself, and "This computer" is a lie
 * everywhere but one. A browser tab has no Desktop catalog to read, so it
 * falls back to what the Deployment says about itself at its own Door.
 */
export function settingsDeploymentName(input: {
  readonly deployment: DesktopDeploymentSummary | null;
  readonly identityConfig: IdentityConfig | null;
}): string {
  const { deployment, identityConfig } = input;
  if (deployment?.name) return deployment.name;
  if (identityConfig?.deployment.name) return identityConfig.deployment.name;
  return originHostname(identityConfig?.publicOrigin) ?? "Opensteer";
}

/* ------------------------------------------------------------------------- *
 * The rail
 * ------------------------------------------------------------------------- */

export type SettingsSectionId =
  | "setup"
  | "ai"
  | "messaging"
  | "sign-ins"
  | "account"
  | "ai-engines"
  | "apps"
  | "browser-profiles"
  | "chrome"
  | "computers"
  | "devices"
  | "external-agents"
  | "general"
  | "passwords"
  | "plugins";

export const defaultSettingsSection = "general" as const satisfies SettingsSectionId;

export interface SettingsRailItem {
  readonly id: SettingsSectionId;
  readonly label: string;
  readonly description: string;
}

export const settingsItems: Readonly<Record<SettingsSectionId, SettingsRailItem>> = {
  setup: {
    id: "setup",
    label: "Set up Opensteer",
    description: "Devices, sign-ins, and ways to use Opensteer",
  },
  ai: { id: "ai", label: "AI", description: "Accounts and models" },
  messaging: {
    id: "messaging",
    label: "Messaging",
    description: "Message your agents",
  },
  "sign-ins": {
    id: "sign-ins",
    label: "Sign-ins",
    description: "Browsers and passwords",
  },
  "ai-engines": {
    id: "ai-engines",
    label: "AI services",
    description: "The accounts your agents think with",
  },
  apps: {
    id: "apps",
    label: "Connections",
    description: "Accounts and apps agents can use, and where people message them",
  },
  plugins: {
    id: "plugins",
    label: "Plugins",
    description: "Skills and tools installed for your agents",
  },
  computers: {
    id: "computers",
    label: "Computers",
    description: "Where your Opensteer runs and the computers its agents can use",
  },
  chrome: {
    id: "chrome",
    label: "Chrome",
    description: "Sign-ins agents can use from your Chrome",
  },
  "browser-profiles": {
    id: "browser-profiles",
    label: "Browser profiles",
    description: "Separate browsers with their own sign-ins, and who may use each",
  },
  passwords: {
    id: "passwords",
    label: passwordsSettingsLabel,
    description: passwordsSettingsDescription,
  },
  devices: {
    id: "devices",
    label: "Devices",
    description: "Everywhere you’re signed in, and what your agent can use on each",
  },
  "external-agents": {
    id: "external-agents",
    label: connectedAgentsCopy["agents.settings.label"],
    description: connectedAgentsCopy["agents.settings.description"],
  },
  account: {
    id: "account",
    label: "Account",
    description: "Your name and Opensteer sign-in",
  },
  general: {
    id: "general",
    label: "General",
    description: "Where it runs and whether your Account lists it",
  },
};

export function settingsItem(
  id: SettingsSectionId,
  _kind: DeploymentDisplayKind,
): SettingsRailItem {
  return settingsItems[id];
}

/**
 * Settings' sections under Set up Opensteer, in three quiet groups read from the top: this
 * Opensteer and you (General, where Settings opens, then Account); what your agents work with
 * (AI, Plugins, Sign-ins); and what reaches out from them (External agents, Messaging, Devices).
 * The agents' sections keep the phone's order.
 */
export function settingsRail(
  kind: DeploymentDisplayKind,
): readonly (readonly SettingsRailItem[])[] {
  return (
    [
      ["general", "account"],
      ["ai", "plugins", "sign-ins"],
      ["external-agents", "messaging", "devices"],
    ] as const
  ).map((group) => group.map((id) => settingsItem(id, kind)));
}

/** Route matching, not labels, determines which settings category owns a detail page. */
export function settingsSectionForPath(pathname: string): SettingsSectionId | null {
  const section = pathname.split("/")[2];
  if (!section) return defaultSettingsSection;
  return Object.hasOwn(settingsItems, section) ? (section as SettingsSectionId) : null;
}

/** Where this Opensteer is from here, under its name at the foot of Settings. */
export function settingsPlaceDetail(input: {
  readonly facts: SettingsFacts;
  readonly kind: DeploymentDisplayKind;
  readonly publicOrigin: string | undefined;
}): string {
  if (input.kind === "personal") return input.facts.remote ? "Opened remotely" : "Running here";
  return originHostname(input.publicOrigin) ?? "Server";
}

export function originHostname(value: string | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).hostname;
  } catch {
    return null;
  }
}
