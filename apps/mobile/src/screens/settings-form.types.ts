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
 * An engine's install on the chosen computer: its version and state, the one
 * action that moves it forward, and how to do it by hand when Opensteer can't.
 */
export interface AiEngineInstallation {
  /** Present only where the Runner keeps this install current by itself. */
  readonly automatic: {
    readonly changeable: boolean;
    readonly description: string;
    readonly enabled: boolean;
  } | null;
  /** Installing or updating, here or on the computer. */
  readonly busy: boolean;
  /** The state, then the Runner's own sentence when it says more. */
  readonly detail: string;
  readonly action: { readonly kind: "install" | "update"; readonly label: string } | null;
  readonly manualCommand: { readonly command: string; readonly lead: string } | null;
  readonly modelHint: string | null;
  /** "Version 1.2.3", or the install state of an engine that isn't installed. */
  readonly title: string;
  readonly tone: "bad" | "ok" | "quiet" | "warn";
}

/** One engine on the chosen computer: its install, then its accounts. */
export interface AiEngineAccounts {
  readonly addable: boolean;
  readonly driverKind: string;
  /** Why it has no account, when Add account can't say so. */
  readonly empty: string | null;
  readonly installation: AiEngineInstallation | null;
  readonly name: string;
  readonly rows: readonly AiAccountRow[];
}

export interface AiAccountsForm {
  /** The account whose action is under way; every other action waits for it. */
  readonly busyId: string | null;
  readonly confirmation: string | null;
  /** The last action's outcome or a sign-in that didn't finish. */
  readonly line: NativeSettingsFooter | null;
  readonly groups: readonly AiEngineAccounts[];
  readonly locationId: string | null;
  /** Empty with only one computer to choose. */
  readonly locations: readonly { readonly id: string; readonly title: string }[];
  readonly onAction: (harnessInstanceId: string, action: AiAccountAction) => void;
  readonly onAdd: (driverKind: string) => void;
  readonly onAutomaticUpdates: (driverKind: string, enabled: boolean) => void;
  readonly onChooseLocation: (environmentId: string) => void;
  readonly onCopyCommand: (command: string) => void;
  readonly onEngineAction: (driverKind: string, kind: "install" | "update") => void;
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
  readonly modelAccess?: import("@opensteer/client/react").ModelAccessSettingsView;
  readonly idleCompaction?: import("@opensteer/client/react").IdleCompactionSettings;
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
  readonly interface?: InterfaceSetting | null | undefined;
  /** Null while no Deployment is open. */
  readonly signIns: SignInsSettingsActions | null;
  readonly storageError: string | null;
  readonly version: string;
}
