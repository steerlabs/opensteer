import type { CloudComputerVersion } from "@opensteer/client/settings";
import type { ReactElement } from "react";
import type { NativeSettingsFooter } from "./native-settings-page.types.js";
import type { AutomaticModelsView } from "@opensteer/protocol";
import type { DeploymentUpdateModel } from "./use-deployment-update.js";
import type {
  DeploymentSettingsModel,
  NotificationSettingsModel,
  PasswordsSettingsModel,
} from "./settings-model.js";

/** What runs Opensteer's own background jobs, from settings.json; null view until it arrives. */
export interface BackgroundModelsForm {
  readonly view: AutomaticModelsView | null;
  /** Why nothing arrived, with Try again; null while waiting or once loaded. */
  readonly line: NativeSettingsFooter | null;
  /** How these are changed, and which computer they run on where that could be mistaken. */
  readonly note: string;
}

export interface AiAccountAction {
  readonly id: "make-default" | "refresh-models" | "remove" | "sign-in";
  readonly label: string;
}

export interface AiAccountRow {
  /** Set only when the line under the name is something to act on. */
  readonly attention: "bad" | "warn" | null;
  readonly id: string;
  readonly isDefault: boolean;
  readonly line: string | null;
  readonly menu: readonly AiAccountAction[];
  readonly name: string;
  readonly primary: AiAccountAction | null;
}

/**
 * An engine on the chosen computer as a phone shows it: one row with the one
 * step that moves it on, then why updating matters and how to do it by hand.
 */
export interface AiEngineStatus {
  /** Its version, or its state where it has none, such as "Not installed". */
  readonly title: string;
  /** Its state, then what went wrong or what to do; one per line. */
  readonly detail: string | null;
  readonly tone: import("@opensteer/client/host").EngineTone;
  /** Installing or updating, here or on the computer. */
  readonly busy: boolean;
  readonly action: {
    readonly accessibilityLabel: string;
    readonly kind: "install" | "update";
    readonly label: string;
  } | null;
  /** How to do it by hand: a command to copy, or the page that explains it. */
  readonly manual: {
    readonly command: string | null;
    /** What to do with the command, or whether copying it worked. */
    readonly lead: string;
    readonly title: string;
    readonly url: string | null;
  } | null;
  readonly modelHint: string | null;
}

/** One engine on the chosen computer: its status, then its accounts. */
export interface AiEngineAccounts {
  readonly addable: boolean;
  readonly driverKind: string;
  /** Why it has no account, when Add account can't say so. */
  readonly empty: string | null;
  readonly name: string;
  readonly rows: readonly AiAccountRow[];
  readonly status: AiEngineStatus;
}

/** An engine the chosen computer could run once it is installed. */
export interface AiInstallableEngine {
  readonly driverKind: string;
  /** Titled with the engine's name; its detail says what installing takes. */
  readonly status: AiEngineStatus;
}

export interface AiAccountsForm {
  /** The account whose action is under way; every other action waits for it. */
  readonly busyId: string | null;
  readonly confirmation: string | null;
  /** Why the Home would add no account, said once in place of Add account and its setup. */
  readonly addRefused: string | null;
  /** The last action's outcome or a sign-in that didn't finish. */
  readonly line: NativeSettingsFooter | null;
  /** The engines installed on the chosen computer, each with its accounts. */
  readonly groups: readonly AiEngineAccounts[];
  readonly installable: readonly AiInstallableEngine[];
  /** The computer's one automatic-updates switch; null where it keeps none. */
  readonly automaticUpdates: import("@opensteer/client/host").AutomaticUpdatesView | null;
  readonly locationId: string | null;
  /** Empty with only one computer to choose. */
  readonly locations: readonly { readonly id: string; readonly title: string }[];
  readonly onAction: (harnessInstanceId: string, action: AiAccountAction) => void;
  readonly onAdd: (driverKind: string) => void;
  readonly onAutomaticUpdates: (enabled: boolean) => void;
  readonly onChooseLocation: (environmentId: string) => void;
  readonly onCopyCommand: (command: string) => void;
  readonly onEngineAction: (driverKind: string, kind: "install" | "update") => void;
  readonly onOpenGuide: (url: string) => void;
}

/** The open Deployment's pages for the browsers agents sign in with, which belong to it. */
export interface SignInsSettingsActions {
  readonly onBrowserProfiles: () => void;
  readonly onChrome: () => void;
}

export interface SettingsFormActionHandlers {
  readonly onChooseModel?: (() => void) | undefined;
  readonly onSetUpAi?: (() => void) | undefined;
  readonly onNotificationAction: () => void;
  readonly onPasswordsAction: () => void;
  readonly onPreferenceChange: (kind: "approvals" | "run-outcomes", enabled: boolean) => void;
}

export type SettingsPage =
  "general" | "account" | "devices" | "ai" | "sign-ins" | "external-agents";

/** After how long quiet tasks move to Done, on a Host that moves them. */
export interface QuietTasksSetting {
  readonly days: import("@opensteer/core").QuietTaskDays;
  /** The last change's outcome, said under the choice. */
  readonly line: NativeSettingsFooter | null;
  readonly onChange: (days: import("@opensteer/core").QuietTaskDays) => void;
}

export interface SearchSuggestionsSetting {
  readonly enabled: boolean;
  readonly onChange: (enabled: boolean) => void;
}

/** Whoever the person texts, each with what ends it; with nobody, this phone's offer of a manager. */
export type ManagerSetting =
  | {
      readonly kind: "chats";
      readonly chats: readonly {
        readonly id: string;
        readonly name: string;
        readonly detail: string;
        readonly avatar: ReactElement;
        /** Asks first. */
        readonly onTurnOff: () => void;
      }[];
      /** How ending one went, while it is worth saying. */
      readonly line: NativeSettingsFooter | null;
    }
  | {
      readonly kind: "suggest";
      readonly on: boolean;
      readonly onChange: (on: boolean) => void;
    };

/** The Home's mobile interface and the way back to the standard one. */
export interface InterfaceSetting {
  readonly title: string;
  readonly detail: string;
  /** What the person can do from here: update the build, or go back to the standard one. */
  readonly actions: readonly {
    readonly label: string;
    readonly disabled: boolean;
    readonly onPress: () => void;
  }[];
  /** The last change's outcome, said under the section. */
  readonly line: NativeSettingsFooter | null;
}

export interface SettingsFormProps extends SettingsFormActionHandlers {
  readonly defaultModel?: import("@opensteer/client/react").DefaultModelSetting | null;
  readonly modelAccess?: import("@opensteer/client/react").ModelAccessSettingsView;
  readonly idleCompaction?: import("@opensteer/client/react").IdleCompactionSettings;
  readonly usageLimitRecovery?: import("@opensteer/client/react").UsageLimitRecoverySettings | null;
  readonly page?: SettingsPage;
  readonly deployment: DeploymentSettingsModel;
  /** Null when there is no open Deployment, or its Host refuses this person. */
  readonly desktopUpdate: DeploymentUpdateModel | null;
  /** Null while no Deployment is open or its Host cannot say. */
  readonly backgroundModels?: BackgroundModelsForm | null | undefined;
  readonly aiAccounts?: AiAccountsForm | null | undefined;
  readonly notificationError: string | null;
  /** Null in a build without an Account service, which nothing can notify. */
  readonly notifications: NotificationSettingsModel | null;
  /** Where saved passwords are kept; null while no Deployment is open. */
  readonly passwords: PasswordsSettingsModel | null;
  /** Null while the open Host does not move quiet tasks to Done. */
  readonly quietTasks?: QuietTasksSetting | null | undefined;
  /** Null where the Home can't have chats, or has not said yet. */
  readonly manager?: ManagerSetting | null | undefined;
  /** Google's suggestions while typing in search, on this phone; null where the Home has none. */
  readonly searchSuggestions?: SearchSuggestionsSetting | null | undefined;
  readonly interface?: InterfaceSetting | null | undefined;
  /** Null while no Deployment is open. */
  readonly signIns: SignInsSettingsActions | null;
  readonly storageError: string | null;
  readonly version: string;
  readonly cloudVersion?: CloudComputerVersion | null;
}
